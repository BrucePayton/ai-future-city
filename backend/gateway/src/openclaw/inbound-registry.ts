import { randomUUID } from "node:crypto";
import { ChatExchangeScope, sanitizeOpenClawErrorMessage } from "@aifc/client-openclaw-adapter";
import WebSocket from "ws";

export type InboundConnection = {
  socket: WebSocket;
  assistantId: string;
  defaultAgentId: string;
  registeredAt: number;
  lastSeenAt: number;
  tenantId?: string;
};

export type InboundEventFrame = {
  type: "event";
  event: string;
  data?: unknown;
  assistantId?: string;
};

export type InboundOpenClawRegistryOptions = {
  onConnectionClosed?: (assistantId: string) => void;
  verifyToken?: (token: string) => { ok: boolean; tenantId?: string };
};

type ManagedConn = InboundConnection & {
  closed: boolean;
  chatScope: ChatExchangeScope;
  events: Set<(frame: InboundEventFrame) => void>;
  disconnects: Set<(error: Error) => void>;
  cleanup: (notifyClosed: boolean, reason: string, closeAction?: "replace" | "terminate") => void;
};

type PendingRequest = {
  conn: ManagedConn;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const noopError = () => {};

function decodeFrame(raw: WebSocket.RawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
}

export class InboundOpenClawRegistry {
  private readonly connections = new Map<string, ManagedConn>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<(frame: InboundEventFrame) => void>();
  private readonly onConnectionClosed?: (assistantId: string) => void;
  private readonly verifyToken?: (token: string) => { ok: boolean; tenantId?: string };

  constructor(private readonly validTokens: Set<string>, options?: InboundOpenClawRegistryOptions) {
    this.onConnectionClosed = options?.onConnectionClosed;
    this.verifyToken = options?.verifyToken;
  }

  get connected(): boolean {
    return this.current !== null;
  }
  get size(): number {
    return this.list().length;
  }
  get current(): InboundConnection | null {
    return this.list()[0] ?? null;
  }
  get(targetId: string): InboundConnection | null {
    const conn = this.connections.get(targetId);
    return conn && this.isActive(conn) ? conn : null;
  }
  list(): InboundConnection[] {
    return [...this.connections.values()].filter((conn) => this.isActive(conn));
  }

  isTokenValid(token: string): { ok: boolean; tenantId?: string } {
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (!trimmed) return { ok: false };
    if (this.validTokens.has(trimmed)) return { ok: true };
    return this.verifyToken ? this.verifyToken(trimmed) : { ok: false };
  }

  register(
    socket: WebSocket,
    token: string,
    assistantId?: string,
    defaultAgentId?: string,
  ): { ok: true; assistantId: string; tenantId?: string } | { ok: false; error: string } {
    const tokenCheck = this.isTokenValid(token);
    if (!tokenCheck.ok) return { ok: false, error: "Invalid or missing token" };

    const resolvedId = typeof assistantId === "string" && assistantId.trim() ? assistantId.trim() : "aifc-gateway";
    const existing = this.connections.get(resolvedId);
    if (existing) {
      existing.cleanup(
        false,
        `Inbound OpenClaw connection replaced (${resolvedId})`,
        existing.socket !== socket ? "replace" : undefined,
      );
    }

    const now = Date.now();
    const onMessage = (raw: WebSocket.RawData) => this.handleMessage(conn, raw);
    const onPong = () => {
      if (!conn.closed && this.connections.get(resolvedId) === conn) conn.lastSeenAt = Date.now();
    };
    const onDisconnect = () => conn.cleanup(true, `Inbound OpenClaw connection closed (${resolvedId})`);

    const conn: ManagedConn = {
      socket,
      assistantId: resolvedId,
      defaultAgentId: typeof defaultAgentId === "string" && defaultAgentId.trim() ? defaultAgentId.trim() : "default",
      registeredAt: now,
      lastSeenAt: now,
      tenantId: tokenCheck.tenantId,
      closed: false,
      chatScope: new ChatExchangeScope(),
      events: new Set(),
      disconnects: new Set(),
      cleanup: (notifyClosed, reason, closeAction) => {
        if (conn.closed) return;
        conn.closed = true;

        const wasCurrent = this.connections.get(resolvedId) === conn;
        if (wasCurrent) this.connections.delete(resolvedId);

        socket.off("message", onMessage);
        socket.off("pong", onPong);
        socket.off("close", onDisconnect);
        socket.off("error", onDisconnect);

        if (closeAction) {
          socket.on("error", noopError);
          try {
            if (closeAction === "replace" && socket.readyState === WebSocket.OPEN) socket.close(4009, "replaced");
            else if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.terminate();
          } catch {}
        }

        const closeError = new Error(reason);
        for (const [reqId, pending] of [...this.pending.entries()]) {
          if (pending.conn === conn) {
            clearTimeout(pending.timer);
            this.pending.delete(reqId);
            pending.reject(closeError);
          }
        }

        conn.events.clear();
        conn.chatScope.abortAll(closeError);
        const cbs = [...conn.disconnects];
        conn.disconnects.clear();
        for (const cb of cbs) cb(closeError);

        if (wasCurrent && notifyClosed) this.onConnectionClosed?.(resolvedId);
      },
    };

    this.connections.set(resolvedId, conn);
    socket.on("message", onMessage);
    socket.on("pong", onPong);
    socket.on("close", onDisconnect);
    socket.on("error", onDisconnect);
    return { ok: true, assistantId: resolvedId, tenantId: tokenCheck.tenantId };
  }

  async request<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs: number, targetId?: string): Promise<T> {
    const conn = targetId ? this.get(targetId) : this.current;
    if (!conn) {
      throw new Error(
        targetId
          ? `Inbound connection "${targetId}" is not online.`
          : "No inbound OpenClaw connection. Connect a bridge to /ws/openclaw-inbound.",
      );
    }
    return this.requestOnConnection<T>(conn, method, params, timeoutMs);
  }

  async requestOnConnection<T = unknown>(
    conn: InboundConnection,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    const managed = this.asActive(conn);
    if (!managed) throw new Error(`Inbound connection "${conn.assistantId}" is not online.`);

    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.get(id)?.conn === managed) this.pending.delete(id);
        reject(new Error(`Inbound OpenClaw request timed out (${managed.assistantId}): ${method}`));
      }, timeoutMs);

      this.pending.set(id, { conn: managed, resolve: (v) => resolve(v as T), reject, timer });

      const failSend = (err: unknown) => {
        const cur = this.pending.get(id);
        if (!cur || cur.conn !== managed) return;
        this.pending.delete(id);
        clearTimeout(cur.timer);
        cur.reject(new Error(sanitizeOpenClawErrorMessage(err, `Inbound OpenClaw send failed (${managed.assistantId}): ${method}`)));
      };

      try {
        managed.socket.send(JSON.stringify({ type: "req", id, method, params }), (err?: Error) => {
          if (err) failSend(err);
        });
      } catch (err) {
        failSend(err);
      }
    });
  }

  onEvent(listener: (frame: InboundEventFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnectionEvent(conn: InboundConnection, listener: (frame: InboundEventFrame) => void): () => void {
    const managed = this.asActive(conn);
    if (!managed) return () => {};
    managed.events.add(listener);
    return () => managed.events.delete(listener);
  }

  onConnectionDisconnect(conn: InboundConnection, listener: (error: Error) => void): () => void {
    const managed = this.asActive(conn);
    if (!managed) {
      listener(new Error(`Inbound OpenClaw connection closed (${conn.assistantId})`));
      return () => {};
    }
    managed.disconnects.add(listener);
    return () => managed.disconnects.delete(listener);
  }

  getChatScope(conn: InboundConnection): ChatExchangeScope {
    return (conn as Partial<ManagedConn>).chatScope ?? new ChatExchangeScope();
  }

  disconnect(targetId: string): void {
    this.connections.get(targetId)?.cleanup(true, `Inbound OpenClaw connection closed (${targetId})`, "terminate");
  }

  closeAll(): void {
    for (const conn of [...this.connections.values()]) {
      conn.cleanup(false, `Inbound OpenClaw connection closed (${conn.assistantId})`, "terminate");
    }
  }

  private asActive(conn: InboundConnection): ManagedConn | null {
    const cur = this.connections.get(conn.assistantId);
    return cur === conn && this.isActive(cur) ? cur : null;
  }

  private isActive(conn: ManagedConn): boolean {
    if (conn.closed || this.connections.get(conn.assistantId) !== conn) return false;
    if (conn.socket.readyState === WebSocket.OPEN) return true;
    if (conn.socket.readyState > WebSocket.OPEN) conn.cleanup(true, `Inbound OpenClaw connection closed (${conn.assistantId})`);
    return false;
  }

  private handleMessage(conn: ManagedConn, raw: WebSocket.RawData): void {
    if (conn.closed || this.connections.get(conn.assistantId) !== conn) return;
    conn.lastSeenAt = Date.now();

    let parsed: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(decodeFrame(raw));
      if (!json || typeof json !== "object" || Array.isArray(json)) return;
      parsed = json as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof parsed.assistantId === "string" && parsed.assistantId.trim() && parsed.assistantId.trim() !== conn.assistantId) return;

    if (parsed.type === "event") {
      const frame: InboundEventFrame = {
        type: "event",
        event: typeof parsed.event === "string" ? parsed.event : "",
        data: parsed.data !== undefined ? parsed.data : parsed.payload,
        assistantId: conn.assistantId,
      };
      for (const cb of [...conn.events]) cb(frame);
      for (const cb of [...this.eventListeners]) cb(frame);
      return;
    }

    if (parsed.type !== "res" || typeof parsed.id !== "string") return;

    const pending = this.pending.get(parsed.id);
    if (!pending || pending.conn !== conn) return;
    this.pending.delete(parsed.id);
    clearTimeout(pending.timer);

    if (parsed.ok === true) {
      pending.resolve(parsed.result !== undefined ? parsed.result : parsed.payload);
      return;
    }

    const errObj = parsed.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>) : null;
    const rawCode = typeof errObj?.code === "string" ? errObj.code.trim() : "";
    const safeCode = SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : "";
    const safeMsg = sanitizeOpenClawErrorMessage(
      typeof parsed.error === "string" ? parsed.error : errObj?.message,
      "Inbound OpenClaw request failed",
    );
    pending.reject(new Error(safeCode && !safeMsg.startsWith(`${safeCode}:`) ? `${safeCode}: ${safeMsg}` : safeMsg));
  }
}
