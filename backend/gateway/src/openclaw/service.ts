import { randomUUID } from "node:crypto";

import {
  CloudBackend,
  OpenClawAdapter,
  coerceChatEventPayload,
  executeChatExchange,
  sanitizeOpenClawErrorMessage,
  type ChatEventPayload,
  type ChatSendAccepted,
  type CloudBackendConfig,
} from "@aifc/client-openclaw-adapter";

import type {
  InboundConnection,
  InboundOpenClawRegistry,
} from "./inbound-registry.js";

type OpenClawServiceOptions = {
  enabled: boolean;
  /** Connection mode: local, cloud, or hybrid (auto-failover) */
  mode: "local" | "cloud" | "hybrid";
  /** Local outbound: gateway connects to OpenClaw (OPENCLAW_LOCAL_URL + token) */
  url?: string;
  token?: string;
  /** Optional: platform-persona OpenClaw for training (e.g. ws://localhost:18790) */
  platformUrl?: string;
  platformToken?: string;
  inboundRegistry?: InboundOpenClawRegistry | null;
  assistantId: string;
  defaultAgentId: string;
  requestTimeoutMs: number;
  /** Cloud backend configuration */
  cloud?: CloudBackendConfig;
};

export type GatewayChatSendParams = {
  sessionKey: string;
  message: string;
  idempotencyKey?: string;
  assistantId?: string;
  deliver?: boolean;
  completionTimeoutMs?: number;
  onDelta?: (text: string, payload: ChatEventPayload) => void;
  onFinal?: (message: unknown, payload: ChatEventPayload) => void;
};

const MAX_SANITIZE_DEPTH = 12;

const SENSITIVE_EXACT_KEYS = new Set([
  "auth",
  "authorization",
  "bearer",
  "connectionstring",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "database_url",
  "databaseurl",
  "dsn",
  "env",
  "environment",
  "envs",
  "headers",
  "jwt",
  "passphrase",
  "passwd",
  "password",
  "pwd",
  "secret",
  "secrets",
  "set-cookie",
  "snapshot",
]);

const CONFIG_WRAPPER_DROP_KEYS = new Set([
  "raw",
  "parsed",
  "resolved",
  "path",
]);

const TOKEN_METRIC_KEY_RE =
  /^(?:tokens|tokensused|(?:max|min|total|input|output|prompt|completion|context|cached?|cacheread|cachewrite|reasoning|daily|monthly)tokens?(?:limitm?|budget|used(?:thismonthm?)?)?)$/i;

const SECRET_KEY_PATTERN_RE =
  /(?:token|secret|password|passwd|passphrase|credential|cookie|authorization|(?:api|secret|private|access|signing|encryption|master|auth|client|service|webhook|hmac|ssh|tls|ssl|openai|anthropic|gemini|deepseek|provider)[_-]?keys?(?:[_-]?id)?)/i;

const SENSITIVE_URL_PARAM_RE =
  /^(?:token|access_token|refresh_token|device_token|api_key|apikey|secret|password|auth|key)$/i;

const UNSUPPORTED_METHOD_ERROR_RE =
  /method[_\s-]*not[_\s-]*found|unsupported\s+method|unknown\s+method|not\s+implemented|not\s+supported|invalid[_\s-]*method|missing\s+scope|unauthorized\s+scope|insufficient\s+scope|forbidden/i;

function trimOptional(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function isNumericRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const vals = Object.values(value as Record<string, unknown>);
  return vals.length > 0 && vals.every((v) => typeof v === "number");
}

function isSensitiveProperty(key: string, value: unknown): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_EXACT_KEYS.has(lower)) {
    return true;
  }
  if (TOKEN_METRIC_KEY_RE.test(lower)) {
    if (typeof value === "number") {
      return false;
    }
    if (lower === "tokens" && isNumericRecord(value)) {
      return false;
    }
  }
  return SECRET_KEY_PATTERN_RE.test(key);
}

function isLikelySecretString(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^Bearer\s+\S+/i.test(trimmed)) return true;
  if (/^sk-[A-Za-z0-9_-]{12,}$/.test(trimmed)) return true;
  if (/^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(trimmed)) {
    return true;
  }
  return false;
}

function redactUrlCredentials(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    let modified = false;
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      modified = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_URL_PARAM_RE.test(key)) {
        parsed.searchParams.delete(key);
        modified = true;
      }
    }
    if (!modified) {
      return rawUrl;
    }
    const serialized = parsed.toString();
    if (
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash &&
      !rawUrl.endsWith("/")
    ) {
      return serialized.slice(0, -1);
    }
    return serialized;
  } catch {
    return sanitizeOpenClawErrorMessage(rawUrl, "");
  }
}

function toPublicHello(hello: unknown): Record<string, unknown> | undefined {
  if (!hello || typeof hello !== "object" || Array.isArray(hello)) {
    return undefined;
  }

  const src = hello as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof src.type === "string" && src.type.trim()) {
    out.type = src.type.trim();
  }
  if (typeof src.protocol === "number" && Number.isFinite(src.protocol)) {
    out.protocol = src.protocol;
  }
  if (
    typeof src.registeredAt === "number" &&
    Number.isFinite(src.registeredAt)
  ) {
    out.registeredAt = src.registeredAt;
  }

  if (src.server && typeof src.server === "object" && !Array.isArray(src.server)) {
    const srv = src.server as Record<string, unknown>;
    if (typeof srv.version === "string" && srv.version.trim()) {
      out.server = { version: srv.version.trim() };
    }
  }

  if (
    src.features &&
    typeof src.features === "object" &&
    !Array.isArray(src.features)
  ) {
    const feat = src.features as Record<string, unknown>;
    const featuresOut: Record<string, unknown> = {};
    if (Array.isArray(feat.methods)) {
      featuresOut.methods = feat.methods.filter(
        (m): m is string => typeof m === "string",
      );
    }
    if (Array.isArray(feat.events)) {
      featuresOut.events = feat.events.filter(
        (e): e is string => typeof e === "string",
      );
    }
    if (Object.keys(featuresOut).length > 0) {
      out.features = featuresOut;
    }
  }

  if (src.policy && typeof src.policy === "object" && !Array.isArray(src.policy)) {
    const pol = src.policy as Record<string, unknown>;
    if (
      typeof pol.tickIntervalMs === "number" &&
      Number.isFinite(pol.tickIntervalMs)
    ) {
      out.policy = { tickIntervalMs: pol.tickIntervalMs };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function stripCredentials(
  value: unknown,
  extraDropKeys?: ReadonlySet<string>,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    if (isLikelySecretString(value)) {
      return "[REDACTED]";
    }
    if (/^(?:wss?|https?):\/\//i.test(value)) {
      return redactUrlCredentials(value);
    }
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (depth > MAX_SANITIZE_DEPTH || seen.has(value)) {
    return undefined;
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value
        .map((item) => stripCredentials(item, extraDropKeys, seen, depth + 1))
        .filter((item) => item !== undefined);
    }

    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const lower = key.toLowerCase();
      if (extraDropKeys?.has(lower) || isSensitiveProperty(key, entryVal)) {
        continue;
      }
      const cleaned = stripCredentials(
        entryVal,
        extraDropKeys,
        seen,
        depth + 1,
      );
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeGatewaySection(gateway: unknown): Record<string, unknown> | undefined {
  if (!gateway || typeof gateway !== "object" || Array.isArray(gateway)) {
    return undefined;
  }
  const src = gateway as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof src.mode === "string") safe.mode = src.mode;
  if (typeof src.port === "number" && Number.isFinite(src.port)) {
    safe.port = src.port;
  }
  if (typeof src.bind === "string") safe.bind = src.bind;
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function sanitizeInspectConfig(rawConfig: unknown): unknown {
  if (rawConfig === null || rawConfig === undefined) {
    return rawConfig;
  }
  if (typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    return stripCredentials(rawConfig, CONFIG_WRAPPER_DROP_KEYS);
  }

  const envelope = rawConfig as Record<string, unknown>;
  if (
    "config" in envelope &&
    envelope.config &&
    typeof envelope.config === "object" &&
    !Array.isArray(envelope.config)
  ) {
    const inner = envelope.config as Record<string, unknown>;
    const summaryConfig: Record<string, unknown> = {};
    for (const sectionKey of ["agents", "tools", "skills"] as const) {
      if (inner[sectionKey] !== undefined) {
        const cleaned = stripCredentials(
          inner[sectionKey],
          CONFIG_WRAPPER_DROP_KEYS,
        );
        if (cleaned !== undefined) {
          summaryConfig[sectionKey] = cleaned;
        }
      }
    }
    const safeGateway = sanitizeGatewaySection(inner.gateway);
    if (safeGateway) {
      summaryConfig.gateway = safeGateway;
    }

    const out: Record<string, unknown> = {};
    if (typeof envelope.hash === "string") {
      out.hash = envelope.hash;
    }
    if (typeof envelope.valid === "boolean") {
      out.valid = envelope.valid;
    }
    out.config = summaryConfig;
    return out;
  }

  const cleaned = stripCredentials(
    envelope,
    CONFIG_WRAPPER_DROP_KEYS,
  ) as Record<string, unknown> | undefined;
  if (cleaned && "gateway" in cleaned) {
    const safeGateway = sanitizeGatewaySection(cleaned.gateway);
    if (safeGateway) {
      cleaned.gateway = safeGateway;
    } else {
      delete cleaned.gateway;
    }
  }
  return cleaned;
}

function isUnsupportedMethodError(error: unknown): boolean {
  return UNSUPPORTED_METHOD_ERROR_RE.test(
    sanitizeOpenClawErrorMessage(error, ""),
  );
}

function validateCoreInspectResults(
  agentsRes: PromiseSettledResult<unknown>,
  healthRes: PromiseSettledResult<unknown>,
  fallbackError: string,
): void {
  if (agentsRes.status === "rejected" && healthRes.status === "rejected") {
    throw new Error(
      sanitizeOpenClawErrorMessage(agentsRes.reason, fallbackError),
    );
  }
  for (const res of [agentsRes, healthRes]) {
    if (res.status === "rejected" && !isUnsupportedMethodError(res.reason)) {
      throw new Error(sanitizeOpenClawErrorMessage(res.reason, fallbackError));
    }
  }
}

export class OpenClawGatewayService {
  private adapter: OpenClawAdapter | null = null;
  private platformAdapter: OpenClawAdapter | null = null;
  private cloudAdapter: CloudBackend | null = null;

  constructor(private readonly options: OpenClawServiceOptions) {}

  isEnabled(): boolean {
    return this.options.enabled;
  }

  getMode(): "local" | "cloud" | "hybrid" {
    return this.options.mode;
  }

  /** Agent id used for dispatch/chat when caller omits assistantId. */
  resolveDispatchAgentId(assistantId?: string): string {
    return trimOptional(assistantId) || this.options.defaultAgentId;
  }

  /** Prefer inbound connection when available (OpenClaw on user's PC connecting to gateway). */
  private get inbound(): InboundOpenClawRegistry | null {
    return this.options.inboundRegistry ?? null;
  }

  private get useInbound(): boolean {
    return Boolean(this.inbound?.connected);
  }

  async getStatus(): Promise<{
    enabled: boolean;
    connected: boolean;
    source?: "outbound" | "inbound" | "cloud" | "hybrid";
    mode?: "local" | "cloud" | "hybrid";
    url?: string;
    cloudUrl?: string;
    platformConnected?: boolean;
    platformUrl?: string;
    platformHello?: unknown;
    assistantId: string;
    defaultAgentId: string;
    hello?: unknown;
    error?: string;
  }> {
    if (!this.options.enabled) {
      return {
        enabled: false,
        connected: false,
        assistantId: this.options.assistantId,
        defaultAgentId: this.options.defaultAgentId,
      };
    }

    const inboundConn = this.inbound?.current ?? null;
    if (inboundConn) {
      return {
        enabled: true,
        connected: true,
        source: "inbound",
        mode: this.options.mode,
        assistantId: inboundConn.assistantId,
        defaultAgentId: inboundConn.defaultAgentId,
        hello: toPublicHello({
          type: "inbound",
          registeredAt: inboundConn.registeredAt,
        }),
      };
    }

    const safeUrl = redactUrlCredentials(this.options.url);
    const safeCloudUrl = redactUrlCredentials(this.options.cloud?.baseUrl);
    const isCloudMode =
      this.options.mode === "cloud" || this.options.mode === "hybrid";
    const hasCloudConfig = Boolean(
      this.options.cloud?.baseUrl && this.options.cloud?.apiKey,
    );

    if (isCloudMode && hasCloudConfig) {
      try {
        const cloudAdapter = await this.getCloudAdapter();
        const hello = await cloudAdapter.connect();
        return {
          enabled: true,
          connected: cloudAdapter.connected,
          source: "cloud",
          mode: this.options.mode,
          cloudUrl: safeCloudUrl,
          assistantId: this.options.assistantId,
          defaultAgentId: this.options.defaultAgentId,
          hello: toPublicHello(hello),
        };
      } catch (error) {
        if (
          this.options.mode === "hybrid" &&
          this.options.url &&
          this.options.token
        ) {
          try {
            const adapter = await this.getAdapter();
            const hello = await adapter.connect();
            return {
              enabled: true,
              connected: adapter.connected,
              source: "outbound",
              mode: this.options.mode,
              url: safeUrl,
              assistantId: this.options.assistantId,
              defaultAgentId: this.options.defaultAgentId,
              hello: toPublicHello(hello),
            };
          } catch {
            // Both failed
          }
        }
        return {
          enabled: true,
          connected: false,
          source: "cloud",
          mode: this.options.mode,
          cloudUrl: safeCloudUrl,
          assistantId: this.options.assistantId,
          defaultAgentId: this.options.defaultAgentId,
          error: sanitizeOpenClawErrorMessage(
            error,
            "Cloud OpenClaw connection failed",
          ),
        };
      }
    }

    try {
      const adapter = await this.getAdapter();
      const hello = await adapter.connect();
      let platformConnected = false;
      let platformUrl: string | undefined;
      let platformHello: unknown;
      if (this.options.platformUrl && this.options.platformToken) {
        platformUrl = redactUrlCredentials(this.options.platformUrl);
        try {
          const plat = await this.getPlatformAdapter();
          platformConnected = plat.connected;
          platformHello = toPublicHello(plat.helloPayload);
        } catch (err) {
          console.warn(
            "[openclaw] platform connection failed:",
            platformUrl,
            sanitizeOpenClawErrorMessage(err),
          );
        }
      }
      return {
        enabled: true,
        connected: adapter.connected,
        source: "outbound",
        url: safeUrl,
        platformConnected,
        platformUrl,
        ...(platformHello !== undefined ? { platformHello } : {}),
        assistantId: this.options.assistantId,
        defaultAgentId: this.options.defaultAgentId,
        hello: toPublicHello(hello),
      };
    } catch (error) {
      return {
        enabled: true,
        connected: false,
        url: safeUrl,
        assistantId: this.options.assistantId,
        defaultAgentId: this.options.defaultAgentId,
        error: sanitizeOpenClawErrorMessage(
          error,
          "OpenClaw connection failed",
        ),
      };
    }
  }

  async inspect(): Promise<unknown> {
    if (this.useInbound) {
      const conn = this.lockInboundConnection();
      const timeout = this.options.requestTimeoutMs;
      return this.collectInspection({
        rawHello: { type: "inbound", registeredAt: conn.registeredAt },
        fallbackError: "Inbound OpenClaw inspect failed",
        requests: [
          this.inbound!.requestOnConnection(conn, "agents.list", {}, timeout),
          this.inbound!.requestOnConnection(conn, "health", {}, timeout),
        ],
      });
    }

    const adapter = await this.requireOutboundAdapter();
    const rawHello = adapter.helloPayload ?? (await adapter.connect());

    return this.collectInspection({
      rawHello,
      fallbackError: "OpenClaw inspect failed",
      isConnected: () => adapter.connected,
      requests: [
        adapter.request("agents.list", {}),
        adapter.request("health", {}),
        adapter.request("usage.cost", { days: 7 }),
        adapter.request("config.get", {}),
      ],
    });
  }

  private async collectInspection(options: {
    rawHello: unknown;
    fallbackError: string;
    isConnected?: () => boolean;
    requests: [
      Promise<unknown>,
      Promise<unknown>,
      Promise<unknown>?,
      Promise<unknown>?,
    ];
  }): Promise<Record<string, unknown>> {
    const [agentsRes, healthRes, usageRes, configRes] =
      await Promise.allSettled(options.requests);

    if (options.isConnected && !options.isConnected()) {
      const reason =
        agentsRes.status === "rejected"
          ? agentsRes.reason
          : healthRes.status === "rejected"
            ? healthRes.reason
            : new Error("OpenClaw gateway is not connected");
      throw new Error(
        sanitizeOpenClawErrorMessage(reason, options.fallbackError),
      );
    }

    validateCoreInspectResults(agentsRes, healthRes, options.fallbackError);

    return {
      hello: toPublicHello(options.rawHello),
      ...(agentsRes.status === "fulfilled"
        ? { agents: stripCredentials(agentsRes.value) }
        : {}),
      ...(healthRes.status === "fulfilled"
        ? { health: stripCredentials(healthRes.value) }
        : {}),
      ...(usageRes?.status === "fulfilled"
        ? { usageCost: stripCredentials(usageRes.value) }
        : {}),
      ...(configRes?.status === "fulfilled"
        ? { config: sanitizeInspectConfig(configRes.value) }
        : {}),
    };
  }

  async listAgents(): Promise<unknown> {
    if (this.useInbound) {
      const conn = this.lockInboundConnection();
      return this.inbound!.requestOnConnection(
        conn,
        "agents.list",
        {},
        this.options.requestTimeoutMs,
      );
    }
    const adapter = await this.requireOutboundAdapter();
    return adapter.request("agents.list", {});
  }

  async dispatchTask(params: {
    prompt: string;
    workspaceId: string;
    assistantId?: string;
    inboundTargetId?: string;
    taskId?: string;
  }): Promise<unknown> {
    const explicitTargetId = trimOptional(params.inboundTargetId);
    const explicitAssistantId = trimOptional(params.assistantId);
    const taskId = params.taskId ?? randomUUID();

    if (explicitTargetId) {
      if (!this.options.enabled) {
        throw new Error(
          "OpenClaw is not configured. Set OPENCLAW_LOCAL_URL and OPENCLAW_LOCAL_TOKEN, or use inbound (OPENCLAW_INBOUND_TOKEN) and connect a bridge.",
        );
      }
      const conn = this.lockInboundConnection(explicitTargetId);
      const agentId =
        explicitAssistantId && explicitAssistantId !== conn.assistantId
          ? explicitAssistantId
          : conn.defaultAgentId;
      return this.inbound!.requestOnConnection(
        conn,
        "agent",
        {
          message: params.prompt,
          agentId,
          sessionKey: params.workspaceId,
          idempotencyKey: taskId,
          timeout: 60,
        },
        this.options.requestTimeoutMs,
      );
    }

    if (this.useInbound) {
      const reg = this.inbound!;
      const matchedConn = explicitAssistantId
        ? reg.get(explicitAssistantId)
        : null;
      if (matchedConn) {
        return reg.requestOnConnection(
          matchedConn,
          "agent",
          {
            message: params.prompt,
            agentId: matchedConn.defaultAgentId,
            sessionKey: params.workspaceId,
            idempotencyKey: taskId,
            timeout: 60,
          },
          this.options.requestTimeoutMs,
        );
      }
      if (explicitAssistantId && reg.size > 1) {
        throw new Error(
          `Inbound connection "${explicitAssistantId}" is not online.`,
        );
      }
      const conn = this.lockInboundConnection();
      return reg.requestOnConnection(
        conn,
        "agent",
        {
          message: params.prompt,
          agentId: explicitAssistantId || this.options.defaultAgentId,
          sessionKey: params.workspaceId,
          idempotencyKey: taskId,
          timeout: 60,
        },
        this.options.requestTimeoutMs,
      );
    }

    if (
      explicitAssistantId &&
      this.options.enabled &&
      this.inbound &&
      !this.options.url
    ) {
      throw new Error(
        `Inbound connection "${explicitAssistantId}" is not online.`,
      );
    }

    const adapter = await this.requireOutboundAdapter();
    return adapter.dispatchTask({
      message: params.prompt,
      agentId: explicitAssistantId || this.options.defaultAgentId,
      workspaceId: params.workspaceId,
      taskId,
      timeoutSeconds: 60,
    });
  }

  async sendChat(params: GatewayChatSendParams): Promise<unknown> {
    if (this.shouldRouteChatToInbound(params)) {
      return this.sendChatOverInbound(params);
    }
    const adapter = await this.requireOutboundAdapter();
    return adapter.sendChat({
      sessionKey: params.sessionKey,
      message: params.message,
      idempotencyKey: params.idempotencyKey ?? randomUUID(),
      deliver: params.deliver,
      completionTimeoutMs: params.completionTimeoutMs ?? 60_000,
      onDelta: params.onDelta,
      onFinal: params.onFinal,
    });
  }

  /** Use platform OpenClaw for training when configured and connected; otherwise fall back to main connection. */
  async sendChatForTraining(params: GatewayChatSendParams): Promise<unknown> {
    if (this.shouldRouteChatToInbound(params)) {
      return this.sendChatOverInbound(params);
    }
    const { adapter, source } = await this.getAdapterForTrainingWithSource();
    console.log(
      "[training/chat] using",
      source === "platform" ? "platform (18790)" : "main (18789)",
      "for sessionKey:",
      params.sessionKey,
    );
    return adapter.sendChat({
      sessionKey: params.sessionKey,
      message: params.message,
      idempotencyKey: params.idempotencyKey ?? randomUUID(),
      deliver: params.deliver,
      completionTimeoutMs: params.completionTimeoutMs ?? 60_000,
      onDelta: params.onDelta,
      onFinal: params.onFinal,
    });
  }

  private shouldRouteChatToInbound(params: GatewayChatSendParams): boolean {
    if (this.useInbound) {
      return true;
    }
    if (!this.options.enabled || !this.inbound) {
      return false;
    }
    const explicitTarget = trimOptional(params.assistantId);
    return Boolean(
      explicitTarget && !this.options.url && !this.options.platformUrl,
    );
  }

  private async sendChatOverInbound(
    params: GatewayChatSendParams,
  ): Promise<unknown> {
    const reg = this.inbound;
    if (!reg) {
      throw new Error(
        "No inbound OpenClaw connection. Connect a bridge to /ws/openclaw-inbound.",
      );
    }

    const requestedTargetId = trimOptional(params.assistantId) || undefined;
    const conn = this.lockInboundConnection(requestedTargetId);
    const idempotencyKey = params.idempotencyKey ?? randomUUID();

    return executeChatExchange({
      scope: reg.getChatScope(conn),
      timeoutMessage: "Inbound OpenClaw chat timed out",
      params: {
        sessionKey: params.sessionKey,
        message: params.message,
        idempotencyKey,
        deliver: params.deliver ?? false,
        completionTimeoutMs: params.completionTimeoutMs ?? 60_000,
        onDelta: params.onDelta,
        onFinal: params.onFinal,
      },
      subscribe: (onChatPayload) =>
        reg.onConnectionEvent(conn, (frame) => {
          if (frame.event !== "chat" || frame.assistantId !== conn.assistantId) {
            return;
          }
          const payload = coerceChatEventPayload(frame.data);
          if (payload) {
            onChatPayload(payload);
          }
        }),
      onDisconnect: (onClosed) => reg.onConnectionDisconnect(conn, onClosed),
      send: () =>
        reg.requestOnConnection<ChatSendAccepted>(
          conn,
          "chat.send",
          {
            sessionKey: params.sessionKey,
            message: params.message,
            idempotencyKey,
            deliver: params.deliver ?? false,
          },
          this.options.requestTimeoutMs,
        ),
    });
  }

  private lockInboundConnection(targetId?: string): InboundConnection {
    const reg = this.inbound;
    if (!reg) {
      throw new Error(
        "No inbound OpenClaw connection. Connect a bridge to /ws/openclaw-inbound.",
      );
    }
    const conn = targetId ? reg.get(targetId) : reg.current;
    if (!conn) {
      if (targetId) {
        throw new Error(`Inbound connection "${targetId}" is not online.`);
      }
      throw new Error(
        "No inbound OpenClaw connection. Connect a bridge to /ws/openclaw-inbound.",
      );
    }
    return conn;
  }

  /**
   * Hot-update the platform token and reconnect. Called by POST /api/openclaw/platform-token
   * so sync-cli can push the new token after 18790 starts without requiring a gateway restart.
   */
  async updatePlatformToken(
    token: string,
  ): Promise<{ ok: boolean; connected: boolean }> {
    this.options.platformToken = token;
    if (this.platformAdapter) {
      this.platformAdapter.disconnect();
      this.platformAdapter = null;
    }
    if (!this.options.platformUrl) {
      return { ok: true, connected: false };
    }
    try {
      const plat = await this.getPlatformAdapter();
      console.log(
        "[openclaw] platform token updated, connected:",
        plat.connected,
      );
      return { ok: true, connected: plat.connected };
    } catch (err) {
      console.warn(
        "[openclaw] platform reconnect after token update failed:",
        sanitizeOpenClawErrorMessage(err),
      );
      return { ok: true, connected: false };
    }
  }

  async disconnect(): Promise<void> {
    this.platformAdapter?.disconnect();
    this.platformAdapter = null;
    this.cloudAdapter?.disconnect();
    this.cloudAdapter = null;
    this.adapter?.disconnect();
    this.adapter = null;
  }

  private async requireOutboundAdapter(): Promise<OpenClawAdapter> {
    if (!this.options.enabled) {
      throw new Error(
        "OpenClaw is not configured. Set OPENCLAW_LOCAL_URL and OPENCLAW_LOCAL_TOKEN, or use inbound (OPENCLAW_INBOUND_TOKEN) and connect a bridge.",
      );
    }
    if (this.useInbound) {
      throw new Error(
        "OpenClaw inbound is connected; outbound adapter not used.",
      );
    }
    if (!this.options.url) {
      throw new Error(
        "OpenClaw outbound URL is not configured. Set OPENCLAW_LOCAL_URL or connect an inbound bridge to /ws/openclaw-inbound.",
      );
    }
    const adapter = await this.getAdapter();
    await adapter.connect();
    return adapter;
  }

  private async getAdapter(): Promise<OpenClawAdapter> {
    if (!this.adapter) {
      this.adapter = new OpenClawAdapter({
        url: this.options.url ?? "",
        token: this.options.token ?? "",
        assistantId: this.options.assistantId,
        requestTimeoutMs: this.options.requestTimeoutMs,
      });
    }
    return this.adapter;
  }

  private async getCloudAdapter(): Promise<CloudBackend> {
    if (!this.options.cloud?.baseUrl || !this.options.cloud?.apiKey) {
      throw new Error(
        "Cloud backend not configured. Set AIFC_CLOUD_URL and AIFC_API_KEY.",
      );
    }
    if (!this.cloudAdapter) {
      this.cloudAdapter = new CloudBackend({
        baseUrl: this.options.cloud.baseUrl,
        apiKey: this.options.cloud.apiKey,
        organizationId: this.options.cloud.organizationId,
        assistantId: this.options.assistantId,
        requestTimeoutMs: this.options.requestTimeoutMs,
      });
    }
    return this.cloudAdapter;
  }

  private async getPlatformAdapter(): Promise<OpenClawAdapter> {
    if (!this.options.platformUrl || !this.options.platformToken) {
      throw new Error("Platform OpenClaw not configured");
    }
    if (!this.platformAdapter) {
      this.platformAdapter = new OpenClawAdapter({
        url: this.options.platformUrl,
        token: this.options.platformToken,
        assistantId: this.options.assistantId,
        requestTimeoutMs: this.options.requestTimeoutMs,
      });
    }
    await this.platformAdapter.connect();
    return this.platformAdapter;
  }

  private async getAdapterForTrainingWithSource(): Promise<{
    adapter: OpenClawAdapter;
    source: "platform" | "main";
  }> {
    if (this.useInbound) {
      throw new Error(
        "getAdapterForTraining should not be used when inbound is active",
      );
    }
    if (this.options.platformUrl && this.options.platformToken) {
      try {
        const adapter = await this.getPlatformAdapter();
        return { adapter, source: "platform" };
      } catch (err) {
        console.warn(
          "[openclaw] platform (18790) unavailable for training, using main:",
          sanitizeOpenClawErrorMessage(err),
        );
      }
    }
    return { adapter: await this.requireOutboundAdapter(), source: "main" };
  }
}
