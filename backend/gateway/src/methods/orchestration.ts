import type {
  AgentDialectId,
  AgentEffortLevel,
  HostPlacementTarget,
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
        tasks?: Array<{
          key?: string;
          title: string;
          dependsOnKeys?: string[];
          preferredDialect?: AgentDialectId;
          worktreeMode?: WorktreeIsolationMode;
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
        tasks: p.tasks,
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
        from: p.from || "human-operator",
        to:
          p.to ||
          (p.dispatchId ? `dispatch:${p.dispatchId}` : "coordinator"),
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
