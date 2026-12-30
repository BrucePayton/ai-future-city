import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import {
  createDefaultProviderProxyConfig,
  DEFAULT_CC_SWITCH_PROXY_URL,
  mapDialectToProviderAppType,
  type AgentDialectId,
  type DispatchProviderRoute,
  type DispatchProviderRouteUpstream,
  type LocalCcSwitchDiscovery,
  type ProviderAppType,
  type ProviderCircuitStatus,
  type ProviderHealthSnapshot,
  type ProviderProxyConfig,
} from "@aifc/protocol";
import {
  isLoopbackHost,
  probeLocalProxyReachable,
} from "./cc-switch-detector.js";

const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const MAX_USAGE_SAMPLE_CHARS = 65_536;

// Baseline token pricing fallback ($3 / 1M input tokens, $15 / 1M output tokens, $5 / 1M total tokens)
const DEFAULT_INPUT_TOKEN_USD = 3 / 1_000_000;
const DEFAULT_OUTPUT_TOKEN_USD = 15 / 1_000_000;
const DEFAULT_TOTAL_TOKEN_USD = 5 / 1_000_000;

const RESERVED_CHILD_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "GEMINI_API_BASE",
  "GEMINI_API_KEY",
]);

function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
}

function safeTokenEquals(expected: string, actual: string | undefined): boolean {
  if (!actual) {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function extractIncomingProxyToken(
  req: http.IncomingMessage,
  parsedUrl: URL,
): string | undefined {
  const custom = req.headers["x-aifc-proxy-token"];
  if (typeof custom === "string" && custom.trim()) {
    return custom.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const googKey = req.headers["x-goog-api-key"];
  if (typeof googKey === "string" && googKey.trim()) {
    return googKey.trim();
  }
  const queryKey = parsedUrl.searchParams.get("key");
  if (queryKey?.trim()) {
    return queryKey.trim();
  }
  return undefined;
}

function sanitizeUpstreamExtraEnv(
  extraEnv?: Record<string, string>,
): Record<string, string> {
  if (!extraEnv) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraEnv)) {
    if (
      typeof value === "string" &&
      /^[A-Z][A-Z0-9_]{1,79}$/.test(key) &&
      !RESERVED_CHILD_ENV_KEYS.has(key) &&
      !key.startsWith("AIFC_")
    ) {
      out[key] = value;
    }
  }
  return out;
}

export function buildDialectProxyEnv(params: {
  dialect: string;
  proxyOrigin: string;
  scopedProxyToken?: string;
  mode: "gateway_profile" | "cc_switch_proxy";
  extraEnv?: Record<string, string>;
}): Record<string, string | undefined> {
  const origin = params.proxyOrigin.replace(/\/+$/, "");
  const env: Record<string, string | undefined> = {
    ...sanitizeUpstreamExtraEnv(params.extraEnv),
  };

  const isLocalGatewayProxy = params.mode === "gateway_profile";
  const token = params.scopedProxyToken || "cc-switch-local";

  switch (params.dialect) {
    case "claude-code":
    case "claude": {
      env.ANTHROPIC_BASE_URL = isLocalGatewayProxy
        ? `${origin}/anthropic`
        : origin;
      if (isLocalGatewayProxy) {
        env.ANTHROPIC_API_KEY = token;
        env.ANTHROPIC_AUTH_TOKEN = undefined;
      } else if (
        !process.env.ANTHROPIC_API_KEY &&
        !process.env.ANTHROPIC_AUTH_TOKEN
      ) {
        env.ANTHROPIC_API_KEY = token;
      }
      break;
    }
    case "gemini":
    case "antigravity": {
      env.GEMINI_API_BASE = isLocalGatewayProxy ? `${origin}/gemini` : origin;
      if (isLocalGatewayProxy || !process.env.GEMINI_API_KEY) {
        env.GEMINI_API_KEY = token;
      }
      break;
    }
    case "codex":
    case "aider":
    case "openclaw":
    case "deepseek-harness":
    default: {
      env.OPENAI_BASE_URL = isLocalGatewayProxy ? `${origin}/openai` : origin;
      if (isLocalGatewayProxy || !process.env.OPENAI_API_KEY) {
        env.OPENAI_API_KEY = token;
      }
      break;
    }
  }

  return env;
}

function buildTargetUpstreamUrl(
  upstreamBaseUrl: string,
  incomingUrl: URL,
  scopedProxyToken: string,
): { url: URL; dialectPrefix?: "anthropic" | "openai" | "gemini" } {
  const base = new URL(upstreamBaseUrl);
  let subPath = incomingUrl.pathname || "/";
  let dialectPrefix: "anthropic" | "openai" | "gemini" | undefined;

  const prefixMatch = /^\/(anthropic|openai|gemini)(?=\/|$)(.*)$/.exec(subPath);
  if (prefixMatch) {
    dialectPrefix = prefixMatch[1] as "anthropic" | "openai" | "gemini";
    subPath = prefixMatch[2] || "/";
  }
  if (!subPath.startsWith("/")) {
    subPath = "/" + subPath;
  }

  const basePath = base.pathname.replace(/\/+$/, "");
  if (
    basePath.endsWith("/v1") &&
    (subPath === "/v1" || subPath.startsWith("/v1/"))
  ) {
    base.pathname = basePath + subPath.slice(3);
  } else {
    base.pathname = (basePath || "") + (subPath === "/" && basePath ? "" : subPath);
  }
  if (!base.pathname) {
    base.pathname = "/";
  }

  base.search = incomingUrl.search;
  if (
    base.searchParams.has("key") &&
    safeTokenEquals(scopedProxyToken, base.searchParams.get("key") ?? undefined)
  ) {
    base.searchParams.delete("key");
  }

  return { url: base, dialectPrefix };
}

function parseUsageFromJsonObject(
  obj: unknown,
): {
  explicitCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
} | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  const record = obj as Record<string, unknown>;
  const usage =
    record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
      ? (record.usage as Record<string, unknown>)
      : record;

  const rawCost =
    usage.cost_usd ??
    usage.total_cost_usd ??
    record.cost_usd ??
    record.total_cost_usd;
  const explicitCostUsd =
    typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
      ? rawCost
      : undefined;

  const rawIn = usage.input_tokens ?? usage.prompt_tokens;
  const inputTokens =
    typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn >= 0
      ? rawIn
      : undefined;

  const rawOut = usage.output_tokens ?? usage.completion_tokens;
  const outputTokens =
    typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut >= 0
      ? rawOut
      : undefined;

  const rawTotal = usage.total_tokens;
  const totalTokens =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
      ? rawTotal
      : undefined;

  if (
    explicitCostUsd === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return null;
  }

  return { explicitCostUsd, inputTokens, outputTokens, totalTokens };
}

function estimateResponseCostUsd(
  upstream: DispatchProviderRouteUpstream,
  headers: http.IncomingHttpHeaders,
  sampledBody: string,
): number {
  const multiplier =
    upstream.costMultiplier !== undefined &&
    Number.isFinite(upstream.costMultiplier) &&
    upstream.costMultiplier > 0
      ? upstream.costMultiplier
      : 1.0;

  const headerCostRaw =
    headers["x-aifc-cost-usd"] ?? headers["x-provider-cost-usd"];
  if (typeof headerCostRaw === "string") {
    const parsedHeaderCost = Number(headerCostRaw.trim());
    if (Number.isFinite(parsedHeaderCost) && parsedHeaderCost >= 0) {
      return parsedHeaderCost * multiplier;
    }
  }

  const trimmed = sampledBody.trim();
  if (!trimmed) {
    return 0;
  }

  let explicitCostUsd: number | undefined;
  let maxInputTokens = 0;
  let maxOutputTokens = 0;
  let maxTotalTokens = 0;
  let foundUsage = false;

  const inspectParsed = (parsed: unknown) => {
    const extracted = parseUsageFromJsonObject(parsed);
    if (!extracted) return;
    foundUsage = true;
    if (extracted.explicitCostUsd !== undefined) {
      explicitCostUsd = Math.max(explicitCostUsd ?? 0, extracted.explicitCostUsd);
    }
    if (extracted.inputTokens !== undefined) {
      maxInputTokens = Math.max(maxInputTokens, extracted.inputTokens);
    }
    if (extracted.outputTokens !== undefined) {
      maxOutputTokens = Math.max(maxOutputTokens, extracted.outputTokens);
    }
    if (extracted.totalTokens !== undefined) {
      maxTotalTokens = Math.max(maxTotalTokens, extracted.totalTokens);
    }
  };

  if (trimmed.startsWith("{")) {
    try {
      inspectParsed(JSON.parse(trimmed));
    } catch {
      // Fall through to SSE line scan
    }
  }

  if (!foundUsage) {
    for (const line of trimmed.split("\n")) {
      const clean = line.trim();
      if (!clean.startsWith("data:")) continue;
      const payload = clean.slice(5).trim();
      if (!payload || payload === "[DONE]" || !payload.startsWith("{")) continue;
      try {
        inspectParsed(JSON.parse(payload));
      } catch {
        // Ignore partial chunk lines
      }
    }
  }

  if (!foundUsage) {
    return 0;
  }
  if (explicitCostUsd !== undefined) {
    return explicitCostUsd * multiplier;
  }
  if (maxInputTokens > 0 || maxOutputTokens > 0) {
    return (
      (maxInputTokens * DEFAULT_INPUT_TOKEN_USD +
        maxOutputTokens * DEFAULT_OUTPUT_TOKEN_USD) *
      multiplier
    );
  }
  if (maxTotalTokens > 0) {
    return maxTotalTokens * DEFAULT_TOTAL_TOKEN_USD * multiplier;
  }
  return 0;
}

// ============================================================================
// Circuit Breaker & Budget Health State Machine
// ============================================================================

interface InternalProviderState {
  providerId: string;
  appType: ProviderAppType;
  circuitStatus: ProviderCircuitStatus;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalRequests: number;
  failedRequests: number;
  openedAt?: number;
  lastLatencyMs?: number;
  dailyKey: string;
  dailySpendUsd: number;
  monthlyKey: string;
  monthlySpendUsd: number;
  limitDailyUsd?: number;
  limitMonthlyUsd?: number;
  budgetExceeded: boolean;
  lastError?: string;
  lastCheckedAt: number;
  circuitTimeoutSec: number;
}

export interface ProviderHealthTrackerOptions {
  now?: () => number;
}

export class ProviderHealthTracker {
  private readonly states = new Map<string, InternalProviderState>();
  private readonly nowFn: () => number;

  constructor(options?: ProviderHealthTrackerOptions) {
    this.nowFn = options?.now ?? Date.now;
  }

  private timeKeys(ts: number): { dailyKey: string; monthlyKey: string } {
    const iso = new Date(ts).toISOString();
    return {
      dailyKey: iso.slice(0, 10),
      monthlyKey: iso.slice(0, 7),
    };
  }

  private refreshRollingWindows(state: InternalProviderState, ts: number): void {
    const { dailyKey, monthlyKey } = this.timeKeys(ts);
    if (state.dailyKey !== dailyKey) {
      state.dailyKey = dailyKey;
      state.dailySpendUsd = 0;
    }
    if (state.monthlyKey !== monthlyKey) {
      state.monthlyKey = monthlyKey;
      state.monthlySpendUsd = 0;
    }
    const overDaily =
      state.limitDailyUsd !== undefined &&
      state.limitDailyUsd >= 0 &&
      state.dailySpendUsd >= state.limitDailyUsd;
    const overMonthly =
      state.limitMonthlyUsd !== undefined &&
      state.limitMonthlyUsd >= 0 &&
      state.monthlySpendUsd >= state.limitMonthlyUsd;
    state.budgetExceeded = overDaily || overMonthly;

    if (
      state.circuitStatus === "open" &&
      state.openedAt !== undefined &&
      ts - state.openedAt >= state.circuitTimeoutSec * 1000
    ) {
      state.circuitStatus = "half_open";
      state.consecutiveSuccesses = 0;
      state.lastCheckedAt = ts;
    }
  }

  seedFromCcSwitch(ccSwitch?: LocalCcSwitchDiscovery): void {
    if (!ccSwitch?.detected) {
      return;
    }
    const ts = this.nowFn();
    const { dailyKey, monthlyKey } = this.timeKeys(ts);
    for (const [rawAppType, summary] of Object.entries(
      ccSwitch.activeByAppType,
    )) {
      if (!summary) continue;
      const appType = rawAppType as ProviderAppType;
      const providerId = `cc-switch:${appType}:${summary.providerName}`;
      if (this.states.has(providerId)) continue;
      this.states.set(providerId, {
        providerId,
        appType,
        circuitStatus: "closed",
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalRequests: 0,
        failedRequests: 0,
        dailyKey,
        dailySpendUsd: 0,
        monthlyKey,
        monthlySpendUsd: 0,
        budgetExceeded: false,
        lastCheckedAt: ts,
        circuitTimeoutSec: 60,
      });
    }
  }

  ensureUpstream(
    upstream: DispatchProviderRouteUpstream,
    appType: ProviderAppType,
    config: ProviderProxyConfig,
  ): InternalProviderState {
    const ts = this.nowFn();
    let state = this.states.get(upstream.providerId);
    if (!state) {
      const { dailyKey, monthlyKey } = this.timeKeys(ts);
      state = {
        providerId: upstream.providerId,
        appType,
        circuitStatus: "closed",
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        totalRequests: 0,
        failedRequests: 0,
        dailyKey,
        dailySpendUsd: 0,
        monthlyKey,
        monthlySpendUsd: 0,
        limitDailyUsd: upstream.limitDailyUsd,
        limitMonthlyUsd: upstream.limitMonthlyUsd,
        budgetExceeded: false,
        lastCheckedAt: ts,
        circuitTimeoutSec: config.circuitTimeoutSec,
      };
      this.states.set(upstream.providerId, state);
    } else {
      state.appType = appType;
      state.circuitTimeoutSec = config.circuitTimeoutSec;
      state.limitDailyUsd = upstream.limitDailyUsd;
      state.limitMonthlyUsd = upstream.limitMonthlyUsd;
    }
    this.refreshRollingWindows(state, ts);
    return state;
  }

  isBudgetExceeded(
    upstream: DispatchProviderRouteUpstream,
    appType: ProviderAppType,
    config: ProviderProxyConfig,
  ): boolean {
    const state = this.ensureUpstream(upstream, appType, config);
    return state.budgetExceeded;
  }

  getCircuitStatus(
    upstream: DispatchProviderRouteUpstream,
    appType: ProviderAppType,
    config: ProviderProxyConfig,
  ): ProviderCircuitStatus {
    const state = this.ensureUpstream(upstream, appType, config);
    return state.circuitStatus;
  }

  recordFailure(
    upstream: DispatchProviderRouteUpstream,
    appType: ProviderAppType,
    config: ProviderProxyConfig,
    latencyMs: number,
    errorMessage: string,
  ): ProviderHealthSnapshot {
    const state = this.ensureUpstream(upstream, appType, config);
    const ts = this.nowFn();

    state.totalRequests += 1;
    state.failedRequests += 1;
    state.consecutiveFailures += 1;
    state.consecutiveSuccesses = 0;
    state.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    state.lastError = redactSecrets(errorMessage);
    state.lastCheckedAt = ts;

    const errorRate = state.failedRequests / Math.max(1, state.totalRequests);
    if (
      state.circuitStatus === "half_open" ||
      state.consecutiveFailures >= config.circuitFailureThreshold ||
      (state.totalRequests >= config.circuitMinRequests &&
        errorRate >= config.circuitErrorRateThreshold)
    ) {
      state.circuitStatus = "open";
      state.openedAt = ts;
    }

    return this.toSnapshot(state);
  }

  recordSuccess(
    upstream: DispatchProviderRouteUpstream,
    appType: ProviderAppType,
    config: ProviderProxyConfig,
    latencyMs: number,
    spendDeltaUsd = 0,
  ): ProviderHealthSnapshot {
    const state = this.ensureUpstream(upstream, appType, config);
    const ts = this.nowFn();

    state.totalRequests += 1;
    state.consecutiveFailures = 0;
    state.consecutiveSuccesses += 1;
    state.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    state.lastError = undefined;
    state.lastCheckedAt = ts;

    if (Number.isFinite(spendDeltaUsd) && spendDeltaUsd > 0) {
      state.dailySpendUsd = Number(
        (state.dailySpendUsd + spendDeltaUsd).toFixed(8),
      );
      state.monthlySpendUsd = Number(
        (state.monthlySpendUsd + spendDeltaUsd).toFixed(8),
      );
    }

    if (state.circuitStatus === "half_open") {
      if (state.consecutiveSuccesses >= config.circuitSuccessThreshold) {
        state.circuitStatus = "closed";
        state.openedAt = undefined;
        state.consecutiveSuccesses = 0;
        state.totalRequests = 0;
        state.failedRequests = 0;
      }
    } else {
      state.circuitStatus = "closed";
      state.openedAt = undefined;
    }

    this.refreshRollingWindows(state, ts);
    return this.toSnapshot(state);
  }

  getSnapshot(providerId: string): ProviderHealthSnapshot | undefined {
    const state = this.states.get(providerId);
    if (!state) return undefined;
    this.refreshRollingWindows(state, this.nowFn());
    return this.toSnapshot(state);
  }

  listSnapshots(): ProviderHealthSnapshot[] {
    const ts = this.nowFn();
    const out: ProviderHealthSnapshot[] = [];
    for (const state of this.states.values()) {
      this.refreshRollingWindows(state, ts);
      out.push(this.toSnapshot(state));
    }
    return out;
  }

  private toSnapshot(state: InternalProviderState): ProviderHealthSnapshot {
    const errorRate =
      state.totalRequests > 0
        ? Number((state.failedRequests / state.totalRequests).toFixed(4))
        : 0;
    return {
      providerId: state.providerId,
      appType: state.appType,
      circuitStatus: state.circuitStatus,
      consecutiveFailures: state.consecutiveFailures,
      errorRate,
      ...(state.lastLatencyMs !== undefined
        ? { lastLatencyMs: state.lastLatencyMs }
        : {}),
      dailySpendUsd: Number(state.dailySpendUsd.toFixed(6)),
      monthlySpendUsd: Number(state.monthlySpendUsd.toFixed(6)),
      budgetExceeded: state.budgetExceeded,
      ...(state.lastError ? { lastError: state.lastError } : {}),
      lastCheckedAt: state.lastCheckedAt,
    };
  }
}

// ============================================================================
// Ephemeral Local Failover Proxy (`127.0.0.1:0`)
// ============================================================================

export interface StartProviderFailoverProxyOptions {
  dialect: AgentDialectId | string;
  appType?: ProviderAppType;
  upstreams: DispatchProviderRouteUpstream[];
  preferredProviderId?: string;
  failoverProviderIds?: string[];
  proxyConfig?: Partial<ProviderProxyConfig>;
  scopedProxyToken?: string;
  costBudgetUsd?: number;
  healthTracker?: ProviderHealthTracker;
}

export interface DispatchProviderSession {
  mode: "node_default" | "cc_switch_proxy" | "gateway_profile";
  /** Ephemeral environment variables injected ONLY into the per-dispatch child process. */
  env: Record<string, string | undefined>;
  proxyOrigin?: string;
  listenPort?: number;
  scopedProxyToken?: string;
  readonly terminalFailureReason?: "budget_exceeded";
  getHealthSnapshots(): ProviderHealthSnapshot[];
  close(): Promise<void>;
}

function orderUpstreams(
  upstreams: readonly DispatchProviderRouteUpstream[],
  preferredProviderId?: string,
  failoverProviderIds?: readonly string[],
): DispatchProviderRouteUpstream[] {
  const byId = new Map(upstreams.map((u) => [u.providerId, u]));
  const ordered: DispatchProviderRouteUpstream[] = [];
  const seen = new Set<string>();

  const pushId = (id?: string) => {
    if (!id || seen.has(id)) return;
    const found = byId.get(id);
    if (found) {
      seen.add(id);
      ordered.push(found);
    }
  };

  pushId(preferredProviderId);
  for (const id of failoverProviderIds ?? []) {
    pushId(id);
  }
  for (const u of upstreams) {
    pushId(u.providerId);
  }
  return ordered;
}

async function readIncomingBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendJsonError(
  res: http.ServerResponse,
  statusCode: number,
  code: string,
  message: string,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify({
    ok: false,
    code,
    error: {
      code,
      type: code,
      message,
    },
  });
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    Connection: "close",
  });
  res.end(payload);
}

function isRetriableUpstreamStatus(statusCode: number): boolean {
  return (
    statusCode === 429 ||
    statusCode === 502 ||
    statusCode === 503 ||
    statusCode === 504 ||
    statusCode >= 500
  );
}

export async function startProviderFailoverProxy(
  options: StartProviderFailoverProxyOptions,
): Promise<DispatchProviderSession> {
  const appType: ProviderAppType =
    options.appType ??
    mapDialectToProviderAppType(
      (options.dialect === "claude-code" ||
      options.dialect === "codex" ||
      options.dialect === "gemini" ||
      options.dialect === "antigravity" ||
      options.dialect === "aider" ||
      options.dialect === "openclaw" ||
      options.dialect === "deepseek-harness"
        ? options.dialect
        : "codex") as AgentDialectId,
    );

  const config = createDefaultProviderProxyConfig(appType, options.proxyConfig);
  const tracker = options.healthTracker ?? new ProviderHealthTracker();
  const scopedProxyToken =
    options.scopedProxyToken?.trim() || randomBytes(24).toString("hex");
  const orderedUpstreams = orderUpstreams(
    options.upstreams,
    options.preferredProviderId,
    options.failoverProviderIds,
  );

  for (const upstream of orderedUpstreams) {
    tracker.ensureUpstream(upstream, appType, config);
  }

  let dispatchSpendUsd = 0;
  let terminalFailureReason: "budget_exceeded" | undefined;
  let closed = false;
  const sockets = new Set<Duplex>();
  const activeUpstreamReqs = new Set<http.ClientRequest>();

  const forwardOnce = (params: {
    upstream: DispatchProviderRouteUpstream;
    req: http.IncomingMessage;
    res: http.ServerResponse;
    incomingUrl: URL;
    bodyBuffer: Buffer;
  }): Promise<
    | { ok: true }
    | { ok: false; retriable: true; statusCode: number; message: string }
  > => {
    const { upstream, req, res, incomingUrl, bodyBuffer } = params;
    const { url: targetUrl, dialectPrefix } = buildTargetUpstreamUrl(
      upstream.baseUrl,
      incomingUrl,
      scopedProxyToken,
    );

    const headers: Record<string, string | string[]> = {};
    for (const [rawKey, rawValue] of Object.entries(req.headers)) {
      if (rawValue === undefined) continue;
      const key = rawKey.toLowerCase();
      if (
        key === "host" ||
        key === "connection" ||
        key === "content-length" ||
        key === "transfer-encoding" ||
        key === "x-aifc-proxy-token"
      ) {
        continue;
      }
      if (
        (key === "authorization" ||
          key === "x-api-key" ||
          key === "x-goog-api-key") &&
        typeof rawValue === "string"
      ) {
        const candidate =
          key === "authorization"
            ? rawValue.replace(/^Bearer\s+/i, "").trim()
            : rawValue.trim();
        if (safeTokenEquals(scopedProxyToken, candidate)) {
          continue;
        }
      }
      headers[key] = rawValue;
    }

    // Dynamically read upstream secret from local process.env[apiKeyEnvRef] — never persisted
    const realApiKey = upstream.apiKeyEnvRef
      ? process.env[upstream.apiKeyEnvRef]?.trim()
      : undefined;
    if (realApiKey) {
      const effectiveKind =
        dialectPrefix ??
        (appType === "claude"
          ? "anthropic"
          : appType === "gemini" || appType === "antigravity"
            ? "gemini"
            : "openai");
      if (effectiveKind === "anthropic") {
        headers["x-api-key"] = realApiKey;
        if (!headers["anthropic-version"]) {
          headers["anthropic-version"] = "2023-06-01";
        }
      } else if (effectiveKind === "gemini") {
        headers["x-goog-api-key"] = realApiKey;
      } else {
        headers.authorization = `Bearer ${realApiKey}`;
      }
    }

    if (bodyBuffer.length > 0) {
      headers["content-length"] = String(bodyBuffer.length);
    }
    headers.connection = "close";

    const transport = targetUrl.protocol === "https:" ? https : http;
    const startedAt = Date.now();
    const firstByteTimeoutMs = Math.max(
      20,
      Math.round(config.streamingFirstByteTimeoutSec * 1000),
    );
    const idleTimeoutMs = Math.max(
      50,
      Math.round(config.streamingIdleTimeoutSec * 1000),
    );
    const nonStreamingTimeoutMs = Math.max(
      50,
      Math.round(config.nonStreamingTimeoutSec * 1000),
    );

    return new Promise((resolveAttempt) => {
      let committedDownstream = false;
      let finished = false;
      let firstByteTimer: NodeJS.Timeout | undefined;
      let idleTimer: NodeJS.Timeout | undefined;
      let totalTimer: NodeJS.Timeout | undefined;

      const clearTimers = () => {
        if (firstByteTimer) clearTimeout(firstByteTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
      };

      const failRetriable = (statusCode: number, message: string) => {
        if (finished) return;
        finished = true;
        clearTimers();
        activeUpstreamReqs.delete(upstreamReq);
        upstreamReq.destroy();
        tracker.recordFailure(
          upstream,
          appType,
          config,
          Date.now() - startedAt,
          message,
        );
        resolveAttempt({ ok: false, retriable: true, statusCode, message });
      };

      const upstreamReq = transport.request(
        targetUrl,
        {
          method: req.method ?? "POST",
          headers,
          agent: false,
        },
        (upstreamRes) => {
          const statusCode = upstreamRes.statusCode ?? 502;
          if (isRetriableUpstreamStatus(statusCode)) {
            upstreamRes.resume();
            failRetriable(
              statusCode,
              `Upstream ${upstream.providerId} returned HTTP ${statusCode}`,
            );
            return;
          }

          let ttfbMs = Date.now() - startedAt;
          let sampledText = "";

          const commitHeaders = () => {
            if (committedDownstream) return;
            committedDownstream = true;
            ttfbMs = Date.now() - startedAt;
            if (firstByteTimer) {
              clearTimeout(firstByteTimer);
              firstByteTimer = undefined;
            }
            const outHeaders: http.OutgoingHttpHeaders = {};
            for (const [k, v] of Object.entries(upstreamRes.headers)) {
              if (v === undefined) continue;
              if (k.toLowerCase() === "connection") continue;
              outHeaders[k] = v;
            }
            outHeaders["x-aifc-provider-id"] = upstream.providerId;
            res.writeHead(statusCode, outHeaders);
          };

          const armIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              if (!finished) {
                finished = true;
                clearTimers();
                activeUpstreamReqs.delete(upstreamReq);
                upstreamRes.destroy();
                res.destroy();
              }
            }, idleTimeoutMs);
          };

          upstreamRes.on("data", (chunk: Buffer) => {
            if (finished) return;
            commitHeaders();
            armIdleTimer();
            if (sampledText.length < MAX_USAGE_SAMPLE_CHARS) {
              sampledText += chunk
                .subarray(0, MAX_USAGE_SAMPLE_CHARS - sampledText.length)
                .toString("utf8");
            }
            res.write(chunk);
          });

          upstreamRes.on("end", () => {
            if (finished) return;
            commitHeaders();
            finished = true;
            clearTimers();
            activeUpstreamReqs.delete(upstreamReq);
            const spendUsd = estimateResponseCostUsd(
              upstream,
              upstreamRes.headers,
              sampledText,
            );
            dispatchSpendUsd += spendUsd;
            tracker.recordSuccess(upstream, appType, config, ttfbMs, spendUsd);
            res.end();
            resolveAttempt({ ok: true });
          });

          upstreamRes.on("error", (err) => {
            if (!committedDownstream) {
              failRetriable(
                502,
                `Upstream ${upstream.providerId} stream error: ${err.message}`,
              );
            } else if (!finished) {
              finished = true;
              clearTimers();
              activeUpstreamReqs.delete(upstreamReq);
              res.destroy();
              resolveAttempt({ ok: true });
            }
          });
        },
      );

      activeUpstreamReqs.add(upstreamReq);

      firstByteTimer = setTimeout(() => {
        if (!committedDownstream) {
          failRetriable(
            504,
            `Upstream ${upstream.providerId} exceeded streamingFirstByteTimeoutSec (${config.streamingFirstByteTimeoutSec}s)`,
          );
        }
      }, firstByteTimeoutMs);

      totalTimer = setTimeout(() => {
        if (!committedDownstream) {
          failRetriable(
            504,
            `Upstream ${upstream.providerId} exceeded nonStreamingTimeoutSec (${config.nonStreamingTimeoutSec}s)`,
          );
        } else if (!finished) {
          finished = true;
          clearTimers();
          activeUpstreamReqs.delete(upstreamReq);
          upstreamReq.destroy();
          res.destroy();
          resolveAttempt({ ok: true });
        }
      }, nonStreamingTimeoutMs);

      upstreamReq.on("error", (err) => {
        if (!committedDownstream) {
          failRetriable(
            502,
            `Upstream ${upstream.providerId} connection error: ${err.message}`,
          );
        } else if (!finished) {
          finished = true;
          clearTimers();
          activeUpstreamReqs.delete(upstreamReq);
          res.destroy();
          resolveAttempt({ ok: true });
        }
      });

      if (bodyBuffer.length > 0) {
        upstreamReq.write(bodyBuffer);
      }
      upstreamReq.end();
    });
  };

  const server = http.createServer(async (req, res) => {
    if (closed) {
      sendJsonError(res, 503, "proxy_closed", "Dispatch provider proxy closed");
      return;
    }

    let incomingUrl: URL;
    try {
      incomingUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJsonError(res, 400, "invalid_url", "Malformed proxy request URL");
      return;
    }

    const token = extractIncomingProxyToken(req, incomingUrl);
    if (!safeTokenEquals(scopedProxyToken, token)) {
      sendJsonError(
        res,
        401,
        "unauthorized_proxy_token",
        "Missing or invalid scoped proxy token",
      );
      return;
    }

    let bodyBuffer: Buffer;
    try {
      bodyBuffer = await readIncomingBody(req);
    } catch (err) {
      sendJsonError(
        res,
        413,
        "payload_too_large",
        err instanceof Error ? err.message : "Request body too large",
      );
      return;
    }

    if (
      options.costBudgetUsd !== undefined &&
      options.costBudgetUsd >= 0 &&
      dispatchSpendUsd >= options.costBudgetUsd
    ) {
      terminalFailureReason = "budget_exceeded";
      sendJsonError(
        res,
        402,
        "budget_exceeded",
        "Per-dispatch provider cost budget exceeded",
      );
      return;
    }

    const maxAttempts = config.autoFailoverEnabled
      ? Math.max(1, 1 + Math.max(0, config.maxRetries))
      : 1;

    let attempts = 0;
    let skippedBudget = 0;
    let skippedCircuitOpen = 0;
    let lastStatus = 502;
    let lastMessage = "No eligible provider upstreams configured";

    for (const upstream of orderedUpstreams) {
      if (tracker.isBudgetExceeded(upstream, appType, config)) {
        skippedBudget += 1;
        continue;
      }
      if (tracker.getCircuitStatus(upstream, appType, config) === "open") {
        skippedCircuitOpen += 1;
        continue;
      }
      if (attempts >= maxAttempts) {
        break;
      }
      attempts += 1;
      const result = await forwardOnce({
        upstream,
        req,
        res,
        incomingUrl,
        bodyBuffer,
      });
      if (result.ok) {
        return;
      }
      lastStatus = result.statusCode;
      lastMessage = result.message;
    }

    if (attempts === 0 && skippedBudget > 0) {
      terminalFailureReason = "budget_exceeded";
      sendJsonError(
        res,
        402,
        "budget_exceeded",
        "All provider upstreams in failover queue exceeded USD budget limits",
      );
      return;
    }

    if (attempts === 0 && skippedCircuitOpen > 0) {
      sendJsonError(
        res,
        503,
        "circuit_open",
        "All provider upstreams currently have open circuit breakers",
      );
      return;
    }

    sendJsonError(res, lastStatus, "upstream_unavailable", lastMessage);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address !== "object") {
    server.close();
    throw new Error("Failed to bind local failover provider proxy on 127.0.0.1:0");
  }

  const proxyOrigin = `http://127.0.0.1:${address.port}`;
  const env = buildDialectProxyEnv({
    dialect: options.dialect,
    proxyOrigin,
    scopedProxyToken,
    mode: "gateway_profile",
    extraEnv: orderedUpstreams[0]?.extraEnv,
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const upstreamReq of activeUpstreamReqs) {
      upstreamReq.destroy();
    }
    activeUpstreamReqs.clear();
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };

  return {
    mode: "gateway_profile",
    env,
    proxyOrigin,
    listenPort: address.port,
    scopedProxyToken,
    get terminalFailureReason() {
      return terminalFailureReason;
    },
    getHealthSnapshots: () => tracker.listSnapshots(),
    close,
  };
}

/**
 * Resolves the per-dispatch isolated provider session (Mode A `cc_switch_proxy`
 * or Mode B `gateway_profile` ephemeral failover proxy) without mutating `process.env`.
 */
export async function prepareDispatchProviderSession(params: {
  dialect: AgentDialectId | string;
  providerRoute?: DispatchProviderRoute;
  useCcSwitch?: boolean;
  ccSwitch?: LocalCcSwitchDiscovery;
  healthTracker: ProviderHealthTracker;
}): Promise<DispatchProviderSession | undefined> {
  const { dialect, providerRoute, useCcSwitch, ccSwitch, healthTracker } =
    params;

  // Mode B: Gateway-supplied provider profiles + local failover proxy (`127.0.0.1:0`)
  if (
    providerRoute?.mode === "gateway_profile" &&
    providerRoute.upstreams &&
    providerRoute.upstreams.length > 0
  ) {
    return startProviderFailoverProxy({
      dialect,
      appType: providerRoute.appType,
      upstreams: providerRoute.upstreams,
      preferredProviderId: providerRoute.preferredProviderId,
      failoverProviderIds: providerRoute.failoverProviderIds,
      proxyConfig: providerRoute.proxyConfig,
      scopedProxyToken: providerRoute.scopedProxyToken,
      costBudgetUsd: providerRoute.costBudgetUsd,
      healthTracker,
    });
  }

  // Mode A: Local CC-Switch proxy (`providerRoute.mode === "cc_switch_proxy"` or `--use-cc-switch`)
  const wantsCcSwitch =
    providerRoute?.mode === "cc_switch_proxy" ||
    Boolean(
      useCcSwitch &&
        (!providerRoute || providerRoute.mode === "node_default"),
    );

  if (wantsCcSwitch) {
    const candidateUrl =
      providerRoute?.proxyBaseUrl?.trim() ||
      ccSwitch?.proxyUrl?.trim() ||
      DEFAULT_CC_SWITCH_PROXY_URL;
    let validLoopbackOrigin: string | undefined;
    try {
      const parsed = new URL(candidateUrl);
      if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
        validLoopbackOrigin = candidateUrl.replace(/\/+$/, "");
      }
    } catch {
      validLoopbackOrigin = undefined;
    }

    if (validLoopbackOrigin) {
      const reachable = await probeLocalProxyReachable(validLoopbackOrigin);
      if (reachable) {
        return {
          mode: "cc_switch_proxy",
          proxyOrigin: validLoopbackOrigin,
          scopedProxyToken: providerRoute?.scopedProxyToken,
          env: buildDialectProxyEnv({
            dialect,
            proxyOrigin: validLoopbackOrigin,
            scopedProxyToken: providerRoute?.scopedProxyToken,
            mode: "cc_switch_proxy",
          }),
          getHealthSnapshots: () => healthTracker.listSnapshots(),
          close: async () => {},
        };
      }
    }
  }

  return undefined;
}
