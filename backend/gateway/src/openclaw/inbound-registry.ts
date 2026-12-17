import { randomUUID } from "node:crypto";

import type WebSocket from "ws";

export type InboundConnection = {
  socket: WebSocket;
  assistantId: string;
  defaultAgentId: string;
  registeredAt: number;
  lastSeenAt: number;
  tenantId?: string;
};

type PendingRequest = {
  targetId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type InboundEventFrame = {
  type: "event";
  event: string;
  data?: unknown;
  assistantId?: string;
};

export type InboundOpenClawRegistryOptions = {
  onConnectionClosed?: (assistantId: string) => void;
  /** Optional custom token verifier (e.g. HS256 JWT verifier) in addition to `validTokens`. */
  verifyToken?: (token: string) => { ok: boolean; tenantId?: string };
};

/**
 * Multi-connection registry for OpenClaw "inbound" connections.
 * Stores active bridges in `Map<string, InboundConnection>` indexed by `assistantId`
 * so multiple simultaneous nodes/assistants never kick each other out.
 */
export class InboundOpenClawRegistry {
  private readonly connections = new Map<string, InboundConnection>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<(frame: InboundEventFrame) => void>();
  private readonly onConnectionClosed?: (assistantId: string) => void;
  private readonly verifyToken?: (token: string) => {
    ok: boolean;
    tenantId?: string;
  };

  constructor(
    private readonly validTokens: Set<string>,
    options?: InboundOpenClawRegistryOptions,
  ) {
    this.onConnectionClosed = options?.onConnectionClosed;
    this.verifyToken = options?.verifyToken;
  }

  get connected(): boolean {
    return this.current !== null;
  }

  get size(): number {
    return this.list().length;
  }

  /** First active connection in insertion order (backward-compatible default). */
  get current(): InboundConnection | null {
    for (const [id, conn] of this.connections.entries()) {
      if (conn.socket.readyState === 1) {
        return conn;
      }
      if (conn.socket.readyState > 1) {
        this.connections.delete(id);
      }
    }
    return null;
  }

  get(targetId: string): InboundConnection | null {
    const conn = this.connections.get(targetId);
    if (!conn || conn.socket.readyState !== 1) return null;
    return conn;
  }

  list(): InboundConnection[] {
    const active: InboundConnection[] = [];
    for (const [id, conn] of this.connections.entries()) {
      if (conn.socket.readyState === 1) {
        active.push(conn);
      } else if (conn.socket.readyState > 1) {
        this.connections.delete(id);
      }
    }
    return active;
  }

  isTokenValid(token: string): { ok: boolean; tenantId?: string } {
    if (!token || typeof token !== "string") {
      return { ok: false };
    }
    const trimmed = token.trim();
    if (!trimmed) {
      return { ok: false };
    }
    if (this.validTokens.has(trimmed)) {
      return { ok: true };
    }
    if (this.verifyToken) {
      return this.verifyToken(trimmed);
    }
    return { ok: false };
  }

  /**
   * Register an inbound connection under `assistantId` (defaults to `"aifc-gateway"`).
   * Only replaces an existing socket when the **same `assistantId`** re-registers;
   * sibling connections with different IDs remain untouched.
   */
  register(
    socket: WebSocket,
    token: string,
    assistantId?: string,
    defaultAgentId?: string,
  ): { ok: true; assistantId: string; tenantId?: string } | { ok: false; error: string } {
    const tokenCheck = this.isTokenValid(token);
    if (!tokenCheck.ok) {
      return { ok: false, error: "Invalid or missing token" };
    }

    const resolvedId =
      typeof assistantId === "string" && assistantId.trim()
        ? assistantId.trim()
        : "aifc-gateway";

    // Only replace if the SAME assistantId already has an open connection
    const existing = this.connections.get(resolvedId);
    if (existing && existing.socket !== socket) {
      this.evictConnection(resolvedId, existing.socket, false);
    }

    const now = Date.now();
    const conn: InboundConnection = {
      socket,
      assistantId: resolvedId,
      defaultAgentId:
        typeof defaultAgentId === "string" && defaultAgentId.trim()
          ? defaultAgentId.trim()
          : "default",
      registeredAt: now,
      lastSeenAt: now,
      tenantId: tokenCheck.tenantId,
    };
    this.connections.set(resolvedId, conn);

    socket.on("message", (raw) => this.handleMessage(resolvedId, raw));
    socket.on("pong", () => {
      const current = this.connections.get(resolvedId);
      if (current && current.socket === socket) {
        current.lastSeenAt = Date.now();
      }
    });
    socket.on("close", () => this.handleSocketDisconnect(resolvedId, socket));
    socket.on("error", () => this.handleSocketDisconnect(resolvedId, socket));

    return {
      ok: true,
      assistantId: resolvedId,
      tenantId: tokenCheck.tenantId,
    };
  }

  /**
   * Send an RPC request to `targetId` (or the first active inbound connection when `targetId` is omitted).
   */
  async request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    targetId?: string,
  ): Promise<T> {
    const conn = targetId ? this.get(targetId) : this.current;
    if (!conn) {
      if (targetId) {
        throw new Error(
          `Inbound connection "${targetId}" is not online.`,
        );
      }
      throw new Error(
        "No inbound OpenClaw connection. Connect a bridge to /ws/openclaw-inbound.",
      );
    }

    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Inbound OpenClaw request timed out (${conn.assistantId}): ${method}`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        targetId: conn.assistantId,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });

      conn.socket.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  onEvent(listener: (frame: InboundEventFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  disconnect(targetId: string): void {
    const existing = this.connections.get(targetId);
    if (!existing) return;
    this.evictConnection(targetId, existing.socket, true);
  }

  closeAll(): void {
    for (const [id, conn] of [...this.connections.entries()]) {
      this.evictConnection(id, conn.socket, false);
    }
  }

  private handleMessage(
    assistantId: string,
    raw: Buffer | ArrayBuffer | Buffer[],
  ): void {
    const current = this.connections.get(assistantId);
    if (current) {
      current.lastSeenAt = Date.now();
    }

    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    let parsed: {
      type?: string;
      id?: string;
      ok?: boolean;
      result?: unknown;
      payload?: unknown;
      error?: { code?: string; message?: string } | string;
      event?: string;
      data?: unknown;
    };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return;
    }

    if (parsed.type === "event") {
      const eventData =
        parsed.data !== undefined ? parsed.data : parsed.payload;
      for (const cb of this.eventListeners) {
        cb({
          type: "event",
          event: parsed.event ?? "",
          data: eventData,
          assistantId,
        });
      }
      return;
    }

    if (parsed.type !== "res" || typeof parsed.id !== "string") return;

    const pending = this.pending.get(parsed.id);
    if (!pending) return;

    this.pending.delete(parsed.id);
    clearTimeout(pending.timer);

    if (parsed.ok) {
      // Compatible with both Node Bridge (`result`) and legacy OpenClaw (`payload`)
      const resolvedValue =
        parsed.result !== undefined ? parsed.result : parsed.payload;
      pending.resolve(resolvedValue);
    } else {
      const errMessage =
        typeof parsed.error === "string"
          ? parsed.error
          : parsed.error?.message ?? "Inbound OpenClaw request failed";
      pending.reject(new Error(errMessage));
    }
  }

  private handleSocketDisconnect(assistantId: string, socket: WebSocket): void {
    const current = this.connections.get(assistantId);
    // Ignore stale close/error events from an already-replaced socket
    if (!current || current.socket !== socket) {
      return;
    }
    this.evictConnection(assistantId, socket, true);
  }

  private evictConnection(
    assistantId: string,
    socket: WebSocket,
    notifyClosed: boolean,
  ): void {
    const current = this.connections.get(assistantId);
    if (current && current.socket === socket) {
      this.connections.delete(assistantId);
    }
    socket.removeAllListeners();
    try {
      if (socket.readyState === 0 || socket.readyState === 1) {
        socket.terminate();
      }
    } catch {
      // ignore
    }

    for (const [reqId, pending] of this.pending.entries()) {
      if (pending.targetId === assistantId) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(`Inbound OpenClaw connection closed (${assistantId})`),
        );
        this.pending.delete(reqId);
      }
    }

    if (notifyClosed && this.onConnectionClosed) {
      this.onConnectionClosed(assistantId);
    }
  }
}
