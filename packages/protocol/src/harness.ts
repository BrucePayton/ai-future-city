import type { ReviewVerdictValue, TaskReviewStatus } from "./agent-team.js";
import type {
  DispatchFailureReason,
  DispatchLogStream,
  NodeHostType,
  NodePreemptReason,
  SandboxBackend,
} from "./node-bridge.js";
import type {
  AgentDialectId,
  DispatchPriority,
  HostPlacementTarget,
  OrchestrationRunStatus,
  OrchestrationTaskStatus,
  WorkerDispatchStatus,
  WorkerLivenessState,
  WorktreeLeaseStatus,
} from "./orchestration.js";

/**
 * AIFutureCity Harness Runtime Diagnostics & Long-Horizon State Graph Protocol (H-01 SSOT)
 *
 * Read-only structured contracts for:
 * - `GET /api/orchestration/runs/:runId/analysis` (`aifc-node analyze run <runId>`)
 * - `GET /api/orchestration/runs/:runId/state-graph` (`aifc-node analyze graph <runId>`)
 *
 * Redaction invariant: responses NEVER include raw log text, mail bodies, credentials,
 * WIP patches, free-text worker summaries, or raw command strings.
 */

export const STATE_GRAPH_DEFAULT_AFTER = 0 as const;
export const STATE_GRAPH_DEFAULT_LIMIT = 200 as const;
export const STATE_GRAPH_MIN_LIMIT = 1 as const;
export const STATE_GRAPH_MAX_LIMIT = 500 as const;

// ============================================================================
// 1. Whitelisted Log Signals & Structured Evidence
// ============================================================================

export const LOG_SIGNAL_CODES = [
  "typecheck_error",
  "build_error",
  "test_failure",
  "lint_error",
  "syntax_error",
  "module_not_found",
  "permission_denied",
  "command_blocked",
  "network_denied",
  "oom_killed",
  "sigterm_received",
  "sigkill_received",
  "git_conflict",
  "timeout_warning",
  "rate_limited",
] as const;

export type LogSignalCode = (typeof LOG_SIGNAL_CODES)[number];

export interface DispatchLogSignal {
  code: LogSignalCode;
  stream: DispatchLogStream;
  /** First `dispatch.log` frame sequence number where this signal was matched. */
  seq: number;
  /** Latest `dispatch.log` frame sequence number where this signal was matched. */
  lastSeq?: number;
  count: number;
}

export interface DispatchLogSummary {
  stdoutChunks: number;
  stderrChunks: number;
  stdoutBytes: number;
  stderrBytes: number;
  lastSeq: number;
  /** Total unreceived log chunks (sequence gaps or rate-limited node drops). */
  missingChunks?: number;
  /** Total received log chunks with truncated/incomplete content. */
  truncatedChunks?: number;
  firstChunkAt?: number;
  lastChunkAt?: number;
  /** Whitelisted signal matches only; raw stdout/stderr text is never stored or returned. */
  signals: DispatchLogSignal[];
}

export const RUN_EVIDENCE_KINDS = [
  "transition",
  "gate_result",
  "exit_status",
  "lease_fence",
  "heartbeat_timeout",
  "preemption",
  "policy_violation",
  "resource_limit",
  "review_verdict",
  "merge_result",
  "mail_hold",
  "needs_you",
  "log_signal",
] as const;

export type RunEvidenceKind = (typeof RUN_EVIDENCE_KINDS)[number];

export interface RunEvidence {
  kind: RunEvidenceKind;
  /** Cross-reference to an immutable `RunTransition.seq` in the same run. */
  transitionSeq?: number;
  taskId?: string;
  dispatchId?: string;
  nodeId?: string;
  mailId?: string;
  itemId?: string;
  leaseToken?: number;
  signalCode?: LogSignalCode;
  /** Sequence number (`dispatch.log.seq`) of a whitelisted signal observation. */
  logSeq?: number;
  exitCode?: number;
  gatePassed?: boolean;
  commitSha?: string;
  expectedCommitSha?: string;
  conflictFileCount?: number;
  verdict?: ReviewVerdictValue;
  /** Machine reason or error code (e.g. failure reason, preemption reason, or conflict code). */
  reasonCode?: string;
  observedAt?: number;
}

// ============================================================================
// 2. Immutable Incremental State Graph (`/api/orchestration/runs/:runId/state-graph`)
// ============================================================================

export const RUN_TRANSITION_TYPES = [
  "run",
  "task",
  "dispatch",
  "review",
  "lease",
  "mail",
  "decision",
] as const;

export type RunTransitionType = (typeof RUN_TRANSITION_TYPES)[number];

export interface RunTransition {
  /** Per-run 1-based strictly increasing immutable sequence number. */
  seq: number;
  type: RunTransitionType;
  taskId?: string;
  dispatchId?: string;
  nodeId?: string;
  hostType?: NodeHostType;
  leaseToken?: number;
  /** Previous state (`null` on initial entity creation). */
  from: string | null;
  /** Target state after transition. */
  to: string;
  /** Machine-readable event or action trigger (e.g. `"dispatch.started"`, `"gate.failed"`). */
  trigger: string;
  /** Unix timestamp in milliseconds when the transition was committed. */
  timestamp: number;
  /** Optional `seq` of an earlier transition in the same run that causally triggered this event. */
  causedBySeq?: number;
  evidence: RunEvidence[];
}

export interface RunStateGraphQuery {
  /** Exclusive sequence cursor (`seq > after`); non-negative integer, defaults to `0`. */
  after?: number;
  /** Page size (`1..500`); integer, defaults to `200`. */
  limit?: number;
}

export interface RunStateGraph {
  ok: true;
  runId: string;
  runStatus: OrchestrationRunStatus;
  after: number;
  limit: number;
  transitions: RunTransition[];
  /** Highest `seq` in `transitions`, or `after` when `transitions` is empty. */
  nextSeq: number;
  hasMore: boolean;
}

// ============================================================================
// 3. Structured Run & Root-Cause Analysis (`/api/orchestration/runs/:runId/analysis`)
// ============================================================================

export const RUN_EDGE_KINDS = [
  "depends_on",
  "delegated",
  "dispatched",
  "retry",
  "review",
  "handoff",
] as const;

export type RunEdgeKind = (typeof RUN_EDGE_KINDS)[number];

export interface RunGraphEdge {
  kind: RunEdgeKind;
  fromId: string;
  toId: string;
  seq?: number;
}

export const RUN_ROOT_CAUSE_STATUSES = ["active", "recovered"] as const;
export type RunRootCauseStatus = (typeof RUN_ROOT_CAUSE_STATUSES)[number];

export const RUN_ROOT_CAUSE_CONFIDENCES = ["high", "medium", "low"] as const;
export type RunRootCauseConfidence = (typeof RUN_ROOT_CAUSE_CONFIDENCES)[number];

export const RUN_ROOT_CAUSE_CATEGORIES = [
  "gate_failed",
  "worker_exited",
  "node_offline",
  "preempted",
  "policy_blocked",
  "budget_exceeded",
  "memory_limit_exceeded",
  "network_blocked",
  "worktree_error",
  "lease_conflict",
  "timeout",
  "cancelled",
  "review_rejected",
  "merge_conflict",
  "pending_decision",
  "insufficient_evidence",
] as const;

export type RunRootCauseCategory = (typeof RUN_ROOT_CAUSE_CATEGORIES)[number];

export interface RunRootCause {
  id: string;
  status: RunRootCauseStatus;
  category: RunRootCauseCategory;
  confidence: RunRootCauseConfidence;
  /** Structured verifiable evidence; mere stderr presence or correlation never suffices. */
  evidence: RunEvidence[];
  directTaskIds: string[];
  /** Downstream tasks transitively blocked or impacted via `depends_on` / `delegated`. */
  transitiveTaskIds: string[];
  dispatchId?: string;
  nodeId?: string;
  recoveredByDispatchId?: string;
  recoveredAtSeq?: number;
  /** Deterministic Chinese remediation guidance mapped from category and structured evidence. */
  remediation: string;
}

export interface RunGateStatus {
  configured: boolean;
  executed: boolean;
  passed?: boolean;
  exitCode?: number;
  verifiedAt?: number;
}

export interface RunExecutorInfo {
  assistantId?: string;
  botId?: string;
  botAddress?: string;
  dialect: AgentDialectId;
  nodeId?: string;
  hostType?: NodeHostType;
  hostPlacement?: HostPlacementTarget;
  sandboxBackend?: SandboxBackend;
  routedViaFailover?: boolean;
}

export interface RunDispatchAnalysis {
  dispatchId: string;
  taskId: string;
  attempt: number;
  reworkAttempt?: number;
  status: WorkerDispatchStatus;
  liveness: WorkerLivenessState;
  leaseToken?: number;
  leaseStatus: WorktreeLeaseStatus;
  executor: RunExecutorInfo;
  gate: RunGateStatus;
  logSummary: DispatchLogSummary;
  failureReason?: DispatchFailureReason;
  preemptReason?: NodePreemptReason;
  commitSha?: string;
  changedFileCount?: number;
  tokensUsed?: number;
  startedAt: number;
  updatedAt: number;
  durationMs: number;
}

export interface RunTaskAnalysis {
  taskId: string;
  parentTaskId?: string;
  nestedDepth: number;
  status: OrchestrationTaskStatus;
  reviewStatus?: TaskReviewStatus;
  priority?: DispatchPriority;
  dependsOn: string[];
  activeDispatchId?: string;
  latestLeaseToken?: number;
  reworkCount: number;
  maxReworkAttempts: number;
  requeueCount: number;
  executor: RunExecutorInfo;
  gate: RunGateStatus;
  commitSha?: string;
  mergeCommitSha?: string;
  merged?: boolean;
  dispatches: RunDispatchAnalysis[];
  createdAt: number;
  updatedAt: number;
}

export interface RunAnalysisSummary {
  totalTasks: number;
  settledTasks: number;
  failedTasks: number;
  blockedTasks: number;
  activeTasks: number;
  totalDispatches: number;
  reworkDispatches: number;
  preemptedDispatches: number;
  openNeedsYou: number;
  activeRootCauses: number;
  recoveredRootCauses: number;
  lastTransitionSeq: number;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
}

export interface RunAnalysis {
  ok: true;
  runId: string;
  runStatus: OrchestrationRunStatus;
  generatedAt: number;
  summary: RunAnalysisSummary;
  tasks: RunTaskAnalysis[];
  edges: RunGraphEdge[];
  rootCauses: RunRootCause[];
}

// ============================================================================
// 4. Runtime Type Guards
// ============================================================================

function isStringIn<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isLogSignalCode(value: unknown): value is LogSignalCode {
  return isStringIn(LOG_SIGNAL_CODES, value);
}

export function isRunEvidenceKind(value: unknown): value is RunEvidenceKind {
  return isStringIn(RUN_EVIDENCE_KINDS, value);
}

export function isRunTransitionType(value: unknown): value is RunTransitionType {
  return isStringIn(RUN_TRANSITION_TYPES, value);
}

export function isRunEdgeKind(value: unknown): value is RunEdgeKind {
  return isStringIn(RUN_EDGE_KINDS, value);
}

export function isRunRootCauseStatus(
  value: unknown,
): value is RunRootCauseStatus {
  return isStringIn(RUN_ROOT_CAUSE_STATUSES, value);
}

export function isRunRootCauseConfidence(
  value: unknown,
): value is RunRootCauseConfidence {
  return isStringIn(RUN_ROOT_CAUSE_CONFIDENCES, value);
}

export function isRunRootCauseCategory(
  value: unknown,
): value is RunRootCauseCategory {
  return isStringIn(RUN_ROOT_CAUSE_CATEGORIES, value);
}
