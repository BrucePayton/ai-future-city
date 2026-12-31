import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { RunAnalysis, RunStateGraph, RunTaskAnalysis } from "@aifc/protocol";
import { renderRunReport } from "../run-report.js";
import { formatRunAnalysis, formatRunStateGraph } from "../analyze-cli.js";
import { saveCredentials } from "../credentials.js";

const execFileAsync = promisify(execFile);

function tempHome(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aifc-report-")));
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));
  return dir;
}

function createRelayAnalysis(): RunAnalysis {
  return {
    ok: true,
    runId: "run-h01-relay",
    runStatus: "needs_you",
    generatedAt: 1735603600000,
    summary: {
      totalTasks: 5,
      settledTasks: 2,
      failedTasks: 0,
      blockedTasks: 2,
      activeTasks: 0,
      totalDispatches: 4,
      reworkDispatches: 1,
      preemptedDispatches: 1,
      openNeedsYou: 1,
      activeRootCauses: 1,
      recoveredRootCauses: 1,
      lastTransitionSeq: 12,
      startedAt: 1735600000000,
      durationMs: 3600000,
    },
    tasks: [
      {
        taskId: "task-auth",
        nestedDepth: 0,
        status: "settled",
        reviewStatus: "approved",
        dependsOn: [],
        latestLeaseToken: 1,
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: {
          botAddress: "bot:auth-dev",
          dialect: "codex",
          nodeId: "node-mac-01",
          hostType: "aifc-node",
          sandboxBackend: "seatbelt",
        },
        gate: { configured: true, executed: true, passed: true, exitCode: 0 },
        commitSha: "a111222333444555",
        merged: true,
        dispatches: [
          {
            dispatchId: "dsp-auth-1",
            taskId: "task-auth",
            attempt: 1,
            status: "closed",
            liveness: "confirmed_exited",
            leaseToken: 1,
            leaseStatus: "merged_cleaned",
            executor: {
              botAddress: "bot:auth-dev",
              dialect: "codex",
              nodeId: "node-mac-01",
              hostType: "aifc-node",
            },
            gate: { configured: true, executed: true, passed: true, exitCode: 0 },
            logSummary: {
              stdoutChunks: 3,
              stderrChunks: 0,
              stdoutBytes: 240,
              stderrBytes: 0,
              lastSeq: 3,
              signals: [],
            },
            commitSha: "a111222333444555",
            changedFileCount: 2,
            startedAt: 1735600100000,
            updatedAt: 1735600400000,
            durationMs: 300000,
          },
        ],
        createdAt: 1735600000000,
        updatedAt: 1735600400000,
      },
      {
        taskId: "task-api",
        nestedDepth: 0,
        status: "needs_you",
        reviewStatus: "not_required",
        dependsOn: ["task-auth"],
        latestLeaseToken: 3,
        reworkCount: 1,
        maxReworkAttempts: 2,
        requeueCount: 1,
        executor: {
          botAddress: "bot:api-worker",
          dialect: "deepseek-harness",
          nodeId: "node-linux-02",
          hostType: "aifc-node",
          routedViaFailover: true,
        },
        gate: { configured: true, executed: true, passed: false, exitCode: 2 },
        dispatches: [
          {
            dispatchId: "dsp-api-1",
            taskId: "task-api",
            attempt: 1,
            status: "preempted",
            liveness: "confirmed_exited",
            leaseToken: 2,
            leaseStatus: "abandoned_cleaned",
            executor: {
              botAddress: "bot:api-worker",
              dialect: "deepseek-harness",
              nodeId: "node-mac-01",
              hostType: "aifc-node",
            },
            gate: { configured: true, executed: false },
            logSummary: {
              stdoutChunks: 2,
              stderrChunks: 0,
              stdoutBytes: 128,
              stderrBytes: 0,
              lastSeq: 2,
              signals: [],
            },
            preemptReason: "user_activity_detected",
            startedAt: 1735600500000,
            updatedAt: 1735600800000,
            durationMs: 300000,
          },
          {
            dispatchId: "dsp-api-2",
            taskId: "task-api",
            attempt: 2,
            reworkAttempt: 1,
            status: "closed",
            liveness: "confirmed_exited",
            leaseToken: 3,
            leaseStatus: "cleaned_unmerged",
            executor: {
              botAddress: "bot:api-worker",
              dialect: "deepseek-harness",
              nodeId: "node-linux-02",
              hostType: "aifc-node",
              routedViaFailover: true,
            },
            gate: { configured: true, executed: true, passed: false, exitCode: 2 },
            logSummary: {
              stdoutChunks: 5,
              stderrChunks: 3,
              stdoutBytes: 640,
              stderrBytes: 320,
              lastSeq: 8,
              signals: [{ code: "typecheck_error", stream: "stderr", seq: 6, lastSeq: 8, count: 2 }],
            },
            startedAt: 1735600900000,
            updatedAt: 1735601500000,
            durationMs: 600000,
          },
        ],
        createdAt: 1735600450000,
        updatedAt: 1735601500000,
      },
      {
        taskId: "task-ui",
        nestedDepth: 0,
        status: "pending",
        dependsOn: ["task-api"],
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { dialect: "codex", nodeId: "node-linux-02", hostType: "aifc-node" },
        gate: { configured: true, executed: false },
        dispatches: [],
        createdAt: 1735600450000,
        updatedAt: 1735600450000,
      },
      {
        taskId: "task-api-sub",
        parentTaskId: "task-api",
        nestedDepth: 1,
        status: "pending",
        dependsOn: [],
        reworkCount: 0,
        maxReworkAttempts: 1,
        requeueCount: 0,
        executor: { assistantId: "asst-sub", dialect: "gemini" },
        gate: { configured: false, executed: false },
        dispatches: [],
        createdAt: 1735601000000,
        updatedAt: 1735601000000,
      },
      {
        taskId: "task-docs",
        nestedDepth: 0,
        status: "settled",
        dependsOn: [],
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { dialect: "codex", nodeId: "node-cloud-03", hostType: "cloud-runner" },
        gate: { configured: true, executed: true, passed: true, exitCode: 0 },
        dispatches: [
          {
            dispatchId: "dsp-docs-1",
            taskId: "task-docs",
            attempt: 1,
            status: "closed",
            liveness: "confirmed_exited",
            leaseToken: 4,
            leaseStatus: "merged_cleaned",
            executor: { dialect: "codex", nodeId: "node-cloud-03", hostType: "cloud-runner" },
            gate: { configured: true, executed: true, passed: true, exitCode: 0 },
            logSummary: {
              stdoutChunks: 2,
              stderrChunks: 0,
              stdoutBytes: 180,
              stderrBytes: 0,
              lastSeq: 2,
              signals: [],
            },
            startedAt: 1735600200000,
            updatedAt: 1735600500000,
            durationMs: 300000,
          },
        ],
        createdAt: 1735600000000,
        updatedAt: 1735600500000,
      },
    ],
    edges: [
      // Real backend RunAnalysis direction: depends_on.fromId is dependent task, toId is prerequisite
      { kind: "depends_on", fromId: "task-api", toId: "task-auth", seq: 1 },
      { kind: "depends_on", fromId: "task-ui", toId: "task-api", seq: 2 },
      { kind: "delegated", fromId: "task-api", toId: "task-api-sub", seq: 5 },
      { kind: "dispatched", fromId: "task-auth", toId: "dsp-auth-1", seq: 3 },
      { kind: "dispatched", fromId: "task-api", toId: "dsp-api-1", seq: 4 },
      { kind: "retry", fromId: "dsp-api-1", toId: "dsp-api-2", seq: 8 },
      { kind: "handoff", fromId: "dsp-api-2", toId: "dsp-auth-1", seq: 10 },
    ],
    rootCauses: [
      {
        id: "rc-act-1",
        status: "active",
        category: "gate_failed",
        confidence: "high",
        evidence: [
          {
            kind: "gate_result",
            transitionSeq: 11,
            taskId: "task-api",
            dispatchId: "dsp-api-2",
            nodeId: "node-linux-02",
            leaseToken: 3,
            gatePassed: false,
            exitCode: 2,
          },
          {
            kind: "log_signal",
            dispatchId: "dsp-api-2",
            signalCode: "typecheck_error",
            logSeq: 6,
          },
        ],
        directTaskIds: ["task-api"],
        transitiveTaskIds: ["task-ui", "task-api-sub"],
        dispatchId: "dsp-api-2",
        nodeId: "node-linux-02",
        remediation: "修复 task-api 的 TypeScript 类型错误后重新执行门禁。",
      },
      {
        id: "rc-rec-1",
        status: "recovered",
        category: "preempted",
        confidence: "medium",
        evidence: [
          {
            kind: "preemption",
            transitionSeq: 7,
            taskId: "task-api",
            dispatchId: "dsp-api-1",
            nodeId: "node-mac-01",
            leaseToken: 2,
            reasonCode: "user_activity_detected",
          },
        ],
        directTaskIds: ["task-api"],
        transitiveTaskIds: ["task-ui"],
        dispatchId: "dsp-api-1",
        nodeId: "node-mac-01",
        recoveredByDispatchId: "dsp-api-2",
        recoveredAtSeq: 9,
        remediation: "已通过故障转移至 node-linux-02 续跑恢复。",
      },
    ],
  };
}

test("renderRunReport builds offline causal DAG roadmap, isolates independent branch, and keeps internal anchors", () => {
  const html = renderRunReport(createRelayAnalysis());

  assert.match(html, /^<!DOCTYPE html><html lang="zh-CN">/);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /\bon[a-z]+\s*=/i);

  // Required palette & offline structure
  for (const token of ["#F3F7FA", "#FFFFFF", "#183248", "#145B91", "#096D62", "#B33429"]) {
    assert.ok(html.includes(token), `missing color token ${token}`);
  }
  assert.match(html, /<div class="brand">AIFutureCity 运行复盘<\/div>/);
  assert.match(html, /run-h01-relay/);
  assert.match(html, /! 待人工介入/);
  assert.match(html, /✕ 门禁未通过/);
  assert.match(html, /修复 task-api 的 TypeScript 类型错误后重新执行门禁。/);
  assert.doesNotMatch(html, /循环依赖/);

  // Real lease generation, delegation depth, un-dispatched task state, real identity, host relay, and expandable evidence
  assert.match(html, /node-mac-01\(aifc-node\) → node-linux-02\(aifc-node\) \[故障转移\]/);
  assert.match(html, /bot:api-worker \(deepseek-harness\)/);
  assert.match(html, /asst-sub \(gemini\)/);
  assert.match(html, /派单代次 #3 · 执行 2 次 · 返修 1/);
  assert.match(html, /派单代次 #4 · 执行 1 次/);
  assert.match(html, /未派单 · 委派层级 1/);
  assert.match(html, /委派层级 0/);
  assert.match(html, /5 项任务 · 3 条图内连线（依赖 2 \/ 委派 1）/);
  assert.match(html, /#E1/);
  assert.match(html, /#11/);
  assert.match(html, /typecheck_error/);
  assert.match(html, /退出码 <code class="mono">2<\/code>/);
  assert.match(html, /状态码 <code class="mono">active<\/code>/);
  assert.match(html, /状态码 <code class="mono">recovered<\/code>/);
  assert.match(html, /置信度高/);
  assert.match(html, /置信度中/);

  // Causal SVG graph: 3 directed in-graph paths (dispatched/retry/handoff excluded), 0 edges touching independent task-docs
  const svgPaths = [
    ...html.matchAll(/<path class="edge-line ([^"]+)" d="M (\d+) (\d+) [^"]* (\d+) (\d+)"/g),
  ];
  assert.equal(svgPaths.length, 3);
  assert.equal(svgPaths.filter((m) => m[1] === "edge-normal").length, 1);
  assert.equal(svgPaths.filter((m) => m[1] === "edge-impact").length, 2);

  // Verify non-overlapping node bounding boxes and independent branch disconnectedness
  const cards = [
    ...html.matchAll(
      /<article class="node-card role-([a-z]+) tone-([a-z]+)" style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px">[\s\S]*?<a class="node-title mono" href="#task-(\d+)" title="([^"]*)">([^<]+)<\/a>/g,
    ),
  ].map((m) => ({
    role: m[1]!,
    tone: m[2]!,
    x: Number(m[3]),
    y: Number(m[4]),
    w: Number(m[5]),
    h: Number(m[6]),
    idx: Number(m[7]),
    title: m[8]!,
    taskId: m[9]!,
  }));
  assert.equal(cards.length, 5);
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i]!;
      const b = cards[j]!;
      const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlap, false, `cards ${a.taskId} and ${b.taskId} overlapped`);
    }
  }
  const authCard = cards.find((c) => c.taskId === "task-auth")!;
  const apiCard = cards.find((c) => c.taskId === "task-api")!;
  const uiCard = cards.find((c) => c.taskId === "task-ui")!;
  const docsCard = cards.find((c) => c.taskId === "task-docs")!;
  assert.ok(authCard.x < apiCard.x && apiCard.x < uiCard.x, "upstream -> downstream left-to-right order");
  assert.equal(authCard.role, "upstream");
  assert.equal(docsCard.role, "independent");
  assert.equal(docsCard.tone, "ok");
  assert.equal(docsCard.x, authCard.x, "concurrent independent root shares layer 0, not chained in series");
  const docsRightX = docsCard.x + docsCard.w;
  const docsMidY = docsCard.y + docsCard.h / 2;
  for (const p of svgPaths) {
    const [, , sx, sy, ex, ey] = p;
    const touchesDocs =
      (Number(sx) === docsRightX && Number(sy) === docsMidY) ||
      (Number(ex) === docsCard.x && Number(ey) === docsMidY);
    assert.equal(touchesDocs, false, "independent task-docs must not be connected to unrelated tasks");
  }

  // Every id="" and href="" strictly uses internal indices / static marker IDs
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    assert.match(m[1]!, /^(?:roadmap|faults|details|arrow-(?:ok|err|cyc)|(?:task|rc)-\d+|(?:ev|dsp)-\d+-\d+)$/);
  }
  for (const m of html.matchAll(/\bhref="([^"]+)"/g)) {
    assert.match(m[1]!, /^#(?:task|rc)-\d+$/);
  }
});

test("renderRunReport handles real 4-task DAG with mutual messaging, edges fallback, and honest non-settled branch states without false cycles", () => {
  const fourTaskRun: RunAnalysis = {
    ok: true,
    runId: "run-real-4tasks",
    runStatus: "active",
    generatedAt: 1735605000000,
    summary: {
      totalTasks: 4,
      settledTasks: 1,
      failedTasks: 0,
      blockedTasks: 1,
      activeTasks: 1,
      totalDispatches: 2,
      reworkDispatches: 0,
      preemptedDispatches: 0,
      openNeedsYou: 0,
      activeRootCauses: 0,
      recoveredRootCauses: 0,
      lastTransitionSeq: 9,
      startedAt: 1735604000000,
      durationMs: 1000000,
    },
    tasks: [
      {
        taskId: "t-schema",
        nestedDepth: 0,
        status: "settled",
        dependsOn: [],
        latestLeaseToken: 1,
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { botAddress: "bot:neon-spec", dialect: "gemini", nodeId: "node-a" },
        gate: { configured: true, executed: true, passed: true, exitCode: 0 },
        dispatches: [
          {
            dispatchId: "dsp-schema-1",
            taskId: "t-schema",
            attempt: 1,
            status: "closed",
            liveness: "confirmed_exited",
            leaseToken: 1,
            leaseStatus: "merged_cleaned",
            executor: { botAddress: "bot:neon-spec", dialect: "gemini", nodeId: "node-a" },
            gate: { configured: true, executed: true, passed: true, exitCode: 0 },
            logSummary: { stdoutChunks: 2, stderrChunks: 0, stdoutBytes: 120, stderrBytes: 0, lastSeq: 2, signals: [] },
            startedAt: 1735604000000,
            updatedAt: 1735604300000,
            durationMs: 300000,
          },
        ],
        createdAt: 1735604000000,
        updatedAt: 1735604300000,
      },
      {
        taskId: "t-gateway",
        nestedDepth: 0,
        status: "dispatched",
        dependsOn: ["t-schema"],
        latestLeaseToken: 2,
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { assistantId: "asst-carbon", dialect: "codex", nodeId: "node-b" },
        gate: { configured: true, executed: false },
        dispatches: [
          {
            dispatchId: "dsp-gw-1",
            taskId: "t-gateway",
            attempt: 1,
            status: "working",
            liveness: "verified_alive",
            leaseToken: 2,
            leaseStatus: "active",
            executor: { assistantId: "asst-carbon", dialect: "codex", nodeId: "node-b" },
            gate: { configured: true, executed: false },
            logSummary: { stdoutChunks: 4, stderrChunks: 0, stdoutBytes: 300, stderrBytes: 0, lastSeq: 4, signals: [] },
            startedAt: 1735604350000,
            updatedAt: 1735605000000,
            durationMs: 650000,
          },
        ],
        createdAt: 1735604000000,
        updatedAt: 1735605000000,
      },
      {
        taskId: "t-web",
        nestedDepth: 0,
        status: "pending",
        dependsOn: ["t-gateway"],
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { dialect: "codex" },
        gate: { configured: true, executed: false },
        dispatches: [],
        createdAt: 1735604000000,
        updatedAt: 1735604000000,
      },
      {
        taskId: "t-audit-sidecar",
        nestedDepth: 0,
        status: "pending",
        dependsOn: [],
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { botId: "bot-qa", dialect: "deepseek-harness" },
        gate: { configured: false, executed: false },
        dispatches: [],
        createdAt: 1735604000000,
        updatedAt: 1735604000000,
      },
    ],
    edges: [
      { kind: "depends_on", fromId: "t-gateway", toId: "t-schema", seq: 1 },
      { kind: "depends_on", fromId: "t-web", toId: "t-gateway", seq: 2 },
      { kind: "dispatched", fromId: "t-schema", toId: "dsp-schema-1", seq: 3 },
      { kind: "dispatched", fromId: "t-gateway", toId: "dsp-gw-1", seq: 4 },
      // Mutual mail / collaboration handoff & review edges must NOT enter the task DAG or trigger a cycle
      { kind: "handoff", fromId: "t-gateway", toId: "t-schema", seq: 5 },
      { kind: "handoff", fromId: "t-schema", toId: "t-gateway", seq: 6 },
      { kind: "handoff", fromId: "dsp-gw-1", toId: "dsp-schema-1", seq: 7 },
      { kind: "review", fromId: "t-audit-sidecar", toId: "t-schema", seq: 8 },
      { kind: "retry", fromId: "t-gateway", toId: "t-audit-sidecar", seq: 9 },
    ],
    rootCauses: [],
  };

  const html = renderRunReport(fourTaskRun);
  assert.doesNotMatch(html, /循环依赖/);
  assert.doesNotMatch(html, /<path class="edge-line edge-cycle"/);
  assert.doesNotMatch(html, /正常支线/);
  assert.match(html, /4 项任务 · 2 条依赖连线/);

  const svgPaths = [
    ...html.matchAll(/<path class="edge-line ([^"]+)" d="M (\d+) (\d+) [^"]* (\d+) (\d+)"/g),
  ];
  assert.equal(svgPaths.length, 2);

  const cards = [
    ...html.matchAll(
      /<article class="node-card role-([a-z]+) tone-([a-z]+)" style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px">([\s\S]*?)<\/article>/g,
    ),
  ].map((m) => ({
    role: m[1]!,
    tone: m[2]!,
    x: Number(m[3]),
    body: m[7]!,
  }));
  assert.equal(cards.length, 4);

  const schemaCard = cards.find((c) => c.body.includes(">t-schema<"))!;
  const gwCard = cards.find((c) => c.body.includes(">t-gateway<"))!;
  const webCard = cards.find((c) => c.body.includes(">t-web<"))!;
  const sidecarCard = cards.find((c) => c.body.includes(">t-audit-sidecar<"))!;

  assert.ok(schemaCard.x < gwCard.x && gwCard.x < webCard.x);
  assert.equal(schemaCard.role, "upstream");
  assert.equal(schemaCard.tone, "ok");
  assert.match(schemaCard.body, /上游任务/);
  assert.match(schemaCard.body, /✓ 已结项/);
  assert.match(schemaCard.body, /派单代次 #1 · 执行 1 次/);

  assert.equal(gwCard.role, "upstream");
  assert.equal(gwCard.tone, "blue");
  assert.match(gwCard.body, /● 执行中/);
  assert.match(gwCard.body, /派单代次 #2 · 执行 1 次/);

  assert.equal(webCard.role, "downstream");
  assert.equal(webCard.tone, "muted");
  assert.match(webCard.body, /下游任务/);
  assert.match(webCard.body, /◌ 未开始/);
  assert.match(webCard.body, /未派单/);

  // Unstarted independent branch must NOT be marked healthy/green
  assert.equal(sidecarCard.role, "independent");
  assert.equal(sidecarCard.tone, "muted");
  assert.match(sidecarCard.body, /独立支线/);
  assert.match(sidecarCard.body, /◌ 未开始/);
  assert.match(sidecarCard.body, /未派单/);

  // Edges-only fallback (empty dependsOn & omitted parentTaskId) reverses depends_on and keeps parent->child delegated
  const fallbackRun: RunAnalysis = {
    ...fourTaskRun,
    runId: "run-edges-fallback",
    tasks: fourTaskRun.tasks.slice(0, 3).map((t) => ({ ...t, dependsOn: [], parentTaskId: undefined })),
    edges: [
      { kind: "depends_on", fromId: "t-gateway", toId: "t-schema" },
      { kind: "depends_on", fromId: "t-gateway", toId: "t-schema" },
      { kind: "delegated", fromId: "t-gateway", toId: "t-web" },
      { kind: "handoff", fromId: "t-web", toId: "t-schema" },
    ],
  };
  const fbHtml = renderRunReport(fallbackRun);
  assert.doesNotMatch(fbHtml, /循环依赖/);
  assert.match(fbHtml, /3 项任务 · 2 条图内连线（依赖 1 \/ 委派 1）/);
  const fbCards = [
    ...fbHtml.matchAll(
      /<article class="node-card role-[a-z]+ tone-[a-z]+" style="left:(\d+)px;[^"]*">[\s\S]*?<a class="node-title[^"]*"[^>]*>([^<]+)<\/a>/g,
    ),
  ].map((m) => ({ x: Number(m[1]), id: m[2]! }));
  const xSchema = fbCards.find((c) => c.id === "t-schema")!.x;
  const xGw = fbCards.find((c) => c.id === "t-gateway")!.x;
  const xWeb = fbCards.find((c) => c.id === "t-web")!.x;
  assert.ok(xSchema < xGw && xGw < xWeb, "edges fallback reverses depends_on and orders parent->child delegated");
});

test("renderRunReport escapes malicious HTML, strictly types numeric/status fields, escapes long ID titles, and keeps responsive/desktop bounds", () => {
  const xss = `<script>alert("xss")</script><img src=x onerror="pwn()">`;
  const longId = `task-very-long-identifier-segment-alpha-beta-gamma-delta-epsilon-0123456789-"quoted"-<tag>`;
  const base = createRelayAnalysis();
  const malicious = {
    ...base,
    runId: `run-${xss}`,
    runStatus: `<svg onload="pwn()">` as any,
    token: "LEAKED_BEARER_JWT_999",
    rawLogs: "RAW_STDERR_SECRET_LINE",
    tasks: [
      {
        ...base.tasks[0]!,
        taskId: longId,
        status: `<b onmouseover="pwn()">bad</b>` as any,
        summary: "FREE_TEXT_WORKER_SUMMARY_SHOULD_NOT_RENDER",
        prompt: "SECRET_USER_PROMPT_TEXT",
        dispatches: [
          {
            ...base.tasks[0]!.dispatches[0]!,
            dispatchId: `dsp-${xss}`,
            status: "toString" as any,
            liveness: "constructor" as any,
            leaseStatus: "active" as const,
            failureReason: "worktree_error" as const,
            command: "curl -H 'Authorization: Bearer SECRET_CMD_TOK'",
            wipPatch: "DIFF_WIP_PATCH_SECRET",
            executor: { dialect: "codex" as const, nodeId: `node-${xss}` },
            logSummary: {
              stdoutChunks: 1,
              stderrChunks: 1,
              stdoutBytes: 64,
              stderrBytes: 64,
              lastSeq: 2,
              missingChunks: 3,
              truncatedChunks: 1,
              signals: [{ code: "RAW_LOG_INJECTION_SIGNAL" as any, stream: "stderr" as const, seq: 1, count: 1 }],
            },
          },
        ],
      },
    ],
    edges: [],
    rootCauses: [
      {
        ...base.rootCauses[0]!,
        id: `rc-${xss}`,
        category: "__proto__" as any,
        confidence: `<i onclick="pwn()">` as any,
        directTaskIds: [longId],
        transitiveTaskIds: [],
        nodeId: `node-${xss}`,
        dispatchId: `dsp-${xss}`,
        remediation: `请检查 ${xss}`,
        evidence: [
          {
            kind: "policy_violation" as const,
            reasonCode: `reason-${xss}`,
            signalCode: "ARBITRARY_SECRET_LOG" as any,
            exitCode: `<script>bad()</script>` as any,
          },
        ],
      },
      {
        ...base.rootCauses[1]!,
        recoveredAtSeq: `<img src=x onerror="seqXss()">` as any,
      },
    ],
  } as unknown as RunAnalysis;

  const html = renderRunReport(malicious);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /<svg\s+onload/i);
  // Literal escaped evidence may contain the word "onerror". Check actual attributes.
  for (const tag of html.match(/<[a-z][^>]*>/gi) ?? []) {
    assert.doesNotMatch(tag.replace(/"[^"]*"|'[^']*'/g, '""'), /\son[a-z]+\s*=/i);
  }
  assert.doesNotMatch(html, /\[object |function toString|NaN|undefined/);
  assert.ok(
    html.includes(
      `&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;img src=x onerror=&quot;pwn()&quot;&gt;`,
    ),
  );

  // Escaped title on diagram card + full untruncated ID in details
  const expectedEscapedLongId =
    "task-very-long-identifier-segment-alpha-beta-gamma-delta-epsilon-0123456789-&quot;quoted&quot;-&lt;tag&gt;";
  assert.ok(html.includes(`title="${expectedEscapedLongId}"`), "diagram card title must be HTML-escaped");
  assert.ok(
    html.includes(`<code class="mono task-id">${expectedEscapedLongId}</code>`),
    "details summary must display full taskId",
  );

  // Summary shows observation gap (missingChunks / truncatedChunks) AND pending worktree cleanup
  assert.match(html, /日志观测缺口 缺失分片 3 \/ 截断分片 1/);
  assert.match(html, /工作树待清理 1 处/);

  for (const forbidden of [
    "LEAKED_BEARER_JWT_999",
    "RAW_STDERR_SECRET_LINE",
    "FREE_TEXT_WORKER_SUMMARY_SHOULD_NOT_RENDER",
    "SECRET_USER_PROMPT_TEXT",
    "SECRET_CMD_TOK",
    "DIFF_WIP_PATCH_SECRET",
    "RAW_LOG_INJECTION_SIGNAL",
    "ARBITRARY_SECRET_LOG",
    "seqXss()",
  ]) {
    assert.equal(html.includes(forbidden), false, `must not leak ${forbidden}`);
  }
  assert.match(html, /非白名单信号/);

  // Responsive 360px/390px and 1280px/1380px desktop layout invariants
  assert.match(html, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(html, /min-width:\s*0/);
  assert.match(html, /\.roadmap-scroll\s*\{[^}]*overflow:\s*auto/);
  assert.match(html, /@media print\s*\{/);

  const relayHtml = renderRunReport(base);
  const stageMatch = relayHtml.match(/class="roadmap-stage" style="width:(\d+)px;height:(\d+)px"/);
  assert.ok(stageMatch, "3-column relay roadmap stage must render");
  const stageW = Number(stageMatch[1]);
  // At 1280px viewport (1264px after scrollbar), .wrap inner is 1232px and #roadmap inner scroll box is ~800px
  assert.ok(stageW <= 780, `3-column stage width ${stageW}px must fit completely inside 1280px desktop panel`);

  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    assert.doesNotMatch(m[1]!, /[<>"'&]|script/i);
  }
  for (const m of html.matchAll(/\bhref="([^"]+)"/g)) {
    assert.match(m[1]!, /^#(?:task|rc)-\d+$/);
  }

  for (const invalid of [
    null,
    undefined,
    "Bearer TOP_SECRET_TOKEN",
    { ok: false, error: "Bearer TOP_SECRET_TOKEN" },
    { ok: true, runId: "   ", token: "TOP_SECRET_TOKEN" },
    { ok: true, runId: "r1", runStatus: "active", generatedAt: Date.now(), token: "TOP_SECRET_TOKEN" },
  ]) {
    assert.throws(
      () => renderRunReport(invalid as unknown as RunAnalysis),
      (err: Error) => {
        assert.doesNotMatch(err.message, /TOP_SECRET_TOKEN/);
        return true;
      },
    );
  }
});

test("renderRunReport handles empty, completed, insufficient-evidence, cyclic, and large-graph fallback states honestly", () => {
  const emptyReport: RunAnalysis = {
    ok: true,
    runId: "run-empty",
    runStatus: "active",
    generatedAt: 1735600000000,
    summary: {
      totalTasks: 0,
      settledTasks: 0,
      failedTasks: 0,
      blockedTasks: 0,
      activeTasks: 0,
      totalDispatches: 0,
      reworkDispatches: 0,
      preemptedDispatches: 0,
      openNeedsYou: 0,
      activeRootCauses: 0,
      recoveredRootCauses: 0,
      lastTransitionSeq: 0,
      startedAt: 1735600000000,
      durationMs: 0,
    },
    tasks: [],
    edges: [],
    rootCauses: [],
  };
  const emptyHtml = renderRunReport(emptyReport);
  assert.match(emptyHtml, /尚未创建任务/);
  assert.match(emptyHtml, /没有可分析的任务记录/);
  assert.doesNotMatch(emptyHtml, /NaN|undefined/);

  const unattributedFail: RunAnalysis = {
    ...emptyReport,
    runId: "run-unknown-fail",
    runStatus: "failed",
    summary: { ...emptyReport.summary, totalTasks: 1, failedTasks: 1 },
    tasks: [
      {
        taskId: "t-only",
        nestedDepth: 0,
        status: "failed",
        dependsOn: [],
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: { dialect: "codex" },
        gate: { configured: false, executed: false },
        dispatches: [],
        createdAt: 1735600000000,
        updatedAt: 1735600000000,
      },
    ],
  };
  const unattributedHtml = renderRunReport(unattributedFail);
  assert.match(unattributedHtml, /证据不足/);
  assert.match(unattributedHtml, /缺少可核验的记录，暂时无法确定原因/);
  const relay = createRelayAnalysis();
  const recovered = relay.rootCauses.find(rc => rc.status === "recovered")!;
  const recoveredHtml = renderRunReport({
    ...relay,
    runStatus: "completed",
    summary: { ...relay.summary, activeRootCauses: 0, recoveredRootCauses: 1 },
    rootCauses: [recovered],
  });
  const summary = recoveredHtml.split('id="roadmap"')[0]!;
  assert.match(summary, /已恢复\s*1\s*项问题/);
  assert.ok(summary.includes(recovered.recoveredByDispatchId!));
  assert.ok(summary.includes("#" + recovered.recoveredAtSeq));
  assert.doesNotMatch(summary, /最近为/);
  const clean = renderRunReport({
    ...relay,
    runStatus: "completed",
    summary: { ...relay.summary, activeRootCauses: 0, recoveredRootCauses: 0 },
    rootCauses: [],
  });
  assert.doesNotMatch(clean, /所有已执行门禁均通过/);

  // Cyclic + duplicate + self-loop edges terminate immediately
  const cyclicTasks: RunTaskAnalysis[] = ["t-a", "t-b", "t-c"].map((id, idx) => ({
    taskId: id,
    nestedDepth: 0,
    status: "ready",
    dependsOn: [`t-${["c", "a", "b"][idx]}`],
    reworkCount: 0,
    maxReworkAttempts: 2,
    requeueCount: 0,
    executor: { dialect: "codex", nodeId: "node-1" },
    gate: { configured: false, executed: false },
    dispatches: [],
    createdAt: 1735600000000,
    updatedAt: 1735600000000,
  }));
  const cyclicHtml = renderRunReport({
    ...emptyReport,
    runId: "run-cycle",
    summary: { ...emptyReport.summary, totalTasks: 3 },
    tasks: cyclicTasks,
    edges: [
      { kind: "depends_on", fromId: "t-b", toId: "t-a" },
      { kind: "depends_on", fromId: "t-b", toId: "t-a" }, // Intentional duplicate.
      { kind: "depends_on", fromId: "t-a", toId: "t-a" },
    ],
  });
  assert.match(cyclicHtml, /检测到循环依赖边/);
  assert.match(cyclicHtml, /<path class="edge-line edge-cycle"/);

  // Large graph (>48 tasks) switches to topological list fallback
  const manyTasks: RunTaskAnalysis[] = Array.from({ length: 52 }, (_, i) => ({
    taskId: `t-bulk-${i}`,
    nestedDepth: 0,
    status: "settled",
    dependsOn: i > 0 ? [`t-bulk-${i - 1}`] : [],
    reworkCount: 0,
    maxReworkAttempts: 1,
    requeueCount: 0,
    executor: { dialect: "codex", nodeId: "node-bulk" },
    gate: { configured: true, executed: true, passed: true, exitCode: 0 },
    dispatches: [],
    createdAt: 1735600000000,
    updatedAt: 1735600000000,
  }));
  const largeHtml = renderRunReport({
    ...emptyReport,
    runId: "run-large",
    runStatus: "completed",
    summary: { ...emptyReport.summary, totalTasks: 52, settledTasks: 52 },
    tasks: manyTasks,
  });
  assert.match(largeHtml, /大图拓扑列表回退模式/);
  assert.match(largeHtml, /全部任务已完成/);
});

test("incomplete log chunks warning and terminal control-character sanitization", () => {
  const analysis = createRelayAnalysis();
  analysis.tasks[1]!.dispatches[1]!.logSummary.missingChunks = 4;
  analysis.tasks[1]!.dispatches[1]!.logSummary.truncatedChunks = 2;

  const html = renderRunReport(analysis);
  assert.match(html, /检测到日志观测缺口，缺失分片 4 个、截断分片 2 个/);
  assert.match(html, /日志观测缺口 缺失分片 4 \/ 截断分片 2/);
  assert.match(html, /stdout 5 片 \(640 B\) \/ stderr 3 片 \(320 B\)/);

  const text = formatRunAnalysis(analysis);
  assert.match(text, /日志完整性: 证据不完整（缺失分片 4，截断分片 2）/);
  assert.match(text, /日志统计=stdout:7\/stderr:3 \| 日志证据不完整\(缺失分片=4,截断分片=2\)/);

  // Control character injection in terminal formatters
  analysis.runId = "run-\u001b[31m42\u0007";
  analysis.tasks[0]!.taskId = "task-\r\nFAKE_LINE\u0000-auth";
  analysis.tasks[1]!.dispatches[1]!.logSummary.signals[0]!.code = "typecheck_error\u001b[2J" as any;
  analysis.rootCauses[0]!.remediation = "第一行建议\r\n\u001b[32m第二行注入\u009b0m";

  const cleanedAnalysisText = formatRunAnalysis(analysis);
  assert.doesNotMatch(cleanedAnalysisText, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  assert.match(cleanedAnalysisText, /运行分析: run-42/);
  assert.match(cleanedAnalysisText, /任务 task- FAKE_LINE-auth:/);

  const dirtyGraph: RunStateGraph = {
    ok: true,
    runId: "run-\u001b[31mgraph",
    runStatus: "active",
    after: 0,
    limit: 10,
    nextSeq: 1,
    hasMore: false,
    transitions: [
      {
        seq: 1,
        type: "dispatch",
        taskId: "t-\u00071",
        dispatchId: "d-\r\n1",
        nodeId: "node-\u001b[33m1",
        from: null,
        to: "working\u0000",
        trigger: "dispatch.started\r\nSPOOF",
        timestamp: 1735600000000,
        evidence: [],
      },
    ],
  };
  const cleanedGraphText = formatRunStateGraph(dirtyGraph);
  assert.doesNotMatch(cleanedGraphText, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  assert.match(cleanedGraphText, /状态演进图: run-graph/);
  assert.match(cleanedGraphText, /触发=dispatch\.started SPOOF/);
});

test("CLI analyze run --html, flag mutual exclusion, --after/--limit negative validation, and token isolation", async (t) => {
  const home = tempHome(t);
  const sample = createRelayAnalysis();
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/auth/dev-token") {
      return res.end(JSON.stringify({ ok: true, token: "minted-dev-secret-jwt" }));
    }
    if (req.url === "/api/orchestration/runs/run-h01-relay/analysis") {
      return res.end(JSON.stringify(sample));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, code: "NOT_FOUND" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const gatewayUrl = `http://127.0.0.1:${addr.port}`;
  t.after(() => server.close());

  const nodeSecret = "paired-node-bridge-secret-999";
  saveCredentials(
    {
      nodeId: "node-mac-01",
      tenantId: "tenant-1",
      nodeToken: nodeSecret,
      gatewayHttpUrl: gatewayUrl,
      gatewayWsUrl: `ws://127.0.0.1:${addr.port}/ws/node-bridge`,
      pairedAt: Date.now(),
    },
    home,
  );

  const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));
  const runCli = (args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AIFC_NODE_HOME: home };
    delete env.AIFC_AUTH_TOKEN;
    delete env.AIFC_GATEWAY_HTTP_URL;
    delete env.AIFC_RUN_ID;
    delete env.AIFC_TASK_ID;
    delete env.AIFC_DISPATCH_ID;
    return execFileAsync(process.execPath, [cliPath, ...args], { env });
  };

  const { stdout, stderr } = await runCli(["analyze", "run", "run-h01-relay", "--html"]);
  assert.match(stdout, /^<!DOCTYPE html><html lang="zh-CN">/);
  assert.match(stdout, /run-h01-relay/);
  assert.doesNotMatch(stdout + stderr, /minted-dev-secret-jwt|paired-node-bridge-secret-999/);

  const secretJwt = "explicit-cli-secret-jwt-777";
  const assertCliFail = async (args: string[], pattern: RegExp) => {
    await assert.rejects(
      runCli(args),
      (err: Error & { code: number; stdout: string; stderr: string }) => {
        assert.equal(err.code, 1);
        assert.match(err.stderr, pattern);
        assert.doesNotMatch(err.stdout + err.stderr, new RegExp(`${secretJwt}|${nodeSecret}`));
        return true;
      },
    );
  };

  await assertCliFail(
    ["analyze", "run", "run-h01-relay", "--html", "--json", "--token", secretJwt],
    /--html and --json/,
  );
  await assertCliFail(
    ["analyze", "graph", "run-h01-relay", "--html", "--token", secretJwt],
    /only supported for analyze run/,
  );
  await assertCliFail(
    ["analyze", "graph", "run-h01-relay", "--after", "-1", "--token", secretJwt],
    /--after/,
  );
  await assertCliFail(
    ["analyze", "graph", "run-h01-relay", "--limit", "-1", "--token", secretJwt],
    /--limit/,
  );
});
