import type { EffectiveCapabilityManifest } from "./agent-team.js";
import type { ExpertBotRole } from "./expert-bot.js";
import type { MountedDispatchAssets } from "./assets.js";
import type { DetectedAgentInfo } from "./project-space.js";
import type { MountedExperienceItem } from "./experience.js";
import type {
  OutboundNetworkPolicy,
  ResourceLimitPolicy,
  ResumeWipPatchDescriptor,
  ScopedGitAuthGrant,
} from "./enterprise.js";
import {
  isAgentDialectId,
  type AgentDialectId,
  type AgentEffortLevel,
  type DispatchPriority,
  type WorkerLivenessState,
  type WorktreeIsolationMode,
} from "./orchestration.js";
import {
  isDispatchProviderRoute,
  isLocalCcSwitchDiscovery,
  isProviderAppType,
  isProviderHealthSnapshot,
  type DispatchProviderRoute,
  type LocalCcSwitchDiscovery,
  type ProviderAppType,
  type ProviderHealthSnapshot,
} from "./provider-switch.js";

/**
 * AIFutureCity Multi-Connection Execution Node Bridge Protocol (`/ws/node-bridge`)
 *
 * Shared Single Source of Truth (SSOT) across:
 * - `ai-future-city` (`@aifc/backend-gateway` control plane, idle-aware scheduler & connection pool)
 * - AIFutureCity Execution Node (`aifc-bridge` / `aifc-node` host daemon & seatbelt/process-guarded sandbox)
 * - `AIFutureCity-Web/Aifuturecity` (`GET /api/nodes`, idle telemetry & realtime `dispatch.log` streaming)
 */

export const NODE_BRIDGE_WS_PATH = "/ws/node-bridge" as const;
export const LEGACY_OPENCLAW_INBOUND_WS_PATH = "/ws/openclaw-inbound" as const;

export const NODE_HEARTBEAT_INTERVAL_MS = 30_000 as const;
export const NODE_HEARTBEAT_SWEEP_INTERVAL_MS = 15_000 as const;
export const NODE_HEARTBEAT_TIMEOUT_MS = 60_000 as const;
export const DEFAULT_SANDBOX_MAX_EXECUTION_MS = 900_000 as const;
export const MAX_NODE_SLOTS = 8 as const;

/**
 * Sensitive user/host credential directories denied for read access by default.
 */
export const DEFAULT_DENIED_READ_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.kube",
] as const;

/**
 * High-risk shell command regex source patterns blocked before subprocess spawn.
 * Every pattern is a valid JavaScript `RegExp` source string (evaluated case-insensitively).
 */
export const DEFAULT_BLOCKED_COMMAND_PATTERNS: readonly string[] = [
  "\\brm\\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r|--recursive|--force)\\b[^;&|\\n]*\\s+\\/(?:\\*|\\s|$|[;&|])",
  "\\b(?:curl|wget)\\b[^|\\n]*\\|\\s*(?:sudo\\s+)?(?:ba|z|da|k)?sh\\b",
  "\\bgit\\s+push\\b[^;&|\\n]*\\s+(?:--force(?:-with-lease)?|-f)\\b",
  "\\b(?:mkfs(?:\\.[a-z0-9]+)?|fdisk|diskutil\\s+eraseDisk)\\b",
  "\\bdd\\b[^;&|\\n]*\\bof=\\/dev\\/",
  ":\\(\\)\\s*\\{\\s*:\\s*\\|\\s*:\\s*&\\s*\\}\\s*;\\s*:",
] as const;

export type NodeHostType =
  | "aifc-node"
  | "openclaw"
  | "local-cli"
  | "cloud-runner";

export const NODE_HOST_TYPES: readonly NodeHostType[] = [
  "aifc-node",
  "openclaw",
  "local-cli",
  "cloud-runner",
] as const;

/**
 * Normalizes raw persisted or inbound host type strings to a canonical `NodeHostType`.
 * Historical pre-P1 host identifiers and unknown values transparently map to `"aifc-node"`.
 */
export function normalizeNodeHostType(raw: unknown): NodeHostType {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized === "aifc-node" ||
      normalized === "openclaw" ||
      normalized === "local-cli" ||
      normalized === "cloud-runner"
    ) {
      return normalized;
    }
  }
  return "aifc-node";
}

export type SandboxBackend =
  | "seatbelt"
  | "bubblewrap"
  | "docker"
  | "ephemeral-vm"
  | "process-guarded";

export const SANDBOX_BACKENDS: readonly SandboxBackend[] = [
  "seatbelt",
  "bubblewrap",
  "docker",
  "ephemeral-vm",
  "process-guarded",
] as const;

export interface SandboxPolicy {
  backend: SandboxBackend;
  /** Writable filesystem roots; defaults to `[worktreePath, "/tmp"]`. */
  allowedWriteRoots: string[];
  /** Unreadable host credential paths; defaults to `DEFAULT_DENIED_READ_PATHS`. */
  deniedReadPaths: string[];
  /** Disallowed command regex patterns; defaults to `DEFAULT_BLOCKED_COMMAND_PATTERNS`. */
  blockedCommandPatterns: string[];
  /** Hard execution timeout in milliseconds; defaults to `900_000` (15 minutes). */
  maxExecutionMs: number;
  outboundPolicy?: OutboundNetworkPolicy;
  resourceLimits?: ResourceLimitPolicy;
}

export function createDefaultSandboxPolicy(
  worktreePath: string,
  overrides?: Partial<SandboxPolicy>,
): SandboxPolicy {
  return {
    backend: overrides?.backend ?? "seatbelt",
    allowedWriteRoots: overrides?.allowedWriteRoots ?? [worktreePath, "/tmp"],
    deniedReadPaths: overrides?.deniedReadPaths ?? [...DEFAULT_DENIED_READ_PATHS],
    blockedCommandPatterns:
      overrides?.blockedCommandPatterns ?? [...DEFAULT_BLOCKED_COMMAND_PATTERNS],
    maxExecutionMs: overrides?.maxExecutionMs ?? DEFAULT_SANDBOX_MAX_EXECUTION_MS,
    ...(overrides?.outboundPolicy && { outboundPolicy: overrides.outboundPolicy }),
    ...(overrides?.resourceLimits && { resourceLimits: overrides.resourceLimits }),
  };
}

export interface NodeCapabilities {
  dialects: AgentDialectId[];
  supportsWorktree: boolean;
  sandboxBackends: SandboxBackend[];
  maxConcurrentSlots: number;
  /** Explicit opt-in Harness protocol extension version (negotiated only when both sides support 1). */
  harnessVersion?: 1;
  supportsEphemeralMirror?: boolean;
  detectedAgents?: DetectedAgentInfo[];
  ccSwitch?: LocalCcSwitchDiscovery;
  supportedProviderAppTypes?: ProviderAppType[];
  os?: string;
  arch?: string;
}

export type NodeActiveStatus = "idle" | "busy" | "draining";
export type NodeStatus = NodeActiveStatus | "offline";

/**
 * Fine-grained scheduling availability computed from HID idle state, resource watermarks,
 * concurrency slots, and allowed schedule windows.
 */
export type NodeAvailability =
  | "idle_ready"
  | "user_active_busy"
  | "slot_full"
  | "outside_window"
  | "draining"
  | "offline";

export const NODE_AVAILABILITIES: readonly NodeAvailability[] = [
  "idle_ready",
  "user_active_busy",
  "slot_full",
  "outside_window",
  "draining",
  "offline",
] as const;

/**
 * Real-time workstation idle and resource telemetry reported by an AIFutureCity Execution Node.
 */
export interface NodeIdleTelemetry {
  /** OS HID (keyboard/mouse/trackpad) idle duration in seconds. */
  hidIdleSec: number;
  /** 1-minute system load average. */
  cpuLoad1m: number;
  /** Free/available system memory percentage (0-100). */
  memoryFreePct: number;
  /** Whether a human user is currently active at the workstation. */
  userActive: boolean;
  /** Whether current local time falls within the node's allowed background execution window. */
  inAllowedWindow: boolean;
  /** Cumulative count of background tasks yielded/preempted due to user return. */
  preemptCount?: number;
}

// ============================================================================
// 1. Handshake, Registration & Heartbeat Frames
// ============================================================================

export interface NodeBridgeReadyFrame {
  type: "event";
  event: "node.bridge.ready";
  data: {
    message: string;
    heartbeatIntervalMs: number;
    heartbeatTimeoutMs: number;
  };
}

export type NodeActiveDispatchState = "running" | "finishing";

export interface NodeRegisterActiveDispatch {
  dispatchId: string;
  runId: string;
  taskId: string;
  leaseToken: number;
  state: NodeActiveDispatchState;
}

export interface NodeRegisterFrame {
  type: "node.register";
  token: string;
  /** Globally unique host node identifier, e.g. `"aifc-node-macbook-01"`. */
  nodeId: string;
  tenantId?: string;
  hostType: NodeHostType;
  hostname: string;
  /** Whitelisted local git repository roots allowed to accept dispatches. */
  repoRoots: string[];
  capabilities: NodeCapabilities;
  availability?: NodeAvailability;
  telemetry?: NodeIdleTelemetry;
  /** Live in-flight dispatches reported on reconnect for gateway lease reconciliation. */
  activeDispatches?: NodeRegisterActiveDispatch[];
}

export interface NodeRegisterOkFrame {
  type: "node.register_ok";
  nodeId: string;
  tenantId: string;
  registeredAt: number;
  heartbeatIntervalMs: number;
  /** Echoed as `1` only when both node and gateway explicitly negotiate Harness v1 extensions. */
  harnessVersion?: 1;
}

export interface NodeRegisterErrorFrame {
  type: "node.register_error";
  code?: string;
  error: string;
}

export interface NodeHeartbeatFrame {
  type: "node.heartbeat";
  nodeId: string;
  activeSlots: number;
  maxSlots: number;
  status: NodeActiveStatus;
  availability?: NodeAvailability;
  telemetry?: NodeIdleTelemetry;
  providerHealth?: ProviderHealthSnapshot[];
  timestamp: number;
}

/**
 * Node summary returned by `GET /api/nodes`.
 */
export interface NodeSummary {
  nodeId: string;
  tenantId: string;
  hostType: NodeHostType;
  hostname: string;
  status: NodeStatus;
  availability?: NodeAvailability;
  telemetry?: NodeIdleTelemetry;
  providerHealth?: ProviderHealthSnapshot[];
  activeSlots: number;
  maxSlots: number;
  capabilities: NodeCapabilities;
  repoRoots: string[];
  lastHeartbeatAt: number;
  connected?: boolean;
  credentialRevoked?: boolean;
  os?: string;
  arch?: string;
  updatedAt?: number;
}

export interface ListNodesResponse {
  ok: true;
  nodes: NodeSummary[];
}

// ============================================================================
// 2. Gateway -> Node Bidirectional RPC (`{ type: "req", id, method, params }`)
// ============================================================================

export type NodeRpcMethod =
  | "worktree.provision"
  | "dispatch.execute"
  | "dispatch.cancel"
  | "dispatch.probe"
  | "worktree.merge"
  | "worktree.publish_branch"
  | "worktree.cleanup";

export const NODE_RPC_METHODS: readonly NodeRpcMethod[] = [
  "worktree.provision",
  "dispatch.execute",
  "dispatch.cancel",
  "dispatch.probe",
  "worktree.merge",
  "worktree.publish_branch",
  "worktree.cleanup",
] as const;

export type WorktreeProvisionParams = {
  gitAuth?: ScopedGitAuthGrant;
  dispatchId: string;
  projectId?: string;
  baseRef: string;
  branchName: string;
  mode: WorktreeIsolationMode;
} & (
  | { repoRoot: string; repoUrl?: never }
  | { repoUrl: string; repoRoot?: never }
);

export interface WorktreeProvisionResult {
  worktreePath: string;
  branchName: string;
  headSha: string;
}

export interface MountedBotHomeDescriptor {
  botId: string;
  slug: string;
  name: string;
  role: ExpertBotRole;
  soulMd: string;
  memoryMd: string;
}

export interface DispatchExecuteParams {
  capabilityManifest?: EffectiveCapabilityManifest;
  teamRuntimeContext?: {
    gatewayHttpUrl: string;
    runId: string;
    taskId: string;
    dispatchId: string;
    nestedDepth: number;
  };
  mountedBotHome?: MountedBotHomeDescriptor;
  dispatchId: string;
  runId: string;
  taskId: string;
  /** Monotonically increasing per-task fencing token issued by the gateway arbiter. */
  leaseToken?: number;
  worktreePath: string;
  dialect: AgentDialectId;
  prompt: string;
  command?: string;
  gateCommand?: string;
  effort?: AgentEffortLevel;
  priority?: DispatchPriority;
  mountedAssets?: MountedDispatchAssets;
  /**
   * Per-dispatch historical anti-pitfall experiences materialized ephemerally
   * under `<worktreePath>/.aifc-runtime/EXPERIENCE.md` (`AIFC_EXPERIENCE_PATH`).
   */
  mountedExperiences?: MountedExperienceItem[];
  sandboxPolicy: SandboxPolicy;
  resumeWipPatch?: ResumeWipPatchDescriptor;
  providerRoute?: DispatchProviderRoute;
}

export interface DispatchExecuteResult {
  accepted: true;
  sessionId: string;
}

export interface DispatchCancelParams {
  dispatchId: string;
  reason: string;
}

export interface DispatchCancelResult {
  cancelled: boolean;
}

export interface DispatchProbeParams {
  dispatchId: string;
}

export interface DispatchProbeResult {
  liveness: WorkerLivenessState;
}

export type WorktreeMergeStrategy = "ff-only" | "squash";

export interface WorktreeMergeParams {
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  strategy?: WorktreeMergeStrategy;
  commitMessage?: string;
}

export interface WorktreeMergeResult {
  merged: boolean;
  mergeCommitSha?: string;
  conflictFiles?: string[];
}

export interface WorktreePublishBranchParams {
  gitAuth?: ScopedGitAuthGrant;
  projectId?: string;
  repoRoot?: string;
  repoUrl?: string;
  worktreePath: string;
  branchName: string;
  remoteBranch: string;
  baseRef?: string;
  title?: string;
  summary?: string;
}

export interface WorktreePublishBranchResult {
  pushed: boolean;
  remoteBranch: string;
  headSha: string;
  prTitle?: string;
  prBody?: string;
  error?: string;
}

export interface WorktreeCleanupParams {
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  force?: boolean;
}

export interface WorktreeCleanupResult {
  cleaned: boolean;
}

export interface NodeRpcParamsMap {
  "worktree.provision": WorktreeProvisionParams;
  "dispatch.execute": DispatchExecuteParams;
  "dispatch.cancel": DispatchCancelParams;
  "dispatch.probe": DispatchProbeParams;
  "worktree.merge": WorktreeMergeParams;
  "worktree.publish_branch": WorktreePublishBranchParams;
  "worktree.cleanup": WorktreeCleanupParams;
}

export interface NodeRpcResultMap {
  "worktree.provision": WorktreeProvisionResult;
  "dispatch.execute": DispatchExecuteResult;
  "dispatch.cancel": DispatchCancelResult;
  "dispatch.probe": DispatchProbeResult;
  "worktree.merge": WorktreeMergeResult;
  "worktree.publish_branch": WorktreePublishBranchResult;
  "worktree.cleanup": WorktreeCleanupResult;
}

export type NodeRpcRequestFrame<M extends NodeRpcMethod = NodeRpcMethod> = {
  [K in M]: {
    type: "req";
    id: string;
    method: K;
    params: NodeRpcParamsMap[K];
  };
}[M];

export interface NodeRpcErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export type NodeRpcResponseFrame<M extends NodeRpcMethod = NodeRpcMethod> =
  | {
      type: "res";
      id: string;
      ok: true;
      result: NodeRpcResultMap[M];
    }
  | {
      type: "res";
      id: string;
      ok: false;
      error: NodeRpcErrorPayload;
    };

// ============================================================================
// 3. Node -> Gateway Asynchronous Execution Events (`{ type: "event", event, data }`)
// ============================================================================

export type DispatchLogStream = "stdout" | "stderr";

export interface DispatchLogEventData {
  dispatchId: string;
  runId: string;
  taskId?: string;
  nodeId?: string;
  leaseToken?: number;
  stream: DispatchLogStream;
  chunk: string;
  seq: number;
  ts: number;
}

export interface DispatchNeedsYouEventData {
  dispatchId: string;
  runId: string;
  taskId: string;
  leaseToken?: number;
  question: string;
  options?: string[];
  title?: string;
}

export interface DispatchCompletedEventData {
  eventId?: string;
  leaseToken?: number;
  dispatchId: string;
  runId: string;
  taskId: string;
  commitSha: string;
  changedFiles: string[];
  gateCommand: string;
  gatePassed: boolean;
  sandboxBackend: SandboxBackend;
  summary: string;
  exitCode: number;
  memoryRuleExtracted?: string;
  tokensUsed?: number;
  wipAppliedArtifactId?: string;
  /** Total raw log sequence emitted on the node, including rate-limited drops. */
  lastLogSeq?: number;
  /** Number of transmitted log chunks truncated due to frame size limits. */
  truncatedLogChunks?: number;
}

export type DispatchFailureReason =
  | "sandbox_blocked"
  | "budget_exceeded"
  | "memory_limit_exceeded"
  | "network_blocked"
  | "worktree_error"
  | "process_exited"
  | "timeout"
  | "cancelled"
  | "preempted"
  | "internal_error"
  | (string & {});

export interface DispatchFailedEventData {
  eventId?: string;
  leaseToken?: number;
  dispatchId: string;
  runId: string;
  taskId: string;
  reason: DispatchFailureReason;
  detail: string;
  exitCode?: number;
  sandboxBackend?: SandboxBackend;
  /** Total raw log sequence emitted on the node, including rate-limited drops. */
  lastLogSeq?: number;
  /** Number of transmitted log chunks truncated due to frame size limits. */
  truncatedLogChunks?: number;
}

export type NodePreemptReason =
  | "user_activity_detected"
  | "outside_allowed_window"
  | "resource_pressure"
  | "node_draining"
  | (string & {});

export interface NodePreemptedEventData {
  eventId?: string;
  leaseToken?: number;
  wipPatch?: string;
  baseCommitSha?: string;
  uncommittedFiles?: string[];
  wipArtifactId?: string;
  nodeId: string;
  dispatchId: string;
  runId: string;
  taskId: string;
  reason: NodePreemptReason;
  hidIdleSec: number;
  ts: number;
  /** Total raw log sequence emitted on the node, including rate-limited drops. */
  lastLogSeq?: number;
  /** Number of transmitted log chunks truncated due to frame size limits. */
  truncatedLogChunks?: number;
}

export type NodeEventName =
  | "dispatch.log"
  | "dispatch.needs_you"
  | "dispatch.completed"
  | "dispatch.failed"
  | "node.preempted";

export const NODE_EVENT_NAMES: readonly NodeEventName[] = [
  "dispatch.log",
  "dispatch.needs_you",
  "dispatch.completed",
  "dispatch.failed",
  "node.preempted",
] as const;

export interface NodeEventDataMap {
  "dispatch.log": DispatchLogEventData;
  "dispatch.needs_you": DispatchNeedsYouEventData;
  "dispatch.completed": DispatchCompletedEventData;
  "dispatch.failed": DispatchFailedEventData;
  "node.preempted": NodePreemptedEventData;
}

export type NodeEventFrame<E extends NodeEventName = NodeEventName> = {
  [K in E]: {
    type: "event";
    event: K;
    data: NodeEventDataMap[K];
  };
}[E];

export interface NodeEventAckFrame {
  type: "node.event_ack";
  eventId: string;
  accepted: boolean;
  duplicate?: boolean;
}

// ============================================================================
// 4. Unified Frame Unions & Runtime Type Guards
// ============================================================================

export type NodeToGatewayFrame =
  | NodeRegisterFrame
  | NodeHeartbeatFrame
  | NodeRpcResponseFrame
  | NodeEventFrame;

export type GatewayToNodeFrame =
  | NodeBridgeReadyFrame
  | NodeRegisterOkFrame
  | NodeRegisterErrorFrame
  | NodeRpcRequestFrame
  | NodeEventAckFrame;

export type NodeBridgeFrame = NodeToGatewayFrame | GatewayToNodeFrame;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function isNodeHostType(value: unknown): value is NodeHostType {
  return (
    typeof value === "string" &&
    (NODE_HOST_TYPES as readonly string[]).includes(value)
  );
}

export function isNodeAvailability(value: unknown): value is NodeAvailability {
  return (
    typeof value === "string" &&
    (NODE_AVAILABILITIES as readonly string[]).includes(value)
  );
}

export function isNodeIdleTelemetry(
  value: unknown,
): value is NodeIdleTelemetry {
  return (
    isRecord(value) &&
    typeof value.hidIdleSec === "number" &&
    typeof value.cpuLoad1m === "number" &&
    typeof value.memoryFreePct === "number" &&
    typeof value.userActive === "boolean" &&
    typeof value.inAllowedWindow === "boolean" &&
    (value.preemptCount === undefined || typeof value.preemptCount === "number")
  );
}

export function isSandboxBackend(value: unknown): value is SandboxBackend {
  return (
    typeof value === "string" &&
    (SANDBOX_BACKENDS as readonly string[]).includes(value)
  );
}

export function isNodeRpcMethod(value: unknown): value is NodeRpcMethod {
  return (
    typeof value === "string" &&
    (NODE_RPC_METHODS as readonly string[]).includes(value)
  );
}

export function isNodeEventName(value: unknown): value is NodeEventName {
  return (
    typeof value === "string" &&
    (NODE_EVENT_NAMES as readonly string[]).includes(value)
  );
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidEventId(value: unknown): value is string {
  return isNonBlankString(value) && value.length <= 128;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonBlankStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonBlankString);
}

export function isNodeRegisterActiveDispatch(
  value: unknown,
): value is NodeRegisterActiveDispatch {
  return (
    isRecord(value) &&
    isNonBlankString(value.dispatchId) &&
    isNonBlankString(value.runId) &&
    isNonBlankString(value.taskId) &&
    isPositiveSafeInt(value.leaseToken) &&
    (value.state === "running" || value.state === "finishing")
  );
}

function isValidActiveDispatches(
  value: unknown,
): value is NodeRegisterActiveDispatch[] {
  if (!Array.isArray(value) || value.length > 256) {
    return false;
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (!isNodeRegisterActiveDispatch(item)) {
      return false;
    }
    const id = item.dispatchId.trim();
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
  }
  return true;
}

export function isNodeRegisterFrame(frame: unknown): frame is NodeRegisterFrame {
  if (!isRecord(frame) || frame.type !== "node.register") {
    return false;
  }
  const caps = frame.capabilities;
  if (
    !isRecord(caps) ||
    (caps.harnessVersion !== undefined && caps.harnessVersion !== 1)
  ) {
    return false;
  }
  const negotiatedHarness = caps.harnessVersion === 1;
  return (
    typeof frame.token === "string" &&
    typeof frame.nodeId === "string" &&
    frame.nodeId.length > 0 &&
    (frame.tenantId === undefined || typeof frame.tenantId === "string") &&
    isNodeHostType(frame.hostType) &&
    typeof frame.hostname === "string" &&
    Array.isArray(frame.repoRoots) &&
    frame.repoRoots.every((r) => typeof r === "string") &&
    Array.isArray(caps.dialects) &&
    caps.dialects.every((d) =>
      negotiatedHarness ? isAgentDialectId(d) : isNonBlankString(d),
    ) &&
    typeof caps.supportsWorktree === "boolean" &&
    Array.isArray(caps.sandboxBackends) &&
    caps.sandboxBackends.every(isSandboxBackend) &&
    isPositiveSafeInt(caps.maxConcurrentSlots) &&
    (!negotiatedHarness || caps.maxConcurrentSlots <= MAX_NODE_SLOTS) &&
    (caps.supportsEphemeralMirror === undefined ||
      typeof caps.supportsEphemeralMirror === "boolean") &&
    (caps.os === undefined || typeof caps.os === "string") &&
    (caps.arch === undefined || typeof caps.arch === "string") &&
    (caps.detectedAgents === undefined ||
      (Array.isArray(caps.detectedAgents) &&
        caps.detectedAgents.every(
          (agent) =>
            isRecord(agent) &&
            typeof agent.dialect === "string" &&
            typeof agent.binary === "string" &&
            (agent.version === undefined || typeof agent.version === "string") &&
            typeof agent.available === "boolean" &&
            typeof agent.supportsNonInteractive === "boolean",
        ))) &&
    (caps.ccSwitch === undefined || isLocalCcSwitchDiscovery(caps.ccSwitch)) &&
    (caps.supportedProviderAppTypes === undefined ||
      (Array.isArray(caps.supportedProviderAppTypes) &&
        caps.supportedProviderAppTypes.every(isProviderAppType))) &&
    (frame.availability === undefined ||
      isNodeAvailability(frame.availability)) &&
    (frame.telemetry === undefined || isNodeIdleTelemetry(frame.telemetry)) &&
    (frame.activeDispatches === undefined ||
      isValidActiveDispatches(frame.activeDispatches))
  );
}

export function isNodeRegisterOkFrame(
  frame: unknown,
): frame is NodeRegisterOkFrame {
  return (
    isRecord(frame) &&
    frame.type === "node.register_ok" &&
    typeof frame.nodeId === "string" &&
    typeof frame.tenantId === "string" &&
    typeof frame.registeredAt === "number" &&
    typeof frame.heartbeatIntervalMs === "number" &&
    (frame.harnessVersion === undefined || frame.harnessVersion === 1)
  );
}

export function isNodeRegisterErrorFrame(
  frame: unknown,
): frame is NodeRegisterErrorFrame {
  return (
    isRecord(frame) &&
    frame.type === "node.register_error" &&
    typeof frame.error === "string" &&
    (frame.code === undefined || typeof frame.code === "string")
  );
}

export function isNodeHeartbeatFrame(
  frame: unknown,
): frame is NodeHeartbeatFrame {
  return (
    isRecord(frame) &&
    frame.type === "node.heartbeat" &&
    typeof frame.nodeId === "string" &&
    isNonNegativeSafeInt(frame.activeSlots) &&
    isPositiveSafeInt(frame.maxSlots) &&
    frame.activeSlots <= frame.maxSlots &&
    (frame.status === "idle" ||
      frame.status === "busy" ||
      frame.status === "draining") &&
    (frame.availability === undefined ||
      isNodeAvailability(frame.availability)) &&
    (frame.telemetry === undefined || isNodeIdleTelemetry(frame.telemetry)) &&
    (frame.providerHealth === undefined ||
      (Array.isArray(frame.providerHealth) &&
        frame.providerHealth.every(isProviderHealthSnapshot))) &&
    typeof frame.timestamp === "number"
  );
}

export function isNodeRpcRequestFrame(
  frame: unknown,
): frame is NodeRpcRequestFrame {
  if (
    !isRecord(frame) ||
    frame.type !== "req" ||
    typeof frame.id !== "string" ||
    !isNodeRpcMethod(frame.method) ||
    !isRecord(frame.params)
  ) {
    return false;
  }
  if (frame.method === "worktree.provision") {
    const { repoRoot, repoUrl } = frame.params;
    return (
      (typeof repoRoot === "string" && !!repoRoot.trim() && repoUrl === undefined) ||
      (typeof repoUrl === "string" && !!repoUrl.trim() && repoRoot === undefined)
    );
  }
  if (
    frame.method === "dispatch.execute" &&
    frame.params.providerRoute !== undefined
  ) {
    return isDispatchProviderRoute(frame.params.providerRoute);
  }
  return true;
}

export function isNodeRpcResponseFrame(
  frame: unknown,
): frame is NodeRpcResponseFrame {
  if (
    !isRecord(frame) ||
    frame.type !== "res" ||
    typeof frame.id !== "string" ||
    typeof frame.ok !== "boolean"
  ) {
    return false;
  }
  if (frame.ok) {
    return frame.result !== undefined;
  }
  return (
    isRecord(frame.error) &&
    typeof frame.error.code === "string" &&
    typeof frame.error.message === "string"
  );
}

function isValidHarnessTerminalMeta(data: Record<string, unknown>): boolean {
  return (
    isValidEventId(data.eventId) &&
    (data.lastLogSeq === undefined || isNonNegativeSafeInt(data.lastLogSeq)) &&
    (data.truncatedLogChunks === undefined ||
      isNonNegativeSafeInt(data.truncatedLogChunks))
  );
}

function hasNoHarnessTerminalFields(data: Record<string, unknown>): boolean {
  return (
    data.eventId === undefined &&
    data.lastLogSeq === undefined &&
    data.truncatedLogChunks === undefined &&
    data.tokensUsed === undefined &&
    data.exitCode === undefined &&
    data.gatePassed === undefined &&
    data.changedFiles === undefined &&
    data.commitSha === undefined
  );
}

function isValidHarnessEventData(
  event: NodeEventName,
  data: Record<string, unknown>,
): boolean {
  if (
    !isNonBlankString(data.dispatchId) ||
    !isNonBlankString(data.runId) ||
    !isNonBlankString(data.taskId) ||
    !isPositiveSafeInt(data.leaseToken)
  ) {
    return false;
  }
  switch (event) {
    case "dispatch.log":
      return (
        hasNoHarnessTerminalFields(data) &&
        (data.nodeId === undefined || isNonBlankString(data.nodeId)) &&
        (data.stream === "stdout" || data.stream === "stderr") &&
        typeof data.chunk === "string" &&
        isPositiveSafeInt(data.seq) &&
        isNonNegativeFiniteNumber(data.ts)
      );
    case "dispatch.needs_you":
      return (
        hasNoHarnessTerminalFields(data) &&
        isNonBlankString(data.question) &&
        (data.options === undefined || isNonBlankStringArray(data.options)) &&
        (data.title === undefined || typeof data.title === "string")
      );
    case "dispatch.completed":
      return (
        isValidHarnessTerminalMeta(data) &&
        isNonBlankStringArray(data.changedFiles) &&
        typeof data.gateCommand === "string" &&
        typeof data.gatePassed === "boolean" &&
        typeof data.commitSha === "string" &&
        (isNonBlankString(data.commitSha) ||
          (data.commitSha === "" &&
            (data.changedFiles.length === 0 || !data.gatePassed))) &&
        isSandboxBackend(data.sandboxBackend) &&
        typeof data.summary === "string" &&
        isNonNegativeSafeInt(data.exitCode) &&
        (data.memoryRuleExtracted === undefined ||
          typeof data.memoryRuleExtracted === "string") &&
        (data.tokensUsed === undefined ||
          isNonNegativeSafeInt(data.tokensUsed)) &&
        (data.wipAppliedArtifactId === undefined ||
          isNonBlankString(data.wipAppliedArtifactId))
      );
    case "dispatch.failed":
      return (
        isValidHarnessTerminalMeta(data) &&
        isNonBlankString(data.reason) &&
        typeof data.detail === "string" &&
        (data.exitCode === undefined || isNonNegativeSafeInt(data.exitCode)) &&
        (data.sandboxBackend === undefined ||
          isSandboxBackend(data.sandboxBackend))
      );
    case "node.preempted":
      return (
        isValidHarnessTerminalMeta(data) &&
        isNonBlankString(data.nodeId) &&
        isNonBlankString(data.reason) &&
        isNonNegativeFiniteNumber(data.hidIdleSec) &&
        isNonNegativeFiniteNumber(data.ts) &&
        (data.wipPatch === undefined || typeof data.wipPatch === "string") &&
        (data.baseCommitSha === undefined ||
          isNonBlankString(data.baseCommitSha)) &&
        (data.uncommittedFiles === undefined ||
          isNonBlankStringArray(data.uncommittedFiles)) &&
        (data.wipArtifactId === undefined ||
          isNonBlankString(data.wipArtifactId))
      );
  }
}

export function isNodeEventFrame(frame: unknown): frame is NodeEventFrame {
  if (
    !isRecord(frame) ||
    frame.type !== "event" ||
    !isNodeEventName(frame.event) ||
    !isRecord(frame.data)
  ) {
    return false;
  }
  const { data } = frame;
  if (
    data.leaseToken === undefined &&
    data.eventId === undefined &&
    data.lastLogSeq === undefined &&
    data.truncatedLogChunks === undefined
  ) {
    return true;
  }
  return isValidHarnessEventData(frame.event, data);
}

export function isNodeEventAckFrame(
  frame: unknown,
): frame is NodeEventAckFrame {
  return (
    isRecord(frame) &&
    frame.type === "node.event_ack" &&
    isValidEventId(frame.eventId) &&
    typeof frame.accepted === "boolean" &&
    (frame.duplicate === undefined || typeof frame.duplicate === "boolean")
  );
}
