import { randomUUID } from "node:crypto";

import type { AssistantConfigStore } from "../assistants/assistant-config.js";
import type { OpenClawGatewayService } from "../openclaw/service.js";
import { realtimeEvents } from "../services/realtime-events.js";

export type AgentDialectId =
  | "openclaw"
  | "claude-code"
  | "codex"
  | "gemini"
  | "deepseek-harness";

export type AgentEffortLevel = "low" | "medium" | "high" | "xhigh";
export type WorktreeIsolationMode = "current" | "new-child" | "new-top-level";
export type HostPlacementTarget = "local" | "paired-server" | "ephemeral-vm";
export type WorktreeLeaseStatus =
  | "active"
  | "merged_cleaned"
  | "abandoned_cleaned";

export type WorktreeLease = {
  leaseId: string;
  mode: WorktreeIsolationMode;
  branchName: string;
  worktreePath: string;
  baseRef: string;
  hostPlacement: HostPlacementTarget;
  hostLabel: string;
  status: WorktreeLeaseStatus;
  createdAt: number;
  cleanedAt?: number;
};

export type TaskSpec = {
  target: string;
  constraints: string[];
  editablePaths: string[];
  requiredEvidence: string[];
  deliverable: string;
};

export type OrchestrationTaskStatus =
  | "pending"
  | "ready"
  | "dispatched"
  | "needs_you"
  | "settled"
  | "failed";

export type VerificationReceipt = {
  commitSha: string;
  changedFiles: string[];
  gateCommand: string;
  gatePassed: boolean;
  backgroundVerification?: string;
  openBlockers: string[];
  summary: string;
  memoryRuleExtracted?: string;
  verifiedAt: number;
};

export type OrchestrationTask = {
  taskId: string;
  runId: string;
  title: string;
  dependsOn: string[];
  spec: TaskSpec;
  preferredDialect: AgentDialectId;
  worktreeMode: WorktreeIsolationMode;
  status: OrchestrationTaskStatus;
  activeDispatchId?: string;
  receipt?: VerificationReceipt;
  createdAt: number;
  updatedAt: number;
};

export type WorkerDispatchStatus =
  | "working"
  | "waiting_reply"
  | "closed"
  | "exited"
  | "lost";

export type WorkerLivenessState =
  | "verified_alive"
  | "confirmed_exited"
  | "unverifiable";

export type WorkerDispatch = {
  dispatchId: string;
  runId: string;
  taskId: string;
  assistantId: string;
  agentDialect: AgentDialectId;
  effort: AgentEffortLevel;
  worktreeLease: WorktreeLease;
  status: WorkerDispatchStatus;
  liveness: WorkerLivenessState;
  holdMailId?: string;
  holdExpiresAt?: number;
  keepOpen: boolean;
  followUpCount: number;
  lastOutputSnippet?: string;
  startedAt: number;
  updatedAt: number;
};

export type OrchestrationMailType =
  | "status"
  | "question"
  | "reply"
  | "handoff"
  | "escalation"
  | "worker_done";

export type EscalationStopReason =
  | "exited"
  | "lost"
  | "gate_failed"
  | "policy_blocked";

export type OrchestrationMail = {
  mailId: string;
  runId: string;
  taskId?: string;
  dispatchId?: string;
  from: string;
  to: string;
  type: OrchestrationMailType;
  subject: string;
  body: string;
  wakesRecipient: boolean;
  replyToMailId?: string;
  stopReason?: EscalationStopReason;
  createdAt: number;
};

export type NeedsYouReason =
  | "decision_question"
  | "policy_gate"
  | "worker_exited"
  | "liveness_unverifiable"
  | "gate_failed";

export type NeedsYouItem = {
  itemId: string;
  runId: string;
  taskId: string;
  dispatchId: string;
  mailId: string;
  reason: NeedsYouReason;
  title: string;
  question: string;
  options?: string[];
  retryAllowed: boolean;
  status: "open" | "resolved";
  resolution?: string;
  createdAt: number;
  resolvedAt?: number;
};

export type OrchestrationRunStatus =
  | "active"
  | "needs_you"
  | "completed"
  | "failed";

export type OrchestrationRun = {
  runId: string;
  workspaceId: string;
  title: string;
  goal: string;
  repository: string;
  baseBranch: string;
  status: OrchestrationRunStatus;
  createdAt: number;
  updatedAt: number;
};

export type OrchestrationRunSnapshot = {
  run: OrchestrationRun;
  tasks: OrchestrationTask[];
  dispatches: WorkerDispatch[];
  mailbox: OrchestrationMail[];
  needsYou: NeedsYouItem[];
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

export class OrchestrationRuntimeEngine {
  private readonly runs = new Map<string, OrchestrationRun>();
  private readonly tasks = new Map<string, OrchestrationTask>();
  private readonly dispatches = new Map<string, WorkerDispatch>();
  private readonly mailbox = new Map<string, OrchestrationMail[]>();
  private readonly needsYou = new Map<string, NeedsYouItem>();

  private readonly openClaw?: OpenClawGatewayService;
  private readonly assistantConfig?: AssistantConfigStore;
  private readonly persistAssistantsData?: () => void | Promise<void>;

  constructor(deps?: {
    openClaw?: OpenClawGatewayService;
    assistantConfig?: AssistantConfigStore;
    persistAssistantsData?: () => void | Promise<void>;
    seedDefaultRun?: boolean;
  }) {
    this.openClaw = deps?.openClaw;
    this.assistantConfig = deps?.assistantConfig;
    this.persistAssistantsData = deps?.persistAssistantsData;
    if (deps?.seedDefaultRun !== false) {
      this.seedShowcaseRun();
    }
  }

  listRuns(workspaceId?: string): OrchestrationRunSnapshot[] {
    const items = [...this.runs.values()]
      .filter((r) => !workspaceId || r.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return items.map((r) => this.getRunSnapshot(r.runId)!);
  }

  getRunSnapshot(runId: string): OrchestrationRunSnapshot | undefined {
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

  createRun(input: {
    workspaceId?: string;
    title: string;
    goal: string;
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
  }): OrchestrationRunSnapshot {
    const now = Date.now();
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const run: OrchestrationRun = {
      runId,
      workspaceId: input.workspaceId || "workspace-demo",
      title: input.title,
      goal: input.goal,
      repository: input.repository || "ai-future-city",
      baseBranch: input.baseBranch || "origin/main",
      status: "active",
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
                requiredEvidence: ["pnpm typecheck && pnpm build", "git diff --check"],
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
                requiredEvidence: ["HTTP 200 & WS frame trace", "0 console errors"],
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
          constraints: t.spec?.constraints ?? ["Isolate edits in assigned worktree"],
          editablePaths: t.spec?.editablePaths ?? ["**"],
          requiredEvidence: t.spec?.requiredEvidence ?? ["pnpm typecheck && pnpm build"],
          deliverable: t.spec?.deliverable || t.title,
        },
        createdAt: now + idx,
        updatedAt: now + idx,
      };
      this.tasks.set(taskId, task);
    });

    this.recomputeDagAndRunStatus(runId);
    const snapshot = this.getRunSnapshot(runId)!;
    this.broadcastUpdate("orchestration.updated", { runId, snapshot });
    return snapshot;
  }

  async startDispatch(input: {
    runId: string;
    taskId: string;
    assistantId?: string;
    agentDialect?: AgentDialectId;
    effort?: AgentEffortLevel;
    worktreeMode?: WorktreeIsolationMode;
    hostPlacement?: HostPlacementTarget;
    keepOpen?: boolean;
  }): Promise<WorkerDispatch> {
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

    const now = Date.now();
    const dispatchId = `disp-${randomUUID().slice(0, 8)}`;
    const mode = input.worktreeMode ?? task.worktreeMode;
    const slug = slugify(task.title);
    const branchName =
      mode === "current"
        ? run.baseBranch
        : `wt/${run.runId.replace(/^run-/, "")}-${slug}`;
    const worktreePath =
      mode === "current"
        ? `/workspace/${run.repository}`
        : `/tmp/${run.repository}-wt/${dispatchId}`;
    const hostPlacement = input.hostPlacement ?? "local";

    const lease: WorktreeLease = {
      leaseId: `lease-${dispatchId.slice(5)}`,
      mode,
      branchName,
      worktreePath,
      baseRef: run.baseBranch,
      hostPlacement,
      hostLabel:
        hostPlacement === "local"
          ? "local-orca-daemon"
          : hostPlacement === "paired-server"
            ? "paired-ssh-runner-01"
            : "ephemeral-cloud-vm",
      status: "active",
      createdAt: now,
    };

    const dispatch: WorkerDispatch = {
      dispatchId,
      runId: run.runId,
      taskId: task.taskId,
      assistantId: input.assistantId || "local-openclaw-001",
      agentDialect: input.agentDialect ?? task.preferredDialect,
      effort: input.effort ?? "high",
      worktreeLease: lease,
      status: "working",
      liveness: "verified_alive",
      keepOpen: Boolean(input.keepOpen),
      followUpCount: 0,
      lastOutputSnippet: `Provisioned ${mode} worktree (${branchName}) on ${lease.hostLabel}`,
      startedAt: now,
      updatedAt: now,
    };

    this.dispatches.set(dispatchId, dispatch);
    task.status = "dispatched";
    task.activeDispatchId = dispatchId;
    task.updatedAt = now;
    run.updatedAt = now;

    this.recordMail({
      runId: run.runId,
      taskId: task.taskId,
      dispatchId,
      from: "coordinator",
      to: `dispatch:${dispatchId}`,
      type: "handoff",
      subject: `Dispatch ${task.title}`,
      body: `Target: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}\nRequired Evidence: ${task.spec.requiredEvidence.join(", ")}`,
      wakesRecipient: true,
    });

    if (this.openClaw?.isEnabled() && dispatch.agentDialect === "openclaw") {
      try {
        await this.openClaw.dispatchTask({
          workspaceId: run.workspaceId,
          assistantId: dispatch.assistantId,
          taskId: task.taskId,
          prompt: `[Task ${task.taskId} | Dispatch ${dispatchId}]\nTarget: ${task.spec.target}\nDeliverable: ${task.spec.deliverable}`,
        });
      } catch (err) {
        dispatch.lastOutputSnippet = `OpenClaw live bridge notice: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }

    this.recomputeDagAndRunStatus(run.runId);
    this.broadcastUpdate("orchestration.updated", {
      runId: run.runId,
      dispatch,
      snapshot: this.getRunSnapshot(run.runId),
    });
    return dispatch;
  }

  /**
   * Send typed mail in the Reactive Wakeup Mailbox.
   * Enforces Orca's core mailbox invariants:
   * - `status` never wakes recipients and is refused while a 24h question/handoff hold lock is active.
   * - Sending follow-up instructions to a `closed` dispatch reopens it in place without losing context.
   * - `question` from a worker transitions the dispatch into `waiting_reply` + enqueues a `Needs You` gate.
   */
  sendMail(input: {
    runId: string;
    dispatchId?: string;
    from: string;
    to: string;
    type: OrchestrationMailType;
    subject: string;
    body: string;
    options?: string[];
  }): OrchestrationMail {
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

    if (dispatch && input.type === "question" && input.from.startsWith("dispatch:")) {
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
    }

    this.recomputeDagAndRunStatus(run.runId);
    if (wakesRecipient) {
      this.broadcastUpdate("orchestration.wakeup", {
        runId: run.runId,
        mail,
        snapshot: this.getRunSnapshot(run.runId),
      });
    } else {
      this.broadcastUpdate("orchestration.updated", {
        runId: run.runId,
        mail,
        snapshot: this.getRunSnapshot(run.runId),
      });
    }
    return mail;
  }

  /** Reply to a waiting question/escalation, releasing its 24h Mail Hold and waking the worker. */
  replyToMail(input: {
    mailId: string;
    from?: string;
    body: string;
  }): { mail: OrchestrationMail; snapshot: OrchestrationRunSnapshot } {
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
    const snapshot = this.getRunSnapshot(targetMail.runId)!;
    this.broadcastUpdate("orchestration.wakeup", {
      runId: targetMail.runId,
      mail: replyMail,
      snapshot,
    });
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
  }): Promise<OrchestrationRunSnapshot> {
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

    if (!input.gatePassed) {
      // Never mark a reported failure completed!
      task.status = "failed";
      dispatch.status = "exited";
      dispatch.liveness = "confirmed_exited";
      dispatch.updatedAt = now;
      dispatch.lastOutputSnippet = `Gate failed (${input.gateCommand})`;

      const mail = this.recordMail({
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
        mailId: mail.mailId,
        reason: "gate_failed",
        title: `Gate blocked completion: ${task.title}`,
        question: `Verification gate "${input.gateCommand}" failed. Steering reply or retry required before settling.`,
        retryAllowed: true,
        status: "open",
        createdAt: now,
      };
      this.needsYou.set(ny.itemId, ny);
    } else {
      task.status = "settled";
      dispatch.status = "closed";
      dispatch.holdMailId = undefined;
      dispatch.holdExpiresAt = undefined;
      dispatch.updatedAt = now;
      if (!dispatch.keepOpen && dispatch.worktreeLease.mode !== "current") {
        dispatch.worktreeLease.status = "merged_cleaned";
        dispatch.worktreeLease.cleanedAt = now;
      }
      dispatch.lastOutputSnippet = `Settled (${input.commitSha}) · ${input.gateCommand} passed`;

      for (const item of this.needsYou.values()) {
        if (item.dispatchId === dispatch.dispatchId && item.status === "open") {
          item.status = "resolved";
          item.resolution = `Settled at ${input.commitSha}`;
          item.resolvedAt = now;
        }
      }

      this.recordMail({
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

      // Distill settled memory into AssistantConfigStore -> sync-cli MEMORY.md
      if (this.assistantConfig && (input.memoryRuleExtracted || input.summary)) {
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
    const snapshot = this.getRunSnapshot(run.runId)!;
    this.broadcastUpdate("orchestration.wakeup", {
      runId: run.runId,
      snapshot,
    });
    return snapshot;
  }

  /**
   * Liveness-aware escalation (`lost` vs `exited`).
   * - `lost` marks liveness `unverifiable` and FORBIDS automatic retry (`retryAllowed: false`)
   *   so the runtime never double-writes while an isolated worker may still be mutating files.
   * - `exited` confirms process termination (`confirmed_exited`) and allows safe retry.
   */
  escalateDispatch(input: {
    dispatchId: string;
    stopReason: "exited" | "lost" | "policy_blocked";
    detail: string;
  }): OrchestrationRunSnapshot {
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch) throw new Error(`Dispatch not found: ${input.dispatchId}`);
    const task = this.tasks.get(dispatch.taskId);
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
    const snapshot = this.getRunSnapshot(dispatch.runId)!;
    this.broadcastUpdate("orchestration.wakeup", {
      runId: dispatch.runId,
      snapshot,
    });
    return snapshot;
  }

  /** Safe retry: refused when worker liveness is `unverifiable` (`lost`). */
  async retryDispatch(input: {
    dispatchId: string;
    forceAfterHumanLivenessConfirm?: boolean;
  }): Promise<WorkerDispatch> {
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
    prev.worktreeLease.status = "abandoned_cleaned";
    prev.worktreeLease.cleanedAt = now;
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

    return this.startDispatch({
      runId: prev.runId,
      taskId: prev.taskId,
      assistantId: prev.assistantId,
      agentDialect: prev.agentDialect,
      effort: prev.effort,
      worktreeMode: prev.worktreeLease.mode,
      hostPlacement: prev.worktreeLease.hostPlacement,
      keepOpen: prev.keepOpen,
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
  ): void {
    realtimeEvents.broadcast(event, payload);
  }

  private seedShowcaseRun(): void {
    const baseTs = Date.now() - 8 * 60 * 1000;
    const runId = "run-orca-core-01";
    this.runs.set(runId, {
      runId,
      workspaceId: "workspace-demo",
      title: "网关多宿主编排协议与 MEMORY.md 同步闭环改造",
      goal: "基于隔离 Worktree 沙箱完成网关编排状态机、反应式信箱与无侵入记忆账本升级",
      repository: "ai-future-city",
      baseBranch: "origin/main",
      status: "needs_you",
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
        deliverable: "OrchestrationRun / WorkerDispatch / VerificationReceipt 共享类型",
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
        summary: "完成三级编排状态机（Run/Task/Dispatch）与反应式唤醒信箱契约锁定",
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
        target: "backend/gateway/src/collaboration/orchestrator.ts & client/sync-cli",
        constraints: [
          "严禁修改主工作区未提交文件",
          "失联 lost 状态必须阻断自动重试防止双写",
        ],
        editablePaths: ["backend/gateway/src/**", "client/sync-cli/src/**"],
        requiredEvidence: ["pnpm typecheck && pnpm build", "git diff --check"],
        deliverable: "网关 /api/orchestration/* 接口与 ~/.aifuturecity/MEMORY.md 同步器",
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
        editablePaths: ["src/app/api/orchestration.ts", "src/app/pages/Workspace.tsx"],
        requiredEvidence: ["pnpm build", "HTTP/WS 往返实测 0 控制台报错"],
        deliverable: "端到端 VerificationReceipt 与跨仓 SHA 清零台账",
      },
      createdAt: baseTs + 2000,
      updatedAt: baseTs + 2000,
    };

    this.tasks.set(t1.taskId, t1);
    this.tasks.set(t2.taskId, t2);
    this.tasks.set(t3.taskId, t3);

    const d1: WorkerDispatch = {
      dispatchId: "disp-proto-01",
      runId,
      taskId: t1.taskId,
      assistantId: "local-openclaw-001",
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
      liveness: "verified_alive",
      keepOpen: false,
      followUpCount: 0,
      lastOutputSnippet: "Settled (dc5bd78) · pnpm --filter @aifc/protocol build passed",
      startedAt: baseTs + 10_000,
      updatedAt: baseTs + 120_000,
    };

    const holdMailId = "mail-hold-q1";
    const d2: WorkerDispatch = {
      dispatchId: "disp-gw-02",
      runId,
      taskId: t2.taskId,
      assistantId: "local-openclaw-001",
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
      lastOutputSnippet: "Waiting on decision gate: MEMORY.md retention & lost-worker retry policy",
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
        subject: "Settled: 锁定 packages/protocol 编排状态机与信箱帧契约 (dc5bd78)",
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
        subject: "Needs You：失联 Worker（lost）恢复策略与 MEMORY.md 保留上限确认",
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
        summary: "完成三级编排状态机（Run/Task/Dispatch）与反应式唤醒信箱契约锁定",
        ruleExtracted:
          "status 信箱帧仅落账本不触发唤醒；waiting_reply 期间启用 24h Mail Hold 防噪音覆盖",
        commitSha: "dc5bd78",
        createdAt: baseTs + 120_000,
      },
    );
  }
}
