import {
  isLogSignalCode,
  type OrchestrationRunStatus,
  type OrchestrationTaskStatus,
  type RunAnalysis,
  type RunDispatchAnalysis,
  type RunEvidence,
  type RunExecutorInfo,
  type RunRootCause,
  type RunRootCauseCategory,
  type RunRootCauseConfidence,
  type RunTaskAnalysis,
  type WorkerDispatchStatus,
  type WorkerLivenessState,
  type WorktreeLeaseStatus,
} from "@aifc/protocol";

type Tone = "blue" | "ok" | "err" | "muted";
type StatusMeta = { label: string; icon: string; tone: Tone };
type TaskRole = "fault" | "impacted" | "recovered" | "upstream" | "downstream" | "independent";
type DagEdge = { from: number; to: number; kind: "depends_on" | "delegated" };

const runMeta: Record<OrchestrationRunStatus, StatusMeta> = {
  active: { label: "运行中", icon: "●", tone: "blue" },
  needs_you: { label: "待人工介入", icon: "!", tone: "err" },
  completed: { label: "已完成", icon: "✓", tone: "ok" },
  failed: { label: "失败", icon: "✕", tone: "err" },
};

const taskMeta: Record<OrchestrationTaskStatus, StatusMeta> = {
  pending: { label: "未开始", icon: "◌", tone: "muted" },
  ready: { label: "待派单", icon: "◎", tone: "blue" },
  dispatched: { label: "执行中", icon: "●", tone: "blue" },
  needs_you: { label: "待决策", icon: "!", tone: "err" },
  settled: { label: "已结项", icon: "✓", tone: "ok" },
  failed: { label: "失败", icon: "✕", tone: "err" },
};

const dspLabels: Record<WorkerDispatchStatus, string> = {
  working: "执行中",
  waiting_reply: "等待回复",
  closed: "已关闭",
  exited: "异常退出",
  lost: "失联",
  preempted: "已让出",
};

const liveLabels: Record<WorkerLivenessState, string> = {
  verified_alive: "存活已确认",
  confirmed_exited: "退出已确认",
  unverifiable: "状态不可核验",
};

const leaseLabels: Record<WorktreeLeaseStatus, string> = {
  active: "活动租约",
  merged_cleaned: "已合入并清理",
  cleaned_unmerged: "未合入已清理",
  abandoned_cleaned: "已放弃并清理",
};

const catLabels: Record<RunRootCauseCategory, string> = {
  gate_failed: "门禁未通过",
  worker_exited: "执行进程异常退出",
  node_offline: "执行节点离线",
  preempted: "节点因用户活动让出",
  policy_blocked: "安全策略阻断",
  budget_exceeded: "Token 预算超限",
  memory_limit_exceeded: "内存限额超限",
  network_blocked: "出站网络受阻",
  worktree_error: "工作树异常",
  lease_conflict: "租约围栏冲突",
  timeout: "执行超时",
  cancelled: "派单已取消",
  review_rejected: "评审退回返修",
  merge_conflict: "代码合并冲突",
  pending_decision: "等待人工决策",
  insufficient_evidence: "证据不足",
};

const confLabels: Record<RunRootCauseConfidence, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

const roleTag: Record<TaskRole, string> = {
  fault: "故障源",
  impacted: "受阻下游",
  recovered: "已恢复",
  upstream: "上游任务",
  downstream: "下游任务",
  independent: "独立支线",
};

const hasOwn = Object.prototype.hasOwnProperty;

function lookup<K extends string, V>(map: Record<K, V>, key: unknown): V | undefined {
  return typeof key === "string" && hasOwn.call(map, key) ? map[key as K] : undefined;
}

function esc(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const optNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const num = (v: unknown): number => optNum(v) ?? 0;

function fmtTime(ms: unknown): string {
  const n = optNum(ms);
  return n !== undefined && n > 0
    ? new Date(n).toISOString().replace("T", " ").slice(0, 19) + " UTC"
    : "-";
}

function fmtDur(ms: unknown): string {
  const n = Math.max(0, Math.round(num(ms)));
  const s = Math.floor(n / 1000);
  const m = Math.floor(s / 60);
  if (n < 1000) return `${n}ms`;
  if (s < 60) return `${s}s`;
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function assertValidReport(report: unknown): asserts report is RunAnalysis {
  const r = report as Partial<RunAnalysis> | null;
  if (
    !r ||
    typeof r !== "object" ||
    r.ok !== true ||
    typeof r.runId !== "string" ||
    !r.runId.trim() ||
    typeof r.runStatus !== "string" ||
    typeof r.generatedAt !== "number" ||
    !Number.isFinite(r.generatedAt) ||
    !r.summary ||
    typeof r.summary !== "object" ||
    !Array.isArray(r.tasks) ||
    !Array.isArray(r.edges) ||
    !Array.isArray(r.rootCauses)
  ) {
    throw Error("Invalid RunAnalysis payload");
  }
}

function isCleanupPending(d: RunDispatchAnalysis): boolean {
  return d.leaseStatus === "active" && d.failureReason === "worktree_error";
}

function fmtIdentity(
  ex?: Partial<RunExecutorInfo> | null,
  fallback?: Partial<RunExecutorInfo> | null,
): string {
  const who =
    str(ex?.botAddress) ||
    str(ex?.botId) ||
    str(ex?.assistantId) ||
    str(fallback?.botAddress) ||
    str(fallback?.botId) ||
    str(fallback?.assistantId);
  const dialect = str(ex?.dialect) || str(fallback?.dialect);
  if (who && dialect && who !== dialect) return `${who} (${dialect})`;
  return who || dialect || "未指定身份";
}

function hostRelay(t: RunTaskAnalysis): string {
  const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
  const chain: string[] = [];
  for (const d of dsps) {
    const nid = str(d.executor?.nodeId);
    const h = nid ? `${nid}${str(d.executor?.hostType) ? `(${str(d.executor?.hostType)})` : ""}` : "";
    if (h && chain[chain.length - 1] !== h) chain.push(h);
  }
  const taskNode = str(t.executor?.nodeId);
  if (!chain.length && taskNode) {
    const ht = str(t.executor?.hostType);
    chain.push(`${taskNode}${ht ? `(${ht})` : ""}`);
  }
  const failover =
    Boolean(t.executor?.routedViaFailover) || dsps.some((d) => Boolean(d.executor?.routedViaFailover));
  const base = chain.length ? chain.join(" → ") : dsps.length ? "未记录宿主" : "未分配宿主";
  return base + (failover ? " [故障转移]" : "");
}

function latestLeaseOf(t: RunTaskAnalysis): number | undefined {
  const direct = optNum(t.latestLeaseToken);
  if (direct !== undefined) return direct;
  const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
  for (let i = dsps.length - 1; i >= 0; i--) {
    const tok = optNum(dsps[i]?.leaseToken);
    if (tok !== undefined) return tok;
  }
  return undefined;
}

function taskDispatchBrief(t: RunTaskAnalysis, includeZeroDepth = false): string {
  const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
  const depth = Math.max(0, num(t.nestedDepth));
  if (!dsps.length) {
    return depth > 0 || includeZeroDepth ? `未派单 · 委派层级 ${depth}` : "未派单";
  }
  const parts: string[] = [];
  const lease = latestLeaseOf(t);
  if (lease !== undefined) parts.push(`派单代次 #${lease}`);
  parts.push(`执行 ${dsps.length} 次`);
  if (num(t.reworkCount) > 0) parts.push(`返修 ${num(t.reworkCount)}`);
  if (depth > 0 || includeZeroDepth) parts.push(`委派层级 ${depth}`);
  return parts.join(" · ");
}

function collectDagEdges(
  tasks: RunTaskAnalysis[],
  edges: RunAnalysis["edges"],
  idxByTask: Map<string, number>,
): DagEdge[] {
  const edgeMap = new Map<string, DagEdge>();
  const addEdge = (from: number | undefined, to: number | undefined, kind: DagEdge["kind"]) => {
    if (from === undefined || to === undefined || from === to) return;
    const key = `${from}->${to}`;
    if (!edgeMap.has(key)) edgeMap.set(key, { from, to, kind });
  };

  tasks.forEach((t, i) => {
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    for (const dep of deps) {
      addEdge(idxByTask.get(dep), i, "depends_on");
    }
    const parentId = str(t.parentTaskId);
    if (parentId) {
      addEdge(idxByTask.get(parentId), i, "delegated");
    }
  });

  for (const e of edges) {
    if (!e || typeof e !== "object") continue;
    if (e.kind === "depends_on") {
      const child = idxByTask.get(e.fromId);
      const prereq = idxByTask.get(e.toId);
      const authDeps = child !== undefined ? tasks[child]?.dependsOn : undefined;
      if (child !== undefined && !(Array.isArray(authDeps) && authDeps.length > 0)) {
        addEdge(prereq, child, "depends_on");
      }
    } else if (e.kind === "delegated") {
      const parent = idxByTask.get(e.fromId);
      const child = idxByTask.get(e.toId);
      if (child !== undefined && !str(tasks[child]?.parentTaskId)) {
        addEdge(parent, child, "delegated");
      }
    }
  }

  return [...edgeMap.values()];
}

function computeRoles(
  tasks: RunTaskAnalysis[],
  dagEdges: DagEdge[],
  actDirect: Set<string>,
  actTrans: Set<string>,
  recDirect: Set<string>,
): TaskRole[] {
  const n = tasks.length;
  const isFault = new Uint8Array(n);
  const isImpacted = new Uint8Array(n);
  const hasChild = new Uint8Array(n);
  const hasParent = new Uint8Array(n);

  tasks.forEach((t, i) => {
    if (actDirect.has(t.taskId) || t.status === "failed") {
      isFault[i] = 1;
    } else if (actTrans.has(t.taskId)) {
      isImpacted[i] = 1;
    }
  });

  for (const e of dagEdges) {
    hasChild[e.from] = 1;
    hasParent[e.to] = 1;
  }

  for (let step = 0; step < n; step++) {
    let changed = false;
    for (const e of dagEdges) {
      if (
        (isFault[e.from] || isImpacted[e.from]) &&
        !isFault[e.to] &&
        !isImpacted[e.to] &&
        tasks[e.to]?.status !== "settled"
      ) {
        isImpacted[e.to] = 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const touchesFault = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (isFault[i] || isImpacted[i]) touchesFault[i] = 1;
  }
  for (let step = 0; step < n; step++) {
    let changed = false;
    for (const e of dagEdges) {
      if (touchesFault[e.to] && !touchesFault[e.from]) {
        touchesFault[e.from] = 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  return tasks.map((t, i): TaskRole => {
    if (isFault[i]) return "fault";
    if (isImpacted[i]) return "impacted";
    if (recDirect.has(t.taskId)) return "recovered";
    if (touchesFault[i] || hasChild[i]) return "upstream";
    if (hasParent[i]) return "downstream";
    return "independent";
  });
}

function renderEvidenceItem(ev: RunEvidence, idx: number, anchorId: string): string {
  const parts: string[] = [`<span class="mono">#E${idx}</span>`, `<span>类型 ${esc(ev.kind)}</span>`];
  if (optNum(ev.transitionSeq) !== undefined) {
    parts.push(`<span>序号 <b class="mono">#${num(ev.transitionSeq)}</b></span>`);
  }
  if (str(ev.taskId)) parts.push(`<span>任务 <code class="mono">${esc(ev.taskId)}</code></span>`);
  if (str(ev.dispatchId)) parts.push(`<span>派单 <code class="mono">${esc(ev.dispatchId)}</code></span>`);
  if (str(ev.nodeId)) parts.push(`<span>宿主 <code class="mono">${esc(ev.nodeId)}</code></span>`);
  if (optNum(ev.leaseToken) !== undefined) {
    parts.push(`<span>派单代次 <code class="mono">#${num(ev.leaseToken)}</code></span>`);
  }
  if (ev.signalCode !== undefined) {
    const sig = isLogSignalCode(ev.signalCode) ? ev.signalCode : "非白名单信号";
    const seqSuffix = optNum(ev.logSeq) !== undefined ? `@#${num(ev.logSeq)}` : "";
    parts.push(`<span class="chip chip-err">信号 ${esc(sig)}${seqSuffix}</span>`);
  }
  if (typeof ev.gatePassed === "boolean") {
    parts.push(`<span>门禁${ev.gatePassed ? "通过" : "未通过"}</span>`);
  }
  if (optNum(ev.exitCode) !== undefined) {
    parts.push(`<span>退出码 <code class="mono">${num(ev.exitCode)}</code></span>`);
  }
  if (str(ev.verdict)) parts.push(`<span>评审 ${esc(ev.verdict)}</span>`);
  if (str(ev.reasonCode)) {
    parts.push(`<span>原因码 <code class="mono">${esc(ev.reasonCode)}</code></span>`);
  }
  if (str(ev.commitSha)) {
    parts.push(`<span>提交 <code class="mono">${esc(str(ev.commitSha).slice(0, 12))}</code></span>`);
  }
  if (str(ev.expectedCommitSha)) {
    parts.push(
      `<span>期望提交 <code class="mono">${esc(str(ev.expectedCommitSha).slice(0, 12))}</code></span>`,
    );
  }
  if (optNum(ev.conflictFileCount) !== undefined) {
    parts.push(`<span>冲突文件 ${num(ev.conflictFileCount)}</span>`);
  }
  return `<li id="${anchorId}" class="ev-item">${parts.join(" · ")}</li>`;
}

function buildRoadmap(
  tasks: RunTaskAnalysis[],
  dagEdges: DagEdge[],
  roles: TaskRole[],
  rcByTask: Map<number, number>,
): string {
  const n = tasks.length;
  if (!n) return `<p class="empty">当前尚未创建任务节点。</p>`;

  const adj: number[][] = Array.from({ length: n }, () => []);
  const parents: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Int32Array(n);
  for (const e of dagEdges) {
    adj[e.from]!.push(e.to);
    parents[e.to]!.push(e.from);
    indeg[e.to]!++;
  }

  const layer = new Int32Array(n);
  const placed = new Uint8Array(n);
  let placedCount = 0;
  let hadCycle = false;
  while (placedCount < n) {
    const ready: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!placed[i] && indeg[i] === 0) ready.push(i);
    }
    if (!ready.length) {
      hadCycle = true;
      let pick = -1;
      for (let i = 0; i < n; i++) {
        if (!placed[i] && (pick < 0 || adj[i]!.length > adj[pick]!.length)) {
          pick = i;
        }
      }
      ready.push(pick);
    }
    for (const u of ready) {
      placed[u] = 1;
      placedCount++;
      for (const v of adj[u]!) {
        if (!placed[v]) {
          if (layer[u]! + 1 > layer[v]!) layer[v] = layer[u]! + 1;
          if (indeg[v]! > 0) indeg[v]!--;
        }
      }
    }
  }

  const maxLayer = Math.max(0, ...layer);
  const cols: number[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (let i = 0; i < n; i++) cols[layer[i]!]!.push(i);

  const rowOf = new Int32Array(n);
  const rank: Record<TaskRole, number> = {
    fault: 0,
    impacted: 1,
    upstream: 2,
    downstream: 3,
    recovered: 4,
    independent: 5,
  };

  for (let c = 0; c <= maxLayer; c++) {
    const col = cols[c]!;
    col.sort((a, b) => {
      const pa = parents[a]!.filter((p) => layer[p]! < c);
      const pb = parents[b]!.filter((p) => layer[p]! < c);
      const aa = pa.length
        ? pa.reduce((sum, p) => sum + rowOf[p]!, 0) / pa.length
        : rank[roles[a]!] + 10;
      const ab = pb.length
        ? pb.reduce((sum, p) => sum + rowOf[p]!, 0) / pb.length
        : rank[roles[b]!] + 10;
      return aa - ab || rank[roles[a]!] - rank[roles[b]!] || a - b;
    });
    col.forEach((idx, r) => {
      rowOf[idx] = r;
    });
  }

  if (n > 48 || maxLayer >= 14) {
    const groups = cols.map((col, c) => {
      const lis = col.map((i) => {
        const t = tasks[i]!;
        const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
        const lastDsp = dsps[dsps.length - 1];
        const st = lookup(taskMeta, t.status) ?? { label: esc(t.status), icon: "•", tone: "muted" };
        const down = adj[i]!
          .map((v) => `<a href="#task-${v}" class="mono">${esc(tasks[v]!.taskId)}</a>`)
          .join("、");
        const rc = rcByTask.get(i);
        const who = fmtIdentity(t.executor, lastDsp?.executor);
        return [
          `<li>`,
          `<a href="#task-${i}"><b class="mono">${esc(t.taskId)}</b></a>`,
          ` [${roleTag[roles[i]!]} · ${st.icon} ${st.label}]`,
          ` ${esc(taskDispatchBrief(t, true))}`,
          ` · 身份 <span class="mono">${esc(who)}</span>`,
          ` · 宿主 <span class="mono">${esc(hostRelay(t))}</span>`,
          down ? ` · 下游 ${down}` : "",
          rc !== undefined ? ` · <a href="#rc-${rc}">证据</a>` : "",
          `</li>`,
        ].join("");
      });
      return `<div class="fb-layer"><h3>拓扑第 ${c + 1} 层</h3><ul>${lis.join("")}</ul></div>`;
    });
    const cycNote = hadCycle ? " · 检测到循环依赖边，已按拓扑顺序截断" : "";
    return [
      `<div class="roadmap-fallback">`,
      `<p class="note">大图拓扑列表回退模式（共 ${n} 项任务，${maxLayer + 1} 层）${cycNote}</p>`,
      groups.join(""),
      `</div>`,
    ].join("");
  }

  const W = 208;
  const GX = 44;
  const H = 108;
  const GY = 14;
  const P = 14;
  const maxR = Math.max(1, ...cols.map((c) => c.length));
  const stageW = P * 2 + (maxLayer + 1) * W + maxLayer * GX;
  const stageH = P * 2 + maxR * H + (maxR - 1) * GY;
  const xOf = (i: number) => P + layer[i]! * (W + GX);
  const yOf = (i: number) => P + rowOf[i]! * (H + GY);

  const paths = dagEdges.map((e) => {
    if (layer[e.to]! <= layer[e.from]!) {
      const x1 = xOf(e.from) + W / 2;
      const y1 = yOf(e.from);
      const x2 = xOf(e.to) + W / 2;
      const y2 = yOf(e.to);
      const cy = Math.max(4, Math.min(y1, y2) - 12);
      return `<path class="edge-line edge-cycle" d="M ${x1} ${y1} Q ${Math.round((x1 + x2) / 2)} ${cy} ${x2} ${y2}" marker-end="url(#arrow-cyc)" />`;
    }
    const fromRole = roles[e.from]!;
    const toRole = roles[e.to]!;
    const imp =
      (fromRole === "fault" || fromRole === "impacted") &&
      (toRole === "fault" || toRole === "impacted");
    const x1 = xOf(e.from) + W;
    const y1 = yOf(e.from) + H / 2;
    const x2 = xOf(e.to);
    const y2 = yOf(e.to) + H / 2;
    const cls = imp ? "edge-line edge-impact" : "edge-line edge-normal";
    const mk = imp ? "url(#arrow-err)" : "url(#arrow-ok)";
    if (layer[e.to]! > layer[e.from]! + 1 && y1 === y2) {
      const cy = Math.max(6, Math.round(y1 - H * 0.54));
      return `<path class="${cls}" d="M ${x1} ${y1} Q ${Math.round((x1 + x2) / 2)} ${cy} ${x2} ${y2}" marker-end="${mk}" />`;
    }
    const dx = Math.round((x2 - x1) * 0.45);
    return `<path class="${cls}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" marker-end="${mk}" />`;
  });

  const cards = tasks.map((t, i) => {
    const role = roles[i]!;
    const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
    const lastDsp = dsps[dsps.length - 1];
    const st = lookup(taskMeta, t.status) ?? { label: esc(t.status), icon: "•", tone: "muted" };
    const cardTone: Tone = role === "fault" || role === "impacted" ? "err" : st.tone;
    const rc = rcByTask.get(i);
    const brief = taskDispatchBrief(t, false);
    const whoHost = `${fmtIdentity(t.executor, lastDsp?.executor)} · ${hostRelay(t)}`;
    return [
      `<article class="node-card role-${role} tone-${cardTone}" style="left:${xOf(i)}px;top:${yOf(i)}px;width:${W}px;height:${H}px">`,
      `<div class="node-top"><span>${roleTag[role]}</span><span class="st-${st.tone}">${st.icon} ${st.label}</span></div>`,
      `<a class="node-title mono" href="#task-${i}" title="${esc(t.taskId)}">${esc(t.taskId)}</a>`,
      `<div class="node-meta" title="${esc(brief)}">${esc(brief)}</div>`,
      `<div class="node-host mono"><span class="node-host-txt" title="${esc(whoHost)}">${esc(whoHost)}</span>${rc !== undefined ? `<a class="node-ev" href="#rc-${rc}">证据</a>` : ""}</div>`,
      `</article>`,
    ].join("");
  });

  const cycleNotice = hadCycle
    ? `<p class="warn-note">检测到循环依赖边，已按拓扑顺序截断并用虚线标出回边。</p>`
    : "";

  return [
    cycleNotice,
    `<div class="roadmap-legend">`,
    `<span><i class="lg-fault"></i>故障与受阻</span>`,
    `<span><i class="lg-normal"></i>执行中与依赖方向</span>`,
    `<span><i class="lg-ok"></i>已结项</span>`,
    `<span><i class="lg-muted"></i>未开始</span>`,
    `</div>`,
    `<div class="roadmap-scroll">`,
    `<div class="roadmap-stage" style="width:${stageW}px;height:${stageH}px">`,
    `<svg class="roadmap-svg" width="${stageW}" height="${stageH}" viewBox="0 0 ${stageW} ${stageH}" aria-hidden="true">`,
    `<defs>`,
    `<marker id="arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#145B91"/></marker>`,
    `<marker id="arrow-err" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#B33429"/></marker>`,
    `<marker id="arrow-cyc" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#687D90"/></marker>`,
    `</defs>`,
    paths.join(""),
    `</svg>`,
    cards.join(""),
    `</div>`,
    `</div>`,
  ].join("");
}

function renderDispatch(
  d: RunDispatchAnalysis,
  task: RunTaskAnalysis,
  ti: number,
  di: number,
): string {
  const gateExit = optNum(d.gate?.exitCode);
  const gate = !d.gate?.configured
    ? "未配置"
    : !d.gate.executed
      ? "未执行"
      : `${d.gate.passed ? "✓ 通过" : "✕ 未通过"}${gateExit !== undefined ? `（退出码 ${gateExit}）` : ""}`;

  const miss = Math.max(0, num(d.logSummary?.missingChunks));
  const trunc = Math.max(0, num(d.logSummary?.truncatedChunks));
  const gap =
    miss > 0 || trunc > 0
      ? `<div class="log-gap">该次派单存在日志观测缺口，缺失分片 ${miss} 个、截断分片 ${trunc} 个。</div>`
      : "";

  const rawSignals = Array.isArray(d.logSummary?.signals) ? d.logSummary.signals : [];
  const sigs = rawSignals.map((s) => {
    const code = isLogSignalCode(s.code) ? s.code : "非白名单信号";
    const last = optNum(s.lastSeq);
    return `<span class="chip chip-err mono">${esc(code)} (${esc(s.stream)} #${num(s.seq)}${last !== undefined ? `..#${last}` : ""} ×${num(s.count)})</span>`;
  });

  const leaseTok = optNum(d.leaseToken);
  const reworkAtt = optNum(d.reworkAttempt);
  const dspStatusLabel = lookup(dspLabels, d.status) ?? esc(d.status);
  const liveLabel = lookup(liveLabels, d.liveness) ?? esc(d.liveness);
  const cleanupPending = isCleanupPending(d);
  const leaseText = cleanupPending
    ? `<span class="chip chip-err">工作树待清理</span>`
    : (lookup(leaseLabels, d.leaseStatus) ?? esc(d.leaseStatus));

  const hostNode = str(d.executor?.nodeId) || "未记录";
  const hostType = str(d.executor?.hostType);
  const tokens = optNum(d.tokensUsed);
  const commit = str(d.commitSha);
  const changedCount = optNum(d.changedFileCount);

  return [
    `<li id="dsp-${ti}-${di}" class="dsp-item">`,
    `<div class="dsp-head">`,
    `<span>第 ${num(d.attempt)} 次执行${reworkAtt ? `（返修第 ${reworkAtt} 次）` : ""}${leaseTok !== undefined ? ` · 派单代次 <code class="mono">#${leaseTok}</code>` : ""}</span>`,
    `<span>${dspStatusLabel} · ${liveLabel} · ${leaseText}</span>`,
    `</div>`,
    `<div class="dsp-grid">`,
    `<span>身份 <code class="mono">${esc(fmtIdentity(d.executor, task.executor))}</code></span>`,
    `<span>宿主 <code class="mono">${esc(hostNode)}${hostType ? `(${esc(hostType)})` : ""}</code></span>`,
    `<span>门禁 ${gate}</span>`,
    `<span>耗时 ${fmtDur(d.durationMs)}${tokens !== undefined ? ` · Token ${tokens}` : ""}</span>`,
    `<span>日志 stdout ${num(d.logSummary?.stdoutChunks)} 片 (${num(d.logSummary?.stdoutBytes)} B) / stderr ${num(d.logSummary?.stderrChunks)} 片 (${num(d.logSummary?.stderrBytes)} B) / 序号 <code class="mono">#${num(d.logSummary?.lastSeq)}</code></span>`,
    `<span>编号 <code class="mono">${esc(d.dispatchId)}</code> · 状态码 <code class="mono">${esc(d.status)}</code>${str(d.failureReason) ? ` · 失败码 <code class="mono">${esc(d.failureReason)}</code>` : ""}${str(d.preemptReason) ? ` · 让出码 <code class="mono">${esc(d.preemptReason)}</code>` : ""}${commit ? ` · 提交 <code class="mono">${esc(commit.slice(0, 12))}</code>${changedCount !== undefined ? ` (${changedCount} 文件)` : ""}` : ""}</span>`,
    `</div>`,
    gap,
    `<div class="dsp-sigs">日志信号 ${sigs.length ? sigs.join(" ") : "<span>无异常信号</span>"}</div>`,
    `</li>`,
  ].join("");
}

const REPORT_STYLES = `
:root {
  --bg: #F3F7FA;
  --surface: #FFFFFF;
  --ink: #183248;
  --muted: #4E667A;
  --line: #D4E0E9;
  --blue: #145B91;
  --ok: #096D62;
  --err: #B33429;
}
* {
  box-sizing: border-box;
}
html, body {
  margin: 0;
  padding: 0;
  max-width: 100%;
  background: var(--bg);
  color: var(--ink);
  font: 15px/1.55 "SF Pro Text", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  text-align: left;
}
.wrap {
  width: 100%;
  max-width: 1360px;
  margin: 0 auto;
  padding: 18px 16px 36px;
}
.mono {
  font-family: "SF Mono", ui-monospace, Menlo, Consolas, monospace;
  font-size: 0.92em;
}
a {
  color: var(--blue);
  text-decoration: underline;
  text-underline-offset: 2px;
}
a:focus-visible, summary:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
  border-radius: 3px;
}
.top-bar, .strip, .panel, .task-det {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 6px;
  min-width: 0;
}
.top-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 10px 16px;
  padding: 14px 18px;
  margin-bottom: 12px;
}
.top-bar > *, .strip > *, .main-grid > * {
  min-width: 0;
}
.brand {
  font-size: 13px;
  font-weight: 600;
  color: var(--blue);
}
h1 {
  margin: 2px 0 0;
  font-size: 24px;
  line-height: 1.25;
  font-weight: 700;
  overflow-wrap: anywhere;
  word-break: break-word;
}
h2 {
  margin: 0 0 10px;
  font-size: 16px;
  font-weight: 700;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px 10px;
}
h2 small {
  font-weight: 400;
  font-size: 13px;
  color: var(--muted);
}
.strip {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
  gap: 16px;
  padding: 14px 18px;
  margin-bottom: 14px;
}
.concl {
  border-left: 4px solid var(--blue);
  padding-left: 12px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.concl-err {
  border-left-color: var(--err);
}
.concl-ok {
  border-left-color: var(--ok);
}
.concl-sub {
  color: var(--muted);
  font-size: 13.5px;
  margin-top: 4px;
  overflow-wrap: anywhere;
}
.concl-act {
  margin-top: 6px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.prog {
  border-left: 1px solid var(--line);
  padding-left: 16px;
  font-size: 13.5px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.prog-warn {
  color: var(--err);
  font-weight: 600;
}
.main-grid {
  display: grid;
  grid-template-columns: minmax(0, 2.15fr) minmax(0, 1fr);
  gap: 14px;
  margin-bottom: 14px;
  align-items: start;
}
.panel {
  padding: 14px;
  width: 100%;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 4px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid currentColor;
  vertical-align: middle;
}
.b-blue, .st-blue {
  color: var(--blue);
}
.b-ok, .st-ok {
  color: var(--ok);
}
.b-err, .st-err {
  color: var(--err);
}
.b-muted, .st-muted {
  color: var(--muted);
}
.roadmap-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 10px;
}
.roadmap-legend i {
  display: inline-block;
  width: 12px;
  height: 3px;
  vertical-align: middle;
  margin-right: 4px;
}
.lg-fault {
  background: var(--err);
}
.lg-normal {
  background: var(--blue);
}
.lg-ok {
  background: var(--ok);
}
.lg-muted {
  background: #8FA1B0;
}
.roadmap-scroll {
  width: 100%;
  max-width: 100%;
  overflow: auto;
  -webkit-overflow-scrolling: touch;
  max-height: 560px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: #F8FBFD;
}
.roadmap-stage {
  position: relative;
}
.roadmap-svg {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.edge-line {
  fill: none;
  stroke-width: 2;
}
.edge-normal {
  stroke: var(--blue);
}
.edge-impact {
  stroke: var(--err);
  stroke-width: 2.5;
}
.edge-cycle {
  stroke: #687D90;
  stroke-dasharray: 5 4;
}
.node-card {
  position: absolute;
  background: var(--surface);
  border: 1.5px solid var(--line);
  border-left: 4px solid var(--muted);
  border-radius: 5px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  overflow: hidden;
}
.node-card.tone-blue {
  border-left-color: var(--blue);
}
.node-card.tone-ok {
  border-left-color: var(--ok);
}
.node-card.tone-err {
  border-left-color: var(--err);
}
.node-card.role-fault {
  border-color: var(--err);
  border-left-width: 5px;
  background: #FFF9F8;
}
.node-card.role-impacted {
  border-left-color: var(--err);
  border-style: dashed;
  border-left-style: solid;
}
.node-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  line-height: 16px;
  font-weight: 600;
  gap: 6px;
  white-space: nowrap;
}
.node-title {
  display: block;
  font-weight: 700;
  font-size: 13.5px;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.node-meta {
  font-size: 12px;
  line-height: 16px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.node-host {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
  line-height: 16px;
  color: var(--muted);
  min-width: 0;
}
.node-host-txt {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.node-ev {
  flex-shrink: 0;
}
.rc-box {
  border: 1px solid var(--line);
  border-left: 4px solid var(--err);
  border-radius: 4px;
  padding: 10px 12px;
  margin-bottom: 10px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.rc-rec {
  border-left-color: var(--ok);
}
.rc-head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  align-items: center;
  font-size: 13.5px;
}
.rc-conf {
  font-size: 12.5px;
  color: var(--muted);
}
.rc-meta {
  font-size: 13px;
  color: var(--muted);
  margin-top: 5px;
}
.rc-rem {
  font-size: 13px;
  font-weight: 600;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--line);
}
.rc-tech {
  margin-top: 6px;
  font-size: 12.5px;
  color: var(--muted);
}
.rc-tech summary {
  cursor: pointer;
  user-select: none;
}
.rc-tech-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 6px;
}
.ev-list, .dsp-list {
  margin: 6px 0 0;
  padding-left: 18px;
  font-size: 12.5px;
}
.ev-item {
  margin-bottom: 4px;
  overflow-wrap: anywhere;
}
.chip {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 3px;
  font-size: 12px;
  border: 1px solid var(--line);
  max-width: 100%;
  overflow-wrap: anywhere;
}
.chip-err {
  color: var(--err);
  border-color: #E5B5B0;
  background: #FDF4F3;
}
.log-gap, .warn-note {
  margin: 8px 0 0;
  padding: 8px 12px;
  border: 1px solid #E5B5B0;
  border-left: 4px solid var(--err);
  background: #FDF4F3;
  color: var(--err);
  font-size: 13px;
  font-weight: 600;
  border-radius: 4px;
  overflow-wrap: anywhere;
}
.warn-note {
  margin: 0 0 10px;
}
.task-det {
  margin-bottom: 8px;
  padding: 0;
}
.task-det summary {
  cursor: pointer;
  padding: 10px 14px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  align-items: center;
  font-size: 13.5px;
}
.task-det summary > * {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.task-id {
  font-weight: 700;
  color: var(--ink);
  word-break: break-all;
}
.det-body {
  padding: 0 14px 12px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.det-meta {
  padding: 9px 0;
  font-size: 13px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.dsp-item {
  padding: 8px 10px;
  margin-bottom: 8px;
  border: 1px solid var(--line);
  border-radius: 4px;
  background: #FAFCFE;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsp-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 6px 10px;
  font-weight: 600;
  margin-bottom: 4px;
}
.dsp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 4px 12px;
  color: var(--muted);
}
.dsp-grid > * {
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsp-sigs {
  margin-top: 6px;
}
.empty, .note {
  color: var(--muted);
  font-size: 13.5px;
  margin: 6px 0;
}
:target {
  box-shadow: 0 0 0 2px var(--blue);
}
@media (max-width: 960px) {
  .strip, .main-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .prog {
    border-left: 0;
    border-top: 1px solid var(--line);
    padding: 10px 0 0;
  }
}
@media (max-width: 600px) {
  .wrap {
    padding: 12px 10px 28px;
  }
  .top-bar, .strip, .panel {
    padding: 12px;
  }
  h1 {
    font-size: 20px;
  }
  .dsp-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (prefers-reduced-motion: reduce) {
  * {
    scroll-behavior: auto !important;
    transition: none !important;
  }
}
@media print {
  html, body {
    background: #fff;
    color: #000;
  }
  .wrap {
    max-width: none;
    padding: 0;
  }
  .strip, .main-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .prog {
    border-left: 0;
    border-top: 1px solid var(--line);
    padding: 8px 0 0;
  }
  .roadmap-scroll {
    max-height: none;
    overflow: visible;
    border: 0;
    background: #fff;
  }
  .top-bar, .strip, .rc-box, .dsp-item, .node-card {
    break-inside: avoid;
  }
  a {
    color: inherit;
    text-decoration: none;
  }
}
`.trim();

export function renderRunReport(report: RunAnalysis): string {
  assertValidReport(report);
  const { summary: s, tasks, edges } = report;
  const runSt = lookup(runMeta, report.runStatus) ?? {
    label: esc(report.runStatus),
    icon: "•",
    tone: "muted" as const,
  };

  const orderedCauses: RunRootCause[] = [
    ...report.rootCauses.filter((r) => r.status === "active"),
    ...report.rootCauses.filter((r) => r.status !== "active"),
  ];
  const activeCauses = orderedCauses.filter((r) => r.status === "active");
  const recoveredCauses = orderedCauses.filter((r) => r.status === "recovered");

  const idxByTask = new Map<string, number>();
  tasks.forEach((t, i) => idxByTask.set(t.taskId, i));

  const linkTaskIds = (ids: unknown, sep = "、"): string => {
    const list = Array.isArray(ids) ? ids : [];
    if (!list.length) return "无";
    return list
      .map((rawId) => {
        const id = str(rawId);
        const ti = idxByTask.get(id);
        return ti !== undefined
          ? `<a href="#task-${ti}" class="mono">${esc(id)}</a>`
          : `<code class="mono">${esc(rawId)}</code>`;
      })
      .join(sep);
  };

  const rcByTask = new Map<number, number>();
  orderedCauses.forEach((rc, rci) => {
    const direct = Array.isArray(rc.directTaskIds) ? rc.directTaskIds : [];
    const trans = Array.isArray(rc.transitiveTaskIds) ? rc.transitiveTaskIds : [];
    for (const id of [...direct, ...trans]) {
      const ti = idxByTask.get(id);
      if (ti !== undefined && !rcByTask.has(ti)) rcByTask.set(ti, rci);
    }
  });

  const actDirect = new Set(
    activeCauses.flatMap((r) => (Array.isArray(r.directTaskIds) ? r.directTaskIds : [])),
  );
  const actTrans = new Set(
    activeCauses.flatMap((r) => (Array.isArray(r.transitiveTaskIds) ? r.transitiveTaskIds : [])),
  );
  const recDirect = new Set(
    recoveredCauses.flatMap((r) => (Array.isArray(r.directTaskIds) ? r.directTaskIds : [])),
  );

  const dagEdges = collectDagEdges(tasks, edges, idxByTask);
  const roles = computeRoles(tasks, dagEdges, actDirect, actTrans, recDirect);

  let totalMiss = 0;
  let totalTrunc = 0;
  let pendingCleanups = 0;
  for (const t of tasks) {
    const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
    for (const d of dsps) {
      totalMiss += Math.max(0, num(d.logSummary?.missingChunks));
      totalTrunc += Math.max(0, num(d.logSummary?.truncatedChunks));
      if (isCleanupPending(d)) pendingCleanups++;
    }
  }

  let headline: string;
  if (activeCauses.length) {
    const p = activeCauses[0]!;
    const cat = lookup(catLabels, p.category) ?? esc(p.category);
    const directIds = Array.isArray(p.directTaskIds) ? p.directTaskIds : [];
    const transIds = Array.isArray(p.transitiveTaskIds) ? p.transitiveTaskIds : [];
    const locParts: string[] = [];
    if (directIds.length) locParts.push(`任务 ${linkTaskIds(directIds)}`);
    if (str(p.nodeId)) locParts.push(`宿主 <code class="mono">${esc(p.nodeId)}</code>`);
    const locSuffix = locParts.length ? ` · ${locParts.join(" · ")}` : "";
    const more = activeCauses.length > 1 ? ` · 另有 ${activeCauses.length - 1} 项待处理` : "";
    const transLine = transIds.length
      ? `<div class="concl-sub">影响下游 ${transIds.length} 项任务（${linkTaskIds(transIds)}）</div>`
      : "";
    headline = [
      `<div class="concl concl-err">`,
      `<div><strong>✕ ${cat}</strong>${locSuffix}${more} · <a href="#rc-0">查看证据</a></div>`,
      transLine,
      `<div class="concl-act">${esc(p.remediation)}</div>`,
      `</div>`,
    ].join("");
  } else if (recoveredCauses.length) {
    const r =
      recoveredCauses.find((c) => Array.isArray(c.directTaskIds) && c.directTaskIds.length > 0) ??
      recoveredCauses[0]!;
    const rIdx = Math.max(0, orderedCauses.indexOf(r));
    const cat = lookup(catLabels, r.category) ?? esc(r.category);
    const traceIds =
      Array.isArray(r.directTaskIds) && r.directTaskIds.length
        ? r.directTaskIds
        : Array.isArray(r.transitiveTaskIds)
          ? r.transitiveTaskIds
          : [];
    const recDsp = str(r.recoveredByDispatchId);
    const recSeq = optNum(r.recoveredAtSeq);
    const recParts: string[] = [];
    if (traceIds.length) {
      recParts.push(`${recoveredCauses.length > 1 ? "例如任务" : "任务"} ${linkTaskIds(traceIds)}`);
    }
    recParts.push(`原故障 ${cat}`);
    if (recDsp) recParts.push(`恢复派单 <code class="mono">${esc(recDsp)}</code>`);
    if (recSeq !== undefined) recParts.push(`状态序号 <code class="mono">#${recSeq}</code>`);
    headline = [
      `<div class="concl concl-ok">`,
      `<div><strong>↺ 已恢复 ${recoveredCauses.length} 项问题</strong> · <a href="#rc-${rIdx}">查看记录</a></div>`,
      `<div class="concl-sub">${recParts.join(" · ")}</div>`,
      `</div>`,
    ].join("");
  } else if (!tasks.length) {
    headline = [
      `<div class="concl">`,
      `<strong>◌ 尚未创建任务</strong>`,
      `<div class="concl-sub">没有可分析的任务记录。</div>`,
      `</div>`,
    ].join("");
  } else if (
    report.runStatus === "failed" ||
    report.runStatus === "needs_you" ||
    num(s.failedTasks) > 0
  ) {
    headline = [
      `<div class="concl concl-err">`,
      `<strong>! 运行${runSt.label}（证据不足）</strong>`,
      `<div class="concl-sub">缺少可核验的记录，暂时无法确定原因。</div>`,
      `</div>`,
    ].join("");
  } else if (report.runStatus === "completed") {
    headline = [
      `<div class="concl concl-ok">`,
      `<strong>✓ 全部任务已完成</strong>`,
      `<div class="concl-sub">未发现有证据支持的活动故障。</div>`,
      `</div>`,
    ].join("");
  } else {
    headline = [
      `<div class="concl">`,
      `<strong>● 任务执行中</strong>`,
      `<div class="concl-sub">当前无未解决异常。</div>`,
      `</div>`,
    ].join("");
  }

  let evSeq = 0;
  const rcHtml = orderedCauses.length
    ? orderedCauses
        .map((rc, idx) => {
          const act = rc.status === "active";
          const cat = lookup(catLabels, rc.category) ?? esc(rc.category);
          const conf = lookup(confLabels, rc.confidence) ?? esc(rc.confidence);
          const evList = Array.isArray(rc.evidence) ? rc.evidence : [];
          const evsHtml = evList.length
            ? `<ul class="ev-list">${evList.map((ev, ei) => renderEvidenceItem(ev, ++evSeq, `ev-${idx}-${ei}`)).join("")}</ul>`
            : `<p class="empty">无结构化证据条目</p>`;
          const transIds = Array.isArray(rc.transitiveTaskIds) ? rc.transitiveTaskIds : [];
          const recSeq = optNum(rc.recoveredAtSeq);
          const recMeta = !act
            ? `<span>恢复派单 <code class="mono">${esc(str(rc.recoveredByDispatchId) || "无")}</code>${recSeq !== undefined ? `（序号 <code class="mono">#${recSeq}</code>）` : ""}</span>`
            : "";
          let remHtml = `<div class="rc-rem">${esc(rc.remediation)}</div>`;
          if (act && idx === 0) {
            const exitEv = evList.find((ev) => optNum(ev.exitCode) !== undefined);
            const seqEv = evList.find((ev) => optNum(ev.transitionSeq) !== undefined);
            const hints: string[] = [];
            if (exitEv) {
              const exitLabel =
                exitEv.kind === "gate_result" || typeof exitEv.gatePassed === "boolean"
                  ? "门禁退出码"
                  : exitEv.kind === "exit_status"
                    ? "进程退出码"
                    : "退出码";
              hints.push(`${exitLabel} ${optNum(exitEv.exitCode)}`);
            }
            if (seqEv) {
              hints.push(`状态序号 #${optNum(seqEv.transitionSeq)}`);
            }
            remHtml = hints.length ? `<div class="rc-rem">${hints.join(" · ")}</div>` : "";
          }

          return [
            `<article id="rc-${idx}" class="rc-box ${act ? "rc-active" : "rc-rec"}">`,
            `<div class="rc-head">`,
            `<span class="badge ${act ? "b-err" : "b-ok"}">${act ? "✕ 待处理" : "↺ 已恢复"}</span>`,
            `<strong>${cat}</strong>`,
            `<span class="rc-conf">置信度${conf}</span>`,
            `</div>`,
            `<div class="rc-meta">故障任务 ${linkTaskIds(rc.directTaskIds)}${transIds.length ? ` · ${act ? "受阻下游" : "曾受影响"} ${linkTaskIds(transIds)}` : ""}${str(rc.nodeId) ? ` · 宿主 <code class="mono">${esc(rc.nodeId)}</code>` : ""}</div>`,
            remHtml,
            `<details class="rc-tech">`,
            `<summary>证据与编码明细（${evList.length} 条）</summary>`,
            `<div class="rc-tech-meta">`,
            `<span>归因编号 <code class="mono">${esc(rc.id)}</code></span>`,
            `<span>分类码 <code class="mono">${esc(rc.category)}</code></span>`,
            `<span>状态码 <code class="mono">${esc(rc.status)}</code></span>`,
            `<span>置信度码 <code class="mono">${esc(rc.confidence)}</code></span>`,
            str(rc.dispatchId) ? `<span>派单 <code class="mono">${esc(rc.dispatchId)}</code></span>` : "",
            recMeta,
            `</div>`,
            evsHtml,
            `</details>`,
            `</article>`,
          ].join("");
        })
        .join("")
    : `<p class="empty">${
        !tasks.length
          ? "没有可分析的任务记录。"
          : report.runStatus === "completed"
            ? "本次运行无异常归因记录。"
            : report.runStatus === "failed" || report.runStatus === "needs_you" || num(s.failedTasks) > 0
              ? "缺少可核验的记录，暂时无法确定原因。"
              : "当前无异常归因记录。"
      }</p>`;

  const detailsHtml = tasks.length
    ? tasks
        .map((t, i) => {
          const dsps = Array.isArray(t.dispatches) ? t.dispatches : [];
          const lastDsp = dsps[dsps.length - 1];
          const st = lookup(taskMeta, t.status) ?? {
            label: esc(t.status),
            icon: "•",
            tone: "muted" as const,
          };
          const tm = dsps.reduce((a, d) => a + Math.max(0, num(d.logSummary?.missingChunks)), 0);
          const tt = dsps.reduce((a, d) => a + Math.max(0, num(d.logSummary?.truncatedChunks)), 0);
          const taskCleanupPending = dsps.some(isCleanupPending);
          const open =
            roles[i] === "fault" ||
            t.status === "needs_you" ||
            t.status === "failed" ||
            taskCleanupPending
              ? " open"
              : "";

          const gateExit = optNum(t.gate?.exitCode);
          const gt = !t.gate?.configured
            ? "门禁未配置"
            : !t.gate.executed
              ? "门禁待执行"
              : `门禁${t.gate.passed ? "通过" : "未通过"}${gateExit !== undefined ? `（退出码 ${gateExit}）` : ""}`;

          const who = fmtIdentity(t.executor, lastDsp?.executor);
          const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
          const depsText = deps.length ? deps.map(esc).join("、") : "无";
          const lease = latestLeaseOf(t);
          const commit = str(t.commitSha);

          return [
            `<details id="task-${i}" class="task-det"${open}>`,
            `<summary>`,
            `<span class="st-${st.tone}"><b>${st.icon} ${st.label}</b></span>`,
            `<code class="mono task-id">${esc(t.taskId)}</code>`,
            `<span>${esc(taskDispatchBrief(t, false))}</span>`,
            `<span>委派层级 ${Math.max(0, num(t.nestedDepth))}${str(t.parentTaskId) ? `（父任务 <code class="mono">${esc(t.parentTaskId)}</code>）` : ""}</span>`,
            `<span>身份 <code class="mono">${esc(who)}</code></span>`,
            `<span>宿主 <code class="mono">${esc(hostRelay(t))}</code></span>`,
            `<span>${gt}</span>`,
            tm > 0 || tt > 0
              ? `<span class="chip chip-err">观测缺口 缺失 ${tm} / 截断 ${tt}</span>`
              : "",
            taskCleanupPending ? `<span class="chip chip-err">工作树待清理</span>` : "",
            `</summary>`,
            `<div class="det-body">`,
            `<div class="det-meta">`,
            `前置任务 <span class="mono">${depsText}</span>`,
            lease !== undefined ? ` · 最新派单代次 <code class="mono">#${lease}</code>` : "",
            ` · 返修 ${num(t.reworkCount)}/${num(t.maxReworkAttempts)}`,
            ` · 重排 ${num(t.requeueCount)} 次`,
            commit ? ` · 提交 <code class="mono">${esc(commit.slice(0, 12))}</code>` : "",
            t.merged ? " · 已合入" : "",
            ` · 状态码 <code class="mono">${esc(t.status)}</code>`,
            str(t.executor?.dialect)
              ? ` · 方言 <code class="mono">${esc(t.executor.dialect)}</code>`
              : "",
            str(t.executor?.sandboxBackend)
              ? ` · 沙箱 <code class="mono">${esc(t.executor?.sandboxBackend)}</code>`
              : "",
            str(t.reviewStatus)
              ? ` · 评审 <code class="mono">${esc(t.reviewStatus)}</code>`
              : "",
            `</div>`,
            dsps.length
              ? `<ol class="dsp-list">${dsps.map((d, di) => renderDispatch(d, t, i, di)).join("")}</ol>`
              : `<p class="empty">该任务尚未派单执行。</p>`,
            `</div>`,
            `</details>`,
          ].join("");
        })
        .join("")
    : `<p class="empty">无任务执行明细。</p>`;

  const alertBanners: string[] = [];
  if (totalMiss > 0 || totalTrunc > 0) {
    alertBanners.push(
      `<div class="log-gap">检测到日志观测缺口，缺失分片 ${totalMiss} 个、截断分片 ${totalTrunc} 个，已保留其余统计。</div>`,
    );
  }
  if (pendingCleanups > 0) {
    alertBanners.push(
      `<div class="log-gap">工作树待清理 ${pendingCleanups} 处，活动租约在清理阶段发生工作树异常。</div>`,
    );
  }

  const obsParts: string[] = [];
  if (totalMiss > 0 || totalTrunc > 0) {
    obsParts.push(`日志观测缺口 缺失分片 ${totalMiss} / 截断分片 ${totalTrunc}`);
  }
  if (pendingCleanups > 0) {
    obsParts.push(`工作树待清理 ${pendingCleanups} 处`);
  }
  const obsSummaryLine = obsParts.length
    ? `<div class="prog-warn">${obsParts.join(" · ")}</div>`
    : `<div class="concl-sub">观测完整（缺失分片 0 / 截断分片 0） · 无待清理工作树</div>`;

  const depEdgeCount = dagEdges.filter((e) => e.kind === "depends_on").length;
  const delEdgeCount = dagEdges.length - depEdgeCount;
  const edgeInfo = !tasks.length
    ? "0 项任务"
    : !dagEdges.length
      ? `${tasks.length} 项任务 · 0 条图内连线`
      : depEdgeCount > 0 && delEdgeCount > 0
        ? `${tasks.length} 项任务 · ${dagEdges.length} 条图内连线（依赖 ${depEdgeCount} / 委派 ${delEdgeCount}）`
        : delEdgeCount > 0
          ? `${tasks.length} 项任务 · ${dagEdges.length} 条委派连线`
          : `${tasks.length} 项任务 · ${dagEdges.length} 条依赖连线`;

  return [
    `<!DOCTYPE html><html lang="zh-CN"><head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    `<title>AIFutureCity 运行复盘 · ${esc(report.runId)}</title>`,
    `<style>${REPORT_STYLES}</style>`,
    `</head><body><div class="wrap">`,
    `<header class="top-bar">`,
    `<div><div class="brand">AIFutureCity 运行复盘</div>`,
    `<h1><span class="mono">${esc(report.runId)}</span> <span class="badge b-${runSt.tone}">${runSt.icon} ${runSt.label}</span></h1></div>`,
    `<div class="concl-sub">生成于 <span class="mono">${fmtTime(report.generatedAt)}</span> · 状态序号 <span class="mono">#${num(s.lastTransitionSeq)}</span></div>`,
    `</header>`,
    `<section class="strip" aria-label="首要问题与运行摘要">`,
    `<div>${headline}${alertBanners.join("")}</div>`,
    `<div class="prog">`,
    `<div><strong>已完成 ${num(s.settledTasks)} / ${num(s.totalTasks)} 项任务</strong> · 执行中 ${num(s.activeTasks)} · 受阻 ${num(s.blockedTasks)} · 失败 ${num(s.failedTasks)} · 待决策 ${num(s.openNeedsYou)}</div>`,
    `<div><strong>累计派单 ${num(s.totalDispatches)} 次</strong> · 返修 ${num(s.reworkDispatches)} · 让出 ${num(s.preemptedDispatches)} · 耗时 <span class="mono">${fmtDur(s.durationMs)}</span></div>`,
    obsSummaryLine,
    `</div>`,
    `</section>`,
    `<div class="main-grid">`,
    `<section id="roadmap" class="panel" aria-label="任务依赖路线图">`,
    `<h2><span>任务依赖路线图</span><small>${edgeInfo}</small></h2>`,
    buildRoadmap(tasks, dagEdges, roles, rcByTask),
    `</section>`,
    `<aside id="faults" class="panel" aria-label="问题归因与证据">`,
    `<h2><span>问题归因与证据</span><small>待处理 ${activeCauses.length} · 已恢复 ${recoveredCauses.length}</small></h2>`,
    rcHtml,
    `</aside>`,
    `</div>`,
    `<section id="details" class="panel" aria-label="任务执行明细">`,
    `<h2><span>任务执行明细</span><small>共 ${tasks.length} 项任务</small></h2>`,
    detailsHtml,
    `</section>`,
    `</div></body></html>`,
  ].join("\n");
}
