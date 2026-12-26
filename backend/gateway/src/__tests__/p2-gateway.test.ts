import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type {
  DispatchExecuteParams,
  DistillExperienceResponse,
  ExperienceEntry,
  ListAuditEventsResponse,
  ListExperiencesResponse,
  ListTrainingExperienceCasesResponse,
  MetricsTimeseriesResponse,
  NodeAvailability,
  NodeIdleTelemetry,
  NodeRpcRequestFrame,
  PlatformInsightsResponse,
  PlatformMetricsOverviewResponse,
  SearchExperiencesResponse,
} from "@aifc/protocol";
import WebSocket from "ws";

import { AssistantConfigStore } from "../assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { SqliteAssetsStore } from "../db/assets-store.js";
import {
  PgExperienceStore,
  SqliteExperienceStore,
} from "../db/experience-store.js";
import {
  PgMetricsStore,
  SqliteMetricsStore,
} from "../db/metrics-store.js";
import { SqliteOrchestrationStore } from "../db/orchestration-store.js";
import { DeviceManager } from "../devices/device-manager.js";
import { InboundOpenClawRegistry } from "../openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { type AuthConfig } from "../server/auth-middleware.js";
import { createHttpServer } from "../server/http-server.js";
import {
  attachNodeBridgeWs,
  NodeBridgeRegistry,
} from "../server/node-bridge-ws.js";
import { attachGatewayWebSocketServer } from "../server/ws-server.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

const TEST_JWT_SECRET = "p2-unit-test-jwt-secret-key-2026";
const TEST_NODE_TOKEN = "p2-shared-node-bridge-token";

type P2GatewayHarness = {
  baseUrl: string;
  wsBaseUrl: string;
  server: http.Server;
  store: SqliteOrchestrationStore;
  assetsStore: SqliteAssetsStore;
  experienceStore: SqliteExperienceStore;
  metricsStore: SqliteMetricsStore;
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

async function startP2TestGateway(options?: {
  orchestrationSqlitePath?: string;
  assetsSqlitePath?: string;
  experienceSqlitePath?: string;
  metricsSqlitePath?: string;
  knowledgeServiceUrl?: string;
  recommendationServiceUrl?: string;
  auth?: Partial<AuthConfig>;
  seedDefaultRun?: boolean;
}): Promise<P2GatewayHarness> {
  const devices = new DeviceManager([
    {
      id: "local-openclaw-001",
      kind: "openclaw",
      status: "online",
      lastSeenAt: Date.now(),
      name: "Local Assistant",
    },
  ]);
  const assistantConfig = new AssistantConfigStore();
  const hiddenIds = new HiddenAssistantIds();
  const delistedIds = new DelistedAssistantIds();
  const sessions = new SessionStore([
    { id: "workspace-p2", title: "P2 Engineering Workspace", status: "active" },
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

  const experienceStore = new SqliteExperienceStore(
    options?.experienceSqlitePath ?? ":memory:",
    { knowledgeServiceUrl: options?.knowledgeServiceUrl },
  );
  await experienceStore.init();

  const metricsStore = new SqliteMetricsStore(
    options?.metricsSqlitePath ?? ":memory:",
    { recommendationServiceUrl: options?.recommendationServiceUrl },
  );
  await metricsStore.init();

  const validTokens = new Set<string>([TEST_NODE_TOKEN]);
  const inboundRegistry = new InboundOpenClawRegistry(validTokens);
  const nodeBridge = new NodeBridgeRegistry({
    validTokens,
    jwtSecret: options?.auth?.jwtSecret ?? TEST_JWT_SECRET,
    store,
    metricsStore,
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
    experienceStore,
    metricsStore,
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
    experienceStore,
    metricsStore,
    knowledgeServiceUrl: options?.knowledgeServiceUrl,
    recommendationServiceUrl: options?.recommendationServiceUrl,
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
    experienceStore.close();
    metricsStore.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  activeCleanups.push(close);

  return {
    baseUrl,
    wsBaseUrl,
    server,
    store,
    assetsStore,
    experienceStore,
    metricsStore,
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

async function connectP2Node(
  wsBaseUrl: string,
  params: {
    nodeId: string;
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
    (m) => m.type === "node.register_ok" || m.type === "node.register_error",
  );

  ws.send(
    JSON.stringify({
      type: "node.register",
      token: TEST_NODE_TOKEN,
      nodeId: params.nodeId,
      hostType: "aifc-node",
      hostname: `${params.nodeId}.local`,
      repoRoots: params.repoRoots ?? ["/tmp/p2-repo/ai-future-city"],
      capabilities: {
        dialects: params.dialects ?? ["gemini", "codex", "claude-code"],
        supportsWorktree: true,
        sandboxBackends: ["seatbelt", "process-guarded"],
        maxConcurrentSlots: params.maxSlots ?? 4,
      },
      availability: params.availability ?? "idle_ready",
      telemetry: params.telemetry ?? {
        hidIdleSec: 480,
        cpuLoad1m: 1.1,
        memoryFreePct: 68.5,
        userActive: false,
        inAllowedWindow: true,
        preemptCount: 0,
      },
    }),
  );

  const ack = (await ackPromise) as { type: string; error?: string };
  assert.equal(ack.type, "node.register_ok", ack.error);
  return ws;
}

describe("P2 Experience Compounding Flywheel, Lease Semantics & Observability Metrics", () => {
  it("runs closed-loop rework -> auto-distillation (reworkRecovered=true) -> pre-dispatch recall & mount -> cleaned_unmerged vs merged_cleaned -> SQLite persistence", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "aifc-p2-e2e-"));
    activeCleanups.push(async () => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const paths = {
      orchestrationSqlitePath: join(tmpDir, "orchestration.sqlite"),
      assetsSqlitePath: join(tmpDir, "assets.sqlite"),
      experienceSqlitePath: join(tmpDir, "experience.sqlite"),
      metricsSqlitePath: join(tmpDir, "metrics.sqlite"),
    };

    const gw1 = await startP2TestGateway(paths);

    // Connect frontend /ws subscriber to observe `experience.distilled`
    const frontendWs = new WebSocket(`${gw1.wsBaseUrl}/ws`);
    activeCleanups.push(async () => {
      if (frontendWs.readyState === WebSocket.OPEN) frontendWs.close();
    });
    await new Promise<void>((resolve) => frontendWs.once("open", () => resolve()));
    const helloPromise = waitForWsMessage(
      frontendWs,
      (m) => m.type === "res" && m.id === "hello-p2",
    );
    frontendWs.send(
      JSON.stringify({
        type: "req",
        id: "hello-p2",
        method: "connect",
        params: {},
      }),
    );
    await helloPromise;

    const subscribedPromise = waitForWsMessage(
      frontendWs,
      (m) => m.type === "subscribed",
    );
    frontendWs.send(JSON.stringify({ type: "subscribe" }));
    await subscribedPromise;

    // Register enterprise MCP & Skill assets for real mount telemetry
    const mcpRes = await fetch(`${gw1.baseUrl}/api/assets/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace: "aifc",
        name: "sqlite-inspector",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@aifc/sqlite-mcp"],
        envRefs: ["AIFC_DB_RO_TOKEN"],
        tags: ["database"],
      }),
    });
    assert.equal(mcpRes.status, 201);
    const { asset: mcpAsset } = (await mcpRes.json()) as {
      asset: { id: string };
    };

    const skillRes = await fetch(`${gw1.baseUrl}/api/assets/skills`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace: "aifc",
        name: "gateway-http-routing",
        description: "URL pathname and searchParams routing standards",
        contentMd: "# Gateway Routing Standards\nAlways use `new URL(req.url, 'http://localhost')`.",
        tags: ["gateway", "http"],
      }),
    });
    assert.equal(skillRes.status, 201);
    const { asset: skillAsset } = (await skillRes.json()) as {
      asset: { id: string };
    };

    // Connect live execution node over /ws/node-bridge
    const nodeWs = await connectP2Node(gw1.wsBaseUrl, {
      nodeId: "aifc-node-p2-01",
      repoRoots: ["/tmp/p2-repo/ai-future-city"],
      dialects: ["gemini", "codex"],
      maxSlots: 2,
    });

    const executedDispatches: DispatchExecuteParams[] = [];
    const rpcMethodLog: string[] = [];

    nodeWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as NodeRpcRequestFrame;
      if (frame.type !== "req") return;
      rpcMethodLog.push(frame.method);

      if (frame.method === "worktree.provision") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: {
              worktreePath: `/tmp/p2-repo/wt/${frame.params.dispatchId}`,
              branchName: frame.params.branchName,
              headSha: "ccccd2e",
            },
          }),
        );
      } else if (frame.method === "dispatch.execute") {
        executedDispatches.push(frame.params);
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: {
              accepted: true,
              sessionId: `sess_${frame.params.dispatchId}`,
            },
          }),
        );
      } else if (frame.method === "worktree.merge") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: {
              merged: true,
              mergeCommitSha: "merged777sha",
            },
          }),
        );
      } else if (frame.method === "worktree.cleanup") {
        nodeWs.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result: { cleaned: true },
          }),
        );
      }
    });

    // =========================================================================
    // 1. Run #1 (autoMerge: false): Fails first QA -> Auto-QA rework -> Passes
    //    Verifies `reworkRecovered: true` auto-distillation AND `cleaned_unmerged`
    // =========================================================================
    const run1Snap = await gw1.orchestration.createRun({
      title: "P2 HTTP Query Routing Fix",
      goal: "Fix GET route 404 when query parameters are attached",
      repository: "/tmp/p2-repo/ai-future-city",
      baseBranch: "main",
      autoMerge: false,
      maxReworkAttempts: 2,
      mountedAssetIds: {
        mcpIds: [mcpAsset.id],
        skillIds: [skillAsset.id],
      },
      tasks: [
        {
          key: "route-fix",
          title: "修复网关 HTTP GET 路由查询参数解析 404 问题",
          preferredDialect: "gemini",
          worktreeMode: "new-child",
          spec: {
            target: "backend/gateway/src/server/http-server.ts GET query searchParams",
            gateCommand: "pnpm typecheck && pnpm build",
          },
        },
      ],
    });
    const run1Id = run1Snap.run.runId;
    const task1Id = run1Snap.tasks[0]!.taskId;

    const disp1 = await gw1.orchestration.startDispatch({
      runId: run1Id,
      taskId: task1Id,
      nodeId: "aifc-node-p2-01",
    });
    assert.equal(executedDispatches.length, 1);
    assert.equal(executedDispatches[0]!.mountedExperiences, undefined);

    // Report first attempt QA failure -> triggers Auto-QA Rework (#1/2)
    const reworkTriggeredPromise = waitForWsMessage(
      frontendWs,
      (m) =>
        m.type === "event" && m.event === "orchestration.rework_triggered",
    );

    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.completed",
        data: {
          dispatchId: disp1.dispatchId,
          runId: run1Id,
          taskId: task1Id,
          commitSha: "bad1111",
          changedFiles: ["backend/gateway/src/server/http-server.ts"],
          gateCommand: "pnpm typecheck && pnpm build",
          gatePassed: false,
          sandboxBackend: "seatbelt",
          summary:
            "Exact req.url === '/api/skills' comparison returned HTTP 404 when ?limit=10 query param was passed",
          exitCode: 1,
        },
      }),
    );

    await reworkTriggeredPromise;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(executedDispatches.length, 2);
    const disp1Rework = executedDispatches[1]!;

    // Report second attempt QA pass -> settles with `cleaned_unmerged` & auto-distills experience!
    const distilledWsPromise = waitForWsMessage<{
      event: string;
      payload: {
        runId: string;
        taskId: string;
        entry: ExperienceEntry;
        deduplicated: boolean;
      };
    }>(
      frontendWs,
      (m) => m.type === "event" && m.event === "experience.distilled",
    );

    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.completed",
        data: {
          dispatchId: disp1Rework.dispatchId,
          runId: run1Id,
          taskId: task1Id,
          commitSha: "fix2222",
          changedFiles: ["backend/gateway/src/server/http-server.ts"],
          gateCommand: "pnpm typecheck && pnpm build",
          gatePassed: true,
          sandboxBackend: "seatbelt",
          summary:
            "Parsed URL via new URL(req.url, 'http://localhost') and read query params from searchParams",
          exitCode: 0,
          memoryRuleExtracted:
            "Never match raw req.url or read JSON request body inside GET handlers",
        },
      }),
    );

    const distilledEvent = await distilledWsPromise;
    await new Promise((r) => setTimeout(r, 40));

    const distilledExp = distilledEvent.payload.entry;
    assert.equal(distilledExp.reworkRecovered, true);
    assert.ok(distilledExp.rootCause.includes("404"));
    assert.ok(
      distilledExp.pitfalls.some((p) => p.includes("req.url")),
      "Distilled pitfalls should include extracted guardrail",
    );
    assert.equal(distilledExp.hitCount, 0);

    const settledRun1 = gw1.orchestration.getRunSnapshot(run1Id)!;
    assert.equal(settledRun1.run.status, "completed");
    const settledTask1 = settledRun1.tasks[0]!;
    assert.equal(settledTask1.status, "settled");
    assert.equal(settledTask1.distilledExperienceId, distilledExp.id);
    assert.equal(settledTask1.receipt?.distilledExperienceId, distilledExp.id);

    // Verify `autoMerge: false` settled worktree lease is strictly `"cleaned_unmerged"`
    const settledDisp1Rework = settledRun1.dispatches.find(
      (d) => d.dispatchId === disp1Rework.dispatchId,
    )!;
    assert.equal(settledDisp1Rework.worktreeLease.status, "cleaned_unmerged");
    assert.ok(
      !rpcMethodLog.includes("worktree.merge"),
      "worktree.merge must NOT be invoked when autoMerge is false",
    );

    // =========================================================================
    // 2. Run #2 (autoMerge: true): Dispatch similar HTTP GET query task
    //    Verifies pre-dispatch hybrid recall, prompt & mountedExperiences injection,
    //    hitCount increment, and `merged_cleaned` lease status!
    // =========================================================================
    const run2Snap = await gw1.orchestration.createRun({
      title: "P2 Metrics GET Query Endpoint",
      goal: "Add GET /api/metrics/overview with range query parameter support",
      repository: "/tmp/p2-repo/ai-future-city",
      baseBranch: "main",
      autoMerge: true,
      tasks: [
        {
          key: "metrics-get-route",
          title: "实装网关 HTTP GET 路由 query 参数过滤与分页",
          preferredDialect: "gemini",
          worktreeMode: "new-child",
          spec: {
            target: "backend/gateway/src/server/http-server.ts GET searchParams",
            gateCommand: "pnpm typecheck && pnpm build",
          },
        },
      ],
    });
    const run2Id = run2Snap.run.runId;
    const task2Id = run2Snap.tasks[0]!.taskId;

    const disp2 = await gw1.orchestration.startDispatch({
      runId: run2Id,
      taskId: task2Id,
      nodeId: "aifc-node-p2-01",
    });

    assert.equal(executedDispatches.length, 3);
    const run2ExecParams = executedDispatches[2]!;

    // Prompt must contain pre-dispatch anti-pitfalls block
    assert.ok(
      run2ExecParams.prompt.includes(
        "--- PRE-DISPATCH HISTORICAL EXPERIENCE (ANTI-PITFALLS) ---",
      ),
      "Prompt must inject historical anti-pitfall experience block",
    );
    assert.ok(run2ExecParams.prompt.includes(distilledExp.title));

    // `mountedExperiences` must be sent over `dispatch.execute`
    assert.ok(
      Array.isArray(run2ExecParams.mountedExperiences) &&
        run2ExecParams.mountedExperiences.length >= 1,
      "mountedExperiences must be attached to dispatch.execute",
    );
    assert.equal(run2ExecParams.mountedExperiences![0]!.id, distilledExp.id);
    assert.ok((run2ExecParams.mountedExperiences![0]!.score ?? 0) > 0);

    // Dispatch & Task snapshot must record `injectedExperienceIds`
    assert.deepEqual(disp2.injectedExperienceIds, [distilledExp.id]);

    // `hitCount` must have incremented automatically to 1
    const expGetRes = await fetch(
      `${gw1.baseUrl}/api/experiences/${distilledExp.id}`,
    );
    assert.equal(expGetRes.status, 200);
    const expAfterInject = ((await expGetRes.json()) as {
      entry: ExperienceEntry;
    }).entry;
    assert.equal(expAfterInject.hitCount, 1);

    // Complete Run #2 with gatePassed: true -> autoMerge: true must invoke worktree.merge and set `merged_cleaned`!
    nodeWs.send(
      JSON.stringify({
        type: "event",
        event: "dispatch.completed",
        data: {
          dispatchId: disp2.dispatchId,
          runId: run2Id,
          taskId: task2Id,
          commitSha: "good3333",
          changedFiles: ["backend/gateway/src/server/http-server.ts"],
          gateCommand: "pnpm typecheck && pnpm build",
          gatePassed: true,
          sandboxBackend: "seatbelt",
          summary: "Added GET /api/metrics/overview using URL searchParams",
          exitCode: 0,
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 60));
    const settledRun2 = gw1.orchestration.getRunSnapshot(run2Id)!;
    assert.equal(settledRun2.run.status, "completed");
    const settledDisp2 = settledRun2.dispatches[0]!;
    assert.equal(settledDisp2.worktreeLease.status, "merged_cleaned");
    assert.equal(settledRun2.tasks[0]!.receipt?.merged, true);
    assert.equal(settledRun2.tasks[0]!.receipt?.mergeCommitSha, "merged777sha");

    // Send a node heartbeat with idle telemetry sample
    nodeWs.send(
      JSON.stringify({
        type: "node.heartbeat",
        nodeId: "aifc-node-p2-01",
        activeSlots: 0,
        maxSlots: 2,
        status: "idle",
        availability: "idle_ready",
        telemetry: {
          hidIdleSec: 540,
          cpuLoad1m: 0.9,
          memoryFreePct: 71.2,
          userActive: false,
          inAllowedWindow: true,
          preemptCount: 1,
        },
        timestamp: Date.now(),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    // =========================================================================
    // 3. Verify `/api/metrics/*` & `/api/assistants/:id/training/experience-cases`
    //    AND verify 100% SQLite persistence across full Gateway restart!
    // =========================================================================
    const checkMetricsAndCases = async (baseUrl: string, afterRestart: boolean) => {
      const ovRes = await fetch(`${baseUrl}/api/metrics/overview?range=7d`);
      assert.equal(ovRes.status, 200);
      const { overview } =
        (await ovRes.json()) as PlatformMetricsOverviewResponse;
      assert.equal(overview.range, "7d");
      assert.equal(overview.nodes.totalNodes, 1);
      assert.equal(overview.nodes.onlineNodes, afterRestart ? 0 : 1);
      assert.ok(overview.nodes.effectiveUtilizationPct > 0);
      assert.ok(overview.nodes.idleWindowSharePct > 0);
      assert.equal(overview.nodes.totalPreemptions, 1);

      assert.equal(overview.delivery.totalRuns, 2);
      assert.equal(overview.delivery.settledTasks, 2);
      assert.equal(overview.delivery.failedTasks, 0);
      assert.equal(overview.delivery.totalDispatches, 3);
      assert.equal(overview.delivery.firstPassQaRatePct, 50);
      assert.equal(overview.delivery.reworkRecoveryRatePct, 100);
      assert.equal(overview.delivery.zeroConflictMergeRatePct, 100);

      assert.equal(overview.reuse.activeMcpAssets, 1);
      assert.equal(overview.reuse.activeSkillAssets, 1);
      assert.ok(overview.reuse.totalAssetMounts >= 2);
      assert.ok(overview.reuse.totalExperiences >= 2);
      assert.equal(overview.reuse.reworkRecoveredExperiences, 1);
      assert.equal(overview.reuse.totalExperienceHits, 1);
      assert.equal(overview.assistants.activeSessions, 1);

      // Timeseries
      const tsRes = await fetch(`${baseUrl}/api/metrics/timeseries?range=7d`);
      assert.equal(tsRes.status, 200);
      const tsBody = (await tsRes.json()) as MetricsTimeseriesResponse;
      assert.equal(tsBody.points.length, 7);
      const latestBucket = tsBody.points[tsBody.points.length - 1]!;
      assert.equal(latestBucket.dispatchesCount, 3);
      assert.equal(latestBucket.settledCount, 2);
      assert.equal(latestBucket.reworkCount, 1);
      assert.equal(latestBucket.experienceHits, 1);
      assert.ok(latestBucket.avgUtilizationPct > 0);

      // Insights
      const insRes = await fetch(`${baseUrl}/api/metrics/insights`);
      assert.equal(insRes.status, 200);
      const { insights } = (await insRes.json()) as PlatformInsightsResponse;
      assert.equal(insights.source, "gateway-builtin");
      assert.ok(insights.evolutionCards.length >= 1);
      assert.ok(
        insights.evolutionCards.some((c) => c.category === "experience"),
      );
      const geminiRadar = insights.dialectRadar.find(
        (r) => r.dialect === "gemini",
      );
      assert.ok(geminiRadar);
      assert.equal(geminiRadar.firstPassQaRatePct, 50);
      assert.equal(geminiRadar.reworkRecoveryRatePct, 100);
      assert.ok(insights.domainBreakdown.some((d) => d.domain === "gateway"));
      assert.ok(insights.topExperiences.length >= 1);
      assert.equal(insights.topExperiences[0]!.id, distilledExp.id);

      // Audit logs
      const auditRes = await fetch(
        `${baseUrl}/api/metrics/audit-logs?limit=50`,
      );
      assert.equal(auditRes.status, 200);
      const auditBody = (await auditRes.json()) as ListAuditEventsResponse;
      const actions = new Set(auditBody.items.map((a) => a.action));
      assert.ok(actions.has("node.registered"));
      assert.ok(actions.has("dispatch.started"));
      assert.ok(actions.has("asset.mounted"));
      assert.ok(actions.has("qa.rework_triggered"));
      assert.ok(actions.has("qa.gate_passed"));
      assert.ok(actions.has("worktree.merged"));
      assert.ok(actions.has("experience.distilled"));
      assert.ok(actions.has("experience.injected"));

      const expAuditRes = await fetch(
        `${baseUrl}/api/metrics/audit-logs?category=experience`,
      );
      assert.equal(expAuditRes.status, 200);
      const expAuditBody =
        (await expAuditRes.json()) as ListAuditEventsResponse;
      assert.ok(expAuditBody.total >= 2);
      assert.ok(expAuditBody.items.every((a) => a.category === "experience"));

      // Training experience cases
      const casesRes = await fetch(
        `${baseUrl}/api/assistants/local-openclaw-001/training/experience-cases`,
      );
      assert.equal(casesRes.status, 200);
      const casesBody =
        (await casesRes.json()) as ListTrainingExperienceCasesResponse;
      assert.equal(casesBody.assistantId, "local-openclaw-001");
      assert.ok(casesBody.cases.length >= 2);
      assert.equal(casesBody.cases[0]!.experienceId, distilledExp.id);
      assert.equal(casesBody.cases[0]!.reworkRecovered, true);
      assert.ok(casesBody.cases[0]!.expectedPitfallsToAvoid.length >= 1);
    };

    await checkMetricsAndCases(gw1.baseUrl, false);

    // Tear down Gateway #1 completely and reboot Gateway #2 on the exact same SQLite files
    frontendWs.close();
    nodeWs.close();
    await gw1.close();

    const gw2 = await startP2TestGateway(paths);
    await checkMetricsAndCases(gw2.baseUrl, true);

    // Verify task & dispatch experience metadata and lease statuses survived SQLite restart
    const restoredRun1 = gw2.orchestration.getRunSnapshot(run1Id)!;
    assert.equal(restoredRun1.tasks[0]!.distilledExperienceId, distilledExp.id);
    const restoredDisp1 = restoredRun1.dispatches.find(
      (d) => d.dispatchId === disp1Rework.dispatchId,
    )!;
    assert.equal(restoredDisp1.worktreeLease.status, "cleaned_unmerged");

    const restoredRun2 = gw2.orchestration.getRunSnapshot(run2Id)!;
    assert.deepEqual(restoredRun2.tasks[0]!.injectedExperienceIds, [
      distilledExp.id,
    ]);
    assert.equal(
      restoredRun2.dispatches[0]!.worktreeLease.status,
      "merged_cleaned",
    );
  });

  it("supports /api/experiences CRUD, deduplicated distillation, disableExperienceInjection opt-out, and Python AI service proxy + fallback", async () => {
    // Spin up a lightweight local mock HTTP server simulating Python knowledge-service & recommendation-service
    let remoteHealthy = true;
    const mockAiServer = http.createServer((req, res) => {
      if (!remoteHealthy) {
        res.writeHead(503);
        res.end("Service Unavailable");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (req.method === "POST" && pathname === "/insights/analyze") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              evolutionCards: [
                {
                  id: "py_card_1",
                  category: "experience",
                  impact: "high",
                  targetName: "python-service",
                  title: "Python Recommendation Service Active",
                  description: "Delegated insights analysis succeeded",
                  metricLabel: "100% live",
                  actionPath: "/insights",
                },
              ],
              dialectRadar: [],
              domainBreakdown: [],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) =>
      mockAiServer.listen(0, "127.0.0.1", () => resolve()),
    );
    activeCleanups.push(
      () => new Promise<void>((resolve) => mockAiServer.close(() => resolve())),
    );
    const aiAddr = mockAiServer.address();
    assert.ok(aiAddr && typeof aiAddr === "object");
    const mockAiUrl = `http://127.0.0.1:${aiAddr.port}`;

    const gw = await startP2TestGateway({
      recommendationServiceUrl: mockAiUrl,
    });

    // 1. Insights delegates to recommendationServiceUrl when reachable
    const liveInsRes = await fetch(`${gw.baseUrl}/api/metrics/insights`);
    assert.equal(liveInsRes.status, 200);
    const liveIns = (await liveInsRes.json()) as PlatformInsightsResponse;
    assert.equal(liveIns.insights.source, "recommendation-service");
    assert.equal(liveIns.insights.evolutionCards[0]!.id, "py_card_1");

    // 2. When Python service goes offline, seamlessly falls back to `gateway-builtin`
    remoteHealthy = false;
    const fallbackInsRes = await fetch(`${gw.baseUrl}/api/metrics/insights`);
    assert.equal(fallbackInsRes.status, 200);
    const fallbackIns =
      (await fallbackInsRes.json()) as PlatformInsightsResponse;
    assert.equal(fallbackIns.insights.source, "gateway-builtin");

    // 3. Experience CRUD, deduplicated distill, search, hit, archive & hard delete
    const distillPayload = {
      repoPattern: "ai-future-city",
      dialect: "codex",
      taskTitle: "SQLite WAL 并发锁与连接关闭规范",
      taskTarget: "backend/gateway/src/db/experience-store.ts",
      summary: "启用 PRAGMA journal_mode = WAL 并在进程退出时调用 db.close()",
      gateCommand: "pnpm typecheck && pnpm build",
      reworkCount: 1,
      previousFailureSummary: "SQLITE_BUSY: database is locked during teardown",
    };

    const dist1Res = await fetch(`${gw.baseUrl}/api/experiences/distill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(distillPayload),
    });
    assert.equal(dist1Res.status, 200);
    const dist1 = (await dist1Res.json()) as DistillExperienceResponse;
    assert.equal(dist1.deduplicated, false);

    const dist2Res = await fetch(`${gw.baseUrl}/api/experiences/distill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(distillPayload),
    });
    assert.equal(dist2Res.status, 200);
    const dist2 = (await dist2Res.json()) as DistillExperienceResponse;
    assert.equal(dist2.deduplicated, true);
    assert.equal(dist2.entry.id, dist1.entry.id);

    // Hybrid search
    const searchRes = await fetch(
      `${gw.baseUrl}/api/experiences/search?query=${encodeURIComponent("SQLite WAL database locked")}&repo=ai-future-city`,
    );
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as SearchExperiencesResponse;
    assert.equal(searchBody.hits.length, 1);
    assert.equal(searchBody.hits[0]!.entry.id, dist1.entry.id);

    // Opt-out check (`disableExperienceInjection: true`)
    const optOutRun = await gw.orchestration.createRun({
      title: "Opt-out Experience Injection Run",
      goal: "SQLite WAL database check without experience mount",
      repository: "ai-future-city",
      disableExperienceInjection: true,
      tasks: [
        {
          key: "t1",
          title: "SQLite WAL 并发锁检查",
          preferredDialect: "codex",
        },
      ],
    });
    const optOutDisp = await gw.orchestration.startDispatch({
      runId: optOutRun.run.runId,
      taskId: optOutRun.tasks[0]!.taskId,
      allowSimulated: true,
    });
    assert.equal(optOutDisp.injectedExperienceIds, undefined);
    assert.equal(optOutDisp.disableExperienceInjection, true);

    // Explicit hit feedback, patch, soft archive, and hard delete
    const hitRes = await fetch(
      `${gw.baseUrl}/api/experiences/${dist1.entry.id}/hit`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ helpful: true }),
      },
    );
    assert.equal(hitRes.status, 200);

    const patchRes = await fetch(
      `${gw.baseUrl}/api/experiences/${dist1.entry.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: ["sqlite", "wal", "verified"] }),
      },
    );
    assert.equal(patchRes.status, 200);

    const softDelRes = await fetch(
      `${gw.baseUrl}/api/experiences/${dist1.entry.id}`,
      { method: "DELETE" },
    );
    assert.equal(softDelRes.status, 200);

    const archivedListRes = await fetch(
      `${gw.baseUrl}/api/experiences?status=archived`,
    );
    const archivedList =
      (await archivedListRes.json()) as ListExperiencesResponse;
    assert.equal(archivedList.total, 1);

    const hardDelRes = await fetch(
      `${gw.baseUrl}/api/experiences/${dist1.entry.id}?hard=true`,
      { method: "DELETE" },
    );
    assert.equal(hardDelRes.status, 200);

    const notFoundRes = await fetch(
      `${gw.baseUrl}/api/experiences/${dist1.entry.id}`,
    );
    assert.equal(notFoundRes.status, 404);

    // Invalid metrics range -> 400
    const badRangeRes = await fetch(
      `${gw.baseUrl}/api/metrics/overview?range=99y`,
    );
    assert.equal(badRangeRes.status, 400);
  });

  it("returns zero-mock cold-start zeros on empty DB, proxies knowledgeServiceUrl with fallback, and aligns PgExperienceStore/PgMetricsStore SQL placeholders", async () => {
    // 1. Cold-start zero-pollution check
    const emptyGw = await startP2TestGateway();
    const emptyOvRes = await fetch(
      `${emptyGw.baseUrl}/api/metrics/overview?range=24h`,
    );
    assert.equal(emptyOvRes.status, 200);
    const { overview: emptyOv } =
      (await emptyOvRes.json()) as PlatformMetricsOverviewResponse;
    assert.equal(emptyOv.nodes.totalNodes, 0);
    assert.equal(emptyOv.nodes.effectiveUtilizationPct, 0);
    assert.equal(emptyOv.delivery.totalRuns, 0);
    assert.equal(emptyOv.delivery.settledTasks, 0);
    assert.equal(emptyOv.delivery.firstPassQaRatePct, 0);
    assert.equal(emptyOv.delivery.reworkRecoveryRatePct, 0);
    assert.equal(emptyOv.delivery.zeroConflictMergeRatePct, 0);
    assert.equal(emptyOv.reuse.totalExperiences, 0);
    assert.equal(emptyOv.reuse.totalExperienceHits, 0);

    const emptyExpRes = await fetch(`${emptyGw.baseUrl}/api/experiences`);
    const emptyExps = (await emptyExpRes.json()) as ListExperiencesResponse;
    assert.equal(emptyExps.total, 0);
    assert.deepEqual(emptyExps.items, []);

    const emptyCasesRes = await fetch(
      `${emptyGw.baseUrl}/api/assistants/local-openclaw-001/training/experience-cases`,
    );
    const emptyCases =
      (await emptyCasesRes.json()) as ListTrainingExperienceCasesResponse;
    assert.deepEqual(emptyCases.cases, []);
    await emptyGw.close();

    // 2. Knowledge-service remote delegation + local SQLite mirror + offline fallback
    let ksOnline = true;
    const mockKs = http.createServer((req, res) => {
      if (!ksOnline) {
        res.writeHead(502);
        res.end();
        return;
      }
      const urlObj = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "POST" && urlObj.pathname === "/experience/distill") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            deduplicated: false,
            entry: {
              id: "exp_remote_ks_01",
              tenantId: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
              repoPattern: "ai-future-city",
              dialect: "gemini",
              title: "[Rework Guardrail] Python Knowledge Service Distilled Case",
              rootCause: "Missing URL searchParams parsing",
              solution: "Use URL pathname & searchParams",
              pitfalls: ["Never match raw req.url"],
              tags: ["gateway", "rework-recovered"],
              reworkRecovered: true,
              hitCount: 0,
              helpfulScore: 1.5,
              status: "active",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && urlObj.pathname === "/experience/search") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            query: urlObj.searchParams.get("query") ?? "",
            hits: [
              {
                entry: {
                  id: "exp_remote_ks_01",
                  tenantId: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
                  repoPattern: "ai-future-city",
                  dialect: "gemini",
                  title:
                    "[Rework Guardrail] Python Knowledge Service Distilled Case",
                  rootCause: "Missing URL searchParams parsing",
                  solution: "Use URL pathname & searchParams",
                  pitfalls: ["Never match raw req.url"],
                  tags: ["gateway", "rework-recovered"],
                  reworkRecovered: true,
                  hitCount: 0,
                  helpfulScore: 1.5,
                  status: "active",
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
                score: 0.91,
                match_reasons: ["Remote Python BM25 + Subword Vector match"],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) =>
      mockKs.listen(0, "127.0.0.1", () => resolve()),
    );
    activeCleanups.push(
      () => new Promise<void>((resolve) => mockKs.close(() => resolve())),
    );
    const ksPort = (mockKs.address() as { port: number }).port;
    const ksGw = await startP2TestGateway({
      knowledgeServiceUrl: `http://127.0.0.1:${ksPort}`,
    });

    const ksDistill = await ksGw.experienceStore.distill({
      taskTitle: "Python Knowledge Service Distilled Case",
      summary: "Use URL pathname & searchParams",
      reworkCount: 1,
    });
    assert.equal(ksDistill.entry.id, "exp_remote_ks_01");

    const ksHits = await ksGw.experienceStore.search({
      query: "URL searchParams",
      recordHit: true,
    });
    assert.equal(ksHits.length, 1);
    assert.equal(ksHits[0]!.entry.hitCount, 1);

    // Offline fallback uses mirrored local SQLite entry seamlessly
    ksOnline = false;
    const offlineHits = await ksGw.experienceStore.search({
      query: "URL searchParams",
    });
    assert.equal(offlineHits.length, 1);
    assert.equal(offlineHits[0]!.entry.id, "exp_remote_ks_01");

    // 3. PgExperienceStore & PgMetricsStore SQL placeholder verification
    const executedPgQueries: Array<{ sql: string; paramCount: number }> = [];
    const mockPool = {
      async query(sql: string, params?: unknown[]) {
        const matches = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
        const maxPlaceholder = matches.length > 0 ? Math.max(...matches) : 0;
        assert.equal(
          params?.length ?? 0,
          maxPlaceholder,
          `PG placeholder mismatch in SQL: ${sql.slice(0, 120)}`,
        );
        executedPgQueries.push({ sql, paramCount: params?.length ?? 0 });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as import("pg").Pool;

    const pgExp = new PgExperienceStore(mockPool);
    await pgExp.init();
    await pgExp.createExperience({
      title: "PG Test Experience",
      rootCause: "PG placeholder check",
      solution: "Match $1..$20 parameters",
    });

    const pgMetrics = new PgMetricsStore(mockPool);
    await pgMetrics.init();
    await pgMetrics.recordTelemetrySample({
      nodeId: "pg-node-01",
      status: "idle",
      availability: "idle_ready",
      activeSlots: 0,
      maxSlots: 4,
    });
    await pgMetrics.recordAuditEvent({
      category: "experience",
      action: "experience.created",
      summary: "Verified PG audit insert",
    });
    assert.ok(executedPgQueries.length >= 5);
  });
});
