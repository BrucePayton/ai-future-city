import { once } from "node:events";
import { parseArgs } from "node:util";
import {
  STATE_GRAPH_MAX_LIMIT,
  STATE_GRAPH_MIN_LIMIT,
  isAgentDialectId,
  isLogSignalCode,
  isNodeHostType,
  isReviewVerdictValue,
  isRunEvidenceKind,
  isRunRootCauseCategory,
  isRunRootCauseConfidence,
  isRunTransitionType,
  isTaskReviewStatus,
  type OrchestrationRunStatus,
  type OrchestrationTaskStatus,
  type RunAnalysis,
  type RunDispatchAnalysis,
  type RunEvidence,
  type RunRootCause,
  type RunRootCauseCategory,
  type RunRootCauseConfidence,
  type RunStateGraph,
  type RunTransition,
  type RunTransitionType,
} from "@aifc/protocol";
import type { Gateway } from "./bot-home.js";
import { loadCredentials, nodeHome, type Credentials } from "./credentials.js";
import { renderRunReport } from "./run-report.js";

export const analyzeUsage = [
  "  aifc-node analyze run <runId> [--json | --html] [--server <http-url>] [--token <jwt>] [--home <dir>]",
  "  aifc-node analyze graph <runId> [--follow] [--after <n>] [--limit <n>] [--json] [--server <http-url>] [--token <jwt>] [--home <dir>]",
].join("\n");

const runStatusLabels: Record<OrchestrationRunStatus, string> = {
  active: "运行中",
  needs_you: "待人工介入",
  completed: "已完成",
  failed: "失败",
};

const taskStatusLabels: Record<OrchestrationTaskStatus, string> = {
  pending: "待就绪",
  ready: "可调度",
  dispatched: "执行中",
  needs_you: "待人工决策",
  settled: "已结项",
  failed: "失败",
};

const categoryLabels: Record<RunRootCauseCategory, string> = {
  gate_failed: "门禁校验失败",
  worker_exited: "执行进程异常退出",
  node_offline: "执行节点离线",
  preempted: "节点用户回归抢占",
  policy_blocked: "沙箱或安全策略阻断",
  budget_exceeded: "Token 预算超限",
  memory_limit_exceeded: "内存限额超限",
  network_blocked: "出站网络策略阻断",
  worktree_error: "Git 工作树异常",
  lease_conflict: "租约围栏冲突",
  timeout: "执行超时",
  cancelled: "派单已取消",
  review_rejected: "QA 评审退回返修",
  merge_conflict: "代码合并冲突",
  pending_decision: "等待人工审批或决策",
  insufficient_evidence: "证据不足待排查",
};

const confidenceLabels: Record<RunRootCauseConfidence, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

const transitionTypeLabels: Record<RunTransitionType, string> = {
  run: "运行",
  task: "任务",
  dispatch: "派单",
  review: "评审",
  lease: "租约",
  mail: "信箱",
  decision: "决策",
};

function parseHttpServer(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw Error("Expected http:// or https:// server");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
    throw Error("Expected http:// or https:// server");
  return parsed;
}

function cleanTerm(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g, "")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, "");
}

function parseAnalyzeArgs(args: string[]) {
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      normalized.push(...args.slice(i));
      break;
    }
    if (arg === "--after" || arg === "--limit") {
      const next = args[i + 1];
      if (next !== undefined && next !== "--") {
        normalized.push(`${arg}=${next}`);
        i++;
      } else {
        normalized.push(`${arg}=`);
      }
      continue;
    }
    normalized.push(arg);
  }
  try {
    return parseArgs({
      args: normalized,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        html: { type: "boolean" },
        follow: { type: "boolean" },
        after: { type: "string" },
        limit: { type: "string" },
        server: { type: "string" },
        token: { type: "string" },
        home: { type: "string" },
        "work-dir": { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch {
    throw Error("Invalid analyze arguments. See aifc-node analyze --help");
  }
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw Error(`Expected non-negative integer for --${flag}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0)
    throw Error(`Expected non-negative integer for --${flag}`);
  return value;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const optNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function lookupLabel<K extends string>(
  table: Record<K, string>,
  key: unknown,
  fallback: string,
): string {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key)
    ? table[key as K]
    : fallback;
}

function assertValidAnalysis(data: unknown): asserts data is RunAnalysis {
  const r = data as Partial<RunAnalysis> | null;
  if (
    !r ||
    typeof r !== "object" ||
    r.ok !== true ||
    typeof r.runId !== "string" ||
    !r.runId.trim() ||
    typeof r.runStatus !== "string" ||
    !r.summary ||
    typeof r.summary !== "object" ||
    !Array.isArray(r.tasks) ||
    !Array.isArray(r.rootCauses)
  ) {
    throw Error("Invalid RunAnalysis payload");
  }
}

function assertValidStateGraph(graph: unknown): asserts graph is RunStateGraph {
  const g = graph as Partial<RunStateGraph> | null;
  if (
    !g ||
    typeof g !== "object" ||
    g.ok !== true ||
    typeof g.runId !== "string" ||
    !g.runId.trim() ||
    typeof g.runStatus !== "string" ||
    !Array.isArray(g.transitions)
  ) {
    throw Error("Invalid RunStateGraph payload");
  }
}

function isUncleanedWorktreeDispatch(d: RunDispatchAnalysis): boolean {
  if (!d || typeof d !== "object") return false;
  const ended =
    d.status === "closed" ||
    d.status === "exited" ||
    d.status === "preempted" ||
    d.status === "lost";
  return ended && d.leaseStatus === "active" && d.failureReason === "worktree_error";
}

export function formatEvidence(ev: RunEvidence): string {
  const parts: string[] = [isRunEvidenceKind(ev.kind) ? ev.kind : "非白名单证据"];
  const transitionSeq = optNum(ev.transitionSeq);
  if (transitionSeq !== undefined) parts.push(`seq=#${transitionSeq}`);
  if (typeof ev.taskId === "string" && ev.taskId) parts.push(`task=${cleanTerm(ev.taskId)}`);
  if (typeof ev.dispatchId === "string" && ev.dispatchId)
    parts.push(`dispatch=${cleanTerm(ev.dispatchId)}`);
  if (typeof ev.nodeId === "string" && ev.nodeId) parts.push(`node=${cleanTerm(ev.nodeId)}`);
  if (typeof ev.mailId === "string" && ev.mailId) parts.push(`mail=${cleanTerm(ev.mailId)}`);
  if (typeof ev.itemId === "string" && ev.itemId) parts.push(`item=${cleanTerm(ev.itemId)}`);
  const leaseToken = optNum(ev.leaseToken);
  if (leaseToken !== undefined) parts.push(`lease=${leaseToken}`);
  if (ev.signalCode)
    parts.push(`signal=${isLogSignalCode(ev.signalCode) ? ev.signalCode : "非白名单信号"}`);
  const logSeq = optNum(ev.logSeq);
  if (logSeq !== undefined) parts.push(`logSeq=${logSeq}`);
  const exitCode = optNum(ev.exitCode);
  if (exitCode !== undefined) parts.push(`exit=${exitCode}`);
  if (typeof ev.gatePassed === "boolean") parts.push(`gate=${ev.gatePassed ? "pass" : "fail"}`);
  if (ev.verdict)
    parts.push(`verdict=${isReviewVerdictValue(ev.verdict) ? ev.verdict : "非白名单评审"}`);
  if (typeof ev.reasonCode === "string" && ev.reasonCode)
    parts.push(`reason=${cleanTerm(ev.reasonCode)}`);
  if (typeof ev.commitSha === "string" && ev.commitSha)
    parts.push(`sha=${cleanTerm(ev.commitSha).slice(0, 12)}`);
  if (typeof ev.expectedCommitSha === "string" && ev.expectedCommitSha)
    parts.push(`expectedSha=${cleanTerm(ev.expectedCommitSha).slice(0, 12)}`);
  const conflicts = optNum(ev.conflictFileCount);
  if (conflicts !== undefined) parts.push(`conflicts=${conflicts}`);
  return parts.join(":");
}

function formatRootCause(rc: RunRootCause): string[] {
  const tag = rc.status === "active" ? "活动" : "已恢复";
  const safeCat = isRunRootCauseCategory(rc.category) ? rc.category : cleanTerm(rc.category);
  const category = `${isRunRootCauseCategory(rc.category) ? categoryLabels[rc.category] : safeCat} (${safeCat})`;
  const confidence = isRunRootCauseConfidence(rc.confidence)
    ? confidenceLabels[rc.confidence]
    : cleanTerm(rc.confidence);
  const directIds = Array.isArray(rc.directTaskIds) ? rc.directTaskIds : [];
  const transitiveIds = Array.isArray(rc.transitiveTaskIds) ? rc.transitiveTaskIds : [];
  const evList = Array.isArray(rc.evidence) ? rc.evidence : [];
  const direct = directIds.length ? directIds.map(cleanTerm).join(", ") : "无";
  const transitive = transitiveIds.length ? transitiveIds.map(cleanTerm).join(", ") : "无";
  const evidence = evList.length ? evList.map(formatEvidence).join(", ") : "无";
  const recSeq = optNum(rc.recoveredAtSeq);
  const recovery =
    rc.status === "recovered"
      ? ` | 恢复派单: ${typeof rc.recoveredByDispatchId === "string" && rc.recoveredByDispatchId ? cleanTerm(rc.recoveredByDispatchId) : "无"} | 恢复序号: #${recSeq ?? "-"}`
      : "";
  return [
    `  - [${tag}] ${cleanTerm(rc.id)} | 故障归因: ${category} | 置信度: ${confidence}`,
    `    执行节点: ${typeof rc.nodeId === "string" && rc.nodeId ? cleanTerm(rc.nodeId) : "未记录"} | 关联派单: ${typeof rc.dispatchId === "string" && rc.dispatchId ? cleanTerm(rc.dispatchId) : "无"}${recovery}`,
    `    影响面: 直接受影响任务 [${direct}] | 传递受阻任务 [${transitive}]`,
    `    证据标识: ${evidence}`,
    `    处置建议: ${cleanTerm(rc.remediation)}`,
  ];
}

export function formatRunAnalysis(data: RunAnalysis): string {
  assertValidAnalysis(data);
  const s = data.summary;
  const nodeSet = new Set<string>();
  let totalMissingChunks = 0;
  let totalTruncatedChunks = 0;
  for (const task of data.tasks) {
    if (typeof task.executor?.nodeId === "string" && task.executor.nodeId) {
      const nid = cleanTerm(task.executor.nodeId);
      const host =
        typeof task.executor.hostType === "string" && task.executor.hostType
          ? isNodeHostType(task.executor.hostType)
            ? task.executor.hostType
            : cleanTerm(task.executor.hostType)
          : "";
      nodeSet.add(host ? `${nid}(${host})` : nid);
    }
    for (const d of Array.isArray(task.dispatches) ? task.dispatches : []) {
      if (typeof d.executor?.nodeId === "string" && d.executor.nodeId) {
        const nid = cleanTerm(d.executor.nodeId);
        const host =
          typeof d.executor.hostType === "string" && d.executor.hostType
            ? isNodeHostType(d.executor.hostType)
              ? d.executor.hostType
              : cleanTerm(d.executor.hostType)
            : "";
        nodeSet.add(host ? `${nid}(${host})` : nid);
      }
      const miss = num(d.logSummary?.missingChunks);
      const trunc = num(d.logSummary?.truncatedChunks);
      if (miss > 0) totalMissingChunks += miss;
      if (trunc > 0) totalTruncatedChunks += trunc;
    }
  }
  for (const rc of data.rootCauses) {
    const nid = typeof rc.nodeId === "string" && rc.nodeId ? cleanTerm(rc.nodeId) : "";
    if (nid && ![...nodeSet].some((n) => n === nid || n.startsWith(nid + "("))) nodeSet.add(nid);
  }

  const activeCauses = data.rootCauses.filter((rc) => rc.status === "active");
  const recoveredCauses = data.rootCauses.filter((rc) => rc.status === "recovered");
  const safeRunStatus = cleanTerm(data.runStatus);

  const lines: string[] = [
    `运行分析: ${cleanTerm(data.runId)}`,
    `运行状态: ${lookupLabel(runStatusLabels, data.runStatus, safeRunStatus)} (${safeRunStatus})`,
    `执行节点: ${nodeSet.size ? [...nodeSet].join(", ") : "未分配"}`,
    `任务概览: 共 ${num(s.totalTasks)} 项 | 已结项 ${num(s.settledTasks)} | 运行中 ${num(s.activeTasks)} | 阻塞 ${num(s.blockedTasks)} | 失败 ${num(s.failedTasks)} | 待人工决策 ${num(s.openNeedsYou)}`,
    `派单概览: 共 ${num(s.totalDispatches)} 次 | 返修 ${num(s.reworkDispatches)} | 抢占 ${num(s.preemptedDispatches)} | 最新状态序号 #${num(s.lastTransitionSeq)}`,
    `故障统计: 活动故障 ${activeCauses.length} 项 | 已恢复故障 ${recoveredCauses.length} 项`,
    ...(totalMissingChunks > 0 || totalTruncatedChunks > 0
      ? [
          `日志完整性: 证据不完整（缺失分片 ${totalMissingChunks}，截断分片 ${totalTruncatedChunks}）`,
        ]
      : []),
    `【活动故障】`,
    ...(activeCauses.length ? activeCauses.flatMap(formatRootCause) : ["  无活动故障"]),
    `【已恢复故障】`,
    ...(recoveredCauses.length ? recoveredCauses.flatMap(formatRootCause) : ["  无已恢复故障"]),
    `【任务与节点明细】`,
  ];

  if (!data.tasks.length) {
    lines.push("  无任务记录");
  } else {
    for (const t of data.tasks) {
      const dispatches = Array.isArray(t.dispatches) ? t.dispatches : [];
      const latestDispatch = dispatches[dispatches.length - 1];
      const rawNode =
        (typeof t.executor?.nodeId === "string" && t.executor.nodeId) ||
        (typeof latestDispatch?.executor?.nodeId === "string" && latestDispatch.executor.nodeId) ||
        undefined;
      const nodeId = rawNode ? cleanTerm(rawNode) : "未分配";
      const failover =
        t.executor?.routedViaFailover === true ||
        latestDispatch?.executor?.routedViaFailover === true
          ? "[故障转移]"
          : "";
      const gateExit = optNum(t.gate?.exitCode);
      const gate =
        t.gate?.executed === true
          ? ` | 门禁=${t.gate.passed === true ? "通过" : "未通过"}${gateExit !== undefined ? `(exit=${gateExit})` : ""}`
          : "";
      const latestLease = optNum(t.latestLeaseToken);
      const lease = latestLease !== undefined ? ` | 租约=#${latestLease}` : "";
      const review =
        typeof t.reviewStatus === "string" && t.reviewStatus
          ? ` | 评审=${isTaskReviewStatus(t.reviewStatus) ? t.reviewStatus : cleanTerm(t.reviewStatus)}`
          : "";
      const signals = dispatches.flatMap((d) =>
        (Array.isArray(d.logSummary?.signals) ? d.logSummary.signals : []).map(
          (sig) =>
            `${isLogSignalCode(sig.code) ? sig.code : "非白名单信号"}@seq=${num(sig.seq)}(x${num(sig.count)})`,
        ),
      );
      const signalSuffix = signals.length ? ` | 日志信号=${signals.join(",")}` : "";
      let taskMissing = 0;
      let taskTruncated = 0;
      let stdoutChunks = 0;
      let stderrChunks = 0;
      for (const d of dispatches) {
        stdoutChunks += Math.max(0, num(d.logSummary?.stdoutChunks));
        stderrChunks += Math.max(0, num(d.logSummary?.stderrChunks));
        const miss = num(d.logSummary?.missingChunks);
        const trunc = num(d.logSummary?.truncatedChunks);
        if (miss > 0) taskMissing += miss;
        if (trunc > 0) taskTruncated += trunc;
      }
      const gapParts: string[] = [];
      if (taskMissing > 0) gapParts.push(`缺失分片=${taskMissing}`);
      if (taskTruncated > 0) gapParts.push(`截断分片=${taskTruncated}`);
      const gapSuffix = gapParts.length
        ? ` | 日志统计=stdout:${stdoutChunks}/stderr:${stderrChunks} | 日志证据不完整(${gapParts.join(",")})`
        : "";
      const safeTaskStatus = cleanTerm(t.status);
      const dialect = isAgentDialectId(t.executor?.dialect)
        ? t.executor.dialect
        : cleanTerm(t.executor?.dialect);
      lines.push(
        `  - 任务 ${cleanTerm(t.taskId)}: 状态=${lookupLabel(taskStatusLabels, t.status, safeTaskStatus)}(${safeTaskStatus})${review} | 执行节点=${nodeId}${failover} | 方言=${dialect}${lease}${gate}${signalSuffix}${gapSuffix}`,
      );
      for (const d of dispatches) {
        if (!isUncleanedWorktreeDispatch(d)) continue;
        const dispId = cleanTerm(d.dispatchId) || "未知派单";
        const rawDispNode =
          (typeof d.executor?.nodeId === "string" && d.executor.nodeId.trim()
            ? d.executor.nodeId
            : undefined) ??
          (typeof t.executor?.nodeId === "string" && t.executor.nodeId.trim()
            ? t.executor.nodeId
            : undefined);
        const dispNode = rawDispNode ? cleanTerm(rawDispNode) : "未记录";
        const attempt = optNum(d.attempt);
        const leaseToken = optNum(d.leaseToken);
        const meta: string[] = [];
        if (attempt !== undefined) meta.push(`第 ${attempt} 次尝试`);
        meta.push(leaseToken !== undefined ? `租约 #${leaseToken}` : "活动租约");
        lines.push(
          `    清理提示: 派单 ${dispId}（${meta.join("，")}）在节点 ${dispNode} 上有未清理工作树，建议检查未提交内容后再重试清理`,
        );
      }
    }
  }

  return lines.join("\n");
}

function formatTransitionLine(tr: RunTransition): string {
  const safeType = isRunTransitionType(tr.type) ? tr.type : cleanTerm(tr.type);
  const entity = isRunTransitionType(tr.type) ? transitionTypeLabels[tr.type] : safeType;
  const scope: string[] = [];
  if (typeof tr.taskId === "string" && tr.taskId) scope.push(`任务=${cleanTerm(tr.taskId)}`);
  if (typeof tr.dispatchId === "string" && tr.dispatchId)
    scope.push(`派单=${cleanTerm(tr.dispatchId)}`);
  if (typeof tr.nodeId === "string" && tr.nodeId) {
    const host =
      typeof tr.hostType === "string" && tr.hostType
        ? isNodeHostType(tr.hostType)
          ? tr.hostType
          : cleanTerm(tr.hostType)
        : "";
    scope.push(`执行节点=${cleanTerm(tr.nodeId)}${host ? `(${host})` : ""}`);
  }
  const leaseToken = optNum(tr.leaseToken);
  if (leaseToken !== undefined) scope.push(`租约=#${leaseToken}`);
  const causedBySeq = optNum(tr.causedBySeq);
  if (causedBySeq !== undefined) scope.push(`起因=#${causedBySeq}`);
  const evList = Array.isArray(tr.evidence) ? tr.evidence : [];
  const evidence = evList.length
    ? ` | 证据标识=${evList.map(formatEvidence).join(", ")}`
    : "";
  const scopeText = scope.length ? ` | ${scope.join(" ")}` : "";
  return `  - #${num(tr.seq)} [${entity}/${safeType}] ${tr.from != null ? cleanTerm(tr.from) : "∅"} -> ${cleanTerm(tr.to)} | 触发=${cleanTerm(tr.trigger)}${scopeText}${evidence}`;
}

export function formatRunStateGraph(graph: RunStateGraph): string {
  assertValidStateGraph(graph);
  const nodes = new Set<string>();
  for (const tr of graph.transitions) {
    if (typeof tr.nodeId === "string" && tr.nodeId) {
      const nid = cleanTerm(tr.nodeId);
      const host =
        typeof tr.hostType === "string" && tr.hostType
          ? isNodeHostType(tr.hostType)
            ? tr.hostType
            : cleanTerm(tr.hostType)
          : "";
      nodes.add(host ? `${nid}(${host})` : nid);
    }
  }
  const safeStatus = cleanTerm(graph.runStatus);
  const lines: string[] = [
    `状态演进图: ${cleanTerm(graph.runId)}`,
    `运行状态: ${lookupLabel(runStatusLabels, graph.runStatus, safeStatus)} (${safeStatus})`,
    `执行节点: ${nodes.size ? [...nodes].join(", ") : "未记录"}`,
    `分页游标: after=${num(graph.after)} | limit=${num(graph.limit)} | nextSeq=${num(graph.nextSeq)} | 还有更多=${graph.hasMore === true ? "是" : "否"} | 本页 ${graph.transitions.length} 条`,
    `【状态跃迁序列】`,
  ];
  if (!graph.transitions.length) {
    lines.push("  暂无状态跃迁记录");
  } else {
    for (const tr of graph.transitions) {
      lines.push(formatTransitionLine(tr));
    }
  }
  return lines.join("\n");
}

function isKnownRunStatus(s: unknown): s is OrchestrationRunStatus {
  return typeof s === "string" && Object.prototype.hasOwnProperty.call(runStatusLabels, s);
}

function assertValidFollowPage(graph: unknown, runId: string, cursor: number): RunStateGraph {
  assertValidStateGraph(graph);
  if (
    graph.runId !== runId ||
    !isKnownRunStatus(graph.runStatus) ||
    typeof graph.hasMore !== "boolean" ||
    graph.after !== cursor ||
    !Number.isSafeInteger(graph.nextSeq)
  ) {
    throw Error("Invalid RunStateGraph payload");
  }
  if (graph.transitions.length === 0) {
    if (graph.hasMore || graph.nextSeq !== cursor) throw Error("Invalid RunStateGraph payload");
    return graph;
  }
  let prev = cursor;
  for (const tr of graph.transitions) {
    if (!tr || typeof tr !== "object" || !Number.isSafeInteger(tr.seq) || tr.seq <= prev) {
      throw Error("Invalid RunStateGraph payload");
    }
    prev = tr.seq;
  }
  if (graph.nextSeq !== prev) throw Error("Invalid RunStateGraph payload");
  return graph;
}

async function writeLine(line: string): Promise<void> {
  if (!process.stdout.write(`${line}\n`)) {
    await once(process.stdout, "drain");
  }
}

async function followStateGraph(
  api: Gateway,
  runId: string,
  encodedRunId: string,
  initialAfter: number,
  limit: number | undefined,
  json: boolean,
): Promise<void> {
  let cursor = initialAfter;
  let lastStatus: OrchestrationRunStatus | undefined;
  let printedHeader = false;

  for (;;) {
    const query = new URLSearchParams({ after: String(cursor) });
    if (limit !== undefined) query.set("limit", String(limit));
    const page = assertValidFollowPage(
      await api<RunStateGraph>(`/api/orchestration/runs/${encodedRunId}/state-graph?${query.toString()}`),
      runId,
      cursor,
    );

    if (!json) {
      if (!printedHeader) {
        await writeLine(`实时状态演进图: ${cleanTerm(page.runId)}`);
        printedHeader = true;
      }
      if (page.runStatus !== lastStatus) {
        const safeStatus = cleanTerm(page.runStatus);
        await writeLine(`运行状态: ${runStatusLabels[page.runStatus]} (${safeStatus})`);
        lastStatus = page.runStatus;
      }
    }

    for (const tr of page.transitions) {
      await writeLine(json ? JSON.stringify(tr) : formatTransitionLine(tr));
    }
    cursor = page.nextSeq;

    if (page.hasMore) continue;
    if (page.runStatus === "completed" || page.runStatus === "failed") {
      if (!json) {
        await writeLine(`运行已结束，可复盘: aifc-node analyze run ${cleanTerm(page.runId)} --html`);
      }
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  }
}

export async function runAnalyze(
  args: string[],
  gateway: (url: string, token?: string, tenantId?: string) => Gateway,
) {
  if (args.includes("--help") || args.includes("-h")) return console.log(analyzeUsage);
  const {
    values: v,
    positionals: [sub, rawRunId, ...extra],
  } = parseAnalyzeArgs(args);
  if (v.help) return console.log(analyzeUsage);
  if ((sub !== "run" && sub !== "graph") || extra.length > 0) throw Error(analyzeUsage);
  const runId = rawRunId?.trim();
  if (!runId || runId === "." || runId === ".." || /\s/.test(runId))
    throw Error("Missing or invalid <runId>");

  if (v.html && v.json) throw Error("--html and --json cannot be used together");

  let after: number | undefined;
  let limit: number | undefined;
  if (sub === "run") {
    if (v.follow) throw Error("--follow is only supported for analyze graph");
    if (v.after !== undefined || v.limit !== undefined)
      throw Error("--after and --limit are only supported for analyze graph");
  } else {
    if (v.html) throw Error("--html is only supported for analyze run");
    if (v.after !== undefined) after = parseNonNegativeInt(v.after, "after");
    if (v.limit !== undefined) {
      limit = parseNonNegativeInt(v.limit, "limit");
      if (limit < STATE_GRAPH_MIN_LIMIT || limit > STATE_GRAPH_MAX_LIMIT)
        throw Error(
          `Expected integer ${STATE_GRAPH_MIN_LIMIT}..${STATE_GRAPH_MAX_LIMIT} for --limit`,
        );
    }
  }

  const home = nodeHome(v.home ?? v["work-dir"]);
  const envServer = process.env.AIFC_GATEWAY_HTTP_URL;
  let saved: Credentials | undefined;
  if (v.server || envServer) {
    try {
      saved = loadCredentials(home);
    } catch {
      saved = undefined;
    }
  } else {
    saved = loadCredentials(home);
  }

  const configuredUrl = envServer ?? saved?.gatewayHttpUrl;
  const targetUrl = parseHttpServer(v.server ?? configuredUrl ?? "http://localhost:3001");
  const crossOriginOverride =
    Boolean(v.server && configuredUrl) &&
    targetUrl.origin !== parseHttpServer(configuredUrl!).origin;
  if (crossOriginOverride && !v.token) throw Error("Specify --token for another server");

  const token = v.token ?? (crossOriginOverride ? undefined : process.env.AIFC_AUTH_TOKEN);
  if (token !== undefined && !token.trim()) throw Error("Invalid --token");
  if (saved?.nodeToken && token === saved.nodeToken)
    throw Error("Node token cannot be used as Bearer JWT");

  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(targetUrl.hostname);
  if (!token && !isLoopback)
    throw Error("Supply --token or AIFC_AUTH_TOKEN for a remote gateway");

  const tenantId =
    saved && (!v.server || targetUrl.origin === parseHttpServer(saved.gatewayHttpUrl).origin)
      ? saved.tenantId
      : undefined;
  const api = gateway(targetUrl.href, token, tenantId);
  const encodedRunId = encodeURIComponent(runId);

  if (sub === "run") {
    const analysis = await api<RunAnalysis>(`/api/orchestration/runs/${encodedRunId}/analysis`);
    console.log(
      v.html
        ? renderRunReport(analysis)
        : v.json
          ? JSON.stringify(analysis, null, 2)
          : formatRunAnalysis(analysis),
    );
    return;
  }

  if (v.follow) {
    await followStateGraph(api, runId, encodedRunId, after ?? 0, limit, Boolean(v.json));
    return;
  }

  const query = new URLSearchParams();
  if (after !== undefined) query.set("after", String(after));
  if (limit !== undefined) query.set("limit", String(limit));
  const qs = query.size ? `?${query.toString()}` : "";
  const graph = await api<RunStateGraph>(
    `/api/orchestration/runs/${encodedRunId}/state-graph${qs}`,
  );
  console.log(v.json ? JSON.stringify(graph, null, 2) : formatRunStateGraph(graph));
}
