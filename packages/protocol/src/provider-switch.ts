import type { AgentDialectId } from "./orchestration.js";
import { isValidEnvRefName } from "./im-channel.js";

/**
 * AIFutureCity Round 4 (R4) Multi-Provider Switch, Failover Queue & Circuit-Breaker Proxy Protocol (SSOT)
 *
 * Aligns with local `CC-Switch` (`~/.cc-switch/cc-switch.db` read-only discovery & `127.0.0.1:15721` proxy)
 * while strictly keeping API keys out of database tables and HTTP/WS payloads (`apiKeyEnvRef` only).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isMember<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

/** Aligned with CC-Switch `app_type` and extended across all AIFutureCity CLI drivers. */
export type ProviderAppType =
  | "claude"
  | "codex"
  | "gemini"
  | "antigravity"
  | "openclaw"
  | "aider"
  | "openai-compatible";

export const PROVIDER_APP_TYPES: readonly ProviderAppType[] = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "openclaw",
  "aider",
  "openai-compatible",
] as const;

export function isProviderAppType(value: unknown): value is ProviderAppType {
  return isMember(PROVIDER_APP_TYPES, value);
}

export type AgentProviderType =
  | "official"
  | "relay"
  | "cloud"
  | "local"
  | "cc-switch-mirror";

export const AGENT_PROVIDER_TYPES: readonly AgentProviderType[] = [
  "official",
  "relay",
  "cloud",
  "local",
  "cc-switch-mirror",
] as const;

export function isAgentProviderType(value: unknown): value is AgentProviderType {
  return isMember(AGENT_PROVIDER_TYPES, value);
}

export type ProviderCircuitStatus = "closed" | "open" | "half_open";

export const PROVIDER_CIRCUIT_STATUSES: readonly ProviderCircuitStatus[] = [
  "closed",
  "open",
  "half_open",
] as const;

export function isProviderCircuitStatus(value: unknown): value is ProviderCircuitStatus {
  return isMember(PROVIDER_CIRCUIT_STATUSES, value);
}

export type DispatchProviderRouteMode =
  | "node_default"
  | "cc_switch_proxy"
  | "gateway_profile";

export const DISPATCH_PROVIDER_ROUTE_MODES: readonly DispatchProviderRouteMode[] = [
  "node_default",
  "cc_switch_proxy",
  "gateway_profile",
] as const;

export function isDispatchProviderRouteMode(
  value: unknown,
): value is DispatchProviderRouteMode {
  return isMember(DISPATCH_PROVIDER_ROUTE_MODES, value);
}

/** Maps a `ProviderAppType` to its default orchestration `AgentDialectId`. */
export function defaultDialectForProviderAppType(
  appType: ProviderAppType,
): AgentDialectId {
  switch (appType) {
    case "claude":
      return "claude-code";
    case "codex":
    case "aider":
    case "openai-compatible":
      return "codex";
    case "gemini":
    case "antigravity":
      return "gemini";
    case "openclaw":
      return "openclaw";
  }
}

/** Maps an orchestration `AgentDialectId` to its primary `ProviderAppType`. */
export function mapDialectToProviderAppType(
  dialect: AgentDialectId,
): ProviderAppType {
  switch (dialect) {
    case "claude-code":
      return "claude";
    case "codex":
      return "codex";
    case "gemini":
      return "gemini";
    case "openclaw":
      return "openclaw";
    case "antigravity":
      return "antigravity";
    case "aider":
      return "aider";
    case "deepseek-harness":
      return "openai-compatible";
  }
}

/**
 * Upstream LLM provider profile (modeled after CC-Switch `providers` table,
 * with secrets strictly stored as `apiKeyEnvRef`).
 */
export interface AgentProviderProfile {
  providerId: string;
  tenantId: string;
  appType: ProviderAppType;
  /** Mapped orchestration dialect (e.g. `claude` -> `claude-code`). */
  dialect: AgentDialectId;
  name: string;
  providerType: AgentProviderType;
  baseUrl: string;
  /** Environment variable reference name only; never store or return plaintext API keys. */
  apiKeyEnvRef?: string;
  hasApiKey?: boolean;
  defaultModel?: string;
  /** Non-sensitive extra environment variables (e.g. `ANTHROPIC_SMALL_FAST_MODEL`). */
  extraEnv?: Record<string, string>;
  isCurrent: boolean;
  inFailoverQueue: boolean;
  sortIndex: number;
  /** Cost weight multiplier (defaults to `1.0`) used by cost-aware scheduling. */
  costMultiplier: number;
  limitDailyUsd?: number;
  limitMonthlyUsd?: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CreateAgentProviderInput {
  appType: ProviderAppType;
  dialect?: AgentDialectId;
  name: string;
  providerType?: AgentProviderType;
  baseUrl: string;
  /** Environment variable reference name only; plaintext API keys are rejected. */
  apiKeyEnvRef?: string;
  defaultModel?: string;
  extraEnv?: Record<string, string>;
  isCurrent?: boolean;
  inFailoverQueue?: boolean;
  sortIndex?: number;
  costMultiplier?: number;
  limitDailyUsd?: number;
  limitMonthlyUsd?: number;
  enabled?: boolean;
}

export interface UpdateAgentProviderInput {
  dialect?: AgentDialectId;
  name?: string;
  providerType?: AgentProviderType;
  baseUrl?: string;
  /** Environment variable reference name only, or `null` to clear; plaintext API keys are rejected. */
  apiKeyEnvRef?: string | null;
  defaultModel?: string | null;
  extraEnv?: Record<string, string>;
  isCurrent?: boolean;
  inFailoverQueue?: boolean;
  sortIndex?: number;
  costMultiplier?: number;
  limitDailyUsd?: number | null;
  limitMonthlyUsd?: number | null;
  enabled?: boolean;
}

export interface UpdateFailoverQueueInput {
  appType: ProviderAppType;
  providerIds: string[];
}

// ============================================================================
// CC-Switch Aligned Proxy & Circuit-Breaker Defaults
// ============================================================================

export const DEFAULT_CC_SWITCH_PROXY_HOST = "127.0.0.1" as const;
export const DEFAULT_CC_SWITCH_PROXY_PORT = 15721 as const;
export const DEFAULT_CC_SWITCH_PROXY_URL = "http://127.0.0.1:15721" as const;

export const DEFAULT_PROVIDER_PROXY_LISTEN_ADDRESS = "127.0.0.1" as const;
export const DEFAULT_PROVIDER_PROXY_LISTEN_PORT = 0 as const;
export const DEFAULT_PROVIDER_MAX_RETRIES = 3 as const;
export const DEFAULT_STREAMING_FIRST_BYTE_TIMEOUT_SEC = 60 as const;
export const DEFAULT_STREAMING_IDLE_TIMEOUT_SEC = 120 as const;
export const DEFAULT_NON_STREAMING_TIMEOUT_SEC = 600 as const;
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 4 as const;
export const DEFAULT_CIRCUIT_SUCCESS_THRESHOLD = 2 as const;
export const DEFAULT_CIRCUIT_TIMEOUT_SEC = 60 as const;
export const DEFAULT_CIRCUIT_ERROR_RATE_THRESHOLD = 0.6 as const;
export const DEFAULT_CIRCUIT_MIN_REQUESTS = 10 as const;

/** Proxy timeout, retry, and circuit-breaker policy (aligned with CC-Switch `proxy_config`). */
export interface ProviderProxyConfig {
  appType: ProviderAppType;
  proxyEnabled: boolean;
  /** Defaults to `"127.0.0.1"`. */
  listenAddress: string;
  /** Defaults to `0` (ephemeral random port) or `15721` (when reusing CC-Switch proxy). */
  listenPort: number;
  autoFailoverEnabled: boolean;
  /** Defaults to `3`. */
  maxRetries: number;
  /** Defaults to `60`. */
  streamingFirstByteTimeoutSec: number;
  /** Defaults to `120`. */
  streamingIdleTimeoutSec: number;
  /** Defaults to `600`. */
  nonStreamingTimeoutSec: number;
  /** Consecutive failures before tripping `closed -> open`; defaults to `4`. */
  circuitFailureThreshold: number;
  /** Consecutive probe successes in `half_open` before recovering `closed`; defaults to `2`. */
  circuitSuccessThreshold: number;
  /** Cooldown window in seconds before `open -> half_open`; defaults to `60`. */
  circuitTimeoutSec: number;
  /** Error rate `[0, 1]` threshold once `circuitMinRequests` is reached; defaults to `0.6`. */
  circuitErrorRateThreshold: number;
  /** Minimum request sample size before evaluating error rate; defaults to `10`. */
  circuitMinRequests: number;
}

/** Factory producing CC-Switch-aligned default proxy & circuit-breaker configuration. */
export function createDefaultProviderProxyConfig(
  appType: ProviderAppType,
  overrides?: Partial<Omit<ProviderProxyConfig, "appType">>,
): ProviderProxyConfig {
  return {
    appType,
    proxyEnabled: overrides?.proxyEnabled ?? true,
    listenAddress: overrides?.listenAddress ?? DEFAULT_PROVIDER_PROXY_LISTEN_ADDRESS,
    listenPort: overrides?.listenPort ?? DEFAULT_PROVIDER_PROXY_LISTEN_PORT,
    autoFailoverEnabled: overrides?.autoFailoverEnabled ?? true,
    maxRetries: overrides?.maxRetries ?? DEFAULT_PROVIDER_MAX_RETRIES,
    streamingFirstByteTimeoutSec:
      overrides?.streamingFirstByteTimeoutSec ?? DEFAULT_STREAMING_FIRST_BYTE_TIMEOUT_SEC,
    streamingIdleTimeoutSec:
      overrides?.streamingIdleTimeoutSec ?? DEFAULT_STREAMING_IDLE_TIMEOUT_SEC,
    nonStreamingTimeoutSec:
      overrides?.nonStreamingTimeoutSec ?? DEFAULT_NON_STREAMING_TIMEOUT_SEC,
    circuitFailureThreshold:
      overrides?.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    circuitSuccessThreshold:
      overrides?.circuitSuccessThreshold ?? DEFAULT_CIRCUIT_SUCCESS_THRESHOLD,
    circuitTimeoutSec: overrides?.circuitTimeoutSec ?? DEFAULT_CIRCUIT_TIMEOUT_SEC,
    circuitErrorRateThreshold:
      overrides?.circuitErrorRateThreshold ?? DEFAULT_CIRCUIT_ERROR_RATE_THRESHOLD,
    circuitMinRequests: overrides?.circuitMinRequests ?? DEFAULT_CIRCUIT_MIN_REQUESTS,
  };
}

/** Real-time health and circuit-breaker snapshot for a single provider. */
export interface ProviderHealthSnapshot {
  providerId: string;
  appType: ProviderAppType;
  circuitStatus: ProviderCircuitStatus;
  consecutiveFailures: number;
  errorRate: number;
  lastLatencyMs?: number;
  dailySpendUsd?: number;
  monthlySpendUsd?: number;
  budgetExceeded?: boolean;
  lastError?: string;
  lastCheckedAt: number;
}

export interface CcSwitchActiveAppSummary {
  providerName: string;
  failoverCount: number;
  costMultiplier?: number;
}

/**
 * Non-sensitive metadata discovered via strictly read-only inspection of
 * `~/.cc-switch/cc-switch.db` and local proxy reachability (`127.0.0.1:15721`).
 */
export interface LocalCcSwitchDiscovery {
  detected: boolean;
  dbReadable: boolean;
  proxyReachable: boolean;
  /** e.g. `"http://127.0.0.1:15721"`. */
  proxyUrl?: string;
  activeByAppType: Partial<Record<ProviderAppType, CcSwitchActiveAppSummary>>;
}

/** Non-sensitive upstream descriptor passed to `aifc-node` for per-dispatch local failover proxy routing. */
export interface DispatchProviderRouteUpstream {
  providerId: string;
  name?: string;
  baseUrl: string;
  /** Environment variable reference name resolved locally on the node; never plaintext API key. */
  apiKeyEnvRef?: string;
  defaultModel?: string;
  extraEnv?: Record<string, string>;
  costMultiplier?: number;
  limitDailyUsd?: number;
  limitMonthlyUsd?: number;
}

/** Per-dispatch provider routing & failover strategy delivered from Gateway to `aifc-node`. */
export interface DispatchProviderRoute {
  mode: DispatchProviderRouteMode;
  appType?: ProviderAppType;
  preferredProviderId?: string;
  failoverProviderIds?: string[];
  /** Ephemeral local or gateway proxy base URL injected only into the CLI child process. */
  proxyBaseUrl?: string;
  scopedProxyToken?: string;
  costBudgetUsd?: number;
  /** Optional sanitized upstream failover candidates (`apiKeyEnvRef` only, zero plaintext keys). */
  upstreams?: DispatchProviderRouteUpstream[];
  proxyConfig?: ProviderProxyConfig;
}

export interface ListAgentProvidersResponse {
  ok: true;
  providers: AgentProviderProfile[];
  healthByProviderId?: Record<string, ProviderHealthSnapshot>;
}

export interface AgentProviderResponse {
  ok: true;
  provider: AgentProviderProfile;
  health?: ProviderHealthSnapshot;
}

export interface DeleteAgentProviderResponse {
  ok: true;
  providerId: string;
}

export interface UpdateFailoverQueueResponse {
  ok: true;
  appType: ProviderAppType;
  providers: AgentProviderProfile[];
}

export interface ProviderHealthCheckResponse {
  ok: true;
  providerId: string;
  health: ProviderHealthSnapshot;
}

export interface ProviderProxyConfigResponse {
  ok: true;
  config: ProviderProxyConfig;
}

export interface NodeProvidersInspectionResponse {
  ok: true;
  nodeId: string;
  ccSwitch?: LocalCcSwitchDiscovery;
  supportedProviderAppTypes: ProviderAppType[];
  providerHealth: ProviderHealthSnapshot[];
}

// ============================================================================
// Runtime Type Guards
// ============================================================================

export function isAgentProviderProfile(
  value: unknown,
): value is AgentProviderProfile {
  return (
    isRecord(value) &&
    typeof value.providerId === "string" &&
    typeof value.tenantId === "string" &&
    isProviderAppType(value.appType) &&
    typeof value.dialect === "string" &&
    typeof value.name === "string" &&
    isAgentProviderType(value.providerType) &&
    typeof value.baseUrl === "string" &&
    (value.apiKeyEnvRef === undefined || isValidEnvRefName(value.apiKeyEnvRef)) &&
    (value.hasApiKey === undefined || typeof value.hasApiKey === "boolean") &&
    (value.defaultModel === undefined || typeof value.defaultModel === "string") &&
    (value.extraEnv === undefined || isStringRecord(value.extraEnv)) &&
    typeof value.isCurrent === "boolean" &&
    typeof value.inFailoverQueue === "boolean" &&
    typeof value.sortIndex === "number" &&
    typeof value.costMultiplier === "number" &&
    (value.limitDailyUsd === undefined || typeof value.limitDailyUsd === "number") &&
    (value.limitMonthlyUsd === undefined || typeof value.limitMonthlyUsd === "number") &&
    typeof value.enabled === "boolean" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

export function isCreateAgentProviderInput(
  value: unknown,
): value is CreateAgentProviderInput {
  return (
    isRecord(value) &&
    isProviderAppType(value.appType) &&
    (value.dialect === undefined || typeof value.dialect === "string") &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    (value.providerType === undefined || isAgentProviderType(value.providerType)) &&
    typeof value.baseUrl === "string" &&
    value.baseUrl.trim().length > 0 &&
    (value.apiKeyEnvRef === undefined || isValidEnvRefName(value.apiKeyEnvRef)) &&
    (value.defaultModel === undefined || typeof value.defaultModel === "string") &&
    (value.extraEnv === undefined || isStringRecord(value.extraEnv)) &&
    (value.isCurrent === undefined || typeof value.isCurrent === "boolean") &&
    (value.inFailoverQueue === undefined || typeof value.inFailoverQueue === "boolean") &&
    (value.sortIndex === undefined || typeof value.sortIndex === "number") &&
    (value.costMultiplier === undefined ||
      (typeof value.costMultiplier === "number" && value.costMultiplier > 0)) &&
    (value.limitDailyUsd === undefined || typeof value.limitDailyUsd === "number") &&
    (value.limitMonthlyUsd === undefined || typeof value.limitMonthlyUsd === "number") &&
    (value.enabled === undefined || typeof value.enabled === "boolean")
  );
}

export function isUpdateAgentProviderInput(
  value: unknown,
): value is UpdateAgentProviderInput {
  if (!isRecord(value)) {
    return false;
  }
  return (
    (value.dialect === undefined || typeof value.dialect === "string") &&
    (value.name === undefined ||
      (typeof value.name === "string" && value.name.trim().length > 0)) &&
    (value.providerType === undefined || isAgentProviderType(value.providerType)) &&
    (value.baseUrl === undefined ||
      (typeof value.baseUrl === "string" && value.baseUrl.trim().length > 0)) &&
    (value.apiKeyEnvRef === undefined ||
      value.apiKeyEnvRef === null ||
      isValidEnvRefName(value.apiKeyEnvRef)) &&
    (value.defaultModel === undefined ||
      value.defaultModel === null ||
      typeof value.defaultModel === "string") &&
    (value.extraEnv === undefined || isStringRecord(value.extraEnv)) &&
    (value.isCurrent === undefined || typeof value.isCurrent === "boolean") &&
    (value.inFailoverQueue === undefined || typeof value.inFailoverQueue === "boolean") &&
    (value.sortIndex === undefined || typeof value.sortIndex === "number") &&
    (value.costMultiplier === undefined ||
      (typeof value.costMultiplier === "number" && value.costMultiplier > 0)) &&
    (value.limitDailyUsd === undefined ||
      value.limitDailyUsd === null ||
      typeof value.limitDailyUsd === "number") &&
    (value.limitMonthlyUsd === undefined ||
      value.limitMonthlyUsd === null ||
      typeof value.limitMonthlyUsd === "number") &&
    (value.enabled === undefined || typeof value.enabled === "boolean")
  );
}

export function isUpdateFailoverQueueInput(
  value: unknown,
): value is UpdateFailoverQueueInput {
  return (
    isRecord(value) &&
    isProviderAppType(value.appType) &&
    Array.isArray(value.providerIds) &&
    value.providerIds.every((id) => typeof id === "string" && id.trim().length > 0)
  );
}

export function isProviderProxyConfig(
  value: unknown,
): value is ProviderProxyConfig {
  return (
    isRecord(value) &&
    isProviderAppType(value.appType) &&
    typeof value.proxyEnabled === "boolean" &&
    typeof value.listenAddress === "string" &&
    typeof value.listenPort === "number" &&
    typeof value.autoFailoverEnabled === "boolean" &&
    typeof value.maxRetries === "number" &&
    typeof value.streamingFirstByteTimeoutSec === "number" &&
    typeof value.streamingIdleTimeoutSec === "number" &&
    typeof value.nonStreamingTimeoutSec === "number" &&
    typeof value.circuitFailureThreshold === "number" &&
    typeof value.circuitSuccessThreshold === "number" &&
    typeof value.circuitTimeoutSec === "number" &&
    typeof value.circuitErrorRateThreshold === "number" &&
    typeof value.circuitMinRequests === "number"
  );
}

export function isProviderHealthSnapshot(
  value: unknown,
): value is ProviderHealthSnapshot {
  return (
    isRecord(value) &&
    typeof value.providerId === "string" &&
    isProviderAppType(value.appType) &&
    isProviderCircuitStatus(value.circuitStatus) &&
    typeof value.consecutiveFailures === "number" &&
    typeof value.errorRate === "number" &&
    (value.lastLatencyMs === undefined || typeof value.lastLatencyMs === "number") &&
    (value.dailySpendUsd === undefined || typeof value.dailySpendUsd === "number") &&
    (value.monthlySpendUsd === undefined || typeof value.monthlySpendUsd === "number") &&
    (value.budgetExceeded === undefined || typeof value.budgetExceeded === "boolean") &&
    (value.lastError === undefined || typeof value.lastError === "string") &&
    typeof value.lastCheckedAt === "number"
  );
}

export function isLocalCcSwitchDiscovery(
  value: unknown,
): value is LocalCcSwitchDiscovery {
  if (
    !isRecord(value) ||
    typeof value.detected !== "boolean" ||
    typeof value.dbReadable !== "boolean" ||
    typeof value.proxyReachable !== "boolean" ||
    (value.proxyUrl !== undefined && typeof value.proxyUrl !== "string") ||
    !isRecord(value.activeByAppType)
  ) {
    return false;
  }
  return Object.entries(value.activeByAppType).every(([key, entry]) => {
    if (!isProviderAppType(key)) {
      return false;
    }
    if (entry === undefined) {
      return true;
    }
    return (
      isRecord(entry) &&
      typeof entry.providerName === "string" &&
      typeof entry.failoverCount === "number" &&
      (entry.costMultiplier === undefined || typeof entry.costMultiplier === "number")
    );
  });
}

export function isDispatchProviderRouteUpstream(
  value: unknown,
): value is DispatchProviderRouteUpstream {
  return (
    isRecord(value) &&
    typeof value.providerId === "string" &&
    (value.name === undefined || typeof value.name === "string") &&
    typeof value.baseUrl === "string" &&
    (value.apiKeyEnvRef === undefined || isValidEnvRefName(value.apiKeyEnvRef)) &&
    (value.defaultModel === undefined || typeof value.defaultModel === "string") &&
    (value.extraEnv === undefined || isStringRecord(value.extraEnv)) &&
    (value.costMultiplier === undefined || typeof value.costMultiplier === "number") &&
    (value.limitDailyUsd === undefined || typeof value.limitDailyUsd === "number") &&
    (value.limitMonthlyUsd === undefined || typeof value.limitMonthlyUsd === "number")
  );
}

export function isDispatchProviderRoute(
  value: unknown,
): value is DispatchProviderRoute {
  return (
    isRecord(value) &&
    isDispatchProviderRouteMode(value.mode) &&
    (value.appType === undefined || isProviderAppType(value.appType)) &&
    (value.preferredProviderId === undefined ||
      typeof value.preferredProviderId === "string") &&
    (value.failoverProviderIds === undefined ||
      (Array.isArray(value.failoverProviderIds) &&
        value.failoverProviderIds.every((id) => typeof id === "string"))) &&
    (value.proxyBaseUrl === undefined || typeof value.proxyBaseUrl === "string") &&
    (value.scopedProxyToken === undefined ||
      typeof value.scopedProxyToken === "string") &&
    (value.costBudgetUsd === undefined || typeof value.costBudgetUsd === "number") &&
    (value.upstreams === undefined ||
      (Array.isArray(value.upstreams) &&
        value.upstreams.every(isDispatchProviderRouteUpstream))) &&
    (value.proxyConfig === undefined || isProviderProxyConfig(value.proxyConfig))
  );
}
