import { randomUUID } from "node:crypto";
import WebSocket from "ws";

import {
  ChatExchangeScope,
  coerceChatEventPayload,
  executeChatExchange,
  sanitizeOpenClawErrorMessage,
} from "./chat-exchange.js";
import type {
  ChatSendAccepted,
  ChatSendParams,
  DispatchTaskParams,
  GatewayEventFrame,
  GatewayFrame,
  GatewayHelloOk,
  GatewayInspectionOptions,
  GatewayInspectionResult,
  GatewayResponseFrame,
  OpenClawClientConfig,
} from "./types.js";

type PendingRequest = {
  ws: WebSocket;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
};

type HandshakeState = {
  ws: WebSocket;
  started: boolean;
  timer: NodeJS.Timeout;
  resolve: (hello: GatewayHelloOk) => void;
  reject: (error: unknown) => void;
};

type EventListener = (event: GatewayEventFrame) => void;

const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const noopSocketError = () => {};

function rawDataToString(raw: WebSocket.RawData | string): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

export class OpenClawAdapter {
  private ws: WebSocket | null = null;
  private hello: GatewayHelloOk | null = null;
  private pending = new Map<string, PendingRequest>();
  private eventListeners = new Set<EventListener>();
  private handshake: HandshakeState | null = null;
  private connectPromise: Promise<GatewayHelloOk> | null = null;
  private chatScope = new ChatExchangeScope();
  private readonly socketDetachers = new WeakMap<WebSocket, () => void>();

  constructor(private readonly config: OpenClawClientConfig) {}

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.hello !== null;
  }

  get helloPayload(): GatewayHelloOk | null {
    return this.hello;
  }

  async connect(): Promise<GatewayHelloOk> {
    if (this.connected && this.hello) {
      return this.hello;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    if (this.ws) {
      this.teardownSocket(
        this.ws,
        new Error("OpenClaw stale connection replaced"),
        { closeSocket: true },
      );
    }

    const scope = new ChatExchangeScope();
    this.chatScope = scope;

    const promise = new Promise<GatewayHelloOk>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.config.url);
      } catch (err) {
        this.connectPromise = null;
        reject(
          err instanceof Error
            ? err
            : new Error(sanitizeOpenClawErrorMessage(err, "Failed to open OpenClaw WebSocket")),
        );
        return;
      }

      this.ws = ws;
      this.hello = null;

      this.handshake = {
        ws,
        started: false,
        timer: setTimeout(() => {
          this.teardownSocket(
            ws,
            new Error("Timed out waiting for OpenClaw connect.challenge"),
            { closeSocket: true },
          );
        }, this.config.requestTimeoutMs ?? 15_000),
        resolve,
        reject,
      };

      const onMessage = (raw: WebSocket.RawData) => {
        if (this.ws !== ws) return;
        this.handleRawMessage(ws, rawDataToString(raw));
      };

      const onClose = (code: number, reason: Buffer) => {
        if (this.ws !== ws) return;
        const safeReason = sanitizeOpenClawErrorMessage(reason.toString(), "");
        const suffix = safeReason ? `${code} ${safeReason}` : `${code}`;
        const error = new Error(
          this.hello
            ? `OpenClaw WebSocket closed: ${suffix}`
            : `OpenClaw handshake failed before connect completed: ${suffix}`,
        );
        this.teardownSocket(ws, error, { closeSocket: false }, scope);
      };

      const onError = (err: Error) => {
        if (this.ws !== ws) return;
        const safeMessage = sanitizeOpenClawErrorMessage(
          err,
          "OpenClaw WebSocket error",
        );
        this.teardownSocket(
          ws,
          new Error(safeMessage),
          { closeSocket: true },
          scope,
        );
      };

      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", onError);
      this.socketDetachers.set(ws, () => {
        ws.removeListener("message", onMessage);
        ws.removeListener("close", onClose);
        ws.removeListener("error", onError);
      });
    });

    if (this.ws && this.handshake) {
      this.connectPromise = promise;
    }
    return promise;
  }

  disconnect(code?: number, reason?: string): void {
    const activeWs = this.ws;
    const activeScope = this.chatScope;

    if (activeWs) {
      const err = this.handshake
        ? new Error("OpenClaw connection closed by client")
        : new Error("OpenClaw connection closed");
      this.teardownSocket(
        activeWs,
        err,
        { closeSocket: true, code, reason },
        activeScope,
      );
      return;
    }

    this.hello = null;
    this.connectPromise = null;
    if (this.handshake) {
      this.failHandshake(new Error("OpenClaw connection closed by client"));
    }
    const closedError = new Error("OpenClaw connection closed");
    this.rejectAllPending(closedError);
    activeScope.abortAll(closedError);
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async request<T>(method: string, params: unknown = {}): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("OpenClaw gateway is not connected");
    }
    return this.requestOnSocket<T>(ws, method, params);
  }

  async dispatchTask(
    params: DispatchTaskParams,
  ): Promise<{ runId?: string; status?: string }> {
    return this.request("agent", {
      message: params.message,
      agentId: params.agentId ?? "default",
      sessionKey: params.workspaceId,
      idempotencyKey: params.taskId,
      timeout: params.timeoutSeconds ?? 300,
    });
  }

  async sendChat(params: ChatSendParams): Promise<unknown> {
    const boundWs = this.ws;
    const boundScope = this.chatScope;

    return executeChatExchange({
      params,
      scope: boundScope,
      subscribe: (onChatPayload) =>
        this.onEvent((event) => {
          if (boundWs && this.ws !== boundWs) {
            return;
          }
          if (event.event !== "chat") {
            return;
          }
          const rawPayload =
            event.payload !== undefined
              ? event.payload
              : (event as { data?: unknown }).data;
          const payload = coerceChatEventPayload(rawPayload);
          if (payload) {
            onChatPayload(payload);
          }
        }),
      onDisconnect: (onClosed) => {
        if (boundWs && (this.ws !== boundWs || boundWs.readyState > WebSocket.OPEN)) {
          onClosed(new Error("OpenClaw connection closed"));
          return () => {};
        }
        return boundScope.registerAbort(onClosed);
      },
      send: () =>
        this.request<ChatSendAccepted>("chat.send", {
          sessionKey: params.sessionKey,
          message: params.message,
          idempotencyKey: params.idempotencyKey,
          deliver: params.deliver ?? false,
        }),
    });
  }

  async inspectGateway(
    options: GatewayInspectionOptions = {},
  ): Promise<GatewayInspectionResult> {
    const hello = this.hello ?? (await this.connect());
    const usageDays = options.usageDays ?? 7;

    const [agents, health, usageCost, config] = await Promise.all([
      this.request("agents.list", {}),
      this.request("health", {}),
      this.request("usage.cost", { days: usageDays }),
      this.request("config.get", {}),
    ]);

    const toolCall = options.toolCall
      ? await this.request("tools.invoke", {
          tool: options.toolCall.tool,
          input: options.toolCall.input ?? {},
        })
      : undefined;

    return {
      hello,
      agents,
      health,
      usageCost,
      config,
      ...(toolCall === undefined ? {} : { toolCall }),
    };
  }

  private requestOnSocket<T>(
    ws: WebSocket,
    method: string,
    params: unknown,
  ): Promise<T> {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("OpenClaw gateway is not connected"));
    }

    const id = randomUUID();
    const timeoutMs = this.config.requestTimeoutMs ?? 15_000;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.pending.get(id);
        if (current && current.ws === ws) {
          this.pending.delete(id);
        }
        reject(new Error(`OpenClaw request timed out: ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        ws,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      try {
        const frameText = JSON.stringify({ type: "req", id, method, params });
        ws.send(frameText, (err) => {
          if (!err) return;
          const entry = this.pending.get(id);
          if (!entry || entry.ws !== ws) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(
            new Error(
              sanitizeOpenClawErrorMessage(err, `OpenClaw send failed: ${method}`),
            ),
          );
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          err instanceof Error
            ? err
            : new Error(
                sanitizeOpenClawErrorMessage(err, `OpenClaw send failed: ${method}`),
              ),
        );
      }
    });
  }

  private handleRawMessage(ws: WebSocket, raw: string): void {
    if (this.ws !== ws) return;

    let parsed: GatewayFrame;
    try {
      parsed = JSON.parse(raw) as GatewayFrame;
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      return;
    }

    if (parsed.type === "event") {
      this.handleEventFrame(ws, parsed);
      return;
    }

    if (parsed.type === "res") {
      this.handleResponseFrame(ws, parsed);
    }
  }

  private handleEventFrame(ws: WebSocket, frame: GatewayEventFrame): void {
    if (this.ws !== ws) return;

    if (
      frame.event === "connect.challenge" &&
      this.handshake &&
      this.handshake.ws === ws &&
      !this.handshake.started
    ) {
      const payload =
        frame.payload && typeof frame.payload === "object"
          ? (frame.payload as { nonce?: unknown })
          : undefined;
      const nonce = typeof payload?.nonce === "string" ? payload.nonce : "";
      this.handshake.started = true;

      void this.sendConnect(ws, nonce)
        .then((hello) => {
          if (this.ws !== ws) return;
          this.hello = hello;
          this.resolveHandshake(ws, hello);
        })
        .catch((error) => {
          if (this.ws !== ws) return;
          this.teardownSocket(
            ws,
            error instanceof Error
              ? error
              : new Error(
                  sanitizeOpenClawErrorMessage(error, "OpenClaw connect failed"),
                ),
            { closeSocket: true },
          );
        });

      return;
    }

    for (const listener of [...this.eventListeners]) {
      listener(frame);
    }
  }

  private handleResponseFrame(ws: WebSocket, frame: GatewayResponseFrame): void {
    if (this.ws !== ws || typeof frame.id !== "string") {
      return;
    }

    const pending = this.pending.get(frame.id);
    if (!pending || pending.ws !== ws) {
      return;
    }

    this.pending.delete(frame.id);
    clearTimeout(pending.timer);

    if (frame.ok) {
      pending.resolve(frame.payload);
      return;
    }

    const rawCode =
      typeof frame.error?.code === "string" ? frame.error.code.trim() : "";
    const code = SAFE_ERROR_CODE_RE.test(rawCode)
      ? rawCode
      : "OPENCLAW_REQUEST_FAILED";
    const message = sanitizeOpenClawErrorMessage(
      frame.error?.message,
      "Unknown error",
    );

    pending.reject(new Error(`${code}: ${message}`));
  }

  private async sendConnect(
    ws: WebSocket,
    _nonce: string,
  ): Promise<GatewayHelloOk> {
    return this.requestOnSocket<GatewayHelloOk>(ws, "connect", {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: this.config.clientId ?? "gateway-client",
        version: this.config.clientVersion ?? "0.1.0",
        platform: this.config.clientPlatform ?? process.platform,
        mode: this.config.clientMode ?? "backend",
        instanceId: this.config.assistantId,
      },
      role: this.config.role ?? "operator",
      scopes: this.config.scopes ?? ["operator.admin"],
      device: undefined,
      caps: ["tool-events"],
      auth: {
        token: this.config.token,
      },
      userAgent: this.config.userAgent ?? "AIFutureCity-OpenClawAdapter/0.1.0",
      locale: this.config.locale ?? "zh-CN",
    });
  }

  private resolveHandshake(ws: WebSocket, hello: GatewayHelloOk): void {
    if (!this.handshake || this.handshake.ws !== ws) {
      return;
    }

    clearTimeout(this.handshake.timer);
    const current = this.handshake;
    this.handshake = null;
    this.connectPromise = null;
    current.resolve(hello);
  }

  private failHandshake(error: unknown, ws?: WebSocket): void {
    if (!this.handshake) {
      return;
    }
    if (ws && this.handshake.ws !== ws) {
      return;
    }

    clearTimeout(this.handshake.timer);
    const current = this.handshake;
    this.handshake = null;
    this.connectPromise = null;
    current.reject(error);
  }

  private teardownSocket(
    ws: WebSocket,
    error: Error,
    closeOpts: { closeSocket: boolean; code?: number; reason?: string },
    scope?: ChatExchangeScope,
  ): void {
    const isCurrent = this.ws === ws;
    const targetScope = scope ?? (isCurrent ? this.chatScope : undefined);

    if (isCurrent) {
      this.ws = null;
      this.hello = null;
      this.connectPromise = null;
    }

    const detach = this.socketDetachers.get(ws);
    if (detach) {
      this.socketDetachers.delete(ws);
      detach();
    }
    ws.on("error", noopSocketError);

    if (closeOpts.closeSocket) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(closeOpts.code, closeOpts.reason);
        } else if (ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
      } catch {
        // ignore close errors on tearing down socket
      }
    }

    this.failHandshake(error, ws);
    this.rejectPendingForSocket(ws, error);
    targetScope?.abortAll(error);
  }

  private rejectPendingForSocket(ws: WebSocket, error: Error): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.ws === ws) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}
