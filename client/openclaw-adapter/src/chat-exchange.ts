import type { ChatEventPayload, ChatSendAccepted, ChatSendParams } from "./types.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_EARLY_EVENTS = 128;
const MAX_ERROR_LENGTH = 240;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type ChatExchangeOptions = {
  params: ChatSendParams;
  scope?: ChatExchangeScope;
  subscribe: (onEvent: (payload: ChatEventPayload) => void) => () => void;
  onDisconnect?: (onClosed: (error: Error) => void) => () => void;
  send: () => Promise<ChatSendAccepted | undefined> | ChatSendAccepted | undefined;
  timeoutMessage?: string;
};

type ActiveRecord = { overlapped: boolean; onOverlap: () => void };

export class ChatExchangeScope {
  private readonly sessions = new Map<string, Map<symbol, ActiveRecord>>();
  private readonly aborts = new Set<(error: Error) => void>();

  registerAbort(onAbort: (error: Error) => void): () => void {
    this.aborts.add(onAbort);
    return () => { this.aborts.delete(onAbort); };
  }

  abortAll(error: Error): void {
    const callbacks = [...this.aborts];
    this.aborts.clear();
    this.sessions.clear();
    for (const cb of callbacks) cb(error);
  }

  trackSession(bucket: string, id: symbol, onOverlap: () => void) {
    let slot = this.sessions.get(bucket);
    if (!slot) this.sessions.set(bucket, (slot = new Map()));
    const peers = [...slot.values()];
    const record: ActiveRecord = { overlapped: peers.length > 0, onOverlap };
    slot.set(id, record);
    for (const peer of peers) {
      if (!peer.overlapped) {
        peer.overlapped = true;
        peer.onOverlap();
      }
    }
    return {
      isOverlapped: () => record.overlapped,
      release: () => {
        const cur = this.sessions.get(bucket);
        if (!cur) return;
        cur.delete(id);
        if (cur.size === 0) this.sessions.delete(bucket);
      },
    };
  }
}

export function parseCanonicalAgentSessionKey(key: string): { agentId: string; rawKey: string } | null {
  if (!key.startsWith("agent:")) return null;
  const idx = key.indexOf(":", 6);
  if (idx <= 6) return null;
  const agentId = key.slice(6, idx);
  const rawKey = key.slice(idx + 1);
  return !agentId || !rawKey || agentId !== agentId.trim() || /\s/.test(agentId) ? null : { agentId, rawKey };
}

export function isMatchingChatSessionKey(eventKey: string | undefined, requestedKey: string): boolean {
  if (!eventKey || !requestedKey) return false;
  if (eventKey === requestedKey) return true;
  if (parseCanonicalAgentSessionKey(requestedKey)) return false;
  return parseCanonicalAgentSessionKey(eventKey)?.rawKey === requestedKey;
}

export function toSessionBucketKey(sessionKey: string): string {
  return parseCanonicalAgentSessionKey(sessionKey)?.rawKey ?? sessionKey;
}

export function coerceChatEventPayload(raw: unknown): ChatEventPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as { sessionKey?: unknown; runId?: unknown; state?: unknown };
  if (candidate.sessionKey !== undefined && typeof candidate.sessionKey !== "string") return null;
  if (candidate.runId !== undefined && typeof candidate.runId !== "string") return null;
  if (candidate.state !== undefined && typeof candidate.state !== "string") return null;
  return raw as ChatEventPayload;
}

export function extractChatText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const msg = message as { content?: unknown; text?: unknown };
  if (typeof msg.text === "string") return msg.text;
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content.map((entry) => {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return "";
    const { type, text } = entry as { type?: unknown; text?: unknown };
    return (type === undefined || type === "text" || type === "output_text") && typeof text === "string" ? text : "";
  }).join("");
}

export function sanitizeOpenClawErrorMessage(error: unknown, fallback = "OpenClaw operation failed"): string {
  const raw = typeof error === "string"
    ? error
    : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
  const cleaned = raw
    .replace(/\bBearer\s+[^\s,;'"`]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(deviceToken|accessToken|refreshToken|apiKey|api_key|token|secret|password|authorization)\s*([:=])\s*([^\s,;&'"`]+)/gi, "$1$2[REDACTED]")
    .replace(/"(deviceToken|accessToken|refreshToken|apiKey|api_key|token|secret|password|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_ERROR_LENGTH ? `${cleaned.slice(0, MAX_ERROR_LENGTH)}...` : cleaned;
}

const normalizeRunId = (v: unknown): string | undefined => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > 0 ? s : undefined;
};

const isTerminal = (s?: string) => s === "final" || s === "aborted" || s === "error";

function pushBounded(buffer: ChatEventPayload[], payload: ChatEventPayload): void {
  if (buffer.length >= MAX_EARLY_EVENTS) {
    const dropIdx = buffer.findIndex((item) => !isTerminal(item.state));
    if (dropIdx !== -1) buffer.splice(dropIdx, 1);
    else if (isTerminal(payload.state)) buffer.shift();
    else return;
  }
  buffer.push(payload);
}

export function executeChatExchange(options: ChatExchangeOptions): Promise<unknown> {
  const { params } = options;
  const scope = options.scope ?? new ChatExchangeScope();
  const bucket = toSessionBucketKey(params.sessionKey);
  const id = Symbol("chat-exchange");

  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let acceptedSettled = false;
    let activeRunId: string | undefined;
    const earlyEvents: ChatEventPayload[] = [];
    const cleanups: Array<() => void> = [];

    const cleanup = () => {
      earlyEvents.length = 0;
      while (cleanups.length > 0) cleanups.pop()!();
    };
    const toErr = (err: unknown) => (err instanceof Error ? err : new Error(sanitizeOpenClawErrorMessage(err)));
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(toErr(err));
    };

    const tracker = scope.trackSession(bucket, id, () => {
      if (!settled && acceptedSettled && activeRunId === undefined) {
        fail(new Error("Concurrent OpenClaw chat exchange requires runId correlation"));
      }
    });
    cleanups.push(tracker.release);

    const timeoutMs = typeof params.completionTimeoutMs === "number" && Number.isFinite(params.completionTimeoutMs)
      ? Math.max(0, params.completionTimeoutMs)
      : DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(
      () => fail(new Error(options.timeoutMessage ?? "Timed out waiting for OpenClaw chat final event")),
      timeoutMs,
    );
    cleanups.push(() => clearTimeout(timer), scope.registerAbort(fail));

    if (options.onDisconnect) {
      const unsub = options.onDisconnect(fail);
      if (settled) return unsub();
      cleanups.push(unsub);
    }

    const sessionAllows = (eventKey?: string) => !eventKey || isMatchingChatSessionKey(eventKey, params.sessionKey);

    const deliver = (payload: ChatEventPayload) => {
      if (settled) return;
      if (payload.state === "delta") {
        const text = extractChatText(payload.message);
        if (text && params.onDelta) {
          try { params.onDelta(text, payload); } catch (err) { fail(err); }
        }
      } else if (payload.state === "final") {
        settled = true;
        cleanup();
        if (params.onFinal) {
          try { params.onFinal(payload.message, payload); } catch (err) { return reject(toErr(err)); }
        }
        resolve(payload.message);
      } else if (payload.state === "aborted") {
        const rawId = normalizeRunId(payload.runId) ?? activeRunId;
        fail(new Error(`OpenClaw chat run aborted${rawId && SAFE_ID_RE.test(rawId) ? `: ${rawId}` : ""}`));
      } else if (payload.state === "error") {
        fail(new Error("OpenClaw chat error"));
      }
    };

    const matches = (payload: ChatEventPayload): boolean => {
      const eventRunId = normalizeRunId(payload.runId);
      if (eventRunId !== undefined) {
        return activeRunId !== undefined && eventRunId === activeRunId && sessionAllows(payload.sessionKey);
      }
      return activeRunId === undefined && !tracker.isOverlapped() &&
        isMatchingChatSessionKey(payload.sessionKey, params.sessionKey);
    };

    const unsubEvent = options.subscribe((payload) => {
      if (settled) return;
      if (!acceptedSettled) {
        const allow = normalizeRunId(payload.runId) !== undefined
          ? sessionAllows(payload.sessionKey)
          : isMatchingChatSessionKey(payload.sessionKey, params.sessionKey);
        if (allow) pushBounded(earlyEvents, payload);
        return;
      }
      if (matches(payload)) deliver(payload);
    });
    if (settled) return unsubEvent();
    cleanups.push(unsubEvent);

    let sendPromise: Promise<ChatSendAccepted | undefined>;
    try {
      sendPromise = Promise.resolve(options.send());
    } catch (err) {
      return fail(err);
    }

    sendPromise.then((accepted) => {
      if (settled) return;
      acceptedSettled = true;
      activeRunId = accepted && typeof accepted === "object" ? normalizeRunId(accepted.runId) : undefined;
      if (activeRunId === undefined && tracker.isOverlapped()) {
        return fail(new Error("Concurrent OpenClaw chat exchange requires runId correlation"));
      }
      for (const item of earlyEvents.splice(0, earlyEvents.length)) {
        if (settled) break;
        if (matches(item)) deliver(item);
      }
    }, fail);
  });
}
