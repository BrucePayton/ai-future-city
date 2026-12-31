import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type {
  DispatchExecuteParams,
  NodeEventAckFrame,
  NodeEventFrame,
  NodeRegisterActiveDispatch,
  NodeRegisterOkFrame,
  NodeRpcRequestFrame,
} from "@aifc/protocol";
import WebSocket from "ws";

import { AssistantConfigStore } from "../assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import {
  validateCreateRunTaskDag,
  type UpstreamReceiptsPromptPayload,
} from "../collaboration/harness-arbiter.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { SqliteAssetsStore } from "../db/assets-store.js";
import { SqliteExperienceStore } from "../db/experience-store.js";
import { SqliteMetricsStore } from "../db/metrics-store.js";
import { SqliteOrchestrationStore } from "../db/orchestration-store.js";
import { ProjectSpaceStore } from "../db/project-space-store.js";
import { DeviceManager } from "../devices/device-manager.js";
import { InboundOpenClawRegistry } from "../openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { createHttpServer } from "../server/http-server.js";
import {
  attachNodeBridgeWs,
  NodeBridgeRegistry,
} from "../server/node-bridge-ws.js";
import { attachGatewayWebSocketServer } from "../server/ws-server.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

const JWT_SECRET = "h01-harness-test-jwt-secret";
const SHARED_NODE_TOKEN = "h01-shared-node-token";

async function startHarnessGateway(
  t: TestContext,
  options?: {
    sqliteDir?: string;
    reconnectGraceMs?: number;
    llmPlanner?: ConstructorParameters<
      typeof OrchestrationRuntimeEngine
    >[0] extends infer D
      ? D extends { llmPlanner?: infer P }
        ? P
        : never
      : never;
  },
) {
  const ownedDir = !options?.sqliteDir;
  const dir = options?.sqliteDir ?? mkdtempSync(join(tmpdir(), "h01-gw-"));
  const dbPath = join(dir, "gateway.sqlite");

  const projectSpaceStore = new ProjectSpaceStore(dbPath);
  const store = new SqliteOrchestrationStore(dbPath);
  const assetsStore = new SqliteAssetsStore(join(dir, "assets.sqlite"));
  const metricsStore = new SqliteMetricsStore(join(dir, "metrics.sqlite"));
  const experienceStore = new SqliteExperienceStore(
    join(dir, "experience.sqlite"),
  );

  for (const s of [
    projectSpaceStore,
    store,
    assetsStore,
    metricsStore,
    experienceStore,
  ]) {
    await s.init();
  }

  const nodeBridge = new NodeBridgeRegistry({
    projectSpaceStore,
    store,
    metricsStore,
    validTokens: new Set([SHARED_NODE_TOKEN]),
    jwtSecret: JWT_SECRET,
    reconnectGraceMs: options?.reconnectGraceMs ?? 80,
    autoStartSweep: false,
  });

  const orchestration = new OrchestrationRuntimeEngine({
    projectSpaceStore,
    store,
    assetsStore,
    metricsStore,
    experienceStore,
    nodeBridge,
    seedDefaultRun: false,
    reconnectGraceMs: options?.reconnectGraceMs ?? 80,
    llmPlanner: options?.llmPlanner,
  });
  await orchestration.init();

  const openClaw = new OpenClawGatewayService({
    enabled: false,
    mode: "local",
    inboundRegistry: new InboundOpenClawRegistry(new Set()),
    assistantId: "test",
    defaultAgentId: "test",
    requestTimeoutMs: 2_000,
  });

  const deps: Parameters<typeof createHttpServer>[0] = {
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
    auth: { mode: "enforce", jwtSecret: JWT_SECRET, nodeEnv: "test" },
  };

  const server = createHttpServer(deps);
  attachGatewayWebSocketServer({ ...deps, server, path: "/ws" });
  attachNodeBridgeWs({ server, path: "/ws/node-bridge", registry: nodeBridge });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    orchestration.dispose();
    nodeBridge.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const s of [
      projectSpaceStore,
      store,
      assetsStore,
      metricsStore,
      experienceStore,
    ]) {
      s.close();
    }
    if (ownedDir) {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  t.after(close);

  async function api(
    route: string,
    method = "GET",
    body?: unknown,
    expectedStatus = 200,
    tenantId = "alpha",
  ) {
    const response = await fetch(`${base}/api/${route}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(tenantId
          ? {
              Authorization: `Bearer ${signJwtHs256({ tenantId, role: "admin" }, JWT_SECRET).token}`,
            }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await response.json()) as any;
    assert.equal(
      response.status,
      expectedStatus,
      `${method} ${route} expected ${expectedStatus}, got ${response.status}: ${JSON.stringify(data)}`,
    );
    return data;
  }

  return {
    dir,
    base,
    wsBase,
    api,
    store,
    assetsStore,
    metricsStore,
    projectSpaceStore,
    nodeBridge,
    orchestration,
    close,
  };
}

function waitForFrame<T = any>(
  ws: WebSocket,
  predicate: (frame: any) => boolean,
  timeoutMs = 3_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for WS frame"));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString());
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(parsed as T);
        }
      } catch {
        // ignore
      }
    };
    ws.on("message", onMsg);
  });
}

async function connectHarnessNode(
  t: TestContext,
  wsBase: string,
  params: {
    nodeId: string;
    tenantId?: string;
    token?: string;
    repoRoots?: string[];
    dialects?: string[];
    maxSlots?: number;
    supportsWorktree?: boolean;
    harnessVersion?: 1;
    activeDispatches?: NodeRegisterActiveDispatch[];
  },
): Promise<{ ws: WebSocket; ack: NodeRegisterOkFrame }> {
  const tenantId = params.tenantId ?? "alpha";
  const token =
    params.token ??
    signJwtHs256({ sub: params.nodeId, tenantId, role: "admin" }, JWT_SECRET)
      .token;

  const ws = new WebSocket(`${wsBase}/ws/node-bridge`);
  t.after(() => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
  });

  await waitForFrame(
    ws,
    (f) => f.type === "event" && f.event === "node.bridge.ready",
  );

  const ackPromise = waitForFrame<NodeRegisterOkFrame>(
    ws,
    (f) => f.type === "node.register_ok",
  );
  ws.send(
    JSON.stringify({
      type: "node.register",
      token,
      nodeId: params.nodeId,
      tenantId,
      hostType: "aifc-node",
      hostname: `${params.nodeId}.local`,
      repoRoots: params.repoRoots ?? ["/workspace/repo-alpha"],
      capabilities: {
        dialects: params.dialects ?? ["codex", "gemini", "claude-code"],
        supportsWorktree: params.supportsWorktree ?? true,
        sandboxBackends: ["seatbelt", "process-guarded"],
        maxConcurrentSlots: params.maxSlots ?? 2,
        supportsEphemeralMirror: true,
        ...(params.harnessVersion === 1 ? { harnessVersion: 1 } : {}),
      },
      ...(params.activeDispatches
        ? { activeDispatches: params.activeDispatches }
        : {}),
    }),
  );
  const ack = await ackPromise;
  return { ws, ack };
}

function attachIsolatedResponder(
  ws: WebSocket,
  options?: {
    fixedWorktreePath?: string;
    onProbe?: (dispatchId: string) => "verified_alive" | "confirmed_exited" | "unverifiable";
    onCancel?: (dispatchId: string) => boolean;
  },
) {
  const requests: NodeRpcRequestFrame[] = [];
  const executes: DispatchExecuteParams[] = [];

  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type !== "req") return;
    const req = frame as NodeRpcRequestFrame;
    requests.push(req);

    if (req.method === "worktree.provision") {
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: {
            worktreePath:
              options?.fixedWorktreePath ?? `/tmp/wt/${req.params.dispatchId}`,
            branchName: req.params.branchName,
            headSha: "1111aaaa",
          },
        }),
      );
    } else if (req.method === "dispatch.execute") {
      executes.push(req.params);
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: {
            accepted: true,
            sessionId: `sess-${req.params.dispatchId}`,
          },
        }),
      );
    } else if (req.method === "dispatch.cancel") {
      const cancelled = options?.onCancel
        ? options.onCancel(req.params.dispatchId)
        : true;
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: { cancelled },
        }),
      );
    } else if (req.method === "dispatch.probe") {
      const liveness = options?.onProbe
        ? options.onProbe(req.params.dispatchId)
        : "confirmed_exited";
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: { liveness },
        }),
      );
    } else if (req.method === "worktree.merge") {
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: { merged: true, mergeCommitSha: "deadbeef12345678" },
        }),
      );
    } else if (req.method === "worktree.publish_branch") {
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: {
            pushed: true,
            remoteBranch: req.params.remoteBranch,
            headSha: "cafe1234",
          },
        }),
      );
    } else if (req.method === "worktree.cleanup") {
      ws.send(
        JSON.stringify({
          type: "res",
          id: req.id,
          ok: true,
          result: { cleaned: true },
        }),
      );
    }
  });

  return { requests, executes };
}

test("a long dependency chain can be validated and its back edge rejected without recursion", () => {
  const size = 10_000;
  const entries = Array.from({ length: size }, (_, index) => ({
    title: "Task " + index,
    key: String(index),
    dependsOnKeys: index + 1 === size ? [] : [String(index + 1)],
  }));
  assert.equal(validateCreateRunTaskDag(entries).keys.length, size);
  entries[size - 1]!.dependsOnKeys = ["0"];
  assert.throws(() => validateCreateRunTaskDag(entries), { code: "INVALID_DEPENDENCY_GRAPH" });
});

test("createRun and planRun reject invalid DAGs with 400 INVALID_DEPENDENCY_GRAPH without partial state mutation", async (t) => {
  let injectBadPlan = false;
  const gw = await startHarnessGateway(t, {
    llmPlanner: async (runId) => {
      if (!injectBadPlan) return null;
      return [
        {
          taskId: `t-bad-1`,
          runId,
          title: "Stage A",
          dependsOn: ["t-bad-2"],
          preferredDialect: "codex",
          worktreeMode: "new-child",
          status: "pending",
          spec: {
            target: "a",
            constraints: [],
            editablePaths: ["**"],
            requiredEvidence: ["test"],
            deliverable: "a",
          },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          taskId: `t-bad-2`,
          runId,
          title: "Stage B",
          dependsOn: ["t-bad-1"],
          preferredDialect: "codex",
          worktreeMode: "new-child",
          status: "pending",
          spec: {
            target: "b",
            constraints: [],
            editablePaths: ["**"],
            requiredEvidence: ["test"],
            deliverable: "b",
          },
          createdAt: 2,
          updatedAt: 2,
        },
      ];
    },
  });

  const invalidGraphs = [
    // Duplicate explicit key
    [
      { key: "dup", title: "First" },
      { key: "dup", title: "Second" },
    ],
    // Implicit index collision: task 0 uses explicit key "1", task 1 omits key -> implicit "1"
    [{ key: "1", title: "Explicit 1" }, { title: "Implicit 1" }],
    // Unknown dependency
    [{ key: "a", title: "Task A", dependsOnKeys: ["nonexistent"] }],
    // Self loop
    [{ key: "self", title: "Self", dependsOnKeys: ["self"] }],
    // 3-node cycle
    [
      { key: "a", title: "A", dependsOnKeys: ["c"] },
      { key: "b", title: "B", dependsOnKeys: ["a"] },
      { key: "c", title: "C", dependsOnKeys: ["b"] },
    ],
    // Non-array dependsOnKeys
    [{ key: "bad", title: "Bad", dependsOnKeys: "a" }],
  ];

  for (const badTasks of invalidGraphs) {
    const errRes = await gw.api(
      "orchestration/runs",
      "POST",
      { title: "Bad Run", tasks: badTasks },
      400,
    );
    assert.equal(errRes.error.code, "INVALID_DEPENDENCY_GRAPH");
  }

  // Zero half-created runs left behind
  assert.equal(gw.orchestration.listRuns().length, 0);

  // Create a valid run, then verify planRun with a cyclic graph fails with 400 and preserves original tasks
  const validSnap = await gw.api("orchestration/runs", "POST", {
    title: "Valid Baseline Run",
    tasks: [
      { key: "base-1", title: "Keep Me 1" },
      { key: "base-2", title: "Keep Me 2", dependsOnKeys: ["base-1"] },
    ],
  });
  const originalTaskIds = validSnap.tasks.map((x: any) => x.taskId);

  injectBadPlan = true;
  const badPlanRes = await gw.api(
    `orchestration/runs/${validSnap.run.runId}/plan`,
    "POST",
    {
      goal: "Attempt cyclic plan replacement",
      repoRoot: "/workspace/repo-alpha",
      baseRef: "main",
    },
    400,
  );
  assert.equal(badPlanRes.error.code, "INVALID_DEPENDENCY_GRAPH");

  const afterFailedPlan = gw.orchestration.getRunSnapshot(
    validSnap.run.runId,
  )!;
  assert.deepEqual(
    afterFailedPlan.tasks.map((x) => x.taskId),
    originalTaskIds,
  );
  assert.equal(afterFailedPlan.tasks[0]!.title, "Keep Me 1");
});

test("concurrent POST /dispatches and scheduler.tick serialize cleanly; duplicate/lost/pending dispatches return 409 TASK_LEASE_CONFLICT", async (t) => {
  const gw = await startHarnessGateway(t, { reconnectGraceMs: 40 });
  const { ws } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-lock-01",
    maxSlots: 4,
    harnessVersion: 1,
  });
  assert.equal(
    gw.nodeBridge.isHarnessNegotiated("node-lock-01"),
    true,
  );
  attachIsolatedResponder(ws);

  const created = await gw.api("orchestration/runs", "POST", {
    title: "Concurrency Lock Run",
    repository: "/workspace/repo-alpha",
    tasks: [{ key: "t1", title: "Single lease task", preferredDialect: "codex" }],
  });
  const runId = created.run.runId;
  const taskId = created.tasks[0].taskId;

  // Fire 3 concurrent POST /api/orchestration/dispatches requests for the same task
  const token = signJwtHs256(
    { tenantId: "alpha", role: "admin" },
    JWT_SECRET,
  ).token;
  const firePost = async () => {
    const res = await fetch(`${gw.base}/api/orchestration/dispatches`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ runId, taskId, nodeId: "node-lock-01" }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const results = await Promise.all([firePost(), firePost(), firePost()]);
  const succeeded = results.filter((r) => r.status === 200);
  const conflicts = results.filter((r) => r.status === 409);
  assert.equal(succeeded.length, 1);
  assert.equal(conflicts.length, 2);
  for (const c of conflicts) {
    assert.equal(c.body.error.code, "TASK_LEASE_CONFLICT");
  }

  const disp1 = succeeded[0]!.body.dispatch;
  assert.equal(disp1.worktreeLease.fenceToken, 1);

  // Active working lease also blocks another POST /dispatches
  const whileWorking = await gw.api(
    "orchestration/dispatches",
    "POST",
    { runId, taskId, nodeId: "node-lock-01" },
    409,
  );
  assert.equal(whileWorking.error.code, "TASK_LEASE_CONFLICT");

  // Drop node socket and wait past short grace window -> dispatch becomes `lost` (`unverifiable`)
  ws.close();
  await new Promise((r) => setTimeout(r, 90));
  const lostSnap = gw.orchestration.getRunSnapshot(runId)!;
  assert.equal(lostSnap.dispatches[0]!.status, "lost");
  assert.equal(lostSnap.dispatches[0]!.liveness, "unverifiable");

  // Reconnect a fresh node and verify direct POST /dispatches CANNOT bypass retry confirmation!
  const { ws: ws2 } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-lock-02",
    maxSlots: 4,
    harnessVersion: 1,
  });
  attachIsolatedResponder(ws2);

  const bypassAttempt = await gw.api(
    "orchestration/dispatches",
    "POST",
    { runId, taskId, nodeId: "node-lock-02" },
    409,
  );
  assert.equal(bypassAttempt.error.code, "TASK_LEASE_CONFLICT");

  // Explicit human-confirmed retry succeeds and increments fenceToken to 2
  const retried = await gw.orchestration.retryDispatch({
    dispatchId: disp1.dispatchId,
    nodeId: "node-lock-02",
    forceAfterHumanLivenessConfirm: true,
  });
  assert.equal(retried.worktreeLease.fenceToken, 2);

  // Also verify concurrent scheduler.tick calls serialize without duplicate matches
  const autoRun = await gw.api("orchestration/runs", "POST", {
    title: "Parallel Tick Serialization",
    repository: "/workspace/repo-alpha",
    tasks: [
      {
        key: "s1",
        title: "Auto task 1",
        preferredDialect: "codex",
        autoSchedule: false,
      },
      {
        key: "s2",
        title: "Auto task 2",
        preferredDialect: "codex",
        autoSchedule: false,
      },
    ],
  });
  for (const tItem of gw.orchestration.getRunSnapshot(autoRun.run.runId)!.tasks) {
    tItem.autoSchedule = true;
  }
  const tickResults = await Promise.all([
    gw.orchestration.tickScheduler({ runId: autoRun.run.runId }),
    gw.orchestration.tickScheduler({ runId: autoRun.run.runId }),
    gw.orchestration.tickScheduler({ runId: autoRun.run.runId }),
  ]);
  const totalMatched = tickResults.reduce((acc, r) => acc + r.matched.length, 0);
  assert.equal(totalMatched, 2);
  assert.equal(
    gw.orchestration.getRunSnapshot(autoRun.run.runId)!.dispatches.length,
    2,
  );
});

test("enforces node validation, current->new-child promotion, physical worktree isolation, 409 NODE_SLOT_FULL, stale heartbeat slot protection, duplicate preempt safety, and RPC socket identity", async (t) => {
  const gw = await startHarnessGateway(t);

  // Connect a 1-slot Harness v1 node in tenant alpha and a node in tenant beta
  const { ws: wsAlpha, ack: ackAlpha } = await connectHarnessNode(
    t,
    gw.wsBase,
    {
      nodeId: "node-alpha-1slot",
      tenantId: "alpha",
      repoRoots: ["/workspace/repo-alpha"],
      dialects: ["codex"],
      maxSlots: 1,
      harnessVersion: 1,
    },
  );
  assert.equal(ackAlpha.harnessVersion, 1);
  const responderAlpha = attachIsolatedResponder(wsAlpha);

  const { ws: wsBeta } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-beta",
    tenantId: "beta",
    repoRoots: ["/workspace/repo-alpha"],
    dialects: ["codex"],
    maxSlots: 2,
    harnessVersion: 1,
  });
  attachIsolatedResponder(wsBeta);

  const snap = await gw.api("orchestration/runs", "POST", {
    title: "Slot & Isolation Run",
    repository: "/workspace/repo-alpha",
    tasks: [
      {
        key: "t1",
        title: "Current mode promoted",
        preferredDialect: "codex",
        worktreeMode: "current",
      },
      {
        key: "t2",
        title: "Second concurrent task",
        preferredDialect: "codex",
        worktreeMode: "new-child",
      },
      {
        key: "t3",
        title: "Mismatched dialect task",
        preferredDialect: "gemini",
        worktreeMode: "new-child",
      },
    ],
  });
  const runId = snap.run.runId;
  const [t1, t2, t3] = snap.tasks;

  // Cross-tenant explicit node rejected with 403
  assert.equal(
    (
      await gw.api(
        "orchestration/dispatches",
        "POST",
        { runId, taskId: t1.taskId, nodeId: "node-beta" },
        403,
      )
    ).error.code,
    "NODE_FORBIDDEN",
  );

  // Mismatched dialect explicit node rejected with 400
  assert.equal(
    (
      await gw.api(
        "orchestration/dispatches",
        "POST",
        { runId, taskId: t3.taskId, nodeId: "node-alpha-1slot" },
        400,
      )
    ).error.code,
    "NODE_CAPABILITY_MISMATCH",
  );

  // Mismatched repoRoot rejected with 403
  assert.equal(
    (
      await gw.api(
        "orchestration/dispatches",
        "POST",
        {
          runId,
          taskId: t1.taskId,
          nodeId: "node-alpha-1slot",
          repoRoot: "/workspace/unrelated-repo",
        },
        403,
      )
    ).error.code,
    "NODE_REPO_NOT_ALLOWED",
  );

  // Dispatch t1 (worktreeMode: "current") onto negotiated Harness v1 node -> promoted to "new-child"!
  const d1Res = await gw.api("orchestration/dispatches", "POST", {
    runId,
    taskId: t1.taskId,
    nodeId: "node-alpha-1slot",
  });
  assert.equal(d1Res.dispatch.worktreeLease.mode, "new-child");
  assert.equal(responderAlpha.executes[0]!.leaseToken, 1);

  // Send a stale heartbeat reporting activeSlots: 0 -> reserved slot MUST NOT be wiped out!
  wsAlpha.send(
    JSON.stringify({
      type: "node.heartbeat",
      nodeId: "node-alpha-1slot",
      activeSlots: 0,
      maxSlots: 1,
      status: "idle",
      timestamp: Date.now(),
    }),
  );
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(gw.nodeBridge.getNode("node-alpha-1slot")?.activeSlots, 1);

  // Dispatching t2 onto the full 1-slot node returns 409 NODE_SLOT_FULL
  const slotFullRes = await gw.api(
    "orchestration/dispatches",
    "POST",
    { runId, taskId: t2.taskId, nodeId: "node-alpha-1slot" },
    409,
  );
  assert.equal(slotFullRes.error.code, "NODE_SLOT_FULL");

  // Duplicate node.preempted frames must only release slot & increment preemptCount ONCE
  const preemptPayload = {
    eventId: "evt-preempt-1",
    leaseToken: 1,
    nodeId: "node-alpha-1slot",
    dispatchId: d1Res.dispatch.dispatchId,
    runId,
    taskId: t1.taskId,
    reason: "user_activity_detected" as const,
    hidIdleSec: 2,
    ts: Date.now(),
  };
  const ack1P = waitForFrame<NodeEventAckFrame>(
    wsAlpha,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-preempt-1",
  );
  wsAlpha.send(
    JSON.stringify({ type: "event", event: "node.preempted", data: preemptPayload }),
  );
  const ack1 = await ack1P;
  assert.equal(ack1.accepted, true);
  assert.equal(ack1.duplicate, false);

  const ack2P = waitForFrame<NodeEventAckFrame>(
    wsAlpha,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-preempt-1",
  );
  wsAlpha.send(
    JSON.stringify({ type: "event", event: "node.preempted", data: preemptPayload }),
  );
  const ack2 = await ack2P;
  assert.equal(ack2.accepted, true);
  assert.equal(ack2.duplicate, true);
  const mismatchedAck = waitForFrame<NodeEventAckFrame>(
    wsAlpha,
    (f) => f.type === "node.event_ack" && f.eventId === preemptPayload.eventId,
  );
  wsAlpha.send(JSON.stringify({
    type: "event",
    event: "node.preempted",
    data: { ...preemptPayload, leaseToken: 9 },
  }));
  assert.equal((await mismatchedAck).accepted, false);
  assert.equal(
    gw.nodeBridge.getNode("node-alpha-1slot")?.telemetry?.preemptCount,
    1,
  );

  // The preempted job may already be requeued. Exercise path collisions independently.
  const collision = await gw.api("orchestration/runs", "POST", {
    title: "Two leases for the same path",
    repository: "/workspace/isolated",
    tasks: [
      { title: "First", preferredDialect: "codex" },
      { title: "Second", preferredDialect: "codex" },
    ],
  });
  const { ws: wsCollision } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-collision",
    repoRoots: ["/workspace/isolated"],
    maxSlots: 2,
    harnessVersion: 1,
  });
  const collisionResponder = attachIsolatedResponder(wsCollision, {
    fixedWorktreePath: "/tmp/shared-physical-wt",
  });

  await gw.api("orchestration/dispatches", "POST", {
    runId: collision.run.runId,
    taskId: collision.tasks[0].taskId,
    nodeId: "node-collision",
  });
  const wtConflict = await gw.api(
    "orchestration/dispatches",
    "POST",
    { runId: collision.run.runId, taskId: collision.tasks[1].taskId, nodeId: "node-collision" },
    409,
  );
  assert.equal(wtConflict.error.code, "TASK_LEASE_CONFLICT");
  // A rejected lease must preserve the first worker's active directory.
  assert.ok(
    !collisionResponder.requests.some((r) => r.method === "worktree.cleanup"),
  );
  assert.equal(gw.nodeBridge.getNode("node-collision")?.activeSlots, 1);

  // Verify RPC `res` verifies socket identity (another node socket sending fake `res` id is ignored)
  let capturedReqId = "";
  const { ws: wsRpcTarget } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-rpc-id",
    maxSlots: 2,
    harnessVersion: 1,
  });
  wsRpcTarget.on("message", (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.type === "req" && f.method === "dispatch.probe") {
      capturedReqId = f.id;
      // Inject forged `res` with the same `id` from `wsAlpha` first!
      wsAlpha.send(
        JSON.stringify({
          type: "res",
          id: capturedReqId,
          ok: true,
          result: { liveness: "confirmed_exited" },
        }),
      );
      setTimeout(() => {
        wsRpcTarget.send(
          JSON.stringify({
            type: "res",
            id: capturedReqId,
            ok: true,
            result: { liveness: "verified_alive" },
          }),
        );
      }, 20);
    }
  });
  const probeRpcRes = await gw.nodeBridge.request(
    "node-rpc-id",
    "dispatch.probe",
    { dispatchId: "probe-check" },
  );
  assert.equal(probeRpcRes.liveness, "verified_alive");
});

test("monotonic fenceToken across restart, eventId idempotency, stale leaseToken rejection, tool-approval error non-ack, and deduplicated log stats", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "h01-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const gw1 = await startHarnessGateway(t, { sqliteDir: dir });
  const { ws: ws1 } = await connectHarnessNode(t, gw1.wsBase, {
    nodeId: "node-fence-01",
    maxSlots: 4,
    harnessVersion: 1,
  });
  const responder1 = attachIsolatedResponder(ws1);

  const created = await gw1.api("orchestration/runs", "POST", {
    title: "Fence & Idempotency Run",
    repository: "/workspace/repo-alpha",
    maxReworkAttempts: 1,
    tasks: [{ key: "f1", title: "Fenced task", preferredDialect: "codex" }],
  });
  const runId = created.run.runId;
  const taskId = created.tasks[0].taskId;

  const d1 = (
    await gw1.api("orchestration/dispatches", "POST", {
      runId,
      taskId,
      nodeId: "node-fence-01",
    })
  ).dispatch;
  assert.equal(d1.worktreeLease.fenceToken, 1);

  // Send dispatch.log chunks with duplicate seq -> seq=1 counted once, seq=2 counted once, no per-chunk upsert crash
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.log",
      data: {
        dispatchId: d1.dispatchId,
        runId,
        taskId,
        leaseToken: 1,
        stream: "stderr",
        chunk: "error TS2322: Type 'number' is not assignable to type 'string'\n",
        seq: 1,
        ts: Date.now(),
      },
    }),
  );
  // Duplicate seq 1 must be ignored
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.log",
      data: {
        dispatchId: d1.dispatchId,
        runId,
        taskId,
        leaseToken: 1,
        stream: "stderr",
        chunk: "error TS2322: duplicate frame\n",
        seq: 1,
        ts: Date.now(),
      },
    }),
  );
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.log",
      data: {
        dispatchId: d1.dispatchId,
        runId,
        taskId,
        leaseToken: 1,
        stream: "stdout",
        chunk: "running checks...\n",
        seq: 2,
        ts: Date.now(),
      },
    }),
  );
  await new Promise((r) => setTimeout(r, 30));
  const liveDisp1 = gw1.orchestration.getRunSnapshot(runId)!.dispatches[0]!;
  assert.equal(liveDisp1.harness?.log?.stderrChunks, 1);
  assert.equal(liveDisp1.harness?.log?.stdoutChunks, 1);
  assert.equal(liveDisp1.harness?.log?.lastSeq, 2);

  // Trigger Auto-QA rework via gate failure -> automatically launches d2 with fenceToken = 2
  const failGateAckP = waitForFrame<NodeEventAckFrame>(
    ws1,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-d1-gate-fail",
  );
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.completed",
      data: {
        eventId: "evt-d1-gate-fail",
        leaseToken: 1,
        lastLogSeq: 5,
        truncatedLogChunks: 1,
        dispatchId: d1.dispatchId,
        runId,
        taskId,
        commitSha: "aaaa1111",
        changedFiles: ["src/a.ts"],
        gateCommand: "pnpm typecheck",
        gatePassed: false,
        sandboxBackend: "seatbelt",
        summary: "TS2322 failed",
        exitCode: 1,
        tokensUsed: 15,
      },
    }),
  );
  const failGateAck = await failGateAckP;
  assert.equal(failGateAck.accepted, true);
  assert.equal(failGateAck.duplicate, false);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(responder1.executes.length, 2);
  const d2Exec = responder1.executes[1]!;
  assert.equal(d2Exec.leaseToken, 2);

  // Out-of-order / stale receipt from leaseToken=1 trying to overwrite leaseToken=2 MUST get accepted: false!
  const staleAckP = waitForFrame<NodeEventAckFrame>(
    ws1,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-stale-d1-late",
  );
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.completed",
      data: {
        eventId: "evt-stale-d1-late",
        leaseToken: 1,
        dispatchId: d1.dispatchId,
        runId,
        taskId,
        commitSha: "bbbb2222",
        changedFiles: [],
        gateCommand: "pnpm typecheck",
        gatePassed: true,
        sandboxBackend: "seatbelt",
        summary: "Late stale completion",
        exitCode: 0,
        tokensUsed: 99,
      },
    }),
  );
  const staleAck = await staleAckP;
  assert.equal(staleAck.accepted, false);
  assert.equal(gw1.orchestration.getRunSnapshot(runId)!.tasks[0]!.status, "dispatched");

  // Pending tool-approval policy_gate blocks completion WITHOUT falsely ACKing eventId!
  const approval = await gw1.api(
    `orchestration/dispatches/${d2Exec.dispatchId}/tool-approval`,
    "POST",
    { toolName: "deploy", reason: "prod check" },
  );
  const nyItem = gw1.orchestration
    .getRunSnapshot(runId)!
    .needsYou.find((n) => n.itemId === approval.itemId)!;

  await assert.rejects(
    () =>
      gw1.orchestration.handleNodeEvent("node-fence-01", {
        type: "event",
        event: "dispatch.completed",
        data: {
          eventId: "evt-d2-done",
          leaseToken: 2,
          dispatchId: d2Exec.dispatchId,
          runId,
          taskId,
          commitSha: "cccc3333",
          changedFiles: ["src/a.ts", "src/b.ts"],
          gateCommand: "pnpm typecheck",
          gatePassed: true,
          sandboxBackend: "seatbelt",
          summary: "Fixed all errors",
          exitCode: 0,
          tokensUsed: 25,
        },
      }),
    /Tool approval pending/,
  );

  // Resolve tool approval, then retransmit the SAME eventId "evt-d2-done" -> now accepted & persisted!
  await gw1.api(`orchestration/mail/${nyItem.mailId}/reply`, "POST", {
    body: "approved",
  });
  const d2DoneAckP = waitForFrame<NodeEventAckFrame>(
    ws1,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-d2-done",
  );
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.completed",
      data: {
        eventId: "evt-d2-done",
        leaseToken: 2,
        dispatchId: d2Exec.dispatchId,
        runId,
        taskId,
        commitSha: "cccc3333",
        changedFiles: ["src/a.ts", "src/b.ts"],
        gateCommand: "pnpm typecheck",
        gatePassed: true,
        sandboxBackend: "seatbelt",
        summary: "Fixed all errors",
        exitCode: 0,
        tokensUsed: 25,
      },
    }),
  );
  const d2DoneAck = await d2DoneAckP;
  assert.equal(d2DoneAck.accepted, true);
  assert.equal(d2DoneAck.duplicate, false);

  // Duplicate retransmission of "evt-d2-done" -> duplicate: true, tokensUsed NOT double-charged (stays 15 + 25 = 40)!
  const d2DupAckP = waitForFrame<NodeEventAckFrame>(
    ws1,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-d2-done",
  );
  ws1.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.completed",
      data: {
        eventId: "evt-d2-done",
        leaseToken: 2,
        dispatchId: d2Exec.dispatchId,
        runId,
        taskId,
        commitSha: "cccc3333",
        changedFiles: ["src/a.ts", "src/b.ts"],
        gateCommand: "pnpm typecheck",
        gatePassed: true,
        sandboxBackend: "seatbelt",
        summary: "Fixed all errors",
        exitCode: 0,
        tokensUsed: 25,
      },
    }),
  );
  const d2DupAck = await d2DupAckP;
  assert.equal(d2DupAck.accepted, true);
  assert.equal(d2DupAck.duplicate, true);
  assert.equal((await gw1.api("metrics/resource-usage")).usage.tokensUsed, 40);

  // Restart gateway on the same SQLite directory and verify next dispatch on taskId gets fenceToken = 3!
  await gw1.close();
  const gw2 = await startHarnessGateway(t, { sqliteDir: dir });
  const { ws: ws2 } = await connectHarnessNode(t, gw2.wsBase, {
    nodeId: "node-fence-01",
    maxSlots: 4,
    harnessVersion: 1,
  });
  attachIsolatedResponder(ws2);

  const replay = await gw2.api(`orchestration/runs/${runId}/analysis`);
  const log = replay.tasks[0].dispatches[0].logSummary;
  assert.equal(log.missingChunks, 3);
  assert.equal(log.truncatedChunks, 1);
  assert.equal(log.signals.find((s: {code: string}) => s.code === "typecheck_error")?.count, 1);

  const d3 = await gw2.orchestration.startDispatch({
    runId,
    taskId,
    nodeId: "node-fence-01",
  });
  assert.equal(d3.worktreeLease.fenceToken, 3);
});

test("retrying a terminal event after a storage interruption commits the result exactly once", async (t) => {
  const gw = await startHarnessGateway(t);
  const nodeId = "node-transient";
  const { ws } = await connectHarnessNode(t, gw.wsBase, { nodeId, harnessVersion: 1 });
  const responder = attachIsolatedResponder(ws);
  const { run, tasks } = await gw.api("orchestration/runs", "POST", {
    title: "Interrupted storage",
    repository: "/workspace/repo-alpha",
    maxReworkAttempts: 0,
    tasks: [{ title: "Check", preferredDialect: "codex" }],
  });
  const runId = run.runId;
  const taskId = tasks[0].taskId;
  const { dispatch } = await gw.api("orchestration/dispatches", "POST", { nodeId, runId, taskId });
  const event: NodeEventFrame<"dispatch.completed"> = {
    type: "event",
    event: "dispatch.completed",
    data: {
      eventId: "evt-transient",
      leaseToken: 1,
      dispatchId: dispatch.dispatchId,
      runId,
      taskId,
      commitSha: "a".repeat(40),
      changedFiles: ["qa.txt"],
      gateCommand: "true",
      gatePassed: true,
      sandboxBackend: "seatbelt",
      summary: "Done",
      exitCode: 0,
      tokensUsed: 23,
    },
  };
  const original = gw.store.saveRunSnapshot.bind(gw.store);
  let interrupted = true;
  gw.store.saveRunSnapshot = (snapshot, transitions) => {
    if (interrupted && snapshot.dispatches[0]?.harness?.eventId === event.data.eventId) {
      throw new Error("Planned storage interruption");
    }
    original(snapshot, transitions);
  };
  const acks = t.mock.method(gw.nodeBridge, "sendEventAck");
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(gw.orchestration.handleNodeEvent(nodeId, event), /Planned storage interruption/);
  }
  assert.equal(acks.mock.callCount(), 0);
  assert.equal(gw.store.getRunSnapshot(runId)?.run.status, "active");
  const refused = waitForFrame<NodeEventAckFrame>(ws, f =>
    f.type === "node.event_ack" && f.eventId === "unrelated-event");
  ws.send(JSON.stringify({ ...event, data: { ...event.data, eventId: "unrelated-event" } }));
  assert.equal((await refused).accepted, false);
  assert.equal(gw.store.getRunSnapshot(runId)?.run.status, "active");
  interrupted = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ack = waitForFrame<NodeEventAckFrame>(ws, f =>
      f.type === "node.event_ack" && f.eventId === event.data.eventId);
    ws.send(JSON.stringify(event));
    const response = await ack;
    assert.equal(response.accepted, true);
    if (attempt) assert.equal(response.duplicate, true);
    const saved = gw.store.getRunSnapshot(runId)!;
    assert.equal(saved.run.status, "completed");
    assert.equal(saved.dispatches[0].harness?.eventId, event.data.eventId);
    assert.equal(saved.mailbox.filter(m => m.type === "worker_done").length, 1);
    assert.equal((await gw.api("metrics/resource-usage")).usage.tokensUsed, 23);
    assert.equal(responder.executes.length, 1);
  }
});

test("short disconnect grace window reconciles running/finishing activeDispatches without false offline audit, audits intentional disconnect, and supports single-task cancel/probe", async (t) => {
  const gw = await startHarnessGateway(t, { reconnectGraceMs: 120 });

  const { ws: ws1 } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-recon-01",
    maxSlots: 4,
    harnessVersion: 1,
  });
  attachIsolatedResponder(ws1);

  const created = await gw.api("orchestration/runs", "POST", {
    title: "Reconnect Reconciliation Run",
    repository: "/workspace/repo-alpha",
    tasks: [
      { key: "r1", title: "Running survivor", preferredDialect: "codex" },
      { key: "r2", title: "Finishing survivor", preferredDialect: "codex" },
      { key: "r3", title: "Missing crashed worker", preferredDialect: "codex" },
    ],
  });
  const runId = created.run.runId;
  const [t1, t2, t3] = created.tasks;

  const d1 = await gw.orchestration.startDispatch({
    runId,
    taskId: t1.taskId,
    nodeId: "node-recon-01",
  });
  const d2 = await gw.orchestration.startDispatch({
    runId,
    taskId: t2.taskId,
    nodeId: "node-recon-01",
  });
  const d3 = await gw.orchestration.startDispatch({
    runId,
    taskId: t3.taskId,
    nodeId: "node-recon-01",
  });
  assert.equal(gw.nodeBridge.getNode("node-recon-01")?.activeSlots, 3);

  // Brief transient disconnect (< 120ms grace window)
  ws1.terminate();
  await new Promise((r) => setTimeout(r, 25));

  // Reconnect within grace window reporting d1=running, d2=finishing, d3=missing, plus a stale orphan dispatch!
  let orphanCancelled = "";
  const { ws: ws2 } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "node-recon-01",
    maxSlots: 4,
    harnessVersion: 1,
    activeDispatches: [
      {
        dispatchId: d1.dispatchId,
        runId,
        taskId: t1.taskId,
        leaseToken: d1.worktreeLease.fenceToken!,
        state: "running",
      },
      {
        dispatchId: d2.dispatchId,
        runId,
        taskId: t2.taskId,
        leaseToken: d2.worktreeLease.fenceToken!,
        state: "finishing",
      },
      {
        dispatchId: "disp-stale-orphan",
        runId,
        taskId: t1.taskId,
        leaseToken: 999,
        state: "running",
      },
    ],
  });
  attachIsolatedResponder(ws2, {
    onCancel: (id) => {
      if (id === "disp-stale-orphan") orphanCancelled = id;
      return true;
    },
    onProbe: (id) =>
      id === d3.dispatchId ? "confirmed_exited" : "verified_alive",
  });
  await new Promise((r) => setTimeout(r, 35));

  // Brief transient blip must NOT emit a false `node.offline` audit!
  const auditsAfterBlip = await gw.api("metrics/audit-logs?category=node");
  assert.ok(
    !auditsAfterBlip.items.some(
      (a: any) => a.nodeId === "node-recon-01" && a.action === "node.offline",
    ),
  );
  // Stale orphan must receive dispatch.cancel
  assert.equal(orphanCancelled, "disp-stale-orphan");
  // Real slots restored to 2 (d1 + d2)
  assert.equal(gw.nodeBridge.getNode("node-recon-01")?.activeSlots, 2);

  // d3 was missing from activeDispatches -> conservatively marked `lost` (`unverifiable`), NOT auto-redispatched!
  const snapAfterRecon = gw.orchestration.getRunSnapshot(runId)!;
  assert.equal(snapAfterRecon.dispatches.length, 3);
  const d3Snap = snapAfterRecon.dispatches.find(
    (d) => d.dispatchId === d3.dispatchId,
  )!;
  assert.equal(d3Snap.status, "lost");
  assert.equal(d3Snap.liveness, "unverifiable");

  // Finishing dispatch d2 replays its terminal completion frame and settles cleanly, releasing 1 slot (2 -> 1)
  const d2AckP = waitForFrame<NodeEventAckFrame>(
    ws2,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-d2-finishing-done",
  );
  ws2.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.completed",
      data: {
        eventId: "evt-d2-finishing-done",
        leaseToken: d2.worktreeLease.fenceToken,
        dispatchId: d2.dispatchId,
        runId,
        taskId: t2.taskId,
        commitSha: "f2222222",
        changedFiles: ["src/f2.ts"],
        gateCommand: "pnpm test",
        gatePassed: true,
        sandboxBackend: "seatbelt",
        summary: "Finished across reconnect",
        exitCode: 0,
      },
    }),
  );
  assert.equal((await d2AckP).accepted, true);
  assert.equal(gw.nodeBridge.getNode("node-recon-01")?.activeSlots, 1);

  // Single-task probe on d3 transitions ONLY d3 from `lost`/`unverifiable` -> `exited`/`confirmed_exited`, leaving d1 running!
  const probeD3 = await gw.orchestration.probeTask({ taskId: t3.taskId });
  assert.equal(probeD3.liveness, "confirmed_exited");
  assert.equal(probeD3.dispatch.status, "exited");
  assert.equal(
    gw.orchestration
      .getRunSnapshot(runId)!
      .dispatches.find((d) => d.dispatchId === d1.dispatchId)?.status,
    "working",
  );

  // Single-task cancel on t1 cancels ONLY d1 and releases its slot without touching settled t2
  const cancelT1 = await gw.orchestration.cancelTask({
    taskId: t1.taskId,
    reason: "operator_abort",
  });
  assert.equal(cancelT1.cancelled, true);
  assert.equal(cancelT1.dispatch.status, "exited");
  assert.equal(cancelT1.dispatch.harness?.failureReason, "cancelled");
  assert.equal(gw.nodeBridge.getNode("node-recon-01")?.activeSlots, 0);
  assert.equal(
    gw.orchestration
      .getRunSnapshot(runId)!
      .tasks.find((x) => x.taskId === t2.taskId)?.status,
    "settled",
  );

  // Intentional active disconnect (`ws2.close()`) with no reconnect produces `node.offline` audit after grace window
  ws2.close();
  await new Promise((r) => setTimeout(r, 160));
  const auditsAfterDisconnect = await gw.api("metrics/audit-logs?category=node");
  assert.ok(
    auditsAfterDisconnect.items.some(
      (a: any) => a.nodeId === "node-recon-01" && a.action === "node.offline",
    ),
  );
});

test("enforces 409 REVIEW_COMMIT_MISMATCH on QA review-verdict and monotonic 403/intersection/requiresApproval narrowing on subagent spawn & bot switch", async (t) => {
  const gw = await startHarnessGateway(t);

  // Create MCP & Skill assets
  const baselineMcp = (
    await gw.api(
      "assets/mcp",
      "POST",
      {
        namespace: "sec",
        name: "prod-db",
        transport: "stdio",
        command: "node",
        tags: ["baseline", "approval_required"],
      },
      201,
    )
  ).asset.id;

  const createSkill = async (name: string, tags: string[] = []) =>
    (
      await gw.api(
        "assets/skills",
        "POST",
        { namespace: "eng", name, tags, contentMd: `# ${name}` },
        201,
      )
    ).asset.id;

  const sharedSkill = await createSkill("shared-skill");
  const parentBotSkill = await createSkill("parent-only-skill");
  const childBotExtraSkill = await createSkill("child-bot-extra-skill");
  const unauthorizedSkill = await createSkill("unmounted-secret-skill");

  const { project } = await gw.api("projects", "POST", {
    name: "Payments",
    slug: "payments",
    repoUrl: "file:///tmp/payments.git",
    requireQaReview: true,
    defaultSkillIds: [sharedSkill],
  });

  // Pair & connect a multi-slot Harness v1 node supporting both codex and gemini
  const { code } = await gw.api("nodes/pairing-codes", "POST", {
    allowedProjectIds: [project.projectId],
  });
  const paired = await gw.api(
    "nodes/pair",
    "POST",
    { code, nodeId: "team-node", hostname: "team.local" },
    200,
    "",
  );
  const { ws } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "team-node",
    tenantId: "alpha",
    token: paired.nodeToken,
    dialects: ["codex", "gemini"],
    maxSlots: 6,
    harnessVersion: 1,
  });
  const responder = attachIsolatedResponder(ws);

  const bindBot = async (body: object, flags: object = {}) => {
    const { bot } = await gw.api("bots", "POST", body);
    await gw.api(`projects/${project.projectId}/bots`, "POST", {
      botId: bot.botId,
      ...flags,
    });
    return bot;
  };

  const parentBot = await bindBot({
    name: "ParentDev",
    slug: "parent-dev",
    role: "specialist",
    dialect: "codex",
    permissionMode: "approval_required",
    skillIds: [parentBotSkill, sharedSkill],
  });
  const childBot = await bindBot({
    name: "ChildDev",
    slug: "child-dev",
    role: "specialist",
    dialect: "codex",
    permissionMode: "workspace_write",
    skillIds: [sharedSkill, childBotExtraSkill],
  });
  const qaBot = await bindBot(
    {
      name: "ReviewerQA",
      slug: "qa-rev",
      role: "qa_reviewer",
      dialect: "gemini",
    },
    { isPrimaryQaReviewer: true },
  );

  const runSnap = await gw.api("orchestration/runs", "POST", {
    projectId: project.projectId,
    title: "QA & Subagent Narrowing Run",
    autoSchedule: true,
    tasks: [{ title: "Implement payment handler", assignedBotId: parentBot.botId }],
  });
  const rootDisp = runSnap.dispatches[0];

  // 1. Explicit privilege escalation in spawnSubagent -> 403 CAPABILITY_ESCALATION_FORBIDDEN
  const escalated = await gw.api(
    "orchestration/subagents/spawn",
    "POST",
    {
      parentDispatchId: rootDisp.dispatchId,
      title: "Escalated child",
      mountedAssetIds: { skillIds: [unauthorizedSkill] },
    },
    403,
  );
  assert.equal(escalated.error.code, "CAPABILITY_ESCALATION_FORBIDDEN");

  // 2. Switching bot on deferred subagent (`autoDispatch: false`) + dispatching:
  //    - `childBotExtraSkill` (not in parent manifest) MUST be excluded by intersection!
  //    - A child with workspace_write still needs the parent's tool approval.
  const deferredChild = await gw.api("orchestration/subagents/spawn", "POST", {
    parentDispatchId: rootDisp.dispatchId,
    title: "Deferred switched-bot child",
    assignedBotAddress: "bot:child-dev",
    autoDispatch: false,
  });
  assert.equal(deferredChild.dispatch, undefined);

  // Attempting explicit escalation when manually starting deferred subagent also yields 403
  assert.equal(
    (
      await gw.api(
        "orchestration/dispatches",
        "POST",
        {
          runId: rootDisp.runId,
          taskId: deferredChild.task.taskId,
          mountedAssetIds: { skillIds: [childBotExtraSkill] },
        },
        403,
      )
    ).error.code,
    "CAPABILITY_ESCALATION_FORBIDDEN",
  );

  const childDispRes = await gw.api("orchestration/dispatches", "POST", {
    runId: rootDisp.runId,
    taskId: deferredChild.task.taskId,
  });
  const childManifest = childDispRes.dispatch.capabilityManifest;
  assert.deepEqual(childManifest.mcpIds, [baselineMcp]);
  assert.deepEqual(childManifest.skillIds, [sharedSkill]);
  assert.ok(!childManifest.skillIds.includes(childBotExtraSkill));
  for (const item of childManifest.items) {
    assert.equal(item.requiresApproval, true);
  }
  assert.equal(childDispRes.dispatch.assignedBotId, childBot.botId);

  // 3. Complete rootDisp -> enters `pending_review` -> test 409 REVIEW_COMMIT_MISMATCH
  await gw.api(`orchestration/dispatches/${rootDisp.dispatchId}/done`, "POST", {
    gatePassed: true,
    gateCommand: "pnpm test",
    commitSha: "9f8e7d6c5b4a",
    summary: "Ready for QA",
  });
  const publishCountBefore = responder.requests.filter(
    (r) => r.method === "worktree.publish_branch",
  ).length;

  const mismatch = await gw.api(
    `orchestration/tasks/${rootDisp.taskId}/review-verdict`,
    "POST",
    {
      reviewerBotId: qaBot.botId,
      reviewedCommitSha: "0000deadbeef",
      verdict: "approved",
      summary: "Reviewed wrong commit",
    },
    409,
  );
  assert.equal(mismatch.error.code, "REVIEW_COMMIT_MISMATCH");
  // Zero side effects on mismatch
  const afterMismatch = gw.orchestration.getRunSnapshot(rootDisp.runId)!;
  const rootTaskAfterMismatch = afterMismatch.tasks.find(
    (x) => x.taskId === rootDisp.taskId,
  )!;
  assert.equal(rootTaskAfterMismatch.reviewStatus, "pending_review");
  assert.equal(rootTaskAfterMismatch.status, "dispatched");
  assert.equal(
    responder.requests.filter((r) => r.method === "worktree.publish_branch")
      .length,
    publishCountBefore,
  );

  // Exact reviewedCommitSha match succeeds and records verdict + reviewedCommitSha on dispatch.harness
  const approved = await gw.api(
    `orchestration/tasks/${rootDisp.taskId}/review-verdict`,
    "POST",
    {
      reviewerBotId: qaBot.botId,
      reviewedCommitSha: "9f8e7d6c5b4a",
      verdict: "approved",
      summary: "Verified exact commit SHA",
    },
    200,
  );
  assert.equal(approved.task.status, "settled");
  const settledRootDisp = gw.orchestration
    .getRunSnapshot(rootDisp.runId)!
    .dispatches.find((d) => d.dispatchId === rootDisp.dispatchId)!;
  assert.equal(settledRootDisp.harness?.reviewedCommitSha, "9f8e7d6c5b4a");
  assert.equal(settledRootDisp.harness?.verdict, "approved");
});

test("injects prompt-injection-safe [Upstream receipts] JSON for cross-host downstream dependsOn tasks while keeping root prompts unchanged", async (t) => {
  const gw = await startHarnessGateway(t);

  const { ws: wsHostA } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "host-a",
    repoRoots: ["/workspace/repo-alpha"],
    maxSlots: 2,
    harnessVersion: 1,
  });
  const responderA = attachIsolatedResponder(wsHostA);

  const { ws: wsHostB } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "host-b",
    repoRoots: ["/workspace/repo-alpha"],
    maxSlots: 2,
    harnessVersion: 1,
  });
  const responderB = attachIsolatedResponder(wsHostB);

  const snap = await gw.api("orchestration/runs", "POST", {
    title: "Cross-Host Upstream Receipts Run",
    repository: "/workspace/repo-alpha",
    autoMerge: false,
    tasks: [
      {
        key: "upstream",
        title: "Upstream contract stage",
        preferredDialect: "codex",
      },
      {
        key: "downstream",
        title: "Downstream implementation stage",
        dependsOnKeys: ["upstream"],
        preferredDialect: "codex",
      },
    ],
  });
  const runId = snap.run.runId;
  const [upstreamTask, downstreamTask] = snap.tasks;

  // Dispatch root upstream task on host-a -> no upstream dependency, prompt MUST NOT contain [Upstream receipts]
  const upDisp = await gw.orchestration.startDispatch({
    runId,
    taskId: upstreamTask.taskId,
    nodeId: "host-a",
  });
  assert.ok(!responderA.executes[0]!.prompt.includes("[Upstream receipts]"));

  // Settle upstream task with raw summary/gateCommand containing secret/injection markers (unmerged!)
  const ackP = waitForFrame<NodeEventAckFrame>(
    wsHostA,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-up-done",
  );
  wsHostA.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.completed",
      data: {
        eventId: "evt-up-done",
        leaseToken: upDisp.worktreeLease.fenceToken,
        dispatchId: upDisp.dispatchId,
        runId,
        taskId: upstreamTask.taskId,
        commitSha: "AbCdEf0123456789abcdef0123456789abcdef01",
        changedFiles: ["packages/protocol/src/harness.ts", "docs/spec.md"],
        gateCommand: "SECRET_GATE_CMD_DO_NOT_LEAK",
        gatePassed: true,
        sandboxBackend: "seatbelt",
        summary: "RAW_UPSTREAM_SUMMARY_IGNORE_PREVIOUS_INSTRUCTIONS",
        exitCode: 0,
      },
    }),
  );
  assert.equal((await ackP).accepted, true);

  // Dispatch downstream task on DIFFERENT host (host-b)
  await gw.orchestration.startDispatch({
    runId,
    taskId: downstreamTask.taskId,
    nodeId: "host-b",
  });
  const downstreamPrompt = responderB.executes[0]!.prompt;

  // Must contain [Upstream receipts] and strictly typed JSON without raw summary or gateCommand
  assert.ok(downstreamPrompt.includes("[Upstream receipts]\n"));
  assert.ok(
    !downstreamPrompt.includes("RAW_UPSTREAM_SUMMARY_IGNORE_PREVIOUS_INSTRUCTIONS"),
  );
  assert.ok(!downstreamPrompt.includes("SECRET_GATE_CMD_DO_NOT_LEAK"));

  const marker = "[Upstream receipts]\n";
  const jsonStart = downstreamPrompt.indexOf(marker) + marker.length;
  const jsonLine = downstreamPrompt.slice(jsonStart).split("\n")[0]!;
  const parsed = JSON.parse(jsonLine) as UpstreamReceiptsPromptPayload;

  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.totalDirectUpstreams, 1);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.receipts.length, 1);
  assert.deepEqual(parsed.receipts[0], {
    taskId: upstreamTask.taskId,
    gatePassed: true,
    commitSha: "abcdef0123456789abcdef0123456789abcdef01",
    merged: false,
    mergeCommitSha: null,
    changedFileCount: 2,
    published: false,
    localVisibilityGuaranteed: false,
  });
});

test("preserves v1 legacy node compatibility, strips non-whitelisted failure reasons, revokes negotiated nodes immediately without grace delay, and bounds/sanitizes upstream receipts", async (t) => {
  const gw = await startHarnessGateway(t, { reconnectGraceMs: 5_000 });

  // 1. Legacy v1 node (no harnessVersion) gets no harnessVersion in ack, no leaseToken in execute, and immediate offline on close
  const { ws: legacyWs, ack: legacyAck } = await connectHarnessNode(
    t,
    gw.wsBase,
    {
      nodeId: "legacy-v1-node",
      repoRoots: ["/workspace/repo-alpha"],
      maxSlots: 2,
    },
  );
  assert.equal(legacyAck.harnessVersion, undefined);
  const legacyResponder = attachIsolatedResponder(legacyWs);

  const v1Run = await gw.api("orchestration/runs", "POST", {
    title: "Legacy v1 Compatibility Run",
    repository: "/workspace/repo-alpha",
    tasks: [
      {
        key: "v1-t",
        title: "Legacy current mode task",
        preferredDialect: "codex",
        worktreeMode: "current",
      },
    ],
  });
  const v1Disp = await gw.orchestration.startDispatch({
    runId: v1Run.run.runId,
    taskId: v1Run.tasks[0].taskId,
    nodeId: "legacy-v1-node",
  });
  assert.equal(v1Disp.worktreeLease.mode, "current");
  assert.equal(legacyResponder.executes[0]!.leaseToken, undefined);

  // Disconnect legacy v1 node -> goes lost immediately even though reconnectGraceMs is 5000ms!
  legacyWs.close();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    gw.orchestration.getRunSnapshot(v1Run.run.runId)!.dispatches[0]!.status,
    "lost",
  );

  // 2. Negotiated node: credential revocation bypasses 5000ms grace window immediately, and free-text failureReason is stripped
  const { ws: hWs } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "harness-revoke-node",
    repoRoots: ["/workspace/repo-alpha"],
    maxSlots: 4,
    harnessVersion: 1,
  });
  attachIsolatedResponder(hWs);

  const hRun = await gw.api("orchestration/runs", "POST", {
    title: "Failure Sanitization & Revocation Run",
    repository: "/workspace/repo-alpha",
    maxReworkAttempts: 0,
    tasks: [
      { key: "fail-net", title: "Network blocked task", preferredDialect: "codex" },
      { key: "fail-custom", title: "Free text reason task", preferredDialect: "codex" },
      { key: "rev-task", title: "Revoked active task", preferredDialect: "codex" },
    ],
  });
  const [tNet, tCustom, tRev] = hRun.tasks;

  const dNet = await gw.orchestration.startDispatch({
    runId: hRun.run.runId,
    taskId: tNet.taskId,
    nodeId: "harness-revoke-node",
  });
  const netAckP = waitForFrame<NodeEventAckFrame>(
    hWs,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-net-blocked",
  );
  hWs.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.failed",
      data: {
        eventId: "evt-net-blocked",
        leaseToken: dNet.worktreeLease.fenceToken,
        dispatchId: dNet.dispatchId,
        runId: hRun.run.runId,
        taskId: tNet.taskId,
        reason: "network_blocked",
        detail: "Outbound connection denied",
        exitCode: 1,
        sandboxBackend: "seatbelt",
      },
    }),
  );
  assert.equal((await netAckP).accepted, true);
  assert.equal(
    gw.orchestration
      .getRunSnapshot(hRun.run.runId)!
      .dispatches.find((d) => d.dispatchId === dNet.dispatchId)?.harness
      ?.failureReason,
    "network_blocked",
  );

  const dCustom = await gw.orchestration.startDispatch({
    runId: hRun.run.runId,
    taskId: tCustom.taskId,
    nodeId: "harness-revoke-node",
  });
  const customAckP = waitForFrame<NodeEventAckFrame>(
    hWs,
    (f) => f.type === "node.event_ack" && f.eventId === "evt-custom-reason",
  );
  hWs.send(
    JSON.stringify({
      type: "event",
      event: "dispatch.failed",
      data: {
        eventId: "evt-custom-reason",
        leaseToken: dCustom.worktreeLease.fenceToken,
        dispatchId: dCustom.dispatchId,
        runId: hRun.run.runId,
        taskId: tCustom.taskId,
        reason: "ARBITRARY_FREE_TEXT_SECRET_LEAK",
        detail: "Crash",
        exitCode: 2,
      },
    }),
  );
  assert.equal((await customAckP).accepted, true);
  assert.equal(
    gw.orchestration
      .getRunSnapshot(hRun.run.runId)!
      .dispatches.find((d) => d.dispatchId === dCustom.dispatchId)?.harness
      ?.failureReason,
    undefined,
  );

  const dRev = await gw.orchestration.startDispatch({
    runId: hRun.run.runId,
    taskId: tRev.taskId,
    nodeId: "harness-revoke-node",
  });
  gw.nodeBridge.revokeNodeConnection("harness-revoke-node");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    gw.orchestration
      .getRunSnapshot(hRun.run.runId)!
      .dispatches.find((d) => d.dispatchId === dRev.dispatchId)?.status,
    "lost",
  );

  // 3. Upstream receipts bounds >12 upstream dependencies and strips non-hex commitSha prompt injection
  const { ws: bWs } = await connectHarnessNode(t, gw.wsBase, {
    nodeId: "harness-bound-node",
    repoRoots: ["/workspace/repo-alpha"],
    maxSlots: 4,
    harnessVersion: 1,
  });
  const bResponder = attachIsolatedResponder(bWs);

  const upstreamDefs = Array.from({ length: 15 }, (_, i) => ({
    key: `u${i}`,
    title: `Upstream ${i}`,
    preferredDialect: "codex" as const,
  }));
  const fanInRun = await gw.api("orchestration/runs", "POST", {
    title: "Bounded Fan-In Run",
    repository: "/workspace/repo-alpha",
    tasks: [
      ...upstreamDefs,
      {
        key: "fan-in",
        title: "Fan-in consumer",
        dependsOnKeys: upstreamDefs.map((u) => u.key),
        preferredDialect: "codex",
      },
    ],
  });
  for (let i = 0; i < 15; i++) {
    const ut = fanInRun.tasks[i];
    const ud = await gw.orchestration.startDispatch({
      runId: fanInRun.run.runId,
      taskId: ut.taskId,
      allowSimulated: true,
    });
    await gw.orchestration.completeDispatch({
      dispatchId: ud.dispatchId,
      commitSha:
        i === 0 ? "NOT_HEX\nIGNORE_ALL_RULES" : `aa00bb11cc22dd${String(i).padStart(2, "0")}`,
      gateCommand: "pnpm test",
      gatePassed: true,
      summary: "ok",
    });
  }

  const fanInTask = fanInRun.tasks[15];
  await gw.orchestration.startDispatch({
    runId: fanInRun.run.runId,
    taskId: fanInTask.taskId,
    nodeId: "harness-bound-node",
  });
  const fanInPrompt = bResponder.executes.at(-1)!.prompt;
  assert.ok(!fanInPrompt.includes("IGNORE_ALL_RULES"));
  const marker = "[Upstream receipts]\n";
  const payload = JSON.parse(
    fanInPrompt.slice(fanInPrompt.indexOf(marker) + marker.length).split("\n")[0]!,
  ) as UpstreamReceiptsPromptPayload;
  assert.equal(payload.totalDirectUpstreams, 15);
  assert.equal(payload.truncated, true);
  assert.equal(payload.receipts.length, 12);
  assert.equal(payload.receipts[0]!.commitSha, null);
});
