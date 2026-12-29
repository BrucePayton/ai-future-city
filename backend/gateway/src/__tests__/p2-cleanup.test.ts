import assert from "node:assert/strict";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { AssistantConfigStore } from "../assistants/assistant-config.js";
import { HiddenAssistantIds, DelistedAssistantIds } from "../assistants/assistant-list-state.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { SqliteAssetsStore } from "../db/assets-store.js";
import { DeviceManager } from "../devices/device-manager.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { createHttpServer } from "../server/http-server.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

async function listen(t: TestContext, server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

const jwtSecret = "cleanup-test-only";

async function gateway(t: TestContext, knowledgeServiceUrl = "", mode: "compat" | "enforce" = "compat") {
  const assetsStore = new SqliteAssetsStore(":memory:");
  const orchestration = new OrchestrationRuntimeEngine({ seedDefaultRun: false, autoStartScheduler: false });
  await orchestration.init();
  t.after(() => { orchestration.dispose(); assetsStore.close(); });
  const server = createHttpServer({
    devices: new DeviceManager([{ id: "tester", kind: "openclaw", status: "online", lastSeenAt: Date.now() }]),
    sessions: new SessionStore([]),
    openClaw: new OpenClawGatewayService({ enabled: false, requestTimeoutMs: 1000, mode: "local", assistantId: "tester", defaultAgentId: "default" }),
    assistantConfig: new AssistantConfigStore(),
    trainingProgress: new TrainingProgressStore(),
    trainingSessions: new TrainingSessionStore(),
    hiddenIds: new HiddenAssistantIds(), delistedIds: new DelistedAssistantIds(),
    orchestration, assetsStore, knowledgeServiceUrl, auth: { mode, jwtSecret, nodeEnv: "test" },
  });
  const base = await listen(t, server);
  async function request(path: string, body?: unknown) {
    const response = await fetch(base + path, body ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : {});
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  }
  const train = (path: string, body: unknown) => request("/api/assistants/tester/training/" + path, body);
  return { base, orchestration, request, train };
}

test("training checks stored MCP transport, status, references and input without executing", async t => {
  const { train, request } = await gateway(t);
  const { asset } = await request("/api/assets/mcp", {
    namespace: "qa", name: "search", transport: "stdio", command: "search", envRefs: ["SEARCH_KEY"],
  });
  const toolId = asset.id;
  const schema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
  await train("exec/inject", { toolId, schema: JSON.stringify(schema) });
  const result = await train("exec/test", { toolId, input: { query: "example" } });
  assert.equal(result.passed, true);
  assert.equal(result.report.mode, "dry-run");
  assert.deepEqual(result.report.checks, { registered: true, active: true, transport: true, envRefs: true, schema: true });
  assert.doesNotMatch(JSON.stringify(result), /placeholder|SEARCH_KEY/);
  const invalid = await train("exec/test", { toolId, input: { query: 2 } });
  assert.equal(invalid.passed, false);
  assert.match(invalid.error, /schema/);
  const unknown = await train("exec/test", { toolId: "web_search" });
  assert.equal(unknown.passed, false);
  assert.match(unknown.error, /未注册/);
  const skill = await request("/api/assets/skills", {
    namespace: "qa", name: "review", contentMd: "# Review", status: "deprecated",
  });
  assert.match((await train("exec/test", { toolId: skill.asset.id })).error, /active/);
});

const messages = [
  { role: "user", content: "验证测试" },
  { role: "assistant", content: "验证测试结果如下，修改已完成。执行以下命令检查项目类型与编译结果，预期全部通过。\n`pnpm typecheck && pnpm build` passed exitCode=0" },
];

test("chat scores four dimensions locally and falls back after HTTP failure", async t => {
  const url = await listen(t, http.createServer((_, res) => res.writeHead(503).end()));
  for (const endpoint of ["", url]) {
    const { train } = await gateway(t, endpoint);
    const result = await train("chat/evaluate", { messages });
    assert.equal(result.source, "local");
    assert.deepEqual(result.breakdown, { completeness: 21, gateEvidence: 25, constraintAdherence: 25, actionability: 25 });
    assert.equal(result.score, 96);
    assert.equal(result.passed, true);
  }
});

test("chat forwards the current exchange to the evaluation endpoint", async t => {
  let received;
  const url = await listen(t, http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    received = [req.method, req.url, JSON.parse(body)];
    res.end(JSON.stringify({ ok: true, score: 65, passed: false, suggestions: [],
      breakdown: { completeness: 10, gateEvidence: 10, constraintAdherence: 20, reworkEfficiency: 25 } }));
  }));
  const { train } = await gateway(t, url);
  const result = await train("chat/evaluate", { messages });
  assert.deepEqual(received, ["POST", "/evaluation/assistant", {
    assistant_id: "tester", prompt: messages[0].content, response: messages[1].content, required_constraints: [],
  }]);
  assert.equal(result.score, 65);
  assert.equal(result.passed, false);
  assert.equal(result.source, "knowledge-service");
});

test("analysis previews planRun dependencies and gates without creating a run", async t => {
  const { train, orchestration } = await gateway(t);
  const goal = "实现导出接口";
  const result = await train("task/analyze", { taskDescription: goal });
  assert.equal(orchestration.listRuns().length, 0);
  const plan = await orchestration.planRun("training", { goal, repoRoot: "ai-future-city" });
  assert.deepEqual(result.subtasks, plan.plannedTasks.map(task => ({
    id: task.taskId, description: task.spec.target, dependsOn: task.dependsOn, gateCommand: task.spec.gateCommand,
  })));
  assert.ok(result.subtasks[1].dependsOn.includes(result.subtasks[0].id));
  assert.match(result.subtasks[1].gateCommand, /typecheck/);
});

test("queue isolates tenants and counts before status filtering and pagination", async t => {
  const { request, orchestration, base } = await gateway(t);
  await orchestration.planRun("run-alpha", { goal: "first", repoRoot: "app" });
  await orchestration.planRun("run-beta", { goal: "second", repoRoot: "app", tenantId: "other" });
  const path = "/api/orchestration/queue";
  const all = await request(path + "?tenantId=other");
  assert.equal(all.ok, true);
  assert.equal(all.items.length, 3);
  assert.deepEqual(all.stats, { total: 3, ready: 1, dispatched: 0, needsYou: 0, settled: 0, failed: 0 });
  assert.equal(all.availableIdleNodes, 0);
  const ready = await request(path + "?status=ready");
  assert.equal(ready.items.length, 1);
  assert.equal(ready.items[0].runId, "run-alpha");
  assert.equal(ready.items[0].nodeId, null);
  assert.deepEqual(ready.stats, all.stats);
  assert.deepEqual((await request(path + "?limit=1&offset=1")).items, all.items.slice(1, 2));
  const dispatch = await orchestration.startDispatch({
    runId: "run-alpha", taskId: ready.items[0].taskId, allowSimulated: true,
  });
  const busy = await request(path + "?status=dispatched");
  assert.equal(busy.stats.ready, 0);
  assert.equal(busy.stats.dispatched, 1);
  assert.equal(busy.items[0].activeDispatchId, dispatch.dispatchId);
  assert.equal((await fetch(base + path + "?limit=-1")).status, 400);
});

test("queue requires a valid token in enforce mode and uses its tenant", async t => {
  const { base, orchestration } = await gateway(t, "", "enforce");
  await orchestration.planRun("run-private", { tenantId: "team", goal: "private", repoRoot: "app" });
  const url = base + "/api/orchestration/queue?tenantId=team";
  assert.equal((await fetch(url)).status, 401);
  for (const tenantId of ["team", "another"]) {
    const { token } = signJwtHs256({ tenantId }, jwtSecret);
    const response = await fetch(url, { headers: { Authorization: "Bearer " + token } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).stats.total, tenantId === "team" ? 3 : 0);
  }
});
