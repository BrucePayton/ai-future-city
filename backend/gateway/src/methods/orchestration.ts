import type {
  AgentDialectId,
  AgentEffortLevel,
  DispatchPriority,
  HostPlacementTarget,
  MountedAssetIds,
  OrchestrationMailType,
  OrchestrationRuntimeEngine,
  TaskSpec,
  WorktreeIsolationMode,
} from "../collaboration/orchestrator.js";

export function createOrchestrationMethods(deps: {
  orchestration: OrchestrationRuntimeEngine;
}) {
  const { orchestration } = deps;

  return {
    "orchestration.runs.list": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        workspaceId?: string;
      };
      return {
        runs: orchestration.listRuns(
          typeof p.workspaceId === "string" ? p.workspaceId : undefined,
        ),
      };
    },

    "orchestration.runs.get": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        runId?: string;
      };
      if (!p.runId || typeof p.runId !== "string") {
        throw new Error("Missing runId");
      }
      const snapshot = orchestration.getRunSnapshot(p.runId);
      if (!snapshot) {
        throw new Error(`Run not found: ${p.runId}`);
      }
      return snapshot;
    },

    "orchestration.runs.create": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        workspaceId?: string;
        tenantId?: string;
        title?: string;
        goal?: string;
        repository?: string;
        baseBranch?: string;
        maxReworkAttempts?: number;
        autoMerge?: boolean;
        autoSchedule?: boolean;
        priority?: DispatchPriority;
        mountedAssetIds?: MountedAssetIds;
        disableExperienceInjection?: boolean;
        tasks?: Array<{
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
      if (!p.title || typeof p.title !== "string") {
        throw new Error("Missing run title");
      }
      return orchestration.createRun({
        workspaceId: p.workspaceId,
        tenantId: p.tenantId,
        title: p.title,
        goal: typeof p.goal === "string" && p.goal.trim() ? p.goal : p.title,
        repository: p.repository,
        baseBranch: p.baseBranch,
        maxReworkAttempts: p.maxReworkAttempts,
        autoMerge: p.autoMerge,
        autoSchedule: p.autoSchedule,
        priority: p.priority,
        mountedAssetIds: p.mountedAssetIds,
        disableExperienceInjection: p.disableExperienceInjection,
        tasks: p.tasks,
      });
    },

    "orchestration.runs.plan": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        runId?: string;
        tenantId?: string;
        workspaceId?: string;
        goal?: string;
        repoRoot?: string;
        baseRef?: string;
        defaultGateCommand?: string;
        autoRework?: boolean;
        maxReworkAttempts?: number;
        autoMerge?: boolean;
        autoSchedule?: boolean;
        priority?: DispatchPriority;
        mountedAssetIds?: MountedAssetIds;
        disableExperienceInjection?: boolean;
      };
      if (!p.runId || typeof p.runId !== "string") {
        throw new Error("Missing runId");
      }
      if (!p.goal || typeof p.goal !== "string" || !p.goal.trim()) {
        throw new Error("Missing planning goal");
      }
      return orchestration.planRun(p.runId, {
        tenantId: p.tenantId,
        workspaceId: p.workspaceId,
        goal: p.goal,
        repoRoot: p.repoRoot ?? "",
        baseRef: p.baseRef,
        defaultGateCommand: p.defaultGateCommand,
        autoRework: p.autoRework,
        maxReworkAttempts: p.maxReworkAttempts,
        autoMerge: p.autoMerge,
        autoSchedule: p.autoSchedule,
        priority: p.priority,
        mountedAssetIds: p.mountedAssetIds,
        disableExperienceInjection: p.disableExperienceInjection,
      });
    },

    "orchestration.scheduler.tick": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        runId?: string;
        includeManualReady?: boolean;
        excludeNodeIds?: string[];
      };
      return orchestration.tickScheduler({
        runId: typeof p.runId === "string" && p.runId ? p.runId : undefined,
        trigger: "manual",
        includeManualReady: p.includeManualReady !== false,
        excludeNodeIds: Array.isArray(p.excludeNodeIds)
          ? p.excludeNodeIds.filter((x): x is string => typeof x === "string")
          : undefined,
      });
    },

    "orchestration.dispatches.start": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        runId?: string;
        taskId?: string;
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
      if (!p.runId || !p.taskId) {
        throw new Error("Missing runId or taskId");
      }
      const dispatch = await orchestration.startDispatch({
        runId: p.runId,
        taskId: p.taskId,
        nodeId: p.nodeId,
        command: p.command,
        repoRoot: p.repoRoot,
        gateCommand: p.gateCommand,
        assistantId: p.assistantId,
        agentDialect: p.agentDialect,
        effort: p.effort,
        priority: p.priority,
        mountedAssetIds: p.mountedAssetIds,
        disableExperienceInjection: p.disableExperienceInjection,
        worktreeMode: p.worktreeMode,
        hostPlacement: p.hostPlacement,
        keepOpen: p.keepOpen,
        allowSimulated: p.allowSimulated,
      });
      return {
        dispatch,
        snapshot: orchestration.getRunSnapshot(p.runId),
      };
    },

    "orchestration.dispatches.done": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        dispatchId?: string;
        commitSha?: string;
        changedFiles?: string[];
        gateCommand?: string;
        gatePassed?: boolean;
        exitCode?: number;
        backgroundVerification?: string;
        openBlockers?: string[];
        summary?: string;
        memoryRuleExtracted?: string;
      };
      if (!p.dispatchId) {
        throw new Error("Missing dispatchId");
      }
      return orchestration.completeDispatch({
        dispatchId: p.dispatchId,
        commitSha: p.commitSha || "HEAD",
        changedFiles: p.changedFiles,
        gateCommand: p.gateCommand || "pnpm typecheck && pnpm build",
        gatePassed: p.gatePassed !== false,
        exitCode: p.exitCode,
        backgroundVerification: p.backgroundVerification,
        openBlockers: p.openBlockers,
        summary: p.summary || "Completed isolated worktree task",
        memoryRuleExtracted: p.memoryRuleExtracted,
      });
    },

    "orchestration.dispatches.escalate": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        dispatchId?: string;
        stopReason?: "exited" | "lost" | "policy_blocked";
        detail?: string;
      };
      if (!p.dispatchId) {
        throw new Error("Missing dispatchId");
      }
      return orchestration.escalateDispatch({
        dispatchId: p.dispatchId,
        stopReason: p.stopReason ?? "exited",
        detail: p.detail || "Worker stopped without worker_done",
      });
    },

    "orchestration.dispatches.retry": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        dispatchId?: string;
        nodeId?: string;
        command?: string;
        repoRoot?: string;
        forceAfterHumanLivenessConfirm?: boolean;
      };
      if (!p.dispatchId) {
        throw new Error("Missing dispatchId");
      }
      const dispatch = await orchestration.retryDispatch({
        dispatchId: p.dispatchId,
        nodeId: p.nodeId,
        command: p.command,
        repoRoot: p.repoRoot,
        forceAfterHumanLivenessConfirm: Boolean(
          p.forceAfterHumanLivenessConfirm,
        ),
      });
      return {
        dispatch,
        snapshot: orchestration.getRunSnapshot(dispatch.runId),
      };
    },

    "orchestration.dispatches.cleanup": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        dispatchId?: string;
        force?: boolean;
      };
      if (!p.dispatchId) {
        throw new Error("Missing dispatchId");
      }
      return orchestration.cleanupDispatchWorktree(
        p.dispatchId,
        Boolean(p.force),
      );
    },

    "orchestration.mail.send": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        runId?: string;
        dispatchId?: string;
        from?: string;
        to?: string;
        type?: OrchestrationMailType;
        replyToMailId?: string;
        subject?: string;
        body?: string;
        options?: string[];
      };
      if (!p.runId || !p.body) {
        throw new Error("Missing runId or body");
      }
      const mail = await orchestration.sendMail({
        runId: p.runId,
        dispatchId: p.dispatchId,
        replyToMailId: p.replyToMailId,
        from:
          p.from ||
          (p.dispatchId && p.type !== "reply"
            ? "dispatch:" + p.dispatchId
            : "human-operator"),
        to:
          p.to ||
          (p.from === "human-operator" && p.dispatchId
            ? `dispatch:${p.dispatchId}`
            : "coordinator"),
        type: p.type ?? "handoff",
        subject: p.subject || "Workspace steering message",
        body: p.body,
        options: p.options,
      });
      return {
        mail,
        snapshot: orchestration.getRunSnapshot(p.runId),
      };
    },

    "orchestration.mail.reply": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        mailId?: string;
        from?: string;
        body?: string;
      };
      if (!p.mailId || !p.body) {
        throw new Error("Missing mailId or body");
      }
      return orchestration.replyToMail({
        mailId: p.mailId,
        from: p.from,
        body: p.body,
      });
    },

    "orchestration.needsYou.list": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        status?: "open" | "resolved";
      };
      return {
        items: orchestration.listNeedsYou(p.status),
      };
    },

    "orchestration.memory.get": async (params: unknown) => {
      const p = (params && typeof params === "object" ? params : {}) as {
        assistantId?: string;
      };
      return orchestration.getMemoryLedger(
        typeof p.assistantId === "string" && p.assistantId
          ? p.assistantId
          : undefined,
      );
    },
  };
}
