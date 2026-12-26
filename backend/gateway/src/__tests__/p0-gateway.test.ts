import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type {
  NodeBridgeFrame,
  NodeRpcRequestFrame,
  NodeSummary,
} from "@aifc/protocol";
import WebSocket from "ws";

import { AssistantConfigStore } from "../assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { SqliteOrchestrationStore } from "../db/orchestration-store.js";
import { saveAssistantsStatePg } from "../db/persistence-pg.js";
import { DeviceManager } from "../devices/device-manager.js";
import { InboundOpenClawRegistry } from "../openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { signJwtHs256, type AuthConfig } from "../server/auth-middleware.js";
import { createHttpServer } from "../server/http-server.js";
import {
  attachNodeBridgeWs,
  NodeBridgeRegistry,
} from "../server/node-bridge-ws.js";
import { attachOpenClawInboundWs } from "../server/openclaw-inbound-ws.js";
import { attachGatewayWebSocketServer } from "../server/ws-server.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

const TEST_JWT_SECRET = "p0-unit-test-jwt-secret-key-2026";
const TEST_NODE_TOKEN = "p0-shared-node-bridge-token";

type TestGatewayHarness = {
  baseUrl: string;
  wsBaseUrl: string;
  server: http.Server;
  store: SqliteOrchestrationStore;
  nodeBridge: NodeBridgeRegistry;
  inboundRegistry: InboundOpenClawRegistry;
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

async function startTestGateway(options?: {
  sqlitePath?: string;
  auth?: Partial<AuthConfig>;
  seedDefaultRun?: boolean;
  pool?: import("pg").Pool;
}): Promise<TestGatewayHarness> {
  const devices = new DeviceManager([]);
  const assistantConfig = new AssistantConfigStore();
  const hiddenIds = new HiddenAssistantIds();
  const delistedIds = new DelistedAssistantIds();
  const sessions = new SessionStore([
    { id: "workspace-demo", title: "Test workspace", status: "active" },
  ]);
  const trainingProgress = new TrainingProgressStore();
  const trainingSessions = new TrainingSessionStore();

  const store = new SqliteOrchestrationStore(options?.sqlitePath ?? ":memory:");
  await store.init();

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
    nodeBridge,
    seedDefaultRun: options?.seedDefaultRun ?? false,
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
    nodeBridge,
    pool: options?.pool,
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

  attachOpenClawInboundWs({
    server,
    path: "/ws/openclaw-inbound",
    registry: inboundRegistry,
    devices,
    hiddenIds,
    nodeBridge,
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  activeCleanups.push(close);

  return {
    baseUrl,
    wsBaseUrl,
    server,
    store,
    nodeBridge,
    inboundRegistry,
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

describe("P0 Stage 3 Gateway Verification", () => {
  it("enforces HS256 JWT auth (401 without token), restricts CORS in enforce mode, and mints dev tokens", async () => {
    const gw = await startTestGateway({
      auth: {
        mode: "enforce",
        jwtSecret: TEST_JWT_SECRET,
        corsOrigins: ["http://localhost:5173"],
        nodeEnv: "development",
      },
    });

    // 1. Whitelisted GET /healthz succeeds without token and never returns `*` CORS
    const healthRes = await fetch(`${gw.baseUrl}/healthz`, {
      headers: { Origin: "https://untrusted.example.com" },
    });
    assert.equal(healthRes.status, 200);
    assert.notEqual(
      healthRes.headers.get("access-control-allow-origin"),
      "*",
    );
    assert.equal(healthRes.headers.get("access-control-allow-origin"), null);

    // Trusted origin is echoed cleanly
    const preflightRes = await fetch(`${gw.baseUrl}/api/nodes`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(
      preflightRes.headers.get("access-control-allow-origin"),
      "http://localhost:5173",
    );

    // 2. Protected route without Bearer token returns 401 UNAUTHORIZED
    const unauthRes = await fetch(
      `${gw.baseUrl}/api/cluster/instances?tenantId=tenant-default`,
    );
    assert.equal(unauthRes.status, 401);
    const unauthBody = (await unauthRes.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    assert.equal(unauthBody.ok, false);
    assert.equal(unauthBody.error.code, "UNAUTHORIZED");

    // 3. Expired token returns 401
    const expired = signJwtHs256(
      { sub: "user-1", tenantId: "tenant-default", expiresInSec: 1 },
      "wrong-secret",
    );
    const badTokenRes = await fetch(`${gw.baseUrl}/api/nodes`, {
      headers: { Authorization: `Bearer ${expired.token}` },
    });
    assert.equal(badTokenRes.status, 401);

    // 4. POST /api/auth/dev-token mints a valid HS256 JWT
    const devTokenRes = await fetch(`${gw.baseUrl}/api/auth/dev-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: "tester-01",
        tenantId: "tenant-default",
        role: "admin",
      }),
    });
    assert.equal(devTokenRes.status, 200);
    const devTokenBody = (await devTokenRes.json()) as {
      ok: boolean;
      token: string;
      userId: string;
      tenantId: string;
    };
    assert.equal(devTokenBody.ok, true);
    assert.equal(devTokenBody.userId, "tester-01");
    assert.ok(devTokenBody.token.split(".").length === 3);

    // 5. Protected route succeeds with minted JWT
    const authedNodesRes = await fetch(`${gw.baseUrl}/api/nodes`, {
      headers: { Authorization: `Bearer ${devTokenBody.token}` },
    });
    assert.equal(authedNodesRes.status, 200);
    const authedNodesBody = (await authedNodesRes.json()) as {
      ok: boolean;
      nodes: NodeSummary[];
    };
    assert.equal(authedNodesBody.ok, true);
  });

  it("blocks POST /api/auth/dev-token with 403 when NODE_ENV=production", async () => {
    const gw = await startTestGateway({
      auth: {
        mode: "enforce",
        jwtSecret: TEST_JWT_SECRET,
        nodeEnv: "production",
      },
    });

    const res = await fetch(`${gw.baseUrl}/api/auth/dev-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "prod-probe" }),
    });
    assert.equal(res.status, 403);
  });

  it("eliminates 404s across all 16 P0 query/sub-path routes plus subtask and node routes", async () => {
    const gw = await startTestGateway({
      auth: { mode: "enforce", jwtSecret: TEST_JWT_SECRET },
    });

    const { token } = signJwtHs256(
      {
        sub: "user-p0",
        userId: "user-p0",
        tenantId: "tenant-default",
        role: "admin",
      },
      TEST_JWT_SECRET,
    );
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    const routeMatrix: Array<{
      method: "GET" | "POST";
      path: string;
      body?: Record<string, unknown>;
    }> = [
      // 16 locked routes from P0 contract section 2.1
      {
        method: "GET",
        path: "/api/skills?category=ai&status=published&search=agent&sortBy=createdAt&limit=10&offset=0",
      },
      {
        method: "GET",
        path: "/api/tasks?tenantId=tenant-default&status=pending&limit=10&offset=0",
      },
      {
        method: "GET",
        path: "/api/tasks/available?tenantId=tenant-default&limit=5",
      },
      {
        method: "POST",
        path: "/api/tasks/task-123/claim?tenantId=tenant-default",
        body: { userId: "user-p0" },
      },
      {
        method: "POST",
        path: "/api/tasks/task-123/assign",
        body: { assignedUserId: "user-p0" },
      },
      {
        method: "POST",
        path: "/api/tasks/task-123/match",
        body: {},
      },
      {
        method: "POST",
        path: "/api/tenants/tenant-default/openclaw",
        body: { type: "self-hosted", url: "ws://127.0.0.1:18789" },
      },
      {
        method: "GET",
        path: "/api/teams?tenantId=tenant-default&userId=user-p0",
      },
      {
        method: "POST",
        path: "/api/teams/team-123/transfer",
        body: { currentOwnerId: "user-p0", newOwnerId: "user-p1" },
      },
      {
        method: "GET",
        path: "/api/queue?tenantId=tenant-default&status=pending&limit=20&offset=0",
      },
      {
        method: "GET",
        path: "/api/queue/stats?tenantId=tenant-default",
      },
      {
        method: "GET",
        path: "/api/cluster/instances?tenantId=tenant-default&status=online",
      },
      {
        method: "POST",
        path: "/api/cluster/instances/inst-001/heartbeat",
      },
      {
        method: "POST",
        path: "/api/cluster/instances/inst-001/load",
        body: { load: 2 },
      },
      {
        method: "GET",
        path: "/api/cluster/stats?tenantId=tenant-default",
      },
      {
        method: "GET",
        path: "/api/cluster/available?tenantId=tenant-default",
      },
      // Additional Stage 1 subtask & P0 node endpoints
      {
        method: "POST",
        path: "/api/subtasks/sub-001/assign",
        body: { userId: "user-p0" },
      },
      {
        method: "POST",
        path: "/api/subtasks/sub-001/complete",
        body: { result: { ok: true } },
      },
      {
        method: "GET",
        path: "/api/my/subtasks?userId=user-p0&status=pending",
      },
      {
        method: "GET",
        path: "/api/nodes?tenantId=tenant-default&status=idle",
      },
    ];

    for (const item of routeMatrix) {
      const res = await fetch(`${gw.baseUrl}${item.path}`, {
        method: item.method,
        headers: authHeaders,
        ...(item.body !== undefined ? { body: JSON.stringify(item.body) } : {}),
      });
      assert.notEqual(
        res.status,
        404,
        `Expected ${item.method} ${item.path} NOT to return 404, got ${res.status}`,
      );
      assert.ok(
        res.status === 200 || res.status === 400,
        `Expected 200 or 400 for ${item.method} ${item.path}, got ${res.status}`,
      );
    }
  });

  it("supports concurrent multi-node registrations without kicking sibling connections (NodeBridge + InboundOpenClaw)", async () => {
    const gw = await startTestGateway();

    const openNodeWs = async (nodeId: string): Promise<WebSocket> => {
      const ws = new WebSocket(`${gw.wsBaseUrl}/ws/node-bridge`);
      activeCleanups.push(async () => {
        if (ws.readyState === WebSocket.OPEN) ws.close();
      });

      const readyPromise = waitForWsMessage(
        ws,
        (m) => m.type === "event" && m.event === "node.bridge.ready",
      );
      await readyPromise;

      const ackPromise = waitForWsMessage(
        ws,
        (m) => m.type === "node.register_ok",
      );
      ws.send(
        JSON.stringify({
          type: "node.register",
          token: TEST_NODE_TOKEN,
          nodeId,
          hostType: "aifc-node",
          hostname: `${nodeId}.local`,
          repoRoots: ["/tmp/repo-a"],
          capabilities: {
            dialects: ["gemini", "codex", "claude-code"],
            supportsWorktree: true,
            sandboxBackends: ["seatbelt", "process-guarded"],
            maxConcurrentSlots: 4,
          },
        }),
      );
      await ackPromise;
      return ws;
    };

    const wsNodeA = await openNodeWs("node-a");
    const wsNodeB = await openNodeWs("node-b");

    // Also connect a legacy OpenClaw inbound bridge on /ws/openclaw-inbound
    const wsLegacyA = new WebSocket(`${gw.wsBaseUrl}/ws/openclaw-inbound`);
    activeCleanups.push(async () => {
      if (wsLegacyA.readyState === WebSocket.OPEN) wsLegacyA.close();
    });
    await waitForWsMessage(
      wsLegacyA,
      (m) => m.type === "event" && m.event === "inbound.ready",
    );
    const legacyAckA = waitForWsMessage(
      wsLegacyA,
      (m) => m.type === "register_ok",
    );
    wsLegacyA.send(
      JSON.stringify({
        type: "register",
        token: TEST_NODE_TOKEN,
        assistantId: "openclaw-assistant-a",
      }),
    );
    await legacyAckA;

    const wsLegacyB = new WebSocket(`${gw.wsBaseUrl}/ws/openclaw-inbound`);
    activeCleanups.push(async () => {
      if (wsLegacyB.readyState === WebSocket.OPEN) wsLegacyB.close();
    });
    await waitForWsMessage(
      wsLegacyB,
      (m) => m.type === "event" && m.event === "inbound.ready",
    );
    const legacyAckB = waitForWsMessage(
      wsLegacyB,
      (m) => m.type === "register_ok",
    );
    wsLegacyB.send(
      JSON.stringify({
        type: "register",
        token: TEST_NODE_TOKEN,
        assistantId: "openclaw-assistant-b",
      }),
    );
    await legacyAckB;

    // Verify both legacy OpenClaw connections stay alive & handle `result` vs `payload`
    assert.equal(gw.inboundRegistry.size, 2);
    wsLegacyA.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { id: string; type: string };
      if (frame.type === "req") {
        wsLegacyA.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: { via: "legacy-payload", target: "a" },
          }),
        );
      }
    });
    wsLegacyB.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { id: string; type: string };
      if (frame.type === "req") {
        wsLegacyB.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: { via: "new-result", target: "b" },
          }),
        );
      }
    });

    const resA = await gw.inboundRegistry.request<{ target: string }>(
      "health",
      {},
      2_000,
      "openclaw-assistant-a",
    );
    const resB = await gw.inboundRegistry.request<{ target: string }>(
      "health",
      {},
      2_000,
      "openclaw-assistant-b",
    );
    assert.equal(resA.target, "a");
    assert.equal(resB.target, "b");

    // Verify GET /api/nodes lists node-a, node-b, openclaw-assistant-a, openclaw-assistant-b all online
    assert.equal(wsNodeA.readyState, WebSocket.OPEN);
    assert.equal(wsNodeB.readyState, WebSocket.OPEN);

    const nodesRes1 = await fetch(`${gw.baseUrl}/api/nodes`);
    assert.equal(nodesRes1.status, 200);
    const nodesBody1 = (await nodesRes1.json()) as {
      ok: boolean;
      nodes: NodeSummary[];
    };
    const nodeIdsOnline = nodesBody1.nodes
      .filter((n) => n.connected)
      .map((n) => n.nodeId);
    assert.ok(nodeIdsOnline.includes("node-a"));
    assert.ok(nodeIdsOnline.includes("node-b"));
    assert.ok(nodeIdsOnline.includes("openclaw-assistant-a"));
    assert.ok(nodeIdsOnline.includes("openclaw-assistant-b"));

    // Disconnect node-b and confirm node-a remains online while node-b becomes offline in merged list
    const closedPromise = new Promise<void>((resolve) =>
      wsNodeB.once("close", () => resolve()),
    );
    wsNodeB.close();
    await closedPromise;
    await new Promise((r) => setTimeout(r, 30));

    const nodesRes2 = await fetch(`${gw.baseUrl}/api/nodes`);
    const nodesBody2 = (await nodesRes2.json()) as {
      ok: boolean;
      nodes: NodeSummary[];
    };
    const summaryA = nodesBody2.nodes.find((n) => n.nodeId === "node-a");
    const summaryB = nodesBody2.nodes.find((n) => n.nodeId === "node-b");
    assert.equal(summaryA?.connected, true);
    assert.equal(summaryA?.status, "idle");
    assert.equal(summaryB?.connected, false);
    assert.equal(summaryB?.status, "offline");
  });

  it("dispatches over NodeBridge, streams dispatch.log to /ws, cleans worktree, and recovers full state from SQLite across restart", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "aifc-p0-sqlite-"));
    activeCleanups.push(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });
    const sqlitePath = join(tempDir, "orchestration.sqlite");

    const gw1 = await startTestGateway({
      sqlitePath,
      seedDefaultRun: false,
    });

    // 1. Connect frontend subscriber to /ws
    const frontendWs = new WebSocket(`${gw1.wsBaseUrl}/ws`);
    activeCleanups.push(async () => {
      if (frontendWs.readyState === WebSocket.OPEN) frontendWs.close();
    });
    await waitForWsMessage(
      frontendWs,
      (m) => m.type === "event" && m.event === "connect.challenge",
    );
    const subAck = waitForWsMessage(
      frontendWs,
      (m) => m.type === "subscribed",
    );
    frontendWs.send(JSON.stringify({ type: "subscribe" }));
    await subAck;

    // 2. Connect mock AIFutureCity execution node to /ws/node-bridge
    const rpcCalls: string[] = [];
    const nodeWs = new WebSocket(`${gw1.wsBaseUrl}/ws/node-bridge`);
    activeCleanups.push(async () => {
      if (nodeWs.readyState === WebSocket.OPEN) nodeWs.close();
    });
    await waitForWsMessage(
      nodeWs,
      (m) => m.type === "event" && m.event === "node.bridge.ready",
    );

    const regAck = waitForWsMessage(
      nodeWs,
      (m) => m.type === "node.register_ok",
    );
    nodeWs.send(
      JSON.stringify({
        type: "node.register",
        token: TEST_NODE_TOKEN,
        nodeId: "aifc-node-01",
        hostType: "aifc-node",
        hostname: "MacStudio.local",
        repoRoots: ["/Users/aiassistant/Projects/ai-future-city"],
        capabilities: {
          dialects: ["gemini", "codex"],
          supportsWorktree: true,
          sandboxBackends: ["seatbelt"],
          maxConcurrentSlots: 4,
        },
      }),
    );
    await regAck;

    let capturedDispatchId = "";
    let capturedRunId = "";
    let capturedTaskId = "";
    const cleanupCalled = new Promise<void>((resolve) => {
      nodeWs.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as NodeBridgeFrame;
        if (frame.type !== "req") return;
        const req = frame as NodeRpcRequestFrame;
        rpcCalls.push(req.method);

        if (req.method === "worktree.provision") {
          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                worktreePath: `/tmp/wt/${req.params.dispatchId}`,
                branchName: req.params.branchName,
                headSha: "dc7f63b",
              },
            }),
          );
        } else if (req.method === "dispatch.execute") {
          capturedDispatchId = req.params.dispatchId;
          capturedRunId = req.params.runId;
          capturedTaskId = req.params.taskId;
          assert.equal(req.params.sandboxPolicy.backend, "seatbelt");
          assert.ok(req.params.sandboxPolicy.deniedReadPaths.includes("~/.ssh"));

          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: {
                accepted: true,
                sessionId: "aifc-sess-001",
              },
            }),
          );
        } else if (req.method === "worktree.cleanup") {
          nodeWs.send(
            JSON.stringify({
              type: "res",
              id: req.id,
              ok: true,
              result: { cleaned: true },
            }),
          );
          resolve();
        }
      });
    });

    // 3. Create Run & start live dispatch via HTTP
    const createRunRes = await fetch(`${gw1.baseUrl}/api/orchestration/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "P0 Real Worktree Dispatch Test",
        goal: "Verify end-to-end Node Bridge RPC & SQLite recovery",
        repository: "/Users/aiassistant/Projects/ai-future-city",
        baseBranch: "origin/main",
        tasks: [
          {
            key: "t1",
            title: "Run isolated worktree build",
            preferredDialect: "gemini",
            worktreeMode: "new-child",
          },
        ],
      }),
    });
    assert.equal(createRunRes.status, 200);
    const createdSnap = (await createRunRes.json()) as {
      run: { runId: string };
      tasks: Array<{ taskId: string }>;
    };
    const runId = createdSnap.run.runId;
    const taskId = createdSnap.tasks[0].taskId;

    const startDispRes = await fetch(
      `${gw1.baseUrl}/api/orchestration/runs/${runId}/dispatches`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          taskId,
          nodeId: "aifc-node-01",
          command: "pnpm typecheck",
        }),
      },
    );
    assert.equal(startDispRes.status, 200);
    assert.deepEqual(rpcCalls, ["worktree.provision", "dispatch.execute"]);

    // 4. Stream dispatch.log from node -> verify frontend /ws receives it
    const logEventPromise = waitForWsMessage<{
      event: string;
      payload: { chunk: string; seq: number; dispatchId: string };
    }>(frontendWs, (m) => m.type === "event" && m.event === "dispatch.log");

    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.log",
        data: {
          dispatchId: capturedDispatchId,
          runId: capturedRunId,
          taskId: capturedTaskId,
          stream: "stdout",
          chunk: "✓ typecheck green\n",
          seq: 1,
          ts: Date.now(),
        },
      }),
    );

    const receivedLog = await logEventPromise;
    assert.equal(receivedLog.payload.dispatchId, capturedDispatchId);
    assert.equal(receivedLog.payload.chunk, "✓ typecheck green\n");

    // 5. Emit dispatch.completed -> verify worktree.cleanup is called & task settles
    const wakeupPromise = waitForWsMessage(
      frontendWs,
      (m) => m.type === "event" && m.event === "orchestration.wakeup",
    );

    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.completed",
        data: {
          dispatchId: capturedDispatchId,
          runId: capturedRunId,
          taskId: capturedTaskId,
          commitSha: "9f8e7d6c",
          changedFiles: ["backend/gateway/src/server/http-server.ts"],
          gateCommand: "pnpm typecheck",
          gatePassed: true,
          sandboxBackend: "seatbelt",
          summary: "All P0 gateway checks passed",
          exitCode: 0,
          memoryRuleExtracted: "Always parse pathname via URL before routing",
        },
      }),
    );

    await cleanupCalled;
    await wakeupPromise;
    assert.deepEqual(rpcCalls, [
      "worktree.provision",
      "dispatch.execute",
      "worktree.cleanup",
    ]);

    // 6. Close Gateway #1 completely, then restart a fresh store & engine on the same SQLite file
    frontendWs.close();
    nodeWs.close();
    await gw1.close();

    const store2 = new SqliteOrchestrationStore(sqlitePath);
    const engine2 = new OrchestrationRuntimeEngine({
      store: store2,
      seedDefaultRun: true, // Even with seedDefaultRun=true, persisted data must NOT be overwritten!
    });
    await engine2.init();
    activeCleanups.push(async () => {
      engine2.dispose();
      store2.close();
    });

    const runsAfterRestart = engine2.listRuns();
    assert.equal(runsAfterRestart.length, 1);
    const restored = engine2.getRunSnapshot(runId);
    assert.ok(restored);
    assert.equal(restored.run.status, "completed");
    assert.equal(restored.tasks[0].status, "settled");
    assert.equal(restored.tasks[0].receipt?.commitSha, "9f8e7d6c");
    assert.deepEqual(restored.tasks[0].receipt?.changedFiles, [
      "backend/gateway/src/server/http-server.ts",
    ]);
    assert.equal(restored.dispatches[0].status, "closed");
    assert.equal(restored.dispatches[0].liveness, "confirmed_exited");
    assert.equal(
      restored.dispatches[0].worktreeLease.status,
      "cleaned_unmerged",
    );
    assert.ok(restored.mailbox.some((m) => m.type === "worker_done"));
  });

  it("marks active dispatches liveness=unverifiable when a node exceeds the 60s heartbeat timeout", async () => {
    const gw = await startTestGateway();

    const nodeWs = new WebSocket(`${gw.wsBaseUrl}/ws/node-bridge`);
    activeCleanups.push(async () => {
      if (nodeWs.readyState === WebSocket.OPEN) nodeWs.close();
    });
    await waitForWsMessage(
      nodeWs,
      (m) => m.type === "event" && m.event === "node.bridge.ready",
    );
    const regAck = waitForWsMessage(
      nodeWs,
      (m) => m.type === "node.register_ok",
    );
    nodeWs.send(
      JSON.stringify({
        type: "node.register",
        token: TEST_NODE_TOKEN,
        nodeId: "stale-node-01",
        hostType: "aifc-node",
        hostname: "StaleHost.local",
        repoRoots: ["/tmp/repo"],
        capabilities: {
          dialects: ["codex"],
          supportsWorktree: true,
          sandboxBackends: ["process-guarded"],
          maxConcurrentSlots: 2,
        },
      }),
    );
    await regAck;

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
              worktreePath: "/tmp/wt/stale-1",
              branchName: frame.params.branchName,
              headSha: "1234567",
            },
          }),
        );
      } else if (frame.method === "dispatch.execute") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: { accepted: true, sessionId: "sess-stale" },
          }),
        );
      }
    });

    const created = await gw.orchestration.createRun({
      title: "Heartbeat Timeout Run",
      goal: "Verify stale node marks active worker lost",
      repository: "/tmp/repo",
      tasks: [{ key: "a", title: "Long running task", preferredDialect: "codex" }],
    });
    const dispatch = await gw.orchestration.startDispatch({
      runId: created.run.runId,
      taskId: created.tasks[0].taskId,
      nodeId: "stale-node-01",
    });
    assert.equal(dispatch.liveness, "verified_alive");

    // Advance sweep clock past 60s heartbeat window
    const evicted = gw.nodeBridge.sweepStaleNodes(Date.now() + 61_000);
    assert.deepEqual(evicted, ["stale-node-01"]);
    await new Promise((r) => setTimeout(r, 25));

    const snap = gw.orchestration.getRunSnapshot(created.run.runId)!;
    assert.equal(snap.dispatches[0].status, "lost");
    assert.equal(snap.dispatches[0].liveness, "unverifiable");
    assert.equal(snap.run.status, "needs_you");

    // Retrying without human liveness confirmation must be blocked
    await assert.rejects(
      () => gw.orchestration.retryDispatch({ dispatchId: dispatch.dispatchId }),
      /RETRY_BLOCKED_UNVERIFIABLE_LIVENESS/,
    );
  });

  it("uses UPSERT + differential delete instead of full-table DELETE in saveAssistantsStatePg", async () => {
    const executedSql: string[] = [];
    const mockClient = {
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rows: [] };
      },
      release: () => undefined,
    };
    const mockPool = {
      connect: async () => mockClient,
    } as unknown as import("pg").Pool;

    await saveAssistantsStatePg(mockPool, {
      devices: [
        {
          id: "dev-1",
          kind: "openclaw",
          status: "online",
          lastSeenAt: 1000,
          name: "Dev 1",
        },
      ],
      configs: [
        {
          id: "dev-1",
          name: "Dev 1",
          persona: {},
          tools: [],
          constraints: [],
          costControl: {},
        },
      ],
      hiddenIds: ["hid-1"],
      delistedIds: ["del-1"],
    });

    assert.ok(
      executedSql.some((s) =>
        s.includes("INSERT INTO assistants_devices") &&
        s.includes("ON CONFLICT (tenant_id, id) DO UPDATE"),
      ),
    );
    assert.ok(
      executedSql.some((s) =>
        s.includes("INSERT INTO assistant_configs") &&
        s.includes("ON CONFLICT (tenant_id, id) DO UPDATE"),
      ),
    );
    assert.ok(
      executedSql.some((s) =>
        s.includes("DELETE FROM assistants_devices WHERE tenant_id = $1 AND NOT (id = ANY($2::text[]))"),
      ),
    );
    // Must never execute an unfiltered tenant-wide wipe when records exist
    assert.ok(
      !executedSql.includes("DELETE FROM assistants_devices WHERE tenant_id = $1"),
    );
    assert.ok(
      !executedSql.includes("DELETE FROM assistant_configs WHERE tenant_id = $1"),
    );
  });

  it("forwards parsed URL query parameters to PG handlers and escalates sandbox_blocked dispatch.failed events", async () => {
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[] = []) => {
        pgQueries.push({ sql, params });
        if (sql.includes("COUNT(*)")) {
          return {
            rows: [
              {
                count: "0",
                total: "1",
                online: "1",
                offline: "0",
                busy: "0",
                total_capacity: "4",
                total_load: "0",
                pending: "0",
                processing: "0",
                completed: "0",
                failed: "0",
              },
            ],
          };
        }
        if (sql.includes("UPDATE openclaw_instances SET last_heartbeat")) {
          return { rows: [{ id: params[0] }] };
        }
        return { rows: [] };
      },
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => undefined,
      }),
    } as unknown as import("pg").Pool;

    const gw = await startTestGateway({ pool: mockPool });

    const skillsRes = await fetch(
      `${gw.baseUrl}/api/skills?category=security&limit=7&offset=14`,
    );
    assert.equal(skillsRes.status, 200);
    const skillsBody = (await skillsRes.json()) as {
      items: unknown[];
      limit: number;
      offset: number;
    };
    assert.equal(skillsBody.limit, 7);
    assert.equal(skillsBody.offset, 14);
    assert.ok(
      pgQueries.some(
        (q) =>
          q.sql.includes("FROM skills") &&
          q.params.includes("security") &&
          q.params.includes(7) &&
          q.params.includes(14),
      ),
    );

    const hbRes = await fetch(
      `${gw.baseUrl}/api/cluster/instances/inst-abc/heartbeat`,
      { method: "POST" },
    );
    assert.equal(hbRes.status, 200);
    const hbBody = (await hbRes.json()) as { ok: boolean; updated: boolean };
    assert.equal(hbBody.ok, true);
    assert.equal(hbBody.updated, true);

    // Verify sandbox_blocked dispatch.failed transitions dispatch to policy_blocked NeedsYou
    const created = await gw.orchestration.createRun({
      title: "Sandbox Block Verification",
      goal: "Verify dispatch.failed sandbox_blocked handling",
      tasks: [{ key: "sb", title: "Probe ~/.ssh" }],
    });
    const disp = await gw.orchestration.startDispatch({
      runId: created.run.runId,
      taskId: created.tasks[0].taskId,
      allowSimulated: true,
    });
    assert.equal(disp.runtimeMode, "simulated");

    await gw.orchestration.handleNodeEvent("node-sandbox", {
      type: "event",
      event: "dispatch.failed",
      data: {
        dispatchId: disp.dispatchId,
        runId: created.run.runId,
        taskId: created.tasks[0].taskId,
        reason: "sandbox_blocked",
        detail: "Denied read access to ~/.ssh/id_rsa",
        sandboxBackend: "seatbelt",
      },
    });

    const afterFail = gw.orchestration.getRunSnapshot(created.run.runId)!;
    assert.equal(afterFail.dispatches[0].status, "exited");
    assert.equal(afterFail.needsYou[0].reason, "policy_gate");
    assert.ok(afterFail.needsYou[0].question.includes("sandbox_blocked"));
  });

  it("enforces JWT and Origin on /ws in enforce mode (4401 close with zero event leaks) and accepts valid ?token=<jwt> or Bearer header", async () => {
    const gw = await startTestGateway({
      auth: {
        mode: "enforce",
        jwtSecret: TEST_JWT_SECRET,
        corsOrigins: ["http://localhost:5173"],
        nodeEnv: "development",
      },
    });

    // 1. Connecting to /ws without token in enforce mode is rejected with 4401 and receives zero frames
    const unauthMessages: string[] = [];
    const unauthWs = new WebSocket(`${gw.wsBaseUrl}/ws`);
    unauthWs.on("message", (raw) => unauthMessages.push(raw.toString()));
    const unauthClose = await new Promise<{ code: number; reason: string }>(
      (resolve) => {
        unauthWs.once("close", (code, reason) =>
          resolve({ code, reason: reason.toString() }),
        );
      },
    );
    assert.equal(unauthClose.code, 4401);
    assert.equal(unauthClose.reason, "Unauthorized");
    assert.equal(unauthMessages.length, 0);

    // 2. Connecting with valid token but untrusted Origin header is also rejected with 4401
    const { token } = signJwtHs256(
      {
        sub: "ws-user-01",
        userId: "ws-user-01",
        tenantId: "tenant-default",
        role: "admin",
      },
      TEST_JWT_SECRET,
    );

    const badOriginMessages: string[] = [];
    const badOriginWs = new WebSocket(
      `${gw.wsBaseUrl}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Origin: "https://evil.example.com" } },
    );
    badOriginWs.on("message", (raw) =>
      badOriginMessages.push(raw.toString()),
    );
    const badOriginClose = await new Promise<{ code: number; reason: string }>(
      (resolve) => {
        badOriginWs.once("close", (code, reason) =>
          resolve({ code, reason: reason.toString() }),
        );
      },
    );
    assert.equal(badOriginClose.code, 4401);
    assert.equal(badOriginClose.reason, "Unauthorized");
    assert.equal(badOriginMessages.length, 0);

    // 3. Connecting with valid ?token=<jwt> and allowed Origin succeeds and subscribes to events
    const authedWs = new WebSocket(
      `${gw.wsBaseUrl}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Origin: "http://localhost:5173" } },
    );
    activeCleanups.push(async () => {
      if (authedWs.readyState === WebSocket.OPEN) authedWs.close();
    });
    await waitForWsMessage(
      authedWs,
      (m) => m.type === "event" && m.event === "connect.challenge",
    );

    const subAck = waitForWsMessage(authedWs, (m) => m.type === "subscribed");
    authedWs.send(JSON.stringify({ type: "subscribe" }));
    await subAck;

    const updatedEventPromise = waitForWsMessage<{
      event: string;
      payload: { runId: string };
    }>(
      authedWs,
      (m) => m.type === "event" && m.event === "orchestration.updated",
    );
    const createdRun = await gw.orchestration.createRun({
      title: "WS Enforce Auth Event Test",
      goal: "Ensure authorized /ws client receives realtime events",
    });
    const receivedEvent = await updatedEventPromise;
    assert.equal(receivedEvent.payload.runId, createdRun.run.runId);
    assert.equal(unauthMessages.length, 0);
    assert.equal(badOriginMessages.length, 0);

    // 4. Connecting with Authorization: Bearer <jwt> header also succeeds
    const bearerWs = new WebSocket(`${gw.wsBaseUrl}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    activeCleanups.push(async () => {
      if (bearerWs.readyState === WebSocket.OPEN) bearerWs.close();
    });
    await waitForWsMessage(
      bearerWs,
      (m) => m.type === "event" && m.event === "connect.challenge",
    );
  });
});
