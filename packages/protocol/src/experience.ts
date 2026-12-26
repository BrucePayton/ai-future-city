/**
 * AIFutureCity Experience Compounding Flywheel Protocol (SSOT)
 *
 * Covers four closed-loop stages:
 * 1. Auto-Distillation from settled tasks (`gatePassed === true`, prioritizing rework-recovered cases)
 * 2. Hybrid Retrieval (BM25 lexical + Subword Hashing Vector cosine similarity)
 * 3. Pre-Dispatch Context Assembly & Ephemeral Mount (`<worktreePath>/.aifc-runtime/EXPERIENCE.md`)
 * 4. Assistant Training Ground Evaluation Case Loop (`/api/assistants/:id/training/experience-cases`)
 */

export type ExperienceStatus = "active" | "archived";

export const EXPERIENCE_STATUSES: readonly ExperienceStatus[] = [
  "active",
  "archived",
] as const;

export interface ExperienceEntry {
  id: string;
  tenantId: string;
  /** Repository match pattern (e.g. `"ai-future-city"`, `"Aifuturecity"`, or `"*"`). */
  repoPattern: string;
  /** Target agent dialect identifier (e.g. `"gemini"`, `"codex"`, `"claude-code"`, or `"*"`). */
  dialect: string;
  title: string;
  rootCause: string;
  solution: string;
  pitfalls: string[];
  tags: string[];
  sourceRunId?: string;
  sourceTaskId?: string;
  sourceDispatchId?: string;
  commitSha?: string;
  /** True when distilled from a task that failed at least one QA/execution attempt before converging. */
  reworkRecovered: boolean;
  /** Cumulative number of times this experience was recalled and mounted/applied. */
  hitCount: number;
  /** Quality/helpfulness score used as a hybrid retrieval prior boost. */
  helpfulScore: number;
  status: ExperienceStatus;
  createdAt: number;
  updatedAt: number;
}

export interface CreateExperienceInput {
  id?: string;
  tenantId?: string;
  repoPattern?: string;
  dialect?: string;
  title: string;
  rootCause: string;
  solution: string;
  pitfalls?: string[];
  tags?: string[];
  sourceRunId?: string;
  sourceTaskId?: string;
  sourceDispatchId?: string;
  commitSha?: string;
  reworkRecovered?: boolean;
  hitCount?: number;
  helpfulScore?: number;
  status?: ExperienceStatus;
}

export interface UpdateExperienceInput {
  repoPattern?: string;
  dialect?: string;
  title?: string;
  rootCause?: string;
  solution?: string;
  pitfalls?: string[];
  tags?: string[];
  reworkRecovered?: boolean;
  helpfulScore?: number;
  status?: ExperienceStatus;
}

export interface DistillExperienceInput {
  tenantId?: string;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
  repoPattern?: string;
  dialect?: string;
  taskTitle: string;
  taskTarget?: string;
  summary: string;
  changedFiles?: string[];
  gateCommand?: string;
  gatePassed?: boolean;
  commitSha?: string;
  reworkCount?: number;
  previousFailureSummary?: string;
  memoryRuleExtracted?: string;
  tags?: string[];
}

export interface ExperienceSearchQuery {
  tenantId?: string;
  query: string;
  repo?: string;
  dialect?: string;
  tags?: string[];
  status?: ExperienceStatus;
  reworkOnly?: boolean;
  topK?: number;
  minScore?: number;
  recordHit?: boolean;
}

export interface ExperienceSearchHit {
  entry: ExperienceEntry;
  score: number;
  matchReasons: string[];
}

/**
 * Ephemeral anti-pitfall experience descriptor attached to `DispatchExecuteParams.mountedExperiences`.
 * Materialized under `<worktreePath>/.aifc-runtime/EXPERIENCE.md` (`AIFC_EXPERIENCE_PATH`)
 * and destroyed automatically upon worktree cleanup.
 */
export interface MountedExperienceItem {
  id: string;
  title: string;
  rootCause: string;
  solution: string;
  pitfalls: string[];
  tags: string[];
  score?: number;
}

/**
 * Real-world engineering evaluation case synthesized from a high-value `ExperienceEntry`
 * for interactive drills in the Assistant Training Ground.
 */
export interface TrainingExperienceCase {
  caseId: string;
  experienceId: string;
  title: string;
  scenarioPrompt: string;
  expectedPitfallsToAvoid: string[];
  referenceSolution: string;
  dialect: string;
  reworkRecovered: boolean;
}

// ============================================================================
// REST Filter & Response Payloads (`/api/experiences/*` & Training Ground)
// ============================================================================

export interface ListExperiencesFilter {
  tenantId?: string;
  repo?: string;
  dialect?: string;
  tag?: string;
  status?: ExperienceStatus;
  reworkOnly?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface ListExperiencesResponse {
  ok: true;
  items: ExperienceEntry[];
  total: number;
}

export interface SearchExperiencesResponse {
  ok: true;
  query: string;
  hits: ExperienceSearchHit[];
}

export interface DistillExperienceResponse {
  ok: true;
  entry: ExperienceEntry;
  deduplicated?: boolean;
}

export interface ExperienceHitFeedbackInput {
  helpful?: boolean;
  deltaScore?: number;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
}

export interface ListTrainingExperienceCasesResponse {
  ok: true;
  assistantId: string;
  cases: TrainingExperienceCase[];
}

// ============================================================================
// Helpers & Runtime Type Guards
// ============================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function isExperienceStatus(value: unknown): value is ExperienceStatus {
  return (
    typeof value === "string" &&
    (EXPERIENCE_STATUSES as readonly string[]).includes(value)
  );
}

export function isMountedExperienceItem(
  value: unknown,
): value is MountedExperienceItem {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.rootCause === "string" &&
    typeof value.solution === "string" &&
    Array.isArray(value.pitfalls) &&
    value.pitfalls.every((item) => typeof item === "string") &&
    Array.isArray(value.tags) &&
    value.tags.every((item) => typeof item === "string") &&
    (value.score === undefined || typeof value.score === "number")
  );
}

export function toMountedExperienceItem(
  entry: ExperienceEntry,
  score?: number,
): MountedExperienceItem {
  return {
    id: entry.id,
    title: entry.title,
    rootCause: entry.rootCause,
    solution: entry.solution,
    pitfalls: [...entry.pitfalls],
    tags: [...entry.tags],
    ...(score !== undefined ? { score } : {}),
  };
}
