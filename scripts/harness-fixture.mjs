// Shared, disposable gateway and Git fixtures for test:harness and test:harness:live.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { signJwtHs256 } from "../backend/gateway/dist/server/auth-middleware.js";

export const cli = fileURLToPath(new URL("../client/node-cli/dist/cli.js", import.meta.url));

export function isolatedBuild(dir, pkg) {
  // The gateway locates .env.local and .env relative to its module, independently
  // of cwd and HOME. Keep that root private, sharing only installed dependencies.
  const source = fileURLToPath(new URL("../" + pkg + "/", import.meta.url));
  const target = join(dir, "isolated", pkg);
  mkdirSync(target, { recursive: true });
  cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });
  writeFileSync(join(target, "package.json"), '{"type":"module"}\n');
  symlinkSync(join(source, "node_modules"), join(target, "node_modules"), "dir");
  return join(target, "dist");
}

export async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function eventually(read, predicate, message, timeout = 15_000) {
  const until = Date.now() + timeout;
  do {
    const result = await read();
    if (predicate(result)) return result;
    await delay(75);
  } while (Date.now() < until);
  assert.fail(message);
}

export async function stop(child) {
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


export async function harness(t) {
  // Keep Unix socket paths short and give the macOS sandbox a disposable HOME.
  const dir = realpathSync(mkdtempSync("/tmp/aifc-harness-qa-"));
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
  const gateway = join(isolatedBuild(dir, "backend/gateway"), "index.js");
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

  const secret = randomUUID();
  const token = signJwtHs256({}, secret).token;
  const env = { HOME: dir, PATH: "/usr/bin:/bin", TMPDIR: dir, LANG: "C" };
  const launch = (executable, args, extra) => {
    const child = spawn(executable, args, {
      env: { ...env, ...extra }, cwd: dir, stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", (text) => { tail = (tail + text).slice(-2048); });
    child.on("exit", code => {
      if (!code) return;
      for (const [key, value] of Object.entries(extra)) {
        if (value && /TOKEN|SECRET|DATABASE_URL/.test(key)) tail = tail.replaceAll(value, "[private]");
      }
      t.diagnostic("Child exited with " + code + " " + tail);
    });
    return child;
  };
  const boot = (file, args, extra) => launch(process.execPath, [file, ...args], extra);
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
  const startGateway = async (extra = {}) => {
    const child = boot(gateway, [], {
      DATABASE_URL: databaseUrl, NODE_ENV: "production", PORT: String(selectedPort), AIFC_SEED_SHOWCASE: "false",
      AIFC_AUTH_MODE: "enforce", AIFC_JWT_SECRET: secret, AIFC_PUBLIC_GATEWAY_URL: base, ...extra,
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

  return { dir, repo, selectedPort, base, env, secret, token, api, git, boot, launch, startGateway };
}
