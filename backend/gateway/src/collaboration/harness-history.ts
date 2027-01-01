import {
  doesTeamMailCreateHold,
  isNodeHostType,
  isReviewVerdictValue,
  isWorktreeLeaseStatus,
  STATE_GRAPH_DEFAULT_AFTER,
  STATE_GRAPH_DEFAULT_LIMIT,
  STATE_GRAPH_MAX_LIMIT,
  STATE_GRAPH_MIN_LIMIT,
  type DispatchLogEventData,
  type DispatchLogSummary,
  type LogSignalCode,
  type NeedsYouItem,
  type NodeHostType,
  type OrchestrationMail,
  type OrchestrationMailType,
  type OrchestrationRunStatus,
  type OrchestrationTask,
  type OrchestrationTaskStatus,
  type ReviewVerdictValue,
  type RunAnalysis,
  type RunEvidence,
  type RunStateGraph,
  type RunTransition,
  type TaskReviewStatus,
  type WorkerDispatchStatus,
  type WorkerLivenessState,
  type WorktreeLeaseStatus,
} from "@aifc/protocol";

import {
  sanitizeCommitSha,
  sanitizeDispatchHarness,
  sanitizeDispatchLogSummary,
  sanitizeFailureReason,
  sanitizePreemptReason,
  sanitizeRunTransition,
  type IOrchestrationStore,
  type OrchestrationPersistedState,
  type PersistedRunSnapshot,
  type PersistedWorkerDispatch,
} from "../db/orchestration-store.js";
import {
  analyzeRunSnapshot,
  type RunAnalysisOptions,
} from "./harness-analysis.js";

export type { RunAnalysisOptions } from "./harness-analysis.js";

const LOG_CHUNK_SCAN_MAX_CHARS = 16_384;

const WHITELISTED_SIGNAL_MATCHERS: ReadonlyArray<{
  code: LogSignalCode;
  pattern: RegExp;
}> = [
  {
    code: "typecheck_error",
    pattern:
      /\bTS\d{4,5}:|\berror TS\d{4,5}\b|\btsc\b[^\r\n]{0,160}\bfailed\b|\btypecheck\b[^\r\n]{0,160}\b(?:failed|error)\b/i,
  },
  {
    code: "module_not_found",
    pattern:
      /\bENOENT\b|\bERR_MODULE_NOT_FOUND\b|\bMODULE_NOT_FOUND\b|Cannot find module\b|Module not found\b|No such file or directory\b/i,
  },
  {
    code: "test_failure",
    pattern:
      /\bAssertionError\b|\bERR_ASSERTION\b|(?:^|\r?\n)\s*(?:FAIL|✖|×)\s+\S+|(?:^|\r?\n)not ok \d+\b|\b[1-9]\d*\s+(?:failing|failed)\b|\btests?\s+failed\b/i,
  },
  {
    code: "syntax_error",
    pattern:
      /\bSyntaxError\b|\bUnexpected token\b|\bParseError\b|\bJSON\.parse\b[^\r\n]{0,120}\berror\b/i,
  },
  {
    code: "lint_error",
    pattern:
      /\beslint\b[^\r\n]{0,160}\b(?:error|failed)\b|\blint\b[^\r\n]{0,160}\b(?:failed|error)\b|\b[1-9]\d*\s+problems?\s+\([1-9]\d*\s+errors?/i,
  },
  {
    code: "build_error",
    pattern:
      /\bBuild failed\b|\bCompilation failed\b|\bELIFECYCLE\b|\bERR_PNPM_RECURSIVE_RUN_FIRST_FAIL\b|\bvite build\b[^\r\n]{0,120}\bfailed\b|\bwebpack\b[^\r\n]{0,120}\berror\b/i,
  },
  {
    code: "permission_denied",
    pattern:
      /\bEACCES\b|\bEPERM\b|\bPermission denied\b|\bOperation not permitted\b|\bsandbox-exec:[^\r\n]{0,160}\bdeny\b/i,
  },
  {
    code: "command_blocked",
    pattern:
      /\bcommand[_\s-]+blocked\b|\bblocked command\b|\bdisallowed command\b|\bsandbox[_\s-]+blocked\b/i,
  },
  {
    code: "network_denied",
    pattern:
      /\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|\bnetwork[_\s-]+(?:blocked|denied)\b|\boutbound[^\r\n]{0,120}\bblocked\b/i,
  },
  {
    code: "oom_killed",
    pattern:
      /\bJavaScript heap out of memory\b|\bERR_WORKER_OUT_OF_MEMORY\b|\bENOMEM\b|\bOut of memory\b|\bOOM(?:Killed)?\b|\bmemory[_\s-]+limit[_\s-]+exceeded\b/i,
  },
  {
    code: "sigterm_received",
    pattern: /\bSIGTERM\b/i,
  },
  {
    code: "sigkill_received",
    pattern: /\bSIGKILL\b|\bKilled:\s*9\b/i,
  },
  {
    code: "git_conflict",
    pattern:
      /\bCONFLICT\s*\([^)\r\n]{1,60}\):|\bAutomatic merge failed\b|\bMerge conflict\b|\bfatal:\s*Exiting because of an unresolved conflict\b/i,
  },
  {
    code: "timeout_warning",
    pattern:
      /\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b|\bTimeoutError\b|\btimed?\s*out\b|\bdeadline exceeded\b|\bexecution timeout\b/i,
  },
  {
    code: "rate_limited",
    pattern:
      /\bHTTP\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\bToo Many Requests\b|\brate[_\s-]+limit(?:ed|s)?\b|\bRESOURCE_EXHAUSTED\b/i,
  },
];

/**
 * Monotonically deduplicates `dispatch.log` frames by `seq` for a single dispatch
 * and updates `dispatch.harness.log` with bounded chunk/byte counters and whitelisted
 * diagnostic signals. Never stores raw stdout/stderr text.
 */
export function captureDispatchLog(
  dispatch: PersistedWorkerDispatch,
  data: DispatchLogEventData,
): boolean {
  if (
    !dispatch ||
    !data ||
    (data.stream !== "stdout" && data.stream !== "stderr") ||
    typeof data.chunk !== "string" ||
    typeof data.seq !== "number" ||
    !Number.isSafeInteger(data.seq) ||
    data.seq < 0
  ) {
    return false;
  }

  dispatch.harness ??= {};
  const existing = sanitizeDispatchLogSummary(dispatch.harness.log);
  const log: DispatchLogSummary = existing ?? {
    stdoutChunks: 0,
    stderrChunks: 0,
    stdoutBytes: 0,
    stderrBytes: 0,
    lastSeq: 0,
    signals: [],
  };

  const prevSeq = log.lastSeq;
  const hasPriorChunks =
    log.stdoutChunks + log.stderrChunks > 0 ||
    log.firstChunkAt !== undefined ||
    prevSeq > 0;
  if (hasPriorChunks && data.seq <= prevSeq) {
    return false;
  }
  if (data.seq > prevSeq + 1) {
    log.missingChunks = (log.missingChunks ?? 0) + (data.seq - prevSeq - 1);
  }

  const byteLen = Buffer.byteLength(data.chunk, "utf8");
  if (data.stream === "stdout") {
    log.stdoutChunks += 1;
    log.stdoutBytes += byteLen;
  } else {
    log.stderrChunks += 1;
    log.stderrBytes += byteLen;
  }
  log.lastSeq = data.seq;

  if (typeof data.ts === "number" && Number.isFinite(data.ts) && data.ts > 0) {
    const ts = Math.trunc(data.ts);
    if (log.firstChunkAt === undefined || ts < log.firstChunkAt) {
      log.firstChunkAt = ts;
    }
    if (log.lastChunkAt === undefined || ts > log.lastChunkAt) {
      log.lastChunkAt = ts;
    }
  }

  const sample =
    data.chunk.length > LOG_CHUNK_SCAN_MAX_CHARS
      ? data.chunk.slice(0, LOG_CHUNK_SCAN_MAX_CHARS)
      : data.chunk;

  if (sample.length > 0) {
    for (const matcher of WHITELISTED_SIGNAL_MATCHERS) {
      if (!matcher.pattern.test(sample)) continue;
      const found = log.signals.find(
        (s) => s.code === matcher.code && s.stream === data.stream,
      );
      if (found) {
        found.count += 1;
        found.lastSeq = data.seq;
      } else {
        log.signals.push({
          code: matcher.code,
          stream: data.stream,
          seq: data.seq,
          lastSeq: data.seq,
          count: 1,
        });
      }
    }
  }

  dispatch.harness.log = log;
  return true;
}

export function finalizeDispatchLog(
  dispatch: PersistedWorkerDispatch,
  data?: { lastLogSeq?: number; truncatedLogChunks?: number },
): void {
  if (!dispatch || !data || typeof data !== "object") return;
  const lastLogSeq =
    typeof data.lastLogSeq === "number" &&
    Number.isSafeInteger(data.lastLogSeq) &&
    data.lastLogSeq >= 0
      ? data.lastLogSeq
      : undefined;
  const truncatedLogChunks =
    typeof data.truncatedLogChunks === "number" &&
    Number.isSafeInteger(data.truncatedLogChunks) &&
    data.truncatedLogChunks >= 0
      ? data.truncatedLogChunks
      : undefined;
  if (lastLogSeq === undefined && truncatedLogChunks === undefined) {
    return;
  }

  dispatch.harness ??= {};
  const log: DispatchLogSummary = sanitizeDispatchLogSummary(
    dispatch.harness.log,
  ) ?? {
    stdoutChunks: 0,
    stderrChunks: 0,
    stdoutBytes: 0,
    stderrBytes: 0,
    lastSeq: 0,
    signals: [],
  };

  if (lastLogSeq !== undefined) {
    const received = log.stdoutChunks + log.stderrChunks;
    log.missingChunks = Math.max(log.missingChunks ?? 0, lastLogSeq - received);
  }
  if (truncatedLogChunks !== undefined) {
    log.truncatedChunks = Math.max(
      log.truncatedChunks ?? 0,
      truncatedLogChunks,
    );
  }

  dispatch.harness.log = log;
}

// ============================================================================
// Normalized Baseline Snapshot & Causal Delta Diff Engine
// ============================================================================

interface BaselineTaskState {
  taskId: string;
  parentTaskId?: string;
  spawnedByDispatchId?: string;
  dependsOn: string[];
  status: OrchestrationTaskStatus;
  reviewStatus: TaskReviewStatus;
  activeDispatchId?: string;
  reworkCount: number;
  requeueCount: number;
  receipt?: {
    commitSha?: string;
    mergeCommitSha?: string;
    gatePassed: boolean;
    merged?: boolean;
    verifiedAt: number;
  };
  createdAt: number;
  updatedAt: number;
}

interface BaselineDispatchState {
  dispatchId: string;
  taskId: string;
  parentDispatchId?: string;
  nodeId?: string;
  hostType?: NodeHostType;
  leaseToken?: number;
  leaseStatus: WorktreeLeaseStatus;
  leaseCreatedAt: number;
  leaseCleanedAt?: number;
  status: WorkerDispatchStatus;
  liveness: WorkerLivenessState;
  holdMailId?: string;
  reworkAttempt?: number;
  failureReason?: string;
  preemptReason?: string;
  exitCode?: number;
  gatePassed?: boolean;
  commitSha?: string;
  reviewedCommitSha?: string;
  verdict?: ReviewVerdictValue;
  verifiedAt?: number;
  signals: Array<{ code: LogSignalCode; seq: number }>;
  startedAt: number;
  updatedAt: number;
}

interface BaselineMailState {
  mailId: string;
  taskId?: string;
  dispatchId?: string;
  type: OrchestrationMailType;
  replyToMailId?: string;
  stopReason?: string;
  createdAt: number;
}

interface BaselineNeedsYouState {
  itemId: string;
  taskId: string;
  dispatchId: string;
  mailId: string;
  reason: string;
  status: "open" | "resolved";
  createdAt: number;
  resolvedAt?: number;
}

interface RunDiffBaseline {
  runId: string;
  runStatus: OrchestrationRunStatus;
  createdAt: number;
  updatedAt: number;
  tasks: Map<string, BaselineTaskState>;
  dispatches: Map<string, BaselineDispatchState>;
  mails: Map<string, BaselineMailState>;
  needsYou: Map<string, BaselineNeedsYouState>;
}

interface RunCausalityMemory {
  lastRunSeq?: number;
  lastTaskSeq: Map<string, number>;
  lastTaskSettledSeq: Map<string, number>;
  lastTaskFailureSeq: Map<string, number>;
  lastDispatchSeq: Map<string, number>;
  mailSeqById: Map<string, number>;
  decisionSeqById: Map<string, number>;
}

function createEmptyCausalityMemory(): RunCausalityMemory {
  return {
    lastTaskSeq: new Map(),
    lastTaskSettledSeq: new Map(),
    lastTaskFailureSeq: new Map(),
    lastDispatchSeq: new Map(),
    mailSeqById: new Map(),
    decisionSeqById: new Map(),
  };
}

function clonePersistedRunSnapshot(
  snapshot: PersistedRunSnapshot,
): PersistedRunSnapshot {
  return structuredClone(snapshot);
}

function cloneTransition(tr: RunTransition): RunTransition {
  return {
    ...tr,
    evidence: tr.evidence.map((ev) => ({ ...ev })),
  };
}

function toBaselineTask(t: OrchestrationTask): BaselineTaskState {
  const reviewStatus: TaskReviewStatus =
    t.reviewStatus === "pending_review" ||
    t.reviewStatus === "approved" ||
    t.reviewStatus === "changes_requested"
      ? t.reviewStatus
      : "not_required";
  return {
    taskId: t.taskId,
    ...(t.parentTaskId ? { parentTaskId: t.parentTaskId } : {}),
    ...(t.spawnedByDispatchId
      ? { spawnedByDispatchId: t.spawnedByDispatchId }
      : {}),
    dependsOn: [...(t.dependsOn ?? [])],
    status: t.status,
    reviewStatus,
    ...(t.activeDispatchId ? { activeDispatchId: t.activeDispatchId } : {}),
    reworkCount: t.reworkCount ?? 0,
    requeueCount: t.requeueCount ?? 0,
    ...(t.receipt
      ? {
          receipt: {
            commitSha: sanitizeCommitSha(t.receipt.commitSha),
            mergeCommitSha: sanitizeCommitSha(t.receipt.mergeCommitSha),
            gatePassed: Boolean(t.receipt.gatePassed),
            ...(t.receipt.merged !== undefined
              ? { merged: t.receipt.merged }
              : {}),
            verifiedAt: t.receipt.verifiedAt,
          },
        }
      : {}),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

function toBaselineDispatch(d: PersistedWorkerDispatch): BaselineDispatchState {
  const harness = sanitizeDispatchHarness(d.harness);
  const leaseToken =
    typeof d.worktreeLease?.fenceToken === "number" &&
    Number.isFinite(d.worktreeLease.fenceToken)
      ? Math.trunc(d.worktreeLease.fenceToken)
      : undefined;
  const leaseStatus: WorktreeLeaseStatus = isWorktreeLeaseStatus(
    d.worktreeLease?.status,
  )
    ? d.worktreeLease.status
    : "active";
  const hostType: NodeHostType | undefined = isNodeHostType(harness?.hostType)
    ? harness.hostType
    : d.worktreeLease?.hostLabel === "openclaw-live-bridge"
      ? "openclaw"
      : undefined;

  return {
    dispatchId: d.dispatchId,
    taskId: d.taskId,
    ...(d.parentDispatchId ? { parentDispatchId: d.parentDispatchId } : {}),
    ...(d.nodeId ? { nodeId: d.nodeId } : {}),
    ...(hostType ? { hostType } : {}),
    ...(leaseToken !== undefined ? { leaseToken } : {}),
    leaseStatus,
    leaseCreatedAt: d.worktreeLease?.createdAt ?? d.startedAt,
    ...(d.worktreeLease?.cleanedAt !== undefined
      ? { leaseCleanedAt: d.worktreeLease.cleanedAt }
      : {}),
    status: d.status,
    liveness: d.liveness,
    ...(d.holdMailId ? { holdMailId: d.holdMailId } : {}),
    ...(d.reworkAttempt !== undefined
      ? { reworkAttempt: d.reworkAttempt }
      : {}),
    ...(harness?.failureReason ? { failureReason: harness.failureReason } : {}),
    ...(harness?.preemptReason ? { preemptReason: harness.preemptReason } : {}),
    ...(harness?.exitCode !== undefined ? { exitCode: harness.exitCode } : {}),
    ...(harness?.gatePassed !== undefined
      ? { gatePassed: harness.gatePassed }
      : {}),
    ...(harness?.commitSha ? { commitSha: harness.commitSha } : {}),
    ...(harness?.reviewedCommitSha
      ? { reviewedCommitSha: harness.reviewedCommitSha }
      : {}),
    ...(isReviewVerdictValue(harness?.verdict)
      ? { verdict: harness.verdict }
      : {}),
    ...(harness?.verifiedAt !== undefined
      ? { verifiedAt: harness.verifiedAt }
      : {}),
    signals: (harness?.log?.signals ?? []).map((s) => ({
      code: s.code,
      seq: s.lastSeq ?? s.seq,
    })),
    startedAt: d.startedAt,
    updatedAt: d.updatedAt,
  };
}

function toBaselineMail(m: OrchestrationMail): BaselineMailState {
  return {
    mailId: m.mailId,
    ...(m.taskId ? { taskId: m.taskId } : {}),
    ...(m.dispatchId ? { dispatchId: m.dispatchId } : {}),
    type: m.type,
    ...(m.replyToMailId ? { replyToMailId: m.replyToMailId } : {}),
    ...(m.stopReason ? { stopReason: m.stopReason } : {}),
    createdAt: m.createdAt,
  };
}

function toBaselineNeedsYou(ny: NeedsYouItem): BaselineNeedsYouState {
  return {
    itemId: ny.itemId,
    taskId: ny.taskId,
    dispatchId: ny.dispatchId,
    mailId: ny.mailId,
    reason: ny.reason,
    status: ny.status,
    createdAt: ny.createdAt,
    ...(ny.resolvedAt !== undefined ? { resolvedAt: ny.resolvedAt } : {}),
  };
}

function snapshotToBaseline(snapshot: PersistedRunSnapshot): RunDiffBaseline {
  const tasks = new Map<string, BaselineTaskState>();
  for (const t of [...snapshot.tasks].sort(
    (a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId),
  )) {
    tasks.set(t.taskId, toBaselineTask(t));
  }

  const dispatches = new Map<string, BaselineDispatchState>();
  for (const d of [...snapshot.dispatches].sort(
    (a, b) =>
      a.startedAt - b.startedAt || a.dispatchId.localeCompare(b.dispatchId),
  )) {
    dispatches.set(d.dispatchId, toBaselineDispatch(d));
  }

  const mails = new Map<string, BaselineMailState>();
  for (const m of [...snapshot.mailbox].sort(
    (a, b) => a.createdAt - b.createdAt || a.mailId.localeCompare(b.mailId),
  )) {
    mails.set(m.mailId, toBaselineMail(m));
  }

  const needsYou = new Map<string, BaselineNeedsYouState>();
  for (const ny of [...snapshot.needsYou].sort(
    (a, b) => a.createdAt - b.createdAt || a.itemId.localeCompare(b.itemId),
  )) {
    needsYou.set(ny.itemId, toBaselineNeedsYou(ny));
  }

  return {
    runId: snapshot.run.runId,
    runStatus: snapshot.run.status,
    createdAt: snapshot.run.createdAt,
    updatedAt: snapshot.run.updatedAt,
    tasks,
    dispatches,
    mails,
    needsYou,
  };
}

function isPreGateAbortDispatch(d: BaselineDispatchState): boolean {
  const failureReason = sanitizeFailureReason(d.failureReason);
  return (
    d.status !== "closed" &&
    d.gatePassed !== true &&
    failureReason !== undefined &&
    failureReason !== "gate_failed" &&
    failureReason !== "review_rejected" &&
    failureReason !== "merge_conflict" &&
    d.verifiedAt === undefined &&
    d.commitSha === undefined
  );
}

function buildDispatchTransitionEvidence(
  currD: BaselineDispatchState,
  prevTask: BaselineTaskState | undefined,
  currTask: BaselineTaskState | undefined,
  newMails: readonly BaselineMailState[],
  newNeedsYou: readonly BaselineNeedsYouState[],
): RunEvidence[] {
  const evidence: RunEvidence[] = [];
  const baseFields = {
    taskId: currD.taskId,
    dispatchId: currD.dispatchId,
    ...(currD.nodeId ? { nodeId: currD.nodeId } : {}),
    ...(currD.leaseToken !== undefined ? { leaseToken: currD.leaseToken } : {}),
  };

  for (const sig of currD.signals) {
    evidence.push({
      kind: "log_signal",
      ...baseFields,
      signalCode: sig.code,
      logSeq: sig.seq,
      observedAt: currD.updatedAt,
    });
  }

  const receiptJustUpdated =
    currTask?.receipt !== undefined &&
    (prevTask?.receipt === undefined ||
      prevTask.receipt.verifiedAt !== currTask.receipt.verifiedAt ||
      prevTask.receipt.gatePassed !== currTask.receipt.gatePassed) &&
    currD.status !== "working" &&
    currD.status !== "preempted" &&
    currD.status !== "lost";

  const failureReason = sanitizeFailureReason(currD.failureReason);
  const preGateAbort = isPreGateAbortDispatch(currD);

  if (!preGateAbort) {
    if (currD.gatePassed !== undefined) {
      evidence.push({
        kind: "gate_result",
        ...baseFields,
        gatePassed: currD.gatePassed,
        ...(currD.exitCode !== undefined
          ? { exitCode: currD.exitCode }
          : currD.gatePassed
            ? { exitCode: 0 }
            : {}),
        ...(currD.commitSha ? { commitSha: currD.commitSha } : {}),
        ...(currD.gatePassed === false ? { reasonCode: "gate_failed" } : {}),
        observedAt: currD.verifiedAt ?? currD.updatedAt,
      });
    } else if (receiptJustUpdated && currTask?.receipt) {
      evidence.push({
        kind: "gate_result",
        ...baseFields,
        gatePassed: currTask.receipt.gatePassed,
        ...(currD.exitCode !== undefined
          ? { exitCode: currD.exitCode }
          : currTask.receipt.gatePassed
            ? { exitCode: 0 }
            : {}),
        ...(currTask.receipt.commitSha
          ? { commitSha: currTask.receipt.commitSha }
          : {}),
        ...(currTask.receipt.gatePassed === false
          ? { reasonCode: "gate_failed" }
          : {}),
        observedAt: currTask.receipt.verifiedAt || currD.updatedAt,
      });
    } else if (currD.verdict !== "changes_requested") {
      const gateFailedMail = newMails.find(
        (m) =>
          m.dispatchId === currD.dispatchId &&
          m.type === "escalation" &&
          m.stopReason === "gate_failed",
      );
      if (gateFailedMail) {
        evidence.push({
          kind: "gate_result",
          ...baseFields,
          mailId: gateFailedMail.mailId,
          gatePassed: false,
          ...(currD.exitCode !== undefined ? { exitCode: currD.exitCode } : {}),
          reasonCode: "gate_failed",
          observedAt: currD.updatedAt,
        });
      }
    }
  }

  if (currD.verdict === "changes_requested") {
    const reviewedSha = currD.reviewedCommitSha ?? currD.commitSha;
    evidence.push({
      kind: "review_verdict",
      ...baseFields,
      verdict: "changes_requested",
      ...(reviewedSha ? { commitSha: reviewedSha } : {}),
      observedAt: currD.updatedAt,
    });
  }

  if (currD.status === "preempted" || currD.preemptReason) {
    evidence.push({
      kind: "preemption",
      ...baseFields,
      reasonCode:
        sanitizePreemptReason(currD.preemptReason) ?? "user_activity_detected",
      observedAt: currD.updatedAt,
    });
  }

  if (
    currD.status === "lost" ||
    currD.liveness === "unverifiable" ||
    failureReason === "node_offline" ||
    failureReason === "lost"
  ) {
    evidence.push({
      kind: "heartbeat_timeout",
      ...baseFields,
      reasonCode: failureReason === "node_offline" ? "node_offline" : "lost",
      observedAt: currD.updatedAt,
    });
  }

  if (failureReason === "lease_conflict") {
    evidence.push({
      kind: "lease_fence",
      ...baseFields,
      reasonCode: "lease_conflict",
      observedAt: currD.updatedAt,
    });
  }

  if (
    failureReason === "sandbox_blocked" ||
    failureReason === "network_blocked" ||
    failureReason === "policy_blocked"
  ) {
    evidence.push({
      kind: "policy_violation",
      ...baseFields,
      reasonCode: failureReason,
      observedAt: currD.updatedAt,
    });
  }

  if (
    failureReason === "budget_exceeded" ||
    failureReason === "memory_limit_exceeded"
  ) {
    evidence.push({
      kind: "resource_limit",
      ...baseFields,
      ...(currD.exitCode !== undefined ? { exitCode: currD.exitCode } : {}),
      reasonCode: failureReason,
      observedAt: currD.updatedAt,
    });
  }

  const exitedMail = newMails.find(
    (m) =>
      m.dispatchId === currD.dispatchId &&
      m.type === "escalation" &&
      m.stopReason === "exited",
  );
  const isReviewRejectedAfterPassingGate =
    currD.verdict === "changes_requested" &&
    currD.gatePassed === true &&
    currD.exitCode === 0;

  if (
    !isReviewRejectedAfterPassingGate &&
    (currD.exitCode !== undefined ||
      exitedMail !== undefined ||
      (failureReason !== undefined &&
        (failureReason === "process_exited" ||
          failureReason === "worktree_error" ||
          failureReason === "timeout" ||
          failureReason === "cancelled" ||
          failureReason === "internal_error" ||
          failureReason === "worker_exited" ||
          failureReason === "exited")))
  ) {
    evidence.push({
      kind: "exit_status",
      ...baseFields,
      ...(currD.exitCode !== undefined ? { exitCode: currD.exitCode } : {}),
      ...(failureReason
        ? { reasonCode: failureReason }
        : exitedMail
          ? { reasonCode: "exited" }
          : {}),
      observedAt: currD.updatedAt,
    });
  }

  const mergeConflictNy = newNeedsYou.find(
    (ny) =>
      ny.dispatchId === currD.dispatchId && ny.reason === "merge_conflict",
  );
  const mergeConflictDetected =
    (receiptJustUpdated && currTask?.receipt?.merged === false) ||
    mergeConflictNy !== undefined;
  if (mergeConflictDetected) {
    evidence.push({
      kind: "merge_result",
      ...baseFields,
      ...(mergeConflictNy
        ? { itemId: mergeConflictNy.itemId, mailId: mergeConflictNy.mailId }
        : {}),
      ...(currD.commitSha ?? currTask?.receipt?.commitSha
        ? { commitSha: currD.commitSha ?? currTask?.receipt?.commitSha }
        : {}),
      reasonCode: "merge_conflict",
      observedAt: currD.updatedAt,
    });
  } else if (receiptJustUpdated && currTask?.receipt?.merged === true) {
    evidence.push({
      kind: "merge_result",
      ...baseFields,
      ...(currTask.receipt.mergeCommitSha ?? currTask.receipt.commitSha
        ? {
            commitSha:
              currTask.receipt.mergeCommitSha ?? currTask.receipt.commitSha,
          }
        : {}),
      reasonCode: "merged",
      observedAt: currD.updatedAt,
    });
  }

  if (currD.status === "waiting_reply") {
    const holdMail = currD.holdMailId
      ? newMails.find((m) => m.mailId === currD.holdMailId)
      : undefined;
    const holdCode =
      currTask?.reviewStatus === "pending_review" ||
      holdMail?.type === "review_request"
        ? "review_hold"
        : holdMail?.type === "handoff"
          ? "handoff_hold"
          : "question_hold";
    evidence.push({
      kind: "mail_hold",
      ...baseFields,
      ...(currD.holdMailId ? { mailId: currD.holdMailId } : {}),
      reasonCode: holdCode,
      observedAt: currD.updatedAt,
    });
  }

  return evidence;
}

function computeDeltaTransitions(
  prev: RunDiffBaseline | undefined,
  curr: RunDiffBaseline,
  startSeq: number,
  causality: RunCausalityMemory,
): RunTransition[] {
  const emitted: RunTransition[] = [];
  let nextSeq = startSeq;
  const stepTaskCausalSeq = new Map<string, number>();
  const stepDispatchSeq = new Map<string, number>();

  const pushTransition = (
    draft: Omit<RunTransition, "seq">,
  ): RunTransition | undefined => {
    const seq = nextSeq;
    const safeCausedBy =
      draft.causedBySeq !== undefined &&
      draft.causedBySeq >= 1 &&
      draft.causedBySeq < seq
        ? draft.causedBySeq
        : undefined;
    const sanitized = sanitizeRunTransition({
      ...draft,
      causedBySeq: safeCausedBy,
      seq,
    });
    if (!sanitized) return undefined;
    nextSeq += 1;
    emitted.push(sanitized);
    return sanitized;
  };

  const newMails: BaselineMailState[] = [];
  for (const [mailId, m] of curr.mails) {
    if (!prev || !prev.mails.has(mailId)) {
      newMails.push(m);
    }
  }

  const newNeedsYou: BaselineNeedsYouState[] = [];
  for (const [itemId, ny] of curr.needsYou) {
    if (!prev || !prev.needsYou.has(itemId)) {
      newNeedsYou.push(ny);
    }
  }

  // Step 1: Initial Run creation
  if (!prev) {
    const tr = pushTransition({
      type: "run",
      from: null,
      to: curr.runStatus,
      trigger: "run.created",
      timestamp: curr.createdAt,
      evidence: [],
    });
    if (tr) {
      causality.lastRunSeq = tr.seq;
    }
  }

  // Step 2: Newly created tasks (initial DAG, planRun, or spawnSubagent)
  for (const [taskId, t] of curr.tasks) {
    if (prev && prev.tasks.has(taskId)) continue;
    const parentDispatchSeq = t.spawnedByDispatchId
      ? causality.lastDispatchSeq.get(t.spawnedByDispatchId)
      : undefined;
    const causedBySeq = parentDispatchSeq ?? causality.lastRunSeq;
    const tr = pushTransition({
      type: "task",
      taskId,
      ...(t.spawnedByDispatchId ? { dispatchId: t.spawnedByDispatchId } : {}),
      from: null,
      to: t.status,
      trigger: t.parentTaskId
        ? "task.subagent_spawned"
        : prev
          ? "task.planned"
          : "task.created",
      timestamp: t.createdAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: [],
    });
    if (tr) {
      causality.lastTaskSeq.set(taskId, tr.seq);
      if (t.status === "settled") {
        causality.lastTaskSettledSeq.set(taskId, tr.seq);
      } else if (t.status === "failed") {
        causality.lastTaskFailureSeq.set(taskId, tr.seq);
      }
      stepTaskCausalSeq.set(taskId, tr.seq);
    }
  }

  // Step 3: Existing dispatch & lease transitions (finish, exit, preempt, lose, hold, reopen)
  for (const [dispatchId, d] of curr.dispatches) {
    const prevD = prev?.dispatches.get(dispatchId);
    if (!prevD) continue;
    const prevTask = prev?.tasks.get(d.taskId);
    const currTask = curr.tasks.get(d.taskId);

    if (
      prevD.status !== d.status ||
      (prevD.liveness !== d.liveness && d.liveness === "unverifiable")
    ) {
      let trigger = "dispatch.updated";
      if (d.status === "closed") trigger = "dispatch.completed";
      else if (d.status === "preempted") trigger = "dispatch.preempted";
      else if (d.status === "lost" || d.liveness === "unverifiable")
        trigger = "dispatch.lost";
      else if (d.status === "waiting_reply") trigger = "dispatch.held";
      else if (d.status === "working" && prevD.status === "waiting_reply")
        trigger = "dispatch.resumed";
      else if (d.status === "working" && prevD.status === "closed")
        trigger = "dispatch.reopened";
      else if (d.status === "exited") {
        const reason = sanitizeFailureReason(d.failureReason);
        trigger =
          (!isPreGateAbortDispatch(d) && d.gatePassed === false) ||
          reason === "gate_failed"
            ? "gate.failed"
            : "dispatch.failed";
      }

      // If resuming from a mail hold, check if a reply mail in this batch caused it
      const replyMail = prevD.holdMailId
        ? newMails.find((m) => m.replyToMailId === prevD.holdMailId)
        : undefined;
      const causedBySeq =
        (replyMail ? causality.mailSeqById.get(prevD.holdMailId!) : undefined) ??
        causality.lastDispatchSeq.get(dispatchId);

      const tr = pushTransition({
        type: "dispatch",
        taskId: d.taskId,
        dispatchId,
        ...(d.nodeId ? { nodeId: d.nodeId } : {}),
        ...(d.hostType ? { hostType: d.hostType } : {}),
        ...(d.leaseToken !== undefined ? { leaseToken: d.leaseToken } : {}),
        from: prevD.status,
        to: d.status,
        trigger,
        timestamp: d.updatedAt,
        ...(causedBySeq !== undefined ? { causedBySeq } : {}),
        evidence: buildDispatchTransitionEvidence(
          d,
          prevTask,
          currTask,
          newMails,
          newNeedsYou,
        ),
      });
      if (tr) {
        causality.lastDispatchSeq.set(dispatchId, tr.seq);
        stepDispatchSeq.set(dispatchId, tr.seq);
        stepTaskCausalSeq.set(d.taskId, tr.seq);
        if (
          d.status === "exited" ||
          d.status === "lost" ||
          d.status === "preempted"
        ) {
          causality.lastTaskFailureSeq.set(d.taskId, tr.seq);
        }
      }
    }

    if (prevD.leaseStatus !== d.leaseStatus) {
      const leaseTrigger =
        d.leaseStatus === "merged_cleaned"
          ? "lease.merged_cleaned"
          : d.leaseStatus === "cleaned_unmerged"
            ? "lease.cleaned_unmerged"
            : d.leaseStatus === "abandoned_cleaned"
              ? "lease.abandoned_cleaned"
              : "lease.reopened";
      const causedBySeq =
        stepDispatchSeq.get(dispatchId) ??
        causality.lastDispatchSeq.get(dispatchId);
      pushTransition({
        type: "lease",
        taskId: d.taskId,
        dispatchId,
        ...(d.nodeId ? { nodeId: d.nodeId } : {}),
        ...(d.hostType ? { hostType: d.hostType } : {}),
        ...(d.leaseToken !== undefined ? { leaseToken: d.leaseToken } : {}),
        from: prevD.leaseStatus,
        to: d.leaseStatus,
        trigger: leaseTrigger,
        timestamp: d.leaseCleanedAt ?? d.updatedAt,
        ...(causedBySeq !== undefined ? { causedBySeq } : {}),
        evidence:
          d.leaseToken !== undefined
            ? [
                {
                  kind: "lease_fence",
                  taskId: d.taskId,
                  dispatchId,
                  ...(d.nodeId ? { nodeId: d.nodeId } : {}),
                  leaseToken: d.leaseToken,
                  observedAt: d.leaseCleanedAt ?? d.updatedAt,
                },
              ]
            : [],
      });
    }
  }

  const isNewlyCreatedDispatch = (dispatchId?: string): boolean =>
    Boolean(
      dispatchId &&
        curr.dispatches.has(dispatchId) &&
        (!prev || !prev.dispatches.has(dispatchId)),
    );

  const emitMailTransition = (m: BaselineMailState): void => {
    const replyTargetSeq = m.replyToMailId
      ? causality.mailSeqById.get(m.replyToMailId)
      : undefined;
    const dispSeq = m.dispatchId
      ? (stepDispatchSeq.get(m.dispatchId) ??
        causality.lastDispatchSeq.get(m.dispatchId))
      : undefined;
    const taskSeq = m.taskId
      ? (stepTaskCausalSeq.get(m.taskId) ?? causality.lastTaskSeq.get(m.taskId))
      : undefined;
    const causedBySeq =
      replyTargetSeq ?? dispSeq ?? taskSeq ?? causality.lastRunSeq;

    const mailDisp = m.dispatchId
      ? curr.dispatches.get(m.dispatchId)
      : undefined;
    const mailBase = {
      mailId: m.mailId,
      ...(m.taskId ? { taskId: m.taskId } : {}),
      ...(m.dispatchId ? { dispatchId: m.dispatchId } : {}),
      observedAt: m.createdAt,
    };
    const mailEvidence: RunEvidence[] = [];
    if (m.stopReason === "lost") {
      mailEvidence.push({
        kind: "heartbeat_timeout",
        ...mailBase,
        reasonCode: "lost",
      });
    } else if (m.stopReason === "gate_failed") {
      if (mailDisp && isPreGateAbortDispatch(mailDisp)) {
        mailEvidence.push({
          kind: "exit_status",
          ...mailBase,
          ...(mailDisp.exitCode !== undefined
            ? { exitCode: mailDisp.exitCode }
            : {}),
          reasonCode: sanitizeFailureReason(mailDisp.failureReason) ?? "exited",
        });
      } else {
        mailEvidence.push({
          kind: "gate_result",
          ...mailBase,
          gatePassed: false,
          reasonCode: "gate_failed",
        });
      }
    } else if (m.stopReason === "policy_blocked") {
      if (
        mailDisp?.verdict === "changes_requested" ||
        sanitizeFailureReason(mailDisp?.failureReason) === "review_rejected"
      ) {
        const reviewedSha = mailDisp?.reviewedCommitSha ?? mailDisp?.commitSha;
        mailEvidence.push({
          kind: "review_verdict",
          ...mailBase,
          verdict: "changes_requested",
          ...(reviewedSha ? { commitSha: reviewedSha } : {}),
        });
      } else {
        mailEvidence.push({
          kind: "policy_violation",
          ...mailBase,
          reasonCode: "policy_blocked",
        });
      }
    } else if (m.stopReason === "exited") {
      mailEvidence.push({
        kind: "exit_status",
        ...mailBase,
        ...(mailDisp?.exitCode !== undefined
          ? { exitCode: mailDisp.exitCode }
          : {}),
        reasonCode:
          (mailDisp
            ? sanitizeFailureReason(mailDisp.failureReason)
            : undefined) ?? "exited",
      });
    }

    if (doesTeamMailCreateHold(m.type)) {
      const holdCode =
        m.type === "review_request"
          ? "review_hold"
          : m.type === "handoff"
            ? "handoff_hold"
            : "question_hold";
      mailEvidence.push({
        kind: "mail_hold",
        ...mailBase,
        reasonCode: holdCode,
      });
    }

    if (replyTargetSeq !== undefined) {
      mailEvidence.push({
        kind: "transition",
        transitionSeq: replyTargetSeq,
        ...mailBase,
      });
    }

    if (mailEvidence.length === 0) {
      mailEvidence.push({
        kind: "transition",
        ...mailBase,
      });
    }

    const tr = pushTransition({
      type: "mail",
      ...(m.taskId ? { taskId: m.taskId } : {}),
      ...(m.dispatchId ? { dispatchId: m.dispatchId } : {}),
      from: null,
      to: m.type,
      trigger: `mail.${m.type}`,
      timestamp: m.createdAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: mailEvidence,
    });
    if (tr) {
      causality.mailSeqById.set(m.mailId, tr.seq);
      if (m.taskId && !stepTaskCausalSeq.has(m.taskId)) {
        stepTaskCausalSeq.set(m.taskId, tr.seq);
      }
    }
  };

  const emitNewDecisionTransition = (
    itemId: string,
    ny: BaselineNeedsYouState,
  ): void => {
    const causedBySeq =
      causality.mailSeqById.get(ny.mailId) ??
      stepDispatchSeq.get(ny.dispatchId) ??
      causality.lastDispatchSeq.get(ny.dispatchId) ??
      causality.lastTaskSeq.get(ny.taskId);
    const tr = pushTransition({
      type: "decision",
      taskId: ny.taskId,
      dispatchId: ny.dispatchId,
      from: null,
      to: ny.status,
      trigger:
        ny.status === "resolved" ? "decision.resolved" : "decision.opened",
      timestamp: ny.createdAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: [
        {
          kind: "needs_you",
          taskId: ny.taskId,
          dispatchId: ny.dispatchId,
          itemId: ny.itemId,
          mailId: ny.mailId,
          reasonCode: ny.reason,
          observedAt: ny.createdAt,
        },
      ],
    });
    if (tr) {
      causality.decisionSeqById.set(itemId, tr.seq);
      stepTaskCausalSeq.set(ny.taskId, tr.seq);
    }
  };

  // Step 4: New structured mail entries for existing dispatches / task / run (never stores subject/body)
  for (const m of newMails) {
    if (isNewlyCreatedDispatch(m.dispatchId)) continue;
    emitMailTransition(m);
  }

  // Step 5: QA Review status transitions
  for (const [taskId, t] of curr.tasks) {
    const prevT = prev?.tasks.get(taskId);
    const prevRev = prevT?.reviewStatus ?? "not_required";
    if (!prevT && t.reviewStatus === "not_required") continue;
    if (prevT && prevRev === t.reviewStatus) continue;

    const candidateDispatchId =
      t.reviewStatus === "approved" || t.reviewStatus === "changes_requested"
        ? (prevT?.activeDispatchId ?? t.activeDispatchId)
        : (t.activeDispatchId ?? prevT?.activeDispatchId);
    const expectedMailType =
      t.reviewStatus === "pending_review"
        ? "review_request"
        : t.reviewStatus === "approved" ||
            t.reviewStatus === "changes_requested"
          ? "review_verdict"
          : undefined;
    const relMail = expectedMailType
      ? [...newMails]
          .reverse()
          .find(
            (m) =>
              m.type === expectedMailType &&
              (m.taskId === taskId ||
                (candidateDispatchId !== undefined &&
                  m.dispatchId === candidateDispatchId)),
          )
      : undefined;
    const dispatchId = relMail?.dispatchId ?? candidateDispatchId;
    const d = dispatchId ? curr.dispatches.get(dispatchId) : undefined;
    const relMailSeq = relMail
      ? causality.mailSeqById.get(relMail.mailId)
      : undefined;
    const causedBySeq =
      relMailSeq ??
      (dispatchId
        ? (stepDispatchSeq.get(dispatchId) ??
          causality.lastDispatchSeq.get(dispatchId))
        : undefined) ??
      causality.lastTaskSeq.get(taskId);

    const trigger =
      t.reviewStatus === "pending_review"
        ? "review.requested"
        : t.reviewStatus === "approved"
          ? "review.approved"
          : t.reviewStatus === "changes_requested"
            ? "review.changes_requested"
            : "review.reset";

    const reviewEvidence: RunEvidence[] = [];
    if (
      t.reviewStatus === "approved" ||
      t.reviewStatus === "changes_requested"
    ) {
      const sha =
        d?.reviewedCommitSha ?? d?.commitSha ?? t.receipt?.commitSha;
      reviewEvidence.push({
        kind: "review_verdict",
        ...(relMailSeq !== undefined ? { transitionSeq: relMailSeq } : {}),
        taskId,
        ...(dispatchId ? { dispatchId } : {}),
        ...(relMail ? { mailId: relMail.mailId } : {}),
        verdict: t.reviewStatus,
        ...(sha ? { commitSha: sha } : {}),
        ...(t.receipt?.commitSha
          ? { expectedCommitSha: t.receipt.commitSha }
          : {}),
        observedAt: t.updatedAt,
      });
    } else if (t.reviewStatus === "pending_review" && relMail) {
      reviewEvidence.push({
        kind: "transition",
        ...(relMailSeq !== undefined ? { transitionSeq: relMailSeq } : {}),
        taskId,
        ...(dispatchId ? { dispatchId } : {}),
        mailId: relMail.mailId,
        observedAt: t.updatedAt,
      });
    }

    const tr = pushTransition({
      type: "review",
      taskId,
      ...(dispatchId ? { dispatchId } : {}),
      from: prevT ? prevRev : null,
      to: t.reviewStatus,
      trigger,
      timestamp: t.updatedAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: reviewEvidence,
    });
    if (tr) {
      stepTaskCausalSeq.set(taskId, tr.seq);
      if (t.reviewStatus === "changes_requested") {
        causality.lastTaskFailureSeq.set(taskId, tr.seq);
      }
    }
  }

  // Step 6: NeedsYou decision openings & resolutions for existing dispatches
  for (const [itemId, ny] of curr.needsYou) {
    const prevNy = prev?.needsYou.get(itemId);
    if (!prevNy) {
      if (isNewlyCreatedDispatch(ny.dispatchId)) continue;
      emitNewDecisionTransition(itemId, ny);
    } else if (prevNy.status !== ny.status) {
      const replyMail = newMails.find(
        (m) =>
          m.replyToMailId === ny.mailId &&
          (m.type === "reply" || m.type === "review_verdict"),
      );
      const causedBySeq =
        (replyMail ? causality.mailSeqById.get(replyMail.mailId) : undefined) ??
        causality.decisionSeqById.get(itemId);
      const ts = ny.resolvedAt ?? curr.updatedAt;
      const tr = pushTransition({
        type: "decision",
        taskId: ny.taskId,
        dispatchId: ny.dispatchId,
        from: prevNy.status,
        to: ny.status,
        trigger:
          ny.status === "resolved" ? "decision.resolved" : "decision.reopened",
        timestamp: ts,
        ...(causedBySeq !== undefined ? { causedBySeq } : {}),
        evidence: [
          {
            kind: "needs_you",
            taskId: ny.taskId,
            dispatchId: ny.dispatchId,
            itemId: ny.itemId,
            mailId: ny.mailId,
            reasonCode: ny.reason,
            observedAt: ts,
          },
        ],
      });
      if (tr) {
        causality.decisionSeqById.set(itemId, tr.seq);
        stepTaskCausalSeq.set(ny.taskId, tr.seq);
      }
    }
  }

  // Step 7: Newly created dispatches & their worktree leases
  for (const [dispatchId, d] of curr.dispatches) {
    if (prev && prev.dispatches.has(dispatchId)) continue;
    const prevTask = prev?.tasks.get(d.taskId);
    const currTask = curr.tasks.get(d.taskId);

    const priorTaskDispatches = prev
      ? [...prev.dispatches.values()].filter((pd) => pd.taskId === d.taskId)
      : [];
    const lastPriorDisp = priorTaskDispatches[priorTaskDispatches.length - 1];

    let trigger = "dispatch.started";
    let causedBySeq: number | undefined;

    if ((d.reworkAttempt ?? 0) > 0) {
      trigger = "dispatch.rework_started";
      causedBySeq =
        causality.lastTaskFailureSeq.get(d.taskId) ??
        (lastPriorDisp
          ? causality.lastDispatchSeq.get(lastPriorDisp.dispatchId)
          : undefined) ??
        causality.lastTaskSeq.get(d.taskId);
    } else if (lastPriorDisp?.status === "preempted") {
      trigger = "dispatch.rescheduled_after_preempt";
      causedBySeq =
        causality.lastDispatchSeq.get(lastPriorDisp.dispatchId) ??
        causality.lastTaskFailureSeq.get(d.taskId);
    } else if (lastPriorDisp) {
      trigger = "dispatch.retried";
      causedBySeq =
        stepTaskCausalSeq.get(d.taskId) ??
        causality.lastTaskSeq.get(d.taskId) ??
        causality.lastDispatchSeq.get(lastPriorDisp.dispatchId) ??
        causality.lastTaskFailureSeq.get(d.taskId);
    } else if (d.parentDispatchId) {
      trigger = "dispatch.subagent_spawned";
      causedBySeq =
        causality.lastDispatchSeq.get(d.parentDispatchId) ??
        causality.lastTaskSeq.get(d.taskId);
    } else {
      const reason = sanitizeFailureReason(d.failureReason);
      trigger =
        d.status === "closed"
          ? "dispatch.completed"
          : d.status === "exited"
            ? (!isPreGateAbortDispatch(d) && d.gatePassed === false) ||
              reason === "gate_failed"
              ? "gate.failed"
              : "dispatch.failed"
            : d.status === "preempted"
              ? "dispatch.preempted"
              : d.status === "lost"
                ? "dispatch.lost"
                : "dispatch.started";
      causedBySeq = causality.lastTaskSeq.get(d.taskId);
    }

    const startEvidence: RunEvidence[] = [];
    if (d.leaseToken !== undefined) {
      startEvidence.push({
        kind: "lease_fence",
        taskId: d.taskId,
        dispatchId,
        ...(d.nodeId ? { nodeId: d.nodeId } : {}),
        leaseToken: d.leaseToken,
        observedAt: d.startedAt,
      });
    }
    if (d.status !== "working") {
      startEvidence.push(
        ...buildDispatchTransitionEvidence(
          d,
          prevTask,
          currTask,
          newMails,
          newNeedsYou,
        ),
      );
    }

    const dispTr = pushTransition({
      type: "dispatch",
      taskId: d.taskId,
      dispatchId,
      ...(d.nodeId ? { nodeId: d.nodeId } : {}),
      ...(d.hostType ? { hostType: d.hostType } : {}),
      ...(d.leaseToken !== undefined ? { leaseToken: d.leaseToken } : {}),
      from: null,
      to: d.status,
      trigger,
      timestamp: d.status === "working" ? d.startedAt : d.updatedAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: startEvidence,
    });

    if (dispTr) {
      causality.lastDispatchSeq.set(dispatchId, dispTr.seq);
      stepDispatchSeq.set(dispatchId, dispTr.seq);
      stepTaskCausalSeq.set(d.taskId, dispTr.seq);
      if (
        d.status === "exited" ||
        d.status === "lost" ||
        d.status === "preempted"
      ) {
        causality.lastTaskFailureSeq.set(d.taskId, dispTr.seq);
      }

      pushTransition({
        type: "lease",
        taskId: d.taskId,
        dispatchId,
        ...(d.nodeId ? { nodeId: d.nodeId } : {}),
        ...(d.hostType ? { hostType: d.hostType } : {}),
        ...(d.leaseToken !== undefined ? { leaseToken: d.leaseToken } : {}),
        from: null,
        to: d.leaseStatus,
        trigger:
          d.leaseStatus === "active" ? "lease.acquired" : "lease.cleaned",
        timestamp: d.leaseCleanedAt ?? d.leaseCreatedAt,
        causedBySeq: dispTr.seq,
        evidence:
          d.leaseToken !== undefined
            ? [
                {
                  kind: "lease_fence",
                  taskId: d.taskId,
                  dispatchId,
                  ...(d.nodeId ? { nodeId: d.nodeId } : {}),
                  leaseToken: d.leaseToken,
                  observedAt: d.leaseCreatedAt,
                },
              ]
            : [],
      });
    }
  }

  // Step 7b: Mails & NeedsYou decisions belonging to newly created dispatches
  for (const m of newMails) {
    if (!isNewlyCreatedDispatch(m.dispatchId)) continue;
    emitMailTransition(m);
  }
  for (const [itemId, ny] of curr.needsYou) {
    if (prev?.needsYou.has(itemId)) continue;
    if (!isNewlyCreatedDispatch(ny.dispatchId)) continue;
    emitNewDecisionTransition(itemId, ny);
  }

  // Step 8: Existing task status transitions
  let stepFirstBlockingTaskSeq: number | undefined;
  let stepLastSettledTaskSeq: number | undefined;

  for (const [taskId, t] of curr.tasks) {
    const prevT = prev?.tasks.get(taskId);
    if (!prevT || prevT.status === t.status) continue;

    let trigger = `task.${t.status}`;
    let causedBySeq = stepTaskCausalSeq.get(taskId);

    if (t.status === "ready") {
      if (prevT.status === "pending") {
        trigger = "task.dependencies_settled";
        // Link strictly to an actual upstream dependency that settled
        let latestDepSettledSeq: number | undefined;
        for (const depId of t.dependsOn) {
          const depSeq = causality.lastTaskSettledSeq.get(depId);
          if (
            depSeq !== undefined &&
            (latestDepSettledSeq === undefined || depSeq > latestDepSettledSeq)
          ) {
            latestDepSettledSeq = depSeq;
          }
        }
        causedBySeq = latestDepSettledSeq ?? causality.lastTaskSeq.get(taskId);
      } else if (t.reworkCount > prevT.reworkCount) {
        trigger = "task.rework_queued";
        causedBySeq =
          causality.lastTaskFailureSeq.get(taskId) ?? causedBySeq;
      } else if (t.requeueCount > prevT.requeueCount) {
        trigger = "task.preempt_requeued";
        causedBySeq =
          causality.lastTaskFailureSeq.get(taskId) ?? causedBySeq;
      }
    } else if (t.status === "dispatched") {
      trigger = "task.dispatched";
      if (t.activeDispatchId) {
        causedBySeq =
          stepDispatchSeq.get(t.activeDispatchId) ??
          causality.lastDispatchSeq.get(t.activeDispatchId) ??
          causedBySeq;
      }
    } else if (t.status === "needs_you") {
      trigger = "task.blocked_needs_you";
    } else if (t.status === "settled") {
      trigger = "task.settled";
    } else if (t.status === "failed") {
      trigger = "task.failed";
    }

    const taskEvidence: RunEvidence[] = [];
    if (t.status === "settled" && t.receipt?.gatePassed) {
      taskEvidence.push({
        kind: "gate_result",
        taskId,
        ...(t.activeDispatchId ? { dispatchId: t.activeDispatchId } : {}),
        gatePassed: true,
        ...(t.receipt.commitSha ? { commitSha: t.receipt.commitSha } : {}),
        observedAt: t.receipt.verifiedAt || t.updatedAt,
      });
    }

    const tr = pushTransition({
      type: "task",
      taskId,
      ...(t.activeDispatchId ? { dispatchId: t.activeDispatchId } : {}),
      from: prevT.status,
      to: t.status,
      trigger,
      timestamp: t.updatedAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: taskEvidence,
    });
    if (tr) {
      causality.lastTaskSeq.set(taskId, tr.seq);
      if (t.status === "settled") {
        causality.lastTaskSettledSeq.set(taskId, tr.seq);
        stepLastSettledTaskSeq = tr.seq;
      } else if (t.status === "failed" || t.status === "needs_you") {
        stepFirstBlockingTaskSeq ??= tr.seq;
      }
    }
  }

  // Step 9: Run status transition
  if (prev && prev.runStatus !== curr.runStatus) {
    const trigger =
      curr.runStatus === "completed"
        ? "run.completed"
        : curr.runStatus === "failed"
          ? "run.failed"
          : curr.runStatus === "needs_you"
            ? "run.needs_you"
            : "run.resumed";
    const fallbackRunCause =
      [...stepTaskCausalSeq.values()].pop() ?? causality.lastRunSeq;
    const causedBySeq =
      curr.runStatus === "completed"
        ? (stepLastSettledTaskSeq ?? fallbackRunCause)
        : curr.runStatus === "failed" || curr.runStatus === "needs_you"
          ? (stepFirstBlockingTaskSeq ?? fallbackRunCause)
          : fallbackRunCause;

    const tr = pushTransition({
      type: "run",
      from: prev.runStatus,
      to: curr.runStatus,
      trigger,
      timestamp: curr.updatedAt,
      ...(causedBySeq !== undefined ? { causedBySeq } : {}),
      evidence: [],
    });
    if (tr) {
      causality.lastRunSeq = tr.seq;
    }
  }

  return emitted;
}

function applyTransitionToCausality(
  memory: RunCausalityMemory,
  tr: RunTransition,
): void {
  if (tr.type === "run") {
    memory.lastRunSeq = tr.seq;
  } else if (tr.type === "task" && tr.taskId) {
    memory.lastTaskSeq.set(tr.taskId, tr.seq);
    if (tr.to === "settled") {
      memory.lastTaskSettledSeq.set(tr.taskId, tr.seq);
    } else if (tr.to === "failed") {
      memory.lastTaskFailureSeq.set(tr.taskId, tr.seq);
    }
  } else if (tr.type === "dispatch" && tr.dispatchId) {
    memory.lastDispatchSeq.set(tr.dispatchId, tr.seq);
    if (
      tr.taskId &&
      (tr.to === "exited" || tr.to === "lost" || tr.to === "preempted")
    ) {
      memory.lastTaskFailureSeq.set(tr.taskId, tr.seq);
    }
  } else if (
    tr.type === "review" &&
    tr.taskId &&
    tr.to === "changes_requested"
  ) {
    memory.lastTaskFailureSeq.set(tr.taskId, tr.seq);
  } else if (tr.type === "mail") {
    const mailId = tr.evidence.find((ev) => ev.mailId !== undefined)?.mailId;
    if (mailId) {
      memory.mailSeqById.set(mailId, tr.seq);
    }
  } else if (tr.type === "decision") {
    const itemId = tr.evidence.find((ev) => ev.itemId !== undefined)?.itemId;
    if (itemId) {
      memory.decisionSeqById.set(itemId, tr.seq);
    }
  }
}

// ============================================================================
// RunHistory Coordinator (Dual-Mode DB + In-Memory Fallback)
// ============================================================================

export class RunHistory {
  private readonly store?: IOrchestrationStore;
  private readonly baselines = new Map<string, RunDiffBaseline>();
  private readonly causalityByRun = new Map<string, RunCausalityMemory>();
  private readonly lastSeqByRun = new Map<string, number>();
  private readonly memoryTransitions = new Map<string, RunTransition[]>();
  private readonly memoryRunStatus = new Map<string, OrchestrationRunStatus>();
  private readonly runWriteChains = new Map<string, Promise<void>>();

  constructor(store?: IOrchestrationStore) {
    this.store = store;
  }

  private get usesStoreTransitions(): boolean {
    return Boolean(
      this.store &&
        typeof this.store.listRunTransitions === "function" &&
        typeof this.store.getLastRunTransitionSeq === "function",
    );
  }

  hydrate(state: OrchestrationPersistedState): void {
    this.baselines.clear();
    this.causalityByRun.clear();
    this.lastSeqByRun.clear();

    const tasksByRun = new Map<string, OrchestrationTask[]>();
    for (const t of state.tasks) {
      const list = tasksByRun.get(t.runId) ?? [];
      list.push(t);
      tasksByRun.set(t.runId, list);
    }

    const dispatchesByRun = new Map<string, PersistedWorkerDispatch[]>();
    for (const d of state.dispatches) {
      const list = dispatchesByRun.get(d.runId) ?? [];
      list.push(d);
      dispatchesByRun.set(d.runId, list);
    }

    const mailByRun = new Map<string, OrchestrationMail[]>();
    for (const m of state.mail) {
      const list = mailByRun.get(m.runId) ?? [];
      list.push(m);
      mailByRun.set(m.runId, list);
    }

    const needsYouByRun = new Map<string, NeedsYouItem[]>();
    for (const ny of state.needsYou) {
      const list = needsYouByRun.get(ny.runId) ?? [];
      list.push(ny);
      needsYouByRun.set(ny.runId, list);
    }

    for (const run of state.runs) {
      const snap: PersistedRunSnapshot = {
        run,
        tasks: tasksByRun.get(run.runId) ?? [],
        dispatches: dispatchesByRun.get(run.runId) ?? [],
        mailbox: mailByRun.get(run.runId) ?? [],
        needsYou: needsYouByRun.get(run.runId) ?? [],
      };
      this.baselines.set(run.runId, snapshotToBaseline(snap));
      this.memoryRunStatus.set(run.runId, run.status);
    }
  }

  persist(snapshot: PersistedRunSnapshot): Promise<void> {
    const frozen = clonePersistedRunSnapshot(snapshot);
    const runId = frozen.run.runId;
    const prevChain = this.runWriteChains.get(runId) ?? Promise.resolve();
    const op = prevChain.then(() => this.commitFrozenSnapshot(frozen));
    const tail = op
      .catch(() => undefined)
      .finally(() => {
        if (this.runWriteChains.get(runId) === tail) {
          this.runWriteChains.delete(runId);
        }
      });
    this.runWriteChains.set(runId, tail);
    return op;
  }

  private async awaitRunWrites(runId: string): Promise<void> {
    const pending = this.runWriteChains.get(runId);
    if (pending) await pending;
  }

  private async getPersistedUpperSeq(runId: string): Promise<number> {
    if (this.usesStoreTransitions) {
      const persisted = await this.store!.getLastRunTransitionSeq!(runId);
      return Math.max(this.lastSeqByRun.get(runId) ?? 0, persisted);
    }
    const mem = this.memoryTransitions.get(runId);
    return mem && mem.length > 0 ? mem[mem.length - 1].seq : 0;
  }

  private async scanTransitionsUpTo(
    runId: string,
    upperSeq: number,
    visitor: (tr: RunTransition) => void,
  ): Promise<void> {
    if (upperSeq <= 0) return;
    let cursor = 0;
    while (cursor < upperSeq) {
      const pageLimit = Math.min(STATE_GRAPH_MAX_LIMIT, upperSeq - cursor);
      const page = await this.loadTransitionsInternal(runId, cursor, pageLimit);
      if (page.transitions.length === 0) break;
      let nextCursor = cursor;
      for (const tr of page.transitions) {
        if (tr.seq > upperSeq) break;
        if (tr.seq > nextCursor) {
          nextCursor = tr.seq;
        }
        visitor(tr);
      }
      if (nextCursor <= cursor) break;
      cursor = nextCursor;
      if (!page.hasMore) break;
    }
  }

  private async loadDiffContext(runId: string): Promise<{
    prev: RunDiffBaseline | undefined;
    lastSeq: number;
    causality: RunCausalityMemory;
  }> {
    let prev = this.baselines.get(runId);
    if (!prev && this.store?.getRunSnapshot) {
      const persistedSnap = await this.store.getRunSnapshot(runId);
      if (persistedSnap) {
        prev = snapshotToBaseline(persistedSnap);
      }
    }

    const lastSeq =
      this.lastSeqByRun.get(runId) ?? (await this.getPersistedUpperSeq(runId));

    let causality = this.causalityByRun.get(runId);
    if (!causality) {
      causality = createEmptyCausalityMemory();
      if (lastSeq > 0) {
        await this.scanTransitionsUpTo(runId, lastSeq, (tr) => {
          applyTransitionToCausality(causality!, tr);
        });
      }
    }

    return { prev, lastSeq, causality };
  }

  private async commitFrozenSnapshot(
    frozen: PersistedRunSnapshot,
  ): Promise<void> {
    const runId = frozen.run.runId;
    const { prev, lastSeq, causality } = await this.loadDiffContext(runId);
    const curr = snapshotToBaseline(frozen);
    const workingCausality: RunCausalityMemory = {
      lastRunSeq: causality.lastRunSeq,
      lastTaskSeq: new Map(causality.lastTaskSeq),
      lastTaskSettledSeq: new Map(causality.lastTaskSettledSeq),
      lastTaskFailureSeq: new Map(causality.lastTaskFailureSeq),
      lastDispatchSeq: new Map(causality.lastDispatchSeq),
      mailSeqById: new Map(causality.mailSeqById),
      decisionSeqById: new Map(causality.decisionSeqById),
    };

    const delta = computeDeltaTransitions(
      prev,
      curr,
      lastSeq + 1,
      workingCausality,
    );

    if (this.store) {
      if (this.usesStoreTransitions) {
        await this.store.saveRunSnapshot(frozen, delta);
      } else {
        await this.store.saveRunSnapshot(frozen);
        if (delta.length > 0) {
          const list = this.memoryTransitions.get(runId) ?? [];
          list.push(...delta.map(cloneTransition));
          this.memoryTransitions.set(runId, list);
        }
      }
    } else if (delta.length > 0) {
      const list = this.memoryTransitions.get(runId) ?? [];
      list.push(...delta.map(cloneTransition));
      this.memoryTransitions.set(runId, list);
    }

    this.baselines.set(runId, curr);
    this.causalityByRun.set(runId, workingCausality);
    this.memoryRunStatus.set(runId, frozen.run.status);
    this.lastSeqByRun.set(
      runId,
      delta.length > 0 ? delta[delta.length - 1].seq : lastSeq,
    );
  }

  private async loadTransitionsInternal(
    runId: string,
    after: number,
    limit: number,
  ): Promise<{ transitions: RunTransition[]; hasMore: boolean }> {
    if (this.usesStoreTransitions) {
      return await this.store!.listRunTransitions!(runId, after, limit);
    }
    const all = this.memoryTransitions.get(runId) ?? [];
    let lo = 0;
    let hi = all.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (all[mid].seq <= after) lo = mid + 1;
      else hi = mid;
    }
    const end = Math.min(all.length, lo + limit);
    const hasMore = all.length > end;
    return {
      transitions: all.slice(lo, end).map(cloneTransition),
      hasMore,
    };
  }

  private async resolveRunStatus(runId: string): Promise<OrchestrationRunStatus> {
    const cached =
      this.baselines.get(runId)?.runStatus ?? this.memoryRunStatus.get(runId);
    if (cached) return cached;
    if (this.store?.getRunStatus) {
      const persistedStatus = await this.store.getRunStatus(runId);
      if (persistedStatus) return persistedStatus;
    }
    return "active";
  }

  async graph(
    runId: string,
    after: number = STATE_GRAPH_DEFAULT_AFTER,
    limit: number = STATE_GRAPH_DEFAULT_LIMIT,
  ): Promise<RunStateGraph> {
    await this.awaitRunWrites(runId);
    const safeAfter = Math.max(0, Math.trunc(after));
    const safeLimit = Math.min(
      STATE_GRAPH_MAX_LIMIT,
      Math.max(STATE_GRAPH_MIN_LIMIT, Math.trunc(limit)),
    );
    const [page, runStatus] = await Promise.all([
      this.loadTransitionsInternal(runId, safeAfter, safeLimit),
      this.resolveRunStatus(runId),
    ]);
    const transitions = this.usesStoreTransitions
      ? page.transitions.map(cloneTransition)
      : page.transitions;
    const nextSeq =
      transitions.length > 0
        ? transitions[transitions.length - 1].seq
        : safeAfter;

    return {
      ok: true,
      runId,
      runStatus,
      after: safeAfter,
      limit: safeLimit,
      transitions,
      nextSeq,
      hasMore: page.hasMore,
    };
  }

  async analysis(
    snapshot: PersistedRunSnapshot,
    options?: RunAnalysisOptions,
  ): Promise<RunAnalysis> {
    const runId = snapshot.run.runId;
    await this.awaitRunWrites(runId);
    const upperSeq = await this.getPersistedUpperSeq(runId);
    const diagnosticTransitions: RunTransition[] = [];
    let maxTransitionTs = 0;

    await this.scanTransitionsUpTo(runId, upperSeq, (tr) => {
      if (tr.timestamp > maxTransitionTs) {
        maxTransitionTs = tr.timestamp;
      }
      if (tr.type === "mail" && tr.to === "status") {
        return;
      }
      diagnosticTransitions.push(tr);
    });

    return analyzeRunSnapshot(snapshot, diagnosticTransitions, {
      ...options,
      lastTransitionSeq: Math.max(options?.lastTransitionSeq ?? 0, upperSeq),
      ...(maxTransitionTs > 0
        ? {
            lastTransitionTimestamp: Math.max(
              options?.lastTransitionTimestamp ?? 0,
              maxTransitionTs,
            ),
          }
        : {}),
    });
  }
}
