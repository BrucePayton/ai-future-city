import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

import { OpenClawAdapter } from "./client.js";

const CONNECT_TIMEOUT_MS = 15_000;
const REGISTER_TIMEOUT_MS = 15_000;
const KEEPALIVE_MS = 20_000;
const WATCHDOG_MS = 1_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

const PERMANENT_CODES = new Set([1003, 1008, 4000, 4001, 4003, 4004, 4009]);
const PERMANENT_REASON_RE =
  /\b(replaced|superseded|duplicate|conflict|unauthorized|forbidden|invalid\s+(?:or\s+missing\s+)?token|revoked)\b/iu;
const PERMANENT_AUTH_RE =
  /\bUnexpected server response:\s*(?:401|403)\b|^(?:UNAUTHORIZED|FORBIDDEN|AUTH_FAILED|INVALID_TOKEN)\b|\b(?:1008|4000|4001|4003|4009)\b/iu;

export type InboundBridgeConfig = {
  gatewayUrl: string;
  inboundToken: string;
  localOpenClawUrl: string;
  localToken: string;
  assistantId: string;
  defaultAgentId: string;
  signal?: AbortSignal;
};

type CycleResult = { permanent: boolean; aborted?: boolean; reason: string };

export async function runOpenClawInboundBridge(cfg: InboundBridgeConfig): Promise<boolean> {
  const secrets = [cfg.inboundToken, cfg.localToken].filter(Boolean);
  let attempt = 0;

  while (!cfg.signal?.aborted) {
    const adapter = new OpenClawAdapter({
      url: cfg.localOpenClawUrl,
      token: cfg.localToken,
      assistantId: cfg.assistantId,
      requestTimeoutMs: CONNECT_TIMEOUT_MS,
    });
    const res = await runCycle(cfg, adapter, secrets, () => {
      attempt = 0;
    });
    if (cfg.signal?.aborted || res.aborted) return true;
    if (res.permanent) {
      console.error(`[openclaw-inbound-bridge] Permanent stop: ${res.reason}`);
      return false;
    }
    const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt++, 10));
    const waitMs = Math.round(exp * (0.5 + Math.random() * 0.5));
    console.warn(`[openclaw-inbound-bridge] ${res.reason}; retry in ${waitMs}ms`);
    try {
      await delay(waitMs, undefined, { signal: cfg.signal });
    } catch {
      return true;
    }
  }
  return true;
}

async function runCycle(
  cfg: InboundBridgeConfig,
  adapter: OpenClawAdapter,
  secrets: string[],
  onRegistered: () => void,
): Promise<CycleResult> {
  const isConnected = (): boolean => adapter.connected;
  if (cfg.signal?.aborted) return { permanent: false, aborted: true, reason: "Aborted" };
  const abortConnect = (): void => {
    try {
      adapter.disconnect(1000, "Aborted");
    } catch {}
  };
  cfg.signal?.addEventListener("abort", abortConnect, { once: true });
  try {
    await adapter.connect();
  } catch (err) {
    adapter.disconnect();
    if (cfg.signal?.aborted) return { permanent: false, aborted: true, reason: "Aborted" };
    return {
      permanent: PERMANENT_AUTH_RE.test(errMsg(err)),
      reason: `Local OpenClaw failed: ${clean(err, secrets)}`,
    };
  } finally {
    cfg.signal?.removeEventListener("abort", abortConnect);
  }
  if (cfg.signal?.aborted) {
    adapter.disconnect(1000, "Aborted");
    return { permanent: false, aborted: true, reason: "Aborted" };
  }

  let gw: WebSocket;
  try {
    gw = new WebSocket(cfg.gatewayUrl, { handshakeTimeout: CONNECT_TIMEOUT_MS });
  } catch (err) {
    adapter.disconnect();
    return { permanent: true, reason: `Invalid gateway URL: ${clean(err, secrets)}` };
  }

  return new Promise<CycleResult>((resolve) => {
    let done = false;
    let registered = false;
    let regTimer: NodeJS.Timeout | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    let unsub: (() => void) | undefined;
    let keepalive: NodeJS.Timeout | undefined;

    const finish = (result: CycleResult, closeCode = 1000): void => {
      if (done) return;
      done = true;
      clearTimeout(regTimer);
      clearInterval(watchdog);
      clearInterval(keepalive);
      unsub?.();
      cfg.signal?.removeEventListener("abort", onAbort);
      try {
        adapter.disconnect(1000, "Cycle closed");
      } catch {}
      gw.on("error", () => {});
      try {
        if (gw.readyState === WebSocket.OPEN) gw.close(closeCode);
        else if (gw.readyState === WebSocket.CONNECTING) gw.terminate();
      } catch {
        gw.terminate();
      }
      resolve(result);
    };

    const onAbort = (): void => finish({ permanent: false, aborted: true, reason: "Aborted" });
    if (cfg.signal?.aborted) {
      onAbort();
      return;
    }
    regTimer = setTimeout(
      () => finish({ permanent: false, reason: "Gateway register timed out" }, 1001),
      REGISTER_TIMEOUT_MS,
    );
    watchdog = setInterval(() => {
      if (!isConnected()) finish({ permanent: false, reason: "Local OpenClaw disconnected" }, 1001);
    }, WATCHDOG_MS);
    cfg.signal?.addEventListener("abort", onAbort, { once: true });

    const send = (frame: Record<string, unknown>): void => {
      if (!done && gw.readyState === WebSocket.OPEN) {
        try {
          gw.send(JSON.stringify(frame));
        } catch {}
      }
    };

    gw.on("open", () => {
      if (done) return;
      if (!isConnected()) return finish({ permanent: false, reason: "Local OpenClaw lost" }, 1001);
      send({
        type: "register",
        token: cfg.inboundToken,
        assistantId: cfg.assistantId,
        defaultAgentId: cfg.defaultAgentId,
      });
    });

    gw.on("message", (raw) => {
      if (done) return;
      let msg: Record<string, unknown>;
      try {
        const p: unknown = JSON.parse(String(raw));
        if (!p || typeof p !== "object" || Array.isArray(p)) return;
        msg = p as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "register_error") {
        return finish({
          permanent: true,
          reason: `Gateway rejected register: ${clean(msg.error ?? "rejected", secrets)}`,
        });
      }
      if (msg.type === "register_ok") {
        if (registered) return;
        if (!isConnected()) return finish({ permanent: false, reason: "Local OpenClaw lost" }, 1001);
        registered = true;
        clearTimeout(regTimer);
        onRegistered();
        console.log(`[openclaw-inbound-bridge] Registered as ${cfg.assistantId}`);

        unsub = adapter.onEvent((frame) => {
          if (done || !registered || !isConnected() || typeof frame.event !== "string") return;
          send({ type: "event", event: frame.event, payload: frame.payload ?? (frame as { data?: unknown }).data });
        });
        keepalive = setInterval(() => {
          if (!done && isConnected() && gw.readyState === WebSocket.OPEN) gw.pong();
        }, KEEPALIVE_MS);
        return;
      }

      if (!registered || msg.type !== "req" || typeof msg.id !== "string" || typeof msg.method !== "string") return;
      if (!isConnected()) return finish({ permanent: false, reason: "Local OpenClaw disconnected" }, 1001);

      const { id, method, params } = msg;
      void forward(adapter, cfg.defaultAgentId, method, params).then(
        (payload) => {
          if (!done && registered && isConnected()) send({ type: "res", id, ok: true, payload });
        },
        (err) => {
          if (!done && registered) {
            send({ type: "res", id, ok: false, error: { code: "BRIDGE_ERROR", message: clean(err, secrets) } });
          }
          if (!isConnected()) finish({ permanent: false, reason: "Local OpenClaw lost on request" }, 1001);
        },
      );
    });

    gw.on("error", (err) => {
      if (done) return;
      const permanent = /\bUnexpected server response:\s*(?:401|403)\b/iu.test(errMsg(err));
      finish({ permanent, reason: `Gateway error: ${clean(err, secrets)}` }, 1001);
    });
    gw.on("close", (code, buf) => {
      if (done) return;
      const reason = buf.toString("utf8");
      const permanent = PERMANENT_CODES.has(code) || PERMANENT_REASON_RE.test(reason);
      finish({ permanent, reason: `Gateway closed (${code}${reason.trim() ? `: ${clean(reason, secrets)}` : ""})` });
    });
  });
}

function forward(adapter: OpenClawAdapter, defaultAgentId: string, method: string, params: unknown): Promise<unknown> {
  if (method !== "agent") return adapter.request(method, params ?? {});
  const p = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  return adapter.dispatchTask({
    message: typeof p.message === "string" ? p.message : "",
    agentId: typeof p.agentId === "string" && p.agentId.trim() ? p.agentId : defaultAgentId,
    workspaceId: typeof p.sessionKey === "string" && p.sessionKey.trim() ? p.sessionKey : "workspace-demo",
    taskId: typeof p.idempotencyKey === "string" && p.idempotencyKey.trim() ? p.idempotencyKey : randomUUID(),
    timeoutSeconds: typeof p.timeout === "number" && p.timeout > 0 ? p.timeout : 60,
  });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

function clean(input: unknown, secrets: string[]): string {
  let out = errMsg(input);
  for (const s of secrets) {
    if (s) out = out.replaceAll(s, "[REDACTED]").replaceAll(encodeURIComponent(s), "[REDACTED]");
  }
  return out
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/([?&](?:token|access_token|api_key|auth|secret|key)=)[^&\s]+/giu, "$1[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 180) || "Error";
}
