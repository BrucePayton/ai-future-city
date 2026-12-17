import { randomUUID } from "node:crypto";

import {
  createDefaultSandboxPolicy,
  type AgentDialectId,
  type AgentEffortLevel,
  type EscalationStopReason,
  type HostPlacementTarget,
  type NeedsYouItem,
  type NeedsYouReason,
  type NodeEventFrame,
  type OrchestrationMail,
  type OrchestrationMailType,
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
import { realtimeEvents } from "../services/realtime-events.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";

export type {
  AgentDialectId,
  AgentEffortLevel,
  EscalationStopReason,
  HostPlacementTarget,
  NeedsYouItem,
  NeedsYouReason,
  OrchestrationMail,
  OrchestrationMailType,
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

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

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

export class OrchestrationRuntimeEngine {
  private readonly runs = new Map<string, PersistedOrchestrationRun>();
  private readonly tasks = new Map<string, OrchestrationTask>();
  private readonly dispatches = new Map<string, PersistedWorkerDispatch>();
  private readonly mailbox = new Map<string, OrchestrationMail[]>();
  private readonly needsYou = new Map<string, NeedsYouItem>();

  private readonly openClaw?: OpenClawGatewayService;
  private readonly assistantConfig?: AssistantConfigStore;
  private readonly persistAssistantsData?: () => void | Promise<void>;
  private readonly store?: IOrchestrationStore;
  private nodeBridge?: NodeBridgeRegistry;
  private readonly seedDefaultRun: boolean;
  private initialized = false;
  private unbindNodeEvent?: () => void;
  private unbindNodeOffline?: () => void;

  constructor(deps?: {
    openClaw?: OpenClawGatewayService;
    assistantConfig?: AssistantConfigStore;
    persistAssistantsData?: () => void | Promise<void>;
    store?: IOrchestrationStore;
    nodeBridge?: NodeBridgeRegistry;
    seedDefaultRun?: boolean;
  }) {
    this.openClaw = deps?.openClaw;
    this.assistantConfig = deps?.assistantConfig;
    this.persistAssistantsData = deps?.persistAssistantsData;
    this.store = deps?.store;
    this.seedDefaultRun = deps?.seedDefaultRun !== false;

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
    this.unbindNodeEvent = nodeBridge.onNodeEvent((nodeId, frame) =>
      this.handleNodeEvent(nodeId, frame),
    );
    this.unbindNodeOffline = nodeBridge.onNodeOffline((nodeId, reason) =>
      this.handleNodeOffline(nodeId, reason),
    );
  }

  dispose(): void {
    this.unbindNodeEvent?.();
    this.unbindNodeOffline?.();
    this.unbindNodeEvent = undefined;
    this.unbindNodeOffline = undefined;
  }

  private hydrateFromState(state: OrchestrationPersistedState): void {
    this.runs.clear();
    this.tasks.clear();
    this.dispatches.clear();
    this.mailbox.clear();
    this.needsYou.clear();

    for (const run of state.runs) {
      this.runs.set(run.runId, run);
      this.mailbox.set(run.runId, []);
    }
    for (const task of state.tasks) {
      this.tasks.set(task.taskId, task);
    }
    for (const dispatch of state.dispatches) {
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

  listRuns(workspaceId?: string): PersistedRunSnapshot[] {
    const items = [...this.runs.values()]
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return items.map((r) => this.getPersistedRunSnapshot(r.runId)!);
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
    workspaceId?: string;
    tenantId?: string;
    title: string;
    goal: string;
    repository?: string;
    baseBranch?: string;
    runtimeMode?: OrchestrationRuntimeMode;
    tasks?: Array<{
      key?: string;
      title: string;
      dependsOnKeys?: string[];
      preferredDialect?: AgentDialectId;
      worktreeMode?: WorktreeIsolationMode;
      spec?: Partial<TaskSpec>;
    }>;
  }): Promise<PersistedRunSnapshot> {
    const now = Date.now();
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const run: PersistedOrchestrationRun = {
      runId,
      tenantId: input.tenantId || DEFAULT_TENANT_ID,
      workspaceId: input.workspaceId || "workspace-demo",
      title: input.title,
      goal: input.goal,
      repository: input.repository || "ai-future-city",
      baseBranch: input.baseBranch || "origin/main",
      status: "active",
      runtimeMode: input.runtimeMode ?? "live",
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(runId, run);
    this.mailbox.set(runId, []);

    const rawTasks =
      input.tasks && input.tasks.length > 0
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
                  "ORCA_BACKGROUND_LAUNCH=1 non-focus-stealing check",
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
      const task: OrchestrationTask = {
        taskId,
        runId,
        title: t.title,
        dependsOn,
        preferredDialect: t.preferredDialect ?? "openclaw",
        worktreeMode: t.worktreeMode ?? "new-child",
        status: dependsOn.length === 0 ? "ready" : "pending",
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
        },
        createdAt: now + idx,
        updatedAt: now + idx,
      };
      this.tasks.set(taskId, task);
    });

    this.recomputeDagAndRunStatus(runId);
    await this.persistRun(runId);
    const snapshot = this.getPersistedRunSnapshot(runId)!;
    this.broadcastUpdate(
      "orchestration.updated",
      { runId, reason: "run_created", snapshot },
      run.tenantId,
    );
    return snapshot;
  }

  async startDispatch(input: {
    runId: string;
    taskId: string;
    nodeId?: string;
    command?: string;
    repoRoot?: string;
    gateCommand?: string;
    assistantId?: string;
    agentDialect?: AgentDialectId;
    effort?: AgentEffortLevel;
    worktreeMode?: WorktreeIsolationMode;
    hostPlacement?: HostPlacementTarget;
    keepOpen?: boolean;
    allowSimulated?: boolean;
  }): Promise<PersistedWorkerDispatch> {
    const run = this.runs.get(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);
    const task = this.tasks.get(input.taskId);
    if (!task || task.runId !== input.runId) {
      throw new Error(`Task not found in run: ${input.taskId}`);
    }
    const unmetDeps = task.dependsOn.filter(
      (depId) => this.tasks.get(depId)?.status !== "settled",
    );
    if (unmetDeps.length > 0) {
      throw new Error(
        `DAG gate blocked: upstream dependencies not settled (${unmetDeps.join(", ")})`,
      );
    }

    const requestedNodeId =
      typeof input.nodeId === "string" && input.nodeId.trim()
        ? input.nodeId.trim()
        : undefined;

    if (requestedNodeId) {
      if (!this.nodeBridge || !this.nodeBridge.isConnected(requestedNodeId)) {
        throw new Error(
          `NODE_OFFLINE: Execution node "${requestedNodeId}" is not connected to /ws/node-bridge.`,
        );
      }
    }

    const agentDialect = input.agentDialect ?? task.preferredDialect;
    let targetNodeId = requestedNodeId;

    // Auto-select an available capable online node if nodeId was omitted and live bridge nodes exist
    if (!targetNodeId && this.nodeBridge && !input.allowSimulated) {
      const candidates = this.nodeBridge
        .listOnlineNodes({ tenantId: run.tenantId })
        .filter(
          (n) =>
            n.status !== "draining" &&
            n.activeSlots < n.maxSlots &&
            (n.capabilities.supportsWorktree || n.repoRoots.length > 0),
        );
      const matched =
        candidates.find((n) =>
          n.capabilities.dialects.includes(agentDialect),
        ) ?? candidates[0];
      if (matched) {
        targetNodeId = matched.nodeId;
      }
    }

    const now = Date.now();
    const dispatchId = `disp-${randomUUID().slice(0, 8)}`;
    const mode = input.worktreeMode ?? task.worktreeMode;
    const slug = slugify(task.title);
    const defaultBranchName =
      mode === "current"
        ? run.baseBranch
        : `wt/${run.runId.replace(/^run-/, "")}-${slug}-${dispatchId.slice(-4)}`;
    const hostPlacement = input.hostPlacement ?? "local";

    // Path A: Real execution over `/ws/node-bridge`
    if (targetNodeId && this.nodeBridge) {
      const nodeSummary = this.nodeBridge.getNode(targetNodeId);
      if (!nodeSummary || !this.nodeBridge.isConnected(targetNodeId)) {
        throw new Error(
          `NODE_OFFLINE: Execution node "${targetNodeId}" is not connected.`,
        );
      }

      const effectiveRepoRoot =
        (input.repoRoot && input.repoRoot.trim()) ||
        (run.repository.startsWith("/") ? run.repository : undefined) ||
        nodeSummary.repoRoots.find(
          (r) => r === run.repository || r.endsWith(`/${run.repository}`),
        ) ||
        nodeSummary.repoRoots[0] ||
        run.repository;

      const provisioned = await this.nodeBridge.request(
        targetNodeId,
        "worktree.provision",
        {
          dispatchId,
          repoRoot: effectiveRepoRoot,
          baseRef: run.baseBranch,
          branchName: defaultBranchName,
          mode,
        },
      );

      const lease: WorktreeLease = {
        leaseId: `lease-${dispatchId.slice(5)}`,
        mode,
        branchName: provisioned.branchName || defaultBranchName,
        worktreePath: provisioned.worktreePath,
        baseRef: run.baseBranch,
        hostPlacement,
        hostLabel: targetNodeId,
        status: "active",
        createdAt: now,
      };

      const dispatch: PersistedWorkerDispatch = {
        dispatchId,
        runId: run.runId,
        taskId: task.taskId,
        assistantId: input.assistantId || targetNodeId,
        nodeId: targetNodeId,
        repoRoot: effectiveRepoRoot,
        runtimeMode: "live",
        agentDialect,
        effort: input.effort ?? "high",
        worktreeLease: lease,
        status: "working",
        liveness: "verified_alive",
        keepOpen: Boolean(input.keepOpen),
        followUpCount: 0,
        lastOutputSnippet: `Provisioned ${mode} worktree (${lease.branchName}) on ${targetNodeId} at ${lease.worktreePath}`,
        startedAt: now,
        updatedAt: now,
      };

      this.dispatches.set(dispatchId, dispatch);
      task.status = "dispatched";
      task.activeDispatchId = dispatchId;
      task.updatedAt = now;
      run.runtimeMode = "live";
      run.updatedAt = now;

      const prompt = [
        `[Run ${run.runId} | Task ${task.taskId} | Dispatch ${dispatchId}]`,
        `Title: ${task.title}`,
        `Target: ${task.spec.target}`,
        `Deliverable: ${task.spec.deliverable}`,
        `Constraints: ${task.spec.constraints.join("; ")}`,
        `Required Evidence: ${task.spec.requiredEvidence.join(", ")}`,
      ].join("\n");

      const gateCommand =
        input.gateCommand ||
        task.spec.requiredEvidence[0] ||
        "pnpm typecheck && pnpm build";

      this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId,
        from: "coordinator",
        to: `dispatch:${dispatchId}`,
        type: "handoff",
        subject: `Dispatch ${task.title} -> ${targetNodeId}`,
        body: `Node: ${targetNodeId}\nWorktree: ${lease.worktreePath}\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}\nRequired Evidence: ${task.spec.requiredEvidence.join(", ")}`,
        wakesRecipient: true,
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
        { backend: sandboxBackend },
      );

      try {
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
            ...(input.command ? { command: input.command } : {}),
            gateCommand,
            effort: dispatch.effort,
            sandboxPolicy,
          },
        );
        dispatch.sessionId = execRes.sessionId;
        if (dispatch.status === "working") {
          dispatch.lastOutputSnippet = `Executing on ${targetNodeId} (session ${execRes.sessionId}) in ${provisioned.worktreePath}`;
          dispatch.updatedAt = Date.now();
        }
        await this.persistRun(run.runId);
      } catch (err) {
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
      dispatchId,
      runId: run.runId,
      taskId: task.taskId,
      assistantId: input.assistantId || "local-openclaw-001",
      runtimeMode,
      agentDialect,
      effort: input.effort ?? "high",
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
          prompt: `[Task ${task.taskId} | Dispatch ${dispatchId}]\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}`,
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
      type: "handoff",
      subject: `Dispatch ${task.title}`,
      body: `Mode: ${runtimeMode}\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}\nRequired Evidence: ${task.spec.requiredEvidence.join(", ")}`,
      wakesRecipient: true,
    });

    this.recomputeDagAndRunStatus(run.runId);
    await this.persistRun(run.runId);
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
   * Handles asynchronous events (`dispatch.log`, `dispatch.needs_you`, `dispatch.completed`, `dispatch.failed`)
   * emitted by a host connected over `/ws/node-bridge`.
   */
  async handleNodeEvent(nodeId: string, frame: NodeEventFrame): Promise<void> {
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
        await this.completeDispatch({
          dispatchId: data.dispatchId,
          commitSha: data.commitSha,
          changedFiles: data.changedFiles,
          gateCommand: data.gateCommand,
          gatePassed: Boolean(data.gatePassed && data.exitCode === 0),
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
        const stopReason: "policy_blocked" | "exited" =
          data.reason === "sandbox_blocked" ? "policy_blocked" : "exited";
        const detail = `[${data.reason}] ${data.detail}${
          data.exitCode !== undefined ? ` (exitCode=${data.exitCode})` : ""
        }${data.sandboxBackend ? ` [sandbox=${data.sandboxBackend}]` : ""}`;

        if (
          !dispatch.keepOpen &&
          dispatch.worktreeLease.mode !== "current" &&
          dispatch.worktreeLease.status === "active"
        ) {
          await this.tryCleanupNodeWorktree(dispatch, "abandoned_cleaned", true);
        }

        await this.escalateDispatch({
          dispatchId: data.dispatchId,
          stopReason,
          detail,
        });
        return;
      }
    }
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

    const targetLeaseStatus: WorktreeLeaseStatus =
      dispatch.status === "closed" ? "merged_cleaned" : "abandoned_cleaned";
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
  }): Promise<OrchestrationMail> {
    const run = this.runs.get(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);

    const dispatch = input.dispatchId
      ? this.dispatches.get(input.dispatchId)
      : undefined;
    const now = Date.now();

    if (
      dispatch &&
      input.type === "status" &&
      dispatch.status === "waiting_reply" &&
      dispatch.holdExpiresAt &&
      dispatch.holdExpiresAt > now
    ) {
      throw new Error(
        `MAIL_HOLD_ACTIVE: Dispatch ${dispatch.dispatchId} is waiting on reply to ${dispatch.holdMailId}; status messages are refused until replied.`,
      );
    }

    // Closed-worker follow-up reopen (Orca follow-up Task semantics)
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

    const wakesRecipient = input.type !== "status";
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
    if (
      dispatch &&
      input.type === "question" &&
      input.from.startsWith("dispatch:")
    ) {
      dispatch.status = "waiting_reply";
      dispatch.holdMailId = mail.mailId;
      dispatch.holdExpiresAt = now + TWENTY_FOUR_HOURS_MS;
      dispatch.updatedAt = now;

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
        reason: "decision_question",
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

    const run = this.runs.get(targetMail.runId);
    const now = Date.now();
    const dispatch = targetMail.dispatchId
      ? this.dispatches.get(targetMail.dispatchId)
      : undefined;

    if (dispatch) {
      dispatch.status = "working";
      dispatch.liveness = "verified_alive";
      dispatch.holdMailId = undefined;
      dispatch.holdExpiresAt = undefined;
      dispatch.lastOutputSnippet = `Resumed on decision reply: ${input.body.slice(0, 120)}`;
      dispatch.updatedAt = now;

      const task = this.tasks.get(dispatch.taskId);
      if (task && task.status === "needs_you") {
        task.status = "dispatched";
        task.updatedAt = now;
      }
    }

    for (const item of this.needsYou.values()) {
      if (item.mailId === targetMail.mailId && item.status === "open") {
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

  /**
   * Settle a dispatch (`worker_done`) with a VerificationReceipt.
   * Enforces Orca's hard completion rule: never mark a reported gate failure completed!
   */
  async completeDispatch(input: {
    dispatchId: string;
    commitSha: string;
    changedFiles?: string[];
    gateCommand: string;
    gatePassed: boolean;
    backgroundVerification?: string;
    openBlockers?: string[];
    summary: string;
    memoryRuleExtracted?: string;
  }): Promise<PersistedRunSnapshot> {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) throw new Error(`Dispatch not found: ${input.dispatchId}`);
    const task = this.tasks.get(dispatch.taskId);
    const run = this.runs.get(dispatch.runId);
    if (!task || !run) throw new Error(`Orphan dispatch: ${input.dispatchId}`);

    const now = Date.now();
    const receipt: VerificationReceipt = {
      commitSha: input.commitSha,
      changedFiles: input.changedFiles ?? [],
      gateCommand: input.gateCommand,
      gatePassed: input.gatePassed,
      backgroundVerification: input.backgroundVerification,
      openBlockers: input.openBlockers ?? [],
      summary: input.summary,
      memoryRuleExtracted: input.memoryRuleExtracted,
      verifiedAt: now,
    };
    task.receipt = receipt;
    task.updatedAt = now;

    let wakeupMail: OrchestrationMail;
    let wakeupNeedsYou: NeedsYouItem | undefined;

    if (!input.gatePassed) {
      task.status = "failed";
      dispatch.status = "exited";
      dispatch.liveness = "confirmed_exited";
      dispatch.updatedAt = now;
      dispatch.lastOutputSnippet = `Gate failed (${input.gateCommand})`;

      wakeupMail = this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        from: `dispatch:${dispatch.dispatchId}`,
        to: "coordinator",
        type: "escalation",
        stopReason: "gate_failed",
        subject: `Gate check failed: ${task.title}`,
        body: `Command: ${input.gateCommand}\nSummary: ${input.summary}\nBlockers: ${
          receipt.openBlockers.join("; ") || "Gate returned non-zero exit"
        }`,
        wakesRecipient: true,
      });

      const ny: NeedsYouItem = {
        itemId: `ny-${randomUUID().slice(0, 8)}`,
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        mailId: wakeupMail.mailId,
        reason: "gate_failed",
        title: `Gate blocked completion: ${task.title}`,
        question: `Verification gate "${input.gateCommand}" failed. Steering reply or retry required before settling.`,
        retryAllowed: true,
        status: "open",
        createdAt: now,
      };
      this.needsYou.set(ny.itemId, ny);
      wakeupNeedsYou = ny;
    } else {
      task.status = "settled";
      dispatch.status = "closed";
      dispatch.liveness = "confirmed_exited";
      dispatch.holdMailId = undefined;
      dispatch.holdExpiresAt = undefined;
      dispatch.updatedAt = now;

      if (!dispatch.keepOpen && dispatch.worktreeLease.mode !== "current") {
        await this.tryCleanupNodeWorktree(dispatch, "merged_cleaned", false);
        // Ensure non-node dispatches also mark lease cleaned
        if (dispatch.worktreeLease.status === "active") {
          dispatch.worktreeLease.status = "merged_cleaned";
          dispatch.worktreeLease.cleanedAt = now;
        }
      }

      dispatch.lastOutputSnippet = `Settled (${input.commitSha}) · ${input.gateCommand} passed`;

      for (const item of this.needsYou.values()) {
        if (item.dispatchId === dispatch.dispatchId && item.status === "open") {
          item.status = "resolved";
          item.resolution = `Settled at ${input.commitSha}`;
          item.resolvedAt = now;
        }
      }

      wakeupMail = this.recordMail({
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dispatch.dispatchId,
        from: `dispatch:${dispatch.dispatchId}`,
        to: "coordinator",
        type: "worker_done",
        subject: `Settled: ${task.title} (${input.commitSha})`,
        body: `${input.summary}\nGate: ${input.gateCommand} (PASS)\nWorktree: ${
          dispatch.worktreeLease.status === "merged_cleaned"
            ? `${dispatch.worktreeLease.branchName} merged & cleaned (0 residue)`
            : dispatch.worktreeLease.branchName
        }`,
        wakesRecipient: true,
      });

      if (
        this.assistantConfig &&
        (input.memoryRuleExtracted || input.summary)
      ) {
        this.assistantConfig.appendMemoryEntry(
          dispatch.assistantId,
          dispatch.assistantId,
          {
            id: `mem-${randomUUID().slice(0, 8)}`,
            runId: run.runId,
            summary: input.summary,
            ruleExtracted: input.memoryRuleExtracted,
            commitSha: input.commitSha,
            createdAt: now,
          },
        );
        await this.persistAssistantsData?.();
      }
    }

    this.recomputeDagAndRunStatus(run.runId);
    await this.persistRun(run.runId);
    const snapshot = this.getPersistedRunSnapshot(run.runId)!;
    this.broadcastUpdate(
      "orchestration.wakeup",
      {
        runId: run.runId,
        dispatchId: dispatch.dispatchId,
        mail: wakeupMail,
        ...(wakeupNeedsYou ? { needsYou: wakeupNeedsYou } : {}),
        snapshot,
      },
      run.tenantId,
    );
    return snapshot;
  }

  /**
   * Liveness-aware escalation (`lost` vs `exited` vs `policy_blocked`).
   */
  async escalateDispatch(input: {
    dispatchId: string;
    stopReason: "exited" | "lost" | "policy_blocked";
    detail: string;
  }): Promise<PersistedRunSnapshot> {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) throw new Error(`Dispatch not found: ${input.dispatchId}`);
    const task = this.tasks.get(dispatch.taskId);
    const run = this.runs.get(dispatch.runId);
    if (!task) throw new Error(`Task not found: ${dispatch.taskId}`);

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
      reason: isLost
        ? "liveness_unverifiable"
        : input.stopReason === "policy_blocked"
          ? "policy_gate"
          : "worker_exited",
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
      worktreeMode: prev.worktreeLease.mode,
      hostPlacement: prev.worktreeLease.hostPlacement,
      keepOpen: prev.keepOpen,
    });
  }

  private async persistRun(runId: string): Promise<void> {
    if (!this.store) return;
    const snapshot = this.getPersistedRunSnapshot(runId);
    if (!snapshot) return;
    await this.store.saveRunSnapshot(snapshot);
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
    const runId = "run-orca-core-01";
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
      createdAt: baseTs,
      updatedAt: baseTs + 6 * 60 * 1000,
    });

    const t1: OrchestrationTask = {
      taskId: "task-orca-1",
      runId,
      title: "锁定 packages/protocol 编排状态机与信箱帧契约",
      dependsOn: [],
      preferredDialect: "gemini",
      worktreeMode: "current",
      status: "settled",
      activeDispatchId: "disp-proto-01",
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
      taskId: "task-orca-2",
      runId,
      title: "独立子工作树实现网关编排引擎与 sync-cli MEMORY.md 蒸馏",
      dependsOn: ["task-orca-1"],
      preferredDialect: "claude-code",
      worktreeMode: "new-child",
      status: "needs_you",
      activeDispatchId: "disp-gw-02",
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
      taskId: "task-orca-3",
      runId,
      title: "后台非抢占 CDP 渲染校验与门户实时信箱联调签核",
      dependsOn: ["task-orca-2"],
      preferredDialect: "deepseek-harness",
      worktreeMode: "new-top-level",
      status: "pending",
      spec: {
        target: "Aifuturecity Workspace 编排控制台与 :3001 网关在线实测",
        constraints: [
          "ORCA_BACKGROUND_LAUNCH=1 隐藏渲染器截图，严禁抢占桌面焦点",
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
        hostLabel: "local-orca-daemon",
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
        branchName: "wt/orca-core-01-gateway-engine",
        worktreePath: "/tmp/ai-future-city-wt/disp-gw-02",
        baseRef: "origin/main",
        hostPlacement: "local",
        hostLabel: "local-orca-daemon",
        status: "active",
        createdAt: baseTs + 130_000,
      },
      status: "waiting_reply",
      liveness: "verified_alive",
      holdMailId,
      holdExpiresAt: Date.now() + TWENTY_FOUR_HOURS_MS,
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
