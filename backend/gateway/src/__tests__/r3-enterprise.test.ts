import { createServer } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gateway, respond, connect } from "./team-fixture.js";
import { signJwtHs256 } from "../server/auth-middleware.js";

function env(t: TestContext, name: string, value: string) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}
const project = {
  slug: "demo",
  name: "Demo",
  repoUrl: "https://example.invalid/demo.git",
};
function request(base: string) {
  return async (
    path: string,
    body?: unknown,
    token?: string,
    status = 200,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      body: JSON.stringify(body),
      headers: {
        ...headers,
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
    });
    const data = (await response.json()) as any;
    assert.equal(
      response.status,
      status,
      path + " " + JSON.stringify(data.error),
    );
    return data;
  };
}
test("Production SSO, authenticated roles and scoped credentials", async (t) => {
  env(t, "AIFC_ALLOW_DEV_TOKEN", "false");
  env(t, "AIFC_SSO_SHARED_CODE", randomUUID());
  env(t, "AIFC_SSO_CLIENT_SECRET", randomUUID());
  env(t, "AIFC_OIDC_TOKEN_EXCHANGE_URL", "");
  env(t, "AIFC_FEISHU_TOKEN_EXCHANGE_URL", "");
  const { base } = await gateway(t, "production"),
    call = request(base);
  assert.equal(
    (await call("/api/auth/dev-token", {}, undefined, 403)).error.code,
    "DEV_TOKEN_DISABLED_IN_PRODUCTION",
  );
  assert.deepEqual(
    (await call("/api/auth/providers")).providers.map((p: any) => p.enabled),
    [true, true, false],
  );
  await call("/api/auth/me", undefined, undefined, 401);
  await call(
    "/api/auth/sso/exchange",
    { provider: "oidc", code: "sso_bad" },
    undefined,
    401,
  );
  const idToken = signJwtHs256(
    { userId: "u", email: "u@example.invalid", role: "developer" },
    process.env.AIFC_SSO_CLIENT_SECRET!,
  ).token;
  const signed = await call("/api/auth/sso/exchange", {
    provider: "oidc",
    idToken,
    requestedRole: "org_admin",
  });
  assert.equal(signed.user.role, "developer");
  assert.equal(
    (await call("/api/auth/me", undefined, signed.token)).user.email,
    "u@example.invalid",
  );
  const login = async (requestedRole: string) =>
    (
      await call("/api/auth/sso/exchange", {
        provider: "feishu",
        code: process.env.AIFC_SSO_SHARED_CODE,
        requestedRole,
        tenantId: "alpha",
      })
    ).token;
  const admin = await login("org_admin"),
    owner = await login("project_owner"),
    dev = await login("developer"),
    node = await login("node_contributor");
  assert.equal(
    (await call("/api/auth/me", undefined, owner)).user.ssoProvider,
    "feishu",
  );
  env(t, "AIFC_GIT_TOKEN_TEST", randomUUID());
  const p = (
    await call(
      "/api/projects",
      {
        ...project,
        gitProvider: "gitlab",
        gitTokenEnvRef: "AIFC_GIT_TOKEN_TEST",
      },
      owner,
    )
  ).project;
  for (const role of [dev, node])
    assert.equal(
      (await call("/api/projects", project, role, 403)).error.code,
      "FORBIDDEN_ROLE",
    );
  const { code } = await call("/api/nodes/pairing-codes", {}, node);
  await call("/api/nodes/pair", { code, hostname: "test", nodeId: "probe" });
  await call("/api/nodes/probe/revoke", {}, admin);
  await call("/api/nodes/missing/revoke", {}, owner, 403);
  await call("/api/nodes/missing/revoke", {}, admin, 404);
  const url = "/api/projects/" + p.projectId + "/git-credentials/mint";
  await call(url, {}, node, 403);
  const { grant } = await call(url, {}, dev);
  assert.equal(grant.username, "oauth2");
  assert.equal(grant.token, process.env.AIFC_GIT_TOKEN_TEST);
  delete process.env.AIFC_GIT_TOKEN_TEST;
  assert.equal(
    (await call(url, {}, dev, 400)).error.code,
    "GIT_TOKEN_NOT_CONFIGURED",
  );
});
test("Artifact CRUD, dispatch RPC handoff, decision card and daily circuit", async (t) => {
  const { api, orchestration: engine, pair, base } = await gateway(t);
  env(t, "AIFC_GIT_TOKEN_TEST", randomUUID());
  const {
    project: { projectId },
  } = await api("projects", "POST", {
    ...project,
    dailyTokenBudget: 50,
    outboundAllowedDomains: ["example.invalid"],
    gitTokenEnvRef: "AIFC_GIT_TOKEN_TEST",
  });
  const route = "projects/" + projectId + "/artifacts";
  const { artifact } = await api(
    route,
    "POST",
    { kind: "note", content: "文", name: "doc" },
    201,
  );
  await api(route + "/" + artifact.artifactId, "GET", undefined, 404, "beta");
  await api(
    route,
    "POST",
    { kind: "note", name: "big", content: "x".repeat(4 * 1024 * 1024 + 1) },
    413,
  );
  assert.equal(artifact.sizeBytes, 3);
  assert.equal(artifact.sha256.length, 64);
  assert.deepEqual(
    (await api(route + "/" + artifact.artifactId)).artifact,
    artifact,
  );
  await api(route + "/" + artifact.artifactId, "DELETE");
  assert.equal((await api(route)).artifacts.length, 0);
  const frames = respond(await connect(await pair([projectId])));
  const snap = await api("orchestration/runs", "POST", {
    projectId,
    title: "task",
    tasks: [{ title: "stage", preferredDialect: "codex" }],
  });
  const runId = snap.run.runId,
    taskId = snap.tasks[0].taskId;
  const start = (status = 200) =>
    api(
      "orchestration/dispatches",
      "POST",
      { runId, taskId, nodeId: "runner" },
      status,
    );
  const first = (await start()).dispatch;
  assert.equal(frames[0].params.gitAuth.token, process.env.AIFC_GIT_TOKEN_TEST);
  await engine.handleNodeEvent("runner", {
    type: "event",
    event: "node.preempted",
    data: {
      nodeId: "runner",
      dispatchId: first.dispatchId,
      runId,
      taskId,
      reason: "resource_pressure",
      hidIdleSec: 1,
      ts: Date.now(),
      wipPatch: "patch body",
      baseCommitSha: "123",
      uncommittedFiles: ["x"],
    },
  });
  const [wip] = (await api(route + "?kind=wip_patch&runId=" + runId)).artifacts;
  assert.equal(wip.content, "patch body");
  const second = (await start()).dispatch;
  const rpc = frames
    .filter((f) => f.method === "dispatch.execute")
    .at(-1).params;
  assert.equal(rpc.resumeWipPatch.artifactId, wip.artifactId);
  assert.equal(rpc.resumeWipPatch.patch, wip.content);
  assert.equal(rpc.sandboxPolicy.resourceLimits.dailyTokenBudget, 50);
  assert.deepEqual(rpc.sandboxPolicy.outboundPolicy.allowedDomains, [
    "example.invalid",
  ]);
  const data = { runId, taskId, dispatchId: second.dispatchId };
  await engine.handleNodeEvent("runner", {
    type: "event",
    event: "dispatch.needs_you",
    data: { ...data, question: "Proceed?" },
  });
  const item = engine.listNeedsYou("open")[0];
  env(t, "AIFC_FEISHU_VERIFICATION_TOKEN", randomUUID());
  const card = await request(base)("/api/connectors/feishu/card-action", {
    token: process.env.AIFC_FEISHU_VERIFICATION_TOKEN,
    itemId: item.itemId,
    resolution: "approved",
  });
  assert.equal(card.item.status, "resolved");
  await engine.handleNodeEvent("runner", {
    type: "event",
    event: "dispatch.completed",
    data: {
      ...data,
      tokensUsed: 50,
      commitSha: "abcd",
      changedFiles: ["x"],
      gateCommand: "true",
      gatePassed: true,
      sandboxBackend: "process-guarded",
      summary: "done",
      exitCode: 0,
    },
  });
  assert.equal(
    engine.getRunSnapshot(runId)?.tasks[0].pendingWipArtifactId,
    undefined,
  );
  const { usage } = await api("metrics/resource-usage");
  assert.equal(usage.preemptions, 1);
  assert.equal(usage.tokensUsed, 50);
  assert.equal((await start(429)).error.code, "DAILY_BUDGET_EXCEEDED");
  assert.equal(
    (
      await api("metrics/resource-usage/budget", "PUT", {
        dailyTokenBudget: 60,
        tokensUsedDelta: 10,
      })
    ).usage.circuitOpen,
    true,
  );
});
test("Hosted workspace scoped MCP, containment, commit, real push and close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hosted-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  env(t, "AIFC_HOSTED_WORKSPACE_ROOT", root);
  const { api, base, path } = await gateway(t);
  const dir = dirname(path),
    repo = join(dir, "origin.git"),
    seed = join(dir, "seed");
  mkdirSync(seed);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: seed,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  writeFileSync(join(seed, "README"), "base");
  git("add", "README");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "base",
  );
  git("clone", "--bare", seed, repo);
  const {
    project: { projectId },
  } = await api("projects", "POST", {
    ...project,
    repoUrl: pathToFileURL(repo).href,
    defaultGateCommand: "echo verified",
  });
  const route = "projects/" + projectId + "/hosted-workspaces";
  await api(route, "POST", { branchName: "main" }, 400);
  const {
    workspace: w,
    mcpToken,
    mcpEndpointPath: url,
  } = await api(route, "POST", {}, 201);
  const call = request(base);
  await call(url, {}, undefined, 401);
  await call(url + "x", {}, mcpToken, 403);
  await call("/api/auth/me", undefined, mcpToken, 401);
  const rpc = async (method: string, params?: unknown) =>
    call(url, { jsonrpc: "2.0", id: 1, method, params }, mcpToken);
  const tool = async (name: string, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    assert.ok(!r.error, r.error?.message);
    return r.result.structuredContent;
  };
  assert.equal((await rpc("initialize")).result.protocolVersion, "2024-11-05");
  assert.equal((await rpc("tools/list")).result.tools.length, 9);
  const file = "src/demo.txt";
  await tool("fs_write", { path: file, content: "unique-marker" });
  assert.equal(
    (await tool("fs_read", { path: file })).content,
    "unique-marker",
  );
  const tree = join(root, "worktrees", w.workspaceId);
  symlinkSync(dir, join(tree, "outside"));
  for (const path of [
    "../x",
    ".git",
    ".aifc-runtime/x",
    "outside/gateway.sqlite",
  ])
    assert.ok(
      (await rpc("tools/call", { name: "fs_read", arguments: { path } })).error,
    );
  assert.equal(
    (await tool("code_search", { pattern: "unique-marker" })).matches.length,
    1,
  );
  assert.equal((await tool("run_gate")).exitCode, 0);
  assert.match((await tool("git_status")).status, /src/);
  const { commitSha } = await tool("git_commit", { message: "hosted change" });
  await tool("git_publish_branch");
  assert.equal(git("--git-dir", repo, "rev-parse", w.branchName), commitSha);
  await api(route + "/" + w.workspaceId, "DELETE");
  assert.ok(!existsSync(tree));
});
test("Raw webhook HMAC, Feishu binding, metrics and retired endpoints", async (t) => {
  const { api, base } = await gateway(t),
    call = request(base);
  const secret = randomUUID();
  env(t, "AIFC_WEBHOOK_TEST", secret);
  env(t, "AIFC_FEISHU_VERIFICATION_TOKEN", secret);
  const {
    project: { projectId },
  } = await api("projects", "POST", {
    ...project,
    webhookSecretEnvRef: "AIFC_WEBHOOK_TEST",
  });
  const url = "/api/connectors/webhook/" + projectId,
    body = { goal: "review" };
  assert.equal(
    (await call(url, body, undefined, 401)).error.code,
    "INVALID_WEBHOOK_SIGNATURE",
  );
  const receipt = await call(url, body, undefined, 201, {
    "X-AIFC-Signature":
      "sha256=" +
      createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex"),
  });
  assert.ok(receipt.plannedTaskCount > 0);
  const events = "/api/connectors/feishu/events";
  assert.deepEqual(await call(events, { challenge: "hello" }), {
    challenge: "hello",
  });
  await call(events, {}, undefined, 401);
  const { bot } = await api("bots", "POST", {
    name: "Dev",
    slug: "dev",
    role: "specialist",
    dialect: "codex",
  });
  await api("projects/" + projectId + "/bots", "POST", { botId: bot.botId });
  const result = await call(events, {
    header: { token: secret },
    event: {
      message: { content: JSON.stringify({ text: "@bot:dev review" }) },
    },
  });
  assert.equal(result.projectId, projectId);
  assert.ok(result.plannedTaskCount > 0);
  env(t, "AIFC_METRICS_TOKEN", secret);
  await call("/metrics", undefined, undefined, 401);
  const response = await fetch(base + "/metrics", {
    headers: { Authorization: "Bearer " + secret },
  });
  assert.match(response.headers.get("content-type")!, /version=0.0.4/);
  const text = await response.text();
  assert.match(text, /aifc_orchestration_runs_total 2/);
  assert.match(text, /aifc_orchestration_tasks_total\{status="ready"\} \d+/);
  for (const path of ["wallet", "payment/status", "orders", "reviews"])
    assert.equal(
      (await call("/api/" + path, undefined, undefined, 410)).error.code,
      "DEPRECATED_ENDPOINT",
    );
});

test("Upstream SSO exchange trusts the provider identity and forwards redirectUri", async (t) => {
  let received: unknown;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = JSON.parse(Buffer.concat(chunks).toString());
    res.end(
      JSON.stringify({
        userId: "identity",
        tenantId: "trusted",
        role: "node_contributor",
        displayName: "Test",
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    upstream.close();
  });
  const addr = upstream.address();
  assert.ok(addr && typeof addr !== "string");
  env(t, "AIFC_FEISHU_TOKEN_EXCHANGE_URL", "http://127.0.0.1:" + addr.port);
  const { base } = await gateway(t, "production");
  const code = randomUUID(),
    redirectUri = "https://example.invalid/callback";
  const { user } = await request(base)("/api/auth/sso/exchange", {
    provider: "feishu",
    code,
    redirectUri,
    tenantId: "ignored",
    requestedRole: "org_admin",
  });
  assert.deepEqual(received, { code, redirectUri });
  assert.equal(user.tenantId, "trusted");
  assert.equal(user.role, "node_contributor");
});
