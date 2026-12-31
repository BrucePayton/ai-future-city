import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AGENT_DIALECT_IDS,
  MAX_NODE_SLOTS,
  createDefaultSandboxPolicy,
  isNodeEventFrame,
  isNodeHeartbeatFrame,
  isNodeRegisterFrame,
  type NodeRegisterFrame,
  type RunAnalysis,
  type RunStateGraph,
  type SandboxBackend,
} from "@aifc/protocol";
import { resolveDriverCommand } from "../drivers/index.js";
import { backend, selectedBackend } from "../sandbox.js";
import { saveCredentials } from "../credentials.js";
import { createIdleSampler, sample, sampleAsync } from "../idle-sensor.js";
import { parseMaxSlots, startBridge } from "../bridge-client.js";

const execFileAsync = promisify(execFile);

function temp(t: TestContext) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "aifc-h01-")));
  t.after(() => rmSync(path, { force: true, recursive: true, maxRetries: 3 }));
  return path;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function repoFixture(t: TestContext) {
  const home = temp(t);
  const root = join(home, "repo");
  git(home, "init", "-b", "main", root);
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "base.txt"), "seed\n");
  git(root, "add", "base.txt");
  git(root, "commit", "--no-gpg-sign", "-m", "seed");
  return { home, root };
}

type Frame = Record<string, any>;

function createFrameCollector(ws: WebSocket) {
  const buffer: Frame[] = [];
  const waiters: Array<{
    pred: (f: Frame) => boolean;
    resolve: (f: Frame) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as Frame;
    const idx = waiters.findIndex((w) => w.pred(frame));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(frame);
    } else {
      buffer.push(frame);
    }
  });

  function waitFor(pred: (f: Frame) => boolean, timeoutMs = 10000): Promise<Frame> {
    const bufferedIdx = buffer.findIndex(pred);
    if (bufferedIdx >= 0) {
      const [found] = buffer.splice(bufferedIdx, 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error("Timed out waiting for frame"));
      }, timeoutMs);
      waiters.push({ pred, resolve, reject, timer });
    });
  }

  let seq = 0;
  async function rpc(method: string, params: object, timeoutMs = 10000): Promise<Frame> {
    const id = "req-" + ++seq;
    const resPromise = waitFor((f) => f.type === "res" && f.id === id, timeoutMs);
    ws.send(JSON.stringify({ type: "req", id, method, params }));
    return resPromise;
  }

  return { buffer, waitFor, rpc };
}

async function waitUntil(check: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("dsh headless driver, capabilities dialect registration and --max-slots CLI bounds", async (t) => {
  const home = temp(t);
  assert.equal(MAX_NODE_SLOTS, 8);
  assert.equal(parseMaxSlots(undefined), 1);
  assert.equal(parseMaxSlots("1"), 1);
  assert.equal(parseMaxSlots("8"), 8);
  for (const invalid of ["", "0", "9", "-1", "1.5", "2x", "NaN"]) {
    assert.throws(() => parseMaxSlots(invalid), /--max-slots/);
  }

  const resolved = resolveDriverCommand("deepseek-harness", "implement H-01");
  assert.deepEqual(resolved, {
    command: "dsh",
    args: ["headless", "implement H-01"],
    env: { AIFC_AGENT_DIALECT: "deepseek-harness", AIFC_PROMPT: "implement H-01" },
    script: undefined,
  });

  if (process.platform !== "win32") {
    writeFileSync(join(home, "dsh"), "#!/bin/sh\necho 'dsh 1.4.2'\n", { mode: 0o755 });
  }

  const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));
  const cli = (...args: string[]) =>
    execFileAsync(process.execPath, [cliPath, ...args], {
      env: { ...process.env, AIFC_NODE_HOME: home, PATH: home },
    });

  const { stdout: doctorOut } = await cli("doctor", "--max-slots", "4");
  const report = JSON.parse(doctorOut);
  assert.equal(report.maxConcurrentSlots, 4);
  assert.equal(report.harnessVersion, 1);
  if (process.platform !== "win32") {
    assert.deepEqual(report.dialects, ["deepseek-harness"]);
    const dshInfo = report.detectedAgents.find(
      (a: { dialect: string }) => a.dialect === "deepseek-harness",
    );
    assert.deepEqual(dshInfo, {
      dialect: "deepseek-harness",
      binary: "dsh",
      version: "dsh 1.4.2",
      available: true,
      supportsNonInteractive: true,
    });
  }

  const { stdout: launchdOut } = await cli("service", "print-launchd", "--max-slots", "6");
  assert.match(launchdOut, /<string>--max-slots<\/string><string>6<\/string>/);
  const { stdout: systemdOut } = await cli("service", "print-systemd", "--max-slots", "6");
  assert.match(systemdOut, /"--max-slots" "6"/);

  for (const bad of ["0", "9", "-2", "abc"]) {
    await assert.rejects(cli("doctor", "--max-slots", bad), /--max-slots/);
    await assert.rejects(cli("service", "print-systemd", "--max-slots", bad), /--max-slots/);
  }
});

test("async idle sampler coalesces concurrent probes and caches default reader without staling injected reader", async () => {
  let calls = 0;
  let current = 120;
  const sampler = createIdleSampler(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 30));
    return current;
  });
  const [a, b, c] = await Promise.all([sampler.read(), sampler.read(), sampler.read()]);
  assert.equal(calls, 1);
  assert.deepEqual([a, b, c], [120, 120, 120]);
  assert.equal(sampler.last(), 120);

  current = 5;
  assert.equal(await sampler.read(), 5);
  assert.equal(calls, 2);
});

test(
  "multi-slot same-repo concurrency, busy-worktree guards, duplicate/lease checks and targeted cancel",
  { timeout: 20000 },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-multi",
        token: "tok-multi",
        home,
        repos: [root],
        threshold: 60,
        preempt: false,
        maxSlots: 2,
        readIdle: () => 300,
      },
      {
        dialects: ["codex", "deepseek-harness"],
        supportsWorktree: true,
        supportsEphemeralMirror: true,
        maxConcurrentSlots: 2,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      stop();
      server.close();
    });

    const [ws] = (await once(server, "connection")) as [WebSocket];
    const client = createFrameCollector(ws);
    ws.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    const reg = (await client.waitFor((f) => f.type === "node.register")) as NodeRegisterFrame;
    assert.ok(isNodeRegisterFrame(reg));
    assert.equal(reg.capabilities.maxConcurrentSlots, 2);
    assert.equal(reg.capabilities.harnessVersion, 1);
    assert.deepEqual(reg.activeDispatches, []);

    ws.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-multi",
        tenantId: "tenant-1",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );
    const initialBeat = await client.waitFor((f) => f.type === "node.heartbeat");
    assert.equal(initialBeat.activeSlots, 0);
    assert.equal(initialBeat.maxSlots, 2);
    assert.equal(initialBeat.availability, "idle_ready");

    // Concurrent worktree.provision calls on the SAME repository serialize cleanly via repo lock.
    const [p1, p2, p3] = await Promise.all([
      client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d1",
        branchName: "feat/slot-1",
        baseRef: "main",
        mode: "new-child",
      }),
      client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d2",
        branchName: "feat/slot-2",
        baseRef: "main",
        mode: "new-child",
      }),
      client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d3",
        branchName: "feat/slot-3",
        baseRef: "main",
        mode: "new-child",
      }),
    ]);
    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    assert.equal(p3.ok, true);
    const wt1 = p1.result;
    const wt2 = p2.result;
    const wt3 = p3.result;

    // Negotiated Harness v1 requires positive integer leaseToken.
    for (const badToken of [undefined, 0, -3]) {
      const bad = await client.rpc("dispatch.execute", {
        dispatchId: "d1",
        runId: "run-1",
        taskId: "t1",
        leaseToken: badToken,
        worktreePath: wt1.worktreePath,
        dialect: "codex",
        prompt: "x",
        command: "echo hi",
        sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
      });
      assert.equal(bad.ok, false);
      assert.match(bad.error.message, /leaseToken/);
    }

    const gateFile2 = join(wt2.worktreePath, "release.flag");
    const readyFile1 = join(wt1.worktreePath, "ready1.txt");
    const readyFile2 = join(wt2.worktreePath, "ready2.txt");

    const exec1 = await client.rpc("dispatch.execute", {
      dispatchId: "d1",
      runId: "run-1",
      taskId: "t1",
      leaseToken: 11,
      worktreePath: wt1.worktreePath,
      dialect: "codex",
      prompt: "slot1",
      command: 'echo slot1 > ready1.txt && echo log-from-d1 && sleep 20',
      sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
    });
    assert.equal(exec1.ok, true);

    const firstLog1 = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.log" && f.data.dispatchId === "d1",
    );
    assert.equal(firstLog1.data.leaseToken, 11);

    // While only 1 of 2 slots is occupied, availability stays idle_ready (not slot_full).
    const beatOneSlot = await client.waitFor(
      (f) => f.type === "node.heartbeat" && f.activeSlots === 1,
    );
    assert.equal(beatOneSlot.availability, "idle_ready");

    const exec2 = await client.rpc("dispatch.execute", {
      dispatchId: "d2",
      runId: "run-1",
      taskId: "t2",
      leaseToken: 22,
      worktreePath: wt2.worktreePath,
      dialect: "deepseek-harness",
      prompt: "slot2",
      command: [
        "echo slot2 > ready2.txt",
        'while [ ! -f "release.flag" ]; do sleep 0.05; done',
        "rm -f release.flag",
        "git add ready2.txt",
        "git -c user.name=Test -c user.email=test@example.invalid commit --no-gpg-sign -m slot2",
      ].join(" && "),
      sandboxPolicy: createDefaultSandboxPolicy(wt2.worktreePath),
    });
    assert.equal(exec2.ok, true);

    const beatFull = await client.waitFor(
      (f) => f.type === "node.heartbeat" && f.activeSlots === 2,
    );
    assert.equal(beatFull.availability, "slot_full");
    await waitUntil(() => existsSync(readyFile1) && existsSync(readyFile2));

    // 3rd dispatch rejected when all 2 slots are full.
    const exec3Full = await client.rpc("dispatch.execute", {
      dispatchId: "d3",
      runId: "run-1",
      taskId: "t3",
      leaseToken: 33,
      worktreePath: wt3.worktreePath,
      dialect: "codex",
      prompt: "slot3",
      command: "echo should-not-run",
      sandboxPolicy: createDefaultSandboxPolicy(wt3.worktreePath),
    });
    assert.equal(exec3Full.ok, false);
    assert.match(exec3Full.error.message, /Node busy/);

    // Another dispatchId targeting already-leased/busy worktree wt1 is rejected.
    const sameWorktreeOtherDispatch = await client.rpc("dispatch.execute", {
      dispatchId: "d3",
      runId: "run-1",
      taskId: "t3",
      leaseToken: 33,
      worktreePath: wt1.worktreePath,
      dialect: "codex",
      prompt: "conflict",
      command: "echo conflict",
      sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
    });
    assert.equal(sameWorktreeOtherDispatch.ok, false);
    assert.match(sameWorktreeOtherDispatch.error.message, /Dispatch mismatch|Worktree busy/);

    // Duplicate active dispatchId rejected.
    const dupActive = await client.rpc("dispatch.execute", {
      dispatchId: "d1",
      runId: "run-1",
      taskId: "t1",
      leaseToken: 12,
      worktreePath: wt1.worktreePath,
      dialect: "codex",
      prompt: "dup",
      command: "echo dup",
      sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
    });
    assert.equal(dupActive.ok, false);
    assert.match(dupActive.error.message, /Duplicate dispatch/);

    // Busy worktree wt1 rejects cleanup/merge/publish_branch while active.
    for (const [method, extra] of [
      ["worktree.cleanup", { repoRoot: root, force: true }],
      ["worktree.merge", { repoRoot: root, baseRef: "main" }],
      ["worktree.publish_branch", { repoRoot: root, remoteBranch: "aifc/slot-1" }],
    ] as const) {
      const denied = await client.rpc(method, {
        ...wt1,
        ...extra,
      });
      assert.equal(denied.ok, false);
      assert.match(denied.error.message, /Worktree busy/);
    }

    // Sibling idle worktree wt3 on the SAME repository cleans up normally while d1 & d2 run!
    const cleanIdleTree = await client.rpc("worktree.cleanup", {
      repoRoot: root,
      worktreePath: wt3.worktreePath,
      branchName: wt3.branchName,
    });
    assert.equal(cleanIdleTree.ok, true);
    assert.equal(cleanIdleTree.result.cleaned, true);
    assert.ok(!existsSync(wt3.worktreePath));

    // Probe reports exact per-dispatch liveness immediately.
    assert.equal(
      (await client.rpc("dispatch.probe", { dispatchId: "d1" })).result.liveness,
      "verified_alive",
    );
    assert.equal(
      (await client.rpc("dispatch.probe", { dispatchId: "d2" })).result.liveness,
      "verified_alive",
    );
    assert.equal(
      (await client.rpc("dispatch.probe", { dispatchId: "unknown" })).result.liveness,
      "unverifiable",
    );

    // Targeted cancel aborts ONLY d1; d2 continues unaffected.
    const cancel1 = await client.rpc("dispatch.cancel", {
      dispatchId: "d1",
      reason: "user_cancelled",
    });
    assert.equal(cancel1.ok, true);
    assert.equal(cancel1.result.cancelled, true);

    const failed1 = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.failed" && f.data.dispatchId === "d1",
    );
    assert.equal(failed1.data.reason, "cancelled");
    assert.equal(failed1.data.leaseToken, 11);
    assert.equal(typeof failed1.data.eventId, "string");
    ws.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: failed1.data.eventId,
        accepted: true,
      }),
    );

    assert.equal(
      (await client.rpc("dispatch.probe", { dispatchId: "d1" })).result.liveness,
      "confirmed_exited",
    );
    assert.equal(
      (await client.rpc("dispatch.probe", { dispatchId: "d2" })).result.liveness,
      "verified_alive",
    );

    // Re-executing already completed dispatchId "d1" in negotiated Harness v1 mode is rejected!
    const dupFinished = await client.rpc("dispatch.execute", {
      dispatchId: "d1",
      runId: "run-1",
      taskId: "t1",
      leaseToken: 13,
      worktreePath: wt1.worktreePath,
      dialect: "codex",
      prompt: "replay",
      command: "echo no",
      sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
    });
    assert.equal(dupFinished.ok, false);
    assert.match(dupFinished.error.message, /Duplicate dispatch/);

    // Release d2 so it commits and completes cleanly.
    writeFileSync(gateFile2, "go");
    const completed2 = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d2",
    );
    assert.equal(completed2.data.gatePassed, true);
    assert.equal(completed2.data.leaseToken, 22);
    assert.equal(typeof completed2.data.eventId, "string");
    assert.deepEqual(completed2.data.changedFiles, ["ready2.txt"]);
    ws.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: completed2.data.eventId,
        accepted: true,
      }),
    );

    const merged2 = await client.rpc("worktree.merge", {
      repoRoot: root,
      worktreePath: wt2.worktreePath,
      branchName: wt2.branchName,
      baseRef: "main",
      strategy: "ff-only",
    });
    assert.equal(merged2.ok, true);
    assert.equal(merged2.result.merged, true);
    assert.equal(readFileSync(join(root, "ready2.txt"), "utf8").trim(), "slot2");

    assert.equal(
      (
        await client.rpc("worktree.cleanup", {
          repoRoot: root,
          worktreePath: wt1.worktreePath,
          branchName: wt1.branchName,
          force: true,
        })
      ).result.cleaned,
      true,
    );
    assert.equal(
      (
        await client.rpc("worktree.cleanup", {
          repoRoot: root,
          worktreePath: wt2.worktreePath,
          branchName: wt2.branchName,
        })
      ).result.cleaned,
      true,
    );
  },
);

test(
  "shared preemption monitor preempts only idle-priority slot while normal slot completes unaffected",
  { timeout: 18000 },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    let currentIdle = 400;
    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-preempt",
        token: "tok-preempt",
        home,
        repos: [root],
        threshold: 60,
        preempt: true,
        maxSlots: 2,
        readIdle: () => currentIdle,
      },
      {
        dialects: ["codex"],
        supportsWorktree: true,
        maxConcurrentSlots: 2,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      stop();
      server.close();
    });

    const [ws] = (await once(server, "connection")) as [WebSocket];
    const client = createFrameCollector(ws);
    ws.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    await client.waitFor((f) => f.type === "node.register");
    ws.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-preempt",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );
    await client.waitFor((f) => f.type === "node.heartbeat");

    const wtIdle = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-idle",
        branchName: "feat/idle",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    const wtNormal = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-normal",
        branchName: "feat/normal",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;

    const releaseNormal = join(wtNormal.worktreePath, "done.flag");
    await client.rpc("dispatch.execute", {
      dispatchId: "d-idle",
      runId: "run-p",
      taskId: "t-idle",
      leaseToken: 1,
      priority: "idle",
      worktreePath: wtIdle.worktreePath,
      dialect: "codex",
      prompt: "idle work",
      command: "echo partial-wip > wip.txt && sleep 30",
      sandboxPolicy: createDefaultSandboxPolicy(wtIdle.worktreePath),
    });
    await client.rpc("dispatch.execute", {
      dispatchId: "d-normal",
      runId: "run-p",
      taskId: "t-normal",
      leaseToken: 2,
      priority: "normal",
      worktreePath: wtNormal.worktreePath,
      dialect: "codex",
      prompt: "normal work",
      command:
        'echo started > normal.txt && while [ ! -f "done.flag" ]; do sleep 0.05; done && rm -f done.flag',
      sandboxPolicy: createDefaultSandboxPolicy(wtNormal.worktreePath),
    });

    await waitUntil(
      () =>
        existsSync(join(wtIdle.worktreePath, "wip.txt")) &&
        existsSync(join(wtNormal.worktreePath, "normal.txt")),
    );

    // Simulate user returning to workstation.
    currentIdle = 3;

    const preempted = await client.waitFor(
      (f) => f.type === "event" && f.event === "node.preempted",
    );
    assert.equal(preempted.data.dispatchId, "d-idle");
    assert.equal(preempted.data.leaseToken, 1);
    assert.equal(typeof preempted.data.eventId, "string");
    assert.deepEqual(preempted.data.uncommittedFiles, ["wip.txt"]);
    assert.match(preempted.data.wipPatch, /partial-wip/);
    assert.ok(!existsSync(wtIdle.worktreePath));
    ws.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: preempted.data.eventId,
        accepted: true,
      }),
    );

    // Normal job is still alive and completes normally!
    assert.equal(
      (await client.rpc("dispatch.probe", { dispatchId: "d-normal" })).result.liveness,
      "verified_alive",
    );
    writeFileSync(releaseNormal, "ok");
    const completedNormal = await client.waitFor(
      (f) =>
        f.type === "event" &&
        f.event === "dispatch.completed" &&
        f.data.dispatchId === "d-normal",
    );
    assert.equal(completedNormal.data.leaseToken, 2);
    assert.deepEqual(completedNormal.data.changedFiles, ["normal.txt"]);
    ws.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: completedNormal.data.eventId,
        accepted: true,
      }),
    );
    await client.rpc("worktree.cleanup", {
      repoRoot: root,
      worktreePath: wtNormal.worktreePath,
      branchName: wtNormal.branchName,
      force: true,
    });
  },
);

test(
  "outbox reservation, online ACK timeout retry, disconnect replay, activeDispatches reconciliation and stop()",
  { timeout: 20000 },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-ack",
        token: "tok-ack",
        home,
        repos: [root],
        threshold: 60,
        preempt: false,
        maxSlots: 3,
        maxOutbox: 2,
        ackTimeoutMs: 120,
        reconnectBaseDelayMs: 60,
        reconnectMaxDelayMs: 160,
        readIdle: () => 500,
      },
      {
        dialects: ["codex"],
        supportsWorktree: true,
        maxConcurrentSlots: 3,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      stop();
      server.close();
    });

    const [ws1] = (await once(server, "connection")) as [WebSocket];
    const c1 = createFrameCollector(ws1);
    ws1.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    await c1.waitFor((f) => f.type === "node.register");
    ws1.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-ack",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );
    await c1.waitFor((f) => f.type === "node.heartbeat");

    const wt1 = (
      await c1.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-out-1",
        branchName: "feat/out-1",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    const wt2 = (
      await c1.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-out-2",
        branchName: "feat/out-2",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    const wt3 = (
      await c1.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-out-3",
        branchName: "feat/out-3",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;

    // 1) Run d-out-1 and hold off sending node.event_ack to trigger online ACK timeout retransmit.
    await c1.rpc("dispatch.execute", {
      dispatchId: "d-out-1",
      runId: "run-ack",
      taskId: "t-1",
      leaseToken: 101,
      worktreePath: wt1.worktreePath,
      dialect: "codex",
      prompt: "one",
      command: "echo done1 > f1.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
    });

    const firstDelivery = await c1.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-out-1",
    );
    const eventId1 = firstDelivery.data.eventId as string;
    assert.ok(eventId1);
    assert.equal(firstDelivery.data.leaseToken, 101);

    // Online ACK timeout retransmit preserves the exact same eventId.
    const retryDelivery = await c1.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-out-1",
    );
    assert.equal(retryDelivery.data.eventId, eventId1);

    // 2) Start d-out-2 (holds on flag). Now outbox.size (1) + jobs.size (1) === maxOutbox (2).
    const release2 = join(wt2.worktreePath, "go.flag");
    const started2 = await c1.rpc("dispatch.execute", {
      dispatchId: "d-out-2",
      runId: "run-ack",
      taskId: "t-2",
      leaseToken: 102,
      worktreePath: wt2.worktreePath,
      dialect: "codex",
      prompt: "two",
      command:
        'echo running > f2.txt && while [ ! -f "go.flag" ]; do sleep 0.05; done && rm -f go.flag',
      sandboxPolicy: createDefaultSandboxPolicy(wt2.worktreePath),
    });
    assert.equal(started2.ok, true);
    await waitUntil(() => existsSync(join(wt2.worktreePath, "f2.txt")));

    // 3) Even though maxSlots=3 has a free slot, outbox capacity reservation blocks d-out-3 without dropping eventId1!
    const blockedByOutbox = await c1.rpc("dispatch.execute", {
      dispatchId: "d-out-3",
      runId: "run-ack",
      taskId: "t-3",
      leaseToken: 103,
      worktreePath: wt3.worktreePath,
      dialect: "codex",
      prompt: "three",
      command: "echo done3 > f3.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wt3.worktreePath),
    });
    assert.equal(blockedByOutbox.ok, false);
    assert.match(blockedByOutbox.error.message, /Outbox capacity full/);

    // 4) Force disconnect before ACK! Reconnect must report d-out-1 (finishing) & d-out-2 (running) in activeDispatches.
    const nextConn = once(server, "connection");
    ws1.terminate();
    const [ws2] = (await nextConn) as [WebSocket];
    const c2 = createFrameCollector(ws2);
    ws2.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    const reg2 = (await c2.waitFor((f) => f.type === "node.register")) as NodeRegisterFrame;
    assert.ok(isNodeRegisterFrame(reg2));
    assert.deepEqual(
      [...(reg2.activeDispatches ?? [])].sort((a, b) => a.dispatchId.localeCompare(b.dispatchId)),
      [
        {
          dispatchId: "d-out-1",
          runId: "run-ack",
          taskId: "t-1",
          leaseToken: 101,
          state: "finishing",
        },
        {
          dispatchId: "d-out-2",
          runId: "run-ack",
          taskId: "t-2",
          leaseToken: 102,
          state: "running",
        },
      ],
    );

    ws2.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-ack",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );

    // Reconnect immediately replays un-ACKed eventId1!
    const replayed = await c2.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-out-1",
    );
    assert.equal(replayed.data.eventId, eventId1);

    // Gateway ACKs with accepted: false (already fenced/stale); node must remove it from outbox.
    ws2.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: eventId1,
        accepted: false,
      }),
    );

    // Now outbox has space (0 + 1 < 2), so d-out-3 succeeds!
    const accepted3 = await c2.rpc("dispatch.execute", {
      dispatchId: "d-out-3",
      runId: "run-ack",
      taskId: "t-3",
      leaseToken: 103,
      worktreePath: wt3.worktreePath,
      dialect: "codex",
      prompt: "three",
      command: "echo done3 > f3.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wt3.worktreePath),
    });
    assert.equal(accepted3.ok, true);

    const completed3 = await c2.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-out-3",
    );
    ws2.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: completed3.data.eventId,
        accepted: true,
      }),
    );

    writeFileSync(release2, "ok");
    const completed2 = await c2.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-out-2",
    );
    ws2.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: completed2.data.eventId,
        accepted: true,
      }),
    );

    // Verify stop() terminates socket and never reconnects.
    let reconnectedAfterStop = false;
    server.on("connection", () => {
      reconnectedAfterStop = true;
    });
    stop();
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(reconnectedAfterStop, false);
  },
);

test(
  "log rate limiting under heavy output never blocks probe or terminal completion",
  { timeout: 15000 },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-flood",
        token: "tok-flood",
        home,
        repos: [root],
        threshold: 60,
        preempt: false,
        maxLogFramesPerSec: 8,
        maxBufferedBytes: 4096,
        readIdle: () => 500,
      },
      {
        dialects: ["codex"],
        supportsWorktree: true,
        maxConcurrentSlots: 1,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      stop();
      server.close();
    });

    const [ws] = (await once(server, "connection")) as [WebSocket];
    const client = createFrameCollector(ws);
    ws.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    await client.waitFor((f) => f.type === "node.register");
    ws.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-flood",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );
    await client.waitFor((f) => f.type === "node.heartbeat");

    const wt = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-flood",
        branchName: "feat/flood",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;

    let logFrames = 0;
    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString());
      if (f.type === "event" && f.event === "dispatch.log") logFrames++;
    });

    await client.rpc("dispatch.execute", {
      dispatchId: "d-flood",
      runId: "run-f",
      taskId: "t-f",
      leaseToken: 1,
      worktreePath: wt.worktreePath,
      dialect: "codex",
      prompt: "flood",
      command:
        'i=0; while [ "$i" -lt 20 ]; do echo "line-$i-payload"; sleep 0.01; i=$((i+1)); done && echo ok > done.txt',
      sandboxPolicy: createDefaultSandboxPolicy(wt.worktreePath),
    });

    const completed = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed",
    );
    assert.equal(completed.data.gatePassed, true);
    assert.ok(
      logFrames >= 1 && logFrames <= 10,
      `expected throttled log frames in 1..10, got ${logFrames}`,
    );
    ws.send(
      JSON.stringify({
        type: "node.event_ack",
        eventId: completed.data.eventId,
        accepted: true,
      }),
    );
  },
);

test(
  "legacy non-negotiated server compatibility allows execution without leaseToken and re-running completed dispatchId",
  { timeout: 15000 },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-legacy",
        token: "tok-legacy",
        home,
        repos: [root],
        threshold: 60,
        preempt: false,
        readIdle: () => 500,
      },
      {
        dialects: ["codex"],
        supportsWorktree: true,
        maxConcurrentSlots: 1,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      stop();
      server.close();
    });

    const [ws] = (await once(server, "connection")) as [WebSocket];
    const client = createFrameCollector(ws);
    ws.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    const reg = (await client.waitFor((f) => f.type === "node.register")) as NodeRegisterFrame;
    assert.equal(reg.capabilities.harnessVersion, 1);

    // Server omits harnessVersion in node.register_ok -> falls back to legacy v1 mode.
    ws.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-legacy",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
      }),
    );
    await client.waitFor((f) => f.type === "node.heartbeat");

    const wt = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-leg",
        branchName: "feat/legacy",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;

    const first = await client.rpc("dispatch.execute", {
      dispatchId: "d-leg",
      runId: "run-leg",
      taskId: "t-leg",
      worktreePath: wt.worktreePath,
      dialect: "codex",
      prompt: "legacy-1",
      command: "echo one > leg.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wt.worktreePath),
    });
    assert.equal(first.ok, true);
    const done1 = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed",
    );
    assert.equal(done1.data.eventId, undefined);
    assert.equal(done1.data.leaseToken, undefined);

    // Legacy mode permits re-executing the same dispatchId on the same lease after completion.
    const second = await client.rpc("dispatch.execute", {
      dispatchId: "d-leg",
      runId: "run-leg",
      taskId: "t-leg",
      worktreePath: wt.worktreePath,
      dialect: "codex",
      prompt: "legacy-2",
      command: "echo two > leg.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wt.worktreePath),
    });
    assert.equal(second.ok, true);
    const done2 = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed",
    );
    assert.equal(done2.data.gatePassed, true);
  },
);

test("CLI analyze run/graph, team review-verdict --reviewed-commit-sha and credential isolation", async (t) => {
  const home = temp(t);
  const sampleAnalysis: RunAnalysis = {
    ok: true,
    runId: "run-42",
    runStatus: "needs_you",
    generatedAt: 1735600000000,
    summary: {
      totalTasks: 3,
      settledTasks: 1,
      failedTasks: 1,
      blockedTasks: 1,
      activeTasks: 0,
      totalDispatches: 4,
      reworkDispatches: 1,
      preemptedDispatches: 1,
      openNeedsYou: 1,
      activeRootCauses: 1,
      recoveredRootCauses: 1,
      lastTransitionSeq: 9,
      startedAt: 1735599000000,
      durationMs: 1000000,
    },
    tasks: [
      {
        taskId: "task-api",
        nestedDepth: 0,
        status: "needs_you",
        reviewStatus: "not_required",
        dependsOn: [],
        latestLeaseToken: 3,
        reworkCount: 1,
        maxReworkAttempts: 2,
        requeueCount: 1,
        executor: {
          dialect: "deepseek-harness",
          nodeId: "node-mac-01",
          hostType: "aifc-node",
          sandboxBackend: "seatbelt",
        },
        gate: { configured: true, executed: true, passed: false, exitCode: 2 },
        dispatches: [
          {
            dispatchId: "dsp-2",
            taskId: "task-api",
            attempt: 2,
            reworkAttempt: 1,
            status: "closed",
            liveness: "confirmed_exited",
            leaseToken: 3,
            leaseStatus: "cleaned_unmerged",
            executor: { dialect: "deepseek-harness", nodeId: "node-mac-01", hostType: "aifc-node" },
            gate: { configured: true, executed: true, passed: false, exitCode: 2 },
            logSummary: {
              stdoutChunks: 4,
              stderrChunks: 2,
              stdoutBytes: 512,
              stderrBytes: 256,
              lastSeq: 6,
              signals: [{ code: "typecheck_error", stream: "stderr", seq: 5, count: 2 }],
            },
            startedAt: 1735599500000,
            updatedAt: 1735599900000,
            durationMs: 400000,
          },
        ],
        createdAt: 1735599000000,
        updatedAt: 1735599900000,
      },
      {
        taskId: "task-ui",
        nestedDepth: 0,
        status: "pending",
        dependsOn: ["task-api"],
        reworkCount: 0,
        maxReworkAttempts: 2,
        requeueCount: 0,
        executor: {
          dialect: "codex",
          nodeId: "node-linux-02",
          hostType: "aifc-node",
          routedViaFailover: true,
        },
        gate: { configured: true, executed: false },
        dispatches: [],
        createdAt: 1735599000000,
        updatedAt: 1735599000000,
      },
    ],
    edges: [{ kind: "depends_on", fromId: "task-api", toId: "task-ui", seq: 1 }],
    rootCauses: [
      {
        id: "rc-active-1",
        status: "active",
        category: "gate_failed",
        confidence: "high",
        evidence: [
          {
            kind: "gate_result",
            transitionSeq: 8,
            taskId: "task-api",
            dispatchId: "dsp-2",
            nodeId: "node-mac-01",
            leaseToken: 3,
            gatePassed: false,
            exitCode: 2,
          },
          {
            kind: "log_signal",
            dispatchId: "dsp-2",
            signalCode: "typecheck_error",
            logSeq: 5,
          },
        ],
        directTaskIds: ["task-api"],
        transitiveTaskIds: ["task-ui"],
        dispatchId: "dsp-2",
        nodeId: "node-mac-01",
        remediation: "修复 TypeScript 类型校验错误后重新触发派单验证。",
      },
      {
        id: "rc-rec-1",
        status: "recovered",
        category: "preempted",
        confidence: "high",
        evidence: [
          {
            kind: "preemption",
            transitionSeq: 4,
            taskId: "task-api",
            dispatchId: "dsp-1",
            nodeId: "node-mac-01",
            leaseToken: 2,
            reasonCode: "user_activity_detected",
          },
        ],
        directTaskIds: ["task-api"],
        transitiveTaskIds: ["task-ui"],
        dispatchId: "dsp-1",
        nodeId: "node-mac-01",
        recoveredByDispatchId: "dsp-2",
        recoveredAtSeq: 6,
        remediation: "节点已在携带 WIP 补丁续跑后自动恢复。",
      },
    ],
  };

  const sampleGraph: RunStateGraph = {
    ok: true,
    runId: "run-42",
    runStatus: "needs_you",
    after: 2,
    limit: 5,
    nextSeq: 4,
    hasMore: true,
    transitions: [
      {
        seq: 3,
        type: "dispatch",
        taskId: "task-api",
        dispatchId: "dsp-1",
        nodeId: "node-mac-01",
        hostType: "aifc-node",
        leaseToken: 2,
        from: "working",
        to: "preempted",
        trigger: "node.preempted",
        timestamp: 1735599300000,
        evidence: [
          {
            kind: "preemption",
            transitionSeq: 3,
            dispatchId: "dsp-1",
            leaseToken: 2,
            reasonCode: "user_activity_detected",
          },
        ],
      },
      {
        seq: 4,
        type: "task",
        taskId: "task-api",
        from: "dispatched",
        to: "ready",
        trigger: "task.requeued",
        timestamp: 1735599301000,
        causedBySeq: 3,
        evidence: [{ kind: "transition", transitionSeq: 3, taskId: "task-api" }],
      },
    ],
  };

  const requests: Array<{ method?: string; url?: string; auth?: string; body?: any }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      body,
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/auth/dev-token") {
      return res.end(JSON.stringify({ ok: true, token: "minted-dev-jwt" }));
    }
    if (req.url === "/api/orchestration/runs/run-42/analysis") {
      return res.end(JSON.stringify(sampleAnalysis));
    }
    if (req.url === "/api/orchestration/runs/run-42/state-graph?after=2&limit=5") {
      return res.end(JSON.stringify(sampleGraph));
    }
    if (req.url === "/api/orchestration/runs/missing/analysis") {
      res.statusCode = 404;
      return res.end(
        JSON.stringify({
          ok: false,
          code: "RUN_NOT_FOUND",
          error: "missing " + (req.headers.authorization ?? ""),
        }),
      );
    }
    if (req.url === "/api/orchestration/tasks/task-9/review-verdict") {
      if (body?.reviewedCommitSha === "stale000") {
        res.statusCode = 409;
        return res.end(
          JSON.stringify({
            ok: false,
            code: "REVIEW_COMMIT_MISMATCH",
            error: "commit changed " + (req.headers.authorization ?? ""),
          }),
        );
      }
      return res.end(JSON.stringify({ ok: true, reworkTriggered: false }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, code: "NOT_FOUND", error: "not found" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const gatewayUrl = `http://127.0.0.1:${addr.port}`;

  let unauthorizedHits = 0;
  const otherServer = createServer((_req, res) => {
    unauthorizedHits++;
    res.end(JSON.stringify({ ok: true }));
  });
  otherServer.listen(0, "127.0.0.1");
  await once(otherServer, "listening");
  const otherAddr = otherServer.address();
  assert.ok(otherAddr && typeof otherAddr === "object");
  const otherUrl = `http://127.0.0.1:${otherAddr.port}`;

  t.after(() => {
    server.close();
    otherServer.close();
  });

  const nodeSecret = "node-bridge-secret-token-never-jwt";
  saveCredentials(
    {
      nodeId: "node-mac-01",
      tenantId: "tenant-h01",
      nodeToken: nodeSecret,
      gatewayHttpUrl: gatewayUrl,
      gatewayWsUrl: `ws://127.0.0.1:${addr.port}/ws/node-bridge`,
      pairedAt: Date.now(),
    },
    home,
  );

  const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));
  const runCli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AIFC_NODE_HOME: home };
    delete env.AIFC_AUTH_TOKEN;
    delete env.AIFC_GATEWAY_HTTP_URL;
    delete env.AIFC_RUN_ID;
    delete env.AIFC_TASK_ID;
    delete env.AIFC_DISPATCH_ID;
    for (const [k, val] of Object.entries(extraEnv)) {
      if (val === undefined) delete env[k];
      else env[k] = val;
    }
    return execFileAsync(process.execPath, [cliPath, ...args], { env });
  };

  // 1) Default Chinese analyze run uses dev-token (NEVER nodeToken!), renders status/nodes/causes/impact/evidence/remediation/active-vs-recovered.
  const runText = await runCli(["analyze", "run", "run-42"], {
    AIFC_AUTH_TOKEN: undefined,
    AIFC_GATEWAY_HTTP_URL: undefined,
  });
  assert.doesNotMatch(runText.stdout + runText.stderr, new RegExp(nodeSecret));
  assert.doesNotMatch(runText.stdout + runText.stderr, /minted-dev-jwt/);
  assert.equal(requests[0]?.url, "/api/auth/dev-token");
  assert.equal(requests[0]?.auth, undefined);
  assert.equal(requests[1]?.url, "/api/orchestration/runs/run-42/analysis");
  assert.equal(requests[1]?.auth, "Bearer minted-dev-jwt");
  assert.match(runText.stdout, /运行状态: 待人工介入 \(needs_you\)/);
  assert.match(runText.stdout, /执行节点: .*node-mac-01\(aifc-node\).*node-linux-02\(aifc-node\)/);
  assert.match(runText.stdout, /【活动故障】[\s\S]*\[活动\] rc-active-1 \| 故障归因: 门禁校验失败 \(gate_failed\)/);
  assert.match(runText.stdout, /影响面: 直接受影响任务 \[task-api\] \| 传递受阻任务 \[task-ui\]/);
  assert.match(runText.stdout, /证据标识: .*gate_result:seq=#8.*log_signal:dispatch=dsp-2:signal=typecheck_error:logSeq=5/);
  assert.match(runText.stdout, /处置建议: 修复 TypeScript 类型校验错误后重新触发派单验证。/);
  assert.match(runText.stdout, /【已恢复故障】[\s\S]*\[已恢复\] rc-rec-1 \| 故障归因: 节点用户回归抢占 \(preempted\)/);
  assert.match(runText.stdout, /恢复派单: dsp-2 \| 恢复序号: #6/);

  // 2) analyze run --json prints raw RunAnalysis respecting AIFC_AUTH_TOKEN.
  const runJson = await runCli(["analyze", "run", "run-42", "--json"], {
    AIFC_AUTH_TOKEN: "env-user-jwt",
  });
  assert.deepEqual(JSON.parse(runJson.stdout), sampleAnalysis);
  assert.equal(requests.at(-1)?.auth, "Bearer env-user-jwt");

  // 3) analyze graph with --after & --limit in both Chinese text and --json modes.
  const graphText = await runCli(
    ["analyze", "graph", "run-42", "--after", "2", "--limit", "5", "--token", "explicit-jwt"],
    { AIFC_AUTH_TOKEN: "env-user-jwt" },
  );
  assert.equal(requests.at(-1)?.auth, "Bearer explicit-jwt");
  assert.match(graphText.stdout, /状态演进图: run-42/);
  assert.match(graphText.stdout, /分页游标: after=2 \| limit=5 \| nextSeq=4 \| 还有更多=是/);
  assert.match(graphText.stdout, /#3 \[派单\/dispatch\] working -> preempted/);
  assert.match(graphText.stdout, /#4 \[任务\/task\] dispatched -> ready .*起因=#3/);

  const graphJson = await runCli([
    "analyze",
    "graph",
    "run-42",
    "--after",
    "2",
    "--limit",
    "5",
    "--json",
    "--token",
    "explicit-jwt",
  ]);
  assert.deepEqual(JSON.parse(graphJson.stdout), sampleGraph);

  // 4) Credential & input safety checks: never print secret tokens, reject nodeToken as JWT, block cross-origin credential forwarding.
  const assertSafeFail = async (
    args: string[],
    pattern: RegExp,
    extraEnv: NodeJS.ProcessEnv = {},
  ) => {
    await assert.rejects(
      runCli(args, extraEnv),
      (err: Error & { code: number; stdout: string; stderr: string }) => {
        assert.equal(err.code, 1);
        assert.match(err.stderr, pattern);
        assert.doesNotMatch(
          err.stdout + err.stderr,
          new RegExp(`${nodeSecret}|secret-ambient-jwt|explicit-secret-jwt`),
        );
        return true;
      },
    );
  };

  await assertSafeFail(
    ["analyze", "run", "run-42", "--token", nodeSecret],
    /Node token cannot be used as Bearer JWT/,
  );
  await assertSafeFail(
    ["analyze", "run", "run-42"],
    /Node token cannot be used as Bearer JWT/,
    { AIFC_AUTH_TOKEN: nodeSecret },
  );
  await assertSafeFail(
    ["analyze", "run", "run-42", "--server", otherUrl],
    /Specify --token for another server/,
    { AIFC_AUTH_TOKEN: "secret-ambient-jwt" },
  );
  assert.equal(unauthorizedHits, 0);

  await assertSafeFail(
    ["analyze", "run", "missing", "--token", "explicit-secret-jwt"],
    /HTTP 404.*RUN_NOT_FOUND/,
  );
  await assertSafeFail(["analyze", "graph", "run-42", "--limit", "0"], /--limit/);
  await assertSafeFail(["analyze", "graph", "run-42", "--limit", "501"], /--limit/);
  await assertSafeFail(["analyze", "graph", "run-42", "--after", "-1"], /--after/);
  await assertSafeFail(["analyze", "run", "run-42", "--limit", "10"], /only supported/);
  await assertSafeFail(
    ["analyze", "run", "run-42", "--unknown-flag", "--token", "explicit-secret-jwt"],
    /Invalid analyze arguments/,
  );

  // 5) team review-verdict --reviewed-commit-sha support and 409 REVIEW_COMMIT_MISMATCH handling.
  const reviewOk = await runCli(
    [
      "team",
      "review-verdict",
      "--task-id",
      "task-9",
      "--verdict",
      "approved",
      "--summary",
      "Checked diff",
      "--reviewed-commit-sha",
      "a1b2c3d4e5f6",
      "--token",
      "explicit-secret-jwt",
    ],
    {
      AIFC_GATEWAY_HTTP_URL: gatewayUrl,
      AIFC_DISPATCH_ID: "dsp-qa-1",
    },
  );
  assert.equal(reviewOk.stdout.trim(), '{"ok":true,"reworkTriggered":false}');
  assert.deepEqual(requests.at(-1)?.body, {
    reviewerDispatchId: "dsp-qa-1",
    reviewedCommitSha: "a1b2c3d4e5f6",
    verdict: "approved",
    summary: "Checked diff",
  });

  await assertSafeFail(
    [
      "team",
      "review-verdict",
      "--task-id",
      "task-9",
      "--verdict",
      "approved",
      "--summary",
      "Stale review",
      "--reviewed-commit-sha",
      "stale000",
      "--token",
      "explicit-secret-jwt",
    ],
    /HTTP 409.*REVIEW_COMMIT_MISMATCH/,
    {
      AIFC_GATEWAY_HTTP_URL: gatewayUrl,
      AIFC_DISPATCH_ID: "dsp-qa-1",
    },
  );
});

test("all 7 AGENT_DIALECT_IDS unlocked in capabilities, bot register and team spawn; headless undefined idle never invokes sync fallback", async (t) => {
  const home = temp(t);
  const chosen: SandboxBackend = selectedBackend(createDefaultSandboxPolicy(home));
  assert.equal(chosen, backend);
  assert.equal(selectedBackend(undefined), backend);

  // Passing explicit `undefined` as 4th arg (headless fallback) must never fall back to sync hidSeconds().
  const sentinelThreshold = 777.25;
  const syncHeadless = sample(sentinelThreshold, undefined, 2, undefined);
  assert.equal(syncHeadless.hidIdleSec, sentinelThreshold);
  assert.equal(syncHeadless.userActive, false);
  assert.equal(syncHeadless.preemptCount, 2);

  const headlessSampler = createIdleSampler(() => undefined);
  const asyncSampled = await headlessSampler.sample(sentinelThreshold, undefined, 1);
  assert.equal(asyncSampled.hidIdleSec, sentinelThreshold);
  assert.equal(asyncSampled.userActive, false);
  assert.equal(asyncSampled.preemptCount, 1);
  const helperSampled = await sampleAsync(sentinelThreshold, undefined, 3, () => undefined);
  assert.equal(helperSampled.hidIdleSec, sentinelThreshold);
  assert.equal(helperSampled.userActive, false);
  assert.equal(helperSampled.preemptCount, 3);

  assert.equal(AGENT_DIALECT_IDS.length, 7);
  assert.deepEqual(resolveDriverCommand("aider", "fix bug"), {
    command: "aider",
    args: ["--message", "fix bug"],
    env: { AIFC_AGENT_DIALECT: "aider", AIFC_PROMPT: "fix bug" },
    script: undefined,
  });
  assert.deepEqual(resolveDriverCommand("antigravity", "ship feature"), {
    command: "agy",
    args: ["-p", "ship feature"],
    env: { AIFC_AGENT_DIALECT: "antigravity", AIFC_PROMPT: "ship feature" },
    script: undefined,
  });

  if (process.platform !== "win32") {
    for (const bin of ["agy", "aider", "dsh"]) {
      writeFileSync(join(home, bin), `#!/bin/sh\necho "${bin} 1.0.0"\n`, { mode: 0o755 });
    }
  }

  const calls: Array<{ url?: string; body?: any }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ url: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/bots" && req.method === "POST") {
      return res.end(
        JSON.stringify({
          ok: true,
          bot: {
            botId: "bot-" + body.slug,
            slug: body.slug,
            name: body.name,
            role: body.role,
            dialect: body.dialect,
            primaryNodeId: body.primaryNodeId,
            soulMd: body.soulMd ?? "# Soul\n",
            memoryMd: "",
            soulRevision: 1,
            memoryRevision: 1,
          },
        }),
      );
    }
    if (req.url === "/api/orchestration/subagents/spawn" && req.method === "POST") {
      return res.end(JSON.stringify({ ok: true, accepted: true }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const gatewayUrl = `http://127.0.0.1:${addr.port}`;

  saveCredentials(
    {
      nodeId: "node-dialects",
      tenantId: "tenant-1",
      nodeToken: "secret-node-tok",
      gatewayHttpUrl: gatewayUrl,
      gatewayWsUrl: `ws://127.0.0.1:${addr.port}/ws/node-bridge`,
      pairedAt: Date.now(),
    },
    home,
  );

  const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));
  const cli = (...args: string[]) =>
    execFileAsync(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        AIFC_NODE_HOME: home,
        PATH: home,
        AIFC_GATEWAY_HTTP_URL: gatewayUrl,
        AIFC_AUTH_TOKEN: "test-jwt",
        AIFC_RUN_ID: "run-7",
        AIFC_DISPATCH_ID: "dsp-parent",
      },
    });

  if (process.platform !== "win32") {
    const { stdout } = await cli("doctor");
    const doc = JSON.parse(stdout);
    assert.deepEqual(doc.dialects, ["antigravity", "aider", "deepseek-harness"]);
  }

  for (const dialect of ["aider", "antigravity", "deepseek-harness"] as const) {
    await cli("bot", "register", "--slug", `bot-${dialect}`, "--name", dialect, "--dialect", dialect, "--token", "test-jwt");
    assert.equal(calls.at(-1)?.body.dialect, dialect);

    await cli("team", "spawn-subagent", "--title", `sub-${dialect}`, "--dialect", dialect);
    assert.equal(calls.at(-1)?.body.dialect, dialect);
  }

  await assert.rejects(
    cli("bot", "register", "--slug", "bot-bad", "--name", "bad", "--dialect", "unknown-cli", "--token", "test-jwt"),
    /Invalid bot dialect/,
  );
  await assert.rejects(
    cli("team", "spawn-subagent", "--title", "sub-bad", "--dialect", "unknown-cli"),
    /Invalid dialect/,
  );
});

test(
  "legacy-to-negotiated isolation, downgrade outbox retention, draining availability recovery, backpressure pacing and disconnect heartbeat safety",
  { timeout: 22000 },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    let unhandled = 0;
    const onUnhandled = () => {
      unhandled++;
    };
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    let holdIdle: (() => void) | undefined;
    let delayNextIdle = false;
    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-compat",
        token: "tok-compat",
        home,
        repos: [root],
        threshold: 60,
        preempt: false,
        maxSlots: 2,
        maxOutbox: 2,
        maxBufferedBytes: 512,
        ackTimeoutMs: 140,
        reconnectBaseDelayMs: 40,
        reconnectMaxDelayMs: 100,
        readIdle: async () => {
          if (delayNextIdle) {
            delayNextIdle = false;
            await new Promise<void>((r) => {
              holdIdle = r;
            });
          }
          return undefined;
        },
      },
      {
        dialects: ["codex"],
        supportsWorktree: true,
        maxConcurrentSlots: 2,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      holdIdle?.();
      stop();
      server.close();
    });

    // 1) Connect to legacy server (no harnessVersion in register_ok) and start an un-negotiated job.
    const [ws1] = (await once(server, "connection")) as [WebSocket];
    const c1 = createFrameCollector(ws1);
    ws1.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    const reg1 = await c1.waitFor((f) => f.type === "node.register");
    assert.equal(reg1.telemetry.hidIdleSec, 60);
    assert.equal(reg1.telemetry.userActive, false);
    ws1.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-compat",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 80,
      }),
    );
    await c1.waitFor((f) => f.type === "node.heartbeat");

    const wtLegacy = (
      await c1.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-old",
        branchName: "feat/old",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    const releaseLegacy = join(wtLegacy.worktreePath, "old.go");
    const startedLegacy = await c1.rpc("dispatch.execute", {
      dispatchId: "d-old",
      runId: "run-compat",
      taskId: "t-old",
      worktreePath: wtLegacy.worktreePath,
      dialect: "codex",
      prompt: "legacy",
      command:
        'echo live > old.txt && while [ ! -f "old.go" ]; do sleep 0.04; done && rm -f old.go',
      sandboxPolicy: createDefaultSandboxPolicy(wtLegacy.worktreePath),
    });
    assert.equal(startedLegacy.ok, true);
    await waitUntil(() => existsSync(join(wtLegacy.worktreePath, "old.txt")));

    // Hold async idle sample mid-heartbeat, disconnect ws1, then resolve sample while disconnected.
    let lateBeatsOnClosedWs = 0;
    delayNextIdle = true;
    await waitUntil(() => holdIdle !== undefined);
    ws1.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "node.heartbeat") lateBeatsOnClosedWs++;
    });
    const conn2Promise = once(server, "connection");
    ws1.terminate();
    holdIdle?.();
    holdIdle = undefined;

    // 2) Reconnect to upgraded Harness v1 server while legacy job d-old is still running.
    const [ws2] = (await conn2Promise) as [WebSocket];
    const c2 = createFrameCollector(ws2);
    ws2.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    const reg2 = (await c2.waitFor((f) => f.type === "node.register")) as NodeRegisterFrame;
    assert.ok(isNodeRegisterFrame(reg2));
    // Legacy un-negotiated job must NOT appear in activeDispatches with leaseToken 0.
    assert.deepEqual(reg2.activeDispatches, []);

    ws2.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-compat",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );
    await c2.waitFor((f) => f.type === "node.heartbeat");

    // Finish legacy job while connected to Harness v1 server -> emitTerminal uses job.negotiated (false), bypassing outbox.
    writeFileSync(releaseLegacy, "ok");
    const legacyDone = await c2.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-old",
    );
    assert.equal(legacyDone.data.eventId, undefined);
    assert.equal(legacyDone.data.leaseToken, undefined);
    assert.equal(legacyDone.data.lastLogSeq, undefined);

    // 3) Run 2 negotiated jobs without ACKing to fill maxOutbox=2 while activeSlots drops back to 0.
    const wtN1 = (
      await c2.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-n1",
        branchName: "feat/n1",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    const wtN2 = (
      await c2.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-n2",
        branchName: "feat/n2",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;

    await c2.rpc("dispatch.execute", {
      dispatchId: "d-n1",
      runId: "run-compat",
      taskId: "t-n1",
      leaseToken: 301,
      worktreePath: wtN1.worktreePath,
      dialect: "codex",
      prompt: "n1",
      command: "echo n1 > n1.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wtN1.worktreePath),
    });
    await c2.rpc("dispatch.execute", {
      dispatchId: "d-n2",
      runId: "run-compat",
      taskId: "t-n2",
      leaseToken: 302,
      worktreePath: wtN2.worktreePath,
      dialect: "codex",
      prompt: "n2",
      command: "echo n2 > n2.txt",
      sandboxPolicy: createDefaultSandboxPolicy(wtN2.worktreePath),
    });

    const doneN1 = await c2.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-n1",
    );
    const doneN2 = await c2.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-n2",
    );

    // Outbox is full (2/2) with 0 active jobs -> heartbeat must advertise draining availability to stop scheduling.
    const drainingBeat = await c2.waitFor(
      (f) => f.type === "node.heartbeat" && f.activeSlots === 0 && f.availability === "draining",
    );
    assert.ok(isNodeHeartbeatFrame(drainingBeat));
    assert.equal(drainingBeat.status, "draining");

    // Probe & cancel remain immediately responsive while outbox is full.
    assert.equal(
      (await c2.rpc("dispatch.probe", { dispatchId: "d-n1" })).result.liveness,
      "confirmed_exited",
    );
    assert.equal((await c2.rpc("dispatch.cancel", { dispatchId: "d-n1" })).result.cancelled, false);

    // 4) Downgrade reconnect to a legacy server (no harnessVersion) MUST NOT delete un-ACKed outbox entries!
    const conn3Promise = once(server, "connection");
    ws2.terminate();
    const [ws3] = (await conn3Promise) as [WebSocket];
    const c3 = createFrameCollector(ws3);
    ws3.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    await c3.waitFor((f) => f.type === "node.register");
    ws3.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-compat",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
      }),
    );
    await c3.waitFor((f) => f.type === "node.heartbeat");

    // Disconnect from downgraded server without ACK, then reconnect back to Harness v1 server.
    const conn4Promise = once(server, "connection");
    ws3.terminate();
    const [ws4] = (await conn4Promise) as [WebSocket];
    const c4 = createFrameCollector(ws4);
    ws4.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    const reg4 = (await c4.waitFor((f) => f.type === "node.register")) as NodeRegisterFrame;
    assert.ok(isNodeRegisterFrame(reg4));
    assert.equal(reg4.availability, "draining");
    assert.deepEqual(
      [...(reg4.activeDispatches ?? [])].sort((a, b) => a.dispatchId.localeCompare(b.dispatchId)),
      [
        { dispatchId: "d-n1", runId: "run-compat", taskId: "t-n1", leaseToken: 301, state: "finishing" },
        { dispatchId: "d-n2", runId: "run-compat", taskId: "t-n2", leaseToken: 302, state: "finishing" },
      ],
    );

    ws4.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-compat",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );

    const replayN1 = await c4.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-n1",
    );
    const replayN2 = await c4.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-n2",
    );
    assert.equal(replayN1.data.eventId, doneN1.data.eventId);
    assert.equal(replayN2.data.eventId, doneN2.data.eventId);

    // ACKing one entry frees outbox capacity below maxOutbox and immediately triggers an idle_ready heartbeat!
    ws4.send(JSON.stringify({ type: "node.event_ack", eventId: doneN1.data.eventId, accepted: true }));
    const recoveredBeat = await c4.waitFor(
      (f) => f.type === "node.heartbeat" && f.availability === "idle_ready",
    );
    assert.ok(isNodeHeartbeatFrame(recoveredBeat));
    assert.equal(recoveredBeat.status, "idle");

    ws4.send(JSON.stringify({ type: "node.event_ack", eventId: doneN2.data.eventId, accepted: true }));
    assert.equal(lateBeatsOnClosedWs, 0);
    assert.equal(unhandled, 0);
  },
);

test(
  "log seq increments from 1 prior to drops and negotiated terminal events report lastLogSeq and truncatedLogChunks",
  { timeout: 22000, skip: process.platform === "win32" },
  async (t) => {
    const { home, root } = repoFixture(t);
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws/node-bridge" });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    let currentIdle = 400;
    const stop = startBridge(
      {
        server: `ws://127.0.0.1:${addr.port}`,
        nodeId: "node-log-ev",
        token: "tok-log-ev",
        home,
        repos: [root],
        threshold: 60,
        preempt: true,
        maxSlots: 1,
        maxLogFramesPerSec: 2,
        readIdle: () => currentIdle,
      },
      {
        dialects: ["codex"],
        supportsWorktree: true,
        maxConcurrentSlots: 1,
        harnessVersion: 1,
        sandboxBackends: [backend],
      },
    );
    t.after(() => {
      stop();
      server.close();
    });

    const [ws] = (await once(server, "connection")) as [WebSocket];
    const client = createFrameCollector(ws);
    const logsByDispatch = new Map<string, Frame[]>();
    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString()) as Frame;
      if (f.type === "event" && f.event === "dispatch.log") {
        const list = logsByDispatch.get(f.data.dispatchId) ?? [];
        list.push(f);
        logsByDispatch.set(f.data.dispatchId, list);
      }
    });

    ws.send(JSON.stringify({ type: "event", event: "node.bridge.ready" }));
    await client.waitFor((f) => f.type === "node.register");
    ws.send(
      JSON.stringify({
        type: "node.register_ok",
        nodeId: "node-log-ev",
        tenantId: "t",
        registeredAt: Date.now(),
        heartbeatIntervalMs: 30000,
        harnessVersion: 1,
      }),
    );
    await client.waitFor((f) => f.type === "node.heartbeat");

    const bigChunkCmd = 'awk \'BEGIN{s="aaaaaaaaaa";for(i=0;i<11;i++)s=s s;printf "%s",s}\'';

    // 1) dispatch.completed: 5 raw chunks -> seq 1 (truncated, sent), seq 2 (sent), seq 3 (oversized, dropped by rate limit), seq 4 (dropped), seq 5 (after 1s window, sent).
    const wt1 = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-ev-ok",
        branchName: "feat/ev-ok",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    await client.rpc("dispatch.execute", {
      dispatchId: "d-ev-ok",
      runId: "run-ev",
      taskId: "t-ev-1",
      leaseToken: 1,
      worktreePath: wt1.worktreePath,
      dialect: "codex",
      prompt: "ev-ok",
      command: [
        bigChunkCmd,
        "sleep 0.08",
        'printf "chunk-two"',
        "sleep 0.08",
        bigChunkCmd,
        "sleep 0.08",
        'printf "chunk-four"',
        "sleep 1.05",
        'printf "chunk-five"',
      ].join(" && "),
      sandboxPolicy: createDefaultSandboxPolicy(wt1.worktreePath),
    });

    const completed = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.completed" && f.data.dispatchId === "d-ev-ok",
    );
    assert.ok(isNodeEventFrame(completed) && completed.event === "dispatch.completed");
    assert.equal(typeof completed.data.lastLogSeq, "number");
    const okLogs = logsByDispatch.get("d-ev-ok") ?? [];
    assert.equal(okLogs[0]?.data.seq, 1);
    assert.equal(okLogs[0]?.data.chunk.length, 16384);
    assert.ok(okLogs.length >= 3, `expected >= 3 transmitted logs, got ${okLogs.length}`);
    assert.ok(
      completed.data.lastLogSeq !== undefined &&
        completed.data.lastLogSeq >= 5 && completed.data.lastLogSeq > okLogs.length,
      `expected lastLogSeq (${completed.data.lastLogSeq}) > transmitted count (${okLogs.length})`,
    );
    assert.equal(completed.data.lastLogSeq, okLogs.at(-1)?.data.seq);
    assert.equal(completed.data.truncatedLogChunks, 1);
    ws.send(JSON.stringify({ type: "node.event_ack", eventId: completed.data.eventId, accepted: true }));

    // 2) dispatch.failed carries lastLogSeq and truncatedLogChunks.
    const wt2 = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-ev-fail",
        branchName: "feat/ev-fail",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    await client.rpc("dispatch.execute", {
      dispatchId: "d-ev-fail",
      runId: "run-ev",
      taskId: "t-ev-2",
      leaseToken: 2,
      worktreePath: wt2.worktreePath,
      dialect: "codex",
      prompt: "ev-fail",
      command: `${bigChunkCmd} && sleep 0.08 && printf "err" >&2 && exit 7`,
      sandboxPolicy: createDefaultSandboxPolicy(wt2.worktreePath),
    });
    const failed = await client.waitFor(
      (f) => f.type === "event" && f.event === "dispatch.failed" && f.data.dispatchId === "d-ev-fail",
    );
    assert.ok(isNodeEventFrame(failed) && failed.event === "dispatch.failed");
    assert.ok(failed.data.lastLogSeq !== undefined && failed.data.lastLogSeq >= 2);
    assert.equal(failed.data.truncatedLogChunks, 1);
    ws.send(JSON.stringify({ type: "node.event_ack", eventId: failed.data.eventId, accepted: true }));

    // 3) node.preempted carries lastLogSeq and truncatedLogChunks.
    const wt3 = (
      await client.rpc("worktree.provision", {
        repoRoot: root,
        dispatchId: "d-ev-pre",
        branchName: "feat/ev-pre",
        baseRef: "main",
        mode: "new-child",
      })
    ).result;
    await client.rpc("dispatch.execute", {
      dispatchId: "d-ev-pre",
      runId: "run-ev",
      taskId: "t-ev-3",
      leaseToken: 3,
      priority: "idle",
      worktreePath: wt3.worktreePath,
      dialect: "codex",
      prompt: "ev-pre",
      command: `${bigChunkCmd} && echo partial > wip.txt && sleep 30`,
      sandboxPolicy: createDefaultSandboxPolicy(wt3.worktreePath),
    });
    await waitUntil(() => existsSync(join(wt3.worktreePath, "wip.txt")));
    currentIdle = 2;

    const preempted = await client.waitFor(
      (f) => f.type === "event" && f.event === "node.preempted" && f.data.dispatchId === "d-ev-pre",
    );
    assert.ok(isNodeEventFrame(preempted) && preempted.event === "node.preempted");
    assert.ok(preempted.data.lastLogSeq !== undefined && preempted.data.lastLogSeq >= 1);
    assert.equal(preempted.data.truncatedLogChunks, 1);
    ws.send(JSON.stringify({ type: "node.event_ack", eventId: preempted.data.eventId, accepted: true }));
  },
);
