import {
  isNodeHostType,
  isReviewVerdictValue,
  isSandboxBackend,
  isTaskReviewStatus,
  isWorktreeLeaseStatus,
  type AgentDialectId,
  type DispatchLogSummary,
  type NeedsYouItem,
  type NodeHostType,
  type OrchestrationMail,
  type OrchestrationTask,
  type ReviewVerdictValue,
  type RunAnalysis,
  type RunDispatchAnalysis,
  type RunEvidence,
  type RunExecutorInfo,
  type RunGateStatus,
  type RunGraphEdge,
  type RunRootCause,
  type RunRootCauseCategory,
  type RunRootCauseConfidence,
  type RunTaskAnalysis,
  type RunTransition,
  type TaskReviewStatus,
  type TaskSpec,
  type WorktreeLease,
} from "@aifc/protocol";

import {
  sanitizeCommitSha,
  sanitizeDispatchLogSummary,
  sanitizeFailureReason,
  sanitizePreemptReason,
  sanitizeRunEvidence,
  sanitizeSafeId,
  type PersistedRunSnapshot,
  type PersistedWorkerDispatch,
} from "../db/orchestration-store.js";

export interface RunAnalysisOptions {
  now?: number;
  lastTransitionSeq?: number;
  lastTransitionTimestamp?: number;
  budgetCircuitOpen?: boolean;
}

type StoredBotAssignment = {
  assignedBotId?: string;
  assignedBotAddress?: string;
  routedViaFailover?: boolean;
};

function createEmptyLogSummary(): DispatchLogSummary {
  return {
    stdoutChunks: 0,
    stderrChunks: 0,
    stdoutBytes: 0,
    stderrBytes: 0,
    lastSeq: 0,
    signals: [],
  };
}

function extractTaskBotAssignment(task: OrchestrationTask): StoredBotAssignment {
  const embedded = (
    task.spec as TaskSpec & { botAssignment?: StoredBotAssignment }
  )?.botAssignment;
  return {
    assignedBotId: task.assignedBotId ?? embedded?.assignedBotId,
    assignedBotAddress: task.assignedBotAddress ?? embedded?.assignedBotAddress,
    routedViaFailover: task.routedViaFailover ?? embedded?.routedViaFailover,
  };
}

function extractDispatchBotAssignment(
  dispatch: PersistedWorkerDispatch,
): StoredBotAssignment {
  const embedded = (
    dispatch.worktreeLease as WorktreeLease & {
      botAssignment?: StoredBotAssignment;
    }
  )?.botAssignment;
  return {
    assignedBotId: dispatch.assignedBotId ?? embedded?.assignedBotId,
    assignedBotAddress:
      dispatch.assignedBotAddress ?? embedded?.assignedBotAddress,
    routedViaFailover:
      dispatch.routedViaFailover ?? embedded?.routedViaFailover,
  };
}

function normalizeGraphEndpoint(
  actor: string | undefined,
  fallbackDispatchId?: string,
): string | undefined {
  if (typeof actor === "string") {
    const trimmed = actor.trim();
    if (trimmed.startsWith("dispatch:")) {
      return sanitizeSafeId(trimmed.slice("dispatch:".length));
    }
    if (trimmed.startsWith("node:")) {
      return sanitizeSafeId(trimmed.slice("node:".length));
    }
    if (
      trimmed === "coordinator" ||
      trimmed === "human-operator" ||
      trimmed === "runtime-watchdog" ||
      trimmed.startsWith("bot:")
    ) {
      return sanitizeSafeId(trimmed);
    }
    const clean = sanitizeSafeId(trimmed);
    if (clean) return clean;
  }
  return sanitizeSafeId(fallbackDispatchId);
}

function buildDownstreamByTask(
  tasks: readonly OrchestrationTask[],
): Map<string, string[]> {
  const downstreamByTask = new Map<string, string[]>();
  for (const t of tasks) {
    for (const depId of t.dependsOn ?? []) {
      let list = downstreamByTask.get(depId);
      if (!list) {
        list = [];
        downstreamByTask.set(depId, list);
      }
      list.push(t.taskId);
    }
    if (t.parentTaskId) {
      let list = downstreamByTask.get(t.parentTaskId);
      if (!list) {
        list = [];
        downstreamByTask.set(t.parentTaskId, list);
      }
      list.push(t.taskId);
    }
  }
  return downstreamByTask;
}

function computeDownstreamTransitiveTasks(
  seedTaskIds: readonly string[],
  tasks: readonly OrchestrationTask[],
  downstreamByTask: ReadonlyMap<string, readonly string[]>,
): string[] {
  const seedSet = new Set(seedTaskIds);
  const visited = new Set<string>(seedSet);
  const queue: string[] = [...seedSet];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const children = downstreamByTask.get(queue[cursor]!);
    if (!children) continue;
    for (const nextId of children) {
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
  }
  if (visited.size <= seedSet.size) {
    return [];
  }

  const ordered: string[] = [];
  for (const t of tasks) {
    if (!seedSet.has(t.taskId) && visited.has(t.taskId)) {
      ordered.push(t.taskId);
    }
  }
  return ordered;
}

function buildRemediation(
  category: RunRootCauseCategory,
  detail?: {
    pendingKind?: "pending_review" | "policy_gate" | "decision_question";
    signalCodes?: ReadonlySet<string>;
  },
): string {
  switch (category) {
    case "pending_decision": {
      if (detail?.pendingKind === "pending_review") {
        return "记录到门禁通过后的评审等待信号，可先检查关联提交的评审结论，若仍待裁决可补充评审意见。";
      }
      if (detail?.pendingKind === "policy_gate") {
        return "记录到受控操作的人工审批请求，可先检查派单申请的操作范围，按需确认批准或拒绝。";
      }
      return "记录到派单等待回复信号，可先检查关联提问或交接记录，若仍在等待可回复后继续执行。";
    }
    case "review_rejected":
      return "评审记录要求返修，可先检查评审指出的阻断问题并在工作树修正后重新验证。";
    case "merge_conflict":
      return "门禁通过后合入目标分支时出现冲突，可先检查冲突文件与基线分支差异后再合入或重派。";
    case "lease_conflict":
      return "记录到旧派单代次与最新租约不一致，可先检查有效派单序号并以最新租约结果为准。";
    case "node_offline":
      return "记录到节点连接中断或心跳超时信号，可先检查原节点与进程状态，确认退出后再重派。";
    case "preempted":
      return "节点因本地活动或时段限制让出执行槽位，可先检查后续迁移派单状态或空闲节点容量。";
    case "budget_exceeded":
      return "记录到用量触及预算上限信号，可先检查任务或租户配额消耗，按需调整预算上限后再调度。";
    case "memory_limit_exceeded":
      return "记录到进程内存超限信号，可先检查构建与测试并发占用，或改用内存更充足的节点。";
    case "network_blocked":
      return "记录到外联请求受阻信号，可先检查任务是否依赖外部网络，或核对项目允许访问的域名配置。";
    case "policy_blocked":
      return "记录到命令或路径触发安全策略限制，可先检查任务可写路径范围与沙箱策略配置。";
    case "worktree_error":
      return "记录到工作树准备或清理异常信号，可先检查节点仓库路径、分支引用、未提交文件与磁盘空间。";
    case "timeout":
      return "派单运行时间超过阈值，可先检查是否存在阻塞调用，或按需拆分任务、调整超时配置。";
    case "cancelled":
      return "记录到派单取消信号，如需继续推进该任务，可先检查旧工作树清理状态后再重新派单。";
    case "gate_failed": {
      const signals = detail?.signalCodes;
      if (signals?.has("typecheck_error")) {
        return "日志记录到 TypeScript 类型检查错误信号，可先检查类型不匹配位置，修复后重新运行门禁。";
      }
      if (signals?.has("test_failure")) {
        return "日志记录到测试失败信号，可先检查失败用例与近期改动影响，修复后重新运行门禁。";
      }
      if (signals?.has("module_not_found")) {
        return "日志记录到模块或文件缺失信号，可先检查导入路径、构建顺序与依赖安装状态。";
      }
      if (signals?.has("lint_error") || signals?.has("syntax_error")) {
        return "日志记录到语法或代码规范错误信号，可先检查对应报错文件，修正后重新运行门禁。";
      }
      return "门禁退出码非零，可先检查关联日志信号与构建测试输出，修复问题后重新验证。";
    }
    case "worker_exited":
      return "进程在提交完成回执前退出，可先检查退出码与日志信号定位原因，确认工作树状态后再重试。";
    case "insufficient_evidence":
      return "仅记录到失败终态，缺少退出码、门禁结果或日志信号，可先检查节点协议版本与日志采集配置。";
  }
}

function dedupeEvidence(items: readonly RunEvidence[]): RunEvidence[] {
  const result: RunEvidence[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const clean = sanitizeRunEvidence(raw);
    if (!clean) continue;
    const key = [
      clean.kind,
      clean.transitionSeq ?? "",
      clean.taskId ?? "",
      clean.dispatchId ?? "",
      clean.mailId ?? "",
      clean.itemId ?? "",
      clean.signalCode ?? "",
      clean.logSeq ?? "",
      clean.exitCode ?? "",
      clean.gatePassed ?? "",
      clean.verdict ?? "",
      clean.reasonCode ?? "",
      clean.commitSha ?? "",
    ].join("|");
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

interface AttemptFailureClassification {
  category: RunRootCauseCategory;
  confidence: RunRootCauseConfidence;
  evidence: RunEvidence[];
  remediation: string;
}

function isPreGateAbortAttempt(
  d: PersistedWorkerDispatch,
  dispMails: readonly OrchestrationMail[],
  dispNy: readonly NeedsYouItem[],
): boolean {
  if (
    d.status === "closed" ||
    d.harness?.gatePassed === true ||
    d.harness?.verifiedAt !== undefined ||
    sanitizeCommitSha(d.harness?.commitSha) !== undefined
  ) {
    return false;
  }
  const reason = sanitizeFailureReason(d.harness?.failureReason);
  if (
    reason !== undefined &&
    reason !== "gate_failed" &&
    reason !== "review_rejected" &&
    reason !== "merge_conflict"
  ) {
    return true;
  }
  if (d.harness?.gatePassed === false || reason === "gate_failed") {
    return false;
  }
  const hasExitedEscalation = dispMails.some(
    (m) =>
      m.type === "escalation" &&
      (m.stopReason === "exited" || m.stopReason === "lost"),
  );
  const hasExitedNy = dispNy.some(
    (ny) =>
      ny.reason === "worker_exited" || ny.reason === "liveness_unverifiable",
  );
  return hasExitedEscalation || hasExitedNy;
}

export function analyzeRunSnapshot(
  snapshot: PersistedRunSnapshot,
  transitions: readonly RunTransition[] = [],
  options?: RunAnalysisOptions,
): RunAnalysis {
  const generatedAt = options?.now ?? Date.now();
  const isRunTerminal =
    snapshot.run.status === "completed" || snapshot.run.status === "failed";

  const sortedTasks = [...snapshot.tasks].sort(
    (a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId),
  );
  const sortedDispatches = [...snapshot.dispatches].sort(
    (a, b) =>
      a.startedAt - b.startedAt || a.dispatchId.localeCompare(b.dispatchId),
  );
  const sortedMails = [...snapshot.mailbox].sort(
    (a, b) => a.createdAt - b.createdAt || a.mailId.localeCompare(b.mailId),
  );
  const sortedNeedsYou = [...snapshot.needsYou].sort(
    (a, b) => a.createdAt - b.createdAt || a.itemId.localeCompare(b.itemId),
  );

  const transitionsByDispatch = new Map<string, RunTransition[]>();
  const transitionsByTask = new Map<string, RunTransition[]>();
  const dispatchStartSeq = new Map<string, number>();
  const dispatchLatestSeq = new Map<string, number>();
  const dispatchTerminalSeq = new Map<string, number>();
  const taskCreateSeq = new Map<string, number>();
  const taskReadySeq = new Map<string, number>();
  const taskSettledSeq = new Map<string, number>();
  const decisionResolvedSeqByItem = new Map<string, number>();
  const mailSeqById = new Map<string, number>();
  let maxSeqFromTransitions = 0;
  let maxTransitionTs = options?.lastTransitionTimestamp ?? 0;

  for (const tr of transitions) {
    if (tr.seq > maxSeqFromTransitions) maxSeqFromTransitions = tr.seq;
    if (tr.timestamp > maxTransitionTs) maxTransitionTs = tr.timestamp;

    if (tr.dispatchId) {
      const list = transitionsByDispatch.get(tr.dispatchId) ?? [];
      list.push(tr);
      transitionsByDispatch.set(tr.dispatchId, list);
      if (tr.type === "dispatch") {
        if (!dispatchStartSeq.has(tr.dispatchId)) {
          dispatchStartSeq.set(tr.dispatchId, tr.seq);
        }
        dispatchLatestSeq.set(tr.dispatchId, tr.seq);
        if (
          tr.to === "closed" ||
          tr.to === "exited" ||
          tr.to === "lost" ||
          tr.to === "preempted"
        ) {
          dispatchTerminalSeq.set(tr.dispatchId, tr.seq);
        }
      }
    }

    if (tr.taskId) {
      const list = transitionsByTask.get(tr.taskId) ?? [];
      list.push(tr);
      transitionsByTask.set(tr.taskId, list);
      if (tr.type === "task") {
        if (!taskCreateSeq.has(tr.taskId)) {
          taskCreateSeq.set(tr.taskId, tr.seq);
        }
        if (tr.to === "ready") {
          taskReadySeq.set(tr.taskId, tr.seq);
        } else if (tr.to === "settled") {
          taskSettledSeq.set(tr.taskId, tr.seq);
        }
      }
    }

    if (tr.type === "mail") {
      const mailId = tr.evidence.find((ev) => ev.mailId !== undefined)?.mailId;
      if (mailId) {
        mailSeqById.set(mailId, tr.seq);
      }
    } else if (tr.type === "decision" && tr.to === "resolved") {
      const itemId = tr.evidence.find((ev) => ev.itemId !== undefined)?.itemId;
      if (itemId) {
        decisionResolvedSeqByItem.set(itemId, tr.seq);
      }
    }
  }

  const mailsByDispatch = new Map<string, OrchestrationMail[]>();
  for (const m of sortedMails) {
    if (m.dispatchId) {
      const list = mailsByDispatch.get(m.dispatchId) ?? [];
      list.push(m);
      mailsByDispatch.set(m.dispatchId, list);
    }
  }

  const needsYouByDispatch = new Map<string, NeedsYouItem[]>();
  const needsYouByTask = new Map<string, NeedsYouItem[]>();
  for (const ny of sortedNeedsYou) {
    const byDisp = needsYouByDispatch.get(ny.dispatchId) ?? [];
    byDisp.push(ny);
    needsYouByDispatch.set(ny.dispatchId, byDisp);

    const byTask = needsYouByTask.get(ny.taskId) ?? [];
    byTask.push(ny);
    needsYouByTask.set(ny.taskId, byTask);
  }

  const dispatchesByTask = new Map<string, PersistedWorkerDispatch[]>();
  for (const d of sortedDispatches) {
    const list = dispatchesByTask.get(d.taskId) ?? [];
    list.push(d);
    dispatchesByTask.set(d.taskId, list);
  }

  const edges: RunGraphEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (edge: RunGraphEdge): void => {
    const fromId = sanitizeSafeId(edge.fromId);
    const toId = sanitizeSafeId(edge.toId);
    if (!fromId || !toId) return;
    const key = `${edge.kind}|${fromId}|${toId}|${edge.seq ?? ""}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({
      kind: edge.kind,
      fromId,
      toId,
      ...(edge.seq !== undefined ? { seq: edge.seq } : {}),
    });
  };

  const downstreamByTask = buildDownstreamByTask(sortedTasks);
  const taskAnalyses: RunTaskAnalysis[] = [];
  const rootCauses: RunRootCause[] = [];
  let reworkDispatchesCount = 0;
  let preemptedDispatchesCount = 0;

  for (const task of sortedTasks) {
    const taskId = task.taskId;
    const taskDispatches = dispatchesByTask.get(taskId) ?? [];
    const createSeq = taskCreateSeq.get(taskId);

    for (const depId of task.dependsOn ?? []) {
      addEdge({
        kind: "depends_on",
        fromId: taskId,
        toId: depId,
        ...(createSeq !== undefined ? { seq: createSeq } : {}),
      });
    }

    if (task.parentTaskId) {
      addEdge({
        kind: "delegated",
        fromId: task.parentTaskId,
        toId: taskId,
        ...(createSeq !== undefined ? { seq: createSeq } : {}),
      });
    }

    const gateConfigured = Boolean(
      task.spec?.gateCommand?.trim() ||
        (task.spec?.requiredEvidence &&
          task.spec.requiredEvidence.length > 0) ||
        task.receipt?.gateCommand?.trim() ||
        taskDispatches.some(
          (d) =>
            d.harness?.gatePassed !== undefined &&
            !isPreGateAbortAttempt(
              d,
              mailsByDispatch.get(d.dispatchId) ?? [],
              needsYouByDispatch.get(d.dispatchId) ?? [],
            ),
        ),
    );

    // Identify which single dispatch (if any) produced `task.receipt`
    let receiptOwnerDispatchId: string | undefined;
    if (task.receipt) {
      const verifiedAt = task.receipt.verifiedAt;
      const receiptSha = sanitizeCommitSha(task.receipt.commitSha);
      const eligible = taskDispatches.filter(
        (candidate) =>
          candidate.status !== "working" &&
          candidate.status !== "preempted" &&
          candidate.status !== "lost" &&
          !isPreGateAbortAttempt(
            candidate,
            mailsByDispatch.get(candidate.dispatchId) ?? [],
            needsYouByDispatch.get(candidate.dispatchId) ?? [],
          ),
      );
      for (let i = eligible.length - 1; i >= 0; i--) {
        const candidate = eligible[i]!;
        if (
          (verifiedAt > 0 && candidate.harness?.verifiedAt === verifiedAt) ||
          (receiptSha !== undefined &&
            sanitizeCommitSha(candidate.harness?.commitSha) === receiptSha)
        ) {
          receiptOwnerDispatchId = candidate.dispatchId;
          break;
        }
      }
      if (!receiptOwnerDispatchId) {
        for (let i = eligible.length - 1; i >= 0; i--) {
          const candidate = eligible[i]!;
          if (verifiedAt <= 0 || candidate.startedAt <= verifiedAt) {
            receiptOwnerDispatchId = candidate.dispatchId;
            break;
          }
        }
      }
    }

    const projectedDispatches: RunDispatchAnalysis[] = [];
    let latestLeaseToken: number | undefined;

    for (let idx = 0; idx < taskDispatches.length; idx++) {
      const d = taskDispatches[idx];
      const dispTrs = transitionsByDispatch.get(d.dispatchId) ?? [];
      const dispMails = mailsByDispatch.get(d.dispatchId) ?? [];
      const startSeq = dispatchStartSeq.get(d.dispatchId);

      if ((d.reworkAttempt ?? 0) > 0) {
        reworkDispatchesCount += 1;
      }
      if (
        d.status === "preempted" ||
        d.harness?.preemptReason !== undefined ||
        sanitizeFailureReason(d.harness?.failureReason) === "preempted"
      ) {
        preemptedDispatchesCount += 1;
      }

      addEdge({
        kind: "dispatched",
        fromId: taskId,
        toId: d.dispatchId,
        ...(startSeq !== undefined ? { seq: startSeq } : {}),
      });

      if (idx > 0) {
        addEdge({
          kind: "retry",
          fromId: taskDispatches[idx - 1].dispatchId,
          toId: d.dispatchId,
          ...(startSeq !== undefined ? { seq: startSeq } : {}),
        });
      }

      for (const m of dispMails) {
        if (m.type === "review_request") {
          const target = normalizeGraphEndpoint(
            task.reviewerDispatchId ?? m.to,
          );
          if (target) {
            addEdge({
              kind: "review",
              fromId: d.dispatchId,
              toId: target,
              seq: mailSeqById.get(m.mailId),
            });
          }
        }
      }

      const leaseToken =
        typeof d.worktreeLease?.fenceToken === "number" &&
        Number.isFinite(d.worktreeLease.fenceToken)
          ? Math.trunc(d.worktreeLease.fenceToken)
          : dispTrs.find((tr) => tr.leaseToken !== undefined)?.leaseToken;
      if (leaseToken !== undefined) {
        latestLeaseToken = leaseToken;
      }

      const hostType: NodeHostType | undefined = isNodeHostType(
        d.harness?.hostType,
      )
        ? d.harness.hostType
        : (dispTrs.find((tr) => isNodeHostType(tr.hostType))?.hostType ??
          (d.worktreeLease?.hostLabel === "openclaw-live-bridge"
            ? "openclaw"
            : undefined));

      const botAssign = extractDispatchBotAssignment(d);
      const sandboxBackend = isSandboxBackend(d.harness?.sandboxBackend)
        ? d.harness.sandboxBackend
        : undefined;

      const executor: RunExecutorInfo = {
        ...(d.assistantId ? { assistantId: d.assistantId } : {}),
        ...(botAssign.assignedBotId ? { botId: botAssign.assignedBotId } : {}),
        ...(botAssign.assignedBotAddress
          ? { botAddress: botAssign.assignedBotAddress }
          : {}),
        dialect: d.agentDialect,
        ...(d.nodeId ? { nodeId: d.nodeId } : {}),
        ...(hostType ? { hostType } : {}),
        ...(d.worktreeLease?.hostPlacement
          ? { hostPlacement: d.worktreeLease.hostPlacement }
          : {}),
        ...(sandboxBackend ? { sandboxBackend } : {}),
        ...(botAssign.routedViaFailover !== undefined
          ? { routedViaFailover: botAssign.routedViaFailover }
          : {}),
      };

      const leaseStatus = isWorktreeLeaseStatus(d.worktreeLease?.status)
        ? d.worktreeLease.status
        : "active";
      const logSummary =
        sanitizeDispatchLogSummary(d.harness?.log) ?? createEmptyLogSummary();
      const rawFailureReason = sanitizeFailureReason(d.harness?.failureReason);
      const failureReason = d.status === "closed" ? undefined : rawFailureReason;
      const preemptReason =
        sanitizePreemptReason(d.harness?.preemptReason) ??
        sanitizePreemptReason(
          dispTrs
            .flatMap((tr) => tr.evidence)
            .find((ev) => ev.kind === "preemption")?.reasonCode,
        );

      // Resolve per-attempt gate status without cross-attempt contamination
      const transitionGateEv = [...dispTrs]
        .reverse()
        .flatMap((tr) => tr.evidence)
        .find(
          (ev) => ev.kind === "gate_result" && ev.gatePassed !== undefined,
        );
      const gateFailedMail = dispMails.find(
        (m) => m.type === "escalation" && m.stopReason === "gate_failed",
      );
      const workerDoneMail = dispMails.find((m) => m.type === "worker_done");
      const dispNy = needsYouByDispatch.get(d.dispatchId) ?? [];
      const preGateAbort = isPreGateAbortAttempt(d, dispMails, dispNy);

      let gate: RunGateStatus;
      if (preGateAbort) {
        gate = {
          configured: gateConfigured,
          executed: false,
        };
      } else if (d.harness?.gatePassed !== undefined) {
        gate = {
          configured: true,
          executed: true,
          passed: d.harness.gatePassed,
          ...(d.harness.exitCode !== undefined
            ? { exitCode: d.harness.exitCode }
            : d.harness.gatePassed
              ? { exitCode: 0 }
              : {}),
          ...(d.harness.verifiedAt !== undefined
            ? { verifiedAt: d.harness.verifiedAt }
            : {}),
        };
      } else if (transitionGateEv && transitionGateEv.gatePassed !== undefined) {
        gate = {
          configured: true,
          executed: true,
          passed: transitionGateEv.gatePassed,
          ...(transitionGateEv.exitCode !== undefined
            ? { exitCode: transitionGateEv.exitCode }
            : d.harness?.exitCode !== undefined
              ? { exitCode: d.harness.exitCode }
              : {}),
          ...(d.harness?.verifiedAt !== undefined
            ? { verifiedAt: d.harness.verifiedAt }
            : transitionGateEv.observedAt !== undefined
              ? { verifiedAt: transitionGateEv.observedAt }
              : {}),
        };
      } else if (receiptOwnerDispatchId === d.dispatchId && task.receipt) {
        gate = {
          configured: true,
          executed: true,
          passed: task.receipt.gatePassed,
          ...(d.harness?.exitCode !== undefined
            ? { exitCode: d.harness.exitCode }
            : task.receipt.gatePassed
              ? { exitCode: 0 }
              : {}),
          verifiedAt: task.receipt.verifiedAt,
        };
      } else if (workerDoneMail) {
        gate = {
          configured: true,
          executed: true,
          passed: true,
          exitCode: d.harness?.exitCode ?? 0,
          verifiedAt: d.harness?.verifiedAt ?? workerDoneMail.createdAt,
        };
      } else if (
        gateFailedMail &&
        d.harness?.verdict !== "changes_requested" &&
        !dispMails.some((m) => m.type === "review_verdict")
      ) {
        gate = {
          configured: true,
          executed: true,
          passed: false,
          ...(d.harness?.exitCode !== undefined
            ? { exitCode: d.harness.exitCode }
            : {}),
          verifiedAt: d.harness?.verifiedAt ?? gateFailedMail.createdAt,
        };
      } else {
        gate = {
          configured: gateConfigured,
          executed: false,
        };
      }

      const commitSha =
        sanitizeCommitSha(d.harness?.commitSha) ??
        (!preGateAbort
          ? sanitizeCommitSha(transitionGateEv?.commitSha)
          : undefined) ??
        (!preGateAbort && receiptOwnerDispatchId === d.dispatchId
          ? sanitizeCommitSha(task.receipt?.commitSha)
          : undefined);

      const changedFileCount =
        d.harness?.changedFileCount ??
        (receiptOwnerDispatchId === d.dispatchId && task.receipt
          ? task.receipt.changedFiles.length
          : undefined);

      const isDispatchLive =
        !isRunTerminal &&
        (d.status === "working" ||
          (d.status === "waiting_reply" && d.liveness === "verified_alive"));
      const closedTr =
        d.status === "closed"
          ? [...dispTrs]
              .reverse()
              .find((tr) => tr.type === "dispatch" && tr.to === "closed")
          : undefined;
      const settledEndTs =
        closedTr !== undefined &&
        d.updatedAt > closedTr.timestamp &&
        dispTrs.some(
          (tr) =>
            tr.type === "lease" &&
            tr.seq > closedTr.seq &&
            tr.from === "active",
        )
          ? closedTr.timestamp
          : d.updatedAt;
      const endTimestamp = isDispatchLive
        ? Math.max(generatedAt, d.updatedAt, d.startedAt)
        : Math.max(settledEndTs, d.startedAt);
      const durationMs = Math.max(0, endTimestamp - d.startedAt);

      const preservedClosedCleanupError =
        d.status === "closed" &&
        leaseStatus === "active" &&
        rawFailureReason === "worktree_error" &&
        gate.passed !== false
          ? ("worktree_error" as const)
          : undefined;
      const inferredFailureReason =
        failureReason ??
        preservedClosedCleanupError ??
        (d.status !== "closed" && d.status !== "working"
          ? sanitizeFailureReason(
              dispTrs
                .flatMap((tr) => tr.evidence)
                .find(
                  (ev) =>
                    ev.reasonCode !== undefined &&
                    (!preGateAbort || ev.reasonCode !== "gate_failed"),
                )?.reasonCode,
            ) ??
            (d.status === "preempted"
              ? "preempted"
              : d.status === "lost"
                ? "lost"
                : gate.executed && gate.passed === false
                  ? "gate_failed"
                  : undefined)
          : undefined);

      projectedDispatches.push({
        dispatchId: d.dispatchId,
        taskId,
        attempt: idx + 1,
        ...(d.reworkAttempt !== undefined
          ? { reworkAttempt: d.reworkAttempt }
          : {}),
        status: d.status,
        liveness: d.liveness,
        ...(leaseToken !== undefined ? { leaseToken } : {}),
        leaseStatus,
        executor,
        gate,
        logSummary,
        ...(inferredFailureReason
          ? { failureReason: inferredFailureReason }
          : {}),
        ...(preemptReason ? { preemptReason } : {}),
        ...(commitSha ? { commitSha } : {}),
        ...(changedFileCount !== undefined ? { changedFileCount } : {}),
        ...(d.harness?.tokensUsed !== undefined
          ? { tokensUsed: d.harness.tokensUsed }
          : {}),
        startedAt: d.startedAt,
        updatedAt: d.updatedAt,
        durationMs,
      });
    }

    const activeProjectedDispatch =
      (task.activeDispatchId
        ? projectedDispatches.find(
            (pd) => pd.dispatchId === task.activeDispatchId,
          )
        : undefined) ?? projectedDispatches[projectedDispatches.length - 1];

    const taskBot = extractTaskBotAssignment(task);
    const taskExecutor: RunExecutorInfo = activeProjectedDispatch
      ? activeProjectedDispatch.executor
      : {
          ...(taskBot.assignedBotId ? { botId: taskBot.assignedBotId } : {}),
          ...(taskBot.assignedBotAddress
            ? { botAddress: taskBot.assignedBotAddress }
            : {}),
          dialect: (task.preferredDialect || "openclaw") as AgentDialectId,
          ...(taskBot.routedViaFailover !== undefined
            ? { routedViaFailover: taskBot.routedViaFailover }
            : {}),
        };

    const taskGate: RunGateStatus = activeProjectedDispatch
      ? activeProjectedDispatch.gate
      : task.receipt
        ? {
            configured: true,
            executed: true,
            passed: task.receipt.gatePassed,
            ...(task.receipt.gatePassed ? { exitCode: 0 } : {}),
            verifiedAt: task.receipt.verifiedAt,
          }
        : {
            configured: gateConfigured,
            executed: false,
          };

    const reviewStatus: TaskReviewStatus | undefined = isTaskReviewStatus(
      task.reviewStatus,
    )
      ? task.reviewStatus
      : undefined;

    const latestCommitSha =
      sanitizeCommitSha(task.receipt?.commitSha) ??
      activeProjectedDispatch?.commitSha;
    const mergeCommitSha = sanitizeCommitSha(task.receipt?.mergeCommitSha);

    taskAnalyses.push({
      taskId,
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      nestedDepth: task.nestedDepth ?? 0,
      status: task.status,
      ...(reviewStatus ? { reviewStatus } : {}),
      ...(task.priority ? { priority: task.priority } : {}),
      dependsOn: [...(task.dependsOn ?? [])],
      ...(task.activeDispatchId
        ? { activeDispatchId: task.activeDispatchId }
        : {}),
      ...(latestLeaseToken !== undefined ? { latestLeaseToken } : {}),
      reworkCount: task.reworkCount ?? 0,
      maxReworkAttempts:
        task.maxReworkAttempts ?? snapshot.run.maxReworkAttempts ?? 2,
      requeueCount: task.requeueCount ?? 0,
      executor: taskExecutor,
      gate: taskGate,
      ...(latestCommitSha ? { commitSha: latestCommitSha } : {}),
      ...(mergeCommitSha ? { mergeCommitSha } : {}),
      ...(task.receipt?.merged !== undefined
        ? { merged: task.receipt.merged }
        : {}),
      dispatches: projectedDispatches,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    });

    // ========================================================================
    // Per-Task & Per-Attempt Causal Root-Cause Classification
    // ========================================================================
    let cachedTransitiveTaskIds: string[] | undefined;
    const getTransitiveTaskIds = (): string[] => {
      if (cachedTransitiveTaskIds === undefined) {
        cachedTransitiveTaskIds = computeDownstreamTransitiveTasks(
          [taskId],
          sortedTasks,
          downstreamByTask,
        );
      }
      return cachedTransitiveTaskIds;
    };
    const taskNeedsYou = needsYouByTask.get(taskId) ?? [];
    const taskTrs = transitionsByTask.get(taskId) ?? [];

    // 1. Check historical & current attempts on this task
    type AttemptCauseEntry = {
      idx: number;
      rawDispatch: PersistedWorkerDispatch;
      projected: RunDispatchAnalysis;
      classification: AttemptFailureClassification;
      recoveredBy?: RunDispatchAnalysis;
      recoveredAtSeq?: number;
    };

    const attemptCauses: AttemptCauseEntry[] = [];

    for (let idx = 0; idx < projectedDispatches.length; idx++) {
      const pd = projectedDispatches[idx];
      const rawD = taskDispatches[idx];
      const dispTrs = transitionsByDispatch.get(pd.dispatchId) ?? [];
      const dispMails = mailsByDispatch.get(pd.dispatchId) ?? [];
      const dispNy = needsYouByDispatch.get(pd.dispatchId) ?? [];
      const terminalSeq = dispatchTerminalSeq.get(pd.dispatchId);

      // Check resolved interactive NeedsYou holds (`decision_question` / `policy_gate`) on an active/closed dispatch
      for (const ny of dispNy) {
        if (
          ny.status === "resolved" &&
          (ny.reason === "decision_question" || ny.reason === "policy_gate") &&
          (pd.status === "working" || pd.status === "closed")
        ) {
          const pendingKind =
            ny.reason === "policy_gate" ? "policy_gate" : "decision_question";
          const resolvedSeq =
            decisionResolvedSeqByItem.get(ny.itemId) ?? terminalSeq;
          rootCauses.push({
            id: `rc-${taskId}-${pd.dispatchId}-decision-${ny.itemId}`,
            status: "recovered",
            category: "pending_decision",
            confidence: "high",
            evidence: dedupeEvidence([
              {
                kind: "needs_you",
                ...(resolvedSeq !== undefined
                  ? { transitionSeq: resolvedSeq }
                  : {}),
                taskId,
                dispatchId: pd.dispatchId,
                ...(pd.executor.nodeId ? { nodeId: pd.executor.nodeId } : {}),
                itemId: ny.itemId,
                mailId: ny.mailId,
                reasonCode: ny.reason,
                observedAt: ny.createdAt,
              },
            ]),
            directTaskIds: [taskId],
            transitiveTaskIds: getTransitiveTaskIds(),
            dispatchId: pd.dispatchId,
            ...(pd.executor.nodeId ? { nodeId: pd.executor.nodeId } : {}),
            recoveredByDispatchId: pd.dispatchId,
            ...(resolvedSeq !== undefined
              ? { recoveredAtSeq: resolvedSeq }
              : {}),
            remediation: buildRemediation("pending_decision", { pendingKind }),
          });
        }
      }

      // Active pending review or pending decision hold on this dispatch
      const openDecisionNy = dispNy.find(
        (ny) =>
          ny.status === "open" &&
          (ny.reason === "decision_question" || ny.reason === "policy_gate"),
      );
      const isActiveDispatch =
        task.activeDispatchId === pd.dispatchId ||
        idx === projectedDispatches.length - 1;

      if (
        isActiveDispatch &&
        (task.reviewStatus === "pending_review" ||
          openDecisionNy !== undefined ||
          pd.status === "waiting_reply")
      ) {
        const pendingKind:
          | "pending_review"
          | "policy_gate"
          | "decision_question" =
          task.reviewStatus === "pending_review"
            ? "pending_review"
            : openDecisionNy?.reason === "policy_gate"
              ? "policy_gate"
              : "decision_question";
        const holdEv: RunEvidence[] = [];
        if (openDecisionNy) {
          holdEv.push({
            kind: "needs_you",
            taskId,
            dispatchId: pd.dispatchId,
            ...(pd.executor.nodeId ? { nodeId: pd.executor.nodeId } : {}),
            itemId: openDecisionNy.itemId,
            mailId: openDecisionNy.mailId,
            ...(pd.leaseToken !== undefined
              ? { leaseToken: pd.leaseToken }
              : {}),
            reasonCode: openDecisionNy.reason,
            observedAt: openDecisionNy.createdAt,
          });
        }
        if (rawD.holdMailId || task.reviewStatus === "pending_review") {
          const holdMail = dispMails.find(
            (m) => m.mailId === rawD.holdMailId,
          );
          const holdCode =
            task.reviewStatus === "pending_review" ||
            holdMail?.type === "review_request"
              ? "review_hold"
              : holdMail?.type === "handoff"
                ? "handoff_hold"
                : "question_hold";
          const holdSeq = terminalSeq ?? dispatchLatestSeq.get(pd.dispatchId);
          holdEv.push({
            kind: "mail_hold",
            ...(holdSeq !== undefined ? { transitionSeq: holdSeq } : {}),
            taskId,
            dispatchId: pd.dispatchId,
            ...(pd.executor.nodeId ? { nodeId: pd.executor.nodeId } : {}),
            ...(rawD.holdMailId ? { mailId: rawD.holdMailId } : {}),
            reasonCode: holdCode,
            observedAt: holdMail?.createdAt ?? pd.updatedAt,
          });
        }
        if (
          task.reviewStatus === "pending_review" &&
          pd.gate.executed &&
          pd.gate.passed === true
        ) {
          holdEv.push({
            kind: "gate_result",
            taskId,
            dispatchId: pd.dispatchId,
            gatePassed: true,
            ...(pd.gate.exitCode !== undefined
              ? { exitCode: pd.gate.exitCode }
              : {}),
            ...(pd.commitSha ? { commitSha: pd.commitSha } : {}),
            ...(pd.gate.verifiedAt !== undefined
              ? { observedAt: pd.gate.verifiedAt }
              : {}),
          });
        }

        rootCauses.push({
          id: `rc-${taskId}-${pd.dispatchId}-pending_decision`,
          status: "active",
          category: "pending_decision",
          confidence: "high",
          evidence: dedupeEvidence(holdEv),
          directTaskIds: [taskId],
          transitiveTaskIds: getTransitiveTaskIds(),
          dispatchId: pd.dispatchId,
          ...(pd.executor.nodeId ? { nodeId: pd.executor.nodeId } : {}),
          remediation: buildRemediation("pending_decision", { pendingKind }),
        });
        continue;
      }

      // Healthy working or cleanly closed dispatch: NEVER treat stderr or transient signals on success as an error
      if (pd.status === "working") {
        continue;
      }

      const reviewVerdictFromHarness: ReviewVerdictValue | undefined =
        isReviewVerdictValue(rawD.harness?.verdict)
          ? rawD.harness.verdict
          : undefined;
      const hadReviewRejectionTransition =
        dispTrs.some(
          (tr) => tr.type === "review" && tr.to === "changes_requested",
        ) ||
        taskTrs.some(
          (tr) =>
            tr.type === "review" &&
            tr.dispatchId === pd.dispatchId &&
            tr.to === "changes_requested",
        );
      const hadReviewVerdictMail = dispMails.some(
        (m) => m.type === "review_verdict",
      );
      const wasReviewRejected =
        reviewVerdictFromHarness === "changes_requested" ||
        hadReviewRejectionTransition ||
        (hadReviewVerdictMail &&
          pd.status === "exited" &&
          (task.reviewStatus === "changes_requested" ||
            idx < projectedDispatches.length - 1));

      if (
        pd.status === "closed" &&
        pd.gate.passed !== false &&
        !wasReviewRejected
      ) {
        continue;
      }

      // Classify failure/interruption of dispatch `pd` strictly from verifiable structured evidence
      const classification = classifyFailedAttempt({
        task,
        rawDispatch: rawD,
        projected: pd,
        dispTrs,
        dispMails,
        dispNy,
        receiptOwnerDispatchId,
        wasReviewRejected,
        terminalSeq,
      });

      if (!classification) {
        continue;
      }

      // Determine if a subsequent attempt recovered this failure
      let recoveredBy: RunDispatchAnalysis | undefined;
      let recoveredAtSeq: number | undefined;

      for (let laterIdx = idx + 1; laterIdx < projectedDispatches.length; laterIdx++) {
        const later = projectedDispatches[laterIdx];
        const laterRaw = taskDispatches[laterIdx];
        if (classification.category === "preempted") {
          if (
            later.status === "working" ||
            later.status === "waiting_reply" ||
            later.status === "closed" ||
            (later.gate.executed && later.gate.passed === true)
          ) {
            recoveredBy = later;
            recoveredAtSeq =
              dispatchStartSeq.get(later.dispatchId) ??
              dispatchTerminalSeq.get(later.dispatchId) ??
              taskSettledSeq.get(taskId);
            break;
          }
        } else if (classification.category === "review_rejected") {
          const laterApproved =
            laterRaw.harness?.verdict === "approved" ||
            (laterIdx === projectedDispatches.length - 1 &&
              (task.status === "settled" || task.reviewStatus === "approved"));
          if (laterApproved) {
            recoveredBy = later;
            recoveredAtSeq =
              taskSettledSeq.get(taskId) ??
              dispatchTerminalSeq.get(later.dispatchId) ??
              dispatchStartSeq.get(later.dispatchId);
            break;
          }
        } else if (classification.category === "merge_conflict") {
          if (
            later.status === "closed" ||
            (laterIdx === projectedDispatches.length - 1 &&
              (task.status === "settled" || task.receipt?.merged === true))
          ) {
            recoveredBy = later;
            recoveredAtSeq =
              taskSettledSeq.get(taskId) ??
              dispatchTerminalSeq.get(later.dispatchId);
            break;
          }
        } else {
          if (
            later.status === "closed" ||
            (later.gate.executed && later.gate.passed === true) ||
            (laterIdx === projectedDispatches.length - 1 &&
              task.status === "settled")
          ) {
            recoveredBy = later;
            recoveredAtSeq =
              taskSettledSeq.get(taskId) ??
              dispatchTerminalSeq.get(later.dispatchId) ??
              dispatchStartSeq.get(later.dispatchId);
            break;
          }
        }
      }

      attemptCauses.push({
        idx,
        rawDispatch: rawD,
        projected: pd,
        classification,
        recoveredBy,
        recoveredAtSeq,
      });
    }

    // Emit all recovered historical causes, and at most ONE current active failure cause (from the latest failing attempt)
    const recoveredEntries = attemptCauses.filter((e) =>
      Boolean(e.recoveredBy),
    );
    for (const entry of recoveredEntries) {
      rootCauses.push({
        id: `rc-${taskId}-${entry.projected.dispatchId}-${entry.classification.category}`,
        status: "recovered",
        category: entry.classification.category,
        confidence: entry.classification.confidence,
        evidence: entry.classification.evidence,
        directTaskIds: [taskId],
        transitiveTaskIds: getTransitiveTaskIds(),
        dispatchId: entry.projected.dispatchId,
        ...(entry.projected.executor.nodeId
          ? { nodeId: entry.projected.executor.nodeId }
          : {}),
        recoveredByDispatchId: entry.recoveredBy!.dispatchId,
        ...(entry.recoveredAtSeq !== undefined
          ? { recoveredAtSeq: entry.recoveredAtSeq }
          : {}),
        remediation: entry.classification.remediation,
      });
    }

    const unrecoveredEntries = attemptCauses.filter((e) => !e.recoveredBy);
    if (unrecoveredEntries.length > 0 && task.status !== "settled") {
      const currentEntry = unrecoveredEntries[unrecoveredEntries.length - 1];
      const hasOpenPendingDecision = rootCauses.some(
        (rc) =>
          rc.status === "active" &&
          rc.category === "pending_decision" &&
          rc.directTaskIds.includes(taskId),
      );
      if (!hasOpenPendingDecision) {
        rootCauses.push({
          id: `rc-${taskId}-${currentEntry.projected.dispatchId}-${currentEntry.classification.category}`,
          status: "active",
          category: currentEntry.classification.category,
          confidence: currentEntry.classification.confidence,
          evidence: currentEntry.classification.evidence,
          directTaskIds: [taskId],
          transitiveTaskIds: getTransitiveTaskIds(),
          dispatchId: currentEntry.projected.dispatchId,
          ...(currentEntry.projected.executor.nodeId
            ? { nodeId: currentEntry.projected.executor.nodeId }
            : {}),
          remediation: currentEntry.classification.remediation,
        });
      }
    } else if (
      projectedDispatches.length === 0 &&
      (task.status === "failed" || task.status === "needs_you")
    ) {
      const openTaskNy = taskNeedsYou.find((ny) => ny.status === "open");
      if (openTaskNy) {
        const nyCategory: RunRootCauseCategory =
          openTaskNy.reason === "merge_conflict"
            ? "merge_conflict"
            : openTaskNy.reason === "gate_failed" ||
                openTaskNy.reason === "rework_exhausted"
              ? "gate_failed"
              : openTaskNy.reason === "liveness_unverifiable"
                ? "node_offline"
                : openTaskNy.reason === "worker_exited"
                  ? "worker_exited"
                  : "pending_decision";
        rootCauses.push({
          id: `rc-${taskId}-task-${nyCategory}`,
          status: "active",
          category: nyCategory,
          confidence: "high",
          evidence: dedupeEvidence([
            {
              kind: "needs_you",
              taskId,
              itemId: openTaskNy.itemId,
              mailId: openTaskNy.mailId,
              reasonCode: openTaskNy.reason,
              observedAt: openTaskNy.createdAt,
            },
          ]),
          directTaskIds: [taskId],
          transitiveTaskIds: getTransitiveTaskIds(),
          remediation: buildRemediation(nyCategory, {
            pendingKind:
              openTaskNy.reason === "policy_gate"
                ? "policy_gate"
                : "decision_question",
          }),
        });
      } else if (task.status === "failed") {
        const failedSeq = [...taskTrs]
          .reverse()
          .find((tr) => tr.type === "task" && tr.to === "failed")?.seq;
        rootCauses.push({
          id: `rc-${taskId}-task-insufficient_evidence`,
          status: "active",
          category: "insufficient_evidence",
          confidence: "low",
          evidence: dedupeEvidence(
            failedSeq !== undefined
              ? [
                  {
                    kind: "transition",
                    transitionSeq: failedSeq,
                    taskId,
                    observedAt: task.updatedAt,
                  },
                ]
              : [],
          ),
          directTaskIds: [taskId],
          transitiveTaskIds: getTransitiveTaskIds(),
          remediation: buildRemediation("insufficient_evidence"),
        });
      }
    }
  }

  // Add handoff edges from structured mailbox records
  for (const m of sortedMails) {
    if (m.type === "handoff") {
      const fromEndpoint = normalizeGraphEndpoint(m.from, m.dispatchId);
      const toEndpoint = normalizeGraphEndpoint(m.to);
      if (fromEndpoint && toEndpoint) {
        addEdge({
          kind: "handoff",
          fromId: fromEndpoint,
          toId: toEndpoint,
          seq: mailSeqById.get(m.mailId),
        });
      }
    }
  }

  // Tenant/Project daily token budget circuit breaker blocking genuinely runnable ready tasks
  if (options?.budgetCircuitOpen && !isRunTerminal) {
    const taskStatusById = new Map(
      sortedTasks.map((t) => [t.taskId, t.status] as const),
    );
    const readyTasks = sortedTasks.filter(
      (t) =>
        t.status === "ready" &&
        (t.dependsOn ?? []).every(
          (depId) => taskStatusById.get(depId) === "settled",
        ) &&
        !(needsYouByTask.get(t.taskId) ?? []).some(
          (ny) => ny.status === "open",
        ),
    );
    const alreadyCoveredByBudget = rootCauses.some(
      (rc) => rc.status === "active" && rc.category === "budget_exceeded",
    );
    if (readyTasks.length > 0 && !alreadyCoveredByBudget) {
      const readyTaskIds = readyTasks.map((t) => t.taskId);
      const transitiveTaskIds = computeDownstreamTransitiveTasks(
        readyTaskIds,
        sortedTasks,
        downstreamByTask,
      );
      const budgetEvidence = dedupeEvidence(
        readyTasks.map((t) => {
          const readySeq =
            taskReadySeq.get(t.taskId) ?? taskCreateSeq.get(t.taskId);
          return {
            kind: "resource_limit" as const,
            ...(readySeq !== undefined ? { transitionSeq: readySeq } : {}),
            taskId: t.taskId,
            reasonCode: "daily_budget_exceeded",
            observedAt: generatedAt,
          };
        }),
      );
      rootCauses.push({
        id: `rc-${snapshot.run.runId}-budget_exceeded`,
        status: "active",
        category: "budget_exceeded",
        confidence: "high",
        evidence: budgetEvidence,
        directTaskIds: readyTaskIds,
        transitiveTaskIds,
        remediation: buildRemediation("budget_exceeded"),
      });
    }
  }

  // Compute summary metrics
  const impactedByActiveCause = new Set<string>();
  let activeRootCauses = 0;
  let recoveredRootCauses = 0;
  for (const rc of rootCauses) {
    if (rc.status === "active") {
      activeRootCauses += 1;
      for (const id of rc.directTaskIds) impactedByActiveCause.add(id);
      for (const id of rc.transitiveTaskIds) impactedByActiveCause.add(id);
    } else {
      recoveredRootCauses += 1;
    }
  }

  let settledTasks = 0;
  let failedTasks = 0;
  let blockedTasks = 0;
  let activeTasks = 0;
  for (const t of sortedTasks) {
    if (t.status === "settled") {
      settledTasks += 1;
    } else if (t.status === "failed") {
      failedTasks += 1;
    } else if (
      t.status === "needs_you" ||
      impactedByActiveCause.has(t.taskId)
    ) {
      blockedTasks += 1;
    } else if (t.status === "dispatched" || t.status === "ready") {
      activeTasks += 1;
    }
  }

  const openNeedsYou = sortedNeedsYou.filter(
    (ny) => ny.status === "open",
  ).length;
  const lastTransitionSeq = Math.max(
    options?.lastTransitionSeq ?? 0,
    maxSeqFromTransitions,
  );

  const startedAt = snapshot.run.createdAt;
  let endedAt: number | undefined;
  let durationMs: number;

  if (isRunTerminal) {
    let maxPersistedTs = Math.max(snapshot.run.updatedAt, startedAt);
    for (const t of sortedTasks) {
      if (t.updatedAt > maxPersistedTs) maxPersistedTs = t.updatedAt;
    }
    for (const d of sortedDispatches) {
      if (d.updatedAt > maxPersistedTs) maxPersistedTs = d.updatedAt;
    }
    if (maxTransitionTs > maxPersistedTs) maxPersistedTs = maxTransitionTs;
    endedAt = maxPersistedTs;
    durationMs = Math.max(0, endedAt - startedAt);
  } else {
    durationMs = Math.max(
      0,
      Math.max(generatedAt, snapshot.run.updatedAt, startedAt) - startedAt,
    );
  }

  return {
    ok: true,
    runId: snapshot.run.runId,
    runStatus: snapshot.run.status,
    generatedAt,
    summary: {
      totalTasks: sortedTasks.length,
      settledTasks,
      failedTasks,
      blockedTasks,
      activeTasks,
      totalDispatches: sortedDispatches.length,
      reworkDispatches: reworkDispatchesCount,
      preemptedDispatches: preemptedDispatchesCount,
      openNeedsYou,
      activeRootCauses,
      recoveredRootCauses,
      lastTransitionSeq,
      startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      durationMs,
    },
    tasks: taskAnalyses,
    edges,
    rootCauses,
  };
}

function classifyFailedAttempt(params: {
  task: OrchestrationTask;
  rawDispatch: PersistedWorkerDispatch;
  projected: RunDispatchAnalysis;
  dispTrs: readonly RunTransition[];
  dispMails: readonly OrchestrationMail[];
  dispNy: readonly NeedsYouItem[];
  receiptOwnerDispatchId?: string;
  wasReviewRejected: boolean;
  terminalSeq?: number;
}): AttemptFailureClassification | undefined {
  const {
    task,
    rawDispatch,
    projected,
    dispTrs,
    dispMails,
    dispNy,
    receiptOwnerDispatchId,
    wasReviewRejected,
    terminalSeq,
  } = params;
  const taskId = task.taskId;
  const dispatchId = projected.dispatchId;
  const nodeId = projected.executor.nodeId;
  const leaseToken = projected.leaseToken;

  const signalCodes = new Set<string>(
    projected.logSummary.signals.map((s) => s.code),
  );
  const logSignalEvidence: RunEvidence[] = projected.logSummary.signals.map(
    (s) => ({
      kind: "log_signal",
      taskId,
      dispatchId,
      ...(nodeId ? { nodeId } : {}),
      ...(leaseToken !== undefined ? { leaseToken } : {}),
      signalCode: s.code,
      logSeq: s.lastSeq ?? s.seq,
      ...(projected.logSummary.lastChunkAt !== undefined
        ? { observedAt: projected.logSummary.lastChunkAt }
        : {}),
    }),
  );

  const trEvidences = dispTrs.flatMap((tr) => tr.evidence);
  const reason = sanitizeFailureReason(rawDispatch.harness?.failureReason);
  const preGateAbort = isPreGateAbortAttempt(rawDispatch, dispMails, dispNy);
  const exitCode =
    rawDispatch.harness?.exitCode ??
    trEvidences.find(
      (ev) =>
        ev.exitCode !== undefined &&
        (!preGateAbort || ev.kind !== "gate_result"),
    )?.exitCode;
  const escalationStopReason = dispMails.find(
    (m) => m.type === "escalation" && m.stopReason !== undefined,
  )?.stopReason;
  const mergeConflictNy = dispNy.find((ny) => ny.reason === "merge_conflict");
  const mergeConflictTrEv = trEvidences.find(
    (ev) => ev.kind === "merge_result" && ev.reasonCode === "merge_conflict",
  );

  // 1. Merge conflict (gate passed, auto-merge conflicted)
  if (
    !preGateAbort &&
    (mergeConflictNy ||
      mergeConflictTrEv ||
      reason === "merge_conflict" ||
      (receiptOwnerDispatchId === dispatchId && task.receipt?.merged === false))
  ) {
    const ev: RunEvidence[] = [
      {
        kind: "merge_result",
        ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
        taskId,
        dispatchId,
        ...(nodeId ? { nodeId } : {}),
        ...(projected.commitSha ? { commitSha: projected.commitSha } : {}),
        ...(mergeConflictTrEv?.conflictFileCount !== undefined
          ? { conflictFileCount: mergeConflictTrEv.conflictFileCount }
          : {}),
        reasonCode: "merge_conflict",
        observedAt: mergeConflictNy?.createdAt ?? projected.updatedAt,
      },
    ];
    if (mergeConflictNy) {
      ev.push({
        kind: "needs_you",
        taskId,
        dispatchId,
        itemId: mergeConflictNy.itemId,
        mailId: mergeConflictNy.mailId,
        reasonCode: "merge_conflict",
        observedAt: mergeConflictNy.createdAt,
      });
    }
    if (projected.gate.executed && projected.gate.passed === true) {
      ev.push({
        kind: "gate_result",
        taskId,
        dispatchId,
        gatePassed: true,
        ...(projected.commitSha ? { commitSha: projected.commitSha } : {}),
      });
    }
    const gitConflictSig = logSignalEvidence.filter(
      (e) => e.signalCode === "git_conflict",
    );
    ev.push(...gitConflictSig);
    return {
      category: "merge_conflict",
      confidence: "high",
      evidence: dedupeEvidence(ev),
      remediation: buildRemediation("merge_conflict"),
    };
  }

  // 2. QA Review rejected (`changes_requested`)
  if (wasReviewRejected || reason === "review_rejected") {
    const reviewedSha =
      sanitizeCommitSha(rawDispatch.harness?.reviewedCommitSha) ??
      projected.commitSha;
    const reviewNy = dispNy.find(
      (ny) => ny.reason === "rework_exhausted" || ny.reason === "policy_gate",
    );
    return {
      category: "review_rejected",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "review_verdict",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          verdict: "changes_requested",
          ...(reviewedSha ? { commitSha: reviewedSha } : {}),
          observedAt: projected.updatedAt,
        },
        ...(reviewNy
          ? [
              {
                kind: "needs_you" as const,
                taskId,
                dispatchId,
                itemId: reviewNy.itemId,
                mailId: reviewNy.mailId,
                reasonCode: reviewNy.reason,
                observedAt: reviewNy.createdAt,
              },
            ]
          : []),
      ]),
      remediation: buildRemediation("review_rejected"),
    };
  }

  // 3. Lease fencing conflict
  const leaseConflictEv = trEvidences.find(
    (ev) => ev.kind === "lease_fence" && ev.reasonCode === "lease_conflict",
  );
  if (reason === "lease_conflict" || leaseConflictEv) {
    return {
      category: "lease_conflict",
      confidence: "high",
      evidence: dedupeEvidence([
        leaseConflictEv ?? {
          kind: "lease_fence",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(leaseToken !== undefined ? { leaseToken } : {}),
          reasonCode: "lease_conflict",
          observedAt: projected.updatedAt,
        },
      ]),
      remediation: buildRemediation("lease_conflict"),
    };
  }

  // 4. Workstation preemption
  if (
    projected.status === "preempted" ||
    projected.preemptReason !== undefined ||
    reason === "preempted"
  ) {
    return {
      category: "preempted",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "preemption",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(leaseToken !== undefined ? { leaseToken } : {}),
          reasonCode: projected.preemptReason ?? "user_activity_detected",
          observedAt: projected.updatedAt,
        },
      ]),
      remediation: buildRemediation("preempted"),
    };
  }

  // 5. Node offline / liveness unverifiable (`lost`)
  const lostNy = dispNy.find((ny) => ny.reason === "liveness_unverifiable");
  if (
    projected.status === "lost" ||
    projected.liveness === "unverifiable" ||
    reason === "node_offline" ||
    reason === "lost" ||
    (!reason && escalationStopReason === "lost") ||
    lostNy
  ) {
    const ev: RunEvidence[] = [
      {
        kind: "heartbeat_timeout",
        ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
        taskId,
        dispatchId,
        ...(nodeId ? { nodeId } : {}),
        ...(leaseToken !== undefined ? { leaseToken } : {}),
        reasonCode: reason === "node_offline" ? "node_offline" : "lost",
        observedAt: projected.updatedAt,
      },
    ];
    if (lostNy) {
      ev.push({
        kind: "needs_you",
        taskId,
        dispatchId,
        itemId: lostNy.itemId,
        mailId: lostNy.mailId,
        reasonCode: "liveness_unverifiable",
        observedAt: lostNy.createdAt,
      });
    }
    return {
      category: "node_offline",
      confidence: "high",
      evidence: dedupeEvidence(ev),
      remediation: buildRemediation("node_offline"),
    };
  }

  // 6. Explicit structured dispatch failure reasons
  if (reason === "budget_exceeded") {
    return {
      category: "budget_exceeded",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "resource_limit",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          reasonCode: "budget_exceeded",
          observedAt: projected.updatedAt,
        },
      ]),
      remediation: buildRemediation("budget_exceeded"),
    };
  }

  if (reason === "memory_limit_exceeded") {
    return {
      category: "memory_limit_exceeded",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "resource_limit",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          reasonCode: "memory_limit_exceeded",
          observedAt: projected.updatedAt,
        },
        ...logSignalEvidence.filter((e) => e.signalCode === "oom_killed"),
      ]),
      remediation: buildRemediation("memory_limit_exceeded"),
    };
  }

  if (reason === "network_blocked") {
    return {
      category: "network_blocked",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "policy_violation",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          reasonCode: "network_blocked",
          observedAt: projected.updatedAt,
        },
        ...logSignalEvidence.filter((e) => e.signalCode === "network_denied"),
      ]),
      remediation: buildRemediation("network_blocked"),
    };
  }

  if (
    reason === "sandbox_blocked" ||
    reason === "policy_blocked" ||
    (!reason && escalationStopReason === "policy_blocked")
  ) {
    return {
      category: "policy_blocked",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "policy_violation",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          reasonCode: reason ?? "policy_blocked",
          observedAt: projected.updatedAt,
        },
        ...logSignalEvidence.filter(
          (e) =>
            e.signalCode === "command_blocked" ||
            e.signalCode === "permission_denied",
        ),
      ]),
      remediation: buildRemediation("policy_blocked"),
    };
  }

  if (reason === "worktree_error") {
    return {
      category: "worktree_error",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "exit_status",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          reasonCode: "worktree_error",
          observedAt: projected.updatedAt,
        },
      ]),
      remediation: buildRemediation("worktree_error"),
    };
  }

  if (reason === "timeout") {
    return {
      category: "timeout",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "exit_status",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          reasonCode: "timeout",
          observedAt: projected.updatedAt,
        },
        ...logSignalEvidence.filter((e) => e.signalCode === "timeout_warning"),
      ]),
      remediation: buildRemediation("timeout"),
    };
  }

  if (reason === "cancelled") {
    return {
      category: "cancelled",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "exit_status",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          reasonCode: "cancelled",
          observedAt: projected.updatedAt,
        },
      ]),
      remediation: buildRemediation("cancelled"),
    };
  }

  if (
    reason === "process_exited" ||
    reason === "internal_error" ||
    reason === "worker_exited" ||
    reason === "exited"
  ) {
    const exitedNy = dispNy.find(
      (ny) => ny.reason === "worker_exited" || ny.reason === "rework_exhausted",
    );
    return {
      category: "worker_exited",
      confidence: "high",
      evidence: dedupeEvidence([
        {
          kind: "exit_status",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(leaseToken !== undefined ? { leaseToken } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          reasonCode: reason,
          observedAt: projected.updatedAt,
        },
        ...(exitedNy
          ? [
              {
                kind: "needs_you" as const,
                taskId,
                dispatchId,
                itemId: exitedNy.itemId,
                mailId: exitedNy.mailId,
                reasonCode: exitedNy.reason,
                observedAt: exitedNy.createdAt,
              },
            ]
          : []),
        ...logSignalEvidence,
      ]),
      remediation: buildRemediation("worker_exited"),
    };
  }

  // 7. Verification gate failure
  const gateNy = dispNy.find(
    (ny) => ny.reason === "gate_failed" || ny.reason === "rework_exhausted",
  );
  if (
    !preGateAbort &&
    ((projected.gate.executed && projected.gate.passed === false) ||
      reason === "gate_failed" ||
      escalationStopReason === "gate_failed" ||
      gateNy)
  ) {
    const ev: RunEvidence[] = [
      {
        kind: "gate_result",
        ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
        taskId,
        dispatchId,
        ...(nodeId ? { nodeId } : {}),
        gatePassed: false,
        ...(projected.gate.exitCode !== undefined
          ? { exitCode: projected.gate.exitCode }
          : exitCode !== undefined
            ? { exitCode }
            : {}),
        ...(projected.commitSha ? { commitSha: projected.commitSha } : {}),
        reasonCode: "gate_failed",
        observedAt: projected.gate.verifiedAt ?? projected.updatedAt,
      },
      ...logSignalEvidence,
    ];
    if (gateNy) {
      ev.push({
        kind: "needs_you",
        taskId,
        dispatchId,
        itemId: gateNy.itemId,
        mailId: gateNy.mailId,
        reasonCode: gateNy.reason,
        observedAt: gateNy.createdAt,
      });
    }
    return {
      category: "gate_failed",
      confidence: "high",
      evidence: dedupeEvidence(ev),
      remediation: buildRemediation("gate_failed", { signalCodes }),
    };
  }

  // 8. Abnormal exit with medium-confidence whitelisted log signal refinement
  if (projected.status === "exited" || task.status === "failed") {
    if (!reason) {
      if (signalCodes.has("oom_killed")) {
        return {
          category: "memory_limit_exceeded",
          confidence: "medium",
          evidence: dedupeEvidence([
            ...(exitCode !== undefined
              ? [
                  {
                    kind: "exit_status" as const,
                    taskId,
                    dispatchId,
                    ...(nodeId ? { nodeId } : {}),
                    exitCode,
                    observedAt: projected.updatedAt,
                  },
                ]
              : []),
            ...logSignalEvidence.filter((e) => e.signalCode === "oom_killed"),
          ]),
          remediation: buildRemediation("memory_limit_exceeded"),
        };
      }
      if (signalCodes.has("network_denied")) {
        return {
          category: "network_blocked",
          confidence: "medium",
          evidence: dedupeEvidence([
            ...(exitCode !== undefined
              ? [
                  {
                    kind: "exit_status" as const,
                    taskId,
                    dispatchId,
                    ...(nodeId ? { nodeId } : {}),
                    exitCode,
                    observedAt: projected.updatedAt,
                  },
                ]
              : []),
            ...logSignalEvidence.filter(
              (e) => e.signalCode === "network_denied",
            ),
          ]),
          remediation: buildRemediation("network_blocked"),
        };
      }
      if (
        signalCodes.has("command_blocked") ||
        signalCodes.has("permission_denied")
      ) {
        return {
          category: "policy_blocked",
          confidence: "medium",
          evidence: dedupeEvidence([
            ...(exitCode !== undefined
              ? [
                  {
                    kind: "exit_status" as const,
                    taskId,
                    dispatchId,
                    ...(nodeId ? { nodeId } : {}),
                    exitCode,
                    observedAt: projected.updatedAt,
                  },
                ]
              : []),
            ...logSignalEvidence.filter(
              (e) =>
                e.signalCode === "command_blocked" ||
                e.signalCode === "permission_denied",
            ),
          ]),
          remediation: buildRemediation("policy_blocked"),
        };
      }
      if (signalCodes.has("timeout_warning")) {
        return {
          category: "timeout",
          confidence: "medium",
          evidence: dedupeEvidence([
            ...(exitCode !== undefined
              ? [
                  {
                    kind: "exit_status" as const,
                    taskId,
                    dispatchId,
                    ...(nodeId ? { nodeId } : {}),
                    exitCode,
                    observedAt: projected.updatedAt,
                  },
                ]
              : []),
            ...logSignalEvidence.filter(
              (e) => e.signalCode === "timeout_warning",
            ),
          ]),
          remediation: buildRemediation("timeout"),
        };
      }
    }

    const exitedNy = dispNy.find((ny) => ny.reason === "worker_exited");
    const hasExitEvidence =
      reason !== undefined ||
      (exitCode !== undefined && exitCode !== 0) ||
      escalationStopReason === "exited" ||
      exitedNy !== undefined;

    if (hasExitEvidence || logSignalEvidence.length > 0) {
      const ev: RunEvidence[] = [];
      if (hasExitEvidence) {
        ev.push({
          kind: "exit_status",
          ...(terminalSeq !== undefined ? { transitionSeq: terminalSeq } : {}),
          taskId,
          dispatchId,
          ...(nodeId ? { nodeId } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          reasonCode: reason ?? "exited",
          observedAt: projected.updatedAt,
        });
      }
      if (exitedNy) {
        ev.push({
          kind: "needs_you",
          taskId,
          dispatchId,
          itemId: exitedNy.itemId,
          mailId: exitedNy.mailId,
          reasonCode: "worker_exited",
          observedAt: exitedNy.createdAt,
        });
      }
      ev.push(...logSignalEvidence);
      return {
        category: "worker_exited",
        confidence: hasExitEvidence ? "high" : "medium",
        evidence: dedupeEvidence(ev),
        remediation: buildRemediation("worker_exited"),
      };
    }

    // 9. Failed/exited without any structured evidence (even if raw stderr bytes > 0!)
    return {
      category: "insufficient_evidence",
      confidence: "low",
      evidence: dedupeEvidence(
        terminalSeq !== undefined
          ? [
              {
                kind: "transition",
                transitionSeq: terminalSeq,
                taskId,
                dispatchId,
                ...(nodeId ? { nodeId } : {}),
                observedAt: projected.updatedAt,
              },
            ]
          : [],
      ),
      remediation: buildRemediation("insufficient_evidence"),
    };
  }

  return undefined;
}
