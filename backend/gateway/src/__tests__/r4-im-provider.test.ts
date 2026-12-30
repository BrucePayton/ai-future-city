import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import WebSocket, { WebSocketServer } from "ws";

import type { NodeSummary } from "@aifc/protocol";
import { pickBestNode, scoreNodeForTask } from "../collaboration/scheduler.js";
import { ImChannelStore } from "../db/im-channel-store.js";
import { validateSafeExternalUrl } from "../im/adapter.js";
import {
  computeFeishuSignature,
  decryptFeishuPayload,
  encryptFeishuPayload,
} from "../im/feishu-adapter.js";
import {
  computeWeComSignature,
  decryptWeComPayload,
  encryptWeComPayload,
  pkcs7Pad32,
  pkcs7Unpad32,
} from "../im/wecom-adapter.js";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { realtimeEvents } from "../services/realtime-events.js";
import { connect, gateway, respond } from "./team-fixture.js";

function withEnv(t: TestContext, name: string, value: string): void {
  const prev = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  });
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.ok(await predicate(), "Timed out waiting for condition");
}

test("SSRF URL guard, plaintext secret rejection, envRef redaction and RBAC enforcement", async (t) => {
  // 1. SSRF validation: wss:// masked as https://, rejects private & cloud metadata IPs
  assert.equal(
    validateSafeExternalUrl("https://open.feishu.cn/"),
    "https://open.feishu.cn",
  );
  assert.equal(
    validateSafeExternalUrl("wss://openws.work.weixin.qq.com/", {
      allowWs: true,
    }),
    "wss://openws.work.weixin.qq.com",
  );
  for (const unsafe of [
    "http://open.feishu.cn",
    "https://169.254.169.254/latest/meta-data",
    "https://100.100.100.200/latest/meta-data",
    "https://metadata.google.internal/computeMetadata/v1",
    "https://[::ffff:169.254.169.254]/",
    "https://[fd00:ec2::254]/",
    "https://127.0.0.1:8080",
    "https://10.0.0.8/api",
    "https://192.168.1.10/api",
    "https://172.20.0.1/api",
    "https://internal.service.local",
    "https://user:pass@open.feishu.cn",
  ]) {
    assert.throws(
      () => validateSafeExternalUrl(unsafe),
      /ProjectError|400|SSRF|Insecure|Blocked|credentials/i,
      `Expected SSRF guard to reject ${unsafe}`,
    );
  }
  assert.throws(() =>
    validateSafeExternalUrl("wss://169.254.169.254/ws", { allowWs: true }),
  );
  assert.throws(() =>
    validateSafeExternalUrl("wss://10.10.1.2/ws", { allowWs: true }),
  );

  // 2. Plaintext secret rejection, envRef redaction, and RBAC role checks
  const { api, base } = await gateway(t);
  const secretVal = "top-secret-never-leak-" + randomUUID();
  withEnv(t, "AIFC_R4_TEST_SECRET", secretVal);

  // Reject plaintext secret fields & invalid envRef patterns
  await api(
    "im/channels",
    "POST",
    {
      platform: "feishu",
      name: "Bad Channel",
      appId: "cli_bad",
      appSecret: secretVal,
    },
    400,
  );
  await api(
    "im/channels",
    "POST",
    {
      platform: "feishu",
      name: "Bad EnvRef",
      appId: "cli_bad",
      appSecretEnvRef: "KEY=VALUE",
    },
    400,
  );
  await api(
    "providers",
    "POST",
    {
      appType: "claude",
      name: "Bad Provider",
      baseUrl: "https://api.anthropic.com",
      apiKey: secretVal,
    },
    400,
  );
  await api(
    "providers",
    "POST",
    {
      appType: "claude",
      name: "Smuggled ExtraEnv",
      baseUrl: "https://api.anthropic.com",
      extraEnv: { ANTHROPIC_API_KEY: secretVal },
    },
    400,
  );
  // Non-local providerType must reject loopback HTTP
  await api(
    "providers",
    "POST",
    {
      appType: "claude",
      name: "SSRF Official Loopback",
      providerType: "official",
      baseUrl: "http://127.0.0.1:8080",
    },
    400,
  );

  // Valid envRef stores reference name only; response has zero plaintext secret leak
  const createdChannel = await api("im/channels", "POST", {
    platform: "feishu",
    name: "Safe Feishu",
    appId: "cli_safe_01",
    appSecretEnvRef: "AIFC_R4_TEST_SECRET",
    encryptKeyEnvRef: "AIFC_R4_UNSET_ENCRYPT_KEY",
  });
  assert.equal(createdChannel.channel.appSecretEnvRef, "AIFC_R4_TEST_SECRET");
  assert.equal(createdChannel.channel.hasAppSecret, true);
  assert.equal(createdChannel.channel.hasEncryptKey, false);
  assert.ok(!JSON.stringify(createdChannel).includes(secretVal));

  // RBAC: developer can GET channels/providers (`project:read`), cannot POST (`project:write`)
  const jwtSecret = "r1-test-secret";
  const devToken = signJwtHs256(
    { userId: "dev-1", tenantId: "alpha", role: "developer" },
    jwtSecret,
  ).token;
  const ownerToken = signJwtHs256(
    { userId: "owner-1", tenantId: "alpha", role: "project_owner" },
    jwtSecret,
  ).token;

  const getResp = await fetch(`${base}/api/im/channels`, {
    headers: { Authorization: `Bearer ${devToken}` },
  });
  assert.equal(getResp.status, 200);

  const devPostResp = await fetch(`${base}/api/im/channels`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${devToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      platform: "feishu",
      name: "Dev Forbidden",
      appId: "cli_dev",
    }),
  });
  assert.equal(devPostResp.status, 403);
  assert.equal(((await devPostResp.json()) as any).error.code, "FORBIDDEN_ROLE");

  const ownerPostResp = await fetch(`${base}/api/providers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      appType: "claude",
      name: "Owner Allowed",
      baseUrl: "https://api.anthropic.com",
      apiKeyEnvRef: "AIFC_R4_TEST_SECRET",
    }),
  });
  assert.equal(ownerPostResp.status, 200);
  const ownerJson = await ownerPostResp.json();
  assert.ok(!JSON.stringify(ownerJson).includes(secretVal));
});

test("Feishu webhook encryption, signature, 5-min dedup, CardKit 300ms throttle, slash commands, card-action and SDK WSClient longconn", async (t) => {
  withEnv(t, "AIFC_ALLOW_IM_LOOPBACK", "1");
  const appSecret = "feishu_secret_" + randomUUID();
  const verifyToken = "feishu_vtoken_" + randomUUID();
  const encryptKey = "feishu_enckey_" + randomUUID();
  withEnv(t, "AIFC_TEST_FEISHU_SECRET", appSecret);
  withEnv(t, "AIFC_TEST_FEISHU_TOKEN", verifyToken);
  withEnv(t, "AIFC_TEST_FEISHU_ENCRYPT", encryptKey);

  // Mock Feishu Open Platform HTTP + WS endpoint (including @larksuiteoapi/node-sdk /callback/ws/endpoint)
  const feishuCalls: Array<{ method: string; url: string; body: any }> = [];
  const wsConnections = new Set<WebSocket>();
  const mockFeishuWss = new WebSocketServer({ noServer: true });
  mockFeishuWss.on("connection", (ws) => {
    wsConnections.add(ws);
    ws.on("close", () => wsConnections.delete(ws));
  });

  let mockPort = 0;
  const mockFeishuServer = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? "/";
      const body =
        req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
          ? await readJsonBody(req)
          : {};
      feishuCalls.push({ method: req.method ?? "GET", url, body });
      res.setHeader("Content-Type", "application/json");

      if (url === "/open-apis/auth/v3/tenant_access_token/internal") {
        if (body.app_secret !== appSecret) {
          res.end(JSON.stringify({ code: 10014, msg: "invalid app_secret" }));
          return;
        }
        res.end(
          JSON.stringify({
            code: 0,
            tenant_access_token: "t-mock-feishu-token",
            expire: 7200,
          }),
        );
        return;
      }
      if (url === "/open-apis/bot/v3/info") {
        res.end(
          JSON.stringify({
            code: 0,
            bot: { open_id: "ou_bot_aifc", app_name: "AIFC Feishu Bot" },
          }),
        );
        return;
      }
      if (url === "/open-apis/cardkit/v1/cards") {
        res.end(
          JSON.stringify({
            code: 0,
            data: { card_id: `cardkit_${feishuCalls.length}` },
          }),
        );
        return;
      }
      if (url.includes("/open-apis/cardkit/v1/cards/")) {
        res.end(JSON.stringify({ code: 0, data: {} }));
        return;
      }
      if (url.startsWith("/open-apis/im/v1/messages")) {
        res.end(
          JSON.stringify({
            code: 0,
            data: { message_id: `om_reply_${feishuCalls.length}` },
          }),
        );
        return;
      }
      if (url === "/callback/ws/endpoint") {
        res.end(
          JSON.stringify({
            code: 0,
            msg: "ok",
            data: {
              URL: `ws://127.0.0.1:${mockPort}/feishu-ws?device_id=dev1&service_id=1`,
              ClientConfig: {
                PingInterval: 60,
                ReconnectCount: 2,
                ReconnectInterval: 1,
                ReconnectNonce: 0,
              },
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    },
  );
  mockFeishuServer.on("upgrade", (req, socket, head) => {
    mockFeishuWss.handleUpgrade(req, socket, head, (ws) => {
      mockFeishuWss.emit("connection", ws, req);
    });
  });
  mockFeishuServer.listen(0, "127.0.0.1");
  await once(mockFeishuServer, "listening");
  t.after(() => {
    for (const ws of wsConnections) ws.terminate();
    mockFeishuWss.close();
    mockFeishuServer.close();
  });
  const addr = mockFeishuServer.address();
  assert.ok(addr && typeof addr !== "string");
  mockPort = addr.port;
  const mockApiBase = `http://127.0.0.1:${mockPort}`;

  const { api, base, orchestration, pair } = await gateway(t);

  // Set up project + expert bots + online node
  const {
    project: { projectId },
  } = await api("projects", "POST", {
    slug: "feishu-proj",
    name: "Feishu Project",
    repoUrl: "https://example.invalid/feishu-proj.git",
  });
  const { bot: leadBot } = await api("bots", "POST", {
    name: "Backend Lead",
    slug: "backend-lead",
    role: "specialist",
    dialect: "codex",
  });
  const { bot: altBot } = await api("bots", "POST", {
    name: "QA Specialist",
    slug: "qa-spec",
    role: "specialist",
    dialect: "codex",
  });
  await api(`projects/${projectId}/bots`, "POST", { botId: leadBot.botId });
  await api(`projects/${projectId}/bots`, "POST", { botId: altBot.botId });

  // Create Feishu webhook channel
  const { channel } = await api("im/channels", "POST", {
    platform: "feishu",
    name: "研发飞书协同",
    projectId,
    connectionMode: "webhook",
    sessionMode: "thread",
    apiBaseUrl: mockApiBase,
    appId: "cli_feishu_test",
    appSecretEnvRef: "AIFC_TEST_FEISHU_SECRET",
    verificationTokenEnvRef: "AIFC_TEST_FEISHU_TOKEN",
    encryptKeyEnvRef: "AIFC_TEST_FEISHU_ENCRYPT",
    streamOutputEnabled: true,
  });

  // Connectivity probe (`POST /api/im/channels/:channelId/test`)
  const probe = await api(`im/channels/${channel.channelId}/test`, "POST", {});
  assert.equal(probe.ok, true);
  assert.equal(probe.authenticated, true);
  assert.equal(probe.botOpenId, "ou_bot_aifc");

  // AES-256-CBC round-trip & encrypted url_verification
  const challengePlain = JSON.stringify({
    type: "url_verification",
    token: verifyToken,
    challenge: "challenge_xyz_123",
  });
  const encryptedChallenge = encryptFeishuPayload(challengePlain, encryptKey);
  assert.equal(decryptFeishuPayload(encryptedChallenge, encryptKey), challengePlain);

  const webhookUrl = `${base}/api/im/webhooks/${channel.channelId}`;
  const verifyResp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ encrypt: encryptedChallenge }),
  });
  assert.equal(verifyResp.status, 200);
  assert.deepEqual(await verifyResp.json(), { challenge: "challenge_xyz_123" });

  // Bad verification token -> 401
  const badVerify = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "url_verification",
      token: "wrong_token",
      challenge: "abc",
    }),
  });
  assert.equal(badVerify.status, 401);

  // Send encrypted im.message.receive_v1 with valid x-lark-signature
  const eventPayload = {
    schema: "2.0",
    header: {
      event_id: "ev_feishu_001",
      event_type: "im.message.receive_v1",
      token: verifyToken,
    },
    event: {
      sender: {
        sender_type: "user",
        sender_id: { open_id: "ou_user_alice" },
      },
      message: {
        message_id: "om_msg_001",
        root_id: "om_root_thread_01",
        chat_id: "oc_group_01",
        chat_type: "group",
        message_type: "text",
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_aifc" } }],
        content: JSON.stringify({
          text: "@_user_1 @bot:backend-lead 修复登录超时问题",
        }),
      },
    },
  };
  const rawBodyStr = JSON.stringify({
    encrypt: encryptFeishuPayload(JSON.stringify(eventPayload), encryptKey),
  });
  const ts = "1767075000";
  const nonce = "nonce_001";
  const validSig = computeFeishuSignature(ts, nonce, encryptKey, rawBodyStr);

  // Tampered signature rejected
  const tamperedResp = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": "deadbeef",
    },
    body: rawBodyStr,
  });
  assert.equal(tamperedResp.status, 401);

  // Valid signed & encrypted webhook -> immediate 200 ACK
  const okResp = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": validSig,
    },
    body: rawBodyStr,
  });
  assert.equal(okResp.status, 200);

  // Wait for async background Run creation & CardKit streaming card start
  await waitFor(async () => {
    const { sessions } = await api(`im/sessions?channelId=${channel.channelId}`);
    return sessions.length === 1 && Boolean(sessions[0].activeStreamCardId);
  });

  const { sessions } = await api(`im/sessions?channelId=${channel.channelId}`);
  assert.equal(sessions.length, 1);
  const boundSession = sessions[0];
  assert.equal(boundSession.threadId, "om_root_thread_01");
  assert.equal(boundSession.botSlug, "backend-lead");
  assert.ok(boundSession.activeStreamCardId?.startsWith("cardkit_"));

  // Duplicate event_id within 5 minutes is idempotently deduplicated
  const dupResp = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": validSig,
    },
    body: rawBodyStr,
  });
  assert.equal(dupResp.status, 200);
  assert.equal(((await dupResp.json()) as any).deduplicated, true);
  assert.equal(orchestration.listRuns(undefined, projectId).length, 1);

  // Verify 5-minute TTL dedup expiration logic in ImChannelStore
  const memDedupStore = new ImChannelStore(":memory:");
  await memDedupStore.init();
  t.after(() => memDedupStore.close());
  assert.equal(await memDedupStore.claimMessageDedup("ch1", "ev1", 300_000, 1_000), true);
  assert.equal(await memDedupStore.claimMessageDedup("ch1", "ev1", 300_000, 200_000), false);
  assert.equal(await memDedupStore.claimMessageDedup("ch1", "ev1", 300_000, 301_001), true);

  // Connect real mock execution node and start dispatch on the Run
  const nodeWs = await connect(await pair([projectId], "feishu-runner"));
  respond(nodeWs);
  const snapBefore = orchestration.getRunSnapshot(boundSession.runId)!;
  const readyTask = snapBefore.tasks.find((task) => task.status === "ready")!;
  const started = await api("orchestration/dispatches", "POST", {
    runId: boundSession.runId,
    taskId: readyTask.taskId,
    nodeId: "feishu-runner",
  });

  // Burst 5 dispatch.log chunks -> verify 300ms CardKit stream throttling coalesces bursts
  const streamPutCountBefore = feishuCalls.filter((c) =>
    c.url.includes("/elements/md_stream/content"),
  ).length;
  for (let i = 1; i <= 5; i++) {
    realtimeEvents.broadcastTo(
      "dispatch.log",
      {
        runId: boundSession.runId,
        dispatchId: started.dispatch.dispatchId,
        taskId: readyTask.taskId,
        stream: "stdout",
        chunk: `step ${i} compiling...\n`,
        seq: i,
        ts: Date.now(),
      },
      "alpha",
    );
  }
  await new Promise((r) => setTimeout(r, 60));
  const immediatePuts =
    feishuCalls.filter((c) => c.url.includes("/elements/md_stream/content"))
      .length - streamPutCountBefore;
  assert.equal(
    immediatePuts,
    1,
    "Burst within 300ms window must trigger at most 1 immediate CardKit PUT",
  );
  // Wait for trailing 300ms throttle flush
  await waitFor(
    () =>
      feishuCalls.filter((c) => c.url.includes("/elements/md_stream/content"))
        .length -
        streamPutCountBefore >=
      2,
  );

  // Trigger dispatch.needs_you -> verify outbound NeedsYou group card & card-action resolution
  const repliesBeforeNy = feishuCalls.filter((c) =>
    c.url.startsWith("/open-apis/im/v1/messages/"),
  ).length;
  await orchestration.handleNodeEvent("feishu-runner", {
    type: "event",
    event: "dispatch.needs_you",
    data: {
      runId: boundSession.runId,
      taskId: readyTask.taskId,
      dispatchId: started.dispatch.dispatchId,
      question: "Allow DB migration?",
      options: ["approved", "rejected"],
    },
  });
  await waitFor(
    () =>
      feishuCalls.filter((c) => c.url.startsWith("/open-apis/im/v1/messages/"))
        .length > repliesBeforeNy,
  );
  const openNy = orchestration
    .listNeedsYou("open")
    .find((n) => n.runId === boundSession.runId)!;
  assert.ok(openNy);

  const cardActionResp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      header: {
        event_id: "ev_card_act_01",
        event_type: "card.action.trigger",
        token: verifyToken,
      },
      event: {
        operator: { open_id: "ou_user_alice" },
        action: {
          value: {
            itemId: openNy.itemId,
            resolution: "approved",
          },
        },
      },
    }),
  });
  assert.equal(cardActionResp.status, 200);
  const cardJson = (await cardActionResp.json()) as any;
  assert.equal(cardJson.item.status, "resolved");

  // Slash commands in same thread: `/status`, `/bot qa-spec`, `/stop`, `/clear`
  const sendSlash = async (cmdText: string, idx: number) => {
    const resp = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        header: {
          event_id: `ev_slash_${idx}`,
          event_type: "im.message.receive_v1",
          token: verifyToken,
        },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_user_alice" } },
          message: {
            message_id: `om_slash_${idx}`,
            root_id: "om_root_thread_01",
            chat_id: "oc_group_01",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: cmdText }),
          },
        },
      }),
    });
    assert.equal(resp.status, 200);
  };

  const countBeforeStatus = feishuCalls.length;
  await sendSlash("/status", 1);
  await waitFor(() => feishuCalls.length > countBeforeStatus);

  await sendSlash("/bot qa-spec", 2);
  await waitFor(async () => {
    const s = (await api(`im/sessions?channelId=${channel.channelId}`)).sessions[0];
    return s?.botSlug === "qa-spec";
  });

  await sendSlash("/stop", 3);
  await waitFor(() => {
    const snap = orchestration.getRunSnapshot(boundSession.runId)!;
    const d = snap.dispatches.find((x) => x.dispatchId === started.dispatch.dispatchId);
    return d?.status === "exited";
  });

  await sendSlash("/clear", 4);
  await waitFor(async () => {
    const list = (await api(`im/sessions?channelId=${channel.channelId}`)).sessions;
    return list.length === 0;
  });

  // Official `@larksuiteoapi/node-sdk` `WSClient` longconn lifecycle (start, reconnect, delete)
  const { channel: longConnCh } = await api("im/channels", "POST", {
    platform: "feishu",
    name: "飞书长连接通道",
    projectId,
    connectionMode: "longconn",
    apiBaseUrl: mockApiBase,
    appId: "cli_a6f01234567890ab",
    appSecretEnvRef: "AIFC_TEST_FEISHU_SECRET",
    status: "active",
  });
  await waitFor(() => wsConnections.size >= 1);
  assert.ok(
    feishuCalls.some((c) => c.url === "/callback/ws/endpoint"),
    "WSClient must negotiate endpoint via /callback/ws/endpoint",
  );
  assert.equal(longConnCh.status, "active");

  const reconnected = await api(
    `im/channels/${longConnCh.channelId}/reconnect`,
    "POST",
    {},
  );
  assert.equal(reconnected.connected, true);
  assert.ok(typeof reconnected.channel.lastConnectedAt === "number");

  await api(`im/channels/${longConnCh.channelId}`, "DELETE");
  await waitFor(() => wsConnections.size === 0);

  // Settled Run finalizes active CardKit stream (`streaming_mode: false`)
  const settleEvent = {
    schema: "2.0",
    header: {
      event_id: "ev_feishu_settle_01",
      event_type: "im.message.receive_v1",
      token: verifyToken,
    },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_bob" } },
      message: {
        message_id: "om_msg_settle_01",
        root_id: "om_root_settle_01",
        chat_id: "oc_group_01",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "@bot:backend-lead 生成结项PR卡片" }),
      },
    },
  };
  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settleEvent),
  });
  await waitFor(async () => {
    const list = (await api(`im/sessions?channelId=${channel.channelId}`)).sessions;
    return list.length === 1 && Boolean(list[0].activeStreamCardId);
  });
  const [settleSession] = (await api(`im/sessions?channelId=${channel.channelId}`))
    .sessions;
  const settleSnap = orchestration.getRunSnapshot(settleSession.runId)!;
  for (const task of settleSnap.tasks) {
    const disp = (
      await api("orchestration/dispatches", "POST", {
        runId: settleSession.runId,
        taskId: task.taskId,
        nodeId: "feishu-runner",
      })
    ).dispatch;
    await orchestration.handleNodeEvent("feishu-runner", {
      type: "event",
      event: "dispatch.completed",
      data: {
        runId: settleSession.runId,
        taskId: task.taskId,
        dispatchId: disp.dispatchId,
        commitSha: "abcdef123456",
        changedFiles: ["src/login.ts"],
        gateCommand: "pnpm test",
        gatePassed: true,
        sandboxBackend: "process-guarded",
        summary: "Fixed login timeout",
        exitCode: 0,
      },
    });
  }
  await waitFor(() =>
    feishuCalls.some(
      (c) =>
        c.method === "PATCH" &&
        c.url.includes(`/open-apis/cardkit/v1/cards/${settleSession.activeStreamCardId}/settings`),
    ),
  );
});

test("WeCom dual-mode adapter: PKCS7(32), GET echostr, encrypted stream refresh & WebSocket longconn", async (t) => {
  withEnv(t, "AIFC_ALLOW_IM_LOOPBACK", "1");
  const wecomToken = "wecom_tok_" + randomUUID().slice(0, 8);
  const encodingAesKey = randomBytes(32).toString("base64").replace(/=+$/, "");
  const wecomBotSecret = "wecom_bot_sec_" + randomUUID();
  const corpId = "ww9876543210abcdef";
  withEnv(t, "AIFC_TEST_WECOM_TOKEN", wecomToken);
  withEnv(t, "AIFC_TEST_WECOM_AES_KEY", encodingAesKey);
  withEnv(t, "AIFC_TEST_WECOM_SECRET", wecomBotSecret);

  // 1. Verify 32-byte PKCS#7 padding & WXBizMsgCrypt round-trip across boundary lengths
  for (const size of [0, 1, 15, 16, 31, 32, 64, 100]) {
    const raw = Buffer.alloc(size, 0x61);
    const padded = pkcs7Pad32(raw);
    assert.equal(padded.length % 32, 0);
    assert.deepEqual(pkcs7Unpad32(padded), raw);
  }
  const encryptedSample = encryptWeComPayload("hello-wecom-企微", encodingAesKey, corpId);
  const decryptedSample = decryptWeComPayload(encryptedSample, encodingAesKey, [corpId]);
  assert.equal(decryptedSample.message, "hello-wecom-企微");
  assert.equal(decryptedSample.receiveId, corpId);
  assert.throws(
    () => decryptWeComPayload(encryptedSample, encodingAesKey, ["ww_other_corp"]),
    { code: "WECOM_CORPID_MISMATCH" },
  );

  const { api, base, orchestration } = await gateway(t);
  const {
    project: { projectId },
  } = await api("projects", "POST", {
    slug: "wecom-proj",
    name: "WeCom Project",
    repoUrl: "https://example.invalid/wecom-proj.git",
  });

  // 2. WeCom Webhook mode (`echostr` GET + encrypted POST + `msgtype="stream"` refresh)
  const { channel: webhookCh } = await api("im/channels", "POST", {
    platform: "wecom",
    name: "企微研发Webhook机器人",
    projectId,
    connectionMode: "webhook",
    sessionMode: "user",
    appId: "aibot_wecom_01",
    corpId,
    verificationTokenEnvRef: "AIFC_TEST_WECOM_TOKEN",
    encryptKeyEnvRef: "AIFC_TEST_WECOM_AES_KEY",
    streamOutputEnabled: true,
  });

  const webhookUrl = `${base}/api/im/webhooks/${webhookCh.channelId}`;
  const echoPlain = "echostr_verify_" + randomUUID();
  const echoEncrypted = encryptWeComPayload(echoPlain, encodingAesKey, corpId);
  const ts = "1767076000";
  const nonce = "wc_nonce_1";
  const echoSig = computeWeComSignature(wecomToken, ts, nonce, echoEncrypted);

  // Invalid signature rejected
  const badEcho = await fetch(
    `${webhookUrl}?msg_signature=bad&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echoEncrypted)}`,
  );
  assert.equal(badEcho.status, 401);

  // Valid GET echostr returns plain text decrypted echostr
  const okEcho = await fetch(
    `${webhookUrl}?msg_signature=${echoSig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echoEncrypted)}`,
  );
  assert.equal(okEcho.status, 200);
  assert.equal(await okEcho.text(), echoPlain);

  // Encrypted inbound WeCom Intelligent Bot text message
  const inboundMsgJson = JSON.stringify({
    msgid: "wc_msg_1001",
    aibotid: "aibot_wecom_01",
    chatid: "wc_chat_dev",
    chattype: "group",
    from: { userid: "zhangsan" },
    msgtype: "text",
    text: { content: "@研发助手 优化订单查询索引" },
    quote: {
      msgid: "wc_quote_01",
      msgtype: "text",
      text: { content: "慢查询耗时 3.2s" },
    },
  });
  const msgEnc = encryptWeComPayload(inboundMsgJson, encodingAesKey, corpId);
  const msgSig = computeWeComSignature(wecomToken, ts, nonce, msgEnc);

  const postResp = await fetch(
    `${webhookUrl}?msg_signature=${msgSig}&timestamp=${ts}&nonce=${nonce}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ encrypt: msgEnc }),
    },
  );
  assert.equal(postResp.status, 200);
  const postAckEncrypted = (await postResp.json()) as {
    encrypt: string;
    msgsignature: string;
    timestamp: string;
    nonce: string;
  };
  assert.equal(
    computeWeComSignature(
      wecomToken,
      postAckEncrypted.timestamp,
      postAckEncrypted.nonce,
      postAckEncrypted.encrypt,
    ),
    postAckEncrypted.msgsignature,
  );
  const initialStreamPacket = JSON.parse(
    decryptWeComPayload(postAckEncrypted.encrypt, encodingAesKey, [corpId]).message,
  );
  assert.equal(initialStreamPacket.msgtype, "stream");
  assert.equal(initialStreamPacket.stream.finish, false);
  const streamId: string = initialStreamPacket.stream.id;
  assert.ok(streamId.startsWith("wcstream_"));

  // Wait for Run creation & user-mode session binding
  await waitFor(async () => {
    const { sessions } = await api(`im/sessions?channelId=${webhookCh.channelId}`);
    return sessions.length === 1;
  });
  const [wcSession] = (await api(`im/sessions?channelId=${webhookCh.channelId}`))
    .sessions;
  assert.equal(
    wcSession.sessionKey,
    `${webhookCh.channelId}:wc_chat_dev:zhangsan`,
  );

  // Emit dispatch.log and poll WeCom `msgtype="stream"` refresh callback
  realtimeEvents.broadcastTo(
    "dispatch.log",
    {
      runId: wcSession.runId,
      dispatchId: "disp-wc",
      stream: "stdout",
      chunk: "EXPLAIN ANALYZE SELECT * FROM orders -> index scan 4ms\n",
      seq: 1,
      ts: Date.now(),
    },
    "alpha",
  );
  await new Promise((r) => setTimeout(r, 30));

  const pollPlain = JSON.stringify({
    msgid: "wc_poll_1",
    msgtype: "stream",
    stream: { id: streamId },
  });
  const pollEnc = encryptWeComPayload(pollPlain, encodingAesKey, corpId);
  const pollSig = computeWeComSignature(wecomToken, ts, nonce, pollEnc);
  const pollResp = await fetch(
    `${webhookUrl}?msg_signature=${pollSig}&timestamp=${ts}&nonce=${nonce}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ encrypt: pollEnc }),
    },
  );
  assert.equal(pollResp.status, 200);
  const pollAck = (await pollResp.json()) as { encrypt: string };
  const refreshedStream = JSON.parse(
    decryptWeComPayload(pollAck.encrypt, encodingAesKey, [corpId]).message,
  );
  assert.equal(refreshedStream.msgtype, "stream");
  assert.match(refreshedStream.stream.content, /index scan 4ms/);

  // 3. WeCom WebSocket `longconn` mode (subscribe, inbound quote message, stream frames, auto-reconnect)
  const receivedWsFrames: any[] = [];
  const serverSockets = new Set<WebSocket>();
  const mockWecomWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(mockWecomWss, "listening");
  mockWecomWss.on("connection", (ws) => {
    serverSockets.add(ws);
    ws.on("close", () => serverSockets.delete(ws));
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString());
      receivedWsFrames.push(frame);
      if (frame.cmd === "aibot_subscribe") {
        ws.send(
          JSON.stringify({
            headers: { req_id: frame.headers?.req_id },
            errcode: 0,
            errmsg: "ok",
          }),
        );
      }
    });
  });
  t.after(() => {
    for (const s of serverSockets) s.terminate();
    mockWecomWss.close();
  });
  const wssAddr = mockWecomWss.address();
  assert.ok(wssAddr && typeof wssAddr !== "string");

  const { channel: wsCh } = await api("im/channels", "POST", {
    platform: "wecom",
    name: "企微长连接机器人",
    projectId,
    connectionMode: "longconn",
    appId: "aibot_ws_02",
    agentId: "aibot_ws_02",
    appSecretEnvRef: "AIFC_TEST_WECOM_SECRET",
    wsEndpoint: `ws://127.0.0.1:${wssAddr.port}`,
    streamOutputEnabled: true,
    status: "active",
  });

  await waitFor(() =>
    receivedWsFrames.some(
      (f) =>
        f.cmd === "aibot_subscribe" &&
        f.body?.bot_id === "aibot_ws_02" &&
        f.body?.secret === wecomBotSecret,
    ),
  );

  // Push inbound message over WeCom longconn WS
  const activeSocket = [...serverSockets][0]!;
  activeSocket.send(
    JSON.stringify({
      cmd: "aibot_msg_callback",
      headers: { req_id: "req_ws_msg_1" },
      body: {
        msgid: "wc_ws_msg_01",
        chatid: "wc_ws_chat_99",
        chattype: "single",
        from: { userid: "lisi" },
        msgtype: "text",
        text: { content: "新增企微长连接健康检查测试" },
        quote: {
          msgid: "wc_q_9",
          msgtype: "text",
          text: { content: "参考 R4 设计规范" },
        },
      },
    }),
  );

  await waitFor(() =>
    receivedWsFrames.some(
      (f) =>
        f.cmd === "aibot_respond_msg" &&
        f.body?.msgtype === "stream" &&
        f.body?.chatid === "wc_ws_chat_99",
    ),
  );
  const wsSessions = (await api(`im/sessions?channelId=${wsCh.channelId}`))
    .sessions;
  assert.equal(wsSessions.length, 1);
  const wsRun = orchestration.getRunSnapshot(wsSessions[0].runId)!;
  assert.match(wsRun.run.goal, /参考 R4 设计规范/);

  // Force disconnect from server and verify automatic reconnect re-subscribes
  const subscribeCountBefore = receivedWsFrames.filter(
    (f) => f.cmd === "aibot_subscribe",
  ).length;
  activeSocket.close();
  await waitFor(
    () =>
      receivedWsFrames.filter((f) => f.cmd === "aibot_subscribe").length >
      subscribeCountBefore,
    5_000,
  );

  // Delete channel cleanly stops longconn WS
  await api(`im/channels/${wsCh.channelId}`, "DELETE");
  await waitFor(() => serverSockets.size === 0);
});

test("Provider CRUD, activate, failover queue, active health-check, NodeBridge ccSwitch/providerHealth & cost-aware scheduler", async (t) => {
  const primaryKey = "sk-ant-primary-secret-" + randomUUID();
  const backupKey = "sk-ant-backup-secret-" + randomUUID();
  withEnv(t, "AIFC_TEST_CLAUDE_PRIMARY", primaryKey);
  withEnv(t, "AIFC_TEST_CLAUDE_BACKUP", backupKey);

  // Mock upstream LLM servers: primary returns 503 (unhealthy), backup returns 200 (healthy)
  let primaryStatus = 503;
  const mockUpstream = createServer((req, res) => {
    if (req.url?.startsWith("/primary")) {
      res.writeHead(primaryStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: primaryStatus }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4" }] }));
  });
  mockUpstream.listen(0, "127.0.0.1");
  await once(mockUpstream, "listening");
  t.after(() => mockUpstream.close());
  const upAddr = mockUpstream.address();
  assert.ok(upAddr && typeof upAddr !== "string");
  const upBase = `http://127.0.0.1:${upAddr.port}`;

  const { api, pair, nodeBridge } = await gateway(t);

  // 1. Create primary, backup, and third provider (`providerType: "local"` permits loopback)
  const { provider: p1 } = await api("providers", "POST", {
    appType: "claude",
    name: "Claude Primary",
    providerType: "local",
    baseUrl: `${upBase}/primary`,
    apiKeyEnvRef: "AIFC_TEST_CLAUDE_PRIMARY",
    defaultModel: "claude-sonnet-4-20250514",
    extraEnv: { ANTHROPIC_SMALL_FAST_MODEL: "claude-3-5-haiku-latest" },
    isCurrent: true,
    inFailoverQueue: true,
    costMultiplier: 1.0,
    limitDailyUsd: 50,
  });
  const { provider: p2 } = await api("providers", "POST", {
    appType: "claude",
    name: "Claude Backup",
    providerType: "local",
    baseUrl: `${upBase}/backup`,
    apiKeyEnvRef: "AIFC_TEST_CLAUDE_BACKUP",
    isCurrent: false,
    inFailoverQueue: true,
    costMultiplier: 1.2,
  });
  const { provider: p3 } = await api("providers", "POST", {
    appType: "claude",
    name: "Claude Third",
    providerType: "local",
    baseUrl: `${upBase}/third`,
    isCurrent: false,
    inFailoverQueue: false,
    costMultiplier: 0.5,
  });

  assert.equal(p1.isCurrent, true);
  assert.equal(p1.hasApiKey, true);
  assert.equal(p3.hasApiKey, false);

  // Deleting active current provider must fail with 409
  await api(`providers/${p1.providerId}`, "DELETE", undefined, 409);

  // Activate p2 -> atomically demotes p1 and promotes p2, allowing p3 deletion and re-activating p1
  const activatedP2 = await api(
    `providers/${p2.providerId}/activate`,
    "POST",
    {},
  );
  assert.equal(activatedP2.provider.isCurrent, true);
  const listedAfterActivate = (await api("providers?appType=claude")).providers;
  assert.equal(
    listedAfterActivate.find((p: any) => p.providerId === p1.providerId).isCurrent,
    false,
  );
  assert.ok(
    !JSON.stringify(listedAfterActivate).includes(primaryKey) &&
      !JSON.stringify(listedAfterActivate).includes(backupKey),
  );

  // Switch back to p1 as current, reorder failover queue [p1, p2], delete p3
  await api(`providers/${p1.providerId}/activate`, "POST", {});
  const queueRes = await api("providers/failover-queue", "PUT", {
    appType: "claude",
    providerIds: [p1.providerId, p2.providerId],
  });
  const byId = new Map<string, any>(
    queueRes.providers.map((p: any) => [p.providerId, p]),
  );
  assert.equal(byId.get(p1.providerId).sortIndex, 0);
  assert.equal(byId.get(p2.providerId).sortIndex, 1);
  assert.equal(byId.get(p3.providerId).inFailoverQueue, false);
  await api(`providers/${p3.providerId}`, "DELETE");

  // Proxy config GET defaults & PUT circuitFailureThreshold=2
  const defaultCfg = (await api("providers/proxy-config/claude")).config;
  assert.equal(defaultCfg.circuitFailureThreshold, 4);
  const updatedCfg = (
    await api("providers/proxy-config/claude", "PUT", {
      circuitFailureThreshold: 2,
      maxRetries: 2,
    })
  ).config;
  assert.equal(updatedCfg.circuitFailureThreshold, 2);

  // Active health-check probe: two 503 probes on p1 trip circuit `closed -> open`; p2 stays `closed`
  const h1First = (
    await api(`providers/${p1.providerId}/health-check`, "POST", {})
  ).health;
  assert.equal(h1First.consecutiveFailures, 1);
  assert.equal(h1First.circuitStatus, "closed");

  const h1Second = (
    await api(`providers/${p1.providerId}/health-check`, "POST", {})
  ).health;
  assert.equal(h1Second.consecutiveFailures, 2);
  assert.equal(h1Second.circuitStatus, "open");

  const h2 = (
    await api(`providers/${p2.providerId}/health-check`, "POST", {})
  ).health;
  assert.equal(h2.circuitStatus, "closed");
  assert.ok(typeof h2.lastLatencyMs === "number");

  // 2. Register execution node over `/ws/node-bridge` with `ccSwitch` & `supportedProviderAppTypes` + `providerHealth` heartbeat
  const cred = await pair(undefined, "cc-node-01");
  const ws = new WebSocket(cred.gatewayWsUrl);
  t.after(() => ws.terminate());
  const nextFrame = async () =>
    JSON.parse((await once(ws, "message"))[0].toString());
  assert.equal((await nextFrame()).event, "node.bridge.ready");

  ws.send(
    JSON.stringify({
      type: "node.register",
      nodeId: cred.nodeId,
      tenantId: cred.tenantId,
      token: cred.nodeToken,
      hostname: "dev-macbook",
      hostType: "aifc-node",
      repoRoots: ["/workspace/demo"],
      capabilities: {
        dialects: ["claude-code", "codex"],
        supportsWorktree: true,
        sandboxBackends: ["seatbelt"],
        maxConcurrentSlots: 4,
        supportsEphemeralMirror: true,
        supportedProviderAppTypes: ["claude", "codex", "gemini"],
        ccSwitch: {
          detected: true,
          dbReadable: true,
          proxyReachable: true,
          proxyUrl: "http://127.0.0.1:15721",
          activeByAppType: {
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
          },
        },
      },
    }),
  );
  assert.equal((await nextFrame()).type, "node.register_ok");
  const rpcFrames = respond(ws);

  ws.send(
    JSON.stringify({
      type: "node.heartbeat",
      nodeId: cred.nodeId,
      activeSlots: 0,
      maxSlots: 4,
      status: "idle",
      availability: "idle_ready",
      providerHealth: [
        {
          providerId: "cc_codex_01",
          appType: "codex",
          circuitStatus: "closed",
          consecutiveFailures: 0,
          errorRate: 0,
          lastLatencyMs: 185,
          budgetExceeded: false,
          lastCheckedAt: Date.now(),
        },
      ],
      timestamp: Date.now(),
    }),
  );
  await waitFor(() => Boolean(nodeBridge.getNode("cc-node-01")?.providerHealth));

  // Verify `GET /api/nodes` and `GET /api/nodes/:nodeId/providers`
  const nodesList = (await api("nodes")).nodes;
  const reportedNode = nodesList.find((n: any) => n.nodeId === "cc-node-01");
  assert.equal(reportedNode.capabilities.ccSwitch.proxyReachable, true);
  assert.equal(reportedNode.providerHealth[0].providerId, "cc_codex_01");

  const nodeInspect = await api("nodes/cc-node-01/providers");
  assert.equal(nodeInspect.ccSwitch.proxyUrl, "http://127.0.0.1:15721");
  assert.deepEqual(nodeInspect.supportedProviderAppTypes, [
    "claude",
    "codex",
    "gemini",
  ]);
  assert.equal(nodeInspect.providerHealth.length, 1);

  // Dispatching a `claude-code` task injects `gateway_profile` route promoting healthy p2 ahead of open p1 (zero plaintext keys)
  const {
    project: { projectId },
  } = await api("projects", "POST", {
    slug: "prov-proj",
    name: "Provider Project",
    repoUrl: "https://example.invalid/prov-proj.git",
  });
  const runSnap = await api("orchestration/runs", "POST", {
    projectId,
    title: "Provider Routed Run",
    tasks: [
      { key: "t1", title: "Claude task", preferredDialect: "claude-code" },
      { key: "t2", title: "Codex CC-Switch task", preferredDialect: "codex" },
    ],
  });

  await api("orchestration/dispatches", "POST", {
    runId: runSnap.run.runId,
    taskId: runSnap.tasks[0].taskId,
    nodeId: "cc-node-01",
  });
  const claudeExec = rpcFrames
    .filter((f) => f.method === "dispatch.execute")
    .at(-1)!.params;
  assert.equal(claudeExec.providerRoute.mode, "gateway_profile");
  assert.equal(
    claudeExec.providerRoute.preferredProviderId,
    p2.providerId,
    "Healthy backup p2 must be promoted ahead of circuit-open p1",
  );
  assert.ok(
    !JSON.stringify(claudeExec.providerRoute).includes(primaryKey) &&
      !JSON.stringify(claudeExec.providerRoute).includes(backupKey),
  );

  // Dispatching a `codex` task (no gateway codex profiles) automatically routes via `cc_switch_proxy`
  await api("orchestration/dispatches", "POST", {
    runId: runSnap.run.runId,
    taskId: runSnap.tasks[1].taskId,
    nodeId: "cc-node-01",
  });
  const codexExec = rpcFrames
    .filter((f) => f.method === "dispatch.execute")
    .at(-1)!.params;
  assert.equal(codexExec.providerRoute.mode, "cc_switch_proxy");
  assert.equal(codexExec.providerRoute.proxyBaseUrl, "http://127.0.0.1:15721");

  // 3. Scheduler scoring: prefers closed & within-budget provider health and lower costMultiplier
  const baseNode = (id: string, patch: Partial<NodeSummary>): NodeSummary => ({
    nodeId: id,
    tenantId: "alpha",
    hostType: "aifc-node",
    hostname: id,
    status: "idle",
    availability: "idle_ready",
    activeSlots: 0,
    maxSlots: 2,
    capabilities: {
      dialects: ["claude-code"],
      supportsWorktree: true,
      sandboxBackends: ["seatbelt"],
      maxConcurrentSlots: 2,
    },
    repoRoots: ["/workspace/demo"],
    lastHeartbeatAt: Date.now(),
    connected: true,
    ...patch,
  });

  const brokenNode = baseNode("node-circuit-open", {
    providerHealth: [
      {
        providerId: "p-open",
        appType: "claude",
        circuitStatus: "open",
        consecutiveFailures: 5,
        errorRate: 1,
        lastCheckedAt: Date.now(),
      },
    ],
  });
  const expensiveHealthyNode = baseNode("node-healthy-expensive", {
    capabilities: {
      dialects: ["claude-code"],
      supportsWorktree: true,
      sandboxBackends: ["seatbelt"],
      maxConcurrentSlots: 2,
      ccSwitch: {
        detected: true,
        dbReadable: true,
        proxyReachable: true,
        activeByAppType: {
          claude: { providerName: "Relay High", failoverCount: 1, costMultiplier: 1.5 },
        },
      },
    },
    providerHealth: [
      {
        providerId: "p-exp",
        appType: "claude",
        circuitStatus: "closed",
        consecutiveFailures: 0,
        errorRate: 0,
        budgetExceeded: false,
        lastCheckedAt: Date.now(),
      },
    ],
  });
  const cheapHealthyNode = baseNode("node-healthy-cheap", {
    capabilities: {
      dialects: ["claude-code"],
      supportsWorktree: true,
      sandboxBackends: ["seatbelt"],
      maxConcurrentSlots: 2,
      ccSwitch: {
        detected: true,
        dbReadable: true,
        proxyReachable: true,
        activeByAppType: {
          claude: { providerName: "Discount Official", failoverCount: 2, costMultiplier: 0.6 },
        },
      },
    },
    providerHealth: [
      {
        providerId: "p-cheap",
        appType: "claude",
        circuitStatus: "closed",
        consecutiveFailures: 0,
        errorRate: 0,
        budgetExceeded: false,
        lastCheckedAt: Date.now(),
      },
    ],
  });

  const taskDesc = {
    taskId: "sched-r4",
    preferredDialect: "claude-code" as const,
  };
  assert.ok(
    scoreNodeForTask(taskDesc, cheapHealthyNode) >
      scoreNodeForTask(taskDesc, expensiveHealthyNode),
  );
  assert.ok(
    scoreNodeForTask(taskDesc, expensiveHealthyNode) >
      scoreNodeForTask(taskDesc, brokenNode),
  );
  assert.equal(
    pickBestNode(taskDesc, [brokenNode, expensiveHealthyNode, cheapHealthyNode])
      ?.nodeId,
    "node-healthy-cheap",
  );
});
