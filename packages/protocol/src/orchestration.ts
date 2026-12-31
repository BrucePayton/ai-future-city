import type { EffectiveCapabilityManifest, TaskReviewStatus } from "./agent-team.js";
import type { GitProviderKind } from "./project-space.js";
import type { MountedAssetIds } from "./assets.js";

/**
 * AIFutureCity Multi-Agent Orchestration Protocol (SSOT)
 *
 * Internalizes five core runtime mechanisms into AIFutureCity:
 * 1. Stateful Run -> Task DAG -> WorkerDispatch lifecycle (with closed-worker follow-up reopen)
 * 2. Typed Reactive Wakeup Mailbox (status never wakes; all other mail types wake; 24h mail-hold lock)
 * 3. Physical Git Worktree Lease & Self-Verifying Completion Receipt (never mark a failed gate completed; auto-clean on settle)
 * 4. "Needs You" Human-in-the-Loop Escalation Queue & Liveness-Aware Recovery (confirmed exited vs unverifiable lost)
 * 5. Markdown-Native SOUL.md + MEMORY.md Dual-Loop Knowledge Distillation
 */

export const AGENT_DIALECT_IDS = [
  "openclaw",
  "claude-code",
  "codex",
  "gemini",
  "deepseek-harness",
  "antigravity",
  "aider",
] as const;

export type AgentDialectId = (typeof AGENT_DIALECT_IDS)[number];

export function isAgentDialectId(value: unknown): value is AgentDialectId {
  return (
    typeof value === "string" &&
    (AGENT_DIALECT_IDS as readonly string[]).includes(value)
  );
}

export type AgentEffortLevel = "low" | "medium" | "high" | "xhigh";

export type DispatchPriority = "idle" | "normal" | "urgent";

export type WorktreeIsolationMode = "current" | "new-child" | "new-top-level";

export type HostPlacementTarget = "local" | "paired-server" | "ephemeral-vm";

export type WorktreeLeaseStatus =
  | "active"
  | "merged_cleaned"
  | "cleaned_unmerged"
  | "abandoned_cleaned";

export const WORKTREE_LEASE_STATUSES: readonly WorktreeLeaseStatus[] = [
  "active",
  "merged_cleaned",
  "cleaned_unmerged",
  "abandoned_cleaned",
] as const;

export function isWorktreeLeaseStatus(
  value: unknown,
): value is WorktreeLeaseStatus {
  return (
    typeof value === "string" &&
    (WORKTREE_LEASE_STATUSES as readonly string[]).includes(value)
  );
}

export type WorktreeLease = {
  leaseId: string;
  /** Monotonically increasing per-task fencing token matching DispatchExecuteParams.leaseToken. */
  fenceToken?: number;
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
  publishedBranch?: string;
  prTitle?: string;
  prBody?: string;
  prUrl?: string;
  prNumber?: number;
  prProvider?: GitProviderKind;
  prState?: "opened" | "draft_only" | "failed";
  prError?: string;
  reworkAttempt?: number;
  distilledExperienceId?: string;
  verifiedAt: number;
};

type BotAssignment = {
  assignedBotId?: string;
  /** Canonical bot:<slug> address, without the mention marker. */
  assignedBotAddress?: string;
  routedViaFailover?: boolean;
};

export type StartDispatchInput = BotAssignment & {
  runId: string;
  taskId: string;
  nodeId?: string;
  command?: string;
  repoRoot?: string;
  gateCommand?: string;
  assistantId?: string;
  agentDialect?: AgentDialectId;
  effort?: AgentEffortLevel;
  priority?: DispatchPriority;
  mountedAssetIds?: MountedAssetIds;
  disableExperienceInjection?: boolean;
  worktreeMode?: WorktreeIsolationMode;
  hostPlacement?: HostPlacementTarget;
  keepOpen?: boolean;
  allowSimulated?: boolean;
};

export type OrchestrationTask = BotAssignment & {
  pendingWipArtifactId?: string;
  lastWipNodeId?: string;
  taskId: string;
  runId: string;
  title: string;
  parentTaskId?: string;
  spawnedByDispatchId?: string;
  nestedDepth?: number;
  reviewStatus?: TaskReviewStatus;
  reviewerBotId?: string;
  reviewerBotAddress?: string;
  reviewerDispatchId?: string;
  reviewFeedback?: string;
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
  /** Automatically invoke `worktree.merge` + `worktree.cleanup` after the gate and any required QA review pass. */
  autoMerge?: boolean;
  /** Allow the idle-aware scheduler to automatically match and dispatch this task when `ready`. */
  autoSchedule?: boolean;
  /** Per-task enterprise MCP & Skill asset IDs mounted ephemerally into `.aifc-runtime/`. */
  mountedAssetIds?: MountedAssetIds;
  /** IDs of historical anti-pitfall experiences recalled and injected prior to dispatch. */
  injectedExperienceIds?: string[];
  /** ID of the structured experience entry auto-distilled when this task settled. */
  distilledExperienceId?: string;
  /** Opt out of automatic pre-dispatch historical experience recall and mount for this task. */
  disableExperienceInjection?: boolean;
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
  | "lost"
  | "preempted";

export type WorkerLivenessState =
  | "verified_alive"
  | "confirmed_exited"
  | "unverifiable";

export type WorkerDispatch = BotAssignment & {
  parentDispatchId?: string;
  nestedDepth?: number;
  capabilityManifest?: EffectiveCapabilityManifest;
  dispatchId: string;
  runId: string;
  taskId: string;
  assistantId: string;
  nodeId?: string;
  agentDialect: AgentDialectId;
  effort: AgentEffortLevel;
  priority?: DispatchPriority;
  mountedAssetIds?: MountedAssetIds;
  /** IDs of historical anti-pitfall experiences recalled and mounted for this dispatch. */
  injectedExperienceIds?: string[];
  /** ID of the structured experience entry auto-distilled upon dispatch completion. */
  distilledExperienceId?: string;
  /** Whether automatic pre-dispatch experience injection was disabled for this dispatch. */
  disableExperienceInjection?: boolean;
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
  | "worker_done"
  | "review_request"
  | "review_verdict";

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

type RunProjectOptions = {
  projectId?: string;
  projectName?: string;
  repoUrl?: string;
  publishBranch?: boolean;
};

export type CreateOrchestrationRunInput = RunProjectOptions & {
  title: string;
  goal?: string;
  workspaceId?: string;
  repository?: string;
  baseBranch?: string;
  maxReworkAttempts?: number;
  autoMerge?: boolean;
  autoSchedule?: boolean;
  priority?: DispatchPriority;
  mountedAssetIds?: MountedAssetIds;
  disableExperienceInjection?: boolean;
  tasks?: Array<Pick<BotAssignment, "assignedBotId" | "assignedBotAddress"> & {
    key?: string;
    title: string;
    dependsOnKeys?: string[];
    preferredDialect?: AgentDialectId;
    worktreeMode?: WorktreeIsolationMode;
    priority?: DispatchPriority;
    maxReworkAttempts?: number;
    autoMerge?: boolean;
    autoSchedule?: boolean;
    mountedAssetIds?: MountedAssetIds;
    disableExperienceInjection?: boolean;
    spec?: Partial<TaskSpec>;
  }>;
};

export type OrchestrationRun = RunProjectOptions & {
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
  disableExperienceInjection?: boolean;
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

export type OrchestrationPlanRequest = RunProjectOptions & (
  | { projectId: string; repoRoot?: string; baseRef?: string }
  | { projectId?: never; repoRoot: string; baseRef: string }
) & {
  goal: string;
  defaultGateCommand?: string;
  autoRework?: boolean;
  maxReworkAttempts?: number;
  autoMerge?: boolean;
  autoSchedule?: boolean;
  mountedAssetIds?: MountedAssetIds;
  disableExperienceInjection?: boolean;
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
