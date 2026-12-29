/**
 * AIFutureCity Idle-Aware Multi-Node Task Scheduler (`scheduler.ts`)
 *
 * Matches `ready` orchestration tasks onto connected execution nodes strictly prioritizing:
 * 1. `availability === "idle_ready"` (only `priority === "urgent"` may fall back to `"user_active_busy"`)
 * 2. Capability `dialect` match & `repoRoot` whitelist match & free slot capacity (`activeSlots < maxSlots`)
 * 3. Highest remaining free-slot ratio `(maxSlots - activeSlots) / maxSlots`
 * 4. Lowest workstation CPU load (`100 - cpuLoad1m * 10`)
 * 5. Longest HID keyboard/mouse idle duration (`hidIdleSec`)
 */

import type {
  AgentDialectId,
  ExpertBot,
  DispatchPriority,
  NodeAvailability,
  NodeSummary,
  OrchestrationTask,
  WorktreeIsolationMode,
} from "@aifc/protocol";

import type { PlacementProject, NodeGrant } from "../db/project-space-store.js";
import type { PersistedWorkerDispatch } from "../db/orchestration-store.js";
import type { NodeBridgeRegistry } from "../server/node-bridge-ws.js";

export interface SchedulableTaskDescriptor {
  taskId: string;
  runId?: string;
  preferredDialect: AgentDialectId;
  priority?: DispatchPriority;
  worktreeMode?: WorktreeIsolationMode;
  repoRoot?: string;
}

export interface PickBestNodeOptions {
  bot?: Pick<ExpertBot, "primaryNodeId" | "backupNodeIds" | "paused">;
  project?: PlacementProject;
  grantFor?: (nodeId: string) => NodeGrant | undefined;
  /** Target repository path or name; overrides `task.repoRoot` if provided. */
  repoRoot?: string;
  /** Node IDs excluded for this placement attempt (e.g. a node that just preempted the task). */
  excludeNodeIds?: string[];
}

export function repoRootMatchesNode(
  repoRoot: string | undefined,
  nodeRepoRoots: readonly string[],
): boolean {
  const trimmedTarget = repoRoot?.trim().replace(/\/+$/, "");
  if (!trimmedTarget) {
    return true;
  }
  if (nodeRepoRoots.length === 0) {
    return false;
  }

  if (trimmedTarget.startsWith("/")) {
    return nodeRepoRoots.some((raw) => {
      const root = raw.trim().replace(/\/+$/, "");
      return (
        Boolean(root) &&
        (trimmedTarget === root || trimmedTarget.startsWith(`${root}/`))
      );
    });
  }

  return nodeRepoRoots.some((raw) => {
    const root = raw.trim().replace(/\/+$/, "");
    return root === trimmedTarget || root.endsWith(`/${trimmedTarget}`);
  });
}

export function resolveEffectiveAvailability(node: NodeSummary): NodeAvailability {
  if (node.connected === false || node.status === "offline") {
    return "offline";
  }
  if (node.status === "draining") {
    return "draining";
  }
  const maxSlots = Math.max(1, node.maxSlots);
  if (node.activeSlots >= maxSlots) {
    return "slot_full";
  }
  if (node.availability) {
    return node.availability;
  }
  if (node.telemetry) {
    if (!node.telemetry.inAllowedWindow) return "outside_window";
    if (node.telemetry.userActive) return "user_active_busy";
  }
  return "idle_ready";
}

export function isNodeEligibleForTask(
  task: OrchestrationTask | SchedulableTaskDescriptor,
  node: NodeSummary,
  options?: PickBestNodeOptions,
): boolean {
  if (
    node.connected === false ||
    node.status === "offline" ||
    node.status === "draining"
  ) {
    return false;
  }

  if (options?.excludeNodeIds?.includes(node.nodeId)) {
    return false;
  }

  const maxSlots = Math.max(1, node.maxSlots);
  if (node.activeSlots >= maxSlots) {
    return false;
  }

  const availability = resolveEffectiveAvailability(node);
  const priority: DispatchPriority = task.priority ?? "normal";
  if (priority === "urgent") {
    if (availability !== "idle_ready" && availability !== "user_active_busy") {
      return false;
    }
  } else if (availability !== "idle_ready") {
    return false;
  }

  if (
    task.worktreeMode &&
    task.worktreeMode !== "current" &&
    node.capabilities.supportsWorktree === false
  ) {
    return false;
  }

  const targetRepo =
    options?.repoRoot ??
    ("repoRoot" in task && typeof task.repoRoot === "string"
      ? task.repoRoot
      : undefined);
  const project = options?.project;
  if (node.credentialRevoked) return false;
  if (project) {
    const grant = options?.grantFor?.(node.nodeId);
    if (
      !node.capabilities.supportsWorktree ||
      project.status !== "active" ||
      node.tenantId !== project.tenantId ||
      (grant && grant.tenantId !== project.tenantId) ||
      (grant?.allowedProjectIds &&
        !grant.allowedProjectIds.includes(project.projectId)) ||
      (project.accessPolicy === "allowlist" &&
        !project.allowedNodeIds.includes(node.nodeId)) ||
      (project.accessPolicy === "team_only" &&
        (!project.teamId || grant?.teamId !== project.teamId))
    )
      return false;
    if (
      !repoRootMatchesNode(targetRepo || project.slug, node.repoRoots) &&
      !(project.repoUrl && node.capabilities.supportsEphemeralMirror === true)
    )
      return false;
  } else if (targetRepo && !repoRootMatchesNode(targetRepo, node.repoRoots)) {
    return false;
  }

  if (!node.capabilities.dialects.includes(task.preferredDialect)) {
    return false;
  }

  return true;
}

/**
 * Computes a composite placement score reflecting:
 * `idle_ready` weight > remaining slot ratio > `100 - cpuLoad1m * 10` > `hidIdleSec`.
 */
export function scoreNodeForTask(
  _task: OrchestrationTask | SchedulableTaskDescriptor,
  node: NodeSummary,
): number {
  const availability = resolveEffectiveAvailability(node);
  const idleReadyWeight = availability === "idle_ready" ? 1_000_000 : 0;

  const maxSlots = Math.max(1, node.maxSlots);
  const freeSlots = Math.max(0, maxSlots - node.activeSlots);
  const freeSlotRatio = freeSlots / maxSlots;

  const cpuLoad1m = node.telemetry?.cpuLoad1m ?? 0;
  const cpuHealth = Math.max(-100, Math.min(100, 100 - cpuLoad1m * 10));

  const hidIdleSec = Math.max(0, node.telemetry?.hidIdleSec ?? 0);

  return (
    idleReadyWeight +
    freeSlotRatio * 10_000 +
    cpuHealth * 10 +
    Math.min(9.999, hidIdleSec / 100_000)
  );
}

function compareCandidateNodes(a: NodeSummary, b: NodeSummary): number {
  const aIdle = resolveEffectiveAvailability(a) === "idle_ready" ? 1 : 0;
  const bIdle = resolveEffectiveAvailability(b) === "idle_ready" ? 1 : 0;
  if (aIdle !== bIdle) {
    return bIdle - aIdle;
  }

  const aMax = Math.max(1, a.maxSlots);
  const bMax = Math.max(1, b.maxSlots);
  const aFree = Math.max(0, aMax - a.activeSlots);
  const bFree = Math.max(0, bMax - b.activeSlots);
  const aRatio = aFree / aMax;
  const bRatio = bFree / bMax;
  if (Math.abs(bRatio - aRatio) > 1e-9) {
    return bRatio - aRatio;
  }

  const aCpuScore = 100 - (a.telemetry?.cpuLoad1m ?? 0) * 10;
  const bCpuScore = 100 - (b.telemetry?.cpuLoad1m ?? 0) * 10;
  if (Math.abs(bCpuScore - aCpuScore) > 1e-9) {
    return bCpuScore - aCpuScore;
  }

  const aHid = a.telemetry?.hidIdleSec ?? 0;
  const bHid = b.telemetry?.hidIdleSec ?? 0;
  if (Math.abs(bHid - aHid) > 1e-9) {
    return bHid - aHid;
  }

  if (aFree !== bFree) {
    return bFree - aFree;
  }

  return a.nodeId.localeCompare(b.nodeId);
}

/**
 * Selects the highest-scoring eligible execution node for `task`, or `undefined`
 * when no online node satisfies availability, slot capacity, `repoRoot`, and `dialect`.
 */
export function pickBestNode(
  task: OrchestrationTask | SchedulableTaskDescriptor,
  nodes: readonly NodeSummary[],
  options?: PickBestNodeOptions,
): NodeSummary | undefined {
  const eligible = nodes.filter((node) =>
    isNodeEligibleForTask(task, node, options),
  );
  if (eligible.length === 0) {
    return undefined;
  }
  if (options?.bot) {
    if (options.bot.paused) return;
    for (const id of [
      options.bot.primaryNodeId,
      ...options.bot.backupNodeIds,
    ]) {
      const preferred = eligible.find((n) => n.nodeId === id);
      if (preferred) return preferred;
    }
  }
  eligible.sort(compareCandidateNodes);
  return eligible[0];
}

// ============================================================================
// Event & Timer Driven Scheduler Runtime
// ============================================================================

export interface SchedulableReadyTaskItem {
  projectId?: string;
  runId: string;
  tenantId?: string;
  repoRoot?: string;
  task: OrchestrationTask;
}

export interface SchedulerTickOptions {
  runId?: string;
  trigger?:
    | "manual"
    | "timer"
    | "node_ready"
    | "run_created"
    | "run_planned"
    | "dag_unlocked"
    | "preempted";
  /** When true (e.g. explicit `POST /api/orchestration/scheduler/tick`), matches ready tasks unless `autoSchedule === false`. */
  includeManualReady?: boolean;
  excludeNodeIds?: string[];
}

export interface SchedulerMatchRecord {
  runId: string;
  taskId: string;
  dispatchId: string;
  nodeId: string;
  score: number;
}

export interface SchedulerTickResult {
  ok: true;
  trigger: string;
  evaluatedTasks: number;
  onlineNodes: number;
  matched: SchedulerMatchRecord[];
}

export interface SchedulerRuntimeHost {
  loadBot?(item: SchedulableReadyTaskItem): Promise<ExpertBot | undefined>;
  loadProject?(
    item: SchedulableReadyTaskItem,
  ): Promise<PlacementProject | undefined>;
  listSchedulableReadyTasks(
    options?: SchedulerTickOptions,
  ): SchedulableReadyTaskItem[];
  dispatchScheduledTask(params: {
    runId: string;
    taskId: string;
    nodeId: string;
    excludeNodeIds?: string[];
  }): Promise<PersistedWorkerDispatch>;
}

const PRIORITY_RANK: Record<DispatchPriority, number> = {
  urgent: 3,
  normal: 2,
  idle: 1,
};

export class IdleAwareScheduler {
  private readonly host: SchedulerRuntimeHost;
  private nodeBridge?: NodeBridgeRegistry;
  private readonly intervalMs: number;
  private readonly maxRequeueAttempts: number;
  private readonly autoTickOnNodeReady: boolean;

  private timer: NodeJS.Timeout | null = null;
  private unbindAvailability?: () => void;
  private activeTick: Promise<SchedulerTickResult> | null = null;

  constructor(params: {
    host: SchedulerRuntimeHost;
    nodeBridge?: NodeBridgeRegistry;
    intervalMs?: number;
    maxRequeueAttempts?: number;
    autoStart?: boolean;
    autoTickOnNodeReady?: boolean;
  }) {
    this.host = params.host;
    this.intervalMs = Math.max(500, params.intervalMs ?? 5_000);
    this.maxRequeueAttempts = params.maxRequeueAttempts ?? 5;
    this.autoTickOnNodeReady = params.autoTickOnNodeReady !== false;

    if (params.nodeBridge) {
      this.attachNodeBridge(params.nodeBridge);
    }
    if (params.autoStart) {
      this.start();
    }
  }

  attachNodeBridge(nodeBridge: NodeBridgeRegistry): void {
    this.unbindAvailability?.();
    this.nodeBridge = nodeBridge;
    if (this.autoTickOnNodeReady) {
      this.unbindAvailability = nodeBridge.onNodeAvailabilityChanged(() => {
        void this.tick({ trigger: "node_ready" });
      });
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick({ trigger: "timer" });
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.stop();
    this.unbindAvailability?.();
    this.unbindAvailability = undefined;
  }

  async tick(options?: SchedulerTickOptions): Promise<SchedulerTickResult> {
    if (this.activeTick) {
      await this.activeTick.catch(() => undefined);
    }
    const current = this.runSingleTick(options);
    this.activeTick = current;
    try {
      return await current;
    } finally {
      if (this.activeTick === current) {
        this.activeTick = null;
      }
    }
  }

  private async runSingleTick(
    options?: SchedulerTickOptions,
  ): Promise<SchedulerTickResult> {
    const trigger = options?.trigger ?? "manual";
    if (!this.nodeBridge) {
      return {
        ok: true,
        trigger,
        evaluatedTasks: 0,
        onlineNodes: 0,
        matched: [],
      };
    }

    const candidates = this.host
      .listSchedulableReadyTasks(options)
      .filter(
        (item) => (item.task.requeueCount ?? 0) <= this.maxRequeueAttempts,
      )
      .sort((a, b) => {
        const pA = PRIORITY_RANK[a.task.priority ?? "normal"];
        const pB = PRIORITY_RANK[b.task.priority ?? "normal"];
        if (pA !== pB) return pB - pA;
        return a.task.createdAt - b.task.createdAt;
      });

    const matched: SchedulerMatchRecord[] = [];
    for (const item of candidates) {
      const project = item.projectId
        ? await this.host.loadProject?.(item).catch(() => undefined)
        : undefined;
      if (item.projectId && !project) continue;
      const onlineNodes = this.nodeBridge.listOnlineNodes({
        tenantId: item.tenantId,
      });
      const bot = await this.host.loadBot?.(item).catch(() => undefined);
      if ((item.task.assignedBotId || item.task.assignedBotAddress) && !bot)
        continue;
      const best = pickBestNode(
        bot ? { ...item.task, preferredDialect: bot.dialect } : item.task,
        onlineNodes,
        {
          bot,
          project,
          grantFor: (id) => this.nodeBridge?.getGrant(id),
          repoRoot: item.repoRoot,
          excludeNodeIds: options?.excludeNodeIds,
        },
      );
      if (!best) {
        continue;
      }

      const score = scoreNodeForTask(item.task, best);
      try {
        const dispatch = await this.host.dispatchScheduledTask({
          runId: item.runId,
          taskId: item.task.taskId,
          nodeId: best.nodeId,
          excludeNodeIds: options?.excludeNodeIds,
        });
        matched.push({
          runId: item.runId,
          taskId: item.task.taskId,
          dispatchId: dispatch.dispatchId,
          nodeId: dispatch.nodeId ?? best.nodeId,
          score,
        });
      } catch (err) {
        console.warn(
          `[gateway:scheduler] Failed to dispatch task ${item.task.taskId} to ${best.nodeId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    return {
      ok: true,
      trigger,
      evaluatedTasks: candidates.length,
      onlineNodes: this.nodeBridge.size,
      matched,
    };
  }
}
