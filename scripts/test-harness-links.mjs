// Local protocol peers, no personal OpenClaw profile or external model required.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { OpenClawAdapter, OpenClawOpenAIProxy } from "../client/openclaw-adapter/dist/src/index.js";
import { checkReply } from "../client/openclaw-adapter/dist/scripts/check-support.js";
import { resolveDriverCommand } from "../client/node-cli/dist/drivers/index.js";
import { runAnalyze } from "../client/node-cli/dist/analyze-cli.js";
import { InboundOpenClawRegistry } from "../backend/gateway/dist/openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "../backend/gateway/dist/openclaw/service.js";
import { NodeBridgeRegistry } from "../backend/gateway/dist/server/node-bridge-ws.js";
import { OrchestrationRuntimeEngine } from "../backend/gateway/dist/collaboration/orchestrator.js";
import { createOpenClawMethods } from "../backend/gateway/dist/methods/openclaw.js";
import { AssistantConfigStore } from "../backend/gateway/dist/assistants/assistant-config.js";
import { DeviceManager } from "../backend/gateway/dist/devices/device-manager.js";
import { eventually, isolatedBuild, stop } from "./harness-fixture.mjs";

const { WebSocket, WebSocketServer } = createRequire(new URL("../backend/gateway/package.json", import.meta.url))("ws");

test("each native OpenClaw dispatch gets a fresh session and explicit commands still win", () => {
  const prior = process.env.AIFC_AGENT_COMMAND;
  delete process.env.AIFC_AGENT_COMMAND;
  try {
    const command = () => resolveDriverCommand("openclaw", "exact prompt");
    const first = command();
    assert.equal(first.command, "openclaw");
    assert.deepEqual(first.args, ["agent", "--session-id", first.args[2], "--message", "exact prompt"]);
    assert.match(first.args[2], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.notEqual(first.args[2], command().args[2]);
    process.env.AIFC_AGENT_COMMAND = "default-script";
    assert.equal(command().script, "default-script");
    assert.equal(resolveDriverCommand("openclaw", "test", "explicit-script").script, "explicit-script");
  } finally {
    if (prior === undefined) delete process.env.AIFC_AGENT_COMMAND;
    else process.env.AIFC_AGENT_COMMAND = prior;
  }
});

test("fixed greeting checks reject silent model replies and partial suppression markers", () => {
  for (const text of ["", " ", "NO", "NO_REPLY", "No response from OpenClaw.", "No reply from agent."]) {
    assert.throws(() => checkReply("test", { content: [{ type: "text", text }] }), /no model text/);
  }
});

test("graph following fails closed on stale pages, wrong runs and inconsistent cursors", async t => {
  const home = mkdtempSync(join(tmpdir(), "harness-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const base = {
    runId: "watch", ok: true, runStatus: "active", after: 4, limit: 3,
    nextSeq: 6, hasMore: true, transitions: [{ seq: 5 }, { seq: 6 }],
  };
  for (const variant of [
    { runId: "other" }, { after: 0 }, { nextSeq: 7 }, { nextSeq: 4, transitions: [] },
    { transitions: [{ seq: 4 }, { seq: 6 }] }, { transitions: [{ seq: 6 }, { seq: 6 }] },
    { runStatus: "missing" }, { hasMore: "false" },
  ]) {
    let reads = 0;
    const fake = () => async () => {
      assert.equal(++reads, 1, "The CLI must not repeat a bad cursor");
      return { ...base, ...variant };
    };
    await assert.rejects(runAnalyze([
      "graph", "watch", "--follow", "--json", "--limit", "3", "--after", "4",
      "--server", "http://127.0.0.1", "--token", "test", "--home", home,
    ], fake), /Invalid RunStateGraph/);
  }
});

function send(socket, data) {
  socket.send(JSON.stringify(data));
}
function answer(socket, id, payload) {
  send(socket, { type: "res", id, ok: true, payload });
}
function chat(socket, runId, state, text, sessionKey = "agent:main:shared") {
  const message = { content: [{ type: "text", text }] };
  send(socket, {
    type: "event", event: "chat", payload: { runId, sessionKey, state, message, errorMessage: "upstream failed" },
  });
}
function chatParams(id) {
  return { sessionKey: "shared", message: id, idempotencyKey: id, completionTimeoutMs: 1_200 };
}
async function websocket(t) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  return { server, url: "ws://127.0.0.1:" + server.address().port };
}
function service(config) {
  return new OpenClawGatewayService({
    enabled: true, mode: "local", assistantId: "test-only", defaultAgentId: "main",
    requestTimeoutMs: 1_000, ...config,
  });
}
async function peer(t, onRequest) {
  const { server, url } = await websocket(t);
  server.on("connection", socket => {
    send(socket, { type: "event", event: "connect.challenge", payload: { nonce: "fixture" } });
    socket.on("message", bytes => {
      const req = JSON.parse(bytes);
      if (req.method === "connect") {
        answer(socket, req.id, {
          type: "hello-ok", protocol: 3, server: { version: "test" },
          auth: { deviceToken: "fixture-private" }, snapshot: { session: "fixture-private" },
        });
      } else {
        onRequest(socket, req);
      }
    });
  });
  const config = { url, assistantId: "test-only", token: "local", requestTimeoutMs: 1_000 };
  const client = new OpenClawAdapter(config);
  t.after(() => client.disconnect());
  return { config, client, server };
}

test("two concurrent calls to one OpenClaw session correlate early events by accepted run", async t => {
  const queued = [];
  const { client } = await peer(t, (socket, req) => {
    queued.push(req);
    if (queued.length < 2) return;
    // Another run may share the session, and the bridge can relay events before the response.
    chat(socket, "other", "final", "unrelated", "shared");
    chat(socket, undefined, "final", "ambiguous", "shared");
    for (const req of queued.toReversed()) {
      const runId = "run-" + req.params.message;
      chat(socket, runId, "final", "wrong session", "prefix:shared");
      chat(socket, runId, "delta", req.params.message);
      chat(socket, runId, "final", req.params.message);
      answer(socket, req.id, { runId });
    }
  });
  await client.connect();
  const deltas = { a: [], b: [] };
  const replies = await Promise.all(["a", "b"].map(id =>
    client.sendChat({ ...chatParams(id), onDelta: text => deltas[id].push(text) })));
  assert.deepEqual(replies.map(m => m.content[0].text), ["a", "b"]);
  assert.deepEqual(deltas, { a: ["a"], b: ["b"] });
});

test("unambiguous legacy sessions still work and callback errors do not poison later calls", async t => {
  const { client } = await peer(t, (socket, req) => {
    const id = req.params.message;
    if (id === "legacy") {
      chat(socket, undefined, "final", "unrelated", "anything:shared");
      chat(socket, undefined, "final", "mine");
      answer(socket, req.id, {});
      return;
    }
    answer(socket, req.id, { runId: id });
    chat(socket, id, "delta", id);
    chat(socket, id, id === "cancel" ? "aborted" : "final", id);
  });
  await client.connect();
  for (const callback of ["onDelta", "onFinal"]) {
    await assert.rejects(client.sendChat({
      ...chatParams(callback), [callback]() { throw new Error("listener failed"); },
    }), /listener failed/);
  }
  await assert.rejects(client.sendChat(chatParams("cancel")), /abort/i);
  assert.equal((await client.sendChat(chatParams("legacy"))).content[0].text, "mine");
});

test("a chat error or dropped connection promptly settles the right call; reconnect is reusable", async t => {
  const { client } = await peer(t, (socket, req) => {
    const runId = req.params.message;
    answer(socket, req.id, { runId });
    if (runId === "drop") socket.close();
    else chat(socket, runId, runId === "fault" ? "error" : "final", runId);
  });
  await client.connect();
  for (const id of ["fault", "drop"]) {
    await assert.rejects(client.sendChat(chatParams(id)), err => {
      assert.doesNotMatch(err.message, /timed out|timeout/i);
      return true;
    });
  }
  await client.connect();
  assert.equal((await client.sendChat(chatParams("third"))).content[0].text, "third");
});

test("a bridge can stop during the local challenge without connecting to the gateway", { timeout: 4000 }, async t => {
  const { server, url } = await websocket(t);
  const home = mkdtempSync(join(tmpdir(), "harness-stop-"));
  const file = join(isolatedBuild(home, "client/openclaw-adapter"), "scripts", "openclaw-inbound-bridge.js");
  const connected = once(server, "connection");
  const child = spawn(process.execPath, [file], {
    cwd: home, stdio: "ignore",
    env: { HOME: home, OPENCLAW_LOCAL_URL: url, GATEWAY_WS_URL: url, OPENCLAW_INBOUND_TOKEN: "test" },
  });
  t.after(async () => {
    await stop(child);
    rmSync(home, { recursive: true, force: true });
  });
  const done = once(child, "exit");
  await connected;
  child.kill("SIGTERM");
  assert.deepEqual(await done, [0, null]);
});

test("status on both outbound connections returns no OpenClaw identity or session snapshot", async t => {
  const { config } = await peer(t, (socket, req) => {
    const payload = {
      "agents.list": { agents: [{ id: "main" }], apiKey: "fixture-private" },
      "health": { ok: true, auth: { token: "fixture-private" } },
      "usage.cost": { totals: { totalCost: 0 } },
      "config.get": { raw: "fixture-private", config: { gateway: { auth: { token: "fixture-private" } } } },
    }[req.method];
    answer(socket, req.id, payload);
  });
  const gateway = service({ ...config, platformUrl: config.url, platformToken: config.token });
  t.after(() => gateway.disconnect());
  const status = await gateway.getStatus();
  assert.equal(status.connected, true);
  assert.equal(status.platformConnected, true);
  assert.equal(status.hello.protocol, 3);
  assert.equal(status.platformHello.protocol, 3);
  assert.doesNotMatch(JSON.stringify(status), /fixture-private|deviceToken/);
  const inspection = await gateway.inspect();
  assert.equal(inspection.agents.agents[0].id, "main");
  assert.equal(inspection.health.ok, true);
  assert.doesNotMatch(JSON.stringify(inspection), /fixture-private|deviceToken/);
});

async function inbound(t) {
  const { server, url } = await websocket(t);
  const registry = new InboundOpenClawRegistry(new Set(["local"]));
  const gateway = service({ inboundRegistry: registry });
  t.after(() => registry.closeAll());
  async function join(id, nodes) {
    const connected = once(server, "connection");
    const socket = new WebSocket(url);
    const [[accepted]] = await Promise.all([connected, once(socket, "open")]);
    assert.equal(registry.register(accepted, "local", id, "main").ok, true);
    nodes?.registerLegacyOpenClawNode({ nodeId: id, socket: accepted });
    return socket;
  }
  return { join, gateway, registry };
}

test("OpenClaw chat RPC and current-mode work route to the selected mirror without a worktree RPC",
  { timeout: 5000 }, async t => {
    const { gateway, join, registry } = await inbound(t);
    const nodes = new NodeBridgeRegistry({ autoStartSweep: false });
    const engine = new OrchestrationRuntimeEngine({
      nodeBridge: nodes, openClaw: gateway, seedDefaultRun: false,
    });
    t.after(() => { engine.dispose(); nodes.closeAll(); });
    await engine.init();
    const routed = [];
    const requests = [];
    let refuse = false;
    for (const id of ["first", "selected"]) {
      const socket = await join(id, nodes);
      socket.on("message", raw => {
        const req = JSON.parse(raw);
        routed.push([id, req.method, req.params.agentId]);
        requests.push(req.params);
        if (refuse) {
          send(socket, { type: "res", id: req.id, ok: false, error: { code: "OFFLINE", message: "offline" } });
          return;
        }
        if (req.method === "chat.send") chat(socket, req.id, "final", id);
        answer(socket, req.id, { runId: req.id, status: "accepted" });
      });
    }
    const methods = createOpenClawMethods({
      openClaw: gateway, assistantConfig: new AssistantConfigStore(), devices: new DeviceManager([]),
    });
    const response = await methods["openclaw.chat.send"]({ ...chatParams("query"), assistantId: "selected" });
    assert.equal(response.content[0].text, "selected");
    const start = async (nodeId, mode = "current") => {
      const { run, tasks } = await engine.createRun({
        title: "OpenClaw handoff", repository: "ai-future-city", baseBranch: "main",
        tasks: [{ title: "Explain", preferredDialect: "openclaw", worktreeMode: mode }],
      });
      return engine.startDispatch({ runId: run.runId, taskId: tasks[0].taskId, nodeId, worktreeMode: mode });
    };
    const selected = await start("selected");
    assert.equal(selected.runtimeMode, "live");
    assert.equal(selected.worktreeLease.hostLabel, "selected");
    assert.equal(selected.harness.hostType, "openclaw");
    assert.equal((await start()).runtimeMode, "live");
    assert.deepEqual(routed.slice(0, 2), [
      ["selected", "chat.send", undefined], ["selected", "agent", "main"],
    ]);
    assert.equal(routed[2][1], "agent");
    assert.equal(requests[0].sessionKey, "shared");
    assert.notEqual(requests[1].sessionKey, requests[2].sessionKey);
    assert.ok(requests[1].sessionKey.includes(selected.dispatchId));
    assert.ok(requests[1].idempotencyKey.includes(selected.dispatchId));
    await assert.rejects(start("first", "new-child"), /worktree/i);
    await assert.rejects(nodes.request("first", "worktree.provision", {}, 150), /CAPABILITY_MISMATCH/);
    refuse = true;
    await assert.rejects(start("selected"));
    assert.deepEqual(routed.slice(3), [["selected", "agent", "main"]]);
    registry.disconnect("selected");
    await assert.rejects(gateway.dispatchTask({
      inboundTargetId: "selected", prompt: "offline", workspaceId: "shared",
    }));
    assert.equal(routed.length, 4, "An offline target must never fall through to a different bridge");
  });

test("an inbound reply belongs to its originating bridge even when session and run IDs collide", { timeout: 3000 }, async t => {
  const { join, gateway } = await inbound(t);
  const primary = await join("primary");
  const sibling = await join("sibling");
  const request = once(primary, "message");
  const pending = gateway.sendChat(chatParams("one"));
  const [message] = await request;
  const id = JSON.parse(message).id;
  answer(sibling, id, { runId: "wrong" });
  chat(sibling, "own", "final", "other bridge", "shared");
  chat(primary, "own", "final", "mine");
  answer(primary, id, { runId: "own" });
  assert.equal((await pending).content[0].text, "mine");
});

test("an accepted inbound chat fails on replacement without waiting for its completion timeout", { timeout: 3000 }, async t => {
  const { join, gateway, registry } = await inbound(t);
  const original = await join("station");
  const request = once(original, "message");
  const failure = assert.rejects(gateway.sendChat(chatParams("first")), e => !/timeout|timed out/i.test(e.message));
  const [message] = await request;
  answer(original, JSON.parse(message).id, { runId: "first" });
  // A round trip ensures the registry saw acceptance before the disconnect.
  const barrier = registry.request("health", {}, 1_000);
  const [check] = await once(original, "message");
  answer(original, JSON.parse(check).id, { ok: true });
  await barrier;
  const closed = once(original, "close");
  const next = await join("station");
  await failure;
  assert.equal((await closed)[0], 4009);
  const onRequest = once(next, "message");
  const fresh = gateway.sendChat(chatParams("next"));
  const [newFrame] = await onRequest;
  answer(next, JSON.parse(newFrame).id, { runId: "next" });
  chat(next, "next", "final", "new connection");
  assert.equal((await fresh).content[0].text, "new connection");
});

test("the resident bridge recovers a lost upstream once and exits on registration refusal or replacement",
  { timeout: 20_000 }, async t => {
    const upstream = await peer(t, (socket, req) => {
      chat(socket, req.id, "final", "done");
      answer(socket, req.id, { runId: req.id });
    });
    const { server, url } = await websocket(t);
    const home = mkdtempSync(join(tmpdir(), "harness-bridge-"));
    const file = join(isolatedBuild(home, "client/openclaw-adapter"), "scripts", "openclaw-inbound-bridge.js");
    const registrations = [];
    const frames = [];
    const children = [];
    t.after(async () => {
      for (const p of children) await stop(p);
      rmSync(home, { recursive: true, force: true });
    });
    const start = token => {
      const child = spawn(process.execPath, [file], {
        cwd: home, stdio: ["ignore", "pipe", "pipe"],
        env: {
          HOME: home, GATEWAY_WS_URL: url, OPENCLAW_INBOUND_TOKEN: token,
          OPENCLAW_LOCAL_URL: upstream.config.url, OPENCLAW_LOCAL_TOKEN: upstream.config.token,
          OPENCLAW_GATEWAY_ASSISTANT_ID: "station",
        },
      });
      children.push(child);
      let log = "";
      for (const pipe of [child.stdout, child.stderr]) pipe.on("data", d => { log += d; });
      return { child, exit: once(child, "close"), output: () => log };
    };
    server.on("connection", socket => socket.on("message", bytes => {
      const frame = JSON.parse(bytes);
      if (frame.type === "register") {
        registrations.push(socket);
        if (frame.token === "fixture-allowed") {
          send(socket, { type: "register_ok", assistantId: frame.assistantId });
          send(socket, { type: "req", id: "probe", method: "chat.send", params: chatParams("probe") });
        } else {
          send(socket, { type: "register_error", error: "bad credential " + frame.token });
        }
        return;
      }
      frames.push(frame);
    }));
    const bridge = start("fixture-allowed");
    const settled = count => eventually(() => frames, all => all.filter(f => f.type === "res").length >= count,
      "Expected chat reply from bridge", 6500);
    await settled(1);
    assert.equal(upstream.server.clients.size, 1);
    for (const socket of upstream.server.clients) socket.terminate();
    await settled(2);
    assert.equal(registrations.length, 2);
    assert.equal(upstream.server.clients.size, 1);
    assert.equal(frames.filter(f => f.type === "event" && f.event === "chat").length, 2);
    assert.equal(frames.filter(f => f.id === "probe" && f.ok).length, 2);
    registrations[1].close(4009, "replaced");
    assert.deepEqual(await bridge.exit, [1, null]);
    const denied = start("fixture-refused");
    assert.deepEqual(await denied.exit, [1, null]);
    assert.equal(registrations.length, 3);
    assert.doesNotMatch(bridge.output() + denied.output(), /fixture-refused|fixture-allowed/);
    await eventually(() => upstream.server.clients.size, n => n === 0, "Leaked upstream socket");
  });

async function httpPeer(t, respond) {
  const server = createServer((request, response) => {
    request.resume();
    request.once("end", () => respond(response));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return new OpenClawOpenAIProxy("http://127.0.0.1:" + server.address().port, "test");
}

async function streamText(client) {
  let text = "";
  for await (const delta of client.runTaskStream("main", "test", "session")) text += delta;
  return text;
}

test("OpenAI-compatible streaming handles UTF-8 chunk splits, CRLF, comments and multiple data lines", async t => {
  const proxy = await httpPeer(t, response => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const bytes = Buffer.from([
      ": keepalive", "event: message", "data:{\"choices\":[",
      "data: {\"delta\":{\"content\":\"答复\"}}]}", "", "data: [DONE]", "", "",
    ].join("\r\n"));
    const split = bytes.indexOf("答") + 1;
    response.write(bytes.subarray(0, split));
    void delay(5).then(() => response.end(bytes.subarray(split)));
  });
  assert.equal(await streamText(proxy), "答复");
});

test("unframed SSE data is bounded even if the server leaves the connection open", { timeout: 3000 }, async t => {
  const proxy = await httpPeer(t, response => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: " + "x".repeat(2 * 1024 * 1024));
  });
  await assert.rejects(streamText(proxy), /maximum size/);
});

test("an SSE terminator with no trailing line break is consumed exactly once", async t => {
  const proxy = await httpPeer(t, response => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end('data: {"choices":[{"delta":{"content":"reply"}}]}\r\n\r\ndata: [DONE]');
  });
  assert.equal(await streamText(proxy), "reply");
});

test("incomplete, empty and failed OpenClaw responses never pass as model output", async t => {
  const cases = [
    [200, '{"choices":[{"message":{"content":" "}}]}', false],
    [502, 'private-backend-body', false],
    [200, 'data: [DONE]\n\n', true],
    [200, 'data: {"error":{"message":"private-backend-body"}}\n\n', true],
    [200, 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', true],
  ];
  for (const [status, result, stream] of cases) {
    const proxy = await httpPeer(t, response => {
      response.writeHead(status, { "Content-Type": stream ? "text/event-stream" : "application/json" });
      response.end(result);
    });
    const task = stream ? streamText(proxy) : proxy.runTask("main", "test");
    await assert.rejects(task, e => {
      assert.doesNotMatch(e.message, /private-backend-body/);
      return true;
    });
  }
});
