/**
 * Dual-mode (SQLite + PostgreSQL) isomorphic persistence store for:
 * - `execution_nodes`
 * - `orchestration_runs`
 * - `orchestration_tasks`
 * - `orchestration_dispatches`
 * - `orchestration_mail`
 * - `orchestration_needs_you`
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isLogSignalCode,
  isNodeAvailability,
  isNodeHostType,
  isNodeIdleTelemetry,
  isReviewVerdictValue,
  isRunEvidenceKind,
  isRunTransitionType,
  isSandboxBackend,
  LOG_SIGNAL_CODES,
  normalizeNodeHostType,
  type AgentDialectId,
  type AgentEffortLevel,
  type DispatchLogSignal,
  type DispatchLogSummary,
  type DispatchPriority,
  type EscalationStopReason,
  type MountedAssetIds,
  type NeedsYouItem,
  type NeedsYouReason,
  type NodeAvailability,
  type NodeCapabilities,
  type NodeHostType,
  type NodeIdleTelemetry,
  type NodeStatus,
  type NodeSummary,
  type OrchestrationMail,
  type OrchestrationMailType,
  type OrchestrationRun,
  type OrchestrationRunStatus,
  type OrchestrationTask,
  type OrchestrationTaskStatus,
  type ReviewVerdictValue,
  type RunEvidence,
  type RunTransition,
  type SandboxBackend,
  type TaskSpec,
  type VerificationReceipt,
  type WorkerDispatch,
  type WorkerDispatchStatus,
  type WorkerLivenessState,
  type WorktreeIsolationMode,
  type WorktreeLease,
} from "@aifc/protocol";
import type { Pool } from "pg";

import { isSameTenant } from "../server/auth-middleware.js";
import { DEFAULT_TENANT_ID } from "./client.js";

export type OrchestrationRuntimeMode = "live" | "simulated";

export type PersistedOrchestrationRun = OrchestrationRun & {
  tenantId?: string;
  runtimeMode?: OrchestrationRuntimeMode;
};

export interface PersistedDispatchHarnessMetadata {
  log?: DispatchLogSummary;
  eventId?: string;
  failureReason?: string;
  exitCode?: number;
  gatePassed?: boolean;
  reviewedCommitSha?: string;
  commitSha?: string;
  verifiedAt?: number;
  preemptReason?: string;
  tokensUsed?: number;
  sandboxBackend?: SandboxBackend;
  hostType?: NodeHostType;
  changedFileCount?: number;
  verdict?: ReviewVerdictValue;
}

export type PersistedWorkerDispatch = WorkerDispatch & {
  nodeId?: string;
  repoRoot?: string;
  runtimeMode?: OrchestrationRuntimeMode;
  sessionId?: string;
  harness?: PersistedDispatchHarnessMetadata;
};

export interface ListRunTransitionsResult {
  transitions: RunTransition[];
  hasMore: boolean;
}

export type PersistedRunSnapshot = {
  run: PersistedOrchestrationRun;
  tasks: OrchestrationTask[];
  dispatches: PersistedWorkerDispatch[];
  mailbox: OrchestrationMail[];
  needsYou: NeedsYouItem[];
};

export interface OrchestrationPersistedState {
  runs: PersistedOrchestrationRun[];
  tasks: OrchestrationTask[];
  dispatches: PersistedWorkerDispatch[];
  mail: OrchestrationMail[];
  needsYou: NeedsYouItem[];
}

export interface ListNodesFilter {
  tenantId?: string;
  status?: NodeStatus;
  availability?: NodeAvailability;
}

export interface IOrchestrationStore {
  init(): Promise<void>;
  loadAll(): Promise<OrchestrationPersistedState>;
  loadAllSync?(): OrchestrationPersistedState;
  saveRunSnapshot(
    snapshot: PersistedRunSnapshot,
    transitions?: readonly RunTransition[],
  ): void | Promise<void>;
  listRunTransitions?(
    runId: string,
    after: number,
    limit: number,
  ): ListRunTransitionsResult | Promise<ListRunTransitionsResult>;
  getLastRunTransitionSeq?(runId: string): number | Promise<number>;
  getRunSnapshot?(
    runId: string,
  ): PersistedRunSnapshot | undefined | Promise<PersistedRunSnapshot | undefined>;
  getRunStatus?(
    runId: string,
  ): OrchestrationRunStatus | undefined | Promise<OrchestrationRunStatus | undefined>;
  upsertDispatch(dispatch: PersistedWorkerDispatch): void | Promise<void>;
  upsertNode(node: NodeSummary): void | Promise<void>;
  markNodeOffline(
    nodeId: string,
    updatedAt?: number,
    tenantId?: string,
  ): void | Promise<void>;
  listNodes(filter?: ListNodesFilter): Promise<NodeSummary[]>;
  listNodesSync?(filter?: ListNodesFilter): NodeSummary[];
  close(): void | Promise<void>;
}

const DEFAULT_CAPABILITIES: NodeCapabilities = {
  dialects: ["openclaw"],
  supportsWorktree: false,
  sandboxBackends: ["process-guarded"],
  maxConcurrentSlots: 1,
};

const DEFAULT_TASK_SPEC: TaskSpec = {
  target: "",
  constraints: [],
  editablePaths: [],
  requiredEvidence: [],
  deliverable: "",
};

const DEFAULT_WORKTREE_LEASE: WorktreeLease = {
  leaseId: "lease-default",
  mode: "current",
  branchName: "origin/main",
  worktreePath: "/workspace",
  baseRef: "origin/main",
  hostPlacement: "local",
  hostLabel: "local-aifc-daemon",
  status: "active",
  createdAt: 0,
};

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "object") return raw as T;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function toNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function toOptionalNumber(val: unknown): number | undefined {
  if (val === null || val === undefined) return undefined;
  return toNumber(val);
}

function toBoolean(val: unknown, fallback = false): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "bigint") return val !== 0n;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "1" || lower === "true" || lower === "t") return true;
    if (lower === "0" || lower === "false" || lower === "f") return false;
  }
  return fallback;
}

function normalizePriority(raw: unknown): DispatchPriority {
  if (raw === "idle" || raw === "normal" || raw === "urgent") {
    return raw;
  }
  return "normal";
}

// Keep the optional team fields in existing JSON columns on both databases.
function taskTeam(t: Partial<OrchestrationTask>) {
  const {
    parentTaskId,
    spawnedByDispatchId,
    nestedDepth,
    reviewStatus,
    reviewerBotId,
    reviewerBotAddress,
    reviewerDispatchId,
    reviewFeedback,
    pendingWipArtifactId,
    lastWipNodeId,
  } = t;
  return {
    parentTaskId,
    spawnedByDispatchId,
    nestedDepth,
    reviewStatus,
    reviewerBotId,
    reviewerBotAddress,
    reviewerDispatchId,
    reviewFeedback,
    pendingWipArtifactId,
    lastWipNodeId,
  };
}

function dispatchTeam({
  parentDispatchId,
  nestedDepth,
  capabilityManifest,
}: PersistedWorkerDispatch) {
  return { parentDispatchId, nestedDepth, capabilityManifest };
}

type DispatchExtraMetadata = Partial<ReturnType<typeof dispatchTeam>> & {
  repoRoot?: string;
  runtimeMode?: OrchestrationRuntimeMode;
  sessionId?: string;
  priority?: DispatchPriority;
  mountedAssetIds?: MountedAssetIds;
  injectedExperienceIds?: string[];
  distilledExperienceId?: string;
  disableExperienceInjection?: boolean;
  reworkAttempt?: number;
  harness?: PersistedDispatchHarnessMetadata;
};

export const WHITELISTED_DISPATCH_FAILURE_REASONS = [
  "sandbox_blocked",
  "budget_exceeded",
  "memory_limit_exceeded",
  "network_blocked",
  "worktree_error",
  "process_exited",
  "timeout",
  "cancelled",
  "preempted",
  "internal_error",
  "gate_failed",
  "policy_blocked",
  "node_offline",
  "lease_conflict",
  "review_rejected",
  "merge_conflict",
  "worker_exited",
  "exited",
  "lost",
] as const;

export type WhitelistedDispatchFailureReason =
  (typeof WHITELISTED_DISPATCH_FAILURE_REASONS)[number];

const FAILURE_REASON_SET = new Set<string>(WHITELISTED_DISPATCH_FAILURE_REASONS);

export const WHITELISTED_NODE_PREEMPT_REASONS = [
  "user_activity_detected",
  "outside_allowed_window",
  "resource_pressure",
  "node_draining",
] as const;

export type WhitelistedNodePreemptReason =
  (typeof WHITELISTED_NODE_PREEMPT_REASONS)[number];

const PREEMPT_REASON_SET = new Set<string>(WHITELISTED_NODE_PREEMPT_REASONS);

const EVIDENCE_REASON_CODE_SET = new Set<string>([
  ...WHITELISTED_DISPATCH_FAILURE_REASONS,
  ...WHITELISTED_NODE_PREEMPT_REASONS,
  "decision_question",
  "policy_gate",
  "liveness_unverifiable",
  "rework_exhausted",
  "merged",
  "pending_review",
  "daily_budget_exceeded",
  "question_hold",
  "handoff_hold",
  "review_hold",
  "heartbeat_timeout",
  "disconnected",
]);

const TRANSITION_STATE_SET = new Set<string>([
  "active",
  "needs_you",
  "completed",
  "failed",
  "pending",
  "ready",
  "dispatched",
  "settled",
  "working",
  "waiting_reply",
  "closed",
  "exited",
  "lost",
  "preempted",
  "not_required",
  "pending_review",
  "approved",
  "changes_requested",
  "merged_cleaned",
  "cleaned_unmerged",
  "abandoned_cleaned",
  "status",
  "question",
  "reply",
  "handoff",
  "escalation",
  "worker_done",
  "review_request",
  "review_verdict",
  "open",
  "resolved",
]);

const SUSPECTED_SECRET_PREFIX_RE =
  /^(?:sk-|ghp_|gho_|ghs_|github_pat_|xox[baprs]-|eyJ|Bearer\s)/i;
const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_COMMIT_SHA_RE = /^[0-9a-fA-F]{3,64}$/;
const SAFE_TRIGGER_RE = /^[a-z][a-z0-9_.]*[a-z0-9]$/;
const MAX_LOG_SIGNALS = LOG_SIGNAL_CODES.length * 2;

function extractWhitelistedEnum<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<string>,
): T | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (allowed.has(trimmed)) return trimmed as T;
  const leading = trimmed.match(/^\[?([a-z][a-z0-9_]{1,40})\]?(?:[:\s]|$)/)?.[1];
  if (leading && allowed.has(leading)) return leading as T;
  return undefined;
}

export function sanitizeFailureReason(
  raw: unknown,
): WhitelistedDispatchFailureReason | undefined {
  return extractWhitelistedEnum<WhitelistedDispatchFailureReason>(
    raw,
    FAILURE_REASON_SET,
  );
}

export function sanitizePreemptReason(
  raw: unknown,
): WhitelistedNodePreemptReason | undefined {
  return extractWhitelistedEnum<WhitelistedNodePreemptReason>(
    raw,
    PREEMPT_REASON_SET,
  );
}

export function sanitizeEvidenceReasonCode(raw: unknown): string | undefined {
  return extractWhitelistedEnum<string>(raw, EVIDENCE_REASON_CODE_SET);
}

export function sanitizeSafeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !SAFE_IDENTIFIER_RE.test(trimmed) ||
    SUSPECTED_SECRET_PREFIX_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function sanitizeCommitSha(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_COMMIT_SHA_RE.test(trimmed) ? trimmed : undefined;
}

function toSafeNonNegInt(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === "bigint") {
    return raw >= 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(raw)
      : undefined;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

function toSafeInt(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) ? raw : undefined;
  }
  if (typeof raw === "bigint") {
    return raw >= BigInt(Number.MIN_SAFE_INTEGER) &&
      raw <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(raw)
      : undefined;
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

export function sanitizeDispatchLogSummary(
  raw: unknown,
): DispatchLogSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const stdoutChunks = toSafeNonNegInt(obj.stdoutChunks) ?? 0;
  const stderrChunks = toSafeNonNegInt(obj.stderrChunks) ?? 0;
  const stdoutBytes = toSafeNonNegInt(obj.stdoutBytes) ?? 0;
  const stderrBytes = toSafeNonNegInt(obj.stderrBytes) ?? 0;
  const lastSeq = toSafeNonNegInt(obj.lastSeq) ?? 0;
  const missingChunks = toSafeNonNegInt(obj.missingChunks);
  const truncatedChunks = toSafeNonNegInt(obj.truncatedChunks);
  const firstChunkAt = toSafeNonNegInt(obj.firstChunkAt);
  const lastChunkAt = toSafeNonNegInt(obj.lastChunkAt);
  const signals: DispatchLogSignal[] = [];
  if (Array.isArray(obj.signals)) {
    for (const item of obj.signals) {
      if (signals.length >= MAX_LOG_SIGNALS) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      if (!isLogSignalCode(s.code)) continue;
      if (s.stream !== "stdout" && s.stream !== "stderr") continue;
      const seq = toSafeNonNegInt(s.seq);
      const count = toSafeNonNegInt(s.count);
      if (seq === undefined || count === undefined || count < 1) continue;
      const sigLastSeq = toSafeNonNegInt(s.lastSeq);
      signals.push({
        code: s.code,
        stream: s.stream,
        seq,
        ...(sigLastSeq !== undefined ? { lastSeq: sigLastSeq } : {}),
        count,
      });
    }
  }
  return {
    stdoutChunks,
    stderrChunks,
    stdoutBytes,
    stderrBytes,
    lastSeq,
    ...(missingChunks !== undefined ? { missingChunks } : {}),
    ...(truncatedChunks !== undefined ? { truncatedChunks } : {}),
    ...(firstChunkAt !== undefined ? { firstChunkAt } : {}),
    ...(lastChunkAt !== undefined ? { lastChunkAt } : {}),
    signals,
  };
}

export function sanitizeDispatchHarness(
  raw: unknown,
): PersistedDispatchHarnessMetadata | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const log = sanitizeDispatchLogSummary(obj.log);
  const eventId = sanitizeSafeId(obj.eventId);
  const failureReason = sanitizeFailureReason(obj.failureReason);
  const exitCode = toSafeInt(obj.exitCode);
  const gatePassed =
    typeof obj.gatePassed === "boolean" ? obj.gatePassed : undefined;
  const reviewedCommitSha = sanitizeCommitSha(obj.reviewedCommitSha);
  const commitSha = sanitizeCommitSha(obj.commitSha);
  const verifiedAt = toSafeNonNegInt(obj.verifiedAt);
  const preemptReason = sanitizePreemptReason(obj.preemptReason);
  const tokensUsed = toSafeNonNegInt(obj.tokensUsed);
  const sandboxBackend = isSandboxBackend(obj.sandboxBackend)
    ? obj.sandboxBackend
    : undefined;
  const hostType = isNodeHostType(obj.hostType) ? obj.hostType : undefined;
  const changedFileCount = toSafeNonNegInt(obj.changedFileCount);
  const verdict = isReviewVerdictValue(obj.verdict) ? obj.verdict : undefined;

  const result: PersistedDispatchHarnessMetadata = {
    ...(log ? { log } : {}),
    ...(eventId ? { eventId } : {}),
    ...(failureReason ? { failureReason } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(gatePassed !== undefined ? { gatePassed } : {}),
    ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
    ...(commitSha ? { commitSha } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    ...(preemptReason ? { preemptReason } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(sandboxBackend ? { sandboxBackend } : {}),
    ...(hostType ? { hostType } : {}),
    ...(changedFileCount !== undefined ? { changedFileCount } : {}),
    ...(verdict ? { verdict } : {}),
  };

  return Object.keys(result).length > 0 ? result : undefined;
}

export function sanitizeRunEvidence(raw: unknown): RunEvidence | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isRunEvidenceKind(obj.kind)) return undefined;
  const transitionSeq = toSafeNonNegInt(obj.transitionSeq);
  const taskId = sanitizeSafeId(obj.taskId);
  const dispatchId = sanitizeSafeId(obj.dispatchId);
  const nodeId = sanitizeSafeId(obj.nodeId);
  const mailId = sanitizeSafeId(obj.mailId);
  const itemId = sanitizeSafeId(obj.itemId);
  const leaseToken = toSafeNonNegInt(obj.leaseToken);
  const signalCode = isLogSignalCode(obj.signalCode)
    ? obj.signalCode
    : undefined;
  const logSeq = toSafeNonNegInt(obj.logSeq);
  const exitCode = toSafeInt(obj.exitCode);
  const gatePassed =
    typeof obj.gatePassed === "boolean" ? obj.gatePassed : undefined;
  const commitSha = sanitizeCommitSha(obj.commitSha);
  const expectedCommitSha = sanitizeCommitSha(obj.expectedCommitSha);
  const conflictFileCount = toSafeNonNegInt(obj.conflictFileCount);
  const verdict = isReviewVerdictValue(obj.verdict) ? obj.verdict : undefined;
  const reasonCode = sanitizeEvidenceReasonCode(obj.reasonCode);
  const observedAt = toSafeNonNegInt(obj.observedAt);

  return {
    kind: obj.kind,
    ...(transitionSeq !== undefined && transitionSeq >= 1
      ? { transitionSeq }
      : {}),
    ...(taskId ? { taskId } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(mailId ? { mailId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(leaseToken !== undefined ? { leaseToken } : {}),
    ...(signalCode ? { signalCode } : {}),
    ...(logSeq !== undefined ? { logSeq } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(gatePassed !== undefined ? { gatePassed } : {}),
    ...(commitSha ? { commitSha } : {}),
    ...(expectedCommitSha ? { expectedCommitSha } : {}),
    ...(conflictFileCount !== undefined ? { conflictFileCount } : {}),
    ...(verdict ? { verdict } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
  };
}

export function sanitizeRunTransition(raw: unknown): RunTransition | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const seq = toSafeNonNegInt(obj.seq);
  if (seq === undefined || seq < 1) return undefined;
  if (!isRunTransitionType(obj.type)) return undefined;
  if (
    obj.from !== null &&
    obj.from !== undefined &&
    (typeof obj.from !== "string" || !TRANSITION_STATE_SET.has(obj.from))
  ) {
    return undefined;
  }
  const from = typeof obj.from === "string" ? obj.from : null;
  if (typeof obj.to !== "string" || !TRANSITION_STATE_SET.has(obj.to)) {
    return undefined;
  }
  if (
    typeof obj.trigger !== "string" ||
    obj.trigger.length > 64 ||
    !SAFE_TRIGGER_RE.test(obj.trigger)
  ) {
    return undefined;
  }
  const trigger = obj.trigger;
  const timestamp = toSafeNonNegInt(obj.timestamp);
  if (timestamp === undefined) return undefined;
  const taskId = sanitizeSafeId(obj.taskId);
  const dispatchId = sanitizeSafeId(obj.dispatchId);
  const nodeId = sanitizeSafeId(obj.nodeId);
  const hostType = isNodeHostType(obj.hostType) ? obj.hostType : undefined;
  const leaseToken = toSafeNonNegInt(obj.leaseToken);
  let causedBySeq: number | undefined;
  if (obj.causedBySeq !== undefined && obj.causedBySeq !== null) {
    const causedBySeqRaw = toSafeNonNegInt(obj.causedBySeq);
    if (
      causedBySeqRaw === undefined ||
      causedBySeqRaw < 1 ||
      causedBySeqRaw >= seq
    ) {
      return undefined;
    }
    causedBySeq = causedBySeqRaw;
  }
  if (obj.evidence !== undefined && !Array.isArray(obj.evidence)) {
    return undefined;
  }
  const evidence: RunEvidence[] = [];
  if (Array.isArray(obj.evidence)) {
    for (const item of obj.evidence) {
      if (evidence.length >= 32) break;
      const clean = sanitizeRunEvidence(item);
      if (clean) evidence.push(clean);
    }
  }

  return {
    seq,
    type: obj.type,
    ...(taskId ? { taskId } : {}),
    ...(dispatchId ? { dispatchId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(hostType ? { hostType } : {}),
    ...(leaseToken !== undefined ? { leaseToken } : {}),
    from,
    to: obj.to,
    trigger,
    timestamp,
    ...(causedBySeq !== undefined ? { causedBySeq } : {}),
    evidence,
  };
}

function validateTransitionBatch(
  transitions: readonly RunTransition[],
): RunTransition[] {
  const validated: RunTransition[] = [];
  for (let i = 0; i < transitions.length; i++) {
    const t = sanitizeRunTransition(transitions[i]);
    if (!t) {
      throw new Error(`Invalid run transition at index ${i}`);
    }
    if (i > 0 && t.seq !== validated[i - 1].seq + 1) {
      throw new Error(
        `Non-contiguous run transition seq: expected ${validated[i - 1].seq + 1}, got ${t.seq}`,
      );
    }
    validated.push(t);
  }
  return validated;
}

function buildDispatchExtraMetadata(
  d: PersistedWorkerDispatch,
): DispatchExtraMetadata {
  const harness = sanitizeDispatchHarness(d.harness);
  return {
    ...dispatchTeam(d),
    ...(d.repoRoot ? { repoRoot: d.repoRoot } : {}),
    ...(d.runtimeMode ? { runtimeMode: d.runtimeMode } : {}),
    ...(d.sessionId ? { sessionId: d.sessionId } : {}),
    ...(d.priority ? { priority: d.priority } : {}),
    ...(d.mountedAssetIds ? { mountedAssetIds: d.mountedAssetIds } : {}),
    ...(d.injectedExperienceIds
      ? { injectedExperienceIds: d.injectedExperienceIds }
      : {}),
    ...(d.distilledExperienceId
      ? { distilledExperienceId: d.distilledExperienceId }
      : {}),
    ...(d.disableExperienceInjection
      ? { disableExperienceInjection: true }
      : {}),
    ...(d.reworkAttempt !== undefined
      ? { reworkAttempt: d.reworkAttempt }
      : {}),
    ...(harness ? { harness } : {}),
  };
}

function mapTransitionRow(row: Record<string, unknown>): RunTransition | undefined {
  const rawEvidence = parseJsonValue<unknown[]>(row.evidence_json, []);
  return sanitizeRunTransition({
    seq: row.seq,
    type: row.transition_type,
    taskId: row.task_id ?? undefined,
    dispatchId: row.dispatch_id ?? undefined,
    nodeId: row.node_id ?? undefined,
    hostType: row.host_type ?? undefined,
    leaseToken: toOptionalNumber(row.lease_token),
    from: row.from_state ?? null,
    to: row.to_state,
    trigger: row.trigger,
    timestamp: toNumber(row.timestamp_ms, 0),
    causedBySeq: toOptionalNumber(row.caused_by_seq),
    evidence: Array.isArray(rawEvidence) ? rawEvidence : [],
  });
}

type MailExtraMetadata = {
  subject?: string;
  wakesRecipient?: boolean;
  replyToMailId?: string;
  stopReason?: EscalationStopReason;
};

function mapNodeRow(row: Record<string, unknown>): NodeSummary {
  const status = String(row.status || "offline") as NodeStatus;
  const rawAvailability = row.availability;
  const availability: NodeAvailability =
    status === "offline"
      ? "offline"
      : isNodeAvailability(rawAvailability)
        ? rawAvailability
        : "offline";
  const parsedTelemetry = parseJsonValue<unknown>(row.telemetry_json, null);
  const telemetry: NodeIdleTelemetry | undefined = isNodeIdleTelemetry(
    parsedTelemetry,
  )
    ? parsedTelemetry
    : undefined;

  return {
    nodeId: String(row.node_id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    hostType: normalizeNodeHostType(row.host_type),
    hostname: String(row.hostname || "localhost"),
    status,
    availability,
    ...(telemetry ? { telemetry } : {}),
    activeSlots: toNumber(row.active_slots, 0),
    maxSlots: toNumber(row.max_slots, 1),
    capabilities: parseJsonValue<NodeCapabilities>(
      row.capabilities_json,
      DEFAULT_CAPABILITIES,
    ),
    repoRoots: parseJsonValue<string[]>(row.repo_roots_json, []),
    lastHeartbeatAt: toNumber(row.last_heartbeat_at, 0),
    updatedAt: toNumber(row.updated_at, 0),
    connected: false,
  };
}

function mapRunRow(row: Record<string, unknown>): PersistedOrchestrationRun {
  const runtimeModeRaw = String(row.runtime_mode || "live");
  const runtimeMode: OrchestrationRuntimeMode =
    runtimeModeRaw === "simulated" ? "simulated" : "live";
  const mountedAssetIds = parseJsonValue<MountedAssetIds | null>(
    row.mounted_asset_ids_json,
    null,
  );
  return {
    runId: String(row.run_id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    workspaceId: String(row.workspace_id || "workspace-demo"),
    title: String(row.title || ""),
    goal: String(row.goal || ""),
    repository: String(row.repo_root || "ai-future-city"),
    baseBranch: String(row.base_ref || "origin/main"),
    status: String(row.status || "active") as OrchestrationRunStatus,
    runtimeMode,
    reworkCount: toNumber(row.rework_count, 0),
    maxReworkAttempts: toNumber(row.max_rework_attempts, 2),
    autoMerge: toBoolean(row.auto_merge, false),
    autoSchedule: toBoolean(row.auto_schedule, false),
    ...(mountedAssetIds ? { mountedAssetIds } : {}),
    ...(toBoolean(row.disable_experience_injection, false)
      ? { disableExperienceInjection: true }
      : {}),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapTaskRow(row: Record<string, unknown>): OrchestrationTask {
  const { team, ...spec } = parseJsonValue<
    TaskSpec & { team?: Partial<OrchestrationTask> }
  >(row.spec_json, DEFAULT_TASK_SPEC);
  const receipt = parseJsonValue<VerificationReceipt | null>(
    row.receipt_json,
    null,
  );
  const mountedAssetIds = parseJsonValue<MountedAssetIds | null>(
    row.mounted_asset_ids_json,
    null,
  );
  const injectedExperienceIds = parseJsonValue<string[] | null>(
    row.injected_experience_ids_json,
    null,
  );
  return {
    taskId: String(row.task_id),
    runId: String(row.run_id),
    title: String(row.title || ""),
    dependsOn: parseJsonValue<string[]>(row.depends_on_json, []),
    spec,
    ...taskTeam(team ?? {}),
    preferredDialect: String(
      row.preferred_dialect || "openclaw",
    ) as AgentDialectId,
    worktreeMode: String(
      row.worktree_mode || "new-child",
    ) as WorktreeIsolationMode,
    status: String(row.status || "pending") as OrchestrationTaskStatus,
    ...(row.active_dispatch_id
      ? { activeDispatchId: String(row.active_dispatch_id) }
      : {}),
    ...(receipt ? { receipt } : {}),
    reworkCount: toNumber(row.rework_count, 0),
    maxReworkAttempts: toNumber(row.max_rework_attempts, 2),
    autoMerge: toBoolean(row.auto_merge, false),
    autoSchedule: toBoolean(row.auto_schedule, false),
    requeueCount: toNumber(row.requeue_count, 0),
    priority: normalizePriority(row.priority),
    ...(mountedAssetIds ? { mountedAssetIds } : {}),
    ...(injectedExperienceIds && Array.isArray(injectedExperienceIds)
      ? { injectedExperienceIds }
      : {}),
    ...(row.distilled_experience_id
      ? { distilledExperienceId: String(row.distilled_experience_id) }
      : {}),
    ...(toBoolean(row.disable_experience_injection, false)
      ? { disableExperienceInjection: true }
      : {}),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapDispatchRow(row: Record<string, unknown>): PersistedWorkerDispatch {
  const meta = parseJsonValue<DispatchExtraMetadata>(row.metadata_json, {});
  const holdExpiresAt = toOptionalNumber(row.hold_expires_at);
  const harness = sanitizeDispatchHarness(meta.harness);
  return {
    ...(meta.parentDispatchId
      ? { parentDispatchId: meta.parentDispatchId }
      : {}),
    nestedDepth: meta.nestedDepth ?? 0,
    capabilityManifest: meta.capabilityManifest,
    dispatchId: String(row.dispatch_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    assistantId: String(row.assistant_id || "local-openclaw-001"),
    ...(row.node_id ? { nodeId: String(row.node_id) } : {}),
    agentDialect: String(row.agent_dialect || "openclaw") as AgentDialectId,
    effort: String(row.effort || "high") as AgentEffortLevel,
    ...(meta.priority ? { priority: meta.priority } : {}),
    ...(meta.mountedAssetIds ? { mountedAssetIds: meta.mountedAssetIds } : {}),
    ...(meta.injectedExperienceIds
      ? { injectedExperienceIds: meta.injectedExperienceIds }
      : {}),
    ...(meta.distilledExperienceId
      ? { distilledExperienceId: meta.distilledExperienceId }
      : {}),
    ...(meta.disableExperienceInjection
      ? { disableExperienceInjection: true }
      : {}),
    ...(meta.reworkAttempt !== undefined
      ? { reworkAttempt: meta.reworkAttempt }
      : {}),
    worktreeLease: parseJsonValue<WorktreeLease>(
      row.worktree_lease_json,
      DEFAULT_WORKTREE_LEASE,
    ),
    status: String(row.status || "working") as WorkerDispatchStatus,
    liveness: String(row.liveness || "verified_alive") as WorkerLivenessState,
    ...(row.hold_mail_id ? { holdMailId: String(row.hold_mail_id) } : {}),
    ...(holdExpiresAt !== undefined ? { holdExpiresAt } : {}),
    keepOpen: Boolean(row.keep_open),
    followUpCount: toNumber(row.follow_up_count, 0),
    ...(row.last_output_snippet !== null &&
    row.last_output_snippet !== undefined
      ? { lastOutputSnippet: String(row.last_output_snippet) }
      : {}),
    ...(meta.repoRoot ? { repoRoot: meta.repoRoot } : {}),
    ...(meta.runtimeMode ? { runtimeMode: meta.runtimeMode } : {}),
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    ...(harness ? { harness } : {}),
    startedAt: toNumber(row.started_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapMailRow(row: Record<string, unknown>): OrchestrationMail {
  const meta = parseJsonValue<MailExtraMetadata>(row.metadata_json, {});
  const type = String(row.type || "status") as OrchestrationMailType;
  return {
    mailId: String(row.mail_id),
    runId: String(row.run_id),
    ...(row.task_id ? { taskId: String(row.task_id) } : {}),
    ...(row.dispatch_id ? { dispatchId: String(row.dispatch_id) } : {}),
    from: String(row.from_actor || "coordinator"),
    to: String(row.to_actor || "coordinator"),
    type,
    subject: meta.subject ?? "",
    body: String(row.body || ""),
    wakesRecipient:
      typeof meta.wakesRecipient === "boolean"
        ? meta.wakesRecipient
        : type !== "status",
    ...(meta.replyToMailId ? { replyToMailId: meta.replyToMailId } : {}),
    ...(meta.stopReason ? { stopReason: meta.stopReason } : {}),
    createdAt: toNumber(row.created_at),
  };
}

function mapNeedsYouRow(row: Record<string, unknown>): NeedsYouItem {
  const options = parseJsonValue<string[] | null>(row.options_json, null);
  const resolvedAt = toOptionalNumber(row.resolved_at);
  return {
    itemId: String(row.item_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    dispatchId: String(row.dispatch_id),
    mailId: String(row.mail_id),
    reason: String(row.reason || "decision_question") as NeedsYouReason,
    title: String(row.title || ""),
    question: String(row.question || ""),
    ...(options && Array.isArray(options) ? { options } : {}),
    retryAllowed: Boolean(row.retry_allowed),
    status: (row.status === "resolved" ? "resolved" : "open") as
      "open" | "resolved",
    ...(row.resolution !== null && row.resolution !== undefined
      ? { resolution: String(row.resolution) }
      : {}),
    createdAt: toNumber(row.created_at),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  };
}

// ============================================================================
// 1. SQLite Implementation (`node:sqlite` DatabaseSync)
// ============================================================================

const SQLITE_ORCHESTRATION_DDL = `
CREATE TABLE IF NOT EXISTS execution_nodes (
  node_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  host_type TEXT NOT NULL,
  hostname TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  availability TEXT NOT NULL DEFAULT 'offline',
  telemetry_json TEXT,
  active_slots INTEGER NOT NULL DEFAULT 0,
  max_slots INTEGER NOT NULL DEFAULT 1,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  repo_roots_json TEXT NOT NULL DEFAULT '[]',
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_status
  ON execution_nodes(tenant_id, status);

CREATE TABLE IF NOT EXISTS orchestration_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  workspace_id TEXT NOT NULL DEFAULT 'workspace-demo',
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  runtime_mode TEXT NOT NULL DEFAULT 'live',
  rework_count INTEGER NOT NULL DEFAULT 0,
  max_rework_attempts INTEGER NOT NULL DEFAULT 2,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  auto_schedule INTEGER NOT NULL DEFAULT 0,
  mounted_asset_ids_json TEXT,
  disable_experience_injection INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_runs_tenant_updated
  ON orchestration_runs(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS orchestration_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  spec_json TEXT NOT NULL DEFAULT '{}',
  preferred_dialect TEXT NOT NULL,
  worktree_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  active_dispatch_id TEXT,
  receipt_json TEXT,
  rework_count INTEGER NOT NULL DEFAULT 0,
  max_rework_attempts INTEGER NOT NULL DEFAULT 2,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  auto_schedule INTEGER NOT NULL DEFAULT 0,
  requeue_count INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  mounted_asset_ids_json TEXT,
  injected_experience_ids_json TEXT,
  distilled_experience_id TEXT,
  disable_experience_injection INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_tasks_run_status
  ON orchestration_tasks(run_id, status);

CREATE TABLE IF NOT EXISTS orchestration_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  node_id TEXT,
  agent_dialect TEXT NOT NULL,
  effort TEXT NOT NULL,
  worktree_lease_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  liveness TEXT NOT NULL,
  hold_mail_id TEXT,
  hold_expires_at INTEGER,
  keep_open INTEGER NOT NULL DEFAULT 0,
  follow_up_count INTEGER NOT NULL DEFAULT 0,
  last_output_snippet TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_run_task
  ON orchestration_dispatches(run_id, task_id);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_node_status
  ON orchestration_dispatches(node_id, status);

CREATE TABLE IF NOT EXISTS orchestration_mail (
  mail_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  dispatch_id TEXT,
  task_id TEXT,
  type TEXT NOT NULL,
  from_actor TEXT NOT NULL,
  to_actor TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_mail_run_created
  ON orchestration_mail(run_id, created_at);

CREATE TABLE IF NOT EXISTS orchestration_needs_you (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  mail_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'decision_question',
  title TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options_json TEXT,
  retry_allowed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  resolution TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_orchestration_needs_you_run_status
  ON orchestration_needs_you(run_id, status);

CREATE TABLE IF NOT EXISTS orchestration_run_transitions (
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  transition_type TEXT NOT NULL CHECK (transition_type IN ('run', 'task', 'dispatch', 'review', 'lease', 'mail', 'decision')),
  task_id TEXT,
  dispatch_id TEXT,
  node_id TEXT,
  host_type TEXT,
  lease_token INTEGER,
  from_state TEXT,
  to_state TEXT NOT NULL,
  trigger TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  caused_by_seq INTEGER,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, seq)
);
`;

function ensureSqliteColumn(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
  columnDefinition: string,
): void {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name?: string;
  }>;
  if (!rows.some((r) => r.name === columnName)) {
    db.exec(
      `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`,
    );
  }
}

function migrateSqliteP1Columns(db: DatabaseSync): void {
  ensureSqliteColumn(
    db,
    "execution_nodes",
    "availability",
    "TEXT NOT NULL DEFAULT 'offline'",
  );
  ensureSqliteColumn(db, "execution_nodes", "telemetry_json", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_availability ON execution_nodes(tenant_id, availability);",
  );

  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "rework_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "max_rework_attempts",
    "INTEGER NOT NULL DEFAULT 2",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "auto_merge",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "auto_schedule",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "mounted_asset_ids_json",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "disable_experience_injection",
    "INTEGER NOT NULL DEFAULT 0",
  );

  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "rework_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "max_rework_attempts",
    "INTEGER NOT NULL DEFAULT 2",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "auto_merge",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "auto_schedule",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "requeue_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "priority",
    "TEXT NOT NULL DEFAULT 'normal'",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "mounted_asset_ids_json",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "injected_experience_ids_json",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "distilled_experience_id",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "disable_experience_injection",
    "INTEGER NOT NULL DEFAULT 0",
  );
}

export class SqliteOrchestrationStore implements IOrchestrationStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath = "data/orchestration.sqlite") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SQLITE_ORCHESTRATION_DDL);
    migrateSqliteP1Columns(this.db);
  }

  async init(): Promise<void> {
    // Schema and P1 column migrations already initialized synchronously in constructor.
  }

  loadAllSync(): OrchestrationPersistedState {
    const runRows = this.db
      .prepare("SELECT * FROM orchestration_runs ORDER BY created_at ASC")
      .all();
    const taskRows = this.db
      .prepare("SELECT * FROM orchestration_tasks ORDER BY created_at ASC")
      .all();
    const dispatchRows = this.db
      .prepare("SELECT * FROM orchestration_dispatches ORDER BY started_at ASC")
      .all();
    const mailRows = this.db
      .prepare("SELECT * FROM orchestration_mail ORDER BY created_at ASC")
      .all();
    const needsYouRows = this.db
      .prepare("SELECT * FROM orchestration_needs_you ORDER BY created_at ASC")
      .all();

    return {
      runs: runRows.map(mapRunRow),
      tasks: taskRows.map(mapTaskRow),
      dispatches: dispatchRows.map(mapDispatchRow),
      mail: mailRows.map(mapMailRow),
      needsYou: needsYouRows.map(mapNeedsYouRow),
    };
  }

  async loadAll(): Promise<OrchestrationPersistedState> {
    return this.loadAllSync();
  }

  saveRunSnapshot(
    snapshot: PersistedRunSnapshot,
    transitions?: readonly RunTransition[],
  ): void {
    if (this.closed) return;
    const { run, tasks, dispatches, mailbox, needsYou } = snapshot;
    const validatedTransitions =
      transitions && transitions.length > 0
        ? validateTransitionBatch(transitions)
        : undefined;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (validatedTransitions) {
        const maxRow = this.db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM orchestration_run_transitions WHERE run_id = ?",
          )
          .get(run.runId) as { max_seq?: unknown } | undefined;
        const expectedFirstSeq = toNumber(maxRow?.max_seq, 0) + 1;
        if (validatedTransitions[0].seq !== expectedFirstSeq) {
          throw new Error(
            `Out-of-order run transition seq for ${run.runId}: expected ${expectedFirstSeq}, got ${validatedTransitions[0].seq}`,
          );
        }
      }

      this.db
        .prepare(
          `INSERT INTO orchestration_runs (
             run_id, tenant_id, workspace_id, title, goal, repo_root, base_ref,
             status, runtime_mode, rework_count, max_rework_attempts, auto_merge,
             auto_schedule, mounted_asset_ids_json, disable_experience_injection,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             tenant_id = excluded.tenant_id,
             workspace_id = excluded.workspace_id,
             title = excluded.title,
             goal = excluded.goal,
             repo_root = excluded.repo_root,
             base_ref = excluded.base_ref,
             status = excluded.status,
             runtime_mode = excluded.runtime_mode,
             rework_count = excluded.rework_count,
             max_rework_attempts = excluded.max_rework_attempts,
             auto_merge = excluded.auto_merge,
             auto_schedule = excluded.auto_schedule,
             mounted_asset_ids_json = excluded.mounted_asset_ids_json,
             disable_experience_injection = excluded.disable_experience_injection,
             updated_at = excluded.updated_at`,
        )
        .run(
          run.runId,
          run.tenantId ?? DEFAULT_TENANT_ID,
          run.workspaceId || "workspace-demo",
          run.title,
          run.goal,
          run.repository,
          run.baseBranch,
          run.status,
          run.runtimeMode ?? "live",
          run.reworkCount ?? 0,
          run.maxReworkAttempts ?? 2,
          run.autoMerge ? 1 : 0,
          run.autoSchedule ? 1 : 0,
          run.mountedAssetIds ? JSON.stringify(run.mountedAssetIds) : null,
          run.disableExperienceInjection ? 1 : 0,
          run.createdAt,
          run.updatedAt,
        );

      // Delete stale tasks removed during re-planning when they have no dispatches
      const keepTaskIds = new Set(tasks.map((t) => t.taskId));
      const existingTaskIds = this.db
        .prepare("SELECT task_id FROM orchestration_tasks WHERE run_id = ?")
        .all(run.runId) as Array<{ task_id: string }>;
      for (const row of existingTaskIds) {
        if (!keepTaskIds.has(row.task_id)) {
          this.db
            .prepare(
              "DELETE FROM orchestration_tasks WHERE task_id = ? AND run_id = ?",
            )
            .run(row.task_id, run.runId);
        }
      }

      const upsertTask = this.db.prepare(
        `INSERT INTO orchestration_tasks (
           task_id, run_id, title, depends_on_json, spec_json, preferred_dialect,
           worktree_mode, status, active_dispatch_id, receipt_json,
           rework_count, max_rework_attempts, auto_merge, auto_schedule,
           requeue_count, priority, mounted_asset_ids_json,
           injected_experience_ids_json, distilled_experience_id,
           disable_experience_injection, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           title = excluded.title,
           depends_on_json = excluded.depends_on_json,
           spec_json = excluded.spec_json,
           preferred_dialect = excluded.preferred_dialect,
           worktree_mode = excluded.worktree_mode,
           status = excluded.status,
           active_dispatch_id = excluded.active_dispatch_id,
           receipt_json = excluded.receipt_json,
           rework_count = excluded.rework_count,
           max_rework_attempts = excluded.max_rework_attempts,
           auto_merge = excluded.auto_merge,
           auto_schedule = excluded.auto_schedule,
           requeue_count = excluded.requeue_count,
           priority = excluded.priority,
           mounted_asset_ids_json = excluded.mounted_asset_ids_json,
           injected_experience_ids_json = excluded.injected_experience_ids_json,
           distilled_experience_id = excluded.distilled_experience_id,
           disable_experience_injection = excluded.disable_experience_injection,
           updated_at = excluded.updated_at`,
      );
      for (const t of tasks) {
        upsertTask.run(
          t.taskId,
          t.runId,
          t.title,
          JSON.stringify(t.dependsOn ?? []),
          JSON.stringify({ ...t.spec, team: taskTeam(t) }),
          t.preferredDialect,
          t.worktreeMode,
          t.status,
          t.activeDispatchId ?? null,
          t.receipt ? JSON.stringify(t.receipt) : null,
          t.reworkCount ?? 0,
          t.maxReworkAttempts ?? 2,
          t.autoMerge ? 1 : 0,
          t.autoSchedule ? 1 : 0,
          t.requeueCount ?? 0,
          t.priority ?? "normal",
          t.mountedAssetIds ? JSON.stringify(t.mountedAssetIds) : null,
          t.injectedExperienceIds
            ? JSON.stringify(t.injectedExperienceIds)
            : null,
          t.distilledExperienceId ?? null,
          t.disableExperienceInjection ? 1 : 0,
          t.createdAt,
          t.updatedAt,
        );
      }

      for (const d of dispatches) {
        this.runUpsertDispatchStmt(d);
      }

      const upsertMail = this.db.prepare(
        `INSERT INTO orchestration_mail (
           mail_id, run_id, dispatch_id, task_id, type, from_actor, to_actor,
           body, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mail_id) DO UPDATE SET
           body = excluded.body,
           metadata_json = excluded.metadata_json`,
      );
      for (const m of mailbox) {
        const meta: MailExtraMetadata = {
          subject: m.subject,
          wakesRecipient: m.wakesRecipient,
          ...(m.replyToMailId ? { replyToMailId: m.replyToMailId } : {}),
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        };
        upsertMail.run(
          m.mailId,
          m.runId,
          m.dispatchId ?? null,
          m.taskId ?? null,
          m.type,
          m.from,
          m.to,
          m.body,
          JSON.stringify(meta),
          m.createdAt,
        );
      }

      const upsertNeedsYou = this.db.prepare(
        `INSERT INTO orchestration_needs_you (
           item_id, run_id, task_id, dispatch_id, mail_id, reason, title,
           question, options_json, retry_allowed, status, resolution, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           status = excluded.status,
           resolution = excluded.resolution,
           resolved_at = excluded.resolved_at,
           retry_allowed = excluded.retry_allowed`,
      );
      for (const ny of needsYou) {
        upsertNeedsYou.run(
          ny.itemId,
          ny.runId,
          ny.taskId,
          ny.dispatchId,
          ny.mailId,
          ny.reason,
          ny.title,
          ny.question,
          ny.options ? JSON.stringify(ny.options) : null,
          ny.retryAllowed ? 1 : 0,
          ny.status,
          ny.resolution ?? null,
          ny.createdAt,
          ny.resolvedAt ?? null,
        );
      }

      if (validatedTransitions) {
        const insertTransition = this.db.prepare(
          `INSERT INTO orchestration_run_transitions (
             run_id, seq, transition_type, task_id, dispatch_id, node_id,
             host_type, lease_token, from_state, to_state, trigger,
             timestamp_ms, caused_by_seq, evidence_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const t of validatedTransitions) {
          insertTransition.run(
            run.runId,
            t.seq,
            t.type,
            t.taskId ?? null,
            t.dispatchId ?? null,
            t.nodeId ?? null,
            t.hostType ?? null,
            t.leaseToken ?? null,
            t.from,
            t.to,
            t.trigger,
            t.timestamp,
            t.causedBySeq ?? null,
            JSON.stringify(t.evidence),
          );
        }
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  listRunTransitions(
    runId: string,
    after: number,
    limit: number,
  ): ListRunTransitionsResult {
    if (this.closed) return { transitions: [], hasMore: false };
    const rows = this.db
      .prepare(
        `SELECT * FROM orchestration_run_transitions
         WHERE run_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(runId, after, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const transitions = pageRows
      .map(mapTransitionRow)
      .filter((t): t is RunTransition => Boolean(t));
    return { transitions, hasMore };
  }

  getLastRunTransitionSeq(runId: string): number {
    if (this.closed) return 0;
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM orchestration_run_transitions WHERE run_id = ?",
      )
      .get(runId) as { max_seq?: unknown } | undefined;
    return toNumber(row?.max_seq, 0);
  }

  getRunStatus(runId: string): OrchestrationRunStatus | undefined {
    if (this.closed) return undefined;
    const row = this.db
      .prepare("SELECT status FROM orchestration_runs WHERE run_id = ?")
      .get(runId) as { status?: unknown } | undefined;
    return typeof row?.status === "string"
      ? (row.status as OrchestrationRunStatus)
      : undefined;
  }

  getRunSnapshot(runId: string): PersistedRunSnapshot | undefined {
    if (this.closed) return undefined;
    const runRow = this.db
      .prepare("SELECT * FROM orchestration_runs WHERE run_id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    if (!runRow) return undefined;
    const taskRows = this.db
      .prepare(
        "SELECT * FROM orchestration_tasks WHERE run_id = ? ORDER BY created_at ASC",
      )
      .all(runId) as Array<Record<string, unknown>>;
    const dispatchRows = this.db
      .prepare(
        "SELECT * FROM orchestration_dispatches WHERE run_id = ? ORDER BY started_at ASC",
      )
      .all(runId) as Array<Record<string, unknown>>;
    const mailRows = this.db
      .prepare(
        "SELECT * FROM orchestration_mail WHERE run_id = ? ORDER BY created_at ASC",
      )
      .all(runId) as Array<Record<string, unknown>>;
    const needsYouRows = this.db
      .prepare(
        "SELECT * FROM orchestration_needs_you WHERE run_id = ? ORDER BY created_at ASC",
      )
      .all(runId) as Array<Record<string, unknown>>;
    return {
      run: mapRunRow(runRow),
      tasks: taskRows.map(mapTaskRow),
      dispatches: dispatchRows.map(mapDispatchRow),
      mailbox: mailRows.map(mapMailRow),
      needsYou: needsYouRows.map(mapNeedsYouRow),
    };
  }

  upsertDispatch(dispatch: PersistedWorkerDispatch): void {
    if (this.closed) return;
    this.runUpsertDispatchStmt(dispatch);
  }

  private runUpsertDispatchStmt(d: PersistedWorkerDispatch): void {
    const meta = buildDispatchExtraMetadata(d);
    this.db
      .prepare(
        `INSERT INTO orchestration_dispatches (
           dispatch_id, run_id, task_id, assistant_id, node_id, agent_dialect,
           effort, worktree_lease_json, status, liveness, hold_mail_id,
           hold_expires_at, keep_open, follow_up_count, last_output_snippet,
           metadata_json, started_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dispatch_id) DO UPDATE SET
           assistant_id = excluded.assistant_id,
           node_id = excluded.node_id,
           agent_dialect = excluded.agent_dialect,
           effort = excluded.effort,
           worktree_lease_json = excluded.worktree_lease_json,
           status = excluded.status,
           liveness = excluded.liveness,
           hold_mail_id = excluded.hold_mail_id,
           hold_expires_at = excluded.hold_expires_at,
           keep_open = excluded.keep_open,
           follow_up_count = excluded.follow_up_count,
           last_output_snippet = excluded.last_output_snippet,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        d.dispatchId,
        d.runId,
        d.taskId,
        d.assistantId,
        d.nodeId ?? null,
        d.agentDialect,
        d.effort,
        JSON.stringify(d.worktreeLease),
        d.status,
        d.liveness,
        d.holdMailId ?? null,
        d.holdExpiresAt ?? null,
        d.keepOpen ? 1 : 0,
        d.followUpCount,
        d.lastOutputSnippet ?? null,
        JSON.stringify(meta),
        d.startedAt,
        d.updatedAt,
      );
  }

  upsertNode(node: NodeSummary): void {
    if (this.closed) return;
    const now = node.updatedAt ?? Date.now();
    const hostType = normalizeNodeHostType(node.hostType);
    const availability: NodeAvailability =
      node.status === "offline"
        ? "offline"
        : (node.availability ?? "idle_ready");
    this.db
      .prepare(
        `INSERT INTO execution_nodes (
           node_id, tenant_id, host_type, hostname, status, availability,
           telemetry_json, active_slots, max_slots, capabilities_json,
           repo_roots_json, last_heartbeat_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, node_id) DO UPDATE SET
           host_type = excluded.host_type,
           hostname = excluded.hostname,
           status = excluded.status,
           availability = excluded.availability,
           telemetry_json = excluded.telemetry_json,
           active_slots = excluded.active_slots,
           max_slots = excluded.max_slots,
           capabilities_json = excluded.capabilities_json,
           repo_roots_json = excluded.repo_roots_json,
           last_heartbeat_at = excluded.last_heartbeat_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        node.nodeId,
        node.tenantId || DEFAULT_TENANT_ID,
        hostType,
        node.hostname,
        node.status,
        availability,
        node.telemetry ? JSON.stringify(node.telemetry) : null,
        node.activeSlots,
        node.maxSlots,
        JSON.stringify(node.capabilities),
        JSON.stringify(node.repoRoots ?? []),
        node.lastHeartbeatAt,
        now,
      );
  }

  markNodeOffline(
    nodeId: string,
    updatedAt = Date.now(),
    tenantId?: string,
  ): void {
    if (this.closed) return;
    if (tenantId) {
      this.db
        .prepare(
          `UPDATE execution_nodes
           SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = ?
           WHERE node_id = ? AND tenant_id = ?`,
        )
        .run(updatedAt, nodeId, tenantId);
    } else {
      this.db
        .prepare(
          `UPDATE execution_nodes
           SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = ?
           WHERE node_id = ?`,
        )
        .run(updatedAt, nodeId);
    }
  }

  listNodesSync(filter?: ListNodesFilter): NodeSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM execution_nodes ORDER BY updated_at DESC")
      .all();
    return rows.map(mapNodeRow).filter((n) => {
      if (filter?.tenantId && !isSameTenant(n.tenantId, filter.tenantId)) {
        return false;
      }
      if (filter?.status && n.status !== filter.status) {
        return false;
      }
      if (filter?.availability && n.availability !== filter.availability) {
        return false;
      }
      return true;
    });
  }

  async listNodes(filter?: ListNodesFilter): Promise<NodeSummary[]> {
    return this.listNodesSync(filter);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

// ============================================================================
// 2. PostgreSQL Implementation (`pg.Pool`)
// ============================================================================

const PG_ORCHESTRATION_DDL = `
CREATE TABLE IF NOT EXISTS execution_nodes (
  node_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  host_type TEXT NOT NULL,
  hostname TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  availability TEXT NOT NULL DEFAULT 'offline',
  telemetry_json JSONB,
  active_slots INT NOT NULL DEFAULT 0,
  max_slots INT NOT NULL DEFAULT 1,
  capabilities_json JSONB NOT NULL DEFAULT '{}',
  repo_roots_json JSONB NOT NULL DEFAULT '[]',
  last_heartbeat_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, node_id)
);

ALTER TABLE execution_nodes ADD COLUMN IF NOT EXISTS availability TEXT NOT NULL DEFAULT 'offline';
ALTER TABLE execution_nodes ADD COLUMN IF NOT EXISTS telemetry_json JSONB;

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_status
  ON execution_nodes(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_availability
  ON execution_nodes(tenant_id, availability);

CREATE TABLE IF NOT EXISTS orchestration_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  workspace_id TEXT NOT NULL DEFAULT 'workspace-demo',
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  runtime_mode TEXT NOT NULL DEFAULT 'live',
  rework_count INT NOT NULL DEFAULT 0,
  max_rework_attempts INT NOT NULL DEFAULT 2,
  auto_merge BOOLEAN NOT NULL DEFAULT FALSE,
  auto_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  mounted_asset_ids_json JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS rework_count INT NOT NULL DEFAULT 0;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS max_rework_attempts INT NOT NULL DEFAULT 2;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS auto_merge BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS auto_schedule BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS mounted_asset_ids_json JSONB;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS disable_experience_injection BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_orchestration_runs_tenant_updated
  ON orchestration_runs(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS orchestration_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  depends_on_json JSONB NOT NULL DEFAULT '[]',
  spec_json JSONB NOT NULL DEFAULT '{}',
  preferred_dialect TEXT NOT NULL,
  worktree_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  active_dispatch_id TEXT,
  receipt_json JSONB,
  rework_count INT NOT NULL DEFAULT 0,
  max_rework_attempts INT NOT NULL DEFAULT 2,
  auto_merge BOOLEAN NOT NULL DEFAULT FALSE,
  auto_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  requeue_count INT NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  mounted_asset_ids_json JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS rework_count INT NOT NULL DEFAULT 0;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS max_rework_attempts INT NOT NULL DEFAULT 2;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS auto_merge BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS auto_schedule BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS requeue_count INT NOT NULL DEFAULT 0;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS mounted_asset_ids_json JSONB;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS injected_experience_ids_json JSONB;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS distilled_experience_id TEXT;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS disable_experience_injection BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_orchestration_tasks_run_status
  ON orchestration_tasks(run_id, status);

CREATE TABLE IF NOT EXISTS orchestration_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  node_id TEXT,
  agent_dialect TEXT NOT NULL,
  effort TEXT NOT NULL,
  worktree_lease_json JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  liveness TEXT NOT NULL,
  hold_mail_id TEXT,
  hold_expires_at BIGINT,
  keep_open BOOLEAN NOT NULL DEFAULT FALSE,
  follow_up_count INT NOT NULL DEFAULT 0,
  last_output_snippet TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  started_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE orchestration_dispatches DROP CONSTRAINT IF EXISTS orchestration_dispatches_status_check;

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_run_task
  ON orchestration_dispatches(run_id, task_id);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_node_status
  ON orchestration_dispatches(node_id, status);

CREATE TABLE IF NOT EXISTS orchestration_mail (
  mail_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  dispatch_id TEXT,
  task_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('status', 'question', 'reply', 'handoff', 'escalation', 'worker_done', 'review_request', 'review_verdict')),
  from_actor TEXT NOT NULL,
  to_actor TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_mail_run_created
  ON orchestration_mail(run_id, created_at);

DO $$
DECLARE
  v_had_constraint BOOLEAN;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'orchestration_mail'
  ) THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema()
        AND t.relname = 'orchestration_mail'
        AND c.conname = 'orchestration_mail_type_check'
    ) INTO v_had_constraint;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema()
        AND t.relname = 'orchestration_mail'
        AND c.conname = 'orchestration_mail_type_check'
        AND pg_get_constraintdef(c.oid) LIKE '%review_request%'
        AND pg_get_constraintdef(c.oid) LIKE '%review_verdict%'
    ) THEN
      ALTER TABLE orchestration_mail
        DROP CONSTRAINT IF EXISTS orchestration_mail_type_check;
      ALTER TABLE orchestration_mail
        ADD CONSTRAINT orchestration_mail_type_check
        CHECK (type IN (
          'status',
          'question',
          'reply',
          'handoff',
          'escalation',
          'worker_done',
          'review_request',
          'review_verdict'
        )) NOT VALID;
      IF v_had_constraint THEN
        ALTER TABLE orchestration_mail
          VALIDATE CONSTRAINT orchestration_mail_type_check;
      END IF;
    END IF;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS orchestration_needs_you (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  mail_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'decision_question',
  title TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options_json JSONB,
  retry_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL,
  resolution TEXT,
  created_at BIGINT NOT NULL,
  resolved_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_orchestration_needs_you_run_status
  ON orchestration_needs_you(run_id, status);

CREATE TABLE IF NOT EXISTS orchestration_run_transitions (
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  seq INT NOT NULL CHECK (seq >= 1),
  transition_type TEXT NOT NULL CHECK (transition_type IN ('run', 'task', 'dispatch', 'review', 'lease', 'mail', 'decision')),
  task_id TEXT,
  dispatch_id TEXT,
  node_id TEXT,
  host_type TEXT,
  lease_token BIGINT,
  from_state TEXT,
  to_state TEXT NOT NULL,
  trigger TEXT NOT NULL,
  timestamp_ms BIGINT NOT NULL,
  caused_by_seq INT,
  evidence_json JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, seq)
);
`;

export class PgOrchestrationStore implements IOrchestrationStore {
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> {
    await this.pool.query(PG_ORCHESTRATION_DDL);
  }

  async loadAll(): Promise<OrchestrationPersistedState> {
    const [runsRes, tasksRes, dispatchesRes, mailRes, needsYouRes] =
      await Promise.all([
        this.pool.query(
          "SELECT * FROM orchestration_runs ORDER BY created_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_tasks ORDER BY created_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_dispatches ORDER BY started_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_mail ORDER BY created_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_needs_you ORDER BY created_at ASC",
        ),
      ]);

    return {
      runs: runsRes.rows.map(mapRunRow),
      tasks: tasksRes.rows.map(mapTaskRow),
      dispatches: dispatchesRes.rows.map(mapDispatchRow),
      mail: mailRes.rows.map(mapMailRow),
      needsYou: needsYouRes.rows.map(mapNeedsYouRow),
    };
  }

  async saveRunSnapshot(
    snapshot: PersistedRunSnapshot,
    transitions?: readonly RunTransition[],
  ): Promise<void> {
    const { run, tasks, dispatches, mailbox, needsYou } = snapshot;
    const validatedTransitions =
      transitions && transitions.length > 0
        ? validateTransitionBatch(transitions)
        : undefined;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      if (validatedTransitions) {
        const seqRes = await client.query(
          "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM orchestration_run_transitions WHERE run_id = $1",
          [run.runId],
        );
        const expectedFirstSeq = toNumber(seqRes.rows[0]?.max_seq, 0) + 1;
        if (validatedTransitions[0].seq !== expectedFirstSeq) {
          throw new Error(
            `Out-of-order run transition seq for ${run.runId}: expected ${expectedFirstSeq}, got ${validatedTransitions[0].seq}`,
          );
        }
      }

      await client.query(
        `INSERT INTO orchestration_runs (
           run_id, tenant_id, workspace_id, title, goal, repo_root, base_ref,
           status, runtime_mode, rework_count, max_rework_attempts, auto_merge,
           auto_schedule, mounted_asset_ids_json, disable_experience_injection,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17)
         ON CONFLICT (run_id) DO UPDATE SET
           tenant_id = EXCLUDED.tenant_id,
           workspace_id = EXCLUDED.workspace_id,
           title = EXCLUDED.title,
           goal = EXCLUDED.goal,
           repo_root = EXCLUDED.repo_root,
           base_ref = EXCLUDED.base_ref,
           status = EXCLUDED.status,
           runtime_mode = EXCLUDED.runtime_mode,
           rework_count = EXCLUDED.rework_count,
           max_rework_attempts = EXCLUDED.max_rework_attempts,
           auto_merge = EXCLUDED.auto_merge,
           auto_schedule = EXCLUDED.auto_schedule,
           mounted_asset_ids_json = EXCLUDED.mounted_asset_ids_json,
           disable_experience_injection = EXCLUDED.disable_experience_injection,
           updated_at = EXCLUDED.updated_at`,
        [
          run.runId,
          run.tenantId ?? DEFAULT_TENANT_ID,
          run.workspaceId || "workspace-demo",
          run.title,
          run.goal,
          run.repository,
          run.baseBranch,
          run.status,
          run.runtimeMode ?? "live",
          run.reworkCount ?? 0,
          run.maxReworkAttempts ?? 2,
          Boolean(run.autoMerge),
          Boolean(run.autoSchedule),
          run.mountedAssetIds ? JSON.stringify(run.mountedAssetIds) : null,
          Boolean(run.disableExperienceInjection),
          run.createdAt,
          run.updatedAt,
        ],
      );

      if (tasks.length > 0) {
        await client.query(
          "DELETE FROM orchestration_tasks WHERE run_id = $1 AND NOT (task_id = ANY($2::text[]))",
          [run.runId, tasks.map((t) => t.taskId)],
        );
      } else {
        await client.query(
          "DELETE FROM orchestration_tasks WHERE run_id = $1",
          [run.runId],
        );
      }

      for (const t of tasks) {
        await client.query(
          `INSERT INTO orchestration_tasks (
             task_id, run_id, title, depends_on_json, spec_json, preferred_dialect,
             worktree_mode, status, active_dispatch_id, receipt_json,
             rework_count, max_rework_attempts, auto_merge, auto_schedule,
             requeue_count, priority, mounted_asset_ids_json,
             injected_experience_ids_json, distilled_experience_id,
             disable_experience_injection, created_at, updated_at
           ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::jsonb, $19, $20, $21, $22)
           ON CONFLICT (task_id) DO UPDATE SET
             title = EXCLUDED.title,
             depends_on_json = EXCLUDED.depends_on_json,
             spec_json = EXCLUDED.spec_json,
             preferred_dialect = EXCLUDED.preferred_dialect,
             worktree_mode = EXCLUDED.worktree_mode,
             status = EXCLUDED.status,
             active_dispatch_id = EXCLUDED.active_dispatch_id,
             receipt_json = EXCLUDED.receipt_json,
             rework_count = EXCLUDED.rework_count,
             max_rework_attempts = EXCLUDED.max_rework_attempts,
             auto_merge = EXCLUDED.auto_merge,
             auto_schedule = EXCLUDED.auto_schedule,
             requeue_count = EXCLUDED.requeue_count,
             priority = EXCLUDED.priority,
             mounted_asset_ids_json = EXCLUDED.mounted_asset_ids_json,
             injected_experience_ids_json = EXCLUDED.injected_experience_ids_json,
             distilled_experience_id = EXCLUDED.distilled_experience_id,
             disable_experience_injection = EXCLUDED.disable_experience_injection,
             updated_at = EXCLUDED.updated_at`,
          [
            t.taskId,
            t.runId,
            t.title,
            JSON.stringify(t.dependsOn ?? []),
            JSON.stringify({ ...t.spec, team: taskTeam(t) }),
            t.preferredDialect,
            t.worktreeMode,
            t.status,
            t.activeDispatchId ?? null,
            t.receipt ? JSON.stringify(t.receipt) : null,
            t.reworkCount ?? 0,
            t.maxReworkAttempts ?? 2,
            Boolean(t.autoMerge),
            Boolean(t.autoSchedule),
            t.requeueCount ?? 0,
            t.priority ?? "normal",
            t.mountedAssetIds ? JSON.stringify(t.mountedAssetIds) : null,
            t.injectedExperienceIds
              ? JSON.stringify(t.injectedExperienceIds)
              : null,
            t.distilledExperienceId ?? null,
            Boolean(t.disableExperienceInjection),
            t.createdAt,
            t.updatedAt,
          ],
        );
      }

      for (const d of dispatches) {
        const meta = buildDispatchExtraMetadata(d);
        await client.query(
          `INSERT INTO orchestration_dispatches (
             dispatch_id, run_id, task_id, assistant_id, node_id, agent_dialect,
             effort, worktree_lease_json, status, liveness, hold_mail_id,
             hold_expires_at, keep_open, follow_up_count, last_output_snippet,
             metadata_json, started_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18)
           ON CONFLICT (dispatch_id) DO UPDATE SET
             assistant_id = EXCLUDED.assistant_id,
             node_id = EXCLUDED.node_id,
             agent_dialect = EXCLUDED.agent_dialect,
             effort = EXCLUDED.effort,
             worktree_lease_json = EXCLUDED.worktree_lease_json,
             status = EXCLUDED.status,
             liveness = EXCLUDED.liveness,
             hold_mail_id = EXCLUDED.hold_mail_id,
             hold_expires_at = EXCLUDED.hold_expires_at,
             keep_open = EXCLUDED.keep_open,
             follow_up_count = EXCLUDED.follow_up_count,
             last_output_snippet = EXCLUDED.last_output_snippet,
             metadata_json = EXCLUDED.metadata_json,
             updated_at = EXCLUDED.updated_at`,
          [
            d.dispatchId,
            d.runId,
            d.taskId,
            d.assistantId,
            d.nodeId ?? null,
            d.agentDialect,
            d.effort,
            JSON.stringify(d.worktreeLease),
            d.status,
            d.liveness,
            d.holdMailId ?? null,
            d.holdExpiresAt ?? null,
            d.keepOpen,
            d.followUpCount,
            d.lastOutputSnippet ?? null,
            JSON.stringify(meta),
            d.startedAt,
            d.updatedAt,
          ],
        );
      }

      for (const m of mailbox) {
        const meta: MailExtraMetadata = {
          subject: m.subject,
          wakesRecipient: m.wakesRecipient,
          ...(m.replyToMailId ? { replyToMailId: m.replyToMailId } : {}),
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        };
        await client.query(
          `INSERT INTO orchestration_mail (
             mail_id, run_id, dispatch_id, task_id, type, from_actor, to_actor,
             body, metadata_json, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
           ON CONFLICT (mail_id) DO UPDATE SET
             body = EXCLUDED.body,
             metadata_json = EXCLUDED.metadata_json`,
          [
            m.mailId,
            m.runId,
            m.dispatchId ?? null,
            m.taskId ?? null,
            m.type,
            m.from,
            m.to,
            m.body,
            JSON.stringify(meta),
            m.createdAt,
          ],
        );
      }

      for (const ny of needsYou) {
        await client.query(
          `INSERT INTO orchestration_needs_you (
             item_id, run_id, task_id, dispatch_id, mail_id, reason, title,
             question, options_json, retry_allowed, status, resolution, created_at, resolved_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14)
           ON CONFLICT (item_id) DO UPDATE SET
             status = EXCLUDED.status,
             resolution = EXCLUDED.resolution,
             resolved_at = EXCLUDED.resolved_at,
             retry_allowed = EXCLUDED.retry_allowed`,
          [
            ny.itemId,
            ny.runId,
            ny.taskId,
            ny.dispatchId,
            ny.mailId,
            ny.reason,
            ny.title,
            ny.question,
            ny.options ? JSON.stringify(ny.options) : null,
            ny.retryAllowed,
            ny.status,
            ny.resolution ?? null,
            ny.createdAt,
            ny.resolvedAt ?? null,
          ],
        );
      }

      if (validatedTransitions) {
        for (const t of validatedTransitions) {
          await client.query(
            `INSERT INTO orchestration_run_transitions (
               run_id, seq, transition_type, task_id, dispatch_id, node_id,
               host_type, lease_token, from_state, to_state, trigger,
               timestamp_ms, caused_by_seq, evidence_json
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
            [
              run.runId,
              t.seq,
              t.type,
              t.taskId ?? null,
              t.dispatchId ?? null,
              t.nodeId ?? null,
              t.hostType ?? null,
              t.leaseToken ?? null,
              t.from,
              t.to,
              t.trigger,
              t.timestamp,
              t.causedBySeq ?? null,
              JSON.stringify(t.evidence),
            ],
          );
        }
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listRunTransitions(
    runId: string,
    after: number,
    limit: number,
  ): Promise<ListRunTransitionsResult> {
    const res = await this.pool.query(
      `SELECT * FROM orchestration_run_transitions
       WHERE run_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [runId, after, limit + 1],
    );
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const transitions = pageRows
      .map(mapTransitionRow)
      .filter((t): t is RunTransition => Boolean(t));
    return { transitions, hasMore };
  }

  async getLastRunTransitionSeq(runId: string): Promise<number> {
    const res = await this.pool.query(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM orchestration_run_transitions WHERE run_id = $1",
      [runId],
    );
    return toNumber(res.rows[0]?.max_seq, 0);
  }

  async getRunStatus(
    runId: string,
  ): Promise<OrchestrationRunStatus | undefined> {
    const res = await this.pool.query(
      "SELECT status FROM orchestration_runs WHERE run_id = $1",
      [runId],
    );
    const raw = res.rows[0]?.status;
    return typeof raw === "string"
      ? (raw as OrchestrationRunStatus)
      : undefined;
  }

  async getRunSnapshot(
    runId: string,
  ): Promise<PersistedRunSnapshot | undefined> {
    const runRes = await this.pool.query(
      "SELECT * FROM orchestration_runs WHERE run_id = $1",
      [runId],
    );
    if (runRes.rows.length === 0) return undefined;
    const [tasksRes, dispatchesRes, mailRes, needsYouRes] = await Promise.all([
      this.pool.query(
        "SELECT * FROM orchestration_tasks WHERE run_id = $1 ORDER BY created_at ASC",
        [runId],
      ),
      this.pool.query(
        "SELECT * FROM orchestration_dispatches WHERE run_id = $1 ORDER BY started_at ASC",
        [runId],
      ),
      this.pool.query(
        "SELECT * FROM orchestration_mail WHERE run_id = $1 ORDER BY created_at ASC",
        [runId],
      ),
      this.pool.query(
        "SELECT * FROM orchestration_needs_you WHERE run_id = $1 ORDER BY created_at ASC",
        [runId],
      ),
    ]);
    return {
      run: mapRunRow(runRes.rows[0]),
      tasks: tasksRes.rows.map(mapTaskRow),
      dispatches: dispatchesRes.rows.map(mapDispatchRow),
      mailbox: mailRes.rows.map(mapMailRow),
      needsYou: needsYouRes.rows.map(mapNeedsYouRow),
    };
  }

  async upsertDispatch(d: PersistedWorkerDispatch): Promise<void> {
    const meta = buildDispatchExtraMetadata(d);
    await this.pool.query(
      `INSERT INTO orchestration_dispatches (
         dispatch_id, run_id, task_id, assistant_id, node_id, agent_dialect,
         effort, worktree_lease_json, status, liveness, hold_mail_id,
         hold_expires_at, keep_open, follow_up_count, last_output_snippet,
         metadata_json, started_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18)
       ON CONFLICT (dispatch_id) DO UPDATE SET
         assistant_id = EXCLUDED.assistant_id,
         node_id = EXCLUDED.node_id,
         agent_dialect = EXCLUDED.agent_dialect,
         effort = EXCLUDED.effort,
         worktree_lease_json = EXCLUDED.worktree_lease_json,
         status = EXCLUDED.status,
         liveness = EXCLUDED.liveness,
         hold_mail_id = EXCLUDED.hold_mail_id,
         hold_expires_at = EXCLUDED.hold_expires_at,
         keep_open = EXCLUDED.keep_open,
         follow_up_count = EXCLUDED.follow_up_count,
         last_output_snippet = EXCLUDED.last_output_snippet,
         metadata_json = EXCLUDED.metadata_json,
         updated_at = EXCLUDED.updated_at`,
      [
        d.dispatchId,
        d.runId,
        d.taskId,
        d.assistantId,
        d.nodeId ?? null,
        d.agentDialect,
        d.effort,
        JSON.stringify(d.worktreeLease),
        d.status,
        d.liveness,
        d.holdMailId ?? null,
        d.holdExpiresAt ?? null,
        d.keepOpen,
        d.followUpCount,
        d.lastOutputSnippet ?? null,
        JSON.stringify(meta),
        d.startedAt,
        d.updatedAt,
      ],
    );
  }

  async upsertNode(node: NodeSummary): Promise<void> {
    const now = node.updatedAt ?? Date.now();
    const hostType = normalizeNodeHostType(node.hostType);
    const availability: NodeAvailability =
      node.status === "offline"
        ? "offline"
        : (node.availability ?? "idle_ready");
    await this.pool.query(
      `INSERT INTO execution_nodes (
         node_id, tenant_id, host_type, hostname, status, availability,
         telemetry_json, active_slots, max_slots, capabilities_json,
         repo_roots_json, last_heartbeat_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11::jsonb, $12, $13)
       ON CONFLICT (tenant_id, node_id) DO UPDATE SET
         host_type = EXCLUDED.host_type,
         hostname = EXCLUDED.hostname,
         status = EXCLUDED.status,
         availability = EXCLUDED.availability,
         telemetry_json = EXCLUDED.telemetry_json,
         active_slots = EXCLUDED.active_slots,
         max_slots = EXCLUDED.max_slots,
         capabilities_json = EXCLUDED.capabilities_json,
         repo_roots_json = EXCLUDED.repo_roots_json,
         last_heartbeat_at = EXCLUDED.last_heartbeat_at,
         updated_at = EXCLUDED.updated_at`,
      [
        node.nodeId,
        node.tenantId || DEFAULT_TENANT_ID,
        hostType,
        node.hostname,
        node.status,
        availability,
        node.telemetry ? JSON.stringify(node.telemetry) : null,
        node.activeSlots,
        node.maxSlots,
        JSON.stringify(node.capabilities),
        JSON.stringify(node.repoRoots ?? []),
        node.lastHeartbeatAt,
        now,
      ],
    );
  }

  async markNodeOffline(
    nodeId: string,
    updatedAt = Date.now(),
    tenantId?: string,
  ): Promise<void> {
    if (tenantId) {
      await this.pool.query(
        `UPDATE execution_nodes
         SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = $1
         WHERE node_id = $2 AND tenant_id = $3`,
        [updatedAt, nodeId, tenantId],
      );
    } else {
      await this.pool.query(
        `UPDATE execution_nodes
         SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = $1
         WHERE node_id = $2`,
        [updatedAt, nodeId],
      );
    }
  }

  async listNodes(filter?: ListNodesFilter): Promise<NodeSummary[]> {
    const res = await this.pool.query(
      "SELECT * FROM execution_nodes ORDER BY updated_at DESC",
    );
    return res.rows.map(mapNodeRow).filter((n) => {
      if (filter?.tenantId && !isSameTenant(n.tenantId, filter.tenantId)) {
        return false;
      }
      if (filter?.status && n.status !== filter.status) {
        return false;
      }
      if (filter?.availability && n.availability !== filter.availability) {
        return false;
      }
      return true;
    });
  }

  async close(): Promise<void> {
    // Shared pg.Pool lifecycle is managed by gateway entrypoint.
  }
}
