import type { ArtifactStore } from "../db/artifact-store.js";
import type { ProviderRouterService } from "../services/provider-router.js";
import { ResourceBudgetService } from "../services/resource-budget.js";
import { mintScopedGitAuth } from "../services/git-credential-service.js";
import {
  assembleCapabilities,
  type ParentCapabilityRestriction,
} from "./capability-assembler.js";
import {
  TeamError,
  buildUpstreamReceiptsPromptSection,
  findProvisionedWorktreeConflict,
  hasPreProvisionCurrentWorktreeConflict,
  isWorktreeSharedWithAnotherActiveDispatch,
  resolveEffectiveWorktreeMode,
  sanitizeDispatchFailureReason,
  sanitizeNodePreemptReason,
  validateCreateRunTaskDag,
  validatePlannedTaskDag,
} from "./harness-arbiter.js";
import {
  RunHistory,
  captureDispatchLog,
  finalizeDispatchLog,
} from "./harness-history.js";
import {
  BOT_MEMORY_SOURCE_SEPARATOR,
  MAX_NODE_SLOTS,
  NESTED_SUBAGENT_MAX_DEPTH,
  TEAM_MAIL_HOLD_DURATION_MS,
  canSendStatusDuringHold,
  doesTeamMailCreateHold,
  doesTeamMailWakeRecipient,
  isAgentDialectId,
  isReviewVerdictValue,
  isSandboxBackend,
  normalizeNodeHostType,
  type SubAgentSpawnInput,
  type SubAgentSpawnResponse,
  type SubmitReviewVerdictInput,
  type SubmitReviewVerdictResponse,
  type ToolApprovalRequestInput,
  type ToolApprovalRequestResponse,
} from "@aifc/protocol";
import type { BotStore } from "../db/bot-store.js";
import { createGitPr } from "../services/git-pr-service.js";
import { randomUUID } from "node:crypto";

import {
  type BotRosterEntry,
  type StartDispatchInput,
  type ExpertBot,
  parseBotAddress,
  formatBotAddress,
  loadedBotMemoryLines,
  botMemoryOmittedNote,
  redactBotMemorySecrets,
  createDefaultSandboxPolicy,
  toMountedExperienceItem,
  type AgentDialectId,
  type AgentEffortLevel,
  type CreateAuditEventInput,
  type DispatchPriority,
  type EscalationStopReason,
  type ExperienceSearchHit,
  type HostPlacementTarget,
  type MountedAssetIds,
  type MountedExperienceItem,
  type NeedsYouItem,
  type NeedsYouReason,
  type NodeEventFrame,
  type NodePreemptedEventData,
  type OrchestrationMail,
  type OrchestrationMailType,
  type OrchestrationPlanRequest,
  type OrchestrationPlanResponse,
  type OrchestrationRun,
  type OrchestrationRunSnapshot,
  type OrchestrationRunStatus,
  type OrchestrationTask,
  type OrchestrationTaskStatus,
  type TaskSpec,
  type VerificationReceipt,
  type WorkerDispatch,
  type WorkerDispatchStatus,
  type WorkerLivenessState,
  type WorktreeIsolationMode,
  type WorktreeLease,
  type WorktreeLeaseStatus,
} from "@aifc/protocol";

import type { AssistantConfigStore } from "../assistants/assistant-config.js";
import type { IAssetsStore } from "../db/assets-store.js";
import type { IExperienceStore } from "../db/experience-store.js";
import type { IMetricsStore } from "../db/metrics-store.js";
import type {
  IOrchestrationStore,
  OrchestrationPersistedState,
  OrchestrationRuntimeMode,
  PersistedOrchestrationRun,
  PersistedRunSnapshot,
  PersistedWorkerDispatch,
} from "../db/orchestration-store.js";
import type { OpenClawGatewayService } from "../openclaw/service.js";
import type {
  NodeBridgeRegistry,
  NodeOfflineReason,
  NodeReconnectReconcileContext,
} from "../server/node-bridge-ws.js";
import { isSameTenant } from "../server/auth-middleware.js";
import {
  realtimeEvents,
  type RealtimeEventType,
} from "../services/realtime-events.js";
import {
  ProjectError,
  type ProjectSpaceStore,
  type PlacementProject,
} from "../db/project-space-store.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";
import {
  resolveEffectiveAvailability,
  IdleAwareScheduler,
  pickBestNode,
  repoRootMatchesNode,
  type SchedulableReadyTaskItem,
  type SchedulerTickOptions,
  type SchedulerTickResult,
} from "./scheduler.js";

export type {
  AgentDialectId,
  AgentEffortLevel,
  DispatchPriority,
  EscalationStopReason,
  HostPlacementTarget,
  MountedAssetIds,
  NeedsYouItem,
  NeedsYouReason,
  OrchestrationMail,
  OrchestrationMailType,
  OrchestrationPlanRequest,
  OrchestrationPlanResponse,
  OrchestrationRun,
  OrchestrationRunSnapshot,
  OrchestrationRunStatus,
  OrchestrationTask,
  OrchestrationTaskStatus,
  TaskSpec,
  VerificationReceipt,
  WorkerDispatch,
  WorkerDispatchStatus,
  WorkerLivenessState,
  WorktreeIsolationMode,
  WorktreeLease,
  WorktreeLeaseStatus,
};

export type WorkspaceDispatchInput = {
  workspaceId: string;
  prompt: string;
  primaryAssistantId?: string;
};

/** Legacy plan helper retained for backwards compatibility with tasks.dispatch fallback. */
export function buildWorkspacePlan(input: WorkspaceDispatchInput) {
  return {
    workspaceId: input.workspaceId,
    prompt: input.prompt,
    coordinator: input.primaryAssistantId ?? "coordinator",
    runtimeMode: "worktree-dag-mailbox",
    createdAt: Date.now(),
  };
}

export { TeamError } from "./harness-arbiter.js";
type DispatchCompletion = {
  dispatchId: string;
  commitSha: string;
  changedFiles?: string[];
  gateCommand: string;
  gatePassed: boolean;
  exitCode?: number;
  backgroundVerification?: string;
  openBlockers?: string[];
  summary: string;
  memoryRuleExtracted?: string;
};
type TeamPlan = Omit<OrchestrationPlanResponse, "plannerSource"> & {
  plannerSource: OrchestrationPlanResponse["plannerSource"] | "super_agent_bot";
  superAgentBotId?: string;
};
type PendingTerminalCommit = {
  nodeId: string;
  tenantId: string;
  runId: string;
  taskId: string;
  dispatchId: string;
  leaseToken?: number;
  event: "dispatch.completed" | "dispatch.failed" | "node.preempted";
  eventId?: string;
  excludeNodeIds?: string[];
  onCommitted?: () => Promise<void> | void;
};
function isReviewTask(task: OrchestrationTask) {
  return /\b(?:qa|review|quality gate|verification)\b|评审|审查|质检|验收/i.test(
    task.title,
  );
}
const DEFAULT_MAX_REWORK_ATTEMPTS = 2;
const DEFAULT_LIFECYCLE_GATE = "pnpm typecheck && pnpm build";

type Assignment = Pick<
  OrchestrationTask,
  "assignedBotId" | "assignedBotAddress" | "routedViaFailover"
>;
function assignment(item: Assignment) {
  const { assignedBotId, assignedBotAddress, routedViaFailover } = item;
  return assignedBotId
    ? { assignedBotId, assignedBotAddress, routedViaFailover }
    : undefined;
}

function slugify(value: string): string {
  const ascii = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii.slice(0, 28) || "task";
}

function extractLastSnippet(chunk: string): string | undefined {
  const lines = chunk
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  return lines[lines.length - 1].slice(0, 200);
}

function formatHistoricalExperiencePromptBlock(
  hits: ExperienceSearchHit[],
): string {
  const lines: string[] = [
    "--- PRE-DISPATCH HISTORICAL EXPERIENCE (ANTI-PITFALLS) ---",
  ];
  hits.forEach((hit, index) => {
    const e = hit.entry;
    lines.push(
      `[${index + 1}] ${e.title} (id=${e.id}, score=${hit.score.toFixed(3)}${
        e.reworkRecovered ? ", rework-recovered" : ""
      })`,
    );
    lines.push(`- Root Cause: ${e.rootCause}`);
    lines.push(`- Solution: ${e.solution}`);
    if (e.pitfalls.length > 0) {
      lines.push(`- Pitfalls to Avoid: ${e.pitfalls.join("; ")}`);
    }
  });
  lines.push("--- END HISTORICAL EXPERIENCE ---");
  return lines.join("\n");
}

export function buildLifecycleTasks(
  goal: string,
  sharedFields: Pick<
    OrchestrationTask,
    | "runId"
    | "priority"
    | "autoMerge"
    | "autoSchedule"
    | "reworkCount"
    | "maxReworkAttempts"
    | "requeueCount"
    | "mountedAssetIds"
    | "disableExperienceInjection"
  >,
  repoRoot = "ai-future-city",
  baseRef = "main",
  defaultGateCommand = DEFAULT_LIFECYCLE_GATE,
  now = Date.now(),
): OrchestrationTask[] {
  const { runId } = sharedFields;
  const shortRun = runId.replace(/^run[-_]?/, "").slice(0, 8) || "plan";
  const t1Id = `task-${shortRun}-plan-1`;
  const t2Id = `task-${shortRun}-plan-2`;
  const t3Id = `task-${shortRun}-plan-3`;

  return [
    {
      ...sharedFields,
      taskId: t1Id,
      title: "Contract & Architecture Alignment",
      dependsOn: [],
      preferredDialect: "gemini",
      worktreeMode: "new-child",
      status: "ready",
      spec: {
        target: `Inspect ${repoRoot} (${baseRef}) and define safe file boundaries & typed contracts for: ${goal}`,
        constraints: [
          "Isolate work inside assigned worktree",
          "Maintain backward compatibility across public interfaces",
        ],
        editablePaths: ["packages/**", "docs/**", "src/**"],
        requiredEvidence: [defaultGateCommand],
        deliverable: "Aligned schema & file-boundary plan",
        gateCommand: defaultGateCommand,
      },
      createdAt: now,
      updatedAt: now,
    },
    {
      ...sharedFields,
      taskId: t2Id,
      title: "Isolated Worktree Implementation",
      dependsOn: [t1Id],
      preferredDialect: "claude-code",
      worktreeMode: "new-child",
      status: "pending",
      spec: {
        target: `Implement core logic in ${repoRoot} for: ${goal}`,
        constraints: [
          "Zero mutation in primary working tree",
          "Pass verification gate before settling",
        ],
        editablePaths: ["**"],
        requiredEvidence: [defaultGateCommand, "git diff --check"],
        deliverable: `Production implementation for: ${goal}`,
        gateCommand: defaultGateCommand,
      },
      createdAt: now + 1,
      updatedAt: now + 1,
    },
    {
      ...sharedFields,
      taskId: t3Id,
      title: "Automated Quality Gate & Delivery Verification",
      dependsOn: [t2Id],
      preferredDialect: "codex",
      worktreeMode: "new-child",
      status: "pending",
      spec: {
        target: `Write regression tests and run full verification gate for: ${goal}`,
        constraints: [
          "AIFC_BACKGROUND_LAUNCH=1 non-focus-stealing verification",
          "Never mark failed gate settled",
        ],
        editablePaths: ["**/__tests__/**", "**/*.test.*"],
        requiredEvidence: [defaultGateCommand, "git diff --check"],
        deliverable: "Verified commit receipt ready for base branch merge",
        gateCommand: defaultGateCommand,
      },
      createdAt: now + 2,
      updatedAt: now + 2,
    },
  ];
}

export class OrchestrationRuntimeEngine {
  private readonly gatewayHttpUrl: string;
  private readonly runs = new Map<string, PersistedOrchestrationRun>();
  private readonly tasks = new Map<string, OrchestrationTask>();
  private readonly dispatches = new Map<string, PersistedWorkerDispatch>();
  private readonly mailbox = new Map<string, OrchestrationMail[]>();
  private readonly needsYou = new Map<string, NeedsYouItem>();
  private readonly completing = new Set<string>();
  private readonly pendingReworkPrompts = new Map<string, string>();
  private readonly lastTaskFailureSummaries = new Map<string, string>();

  private readonly openClaw?: OpenClawGatewayService;
  private readonly assistantConfig?: AssistantConfigStore;
  private readonly persistAssistantsData?: () => void | Promise<void>;
  private readonly store?: IOrchestrationStore;
  readonly history: RunHistory;
  private readonly assetsStore?: IAssetsStore;
  private experienceStore?: IExperienceStore;
  private metricsStore?: IMetricsStore;
  private readonly llmPlanner?: (
    runId: string,
    req: OrchestrationPlanRequest,
  ) => Promise<OrchestrationTask[] | null>;
  private nodeBridge?: NodeBridgeRegistry;
  private readonly scheduler: IdleAwareScheduler;
  private readonly seedDefaultRun: boolean;
  private readonly reconnectGraceMs?: number;
  private initialized = false;
  private unbindNodeEvent?: () => void;
  private unbindNodeOffline?: () => void;
  private unbindNodeReconcile?: () => void;
  private readonly inFlightTaskDispatches = new Set<string>();
  private readonly processingTaskTermination = new Set<string>();
  private readonly taskEventQueues = new Map<string, Promise<void>>();
  private readonly taskFenceTokens = new Map<string, number>();
  private readonly negotiatedDispatchIds = new Set<string>();
  private readonly acceptedTerminalEvents = new Map<string, string>();
  private readonly pendingTerminalCommits = new Map<
    string,
    PendingTerminalCommit
  >();
  private readonly persistFailures = new WeakSet<object>();
  private readonly explicitSubagentAssetTasks = new Set<string>();
  private readonly explicitRepoRuns = new Set<string>();
  private readonly cleanupErrorDispatches = new Set<string>();

  botStore?: BotStore;
  artifactStore?: ArtifactStore;
  providerRouter?: ProviderRouterService;
  readonly budgetService = new ResourceBudgetService();
  projectSpaceStore?: ProjectSpaceStore;

  hasActiveBot(id: string) {
    return [...this.dispatches.values()].some(
      (d) =>
        d.assignedBotId === id &&
        (d.status === "working" ||
          d.status === "waiting_reply" ||
          d.status === "lost"),
    );
  }

  private async resolveBot(
    tenant: string | undefined,
    project: string | undefined,
    input: Assignment,
  ): Promise<ExpertBot | undefined> {
    const { assignedBotId: id, assignedBotAddress: address } = input;
    if (id === undefined && address === undefined) return;
    if (!tenant || !project || !this.botStore)
      throw new ProjectError(400, "Project required for bot");
    const slug = typeof address === "string" ? parseBotAddress(address) : null;
    if (
      (address !== undefined && !slug) ||
      (id !== undefined && (typeof id !== "string" || !id))
    )
      throw new ProjectError(400, "Invalid bot assignment");
    const bot = id
      ? await this.botStore.getBot(tenant, id)
      : await this.botStore.getBotBySlug(tenant, slug!);
    if (slug && bot.slug !== slug)
      throw new ProjectError(400, "Bot address mismatch");
    if (
      !(await this.botStore.listProjectBindings(tenant, project)).some(
        (b) => b.botId === bot.botId,
      )
    )
      throw new ProjectError(403, "Bot not bound to project");
    if (bot.paused) throw new ProjectError(409, "Bot paused");
    return bot;
  }

  async buildProjectRoster(
    tenantId: string,
    projectId: string,
  ): Promise<BotRosterEntry[]> {
    if (!this.botStore || !this.projectSpaceStore)
      throw new ProjectError(404, "Project unavailable");
    const project = await this.projectSpaceStore.getProject(
      tenantId,
      projectId,
    );
    const members = await this.botStore.listRosterMembers(tenantId, projectId);
    const nodes = this.nodeBridge?.listOnlineNodes({ tenantId }) ?? [];
    return members.map((bot) => {
      const target = pickBestNode(
        { taskId: bot.botId, preferredDialect: bot.dialect },
        nodes,
        { project, bot, grantFor: (id) => this.nodeBridge?.getGrant(id) },
      );
      const node = target ?? nodes.find((n) => n.nodeId === bot.primaryNodeId);
      const {
        botId,
        slug,
        name,
        role,
        teamRole,
        dialect,
        model,
        paused,
        specialty,
        isPrimarySuperAgent,
        isPrimaryQaReviewer,
        primaryNodeId,
        backupNodeIds,
        memoryLineCount,
      } = bot;
      return {
        botId,
        slug,
        name,
        role,
        teamRole,
        dialect,
        model,
        paused,
        specialty,
        isPrimarySuperAgent,
        isPrimaryQaReviewer,
        primaryNodeId,
        backupNodeIds,
        memoryLineCount,
        address: formatBotAddress(slug),
        activeTargetNodeId: target?.nodeId ?? null,
        availability: node ? resolveEffectiveAvailability(node) : "offline",
        mcpCount: bot.mcpIds.length,
        skillCount: bot.skillIds.length,
      };
    });
  }

  private async activeProject(tenant: string | undefined, id?: string) {
    if (id === undefined) return;
    if (!id || typeof id !== "string")
      throw new ProjectError(400, "Invalid projectId");
    if (!this.projectSpaceStore)
      throw new ProjectError(404, "Project unavailable");
    const project = await this.projectSpaceStore.getProject(
      tenant ?? DEFAULT_TENANT_ID,
      id,
    );
    if (project.status !== "active")
      throw new ProjectError(409, "Project archived");
    return project;
  }

  constructor(deps?: {
    gatewayHttpUrl?: string;
    botStore?: BotStore;
    projectSpaceStore?: ProjectSpaceStore;
    openClaw?: OpenClawGatewayService;
    assistantConfig?: AssistantConfigStore;
    persistAssistantsData?: () => void | Promise<void>;
    store?: IOrchestrationStore;
    assetsStore?: IAssetsStore;
    experienceStore?: IExperienceStore;
    metricsStore?: IMetricsStore;
    providerRouter?: ProviderRouterService;
    nodeBridge?: NodeBridgeRegistry;
    seedDefaultRun?: boolean;
    autoStartScheduler?: boolean;
    schedulerIntervalMs?: number;
    reconnectGraceMs?: number;
    llmPlanner?: (
      runId: string,
      req: OrchestrationPlanRequest,
    ) => Promise<OrchestrationTask[] | null>;
  }) {
    const endpoint = new URL(deps?.gatewayHttpUrl || "http://127.0.0.1:3001");
    if (!["http:", "https:"].includes(endpoint.protocol))
      throw new Error("Invalid gateway HTTP URL");
    this.gatewayHttpUrl = endpoint.origin;
    this.botStore = deps?.botStore;
    this.projectSpaceStore =
      deps?.projectSpaceStore ?? deps?.nodeBridge?.projectSpaceStore;
    this.openClaw = deps?.openClaw;
    this.assistantConfig = deps?.assistantConfig;
    this.persistAssistantsData = deps?.persistAssistantsData;
    this.store = deps?.store;
    this.history = new RunHistory(this.store);
    this.assetsStore = deps?.assetsStore;
    this.experienceStore = deps?.experienceStore;
    this.metricsStore = deps?.metricsStore;
    this.providerRouter = deps?.providerRouter;
    this.llmPlanner = deps?.llmPlanner;
    this.seedDefaultRun = deps?.seedDefaultRun !== false;
    this.reconnectGraceMs = deps?.reconnectGraceMs;

    this.scheduler = new IdleAwareScheduler({
      host: {
        loadBot: (item) =>
          this.resolveBot(item.tenantId, item.projectId, item.task),
        loadProject: (item) =>
          this.activeProject(item.tenantId, item.projectId),
        listSchedulableReadyTasks: (opts) =>
          this.listSchedulableReadyTasks(opts),
        dispatchScheduledTask: (params) => this.startDispatch(params),
      },
      nodeBridge: deps?.nodeBridge,
      intervalMs: deps?.schedulerIntervalMs,
      autoStart: Boolean(deps?.autoStartScheduler),
      autoTickOnNodeReady: true,
    });

    if (deps?.nodeBridge) {
      this.attachNodeBridge(deps.nodeBridge);
    }

    if (this.store?.loadAllSync) {
      const loaded = this.store.loadAllSync();
      this.hydrateFromState(loaded);
      this.initialized = true;
      if (this.runs.size === 0 && this.seedDefaultRun) {
        this.seedShowcaseRun();
        for (const runId of this.runs.keys()) {
          void this.persistRun(runId);
        }
      }
    } else if (!this.store) {
      this.initialized = true;
      if (this.seedDefaultRun) {
        this.seedShowcaseRun();
        for (const runId of this.runs.keys()) {
          void this.persistRun(runId);
        }
      }
    }
  }

  /**
   * Initializes async persistence stores (e.g. `PgOrchestrationStore`) and restores
   * historical `runs / tasks / dispatches / mail / needsYou` into memory.
   * Only seeds showcase data when the store is completely empty and `seedDefaultRun` is enabled.
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.store) {
      await this.store.init();
      const loaded = await this.store.loadAll();
      this.hydrateFromState(loaded);
      if (this.runs.size === 0 && this.seedDefaultRun) {
        this.seedShowcaseRun();
        for (const runId of this.runs.keys()) {
          await this.persistRun(runId);
        }
      }
    } else if (this.runs.size === 0 && this.seedDefaultRun) {
      this.seedShowcaseRun();
      for (const runId of this.runs.keys()) {
        await this.persistRun(runId);
      }
    }
    this.initialized = true;
  }

  attachNodeBridge(nodeBridge: NodeBridgeRegistry): void {
    this.unbindNodeEvent?.();
    this.unbindNodeOffline?.();
    this.unbindNodeReconcile?.();
    this.nodeBridge = nodeBridge;
    if (this.reconnectGraceMs !== undefined) {
      nodeBridge.setReconnectGraceMs(this.reconnectGraceMs);
    }
    this.scheduler.attachNodeBridge(nodeBridge);
    this.unbindNodeEvent = nodeBridge.onNodeEvent((nodeId, frame) =>
      this.handleNodeEvent(nodeId, frame),
    );
    this.unbindNodeOffline = nodeBridge.onNodeOffline((nodeId, reason) =>
      this.handleNodeOffline(nodeId, reason),
    );
    this.unbindNodeReconcile = nodeBridge.onNodeReconnectReconcile((ctx) =>
      this.handleNodeReconnectReconcile(ctx),
    );
  }

  attachExperienceStore(experienceStore: IExperienceStore): void {
    this.experienceStore = experienceStore;
  }

  attachMetricsStore(metricsStore: IMetricsStore): void {
    this.metricsStore = metricsStore;
  }

  private async emitAudit(input: CreateAuditEventInput): Promise<void> {
    if (!this.metricsStore) return;
    try {
      await this.metricsStore.recordAuditEvent(input);
    } catch (err) {
      console.error(
        "[gateway:orchestrator] Failed to record audit event:",
        err,
      );
    }
  }

  dispose(): void {
    this.scheduler.dispose();
    this.unbindNodeEvent?.();
    this.unbindNodeOffline?.();
    this.unbindNodeReconcile?.();
    this.unbindNodeEvent = undefined;
    this.unbindNodeOffline = undefined;
    this.unbindNodeReconcile = undefined;
  }

  async tickScheduler(
    options?: SchedulerTickOptions,
  ): Promise<SchedulerTickResult> {
    return this.scheduler.tick(options);
  }

  listSchedulableReadyTasks(
    options?: SchedulerTickOptions,
  ): SchedulableReadyTaskItem[] {
    const items: SchedulableReadyTaskItem[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "ready") continue;
      if (options?.runId && task.runId !== options.runId) continue;

      const run = this.runs.get(task.runId);
      if (!run || run.status === "completed" || run.status === "failed") {
        continue;
      }

      if (this.hasPendingTerminalCommitForTask(task.taskId)) continue;

      const depsSettled = task.dependsOn.every(
        (depId) =>
          this.tasks.get(depId)?.status === "settled" &&
          !this.hasPendingTerminalCommitForTask(depId),
      );
      if (!depsSettled) continue;

      if (!options?.includeManualReady) {
        const autoEnabled = Boolean(task.autoSchedule ?? run.autoSchedule);
        if (!autoEnabled) continue;
      }

      items.push({
        projectId: run.projectId,
        runId: run.runId,
        tenantId: run.tenantId,
        repoRoot:
          run.projectId ||
          run.repository !== "ai-future-city" ||
          this.explicitRepoRuns.has(run.runId)
            ? run.repository
            : undefined,
        task,
      });
    }
    return items;
  }

  private getHighestTaskFenceToken(taskId: string): number {
    return this.taskFenceTokens.get(taskId) ?? 0;
  }

  private isPersistFailure(err: unknown): boolean {
    return (
      (typeof err === "object" || typeof err === "function") &&
      err !== null &&
      this.persistFailures.has(err)
    );
  }

  private hasPendingTerminalCommitForTask(taskId: string): boolean {
    for (const pending of this.pendingTerminalCommits.values()) {
      if (pending.taskId === taskId) return true;
    }
    return false;
  }

  private emitRecoveredTerminalNotifications(
    owner: PersistedWorkerDispatch,
    pending: PendingTerminalCommit,
  ): void {
    const snapshot = this.getPersistedRunSnapshot(owner.runId);
    if (!snapshot) return;
    const tenantId = snapshot.run.tenantId;
    const latestMail = [...snapshot.mailbox]
      .reverse()
      .find((m) => m.dispatchId === owner.dispatchId);
    const openNy = [...snapshot.needsYou]
      .reverse()
      .find((n) => n.dispatchId === owner.dispatchId && n.status === "open");

    if (latestMail?.wakesRecipient) {
      this.broadcastUpdate(
        "orchestration.wakeup",
        {
          runId: owner.runId,
          dispatchId: owner.dispatchId,
          mail: latestMail,
          ...(openNy ? { needsYou: openNy } : {}),
          snapshot,
        },
        tenantId,
      );
    }

    const task = this.tasks.get(owner.taskId);
    const reason =
      pending.event === "node.preempted" || owner.status === "preempted"
        ? "task_preempted"
        : task?.status === "settled"
          ? "task_settled"
          : task?.status === "ready"
            ? "rework_triggered"
            : (openNy?.reason ?? "dispatch_terminated");

    this.broadcastUpdate(
      "orchestration.updated",
      {
        runId: owner.runId,
        reason,
        taskId: owner.taskId,
        dispatchId: owner.dispatchId,
        snapshot,
      },
      tenantId,
    );
  }

  private async commitPendingTerminal(
    owner: PersistedWorkerDispatch,
    pending: PendingTerminalCommit,
    nodeId: string,
    rawEventId: string | undefined,
  ): Promise<void> {
    if (
      this.completing.has(owner.dispatchId) ||
      this.processingTaskTermination.has(owner.taskId)
    ) {
      throw new TeamError(
        409,
        "TASK_LEASE_CONFLICT",
        `Terminal persistence already in progress for "${owner.dispatchId}"`,
      );
    }

    let committed = false;
    this.processingTaskTermination.add(owner.taskId);
    try {
      await this.persistRun(owner.runId);
      this.pendingTerminalCommits.delete(owner.dispatchId);
      committed = true;
      if (rawEventId) {
        this.recordAcceptedEventId(nodeId, rawEventId, owner.dispatchId);
        this.nodeBridge?.sendEventAck(nodeId, {
          eventId: rawEventId,
          accepted: true,
          duplicate: false,
        });
      }
      try {
        if (pending.onCommitted) {
          await pending.onCommitted();
        } else {
          this.emitRecoveredTerminalNotifications(owner, pending);
        }
      } catch {
        // Post-commit notifications must not fail an already persisted & ACKed receipt
      }
    } finally {
      this.processingTaskTermination.delete(owner.taskId);
    }

    if (committed) {
      const run = this.runs.get(owner.runId);
      const hasReadyAutoTasks = [...this.tasks.values()].some(
        (t) =>
          t.runId === owner.runId &&
          t.status === "ready" &&
          !t.activeDispatchId &&
          Boolean(t.autoSchedule ?? run?.autoSchedule),
      );
      if (hasReadyAutoTasks) {
        await this.scheduler.tick({
          runId: owner.runId,
          trigger:
            pending.event === "node.preempted" || owner.status === "preempted"
              ? "preempted"
              : "dag_unlocked",
          ...(pending.excludeNodeIds
            ? { excludeNodeIds: pending.excludeNodeIds }
            : {}),
        });
      }
    }
  }

  private issueNextTaskFenceToken(taskId: string): number {
    const next = this.getHighestTaskFenceToken(taskId) + 1;
    this.taskFenceTokens.set(taskId, next);
    return next;
  }

  private recordAcceptedEventId(
    nodeId: string,
    eventId: string,
    dispatchId: string,
  ): void {
    if (!eventId) return;
    const key = `${nodeId}:${eventId}`;
    this.acceptedTerminalEvents.set(key, dispatchId);
    if (this.acceptedTerminalEvents.size > 2_048) {
      const oldest = this.acceptedTerminalEvents.keys().next().value;
      if (oldest !== undefined) {
        this.acceptedTerminalEvents.delete(oldest);
      }
    }
  }

  private enqueueTaskSerial<T>(
    taskKey: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.taskEventQueues.get(taskKey) ?? Promise.resolve();
    const current = prev.then(fn, fn);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.taskEventQueues.set(taskKey, tail);
    void tail.finally(() => {
      if (this.taskEventQueues.get(taskKey) === tail) {
        this.taskEventQueues.delete(taskKey);
      }
    });
    return current;
  }

  private hydrateFromState(state: OrchestrationPersistedState): void {
    this.runs.clear();
    this.tasks.clear();
    this.dispatches.clear();
    this.mailbox.clear();
    this.needsYou.clear();
    this.taskFenceTokens.clear();
    this.negotiatedDispatchIds.clear();
    this.acceptedTerminalEvents.clear();
    this.pendingTerminalCommits.clear();
    this.explicitSubagentAssetTasks.clear();
    this.explicitRepoRuns.clear();
    this.cleanupErrorDispatches.clear();

    for (const run of state.runs) {
      const stored = run.mountedAssetIds as
        | (MountedAssetIds & {
            runOptions?: Pick<
              PersistedOrchestrationRun,
              "projectId" | "projectName" | "repoUrl" | "publishBranch"
            >;
          })
        | undefined;
      if (stored?.runOptions) {
        const { runOptions, ...ids } = stored;
        run.projectId = runOptions.projectId;
        run.projectName = runOptions.projectName;
        run.repoUrl = runOptions.repoUrl;
        run.publishBranch = runOptions.publishBranch === true;
        run.mountedAssetIds = ids;
      }
      if (run.projectId || run.repository !== "ai-future-city") {
        this.explicitRepoRuns.add(run.runId);
      }
      this.runs.set(run.runId, run);
      this.mailbox.set(run.runId, []);
    }
    for (const task of state.tasks) {
      const stored = task.spec as typeof task.spec & {
        botAssignment?: Assignment;
      };
      if (stored.botAssignment) {
        Object.assign(task, assignment(stored.botAssignment));
        delete stored.botAssignment;
      }
      if (task.spawnedByDispatchId && task.mountedAssetIds !== undefined) {
        this.explicitSubagentAssetTasks.add(task.taskId);
      }
      this.tasks.set(task.taskId, task);
    }

    const countsByTask = new Map<string, number>();
    const maxFenceByTask = new Map<string, number>();
    for (const dispatch of state.dispatches) {
      const stored = dispatch.worktreeLease as typeof dispatch.worktreeLease & {
        botAssignment?: Assignment;
      };
      if (stored.botAssignment) {
        Object.assign(dispatch, assignment(stored.botAssignment));
        delete stored.botAssignment;
      }
      this.dispatches.set(dispatch.dispatchId, dispatch);
      countsByTask.set(
        dispatch.taskId,
        (countsByTask.get(dispatch.taskId) ?? 0) + 1,
      );
      if (
        typeof dispatch.worktreeLease.fenceToken === "number" &&
        Number.isFinite(dispatch.worktreeLease.fenceToken)
      ) {
        maxFenceByTask.set(
          dispatch.taskId,
          Math.max(
            maxFenceByTask.get(dispatch.taskId) ?? 0,
            dispatch.worktreeLease.fenceToken,
          ),
        );
      }
      if (dispatch.harness?.eventId) {
        this.negotiatedDispatchIds.add(dispatch.dispatchId);
        if (dispatch.nodeId) {
          this.recordAcceptedEventId(
            dispatch.nodeId,
            dispatch.harness.eventId,
            dispatch.dispatchId,
          );
        }
      }
      if (
        dispatch.harness?.failureReason === "worktree_error" &&
        (dispatch.status === "closed" || dispatch.harness?.gatePassed === true)
      ) {
        this.cleanupErrorDispatches.add(dispatch.dispatchId);
      }
    }
    for (const [taskId, count] of countsByTask.entries()) {
      this.taskFenceTokens.set(
        taskId,
        Math.max(count, maxFenceByTask.get(taskId) ?? 0),
      );
    }

    for (const mail of state.mail) {
      const list = this.mailbox.get(mail.runId) ?? [];
      list.push(mail);
      this.mailbox.set(mail.runId, list);
    }
    for (const item of state.needsYou) {
      this.needsYou.set(item.itemId, item);
    }

    this.history.hydrate(state);
  }

  listQueue(tenantId: string, status: string, limit: number, offset: number) {
    const stats = {
      ready: 0,
      dispatched: 0,
      needsYou: 0,
      settled: 0,
      failed: 0,
      total: 0,
    };
    const items = [];
    for (const task of this.tasks.values()) {
      const run = this.runs.get(task.runId);
      if (!run || (run.tenantId ?? DEFAULT_TENANT_ID) !== tenantId) continue;
      stats.total++;
      if (task.status !== "pending") {
        stats[task.status === "needs_you" ? "needsYou" : task.status]++;
      }
      if (status !== "all" && status !== task.status) continue;
      const dispatch = task.activeDispatchId
        ? this.dispatches.get(task.activeDispatchId)
        : undefined;
      items.push({
        runId: task.runId,
        runTitle: run.title,
        taskId: task.taskId,
        title: task.title,
        status: task.status,
        priority: task.priority ?? "normal",
        reworkCount: task.reworkCount ?? 0,
        maxReworkAttempts:
          task.maxReworkAttempts ??
          run.maxReworkAttempts ??
          DEFAULT_MAX_REWORK_ATTEMPTS,
        autoMerge: task.autoMerge ?? run.autoMerge ?? false,
        dependsOn: task.dependsOn,
        activeDispatchId: task.activeDispatchId ?? null,
        nodeId: dispatch?.nodeId ?? null,
        updatedAt: task.updatedAt,
      });
    }
    items.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.taskId.localeCompare(b.taskId),
    );
    const availableIdleNodes =
      this.nodeBridge
        ?.listOnlineNodes({ tenantId })
        .filter((node) => resolveEffectiveAvailability(node) === "idle_ready")
        .length ?? 0;
    return {
      ok: true,
      items: items.slice(offset, offset + limit),
      stats,
      availableIdleNodes,
    };
  }

  listRuns(workspaceId?: string, projectId?: string): PersistedRunSnapshot[] {
    const items = [...this.runs.values()]
      .filter((r) => !projectId || r.projectId === projectId)
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return items.map((r) => this.getPersistedRunSnapshot(r.runId)!);
  }

  getTargetRun(kind: string, id: string) {
    const runId =
      kind === "dispatches"
        ? this.dispatches.get(id)?.runId
        : kind === "tasks"
          ? this.tasks.get(id)?.runId
          : kind === "mail"
            ? [...this.mailbox].find(([, list]) =>
                list.some((m) => m.mailId === id),
              )?.[0]
            : id;
    return runId ? this.runs.get(runId) : undefined;
  }

  getRunSnapshot(runId: string): PersistedRunSnapshot | undefined {
    return this.getPersistedRunSnapshot(runId);
  }

  private getPersistedRunSnapshot(
    runId: string,
  ): PersistedRunSnapshot | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    const tasks = [...this.tasks.values()]
      .filter((t) => t.runId === runId)
      .sort((a, b) => a.createdAt - b.createdAt);
    const dispatches = [...this.dispatches.values()]
      .filter((d) => d.runId === runId)
      .sort((a, b) => a.startedAt - b.startedAt);
    const mailbox = [...(this.mailbox.get(runId) ?? [])].sort(
      (a, b) => a.createdAt - b.createdAt,
    );
    const needsYou = [...this.needsYou.values()]
      .filter((n) => n.runId === runId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return { run, tasks, dispatches, mailbox, needsYou };
  }

  listNeedsYou(status?: "open" | "resolved"): NeedsYouItem[] {
    return [...this.needsYou.values()]
      .filter((n) => !status || n.status === status)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getMemoryLedger(assistantId = "local-openclaw-001"): {
    assistantId: string;
    entries: Array<{
      id: string;
      runId?: string;
      summary: string;
      ruleExtracted?: string;
      commitSha?: string;
      createdAt: number;
    }>;
    markdown: string;
  } {
    const cfg = this.assistantConfig?.getOrDefault(assistantId, assistantId);
    const entries = cfg?.memoryEntries ?? [];
    const lines: string[] = [
      "# Agent Memory Ledger (MEMORY.md)",
      "",
      "> Synced to `~/.aifuturecity/MEMORY.md` via `aifc-sync` without touching `~/.openclaw`.",
      "",
    ];
    if (entries.length === 0) {
      lines.push("(No settled orchestration memories distilled yet.)");
    } else {
      for (const e of entries) {
        const ts = new Date(e.createdAt).toISOString();
        lines.push(
          `## ${ts}${e.runId ? ` · Run \`${e.runId}\`` : ""}${e.commitSha ? ` · SHA \`${e.commitSha}\`` : ""}`,
        );
        lines.push(`- **Summary**: ${e.summary}`);
        if (e.ruleExtracted) {
          lines.push(`- **Distilled Guardrail**: ${e.ruleExtracted}`);
        }
        lines.push("");
      }
    }
    return {
      assistantId,
      entries,
      markdown: lines.join("\n").trimEnd() + "\n",
    };
  }

  async createRun(input: {
    projectId?: string;
    publishBranch?: boolean;
    defaultGateCommand?: string;
    workspaceId?: string;
    tenantId?: string;
    title: string;
    goal: string;
    repository?: string;
    baseBranch?: string;
    runtimeMode?: OrchestrationRuntimeMode;
    maxReworkAttempts?: number;
    autoMerge?: boolean;
    autoSchedule?: boolean;
    priority?: DispatchPriority;
    mountedAssetIds?: MountedAssetIds;
    disableExperienceInjection?: boolean;
    tasks?: Array<{
      key?: string;
      assignedBotId?: string;
      assignedBotAddress?: string;
      publishBranch?: boolean;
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
  }): Promise<PersistedRunSnapshot> {
    const rawTasks =
      input.tasks !== undefined
        ? input.tasks
        : [
            {
              key: "contract",
              title: "Lock protocol schema & editable boundaries",
              preferredDialect: "gemini" as const,
              worktreeMode: "current" as const,
              spec: {
                target: "packages/protocol & docs/frontend-api-contract.md",
                constraints: ["Read-only inspection outside protocol files"],
                editablePaths: ["packages/protocol/src/**"],
                requiredEvidence: ["pnpm typecheck"],
                deliverable: "Typed RPC & HTTP contract specification",
              },
            },
            {
              key: "impl",
              title: "Implement feature in isolated child worktree",
              dependsOnKeys: ["contract"],
              preferredDialect: "claude-code" as const,
              worktreeMode: "new-child" as const,
              spec: {
                target: input.goal,
                constraints: ["Zero mutation in primary working tree"],
                editablePaths: ["backend/gateway/src/**"],
                requiredEvidence: [
                  "pnpm typecheck && pnpm build",
                  "git diff --check",
                ],
                deliverable: "Verified commit SHA on wt/* branch",
              },
            },
            {
              key: "verify",
              title: "Background E2E & headless renderer verification",
              dependsOnKeys: ["impl"],
              preferredDialect: "deepseek-harness" as const,
              worktreeMode: "current" as const,
              spec: {
                target: "Live gateway :3001 & background browser assertions",
                constraints: [
                  "AIFC_BACKGROUND_LAUNCH=1 non-focus-stealing check",
                  "Never mark failed assertions settled",
                ],
                editablePaths: [],
                requiredEvidence: [
                  "HTTP 200 & WS frame trace",
                  "0 console errors",
                ],
                deliverable: "Signed VerificationReceipt & MEMORY.md rule",
              },
            },
          ];

    // Validate complete task DAG prior to any side effect so invalid inputs never leave a partial Run
    const validatedDag = validateCreateRunTaskDag(rawTasks);
    for (const t of rawTasks) {
      if (
        t.preferredDialect !== undefined &&
        !isAgentDialectId(t.preferredDialect)
      ) {
        throw new ProjectError(400, "Invalid preferredDialect");
      }
    }

    const now = Date.now();
    const project = await this.activeProject(input.tenantId, input.projectId);
    const mounts = input.mountedAssetIds;
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const defaultMaxRework =
      input.maxReworkAttempts ?? DEFAULT_MAX_REWORK_ATTEMPTS;
    const defaultAutoMerge =
      input.autoMerge === true && (!project || project.allowAutoMerge);
    const defaultAutoSchedule = Boolean(input.autoSchedule);
    const defaultPriority: DispatchPriority =
      input.priority ?? (defaultAutoSchedule ? "idle" : "normal");

    const run: PersistedOrchestrationRun = {
      runId,
      tenantId: input.tenantId || DEFAULT_TENANT_ID,
      workspaceId: input.workspaceId || "workspace-demo",
      title: input.title,
      goal: input.goal,
      repository: input.repository || project?.slug || "ai-future-city",
      baseBranch: input.baseBranch || project?.defaultBranch || "origin/main",
      ...(project
        ? {
            projectId: project.projectId,
            projectName: project.name,
            repoUrl: project.repoUrl,
          }
        : {}),
      publishBranch: input.publishBranch === true,
      status: "active",
      runtimeMode: input.runtimeMode ?? "live",
      reworkCount: 0,
      maxReworkAttempts: defaultMaxRework,
      autoMerge: defaultAutoMerge,
      autoSchedule: defaultAutoSchedule,
      ...(mounts ? { mountedAssetIds: mounts } : {}),
      ...(input.disableExperienceInjection
        ? { disableExperienceInjection: true }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    const bots = await Promise.all(
      rawTasks.map((t) =>
        this.resolveBot(run.tenantId, run.projectId, t),
      ),
    );

    if (
      Boolean(project) ||
      (typeof input.repository === "string" && Boolean(input.repository.trim()))
    ) {
      this.explicitRepoRuns.add(runId);
    }
    this.runs.set(runId, run);
    this.mailbox.set(runId, []);

    const keyToTaskId = new Map<string, string>();
    validatedDag.keys.forEach((key, idx) => {
      const taskId = `task-${runId.slice(4)}-${idx + 1}`;
      keyToTaskId.set(key, taskId);
    });

    rawTasks.forEach((t, idx) => {
      const effectiveKey = validatedDag.keys[idx]!;
      const taskId = keyToTaskId.get(effectiveKey)!;
      const dependsOn = validatedDag.depKeysByIndex[idx]!
        .map((k) => keyToTaskId.get(k))
        .filter((v): v is string => Boolean(v));
      const taskMountedAssets = t.mountedAssetIds ?? mounts;
      const taskDisableExp =
        t.disableExperienceInjection ?? input.disableExperienceInjection;
      const task: OrchestrationTask = {
        taskId,
        runId,
        title: t.title,
        reviewStatus: "not_required",
        nestedDepth: 0,
        dependsOn,
        ...(bots[idx]
          ? {
              assignedBotId: bots[idx].botId,
              assignedBotAddress: formatBotAddress(bots[idx].slug),
            }
          : {}),
        preferredDialect:
          bots[idx]?.dialect ?? t.preferredDialect ?? "openclaw",
        worktreeMode: t.worktreeMode ?? "new-child",
        status: dependsOn.length === 0 ? "ready" : "pending",
        reworkCount: 0,
        maxReworkAttempts: t.maxReworkAttempts ?? defaultMaxRework,
        autoMerge: project
          ? defaultAutoMerge && t.autoMerge !== false
          : (t.autoMerge ?? defaultAutoMerge),
        autoSchedule: t.autoSchedule ?? defaultAutoSchedule,
        requeueCount: 0,
        priority: t.priority ?? defaultPriority,
        ...(taskMountedAssets ? { mountedAssetIds: taskMountedAssets } : {}),
        ...(taskDisableExp ? { disableExperienceInjection: true } : {}),
        spec: {
          target: t.spec?.target || input.goal,
          constraints: t.spec?.constraints ?? [
            "Isolate edits in assigned worktree",
          ],
          editablePaths: t.spec?.editablePaths ?? ["**"],
          requiredEvidence: t.spec?.requiredEvidence ?? [
            "pnpm typecheck && pnpm build",
          ],
          deliverable: t.spec?.deliverable || t.title,
          gateCommand:
            t.spec?.gateCommand ||
            input.defaultGateCommand ||
            project?.defaultGateCommand ||
            undefined,
          ...(t.publishBranch !== undefined
            ? { publishBranch: t.publishBranch === true }
            : {}),
        },
        createdAt: now + idx,
        updatedAt: now + idx,
      };
      this.tasks.set(taskId, task);
    });

    this.recomputeDagAndRunStatus(runId);
    await this.persistRun(runId);
    let snapshot = this.getPersistedRunSnapshot(runId)!;
    this.broadcastUpdate(
      "orchestration.updated",
      { runId, reason: "run_created", snapshot },
      run.tenantId,
    );

    if (defaultAutoSchedule || rawTasks.some((t) => Boolean(t.autoSchedule))) {
      await this.scheduler.tick({ runId, trigger: "run_created" });
      snapshot = this.getPersistedRunSnapshot(runId)!;
    }

    return snapshot;
  }

  /**
   * Automatically decomposes a high-level engineering `goal` into a multi-stage
   * DAG (`POST /api/orchestration/runs/:runId/plan`), persists it, and optionally
   * kicks off idle-aware auto-scheduling.
   */
  async planRun(
    runId: string,
    input: Omit<OrchestrationPlanRequest, "baseRef"> & {
      assignedBotSlug?: string;
      baseRef?: string;
      tenantId?: string;
      workspaceId?: string;
      priority?: DispatchPriority;
    },
  ): Promise<TeamPlan> {
    const goal = typeof input.goal === "string" ? input.goal.trim() : "";
    if (!goal) {
      throw new Error("Missing planning goal");
    }

    const now = Date.now();
    const existingRun = this.runs.get(runId);
    if (existingRun && input.tenantId && existingRun.tenantId !== input.tenantId)
      throw new ProjectError(404, "Run not found");
    if (
      existingRun?.projectId &&
      input.projectId !== undefined &&
      input.projectId !== existingRun.projectId
    )
      throw new ProjectError(409, "Cannot change Run project");
    const project = await this.activeProject(
      existingRun?.tenantId ?? input.tenantId,
      input.projectId ?? existingRun?.projectId,
    );
    const binding = project && !existingRun?.projectId;
    const maxReworkAttempts =
      input.autoRework === false
        ? 0
        : (input.maxReworkAttempts ??
          existingRun?.maxReworkAttempts ??
          DEFAULT_MAX_REWORK_ATTEMPTS);
    const autoMerge =
      (input.autoMerge ?? existingRun?.autoMerge) === true &&
      (!project || project.allowAutoMerge);
    const autoSchedule = input.autoSchedule ?? existingRun?.autoSchedule ?? false;
    const repoRoot =
      (typeof input.repoRoot === "string" && input.repoRoot.trim()) ||
      (binding && project.slug) ||
      existingRun?.repository ||
      "ai-future-city";
    const baseRef =
      (typeof input.baseRef === "string" && input.baseRef.trim()) ||
      (binding && project.defaultBranch) ||
      existingRun?.baseBranch ||
      "main";
    const mountedAssetIds = input.mountedAssetIds ?? existingRun?.mountedAssetIds;
    const disableExperienceInjection =
      input.disableExperienceInjection ?? existingRun?.disableExperienceInjection;
    const defaultGateCommand =
      (typeof input.defaultGateCommand === "string" &&
        input.defaultGateCommand.trim()) ||
      project?.defaultGateCommand ||
      DEFAULT_LIFECYCLE_GATE;
    const priority: DispatchPriority =
      input.priority ?? (autoSchedule ? "idle" : "normal");

    const hasDispatches = Boolean(
      existingRun &&
        [...this.dispatches.values()].some((d) => d.runId === runId),
    );
    const allowedExistingTaskIds = new Set<string>();
    const forbiddenTaskIds = new Set<string>();
    for (const t of this.tasks.values()) {
      if (t.runId === runId) {
        if (hasDispatches) {
          allowedExistingTaskIds.add(t.taskId);
          forbiddenTaskIds.add(t.taskId);
        }
      } else {
        forbiddenTaskIds.add(t.taskId);
      }
    }

    let plannerSource: TeamPlan["plannerSource"] = "builtin-lifecycle";
    let plannedTasks: OrchestrationTask[] | null = null;

    if (this.llmPlanner) {
      let llmResult: OrchestrationTask[] | null = null;
      try {
        llmResult = await this.llmPlanner(runId, {
          goal,
          repoRoot,
          baseRef,
          defaultGateCommand,
          autoRework: input.autoRework,
          maxReworkAttempts,
          autoMerge,
          autoSchedule,
          mountedAssetIds,
        });
      } catch (err) {
        if (err instanceof TeamError) throw err;
        llmResult = null;
      }
      if (llmResult !== null && llmResult !== undefined) {
        if (!Array.isArray(llmResult)) {
          throw new TeamError(
            400,
            "INVALID_DEPENDENCY_GRAPH",
            "Planner returned non-array task graph",
          );
        }
        if (llmResult.length > 0) {
          validatePlannedTaskDag(llmResult, {
            runId,
            allowedExistingTaskIds,
            forbiddenTaskIds,
          });
          for (const pt of llmResult) {
            if (
              pt.preferredDialect !== undefined &&
              !isAgentDialectId(pt.preferredDialect)
            ) {
              throw new ProjectError(400, "Invalid preferredDialect");
            }
          }
          plannedTasks = llmResult;
          plannerSource = "llm";
        }
      }
    }

    if (!plannedTasks) {
      const sharedFields = {
        runId,
        reworkCount: 0,
        maxReworkAttempts,
        autoMerge,
        autoSchedule,
        requeueCount: 0,
        priority,
        ...(mountedAssetIds ? { mountedAssetIds } : {}),
        ...(disableExperienceInjection
          ? { disableExperienceInjection: true }
          : {}),
      };

      plannedTasks = buildLifecycleTasks(
        goal,
        sharedFields,
        repoRoot,
        baseRef,
        defaultGateCommand,
        now,
      );
      validatePlannedTaskDag(plannedTasks, {
        runId,
        allowedExistingTaskIds,
        forbiddenTaskIds,
      });
    }

    const roster =
      project && this.botStore
        ? (
            await this.buildProjectRoster(project.tenantId, project.projectId)
          ).filter((b) => !b.paused)
        : [];

    // Mutate Run and replace tasks ONLY after DAG validation & roster loading succeed
    let run = existingRun;
    if (!run) {
      run = {
        runId,
        tenantId: input.tenantId || DEFAULT_TENANT_ID,
        workspaceId: input.workspaceId || "workspace-demo",
        title: goal.slice(0, 72),
        goal,
        repository: repoRoot,
        baseBranch: baseRef,
        status: "active",
        runtimeMode: "live",
        reworkCount: 0,
        maxReworkAttempts,
        autoMerge,
        autoSchedule,
        ...(mountedAssetIds ? { mountedAssetIds } : {}),
        ...(disableExperienceInjection
          ? { disableExperienceInjection: true }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      this.runs.set(runId, run);
      this.mailbox.set(runId, []);
    } else {
      if (!hasDispatches) {
        for (const [tid, t] of [...this.tasks.entries()]) {
          if (t.runId === runId) {
            this.tasks.delete(tid);
          }
        }
      }
      run.goal = goal;
      run.repository = repoRoot;
      run.baseBranch = baseRef;
      run.maxReworkAttempts = maxReworkAttempts;
      run.autoMerge = autoMerge;
      run.autoSchedule = autoSchedule;
      if (mountedAssetIds) {
        run.mountedAssetIds = mountedAssetIds;
      }
      if (disableExperienceInjection !== undefined) {
        run.disableExperienceInjection = disableExperienceInjection;
      }
      run.updatedAt = now;
    }

    if (
      Boolean(project) ||
      (typeof input.repoRoot === "string" && Boolean(input.repoRoot.trim()))
    ) {
      this.explicitRepoRuns.add(runId);
    }
    if (project)
      Object.assign(run, {
        projectId: project.projectId,
        projectName: project.name,
        repoUrl: project.repoUrl,
      });
    run.publishBranch = (input.publishBranch ?? run.publishBranch) === true;

    const requested = roster.find((b) => b.slug === input.assignedBotSlug);
    const lead = roster.find((b) => b.isPrimarySuperAgent);
    const specialists = roster.filter((b) => b.teamRole === "specialist");
    const reviewer =
      roster.find((b) => b.isPrimaryQaReviewer) ??
      roster.find((b) => b.teamRole === "qa_reviewer");
    if (lead) plannerSource = "super_agent_bot";
    let next = 0;
    for (const task of plannedTasks) {
      task.runId = runId;
      task.nestedDepth = 0;
      task.reviewStatus = "not_required";
      if (lead || requested) {
        const member =
          requested ??
          (isReviewTask(task)
            ? reviewer
            : specialists.length
              ? specialists[next++ % specialists.length]
              : undefined);
        if (member)
          Object.assign(task, {
            assignedBotId: member.botId,
            assignedBotAddress: member.address,
            preferredDialect: member.dialect,
          });
      }
      this.tasks.set(task.taskId, task);
    }

    this.recordMail({
      runId,
      from: "planner",
      to: "coordinator",
      type: "status",
      subject: `Planned ${plannedTasks.length}-stage DAG (${plannerSource})`,
      body: `Goal: ${goal}\nRepo: ${repoRoot} (${baseRef})\nGate: ${defaultGateCommand}\nAutoMerge: ${autoMerge}, AutoSchedule: ${autoSchedule}, MaxRework: ${maxReworkAttempts}`,
      wakesRecipient: false,
    });

    this.recomputeDagAndRunStatus(runId);
    await this.persistRun(runId);

    if (autoSchedule) {
      await this.scheduler.tick({ runId, trigger: "run_planned" });
    }

    const snapshot = this.getPersistedRunSnapshot(runId)!;
    this.broadcastUpdate(
      "orchestration.updated",
      {
        runId,
        reason: "run_planned",
        plannerSource,
        plannedTaskCount: plannedTasks.length,
        snapshot,
      },
      run.tenantId,
    );

    return {
      ok: true,
      runId,
      plannerSource,
      superAgentBotId: lead?.botId,
      plannedTasks: snapshot.tasks.filter((t) =>
        plannedTasks!.some((p) => p.taskId === t.taskId),
      ),
      snapshot,
    };
  }

  async startDispatch(
    input: StartDispatchInput & {
      excludeNodeIds?: string[];
      promptContext?: string;
      reworkAttempt?: number;
    },
  ): Promise<PersistedWorkerDispatch> {
    return this.startDispatchInternal(input);
  }

  private async startDispatchInternal(
    input: StartDispatchInput & {
      excludeNodeIds?: string[];
      promptContext?: string;
      reworkAttempt?: number;
    },
    internalOpts?: { internalReworkAttempt?: number },
  ): Promise<PersistedWorkerDispatch> {
    const run = this.runs.get(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);
    const task = this.tasks.get(input.taskId);
    if (!task || task.runId !== input.runId) {
      throw new Error(`Task not found in run: ${input.taskId}`);
    }
    if (
      input.agentDialect !== undefined &&
      !isAgentDialectId(input.agentDialect)
    ) {
      throw new ProjectError(400, "Invalid agentDialect");
    }

    // Per-task single-writer lock acquired synchronously BEFORE any await
    if (
      this.inFlightTaskDispatches.has(task.taskId) ||
      this.processingTaskTermination.has(task.taskId)
    ) {
      throw new TeamError(
        409,
        "TASK_LEASE_CONFLICT",
        `Task "${task.taskId}" already has an active dispatch transaction`,
      );
    }
    this.inFlightTaskDispatches.add(task.taskId);

    try {
      const project = await this.activeProject(run.tenantId, run.projectId);
      const tenant = run.tenantId ?? DEFAULT_TENANT_ID;
      const limit =
        project?.dailyTokenBudget ?? this.budgetService.getBudget(tenant);
      if (
        limit !== undefined &&
        this.budgetService.snapshot(tenant).tokensUsed >= limit
      )
        throw new TeamError(
          429,
          "DAILY_BUDGET_EXCEEDED",
          "Daily token budget exceeded",
        );

      if (task.reviewStatus === "pending_review") {
        throw new TeamError(409, "TASK_LEASE_CONFLICT", "Review pending");
      }

      for (const existingDisp of this.dispatches.values()) {
        if (existingDisp.taskId !== task.taskId) continue;
        if (
          existingDisp.status === "working" ||
          existingDisp.status === "waiting_reply" ||
          this.completing.has(existingDisp.dispatchId) ||
          this.pendingTerminalCommits.has(existingDisp.dispatchId)
        ) {
          throw new TeamError(
            409,
            "TASK_LEASE_CONFLICT",
            `Task "${task.taskId}" already has an active lease (${existingDisp.dispatchId})`,
          );
        }
        if (
          existingDisp.status === "lost" ||
          existingDisp.liveness === "unverifiable"
        ) {
          throw new TeamError(
            409,
            "TASK_LEASE_CONFLICT",
            `Task "${task.taskId}" has an unconfirmed lost lease (${existingDisp.dispatchId})`,
          );
        }
      }

      if (
        [...this.needsYou.values()].some(
          (n) => n.taskId === task.taskId && n.status === "open",
        )
      ) {
        throw new TeamError(
          409,
          "TASK_LEASE_CONFLICT",
          `Task "${task.taskId}" has an open decision item awaiting resolution`,
        );
      }

      const unmetDeps = task.dependsOn.filter(
        (depId) =>
          this.tasks.get(depId)?.status !== "settled" ||
          this.hasPendingTerminalCommitForTask(depId),
      );
      if (unmetDeps.length > 0) {
        throw new Error(
          `DAG gate blocked: upstream dependencies not settled (${unmetDeps.join(", ")})`,
        );
      }

      const bot = await this.resolveBot(
        run.tenantId,
        run.projectId,
        input.assignedBotId !== undefined ||
          input.assignedBotAddress !== undefined
          ? input
          : task,
      );
      const requestedNodeId =
        typeof input.nodeId === "string" && input.nodeId.trim()
          ? input.nodeId.trim()
          : undefined;

      const agentDialect =
        bot?.dialect ?? input.agentDialect ?? task.preferredDialect;
      const effectivePriority: DispatchPriority =
        input.priority ?? task.priority ?? "normal";
      const grantFor = (id: string) => this.nodeBridge?.getGrant(id);
      const requestedMode = input.worktreeMode ?? task.worktreeMode;
      const wantsPublish = Boolean(
        (task.spec as TaskSpec & { publishBranch?: boolean }).publishBranch ??
          run.publishBranch,
      );

      // Validate explicit nodeId uniformly before mutating task fields or assembling external state
      if (requestedNodeId) {
        if (!this.nodeBridge) {
          throw new Error(
            `NODE_OFFLINE: Execution node "${requestedNodeId}" is not connected to /ws/node-bridge.`,
          );
        }
        const explicitNode = this.nodeBridge.getNode(requestedNodeId);
        if (explicitNode && !isSameTenant(explicitNode.tenantId, tenant)) {
          throw new TeamError(
            403,
            "NODE_FORBIDDEN",
            `Execution node "${requestedNodeId}" is not authorized for tenant`,
          );
        }
        if (explicitNode?.credentialRevoked) {
          throw new TeamError(
            403,
            "NODE_CREDENTIAL_REVOKED",
            `Execution node "${requestedNodeId}" credential is revoked`,
          );
        }
        if (!explicitNode || !this.nodeBridge.isConnected(requestedNodeId)) {
          throw new Error(
            `NODE_OFFLINE: Execution node "${requestedNodeId}" is not connected to /ws/node-bridge.`,
          );
        }
        const grant = grantFor(requestedNodeId);
        if (grant && !isSameTenant(grant.tenantId, tenant)) {
          throw new TeamError(
            403,
            "NODE_FORBIDDEN",
            `Execution node "${requestedNodeId}" grant belongs to another tenant`,
          );
        }
        const hasExplicitRepo =
          Boolean(project) ||
          Boolean(input.repoRoot && input.repoRoot.trim()) ||
          run.repository !== "ai-future-city" ||
          this.explicitRepoRuns.has(run.runId);
        const targetRepoForValidation =
          input.repoRoot?.trim() ||
          (hasExplicitRepo ? run.repository : undefined);
        if (project) {
          if (
            !explicitNode.capabilities.supportsWorktree ||
            project.status !== "active" ||
            !isSameTenant(explicitNode.tenantId, project.tenantId) ||
            (grant && !isSameTenant(grant.tenantId, project.tenantId)) ||
            (grant?.allowedProjectIds &&
              !grant.allowedProjectIds.includes(project.projectId)) ||
            (project.accessPolicy === "allowlist" &&
              !project.allowedNodeIds.includes(explicitNode.nodeId)) ||
            (project.accessPolicy === "team_only" &&
              (!project.teamId || grant?.teamId !== project.teamId))
          ) {
            throw new TeamError(
              403,
              "NODE_NOT_AUTHORIZED",
              "Node not authorized or unavailable",
            );
          }
          if (
            !repoRootMatchesNode(
              targetRepoForValidation || project.slug,
              explicitNode.repoRoots,
            ) &&
            !(
              project.repoUrl &&
              explicitNode.capabilities.supportsEphemeralMirror === true
            )
          ) {
            throw new TeamError(
              403,
              "NODE_NOT_AUTHORIZED",
              "Node repository whitelist does not match project",
            );
          }
        } else {
          const isLegacyDefaultOpenClaw =
            explicitNode.hostType === "openclaw" &&
            explicitNode.repoRoots.length === 0 &&
            (!targetRepoForValidation ||
              targetRepoForValidation === "ai-future-city");
          if (
            targetRepoForValidation &&
            !isLegacyDefaultOpenClaw &&
            !repoRootMatchesNode(
              targetRepoForValidation,
              explicitNode.repoRoots,
            )
          ) {
            throw new TeamError(
              403,
              "NODE_REPO_NOT_ALLOWED",
              `Execution node "${requestedNodeId}" does not allow repository "${targetRepoForValidation}"`,
            );
          }
        }
        if (explicitNode.status === "draining") {
          throw new TeamError(
            409,
            "NODE_DRAINING",
            `Execution node "${requestedNodeId}" is draining`,
          );
        }
        const effectiveExplicitMode = resolveEffectiveWorktreeMode(
          requestedMode,
          {
            isNegotiatedHarnessNode:
              explicitNode.capabilities.harnessVersion === 1,
            hasProject: Boolean(project),
            wantsPublish,
          },
        );
        if (
          effectiveExplicitMode !== "current" &&
          explicitNode.capabilities.supportsWorktree === false
        ) {
          throw new TeamError(
            400,
            "NODE_CAPABILITY_MISMATCH",
            `Execution node "${requestedNodeId}" does not support isolated worktrees`,
          );
        }
        if (!explicitNode.capabilities.dialects.includes(agentDialect)) {
          throw new TeamError(
            400,
            "NODE_CAPABILITY_MISMATCH",
            `Execution node "${requestedNodeId}" does not support dialect "${agentDialect}"`,
          );
        }
        const explicitMaxSlots = Math.min(
          MAX_NODE_SLOTS,
          Math.max(1, explicitNode.maxSlots),
        );
        if (explicitNode.activeSlots >= explicitMaxSlots) {
          throw new TeamError(
            409,
            "NODE_SLOT_FULL",
            `Execution node "${requestedNodeId}" has no free execution slots (${explicitNode.activeSlots}/${explicitMaxSlots})`,
          );
        }
      }

      let parentRestriction: ParentCapabilityRestriction | undefined;
      if (task.spawnedByDispatchId) {
        const parentDispatch = this.dispatches.get(task.spawnedByDispatchId);
        const parentManifest = parentDispatch?.capabilityManifest ?? {
          items: [],
          mcpIds: [],
          skillIds: [],
          resolvedAt: 0,
        };
        const explicitAssetIds =
          input.mountedAssetIds !== undefined
            ? input.mountedAssetIds
            : this.explicitSubagentAssetTasks.has(task.taskId) ||
                task.mountedAssetIds !== undefined
              ? task.mountedAssetIds
              : undefined;
        const botSwitched = Boolean(
          bot?.botId !== parentDispatch?.assignedBotId,
        );
        parentRestriction = {
          parentManifest,
          explicitAssetIds,
          inheritParentManifestItems: !explicitAssetIds && !botSwitched,
        };
      }

      const taskAssets = task.mountedAssetIds ?? run.mountedAssetIds;
      const overrides = task.spawnedByDispatchId
        ? (input.mountedAssetIds ?? task.mountedAssetIds)
        : input.mountedAssetIds
          ? {
              mcpIds: [
                ...new Set([
                  ...(taskAssets?.mcpIds ?? []),
                  ...(input.mountedAssetIds.mcpIds ?? []),
                ]),
              ],
              skillIds: [
                ...new Set([
                  ...(taskAssets?.skillIds ?? []),
                  ...(input.mountedAssetIds.skillIds ?? []),
                ]),
              ],
            }
          : taskAssets;
      const { mountedAssets, capabilityManifest, effectiveMountedAssetIds } =
        await assembleCapabilities(
          this.assetsStore,
          tenant,
          project,
          bot,
          overrides,
          parentRestriction,
        );
      const teamFields = {
        nestedDepth: task.nestedDepth ?? 0,
        parentDispatchId: task.spawnedByDispatchId,
        capabilityManifest,
      };
      if (input.mountedAssetIds) {
        task.mountedAssetIds = overrides;
        if (task.spawnedByDispatchId) {
          this.explicitSubagentAssetTasks.add(task.taskId);
        }
      }
      if (input.priority) {
        task.priority = input.priority;
      }

      let targetNodeId = requestedNodeId;

      // Auto-select best eligible online node via idle-aware scheduler scoring when nodeId is omitted
      if (!targetNodeId && this.nodeBridge && (bot || !input.allowSimulated)) {
        const onlineNodes = this.nodeBridge.listOnlineNodes({
          tenantId: tenant,
        });
        const realNodes = onlineNodes.filter(
          (n) => !this.nodeBridge!.isLegacyInbound(n.nodeId),
        );
        const hasExplicitRepo =
          Boolean(project) ||
          Boolean(input.repoRoot && input.repoRoot.trim()) ||
          run.repository !== "ai-future-city" ||
          this.explicitRepoRuns.has(run.runId);
        const candidateRepo =
          (input.repoRoot && input.repoRoot.trim()) ||
          (hasExplicitRepo ? run.repository : undefined);
        const pickCandidate = (pool: typeof onlineNodes) =>
          pickBestNode(
            {
              ...task,
              preferredDialect: agentDialect,
              priority: effectivePriority,
              worktreeMode: requestedMode,
            },
            pool,
            {
              tenantId: tenant,
              repoRoot: candidateRepo,
              project,
              grantFor,
              bot,
              excludeNodeIds: input.excludeNodeIds,
            },
          );
        const best = pickCandidate(realNodes) ?? pickCandidate(onlineNodes);
        if (best) {
          targetNodeId = best.nodeId;
        } else if (!project && effectivePriority !== "idle") {
          // Manual non-idle fallback onto user_active_busy hosts ONLY when tenant, grant, dialect, worktree, repo & slots all match
          const fallbackCandidates = onlineNodes.filter((n) => {
            if (n.credentialRevoked || n.status === "draining") return false;
            if (!isSameTenant(n.tenantId, tenant)) return false;
            if (input.excludeNodeIds?.includes(n.nodeId)) return false;
            const grant = grantFor(n.nodeId);
            if (grant && !isSameTenant(grant.tenantId, tenant)) return false;
            const maxSlots = Math.min(MAX_NODE_SLOTS, Math.max(1, n.maxSlots));
            if (n.activeSlots >= maxSlots) return false;
            const avail = resolveEffectiveAvailability(n);
            if (avail !== "idle_ready" && avail !== "user_active_busy") {
              return false;
            }
            const effMode = resolveEffectiveWorktreeMode(requestedMode, {
              isNegotiatedHarnessNode: n.capabilities.harnessVersion === 1,
              hasProject: false,
              wantsPublish,
            });
            if (
              effMode !== "current" &&
              n.capabilities.supportsWorktree === false
            ) {
              return false;
            }
            if (!n.capabilities.dialects.includes(agentDialect)) {
              return false;
            }
            const isLegacyDefaultOpenClaw =
              n.hostType === "openclaw" &&
              n.repoRoots.length === 0 &&
              candidateRepo === "ai-future-city";
            if (
              candidateRepo &&
              !isLegacyDefaultOpenClaw &&
              !repoRootMatchesNode(candidateRepo, n.repoRoots)
            ) {
              return false;
            }
            return true;
          });
          if (fallbackCandidates.length > 0 && !bot?.paused) {
            const preferredFallback =
              fallbackCandidates.find(
                (n) => !this.nodeBridge!.isLegacyInbound(n.nodeId),
              ) ?? fallbackCandidates[0]!;
            targetNodeId = preferredFallback.nodeId;
          }
        }

        // Distinguish slot exhaustion from authorization absence when matching authorized nodes exist at full capacity
        if (!targetNodeId && onlineNodes.length > 0) {
          const matchingIfUnfull = onlineNodes.some((n) => {
            if (n.activeSlots < Math.min(MAX_NODE_SLOTS, Math.max(1, n.maxSlots))) {
              return false;
            }
            const probeNode = {
              ...n,
              activeSlots: 0,
              availability:
                n.availability === "slot_full" ? "idle_ready" : n.availability,
            };
            return Boolean(
              pickBestNode(
                {
                  ...task,
                  preferredDialect: agentDialect,
                  priority:
                    !project && effectivePriority === "normal"
                      ? "urgent"
                      : effectivePriority,
                  worktreeMode: requestedMode,
                },
                [probeNode],
                {
                  tenantId: tenant,
                  repoRoot: candidateRepo,
                  project,
                  grantFor,
                  bot,
                  excludeNodeIds: input.excludeNodeIds,
                },
              ),
            );
          });
          if (matchingIfUnfull) {
            throw new TeamError(
              409,
              "NODE_SLOT_FULL",
              "All eligible execution nodes have reached maximum slot capacity",
            );
          }
        }
      }

      const now = Date.now();
      const dispatchId = `disp-${randomUUID().slice(0, 8)}`;
      if (project && !targetNodeId && (bot || !input.allowSimulated))
        throw new ProjectError(403, "No authorized node");

      const targetNodeSummary =
        targetNodeId && this.nodeBridge
          ? this.nodeBridge.getNode(targetNodeId)
          : undefined;
      const inboundTargetId =
        targetNodeId && this.nodeBridge?.isLegacyInbound(targetNodeId)
          ? targetNodeId
          : undefined;
      const isNegotiatedHarnessNode =
        targetNodeSummary?.capabilities.harnessVersion === 1;
      const mode = resolveEffectiveWorktreeMode(requestedMode, {
        isNegotiatedHarnessNode,
        hasProject: Boolean(project),
        wantsPublish,
      });
      const slug = slugify(task.title);
      const defaultBranchName =
        mode === "current"
          ? run.baseBranch
          : `wt/${run.runId.replace(/^run-/, "")}-${slug}-${dispatchId.slice(-4)}`;
      const hostPlacement = input.hostPlacement ?? "local";

      const queuedReworkContext = this.pendingReworkPrompts.get(task.taskId);
      if (queuedReworkContext) {
        this.pendingReworkPrompts.delete(task.taskId);
      }
      const persistedReworkContext =
        !input.promptContext &&
        !queuedReworkContext &&
        (task.reworkCount ?? 0) > 0
          ? [...(this.mailbox.get(run.runId) ?? [])]
              .reverse()
              .find(
                (m) =>
                  m.taskId === task.taskId &&
                  m.type === "escalation" &&
                  typeof m.body === "string" &&
                  m.body.startsWith("[AUTO-QA REWORK"),
              )?.body
          : undefined;
      const extraPromptContext =
        input.promptContext ??
        queuedReworkContext ??
        persistedReworkContext ??
        (task.reviewStatus === "changes_requested"
          ? task.reviewFeedback
          : undefined);
      const effectiveReworkAttempt =
        internalOpts?.internalReworkAttempt ??
        ((task.reworkCount ?? 0) > 0 ? task.reworkCount : undefined);
      const effectiveDisableExp = Boolean(
        input.disableExperienceInjection ??
          task.disableExperienceInjection ??
          run.disableExperienceInjection,
      );
      if (input.disableExperienceInjection !== undefined) {
        task.disableExperienceInjection = input.disableExperienceInjection;
      }

      // Pre-dispatch Experience Recall & Context Assembly (BM25 + Subword Vector Hybrid Search)
      // Exclude same-run entries so raw upstream summaries/gateCommands never bypass [Upstream receipts].
      let recalledHits: ExperienceSearchHit[] = [];
      let mountedExperiences: MountedExperienceItem[] | undefined;
      let injectedExperienceIds: string[] | undefined;
      let experiencePromptBlock: string | undefined;

      if (!effectiveDisableExp && this.experienceStore) {
        const repoForSearch =
          (input.repoRoot && input.repoRoot.trim()) || run.repository;
        try {
          const rawHits = await this.experienceStore.search({
            tenantId: tenant,
            query: `${task.title} ${task.spec.target}`,
            repo: repoForSearch,
            dialect: agentDialect,
            topK: 10,
            recordHit: false,
          });
          recalledHits = rawHits
            .filter(
              (h) =>
                h.entry.sourceRunId !== run.runId &&
                (!h.entry.sourceTaskId ||
                  this.tasks.get(h.entry.sourceTaskId)?.runId !== run.runId) &&
                (!h.entry.sourceDispatchId ||
                  this.dispatches.get(h.entry.sourceDispatchId)?.runId !==
                    run.runId),
            )
            .slice(0, 3);
          for (const hit of recalledHits) {
            try {
              hit.entry = await this.experienceStore.recordHit(hit.entry.id);
            } catch {
              // ignore hit recording failure
            }
          }
          if (recalledHits.length > 0) {
            mountedExperiences = recalledHits.map((h) =>
              toMountedExperienceItem(h.entry, h.score),
            );
            injectedExperienceIds = recalledHits.map((h) => h.entry.id);
            experiencePromptBlock =
              formatHistoricalExperiencePromptBlock(recalledHits);
            task.injectedExperienceIds = [
              ...new Set([
                ...(task.injectedExperienceIds ?? []),
                ...injectedExperienceIds,
              ]),
            ];
          }
        } catch (err) {
          console.warn(
            "[gateway:orchestrator] Pre-dispatch experience search failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // Path A: Real execution over `/ws/node-bridge`
      if (targetNodeId && !inboundTargetId && this.nodeBridge) {
        const nodeSummary = this.nodeBridge.getNode(targetNodeId);
        if (!nodeSummary || !this.nodeBridge.isConnected(targetNodeId)) {
          throw new Error(
            `NODE_OFFLINE: Execution node "${targetNodeId}" is not connected.`,
          );
        }

        const targetRoot = input.repoRoot?.trim() || run.repository;
        const mirror = Boolean(
          project && !repoRootMatchesNode(targetRoot, nodeSummary.repoRoots),
        );

        const effectiveRepoRoot = project
          ? mirror || targetRoot.startsWith("/")
            ? targetRoot
            : nodeSummary.repoRoots.find((root) =>
                repoRootMatchesNode(targetRoot, [root]),
              )!
          : (input.repoRoot && input.repoRoot.trim()) ||
            (run.repository.startsWith("/") ? run.repository : undefined) ||
            nodeSummary.repoRoots.find(
              (r) => r === run.repository || r.endsWith(`/${run.repository}`),
            ) ||
            nodeSummary.repoRoots[0] ||
            run.repository;

        if (
          hasPreProvisionCurrentWorktreeConflict({
            dispatches: this.dispatches.values(),
            nodeId: targetNodeId,
            repoRoot: effectiveRepoRoot,
            mode,
          })
        ) {
          throw new TeamError(
            409,
            "TASK_LEASE_CONFLICT",
            `Primary working tree "${effectiveRepoRoot}" on "${targetNodeId}" already has an active writer`,
          );
        }

        if (!this.nodeBridge.tryAcquireSlot(targetNodeId, dispatchId)) {
          throw new TeamError(
            409,
            "NODE_SLOT_FULL",
            `Execution node "${targetNodeId}" has no available execution slots`,
          );
        }

        const previous =
          task.reviewStatus === "changes_requested"
            ? [...this.dispatches.values()]
                .reverse()
                .find(
                  (d) =>
                    d.taskId === task.taskId &&
                    d.status === "exited" &&
                    d.worktreeLease.status === "active",
                )
            : undefined;
        const baseRef =
          previous?.nodeId === targetNodeId && previous
            ? previous.worktreeLease.branchName
            : run.baseBranch;
        let provisioned: {
          worktreePath: string;
          branchName: string;
          headSha: string;
        };
        try {
          provisioned = await this.nodeBridge.request(
            targetNodeId,
            "worktree.provision",
            {
              gitAuth: project ? mintScopedGitAuth(project) : undefined,
              dispatchId,
              ...(project ? { projectId: project.projectId } : {}),
              ...(mirror && project
                ? { repoUrl: project.repoUrl }
                : { repoRoot: effectiveRepoRoot }),
              baseRef,
              branchName: defaultBranchName,
              mode,
            },
          );
        } catch (err) {
          this.nodeBridge.releaseSlot(targetNodeId, dispatchId);
          throw err;
        }

        const provisionedBranch = provisioned.branchName || defaultBranchName;
        const worktreeConflict = findProvisionedWorktreeConflict({
          dispatches: this.dispatches.values(),
          currentDispatchId: dispatchId,
          nodeId: targetNodeId,
          repoRoot: effectiveRepoRoot,
          mode,
          worktreePath: provisioned.worktreePath,
          branchName: provisionedBranch,
          isNegotiatedHarnessNode,
        });
        if (worktreeConflict) {
          this.nodeBridge.releaseSlot(targetNodeId, dispatchId);
          throw new TeamError(
            409,
            "TASK_LEASE_CONFLICT",
            `Provisioned worktree or branch conflicts with active dispatch "${worktreeConflict.dispatchId}" on "${targetNodeId}"`,
          );
        }

        const fenceToken = this.issueNextTaskFenceToken(task.taskId);
        if (isNegotiatedHarnessNode) {
          this.negotiatedDispatchIds.add(dispatchId);
        }

        const sandboxBackend = nodeSummary.capabilities.sandboxBackends.includes(
          "seatbelt",
        )
          ? "seatbelt"
          : (nodeSummary.capabilities.sandboxBackends[0] ?? "process-guarded");

        const lease: WorktreeLease = {
          leaseId: `lease-${dispatchId.slice(5)}`,
          fenceToken,
          mode,
          branchName: provisionedBranch,
          worktreePath: provisioned.worktreePath,
          baseRef,
          hostPlacement,
          hostLabel: targetNodeId,
          status: "active",
          createdAt: now,
        };

        const dispatch: PersistedWorkerDispatch = {
          ...teamFields,
          dispatchId,
          runId: run.runId,
          taskId: task.taskId,
          ...(bot
            ? {
                assignedBotId: bot.botId,
                assignedBotAddress: formatBotAddress(bot.slug),
                routedViaFailover:
                  targetNodeId !== bot.primaryNodeId &&
                  bot.backupNodeIds.includes(targetNodeId),
              }
            : {}),
          assistantId: input.assistantId || targetNodeId,
          nodeId: targetNodeId,
          repoRoot: effectiveRepoRoot,
          runtimeMode: "live",
          agentDialect,
          effort: input.effort ?? bot?.effort ?? "high",
          priority: effectivePriority,
          ...(effectiveMountedAssetIds
            ? { mountedAssetIds: effectiveMountedAssetIds }
            : {}),
          ...(injectedExperienceIds ? { injectedExperienceIds } : {}),
          ...(effectiveDisableExp ? { disableExperienceInjection: true } : {}),
          ...(effectiveReworkAttempt !== undefined
            ? { reworkAttempt: effectiveReworkAttempt }
            : {}),
          harness: {
            hostType: normalizeNodeHostType(nodeSummary.hostType),
            sandboxBackend,
          },
          worktreeLease: lease,
          status: "working",
          liveness: "verified_alive",
          keepOpen: Boolean(input.keepOpen),
          followUpCount: 0,
          lastOutputSnippet: `Provisioned ${mode} worktree (${lease.branchName}) on ${targetNodeId} at ${lease.worktreePath}`,
          startedAt: now,
          updatedAt: now,
        };

        let slotHeld = true;
        try {
          if (bot)
            Object.assign(task, assignment(dispatch), {
              preferredDialect: bot.dialect,
            });
          if (task.reviewStatus === "approved")
            task.reviewStatus = "not_required";
          this.dispatches.set(dispatchId, dispatch);
          task.status = "dispatched";
          task.activeDispatchId = dispatchId;
          task.updatedAt = now;
          run.runtimeMode = "live";
          run.updatedAt = now;

          const upstreamReceiptsSection = buildUpstreamReceiptsPromptSection({
            runId: run.runId,
            task,
            tasksById: this.tasks,
            dispatches: this.dispatches.values(),
            targetNodeId,
            targetRepoRoot: effectiveRepoRoot,
            isEphemeralMirror: mirror,
          });

          const promptLines = [
            `[Run ${run.runId} | Task ${task.taskId} | Dispatch ${dispatchId}]`,
            `Title: ${task.title}`,
            `Target: ${task.spec.target}`,
            `Deliverable: ${task.spec.deliverable}`,
            `Constraints: ${task.spec.constraints.join("; ")}`,
            `Editable paths: ${task.spec.editablePaths.join(", ")}`,
            `Required Evidence: ${task.spec.requiredEvidence.join(", ")}`,
          ];
          if (upstreamReceiptsSection) {
            promptLines.push("", upstreamReceiptsSection);
          }
          if (project?.contextDocMd.trim())
            promptLines.push("", project.contextDocMd);
          if (extraPromptContext) {
            promptLines.push("", extraPromptContext);
          }
          if (experiencePromptBlock) {
            promptLines.push("", experiencePromptBlock);
          }
          let mountedBotHome;
          if (bot) {
            const { botId, slug, name, role, soulMd } = bot;
            const sameRunSourceSuffix = `${BOT_MEMORY_SOURCE_SEPARATOR}run:${run.runId}`;
            const crossRunMemoryMd = bot.memoryMd
              .split("\n")
              .filter((ln) => !ln.trimEnd().endsWith(sameRunSourceSuffix))
              .join("\n");
            const { lines, omitted } = loadedBotMemoryLines(
              redactBotMemorySecrets(crossRunMemoryMd),
              200,
            );
            const memoryMd = lines.join("\n");
            mountedBotHome = { botId, slug, name, role, soulMd, memoryMd };
            promptLines.push(
              "",
              "SOUL.md",
              soulMd,
              "MEMORY.md",
              memoryMd,
              botMemoryOmittedNote(omitted),
            );
          }
          const prompt = promptLines.join("\n");

          const gateCommand =
            input.gateCommand ||
            task.spec.gateCommand ||
            project?.defaultGateCommand ||
            task.spec.requiredEvidence[0] ||
            "pnpm typecheck && pnpm build";

          this.recordMail({
            runId: run.runId,
            taskId: task.taskId,
            dispatchId,
            from: "coordinator",
            to: `dispatch:${dispatchId}`,
            type: "status",
            subject:
              effectiveReworkAttempt !== undefined
                ? `Rework #${effectiveReworkAttempt}: ${task.title} -> ${targetNodeId}`
                : `Dispatch ${task.title} -> ${targetNodeId}`,
            body: `Node: ${targetNodeId}\nPriority: ${effectivePriority}\nWorktree: ${lease.worktreePath}\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}\nRequired Evidence: ${task.spec.requiredEvidence.join(", ")}${
              extraPromptContext ? `\n\n${extraPromptContext}` : ""
            }${experiencePromptBlock ? `\n\n${experiencePromptBlock}` : ""}`,
            wakesRecipient: false,
          });

          this.recomputeDagAndRunStatus(run.runId);
          await this.persistRun(run.runId);

          const sandboxPolicy = createDefaultSandboxPolicy(
            provisioned.worktreePath,
            {
              backend: sandboxBackend,
              outboundPolicy: project?.outboundAllowedDomains
                ? {
                    enforceAllowlist: true,
                    allowedDomains: project.outboundAllowedDomains,
                  }
                : undefined,
              resourceLimits:
                limit !== undefined ? { dailyTokenBudget: limit } : undefined,
            },
          );

          const art = task.pendingWipArtifactId
            ? await this.artifactStore?.getById(
                tenant,
                task.pendingWipArtifactId,
              )
            : null;
          const providerRoute = await this.providerRouter
            ?.resolveDispatchRoute({
              tenantId: tenant,
              dialect: agentDialect,
              node: nodeSummary,
            })
            .catch(() => undefined);
          const execRes = await this.nodeBridge.request(
            targetNodeId,
            "dispatch.execute",
            {
              dispatchId,
              runId: run.runId,
              taskId: task.taskId,
              ...(isNegotiatedHarnessNode ? { leaseToken: fenceToken } : {}),
              worktreePath: provisioned.worktreePath,
              dialect: agentDialect,
              prompt,
              capabilityManifest,
              teamRuntimeContext: {
                gatewayHttpUrl: this.gatewayHttpUrl,
                runId: run.runId,
                taskId: task.taskId,
                dispatchId,
                nestedDepth: teamFields.nestedDepth,
              },
              ...(mountedBotHome ? { mountedBotHome } : {}),
              ...(input.command ? { command: input.command } : {}),
              gateCommand,
              effort: dispatch.effort,
              priority: effectivePriority,
              ...(mountedAssets ? { mountedAssets } : {}),
              ...(mountedExperiences ? { mountedExperiences } : {}),
              sandboxPolicy,
              ...(providerRoute ? { providerRoute } : {}),
              resumeWipPatch: art
                ? {
                    artifactId: art.artifactId,
                    patch: art.content,
                    baseCommitSha: art.baseCommitSha,
                    uncommittedFiles: art.uncommittedFiles,
                    fromNodeId: art.sourceNodeId,
                  }
                : undefined,
            },
          );
          slotHeld = false;
          dispatch.sessionId = execRes.sessionId;
          if (dispatch.status === "working") {
            dispatch.lastOutputSnippet = `Executing on ${targetNodeId} (session ${execRes.sessionId}) in ${provisioned.worktreePath}`;
            dispatch.updatedAt = Date.now();
          }
          await this.persistRun(run.runId);
        } catch (err) {
          if (slotHeld) {
            this.nodeBridge.releaseSlot(targetNodeId, dispatchId);
          }
          if (mode !== "current") {
            await this.tryCleanupNodeWorktree(
              dispatch,
              "abandoned_cleaned",
              false,
            );
          }
          if (this.dispatches.has(dispatchId)) {
            await this.escalateDispatch({
              dispatchId,
              stopReason: "exited",
              detail: `dispatch.execute failed on ${targetNodeId}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          throw err;
        }

        await this.emitAudit({
          tenantId: tenant,
          category: "dispatch",
          action: "dispatch.started",
          severity: "info",
          actorId: "orchestrator",
          runId: run.runId,
          taskId: task.taskId,
          dispatchId,
          nodeId: targetNodeId,
          summary: `Dispatched task "${task.title}" (${agentDialect}) to node ${targetNodeId}`,
          metadata: {
            dialect: agentDialect,
            priority: effectivePriority,
            worktreeMode: mode,
            reworkAttempt: effectiveReworkAttempt ?? 0,
            fenceToken,
          },
        });

        if (previous && !previous.keepOpen && previous.nodeId === targetNodeId) {
          await this.tryCleanupNodeWorktree(
            previous,
            "abandoned_cleaned",
            false,
          );
          await this.persistRun(run.runId);
        }
        if (mountedAssets) {
          const mountedCount =
            mountedAssets.mcpServers.length + mountedAssets.skills.length;
          if (mountedCount > 0) {
            await this.emitAudit({
              tenantId: tenant,
              category: "asset",
              action: "asset.mounted",
              severity: "info",
              actorId: "orchestrator",
              runId: run.runId,
              taskId: task.taskId,
              dispatchId,
              nodeId: targetNodeId,
              summary: `Mounted ${mountedAssets.mcpServers.length} MCP server(s) and ${mountedAssets.skills.length} Skill(s) into .aifc-runtime/`,
              metadata: {
                mountedCount,
                mcpIds: mountedAssets.mcpServers.map((m) => m.id),
                skillIds: mountedAssets.skills.map((s) => s.id),
              },
            });
          }
        }

        if (injectedExperienceIds && injectedExperienceIds.length > 0) {
          await this.emitAudit({
            tenantId: tenant,
            category: "experience",
            action: "experience.injected",
            severity: "info",
            actorId: "orchestrator",
            runId: run.runId,
            taskId: task.taskId,
            dispatchId,
            nodeId: targetNodeId,
            summary: `Pre-dispatch injected ${injectedExperienceIds.length} anti-pitfall experience(s) into .aifc-runtime/EXPERIENCE.md`,
            metadata: {
              injectedExperienceIds,
              scores: recalledHits.map((h) => ({
                id: h.entry.id,
                score: h.score,
              })),
            },
          });
        }

        this.broadcastUpdate(
          "orchestration.updated",
          {
            runId: run.runId,
            reason: "dispatch_started",
            dispatch,
            snapshot: this.getPersistedRunSnapshot(run.runId),
          },
          run.tenantId,
        );
        return dispatch;
      }

      // Path B: Legacy OpenClaw or explicit simulated fallback (never silently fakes a commitSha)
      if (inboundTargetId) {
        if (
          !this.nodeBridge?.isConnected(inboundTargetId) ||
          !this.openClaw?.isEnabled()
        ) {
          throw new Error(
            `NODE_OFFLINE: Legacy OpenClaw inbound node "${inboundTargetId}" is offline or OpenClaw service is disabled.`,
          );
        }
        if (input.allowSimulated || agentDialect !== "openclaw") {
          throw new TeamError(
            400,
            "NODE_CAPABILITY_MISMATCH",
            `Legacy OpenClaw inbound node "${inboundTargetId}" requires live openclaw dialect execution.`,
          );
        }
      }
      const canTryOpenClaw = Boolean(
        inboundTargetId ||
          (!input.allowSimulated &&
            this.openClaw?.isEnabled() &&
            agentDialect === "openclaw"),
      );
      let runtimeMode: OrchestrationRuntimeMode = canTryOpenClaw
        ? "live"
        : "simulated";
      const worktreePath =
        mode === "current"
          ? `/workspace/${run.repository}`
          : `/tmp/${run.repository}-wt/${dispatchId}`;
      const fenceToken = this.issueNextTaskFenceToken(task.taskId);

      const lease: WorktreeLease = {
        leaseId: `lease-${dispatchId.slice(5)}`,
        fenceToken,
        mode,
        branchName: defaultBranchName,
        worktreePath,
        baseRef: run.baseBranch,
        hostPlacement,
        hostLabel: inboundTargetId
          ? inboundTargetId
          : canTryOpenClaw
            ? "openclaw-live-bridge"
            : "simulated-no-live-node",
        status: "active",
        createdAt: now,
      };

      const dispatch: PersistedWorkerDispatch = {
        ...teamFields,
        dispatchId,
        runId: run.runId,
        taskId: task.taskId,
        assistantId: input.assistantId || inboundTargetId || "local-openclaw-001",
        runtimeMode,
        agentDialect,
        effort: input.effort ?? "high",
        priority: effectivePriority,
        ...(effectiveMountedAssetIds
          ? { mountedAssetIds: effectiveMountedAssetIds }
          : {}),
        ...(injectedExperienceIds ? { injectedExperienceIds } : {}),
        ...(effectiveDisableExp ? { disableExperienceInjection: true } : {}),
        ...(effectiveReworkAttempt !== undefined
          ? { reworkAttempt: effectiveReworkAttempt }
          : {}),
        ...(canTryOpenClaw ? { harness: { hostType: "openclaw" } } : {}),
        worktreeLease: lease,
        status: "working",
        liveness: "verified_alive",
        keepOpen: Boolean(input.keepOpen),
        followUpCount: 0,
        lastOutputSnippet: canTryOpenClaw
          ? `Dispatched to OpenClaw (${lease.branchName})`
          : `[SIMULATED] No online execution node connected; worktree lease (${lease.branchName}) recorded in simulated mode`,
        startedAt: now,
        updatedAt: now,
      };

      if (canTryOpenClaw) {
        const upstreamOpenClawSection = buildUpstreamReceiptsPromptSection({
          runId: run.runId,
          task,
          tasksById: this.tasks,
          dispatches: this.dispatches.values(),
        });
        try {
          // Orchestration attempts must have distinct upstream sessions and idempotency keys.
          const exchangeId = `aifc-${run.runId}-${dispatchId}`;
          await this.openClaw!.dispatchTask({
            workspaceId: exchangeId,
            assistantId: inboundTargetId
              ? input.assistantId
              : dispatch.assistantId,
            ...(inboundTargetId ? { inboundTargetId } : {}),
            taskId: exchangeId,
            prompt: `[Task ${task.taskId} | Dispatch ${dispatchId}]\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}${
              upstreamOpenClawSection ? `\n\n${upstreamOpenClawSection}` : ""
            }${extraPromptContext ? `\n\n${extraPromptContext}` : ""}${
              experiencePromptBlock ? `\n\n${experiencePromptBlock}` : ""
            }`,
          });
        } catch (err) {
          if (inboundTargetId) {
            throw err;
          }
          runtimeMode = "simulated";
          dispatch.runtimeMode = "simulated";
          dispatch.harness = undefined;
          lease.hostLabel = "simulated-no-live-node";
          dispatch.lastOutputSnippet = `[SIMULATED] OpenClaw bridge offline (${
            err instanceof Error ? err.message : String(err)
          }); recorded in simulated mode`;
        }
      }

      if (task.reviewStatus === "approved") task.reviewStatus = "not_required";
      this.dispatches.set(dispatchId, dispatch);
      task.status = "dispatched";
      task.activeDispatchId = dispatchId;
      task.updatedAt = now;
      run.runtimeMode = runtimeMode;
      run.updatedAt = now;

      this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId,
        from: "coordinator",
        to: `dispatch:${dispatchId}`,
        type: "status",
        subject:
          effectiveReworkAttempt !== undefined
            ? `Rework #${effectiveReworkAttempt}: ${task.title}`
            : `Dispatch ${task.title}`,
        body: `Mode: ${runtimeMode}\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}\nRequired Evidence: ${task.spec.requiredEvidence.join(", ")}${
          extraPromptContext ? `\n\n${extraPromptContext}` : ""
        }${experiencePromptBlock ? `\n\n${experiencePromptBlock}` : ""}`,
        wakesRecipient: false,
      });

      this.recomputeDagAndRunStatus(run.runId);
      await this.persistRun(run.runId);

      await this.emitAudit({
        tenantId: tenant,
        category: "dispatch",
        action: "dispatch.started",
        severity: "info",
        actorId: "orchestrator",
        runId: run.runId,
        taskId: task.taskId,
        dispatchId,
        summary: `Dispatched task "${task.title}" (${agentDialect}, mode=${runtimeMode})`,
        metadata: {
          dialect: agentDialect,
          runtimeMode,
          priority: effectivePriority,
          reworkAttempt: effectiveReworkAttempt ?? 0,
          fenceToken,
        },
      });

      if (effectiveMountedAssetIds) {
        const mountedCount =
          (effectiveMountedAssetIds.mcpIds?.length ?? 0) +
          (effectiveMountedAssetIds.skillIds?.length ?? 0);
        if (mountedCount > 0) {
          await this.emitAudit({
            tenantId: tenant,
            category: "asset",
            action: "asset.mounted",
            severity: "info",
            actorId: "orchestrator",
            runId: run.runId,
            taskId: task.taskId,
            dispatchId,
            summary: `Recorded ${mountedCount} mounted enterprise asset reference(s) for dispatch ${dispatchId}`,
            metadata: {
              mountedCount,
              mcpIds: effectiveMountedAssetIds.mcpIds ?? [],
              skillIds: effectiveMountedAssetIds.skillIds ?? [],
            },
          });
        }
      }

      if (injectedExperienceIds && injectedExperienceIds.length > 0) {
        await this.emitAudit({
          tenantId: tenant,
          category: "experience",
          action: "experience.injected",
          severity: "info",
          actorId: "orchestrator",
          runId: run.runId,
          taskId: task.taskId,
          dispatchId,
          summary: `Pre-dispatch injected ${injectedExperienceIds.length} anti-pitfall experience(s) into prompt context`,
          metadata: {
            injectedExperienceIds,
            scores: recalledHits.map((h) => ({
              id: h.entry.id,
              score: h.score,
            })),
          },
        });
      }
      this.broadcastUpdate(
        "orchestration.updated",
        {
          runId: run.runId,
          reason: "dispatch_started",
          dispatch,
          snapshot: this.getPersistedRunSnapshot(run.runId),
        },
        run.tenantId,
      );
      return dispatch;
    } finally {
      this.inFlightTaskDispatches.delete(task.taskId);
    }
  }

  /**
   * Handles asynchronous events (`dispatch.log`, `dispatch.needs_you`, `dispatch.completed`,
   * `dispatch.failed`, `node.preempted`) emitted by a host connected over `/ws/node-bridge`.
   */
  async handleNodeEvent(nodeId: string, frame: NodeEventFrame): Promise<void> {
    const preLookup = this.dispatches.get(frame.data.dispatchId);
    const serialKey =
      preLookup?.taskId ?? `orphan:${nodeId}:${frame.data.dispatchId}`;
    return this.enqueueTaskSerial(serialKey, () =>
      this.handleNodeEventSerial(nodeId, frame),
    );
  }

  private async handleNodeEventSerial(
    nodeId: string,
    frame: NodeEventFrame,
  ): Promise<void> {
    const isTerminal =
      frame.event === "dispatch.completed" ||
      frame.event === "dispatch.failed" ||
      frame.event === "node.preempted";
    const hasEventIdField = isTerminal && frame.data.eventId !== undefined;
    const rawEventId =
      hasEventIdField && typeof frame.data.eventId === "string"
        ? frame.data.eventId.trim()
        : undefined;
    if (hasEventIdField && !rawEventId) {
      return;
    }

    const senderNode = this.nodeBridge?.getNode(nodeId);
    const senderConnected = this.nodeBridge
      ? this.nodeBridge.isConnected(nodeId)
      : false;
    const senderNegotiated = this.nodeBridge
      ? this.nodeBridge.isHarnessNegotiated(nodeId)
      : false;

    const owner = this.dispatches.get(frame.data.dispatchId);
    if (!owner) {
      if (isTerminal && rawEventId && senderConnected && senderNegotiated) {
        const candidateRun = this.runs.get(frame.data.runId);
        if (
          !candidateRun ||
          (senderNode &&
            isSameTenant(
              senderNode.tenantId,
              candidateRun.tenantId ?? DEFAULT_TENANT_ID,
            ))
        ) {
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: false,
          });
        }
      }
      return;
    }

    const task = this.tasks.get(owner.taskId);
    const run = this.runs.get(owner.runId);
    const runTenant = run?.tenantId ?? DEFAULT_TENANT_ID;

    // Strict tenant & node connection authorization
    if (owner.nodeId) {
      if (this.nodeBridge) {
        if (!senderConnected || !senderNode || senderNode.credentialRevoked) {
          return;
        }
        if (run && !isSameTenant(senderNode.tenantId, runTenant)) {
          return;
        }
      }
      if (owner.nodeId !== nodeId) {
        if (
          isTerminal &&
          rawEventId &&
          senderConnected &&
          senderNegotiated &&
          (!run || (senderNode && isSameTenant(senderNode.tenantId, runTenant)))
        ) {
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: false,
          });
        }
        return;
      }
    } else if (senderNode || senderConnected) {
      if (
        isTerminal &&
        rawEventId &&
        senderConnected &&
        senderNegotiated &&
        (!run || (senderNode && isSameTenant(senderNode.tenantId, runTenant)))
      ) {
        this.nodeBridge?.sendEventAck(nodeId, {
          eventId: rawEventId,
          accepted: false,
        });
      }
      return;
    }

    // Negotiation state consistency
    const requiresNegotiated =
      this.negotiatedDispatchIds.has(owner.dispatchId) || senderNegotiated;
    if (this.negotiatedDispatchIds.has(owner.dispatchId) && !senderNegotiated) {
      return;
    }

    // Exact dispatchId / nodeId / runId / taskId / leaseToken identity verification BEFORE duplicate ACK
    const expectedToken = owner.worktreeLease.fenceToken;
    const tokenMatchesOwner = requiresNegotiated
      ? typeof frame.data.leaseToken === "number" &&
        expectedToken !== undefined &&
        frame.data.leaseToken === expectedToken
      : frame.data.leaseToken === undefined ||
        (expectedToken !== undefined &&
          frame.data.leaseToken === expectedToken);
    const taskIdValid =
      frame.data.taskId === undefined
        ? frame.event === "dispatch.log" && !requiresNegotiated
        : frame.data.taskId === owner.taskId;
    const dataNodeIdValid =
      !("nodeId" in frame.data) ||
      frame.data.nodeId === undefined ||
      frame.data.nodeId === nodeId;

    if (
      frame.data.runId !== owner.runId ||
      !taskIdValid ||
      !dataNodeIdValid ||
      !tokenMatchesOwner
    ) {
      if (isTerminal && rawEventId && senderNegotiated) {
        this.nodeBridge?.sendEventAck(nodeId, {
          eventId: rawEventId,
          accepted: false,
        });
      }
      return;
    }

    const pendingCommit = this.pendingTerminalCommits.get(owner.dispatchId);
    if (pendingCommit) {
      if (!isTerminal) {
        return;
      }
      const matchesPending =
        pendingCommit.nodeId === nodeId &&
        isSameTenant(pendingCommit.tenantId, runTenant) &&
        (!senderNode ||
          isSameTenant(senderNode.tenantId, pendingCommit.tenantId)) &&
        pendingCommit.runId === frame.data.runId &&
        pendingCommit.taskId === owner.taskId &&
        pendingCommit.dispatchId === owner.dispatchId &&
        pendingCommit.leaseToken === expectedToken &&
        pendingCommit.event === frame.event &&
        pendingCommit.eventId === rawEventId;
      if (!matchesPending) {
        if (rawEventId && senderNegotiated) {
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: false,
          });
        }
        return;
      }
      await this.commitPendingTerminal(
        owner,
        pendingCommit,
        nodeId,
        rawEventId,
      );
      return;
    }

    // Idempotent duplicate terminal eventId check AFTER verifying nodeId/runId/taskId/leaseToken identity
    if (isTerminal && rawEventId) {
      const pendingOnOtherDispatch = [
        ...this.pendingTerminalCommits.values(),
      ].find(
        (p) =>
          p.nodeId === nodeId &&
          p.eventId === rawEventId &&
          p.dispatchId !== owner.dispatchId,
      );
      const acceptedForDispatch = pendingOnOtherDispatch
        ? pendingOnOtherDispatch.dispatchId
        : !this.pendingTerminalCommits.has(owner.dispatchId) &&
            owner.harness?.eventId === rawEventId
          ? owner.dispatchId
          : this.acceptedTerminalEvents.get(`${nodeId}:${rawEventId}`);
      if (acceptedForDispatch !== undefined) {
        if (acceptedForDispatch === owner.dispatchId) {
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: true,
            duplicate: true,
          });
        } else {
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: false,
          });
        }
        return;
      }
    }

    const latestTaskToken = this.getHighestTaskFenceToken(owner.taskId);
    const isLatestFence = requiresNegotiated
      ? expectedToken === latestTaskToken
      : frame.data.leaseToken === undefined ||
        expectedToken === latestTaskToken;
    const isCurrent =
      Boolean(task && run) &&
      task!.activeDispatchId === owner.dispatchId &&
      task!.reviewStatus !== "pending_review" &&
      task!.reviewStatus !== "approved" &&
      (owner.status === "working" || owner.status === "waiting_reply") &&
      !this.completing.has(owner.dispatchId) &&
      !this.processingTaskTermination.has(owner.taskId);

    if (!isLatestFence || !isCurrent) {
      if (isTerminal && rawEventId && senderNegotiated) {
        this.nodeBridge?.sendEventAck(nodeId, {
          eventId: rawEventId,
          accepted: false,
        });
      }
      return;
    }

    switch (frame.event) {
      case "dispatch.log": {
        const data = frame.data;
        if (!captureDispatchLog(owner, data)) {
          return;
        }
        const enriched = {
          ...data,
          taskId: data.taskId ?? owner.taskId,
          nodeId: data.nodeId ?? owner.nodeId ?? nodeId,
        };
        const snippet = extractLastSnippet(data.chunk);
        if (snippet) {
          owner.lastOutputSnippet = snippet;
        }
        owner.updatedAt = data.ts || Date.now();

        realtimeEvents.broadcastTo(
          "dispatch.log",
          enriched as unknown as Record<string, unknown>,
          run?.tenantId,
        );
        return;
      }

      case "dispatch.needs_you": {
        const data = frame.data;
        await this.sendMail({
          runId: data.runId,
          dispatchId: data.dispatchId,
          from: `dispatch:${data.dispatchId}`,
          to: "human-operator",
          type: "question",
          subject: data.title || "Worker requested decision",
          body: data.question,
          options: data.options,
        });
        return;
      }

      case "dispatch.completed": {
        const data = frame.data;
        if (
          [...this.needsYou.values()].some(
            (n) =>
              n.dispatchId === owner.dispatchId &&
              n.reason === "policy_gate" &&
              n.status === "open",
          )
        ) {
          throw new ProjectError(409, "Tool approval pending");
        }

        const prevHarness = owner.harness
          ? structuredClone(owner.harness)
          : undefined;
        let acked = false;
        const sendAcceptedAck = () => {
          if (acked || !rawEventId) return;
          acked = true;
          this.recordAcceptedEventId(nodeId, rawEventId, owner.dispatchId);
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: true,
            duplicate: false,
          });
        };

        this.processingTaskTermination.add(task!.taskId);
        try {
          owner.harness = {
            ...owner.harness,
            ...(rawEventId ? { eventId: rawEventId } : {}),
            ...(typeof data.tokensUsed === "number" &&
            Number.isFinite(data.tokensUsed) &&
            data.tokensUsed >= 0
              ? { tokensUsed: data.tokensUsed }
              : {}),
            ...(isSandboxBackend(data.sandboxBackend)
              ? { sandboxBackend: data.sandboxBackend }
              : {}),
          };
          finalizeDispatchLog(owner, data);
          this.budgetService.record(
            runTenant,
            data.tokensUsed ?? 0,
            Date.now() - owner.startedAt,
          );
          task!.pendingWipArtifactId = undefined;
          await this.completeDispatch(
            {
              dispatchId: data.dispatchId,
              commitSha: data.commitSha,
              changedFiles: data.changedFiles,
              gateCommand: data.gateCommand,
              gatePassed: Boolean(data.gatePassed && data.exitCode === 0),
              exitCode: data.exitCode,
              backgroundVerification: `sandbox=${data.sandboxBackend} exitCode=${data.exitCode}`,
              summary: data.summary,
              memoryRuleExtracted: data.memoryRuleExtracted,
            },
            sendAcceptedAck,
          );
          sendAcceptedAck();
        } catch (err) {
          if (!acked) {
            if (this.isPersistFailure(err)) {
              this.pendingTerminalCommits.set(owner.dispatchId, {
                nodeId,
                tenantId: runTenant,
                runId: owner.runId,
                taskId: owner.taskId,
                dispatchId: owner.dispatchId,
                leaseToken: expectedToken,
                event: "dispatch.completed",
                eventId: rawEventId,
              });
            } else {
              owner.harness = prevHarness;
            }
          }
          throw err;
        } finally {
          this.processingTaskTermination.delete(task!.taskId);
        }
        return;
      }

      case "dispatch.failed": {
        const data = frame.data;
        if (data.reason === "preempted") {
          await this.handleNodePreempted(
            nodeId,
            {
              ...(rawEventId ? { eventId: rawEventId } : {}),
              ...(data.leaseToken !== undefined
                ? { leaseToken: data.leaseToken }
                : {}),
              ...(data.lastLogSeq !== undefined
                ? { lastLogSeq: data.lastLogSeq }
                : {}),
              ...(data.truncatedLogChunks !== undefined
                ? { truncatedLogChunks: data.truncatedLogChunks }
                : {}),
              nodeId,
              dispatchId: data.dispatchId,
              runId: data.runId,
              taskId: data.taskId,
              reason: "user_activity_detected",
              hidIdleSec: 0,
              ts: Date.now(),
            },
            data.sandboxBackend,
            "dispatch.failed",
          );
          return;
        }

        const prevHarness = owner.harness
          ? structuredClone(owner.harness)
          : undefined;
        let acked = false;
        const sendAcceptedAck = () => {
          if (acked || !rawEventId) return;
          acked = true;
          this.recordAcceptedEventId(nodeId, rawEventId, owner.dispatchId);
          this.nodeBridge?.sendEventAck(nodeId, {
            eventId: rawEventId,
            accepted: true,
            duplicate: false,
          });
        };

        this.processingTaskTermination.add(task!.taskId);
        try {
          const whitelistedReason = sanitizeDispatchFailureReason(data.reason);
          owner.harness = {
            ...owner.harness,
            ...(rawEventId ? { eventId: rawEventId } : {}),
            ...(whitelistedReason ? { failureReason: whitelistedReason } : {}),
            ...(typeof data.exitCode === "number" &&
            Number.isFinite(data.exitCode)
              ? { exitCode: data.exitCode }
              : {}),
            ...(isSandboxBackend(data.sandboxBackend)
              ? { sandboxBackend: data.sandboxBackend }
              : {}),
          };
          finalizeDispatchLog(owner, data);

          if (owner.nodeId) {
            this.nodeBridge?.releaseSlot(owner.nodeId, owner.dispatchId);
          }

          const isPolicyOrNonRetryable =
            data.reason === "sandbox_blocked" ||
            data.reason === "network_blocked" ||
            data.reason === "budget_exceeded" ||
            data.reason === "memory_limit_exceeded" ||
            data.reason === "worktree_error" ||
            data.reason === "cancelled";

          if (
            !owner.keepOpen &&
            owner.worktreeLease.mode !== "current" &&
            owner.worktreeLease.status === "active"
          ) {
            await this.tryCleanupNodeWorktree(
              owner,
              "abandoned_cleaned",
              false,
            );
          }

          const currentRework = task!.reworkCount ?? 0;
          const maxRework =
            task!.maxReworkAttempts ??
            run!.maxReworkAttempts ??
            DEFAULT_MAX_REWORK_ATTEMPTS;

          if (!isPolicyOrNonRetryable && currentRework < maxRework) {
            const configuredGateCommand =
              task!.spec.gateCommand?.trim() || undefined;
            await this.triggerAutoRework({
              run: run!,
              task: task!,
              failedDispatch: owner,
              cause: "worker_exited",
              ...(configuredGateCommand
                ? { gateCommand: configuredGateCommand }
                : {}),
              ...(typeof data.exitCode === "number" &&
              Number.isFinite(data.exitCode)
                ? { exitCode: data.exitCode }
                : {}),
              failureReason: whitelistedReason ?? "worker_exited",
              summary: `[${data.reason}] ${data.detail}`,
              onPersistedAck: sendAcceptedAck,
            });
            sendAcceptedAck();
            return;
          }

          const stopReason: "policy_blocked" | "exited" =
            data.reason === "sandbox_blocked" ||
            data.reason === "network_blocked"
              ? "policy_blocked"
              : "exited";
          const detail = `[${data.reason}] ${data.detail}${
            data.exitCode !== undefined ? ` (exitCode=${data.exitCode})` : ""
          }${data.sandboxBackend ? ` [sandbox=${data.sandboxBackend}]` : ""}`;

          await this.escalateDispatch({
            dispatchId: data.dispatchId,
            stopReason,
            detail,
          });
          await this.emitAudit({
            tenantId: runTenant,
            category: "dispatch",
            action: "dispatch.failed",
            severity: "error",
            actorId: owner.nodeId || nodeId,
            runId: owner.runId,
            taskId: owner.taskId,
            dispatchId: owner.dispatchId,
            nodeId: owner.nodeId || nodeId,
            summary: `Dispatch "${owner.dispatchId}" failed before verification gate (${data.reason}) after ${currentRework}/${maxRework} rework attempts: ${data.detail}`,
            metadata: {
              reason: whitelistedReason ?? data.reason,
              gateExecuted: false,
              ...(typeof data.exitCode === "number" &&
              Number.isFinite(data.exitCode)
                ? { exitCode: data.exitCode }
                : {}),
              reworkCount: currentRework,
              maxReworkAttempts: maxRework,
            },
          });
          sendAcceptedAck();
        } catch (err) {
          if (!acked) {
            if (this.isPersistFailure(err)) {
              this.pendingTerminalCommits.set(owner.dispatchId, {
                nodeId,
                tenantId: runTenant,
                runId: owner.runId,
                taskId: owner.taskId,
                dispatchId: owner.dispatchId,
                leaseToken: expectedToken,
                event: "dispatch.failed",
                eventId: rawEventId,
              });
            } else {
              owner.harness = prevHarness;
            }
          }
          throw err;
        } finally {
          this.processingTaskTermination.delete(task!.taskId);
        }
        return;
      }

      case "node.preempted": {
        await this.handleNodePreempted(nodeId, frame.data);
        return;
      }
    }
  }

  /**
   * Handles workstation user-return preemption (`node.preempted`):
   * Marks the preempted dispatch `preempted`, releases its slot, resets the task back to `ready`
   * with mailbox audit trail, and triggers an immediate reschedule onto another `idle_ready` node.
   */
  async handleNodePreempted(
    nodeId: string,
    data: NodePreemptedEventData,
    sandboxBackendOverride?: unknown,
    sourceEvent: "node.preempted" | "dispatch.failed" = "node.preempted",
  ): Promise<PersistedRunSnapshot | undefined> {
    const dispatch = this.dispatches.get(data.dispatchId);
    if (!dispatch) return undefined;
    const task = this.tasks.get(dispatch.taskId);
    const run = this.runs.get(dispatch.runId);
    if (!task || !run) return undefined;

    const effectiveNodeId = dispatch.nodeId || nodeId;
    const tenant = run.tenantId ?? DEFAULT_TENANT_ID;
    const rawEventId =
      typeof data.eventId === "string" && data.eventId.trim()
        ? data.eventId.trim()
        : undefined;

    const existingPending = this.pendingTerminalCommits.get(
      dispatch.dispatchId,
    );
    if (
      existingPending &&
      existingPending.nodeId === nodeId &&
      isSameTenant(existingPending.tenantId, tenant) &&
      existingPending.runId === data.runId &&
      (data.taskId === undefined || existingPending.taskId === data.taskId) &&
      existingPending.leaseToken === dispatch.worktreeLease.fenceToken &&
      existingPending.event === sourceEvent &&
      existingPending.eventId === rawEventId
    ) {
      await this.commitPendingTerminal(
        dispatch,
        existingPending,
        nodeId,
        rawEventId,
      );
      return this.getRunSnapshot(run.runId);
    }

    if (
      task.reviewStatus === "pending_review" ||
      task.activeDispatchId !== dispatch.dispatchId ||
      dispatch.status === "preempted" ||
      dispatch.status === "closed" ||
      dispatch.status === "exited"
    )
      return this.getRunSnapshot(run.runId);

    const prevHarness = dispatch.harness
      ? structuredClone(dispatch.harness)
      : undefined;
    let persisted = false;

    this.processingTaskTermination.add(task.taskId);
    try {
      const whitelistedPreempt = sanitizeNodePreemptReason(data.reason);
      dispatch.harness = {
        ...dispatch.harness,
        ...(rawEventId ? { eventId: rawEventId } : {}),
        failureReason: "preempted",
        ...(whitelistedPreempt ? { preemptReason: whitelistedPreempt } : {}),
        ...(isSandboxBackend(sandboxBackendOverride)
          ? { sandboxBackend: sandboxBackendOverride }
          : {}),
      };
      finalizeDispatchLog(dispatch, data);

      if (
        typeof data.wipPatch === "string" &&
        data.wipPatch.trim() &&
        this.artifactStore
      ) {
        const saved = await this.artifactStore.create(
          tenant,
          run.projectId || "default",
          {
            kind: "wip_patch",
            runId: run.runId,
            taskId: task.taskId,
            sourceDispatchId: dispatch.dispatchId,
            sourceNodeId: effectiveNodeId,
            name: `wip-${task.taskId}-${Date.now()}.patch`,
            contentType: "text/x-patch",
            content: data.wipPatch,
            baseCommitSha: data.baseCommitSha,
            branchName: dispatch.worktreeLease.branchName,
            uncommittedFiles: data.uncommittedFiles,
          },
        );
        task.pendingWipArtifactId = saved.artifactId;
        task.lastWipNodeId = effectiveNodeId;
      }
      this.budgetService.record(tenant, 0, 0, true);
      const now = data.ts || Date.now();

      if (this.nodeBridge) {
        this.nodeBridge.applyPreemption(effectiveNodeId, {
          ...data,
          nodeId: effectiveNodeId,
        });
        this.nodeBridge.releaseSlot(effectiveNodeId, dispatch.dispatchId);
      }

      dispatch.status = "preempted" as WorkerDispatchStatus;
      dispatch.liveness = "confirmed_exited";
      dispatch.holdMailId = undefined;
      dispatch.holdExpiresAt = undefined;
      if (dispatch.worktreeLease.mode !== "current") {
        dispatch.worktreeLease.status = "abandoned_cleaned";
        dispatch.worktreeLease.cleanedAt = now;
      }
      dispatch.lastOutputSnippet = `Preempted on ${effectiveNodeId} (${data.reason}, hidIdleSec=${data.hidIdleSec}s); re-queued to ready`;
      dispatch.updatedAt = now;

      const nextRequeue = (task.requeueCount ?? 0) + 1;
      task.status = "ready";
      task.activeDispatchId = undefined;
      task.requeueCount = nextRequeue;
      task.autoSchedule = true;
      task.updatedAt = now;

      this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        from: `node:${effectiveNodeId}`,
        to: "coordinator",
        type: "status",
        subject: `Preempted on ${effectiveNodeId} (${data.reason}): ${task.title}`,
        body: `Node ${effectiveNodeId} yielded background execution (reason=${data.reason}, hidIdleSec=${data.hidIdleSec}s). Dispatch ${dispatch.dispatchId} marked preempted; task ${task.taskId} reset to ready (requeueCount=${nextRequeue}).`,
        wakesRecipient: false,
        createdAt: now,
      });

      this.recomputeDagAndRunStatus(run.runId);
      const emitPreemptedPostCommit = async () => {
        await this.emitAudit({
          tenantId: tenant,
          category: "node",
          action: "node.preempted",
          severity: "warn",
          actorId: effectiveNodeId,
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          nodeId: effectiveNodeId,
          summary: `Node ${effectiveNodeId} yielded background task "${task.title}" (${data.reason}, hidIdleSec=${data.hidIdleSec}s); re-queued (#${nextRequeue})`,
          metadata: {
            reason: data.reason,
            hidIdleSec: data.hidIdleSec,
            requeueCount: nextRequeue,
          },
          createdAt: now,
        });

        realtimeEvents.broadcastTo(
          "orchestration.preempted" as RealtimeEventType,
          {
            runId: run.runId,
            taskId: task.taskId,
            dispatchId: dispatch.dispatchId,
            nodeId: effectiveNodeId,
            hidIdleSec: data.hidIdleSec,
            requeueCount: nextRequeue,
            reason: data.reason,
          },
          run.tenantId,
        );

        this.broadcastUpdate(
          "orchestration.updated",
          {
            runId: run.runId,
            reason: "task_preempted",
            nodeId: effectiveNodeId,
            taskId: task.taskId,
            dispatchId: dispatch.dispatchId,
            requeueCount: nextRequeue,
            snapshot: this.getPersistedRunSnapshot(run.runId),
          },
          run.tenantId,
        );
      };

      try {
        await this.persistRun(run.runId);
      } catch (err) {
        if (this.isPersistFailure(err)) {
          this.pendingTerminalCommits.set(dispatch.dispatchId, {
            nodeId,
            tenantId: tenant,
            runId: run.runId,
            taskId: task.taskId,
            dispatchId: dispatch.dispatchId,
            leaseToken: dispatch.worktreeLease.fenceToken,
            event: sourceEvent,
            eventId: rawEventId,
            excludeNodeIds: [effectiveNodeId],
            onCommitted: emitPreemptedPostCommit,
          });
        }
        throw err;
      }
      persisted = true;

      if (rawEventId) {
        this.recordAcceptedEventId(nodeId, rawEventId, dispatch.dispatchId);
        this.nodeBridge?.sendEventAck(nodeId, {
          eventId: rawEventId,
          accepted: true,
          duplicate: false,
        });
      }

      await emitPreemptedPostCommit();
    } catch (err) {
      if (!persisted && !this.pendingTerminalCommits.has(dispatch.dispatchId)) {
        dispatch.harness = prevHarness;
      }
      throw err;
    } finally {
      this.processingTaskTermination.delete(task.taskId);
    }

    await this.scheduler.tick({
      runId: run.runId,
      trigger: "preempted",
      excludeNodeIds: [effectiveNodeId],
    });

    return this.getPersistedRunSnapshot(run.runId);
  }

  /**
   * Reconciles live dispatches reported by a reconnecting node (`activeDispatches`, including `finishing`)
   * strictly against gateway authoritative leases. Restores verified slot allocations, cancels stale
   * orphan worker processes on the node, and conservatively marks missing dispatches `lost` (`unverifiable`)
   * without automatic redispatch.
   */
  async handleNodeReconnectReconcile(
    ctx: NodeReconnectReconcileContext,
  ): Promise<void> {
    if (ctx.isCurrentConnection && !ctx.isCurrentConnection()) {
      return;
    }
    const { nodeId, tenantId, harnessVersion, activeDispatches } = ctx;
    const expectedOnNode = [...this.dispatches.values()].filter((d) => {
      if (d.nodeId !== nodeId || d.liveness === "confirmed_exited") {
        return false;
      }
      if (d.status !== "working" && d.status !== "waiting_reply") {
        return false;
      }
      const run = this.runs.get(d.runId);
      return Boolean(run && isSameTenant(run.tenantId ?? DEFAULT_TENANT_ID, tenantId));
    });

    // Unnegotiated or v1 reconnect without activeDispatches cannot verify in-flight processes
    if (harnessVersion !== 1 || activeDispatches === undefined) {
      for (const dispatch of expectedOnNode) {
        if (ctx.isCurrentConnection && !ctx.isCurrentConnection()) {
          return;
        }
        await this.escalateDispatch({
          dispatchId: dispatch.dispatchId,
          stopReason: "lost",
          detail: `Execution node "${nodeId}" reconnected without Harness v1 activeDispatches reconciliation; remote process liveness is unverifiable.`,
        });
      }
      return;
    }

    const reconciledIds = new Set<string>();
    const staleToCancel: string[] = [];

    for (const reported of activeDispatches) {
      const dispatch = this.dispatches.get(reported.dispatchId);
      const task = dispatch ? this.tasks.get(dispatch.taskId) : undefined;
      const run = dispatch ? this.runs.get(dispatch.runId) : undefined;
      const expectedToken = dispatch?.worktreeLease.fenceToken;
      const latestToken = dispatch
        ? this.getHighestTaskFenceToken(dispatch.taskId)
        : 0;

      const leaseMatches =
        Boolean(dispatch && task && run) &&
        isSameTenant(run!.tenantId ?? DEFAULT_TENANT_ID, tenantId) &&
        dispatch!.nodeId === nodeId &&
        dispatch!.runId === reported.runId &&
        dispatch!.taskId === reported.taskId &&
        expectedToken !== undefined &&
        reported.leaseToken === expectedToken &&
        expectedToken === latestToken &&
        task!.activeDispatchId === dispatch!.dispatchId &&
        task!.reviewStatus !== "pending_review" &&
        task!.reviewStatus !== "approved" &&
        (dispatch!.status === "working" || dispatch!.status === "waiting_reply");

      const pendingCommit = dispatch
        ? this.pendingTerminalCommits.get(dispatch.dispatchId)
        : undefined;
      const awaitingPendingAck =
        Boolean(pendingCommit && run) &&
        reported.state === "finishing" &&
        isSameTenant(run!.tenantId ?? DEFAULT_TENANT_ID, tenantId) &&
        pendingCommit!.nodeId === nodeId &&
        pendingCommit!.runId === reported.runId &&
        pendingCommit!.taskId === reported.taskId &&
        expectedToken !== undefined &&
        reported.leaseToken === expectedToken;

      if (leaseMatches) {
        dispatch!.liveness = "verified_alive";
        dispatch!.updatedAt = Date.now();
        this.negotiatedDispatchIds.add(dispatch!.dispatchId);
        reconciledIds.add(dispatch!.dispatchId);
      } else if (!awaitingPendingAck) {
        staleToCancel.push(reported.dispatchId);
      }
    }

    if (reconciledIds.size > 0) {
      this.nodeBridge?.restoreAllocatedDispatches(nodeId, [...reconciledIds]);
    }

    for (const staleId of staleToCancel) {
      if (ctx.cancelStaleDispatch) {
        ctx.cancelStaleDispatch(staleId, "stale_lease_reconciliation");
      } else {
        void this.nodeBridge
          ?.request(nodeId, "dispatch.cancel", {
            dispatchId: staleId,
            reason: "stale_lease_reconciliation",
          })
          .catch(() => undefined);
      }
    }

    for (const dispatch of expectedOnNode) {
      if (!reconciledIds.has(dispatch.dispatchId)) {
        if (ctx.isCurrentConnection && !ctx.isCurrentConnection()) {
          return;
        }
        await this.escalateDispatch({
          dispatchId: dispatch.dispatchId,
          stopReason: "lost",
          detail: `Execution node "${nodeId}" reconnected without active dispatch "${dispatch.dispatchId}" in activeDispatches; keeping conservative lost state.`,
        });
      }
    }
  }

  /**
   * Accurately cancels a single dispatch without disturbing sibling tasks or other slots on a multi-slot node.
   */
  async cancelDispatch(input: {
    dispatchId: string;
    reason?: string;
    tenantId?: string;
  }): Promise<{
    ok: true;
    cancelled: boolean;
    dispatch: PersistedWorkerDispatch;
    snapshot: PersistedRunSnapshot;
  }> {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) {
      throw new TeamError(
        404,
        "DISPATCH_NOT_FOUND",
        `Dispatch not found: ${input.dispatchId}`,
      );
    }
    const run = this.runs.get(dispatch.runId);
    const task = this.tasks.get(dispatch.taskId);
    if (!run || !task) {
      throw new TeamError(
        404,
        "DISPATCH_NOT_FOUND",
        `Dispatch not found: ${input.dispatchId}`,
      );
    }
    if (
      input.tenantId &&
      !isSameTenant(run.tenantId ?? DEFAULT_TENANT_ID, input.tenantId)
    ) {
      throw new TeamError(404, "DISPATCH_NOT_FOUND", "Dispatch unavailable");
    }

    return this.enqueueTaskSerial(task.taskId, async () => {
      if (task.reviewStatus === "pending_review") {
        throw new TeamError(
          409,
          "TASK_LEASE_CONFLICT",
          "Cannot cancel dispatch while QA review is pending",
        );
      }
      if (
        dispatch.status === "closed" ||
        dispatch.status === "exited" ||
        dispatch.status === "preempted"
      ) {
        return {
          ok: true as const,
          cancelled: false,
          dispatch,
          snapshot: this.getPersistedRunSnapshot(run.runId)!,
        };
      }

      const reason = input.reason?.trim() || "manual_cancel";

      if (dispatch.nodeId) {
        const node = this.nodeBridge?.getNode(dispatch.nodeId);
        const connected = Boolean(
          this.nodeBridge?.isConnected(dispatch.nodeId) &&
            node &&
            isSameTenant(node.tenantId, run.tenantId ?? DEFAULT_TENANT_ID),
        );
        if (!connected) {
          if (dispatch.status !== "lost") {
            await this.escalateDispatch({
              dispatchId: dispatch.dispatchId,
              stopReason: "lost",
              detail: `Cancel requested for "${dispatch.dispatchId}", but node "${dispatch.nodeId}" is offline; liveness remains unverifiable.`,
            });
          }
          return {
            ok: true as const,
            cancelled: false,
            dispatch,
            snapshot: this.getPersistedRunSnapshot(run.runId)!,
          };
        }

        let confirmedStopped = false;
        try {
          const cancelRes = await this.nodeBridge!.request(
            dispatch.nodeId,
            "dispatch.cancel",
            {
              dispatchId: dispatch.dispatchId,
              reason,
            },
          );
          if (cancelRes.cancelled) {
            confirmedStopped = true;
          } else {
            const probeRes = await this.nodeBridge!.request(
              dispatch.nodeId,
              "dispatch.probe",
              { dispatchId: dispatch.dispatchId },
            );
            confirmedStopped = probeRes.liveness === "confirmed_exited";
          }
        } catch {
          confirmedStopped = false;
        }

        if (!confirmedStopped) {
          return {
            ok: true as const,
            cancelled: false,
            dispatch,
            snapshot: this.getPersistedRunSnapshot(run.runId)!,
          };
        }

        this.nodeBridge!.releaseSlot(dispatch.nodeId, dispatch.dispatchId);
      }

      this.processingTaskTermination.add(task.taskId);
      try {
        dispatch.harness = {
          ...dispatch.harness,
          failureReason: "cancelled",
        };
        dispatch.holdMailId = undefined;
        dispatch.holdExpiresAt = undefined;
        if (
          !dispatch.keepOpen &&
          dispatch.worktreeLease.mode !== "current" &&
          dispatch.worktreeLease.status === "active"
        ) {
          await this.tryCleanupNodeWorktree(
            dispatch,
            "abandoned_cleaned",
            false,
          );
        }

        // Resolve any open liveness_unverifiable NeedsYou items before recording cancelled escalation
        const now = Date.now();
        for (const item of this.needsYou.values()) {
          if (item.dispatchId === dispatch.dispatchId && item.status === "open") {
            item.status = "resolved";
            item.resolution = `Cancelled (${reason})`;
            item.resolvedAt = now;
          }
        }

        const snapshot = await this.escalateDispatch({
          dispatchId: dispatch.dispatchId,
          stopReason: "exited",
          detail: `[cancelled] Dispatch cancelled (${reason})`,
        });
        return {
          ok: true as const,
          cancelled: true,
          dispatch,
          snapshot,
        };
      } finally {
        this.processingTaskTermination.delete(task.taskId);
      }
    });
  }

  async cancelTask(input: {
    taskId: string;
    reason?: string;
    tenantId?: string;
  }) {
    const task = this.tasks.get(input.taskId);
    if (!task) {
      throw new TeamError(404, "TASK_NOT_FOUND", `Task not found: ${input.taskId}`);
    }
    const targetDispatch =
      (task.activeDispatchId
        ? this.dispatches.get(task.activeDispatchId)
        : undefined) ??
      [...this.dispatches.values()]
        .reverse()
        .find((d) => d.taskId === task.taskId);
    if (!targetDispatch) {
      throw new TeamError(
        409,
        "TASK_LEASE_CONFLICT",
        `Task "${input.taskId}" has no dispatch to cancel`,
      );
    }
    return this.cancelDispatch({
      dispatchId: targetDispatch.dispatchId,
      reason: input.reason,
      tenantId: input.tenantId,
    });
  }

  /**
   * Probes remote worker liveness for a single dispatch (`dispatch.probe`) and reconciles its state.
   */
  async probeDispatch(input: {
    dispatchId: string;
    tenantId?: string;
  }): Promise<{
    ok: true;
    dispatchId: string;
    taskId: string;
    liveness: WorkerLivenessState;
    dispatch: PersistedWorkerDispatch;
    snapshot: PersistedRunSnapshot;
  }> {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) {
      throw new TeamError(
        404,
        "DISPATCH_NOT_FOUND",
        `Dispatch not found: ${input.dispatchId}`,
      );
    }
    const run = this.runs.get(dispatch.runId);
    const task = this.tasks.get(dispatch.taskId);
    if (!run || !task) {
      throw new TeamError(
        404,
        "DISPATCH_NOT_FOUND",
        `Dispatch not found: ${input.dispatchId}`,
      );
    }
    if (
      input.tenantId &&
      !isSameTenant(run.tenantId ?? DEFAULT_TENANT_ID, input.tenantId)
    ) {
      throw new TeamError(404, "DISPATCH_NOT_FOUND", "Dispatch unavailable");
    }

    return this.enqueueTaskSerial(task.taskId, async () => {
      if (
        dispatch.liveness === "confirmed_exited" ||
        dispatch.status === "closed" ||
        dispatch.status === "exited" ||
        dispatch.status === "preempted"
      ) {
        return {
          ok: true as const,
          dispatchId: dispatch.dispatchId,
          taskId: task.taskId,
          liveness: "confirmed_exited" as WorkerLivenessState,
          dispatch,
          snapshot: this.getPersistedRunSnapshot(run.runId)!,
        };
      }

      if (!dispatch.nodeId || dispatch.runtimeMode === "simulated") {
        return {
          ok: true as const,
          dispatchId: dispatch.dispatchId,
          taskId: task.taskId,
          liveness: dispatch.liveness,
          dispatch,
          snapshot: this.getPersistedRunSnapshot(run.runId)!,
        };
      }

      const node = this.nodeBridge?.getNode(dispatch.nodeId);
      const connected = Boolean(
        this.nodeBridge?.isConnected(dispatch.nodeId) &&
          node &&
          isSameTenant(node.tenantId, run.tenantId ?? DEFAULT_TENANT_ID),
      );

      let probed: WorkerLivenessState = "unverifiable";
      if (connected) {
        try {
          const res = await this.nodeBridge!.request(
            dispatch.nodeId,
            "dispatch.probe",
            { dispatchId: dispatch.dispatchId },
          );
          if (
            res.liveness === "verified_alive" ||
            res.liveness === "confirmed_exited" ||
            res.liveness === "unverifiable"
          ) {
            probed = res.liveness;
          }
        } catch {
          probed = "unverifiable";
        }
      }

      const now = Date.now();
      if (probed === "confirmed_exited") {
        this.nodeBridge?.releaseSlot(dispatch.nodeId, dispatch.dispatchId);
        if (dispatch.status === "lost") {
          dispatch.status = "exited";
          dispatch.liveness = "confirmed_exited";
          dispatch.updatedAt = now;
          for (const item of this.needsYou.values()) {
            if (
              item.dispatchId === dispatch.dispatchId &&
              item.status === "open"
            ) {
              item.retryAllowed = true;
            }
          }
          await this.persistRun(run.runId);
        } else if (
          (dispatch.status === "working" ||
            dispatch.status === "waiting_reply") &&
          task.reviewStatus !== "pending_review"
        ) {
          await this.escalateDispatch({
            dispatchId: dispatch.dispatchId,
            stopReason: "exited",
            detail: `Probe on "${dispatch.nodeId}" confirmed worker process exited.`,
          });
        }
      } else if (probed === "verified_alive") {
        if (task.activeDispatchId !== dispatch.dispatchId) {
          void this.nodeBridge
            ?.request(dispatch.nodeId, "dispatch.cancel", {
              dispatchId: dispatch.dispatchId,
              reason: "superseded_lease_probe",
            })
            .catch(() => undefined);
        } else if (
          dispatch.status === "working" ||
          dispatch.status === "waiting_reply"
        ) {
          dispatch.liveness = "verified_alive";
          dispatch.updatedAt = now;
          this.nodeBridge?.restoreAllocatedDispatches(dispatch.nodeId, [
            dispatch.dispatchId,
          ]);
          await this.persistRun(run.runId);
        }
      } else if (
        probed === "unverifiable" &&
        (dispatch.status === "working" || dispatch.status === "waiting_reply") &&
        task.reviewStatus !== "pending_review"
      ) {
        await this.escalateDispatch({
          dispatchId: dispatch.dispatchId,
          stopReason: "lost",
          detail: `Probe on "${dispatch.nodeId}" could not verify remote process liveness.`,
        });
      }

      return {
        ok: true as const,
        dispatchId: dispatch.dispatchId,
        taskId: task.taskId,
        liveness: probed,
        dispatch,
        snapshot: this.getPersistedRunSnapshot(run.runId)!,
      };
    });
  }

  async probeTask(input: { taskId: string; tenantId?: string }) {
    const task = this.tasks.get(input.taskId);
    if (!task) {
      throw new TeamError(404, "TASK_NOT_FOUND", `Task not found: ${input.taskId}`);
    }
    const targetDispatch =
      (task.activeDispatchId
        ? this.dispatches.get(task.activeDispatchId)
        : undefined) ??
      [...this.dispatches.values()]
        .reverse()
        .find((d) => d.taskId === task.taskId);
    if (!targetDispatch) {
      throw new TeamError(
        409,
        "TASK_LEASE_CONFLICT",
        `Task "${input.taskId}" has no dispatch to probe`,
      );
    }
    return this.probeDispatch({
      dispatchId: targetDispatch.dispatchId,
      tenantId: input.tenantId,
    });
  }

  /**
   * Triggered when a node socket disconnects or misses its 60s heartbeat window.
   * Marks all active dispatches on that node as `lost` (`liveness = "unverifiable"`).
   */
  async handleNodeOffline(
    nodeId: string,
    reason: NodeOfflineReason,
  ): Promise<void> {
    const activeOnNode = [...this.dispatches.values()].filter(
      (d) =>
        d.nodeId === nodeId &&
        d.liveness !== "confirmed_exited" &&
        (d.status === "working" || d.status === "waiting_reply"),
    );
    for (const dispatch of activeOnNode) {
      await this.escalateDispatch({
        dispatchId: dispatch.dispatchId,
        stopReason: "lost",
        detail: `Execution node "${nodeId}" went offline (${reason}); remote process liveness is unverifiable.`,
      });
    }
  }

  /**
   * Explicitly triggers physical worktree cleanup on the host node for a dispatch.
   */
  async cleanupDispatchWorktree(
    dispatchId: string,
    force = false,
  ): Promise<{
    cleaned: boolean;
    dispatch: PersistedWorkerDispatch;
    snapshot: PersistedRunSnapshot;
  }> {
    const dispatch = this.dispatches.get(dispatchId);
    if (!dispatch) throw new Error(`Dispatch not found: ${dispatchId}`);
    const run = this.runs.get(dispatch.runId);
    if (!run) throw new Error(`Run not found: ${dispatch.runId}`);

    const task = this.tasks.get(dispatch.taskId);
    if (task?.reviewStatus === "pending_review")
      throw new ProjectError(409, "Review pending");
    const targetLeaseStatus: WorktreeLeaseStatus =
      dispatch.status === "closed"
        ? task?.receipt?.merged === true
          ? "merged_cleaned"
          : "cleaned_unmerged"
        : "abandoned_cleaned";
    const cleaned = await this.tryCleanupNodeWorktree(
      dispatch,
      targetLeaseStatus,
      force,
    );
    dispatch.updatedAt = Date.now();
    await this.persistRun(run.runId);
    const snapshot = this.getPersistedRunSnapshot(run.runId)!;
    this.broadcastUpdate(
      "orchestration.updated",
      {
        runId: run.runId,
        reason: "worktree_cleaned",
        dispatch,
        snapshot,
      },
      run.tenantId,
    );
    return { cleaned, dispatch, snapshot };
  }

  private async tryCleanupNodeWorktree(
    dispatch: PersistedWorkerDispatch,
    leaseStatus: WorktreeLeaseStatus,
    force: boolean,
  ): Promise<boolean> {
    const now = Date.now();
    if (dispatch.worktreeLease.mode === "current") {
      return true;
    }

    const clearCleanupFailureReason = () => {
      const hadCleanupError =
        this.cleanupErrorDispatches.delete(dispatch.dispatchId) ||
        dispatch.status === "closed" ||
        dispatch.harness?.gatePassed === true;
      if (hadCleanupError && dispatch.harness?.failureReason === "worktree_error") {
        const { failureReason: _removed, ...rest } = dispatch.harness;
        dispatch.harness = Object.keys(rest).length > 0 ? rest : undefined;
      }
    };

    const markCleanupUnconfirmed = () => {
      if (
        !dispatch.harness?.failureReason &&
        dispatch.harness?.gatePassed !== false
      ) {
        dispatch.harness = {
          ...dispatch.harness,
          failureReason: "worktree_error",
        };
        this.cleanupErrorDispatches.add(dispatch.dispatchId);
      }
    };

    // Simulated dispatches without a real node can be logically cleaned
    if (!dispatch.nodeId || dispatch.runtimeMode === "simulated") {
      dispatch.worktreeLease.status = leaseStatus;
      dispatch.worktreeLease.cleanedAt = now;
      clearCleanupFailureReason();
      return true;
    }

    // Never issue a physical cleanup RPC if another live dispatch shares this path or branch
    if (
      isWorktreeSharedWithAnotherActiveDispatch(
        this.dispatches.values(),
        dispatch,
      )
    ) {
      if (!this.negotiatedDispatchIds.has(dispatch.dispatchId)) {
        dispatch.worktreeLease.status = leaseStatus;
        dispatch.worktreeLease.cleanedAt = now;
        clearCleanupFailureReason();
        return true;
      }
      markCleanupUnconfirmed();
      return false;
    }

    if (!this.nodeBridge || !this.nodeBridge.isConnected(dispatch.nodeId)) {
      markCleanupUnconfirmed();
      return false;
    }

    const run = this.runs.get(dispatch.runId);
    const repoRoot = dispatch.repoRoot || run?.repository || "";
    let remoteCleaned = false;
    try {
      const res = await this.nodeBridge.request(
        dispatch.nodeId,
        "worktree.cleanup",
        {
          repoRoot,
          worktreePath: dispatch.worktreeLease.worktreePath,
          branchName: dispatch.worktreeLease.branchName,
          force,
        },
      );
      remoteCleaned = Boolean(res.cleaned);
    } catch (err) {
      console.warn(
        `[gateway:orchestrator] worktree.cleanup failed for ${dispatch.dispatchId} on ${dispatch.nodeId}:`,
        err instanceof Error ? err.message : String(err),
      );
      remoteCleaned = false;
    }

    if (remoteCleaned) {
      dispatch.worktreeLease.status = leaseStatus;
      dispatch.worktreeLease.cleanedAt = now;
      clearCleanupFailureReason();
      return true;
    }

    markCleanupUnconfirmed();
    return false;
  }

  async spawnSubagent(
    input: SubAgentSpawnInput,
  ): Promise<SubAgentSpawnResponse> {
    const parent = this.dispatches.get(input.parentDispatchId);
    if (!parent) throw new ProjectError(404, "Parent dispatch not found");
    const run = this.runs.get(parent.runId)!;
    const upstream = this.tasks.get(parent.taskId)!;
    if (input.runId !== undefined && input.runId !== run.runId)
      throw new ProjectError(400, "Parent Run mismatch");
    const nestedDepth = (parent.nestedDepth ?? 0) + 1;
    if (nestedDepth > NESTED_SUBAGENT_MAX_DEPTH)
      throw new TeamError(
        400,
        "MAX_NESTED_DEPTH_EXCEEDED",
        "Subagents may nest at most two levels",
      );
    if (typeof input.title !== "string" || !input.title.trim())
      throw new ProjectError(400, "Missing title");
    if (
      upstream.activeDispatchId !== parent.dispatchId ||
      parent.liveness === "confirmed_exited" ||
      !["working", "waiting_reply"].includes(parent.status)
    )
      throw new ProjectError(409, "Parent dispatch is inactive");
    if (
      (input.autoDispatch !== undefined &&
        typeof input.autoDispatch !== "boolean") ||
      (input.worktreeMode !== undefined &&
        !["current", "new-child", "new-top-level"].includes(
          input.worktreeMode,
        )) ||
      (input.dialect !== undefined && !isAgentDialectId(input.dialect)) ||
      (input.mountedAssetIds !== undefined &&
        (!input.mountedAssetIds ||
          typeof input.mountedAssetIds !== "object" ||
          Array.isArray(input.mountedAssetIds) ||
          [input.mountedAssetIds.mcpIds, input.mountedAssetIds.skillIds].some(
            (ids) =>
              ids !== undefined &&
              (!Array.isArray(ids) ||
                ids.some((id) => typeof id !== "string" || !id.trim())),
          ))) ||
      [input.target, input.gateCommand, input.command].some(
        (v) => v !== undefined && typeof v !== "string",
      )
    )
      throw new ProjectError(400, "Invalid spawn options");
    const paths = input.editablePaths ?? upstream.spec.editablePaths;
    if (
      !Array.isArray(paths) ||
      paths.some(
        (path) =>
          typeof path !== "string" ||
          !path ||
          path.startsWith("/") ||
          path.includes("\\") ||
          path.split("/").includes("..") ||
          !upstream.spec.editablePaths.some(
            (allowed) =>
              allowed === "**" ||
              allowed === path ||
              (allowed.endsWith("/**") &&
                path.startsWith(allowed.slice(0, -2))),
          ),
      )
    )
      throw new ProjectError(400, "Editable paths exceed parent scope");

    // Enforce monotonic MCP/Skill subset narrowing against parent dispatch effective capability manifest
    if (input.mountedAssetIds !== undefined) {
      const parentManifest = parent.capabilityManifest ?? {
        items: [],
        mcpIds: [],
        skillIds: [],
        resolvedAt: 0,
      };
      const allowedMcps = new Set(parentManifest.mcpIds);
      const allowedSkills = new Set(parentManifest.skillIds);
      for (const rawId of input.mountedAssetIds.mcpIds ?? []) {
        const id = rawId.trim();
        if (!allowedMcps.has(id)) {
          throw new TeamError(
            403,
            "CAPABILITY_ESCALATION_FORBIDDEN",
            `Subagent requested MCP asset "${id}" outside parent effective capability manifest`,
          );
        }
      }
      for (const rawId of input.mountedAssetIds.skillIds ?? []) {
        const id = rawId.trim();
        if (!allowedSkills.has(id)) {
          throw new TeamError(
            403,
            "CAPABILITY_ESCALATION_FORBIDDEN",
            `Subagent requested Skill asset "${id}" outside parent effective capability manifest`,
          );
        }
      }
    }

    const project = await this.activeProject(run.tenantId, run.projectId);
    const bot = await this.resolveBot(run.tenantId, run.projectId, {
      assignedBotAddress: input.assignedBotAddress,
    });
    const now = Date.now();
    const task: OrchestrationTask = {
      runId: run.runId,
      taskId: "task-" + randomUUID(),
      title: input.title.trim(),
      nestedDepth,
      parentTaskId: parent.taskId,
      spawnedByDispatchId: parent.dispatchId,
      reviewStatus: "not_required",
      dependsOn: [],
      status: "ready",
      preferredDialect: bot?.dialect ?? input.dialect ?? parent.agentDialect,
      ...(bot
        ? {
            assignedBotId: bot.botId,
            assignedBotAddress: formatBotAddress(bot.slug),
          }
        : {}),
      worktreeMode: input.worktreeMode ?? "new-child",
      mountedAssetIds: input.mountedAssetIds,
      maxReworkAttempts: upstream.maxReworkAttempts,
      autoMerge: upstream.autoMerge,
      autoSchedule: false,
      spec: {
        ...upstream.spec,
        target: input.target ?? input.title,
        deliverable: input.title,
        editablePaths: paths,
        gateCommand: input.gateCommand ?? upstream.spec.gateCommand,
      },
      createdAt: now,
      updatedAt: now,
    };
    if (input.mountedAssetIds !== undefined) {
      this.explicitSubagentAssetTasks.add(task.taskId);
    }
    this.tasks.set(task.taskId, task);
    this.recomputeDagAndRunStatus(run.runId);
    await this.persistRun(run.runId);
    let dispatch: WorkerDispatch | undefined;
    if (input.autoDispatch !== false && this.nodeBridge) {
      const best = pickBestNode(
        task,
        this.nodeBridge.listOnlineNodes({ tenantId: run.tenantId }),
        {
          project,
          bot,
          grantFor: (id) => this.nodeBridge?.getGrant(id),
          repoRoot:
            run.repository === "ai-future-city" ? undefined : run.repository,
        },
      );
      if (best)
        dispatch = await this.startDispatch({
          runId: run.runId,
          taskId: task.taskId,
          nodeId: best.nodeId,
          gateCommand: task.spec.gateCommand,
          command: input.command,
        });
    }
    if (!dispatch)
      this.broadcastUpdate(
        "orchestration.updated",
        {
          runId: run.runId,
          reason: "subagent_spawned",
          snapshot: this.getRunSnapshot(run.runId),
        },
        run.tenantId,
      );
    return {
      ok: true,
      runId: run.runId,
      parentTaskId: parent.taskId,
      nestedDepth,
      task,
      dispatch,
    };
  }

  async requestToolApproval(
    dispatchId: string,
    input: ToolApprovalRequestInput,
  ): Promise<ToolApprovalRequestResponse> {
    const d = this.dispatches.get(dispatchId);
    if (!d) throw new ProjectError(404, "Dispatch not found");
    if (
      d.status !== "working" ||
      this.tasks.get(d.taskId)?.reviewStatus === "pending_review" ||
      this.completing.has(d.dispatchId)
    )
      throw new ProjectError(409, "Dispatch not working");
    if (!input.toolName?.trim() || !input.reason?.trim())
      throw new ProjectError(400, "Missing tool name or reason");
    const mail = await this.sendMail({
      runId: d.runId,
      dispatchId,
      from: "dispatch:" + dispatchId,
      to: "human-operator",
      type: "question",
      subject: "Approve tool " + redactBotMemorySecrets(input.toolName),
      body: redactBotMemorySecrets(
        [input.reason, input.argumentsSummary].filter(Boolean).join("\n"),
      ),
      options: ["approved", "rejected"],
      policyGate: true,
    });
    const item = [...this.needsYou.values()].find(
      (n) => n.mailId === mail.mailId,
    )!;
    return { ok: true, itemId: item.itemId, status: "pending" };
  }

  authorizeMail(
    tenantId: string,
    claims: Record<string, unknown> | undefined,
    body: Record<string, unknown>,
  ) {
    const run = body.runId
      ? this.getTargetRun("runs", String(body.runId))
      : this.getTargetRun("mail", String(body.mailId));
    if (!run || run.tenantId !== tenantId || (run.projectId && !claims))
      throw new TeamError(404, "RUN_UNAVAILABLE", "Run unavailable");
    const actor = claims?.botId;
    const sender =
      body.dispatchId ??
      (typeof body.from === "string" && body.from.startsWith("dispatch:")
        ? body.from.slice(9)
        : undefined);
    if (
      actor &&
      sender &&
      this.dispatches.get(String(sender))?.assignedBotId !== actor
    )
      throw new TeamError(403, "SENDER_MISMATCH", "Dispatch sender mismatch");
    if (claims?.dispatchId && sender && claims.dispatchId !== sender)
      throw new TeamError(403, "SENDER_MISMATCH", "Dispatch sender mismatch");
    const replyId = body.replyToMailId ?? body.mailId;
    if (
      replyId &&
      [...this.needsYou.values()].some(
        (n) =>
          n.mailId === replyId &&
          n.reason === "policy_gate" &&
          n.options?.includes("approved"),
      ) &&
      (!claims ||
        actor ||
        claims.dispatchId ||
        claims.role === "bot" ||
        claims.role === "node")
    )
      throw new TeamError(403, "HUMAN_REQUIRED", "Human approval required");
  }

  private refreshHold(d: PersistedWorkerDispatch) {
    const mails = this.mailbox.get(d.runId) ?? [];
    const replies = new Set(mails.map((m) => m.replyToMailId));
    const hold = mails
      .slice()
      .reverse()
      .find(
        (m) =>
          m.dispatchId === d.dispatchId &&
          doesTeamMailCreateHold(m.type) &&
          !replies.has(m.mailId) &&
          m.createdAt + TEAM_MAIL_HOLD_DURATION_MS > Date.now(),
      );
    d.holdMailId = hold?.mailId;
    d.holdExpiresAt = hold
      ? hold.createdAt + TEAM_MAIL_HOLD_DURATION_MS
      : undefined;
    if (d.status === "waiting_reply" || d.status === "working")
      d.status = hold ? "waiting_reply" : "working";
    d.updatedAt = Date.now();
  }

  /**
   * Send typed mail in the Reactive Wakeup Mailbox.
   */
  async sendMail(input: {
    runId: string;
    dispatchId?: string;
    from: string;
    to: string;
    type: OrchestrationMailType;
    subject: string;
    body: string;
    options?: string[];
    replyToMailId?: string;
    policyGate?: boolean;
  }): Promise<OrchestrationMail> {
    const run = this.runs.get(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);

    if (
      ![
        "status",
        "question",
        "handoff",
        "review_request",
        "reply",
        "review_verdict",
        "worker_done",
        "escalation",
      ].includes(input.type) ||
      typeof input.body !== "string" ||
      !input.body.trim() ||
      typeof input.from !== "string" ||
      typeof input.to !== "string"
    )
      throw new ProjectError(400, "Invalid mail");
    const explicit =
      input.dispatchId ??
      (input.from.startsWith("dispatch:") ? input.from.slice(9) : undefined);
    const target = input.to.startsWith("dispatch:")
      ? input.to.slice(9)
      : undefined;
    const addressed = input.to.startsWith("bot:")
      ? [...this.dispatches.values()].find(
          (d) =>
            d.runId === run.runId &&
            d.assignedBotAddress === input.to &&
            ["working", "waiting_reply"].includes(d.status),
        )
      : undefined;
    const id = explicit ?? target ?? addressed?.dispatchId;
    const dispatch = id ? this.dispatches.get(id) : undefined;
    if (
      (id && dispatch?.runId !== run.runId) ||
      (target && this.dispatches.get(target)?.runId !== run.runId)
    )
      throw new ProjectError(404, "Dispatch not found in Run");
    if (
      dispatch &&
      explicit &&
      input.from !== "dispatch:" + explicit &&
      input.from !== dispatch.assignedBotAddress &&
      input.from !== "human-operator" &&
      input.type !== "reply"
    )
      throw new ProjectError(403, "Dispatch sender mismatch");
    if (input.type === "reply") {
      if (
        !input.replyToMailId ||
        !this.mailbox
          .get(run.runId)
          ?.some((m) => m.mailId === input.replyToMailId)
      )
        throw new ProjectError(404, "Original mail not found in Run");
      return (
        await this.replyToMail({
          mailId: input.replyToMailId,
          body: input.body,
          from: input.from,
        })
      ).mail;
    }
    if (input.type === "review_verdict" && input.replyToMailId)
      throw new ProjectError(
        409,
        "Submit a verdict through the task review endpoint",
      );
    const now = Date.now();
    if (input.type === "status") {
      const messages = this.mailbox.get(run.runId) ?? [];
      const resolved = new Set(messages.map((m) => m.replyToMailId));
      const held = messages.some(
        (m) =>
          doesTeamMailCreateHold(m.type) &&
          !resolved.has(m.mailId) &&
          now < m.createdAt + TEAM_MAIL_HOLD_DURATION_MS &&
          ((id && m.dispatchId === id) ||
            (target && m.dispatchId === target) ||
            (m.to === input.to &&
              (!id || !m.dispatchId || input.to.startsWith("bot:") || target))),
      );
      if (!canSendStatusDuringHold(held))
        throw new TeamError(
          409,
          "HOLD_ACTIVE_REPLY_REQUIRED",
          "Reply to the outstanding mail before sending status",
        );
      if (dispatch?.holdExpiresAt && dispatch.holdExpiresAt <= now)
        this.refreshHold(dispatch);
    }

    // Closed-worker follow-up reopen (stateful follow-up task semantics)
    if (
      dispatch &&
      dispatch.status === "closed" &&
      input.to === `dispatch:${dispatch.dispatchId}` &&
      (input.type === "handoff" || input.type === "question")
    ) {
      dispatch.status = "working";
      dispatch.liveness = "verified_alive";
      dispatch.followUpCount += 1;
      dispatch.worktreeLease.status = "active";
      dispatch.worktreeLease.cleanedAt = undefined;
      dispatch.lastOutputSnippet = `Reopened closed worker for follow-up #${dispatch.followUpCount}`;
      dispatch.updatedAt = now;
      const task = this.tasks.get(dispatch.taskId);
      if (task) {
        task.status = "dispatched";
        task.updatedAt = now;
      }
    }

    const wakesRecipient = doesTeamMailWakeRecipient(input.type);
    const mail = this.recordMail({
      runId: run.runId,
      taskId: dispatch?.taskId,
      dispatchId: dispatch?.dispatchId,
      from: input.from,
      to: input.to,
      type: input.type,
      subject: input.subject,
      body: input.body,
      wakesRecipient,
    });

    if (dispatch && input.type === "status") {
      dispatch.lastOutputSnippet = input.body.slice(0, 160);
      dispatch.updatedAt = now;
    }

    let createdNeedsYou: NeedsYouItem | undefined;
    if (dispatch && doesTeamMailCreateHold(input.type))
      this.refreshHold(dispatch);
    if (
      dispatch &&
      ((input.type === "question" &&
        input.from.startsWith("dispatch:") &&
        ["human-operator", "coordinator"].includes(input.to)) ||
        (input.type === "review_request" && input.to === "human-operator"))
    ) {
      const task = this.tasks.get(dispatch.taskId);
      if (task) {
        task.status = "needs_you";
        task.updatedAt = now;
      }

      const item: NeedsYouItem = {
        itemId: `ny-${randomUUID().slice(0, 8)}`,
        runId: run.runId,
        taskId: dispatch.taskId,
        dispatchId: dispatch.dispatchId,
        mailId: mail.mailId,
        reason: input.policyGate ? "policy_gate" : "decision_question",
        title: input.subject,
        question: input.body,
        options: input.options,
        retryAllowed: false,
        status: "open",
        createdAt: now,
      };
      this.needsYou.set(item.itemId, item);
      createdNeedsYou = item;
    }

    this.recomputeDagAndRunStatus(run.runId);
    await this.persistRun(run.runId);
    const snapshot = this.getPersistedRunSnapshot(run.runId);

    if (wakesRecipient) {
      this.broadcastUpdate(
        "orchestration.wakeup",
        {
          runId: run.runId,
          dispatchId: dispatch?.dispatchId,
          mail,
          ...(createdNeedsYou ? { needsYou: createdNeedsYou } : {}),
          snapshot,
        },
        run.tenantId,
      );
    } else {
      this.broadcastUpdate(
        "orchestration.updated",
        {
          runId: run.runId,
          reason: "mail_status",
          mail,
          snapshot,
        },
        run.tenantId,
      );
    }
    return mail;
  }

  /** Reply to a waiting question/escalation, releasing its 24h Mail Hold and waking the worker. */
  async replyToMail(input: {
    mailId: string;
    from?: string;
    body: string;
  }): Promise<{ mail: OrchestrationMail; snapshot: PersistedRunSnapshot }> {
    let targetMail: OrchestrationMail | undefined;
    for (const list of this.mailbox.values()) {
      const found = list.find((m) => m.mailId === input.mailId);
      if (found) {
        targetMail = found;
        break;
      }
    }
    if (!targetMail) {
      throw new Error(`Mail not found: ${input.mailId}`);
    }

    if (typeof input.body !== "string" || !input.body.trim())
      throw new ProjectError(400, "Missing reply");
    const run = this.runs.get(targetMail.runId);
    const now = Date.now();
    const dispatch = targetMail.dispatchId
      ? this.dispatches.get(targetMail.dispatchId)
      : undefined;

    for (const item of this.needsYou.values()) {
      if (item.mailId === targetMail.mailId && item.status === "open") {
        if (
          item.reason === "policy_gate" &&
          item.options?.includes("approved")
        ) {
          if (
            input.from?.startsWith("dispatch:") ||
            input.from?.startsWith("bot:")
          )
            throw new ProjectError(403, "Human approval required");
          if (
            !/^(approved?|rejected?|allow|deny|批准|同意|拒绝)$/i.test(
              input.body.trim(),
            )
          )
            throw new ProjectError(400, "Reply approved or rejected");
        }
        item.status = "resolved";
        item.resolution = input.body;
        item.resolvedAt = now;
      }
    }

    const replyMail = this.recordMail({
      runId: targetMail.runId,
      taskId: targetMail.taskId,
      dispatchId: targetMail.dispatchId,
      from: input.from || "human-operator",
      to: targetMail.from,
      type: "reply",
      subject: `Re: ${targetMail.subject}`,
      body: input.body,
      wakesRecipient: true,
      replyToMailId: targetMail.mailId,
    });

    if (dispatch && doesTeamMailCreateHold(targetMail.type)) {
      this.refreshHold(dispatch);
      const task = this.tasks.get(dispatch.taskId);
      if (
        task?.status === "needs_you" &&
        ![...this.needsYou.values()].some(
          (n) => n.dispatchId === dispatch.dispatchId && n.status === "open",
        )
      ) {
        task.status = "dispatched";
        task.updatedAt = now;
      }
    }
    this.recomputeDagAndRunStatus(targetMail.runId);
    await this.persistRun(targetMail.runId);
    const snapshot = this.getPersistedRunSnapshot(targetMail.runId)!;
    this.broadcastUpdate(
      "orchestration.wakeup",
      {
        runId: targetMail.runId,
        dispatchId: targetMail.dispatchId,
        mail: replyMail,
        snapshot,
      },
      run?.tenantId,
    );
    return { mail: replyMail, snapshot };
  }

  private async triggerAutoRework(params: {
    run: PersistedOrchestrationRun;
    task: OrchestrationTask;
    failedDispatch: PersistedWorkerDispatch;
    cause?: "gate_failed" | "worker_exited" | "changes_requested";
    gateCommand?: string;
    exitCode?: number;
    failureReason?: string;
    reviewedCommitSha?: string;
    summary: string;
    openBlockers?: string[];
    onPersistedAck?: () => void;
  }): Promise<PersistedRunSnapshot> {
    const { run, task, failedDispatch } = params;
    let lockHeld = true;
    this.processingTaskTermination.add(task.taskId);
    try {
      const now = Date.now();
      const currentRework = task.reworkCount ?? 0;
      const maxRework =
        task.maxReworkAttempts ??
        run.maxReworkAttempts ??
        DEFAULT_MAX_REWORK_ATTEMPTS;
      const nextRework = currentRework + 1;

      const cause =
        params.cause ??
        (task.reviewStatus === "changes_requested" ||
        failedDispatch.harness?.verdict === "changes_requested"
          ? "changes_requested"
          : "gate_failed");
      const gateExecuted = cause !== "worker_exited";
      const effectiveFailureReason =
        sanitizeDispatchFailureReason(
          params.failureReason ?? failedDispatch.harness?.failureReason,
        ) ?? "worker_exited";
      const reworkReason =
        cause === "changes_requested"
          ? "changes_requested"
          : cause === "worker_exited"
            ? effectiveFailureReason
            : "gate_failed";
      const validExitCode =
        typeof params.exitCode === "number" && Number.isFinite(params.exitCode)
          ? params.exitCode
          : undefined;
      const trimmedGateCommand =
        typeof params.gateCommand === "string" && params.gateCommand.trim()
          ? params.gateCommand.trim()
          : undefined;

      failedDispatch.status = "exited";
      failedDispatch.liveness = "confirmed_exited";
      failedDispatch.lastOutputSnippet =
        cause === "worker_exited"
          ? `Auto-QA rework #${nextRework}/${maxRework} triggered (worker exited before gate: ${effectiveFailureReason}${
              validExitCode !== undefined ? ` exitCode=${validExitCode}` : ""
            })`
          : cause === "changes_requested"
            ? `Auto-QA rework #${nextRework}/${maxRework} triggered (review changes_requested${
                params.reviewedCommitSha
                  ? ` commit=${params.reviewedCommitSha}`
                  : ""
              })`
            : `Auto-QA rework #${nextRework}/${maxRework} triggered (${
                trimmedGateCommand ?? "gate"
              }${
                validExitCode !== undefined ? ` exitCode=${validExitCode}` : ""
              })`;
      failedDispatch.updatedAt = now;

      task.reworkCount = nextRework;
      run.reworkCount = (run.reworkCount ?? 0) + 1;
      task.updatedAt = now;
      run.updatedAt = now;

      const reworkContext =
        cause === "worker_exited"
          ? [
              `[AUTO-QA REWORK ATTEMPT ${nextRework}/${maxRework}]`,
              `Previous Dispatch: ${failedDispatch.dispatchId}`,
              `Failure Reason: ${effectiveFailureReason}`,
              `Verification Gate: Not executed (worker exited before gate)`,
              ...(validExitCode !== undefined
                ? [`Process Exit Code: ${validExitCode}`]
                : []),
              `Failure Summary: ${params.summary}`,
              ...(params.openBlockers && params.openBlockers.length > 0
                ? [`Blockers: ${params.openBlockers.join("; ")}`]
                : []),
            ].join("\n")
          : cause === "changes_requested"
            ? [
                `[AUTO-QA REWORK ATTEMPT ${nextRework}/${maxRework}]`,
                `Previous Dispatch: ${failedDispatch.dispatchId}`,
                `Review Verdict: changes_requested`,
                ...(params.reviewedCommitSha
                  ? [`Reviewed Commit: ${params.reviewedCommitSha}`]
                  : []),
                ...(trimmedGateCommand
                  ? [`Verified Gate Command: ${trimmedGateCommand} (passed)`]
                  : []),
                `Failure Summary: ${params.summary}`,
                ...(params.openBlockers && params.openBlockers.length > 0
                  ? [`Blockers: ${params.openBlockers.join("; ")}`]
                  : []),
              ].join("\n")
            : [
                `[AUTO-QA REWORK ATTEMPT ${nextRework}/${maxRework}]`,
                `Previous Dispatch: ${failedDispatch.dispatchId}`,
                ...(trimmedGateCommand
                  ? [`Failed Gate Command: ${trimmedGateCommand}`]
                  : []),
                ...(validExitCode !== undefined
                  ? [`Exit Code: ${validExitCode}`]
                  : []),
                `Failure Summary: ${params.summary}`,
                ...(params.openBlockers && params.openBlockers.length > 0
                  ? [`Blockers: ${params.openBlockers.join("; ")}`]
                  : []),
              ].join("\n");

      this.lastTaskFailureSummaries.set(task.taskId, reworkContext);

      await this.emitAudit({
        tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
        category: "qa",
        action: "qa.rework_triggered",
        severity: "warn",
        actorId: "auto-qa",
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: failedDispatch.dispatchId,
        nodeId: failedDispatch.nodeId,
        summary: `Auto-QA triggered rework #${nextRework}/${maxRework} for "${task.title}": ${params.summary}`,
        metadata: {
          reworkCount: nextRework,
          maxReworkAttempts: maxRework,
          reason: reworkReason,
          gateExecuted,
          ...(gateExecuted && trimmedGateCommand
            ? { gateCommand: trimmedGateCommand }
            : {}),
          ...(validExitCode !== undefined ? { exitCode: validExitCode } : {}),
        },
        createdAt: now,
      });

      const escalationStopReason: EscalationStopReason | undefined =
        cause === "gate_failed"
          ? "gate_failed"
          : cause === "worker_exited"
            ? "exited"
            : undefined;

      this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: failedDispatch.dispatchId,
        from: `dispatch:${failedDispatch.dispatchId}`,
        to: "coordinator",
        type: "escalation",
        ...(escalationStopReason ? { stopReason: escalationStopReason } : {}),
        subject: `Auto-QA rework #${nextRework}/${maxRework} triggered: ${task.title}`,
        body: reworkContext,
        wakesRecipient: false,
        createdAt: now,
      });

      realtimeEvents.broadcastTo(
        "orchestration.rework_triggered" as RealtimeEventType,
        {
          runId: run.runId,
          taskId: task.taskId,
          previousDispatchId: failedDispatch.dispatchId,
          reworkCount: nextRework,
          maxReworkAttempts: maxRework,
          gateExecuted,
          ...(gateExecuted && trimmedGateCommand
            ? { gateCommand: trimmedGateCommand }
            : {}),
          ...(validExitCode !== undefined ? { exitCode: validExitCode } : {}),
          summary: params.summary,
          reason: reworkReason,
        },
        run.tenantId,
      );

      const project = run.projectId
        ? await this.projectSpaceStore?.getProject(
            run.tenantId ?? DEFAULT_TENANT_ID,
            run.projectId,
          )
        : undefined;
      // Re-evaluate both admission policies before placing project rework.
      // Prefer the same node if still connected and available; otherwise pick best idle_ready node
      let targetNodeId: string | undefined;
      if (
        !project &&
        failedDispatch.nodeId &&
        this.nodeBridge?.isConnected(failedDispatch.nodeId)
      ) {
        const sameNode = this.nodeBridge.getNode(failedDispatch.nodeId);
        if (
          sameNode &&
          sameNode.status !== "offline" &&
          sameNode.status !== "draining" &&
          sameNode.activeSlots < sameNode.maxSlots &&
          (sameNode.availability === "idle_ready" ||
            sameNode.availability === undefined ||
            (failedDispatch.priority ?? task.priority) === "urgent")
        ) {
          targetNodeId = sameNode.nodeId;
        }
      }

      if (!targetNodeId && this.nodeBridge) {
        const bot = await this.resolveBot(
          run.tenantId,
          run.projectId,
          task,
        ).catch((error) => {
          if (error instanceof ProjectError) return undefined;
          throw error;
        });
        const best =
          task.assignedBotId && !bot
            ? undefined
            : pickBestNode(
                task,
                this.nodeBridge.listOnlineNodes({ tenantId: run.tenantId }),
                {
                  project,
                  bot,
                  grantFor: (id) => this.nodeBridge?.getGrant(id),
                  repoRoot: failedDispatch.repoRoot || run.repository,
                },
              );
        targetNodeId = best?.nodeId;
      }

      task.status = "ready";
      task.activeDispatchId = undefined;

      if (targetNodeId || failedDispatch.runtimeMode === "simulated") {
        this.recomputeDagAndRunStatus(run.runId);
        try {
          await this.persistRun(run.runId);
        } catch (err) {
          this.pendingReworkPrompts.set(task.taskId, reworkContext);
          task.autoSchedule = true;
          this.recomputeDagAndRunStatus(run.runId);
          throw err;
        }
        params.onPersistedAck?.();
        // Hand off synchronously from termination/completing guards to startDispatchInternal's per-task lock
        this.completing.delete(failedDispatch.dispatchId);
        this.processingTaskTermination.delete(task.taskId);
        lockHeld = false;
        try {
          await this.startDispatchInternal(
            {
              runId: run.runId,
              taskId: task.taskId,
              nodeId: targetNodeId,
              repoRoot: failedDispatch.repoRoot,
              ...(trimmedGateCommand
                ? { gateCommand: trimmedGateCommand }
                : {}),
              assistantId: failedDispatch.assistantId,
              agentDialect: failedDispatch.agentDialect,
              effort: failedDispatch.effort,
              priority: failedDispatch.priority ?? task.priority,
              mountedAssetIds: task.spawnedByDispatchId
                ? task.mountedAssetIds
                : (task.mountedAssetIds ?? run.mountedAssetIds),
              disableExperienceInjection:
                failedDispatch.disableExperienceInjection ??
                task.disableExperienceInjection ??
                run.disableExperienceInjection,
              worktreeMode: failedDispatch.worktreeLease.mode,
              hostPlacement: failedDispatch.worktreeLease.hostPlacement,
              keepOpen: failedDispatch.keepOpen,
              allowSimulated: failedDispatch.runtimeMode === "simulated",
              promptContext: reworkContext,
            },
            { internalReworkAttempt: nextRework },
          );
        } catch {
          if (!task.activeDispatchId && task.status === "ready") {
            this.pendingReworkPrompts.set(task.taskId, reworkContext);
            task.autoSchedule = true;
            this.recomputeDagAndRunStatus(run.runId);
            await this.persistRun(run.runId);
          }
        }
      } else {
        this.pendingReworkPrompts.set(task.taskId, reworkContext);
        task.autoSchedule = true;
        this.recomputeDagAndRunStatus(run.runId);
        await this.persistRun(run.runId);
        params.onPersistedAck?.();
      }

      const snapshot = this.getPersistedRunSnapshot(run.runId)!;
      this.broadcastUpdate(
        "orchestration.updated",
        {
          runId: run.runId,
          reason: "rework_triggered",
          taskId: task.taskId,
          previousDispatchId: failedDispatch.dispatchId,
          reworkCount: nextRework,
          maxReworkAttempts: maxRework,
          snapshot,
        },
        run.tenantId,
      );
      return snapshot;
    } finally {
      if (lockHeld) {
        this.processingTaskTermination.delete(task.taskId);
      }
    }
  }

  async completeDispatch(
    input: DispatchCompletion,
    onPersistedAck?: () => void,
  ): Promise<PersistedRunSnapshot> {
    if (this.completing.has(input.dispatchId))
      throw new ProjectError(409, "Receipt already processing");
    this.completing.add(input.dispatchId);
    try {
      return await this.processReceipt(input, onPersistedAck);
    } finally {
      this.completing.delete(input.dispatchId);
    }
  }

  /**
   * Settle a dispatch (`worker_done`) with a VerificationReceipt.
   * Enforces AIFutureCity's hard completion rule: never mark a reported gate failure settled!
   */
  private async processReceipt(
    input: DispatchCompletion,
    onPersistedAck?: () => void,
  ): Promise<PersistedRunSnapshot> {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) throw new Error(`Dispatch not found: ${input.dispatchId}`);
    const task = this.tasks.get(dispatch.taskId);
    const run = this.runs.get(dispatch.runId);
    if (!task || !run) throw new Error(`Orphan dispatch: ${input.dispatchId}`);
    if (
      dispatch.status === "closed" ||
      task.reviewStatus === "pending_review" ||
      task.reviewStatus === "approved" ||
      task.activeDispatchId !== dispatch.dispatchId ||
      dispatch.status === "exited" ||
      dispatch.status === "preempted"
    )
      return this.getPersistedRunSnapshot(run.runId)!;
    if (
      [...this.needsYou.values()].some(
        (n) =>
          n.dispatchId === dispatch.dispatchId &&
          n.reason === "policy_gate" &&
          n.status === "open",
      )
    )
      throw new ProjectError(409, "Tool approval pending");
    if (input.exitCode !== undefined && input.exitCode !== 0)
      input = { ...input, gatePassed: false };

    if (dispatch.nodeId) {
      this.nodeBridge?.releaseSlot(dispatch.nodeId, dispatch.dispatchId);
    }

    const now = Date.now();
    const currentRework = task.reworkCount ?? 0;
    const maxRework =
      task.maxReworkAttempts ??
      run.maxReworkAttempts ??
      DEFAULT_MAX_REWORK_ATTEMPTS;

    const receipt: VerificationReceipt = {
      commitSha: input.commitSha,
      changedFiles: input.changedFiles ?? [],
      gateCommand: input.gateCommand,
      gatePassed: input.gatePassed,
      backgroundVerification: input.backgroundVerification,
      openBlockers: input.openBlockers ?? [],
      summary: input.summary,
      memoryRuleExtracted: input.memoryRuleExtracted,
      reworkAttempt: currentRework,
      verifiedAt: now,
    };
    task.receipt = receipt;
    task.updatedAt = now;

    const effectiveExitCode =
      typeof input.exitCode === "number" && Number.isFinite(input.exitCode)
        ? input.exitCode
        : input.gatePassed
          ? 0
          : 1;
    dispatch.harness = {
      ...dispatch.harness,
      gatePassed: input.gatePassed,
      ...(!input.gatePassed ? { failureReason: "gate_failed" } : {}),
      exitCode: effectiveExitCode,
      ...(typeof input.commitSha === "string" && input.commitSha.trim()
        ? { commitSha: input.commitSha.trim() }
        : {}),
      verifiedAt: now,
      changedFileCount: receipt.changedFiles.length,
    };

    // 1. Gate Failure -> Auto-QA Rework Loop or NeedsYou escalation
    if (!input.gatePassed) {
      if (
        !dispatch.keepOpen &&
        dispatch.worktreeLease.mode !== "current" &&
        dispatch.worktreeLease.status === "active"
      ) {
        await this.tryCleanupNodeWorktree(dispatch, "abandoned_cleaned", false);
      }

      if (currentRework < maxRework) {
        return this.triggerAutoRework({
          run,
          task,
          failedDispatch: dispatch,
          cause: "gate_failed",
          gateCommand: input.gateCommand,
          exitCode: effectiveExitCode,
          summary: input.summary,
          openBlockers: receipt.openBlockers,
          onPersistedAck,
        });
      }

      task.status = "needs_you";
      dispatch.status = "exited";
      dispatch.liveness = "confirmed_exited";
      dispatch.updatedAt = now;
      dispatch.lastOutputSnippet = `Gate failed (${input.gateCommand}) after ${currentRework}/${maxRework} rework attempts`;

      const wakeupMail = this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        from: `dispatch:${dispatch.dispatchId}`,
        to: "coordinator",
        type: "escalation",
        stopReason: "gate_failed",
        subject:
          maxRework > 0
            ? `Auto-QA rework exhausted (${currentRework}/${maxRework}): ${task.title}`
            : `Gate check failed: ${task.title}`,
        body: `Command: ${input.gateCommand}\nExit Code: ${input.exitCode ?? 1}\nSummary: ${input.summary}\nBlockers: ${
          receipt.openBlockers.join("; ") || "Gate returned non-zero exit"
        }`,
        wakesRecipient: true,
      });

      const nyReason: NeedsYouReason =
        maxRework > 0 ? "rework_exhausted" : "gate_failed";
      const ny: NeedsYouItem = {
        itemId: `ny-${randomUUID().slice(0, 8)}`,
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        mailId: wakeupMail.mailId,
        reason: nyReason,
        title:
          maxRework > 0
            ? `Rework Exhausted (${currentRework}/${maxRework}): ${task.title}`
            : `Gate blocked completion: ${task.title}`,
        question: `Verification gate "${input.gateCommand}" failed (${input.summary}). Human steering reply or manual retry required.`,
        retryAllowed: true,
        status: "open",
        createdAt: now,
      };
      this.needsYou.set(ny.itemId, ny);

      await this.emitAudit({
        tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
        category: "qa",
        action: "qa.gate_failed",
        severity: "error",
        actorId: "auto-qa",
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        nodeId: dispatch.nodeId,
        summary: `QA gate failed after ${currentRework}/${maxRework} rework attempts: ${input.summary}`,
        metadata: {
          gateCommand: input.gateCommand,
          exitCode: input.exitCode ?? 1,
          reworkCount: currentRework,
        },
        createdAt: now,
      });

      this.recomputeDagAndRunStatus(run.runId);
      await this.persistRun(run.runId);
      const snapshot = this.getPersistedRunSnapshot(run.runId)!;
      this.broadcastUpdate(
        "orchestration.wakeup",
        {
          runId: run.runId,
          dispatchId: dispatch.dispatchId,
          mail: wakeupMail,
          needsYou: ny,
          snapshot,
        },
        run.tenantId,
      );
      this.broadcastUpdate(
        "orchestration.updated",
        {
          runId: run.runId,
          reason: nyReason,
          taskId: task.taskId,
          snapshot,
        },
        run.tenantId,
      );
      return snapshot;
    }

    const project = run.projectId
      ? await this.projectSpaceStore?.getProject(
          run.tenantId ?? DEFAULT_TENANT_ID,
          run.projectId,
        )
      : undefined;
    const roster =
      project?.requireQaReview && this.botStore
        ? await this.buildProjectRoster(project.tenantId, project.projectId)
        : [];
    const assignedReviewer = roster.some(
      (b) => b.botId === dispatch.assignedBotId && b.teamRole === "qa_reviewer",
    );
    if (project?.requireQaReview && !(assignedReviewer && isReviewTask(task))) {
      const reviewer = roster.find(
        (b) =>
          b.isPrimaryQaReviewer &&
          b.teamRole === "qa_reviewer" &&
          !b.paused &&
          b.botId !== dispatch.assignedBotId &&
          b.dialect !== dispatch.agentDialect,
      );
      task.reviewStatus = "pending_review";
      task.reviewerBotId = reviewer?.botId;
      task.reviewerBotAddress = reviewer?.address;
      task.reviewerDispatchId = reviewer
        ? [...this.dispatches.values()].find(
            (candidate) =>
              candidate.runId === run.runId &&
              candidate.assignedBotId === reviewer.botId &&
              candidate.status === "working" &&
              this.tasks.get(candidate.taskId)?.activeDispatchId ===
                candidate.dispatchId,
          )?.dispatchId
        : undefined;
      dispatch.liveness = "confirmed_exited";
      await this.sendMail({
        runId: run.runId,
        dispatchId: dispatch.dispatchId,
        from: "dispatch:" + dispatch.dispatchId,
        to: reviewer?.address ?? "human-operator",
        type: "review_request",
        subject: "Review " + task.title,
        body: [
          reviewer
            ? "Review the verified changes."
            : "No eligible independent QA reviewer. Assign a reviewer or review manually.",
          "Task: " + task.taskId,
          "Commit: " + receipt.commitSha,
          receipt.summary,
          ...receipt.changedFiles,
        ].join("\n"),
      });
      return this.getPersistedRunSnapshot(run.runId)!;
    }
    task.reviewStatus = "not_required";
    return this.settleVerified(run, task, dispatch, receipt);
  }

  async submitReviewVerdict(
    taskId: string,
    input: SubmitReviewVerdictInput,
    actorBotId?: string,
  ): Promise<SubmitReviewVerdictResponse> {
    if (
      !isReviewVerdictValue(input.verdict) ||
      !input.summary?.trim() ||
      (input.blockingIssues !== undefined &&
        (!Array.isArray(input.blockingIssues) ||
          input.blockingIssues.some((i) => typeof i !== "string")))
    )
      throw new ProjectError(400, "Invalid verdict");
    const task = this.tasks.get(taskId);
    if (!task) throw new ProjectError(404, "Task not found");
    const d =
      task.activeDispatchId && this.dispatches.get(task.activeDispatchId);
    if (
      !d ||
      task.reviewStatus !== "pending_review" ||
      !task.receipt?.gatePassed
    )
      throw new ProjectError(409, "No pending review");
    if (this.pendingTerminalCommits.has(d.dispatchId))
      throw new TeamError(
        409,
        "TASK_LEASE_CONFLICT",
        "Receipt persistence is still pending",
      );
    const run = this.runs.get(task.runId)!;
    const receipt = task.receipt;
    if (
      (actorBotId && actorBotId !== task.reviewerBotId) ||
      (input.reviewerBotId !== undefined &&
        input.reviewerBotId !== task.reviewerBotId) ||
      (task.reviewerBotId && task.reviewerBotId === d.assignedBotId)
    )
      throw new ProjectError(403, "Reviewer mismatch");
    if (task.reviewerBotId && run.projectId) {
      const roster = await this.buildProjectRoster(
        run.tenantId ?? DEFAULT_TENANT_ID,
        run.projectId,
      );
      if (
        task.reviewStatus !== "pending_review" ||
        task.activeDispatchId !== d.dispatchId ||
        !roster.some(
          (b) =>
            b.botId === task.reviewerBotId &&
            b.isPrimaryQaReviewer &&
            !b.paused &&
            b.dialect !== d.agentDialect,
        )
      )
        throw new ProjectError(409, "Review assignment changed");
    }
    const reviewerDispatchId =
      input.reviewerDispatchId ?? task.reviewerDispatchId;
    if (reviewerDispatchId !== undefined) {
      const reviewer = this.dispatches.get(reviewerDispatchId);
      if (
        !reviewer ||
        reviewer.runId !== task.runId ||
        !task.reviewerBotId ||
        reviewer.assignedBotId !== task.reviewerBotId ||
        reviewer.agentDialect === d.agentDialect ||
        this.tasks.get(reviewer.taskId)?.activeDispatchId !==
          reviewer.dispatchId ||
        !["working", "waiting_reply"].includes(reviewer.status) ||
        (task.reviewerDispatchId &&
          task.reviewerDispatchId !== reviewer.dispatchId)
      )
        throw new ProjectError(409, "Stale reviewer dispatch");
      task.reviewerDispatchId = reviewer.dispatchId;
    }
    const request = this.mailbox
      .get(task.runId)
      ?.slice()
      .reverse()
      .find(
        (m) =>
          m.type === "review_request" &&
          m.dispatchId === d.dispatchId &&
          m.to === (task.reviewerBotAddress ?? "human-operator"),
      );
    if (!request) throw new ProjectError(409, "Missing review request");
    if (
      input.reviewedCommitSha !== undefined &&
      (typeof input.reviewedCommitSha !== "string" ||
        input.reviewedCommitSha !== receipt.commitSha)
    ) {
      throw new TeamError(
        409,
        "REVIEW_COMMIT_MISMATCH",
        `Reviewed commit SHA "${String(input.reviewedCommitSha)}" does not match pending receipt commit "${receipt.commitSha}"`,
      );
    }
    d.harness = {
      ...d.harness,
      verdict: input.verdict,
      reviewedCommitSha: input.reviewedCommitSha ?? receipt.commitSha,
      ...(input.verdict === "changes_requested"
        ? { failureReason: "review_rejected" }
        : {}),
    };
    for (const item of this.needsYou.values()) {
      if (item.mailId === request.mailId && item.status === "open") {
        item.status = "resolved";
        item.resolvedAt = Date.now();
        item.resolution = input.verdict;
      }
    }
    const feedback = [input.summary, ...(input.blockingIssues ?? [])].join(
      "\n",
    );
    task.reviewFeedback = feedback;
    task.reviewStatus = input.verdict;
    task.updatedAt = Date.now();
    const mail = this.recordMail({
      type: "review_verdict",
      runId: task.runId,
      taskId,
      dispatchId: d.dispatchId,
      replyToMailId: request.mailId,
      from: request.to,
      to: request.from,
      subject: input.verdict,
      body: feedback,
      wakesRecipient: true,
    });
    this.refreshHold(d);
    this.broadcastUpdate(
      "orchestration.wakeup",
      { runId: task.runId, dispatchId: d.dispatchId, mail },
      run.tenantId,
    );
    if (input.verdict === "approved") {
      await this.settleVerified(run, task, d, receipt);
      return { ok: true, task, reworkTriggered: false };
    }
    if (
      (task.reworkCount ?? 0) >=
      (task.maxReworkAttempts ??
        run.maxReworkAttempts ??
        DEFAULT_MAX_REWORK_ATTEMPTS)
    ) {
      await this.escalateDispatch(
        {
          dispatchId: d.dispatchId,
          stopReason: "policy_blocked",
          detail: feedback,
        },
        "rework_exhausted",
      );
      return { ok: true, task, reworkTriggered: false };
    }
    await this.triggerAutoRework({
      run,
      task,
      failedDispatch: d,
      cause: "changes_requested",
      gateCommand: receipt.gateCommand,
      reviewedCommitSha: input.reviewedCommitSha ?? receipt.commitSha,
      summary:
        "QA changes requested for " + receipt.commitSha + ": " + input.summary,
      openBlockers: input.blockingIssues,
    });
    const reworkDispatch = task.activeDispatchId
      ? this.dispatches.get(task.activeDispatchId)
      : undefined;
    return { ok: true, task, reworkTriggered: true, reworkDispatch };
  }

  private async settleVerified(
    run: PersistedOrchestrationRun,
    task: OrchestrationTask,
    dispatch: PersistedWorkerDispatch,
    receipt: VerificationReceipt,
  ) {
    const now = Date.now();
    const currentRework = task.reworkCount ?? 0;
    if (dispatch.assignedBotId && this.botStore) {
      try {
        await this.botStore.appendBotMemoryFact(
          run.tenantId ?? DEFAULT_TENANT_ID,
          dispatch.assignedBotId,
          receipt.summary,
          run.runId,
        );
      } catch {
        await this.emitAudit({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
          category: "dispatch",
          action: "bot.memory_failed",
          severity: "warn",
          actorId: "orchestrator",
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          summary: "Bot memory write failed",
        });
      }
    }
    // 2. Gate Passed -> Optional Auto-Merge (`worktree.merge` + `worktree.cleanup`)
    const project = run.projectId
      ? await this.projectSpaceStore?.getProject(
          run.tenantId ?? DEFAULT_TENANT_ID,
          run.projectId,
        )
      : undefined;
    const shouldAutoMerge = project
      ? project.status === "active" &&
        project.allowAutoMerge &&
        run.autoMerge === true &&
        task.autoMerge !== false
      : Boolean(task.autoMerge ?? run.autoMerge);
    const publish =
      (task.spec as TaskSpec & { publishBranch?: boolean }).publishBranch ??
      run.publishBranch;
    if (
      !shouldAutoMerge &&
      receipt.gatePassed === true &&
      publish === true &&
      dispatch.nodeId &&
      dispatch.worktreeLease.mode !== "current" &&
      this.nodeBridge
    ) {
      const prefix = (project?.publishPrBranchPrefix ?? "aifc/").replace(
        /\/+$/,
        "",
      );
      const remoteBranch = [prefix, project?.slug, task.taskId]
        .filter(Boolean)
        .join("/");
      const { worktreePath, branchName, baseRef } = dispatch.worktreeLease;
      try {
        if (
          ["main", project?.defaultBranch, baseRef].includes(remoteBranch) ||
          /[\s~^:?*\[\\]|\.\.|@\{|\/\//.test(remoteBranch)
        )
          throw new Error("Invalid remote branch");
        const result = await this.nodeBridge.request(
          dispatch.nodeId,
          "worktree.publish_branch",
          {
            gitAuth: project ? mintScopedGitAuth(project) : undefined,
            projectId: project?.projectId,
            worktreePath,
            branchName,
            baseRef,
            remoteBranch,
            title: task.title,
            summary: receipt.summary,
          },
        );
        if (result.pushed !== true || result.remoteBranch !== remoteBranch)
          throw new Error("Push failed");
        receipt.publishedBranch = result.remoteBranch;
        if (typeof result.prTitle === "string")
          receipt.prTitle = result.prTitle;
        if (typeof result.prBody === "string") receipt.prBody = result.prBody;
      } catch {
        await this.emitAudit({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
          category: "dispatch",
          action: "worktree.publish_failed",
          severity: "warn",
          actorId: "orchestrator",
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          nodeId: dispatch.nodeId,
          summary: "Feature branch publication failed",
        });
      }
      if (receipt.publishedBranch) {
        receipt.prState = "draft_only";
        await this.persistRun(run.runId).catch(() => undefined);
        if (
          project?.autoCreatePr &&
          project.status === "active" &&
          run.publishBranch
        ) {
          const result = await createGitPr(
            project,
            receipt.publishedBranch,
            run.baseBranch || project.defaultBranch,
            receipt.prTitle ?? task.title,
            receipt.prBody ?? receipt.summary,
          );
          Object.assign(receipt, result);
          await this.persistRun(run.runId).catch(() => undefined);
          await this.emitAudit({
            tenantId: project.tenantId,
            category: "dispatch",
            action: "git.pr_" + result.prState,
            severity: result.prState === "failed" ? "warn" : "info",
            actorId: "orchestrator",
            runId: run.runId,
            taskId: task.taskId,
            dispatchId: dispatch.dispatchId,
            nodeId: dispatch.nodeId,
            summary: "Git review request: " + result.prState,
            metadata: { ...result },
          });
        }
      }
    }
    if (
      shouldAutoMerge &&
      dispatch.worktreeLease.mode !== "current" &&
      dispatch.nodeId &&
      this.nodeBridge?.isConnected(dispatch.nodeId)
    ) {
      const repoRoot = dispatch.repoRoot || run.repository;
      let merged = false;
      let mergeCommitSha: string | undefined;
      let conflictFiles: string[] = [];
      let mergeErrorDetail: string | undefined;

      try {
        const mergeRes = await this.nodeBridge.request(
          dispatch.nodeId,
          "worktree.merge",
          {
            repoRoot,
            worktreePath: dispatch.worktreeLease.worktreePath,
            branchName: dispatch.worktreeLease.branchName,
            baseRef: dispatch.worktreeLease.baseRef || run.baseBranch,
            strategy: "ff-only",
            commitMessage: `merge(${task.taskId}): ${task.title}`,
          },
        );
        merged = Boolean(mergeRes.merged);
        mergeCommitSha = mergeRes.mergeCommitSha;
        conflictFiles = mergeRes.conflictFiles ?? [];
      } catch (err) {
        merged = false;
        mergeErrorDetail = err instanceof Error ? err.message : String(err);
      }

      if (!merged) {
        receipt.merged = false;
        const conflictSummary =
          conflictFiles.length > 0
            ? conflictFiles.join(", ")
            : (mergeErrorDetail ?? "merge conflict");
        receipt.openBlockers = [
          ...receipt.openBlockers,
          `Auto-merge conflict: ${conflictSummary}`,
        ];

        task.status = "needs_you";
        dispatch.status = "exited";
        dispatch.liveness = "confirmed_exited";
        dispatch.lastOutputSnippet = `Auto-merge conflict (${conflictSummary}); worktree preserved`;
        dispatch.updatedAt = Date.now();

        const conflictMail = this.recordMail({
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          from: `dispatch:${dispatch.dispatchId}`,
          to: "coordinator",
          type: "escalation",
          subject: `Auto-merge conflict: ${task.title}`,
          body: `Branch ${dispatch.worktreeLease.branchName} -> ${run.baseBranch} could not be merged automatically.\nConflicting files: ${conflictSummary}\nWorktree preserved at: ${dispatch.worktreeLease.worktreePath}`,
          wakesRecipient: true,
        });

        const conflictNy: NeedsYouItem = {
          itemId: `ny-${randomUUID().slice(0, 8)}`,
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          mailId: conflictMail.mailId,
          reason: "merge_conflict",
          title: `Auto-merge conflict: ${task.title}`,
          question: `Gate passed at ${receipt.commitSha}, but merging ${dispatch.worktreeLease.branchName} into ${run.baseBranch} hit conflicts in [${conflictSummary}]. Worktree is preserved at ${dispatch.worktreeLease.worktreePath} for manual resolution.`,
          retryAllowed: true,
          status: "open",
          createdAt: Date.now(),
        };
        this.needsYou.set(conflictNy.itemId, conflictNy);

        await this.emitAudit({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
          category: "dispatch",
          action: "worktree.merge_conflict",
          severity: "warn",
          actorId: "orchestrator",
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          nodeId: dispatch.nodeId,
          summary: `Auto-merge conflict on ${dispatch.worktreeLease.branchName} -> ${run.baseBranch}: ${conflictSummary}`,
          metadata: { conflictFiles },
        });

        this.recomputeDagAndRunStatus(run.runId);
        await this.persistRun(run.runId);
        const snapshot = this.getPersistedRunSnapshot(run.runId)!;
        this.broadcastUpdate(
          "orchestration.wakeup",
          {
            runId: run.runId,
            dispatchId: dispatch.dispatchId,
            mail: conflictMail,
            needsYou: conflictNy,
            snapshot,
          },
          run.tenantId,
        );
        this.broadcastUpdate(
          "orchestration.updated",
          {
            runId: run.runId,
            reason: "merge_conflict",
            taskId: task.taskId,
            conflictFiles,
            snapshot,
          },
          run.tenantId,
        );
        return snapshot;
      }

      receipt.merged = true;
      receipt.mergeCommitSha = mergeCommitSha || receipt.commitSha;

      await this.emitAudit({
        tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
        category: "dispatch",
        action: "worktree.merged",
        severity: "info",
        actorId: "orchestrator",
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        nodeId: dispatch.nodeId,
        summary: `Auto-merged ${dispatch.worktreeLease.branchName} into ${run.baseBranch} (${receipt.mergeCommitSha})`,
        metadata: {
          mergeCommitSha: receipt.mergeCommitSha,
          branchName: dispatch.worktreeLease.branchName,
          baseRef: run.baseBranch,
        },
      });
    }

    // 3. Finalize Settlement & Zero-Residue Worktree Cleanup (`merged_cleaned` vs `cleaned_unmerged`)
    task.status = "settled";
    dispatch.status = "closed";
    dispatch.liveness = "confirmed_exited";
    dispatch.holdMailId = undefined;
    dispatch.holdExpiresAt = undefined;
    dispatch.updatedAt = now;

    const settledLeaseStatus: WorktreeLeaseStatus =
      receipt.merged === true ? "merged_cleaned" : "cleaned_unmerged";

    if (!dispatch.keepOpen && dispatch.worktreeLease.mode !== "current") {
      await this.tryCleanupNodeWorktree(dispatch, settledLeaseStatus, false);
    }

    await this.emitAudit({
      tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
      category: "qa",
      action: "qa.gate_passed",
      severity: "info",
      actorId: "auto-qa",
      runId: run.runId,
      taskId: task.taskId,
      dispatchId: dispatch.dispatchId,
      nodeId: dispatch.nodeId,
      summary: `Task "${task.title}" passed verification gate (${receipt.gateCommand}) after ${currentRework} rework(s)`,
      metadata: {
        commitSha: receipt.mergeCommitSha ?? receipt.commitSha,
        gateCommand: receipt.gateCommand,
        reworkCount: currentRework,
        leaseStatus: dispatch.worktreeLease.status,
      },
      createdAt: now,
    });

    // 4. Auto-Distill Structured Anti-Pitfall Experience into Compounding Flywheel
    let distilledEntry:
      | {
          entry: import("@aifc/protocol").ExperienceEntry;
          deduplicated: boolean;
        }
      | undefined;
    if (this.experienceStore) {
      let previousFailureSummary = this.lastTaskFailureSummaries.get(
        task.taskId,
      );
      if (!previousFailureSummary && currentRework > 0) {
        const priorEscalation = [...(this.mailbox.get(run.runId) ?? [])]
          .reverse()
          .find(
            (m) =>
              m.taskId === task.taskId &&
              m.type === "escalation" &&
              (m.stopReason === "gate_failed" ||
                m.stopReason === "exited" ||
                m.stopReason === undefined),
          );
        previousFailureSummary = priorEscalation?.body;
      }
      this.lastTaskFailureSummaries.delete(task.taskId);

      try {
        distilledEntry = await this.experienceStore.distill({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          repoPattern: dispatch.repoRoot || run.repository,
          dialect: dispatch.agentDialect,
          taskTitle: task.title,
          taskTarget: task.spec.target,
          summary: receipt.summary,
          changedFiles: receipt.changedFiles ?? [],
          gateCommand: receipt.gateCommand,
          gatePassed: true,
          commitSha: receipt.mergeCommitSha ?? receipt.commitSha,
          reworkCount: currentRework,
          previousFailureSummary,
          memoryRuleExtracted: receipt.memoryRuleExtracted,
        });
        receipt.distilledExperienceId = distilledEntry.entry.id;
        task.distilledExperienceId = distilledEntry.entry.id;
        dispatch.distilledExperienceId = distilledEntry.entry.id;

        await this.emitAudit({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
          category: "experience",
          action: "experience.distilled",
          severity: "info",
          actorId: "orchestrator",
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          nodeId: dispatch.nodeId,
          summary: `Auto-distilled ${
            distilledEntry.entry.reworkRecovered ? "rework-recovered " : ""
          }experience "${distilledEntry.entry.title}" (${distilledEntry.entry.id})`,
          metadata: {
            experienceId: distilledEntry.entry.id,
            reworkRecovered: distilledEntry.entry.reworkRecovered,
            deduplicated: distilledEntry.deduplicated,
          },
          createdAt: now,
        });
      } catch (err) {
        console.warn(
          "[gateway:orchestrator] Auto-distillation failed:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    dispatch.lastOutputSnippet = receipt.merged
      ? `Settled & merged (${receipt.mergeCommitSha}) · ${receipt.gateCommand} passed`
      : `Settled (${receipt.commitSha}) · ${receipt.gateCommand} passed`;

    for (const item of this.needsYou.values()) {
      if (
        (item.dispatchId === dispatch.dispatchId ||
          item.taskId === task.taskId) &&
        item.status === "open"
      ) {
        item.status = "resolved";
        item.resolution = `Settled at ${receipt.mergeCommitSha ?? receipt.commitSha}`;
        item.resolvedAt = now;
      }
    }

    const wakeupMail = this.recordMail({
      runId: run.runId,
      taskId: task.taskId,
      dispatchId: dispatch.dispatchId,
      from: `dispatch:${dispatch.dispatchId}`,
      to: "coordinator",
      type: "worker_done",
      subject: `Settled: ${task.title} (${receipt.mergeCommitSha ?? receipt.commitSha})`,
      body: `${receipt.summary}\nGate: ${receipt.gateCommand} (PASS)${
        receipt.merged ? `\nAuto-Merge SHA: ${receipt.mergeCommitSha}` : ""
      }\nWorktree: ${
        dispatch.worktreeLease.status === "merged_cleaned"
          ? `${dispatch.worktreeLease.branchName} merged & cleaned (0 residue)`
          : dispatch.worktreeLease.status === "cleaned_unmerged"
            ? `${dispatch.worktreeLease.branchName} verified & cleaned (unmerged, 0 residue)`
            : dispatch.worktreeLease.branchName
      }`,
      wakesRecipient: true,
    });

    if (
      this.assistantConfig &&
      (receipt.memoryRuleExtracted || receipt.summary)
    ) {
      this.assistantConfig.appendMemoryEntry(
        dispatch.assistantId,
        dispatch.assistantId,
        {
          id: `mem-${randomUUID().slice(0, 8)}`,
          runId: run.runId,
          summary: receipt.summary,
          ruleExtracted: receipt.memoryRuleExtracted,
          commitSha: receipt.mergeCommitSha ?? receipt.commitSha,
          createdAt: now,
        },
      );
      await this.persistAssistantsData?.();
    }

    this.recomputeDagAndRunStatus(run.runId);
    await this.persistRun(run.runId);
    let snapshot = this.getPersistedRunSnapshot(run.runId)!;
    if (distilledEntry) {
      realtimeEvents.broadcastTo(
        "experience.distilled",
        {
          runId: run.runId,
          taskId: task.taskId,
          dispatchId: dispatch.dispatchId,
          entry: distilledEntry.entry,
          deduplicated: distilledEntry.deduplicated,
        },
        run.tenantId,
      );
    }
    this.broadcastUpdate(
      "orchestration.wakeup",
      {
        runId: run.runId,
        dispatchId: dispatch.dispatchId,
        mail: wakeupMail,
        snapshot,
      },
      run.tenantId,
    );
    this.broadcastUpdate(
      "orchestration.updated",
      {
        runId: run.runId,
        reason: "task_settled",
        taskId: task.taskId,
        snapshot,
      },
      run.tenantId,
    );

    const hasNewlyUnlockedAutoTasks = snapshot.tasks.some(
      (t) =>
        t.status === "ready" && Boolean(t.autoSchedule ?? run.autoSchedule),
    );
    if (hasNewlyUnlockedAutoTasks) {
      await this.scheduler.tick({
        runId: run.runId,
        trigger: "dag_unlocked",
      });
      snapshot = this.getPersistedRunSnapshot(run.runId)!;
    }

    return snapshot;
  }

  /**
   * Liveness-aware escalation (`lost` vs `exited` vs `policy_blocked`).
   */
  async escalateDispatch(
    input: {
      dispatchId: string;
      stopReason: "exited" | "lost" | "policy_blocked";
      detail: string;
    },
    reasonOverride?: "rework_exhausted",
  ): Promise<PersistedRunSnapshot> {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) throw new Error(`Dispatch not found: ${input.dispatchId}`);
    const task = this.tasks.get(dispatch.taskId);
    const run = this.runs.get(dispatch.runId);
    if (!task) throw new Error(`Task not found: ${dispatch.taskId}`);

    if (task.reviewStatus === "pending_review")
      throw new ProjectError(409, "Review pending");
    if (dispatch.nodeId) {
      this.nodeBridge?.releaseSlot(dispatch.nodeId, dispatch.dispatchId);
    }

    const now = Date.now();
    const isLost = input.stopReason === "lost";
    dispatch.status = isLost ? "lost" : "exited";
    dispatch.liveness = isLost ? "unverifiable" : "confirmed_exited";
    dispatch.lastOutputSnippet = `[${input.stopReason.toUpperCase()}] ${input.detail}`;
    dispatch.updatedAt = now;

    task.status = "needs_you";
    task.updatedAt = now;

    const mail = this.recordMail({
      runId: dispatch.runId,
      taskId: dispatch.taskId,
      dispatchId: dispatch.dispatchId,
      from: "runtime-watchdog",
      to: "coordinator",
      type: "escalation",
      stopReason: input.stopReason,
      subject: isLost
        ? `Worker liveness unverifiable (LOST): ${task.title}`
        : `Worker stopped (${input.stopReason}): ${task.title}`,
      body: isLost
        ? `${input.detail}\nSafety Guard: Automatic retry/mail blocked while liveness is unverifiable to prevent split-brain writes.`
        : input.detail,
      wakesRecipient: true,
    });

    const ny: NeedsYouItem = {
      itemId: `ny-${randomUUID().slice(0, 8)}`,
      runId: dispatch.runId,
      taskId: dispatch.taskId,
      dispatchId: dispatch.dispatchId,
      mailId: mail.mailId,
      reason:
        reasonOverride ??
        (isLost
          ? "liveness_unverifiable"
          : input.stopReason === "policy_blocked"
            ? "policy_gate"
            : "worker_exited"),
      title: isLost
        ? `Liveness Unverifiable: ${dispatch.dispatchId}`
        : `Worker Exited Without worker_done: ${dispatch.dispatchId}`,
      question: isLost
        ? `Heartbeat lost on ${dispatch.worktreeLease.hostLabel}. Confirm remote process status before unlocking or re-dispatching.`
        : `${input.detail}. Safe to respawn worker in fresh worktree.`,
      retryAllowed: !isLost,
      status: "open",
      createdAt: now,
    };
    this.needsYou.set(ny.itemId, ny);

    this.recomputeDagAndRunStatus(dispatch.runId);
    await this.persistRun(dispatch.runId);
    const snapshot = this.getPersistedRunSnapshot(dispatch.runId)!;
    this.broadcastUpdate(
      "orchestration.wakeup",
      {
        runId: dispatch.runId,
        dispatchId: dispatch.dispatchId,
        mail,
        needsYou: ny,
        snapshot,
      },
      run?.tenantId,
    );
    return snapshot;
  }

  /** Safe retry: refused when worker liveness is `unverifiable` (`lost`). */
  async retryDispatch(input: {
    dispatchId: string;
    nodeId?: string;
    command?: string;
    repoRoot?: string;
    forceAfterHumanLivenessConfirm?: boolean;
  }): Promise<PersistedWorkerDispatch> {
    const prev = this.dispatches.get(input.dispatchId);
    if (!prev) throw new Error(`Dispatch not found: ${input.dispatchId}`);

    if (
      prev.status === "working" ||
      prev.status === "waiting_reply" ||
      this.completing.has(prev.dispatchId) ||
      this.pendingTerminalCommits.has(prev.dispatchId) ||
      this.hasPendingTerminalCommitForTask(prev.taskId) ||
      this.inFlightTaskDispatches.has(prev.taskId) ||
      this.processingTaskTermination.has(prev.taskId)
    ) {
      throw new TeamError(
        409,
        "TASK_LEASE_CONFLICT",
        `Dispatch "${prev.dispatchId}" is still active and cannot be retried concurrently`,
      );
    }

    if (
      prev.liveness === "unverifiable" &&
      !input.forceAfterHumanLivenessConfirm
    ) {
      throw new Error(
        `RETRY_BLOCKED_UNVERIFIABLE_LIVENESS: Dispatch ${prev.dispatchId} has unverifiable liveness (lost). Human confirmation required before retry.`,
      );
    }

    const now = Date.now();
    if (this.tasks.get(prev.taskId)?.reviewStatus === "pending_review")
      throw new TeamError(409, "TASK_LEASE_CONFLICT", "Review pending");

    if (prev.liveness === "unverifiable" && input.forceAfterHumanLivenessConfirm) {
      prev.liveness = "confirmed_exited";
      if (prev.status === "lost") {
        prev.status = "exited";
      }
    }

    await this.tryCleanupNodeWorktree(prev, "abandoned_cleaned", false);
    prev.updatedAt = now;

    for (const item of this.needsYou.values()) {
      if (
        (item.dispatchId === prev.dispatchId || item.taskId === prev.taskId) &&
        item.status === "open"
      ) {
        item.status = "resolved";
        item.resolution = "Cleaned previous lease and respawned fresh worker";
        item.resolvedAt = now;
      }
    }

    const task = this.tasks.get(prev.taskId);
    if (task) {
      task.status = "ready";
      if (task.activeDispatchId === prev.dispatchId) {
        task.activeDispatchId = undefined;
      }
      task.updatedAt = now;
    }

    await this.persistRun(prev.runId);

    const retryNodeId =
      input.nodeId ??
      (prev.nodeId && this.nodeBridge?.isConnected(prev.nodeId)
        ? prev.nodeId
        : undefined);

    return this.startDispatch({
      runId: prev.runId,
      taskId: prev.taskId,
      nodeId: retryNodeId,
      command: input.command,
      repoRoot: input.repoRoot ?? prev.repoRoot,
      assistantId: prev.assistantId,
      agentDialect: prev.agentDialect,
      effort: prev.effort,
      priority: prev.priority,
      mountedAssetIds: this.tasks.get(prev.taskId)?.mountedAssetIds,
      disableExperienceInjection: prev.disableExperienceInjection,
      worktreeMode: prev.worktreeLease.mode,
      hostPlacement: prev.worktreeLease.hostPlacement,
      keepOpen: prev.keepOpen,
    });
  }

  private async persistRun(runId: string): Promise<void> {
    const snapshot = this.getPersistedRunSnapshot(runId);
    if (!snapshot) return;
    // Persist Run options atomically in the existing per-Run JSON column.
    // Only serialize known keys, never accept nested options from API callers.
    const { projectId, projectName, repoUrl, publishBranch, mountedAssetIds } =
      snapshot.run;
    const ids =
      mountedAssetIds || projectId || publishBranch
        ? {
            mcpIds: mountedAssetIds?.mcpIds,
            skillIds: mountedAssetIds?.skillIds,
            ...(projectId || publishBranch
              ? {
                  runOptions: {
                    projectId,
                    projectName,
                    repoUrl,
                    publishBranch,
                  },
                }
              : {}),
          }
        : undefined;
    try {
      await this.history.persist({
        ...snapshot,
        run: { ...snapshot.run, mountedAssetIds: ids },
        tasks: snapshot.tasks.map((t) => ({
          ...t,
          spec: { ...t.spec, botAssignment: assignment(t) },
        })),
        dispatches: snapshot.dispatches.map((d) => ({
          ...d,
          worktreeLease: { ...d.worktreeLease, botAssignment: assignment(d) },
        })),
      });
    } catch (err) {
      if (
        (typeof err === "object" || typeof err === "function") &&
        err !== null
      ) {
        this.persistFailures.add(err);
      }
      throw err;
    }
  }

  private recordMail(
    entry: Omit<OrchestrationMail, "mailId" | "createdAt"> & {
      createdAt?: number;
    },
  ): OrchestrationMail {
    const mail: OrchestrationMail = {
      ...entry,
      mailId: `mail-${randomUUID().slice(0, 8)}`,
      createdAt: entry.createdAt ?? Date.now(),
    };
    const list = this.mailbox.get(entry.runId) ?? [];
    list.push(mail);
    this.mailbox.set(entry.runId, list);
    return mail;
  }

  private recomputeDagAndRunStatus(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    const runTasks = [...this.tasks.values()].filter((t) => t.runId === runId);

    for (const task of runTasks) {
      if (task.status === "pending") {
        const depsSettled = task.dependsOn.every(
          (depId) => this.tasks.get(depId)?.status === "settled",
        );
        if (depsSettled) {
          task.status = "ready";
          task.updatedAt = Date.now();
        }
      }
    }

    const openNeedsYou = [...this.needsYou.values()].some(
      (n) => n.runId === runId && n.status === "open",
    );
    if (openNeedsYou || runTasks.some((t) => t.status === "needs_you")) {
      run.status = "needs_you";
    } else if (runTasks.some((t) => t.status === "failed")) {
      run.status = "failed";
    } else if (
      runTasks.length > 0 &&
      runTasks.every((t) => t.status === "settled")
    ) {
      run.status = "completed";
    } else {
      run.status = "active";
    }
    run.updatedAt = Date.now();
  }

  private broadcastUpdate(
    event: "orchestration.updated" | "orchestration.wakeup",
    payload: Record<string, unknown>,
    tenantId?: string,
  ): void {
    realtimeEvents.broadcastTo(event, payload, tenantId);
  }

  private seedShowcaseRun(): void {
    const baseTs = Date.now() - 8 * 60 * 1000;
    const runId = "run-aifc-core-01";
    this.runs.set(runId, {
      runId,
      tenantId: DEFAULT_TENANT_ID,
      workspaceId: "workspace-demo",
      title: "网关多宿主编排协议与 MEMORY.md 同步闭环改造",
      goal: "基于隔离 Worktree 沙箱完成网关编排状态机、反应式信箱与无侵入记忆账本升级",
      repository: "ai-future-city",
      baseBranch: "origin/main",
      status: "needs_you",
      runtimeMode: "simulated",
      reworkCount: 0,
      maxReworkAttempts: 2,
      autoMerge: false,
      autoSchedule: false,
      createdAt: baseTs,
      updatedAt: baseTs + 6 * 60 * 1000,
    });

    const t1: OrchestrationTask = {
      taskId: "task-aifc-1",
      runId,
      title: "锁定 packages/protocol 编排状态机与信箱帧契约",
      dependsOn: [],
      preferredDialect: "gemini",
      worktreeMode: "current",
      status: "settled",
      activeDispatchId: "disp-proto-01",
      reworkCount: 0,
      maxReworkAttempts: 2,
      autoMerge: false,
      autoSchedule: false,
      requeueCount: 0,
      priority: "normal",
      spec: {
        target: "packages/protocol/src/orchestration.ts",
        constraints: ["保持既有 RpcFrame 100% 向后兼容"],
        editablePaths: ["packages/protocol/src/**"],
        requiredEvidence: ["pnpm --filter @aifc/protocol typecheck"],
        deliverable:
          "OrchestrationRun / WorkerDispatch / VerificationReceipt 共享类型",
      },
      receipt: {
        commitSha: "dc5bd78",
        changedFiles: [
          "packages/protocol/src/orchestration.ts",
          "packages/protocol/src/index.ts",
        ],
        gateCommand: "pnpm --filter @aifc/protocol build",
        gatePassed: true,
        backgroundVerification: "Schema AST export check: 0 breaking diffs",
        openBlockers: [],
        summary:
          "完成三级编排状态机（Run/Task/Dispatch）与反应式唤醒信箱契约锁定",
        memoryRuleExtracted:
          "status 信箱帧仅落账本不触发唤醒；waiting_reply 期间启用 24h Mail Hold 防噪音覆盖",
        verifiedAt: baseTs + 2 * 60 * 1000,
      },
      createdAt: baseTs,
      updatedAt: baseTs + 2 * 60 * 1000,
    };

    const t2: OrchestrationTask = {
      taskId: "task-aifc-2",
      runId,
      title: "独立子工作树实现网关编排引擎与 sync-cli MEMORY.md 蒸馏",
      dependsOn: ["task-aifc-1"],
      preferredDialect: "claude-code",
      worktreeMode: "new-child",
      status: "needs_you",
      activeDispatchId: "disp-gw-02",
      reworkCount: 0,
      maxReworkAttempts: 2,
      autoMerge: false,
      autoSchedule: false,
      requeueCount: 0,
      priority: "normal",
      spec: {
        target:
          "backend/gateway/src/collaboration/orchestrator.ts & client/sync-cli",
        constraints: [
          "严禁修改主工作区未提交文件",
          "失联 lost 状态必须阻断自动重试防止双写",
        ],
        editablePaths: ["backend/gateway/src/**", "client/sync-cli/src/**"],
        requiredEvidence: ["pnpm typecheck && pnpm build", "git diff --check"],
        deliverable:
          "网关 /api/orchestration/* 接口与 ~/.aifuturecity/MEMORY.md 同步器",
      },
      createdAt: baseTs + 1000,
      updatedAt: baseTs + 5 * 60 * 1000,
    };

    const t3: OrchestrationTask = {
      taskId: "task-aifc-3",
      runId,
      title: "后台非抢占 CDP 渲染校验与门户实时信箱联调签核",
      dependsOn: ["task-aifc-2"],
      preferredDialect: "deepseek-harness",
      worktreeMode: "new-top-level",
      status: "pending",
      reworkCount: 0,
      maxReworkAttempts: 2,
      autoMerge: false,
      autoSchedule: false,
      requeueCount: 0,
      priority: "idle",
      spec: {
        target: "Aifuturecity Workspace 编排控制台与 :3001 网关在线实测",
        constraints: [
          "AIFC_BACKGROUND_LAUNCH=1 隐藏渲染器截图，严禁抢占桌面焦点",
          "门禁未通过严禁标记 settled",
        ],
        editablePaths: [
          "src/app/api/orchestration.ts",
          "src/app/pages/Workspace.tsx",
        ],
        requiredEvidence: ["pnpm build", "HTTP/WS 往返实测 0 控制台报错"],
        deliverable: "端到端 VerificationReceipt 与跨仓 SHA 清零台账",
      },
      createdAt: baseTs + 2000,
      updatedAt: baseTs + 2000,
    };

    this.tasks.set(t1.taskId, t1);
    this.tasks.set(t2.taskId, t2);
    this.tasks.set(t3.taskId, t3);

    const d1: PersistedWorkerDispatch = {
      dispatchId: "disp-proto-01",
      runId,
      taskId: t1.taskId,
      assistantId: "local-openclaw-001",
      runtimeMode: "simulated",
      agentDialect: "gemini",
      effort: "medium",
      worktreeLease: {
        leaseId: "lease-proto-01",
        mode: "current",
        branchName: "origin/main",
        worktreePath: "/workspace/ai-future-city",
        baseRef: "origin/main",
        hostPlacement: "local",
        hostLabel: "local-aifc-daemon",
        status: "merged_cleaned",
        createdAt: baseTs + 10_000,
        cleanedAt: baseTs + 120_000,
      },
      status: "closed",
      liveness: "confirmed_exited",
      keepOpen: false,
      followUpCount: 0,
      lastOutputSnippet:
        "Settled (dc5bd78) · pnpm --filter @aifc/protocol build passed",
      startedAt: baseTs + 10_000,
      updatedAt: baseTs + 120_000,
    };

    const holdMailId = "mail-hold-q1";
    const d2: PersistedWorkerDispatch = {
      dispatchId: "disp-gw-02",
      runId,
      taskId: t2.taskId,
      assistantId: "local-openclaw-001",
      runtimeMode: "simulated",
      agentDialect: "claude-code",
      effort: "high",
      worktreeLease: {
        leaseId: "lease-gw-02",
        mode: "new-child",
        branchName: "wt/aifc-core-01-gateway-engine",
        worktreePath: "/tmp/ai-future-city-wt/disp-gw-02",
        baseRef: "origin/main",
        hostPlacement: "local",
        hostLabel: "local-aifc-daemon",
        status: "active",
        createdAt: baseTs + 130_000,
      },
      status: "waiting_reply",
      liveness: "verified_alive",
      holdMailId,
      holdExpiresAt: Date.now() + TEAM_MAIL_HOLD_DURATION_MS,
      keepOpen: false,
      followUpCount: 0,
      lastOutputSnippet:
        "Waiting on decision gate: MEMORY.md retention & lost-worker retry policy",
      startedAt: baseTs + 130_000,
      updatedAt: baseTs + 300_000,
    };

    this.dispatches.set(d1.dispatchId, d1);
    this.dispatches.set(d2.dispatchId, d2);
    this.taskFenceTokens.set(t1.taskId, d1.worktreeLease.fenceToken ?? 1);
    this.taskFenceTokens.set(t2.taskId, d2.worktreeLease.fenceToken ?? 1);

    this.mailbox.set(runId, [
      {
        mailId: "mail-seed-1",
        runId,
        taskId: t1.taskId,
        dispatchId: d1.dispatchId,
        from: `dispatch:${d1.dispatchId}`,
        to: "coordinator",
        type: "worker_done",
        subject:
          "Settled: 锁定 packages/protocol 编排状态机与信箱帧契约 (dc5bd78)",
        body: "已导出 Run/Task/Dispatch 状态机与 VerificationReceipt 类型，门禁编译通过。",
        wakesRecipient: true,
        createdAt: baseTs + 120_000,
      },
      {
        mailId: "mail-seed-2",
        runId,
        taskId: t2.taskId,
        dispatchId: d2.dispatchId,
        from: `dispatch:${d2.dispatchId}`,
        to: "coordinator",
        type: "status",
        subject: "Worktree 编译进度心跳",
        body: "已在 /tmp/ai-future-city-wt/disp-gw-02 完成信箱状态机与 MEMORY.md 映射器初稿（此 status 帧不触发唤醒）。",
        wakesRecipient: false,
        createdAt: baseTs + 210_000,
      },
      {
        mailId: holdMailId,
        runId,
        taskId: t2.taskId,
        dispatchId: d2.dispatchId,
        from: `dispatch:${d2.dispatchId}`,
        to: "human-operator",
        type: "question",
        subject:
          "Needs You：失联 Worker（lost）恢复策略与 MEMORY.md 保留上限确认",
        body: "检测到远程节点可能出现网络抖动导致 liveness=unverifiable：是否严格锁定禁止自动重放写操作（需人工确认存活态后再重派），并将每个助手的 MEMORY.md 蒸馏账本上限设为最近 50 条？",
        wakesRecipient: true,
        createdAt: baseTs + 300_000,
      },
    ]);

    this.needsYou.set("ny-seed-01", {
      itemId: "ny-seed-01",
      runId,
      taskId: t2.taskId,
      dispatchId: d2.dispatchId,
      mailId: holdMailId,
      reason: "decision_question",
      title: "失联 Worker 防双写锁与 MEMORY.md 账本容量策略确认",
      question:
        "是否确认启用 liveness=unverifiable 强阻断保护（禁止自动重试防双写），并按单助手最近 50 条上限蒸馏写入 ~/.aifuturecity/MEMORY.md？",
      options: [
        "确认启用强阻断保护 + 50 条 MEMORY.md 蒸馏上限，继续执行门禁自测",
        "确认启用强阻断保护，MEMORY.md 仅记录含 commitSha 的结项规则",
      ],
      retryAllowed: false,
      status: "open",
      createdAt: baseTs + 300_000,
    });

    this.assistantConfig?.appendMemoryEntry(
      "local-openclaw-001",
      "local-openclaw-001",
      {
        id: "mem-seed-01",
        runId,
        summary:
          "完成三级编排状态机（Run/Task/Dispatch）与反应式唤醒信箱契约锁定",
        ruleExtracted:
          "status 信箱帧仅落账本不触发唤醒；waiting_reply 期间启用 24h Mail Hold 防噪音覆盖",
        commitSha: "dc5bd78",
        createdAt: baseTs + 120_000,
      },
    );
  }
}
