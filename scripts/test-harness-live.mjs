// Explicit opt-in integration check using a real Orca bridge, OpenClaw CLI and
// local Ollama model. Only the private test profiles created below are writable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";

import { cli, eventually, harness, isolatedBuild, port, stop } from "./harness-fixture.mjs";

function executable(key) {
  const file = process.env[key] ?? "";
  assert.ok(isAbsolute(file), "Set " + key + " to an absolute executable path");
  accessSync(file, constants.X_OK);
  return file;
}

function openClawProfile(dir, secret, model, ocPort) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const profile = join(dir, "openclaw.json");
  writeFileSync(profile, JSON.stringify({
    gateway: {
      mode: "local", port: ocPort, bind: "loopback",
      auth: { mode: "token" }, controlUi: { enabled: false },
      http: { endpoints: { chatCompletions: { enabled: true } } },
    },
    update: { checkOnStart: false }, discovery: { mdns: { mode: "off" } },
    browser: { enabled: false }, cron: { enabled: false }, plugins: { enabled: false },
    tools: { deny: ["*"] },
    agents: { defaults: {
      workspace: join(dir, "demo"), skipBootstrap: true, heartbeat: { every: "0m" },
      model: { primary: "test/" + model }, memorySearch: { enabled: false },
      maxConcurrent: 1, timeoutSeconds: 90,
    } },
    models: { mode: "replace", providers: { test: {
      baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", apiKey: "local-test",
      models: [{ id: model, name: "Local model", contextWindow: 32768, maxTokens: 128, input: ["text"] }],
    } } },
    logging: { level: "warn", file: join(dir, "test.log") },
  }), { mode: 0o600, flag: "wx" });
  return {
    HOME: dir, OPENCLAW_HOME: dir, OPENCLAW_STATE_DIR: dir, OPENCLAW_CONFIG_PATH: profile,
    OPENCLAW_GATEWAY_TOKEN: secret, OPENCLAW_NO_RESPAWN: "1", OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_SKIP_CRON: "1", OPENCLAW_SKIP_GMAIL_WATCHER: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1", OPENCLAW_SKIP_CANVAS_HOST: "1",
  };
}

test("real OpenClaw and Orca hand off work and recover without mixing model sessions", {
  timeout: 300_000,
}, async t => {
  const orca = executable("AIFC_TEST_ORCA_BIN");
  const openclaw = executable("AIFC_TEST_OPENCLAW_BIN");
  const model = process.env.AIFC_TEST_OLLAMA_MODEL;
  assert.ok(model && !model.includes("cloud") && /^[\w./:-]+$/.test(model), "Specify a local chat model");
  const local = await fetch("http://127.0.0.1:11434/api/tags", {
    signal: AbortSignal.timeout(4_000), redirect: "error",
  });
  const installed = (await local.json()).models;
  assert.ok(installed.some(m => m.name === model && !m.remote_host && m.size > 0),
    "Select an already downloaded Ollama model");
  const { dir, base, repo, git, env, launch, boot, startGateway, api } = await harness(t);
  const ocPort = await port();
  const secret = randomUUID(), pair = randomUUID();
  const localUrl = "http://127.0.0.1:" + ocPort;
  const home = join(dir, "oc");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(openclaw, join(bin, "openclaw"));
  symlinkSync(process.execPath, join(bin, "node"));
  const PATH = bin + ":" + env.PATH + ":/usr/sbin:/sbin";
  const config = {
    OPENCLAW_LOCAL_URL: localUrl.replace("http:", "ws:"), OPENCLAW_LOCAL_TOKEN: secret,
    OPENCLAW_LOCAL_AGENT_ID: "main", AIFC_NODE_TOKENS: pair,
  };
  launch(openclaw, ["gateway", "run", "--bind", "loopback", "--port", String(ocPort)], {
    ...openClawProfile(home, secret, model, ocPort), PATH,
  });
  await eventually(
    () => fetch(localUrl + "/healthz", { signal: AbortSignal.timeout(1500) }).catch(() => null),
    r => r?.ok, "Local OpenClaw did not start", 45_000,
  );
  const gateway = await startGateway(config);
  const status = async () => (await (await fetch(base + "/healthz", {
    signal: AbortSignal.timeout(10_000),
  })).json()).openClaw;
  assert.equal((await status()).connected, true);
  const agentHome = join(dir, "node");
  const nodeEnv = {
    ...openClawProfile(agentHome, secret, model, ocPort), PATH, AIFC_NODE_HOME: join(agentHome, "aifc"),
  };
  const { code } = await api("nodes/pairing-codes", { label: "openclaw-client" });
  execFileSync(process.execPath, [
    cli, "join", "--server", base, "--node-id", "openclaw-client", "--code", code,
  ], { env: { ...env, ...nodeEnv }, cwd: dir, timeout: 15_000, stdio: "ignore" });
  boot(cli, [
    "start", "--repo", repo, "--max-slots", "2", "--idle-threshold-sec", "0", "--no-preempt",
  ], nodeEnv);
  launch(orca, [
    "aifc", "bridge", "--gateway", base.replace("http:", "ws:") + "/ws/node-bridge",
    "--repo", repo, "--node-id", "orca-bridge", "--max-slots", "2",
    "--idle-threshold-sec", "0", "--no-preempt-on-user-active",
  ], { PATH, ORCA_BACKGROUND_LAUNCH: "1", AIFC_NODE_TOKEN: pair, AIFC_AGENT_COMMAND: "git rev-parse HEAD" });
  const online = () => eventually(() => api("nodes"), data =>
    ["orca-bridge", "openclaw-client"].every(id => data.nodes.some(n =>
      n.nodeId === id && n.connected && n.maxSlots === 2)),
  "Expected one node CLI and one Orca bridge", 45_000);
  await online();
  const runs = "orchestration/runs";
  const create = (title, tasks, maxReworkAttempts = 0) => api(runs, {
    title, repository: repo, baseBranch: "main", priority: "normal", tasks, maxReworkAttempts,
  });
  const task = (key, preferredDialect, gateCommand, ...dependsOnKeys) => ({
    key, title: "Hello, please reply with one sentence. Check " + key,
    spec: { gateCommand }, preferredDialect, dependsOnKeys,
  });
  const dispatch = (run, index, nodeId, command) => api(runs + "/" + run.run.runId + "/dispatches", {
    taskId: run.tasks[index].taskId, nodeId, priority: "normal", command,
  });
  const ready = (id, target) => eventually(() => api(runs + "/" + id),
    r => target(r) && r.dispatches.every(d => d.worktreeLease.status !== "active"),
    "Unexpected state for " + id, 130_000);
  const handoff = await create("Two independent prompts and an Orca verifier", [
    task("first", "openclaw", "true"), task("second", "openclaw", "true"),
    task("audit", "gemini", "test -f README.md", "first", "second"),
  ]);
  const id = handoff.run.runId;
  const first = await dispatch(handoff, 0, "openclaw-client");
  // Start the next job only after the first has a saved session. Concurrent
  // creation alone can accidentally yield distinct files on a cold instance.
  await ready(id, r => r.tasks[0].status === "settled");
  const second = await dispatch(handoff, 1, "openclaw-client");
  const state = await ready(id, r => r.tasks[2].status === "ready" || r.run.status === "needs_you");
  assert.equal(state.tasks[2].status, "ready", "The model steps must both pass their gates");
  await dispatch(handoff, 2, "orca-bridge", [
    'case "$AIFC_PROMPT" in *"[Upstream receipts]"*"commitSha"*) ;; *) exit 43 ;; esac',
    ...state.tasks.slice(0, 2).map(t => 'case "$AIFC_PROMPT" in *"' + t.taskId + '"*) ;; *) exit 44 ;; esac'),
    "git rev-parse HEAD",
  ].join("\n"));
  await ready(id, r => r.run.status === "completed");
  const graph = await api(runs + "/" + id + "/state-graph");
  assert.ok(graph.transitions.some(t => t.type === "task" && t.to === "ready" && t.causedBySeq));
  // Only these newly generated histories are examined. Do not log model output.
  const histories = join(home, "agents", "main", "sessions");
  const sessions = readdirSync(histories).filter(f => f.endsWith(".jsonl")).map(f =>
    readFileSync(join(histories, f), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)));
  const conversation = attempt => {
    const rows = sessions.filter(items => items.some(m =>
      m.message?.role === "user" && JSON.stringify(m.message.content).includes(attempt.dispatch.dispatchId)));
    assert.equal(rows.length, 1, "Expected a model session for this dispatch");
    assert.ok(rows[0].some(m => m.message?.role === "assistant" && m.message.stopReason !== "error"));
    return rows[0];
  };
  assert.ok(conversation(first) !== conversation(second), "Independent dispatches shared a model history");
  t.diagnostic("Two model histories, two upstream receipts and one verified Orca handoff");

  const problem = await create("Gate failure", [
    task("producer", "gemini", "exit 17"), task("consumer", "gemini", "true", "producer"),
    task("other", "gemini", "true"),
  ]);
  await dispatch(problem, 0, "orca-bridge", "sleep 1");
  await dispatch(problem, 2, "orca-bridge", "git rev-parse HEAD");
  const failed = problem.run.runId;
  await ready(failed, r => r.run.status === "needs_you" && r.tasks[2].status === "settled");
  const failure = await api(runs + "/" + failed + "/analysis");
  assert.equal(failure.rootCauses[0].category, "gate_failed");
  assert.deepEqual(failure.rootCauses[0].transitiveTaskIds, [problem.tasks[1].taskId]);
  assert.ok(failure.rootCauses[0].evidence.some(e => e.exitCode === 17));

  const retry = await create("Worker recovery", [task("repair", "gemini", "true")], 1);
  await dispatch(retry, 0, "orca-bridge", "exit 17");
  const recovered = retry.run.runId;
  await ready(recovered, r => r.run.status === "completed");
  const recovery = await api(runs + "/" + recovered + "/analysis");
  assert.equal(recovery.tasks[0].dispatches[0].gate.executed, false);
  assert.deepEqual(recovery.rootCauses.map(c => [c.category, c.status]), [["worker_exited", "recovered"]]);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);

  const adapter = isolatedBuild(dir, "client/openclaw-adapter");
  const inbound = boot(join(adapter, "scripts", "openclaw-inbound-bridge.js"), [], {
    OPENCLAW_LOCAL_URL: config.OPENCLAW_LOCAL_URL, OPENCLAW_LOCAL_TOKEN: secret,
    GATEWAY_WS_URL: base.replace("http:", "ws:") + "/ws/openclaw-inbound",
    OPENCLAW_GATEWAY_ASSISTANT_ID: "inbound", OPENCLAW_LOCAL_AGENT_ID: "main", OPENCLAW_INBOUND_TOKEN: pair,
  });
  const registered = () => eventually(status, s => s?.connected && s.source === "inbound",
    "Inbound OpenClaw did not register", 45_000);
  await registered();
  await stop(gateway);
  await startGateway(config);
  await registered();
  await online();
  assert.equal(inbound.exitCode, null);
  assert.deepEqual((await api(runs + "/" + id + "/state-graph")).transitions, graph.transitions);
  for (const result of [failure, recovery]) {
    assert.deepEqual((await api(runs + "/" + result.runId + "/analysis")).rootCauses, result.rootCauses);
  }
  t.diagnostic("Gateway restart: inbound bridge and both clients recovered; evidence unchanged");
});
