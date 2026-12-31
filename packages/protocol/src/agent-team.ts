import type { AssetVisibility, MountedAssetIds, SkillAsset } from "./assets.js";
import type {
  AgentDialectId,
  OrchestrationMailType,
  OrchestrationTask,
  WorkerDispatch,
  WorktreeIsolationMode,
} from "./orchestration.js";

/** Root dispatches start at depth zero. */
export const NESTED_SUBAGENT_MAX_DEPTH = 2 as const;
export const TEAM_MAIL_HOLD_DURATION_MS = 24 * 60 * 60 * 1000;

export interface SubAgentSpawnInput {
  parentDispatchId: string;
  runId?: string;
  title: string;
  target?: string;
  editablePaths?: string[];
  assignedBotAddress?: string;
  dialect?: AgentDialectId;
  command?: string;
  gateCommand?: string;
  worktreeMode?: WorktreeIsolationMode;
  mountedAssetIds?: MountedAssetIds;
  autoDispatch?: boolean;
}

export interface SubAgentSpawnResponse {
  ok: true;
  runId: string;
  parentTaskId: string;
  nestedDepth: number;
  task: OrchestrationTask;
  dispatch?: WorkerDispatch;
}

export interface TeamMailDeliveryRule {
  wakesRecipient: boolean;
  createsHold: boolean;
}

const deliveryRules: Record<OrchestrationMailType, TeamMailDeliveryRule> = {
  status: { wakesRecipient: false, createsHold: false },
  question: { wakesRecipient: true, createsHold: true },
  handoff: { wakesRecipient: true, createsHold: true },
  review_request: { wakesRecipient: true, createsHold: true },
  reply: { wakesRecipient: true, createsHold: false },
  escalation: { wakesRecipient: true, createsHold: false },
  worker_done: { wakesRecipient: true, createsHold: false },
  review_verdict: { wakesRecipient: true, createsHold: false },
};

export function doesTeamMailWakeRecipient(type: OrchestrationMailType): boolean {
  return deliveryRules[type].wakesRecipient;
}

export function doesTeamMailCreateHold(type: OrchestrationMailType): boolean {
  return deliveryRules[type].createsHold;
}

export function canSendStatusDuringHold(hasActiveHold: boolean): boolean {
  return !hasActiveHold;
}

const reviewVerdicts = ["approved", "changes_requested"] as const;
const reviewStatuses = ["not_required", "pending_review", ...reviewVerdicts] as const;
export type ReviewVerdictValue = (typeof reviewVerdicts)[number];
export type TaskReviewStatus = (typeof reviewStatuses)[number];

export function isTaskReviewStatus(value: unknown): value is TaskReviewStatus {
  return reviewStatuses.some((status) => status === value);
}

export function isReviewVerdictValue(value: unknown): value is ReviewVerdictValue {
  return reviewVerdicts.some((verdict) => verdict === value);
}

export interface SubmitReviewVerdictInput {
  reviewerBotId?: string;
  reviewerDispatchId?: string;
  /** Candidate commit SHA reviewed; mismatch with current pending receipt yields HTTP 409 REVIEW_COMMIT_MISMATCH. */
  reviewedCommitSha?: string;
  verdict: ReviewVerdictValue;
  summary: string;
  blockingIssues?: string[];
}

export interface SubmitReviewVerdictResponse {
  ok: true;
  task: OrchestrationTask;
  reworkTriggered: boolean;
  reworkDispatch?: WorkerDispatch;
}

const capabilityLayers = [
  "platform_baseline",
  "project_space",
  "expert_bot",
  "task_override",
] as const;
export type CapabilityLayerSource = (typeof capabilityLayers)[number];

export function isCapabilityLayerSource(value: unknown): value is CapabilityLayerSource {
  return capabilityLayers.some((layer) => layer === value);
}

export interface LayeredCapabilityItem {
  id: string;
  kind: "mcp" | "skill";
  name: string;
  version: string;
  layer: CapabilityLayerSource;
  requiresApproval?: boolean;
}

export interface EffectiveCapabilityManifest {
  items: LayeredCapabilityItem[];
  mcpIds: string[];
  skillIds: string[];
  resolvedAt: number;
}

export interface ToolApprovalRequestInput {
  toolName: string;
  argumentsSummary?: string;
  reason: string;
}

export interface ToolApprovalRequestResponse {
  ok: true;
  itemId: string;
  status: "pending" | "approved" | "rejected";
}

export interface BotMemoryTidyUpInput {
  lineCap?: number;
  dryRun?: boolean;
}

export interface BotMemoryTidyUpResult {
  ok: true;
  botId: string;
  beforeLines: number;
  afterLines: number;
  deduplicatedCount: number;
  archivedTopics: Array<{ topic: string; count: number }>;
  memoryRevision: number;
  memoryMd: string;
}

export interface CrystallizeSkillInput {
  namespace?: string;
  name?: string;
  version?: string;
  visibility?: AssetVisibility;
  autoBindBotIds?: string[];
}

export interface CrystallizeSkillResponse {
  ok: true;
  skill: SkillAsset;
  sourceExperienceId: string;
  boundBotIds: string[];
}
