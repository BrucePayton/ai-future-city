import type {
  OrchestrationTask,
  WorktreeIsolationMode,
} from "@aifc/protocol";
import { ProjectError } from "../db/project-space-store.js";
import {
  WHITELISTED_DISPATCH_FAILURE_REASONS,
  WHITELISTED_NODE_PREEMPT_REASONS,
  sanitizeFailureReason,
  sanitizePreemptReason,
  type PersistedWorkerDispatch,
  type WhitelistedDispatchFailureReason,
  type WhitelistedNodePreemptReason,
} from "../db/orchestration-store.js";

export class TeamError extends ProjectError {
  constructor(
    status: number,
    readonly code: string,
    message: string,
  ) {
    super(status, message);
  }
}

// ============================================================================
// 1. Whitelisted Failure & Preemption Reason Sanitizers
// ============================================================================

export {
  WHITELISTED_DISPATCH_FAILURE_REASONS,
  WHITELISTED_NODE_PREEMPT_REASONS,
  sanitizeFailureReason as sanitizeDispatchFailureReason,
  sanitizePreemptReason as sanitizeNodePreemptReason,
  type WhitelistedDispatchFailureReason,
  type WhitelistedNodePreemptReason,
};

// ============================================================================
// 2. Strict DAG Validation (`400 INVALID_DEPENDENCY_GRAPH`)
// ============================================================================

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertAcyclicGraph(
  nodes: readonly string[],
  depsByNode: ReadonlyMap<string, readonly string[]>,
): void {
  // 0 = unvisited, 1 = visiting (on active stack), 2 = visited (verified acyclic)
  const color = new Map<string, 0 | 1 | 2>();
  const stackNodes: string[] = [];
  const stackEdgeIdx: number[] = [];

  for (const startNode of nodes) {
    if ((color.get(startNode) ?? 0) !== 0) continue;

    color.set(startNode, 1);
    stackNodes.push(startNode);
    stackEdgeIdx.push(0);

    while (stackNodes.length > 0) {
      const top = stackNodes.length - 1;
      const current = stackNodes[top]!;
      const deps = depsByNode.get(current) ?? [];
      const edgeIdx = stackEdgeIdx[top]!;

      if (edgeIdx >= deps.length) {
        color.set(current, 2);
        stackNodes.pop();
        stackEdgeIdx.pop();
        continue;
      }

      stackEdgeIdx[top] = edgeIdx + 1;
      const dep = deps[edgeIdx]!;
      const state = color.get(dep) ?? 0;
      if (state === 1) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Dependency cycle detected involving "${dep}"`,
        );
      }
      if (state === 0 && depsByNode.has(dep)) {
        color.set(dep, 1);
        stackNodes.push(dep);
        stackEdgeIdx.push(0);
      }
    }
  }
}

export interface ValidatedCreateRunDag {
  keys: string[];
  depKeysByIndex: string[][];
}

/**
 * Validates `createRun` raw tasks prior to any side effect.
 * Rejects malformed task entries, duplicate keys (including implicit string-index collisions),
 * unknown `dependsOnKeys`, self-dependencies, and directed cycles with `400 INVALID_DEPENDENCY_GRAPH`.
 */
export function validateCreateRunTaskDag(
  rawTasks: unknown,
): ValidatedCreateRunDag {
  if (!Array.isArray(rawTasks)) {
    throw new TeamError(
      400,
      "INVALID_DEPENDENCY_GRAPH",
      "Tasks payload must be an array",
    );
  }

  const keys: string[] = [];
  const keySet = new Set<string>();

  for (let idx = 0; idx < rawTasks.length; idx++) {
    const entry = rawTasks[idx];
    if (!isPlainRecord(entry)) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Task at index ${idx} must be an object`,
      );
    }
    if (typeof entry.title !== "string" || !entry.title.trim()) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Task at index ${idx} is missing a valid title`,
      );
    }

    let effectiveKey: string;
    if (entry.key !== undefined) {
      if (typeof entry.key !== "string" || !entry.key.trim()) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Task at index ${idx} has an invalid key`,
        );
      }
      effectiveKey = entry.key.trim();
    } else {
      effectiveKey = String(idx);
    }

    if (keySet.has(effectiveKey)) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Duplicate task key "${effectiveKey}" in dependency graph`,
      );
    }

    if (entry.dependsOnKeys !== undefined) {
      if (!Array.isArray(entry.dependsOnKeys)) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Task "${effectiveKey}" dependsOnKeys must be an array`,
        );
      }
      for (const dep of entry.dependsOnKeys) {
        if (typeof dep !== "string" || !dep.trim()) {
          throw new TeamError(
            400,
            "INVALID_DEPENDENCY_GRAPH",
            `Task "${effectiveKey}" contains an invalid dependency key`,
          );
        }
      }
    }

    if (entry.spec !== undefined && !isPlainRecord(entry.spec)) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Task "${effectiveKey}" spec must be an object`,
      );
    }

    keySet.add(effectiveKey);
    keys.push(effectiveKey);
  }

  const depKeysByIndex: string[][] = [];
  const depsByNode = new Map<string, string[]>();

  for (let idx = 0; idx < rawTasks.length; idx++) {
    const entry = rawTasks[idx] as Record<string, unknown>;
    const key = keys[idx]!;
    const rawDeps = (entry.dependsOnKeys as string[] | undefined) ?? [];
    const dedupDeps: string[] = [];
    const seen = new Set<string>();

    for (const rawDep of rawDeps) {
      const depKey = rawDep.trim();
      if (depKey === key) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Task "${key}" cannot depend on itself`,
        );
      }
      if (!keySet.has(depKey)) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Task "${key}" depends on unknown task key "${depKey}"`,
        );
      }
      if (!seen.has(depKey)) {
        seen.add(depKey);
        dedupDeps.push(depKey);
      }
    }

    depKeysByIndex.push(dedupDeps);
    depsByNode.set(key, dedupDeps);
  }

  assertAcyclicGraph(keys, depsByNode);
  return { keys, depKeysByIndex };
}

/**
 * Validates `planRun` generated tasks before mutating existing run tasks.
 */
export function validatePlannedTaskDag(
  plannedTasks: unknown,
  options: {
    runId: string;
    allowedExistingTaskIds: ReadonlySet<string>;
    forbiddenTaskIds: ReadonlySet<string>;
  },
): void {
  if (!Array.isArray(plannedTasks) || plannedTasks.length === 0) {
    throw new TeamError(
      400,
      "INVALID_DEPENDENCY_GRAPH",
      "Planned tasks must be a non-empty array",
    );
  }

  const plannedIds: string[] = [];
  const plannedIdSet = new Set<string>();

  for (let idx = 0; idx < plannedTasks.length; idx++) {
    const item = plannedTasks[idx];
    if (!isPlainRecord(item)) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Planned task at index ${idx} must be an object`,
      );
    }
    if (typeof item.taskId !== "string" || !item.taskId.trim()) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Planned task at index ${idx} is missing a valid taskId`,
      );
    }
    if (typeof item.title !== "string" || !item.title.trim()) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Planned task "${item.taskId}" is missing a valid title`,
      );
    }
    if (item.runId !== undefined && item.runId !== options.runId) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Planned task "${item.taskId}" has mismatched runId`,
      );
    }
    const taskId = item.taskId.trim();
    if (plannedIdSet.has(taskId) || options.forbiddenTaskIds.has(taskId)) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Duplicate or conflicting planned taskId "${taskId}"`,
      );
    }
    if (
      !Array.isArray(item.dependsOn) ||
      item.dependsOn.some((d) => typeof d !== "string" || !d.trim())
    ) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Planned task "${taskId}" has invalid dependsOn array`,
      );
    }
    if (!isPlainRecord(item.spec)) {
      throw new TeamError(
        400,
        "INVALID_DEPENDENCY_GRAPH",
        `Planned task "${taskId}" is missing a valid spec`,
      );
    }
    plannedIdSet.add(taskId);
    plannedIds.push(taskId);
  }

  const depsByNode = new Map<string, string[]>();
  for (const raw of plannedTasks as Array<Record<string, unknown>>) {
    const taskId = (raw.taskId as string).trim();
    const rawDeps = raw.dependsOn as string[];
    const cleanDeps: string[] = [];
    const seen = new Set<string>();
    for (const d of rawDeps) {
      const dep = d.trim();
      if (dep === taskId) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Planned task "${taskId}" cannot depend on itself`,
        );
      }
      if (!plannedIdSet.has(dep) && !options.allowedExistingTaskIds.has(dep)) {
        throw new TeamError(
          400,
          "INVALID_DEPENDENCY_GRAPH",
          `Planned task "${taskId}" depends on unknown task "${dep}"`,
        );
      }
      if (!seen.has(dep)) {
        seen.add(dep);
        cleanDeps.push(dep);
      }
    }
    raw.dependsOn = cleanDeps;
    depsByNode.set(taskId, cleanDeps);
  }

  assertAcyclicGraph(plannedIds, depsByNode);
}

// ============================================================================
// 3. Worktree Promotion & Physical Isolation Conflict Guards
// ============================================================================

export function resolveEffectiveWorktreeMode(
  requestedMode: WorktreeIsolationMode,
  options: {
    isNegotiatedHarnessNode: boolean;
    hasProject: boolean;
    wantsPublish: boolean;
  },
): WorktreeIsolationMode {
  if (
    requestedMode === "current" &&
    (options.isNegotiatedHarnessNode ||
      options.hasProject ||
      options.wantsPublish)
  ) {
    return "new-child";
  }
  return requestedMode;
}

export function normalizeCanonicalPath(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed || "/";
}

export function isDispatchHoldingWorktree(d: PersistedWorkerDispatch): boolean {
  if (d.worktreeLease.status !== "active") return false;
  return (
    d.status === "working" ||
    d.status === "waiting_reply" ||
    d.status === "lost" ||
    d.liveness === "unverifiable"
  );
}

/**
 * Checks pre-provision conflicts for `"current"` worktree mode on the same node & repoRoot.
 */
export function hasPreProvisionCurrentWorktreeConflict(params: {
  dispatches: Iterable<PersistedWorkerDispatch>;
  nodeId: string;
  repoRoot: string;
  mode: WorktreeIsolationMode;
}): boolean {
  if (params.mode !== "current") return false;
  const targetRepo = normalizeCanonicalPath(params.repoRoot);
  for (const d of params.dispatches) {
    if (d.nodeId !== params.nodeId || !isDispatchHoldingWorktree(d)) continue;
    if (
      d.worktreeLease.mode === "current" &&
      normalizeCanonicalPath(d.repoRoot) === targetRepo
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks post-provision physical `worktreePath` and `branchName` collisions on the target node.
 * - Negotiated Harness v1 hosts strictly reject ANY shared physical `worktreePath` or active `branchName`.
 * - Legacy v1 hosts reject shared `"current"` worktrees or identical active `branchName`s while remaining
 *   compatible with legacy R2 mocks that return a fixed placeholder path for distinct isolated child branches.
 */
export function findProvisionedWorktreeConflict(params: {
  dispatches: Iterable<PersistedWorkerDispatch>;
  currentDispatchId: string;
  nodeId: string;
  repoRoot: string;
  mode: WorktreeIsolationMode;
  worktreePath: string;
  branchName: string;
  isNegotiatedHarnessNode: boolean;
}): PersistedWorkerDispatch | undefined {
  const normPath = normalizeCanonicalPath(params.worktreePath);
  const normBranch = params.branchName.trim();
  const normRepo = normalizeCanonicalPath(params.repoRoot);

  for (const d of params.dispatches) {
    if (d.dispatchId === params.currentDispatchId) continue;
    if (d.nodeId !== params.nodeId || !isDispatchHoldingWorktree(d)) continue;

    const otherPath = normalizeCanonicalPath(d.worktreeLease.worktreePath);
    const otherBranch = d.worktreeLease.branchName.trim();
    const otherRepo = normalizeCanonicalPath(d.repoRoot);

    // Never allow two active isolated leases on the same node & repo to mutate the same branch
    if (
      normBranch &&
      otherBranch === normBranch &&
      (!normRepo || !otherRepo || normRepo === otherRepo)
    ) {
      return d;
    }

    if (normPath && otherPath === normPath) {
      if (params.isNegotiatedHarnessNode) {
        return d;
      }
      if (
        params.mode === "current" ||
        d.worktreeLease.mode === "current" ||
        otherBranch === normBranch
      ) {
        return d;
      }
    }
  }
  return undefined;
}

/**
 * Prevents `worktree.cleanup` from deleting a physical directory or branch currently held by another live dispatch.
 */
export function isWorktreeSharedWithAnotherActiveDispatch(
  dispatches: Iterable<PersistedWorkerDispatch>,
  target: PersistedWorkerDispatch,
): boolean {
  if (!target.nodeId) return false;
  const normPath = normalizeCanonicalPath(target.worktreeLease.worktreePath);
  const normBranch = target.worktreeLease.branchName.trim();
  for (const d of dispatches) {
    if (d.dispatchId === target.dispatchId) continue;
    if (d.nodeId !== target.nodeId || !isDispatchHoldingWorktree(d)) continue;
    if (
      (normPath &&
        normalizeCanonicalPath(d.worktreeLease.worktreePath) === normPath) ||
      (normBranch && d.worktreeLease.branchName.trim() === normBranch)
    ) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// 4. Strongly-Typed Cross-Host Upstream Receipts Prompt Block
// ============================================================================

const STRICT_HEX_SHA_RE = /^[0-9a-f]{4,64}$/i;
const SAFE_TASK_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_UPSTREAM_RECEIPTS = 12;
const MAX_UPSTREAM_BLOCK_CHARS = 3_600;

export interface UpstreamTaskReceiptRecord {
  taskId: string;
  gatePassed: boolean;
  commitSha: string | null;
  merged: boolean;
  mergeCommitSha: string | null;
  changedFileCount: number;
  published: boolean;
  localVisibilityGuaranteed: boolean;
}

export interface UpstreamReceiptsPromptPayload {
  schemaVersion: 1;
  visibilityRule: "unmerged_or_cross_host_commits_not_guaranteed_locally_visible";
  totalDirectUpstreams: number;
  truncated: boolean;
  receipts: UpstreamTaskReceiptRecord[];
}

function sanitizeHexSha(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return STRICT_HEX_SHA_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function sanitizeTaskId(raw: string): string {
  const trimmed = raw.trim();
  if (SAFE_TASK_ID_RE.test(trimmed)) return trimmed;
  return trimmed.replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 128) || "task";
}

/**
 * Formats `[Upstream receipts]` with a strictly typed, prompt-injection-proof JSON payload
 * containing only settled direct upstream tasks from the same Run.
 * Returns `undefined` when the task has no settled direct upstreams.
 */
export function buildUpstreamReceiptsPromptSection(params: {
  runId: string;
  task: OrchestrationTask;
  tasksById: ReadonlyMap<string, OrchestrationTask>;
  dispatches: Iterable<PersistedWorkerDispatch>;
  targetNodeId?: string;
  targetRepoRoot?: string;
  isEphemeralMirror?: boolean;
}): string | undefined {
  if (!params.task.dependsOn || params.task.dependsOn.length === 0) {
    return undefined;
  }

  const settledDispatchByTask = new Map<string, PersistedWorkerDispatch>();
  for (const d of params.dispatches) {
    if (d.runId === params.runId && d.status === "closed") {
      settledDispatchByTask.set(d.taskId, d);
    }
  }

  const targetRepoNorm = normalizeCanonicalPath(params.targetRepoRoot);
  const allRecords: UpstreamTaskReceiptRecord[] = [];
  const seenDepIds = new Set<string>();

  for (const depId of params.task.dependsOn) {
    if (seenDepIds.has(depId)) continue;
    seenDepIds.add(depId);

    const upstream = params.tasksById.get(depId);
    if (
      !upstream ||
      upstream.runId !== params.runId ||
      upstream.status !== "settled"
    ) {
      continue;
    }

    const receipt = upstream.receipt;
    const gatePassed = Boolean(receipt?.gatePassed === true);
    const commitSha = gatePassed ? sanitizeHexSha(receipt?.commitSha) : null;
    const merged = Boolean(gatePassed && receipt?.merged === true);
    const mergeCommitSha = merged
      ? sanitizeHexSha(receipt?.mergeCommitSha ?? receipt?.commitSha)
      : null;
    const changedFileCount = gatePassed
      ? Math.max(0, Math.floor(receipt?.changedFiles?.length ?? 0))
      : 0;
    const published = Boolean(
      gatePassed &&
        typeof receipt?.publishedBranch === "string" &&
        receipt.publishedBranch.trim().length > 0,
    );

    const upstreamDispatch =
      (upstream.activeDispatchId
        ? [...params.dispatches].find(
            (d) => d.dispatchId === upstream.activeDispatchId,
          )
        : undefined) ?? settledDispatchByTask.get(upstream.taskId);

    const sameNode = Boolean(
      params.targetNodeId &&
        upstreamDispatch?.nodeId &&
        upstreamDispatch.nodeId === params.targetNodeId,
    );
    const sameRepo = Boolean(
      !params.isEphemeralMirror &&
        targetRepoNorm &&
        upstreamDispatch?.repoRoot &&
        normalizeCanonicalPath(upstreamDispatch.repoRoot) === targetRepoNorm,
    );

    // Unmerged commits or commits produced on a different host/mirror are NEVER guaranteed locally visible.
    const localVisibilityGuaranteed = Boolean(
      gatePassed &&
        merged &&
        (mergeCommitSha !== null || commitSha !== null) &&
        sameNode &&
        sameRepo,
    );

    allRecords.push({
      taskId: sanitizeTaskId(upstream.taskId),
      gatePassed,
      commitSha,
      merged,
      mergeCommitSha,
      changedFileCount,
      published,
      localVisibilityGuaranteed,
    });
  }

  if (allRecords.length === 0) {
    return undefined;
  }

  const bounded: UpstreamTaskReceiptRecord[] = [];
  let truncated = false;

  for (const rec of allRecords) {
    if (bounded.length >= MAX_UPSTREAM_RECEIPTS) {
      truncated = true;
      break;
    }
    const candidatePayload: UpstreamReceiptsPromptPayload = {
      schemaVersion: 1,
      visibilityRule:
        "unmerged_or_cross_host_commits_not_guaranteed_locally_visible",
      totalDirectUpstreams: allRecords.length,
      truncated: bounded.length + 1 < allRecords.length,
      receipts: [...bounded, rec],
    };
    const serialized = JSON.stringify(candidatePayload);
    if (
      bounded.length > 0 &&
      serialized.length + "[Upstream receipts]\n".length >
        MAX_UPSTREAM_BLOCK_CHARS
    ) {
      truncated = true;
      break;
    }
    bounded.push(rec);
  }

  const finalPayload: UpstreamReceiptsPromptPayload = {
    schemaVersion: 1,
    visibilityRule:
      "unmerged_or_cross_host_commits_not_guaranteed_locally_visible",
    totalDirectUpstreams: allRecords.length,
    truncated,
    receipts: bounded,
  };

  return `[Upstream receipts]\n${JSON.stringify(finalPayload)}`;
}
