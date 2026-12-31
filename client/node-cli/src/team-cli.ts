import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  isAgentDialectId,
  isReviewVerdictValue,
  type BotMemoryTidyUpInput,
  type CrystallizeSkillInput,
  type SubAgentSpawnInput,
  type SubmitReviewVerdictInput,
  type ToolApprovalRequestInput,
} from "@aifc/protocol";
import type { Gateway } from "./bot-home.js";
import { loadCredentials, nodeHome } from "./credentials.js";

export const teamUsage = [
  "  aifc-node team spawn-subagent --title <text> [--parent-dispatch <id>] [--no-auto-dispatch]",
  "      [--run-id <id>] [--target <text>] [--bot <address>] [--dialect <d>] [--command <cmd>] [--gate <cmd>]",
  "  aifc-node team send-mail --type <type> --to <actor> --body <text> [--run-id <id>] [--dispatch-id <id>] [--task-id <id>]",
  "  aifc-node team reply-mail --mail-id <id> --body <text> [--run-id <id>]",
  "  aifc-node team review-verdict --task-id <id> --verdict <verdict> --summary <text> [--reviewed-commit-sha <sha>] [--issue <text>]",
  "  aifc-node team tool-approval --tool-name <name> --reason <text> [--args-summary <text>] [--dispatch-id <id>]",
  "  aifc-node team tidy-up --bot-id <id> [--line-cap <n>] [--dry-run]",
  "  aifc-node team crystallize-skill --experience-id <id> [--name <name>] [--namespace <ns>] [--version <v>] [--bind-bot <id>]",
  "  team spawn and team mail support --auto-dispatch and --reply-to-mail-id respectively",
  "  Team options: [--server <http-url>] [--token <jwt>] [--home <dir>] [--json <object>]",
].join("\n");

function parse(args: string[]) {
  const str = { type: "string" } as const;
  const flag = { type: "boolean" } as const;
  try {
    return parseArgs({
      args,
      options: {
        server: str,
        token: str,
        home: str,
        json: str,
        "run-id": str,
        "task-id": str,
        "dispatch-id": str,
        title: str,
        target: str,
        bot: str,
        dialect: str,
        command: str,
        gate: str,
        "parent-dispatch": str,
        "parent-dispatch-id": str,
        "no-auto-dispatch": flag,
        "auto-dispatch": flag,
        type: str,
        to: str,
        body: str,
        "mail-id": str,
        "reply-to-mail-id": str,
        verdict: str,
        summary: str,
        "reviewed-commit-sha": str,
        issue: { ...str, multiple: true },
        "tool-name": str,
        reason: str,
        "args-summary": str,
        "bot-id": str,
        "line-cap": str,
        "dry-run": flag,
        "experience-id": str,
        name: str,
        namespace: str,
        version: str,
        "bind-bot": { ...str, multiple: true },
        "auto-bind-bots": { ...str, multiple: true },
      },
    }).values;
  } catch {
    // Parser errors may include raw arguments, including credentials.
    throw Error("Invalid team arguments. See aifc-node team --help");
  }
}

function extraFields(raw?: string): Record<string, unknown> {
  if (raw === undefined) return {};
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Never echo the input.
  }
  throw Error("Expected --json <object>");
}

function required(value: string | undefined, key: string) {
  if (!value?.trim()) throw Error("Missing --" + key);
  return value;
}

function segment(value: string | undefined, key: string) {
  const id = required(value, key);
  if (id === "." || id === "..") throw Error("Invalid --" + key);
  return encodeURIComponent(id);
}

export async function runTeam(
  [cmd, ...args]: string[],
  gateway: (url: string, token?: string, tenantId?: string) => Gateway,
) {
  if (cmd === "--help" || (args.length === 1 && args[0] === "--help"))
    return console.log(teamUsage);
  const v = parse(args);
  const extra = extraFields(v.json);
  const server = v.server ?? process.env.AIFC_GATEWAY_HTTP_URL;
  // A sandboxed dispatch cannot and should not open the node's pairing file.
  const saved = server ? undefined : loadCredentials(nodeHome(v.home));
  const url = required(server ?? saved?.gatewayHttpUrl, "server");
  const token = v.token ?? process.env.AIFC_AUTH_TOKEN;
  if (!token && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))
    throw Error("Supply --token or AIFC_AUTH_TOKEN for a remote gateway");
  const api = gateway(url, token, saved?.tenantId);
  function savedId(key: "runId" | "dispatchId" | "taskId") {
    const value: unknown = saved && Reflect.get(saved, key);
    return typeof value === "string" ? value : undefined;
  }
  const runId = v["run-id"] ?? process.env.AIFC_RUN_ID ?? savedId("runId");
  const dispatchId = v["dispatch-id"] ?? process.env.AIFC_DISPATCH_ID ?? savedId("dispatchId");
  const taskId = v["task-id"] ?? process.env.AIFC_TASK_ID ?? savedId("taskId");

  async function post(path: string, fields: object) {
    const body = { ...extra };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      if (Object.hasOwn(extra, key) && !isDeepStrictEqual(extra[key], value))
        throw Error("Conflicting --json field: " + key);
      body[key] = value;
    }
    console.log(JSON.stringify(await api(path, body)));
  }

  switch (cmd) {
    case "spawn":
    case "spawn-subagent": {
      if (
        v["parent-dispatch"] &&
        v["parent-dispatch-id"] &&
        v["parent-dispatch"] !== v["parent-dispatch-id"]
      )
        throw Error("Conflicting parent dispatch flags");
      if (v["auto-dispatch"] && v["no-auto-dispatch"]) throw Error("Conflicting dispatch flags");
      const dialect = v.dialect;
      if (dialect !== undefined && !isAgentDialectId(dialect))
        throw Error("Invalid dialect");
      return post("/api/orchestration/subagents/spawn", {
        parentDispatchId: required(
          v["parent-dispatch"] ?? v["parent-dispatch-id"] ?? dispatchId,
          "parent-dispatch",
        ),
        runId,
        title: required(v.title, "title"),
        target: v.target,
        assignedBotAddress: v.bot,
        dialect,
        command: v.command,
        gateCommand: v.gate,
        autoDispatch: v["no-auto-dispatch"]
          ? false
          : (v["auto-dispatch"] ?? (cmd === "spawn-subagent" ? true : undefined)),
      } satisfies SubAgentSpawnInput);
    }
    case "mail":
    case "send-mail":
    case "reply-mail": {
      const reply = cmd === "reply-mail";
      const type = reply ? "reply" : required(v.type, "type");
      if (
        cmd === "send-mail" &&
        !["status", "question", "handoff", "review_request"].includes(type)
      )
        throw Error("Invalid mail type");
      return post("/api/orchestration/runs/" + segment(runId, "run-id") + "/mail", {
        type,
        dispatchId,
        body: required(v.body, "body"),
        to: cmd === "send-mail" ? required(v.to, "to") : v.to,
        taskId: cmd === "send-mail" ? taskId : undefined,
        replyToMailId: reply ? required(v["mail-id"], "mail-id") : v["reply-to-mail-id"],
      });
    }
    case "review-verdict": {
      if (!isReviewVerdictValue(v.verdict)) throw Error("Invalid --verdict");
      const reviewedCommitSha =
        v["reviewed-commit-sha"] === undefined
          ? undefined
          : required(v["reviewed-commit-sha"].trim(), "reviewed-commit-sha");
      if (reviewedCommitSha && /\s/.test(reviewedCommitSha))
        throw Error("Invalid --reviewed-commit-sha");
      return post(
        "/api/orchestration/tasks/" + segment(v["task-id"], "task-id") + "/review-verdict",
        {
          reviewerDispatchId: dispatchId,
          reviewedCommitSha,
          verdict: v.verdict,
          summary: required(v.summary, "summary"),
          blockingIssues: v.issue,
        } satisfies SubmitReviewVerdictInput,
      );
    }
    case "tool-approval":
      return post(
        "/api/orchestration/dispatches/" + segment(dispatchId, "dispatch-id") + "/tool-approval",
        {
          toolName: required(v["tool-name"], "tool-name"),
          reason: required(v.reason, "reason"),
          argumentsSummary: v["args-summary"],
        } satisfies ToolApprovalRequestInput,
      );
    case "tidy-up": {
      const lineCap = v["line-cap"] === undefined ? undefined : Number(v["line-cap"]);
      if (lineCap !== undefined && (!Number.isSafeInteger(lineCap) || lineCap < 1))
        throw Error("Expected a positive integer for --line-cap");
      return post("/api/bots/" + segment(v["bot-id"], "bot-id") + "/tidy-up", {
        lineCap,
        dryRun: v["dry-run"],
      } satisfies BotMemoryTidyUpInput);
    }
    case "crystallize-skill": {
      const bindBots = [...(v["bind-bot"] ?? []), ...(v["auto-bind-bots"] ?? [])];
      return post(
        "/api/experiences/" + segment(v["experience-id"], "experience-id") + "/crystallize-skill",
        {
          name: v.name,
          namespace: v.namespace,
          version: v.version,
          autoBindBotIds: bindBots.length ? bindBots : undefined,
        } satisfies CrystallizeSkillInput,
      );
    }
    default:
      throw Error(teamUsage);
  }
}
