import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createGitPr } from "../services/git-pr-service.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

import { AssistantConfigStore } from "../assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { SqliteAssetsStore } from "../db/assets-store.js";
import { SqliteExperienceStore } from "../db/experience-store.js";
import { SqliteMetricsStore } from "../db/metrics-store.js";
import { SqliteOrchestrationStore } from "../db/orchestration-store.js";
import { DeviceManager } from "../devices/device-manager.js";
import { InboundOpenClawRegistry } from "../openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { createHttpServer } from "../server/http-server.js";
import {
  attachNodeBridgeWs,
  NodeBridgeRegistry,
} from "../server/node-bridge-ws.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { ProjectSpaceStore } from "../db/project-space-store.js";

async function gateway(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "r1-"));
  const path = join(dir, "gateway.sqlite");
  const projectSpaceStore = new ProjectSpaceStore(path);
  const store = new SqliteOrchestrationStore(path);
  const assetsStore = new SqliteAssetsStore(":memory:");
  const metricsStore = new SqliteMetricsStore(":memory:");
  const experienceStore = new SqliteExperienceStore(":memory:");
  for (const s of [
    projectSpaceStore,
    store,
    assetsStore,
    metricsStore,
    experienceStore,
  ])
    await s.init();
  const nodeBridge = new NodeBridgeRegistry({
    projectSpaceStore,
    store,
    validTokens: new Set(["shared"]),
    autoStartSweep: false,
  });
  const orchestration = new OrchestrationRuntimeEngine({
    projectSpaceStore,
    store,
    assetsStore,
    nodeBridge,
    seedDefaultRun: false,
  });
  await orchestration.init();
  const openClaw = new OpenClawGatewayService({
    enabled: false,
    mode: "local",
    inboundRegistry: new InboundOpenClawRegistry(new Set()),
    assistantId: "test",
    defaultAgentId: "test",
    requestTimeoutMs: 2000,
  });
  const jwtSecret = "r1-test-secret";
  const server = createHttpServer({
    projectSpaceStore,
    orchestration,
    orchestrationStore: store,
    assetsStore,
    metricsStore,
    experienceStore,
    nodeBridge,
    openClaw,
    devices: new DeviceManager([]),
    sessions: new SessionStore([]),
    assistantConfig: new AssistantConfigStore(),
    trainingProgress: new TrainingProgressStore(),
    trainingSessions: new TrainingSessionStore(),
    hiddenIds: new HiddenAssistantIds(),
    delistedIds: new DelistedAssistantIds(),
    auth: { mode: "enforce", jwtSecret },
  });
  attachNodeBridgeWs({ server, path: "/ws/node-bridge", registry: nodeBridge });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  t.after(async () => {
    orchestration.dispose();
    nodeBridge.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const s of [
      projectSpaceStore,
      store,
      assetsStore,
      metricsStore,
      experienceStore,
    ])
      s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function api(
    route: string,
    method = "GET",
    body?: unknown,
    status = 200,
    tenantId = "alpha",
  ) {
    const response = await fetch(base + "/api/" + route, {
      method,
      headers: tenantId
        ? {
            Authorization:
              "Bearer " + signJwtHs256({ tenantId }, jwtSecret).token,
          }
        : {},
      body: JSON.stringify(body),
    });
    const data = (await response.json()) as any;
    assert.equal(response.status, status, route + " " + (data.error ?? ""));
    return data;
  }
  async function pair(ids?: string[], nodeId = "runner") {
    const { code, joinCommand } = await api("nodes/pairing-codes", "POST", {
      allowedProjectIds: ids,
      label: "desk",
    });
    assert.match(code, /^\d{6}$/);
    assert.equal(
      joinCommand,
      "aifc-node join --server " + base + " --code " + code,
    );
    const request = { code, nodeId, hostname: "host" };
    const result = await api("nodes/pair", "POST", request, 200, "");
    await api("nodes/pair", "POST", request, 410, "");
    assert.equal(result.tenantId, "alpha");
    return result;
  }
  return { api, path, pair, nodeBridge, orchestration, projectSpaceStore };
}

async function connect(
  credential: any,
  deny = false,
  repoRoots: string[] = [],
) {
  const { nodeId, tenantId, nodeToken, gatewayWsUrl } = credential;
  const ws = new WebSocket(gatewayWsUrl);
  const frame = async () =>
    JSON.parse((await once(ws, "message"))[0].toString());
  assert.equal((await frame()).event, "node.bridge.ready");
  ws.send(
    JSON.stringify({
      type: "node.register",
      nodeId,
      tenantId,
      token: nodeToken,
      hostname: "host",
      hostType: "aifc-node",
      repoRoots,
      capabilities: {
        dialects: ["codex"],
        supportsWorktree: true,
        sandboxBackends: ["process-guarded"],
        maxConcurrentSlots: 2,
        supportsEphemeralMirror: true,
        os: "linux",
        arch: "x64",
        detectedAgents: [
          {
            dialect: "codex",
            binary: "codex",
            available: true,
            supportsNonInteractive: true,
          },
        ],
      },
    }),
  );
  const ack = await frame();
  if (deny) {
    assert.equal(ack.code, "UNAUTHORIZED");
    assert.equal((await once(ws, "close"))[0], 4001);
  } else assert.equal(ack.type, "node.register_ok");
  return ws;
}

const input = {
  slug: "orders",
  name: "Orders",
  repoUrl: "file:///tmp/orders.git",
};

const expert = {
  name: "Reviewer",
  slug: "review",
  role: "qa_reviewer",
  dialect: "codex",
};
test("tenant-scoped bot CRUD, atomic multi-document CAS, redaction and primary replacement", async (t) => {
  const { api } = await gateway(t);
  await api("bots", "GET", undefined, 401, "");
  const { bot } = await api("bots", "POST", {
    ...expert,
    soulMd: "# Review\n\n" + "审".repeat(130),
    memoryMd: "token=secret\n\nline\n",
  });
  assert.equal(bot.specialty, "审".repeat(119) + "…");
  assert.equal(bot.memoryLineCount, 3);
  assert.equal(bot.memoryMd, "token=[REDACTED]\n\nline\n");
  await api("bots", "POST", expert, 409);
  const route = "bots/" + bot.botId;
  await api(route, "GET", undefined, 404, "beta");
  await api(route, "PATCH", { memoryMd: "overwrite" }, 400);
  await api(route + "/sync", "POST", { memoryMd: "missing revision" }, 400);
  const { bundle } = await api(route + "/sync", "POST", {
    soulMd: "## H\nExpert",
    expectedSoulRevision: 1,
    topics: [{ topic: "csv", contentMd: "Bearer hidden" }],
  });
  assert.equal(bundle.bot.specialty, "Expert");
  assert.equal(bundle.topics[0].contentMd, "Bearer [REDACTED]");
  const conflict = await api(
    route + "/sync",
    "POST",
    {
      soulMd: "lost",
      expectedSoulRevision: 1,
      memoryMd: "lost",
      expectedMemoryRevision: 1,
      topics: [{ topic: "csv", contentMd: "lost" }],
    },
    409,
  );
  assert.deepEqual(conflict.conflictFields, ["soulMd", "topics.csv"]);
  assert.deepEqual(conflict.bundle, bundle);
  assert.deepEqual((await api(route + "/home")).bundle, bundle);
  const { project } = await api("projects", "POST", input);
  const members = "projects/" + project.projectId + "/bots";
  const other = (await api("bots", "POST", { ...expert, slug: "other" })).bot;
  for (const b of [bot, other])
    await api(members, "POST", { botId: b.botId, isPrimaryQaReviewer: true });
  const bindings = (await api(members)).bindings;
  assert.deepEqual(
    bindings.filter((b: any) => b.isPrimaryQaReviewer).map((b: any) => b.botId),
    [other.botId],
  );
  await api(route, "DELETE", undefined, 409);
  await api(members + "?botId=" + bot.botId, "DELETE");
  await api(members + "/" + bot.botId, "DELETE");
  await api(route, "DELETE");
  await api(route, "GET", undefined, 404);
});
function respond(ws: WebSocket) {
  const frames: any[] = [];
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type !== "req") return;
    frames.push(frame);
    const result =
      frame.method === "worktree.provision"
        ? {
            branchName: frame.params.branchName,
            worktreePath: "/tmp/task",
            headSha: "123",
          }
        : frame.method === "dispatch.execute"
          ? { accepted: true, sessionId: "s" }
          : frame.method === "worktree.publish_branch"
            ? {
                pushed: true,
                headSha: "456",
                remoteBranch: frame.params.remoteBranch,
                prTitle: "title",
                prBody: "body",
              }
            : { cleaned: true };
    ws.send(JSON.stringify({ type: "res", id: frame.id, ok: true, result }));
  });
  return frames;
}
test("offline primary routes to backup, bounded home, paused rejection, verified writeback", async (t) => {
  const { api, pair, orchestration, path, nodeBridge } = await gateway(t);
  const skill = async (name: string) =>
    (
      await api(
        "assets/skills",
        "POST",
        {
          namespace: "test",
          name,
          description: "test",
          contentMd: "# Instructions",
        },
        201,
      )
    ).asset.id;
  const a = await skill("project"),
    b = await skill("bot"),
    c = await skill("task");
  const {
    project: { projectId },
  } = await api("projects", "POST", { ...input, defaultSkillIds: [a] });
  const primary = await pair([projectId], "primary");
  const ws = await connect(await pair([projectId]));
  const frames = respond(ws);
  const memoryMd = Array.from({ length: 202 }, (_, i) => "line-" + i).join(
    "\n",
  );
  const { bot } = await api("bots", "POST", {
    ...expert,
    skillIds: [a, b],
    primaryNodeId: "primary",
    backupNodeIds: ["runner"],
    soulMd: "Review carefully",
    memoryMd,
  });
  const route = "projects/" + projectId;
  await api(route + "/bots", "POST", { botId: bot.botId });
  const [member] = (await api(route + "/roster")).roster;
  assert.equal(member.activeTargetNodeId, "runner");
  assert.equal(member.availability, "idle_ready");
  assert.ok(!("soulMd" in member));
  const snap = await api("orchestration/runs", "POST", {
    projectId,
    title: "ship",
    autoSchedule: true,
    tasks: [
      {
        title: "review",
        mountedAssetIds: { skillIds: [b, c] },
        assignedBotAddress: "@bot:review",
      },
    ],
  });
  const d = snap.dispatches[0];
  assert.equal(d.routedViaFailover, true);
  assert.equal(d.assignedBotId, bot.botId);
  assert.equal(d.assignedBotAddress, "bot:review");
  const exec = frames.find((f) => f.method === "dispatch.execute").params;
  assert.deepEqual(
    exec.mountedAssets.skills.map((s: any) => s.id).sort(),
    [a, b, c].sort(),
  );
  assert.equal(exec.mountedBotHome.memoryMd.split("\n").length, 200);
  assert.match(exec.prompt, /Review carefully/);
  assert.match(exec.prompt, /2 more lines omitted/);
  assert.doesNotMatch(exec.prompt, /line-200/);
  await orchestration.completeDispatch({
    dispatchId: d.dispatchId,
    gatePassed: true,
    gateCommand: "verify",
    commitSha: "456",
    summary: "done token=private",
  });
  const saved = (await api("bots/" + bot.botId)).bot;
  assert.equal(
    saved.memoryMd,
    "done token=[REDACTED] · from: run:" + snap.run.runId + "\n" + memoryMd,
  );
  const store = new SqliteOrchestrationStore(path);
  const engine = new OrchestrationRuntimeEngine({
    store,
    seedDefaultRun: false,
  });
  try {
    const restored = engine.getRunSnapshot(snap.run.runId)!;
    assert.equal(restored.dispatches[0].assignedBotId, bot.botId);
    assert.equal(restored.tasks[0].routedViaFailover, true);
  } finally {
    engine.dispose();
    store.close();
  }
  const first = await connect(primary);
  assert.equal(
    (await api(route + "/roster")).roster[0].activeTargetNodeId,
    "primary",
  );
  nodeBridge.acquireSlot("primary", "slot1");
  nodeBridge.acquireSlot("primary", "slot2");
  assert.equal(
    (await api(route + "/roster")).roster[0].activeTargetNodeId,
    "runner",
  );
  const manual = await api("orchestration/runs", "POST", {
    projectId,
    title: "manual",
    tasks: [{ title: "test" }],
  });
  const endpoint = "orchestration/runs/" + manual.run.runId + "/dispatches";
  const request = { taskId: manual.tasks[0].taskId, assignedBotId: bot.botId };
  const { dispatch } = await api(endpoint, "POST", request);
  assert.equal(dispatch.nodeId, "runner");
  assert.equal(dispatch.routedViaFailover, true);
  await api(route + "/bots/" + bot.botId, "DELETE");
  await api("bots/" + bot.botId, "DELETE", undefined, 409);
  await api(route + "/bots", "POST", { botId: bot.botId });
  await api("bots/" + bot.botId, "PATCH", { paused: true });
  first.close();
  await api(
    "orchestration/runs/" + manual.run.runId + "/dispatches",
    "POST",
    { taskId: manual.tasks[0].taskId, assignedBotId: bot.botId },
    409,
  );
  ws.close();
});
for (const provider of ["github", "gitlab", "gitea"]) {
  test(
    provider +
      " branch publication creates a review via HTTP and persists its receipt",
    async (t) => {
      const { api, pair, orchestration, path } = await gateway(t);
      const lab = provider === "gitlab";
      const requests: any[] = [];
      const link =
        "https://git.example/team/orders/" +
        (lab ? "-/merge_requests" : "pull") +
        "/42";
      let failure = false;
      let existing: unknown[] = [];
      const remote = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        requests.push({
          url: req.url,
          method: req.method,
          body: raw ? JSON.parse(raw) : null,
          auth: req.headers[lab ? "private-token" : "authorization"],
        });
        res.writeHead(failure ? 503 : 200, {
          "content-type": "application/json",
        });
        res.end(
          JSON.stringify(
            failure
              ? "private-value"
              : req.method === "GET"
                ? existing
                : lab
                  ? { iid: 42, id: 100, web_url: link }
                  : { number: 42, html_url: link },
          ),
        );
      });
      remote.listen(0, "127.0.0.1");
      await once(remote, "listening");
      const addr = remote.address();
      assert.ok(addr && typeof addr !== "string");
      const config = {
        repoUrl: "https://git.example/team/orders.git",
        gitApiBaseUrl: "http://127.0.0.1:" + addr.port + "/api",
        gitTokenEnvRef: "R1_TEST_ACCESS",
        autoCreatePr: true,
        gitProvider: provider,
        gitRepoPath: "team/orders",
      };
      const env = {
        NODE_ENV: "test",
        R1_TEST_ACCESS: "private-value",
        AIFC_GIT_PR_ALLOWLIST: JSON.stringify([
          { tenantId: "alpha", ...config },
        ]),
      };
      for (const [key, value] of Object.entries(env)) {
        const prior = process.env[key];
        process.env[key] = value;
        t.after(() => {
          if (prior === undefined) delete process.env[key];
          else process.env[key] = prior;
        });
      }
      t.after(() => {
        remote.close();
      });
      await api(
        "projects",
        "POST",
        { ...input, ...config, gitTokenEnvRef: "HOME" },
        400,
      );
      const { project } = await api("projects", "POST", {
        ...input,
        ...config,
      });
      const ws = await connect(await pair([project.projectId]));
      const frames = respond(ws);
      const snap = await api("orchestration/runs", "POST", {
        projectId: project.projectId,
        title: "publish",
        publishBranch: true,
        baseBranch: "trunk",
        autoSchedule: true,
        tasks: [{ title: "ship", preferredDialect: "codex" }],
      });
      const done = await orchestration.completeDispatch({
        dispatchId: snap.dispatches[0].dispatchId,
        gatePassed: true,
        gateCommand: "verify",
        commitSha: "456",
        summary: "done",
      });
      const receipt = done.tasks[0].receipt!;
      assert.equal(receipt.prState, "opened");
      assert.equal(receipt.prNumber, 42);
      assert.equal(receipt.prUrl, link);
      assert.equal(receipt.prProvider, provider);
      const source = frames.find((f) => f.method === "worktree.publish_branch")
        .params.remoteBranch;
      assert.equal(requests[0].method, "GET");
      assert.deepEqual(requests[1], {
        method: "POST",
        url: lab
          ? "/api/projects/team%2Forders/merge_requests"
          : "/api/repos/team/orders/pulls",
        auth: lab
          ? "private-value"
          : (provider === "github" ? "Bearer " : "token ") + "private-value",
        body: lab
          ? {
              source_branch: source,
              target_branch: "trunk",
              title: "title",
              description: "body",
            }
          : { head: source, base: "trunk", title: "title", body: "body" },
      });
      assert.ok(
        !JSON.stringify([receipt, frames, project]).includes("private-value"),
      );
      const store = new SqliteOrchestrationStore(path);
      try {
        assert.equal(
          store
            .loadAllSync()
            .tasks.find((task) => task.taskId === snap.tasks[0].taskId)?.receipt
            ?.prUrl,
          link,
        );
      } finally {
        store.close();
      }
      const audit = await api(
        "metrics/audit-logs?category=dispatch&runId=" + snap.run.runId,
      );
      assert.ok(
        audit.items.some((entry: any) => entry.action === "git.pr_opened"),
      );
      existing = [
        lab
          ? {
              state: "opened",
              iid: 42,
              web_url: link,
              source_branch: source,
              target_branch: "trunk",
              source_project_id: 1,
              target_project_id: 1,
            }
          : {
              state: "open",
              number: 42,
              html_url: link,
              head: { ref: source, repo: { full_name: "team/orders" } },
              base: { ref: "trunk" },
            },
      ];
      assert.equal(
        (await createGitPr(project, source, "trunk", "title", "body")).prState,
        "opened",
      );
      assert.equal(requests.length, 3);
      failure = true;
      const retry = await api("orchestration/runs", "POST", {
        projectId: project.projectId,
        title: "failure",
        publishBranch: true,
        autoSchedule: true,
        tasks: [{ title: "ship", preferredDialect: "codex" }],
      });
      const completed = await orchestration.completeDispatch({
        dispatchId: retry.dispatches[0].dispatchId,
        gatePassed: true,
        gateCommand: "verify",
        commitSha: "456",
        summary: "done",
      });
      assert.equal(completed.tasks[0].receipt?.prState, "failed");
      assert.equal(completed.tasks[0].status, "settled");
      assert.ok(completed.tasks[0].receipt?.publishedBranch);
      assert.equal(completed.tasks[0].receipt?.gatePassed, true);
      const failed = await createGitPr(
        project,
        source,
        "trunk",
        "title",
        "body",
      );
      assert.equal(failed.prState, "failed");
      assert.doesNotMatch(JSON.stringify(failed), /private-value/);
      delete process.env.R1_TEST_ACCESS;
      assert.deepEqual(
        await createGitPr(project, source, "trunk", "title", "body"),
        { prState: "draft_only" },
      );
      ws.close();
    },
  );
}

test("SQLite migration preserves pre-R1 projects and can run twice", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "r1-migration-"));
  const path = join(dir, "old.sqlite");
  const store = new ProjectSpaceStore(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await store.init();
  const project = await store.saveProject("alpha", input);
  const db = new DatabaseSync(path);
  try {
    for (const col of [
      "git_provider",
      "git_api_base_url",
      "git_repo_path",
      "git_token_env_ref",
      "auto_create_pr",
    ])
      db.exec("ALTER TABLE project_spaces DROP COLUMN " + col);
  } finally {
    db.close();
  }
  await store.init();
  await store.init();
  assert.deepEqual(await store.getProject("alpha", project.projectId), project);
});
