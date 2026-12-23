import type { MountedAssetIds } from "./assets.js";

/**
 * AIFutureCity Multi-Agent Orchestration Protocol (SSOT)
 *
 * Internalizes five core runtime mechanisms into AIFutureCity:
 * 1. Stateful Run -> Task DAG -> WorkerDispatch lifecycle (with closed-worker follow-up reopen)
 * 2. Typed Reactive Wakeup Mailbox (status never wakes; question/reply/handoff/escalation/worker_done wake; 24h mail-hold lock)
 * 3. Physical Git Worktree Lease & Self-Verifying Completion Receipt (never mark a failed gate completed; auto-clean on settle)
 * 4. "Needs You" Human-in-the-Loop Escalation Queue & Liveness-Aware Recovery (confirmed exited vs unverifiable lost)
 * 5. Markdown-Native SOUL.md + MEMORY.md Dual-Loop Knowledge Distillation
 */

export type AgentDialectId =
  | "openclaw"
  | "claude-code"
  | "codex"
  | "gemini"
  | "deepseek-harness";

export type AgentEffortLevel = "low" | "medium" | "high" | "xhigh";

export type DispatchPriority = "idle" | "normal" | "urgent";

export type WorktreeIsolationMode = "current" | "new-child" | "new-top-level";

export type HostPlacementTarget = "local" | "paired-server" | "ephemeral-vm";

export type WorktreeLeaseStatus =
  | "active"
  | "merged_cleaned"
  | "abandoned_cleaned";

export type WorktreeLease = {
  leaseId: string;
  mode: WorktreeIsolationMode;
  branchName: string;
  worktreePath: string;
  baseRef: string;
  hostPlacement: HostPlacementTarget;
  hostLabel: string;
  status: WorktreeLeaseStatus;
  createdAt: number;
  cleanedAt?: number;
};

export type TaskSpec = {
  target: string;
  constraints: string[];
  editablePaths: string[];
  requiredEvidence: string[];
  deliverable: string;
  gateCommand?: string;
};

export type OrchestrationTaskStatus =
  | "pending"
  | "ready"
  | "dispatched"
  | "needs_you"
  | "settled"
  | "failed";

export type VerificationReceipt = {
  commitSha: string;
  changedFiles: string[];
  gateCommand: string;
  gatePassed: boolean;
  backgroundVerification?: string;
  openBlockers: string[];
  summary: string;
  memoryRuleExtracted?: string;
  merged?: boolean;
  mergeCommitSha?: string;
  reworkAttempt?: number;
  verifiedAt: number;
};

export type OrchestrationTask = {
  taskId: string;
  runId: string;
  title: string;
  dependsOn: string[];
  spec: TaskSpec;
  preferredDialect: AgentDialectId;
  worktreeMode: WorktreeIsolationMode;
  status: OrchestrationTaskStatus;
  activeDispatchId?: string;
  receipt?: VerificationReceipt;
  /** Cumulative Auto-QA rework attempts triggered after gate/execution failure. */
  reworkCount?: number;
  /** Maximum automatic rework attempts before escalating to `NeedsYou` (default `2`). */
  maxReworkAttempts?: number;
  /** Automatically invoke `worktree.merge` + `worktree.cleanup` when `gatePassed === true`. */
  autoMerge?: boolean;
  /** Allow the idle-aware scheduler to automatically match and dispatch this task when `ready`. */
  autoSchedule?: boolean;
  /** Per-task enterprise MCP & Skill asset IDs mounted ephemerally into `.aifc-runtime/`. */
  mountedAssetIds?: MountedAssetIds;
  /** Cumulative re-queue count caused by user-return preemption or node disconnect. */
  requeueCount?: number;
  /** Scheduling priority (`"idle"` yields immediately upon workstation user activity). */
  priority?: DispatchPriority;
  createdAt: number;
  updatedAt: number;
};

export type WorkerDispatchStatus =
  | "working"
  | "waiting_reply"
  | "closed"
  | "exited"
  | "lost";

export type WorkerLivenessState =
  | "verified_alive"
  | "confirmed_exited"
  | "unverifiable";

export type WorkerDispatch = {
  dispatchId: string;
  runId: string;
  taskId: string;
  assistantId: string;
  nodeId?: string;
  agentDialect: AgentDialectId;
  effort: AgentEffortLevel;
  priority?: DispatchPriority;
  mountedAssetIds?: MountedAssetIds;
  reworkAttempt?: number;
  worktreeLease: WorktreeLease;
  status: WorkerDispatchStatus;
  liveness: WorkerLivenessState;
  holdMailId?: string;
  holdExpiresAt?: number;
  keepOpen: boolean;
  followUpCount: number;
  lastOutputSnippet?: string;
  startedAt: number;
  updatedAt: number;
};

export type OrchestrationMailType =
  | "status"
  | "question"
  | "reply"
  | "handoff"
  | "escalation"
  | "worker_done";

export type EscalationStopReason =
  | "exited"
  | "lost"
  | "gate_failed"
  | "policy_blocked";

export type OrchestrationMail = {
  mailId: string;
  runId: string;
  taskId?: string;
  dispatchId?: string;
  from: string;
  to: string;
  type: OrchestrationMailType;
  subject: string;
  body: string;
  /** True only for actionable wakeup frames; status frames never wake recipients. */
  wakesRecipient: boolean;
  replyToMailId?: string;
  stopReason?: EscalationStopReason;
  createdAt: number;
};

export type NeedsYouReason =
  | "decision_question"
  | "policy_gate"
  | "worker_exited"
  | "liveness_unverifiable"
  | "gate_failed"
  | "rework_exhausted"
  | "merge_conflict";

export type NeedsYouItem = {
  itemId: string;
  runId: string;
  taskId: string;
  dispatchId: string;
  mailId: string;
  reason: NeedsYouReason;
  title: string;
  question: string;
  options?: string[];
  retryAllowed: boolean;
  status: "open" | "resolved";
  resolution?: string;
  createdAt: number;
  resolvedAt?: number;
};

export type OrchestrationRunStatus =
  | "active"
  | "needs_you"
  | "completed"
  | "failed";

export type OrchestrationRun = {
  runId: string;
  workspaceId: string;
  title: string;
  goal: string;
  repository: string;
  baseBranch: string;
  status: OrchestrationRunStatus;
  reworkCount?: number;
  maxReworkAttempts?: number;
  autoMerge?: boolean;
  autoSchedule?: boolean;
  mountedAssetIds?: MountedAssetIds;
  createdAt: number;
  updatedAt: number;
};

export type OrchestrationRunSnapshot = {
  run: OrchestrationRun;
  tasks: OrchestrationTask[];
  dispatches: WorkerDispatch[];
  mailbox: OrchestrationMail[];
  needsYou: NeedsYouItem[];
};

export type OrchestrationPlanRequest = {
  goal: string;
  repoRoot: string;
  baseRef: string;
  defaultGateCommand?: string;
  autoRework?: boolean;
  maxReworkAttempts?: number;
  autoMerge?: boolean;
  autoSchedule?: boolean;
  mountedAssetIds?: MountedAssetIds;
};

export type OrchestrationPlanResponse = {
  ok: true;
  runId: string;
  plannerSource: "llm" | "builtin-lifecycle";
  plannedTasks: OrchestrationTask[];
  snapshot: OrchestrationRunSnapshot;
};

export type MemoryLedgerEntry = {
  id: string;
  runId?: string;
  summary: string;
  ruleExtracted?: string;
  commitSha?: string;
  createdAt: number;
};
