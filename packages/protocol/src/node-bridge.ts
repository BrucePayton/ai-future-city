import type {
  AgentDialectId,
  AgentEffortLevel,
  WorkerLivenessState,
  WorktreeIsolationMode,
} from "./orchestration.js";

/**
 * Multi-Connection Node Bridge Protocol (`/ws/node-bridge`)
 *
 * Shared Single Source of Truth (SSOT) across:
 * - `ai-future-city` (`@aifc/backend-gateway` control plane & connection pool)
 * - `OCRA/orca` (`orca aifc bridge` host execution & seatbelt/process-guarded sandbox)
 * - `AIFutureCity-Web/Aifuturecity` (`GET /api/nodes` & realtime `dispatch.log` streaming)
 */

export const NODE_BRIDGE_WS_PATH = "/ws/node-bridge" as const;
export const LEGACY_OPENCLAW_INBOUND_WS_PATH = "/ws/openclaw-inbound" as const;

export const NODE_HEARTBEAT_INTERVAL_MS = 30_000 as const;
export const NODE_HEARTBEAT_SWEEP_INTERVAL_MS = 15_000 as const;
export const NODE_HEARTBEAT_TIMEOUT_MS = 60_000 as const;
export const DEFAULT_SANDBOX_MAX_EXECUTION_MS = 900_000 as const;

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

export type NodeHostType = "orca" | "openclaw" | "local-cli" | "cloud-runner";

export const NODE_HOST_TYPES: readonly NodeHostType[] = [
  "orca",
  "openclaw",
  "local-cli",
  "cloud-runner",
] as const;

export type SandboxBackend =
  | "seatbelt"
  | "docker"
  | "ephemeral-vm"
  | "process-guarded";

export const SANDBOX_BACKENDS: readonly SandboxBackend[] = [
  "seatbelt",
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
  };
}

export interface NodeCapabilities {
  dialects: AgentDialectId[];
  supportsWorktree: boolean;
  sandboxBackends: SandboxBackend[];
  maxConcurrentSlots: number;
}

export type NodeActiveStatus = "idle" | "busy" | "draining";
export type NodeStatus = NodeActiveStatus | "offline";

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

export interface NodeRegisterFrame {
  type: "node.register";
  token: string;
  /** Globally unique host node identifier, e.g. `"orca-macbook-zhengpei"`. */
  nodeId: string;
  tenantId?: string;
  hostType: NodeHostType;
  hostname: string;
  /** Whitelisted local git repository roots allowed to accept dispatches. */
  repoRoots: string[];
  capabilities: NodeCapabilities;
}

export interface NodeRegisterOkFrame {
  type: "node.register_ok";
  nodeId: string;
  tenantId: string;
  registeredAt: number;
  heartbeatIntervalMs: number;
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
  activeSlots: number;
  maxSlots: number;
  capabilities: NodeCapabilities;
  repoRoots: string[];
  lastHeartbeatAt: number;
  connected?: boolean;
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
  | "worktree.cleanup";

export const NODE_RPC_METHODS: readonly NodeRpcMethod[] = [
  "worktree.provision",
  "dispatch.execute",
  "dispatch.cancel",
  "dispatch.probe",
  "worktree.cleanup",
] as const;

export interface WorktreeProvisionParams {
  dispatchId: string;
  repoRoot: string;
  baseRef: string;
  branchName: string;
  mode: WorktreeIsolationMode;
}

export interface WorktreeProvisionResult {
  worktreePath: string;
  branchName: string;
  headSha: string;
}

export interface DispatchExecuteParams {
  dispatchId: string;
  runId: string;
  taskId: string;
  worktreePath: string;
  dialect: AgentDialectId;
  prompt: string;
  command?: string;
  gateCommand?: string;
  effort?: AgentEffortLevel;
  sandboxPolicy: SandboxPolicy;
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
  "worktree.cleanup": WorktreeCleanupParams;
}

export interface NodeRpcResultMap {
  "worktree.provision": WorktreeProvisionResult;
  "dispatch.execute": DispatchExecuteResult;
  "dispatch.cancel": DispatchCancelResult;
  "dispatch.probe": DispatchProbeResult;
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
  stream: DispatchLogStream;
  chunk: string;
  seq: number;
  ts: number;
}

export interface DispatchNeedsYouEventData {
  dispatchId: string;
  runId: string;
  taskId: string;
  question: string;
  options?: string[];
  title?: string;
}

export interface DispatchCompletedEventData {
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
}

export type DispatchFailureReason =
  | "sandbox_blocked"
  | "worktree_error"
  | "process_exited"
  | "timeout"
  | "cancelled"
  | "internal_error"
  | (string & {});

export interface DispatchFailedEventData {
  dispatchId: string;
  runId: string;
  taskId: string;
  reason: DispatchFailureReason;
  detail: string;
  exitCode?: number;
  sandboxBackend?: SandboxBackend;
}

export type NodeEventName =
  | "dispatch.log"
  | "dispatch.needs_you"
  | "dispatch.completed"
  | "dispatch.failed";

export const NODE_EVENT_NAMES: readonly NodeEventName[] = [
  "dispatch.log",
  "dispatch.needs_you",
  "dispatch.completed",
  "dispatch.failed",
] as const;

export interface NodeEventDataMap {
  "dispatch.log": DispatchLogEventData;
  "dispatch.needs_you": DispatchNeedsYouEventData;
  "dispatch.completed": DispatchCompletedEventData;
  "dispatch.failed": DispatchFailedEventData;
}

export type NodeEventFrame<E extends NodeEventName = NodeEventName> = {
  [K in E]: {
    type: "event";
    event: K;
    data: NodeEventDataMap[K];
  };
}[E];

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
  | NodeRpcRequestFrame;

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

export function isNodeRegisterFrame(frame: unknown): frame is NodeRegisterFrame {
  if (!isRecord(frame) || frame.type !== "node.register") {
    return false;
  }
  const caps = frame.capabilities;
  return (
    typeof frame.token === "string" &&
    typeof frame.nodeId === "string" &&
    frame.nodeId.length > 0 &&
    (frame.tenantId === undefined || typeof frame.tenantId === "string") &&
    isNodeHostType(frame.hostType) &&
    typeof frame.hostname === "string" &&
    Array.isArray(frame.repoRoots) &&
    frame.repoRoots.every((r) => typeof r === "string") &&
    isRecord(caps) &&
    Array.isArray(caps.dialects) &&
    typeof caps.supportsWorktree === "boolean" &&
    Array.isArray(caps.sandboxBackends) &&
    caps.sandboxBackends.every(isSandboxBackend) &&
    typeof caps.maxConcurrentSlots === "number"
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
    typeof frame.heartbeatIntervalMs === "number"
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
    typeof frame.activeSlots === "number" &&
    typeof frame.maxSlots === "number" &&
    (frame.status === "idle" ||
      frame.status === "busy" ||
      frame.status === "draining") &&
    typeof frame.timestamp === "number"
  );
}

export function isNodeRpcRequestFrame(
  frame: unknown,
): frame is NodeRpcRequestFrame {
  return (
    isRecord(frame) &&
    frame.type === "req" &&
    typeof frame.id === "string" &&
    isNodeRpcMethod(frame.method) &&
    isRecord(frame.params)
  );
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

export function isNodeEventFrame(frame: unknown): frame is NodeEventFrame {
  return (
    isRecord(frame) &&
    frame.type === "event" &&
    isNodeEventName(frame.event) &&
    isRecord(frame.data)
  );
}
