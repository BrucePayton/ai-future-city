import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  createDefaultSandboxPolicy,
  isLocalCcSwitchDiscovery,
  isProviderHealthSnapshot,
  type DispatchProviderRoute,
  type NodeEventFrame,
  type NodeSummary,
  type ProviderHealthSnapshot,
} from "@aifc/protocol";
import { capabilities, startBridge } from "../bridge-client.js";
import {
  detectLocalCcSwitch,
  probeLocalProxyReachable,
} from "../cc-switch-detector.js";
import {
  buildDialectProxyEnv,
  ProviderHealthTracker,
  startProviderFailoverProxy,
} from "../provider-proxy.js";

function tempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aifc-r4-node-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

async function startHttpMock(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; port: number }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      res.end(String(err));
    });
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

function createMockCcSwitchDb(
  dbPath: string,
  proxyPort: number,
  secretMarker: string,
): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      app_type TEXT NOT NULL,
      name TEXT NOT NULL,
      settings_config TEXT NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 0,
      in_failover_queue INTEGER NOT NULL DEFAULT 0,
      cost_multiplier REAL DEFAULT 1.0
    );
    CREATE TABLE proxy_config (
      app_type TEXT PRIMARY KEY,
      proxy_enabled INTEGER NOT NULL DEFAULT 1,
      listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
      listen_port INTEGER NOT NULL DEFAULT 15721
    );
  `);

  const insertProvider = db.prepare(
    "INSERT INTO providers (id, app_type, name, settings_config, is_current, in_failover_queue, cost_multiplier) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );

  insertProvider.run(
    "cc-claude-1",
    "claude",
    "Anthropic Official",
    JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: `sk-ant-${secretMarker}-claude-1` },
    }),
    1,
    1,
    1.0,
  );
  insertProvider.run(
    "cc-claude-2",
    "claude",
    "OpenRouter Claude Backup",
    JSON.stringify({
      env: { ANTHROPIC_API_KEY: `sk-or-${secretMarker}-claude-2` },
    }),
    0,
    1,
    1.25,
  );
  insertProvider.run(
    "cc-codex-1",
    "codex",
    "OpenAI Enterprise",
    JSON.stringify({
      apiKey: `sk-proj-${secretMarker}-codex-1`,
    }),
    1,
    1,
    0.75,
  );
  insertProvider.run(
    "cc-gemini-1",
    "gemini",
    "Vertex Gemini Relay",
    JSON.stringify({
      apiKey: `AIzaSy-${secretMarker}-gemini-1`,
    }),
    1,
    0,
    0.8,
  );

  db.prepare(
    "INSERT INTO proxy_config (app_type, proxy_enabled, listen_address, listen_port) VALUES (?, ?, ?, ?)",
  ).run("claude", 1, "127.0.0.1", proxyPort);

  db.close();
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

test("detectLocalCcSwitch is strictly read-only, preserves mtime, never leaks settings_config, and degrades gracefully", async (t) => {
  const dir = tempDir(t);
  const missingPath = join(dir, "missing-cc-switch.db");

  // 1. Missing DB degrades gracefully and never creates a file
  const missingResult = await detectLocalCcSwitch({ dbPath: missingPath });
  assert.deepEqual(missingResult, {
    detected: false,
    dbReadable: false,
    proxyReachable: false,
    activeByAppType: {},
  });
  assert.equal(existsSync(missingPath), false);

  // 2. Corrupted / unreadable file degrades gracefully
  const corruptedPath = join(dir, "corrupted.db");
  writeFileSync(corruptedPath, "not a sqlite database");
  const corruptedResult = await detectLocalCcSwitch({ dbPath: corruptedPath });
  assert.deepEqual(corruptedResult, {
    detected: false,
    dbReadable: false,
    proxyReachable: false,
    activeByAppType: {},
  });

  // 3. Valid mock cc-switch.db with sensitive secrets in settings_config
  const mockProxy = await startHttpMock(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
  });

  const dbPath = join(dir, "cc-switch.db");
  const secretMarker = "TOP-SECRET-KEY-DO-NOT-READ-987654";
  createMockCcSwitchDb(dbPath, mockProxy.port, secretMarker);

  // Pin deterministic historical mtime to prove zero write/touch side-effects
  const historicalDate = new Date("2025-03-15T12:30:00.000Z");
  utimesSync(dbPath, historicalDate, historicalDate);
  const beforeStat = statSync(dbPath);

  const prevEnvDbPath = process.env.AIFC_CC_SWITCH_DB_PATH;
  process.env.AIFC_CC_SWITCH_DB_PATH = dbPath;
  t.after(() => {
    if (prevEnvDbPath === undefined) {
      delete process.env.AIFC_CC_SWITCH_DB_PATH;
    } else {
      process.env.AIFC_CC_SWITCH_DB_PATH = prevEnvDbPath;
    }
  });

  const discovery = await detectLocalCcSwitch();
  const afterStat = statSync(dbPath);

  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "DB mtime must remain untouched");
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-journal`), false);

  assert.ok(isLocalCcSwitchDiscovery(discovery));
  assert.equal(discovery.detected, true);
  assert.equal(discovery.dbReadable, true);
  assert.equal(discovery.proxyReachable, true);
  assert.equal(discovery.proxyUrl, mockProxy.url);
  assert.deepEqual(discovery.activeByAppType, {
    claude: {
      providerName: "Anthropic Official",
      failoverCount: 2,
      costMultiplier: 1.0,
    },
    codex: {
      providerName: "OpenAI Enterprise",
      failoverCount: 1,
      costMultiplier: 0.75,
    },
    gemini: {
      providerName: "Vertex Gemini Relay",
      failoverCount: 0,
      costMultiplier: 0.8,
    },
  });

  const serialized = JSON.stringify(discovery);
  assert.doesNotMatch(serialized, new RegExp(secretMarker));
  assert.doesNotMatch(serialized, /settings_config|sk-ant-|sk-or-|sk-proj-|AIzaSy/);

  // Verify source of cc-switch-detector never queries settings_config
  const detectorSource = readFileSync(
    fileURLToPath(new URL("../cc-switch-detector.js", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(detectorSource, /settings_config/);

  // Verify `aifc-node doctor` outputs CC-Switch discovery & supported dialects without leaking secrets
  const { stdout: doctorStdout } = await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL("../cli.js", import.meta.url)), "doctor"],
    {
      env: {
        ...process.env,
        AIFC_NODE_HOME: join(dir, "node-home"),
        AIFC_CC_SWITCH_DB_PATH: dbPath,
      },
    },
  );
  assert.doesNotMatch(doctorStdout, new RegExp(secretMarker));
  const doctorReport = JSON.parse(doctorStdout);
  assert.equal(doctorReport.ccSwitch.detected, true);
  assert.equal(doctorReport.ccSwitch.proxyReachable, true);
  assert.equal(doctorReport.providerSummary.ccSwitchProxyUrl, mockProxy.url);
  assert.ok(doctorReport.supportedProviderAppTypes.includes("claude"));
  assert.ok(doctorReport.supportedProviderAppTypes.includes("codex"));
  assert.ok(doctorReport.supportedProviderAppTypes.includes("gemini"));
});

test("ProviderFailoverProxy handles scopedProxyToken auth, 429/503/first-byte-timeout failover, circuit breaker closed -> open -> half_open -> closed, and budget_exceeded", async (t) => {
  let nowMs = 1_750_000_000_000;
  const tracker = new ProviderHealthTracker({ now: () => nowMs });

  let p1Mode: "429" | "503" | "timeout_headers" | "timeout_body" | "200" = "429";
  let p1Hits = 0;
  let p2Hits = 0;
  const seenAuthOnP1: string[] = [];
  const seenAuthOnP2: string[] = [];

  process.env.AIFC_TEST_P1_KEY = "real-upstream-key-p1";
  process.env.AIFC_TEST_P2_KEY = "real-upstream-key-p2";
  t.after(() => {
    delete process.env.AIFC_TEST_P1_KEY;
    delete process.env.AIFC_TEST_P2_KEY;
  });

  const upstream1 = await startHttpMock(t, async (req, res) => {
    p1Hits += 1;
    seenAuthOnP1.push(String(req.headers.authorization ?? ""));
    if (p1Mode === "429") {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "rate_limited" }));
      return;
    }
    if (p1Mode === "503") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "service_unavailable" }));
      return;
    }
    if (p1Mode === "timeout_headers") {
      await new Promise((r) => setTimeout(r, 450));
      if (!res.destroyed) {
        res.writeHead(200);
        res.end("late");
      }
      return;
    }
    if (p1Mode === "timeout_body") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      await new Promise((r) => setTimeout(r, 450));
      if (!res.destroyed) {
        res.end("data: late\n\n");
      }
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "resp-p1",
        provider: "p1",
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }),
    );
  });

  const upstream2 = await startHttpMock(t, (req, res) => {
    p2Hits += 1;
    seenAuthOnP2.push(String(req.headers.authorization ?? ""));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "resp-p2",
        provider: "p2",
        path: req.url,
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      }),
    );
  });

  const proxy = await startProviderFailoverProxy({
    dialect: "codex",
    appType: "codex",
    scopedProxyToken: "scoped-once-tok-123",
    healthTracker: tracker,
    proxyConfig: {
      maxRetries: 2,
      streamingFirstByteTimeoutSec: 0.15,
      circuitFailureThreshold: 2,
      circuitSuccessThreshold: 2,
      circuitTimeoutSec: 30,
      circuitMinRequests: 10,
      circuitErrorRateThreshold: 0.6,
    },
    upstreams: [
      {
        providerId: "p1",
        name: "Primary Codex",
        baseUrl: `${upstream1.url}/v1`,
        apiKeyEnvRef: "AIFC_TEST_P1_KEY",
        costMultiplier: 1.0,
      },
      {
        providerId: "p2",
        name: "Backup Codex",
        baseUrl: `${upstream2.url}/v1`,
        apiKeyEnvRef: "AIFC_TEST_P2_KEY",
        costMultiplier: 1.0,
      },
    ],
  });
  t.after(() => proxy.close());

  const endpoint = `${proxy.env.OPENAI_BASE_URL}/v1/chat/completions`;

  // 1. Missing or wrong scopedProxyToken must return 401
  const unauthResp = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: "Bearer wrong-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1", messages: [] }),
  });
  assert.equal(unauthResp.status, 401);

  // 2. Request #1: P1 returns 429 (failure #1, circuit stays closed) -> fails over to P2 (200 OK)
  p1Mode = "429";
  const r1 = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${proxy.scopedProxyToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1", messages: [] }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-aifc-provider-id"), "p2");
  const body1 = (await r1.json()) as { provider: string; path: string };
  assert.equal(body1.provider, "p2");
  assert.equal(body1.path, "/v1/chat/completions");
  assert.equal(seenAuthOnP1[0], "Bearer real-upstream-key-p1");
  assert.equal(seenAuthOnP2[0], "Bearer real-upstream-key-p2");

  const snapAfter1 = tracker.getSnapshot("p1")!;
  assert.ok(isProviderHealthSnapshot(snapAfter1));
  assert.equal(snapAfter1.circuitStatus, "closed");
  assert.equal(snapAfter1.consecutiveFailures, 1);

  // 3. Request #2: P1 stalls past streamingFirstByteTimeoutSec -> failure #2 trips circuit closed -> open, fails over to P2
  p1Mode = "timeout_body";
  const r2 = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${proxy.scopedProxyToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1", stream: true }),
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-aifc-provider-id"), "p2");
  assert.equal(p1Hits, 2);
  assert.equal(p2Hits, 2);

  const snapOpen = tracker.getSnapshot("p1")!;
  assert.ok(isProviderHealthSnapshot(snapOpen));
  assert.equal(snapOpen.circuitStatus, "open");
  assert.equal(snapOpen.consecutiveFailures, 2);

  // 4. Request #3 while P1 is open: P1 is completely bypassed (p1Hits stays 2), traffic goes straight to P2
  const r3 = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${proxy.scopedProxyToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1" }),
  });
  assert.equal(r3.status, 200);
  assert.equal(p1Hits, 2, "Open circuit must bypass P1");
  assert.equal(p2Hits, 3);

  // 5. Advance clock past circuitTimeoutSec (30s) -> transitions open -> half_open
  nowMs += 31_000;
  assert.equal(tracker.getSnapshot("p1")?.circuitStatus, "half_open");

  // Failed probe (503) in half_open immediately trips half_open -> open and fails over to P2
  p1Mode = "503";
  const r4 = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${proxy.scopedProxyToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1" }),
  });
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("x-aifc-provider-id"), "p2");
  assert.equal(p1Hits, 3);
  assert.equal(tracker.getSnapshot("p1")?.circuitStatus, "open");

  // 6. Advance clock past cooldown again -> half_open -> 2 consecutive successes -> closed
  nowMs += 31_000;
  assert.equal(tracker.getSnapshot("p1")?.circuitStatus, "half_open");
  p1Mode = "200";

  const probe1 = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${proxy.scopedProxyToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1" }),
  });
  assert.equal(probe1.status, 200);
  assert.equal(probe1.headers.get("x-aifc-provider-id"), "p1");
  assert.equal(
    tracker.getSnapshot("p1")?.circuitStatus,
    "half_open",
    "Must stay half_open after 1/2 probe successes",
  );

  const probe2 = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${proxy.scopedProxyToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-4.1" }),
  });
  assert.equal(probe2.status, 200);
  assert.equal(probe2.headers.get("x-aifc-provider-id"), "p1");
  const snapRecovered = tracker.getSnapshot("p1")!;
  assert.ok(isProviderHealthSnapshot(snapRecovered));
  assert.equal(snapRecovered.circuitStatus, "closed");
  assert.equal(snapRecovered.consecutiveFailures, 0);
  assert.equal(snapRecovered.errorRate, 0);

  // 7. Daily/Monthly USD budget failover and queue exhaustion -> budget_exceeded
  const budgetTracker = new ProviderHealthTracker({ now: () => nowMs });
  const budgetUpstreamA = await startHttpMock(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "a", usage: { cost_usd: 0.06 } }));
  });
  const budgetUpstreamB = await startHttpMock(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "b", usage: { cost_usd: 0.08 } }));
  });

  const budgetProxy = await startProviderFailoverProxy({
    dialect: "claude-code",
    appType: "claude",
    scopedProxyToken: "budget-tok",
    healthTracker: budgetTracker,
    upstreams: [
      {
        providerId: "b-primary",
        baseUrl: budgetUpstreamA.url,
        limitDailyUsd: 0.05,
        costMultiplier: 1.0,
      },
      {
        providerId: "b-backup",
        baseUrl: budgetUpstreamB.url,
        limitMonthlyUsd: 0.07,
        costMultiplier: 1.0,
      },
    ],
  });
  t.after(() => budgetProxy.close());

  const claudeEndpoint = `${budgetProxy.env.ANTHROPIC_BASE_URL}/v1/messages`;

  // Call 1 uses b-primary and pushes its dailySpendUsd (0.06) >= limitDailyUsd (0.05)
  const b1 = await fetch(claudeEndpoint, {
    method: "POST",
    headers: { "x-api-key": "budget-tok" },
    body: "{}",
  });
  assert.equal(b1.status, 200);
  assert.equal(b1.headers.get("x-aifc-provider-id"), "b-primary");
  assert.equal(budgetTracker.getSnapshot("b-primary")?.budgetExceeded, true);

  // Call 2 automatically fails over to b-backup and pushes its monthlySpendUsd (0.08) >= limitMonthlyUsd (0.07)
  const b2 = await fetch(claudeEndpoint, {
    method: "POST",
    headers: { "x-api-key": "budget-tok" },
    body: "{}",
  });
  assert.equal(b2.status, 200);
  assert.equal(b2.headers.get("x-aifc-provider-id"), "b-backup");
  assert.equal(budgetTracker.getSnapshot("b-backup")?.budgetExceeded, true);

  // Call 3 exhausts the failover queue -> returns budget_exceeded
  const b3 = await fetch(claudeEndpoint, {
    method: "POST",
    headers: { "x-api-key": "budget-tok" },
    body: "{}",
  });
  assert.equal(b3.status, 402);
  const b3Json = (await b3.json()) as { code: string; error: { code: string } };
  assert.equal(b3Json.code, "budget_exceeded");
  assert.equal(b3Json.error.code, "budget_exceeded");
  assert.equal(budgetProxy.terminalFailureReason, "budget_exceeded");

  // 8. Error-rate threshold (circuitMinRequests + circuitErrorRateThreshold) trips closed -> open even without consecutiveFailures reaching circuitFailureThreshold
  const rateTracker = new ProviderHealthTracker({ now: () => nowMs });
  const rateUpstream = {
    providerId: "rate-p1",
    baseUrl: "http://127.0.0.1:9",
  };
  const rateConfig = {
    appType: "codex" as const,
    proxyEnabled: true,
    listenAddress: "127.0.0.1",
    listenPort: 0,
    autoFailoverEnabled: true,
    maxRetries: 1,
    streamingFirstByteTimeoutSec: 1,
    streamingIdleTimeoutSec: 1,
    nonStreamingTimeoutSec: 1,
    circuitFailureThreshold: 99,
    circuitSuccessThreshold: 2,
    circuitTimeoutSec: 60,
    circuitErrorRateThreshold: 0.5,
    circuitMinRequests: 4,
  };
  rateTracker.recordFailure(rateUpstream, "codex", rateConfig, 10, "502");
  rateTracker.recordSuccess(rateUpstream, "codex", rateConfig, 10, 0);
  assert.equal(rateTracker.getSnapshot("rate-p1")?.circuitStatus, "closed");
  rateTracker.recordSuccess(rateUpstream, "codex", rateConfig, 10, 0);
  assert.equal(rateTracker.getSnapshot("rate-p1")?.circuitStatus, "closed");
  // 4th request fails -> 2/4 = 0.5 >= 0.5 with totalRequests (4) >= circuitMinRequests (4)
  const rateSnap = rateTracker.recordFailure(
    rateUpstream,
    "codex",
    rateConfig,
    10,
    "502",
  );
  assert.equal(rateSnap.consecutiveFailures, 1);
  assert.equal(rateSnap.errorRate, 0.5);
  assert.equal(rateSnap.circuitStatus, "open");
});

test("dialect environment mapping covers claude-code, codex/aider/openclaw, and gemini without mutating parent process.env", () => {
  const claudeEnv = buildDialectProxyEnv({
    dialect: "claude-code",
    proxyOrigin: "http://127.0.0.1:41111",
    scopedProxyToken: "tok-c",
    mode: "gateway_profile",
    extraEnv: { ANTHROPIC_SMALL_FAST_MODEL: "claude-3-5-haiku", PATH: "/evil" },
  });
  assert.equal(claudeEnv.ANTHROPIC_BASE_URL, "http://127.0.0.1:41111/anthropic");
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, "tok-c");
  assert.equal(claudeEnv.ANTHROPIC_SMALL_FAST_MODEL, "claude-3-5-haiku");
  assert.equal(claudeEnv.PATH, undefined, "Reserved env keys must not be overridden");

  for (const dialect of ["codex", "aider", "openclaw"]) {
    const openaiEnv = buildDialectProxyEnv({
      dialect,
      proxyOrigin: "http://127.0.0.1:42222",
      scopedProxyToken: "tok-o",
      mode: "gateway_profile",
    });
    assert.equal(openaiEnv.OPENAI_BASE_URL, "http://127.0.0.1:42222/openai");
    assert.equal(openaiEnv.OPENAI_API_KEY, "tok-o");
  }

  const geminiEnv = buildDialectProxyEnv({
    dialect: "gemini",
    proxyOrigin: "http://127.0.0.1:43333",
    scopedProxyToken: "tok-g",
    mode: "gateway_profile",
  });
  assert.equal(geminiEnv.GEMINI_API_BASE, "http://127.0.0.1:43333/gemini");
  assert.equal(geminiEnv.GEMINI_API_KEY, "tok-g");
});

test(
  "end-to-end aifc-node <-> Gateway NodeBridge carries ccSwitch & providerHealth, isolates child proxy env, and closes proxy after dispatch",
  { timeout: 20_000 },
  async (t) => {
    const dir = tempDir(t);
    const repoRoot = join(dir, "repo");
    git(dir, "init", "-b", "main", repoRoot);
    git(repoRoot, "config", "user.name", "Test");
    git(repoRoot, "config", "user.email", "test@example.invalid");
    git(repoRoot, "config", "commit.gpgsign", "false");
    writeFileSync(join(repoRoot, "README.md"), "init\n");
    git(repoRoot, "add", "README.md");
    git(repoRoot, "commit", "--no-gpg-sign", "-m", "initial");

    // Local mock CC-Switch proxy + mock cc-switch.db
    let ccProxyHits = 0;
    const ccProxy = await startHttpMock(t, (_req, res) => {
      ccProxyHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, via: "cc-switch-local" }));
    });
    const ccDbPath = join(dir, "cc-switch.db");
    createMockCcSwitchDb(ccDbPath, ccProxy.port, "E2E-DO-NOT-LEAK");

    // Faulty primary upstream (503) + healthy backup upstream (200)
    process.env.AIFC_E2E_BACKUP_KEY = "e2e-backup-secret-key";
    t.after(() => {
      delete process.env.AIFC_E2E_BACKUP_KEY;
    });

    const primaryUpstream = await startHttpMock(t, (_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "primary_down" }));
    });
    let backupAuthSeen = "";
    const backupUpstream = await startHttpMock(t, (req, res) => {
      backupAuthSeen = String(req.headers.authorization ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          via: "backup-upstream",
          usage: { total_tokens: 400 },
        }),
      );
    });

    // Dynamically load Gateway's real NodeBridgeRegistry + attachNodeBridgeWs
    const gatewayBridgeModuleUrl = pathToFileURL(
      fileURLToPath(
        new URL(
          "../../../../backend/gateway/dist/server/node-bridge-ws.js",
          import.meta.url,
        ),
      ),
    ).href;
    const { NodeBridgeRegistry, attachNodeBridgeWs } = (await import(
      gatewayBridgeModuleUrl
    )) as {
      NodeBridgeRegistry: new (opts: {
        validTokens: Set<string>;
        autoStartSweep: boolean;
      }) => {
        getNode(nodeId: string): NodeSummary | undefined;
        onNodeEvent(
          fn: (nodeId: string, frame: NodeEventFrame) => void,
        ): () => void;
        onNodeProviderHealth(
          fn: (
            nodeId: string,
            tenantId: string,
            snapshots: ProviderHealthSnapshot[],
          ) => void,
        ): () => void;
        request(
          nodeId: string,
          method: string,
          params: Record<string, unknown>,
        ): Promise<Record<string, unknown>>;
        closeAll(): void;
      };
      attachNodeBridgeWs: (opts: {
        server: ReturnType<typeof createServer>;
        registry: unknown;
      }) => unknown;
    };

    const registry = new NodeBridgeRegistry({
      validTokens: new Set(["r4-node-secret"]),
      autoStartSweep: false,
    });
    const events: NodeEventFrame[] = [];
    const heartbeatHealthSnapshots: ProviderHealthSnapshot[][] = [];
    registry.onNodeEvent((_nodeId, frame) => {
      events.push(frame);
    });
    registry.onNodeProviderHealth((_nodeId, _tenantId, snapshots) => {
      heartbeatHealthSnapshots.push(snapshots);
    });

    const gwServer = createServer();
    attachNodeBridgeWs({ server: gwServer, registry });
    gwServer.listen(0, "127.0.0.1");
    t.after(() => {
      registry.closeAll();
      gwServer.close();
    });
    await once(gwServer, "listening");
    const gwAddr = gwServer.address();
    assert.ok(gwAddr && typeof gwAddr === "object");

    // Snapshot parent process.env before launching aifc-node bridge & dispatches
    const originalOpenAiBase = process.env.OPENAI_BASE_URL;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const originalAnthropicBase = process.env.ANTHROPIC_BASE_URL;
    const originalGeminiBase = process.env.GEMINI_API_BASE;

    const caps = await capabilities({ dbPath: ccDbPath });
    assert.equal(caps.ccSwitch?.detected, true);
    assert.equal(caps.ccSwitch?.proxyReachable, true);
    assert.ok(caps.supportedProviderAppTypes?.includes("claude"));
    assert.ok(caps.supportedProviderAppTypes?.includes("codex"));

    const nodeId = "r4-e2e-node-01";
    const stopBridge = startBridge(
      {
        server: `ws://127.0.0.1:${gwAddr.port}`,
        nodeId,
        token: "r4-node-secret",
        home: join(dir, "node-home"),
        repos: [repoRoot],
        threshold: 300,
        preempt: false,
        useCcSwitch: true,
        readIdle: () => 600,
      },
      caps,
    );
    t.after(stopBridge);

    // Wait for registration + initial heartbeat with ccSwitch & seeded providerHealth
    await waitFor(
      () =>
        Boolean(registry.getNode(nodeId)?.capabilities.ccSwitch?.detected) &&
        heartbeatHealthSnapshots.length > 0,
    );

    const registeredSummary = registry.getNode(nodeId)!;
    assert.equal(registeredSummary.capabilities.ccSwitch?.proxyUrl, ccProxy.url);
    assert.equal(
      registeredSummary.capabilities.ccSwitch?.activeByAppType.codex?.providerName,
      "OpenAI Enterprise",
    );
    assert.ok((registeredSummary.providerHealth?.length ?? 0) >= 3);

    // Provision worktree via Gateway NodeBridge RPC
    const provisioned = (await registry.request(nodeId, "worktree.provision", {
      repoRoot,
      dispatchId: "disp-gw-profile",
      baseRef: "main",
      branchName: "feat/r4-proxy",
      mode: "new-child",
    })) as { worktreePath: string; branchName: string };

    // Dispatch #1: Mode B (`gateway_profile`) — primary returns 503, child process fails over transparently to backup
    const gatewayRoute: DispatchProviderRoute = {
      mode: "gateway_profile",
      appType: "codex",
      preferredProviderId: "gw-p1",
      failoverProviderIds: ["gw-p1", "gw-p2"],
      upstreams: [
        {
          providerId: "gw-p1",
          name: "Faulty Primary",
          baseUrl: primaryUpstream.url,
        },
        {
          providerId: "gw-p2",
          name: "Healthy Backup",
          baseUrl: backupUpstream.url,
          apiKeyEnvRef: "AIFC_E2E_BACKUP_KEY",
        },
      ],
      proxyConfig: {
        appType: "codex",
        proxyEnabled: true,
        listenAddress: "127.0.0.1",
        listenPort: 0,
        autoFailoverEnabled: true,
        maxRetries: 2,
        streamingFirstByteTimeoutSec: 5,
        streamingIdleTimeoutSec: 10,
        nonStreamingTimeoutSec: 15,
        circuitFailureThreshold: 1,
        circuitSuccessThreshold: 1,
        circuitTimeoutSec: 60,
        circuitErrorRateThreshold: 0.6,
        circuitMinRequests: 10,
      },
    };

    const childProbeScript = [
      `node -e '`,
      `const fs = require("node:fs");`,
      `async function run() {`,
      `  const base = process.env.OPENAI_BASE_URL;`,
      `  const key = process.env.OPENAI_API_KEY;`,
      `  if (!base || !key) process.exit(21);`,
      `  const sep = String.fromCharCode(47);`,
      `  const resp = await fetch([base, "v1", "chat", "completions"].join(sep), {`,
      `    method: "POST",`,
      `    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },`,
      `    body: JSON.stringify({ model: "gpt-4.1" }),`,
      `  });`,
      `  if (resp.status !== 200) process.exit(22);`,
      `  const body = await resp.json();`,
      `  fs.writeFileSync("proxy-result.json", JSON.stringify({ base, provider: resp.headers.get("x-aifc-provider-id"), via: body.via }));`,
      `}`,
      `run().catch((e) => { console.error(e); process.exit(23); });`,
      `'`,
    ].join("");

    await registry.request(nodeId, "dispatch.execute", {
      dispatchId: "disp-gw-profile",
      runId: "run-r4",
      taskId: "task-1",
      leaseToken: 1,
      worktreePath: provisioned.worktreePath,
      dialect: "codex",
      prompt: "test failover proxy",
      command: childProbeScript,
      sandboxPolicy: createDefaultSandboxPolicy(provisioned.worktreePath, {
        backend: "process-guarded",
      }),
      providerRoute: gatewayRoute,
    });

    await waitFor(() =>
      events.some(
        (e) =>
          e.event === "dispatch.completed" &&
          e.data.dispatchId === "disp-gw-profile",
      ),
    );

    const savedResult = JSON.parse(
      readFileSync(join(provisioned.worktreePath, "proxy-result.json"), "utf8"),
    ) as { base: string; provider: string; via: string };
    assert.equal(savedResult.provider, "gw-p2");
    assert.equal(savedResult.via, "backup-upstream");
    assert.equal(backupAuthSeen, "Bearer e2e-backup-secret-key");

    // Verify ephemeral proxy port was immediately closed in `finally`
    const ephemeralOrigin = new URL(savedResult.base).origin;
    assert.equal(await probeLocalProxyReachable(ephemeralOrigin, 300), false);

    // Verify parent process.env was NEVER polluted
    assert.equal(process.env.OPENAI_BASE_URL, originalOpenAiBase);
    assert.equal(process.env.OPENAI_API_KEY, originalOpenAiKey);
    assert.equal(process.env.ANTHROPIC_BASE_URL, originalAnthropicBase);
    assert.equal(process.env.GEMINI_API_BASE, originalGeminiBase);

    // Verify post-dispatch heartbeat updated Gateway NodeBridge with gw-p1 (open) and gw-p2 (closed)
    await waitFor(() =>
      Boolean(
        registry
          .getNode(nodeId)
          ?.providerHealth?.some((s) => s.providerId === "gw-p1"),
      ),
    );
    const updatedHealth = registry.getNode(nodeId)!.providerHealth!;
    const p1Snap = updatedHealth.find((s) => s.providerId === "gw-p1")!;
    const p2Snap = updatedHealth.find((s) => s.providerId === "gw-p2")!;
    assert.equal(p1Snap.circuitStatus, "open");
    assert.equal(p2Snap.circuitStatus, "closed");

    // Dispatch #2: `--use-cc-switch` automatic Mode A routing when no gateway_profile is provided
    const provisionedCc = (await registry.request(nodeId, "worktree.provision", {
      repoRoot,
      dispatchId: "disp-cc-switch",
      baseRef: "main",
      branchName: "feat/r4-cc-switch",
      mode: "new-child",
    })) as { worktreePath: string; branchName: string };

    const hitsBeforeCcDispatch = ccProxyHits;
    await registry.request(nodeId, "dispatch.execute", {
      dispatchId: "disp-cc-switch",
      runId: "run-r4",
      taskId: "task-2",
      leaseToken: 1,
      worktreePath: provisionedCc.worktreePath,
      dialect: "claude-code",
      prompt: "test cc-switch local proxy",
      command: `node -e 'const sep = String.fromCharCode(47); fetch([process.env.ANTHROPIC_BASE_URL, "v1", "messages"].join(sep), { method: "POST", headers: { "x-api-key": process.env.ANTHROPIC_API_KEY || "" } }).then(r => process.exit(r.status === 200 ? 0 : 1))'`,
      sandboxPolicy: createDefaultSandboxPolicy(provisionedCc.worktreePath, {
        backend: "process-guarded",
      }),
    });

    await waitFor(() =>
      events.some(
        (e) =>
          e.event === "dispatch.completed" &&
          e.data.dispatchId === "disp-cc-switch",
      ),
    );
    assert.ok(ccProxyHits > hitsBeforeCcDispatch);
    assert.equal(process.env.ANTHROPIC_BASE_URL, originalAnthropicBase);

    // Dispatch #3: Exhausted costBudgetUsd propagates `dispatch.failed` with `reason: "budget_exceeded"`
    const provisionedBudget = (await registry.request(
      nodeId,
      "worktree.provision",
      {
        repoRoot,
        dispatchId: "disp-budget-exceeded",
        baseRef: "main",
        branchName: "feat/r4-budget",
        mode: "new-child",
      },
    )) as { worktreePath: string; branchName: string };

    await registry.request(nodeId, "dispatch.execute", {
      dispatchId: "disp-budget-exceeded",
      runId: "run-r4",
      taskId: "task-3",
      leaseToken: 1,
      worktreePath: provisionedBudget.worktreePath,
      dialect: "codex",
      prompt: "test budget exceeded reason",
      command: `node -e 'const sep = String.fromCharCode(47); fetch([process.env.OPENAI_BASE_URL, "v1", "chat", "completions"].join(sep), { method: "POST", headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY } }).then(r => process.exit(r.status === 200 ? 0 : 1))'`,
      sandboxPolicy: createDefaultSandboxPolicy(
        provisionedBudget.worktreePath,
        { backend: "process-guarded" },
      ),
      providerRoute: {
        mode: "gateway_profile",
        appType: "codex",
        costBudgetUsd: 0,
        upstreams: [{ providerId: "gw-p2", baseUrl: backupUpstream.url }],
      },
    });

    await waitFor(() =>
      events.some(
        (e) =>
          e.event === "dispatch.failed" &&
          e.data.dispatchId === "disp-budget-exceeded",
      ),
    );
    const budgetFailEvent = events.find(
      (e) =>
        e.event === "dispatch.failed" &&
        e.data.dispatchId === "disp-budget-exceeded",
    );
    assert.equal(
      budgetFailEvent &&
        budgetFailEvent.event === "dispatch.failed" &&
        budgetFailEvent.data.reason,
      "budget_exceeded",
    );

    await registry.request(nodeId, "worktree.cleanup", {
      repoRoot,
      worktreePath: provisioned.worktreePath,
      branchName: provisioned.branchName,
      force: true,
    });
    await registry.request(nodeId, "worktree.cleanup", {
      repoRoot,
      worktreePath: provisionedCc.worktreePath,
      branchName: provisionedCc.branchName,
      force: true,
    });
    await registry.request(nodeId, "worktree.cleanup", {
      repoRoot,
      worktreePath: provisionedBudget.worktreePath,
      branchName: provisionedBudget.branchName,
      force: true,
    });
  },
);
