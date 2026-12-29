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
import { DatabaseSync } from "node:sqlite";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { ProjectSpaceStore } from "../db/project-space-store.js";
import { pickBestNode } from "../collaboration/scheduler.js";

async function gateway(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "p3a-"));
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
  const jwtSecret = "p3a-test-secret";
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
  async function pair(ids?: string[]) {
    const { code, joinCommand } = await api("nodes/pairing-codes", "POST", {
      allowedProjectIds: ids,
      label: "desk",
    });
    assert.match(code, /^\d{6}$/);
    assert.equal(
      joinCommand,
      "aifc-node join --server " + base + " --code " + code,
    );
    const request = { code, nodeId: "runner", hostname: "host" };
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
test("project CRUD, tenant isolation, planning, archive and SQLite reopen", async (t) => {
  const { api, path } = await gateway(t);
  await api("projects", "GET", undefined, 401, "");
  await api(
    "projects",
    "POST",
    { ...input, repoUrl: "https://user:pass@example.com/repo" },
    400,
  );
  const { project: p } = await api("projects", "POST", input);
  const route = "projects/" + p.projectId;
  assert.equal(p.defaultBranch, "main");
  await api("projects", "POST", input, 409);
  await api(route, "GET", undefined, 404, "beta");
  await api(route, "PATCH", {
    defaultBranch: "trunk",
    defaultGateCommand: "verify",
    defaultSkillIds: ["s"],
  });
  assert.equal((await api(route)).project.defaultBranch, "trunk");
  const plan = await api("orchestration/runs/plan-test/plan", "POST", {
    goal: "test",
    projectId: p.projectId,
  });
  assert.equal(plan.plannedTasks[0].spec.gateCommand, "verify");
  assert.equal(plan.snapshot.run.baseBranch, "trunk");
  const first = await api(route, "DELETE");
  assert.deepEqual(await api(route, "DELETE"), first);
  assert.equal((await api("projects?status=active")).projects.length, 0);
  await api(
    "orchestration/runs",
    "POST",
    { title: "blocked", projectId: p.projectId },
    409,
  );
  await api(
    "orchestration/runs/plan-test/plan",
    "POST",
    { goal: "blocked" },
    409,
  );
  const reopened = new ProjectSpaceStore(path);
  try {
    await reopened.init();
    assert.deepEqual(await reopened.listProjects("alpha", "archived"), [
      first.project,
    ]);
  } finally {
    reopened.close();
  }
});

test(
  "atomic redemption, expiry, token hashes, revocation and no global fallback",
  { timeout: 12000 },
  async (t) => {
    const { api, pair, path, projectSpaceStore: store } = await gateway(t);
    await api("nodes/pairing-codes", "POST", {}, 401, "");
    const creds = await pair([]);
    const db = new DatabaseSync(path);
    t.after(() => db.close());
    const row = db.prepare("select * from node_credentials").get()!;
    assert.equal(String(row.token_hash).length, 64);
    assert.ok(!JSON.stringify(row).includes(creds.nodeToken));
    const { code } = await store.createPairingCode("alpha", {});
    const attempts = await Promise.allSettled(
      ["a", "b"].map((nodeId) =>
        store.pair({ code, nodeId, hostname: "host" }),
      ),
    );
    assert.equal(attempts.filter((x) => x.status === "fulfilled").length, 1);
    const exp = await store.createPairingCode("alpha", {});
    db.prepare("UPDATE node_pairing_codes SET expires_at=0 WHERE code=?").run(
      exp.code,
    );
    await api(
      "nodes/pair",
      "POST",
      { code: exp.code, hostname: "late" },
      410,
      "",
    );
    await connect({ ...creds, tenantId: "beta" }, true);
    const ws = await connect(creds);
    const fresh = await api("nodes/pairing-codes", "POST", {});
    await api(
      "nodes/pair",
      "POST",
      { code: fresh.code, nodeId: "runner", hostname: "host" },
      409,
      "",
    );
    const other = await api(
      "nodes/pair",
      "POST",
      { code: fresh.code, hostname: "host" },
      200,
      "",
    );
    assert.notEqual(other.nodeId, creds.nodeId);
    const { credentials } = await api("nodes/credentials");
    assert.ok(
      credentials.some((c: any) => c.nodeId === "runner" && c.lastUsedAt),
    );
    assert.ok(!JSON.stringify(credentials).includes(creds.nodeToken));
    const { nodes } = await api("nodes");
    assert.equal(nodes[0].os, "linux");
    assert.equal(nodes[0].arch, "x64");
    assert.equal(nodes[0].capabilities.detectedAgents[0].dialect, "codex");
    const closed = once(ws, "close");
    await api("nodes/runner/revoke", "POST", {}, 404, "beta");
    const revoked = await api("nodes/runner/revoke", "POST");
    await closed;
    assert.ok(revoked.credential.revoked && revoked.credential.lastUsedAt);
    assert.deepEqual(await api("nodes/runner/revoke", "POST"), revoked);
    assert.equal((await api("nodes")).nodes[0].credentialRevoked, true);
    const audit = await api("metrics/audit-logs?category=node");
    assert.ok(
      audit.items.some(
        (item: any) =>
          item.action === "node.revoked" && item.nodeId === "runner",
      ),
    );
    await connect(creds, true);
    await connect({ ...creds, nodeToken: "shared" }, true);
  },
);

test(
  "mirror placement, project context and assets, verified publication before cleanup and restart",
  { timeout: 15000 },
  async (t) => {
    const { api, pair, path, nodeBridge, orchestration, projectSpaceStore } =
      await gateway(t);
    const m = (
      await api(
        "assets/mcp",
        "POST",
        {
          namespace: "test",
          name: "tool",
          transport: "stdio",
          command: "node",
        },
        201,
      )
    ).asset.id;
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
    const s = await skill("base"),
      extra = await skill("extra");
    const { project } = await api("projects", "POST", {
      ...input,
      defaultGateCommand: "check",
      defaultBranch: "dev",
      defaultMcpIds: [m],
      defaultSkillIds: [s],
      contextDocMd: "Orders policy",
      publishPrBranchPrefix: "review/",
    });
    const { projectId } = project;
    const ws = await connect(await pair([projectId]));
    const node = nodeBridge.getNode("runner")!;
    const task = { taskId: "t", preferredDialect: "codex" as const };
    assert.equal(
      pickBestNode(task, [node], {
        project,
        grantFor: () => ({ tenantId: "alpha", allowedProjectIds: [] }),
      }),
      undefined,
    );
    assert.equal(
      pickBestNode(task, [node], {
        project: { ...project, accessPolicy: "allowlist" },
      }),
      undefined,
    );
    assert.equal(
      pickBestNode(task, [node], {
        project: { ...project, accessPolicy: "team_only" },
      }),
      undefined,
    );
    const allowed = { ...project, accessPolicy: "team_only", teamId: "team" };
    assert.equal(
      pickBestNode(task, [node], {
        project: allowed,
        grantFor: () => ({ tenantId: "alpha", teamId: "team" }),
      }),
      node,
    );
    const other = (await api("projects", "POST", { ...input, slug: "other" }))
      .project;
    const blocked = await api("orchestration/runs", "POST", {
      title: "restricted",
      projectId: other.projectId,
      tasks: [{ title: "restricted", preferredDialect: "codex" }],
    });
    await api(
      "orchestration/runs/" + blocked.run.runId + "/dispatches",
      "POST",
      { taskId: blocked.tasks[0].taskId, nodeId: "runner" },
      403,
    );
    await api(
      "orchestration/runs/" + blocked.run.runId,
      "GET",
      undefined,
      404,
      "beta",
    );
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
    const snap = await api("orchestration/runs", "POST", {
      projectId,
      title: "ship",
      publishBranch: true,
      autoSchedule: true,
      autoMerge: true,
      tasks: [
        {
          title: "code",
          preferredDialect: "codex",
          mountedAssetIds: { skillIds: [s, extra] },
        },
      ],
    });
    assert.equal(snap.run.autoMerge, false);
    assert.equal(snap.run.projectName, input.name);
    assert.equal(
      (await api("orchestration/runs?projectId=missing")).runs.length,
      0,
    );
    assert.equal(frames[0].params.projectId, projectId);
    assert.equal(frames[0].params.repoUrl, input.repoUrl);
    assert.equal(frames[0].params.baseRef, "dev");
    assert.ok(!("repoRoot" in frames[0].params));
    const exec = frames[1].params;
    assert.match(exec.prompt, /Orders policy/);
    assert.equal(exec.gateCommand, "check");
    assert.deepEqual(
      exec.mountedAssets.mcpServers.map((a: any) => a.id),
      [m],
    );
    assert.deepEqual(
      exec.mountedAssets.skills.map((a: any) => a.id).sort(),
      [s, extra].sort(),
    );
    await orchestration.completeDispatch({
      dispatchId: exec.dispatchId,
      gateCommand: "check",
      gatePassed: true,
      commitSha: "456",
      summary: "done",
    });
    assert.deepEqual(
      frames.map((f) => f.method),
      [
        "worktree.provision",
        "dispatch.execute",
        "worktree.publish_branch",
        "worktree.cleanup",
      ],
    );
    const failed = await api("orchestration/runs", "POST", {
      title: "fail",
      projectId,
      publishBranch: true,
      autoSchedule: true,
      maxReworkAttempts: 0,
      tasks: [{ title: "failed", preferredDialect: "codex" }],
    });
    const dispatchId = failed.dispatches[0].dispatchId;
    await api(
      "orchestration/dispatches/" + dispatchId + "/done",
      "POST",
      {},
      400,
    );
    await orchestration.completeDispatch({
      dispatchId,
      gateCommand: "check",
      gatePassed: false,
      commitSha: "bad",
      summary: "failed",
    });
    assert.equal(
      frames.filter((f) => f.method === "worktree.publish_branch").length,
      1,
    );
    const store = new SqliteOrchestrationStore(path);
    const engine = new OrchestrationRuntimeEngine({
      store,
      projectSpaceStore,
      seedDefaultRun: false,
    });
    try {
      await engine.init();
      const saved = engine.getRunSnapshot(snap.run.runId)!;
      assert.equal(saved.run.projectId, projectId);
      assert.equal(saved.run.publishBranch, true);
      assert.equal(
        saved.dispatches[0].worktreeLease.status,
        "cleaned_unmerged",
      );
      assert.equal(
        saved.tasks[0].receipt?.publishedBranch,
        "review/orders/" + exec.taskId,
      );
      assert.equal(saved.tasks[0].receipt?.prTitle, "title");
      assert.equal(saved.tasks[0].receipt?.prBody, "body");
    } finally {
      engine.dispose();
      store.close();
    }
  },
);

test(
  "local checkout wins over mirror, failed publication never claims a remote branch",
  { timeout: 10000 },
  async (t) => {
    const { api, pair, orchestration } = await gateway(t);
    const { project } = await api("projects", "POST", {
      ...input,
      accessPolicy: "allowlist",
      allowedNodeIds: ["runner"],
    });
    const ws = await connect(await pair(), false, ["/repos/orders"]);
    const calls: string[] = [];
    ws.on("message", (raw) => {
      const { type, id, method, params } = JSON.parse(raw.toString());
      if (type !== "req") return;
      calls.push(method);
      if (method === "worktree.provision") {
        assert.equal(params.repoRoot, "/repos/orders");
        assert.ok(!("repoUrl" in params));
      }
      const result =
        method === "worktree.provision"
          ? {
              worktreePath: "/tmp/test",
              branchName: params.branchName,
              headSha: "abc",
            }
          : method === "dispatch.execute"
            ? { accepted: true, sessionId: "session" }
            : method === "worktree.publish_branch"
              ? {
                  pushed: false,
                  remoteBranch: params.remoteBranch,
                  headSha: "def",
                  error: "rejected",
                }
              : { cleaned: true };
      ws.send(JSON.stringify({ type: "res", id, ok: true, result }));
    });
    const snap = await api("orchestration/runs", "POST", {
      projectId: project.projectId,
      title: "local",
      autoSchedule: true,
      tasks: [
        { title: "local", preferredDialect: "codex", publishBranch: true },
      ],
    });
    const result = await orchestration.completeDispatch({
      dispatchId: snap.dispatches[0].dispatchId,
      commitSha: "def",
      gateCommand: "verify",
      gatePassed: true,
      summary: "verified",
    });
    assert.deepEqual(calls, [
      "worktree.provision",
      "dispatch.execute",
      "worktree.publish_branch",
      "worktree.cleanup",
    ]);
    assert.equal(result.tasks[0].receipt?.publishedBranch, undefined);
  },
);
