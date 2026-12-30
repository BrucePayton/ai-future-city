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

import {
  MAX_NODE_SLOTS,
  mapDialectToProviderAppType,
  type AgentDialectId,
  type DispatchPriority,
  type ExpertBot,
  type NodeAvailability,
  type NodeSummary,
  type OrchestrationTask,
  type ProviderAppType,
  type WorktreeIsolationMode,
} from "@aifc/protocol";

import type { PersistedWorkerDispatch } from "../db/orchestration-store.js";
import type { NodeGrant, PlacementProject } from "../db/project-space-store.js";
import { isSameTenant } from "../server/auth-middleware.js";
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
  tenantId?: string;
  bot?: Pick<ExpertBot, "primaryNodeId" | "backupNodeIds" | "paused">;
  project?: PlacementProject;
  grantFor?: (nodeId: string) => NodeGrant | undefined;
  /** Target repository path or name; overrides `task.repoRoot` if provided. */
  repoRoot?: string;
  /** Node IDs excluded for this placement attempt (e.g. a node that just preempted the task). */
  excludeNodeIds?: string[];
  /** Optional provider cost multiplier override resolver for cost-aware placement. */
  providerCostMultiplierForNode?: (
    node: NodeSummary,
    appType: ProviderAppType,
  ) => number | undefined;
}

function clampMaxSlots(raw: number): number {
  return Math.min(MAX_NODE_SLOTS, Math.max(1, Math.floor(raw || 1)));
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

export function resolveEffectiveAvailability(
  node: NodeSummary,
): NodeAvailability {
  if (node.connected === false || node.status === "offline") {
    return "offline";
  }
  if (node.status === "draining") {
    return "draining";
  }
  const maxSlots = clampMaxSlots(node.maxSlots);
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

  if (node.credentialRevoked) {
    return false;
  }

  if (options?.tenantId && !isSameTenant(node.tenantId, options.tenantId)) {
    return false;
  }

  if (options?.excludeNodeIds?.includes(node.nodeId)) {
    return false;
  }

  const maxSlots = clampMaxSlots(node.maxSlots);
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

  // Negotiated Harness v1 clients execute in isolated worktrees (promoting "current" -> "new-child")
  const effectiveMode: WorktreeIsolationMode | undefined =
    task.worktreeMode === "current" && node.capabilities.harnessVersion === 1
      ? "new-child"
      : task.worktreeMode;

  if (
    effectiveMode &&
    effectiveMode !== "current" &&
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
  const grant = options?.grantFor?.(node.nodeId);

  if (
    grant &&
    options?.tenantId &&
    !isSameTenant(grant.tenantId, options.tenantId)
  ) {
    return false;
  }

  if (project) {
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
    const isLegacyDefaultOpenClaw =
      node.hostType === "openclaw" &&
      node.repoRoots.length === 0 &&
      targetRepo === "ai-future-city";
    if (!isLegacyDefaultOpenClaw) {
      return false;
    }
  }

  if (!node.capabilities.dialects.includes(task.preferredDialect)) {
    return false;
  }

  return true;
}

function evaluateNodeProviderRouting(
  task: OrchestrationTask | SchedulableTaskDescriptor,
  node: NodeSummary,
  options?: PickBestNodeOptions,
): { healthTier: -1 | 0 | 1; costMultiplier: number } {
  const appType = mapDialectToProviderAppType(task.preferredDialect);
  const matching = (node.providerHealth ?? []).filter(
    (snap) => snap.appType === appType,
  );

  let healthTier: -1 | 0 | 1 = 0;
  if (matching.length > 0) {
    if (
      matching.some(
        (snap) => snap.circuitStatus === "closed" && !snap.budgetExceeded,
      )
    ) {
      healthTier = 1;
    } else if (
      matching.every(
        (snap) => snap.circuitStatus === "open" || Boolean(snap.budgetExceeded),
      )
    ) {
      healthTier = -1;
    }
  }

  const rawCost =
    options?.providerCostMultiplierForNode?.(node, appType) ??
    node.capabilities.ccSwitch?.activeByAppType?.[appType]?.costMultiplier ??
    1.0;
  const costMultiplier =
    Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 1.0;

  return { healthTier, costMultiplier };
}

/**
 * Computes a composite placement score reflecting:
 * `idle_ready` weight > provider circuit health & budget > remaining slot ratio > `costMultiplier` > `100 - cpuLoad1m * 10` > `hidIdleSec`.
 */
export function scoreNodeForTask(
  task: OrchestrationTask | SchedulableTaskDescriptor,
  node: NodeSummary,
  options?: PickBestNodeOptions,
): number {
  const availability = resolveEffectiveAvailability(node);
  const idleReadyWeight = availability === "idle_ready" ? 1_000_000 : 0;

  const { healthTier, costMultiplier } = evaluateNodeProviderRouting(
    task,
    node,
    options,
  );
  const providerHealthWeight =
    healthTier === 1 ? 50_000 : healthTier === -1 ? -200_000 : 0;
  const costBonus = Math.max(-500, Math.min(500, (1.0 - costMultiplier) * 500));

  const maxSlots = clampMaxSlots(node.maxSlots);
  const freeSlots = Math.max(0, maxSlots - node.activeSlots);
  const freeSlotRatio = freeSlots / maxSlots;

  const cpuLoad1m = node.telemetry?.cpuLoad1m ?? 0;
  const cpuHealth = Math.max(-100, Math.min(100, 100 - cpuLoad1m * 10));

  const hidIdleSec = Math.max(0, node.telemetry?.hidIdleSec ?? 0);

  return (
    idleReadyWeight +
    providerHealthWeight +
    freeSlotRatio * 10_000 +
    costBonus +
    cpuHealth * 10 +
    Math.min(9.999, hidIdleSec / 100_000)
  );
}

function compareCandidateNodes(
  task: OrchestrationTask | SchedulableTaskDescriptor,
  a: NodeSummary,
  b: NodeSummary,
  options?: PickBestNodeOptions,
): number {
  const aIdle = resolveEffectiveAvailability(a) === "idle_ready" ? 1 : 0;
  const bIdle = resolveEffectiveAvailability(b) === "idle_ready" ? 1 : 0;
  if (aIdle !== bIdle) {
    return bIdle - aIdle;
  }

  const aProv = evaluateNodeProviderRouting(task, a, options);
  const bProv = evaluateNodeProviderRouting(task, b, options);
  if (aProv.healthTier !== bProv.healthTier) {
    return bProv.healthTier - aProv.healthTier;
  }

  const aMax = clampMaxSlots(a.maxSlots);
  const bMax = clampMaxSlots(b.maxSlots);
  const aFree = Math.max(0, aMax - a.activeSlots);
  const bFree = Math.max(0, bMax - b.activeSlots);
  const aRatio = aFree / aMax;
  const bRatio = bFree / bMax;
  if (Math.abs(bRatio - aRatio) > 1e-9) {
    return bRatio - aRatio;
  }

  if (Math.abs(aProv.costMultiplier - bProv.costMultiplier) > 1e-9) {
    return aProv.costMultiplier - bProv.costMultiplier;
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
  eligible.sort((a, b) => compareCandidateNodes(task, a, b, options));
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
  private tickQueue: Promise<unknown> = Promise.resolve();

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

  /**
   * Strictly serializes all concurrent `tick()` invocations through a FIFO promise chain
   * so overlapping timer, availability, preemption, and manual HTTP ticks never double-assign tasks or slots.
   */
  async tick(options?: SchedulerTickOptions): Promise<SchedulerTickResult> {
    const next = this.tickQueue.then(
      () => this.runSingleTick(options),
      () => this.runSingleTick(options),
    );
    this.tickQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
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
      // Re-check live task status since an earlier iteration in this tick could have altered state
      if (item.task.status !== "ready") continue;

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
          tenantId: item.tenantId,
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
