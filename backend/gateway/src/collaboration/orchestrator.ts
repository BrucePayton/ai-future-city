import type { ArtifactStore } from "../db/artifact-store.js";
import { ResourceBudgetService } from "../services/resource-budget.js";
import { mintScopedGitAuth } from "../services/git-credential-service.js";
import { assembleCapabilities } from "./capability-assembler.js";
import {
  NESTED_SUBAGENT_MAX_DEPTH,
  TEAM_MAIL_HOLD_DURATION_MS,
  canSendStatusDuringHold,
  doesTeamMailCreateHold,
  doesTeamMailWakeRecipient,
  isReviewVerdictValue,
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
} from "../server/node-bridge-ws.js";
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

export class TeamError extends ProjectError {
  constructor(
    status: number,
    readonly code: string,
    message: string,
  ) {
    super(status, message);
  }
}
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
  private initialized = false;
  private unbindNodeEvent?: () => void;
  private unbindNodeOffline?: () => void;

  botStore?: BotStore;
  artifactStore?: ArtifactStore;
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
    nodeBridge?: NodeBridgeRegistry;
    seedDefaultRun?: boolean;
    autoStartScheduler?: boolean;
    schedulerIntervalMs?: number;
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
    this.assetsStore = deps?.assetsStore;
    this.experienceStore = deps?.experienceStore;
    this.metricsStore = deps?.metricsStore;
    this.llmPlanner = deps?.llmPlanner;
    this.seedDefaultRun = deps?.seedDefaultRun !== false;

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
          const snap = this.getPersistedRunSnapshot(runId);
          if (snap) {
            void this.store.saveRunSnapshot(snap);
          }
        }
      }
    } else if (!this.store) {
      this.initialized = true;
      if (this.seedDefaultRun) {
        this.seedShowcaseRun();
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
    }
    this.initialized = true;
  }

  attachNodeBridge(nodeBridge: NodeBridgeRegistry): void {
    this.unbindNodeEvent?.();
    this.unbindNodeOffline?.();
    this.nodeBridge = nodeBridge;
    this.scheduler.attachNodeBridge(nodeBridge);
    this.unbindNodeEvent = nodeBridge.onNodeEvent((nodeId, frame) =>
      this.handleNodeEvent(nodeId, frame),
    );
    this.unbindNodeOffline = nodeBridge.onNodeOffline((nodeId, reason) =>
      this.handleNodeOffline(nodeId, reason),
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
    this.unbindNodeEvent = undefined;
    this.unbindNodeOffline = undefined;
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

      const depsSettled = task.dependsOn.every(
        (depId) => this.tasks.get(depId)?.status === "settled",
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
        repoRoot: run.repository,
        task,
      });
    }
    return items;
  }

  private hydrateFromState(state: OrchestrationPersistedState): void {
    this.runs.clear();
    this.tasks.clear();
    this.dispatches.clear();
    this.mailbox.clear();
    this.needsYou.clear();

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
      this.tasks.set(task.taskId, task);
    }
    for (const dispatch of state.dispatches) {
      const stored = dispatch.worktreeLease as typeof dispatch.worktreeLease & {
        botAssignment?: Assignment;
      };
      if (stored.botAssignment) {
        Object.assign(dispatch, assignment(stored.botAssignment));
        delete stored.botAssignment;
      }
      this.dispatches.set(dispatch.dispatchId, dispatch);
    }
    for (const mail of state.mail) {
      const list = this.mailbox.get(mail.runId) ?? [];
      list.push(mail);
      this.mailbox.set(mail.runId, list);
    }
    for (const item of state.needsYou) {
      this.needsYou.set(item.itemId, item);
    }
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
      (input.tasks ?? []).map((t) =>
        this.resolveBot(run.tenantId, run.projectId, t),
      ),
    );
    this.runs.set(runId, run);
    this.mailbox.set(runId, []);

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

    const keyToTaskId = new Map<string, string>();
    rawTasks.forEach((t, idx) => {
      const taskId = `task-${runId.slice(4)}-${idx + 1}`;
      keyToTaskId.set(t.key || String(idx), taskId);
    });

    rawTasks.forEach((t, idx) => {
      const taskId = keyToTaskId.get(t.key || String(idx))!;
      const dependsOn = (t.dependsOnKeys ?? [])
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
    let run = this.runs.get(runId);
    if (run && input.tenantId && run.tenantId !== input.tenantId)
      throw new ProjectError(404, "Run not found");
    if (
      run?.projectId &&
      input.projectId !== undefined &&
      input.projectId !== run.projectId
    )
      throw new ProjectError(409, "Cannot change Run project");
    const project = await this.activeProject(
      run?.tenantId ?? input.tenantId,
      input.projectId ?? run?.projectId,
    );
    const binding = project && !run?.projectId;
    const maxReworkAttempts =
      input.autoRework === false
        ? 0
        : (input.maxReworkAttempts ??
          run?.maxReworkAttempts ??
          DEFAULT_MAX_REWORK_ATTEMPTS);
    const autoMerge =
      (input.autoMerge ?? run?.autoMerge) === true &&
      (!project || project.allowAutoMerge);
    const autoSchedule = input.autoSchedule ?? run?.autoSchedule ?? false;
    const repoRoot =
      (typeof input.repoRoot === "string" && input.repoRoot.trim()) ||
      (binding && project.slug) ||
      run?.repository ||
      "ai-future-city";
    const baseRef =
      (typeof input.baseRef === "string" && input.baseRef.trim()) ||
      (binding && project.defaultBranch) ||
      run?.baseBranch ||
      "main";
    const mountedAssetIds = input.mountedAssetIds ?? run?.mountedAssetIds;
    const disableExperienceInjection =
      input.disableExperienceInjection ?? run?.disableExperienceInjection;
    const defaultGateCommand =
      (typeof input.defaultGateCommand === "string" &&
        input.defaultGateCommand.trim()) ||
      project?.defaultGateCommand ||
      DEFAULT_LIFECYCLE_GATE;
    const priority: DispatchPriority =
      input.priority ?? (autoSchedule ? "idle" : "normal");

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
      const hasDispatches = [...this.dispatches.values()].some(
        (d) => d.runId === runId,
      );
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

    if (project)
      Object.assign(run, {
        projectId: project.projectId,
        projectName: project.name,
        repoUrl: project.repoUrl,
      });
    run.publishBranch = (input.publishBranch ?? run.publishBranch) === true;
    let plannerSource: TeamPlan["plannerSource"] = "builtin-lifecycle";
    let plannedTasks: OrchestrationTask[] | null = null;

    if (this.llmPlanner) {
      try {
        const llmResult = await this.llmPlanner(runId, {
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
        if (llmResult && llmResult.length > 0) {
          plannedTasks = llmResult;
          plannerSource = "llm";
        }
      } catch {
        plannedTasks = null;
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
    }

    const roster =
      project && this.botStore
        ? (
            await this.buildProjectRoster(project.tenantId, project.projectId)
          ).filter((b) => !b.paused)
        : [];
    const requested = roster.find((b) => b.slug === input.assignedBotSlug);
    const lead = roster.find((b) => b.isPrimarySuperAgent);
    const specialists = roster.filter((b) => b.teamRole === "specialist");
    const reviewer =
      roster.find((b) => b.isPrimaryQaReviewer) ??
      roster.find((b) => b.teamRole === "qa_reviewer");
    if (lead) plannerSource = "super_agent_bot";
    let next = 0;
    for (const task of plannedTasks) {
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
    const run = this.runs.get(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);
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
    const task = this.tasks.get(input.taskId);
    if (!task || task.runId !== input.runId) {
      throw new Error(`Task not found in run: ${input.taskId}`);
    }
    if (task.reviewStatus === "pending_review")
      throw new ProjectError(409, "Review pending");
    const unmetDeps = task.dependsOn.filter(
      (depId) => this.tasks.get(depId)?.status !== "settled",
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
      !bot && typeof input.nodeId === "string" && input.nodeId.trim()
        ? input.nodeId.trim()
        : undefined;

    if (requestedNodeId) {
      if (!this.nodeBridge || !this.nodeBridge.isConnected(requestedNodeId)) {
        throw new Error(
          `NODE_OFFLINE: Execution node "${requestedNodeId}" is not connected to /ws/node-bridge.`,
        );
      }
    }

    const agentDialect =
      bot?.dialect ?? input.agentDialect ?? task.preferredDialect;
    const effectivePriority: DispatchPriority =
      input.priority ?? task.priority ?? "normal";
    const grantFor = (id: string) => this.nodeBridge?.getGrant(id);
    const taskAssets = task.mountedAssetIds ?? run.mountedAssetIds;
    const overrides = input.mountedAssetIds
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
        run.tenantId ?? DEFAULT_TENANT_ID,
        project,
        bot,
        overrides,
      );
    const teamFields = {
      nestedDepth: task.nestedDepth ?? 0,
      parentDispatchId: task.spawnedByDispatchId,
      capabilityManifest,
    };
    if (input.mountedAssetIds) {
      task.mountedAssetIds = overrides;
    }
    if (input.priority) {
      task.priority = input.priority;
    }

    let targetNodeId = requestedNodeId;

    // Auto-select best eligible online node via idle-aware scheduler scoring when nodeId is omitted
    if (!targetNodeId && this.nodeBridge && (bot || !input.allowSimulated)) {
      const onlineNodes = this.nodeBridge.listOnlineNodes({
        tenantId: run.tenantId,
      });
      const candidateRepo =
        (input.repoRoot && input.repoRoot.trim()) ||
        (run.repository !== "ai-future-city" ? run.repository : undefined);
      const best = pickBestNode(
        {
          ...task,
          preferredDialect: agentDialect,
          priority: effectivePriority,
          worktreeMode: input.worktreeMode ?? task.worktreeMode,
        },
        onlineNodes,
        {
          repoRoot: candidateRepo,
          project,
          grantFor,
          bot,
          excludeNodeIds: input.excludeNodeIds,
        },
      );
      if (best) {
        targetNodeId = best.nodeId;
      } else if (!project && effectivePriority !== "idle") {
        // Manual non-idle fallback when online nodes exist
        const fallbackCandidates = onlineNodes.filter(
          (n) =>
            n.status !== "draining" &&
            n.activeSlots < n.maxSlots &&
            (n.capabilities.supportsWorktree || n.repoRoots.length > 0),
        );
        const matched =
          fallbackCandidates.find((n) =>
            n.capabilities.dialects.includes(agentDialect),
          ) ?? fallbackCandidates[0];
        if (matched) {
          targetNodeId = matched.nodeId;
        }
      }
    }

    const now = Date.now();
    const dispatchId = `disp-${randomUUID().slice(0, 8)}`;
    if (project && !targetNodeId && (bot || !input.allowSimulated))
      throw new ProjectError(403, "No authorized node");
    const requestedMode = input.worktreeMode ?? task.worktreeMode;
    const wantsPublish =
      (task.spec as TaskSpec & { publishBranch?: boolean }).publishBranch ??
      run.publishBranch;
    const mode =
      (project || wantsPublish) && requestedMode === "current"
        ? "new-child"
        : requestedMode;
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
    const extraPromptContext =
      input.promptContext ??
      queuedReworkContext ??
      (task.reviewStatus === "changes_requested"
        ? task.reviewFeedback
        : undefined);
    const effectiveReworkAttempt =
      input.reworkAttempt ??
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
    let recalledHits: ExperienceSearchHit[] = [];
    let mountedExperiences: MountedExperienceItem[] | undefined;
    let injectedExperienceIds: string[] | undefined;
    let experiencePromptBlock: string | undefined;

    if (!effectiveDisableExp && this.experienceStore) {
      const repoForSearch =
        (input.repoRoot && input.repoRoot.trim()) || run.repository;
      try {
        recalledHits = await this.experienceStore.search({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
          query: `${task.title} ${task.spec.target}`,
          repo: repoForSearch,
          dialect: agentDialect,
          topK: 3,
          recordHit: true,
        });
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
    if (targetNodeId && this.nodeBridge) {
      const nodeSummary = this.nodeBridge.getNode(targetNodeId);
      if (!nodeSummary || !this.nodeBridge.isConnected(targetNodeId)) {
        throw new Error(
          `NODE_OFFLINE: Execution node "${targetNodeId}" is not connected.`,
        );
      }

      const targetRoot = input.repoRoot?.trim() || run.repository;
      if (
        project &&
        !pickBestNode(
          {
            ...task,
            preferredDialect: agentDialect,
            priority: effectivePriority,
            worktreeMode: mode,
          },
          [nodeSummary],
          { project, grantFor, repoRoot: targetRoot },
        )
      )
        throw new ProjectError(403, "Node not authorized or unavailable");
      const mirror =
        project && !repoRootMatchesNode(targetRoot, nodeSummary.repoRoots);
      this.nodeBridge.acquireSlot(targetNodeId, dispatchId);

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
            ...(mirror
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

      const lease: WorktreeLease = {
        leaseId: `lease-${dispatchId.slice(5)}`,
        mode,
        branchName: provisioned.branchName || defaultBranchName,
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
        worktreeLease: lease,
        status: "working",
        liveness: "verified_alive",
        keepOpen: Boolean(input.keepOpen),
        followUpCount: 0,
        lastOutputSnippet: `Provisioned ${mode} worktree (${lease.branchName}) on ${targetNodeId} at ${lease.worktreePath}`,
        startedAt: now,
        updatedAt: now,
      };

      if (bot)
        Object.assign(task, assignment(dispatch), {
          preferredDialect: bot.dialect,
        });
      if (task.reviewStatus === "approved") task.reviewStatus = "not_required";
      this.dispatches.set(dispatchId, dispatch);
      task.status = "dispatched";
      task.activeDispatchId = dispatchId;
      task.updatedAt = now;
      run.runtimeMode = "live";
      run.updatedAt = now;

      const promptLines = [
        `[Run ${run.runId} | Task ${task.taskId} | Dispatch ${dispatchId}]`,
        `Title: ${task.title}`,
        `Target: ${task.spec.target}`,
        `Deliverable: ${task.spec.deliverable}`,
        `Constraints: ${task.spec.constraints.join("; ")}`,
        `Editable paths: ${task.spec.editablePaths.join(", ")}`,
        `Required Evidence: ${task.spec.requiredEvidence.join(", ")}`,
      ];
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
        const { lines, omitted } = loadedBotMemoryLines(
          redactBotMemorySecrets(bot.memoryMd),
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

      const sandboxBackend = nodeSummary.capabilities.sandboxBackends.includes(
        "seatbelt",
      )
        ? "seatbelt"
        : (nodeSummary.capabilities.sandboxBackends[0] ?? "process-guarded");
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

      try {
        const art = task.pendingWipArtifactId
          ? await this.artifactStore?.getById(tenant, task.pendingWipArtifactId)
          : null;
        const execRes = await this.nodeBridge.request(
          targetNodeId,
          "dispatch.execute",
          {
            dispatchId,
            runId: run.runId,
            taskId: task.taskId,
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
        dispatch.sessionId = execRes.sessionId;
        if (dispatch.status === "working") {
          dispatch.lastOutputSnippet = `Executing on ${targetNodeId} (session ${execRes.sessionId}) in ${provisioned.worktreePath}`;
          dispatch.updatedAt = Date.now();
        }
        await this.persistRun(run.runId);
      } catch (err) {
        this.nodeBridge.releaseSlot(targetNodeId, dispatchId);
        if (mode !== "current") {
          await this.nodeBridge
            .request(targetNodeId, "worktree.cleanup", {
              repoRoot: effectiveRepoRoot,
              worktreePath: provisioned.worktreePath,
              branchName: lease.branchName,
              force: true,
            })
            .catch(() => undefined);
          lease.status = "abandoned_cleaned";
          lease.cleanedAt = Date.now();
        }
        await this.escalateDispatch({
          dispatchId,
          stopReason: "exited",
          detail: `dispatch.execute failed on ${targetNodeId}: ${err instanceof Error ? err.message : String(err)}`,
        });
        throw err;
      }

      await this.emitAudit({
        tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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
        },
      });

      if (previous && !previous.keepOpen && previous.nodeId === targetNodeId) {
        await this.tryCleanupNodeWorktree(previous, "abandoned_cleaned", true);
        await this.persistRun(run.runId);
      }
      if (mountedAssets) {
        const mountedCount =
          mountedAssets.mcpServers.length + mountedAssets.skills.length;
        if (mountedCount > 0) {
          await this.emitAudit({
            tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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
    const canTryOpenClaw = Boolean(
      !input.allowSimulated &&
      this.openClaw?.isEnabled() &&
      agentDialect === "openclaw",
    );
    let runtimeMode: OrchestrationRuntimeMode = canTryOpenClaw
      ? "live"
      : "simulated";
    const worktreePath =
      mode === "current"
        ? `/workspace/${run.repository}`
        : `/tmp/${run.repository}-wt/${dispatchId}`;

    const lease: WorktreeLease = {
      leaseId: `lease-${dispatchId.slice(5)}`,
      mode,
      branchName: defaultBranchName,
      worktreePath,
      baseRef: run.baseBranch,
      hostPlacement,
      hostLabel: canTryOpenClaw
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
      assistantId: input.assistantId || "local-openclaw-001",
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
      try {
        await this.openClaw!.dispatchTask({
          workspaceId: run.workspaceId,
          assistantId: dispatch.assistantId,
          taskId: task.taskId,
          prompt: `[Task ${task.taskId} | Dispatch ${dispatchId}]\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}${
            extraPromptContext ? `\n\n${extraPromptContext}` : ""
          }${experiencePromptBlock ? `\n\n${experiencePromptBlock}` : ""}`,
        });
      } catch (err) {
        runtimeMode = "simulated";
        dispatch.runtimeMode = "simulated";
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
      tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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
      },
    });

    if (effectiveMountedAssetIds) {
      const mountedCount =
        (effectiveMountedAssetIds.mcpIds?.length ?? 0) +
        (effectiveMountedAssetIds.skillIds?.length ?? 0);
      if (mountedCount > 0) {
        await this.emitAudit({
          tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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
        tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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
  }

  /**
   * Handles asynchronous events (`dispatch.log`, `dispatch.needs_you`, `dispatch.completed`,
   * `dispatch.failed`, `node.preempted`) emitted by a host connected over `/ws/node-bridge`.
   */
  async handleNodeEvent(nodeId: string, frame: NodeEventFrame): Promise<void> {
    const owner = this.dispatches.get(frame.data.dispatchId);
    if (owner?.nodeId && owner.nodeId !== nodeId) return;
    if (
      owner &&
      this.tasks.get(owner.taskId)?.reviewStatus === "pending_review"
    )
      return;
    switch (frame.event) {
      case "dispatch.log": {
        const data = frame.data;
        const dispatch = this.dispatches.get(data.dispatchId);
        const run = this.runs.get(data.runId ?? dispatch?.runId ?? "");
        const enriched = {
          ...data,
          taskId: data.taskId ?? dispatch?.taskId,
          nodeId: data.nodeId ?? dispatch?.nodeId ?? nodeId,
        };

        if (dispatch) {
          const snippet = extractLastSnippet(data.chunk);
          if (snippet) {
            dispatch.lastOutputSnippet = snippet;
          }
          dispatch.updatedAt = data.ts || Date.now();
          if (this.store) {
            await this.store.upsertDispatch(dispatch);
          }
        }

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
        if (!owner) return;
        const task = this.tasks.get(owner.taskId);
        if (!task || task.activeDispatchId !== owner.dispatchId) return;
        this.budgetService.record(
          this.runs.get(owner.runId)?.tenantId ?? DEFAULT_TENANT_ID,
          data.tokensUsed ?? 0,
          Date.now() - owner.startedAt,
        );
        task.pendingWipArtifactId = undefined;
        await this.completeDispatch({
          dispatchId: data.dispatchId,
          commitSha: data.commitSha,
          changedFiles: data.changedFiles,
          gateCommand: data.gateCommand,
          gatePassed: Boolean(data.gatePassed && data.exitCode === 0),
          exitCode: data.exitCode,
          backgroundVerification: `sandbox=${data.sandboxBackend} exitCode=${data.exitCode}`,
          summary: data.summary,
          memoryRuleExtracted: data.memoryRuleExtracted,
        });
        return;
      }

      case "dispatch.failed": {
        const data = frame.data;
        const dispatch = this.dispatches.get(data.dispatchId);
        if (!dispatch) return;
        if (dispatch.nodeId) {
          this.nodeBridge?.releaseSlot(dispatch.nodeId, dispatch.dispatchId);
        }

        if (data.reason === "preempted") {
          await this.handleNodePreempted(nodeId, {
            nodeId,
            dispatchId: data.dispatchId,
            runId: data.runId,
            taskId: data.taskId,
            reason: "user_activity_detected",
            hidIdleSec: 0,
            ts: Date.now(),
          });
          return;
        }

        const isPolicyOrNonRetryable =
          data.reason === "sandbox_blocked" ||
          data.reason === "network_blocked" ||
          data.reason === "budget_exceeded" ||
          data.reason === "memory_limit_exceeded" ||
          data.reason === "worktree_error" ||
          data.reason === "cancelled";

        if (
          !dispatch.keepOpen &&
          dispatch.worktreeLease.mode !== "current" &&
          dispatch.worktreeLease.status === "active"
        ) {
          await this.tryCleanupNodeWorktree(
            dispatch,
            "abandoned_cleaned",
            true,
          );
        }

        const task = this.tasks.get(dispatch.taskId);
        const run = this.runs.get(dispatch.runId);
        const currentRework = task?.reworkCount ?? 0;
        const maxRework =
          task?.maxReworkAttempts ??
          run?.maxReworkAttempts ??
          DEFAULT_MAX_REWORK_ATTEMPTS;

        if (
          !isPolicyOrNonRetryable &&
          task &&
          run &&
          currentRework < maxRework
        ) {
          await this.triggerAutoRework({
            run,
            task,
            failedDispatch: dispatch,
            gateCommand:
              task.spec.gateCommand ||
              task.spec.requiredEvidence[0] ||
              "pnpm typecheck && pnpm build",
            exitCode: data.exitCode ?? 1,
            summary: `[${data.reason}] ${data.detail}`,
          });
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
  ): Promise<PersistedRunSnapshot | undefined> {
    const dispatch = this.dispatches.get(data.dispatchId);
    if (!dispatch) return undefined;
    const task = this.tasks.get(dispatch.taskId);
    const run = this.runs.get(dispatch.runId);
    if (!task || !run) return undefined;

    if (
      task.reviewStatus === "pending_review" ||
      task.activeDispatchId !== dispatch.dispatchId
    )
      return this.getRunSnapshot(run.runId);
    const effectiveNodeId = dispatch.nodeId || nodeId;
    const tenant = run.tenantId ?? DEFAULT_TENANT_ID;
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

    this.nodeBridge?.releaseSlot(effectiveNodeId, dispatch.dispatchId);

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
    await this.persistRun(run.runId);

    await this.emitAudit({
      tenantId: run.tenantId ?? DEFAULT_TENANT_ID,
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

    await this.scheduler.tick({
      runId: run.runId,
      trigger: "preempted",
      excludeNodeIds: [effectiveNodeId],
    });

    return this.getPersistedRunSnapshot(run.runId);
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

    let remoteCleaned = true;
    if (
      dispatch.nodeId &&
      this.nodeBridge &&
      this.nodeBridge.isConnected(dispatch.nodeId)
    ) {
      const run = this.runs.get(dispatch.runId);
      const repoRoot = dispatch.repoRoot || run?.repository || "";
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
    }

    if (remoteCleaned) {
      dispatch.worktreeLease.status = leaseStatus;
      dispatch.worktreeLease.cleanedAt = now;
    }
    return remoteCleaned;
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
      (input.dialect !== undefined &&
        ![
          "codex",
          "gemini",
          "claude-code",
          "deepseek-harness",
          "openclaw",
        ].includes(input.dialect)) ||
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
    gateCommand: string;
    exitCode: number;
    summary: string;
    openBlockers?: string[];
  }): Promise<PersistedRunSnapshot> {
    const { run, task, failedDispatch } = params;
    const now = Date.now();
    const currentRework = task.reworkCount ?? 0;
    const maxRework =
      task.maxReworkAttempts ??
      run.maxReworkAttempts ??
      DEFAULT_MAX_REWORK_ATTEMPTS;
    const nextRework = currentRework + 1;

    failedDispatch.status = "exited";
    failedDispatch.liveness = "confirmed_exited";
    failedDispatch.lastOutputSnippet = `Auto-QA rework #${nextRework}/${maxRework} triggered (${params.gateCommand} exitCode=${params.exitCode})`;
    failedDispatch.updatedAt = now;

    task.reworkCount = nextRework;
    run.reworkCount = (run.reworkCount ?? 0) + 1;
    task.updatedAt = now;
    run.updatedAt = now;

    const reworkContext = [
      `[AUTO-QA REWORK ATTEMPT ${nextRework}/${maxRework}]`,
      `Previous Dispatch: ${failedDispatch.dispatchId}`,
      `Failed Gate Command: ${params.gateCommand}`,
      `Exit Code: ${params.exitCode}`,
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
        gateCommand: params.gateCommand,
        exitCode: params.exitCode,
      },
      createdAt: now,
    });

    this.recordMail({
      runId: run.runId,
      taskId: task.taskId,
      dispatchId: failedDispatch.dispatchId,
      from: `dispatch:${failedDispatch.dispatchId}`,
      to: "coordinator",
      type: "escalation",
      stopReason: "gate_failed",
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
        gateCommand: params.gateCommand,
        exitCode: params.exitCode,
        summary: params.summary,
        reason:
          task.reviewStatus === "changes_requested"
            ? "changes_requested"
            : "gate_failed",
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
      await this.persistRun(run.runId);
      await this.startDispatch({
        runId: run.runId,
        taskId: task.taskId,
        nodeId: targetNodeId,
        repoRoot: failedDispatch.repoRoot,
        gateCommand: params.gateCommand,
        assistantId: failedDispatch.assistantId,
        agentDialect: failedDispatch.agentDialect,
        effort: failedDispatch.effort,
        priority: failedDispatch.priority ?? task.priority,
        mountedAssetIds: task.mountedAssetIds ?? run.mountedAssetIds,
        disableExperienceInjection:
          failedDispatch.disableExperienceInjection ??
          task.disableExperienceInjection ??
          run.disableExperienceInjection,
        worktreeMode: failedDispatch.worktreeLease.mode,
        hostPlacement: failedDispatch.worktreeLease.hostPlacement,
        keepOpen: failedDispatch.keepOpen,
        allowSimulated: failedDispatch.runtimeMode === "simulated",
        promptContext: reworkContext,
        reworkAttempt: nextRework,
      });
    } else {
      this.pendingReworkPrompts.set(task.taskId, reworkContext);
      task.autoSchedule = true;
      this.recomputeDagAndRunStatus(run.runId);
      await this.persistRun(run.runId);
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
  }

  async completeDispatch(
    input: DispatchCompletion,
  ): Promise<PersistedRunSnapshot> {
    if (this.completing.has(input.dispatchId))
      throw new ProjectError(409, "Receipt already processing");
    this.completing.add(input.dispatchId);
    try {
      return await this.processReceipt(input);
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
      dispatch.status === "exited"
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

    // 1. Gate Failure -> Auto-QA Rework Loop or NeedsYou escalation
    if (!input.gatePassed) {
      if (
        !dispatch.keepOpen &&
        dispatch.worktreeLease.mode !== "current" &&
        dispatch.worktreeLease.status === "active"
      ) {
        await this.tryCleanupNodeWorktree(dispatch, "abandoned_cleaned", true);
      }

      if (currentRework < maxRework) {
        return this.triggerAutoRework({
          run,
          task,
          failedDispatch: dispatch,
          gateCommand: input.gateCommand,
          exitCode: input.exitCode ?? 1,
          summary: input.summary,
          openBlockers: receipt.openBlockers,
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
      gateCommand: receipt.gateCommand,
      exitCode: 1,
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
        await this.persistRun(run.runId);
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
          await this.persistRun(run.runId);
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
      if (dispatch.worktreeLease.status === "active") {
        dispatch.worktreeLease.status = settledLeaseStatus;
        dispatch.worktreeLease.cleanedAt = now;
      }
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
              m.stopReason === "gate_failed",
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
      prev.liveness === "unverifiable" &&
      !input.forceAfterHumanLivenessConfirm
    ) {
      throw new Error(
        `RETRY_BLOCKED_UNVERIFIABLE_LIVENESS: Dispatch ${prev.dispatchId} has unverifiable liveness (lost). Human confirmation required before retry.`,
      );
    }

    const now = Date.now();
    if (this.tasks.get(prev.taskId)?.reviewStatus === "pending_review")
      throw new ProjectError(409, "Review pending");
    await this.tryCleanupNodeWorktree(prev, "abandoned_cleaned", true);
    prev.worktreeLease.status = "abandoned_cleaned";
    prev.worktreeLease.cleanedAt = now;
    prev.updatedAt = now;

    for (const item of this.needsYou.values()) {
      if (item.dispatchId === prev.dispatchId && item.status === "open") {
        item.status = "resolved";
        item.resolution = "Cleaned previous lease and respawned fresh worker";
        item.resolvedAt = now;
      }
    }

    const task = this.tasks.get(prev.taskId);
    if (task) {
      task.status = "ready";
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
    if (!this.store) return;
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
    await this.store.saveRunSnapshot({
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
