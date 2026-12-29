import { attachGatewayWebSocketServer } from "../server/ws-server.js";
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

import type { TestContext } from "node:test";
import { once } from "node:events";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { ProjectSpaceStore } from "../db/project-space-store.js";

export async function gateway(t: TestContext, nodeEnv = "test") {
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
    auth: { mode: "enforce", jwtSecret, nodeEnv },
  };
  const server = createHttpServer(deps);
  attachGatewayWebSocketServer({ ...deps, server, path: "/ws" });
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
  async function rpcSocket() {
    const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
      headers: {
        Authorization:
          "Bearer " + signJwtHs256({ tenantId: "alpha" }, jwtSecret).token,
      },
    });
    await once(ws, "message");
    return ws;
  }
  return {
    api,
    base,
    path,
    pair,
    rpcSocket,
    nodeBridge,
    orchestration,
    projectSpaceStore,
  };
}

export async function connect(
  credential: any,
  deny = false,
  repoRoots: string[] = [],
  maxConcurrentSlots = 2,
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
        maxConcurrentSlots,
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

export function respond(ws: WebSocket) {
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
