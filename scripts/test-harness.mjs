// Run after pnpm build with node --test scripts/test-harness.mjs.
// Set AIFC_TEST_PG=1 to use an isolated local PostgreSQL cluster instead of SQLite.
// The gateway, bridge clients and Git are real. Model CLIs are fixtures.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { signJwtHs256 } from "../backend/gateway/dist/server/auth-middleware.js";
import { gateway as fixtureGateway, connect as connectNode, respond } from "../backend/gateway/dist/__tests__/team-fixture.js";
import { SqliteOrchestrationStore } from "../backend/gateway/dist/db/orchestration-store.js";
import { captureDispatchLog, finalizeDispatchLog, RunHistory } from "../backend/gateway/dist/collaboration/harness-history.js";
import { OrchestrationRuntimeEngine } from "../backend/gateway/dist/collaboration/orchestrator.js";

import {
  AGENT_DIALECT_IDS, isNodeEventAckFrame, isNodeEventFrame, isNodeHeartbeatFrame, isNodeRegisterFrame,
  MAX_NODE_SLOTS,
} from "../packages/protocol/dist/index.js";

const cli = fileURLToPath(new URL("../client/node-cli/dist/cli.js", import.meta.url));
const exec = promisify(execFile);

function isolatedGateway(dir) {
  // The gateway locates .env.local and .env relative to its module, independently
  // of cwd and HOME. Keep that root private, sharing only installed dependencies.
  const source = fileURLToPath(new URL("../backend/gateway/", import.meta.url));
  const target = join(dir, "isolated", "backend", "gateway");
  mkdirSync(target, { recursive: true });
  cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });
  writeFileSync(join(target, "package.json"), '{"type":"module"}\n');
  symlinkSync(join(source, "node_modules"), join(target, "node_modules"), "dir");
  return join(target, "dist", "index.js");
}

async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function eventually(read, predicate, message, timeout = 15_000) {
  const until = Date.now() + timeout;
  do {
    const result = await read();
    if (predicate(result)) return result;
    await delay(75);
  } while (Date.now() < until);
  assert.fail(message);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const done = once(child, "exit");
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 4000);
  try {
    await done;
  } finally {
    clearTimeout(timeout);
  }
}

test("negotiation rejects invalid capacities, leases and empty acknowledgements", () => {
  const active = { dispatchId: "d1", runId: "r1", taskId: "t1", state: "running", leaseToken: 1 };
  const caps = {
    dialects: ["codex"], supportsWorktree: true, sandboxBackends: ["process-guarded"],
    maxConcurrentSlots: 1, harnessVersion: 1,
  };
  const register = {
    type: "node.register", token: "fixture", nodeId: "station", hostname: "host",
    hostType: "aifc-node", repoRoots: [], capabilities: caps, activeDispatches: [active],
  };
  assert.ok(isNodeRegisterFrame(register));
  assert.equal(isNodeRegisterFrame({ ...register, activeDispatches: [active, active] }), false);
  assert.ok(isNodeRegisterFrame({ ...register, activeDispatches: [
    active, { ...active, dispatchId: "d2", state: "finishing" },
  ] }));
  assert.equal(isNodeRegisterFrame({ ...register, capabilities: { ...caps, dialects: ["other"] } }), false);
  assert.ok(isNodeRegisterFrame({ ...register, capabilities: {
    ...caps, harnessVersion: undefined, dialects: ["legacy-cli"], maxConcurrentSlots: 12,
  } }));
  for (const n of [0, -1, 0.5, MAX_NODE_SLOTS + 1]) {
    assert.equal(isNodeRegisterFrame({ ...register, capabilities: { ...caps, maxConcurrentSlots: n } }), false);
  }
  for (const leaseToken of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isNodeRegisterFrame({ ...register, activeDispatches: [{ ...active, leaseToken }] }), false);
  }
  const heartbeat = { type: "node.heartbeat", nodeId: "station", activeSlots: 0, maxSlots: 1,
    status: "idle", timestamp: Date.now() };
  assert.ok(isNodeHeartbeatFrame(heartbeat));
  for (const activeSlots of [2, -1, 0.5]) {
    assert.equal(isNodeHeartbeatFrame({ ...heartbeat, activeSlots }), false);
  }
  const failure = { type: "event", event: "dispatch.failed",
    data: { ...active, reason: "timeout", detail: "test", eventId: "e" } };
  assert.ok(isNodeEventFrame(failure));
  const completed = {
    ...active, eventId: "receipt", commitSha: "abc1234", changedFiles: ["note"],
    gateCommand: "true", gatePassed: false, sandboxBackend: "seatbelt", summary: "",
    exitCode: 17, tokensUsed: 5, lastLogSeq: 4, truncatedLogChunks: 1,
  };
  const validReceipt = patch => isNodeEventFrame({
    type: "event", event: "dispatch.completed", data: { ...completed, ...patch },
  });
  assert.ok(validReceipt({}));
  assert.ok(validReceipt({ leaseToken: undefined, eventId: undefined,
    lastLogSeq: undefined, truncatedLogChunks: undefined }), "Legacy receipts still work");
  for (const invalid of [
    { leaseToken: undefined }, { eventId: undefined }, { taskId: " " }, { runId: 1 },
    { dispatchId: "" }, { gatePassed: "false" }, { exitCode: "0" }, { tokensUsed: -1 },
    { changedFiles: [null] }, { changedFiles: null }, { sandboxBackend: "unknown" },
  ]) assert.equal(validReceipt(invalid), false, Object.keys(invalid)[0]);
  const validLog = patch => isNodeEventFrame({
    type: "event", event: "dispatch.log", data: {
      ...active, seq: 1, ts: Date.now(), stream: "stdout", chunk: "hello", ...patch,
    },
  });
  assert.ok(validLog({}));
  for (const invalid of [{ seq: 0 }, { stream: "other" }, { chunk: 3 }, { eventId: "x" }]) {
    assert.equal(validLog(invalid), false);
  }
  for (const metric of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isNodeEventFrame({ ...failure, data: { ...failure.data, lastLogSeq: metric } }), false);
    assert.equal(isNodeEventFrame({ ...failure, data: { ...failure.data, truncatedLogChunks: metric } }), false);
  }
  assert.ok(isNodeEventAckFrame({ type: "node.event_ack", eventId: "e", accepted: true }));
  for (const eventId of ["", "   ", "x".repeat(129)]) {
    assert.equal(isNodeEventFrame({ ...failure, data: { ...failure.data, eventId } }), false);
    assert.equal(isNodeEventAckFrame({ type: "node.event_ack", eventId, accepted: true }), false);
  }
});

test("resident service definitions keep explicit repositories, capacity and idle policy", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aifc-service-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PATH: "/usr/bin:/bin", AIFC_NODE_HOME: join(dir, "node & home") };
  const service = async (format, ...args) => (await exec(process.execPath, [
    cli, "service", "print-" + format, ...args,
  ], { cwd: dir, env })).stdout;
  const args = [
    "--repo", "first & second", "--repo", "100% $local", "--max-slots", "3",
    "--idle-threshold-sec", "480", "--active-window", "22:00-07:00", "--no-preempt",
  ];
  const plist = await service("launchd", ...args);
  assert.ok(plist.includes("<string>" + join(dir, "first &amp; second") + "</string>"));
  assert.ok(plist.includes("<string>" + join(dir, "100% $local") + "</string>"));
  assert.equal(plist.match(/<string>--repo<\/string>/g)?.length, 2);
  const systemd = await service("systemd", ...args);
  assert.ok(systemd.includes(JSON.stringify(join(dir, "first & second"))));
  assert.ok(systemd.includes(JSON.stringify(join(dir, "100%% $$local"))));
  for (const output of [plist, systemd]) {
    for (const expected of args.slice(4)) assert.ok(output.includes(expected), expected);
    assert.doesNotMatch(output, /--token|--code|node-credentials\.json/);
  }
  for (const invalid of [["--idle-threshold-sec", "-1"], ["--active-window", "25:00-08:00"],
    ["--repo", "bad\npath"]]) {
    await assert.rejects(service("systemd", ...invalid));
  }
});

test("a late failure in a long run still references its transition after a restart", async (t) => {
  const engine = new OrchestrationRuntimeEngine({ seedDefaultRun: false });
  t.after(() => engine.dispose());
  await engine.init();
  const { run, tasks } = await engine.createRun({
    title: "Long timeline", repository: "/tmp/qa", baseBranch: "main", goal: "History",
    maxReworkAttempts: 0, runtimeMode: "simulated", tasks: [{ key: "check", title: "Check" }],
  });
  const job = await engine.startDispatch({ runId: run.runId, taskId: tasks[0].taskId });
  await engine.completeDispatch({
    dispatchId: job.dispatchId, gateCommand: "exit 17", gatePassed: false, exitCode: 17,
    changedFiles: [], commitSha: "a".repeat(40), summary: "qa-private-output",
  });
  const snapshot = structuredClone(engine.getRunSnapshot(run.runId));
  const status = snapshot.mailbox.find(m => m.type === "status");
  snapshot.mailbox.unshift(...Array.from({ length: 2100 }, (_, i) => ({
    ...status, runId: run.runId, type: "status", mailId: "old-status-" + i, createdAt: run.createdAt,
  })));
  const store = new SqliteOrchestrationStore(":memory:");
  t.after(() => store.close());
  await new RunHistory(store).persist(snapshot);
  const reopened = new RunHistory(store);
  reopened.hydrate(store.loadAllSync());
  const tail = await reopened.graph(run.runId, 2099, 20);
  const failure = tail.transitions.find(tr => tr.type === "dispatch" && tr.to === "exited");
  assert.ok(failure);
  const report = await reopened.analysis(snapshot);
  assert.equal(report.summary.lastTransitionSeq, tail.nextSeq);
  assert.ok(report.rootCauses.some(c => c.evidence.some(e => e.transitionSeq === failure.seq)));
  assert.doesNotMatch(JSON.stringify(report), /qa-private-output/);
});

test("healthy tasks do not trigger a whole-graph scan per task", async t => {
  const engine = new OrchestrationRuntimeEngine({ seedDefaultRun: false });
  t.after(() => engine.dispose());
  await engine.init();
  const { run } = await engine.createRun({
    title: "Dependency chain", repository: "/tmp/qa", runtimeMode: "simulated", tasks: [{ title: "A" }],
  });
  const snapshot = structuredClone(engine.getRunSnapshot(run.runId));
  const size = 1000;
  let dependencyReads = 0;
  snapshot.tasks = Array.from({ length: size }, (_, i) => {
    const previous = i ? ["task-" + (i - 1)] : [];
    return {
      ...snapshot.tasks[0], taskId: "task-" + i, createdAt: run.createdAt + i,
      status: i ? "pending" : "ready",
      get dependsOn() { dependencyReads++; return previous; },
    };
  });
  const history = new RunHistory();
  const live = await history.analysis(snapshot);
  assert.equal(live.edges.length, size - 1);
  assert.deepEqual(live.rootCauses, []);
  // Count dependency reads instead of asserting elapsed time on machines of different speeds.
  assert.ok(dependencyReads < size * 20, "Redundant dependency scans: " + dependencyReads);
  const blocked = await history.analysis(snapshot, { budgetCircuitOpen: true });
  assert.equal(blocked.rootCauses.length, 1);
  assert.deepEqual(blocked.rootCauses[0].directTaskIds, ["task-0"]);
  assert.deepEqual(blocked.rootCauses[0].transitiveTaskIds, snapshot.tasks.slice(1).map(t => t.taskId));
});

test("a malformed transition rolls back the entire change, including the snapshot", async (t) => {
  const { api, orchestration } = await fixtureGateway(t);
  const { run } = await api("orchestration/runs", "POST", {
    title: "Atomic snapshot", repository: "/tmp/qa", tasks: [{ title: "Check" }],
  });
  const original = orchestration.getRunSnapshot(run.runId);
  const store = new SqliteOrchestrationStore(":memory:");
  t.after(() => store.close());
  const first = { seq: 1, type: "run", from: null, to: run.status,
    trigger: "run.created", timestamp: run.createdAt, evidence: [] };
  store.saveRunSnapshot(original, [first]);
  const changed = structuredClone(original);
  changed.run.title = "Uncommitted title";
  assert.throws(() => store.saveRunSnapshot(changed, [first]));
  assert.throws(() => store.saveRunSnapshot(changed, [{ ...first, seq: 3 }]));
  assert.throws(() => store.saveRunSnapshot(changed, [{ ...first, seq: 2 }, { ...first, seq: 4 }]));
  assert.throws(() => store.saveRunSnapshot(changed, [
    { ...first, seq: 2, to: "invalid state" }, { ...first, seq: 3 },
  ]));
  assert.equal(store.loadAllSync().runs[0].title, run.title);
  assert.deepEqual(store.listRunTransitions(run.runId, 0, 10).transitions, [first]);
});

test("a slow or failed snapshot cannot block another run or advance an uncommitted cursor", async t => {
  const engine = new OrchestrationRuntimeEngine({ seedDefaultRun: false });
  t.after(() => engine.dispose());
  await engine.init();
  const make = async title => {
    const { run } = await engine.createRun({
      title, repository: "/tmp/qa", runtimeMode: "simulated", tasks: [{ title }],
    });
    return structuredClone(engine.getRunSnapshot(run.runId));
  };
  const slow = await make("Slow");
  const fast = await make("Fast");
  const latch = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let fail = true;
  const history = new RunHistory({
    async saveRunSnapshot(snapshot) {
      if (snapshot.run.runId !== slow.run.runId || !fail) return;
      fail = false;
      entered.resolve();
      await latch.promise;
      throw new Error("Transient storage failure");
    },
  });
  const failed = assert.rejects(history.persist(slow), /Transient storage failure/);
  await entered.promise;
  const retry = history.persist(slow);
  try {
    const other = history.persist(fast).then(() => history.graph(fast.run.runId));
    const signal = new AbortController();
    let page;
    try {
      page = await Promise.race([other, delay(2500, undefined, { signal: signal.signal })]);
    } finally {
      signal.abort();
    }
    assert.ok(page, "A slow run held up an unrelated run");
    assert.equal(page.transitions[0].seq, 1);
    page.transitions[0].evidence.push({ kind: "gate_result", gatePassed: false });
    page.transitions[0].to = "modified";
    const readAgain = await history.graph(fast.run.runId);
    assert.notDeepEqual(readAgain.transitions[0].evidence, page.transitions[0].evidence);
    assert.notEqual(readAgain.transitions[0].to, "modified");
  } finally {
    latch.resolve();
    await Promise.all([failed, retry]);
  }
  const afterRetry = await history.graph(slow.run.runId);
  assert.equal(afterRetry.transitions[0].seq, 1);
  assert.equal(afterRetry.transitions.length, afterRetry.nextSeq);
});

test("log summaries preserve gaps, missing tails and truncated chunks without double counting", () => {
  const job = {};
  const emit = seq => captureDispatchLog(job, { seq, stream: "stdout", ts: 1234, chunk: "ok" });
  assert.ok(emit(2));
  assert.ok(emit(5));
  assert.equal(emit(5), false);
  assert.equal(emit(3), false);
  assert.equal(job.harness.log.missingChunks, 3);
  for (let i = 0; i < 2; i++) finalizeDispatchLog(job, { lastLogSeq: 8, truncatedLogChunks: 1 });
  assert.equal(job.harness.log.stdoutChunks, 2);
  assert.equal(job.harness.log.truncatedChunks, 1);
  assert.equal(job.harness.log.missingChunks, 6);
  const offline = {};
  finalizeDispatchLog(offline, { lastLogSeq: 19 });
  assert.equal(offline.harness.log.missingChunks, 19);
  assert.equal(offline.harness.log.stdoutChunks, 0);
});

test("a 5,000-frame stream updates live evidence without a database write per frame", async (t) => {
  const { api, pair, orchestration } = await fixtureGateway(t);
  const repo = "/tmp/harness-log-test";
  const ws = await connectNode(await pair(undefined, "log-station"), false, [repo]);
  t.after(() => ws.terminate());
  respond(ws);
  const { run, tasks } = await api("orchestration/runs", "POST", {
    title: "Log probe", repository: repo, tasks: [{ title: "Check", preferredDialect: "codex" }],
  });
  const route = "orchestration/runs/" + run.runId;
  const { dispatch: d } = await api(route + "/dispatches", "POST", {
    taskId: tasks[0].taskId, nodeId: "log-station", gateCommand: "true",
  });
  const store = SqliteOrchestrationStore.prototype;
  const updates = t.mock.method(store, "upsertDispatch");
  const snapshots = t.mock.method(store, "saveRunSnapshot");
  const start = performance.now();
  for (let seq = 1; seq <= 5000; seq++) {
    const error = seq % 9 === 0;
    await orchestration.handleNodeEvent(d.nodeId, {
      type: "event", event: "dispatch.log",
      data: { nodeId: d.nodeId, runId: d.runId, taskId: d.taskId, dispatchId: d.dispatchId,
        seq, ts: Date.now(), stream: error ? "stderr" : "stdout",
        chunk: error ? "error TS2345: qa-private-output\n" : "ok " + seq + "\n" },
    });
  }
  const writes = updates.mock.callCount() + snapshots.mock.callCount();
  t.diagnostic(`5,000 logs in ${Math.round(performance.now() - start)} ms, ${writes} dispatch/snapshot writes`);
  assert.ok(writes < 50, "Log volume must not translate to proportional snapshot writes");
  const report = await api(route + "/analysis");
  const summary = report.tasks[0].dispatches[0].logSummary;
  assert.equal(summary.stderrChunks, 555);
  assert.equal(summary.stdoutChunks, 4445);
  assert.equal(summary.lastSeq, 5000);
  assert.equal(summary.signals.find(s => s.code === "typecheck_error")?.count, 555);
  assert.ok(summary.signals.length < 10);
  assert.deepEqual(report.rootCauses, [], "A log signal by itself is inconclusive");
  assert.doesNotMatch(JSON.stringify(report), /qa-private-output/);
});

test("two resident clients, concurrent slots and a persisted run diagnosis", {
  skip: process.platform === "win32" && "POSIX CLI fixtures",
  timeout: 90_000,
}, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aifc-harness-qa-")));
  const repo = join(dir, "demo");
  const children = [];
  let pgData;
  let pgStarted = false;
  let databaseUrl;
  t.after(async () => {
    for (const p of children.reverse()) await stop(p);
    if (pgStarted) execFileSync("pg_ctl", ["-D", pgData, "-m", "fast", "-w", "stop"]);
    if (pgData) rmSync(pgData, { recursive: true, force: true, maxRetries: 3 });
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const gateway = isolatedGateway(dir);
  if (process.env.AIFC_TEST_PG === "1") {
    // A private Unix socket keeps this independent of local user databases and port 5432.
    pgData = mkdtempSync("/tmp/aifc-pg-");
    execFileSync("initdb", [
      "-D", pgData, "-U", "qa", "-E", "UTF8", "--no-locale", "--auth-local=trust", "--auth-host=reject",
    ]);
    execFileSync("pg_ctl", [
      "-D", pgData, "-l", join(pgData, "server.log"), "-o", "-c listen_addresses='' -k " + pgData,
      "-w", "start",
    ]);
    pgStarted = true;
    databaseUrl = "postgresql://qa@localhost/postgres?host=" + encodeURIComponent(pgData);
  }
  const selectedPort = await port();
  const base = "http://127.0.0.1:" + selectedPort;
  // The relay can drop just our bridge connections without restarting the gateway.
  const clients = new Set();
  let suspended = false;
  const relay = createServer(client => {
    if (suspended) return client.destroy();
    clients.add(client);
    const upstream = connect(selectedPort, "127.0.0.1");
    client.on("close", () => { clients.delete(client); upstream.destroy(); });
    upstream.on("close", () => client.destroy());
    client.on("error", () => client.destroy());
    upstream.on("error", () => upstream.destroy());
    upstream.pipe(client).pipe(upstream);
  }).listen(0, "127.0.0.1");
  await once(relay, "listening");
  const bridgeBase = "http://127.0.0.1:" + relay.address().port;
  t.after(() => {
    clients.forEach(c => c.destroy());
    relay.close();
  });
  const secret = randomUUID();
  const token = signJwtHs256({}, secret).token;
  const otherTenant = signJwtHs256({ tenantId: randomUUID() }, secret).token;
  const contributor = signJwtHs256({ role: "node_contributor" }, secret).token;
  const env = { HOME: dir, PATH: "/usr/bin:/bin", TMPDIR: dir, LANG: "C" };
  async function analyze(kind, runId, ...args) {
    const { stdout, stderr } = await exec(process.execPath, [
      cli, "analyze", kind, runId, "--server", base, ...args,
    ], { cwd: dir, env: { ...env, AIFC_AUTH_TOKEN: token }, timeout: 8000 });
    assert.ok(!(stdout + stderr).includes(token));
    assert.doesNotMatch(stdout + stderr, /qa-private-output|test -f result|exit 17|qa-private-verdict/);
    return stdout;
  }
  async function checkExport(name, runId) {
    const html = await analyze("run", runId, "--html");
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.includes(runId));
    assert.doesNotMatch(html, /<(link|script|iframe|object)\b/i);
    assert.doesNotMatch(html, /检测到循环依赖/);
    if (process.env.AIFC_TEST_REPORT_DIR) {
      writeFileSync(join(process.env.AIFC_TEST_REPORT_DIR, name + ".html"), html, {
        flag: "wx", mode: 0o600,
      });
    }
  }
  const boot = (file, args, extra) => {
    const child = spawn(process.execPath, [file, ...args], {
      env: { ...env, ...extra }, cwd: dir, stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", (text) => { tail = (tail + text).slice(-2048); });
    child.on("exit", code => {
      if (code) t.diagnostic("Child exited with " + code + " " + tail);
    });
    return child;
  };
  const api = async (path, body, status = 200, jwt = token) => {
    const response = await fetch(base + "/api/" + path, {
      method: body ? "POST" : "GET",
      headers: jwt ? { Authorization: "Bearer " + jwt } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const data = await response.json();
    assert.equal(response.status, status, path + " " + (data.error?.code ?? data.error ?? ""));
    return data;
  };
  const startGateway = async () => {
    const child = boot(gateway, [], {
      DATABASE_URL: databaseUrl, NODE_ENV: "production", PORT: String(selectedPort), AIFC_SEED_SHOWCASE: "false",
      AIFC_AUTH_MODE: "enforce", AIFC_JWT_SECRET: secret, AIFC_PUBLIC_GATEWAY_URL: bridgeBase,
    });
    await eventually(
      () => fetch(base + "/healthz", { signal: AbortSignal.timeout(800) }).catch(() => null),
      result => result?.ok, "Gateway did not start",
    );
    return child;
  };
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { env, cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "Test fixture\n");
  git("add", "README.md");
  git("-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "base");
  const firstGateway = await startGateway();
  const commands = {
    "claude-code": "claude", codex: "codex", gemini: "gemini", antigravity: "agy",
    openclaw: "openclaw", aider: "aider", "deepseek-harness": "dsh",
  };
  async function startNode(id, driver, slots) {
    const home = join(dir, id);
    mkdirSync(home);
    const dialects = Array.isArray(driver) ? driver : [driver];
    // Keep the model step local. A second attempt can fix the first failed gate.
    const fixture = [
      "#!/bin/sh",
      "set -eu",
      'if [ "$1" = "--version" ]; then echo "Fixture 1"; exit 0; fi',
      'test "$AIFC_AGENT_DIALECT" = "__DIALECT__"',
      'echo "qa-private-output" >&2',
      'case "$AIFC_PROMPT" in *"AUTO-QA REWORK"*) echo fixed > result ;; esac',
      'case "$AIFC_PROMPT" in *"Title: dependent"*)',
      '  case "$AIFC_PROMPT" in *"[Upstream receipts]"*"commitSha"*) touch upstream ;; esac ;;',
      "esac",
      // A successful handoff must identify committed output, not a dirty working directory.
      "for file in result upstream; do",
      '  if [ -f "$file" ]; then',
      '    git add -- "$file"',
      '    git -c user.name=QA -c user.email=qa@example.invalid commit --no-gpg-sign -qm "$file"',
      "  fi",
      "done",
      "sleep 1",
      "",
    ].join("\n");
    for (const dialect of dialects) {
      writeFileSync(join(home, commands[dialect]), fixture.replace("__DIALECT__", dialect), { mode: 0o700 });
    }
    const extra = { PATH: home + ":" + env.PATH, AIFC_NODE_HOME: home };
    const { code } = await api("nodes/pairing-codes", { label: id });
    await exec(process.execPath, [
      cli, "join", "--server", base, "--node-id", id, "--code", code,
    ], { cwd: dir, env: { ...env, ...extra }, timeout: 12_000 });
    const p = boot(cli, [
      "start", "--repo", repo, "--max-slots", String(slots), "--idle-threshold-sec", "0", "--no-preempt",
    ], extra);
    await eventually(
      () => api("nodes"), data => data.nodes.some(n =>
        n.nodeId === id && n.connected && n.maxSlots === slots &&
        dialects.every(dialect => n.capabilities.dialects.includes(dialect))),
      "Node did not register with expected capacity and dialect: " + id,
    );
    return p;
  }
  const nodeA = await startNode("station-a", "codex", 2);
  const nodeB = await startNode("station-b", "gemini", 1);
  const runs = "orchestration/runs";
  const input = { repository: repo, baseBranch: "main", maxReworkAttempts: 0 };
  const task = (key, gateCommand = "true", preferredDialect = "codex", dependsOnKeys = []) => ({
    key, title: key, preferredDialect, dependsOnKeys, spec: { gateCommand },
  });
  for (const tasks of [
    [task("dup"), task("dup")],
    [task("unknown", "true", "codex", ["missing"])],
    [task("a", "true", "codex", ["b"]), task("b", "true", "codex", ["a"])],
  ]) {
    const invalid = await api(runs, { ...input, title: "Invalid graph", tasks }, 400);
    assert.equal(invalid.error.code, "INVALID_DEPENDENCY_GRAPH");
  }
  assert.equal((await api(runs)).runs.length, 0, "A rejected graph must not leave a partial run");
  const created = await api(runs, {
    ...input, title: "Concurrent execution", autoSchedule: true, priority: "normal",
    tasks: [
      { ...task("fix", "test -f result"), maxReworkAttempts: 1 },
      task("parallel"),
      task("other-host", "true", "gemini"),
      task("dependent", "test -f upstream", "gemini", ["fix"]),
    ],
  });
  const run = runs + "/" + created.run.runId;
  const firstAttempts = created.dispatches;
  assert.equal(firstAttempts.length, 3);
  assert.equal(new Set(firstAttempts.map(d => d.worktreeLease.worktreePath)).size, 3);
  assert.deepEqual(firstAttempts.map(d => d.nodeId).sort(), ["station-a", "station-a", "station-b"]);
  const live = await api(run + "/analysis");
  assert.equal(live.runStatus, "active");
  assert.equal(live.rootCauses.length, 0, "stderr alone must not count as a failure");
  await api(run + "/analysis", undefined, 401, null);
  await api(run + "/analysis", undefined, 404, otherTenant);
  await api(run + "/state-graph", undefined, 404, otherTenant);
  await api(run + "/analysis", undefined, 403, contributor);
  await api(run + "/state-graph", undefined, 403, contributor);
  await api(run + "/state-graph?limit=0", undefined, 400);
  for (const query of ["limit=501", "after=-1", "after=0.1", "limit=2x", "after=9007199254740992",
    "limit=1&limit=1", "after=0&after=1", "after=", "limit=%202"]) {
    const error = await api(run + "/state-graph?" + query, undefined, 400);
    assert.equal(error.code, "INVALID_QUERY");
  }
  const finished = await eventually(
    () => api(run), r => r.run.status === "completed", "Rework failed to unblock the dependent task",
  );
  assert.equal(finished.dispatches.length, 5);
  assert.equal(finished.tasks[0].reworkCount, 1);
  const fixed = finished.dispatches.filter(d => d.taskId === created.tasks[0].taskId);
  assert.equal(fixed.length, 2);
  assert.ok(fixed[1].worktreeLease.fenceToken > fixed[0].worktreeLease.fenceToken);
  const report = await api(run + "/analysis");
  assert.equal(report.runStatus, "completed");
  assert.equal(report.summary.totalDispatches, 5);
  assert.equal(report.summary.activeRootCauses, 0);
  assert.equal(report.summary.recoveredRootCauses, 1);
  const resolved = report.rootCauses[0];
  assert.equal(resolved.status, "recovered");
  assert.equal(resolved.category, "gate_failed");
  assert.equal(resolved.dispatchId, fixed[0].dispatchId);
  assert.equal(resolved.recoveredByDispatchId, fixed[1].dispatchId);
  assert.ok(report.edges.some(e => e.kind === "retry" && e.fromId === fixed[0].dispatchId &&
    e.toId === fixed[1].dispatchId));
  assert.ok(report.edges.some(e => e.kind === "depends_on" && e.fromId === created.tasks[3].taskId &&
    e.toId === created.tasks[0].taskId));
  assert.ok(report.tasks.every(t => t.dispatches.every(d => d.logSummary.stderrChunks > 0)));
  assert.doesNotMatch(JSON.stringify(report), /qa-private-output|test -f result/);
  const transitions = [];
  let cursor = 0;
  for (;;) {
    const page = await api(run + "/state-graph?after=" + cursor + "&limit=3");
    assert.ok(page.transitions.length <= 3);
    for (const edge of page.transitions) assert.equal(edge.seq, ++cursor);
    transitions.push(...page.transitions);
    assert.equal(page.nextSeq, cursor);
    if (!page.hasMore) break;
    assert.ok(page.transitions.length > 0 && cursor < 1000);
  }
  assert.ok(transitions.length > 5);
  assert.equal(transitions.length, report.summary.lastTransitionSeq);
  assert.ok(transitions.some(e => e.causedBySeq), "At least one transition must have an explicit cause");
  for (const e of transitions) {
    if (e.causedBySeq !== undefined) assert.ok(e.causedBySeq >= 1 && e.causedBySeq < e.seq);
  }
  const upstream = transitions.find(e => e.type === "task" &&
    e.taskId === created.tasks[0].taskId && e.to === "settled");
  const unblocked = transitions.find(e => e.type === "task" &&
    e.taskId === created.tasks[3].taskId && e.to === "ready");
  assert.ok(upstream && unblocked);
  assert.equal(unblocked.causedBySeq, upstream.seq);
  assert.equal(resolved.recoveredAtSeq, upstream.seq);
  assert.doesNotMatch(JSON.stringify(transitions), /qa-private-output|test -f result/);

  // A heartbeat reporting one running worker cannot erase a reservation for the second.
  const queued = await api(runs, {
    ...input, title: "Backlog", autoSchedule: true, priority: "normal",
    tasks: Array.from({ length: 6 }, (_, i) => task("queued-" + i)),
  });
  const backlog = await eventually(() => api(runs + "/" + queued.run.runId), r => {
    assert.ok(r.dispatches.filter(d => d.status === "working").length <= 2);
    assert.equal(r.needsYou.length, 0, "Backpressure must not be reported as a worker exit");
    return r.run.status === "completed";
  }, "The scheduler did not drain its backlog");
  assert.equal(backlog.dispatches.length, 6);
  assert.equal(new Set(backlog.dispatches.map(d => d.taskId)).size, 6);

  const interrupted = await api(runs, {
    ...input, title: "Transport interruption", tasks: [task("survivor")],
  });
  const survivor = runs + "/" + interrupted.run.runId;
  const attempts = await Promise.all(Array.from({ length: 5 }, async () => {
    const response = await fetch(base + "/api/" + survivor + "/dispatches", {
      method: "POST", headers: { Authorization: "Bearer " + token },
      body: JSON.stringify({
        taskId: interrupted.tasks[0].taskId, nodeId: "station-a", command: "sleep 4",
      }),
    });
    return { status: response.status, data: await response.json() };
  }));
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 409, 409, 409, 409]);
  const sent = attempts.find(a => a.status === 200).data;
  for (const { status, data } of attempts) {
    if (status === 409) assert.equal(data.error?.code ?? data.code, "TASK_LEASE_CONFLICT");
  }
  assert.equal(clients.size, 2);
  clients.forEach(c => c.destroy());
  await eventually(() => api("nodes"), data =>
    clients.size === 2 && data.nodes.some(n => n.nodeId === "station-a" && n.connected && n.activeSlots === 1),
    "The gateway must restore a running slot before scheduling on reconnect",
  );
  const resumed = await eventually(() => api(survivor), r => r.run.status === "completed",
    "The original process did not finish after the WS interruption");
  assert.deepEqual(resumed.dispatches.map(d => d.dispatchId), [sent.dispatch.dispatchId]);
  assert.equal(resumed.needsYou.length, 0, "A brief disconnect must not create a lost-worker escalation");

  // Finish the model step entirely offline. The original process must retransmit one receipt.
  const offline = await api(runs, {
    ...input, title: "Completes while offline", autoSchedule: true, priority: "normal",
    tasks: [task("offline-finish")],
  });
  assert.equal(offline.dispatches.length, 1);
  suspended = true;
  clients.forEach(c => c.destroy());
  await delay(1800);
  suspended = false;
  const reconciled = await eventually(() => api(runs + "/" + offline.run.runId),
    r => r.run.status === "completed", "The client failed to replay its offline receipt");
  assert.deepEqual(reconciled.dispatches.map(d => d.dispatchId), [offline.dispatches[0].dispatchId]);
  assert.equal(reconciled.needsYou.length, 0);
  assert.equal(reconciled.mailbox.filter(m => m.type === "worker_done").length, 1);
  await eventually(() => api("nodes"), r => r.nodes.filter(n => n.connected).length === 2,
    "Both nodes must reconnect after the relay is restored");

  const failed = await api(runs, {
    ...input, title: "Failure isolation", autoSchedule: true, priority: "normal",
    tasks: [
      task("producer", "exit 17"), task("blocked", "true", "codex", ["producer"]),
      task("indirect", "true", "codex", ["blocked"]), task("independent", "true", "gemini"),
    ],
  });
  const failure = runs + "/" + failed.run.runId;
  await eventually(
    () => api(failure), r => r.run.status === "needs_you" && r.tasks[3].status === "settled",
    "An independent branch must remain available",
  );
  const problem = await api(failure + "/analysis");
  assert.doesNotMatch(JSON.stringify(problem), /qa-private-output|exit 17/);
  assert.equal(problem.rootCauses.length, 1);
  const cause = problem.rootCauses[0];
  assert.equal(cause.category, "gate_failed");
  assert.equal(cause.status, "active");
  assert.deepEqual(cause.directTaskIds, [failed.tasks[0].taskId]);
  assert.deepEqual(cause.transitiveTaskIds.toSorted(), failed.tasks.slice(1, 3).map(t => t.taskId).sort());
  assert.ok(cause.evidence.some(e => e.exitCode === 17));
  assert.ok(cause.evidence.some(e => e.transitionSeq > 0));
  assert.ok(problem.rootCauses.every(c => c.evidence.length > 0));
  const { project } = await api("projects", {
    name: "Review", slug: "demo", repoUrl: pathToFileURL(repo).href, requireQaReview: true,
  });
  const review = await api(runs, {
    ...input, projectId: project.projectId, title: "Manual QA", autoSchedule: true, priority: "normal",
    tasks: [task("review-me")],
  });
  const reviewRun = runs + "/" + review.run.runId;
  const pending = await eventually(() => api(reviewRun),
    r => r.tasks[0].reviewStatus === "pending_review" && r.mailbox.some(m => m.type === "review_request"),
    "A passing gate must produce a review request before publishing",
  );
  const verdictRoute = "orchestration/tasks/" + pending.tasks[0].taskId + "/review-verdict";
  const verdict = { verdict: "approved", summary: "qa-private-verdict" };
  const conflict = await api(verdictRoute, { ...verdict, reviewedCommitSha: "0".repeat(40) }, 409);
  assert.equal(conflict.error?.code ?? conflict.code, "REVIEW_COMMIT_MISMATCH");
  assert.equal((await api(reviewRun)).tasks[0].reviewStatus, "pending_review");
  await api(verdictRoute, { ...verdict, reviewedCommitSha: pending.tasks[0].receipt.commitSha });
  assert.equal((await api(reviewRun)).run.status, "completed");

  // A successful gate may leave an uncommitted artifact. Preserve it until acknowledged.
  const dirty = await api(runs, {
    ...input, title: "Pending cleanup", autoSchedule: true, priority: "normal",
    tasks: [task("dirty", "printf keep > pending.txt")],
  });
  const dirtyRun = runs + "/" + dirty.run.runId;
  const untidy = await eventually(() => api(dirtyRun),
    r => r.run.status === "completed", "The gate did not finish");
  const preserved = untidy.dispatches[0];
  const worktree = realpathSync(preserved.worktreeLease.worktreePath);
  assert.ok(worktree.startsWith(dir + "/"));
  assert.equal(readFileSync(join(worktree, "pending.txt"), "utf8"), "keep");
  assert.equal(preserved.worktreeLease.status, "active");
  assert.equal(preserved.worktreeLease.cleanedAt, undefined);
  const projection = await api(dirtyRun + "/analysis");
  assert.equal(projection.tasks[0].dispatches[0].leaseStatus, "active");
  assert.equal(projection.tasks[0].dispatches[0].failureReason, "worktree_error");
  const pendingCleanup = await analyze("run", dirty.run.runId);
  assert.ok(pendingCleanup.includes(preserved.dispatchId));
  assert.match(pendingCleanup, /清理/);
  const cleanup = "orchestration/dispatches/" + preserved.dispatchId + "/cleanup";
  assert.equal((await api(cleanup, { force: false })).cleaned, false);
  // Move only our own fixture file out of this worktree, then acknowledge cleanup.
  renameSync(join(worktree, "pending.txt"), join(dir, "saved.txt"));
  const cleaned = await api(cleanup, { force: false });
  assert.equal(cleaned.cleaned, true);
  assert.equal(cleaned.dispatch.worktreeLease.status, "cleaned_unmerged");
  assert.equal(readFileSync(join(dir, "saved.txt"), "utf8"), "keep");
  const released = (await api(dirtyRun + "/analysis")).tasks[0].dispatches[0];
  assert.equal(released.leaseStatus, "cleaned_unmerged");
  assert.equal(released.failureReason, undefined);

  await stop(nodeA);
  await stop(nodeB);
  // Saturate all slots with two waves of work on a single host.
  const dense = await startNode("station-dense", AGENT_DIALECT_IDS, MAX_NODE_SLOTS);
  const jobs = Array.from({ length: 2 * MAX_NODE_SLOTS }, (_, i) =>
    task("job-" + i, "sleep 1", AGENT_DIALECT_IDS[i % AGENT_DIALECT_IDS.length]));
  const batch = await api(runs, {
    ...input, title: "Throughput", autoSchedule: true, priority: "normal", tasks: jobs,
  });
  let peak = 0;
  const done = await eventually(async () => {
    const r = await api(runs + "/" + batch.run.runId);
    const working = r.dispatches.filter(d => d.status === "working");
    peak = Math.max(peak, working.length);
    assert.ok(working.length <= MAX_NODE_SLOTS);
    assert.equal(r.needsYou.length, 0);
    return r;
  }, result => result.run.status === "completed", "Not all tasks finished under load", 30_000);
  assert.equal(peak, MAX_NODE_SLOTS);
  assert.equal(done.dispatches.length, jobs.length);
  assert.ok(done.dispatches.every(d => d.nodeId === "station-dense"));
  assert.deepEqual(new Set(done.dispatches.map(d => d.agentDialect)), new Set(AGENT_DIALECT_IDS));
  assert.equal(done.tasks.filter(t => t.status === "settled").length, jobs.length);
  assert.equal(new Set(done.dispatches.map(d => d.worktreeLease.worktreePath)).size, jobs.length);
  t.diagnostic(`${jobs.length} tasks on one node, ${peak} simultaneous workers, all worktrees isolated`);
  await stop(dense);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  assert.equal(git("status", "--porcelain"), "");
  await stop(firstGateway);
  await startGateway();
  const denseReplay = await api(runs + "/" + batch.run.runId + "/analysis");
  assert.deepEqual(new Set(denseReplay.tasks.map(t => t.executor.dialect)), new Set(AGENT_DIALECT_IDS));
  assert.equal(denseReplay.rootCauses.length, 0);
  const reviewReplay = await api(reviewRun);
  assert.equal(reviewReplay.run.status, "completed");
  assert.equal(reviewReplay.mailbox.filter(m => m.type === "review_verdict").length, 1);
  assert.doesNotMatch(JSON.stringify(await api(reviewRun + "/analysis")), /qa-private-verdict/);
  const replay = await api(run + "/analysis");
  assert.deepEqual(replay.rootCauses, report.rootCauses);
  assert.deepEqual(replay.summary, report.summary);
  assert.deepEqual(replay.tasks, report.tasks);
  assert.deepEqual((await api(run + "/state-graph?limit=500")).transitions, transitions);
  assert.deepEqual((await api(failure + "/analysis")).rootCauses, problem.rootCauses);
  assert.deepEqual(JSON.parse(await analyze("run", failed.run.runId, "--json")).rootCauses, problem.rootCauses);
  const page = JSON.parse(await analyze("graph", created.run.runId, "--after", "1", "--limit", "2", "--json"));
  assert.deepEqual(page.transitions, transitions.slice(1, 3));
  await checkExport("recovered", created.run.runId);
  await checkExport("blocked", failed.run.runId);
});
