import { once } from "node:events";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { gateway, connect, respond } from "./team-fixture.js";
import { realtimeEvents } from "../services/realtime-events.js";
import { SqliteOrchestrationStore } from "../db/orchestration-store.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import { TEAM_MAIL_HOLD_DURATION_MS } from "@aifc/protocol";

type Api = Awaited<ReturnType<typeof gateway>>["api"];
const runs = "orchestration/runs";
const expert = {
  name: "Developer",
  slug: "dev",
  role: "specialist",
  dialect: "codex",
};

async function team(t: TestContext, qa = false, assets = false) {
  const { api, pair, path, rpcSocket } = await gateway(t);
  const skill = async (name: string, tags: string[] = []) =>
    (
      await api(
        "assets/skills",
        "POST",
        { namespace: "test", name, tags, contentMd: "# Skill" },
        201,
      )
    ).asset.id;
  const mcp = assets
    ? (
        await api(
          "assets/mcp",
          "POST",
          {
            namespace: "test",
            name: "base",
            transport: "stdio",
            command: "node",
            tags: ["baseline", "approval_required"],
          },
          201,
        )
      ).asset.id
    : undefined;
  const defaults = assets
    ? [await skill("project"), await skill("shared")]
    : [];
  const botSkills = assets ? [await skill("bot"), defaults[1]] : [];
  const override = assets ? [await skill("override"), defaults[1]] : [];
  const { project } = await api("projects", "POST", {
    name: "Orders",
    slug: "orders",
    repoUrl: "file:///tmp/orders.git",
    requireQaReview: qa,
    defaultSkillIds: defaults,
  });
  const { projectId } = project;
  const frames = respond(await connect(await pair([projectId]), false, [], 5));
  async function bind(settings: object, flags: object = {}) {
    const { bot } = await api("bots", "POST", settings);
    await api("projects/" + projectId + "/bots", "POST", {
      botId: bot.botId,
      ...flags,
    });
    return bot;
  }
  const dev = await bind({
    ...expert,
    primaryNodeId: "runner",
    skillIds: botSkills,
  });
  const lead = await bind(
    { name: "Lead", slug: "lead", role: "super_agent", dialect: "gemini" },
    { isPrimarySuperAgent: true },
  );
  const reviewer = await bind(
    { name: "QA", slug: "qa", role: "qa_reviewer", dialect: "gemini" },
    { isPrimaryQaReviewer: true },
  );
  async function start(maxReworkAttempts = 2) {
    const snap = await api(runs, "POST", {
      projectId,
      title: "Ship",
      autoSchedule: true,
      maxReworkAttempts,
      publishBranch: qa,
      tasks: [
        {
          title: "Implement orders",
          assignedBotId: dev.botId,
          mountedAssetIds: { skillIds: override },
        },
      ],
    });
    assert.equal(snap.dispatches.length, 1);
    return snap.dispatches[0];
  }
  return {
    api,
    projectId,
    frames,
    rpcSocket,
    dev,
    reviewer,
    lead,
    start,
    path,
    mcp,
    defaults,
    botSkills,
    override,
  };
}
function restore(path: string, runId: string) {
  const store = new SqliteOrchestrationStore(path);
  const engine = new OrchestrationRuntimeEngine({
    store,
    seedDefaultRun: false,
  });
  try {
    return engine.getRunSnapshot(runId)!;
  } finally {
    engine.dispose();
    store.close();
  }
}

test("Super Agent routes lifecycle tasks to project specialists and QA", async (t) => {
  const { api, projectId, lead } = await team(t);
  const plan = await api(runs + "/run-team/plan", "POST", {
    projectId,
    goal: "ship",
  });
  assert.equal(plan.plannerSource, "super_agent_bot");
  assert.equal(plan.superAgentBotId, lead.botId);
  assert.equal(plan.plannedTasks[1].assignedBotAddress, "bot:dev");
  assert.equal(plan.plannedTasks[2].assignedBotAddress, "bot:qa");
});

test("spawn persists ancestry, sends node context and rejects level three before provisioning", async (t) => {
  const { api, start, frames, path } = await team(t);
  const root = await start();
  const spawn = (parentDispatchId: string, status = 200) =>
    api(
      "orchestration/subagents/spawn",
      "POST",
      {
        parentDispatchId,
        title: "child",
        assignedBotAddress: "bot:dev",
        editablePaths: ["src/**"],
      },
      status,
    );
  const child = await spawn(root.dispatchId);
  assert.equal(child.nestedDepth, 1);
  assert.equal(child.task.parentTaskId, root.taskId);
  const grand = await spawn(child.dispatch.dispatchId);
  assert.equal(grand.dispatch.nestedDepth, 2);
  const count = frames.length;
  assert.equal(
    (await spawn(grand.dispatch.dispatchId, 400)).error.code,
    "MAX_NESTED_DEPTH_EXCEEDED",
  );
  await api(
    "orchestration/subagents/spawn",
    "POST",
    {
      parentDispatchId: child.dispatch.dispatchId,
      title: "escape",
      editablePaths: ["src/../etc"],
    },
    400,
  );
  assert.equal(frames.length, count);
  const snapshot = restore(path, root.runId);
  assert.equal(snapshot.tasks.length, 3);
  assert.equal(
    snapshot.tasks.find((x) => x.taskId === grand.task.taskId)
      ?.spawnedByDispatchId,
    child.dispatch.dispatchId,
  );
  assert.equal(
    snapshot.dispatches.find((d) => d.dispatchId === grand.dispatch.dispatchId)
      ?.parentDispatchId,
    child.dispatch.dispatchId,
  );
  const exec = frames
    .filter((f) => f.method === "dispatch.execute")
    .at(-1).params;
  assert.equal(exec.teamRuntimeContext.dispatchId, grand.dispatch.dispatchId);
  assert.equal(exec.teamRuntimeContext.nestedDepth, 2);
  assert.deepEqual(exec.capabilityManifest, grand.dispatch.capabilityManifest);
});

test("24h mail holds reject status and release only on matching replies, status never wakes", async (t) => {
  const { api, start } = await team(t);
  const { runId, dispatchId } = await start();
  const events: string[] = [];
  const client = {
    OPEN: 1,
    readyState: 1,
    send: (s: string) => events.push(JSON.parse(s).event),
  };
  realtimeEvents.subscribe(client, "alpha");
  t.after(() => realtimeEvents.unsubscribe(client));
  const send = (type: string, status = 200, replyToMailId?: string) =>
    api(
      runs + "/" + runId + "/mail",
      "POST",
      { dispatchId, type, body: "test", replyToMailId },
      status,
    );
  const { mail, snapshot } = await send("question");
  assert.equal(
    snapshot.dispatches[0].holdExpiresAt,
    mail.createdAt + TEAM_MAIL_HOLD_DURATION_MS,
  );
  assert.equal(events.at(-1), "orchestration.wakeup");
  assert.equal(
    (await send("status", 409)).error.code,
    "HOLD_ACTIVE_REPLY_REQUIRED",
  );
  const other = await send("handoff");
  await send("reply", 200, mail.mailId);
  await send("status", 409);
  await send("reply", 200, other.mail.mailId);
  await send("reply", 200, mail.mailId);
  events.length = 0;
  const status = await send("status");
  assert.equal(status.snapshot.dispatches[0].status, "working");
  assert.deepEqual(events, ["orchestration.updated"]);
});

const done = (api: Api, id: string) =>
  api("orchestration/dispatches/" + id + "/done", "POST", {
    gatePassed: true,
    gateCommand: "verify",
    commitSha: "456",
    summary: "implemented",
  });
test("independent QA defers publication, reworks on the developer bot and settles only on approval", async (t) => {
  const { api, start, frames, dev, reviewer, path } = await team(t, true);
  const d = await start();
  const route = "orchestration/tasks/" + d.taskId + "/review-verdict";
  const snap = await done(api, d.dispatchId);
  assert.equal(snap.tasks[0].reviewStatus, "pending_review");
  assert.equal(snap.mailbox.at(-1).type, "review_request");
  assert.equal(snap.mailbox.at(-1).to, "bot:qa");
  assert.equal(restore(path, d.runId).tasks[0].reviewerBotId, reviewer.botId);
  assert.ok(
    !frames.some((f) =>
      [
        "worktree.publish_branch",
        "worktree.cleanup",
        "worktree.merge",
      ].includes(f.method),
    ),
  );
  const approval = {
    reviewerBotId: reviewer.botId,
    verdict: "approved",
    summary: "verified",
  };
  await api(route, "POST", { ...approval, reviewerBotId: dev.botId }, 403);
  const fix = await api(route, "POST", {
    ...approval,
    verdict: "changes_requested",
    blockingIssues: ["missing concurrency check"],
  });
  assert.equal(fix.task.reviewStatus, "changes_requested");
  assert.equal(fix.task.reworkCount, 1);
  assert.equal(fix.reworkTriggered, true);
  assert.equal(fix.reworkDispatch.assignedBotId, dev.botId);
  assert.match(
    frames.filter((f) => f.method === "dispatch.execute").at(-1).params.prompt,
    /missing concurrency check/,
  );
  await api(route, "POST", approval, 409);
  assert.equal(
    (await done(api, fix.reworkDispatch.dispatchId)).tasks[0].reviewStatus,
    "pending_review",
  );
  const approved = await api(route, "POST", approval);
  assert.equal(approved.task.reviewStatus, "approved");
  assert.equal(approved.task.status, "settled");
  assert.ok(approved.task.distilledExperienceId);
  assert.equal(
    frames.filter((f) => f.method === "worktree.publish_branch").length,
    1,
  );
  await api(route, "POST", approval, 409);
});
test("exhausted review budget escalates without publication", async (t) => {
  const { api, start, frames } = await team(t, true);
  const d = await start(0);
  await done(api, d.dispatchId);
  const res = await api(
    "orchestration/tasks/" + d.taskId + "/review-verdict",
    "POST",
    { verdict: "changes_requested", summary: "fix" },
  );
  assert.equal(res.reworkTriggered, false);
  assert.equal(
    (await api(runs + "/" + d.runId)).needsYou.at(-1).reason,
    "rework_exhausted",
  );
  assert.ok(!frames.some((f) => f.method === "worktree.publish_branch"));
});

test("four capability layers survive restart, tool approval creates a policy gate", async (t) => {
  const { api, start, path, mcp, defaults, botSkills, override } = await team(
    t,
    false,
    true,
  );
  const d = await start();
  const items = restore(path, d.runId).dispatches[0].capabilityManifest!.items;
  assert.equal(items.length, 5);
  for (const [id, layer] of [
    [mcp, "platform_baseline"],
    [defaults[0], "project_space"],
    [botSkills[0], "expert_bot"],
    [override[0], "task_override"],
    [defaults[1], "task_override"],
  ])
    assert.equal(items.find((i) => i.id === id)?.layer, layer);
  assert.ok(items.find((i) => i.id === mcp)?.requiresApproval);
  const { itemId, status } = await api(
    "orchestration/dispatches/" + d.dispatchId + "/tool-approval",
    "POST",
    { toolName: "publish", reason: "deployment" },
  );
  assert.equal(status, "pending");
  const snap = await api(runs + "/" + d.runId);
  const item = snap.needsYou.find((n: any) => n.itemId === itemId);
  assert.equal(item.reason, "policy_gate");
  assert.equal(snap.dispatches[0].holdMailId, item.mailId);
  await api(
    "orchestration/dispatches/" + d.dispatchId + "/done",
    "POST",
    { gatePassed: true },
    409,
  );
  const result = await api(
    "orchestration/mail/" + item.mailId + "/reply",
    "POST",
    { body: "approved" },
  );
  assert.equal(result.snapshot.dispatches[0].status, "working");
  assert.equal(result.snapshot.needsYou[0].status, "resolved");
});

test("tidy-up previews 230 lines, keeps latest sourced fact and appends overflow atomically", async (t) => {
  const { api } = await gateway(t);
  const lines = Array.from({ length: 228 }, (_, i) => "fact " + i);
  lines.push("- [2024-01-01] Retry", "- [2026-01-01] retry · from: run:latest");
  const { bot } = await api("bots", "POST", {
    ...expert,
    memoryMd: lines.join("\n"),
  });
  const route = "bots/" + bot.botId;
  const preview = await api(route + "/tidy-up", "POST", { dryRun: true });
  assert.equal(preview.beforeLines, 230);
  assert.equal(preview.deduplicatedCount, 1);
  assert.equal(preview.afterLines, 200);
  assert.equal((await api(route)).bot.memoryRevision, bot.memoryRevision);
  const result = await api(route + "/tidy-up", "POST", {});
  assert.equal(result.memoryMd, preview.memoryMd);
  assert.match(result.memoryMd, /run:latest/);
  assert.equal(result.memoryRevision, bot.memoryRevision + 1);
  const { bundle } = await api(route + "/home");
  assert.equal(bundle.topics[0].topic, "archive");
  assert.equal(bundle.topics[0].contentMd.split("\n").length, 29);
});

test("crystallization creates a skill and binds it once to a tenant bot", async (t) => {
  const { api } = await gateway(t);
  const { bot } = await api("bots", "POST", expert);
  const { entry } = await api(
    "experiences",
    "POST",
    {
      title: "Cache invalidation",
      rootCause: "stale",
      solution: "expire keys",
      pitfalls: ["no reuse"],
      tags: ["cache"],
    },
    201,
  );
  const route = "experiences/" + entry.id + "/crystallize-skill";
  const res = await api(route, "POST", {
    name: "cache",
    autoBindBotIds: [bot.botId, bot.botId],
  });
  assert.equal(res.sourceExperienceId, entry.id);
  assert.deepEqual(res.boundBotIds, [bot.botId]);
  assert.match(res.skill.contentMd, /^---\nname: "cache"/);
  assert.match(res.skill.contentMd, /## Verification Checklist/);
  assert.deepEqual((await api("bots/" + bot.botId)).bot.skillIds, [
    res.skill.id,
  ]);
  await api(route, "POST", {}, 404, "beta");
});

test("WS holds match HTTP and expire exactly at 24h", async (t) => {
  const { api, start, rpcSocket } = await team(t);
  const { runId, dispatchId } = await start();
  const ws = await rpcSocket();
  try {
    const rpc = async (type: string) => {
      ws.send(
        JSON.stringify({
          type: "req",
          method: "orchestration.mail.send",
          id: "team",
          params: { runId, dispatchId, type, body: "test" },
        }),
      );
      return JSON.parse((await once(ws, "message"))[0].toString());
    };
    const hold = await rpc("review_request");
    assert.equal(hold.ok, true);
    assert.equal(
      (await rpc("status")).error.code,
      "HOLD_ACTIVE_REPLY_REQUIRED",
    );
    await api(
      runs + "/" + runId + "/mail",
      "POST",
      { dispatchId, type: "status", body: "test" },
      404,
      "beta",
    );
    const clock = t.mock.method(
      Date,
      "now",
      () => hold.result.mail.createdAt + TEAM_MAIL_HOLD_DURATION_MS,
    );
    const result = await rpc("status");
    clock.mock.restore();
    assert.equal(result.ok, true);
    assert.equal(result.result.snapshot.dispatches[0].holdMailId, undefined);
  } finally {
    ws.close();
  }
});

test("same-dialect reviewer falls back to manual review and a plain reply cannot settle", async (t) => {
  const { api, start, reviewer, frames } = await team(t, true);
  await api("bots/" + reviewer.botId, "PATCH", { dialect: "codex" });
  const d = await start();
  const snap = await done(api, d.dispatchId);
  assert.equal(snap.tasks[0].reviewStatus, "pending_review");
  assert.equal(snap.tasks[0].reviewerBotId, undefined);
  assert.equal(snap.needsYou.length, 1);
  await api(
    "orchestration/mail/" + snap.needsYou[0].mailId + "/reply",
    "POST",
    { body: "ack" },
  );
  await done(api, d.dispatchId);
  assert.ok(!frames.some((f) => f.method === "worktree.publish_branch"));
  const result = await api(
    "orchestration/tasks/" + d.taskId + "/review-verdict",
    "POST",
    { verdict: "approved", summary: "manually verified" },
  );
  assert.equal(result.task.status, "settled");
});

test("explicitly deferred spawn stays ready, does not allocate a worktree and validates run ownership", async (t) => {
  const { api, start, frames } = await team(t);
  const d = await start();
  const body = {
    parentDispatchId: d.dispatchId,
    title: "manual",
    autoDispatch: false,
  };
  const route = "orchestration/subagents/spawn";
  const count = frames.length;
  await api(route, "POST", { ...body, runId: "other" }, 400);
  await api(route, "POST", body, 404, "beta");
  const result = await api(route, "POST", body);
  assert.equal(result.task.status, "ready");
  assert.equal(result.dispatch, undefined);
  assert.equal(frames.length, count);
});
