import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import type {
  DispatchExecuteParams,
  ListMcpAssetsResponse,
  ListNodesResponse,
  ListSkillAssetsResponse,
  McpAsset,
  NodeAvailability,
  NodeBridgeFrame,
  NodeIdleTelemetry,
  NodeRpcRequestFrame,
  NodeSummary,
  OrchestrationPlanResponse,
  OrchestrationRunSnapshot,
  SkillAsset,
} from "@aifc/protocol";
import WebSocket from "ws";

import { AssistantConfigStore } from "../assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { pickBestNode } from "../collaboration/scheduler.js";
import { SqliteAssetsStore } from "../db/assets-store.js";
import { SqliteOrchestrationStore } from "../db/orchestration-store.js";
import { DeviceManager } from "../devices/device-manager.js";
import { InboundOpenClawRegistry } from "../openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { signJwtHs256, type AuthConfig } from "../server/auth-middleware.js";
import { createHttpServer } from "../server/http-server.js";
import {
  attachNodeBridgeWs,
  NodeBridgeRegistry,
} from "../server/node-bridge-ws.js";
import { attachGatewayWebSocketServer } from "../server/ws-server.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

const TEST_JWT_SECRET = "p1-unit-test-jwt-secret-key-2026";
const TEST_NODE_TOKEN = "p1-shared-node-bridge-token";

type TestGatewayHarness = {
  baseUrl: string;
  wsBaseUrl: string;
  server: http.Server;
  store: SqliteOrchestrationStore;
  assetsStore: SqliteAssetsStore;
  nodeBridge: NodeBridgeRegistry;
  orchestration: OrchestrationRuntimeEngine;
  close: () => Promise<void>;
};

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

async function startP1TestGateway(options?: {
  orchestrationSqlitePath?: string;
  assetsSqlitePath?: string;
  auth?: Partial<AuthConfig>;
  seedDefaultRun?: boolean;
}): Promise<TestGatewayHarness> {
  const devices = new DeviceManager([]);
  const assistantConfig = new AssistantConfigStore();
  const hiddenIds = new HiddenAssistantIds();
  const delistedIds = new DelistedAssistantIds();
  const sessions = new SessionStore([
    { id: "workspace-demo", title: "P1 Test Workspace", status: "active" },
  ]);
  const trainingProgress = new TrainingProgressStore();
  const trainingSessions = new TrainingSessionStore();

  const store = new SqliteOrchestrationStore(
    options?.orchestrationSqlitePath ?? ":memory:",
  );
  await store.init();

  const assetsStore = new SqliteAssetsStore(
    options?.assetsSqlitePath ?? ":memory:",
  );
  await assetsStore.init();

  const validTokens = new Set<string>([TEST_NODE_TOKEN]);
  const inboundRegistry = new InboundOpenClawRegistry(validTokens);
  const nodeBridge = new NodeBridgeRegistry({
    validTokens,
    jwtSecret: options?.auth?.jwtSecret ?? TEST_JWT_SECRET,
    store,
    devices,
    autoStartSweep: false,
  });

  const openClaw = new OpenClawGatewayService({
    enabled: true,
    mode: "local",
    inboundRegistry,
    assistantId: "aifc-gateway",
    defaultAgentId: "default",
    requestTimeoutMs: 5_000,
  });

  const orchestration = new OrchestrationRuntimeEngine({
    openClaw,
    assistantConfig,
    store,
    assetsStore,
    nodeBridge,
    seedDefaultRun: options?.seedDefaultRun ?? false,
    autoStartScheduler: false,
  });
  await orchestration.init();

  const authOpts: Partial<AuthConfig> = {
    mode: "compat",
    jwtSecret: TEST_JWT_SECRET,
    corsOrigins: ["http://localhost:5173"],
    nodeEnv: "test",
    ...options?.auth,
  };

  const server = createHttpServer({
    devices,
    sessions,
    openClaw,
    assistantConfig,
    trainingProgress,
    trainingSessions,
    hiddenIds,
    delistedIds,
    orchestration,
    orchestrationStore: store,
    assetsStore,
    nodeBridge,
    auth: authOpts,
  });

  attachGatewayWebSocketServer({
    server,
    path: "/ws",
    devices,
    sessions,
    openClaw,
    assistantConfig,
    hiddenIds,
    delistedIds,
    orchestration,
    auth: authOpts,
  });

  attachNodeBridgeWs({
    server,
    path: "/ws/node-bridge",
    registry: nodeBridge,
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    orchestration.dispose();
    nodeBridge.closeAll();
    inboundRegistry.closeAll();
    await openClaw.disconnect();
    store.close();
    assetsStore.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  activeCleanups.push(close);

  return {
    baseUrl,
    wsBaseUrl,
    server,
    store,
    assetsStore,
    nodeBridge,
    orchestration,
    close,
  };
}

function waitForWsMessage<T = unknown>(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 4_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error("Timed out waiting for matching WebSocket frame"));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.off("message", onMessage);
          resolve(parsed as T);
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.on("message", onMessage);
  });
}

async function connectTestNode(
  wsBaseUrl: string,
  params: {
    nodeId: string;
    hostType?: string;
    repoRoots?: string[];
    dialects?: string[];
    maxSlots?: number;
    availability?: NodeAvailability;
    telemetry?: NodeIdleTelemetry;
  },
): Promise<WebSocket> {
  const ws = new WebSocket(`${wsBaseUrl}/ws/node-bridge`);
  activeCleanups.push(async () => {
    if (ws.readyState === WebSocket.OPEN) ws.close();
  });

  await waitForWsMessage(
    ws,
    (m) => m.type === "event" && m.event === "node.bridge.ready",
  );

  const ackPromise = waitForWsMessage(
    ws,
    (m) => m.type === "node.register_ok",
  );
  ws.send(
    JSON.stringify({
      type: "node.register",
      token: TEST_NODE_TOKEN,
      nodeId: params.nodeId,
      hostType: params.hostType ?? "aifc-node",
      hostname: `${params.nodeId}.local`,
      repoRoots: params.repoRoots ?? ["/tmp/p1-repo"],
      capabilities: {
        dialects: params.dialects ?? ["gemini", "claude-code", "codex"],
        supportsWorktree: true,
        sandboxBackends: ["seatbelt", "process-guarded"],
        maxConcurrentSlots: params.maxSlots ?? 4,
      },
      ...(params.availability ? { availability: params.availability } : {}),
      ...(params.telemetry ? { telemetry: params.telemetry } : {}),
    }),
  );
  await ackPromise;
  return ws;
}

describe("P1 Stage 3 Gateway Verification", () => {
  it("scores and filters nodes strictly by idle_ready > freeSlotRatio > cpuLoad1m > hidIdleSec in pickBestNode", () => {
    const makeNode = (
      nodeId: string,
      overrides: Partial<NodeSummary>,
    ): NodeSummary => ({
      nodeId,
      tenantId: "tenant-default",
      hostType: "aifc-node",
      hostname: `${nodeId}.local`,
      status: "idle",
      availability: "idle_ready",
      telemetry: {
        hidIdleSec: 300,
        cpuLoad1m: 2.0,
        memoryFreePct: 60,
        userActive: false,
        inAllowedWindow: true,
      },
      activeSlots: 0,
      maxSlots: 4,
      capabilities: {
        dialects: ["gemini", "codex"],
        supportsWorktree: true,
        sandboxBackends: ["seatbelt"],
        maxConcurrentSlots: 4,
      },
      repoRoots: ["/workspace/repo-alpha"],
      lastHeartbeatAt: Date.now(),
      connected: true,
      ...overrides,
    });

    const nodes: NodeSummary[] = [
      makeNode("node-offline", { status: "offline", availability: "offline" }),
      makeNode("node-user-busy", {
        availability: "user_active_busy",
        telemetry: {
          hidIdleSec: 3,
          cpuLoad1m: 0.2,
          memoryFreePct: 90,
          userActive: true,
          inAllowedWindow: true,
        },
      }),
      makeNode("node-wrong-repo", { repoRoots: ["/workspace/other-repo"] }),
      makeNode("node-wrong-dialect", {
        capabilities: {
          dialects: ["openclaw"],
          supportsWorktree: true,
          sandboxBackends: ["seatbelt"],
          maxConcurrentSlots: 4,
        },
      }),
      makeNode("node-slot-half", {
        activeSlots: 2,
        maxSlots: 4,
        telemetry: {
          hidIdleSec: 900,
          cpuLoad1m: 0.5,
          memoryFreePct: 80,
          userActive: false,
          inAllowedWindow: true,
        },
      }),
      makeNode("node-idle-high-cpu", {
        activeSlots: 0,
        maxSlots: 4,
        telemetry: {
          hidIdleSec: 800,
          cpuLoad1m: 4.5,
          memoryFreePct: 55,
          userActive: false,
          inAllowedWindow: true,
        },
      }),
      makeNode("node-idle-best", {
        activeSlots: 0,
        maxSlots: 4,
        telemetry: {
          hidIdleSec: 600,
          cpuLoad1m: 1.1,
          memoryFreePct: 70,
          userActive: false,
          inAllowedWindow: true,
        },
      }),
    ];

    // 1. Idle/normal task picks idle_ready node with highest free slot ratio and lowest CPU load
    const chosen = pickBestNode(
      {
        taskId: "t-idle",
        preferredDialect: "gemini",
        priority: "idle",
        repoRoot: "/workspace/repo-alpha",
      },
      nodes,
    );
    assert.equal(chosen?.nodeId, "node-idle-best");

    // 2. When only user_active_busy is online, idle task gets undefined while urgent task is allowed
    const busyOnly = [nodes[1]];
    assert.equal(
      pickBestNode(
        {
          taskId: "t-idle-blocked",
          preferredDialect: "gemini",
          priority: "idle",
          repoRoot: "/workspace/repo-alpha",
        },
        busyOnly,
      ),
      undefined,
    );
    assert.equal(
      pickBestNode(
        {
          taskId: "t-urgent-allowed",
          preferredDialect: "gemini",
          priority: "urgent",
          repoRoot: "/workspace/repo-alpha",
        },
        busyOnly,
      )?.nodeId,
      "node-user-busy",
    );
  });

  it("matches idle_ready nodes automatically, handles node.preempted on user return, and seamlessly reschedules onto another idle_ready node", async () => {
    const gw = await startP1TestGateway();

    const frontendWs = new WebSocket(`${gw.wsBaseUrl}/ws`);
    activeCleanups.push(async () => {
      if (frontendWs.readyState === WebSocket.OPEN) frontendWs.close();
    });
    await waitForWsMessage(
      frontendWs,
      (m) => m.type === "event" && m.event === "connect.challenge",
    );
    const subAck = waitForWsMessage(frontendWs, (m) => m.type === "subscribed");
    frontendWs.send(JSON.stringify({ type: "subscribe" }));
    await subAck;

    // Connect Node A (idle_ready, lower CPU load -> preferred first) and Node B (idle_ready, backup)
    const nodeAWs = await connectTestNode(gw.wsBaseUrl, {
      nodeId: "aifc-node-mac-a",
      repoRoots: ["/tmp/p1-repo"],
      availability: "idle_ready",
      telemetry: {
        hidIdleSec: 480,
        cpuLoad1m: 1.0,
        memoryFreePct: 75,
        userActive: false,
        inAllowedWindow: true,
        preemptCount: 0,
      },
    });

    const nodeBWs = await connectTestNode(gw.wsBaseUrl, {
      nodeId: "aifc-node-mac-b",
      repoRoots: ["/tmp/p1-repo"],
      availability: "idle_ready",
      telemetry: {
        hidIdleSec: 320,
        cpuLoad1m: 2.6,
        memoryFreePct: 60,
        userActive: false,
        inAllowedWindow: true,
        preemptCount: 0,
      },
    });

    let firstDispatchId = "";
    let secondDispatchId = "";

    const firstExecOnA = new Promise<DispatchExecuteParams>((resolve) => {
      nodeAWs.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as NodeBridgeFrame;
        if (frame.type !== "req") return;
        const req = frame as NodeRpcRequestFrame;
        if (req.method === "worktree.provision") {
          nodeAWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                worktreePath: `/tmp/wt-a/${req.params.dispatchId}`,
                branchName: req.params.branchName,
                headSha: "111aaaa",
              },
            }),
          );
        } else if (req.method === "dispatch.execute") {
          firstDispatchId = req.params.dispatchId;
          nodeAWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: { accepted: true, sessionId: "sess-node-a-1" },
            }),
          );
          resolve(req.params);
        }
      });
    });

    const secondExecOnB = new Promise<DispatchExecuteParams>((resolve) => {
      nodeBWs.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as NodeBridgeFrame;
        if (frame.type !== "req") return;
        const req = frame as NodeRpcRequestFrame;
        if (req.method === "worktree.provision") {
          nodeBWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                worktreePath: `/tmp/wt-b/${req.params.dispatchId}`,
                branchName: req.params.branchName,
                headSha: "222bbbb",
              },
            }),
          );
        } else if (req.method === "dispatch.execute") {
          secondDispatchId = req.params.dispatchId;
          nodeBWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: { accepted: true, sessionId: "sess-node-b-1" },
            }),
          );
          resolve(req.params);
        }
      });
    });

    // Create auto-scheduled Run -> should automatically place onto Node A
    const createRes = await fetch(`${gw.baseUrl}/api/orchestration/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Idle Preemption Reschedule Run",
        goal: "Run background refactor without disturbing active workstation users",
        repository: "/tmp/p1-repo",
        baseBranch: "main",
        autoSchedule: true,
        priority: "idle",
        tasks: [
          {
            key: "refactor",
            title: "Refactor service module",
            preferredDialect: "gemini",
            worktreeMode: "new-child",
          },
        ],
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as OrchestrationRunSnapshot;
    const runId = created.run.runId;
    const taskId = created.tasks[0].taskId;

    const execA = await firstExecOnA;
    assert.equal(execA.priority, "idle");
    assert.equal(created.dispatches[0].nodeId, "aifc-node-mac-a");

    // Verify GET /api/nodes?availability=idle_ready works and shows telemetry
    const idleNodesRes = await fetch(
      `${gw.baseUrl}/api/nodes?availability=idle_ready`,
    );
    assert.equal(idleNodesRes.status, 200);
    const idleNodesBody = (await idleNodesRes.json()) as ListNodesResponse;
    assert.equal(idleNodesBody.nodes.length, 2);

    // Simulate user returning to Node A -> emits `node.preempted`
    const preemptEventPromise = waitForWsMessage<{
      event: string;
      payload: {
        nodeId: string;
        dispatchId: string;
        requeueCount: number;
        hidIdleSec: number;
      };
    }>(
      frontendWs,
      (m) => m.type === "event" && m.event === "orchestration.preempted",
    );

    nodeAWs.send(
      JSON.stringify({
        type: "event",
        event: "node.preempted",
        data: {
          nodeId: "aifc-node-mac-a",
          dispatchId: firstDispatchId,
          runId,
          taskId,
          reason: "user_activity_detected",
          hidIdleSec: 4,
          ts: Date.now(),
        },
      }),
    );

    const preemptWsMsg = await preemptEventPromise;
    assert.equal(preemptWsMsg.payload.nodeId, "aifc-node-mac-a");
    assert.equal(preemptWsMsg.payload.requeueCount, 1);

    // Scheduler must automatically re-dispatch the preempted task to Node B!
    const execB = await secondExecOnB;
    assert.equal(execB.taskId, taskId);
    assert.notEqual(secondDispatchId, firstDispatchId);

    // Wait briefly for post-dispatch snapshot persistence
    await new Promise((r) => setTimeout(r, 30));

    const snapRes = await fetch(
      `${gw.baseUrl}/api/orchestration/runs/${runId}`,
    );
    const snap = (await snapRes.json()) as OrchestrationRunSnapshot;
    assert.equal(snap.dispatches.length, 2);
    const preemptedDisp = snap.dispatches.find(
      (d) => d.dispatchId === firstDispatchId,
    );
    const activeDisp = snap.dispatches.find(
      (d) => d.dispatchId === secondDispatchId,
    );
    assert.equal(preemptedDisp?.status as string, "preempted");
    assert.equal(activeDisp?.nodeId, "aifc-node-mac-b");
    assert.equal(activeDisp?.status, "working");
    assert.equal(snap.tasks[0].requeueCount, 1);
    assert.ok(
      snap.mailbox.some((m) => m.subject.includes("Preempted on aifc-node-mac-a")),
    );

    // Node A availability must now be `user_active_busy` with `preemptCount: 1`
    const allNodesRes = await fetch(`${gw.baseUrl}/api/nodes`);
    const allNodesBody = (await allNodesRes.json()) as ListNodesResponse;
    const nodeASummary = allNodesBody.nodes.find(
      (n) => n.nodeId === "aifc-node-mac-a",
    );
    assert.equal(nodeASummary?.availability, "user_active_busy");
    assert.equal(nodeASummary?.telemetry?.preemptCount, 1);
    assert.equal(nodeASummary?.activeSlots, 0);
  });

  it("generates a persisted multi-stage DAG via POST /api/orchestration/runs/:runId/plan and triggers scheduler tick", async () => {
    const gw = await startP1TestGateway();

    // 1. Create an initial empty draft run
    const draftRes = await fetch(`${gw.baseUrl}/api/orchestration/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "CSV Export Feature",
        goal: "Draft run awaiting planner",
        tasks: [],
      }),
    });
    assert.equal(draftRes.status, 200);
    const draft = (await draftRes.json()) as OrchestrationRunSnapshot;

    // 2. Plan multi-stage DAG via POST /api/orchestration/runs/:runId/plan
    const planRes = await fetch(
      `${gw.baseUrl}/api/orchestration/runs/${draft.run.runId}/plan`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: "Add CSV order export API with strict unit test verification",
          repoRoot: "/tmp/p1-orders-repo",
          baseRef: "main",
          defaultGateCommand: "pnpm typecheck && pnpm test",
          autoRework: true,
          maxReworkAttempts: 3,
          autoMerge: true,
          autoSchedule: false,
        }),
      },
    );
    assert.equal(planRes.status, 200);
    const planned = (await planRes.json()) as OrchestrationPlanResponse;
    assert.equal(planned.ok, true);
    assert.equal(planned.plannerSource, "builtin-lifecycle");
    assert.equal(planned.plannedTasks.length, 3);
    assert.equal(planned.plannedTasks[0].status, "ready");
    assert.deepEqual(planned.plannedTasks[0].dependsOn, []);
    assert.deepEqual(planned.plannedTasks[1].dependsOn, [
      planned.plannedTasks[0].taskId,
    ]);
    assert.equal(planned.plannedTasks[1].status, "pending");
    assert.deepEqual(planned.plannedTasks[2].dependsOn, [
      planned.plannedTasks[1].taskId,
    ]);
    assert.equal(
      planned.plannedTasks[0].spec.gateCommand,
      "pnpm typecheck && pnpm test",
    );
    assert.equal(planned.plannedTasks[0].maxReworkAttempts, 3);
    assert.equal(planned.plannedTasks[0].autoMerge, true);

    // 3. Connect node and trigger explicit POST /api/orchestration/scheduler/tick
    const nodeWs = await connectTestNode(gw.wsBaseUrl, {
      nodeId: "aifc-planner-node-01",
      repoRoots: ["/tmp/p1-orders-repo"],
      availability: "idle_ready",
    });
    nodeWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as NodeBridgeFrame;
      if (frame.type !== "req") return;
      if (frame.method === "worktree.provision") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: {
              worktreePath: `/tmp/wt/${frame.params.dispatchId}`,
              branchName: frame.params.branchName,
              headSha: "abc1111",
            },
          }),
        );
      } else if (frame.method === "dispatch.execute") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: { accepted: true, sessionId: "sess-plan-1" },
          }),
        );
      }
    });

    const tickRes = await fetch(
      `${gw.baseUrl}/api/orchestration/scheduler/tick`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: draft.run.runId }),
      },
    );
    assert.equal(tickRes.status, 200);
    const tickBody = (await tickRes.json()) as {
      ok: boolean;
      matched: Array<{ taskId: string; nodeId: string }>;
    };
    assert.equal(tickBody.ok, true);
    assert.equal(tickBody.matched.length, 1);
    assert.equal(tickBody.matched[0].taskId, planned.plannedTasks[0].taskId);
    assert.equal(tickBody.matched[0].nodeId, "aifc-planner-node-01");
  });

  it("closes the Auto-QA failure -> automatic rework -> pass -> worktree.merge + worktree.cleanup loop, plus rework exhaustion & merge conflict NeedsYou", async () => {
    const gw = await startP1TestGateway();

    const frontendWs = new WebSocket(`${gw.wsBaseUrl}/ws`);
    activeCleanups.push(async () => {
      if (frontendWs.readyState === WebSocket.OPEN) frontendWs.close();
    });
    await waitForWsMessage(
      frontendWs,
      (m) => m.type === "event" && m.event === "connect.challenge",
    );
    const subAck = waitForWsMessage(frontendWs, (m) => m.type === "subscribed");
    frontendWs.send(JSON.stringify({ type: "subscribe" }));
    await subAck;

    const nodeWs = await connectTestNode(gw.wsBaseUrl, {
      nodeId: "aifc-qa-node-01",
      repoRoots: ["/tmp/p1-automerge-repo"],
      availability: "idle_ready",
    });

    const rpcHistory: string[] = [];
    const executedPrompts: Array<{ dispatchId: string; prompt: string }> = [];
    let simulateMergeConflict = false;
    let resolveSecondExec!: (params: DispatchExecuteParams) => void;
    const secondExecPromise = new Promise<DispatchExecuteParams>((resolve) => {
      resolveSecondExec = resolve;
    });
    let resolveFinalCleanup!: () => void;
    const finalCleanupPromise = new Promise<void>((resolve) => {
      resolveFinalCleanup = resolve;
    });

    nodeWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as NodeBridgeFrame;
      if (frame.type !== "req") return;
      const req = frame as NodeRpcRequestFrame;
      rpcHistory.push(req.method);

      if (req.method === "worktree.provision") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: req.id,
            ok: true,
            result: {
              worktreePath: `/tmp/wt/${req.params.dispatchId}`,
              branchName: req.params.branchName,
              headSha: "base001",
            },
          }),
        );
      } else if (req.method === "dispatch.execute") {
        executedPrompts.push({
          dispatchId: req.params.dispatchId,
          prompt: req.params.prompt,
        });
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: req.id,
            ok: true,
            result: {
              accepted: true,
              sessionId: `sess-${executedPrompts.length}`,
            },
          }),
        );
        if (executedPrompts.length === 2) {
          resolveSecondExec(req.params);
        }
      } else if (req.method === "worktree.merge") {
        if (simulateMergeConflict) {
          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                merged: false,
                conflictFiles: ["src/orders/export.ts"],
              },
            }),
          );
        } else {
          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                merged: true,
                mergeCommitSha: "merged999sha",
              },
            }),
          );
        }
      } else if (req.method === "worktree.cleanup") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: req.id,
            ok: true,
            result: { cleaned: true },
          }),
        );
        if (rpcHistory.includes("worktree.merge") && !simulateMergeConflict) {
          resolveFinalCleanup();
        }
      }
    });

    // Part A: Create Run with maxReworkAttempts=2 & autoMerge=true
    const created = await gw.orchestration.createRun({
      title: "Auto-QA Rework & Auto-Merge Run",
      goal: "Fix export bug and auto-merge after gate passes",
      repository: "/tmp/p1-automerge-repo",
      baseBranch: "main",
      maxReworkAttempts: 2,
      autoMerge: true,
      tasks: [
        {
          key: "fix",
          title: "Implement CSV export fix",
          preferredDialect: "codex",
          worktreeMode: "new-child",
          spec: {
            gateCommand: "pnpm typecheck && pnpm test",
          },
        },
      ],
    });
    const runId = created.run.runId;
    const taskId = created.tasks[0].taskId;

    const disp1 = await gw.orchestration.startDispatch({
      runId,
      taskId,
      nodeId: "aifc-qa-node-01",
    });

    const reworkWsPromise = waitForWsMessage<{
      event: string;
      payload: { reworkCount: number; previousDispatchId: string };
    }>(
      frontendWs,
      (m) => m.type === "event" && m.event === "orchestration.rework_triggered",
    );

    // Attempt #1 fails gate (`gatePassed: false`, `exitCode: 1`)
    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.completed",
        data: {
          dispatchId: disp1.dispatchId,
          runId,
          taskId,
          commitSha: "bad1111",
          changedFiles: ["src/orders/export.ts"],
          gateCommand: "pnpm typecheck && pnpm test",
          gatePassed: false,
          sandboxBackend: "seatbelt",
          summary: "Type error TS2345 in src/orders/export.ts:42",
          exitCode: 1,
        },
      }),
    );

    const reworkWs = await reworkWsPromise;
    assert.equal(reworkWs.payload.reworkCount, 1);
    assert.equal(reworkWs.payload.previousDispatchId, disp1.dispatchId);

    // Verify Attempt #2 was automatically dispatched with failure context injected into prompt!
    const secondExec = await secondExecPromise;
    assert.ok(secondExec.prompt.includes("AUTO-QA REWORK ATTEMPT 1/2"));
    assert.ok(
      secondExec.prompt.includes("Type error TS2345 in src/orders/export.ts:42"),
    );
    assert.ok(secondExec.prompt.includes("Exit Code: 1"));

    // Attempt #2 passes gate -> triggers automatic `worktree.merge` + `worktree.cleanup`!
    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.completed",
        data: {
          dispatchId: secondExec.dispatchId,
          runId,
          taskId,
          commitSha: "good2222",
          changedFiles: ["src/orders/export.ts"],
          gateCommand: "pnpm typecheck && pnpm test",
          gatePassed: true,
          sandboxBackend: "seatbelt",
          summary: "Fixed TS2345 and passed all unit tests",
          exitCode: 0,
        },
      }),
    );

    await finalCleanupPromise;
    await new Promise((r) => setTimeout(r, 30));

    const settledSnap = gw.orchestration.getRunSnapshot(runId)!;
    assert.equal(settledSnap.run.status, "completed");
    assert.equal(settledSnap.tasks[0].status, "settled");
    assert.equal(settledSnap.tasks[0].reworkCount, 1);
    assert.equal(settledSnap.tasks[0].receipt?.merged, true);
    assert.equal(settledSnap.tasks[0].receipt?.mergeCommitSha, "merged999sha");
    const disp2Record = settledSnap.dispatches.find(
      (d) => d.dispatchId === secondExec.dispatchId,
    );
    assert.equal(disp2Record?.worktreeLease.status, "merged_cleaned");

    // Part B: Verify Auto-Merge Conflict creates `merge_conflict` NeedsYou and preserves worktree
    simulateMergeConflict = true;
    const conflictRun = await gw.orchestration.createRun({
      title: "Merge Conflict Test",
      goal: "Verify conflict escalates to NeedsYou without deleting worktree",
      repository: "/tmp/p1-automerge-repo",
      baseBranch: "main",
      autoMerge: true,
      tasks: [
        {
          key: "c1",
          title: "Conflicting change",
          preferredDialect: "codex",
          worktreeMode: "new-child",
        },
      ],
    });
    const conflictDisp = await gw.orchestration.startDispatch({
      runId: conflictRun.run.runId,
      taskId: conflictRun.tasks[0].taskId,
      nodeId: "aifc-qa-node-01",
    });
    const cleanupsBeforeConflict = rpcHistory.filter(
      (m) => m === "worktree.cleanup",
    ).length;

    await gw.orchestration.handleNodeEvent("aifc-qa-node-01", {
      type: "event",
      event: "dispatch.completed",
      data: {
        dispatchId: conflictDisp.dispatchId,
        runId: conflictRun.run.runId,
        taskId: conflictRun.tasks[0].taskId,
        commitSha: "conf3333",
        changedFiles: ["src/orders/export.ts"],
        gateCommand: "pnpm typecheck",
        gatePassed: true,
        sandboxBackend: "seatbelt",
        summary: "Gate green",
        exitCode: 0,
      },
    });

    const cleanupsAfterConflict = rpcHistory.filter(
      (m) => m === "worktree.cleanup",
    ).length;
    assert.equal(cleanupsAfterConflict, cleanupsBeforeConflict);

    const conflictSnap = gw.orchestration.getRunSnapshot(
      conflictRun.run.runId,
    )!;
    assert.equal(conflictSnap.run.status, "needs_you");
    assert.equal(conflictSnap.tasks[0].status, "needs_you");
    assert.equal(conflictSnap.needsYou[0].reason, "merge_conflict");
    assert.ok(
      conflictSnap.needsYou[0].question.includes("src/orders/export.ts"),
    );

    // Part C: Verify Rework Exhaustion creates `rework_exhausted` NeedsYou
    const exhaustRun = await gw.orchestration.createRun({
      title: "Rework Exhaustion Test",
      goal: "Verify exhaustion stops retrying",
      repository: "/tmp/p1-automerge-repo",
      maxReworkAttempts: 1,
      tasks: [
        {
          key: "e1",
          title: "Persistent failure task",
          preferredDialect: "codex",
          worktreeMode: "new-child",
        },
      ],
    });
    const exhaustDisp1 = await gw.orchestration.startDispatch({
      runId: exhaustRun.run.runId,
      taskId: exhaustRun.tasks[0].taskId,
      nodeId: "aifc-qa-node-01",
    });

    // Fail #1 -> triggers rework #1
    await gw.orchestration.completeDispatch({
      dispatchId: exhaustDisp1.dispatchId,
      commitSha: "fail1",
      gateCommand: "pnpm test",
      gatePassed: false,
      exitCode: 1,
      summary: "First test failure",
    });

    const afterFirstFail = gw.orchestration.getRunSnapshot(
      exhaustRun.run.runId,
    )!;
    assert.equal(afterFirstFail.tasks[0].reworkCount, 1);
    assert.equal(afterFirstFail.tasks[0].status, "dispatched");
    const exhaustDisp2Id = afterFirstFail.tasks[0].activeDispatchId!;

    // Fail #2 -> reaches maxReworkAttempts (1) -> escalates to NeedsYou (`rework_exhausted`)
    const afterSecondFail = await gw.orchestration.completeDispatch({
      dispatchId: exhaustDisp2Id,
      commitSha: "fail2",
      gateCommand: "pnpm test",
      gatePassed: false,
      exitCode: 1,
      summary: "Second test failure",
    });
    assert.equal(afterSecondFail.tasks[0].status, "needs_you");
    assert.equal(afterSecondFail.run.status, "needs_you");
    assert.equal(afterSecondFail.needsYou[0].reason, "rework_exhausted");
  });

  it("supports enterprise MCP & Skills CRUD, rejects plaintext secrets in envRefs, persists across SQLite restart, and mounts active assets onto dispatches", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "aifc-p1-assets-"));
    activeCleanups.push(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const assetsDbPath = join(tempDir, "assets.sqlite");

    const gw = await startP1TestGateway({
      assetsSqlitePath: assetsDbPath,
      auth: { mode: "enforce", jwtSecret: TEST_JWT_SECRET },
    });

    const tenantAToken = signJwtHs256(
      { sub: "user-a", tenantId: "tenant-alpha", role: "admin" },
      TEST_JWT_SECRET,
    ).token;
    const tenantBToken = signJwtHs256(
      { sub: "user-b", tenantId: "tenant-beta", role: "admin" },
      TEST_JWT_SECRET,
    ).token;

    const headersA = {
      Authorization: `Bearer ${tenantAToken}`,
      "Content-Type": "application/json",
    };
    const headersB = {
      Authorization: `Bearer ${tenantBToken}`,
      "Content-Type": "application/json",
    };

    // 1. Plaintext secret or KEY=VALUE in envRefs MUST be rejected with 400 INVALID_ENV_REF
    const badMcpRes1 = await fetch(`${gw.baseUrl}/api/assets/mcp`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        namespace: "github",
        name: "github-mcp",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        envRefs: ["GITHUB_TOKEN=ghp_PlaintextSecretValue123"],
      }),
    });
    assert.equal(badMcpRes1.status, 400);
    const badMcpBody1 = (await badMcpRes1.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(badMcpBody1.ok, false);
    assert.equal(badMcpBody1.code, "INVALID_ENV_REF");

    const badMcpRes2 = await fetch(`${gw.baseUrl}/api/assets/mcp`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        namespace: "openai",
        name: "openai-mcp",
        transport: "http",
        url: "https://mcp.internal.example/sse",
        envRefs: ["sk-live-plaintext-credential"],
      }),
    });
    assert.equal(badMcpRes2.status, 400);

    // 2. Valid MCP & Skill asset creation, update, visibility isolation, and soft/hard delete
    const createMcpRes = await fetch(`${gw.baseUrl}/api/assets/mcp`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        namespace: "enterprise-db",
        name: "postgres-readonly",
        version: "1.2.0",
        description: "Read-only analytics database MCP server",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@aifc/mcp-postgres-ro"],
        envRefs: ["PG_RO_DSN", "PG_SSL_MODE"],
        visibility: "tenant",
        tags: ["database", "postgres"],
      }),
    });
    assert.equal(createMcpRes.status, 201);
    const createdMcp = ((await createMcpRes.json()) as { asset: McpAsset })
      .asset;
    assert.deepEqual(createdMcp.envRefs, ["PG_RO_DSN", "PG_SSL_MODE"]);

    const deprecatedMcpRes = await fetch(`${gw.baseUrl}/api/assets/mcp`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        namespace: "legacy",
        name: "old-mcp",
        transport: "http",
        url: "http://127.0.0.1:9999/mcp",
        envRefs: [],
      }),
    });
    const deprecatedMcp = (
      (await deprecatedMcpRes.json()) as { asset: McpAsset }
    ).asset;

    // Cross-tenant PATCH by Tenant B on Tenant A's asset MUST return 403 FORBIDDEN
    const crossPatchRes = await fetch(
      `${gw.baseUrl}/api/assets/mcp/${createdMcp.id}`,
      {
        method: "PATCH",
        headers: headersB,
        body: JSON.stringify({ description: "hijacked" }),
      },
    );
    assert.equal(crossPatchRes.status, 403);

    // Tenant B listing must NOT see Tenant A's `visibility: "tenant"` MCP asset
    const listBRes = await fetch(`${gw.baseUrl}/api/assets/mcp`, {
      headers: headersB,
    });
    const listB = (await listBRes.json()) as ListMcpAssetsResponse;
    assert.equal(listB.total, 0);

    // Soft-delete (deprecate) `deprecatedMcp`
    const delMcpRes = await fetch(
      `${gw.baseUrl}/api/assets/mcp/${deprecatedMcp.id}`,
      {
        method: "DELETE",
        headers: headersA,
      },
    );
    assert.equal(delMcpRes.status, 200);

    // Create & PATCH a Skill asset
    const createSkillRes = await fetch(`${gw.baseUrl}/api/assets/skills`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        namespace: "architecture",
        name: "clean-ddd-guardrails",
        version: "2.0.0",
        description: "Enforces hexagonal ports & adapters",
        contentMd: "# Clean Architecture Skill\nAlways invert dependencies.",
        visibility: "public",
        tags: ["ddd", "typescript"],
      }),
    });
    assert.equal(createSkillRes.status, 201);
    const createdSkill = (
      (await createSkillRes.json()) as { asset: SkillAsset }
    ).asset;

    const patchSkillRes = await fetch(
      `${gw.baseUrl}/api/assets/skills/${createdSkill.id}`,
      {
        method: "PATCH",
        headers: headersA,
        body: JSON.stringify({
          version: "2.1.0",
          contentMd:
            "# Clean Architecture Skill v2.1\nAlways invert dependencies and isolate domain entities.",
        }),
      },
    );
    assert.equal(patchSkillRes.status, 200);
    const updatedSkill = (
      (await patchSkillRes.json()) as { asset: SkillAsset }
    ).asset;
    assert.equal(updatedSkill.version, "2.1.0");

    // Public skill IS visible to Tenant B
    const listSkillsBRes = await fetch(
      `${gw.baseUrl}/api/assets/skills?tag=ddd`,
      { headers: headersB },
    );
    const listSkillsB =
      (await listSkillsBRes.json()) as ListSkillAssetsResponse;
    assert.equal(listSkillsB.total, 1);
    assert.equal(listSkillsB.items[0].id, createdSkill.id);

    // 3. Connect execution node for Tenant A and verify dispatch.execute receives assembled `mountedAssets`
    const nodeWs = new WebSocket(`${gw.wsBaseUrl}/ws/node-bridge`);
    activeCleanups.push(async () => {
      if (nodeWs.readyState === WebSocket.OPEN) nodeWs.close();
    });
    await waitForWsMessage(
      nodeWs,
      (m) => m.type === "event" && m.event === "node.bridge.ready",
    );
    const ackPromise = waitForWsMessage(
      nodeWs,
      (m) => m.type === "node.register_ok",
    );
    nodeWs.send(
      JSON.stringify({
        type: "node.register",
        token: tenantAToken,
        nodeId: "aifc-asset-node-01",
        hostType: "aifc-node",
        hostname: "AssetHost.local",
        repoRoots: ["/tmp/tenant-alpha-repo"],
        capabilities: {
          dialects: ["claude-code"],
          supportsWorktree: true,
          sandboxBackends: ["seatbelt"],
          maxConcurrentSlots: 2,
        },
      }),
    );
    await ackPromise;

    const capturedExecute = new Promise<DispatchExecuteParams>((resolve) => {
      nodeWs.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as NodeBridgeFrame;
        if (frame.type !== "req") return;
        const req = frame as NodeRpcRequestFrame;
        if (req.method === "worktree.provision") {
          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                worktreePath: `/tmp/wt/${req.params.dispatchId}`,
                branchName: req.params.branchName,
                headSha: "777aaaa",
              },
            }),
          );
        } else if (req.method === "dispatch.execute") {
          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: { accepted: true, sessionId: "sess-mounted-01" },
            }),
          );
          resolve(req.params);
        }
      });
    });

    const createRunRes = await fetch(`${gw.baseUrl}/api/orchestration/runs`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        title: "Mounted Assets Dispatch Run",
        goal: "Query analytics schema with ephemeral MCP & DDD skill",
        repository: "/tmp/tenant-alpha-repo",
        mountedAssetIds: {
          mcpIds: [createdMcp.id, deprecatedMcp.id],
          skillIds: [createdSkill.id],
        },
        tasks: [
          {
            key: "t-mount",
            title: "Build analytics query",
            preferredDialect: "claude-code",
            worktreeMode: "new-child",
          },
        ],
      }),
    });
    assert.equal(createRunRes.status, 200);
    const runSnap = (await createRunRes.json()) as OrchestrationRunSnapshot;

    const dispRes = await fetch(
      `${gw.baseUrl}/api/orchestration/runs/${runSnap.run.runId}/dispatches`,
      {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({
          taskId: runSnap.tasks[0].taskId,
          nodeId: "aifc-asset-node-01",
        }),
      },
    );
    assert.equal(dispRes.status, 200);

    const execParams = await capturedExecute;
    assert.ok(execParams.mountedAssets);
    // Only the active MCP asset is mounted; the deprecated MCP asset is excluded!
    assert.equal(execParams.mountedAssets.mcpServers.length, 1);
    assert.equal(execParams.mountedAssets.mcpServers[0].id, createdMcp.id);
    assert.deepEqual(execParams.mountedAssets.mcpServers[0].envRefs, [
      "PG_RO_DSN",
      "PG_SSL_MODE",
    ]);
    assert.equal(execParams.mountedAssets.skills.length, 1);
    assert.equal(
      execParams.mountedAssets.skills[0].name,
      "clean-ddd-guardrails",
    );
    assert.ok(
      execParams.mountedAssets.skills[0].contentMd.includes("v2.1"),
    );

    // 4. Hard-delete the deprecated MCP asset and verify SQLite persistence across restart
    const hardDelRes = await fetch(
      `${gw.baseUrl}/api/assets/mcp/${deprecatedMcp.id}?hard=true`,
      {
        method: "DELETE",
        headers: headersA,
      },
    );
    assert.equal(hardDelRes.status, 200);

    nodeWs.close();
    await gw.close();

    const reopenedAssets = new SqliteAssetsStore(assetsDbPath);
    activeCleanups.push(async () => reopenedAssets.close());
    const persistedMcps = await reopenedAssets.listMcpAssets({
      requesterTenantId: "tenant-alpha",
    });
    assert.equal(persistedMcps.total, 1);
    assert.equal(persistedMcps.items[0].id, createdMcp.id);

    const persistedSkills = await reopenedAssets.listSkillAssets({
      requesterTenantId: "tenant-alpha",
    });
    assert.equal(persistedSkills.total, 1);
    assert.equal(persistedSkills.items[0].version, "2.1.0");
  });

  it("transparently normalizes legacy pre-P1 hostType in both /ws/node-bridge handshakes and historical SQLite rows to 'aifc-node' with zero brand leak", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "aifc-p1-compat-"));
    activeCleanups.push(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const orchDbPath = join(tempDir, "orchestration.sqlite");

    // Seed a historical pre-P1 SQLite row with host_type = 'legacy-ide-host'
    const initStore = new SqliteOrchestrationStore(orchDbPath);
    initStore.close();
    const rawDb = new DatabaseSync(orchDbPath);
    rawDb
      .prepare(
        `INSERT INTO execution_nodes (
           node_id, tenant_id, host_type, hostname, status, active_slots,
           max_slots, capabilities_json, repo_roots_json, last_heartbeat_at, updated_at
         ) VALUES (?, ?, ?, ?, 'offline', 0, 2, '{}', '[]', 1000, 1000)`,
      )
      .run(
        "historical-pre-p1-node",
        "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "legacy-ide-host",
        "LegacyBox.local",
      );
    rawDb.close();

    const gw = await startP1TestGateway({
      orchestrationSqlitePath: orchDbPath,
      seedDefaultRun: true,
    });

    // Also connect a live node still sending legacy `hostType: "legacy-ide-host"` over WS
    await connectTestNode(gw.wsBaseUrl, {
      nodeId: "live-legacy-client-01",
      hostType: "legacy-ide-host",
    });

    const nodesRes = await fetch(`${gw.baseUrl}/api/nodes`);
    assert.equal(nodesRes.status, 200);
    const body = (await nodesRes.json()) as ListNodesResponse;

    const historical = body.nodes.find(
      (n) => n.nodeId === "historical-pre-p1-node",
    );
    const liveLegacy = body.nodes.find(
      (n) => n.nodeId === "live-legacy-client-01",
    );
    assert.equal(historical?.hostType, "aifc-node");
    assert.equal(liveLegacy?.hostType, "aifc-node");

    // Verify seeded showcase run has zero legacy brand strings
    const runsRes = await fetch(`${gw.baseUrl}/api/orchestration/runs`);
    const runsText = await runsRes.text();
    assert.ok(runsText.includes("run-aifc-core-01"));
    assert.ok(!/legacy-ide-host/i.test(runsText));
  });
});
