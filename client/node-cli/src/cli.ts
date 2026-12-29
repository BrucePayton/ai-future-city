#!/usr/bin/env node
import { parseArgs } from "node:util";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { localBots, registerBot, syncBotWithGateway, type Gateway } from "./bot-home.js";
import {
  isExpertBotRole,
  type AgentDialectId,
  type BotRosterEntry,
  type ExpertBot,
  type NodePairRequest,
  type NodePairResponse,
} from "@aifc/protocol";
import { capabilities, startBridge, bridgeUrl } from "./bridge-client.js";
import { loadCredentials, nodeHome, saveCredentials } from "./credentials.js";
import { runTeam, teamUsage } from "./team-cli.js";

const usage = [
  "Usage:",
  "  aifc-node join --server <http-url> --code <6 digits> [--node-id <id>] [--home <dir>]",
  "  aifc-node start [--server <ws-url>] [--token <token>] [--node-id <id>] [--repo <path>]",
  "                  [--idle-threshold-sec <n>] [--active-window HH:MM-HH:MM]",
  "                  [--no-preempt | --preempt-on-user-active] [--home <dir>]",
  "  aifc-node bot register --slug <slug> --name <name> [--role specialist|super_agent|qa_reviewer|sub_agent_template]",
  "                         [--dialect <d>] [--soul <file>]",
  "  aifc-node bot sync [--slug <slug>]",
  "  aifc-node bot list [--project <projectId>]",
  "  All bot commands accept [--token <jwt>] [--server <http-url>] [--home <dir>]",
  teamUsage,
  "  aifc-node doctor [--home <dir>]",
  "  aifc-node service print-launchd|print-systemd [--home <dir>]",
].join("\n");
function service(kind: string, home: string) {
  const args = [process.execPath, fileURLToPath(import.meta.url), "start", "--home", home];
  const path = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  if ([...args, path].some((v) => /[\r\n]/.test(v))) throw Error("Invalid service path");
  const xml = (s: string) =>
    "<string>" +
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") +
    "</string>";
  const quote = (s: string) => JSON.stringify(s.replaceAll("%", "%%"));
  if (kind === "print-launchd")
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      "<key>Label</key><string>com.aifuturecity.node</string>",
      "<key>ProgramArguments</key><array>" + args.map(xml).join("") + "</array>",
      "<key>EnvironmentVariables</key><dict><key>PATH</key>" + xml(path) + "</dict>",
      "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>",
      "</dict></plist>",
    ].join("\n");
  if (kind === "print-systemd")
    return [
      "[Unit]",
      "Description=AIFutureCity Execution Node",
      "After=network-online.target",
      "",
      "[Service]",
      "Environment=" + quote("PATH=" + path),
      "ExecStart=" + args.map((a) => quote(a).replaceAll("$", "$$$$")).join(" "),
      "Restart=always",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
    ].join("\n");
  throw Error(usage);
}

function gateway(url: string, token?: string, tenantId?: string): Gateway {
  const server = new URL(url);
  if (!["http:", "https:"].includes(server.protocol) || server.username || server.password)
    throw Error("Expected http:// or https:// server");
  async function request(path: string, body?: object) {
    const response = await fetch(new URL(path, server), {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: "Bearer " + token }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    if (response.status === 409 && path.endsWith("/sync"))
      throw Error(
        "CAS conflict (HTTP 409): " +
          (data?.conflictFields?.join(", ") || "unknown fields") +
          ". Local edits preserved. Compare with " +
          path.replace(/sync$/, "home") +
          " before merging.",
      );
    if (!response.ok || data?.ok !== true) {
      const auth = [401, 403].includes(response.status) || path === "/api/auth/dev-token";
      const code = data?.code ?? data?.error?.code ?? data?.error;
      const safeCode =
        typeof code === "string" &&
        /^[A-Z][A-Z0-9_]{1,79}$/.test(code) &&
        (!token || !code.includes(token))
          ? " " + code
          : "";
      throw Error(
        "Gateway request failed (HTTP " +
          response.status +
          ")" +
          safeCode +
          (auth ? ". Supply --token <jwt>" : ""),
      );
    }
    return data;
  }
  return async (path, body) => {
    if (!token) {
      const dev = await request("/api/auth/dev-token", { tenantId });
      if (typeof dev.token !== "string" || !dev.token) throw Error("Supply --token <jwt>");
      token = dev.token;
    }
    return request(path, body);
  };
}

async function main() {
  if (process.argv[2] === "team") return runTeam(process.argv.slice(3), gateway);
  const {
    values: v,
    positionals: [cmd, sub],
  } = parseArgs({
    allowPositionals: true,
    options: {
      slug: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
      dialect: { type: "string" },
      soul: { type: "string" },
      project: { type: "string" },
      server: { type: "string" },
      code: { type: "string" },
      "node-id": { type: "string" },
      token: { type: "string" },
      home: { type: "string" },
      "work-dir": { type: "string" },
      repo: { type: "string", multiple: true },
      "idle-threshold-sec": { type: "string" },
      "active-window": { type: "string" },
      "no-preempt": { type: "boolean" },
      "preempt-on-user-active": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const home = nodeHome(v.home ?? v["work-dir"]);
  if (v.help) return console.log(usage);
  if (cmd === "service") return console.log(service(sub, home));
  if (cmd === "bot") {
    const saved = loadCredentials(home);
    const api = gateway(
      v.server ?? saved?.gatewayHttpUrl ?? "http://localhost:3001",
      v.token,
      saved?.tenantId,
    );
    if (sub === "register") {
      if (!saved) throw Error("Join this node before registering a bot");
      if (!v.slug || !v.name?.trim()) throw Error(usage);
      const role = v.role ?? "specialist";
      if (!isExpertBotRole(role)) throw Error("Invalid bot role");
      const dialect = v.dialect ?? "codex";
      const dialects: AgentDialectId[] = [
        "codex",
        "claude-code",
        "gemini",
        "openclaw",
        "deepseek-harness",
      ];
      const selected = dialects.find((id) => id === dialect);
      if (!selected) throw Error("Invalid bot dialect");
      const id = await registerBot(
        home,
        {
          slug: v.slug,
          name: v.name,
          role,
          dialect: selected,
          primaryNodeId: saved.nodeId,
          soulMd: v.soul ? readFileSync(v.soul, "utf8") : undefined,
        },
        api,
      );
      return console.log("Registered @bot:" + v.slug, id);
    }
    if (sub === "sync") {
      const errors: string[] = [];
      for (const slug of v.slug === undefined ? localBots(home) : [v.slug]) {
        try {
          await syncBotWithGateway(home, slug, api);
          console.log("Synced @bot:" + slug);
        } catch (err) {
          errors.push(slug + ": " + (err as Error).message);
        }
      }
      if (errors.length) throw Error(errors.join("\n"));
      return;
    }
    if (sub === "list") {
      const bots = v.project
        ? (
            await api<{ roster: BotRosterEntry[] }>(
              "/api/projects/" + encodeURIComponent(v.project) + "/roster",
            )
          ).roster
        : (await api<{ bots: ExpertBot[] }>("/api/bots")).bots;
      for (const bot of bots)
        console.log(
          "@bot:" + bot.slug,
          bot.name,
          "teamRole" in bot ? bot.teamRole : bot.role,
          bot.dialect,
          bot.paused ? "paused" : "availability" in bot ? bot.availability : "active",
          bot.botId,
        );
      return;
    }
    throw Error(usage);
  }
  if (cmd === "join") {
    if (!v.server || !v.code || !/^\d{6}$/.test(v.code)) throw Error(usage);
    const server = new URL(v.server);
    if (!["http:", "https:"].includes(server.protocol) || server.username || server.password)
      throw Error("Expected http:// or https:// server");
    const body: NodePairRequest = {
      code: v.code,
      nodeId: v["node-id"],
      hostname: hostname(),
      hostType: "aifc-node",
      os: process.platform,
      arch: process.arch,
      capabilities: await capabilities(),
    };
    const response = await fetch(new URL("/api/nodes/pair", server), {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error("Pairing failed (HTTP " + response.status + ")");
    const data = (await response.json()) as NodePairResponse;
    const { nodeId, nodeToken, tenantId, gatewayWsUrl } = data;
    if (
      data.ok !== true ||
      ![nodeId, nodeToken, tenantId, gatewayWsUrl].every((x) => typeof x === "string" && x)
    )
      throw Error("Invalid pairing response");
    saveCredentials(
      {
        nodeId,
        nodeToken,
        tenantId,
        gatewayHttpUrl: server.origin,
        gatewayWsUrl: bridgeUrl(gatewayWsUrl),
        pairedAt: Date.now(),
      },
      home,
    );
    return console.log("Paired", nodeId);
  }
  if (cmd === "doctor") {
    let credentials = "missing";
    try {
      if (loadCredentials(home)) credentials = "paired";
    } catch {
      credentials = "invalid";
    }
    return console.log(JSON.stringify({ ...(await capabilities()), credentials }, null, 2));
  }
  if (cmd !== "start") throw Error(usage);
  const saved = v.token && v.server && v["node-id"] ? undefined : loadCredentials(home);
  const server = v.server ?? saved?.gatewayWsUrl,
    nodeId = v["node-id"] ?? saved?.nodeId,
    token = v.token ?? saved?.nodeToken;
  if (!server || !nodeId || !token) throw Error("Join first or specify --server, --node-id and --token");
  if (!v.token && saved && new URL(server).origin !== new URL(saved.gatewayWsUrl).origin)
    throw Error("Specify --token for another server");
  const threshold = Number(v["idle-threshold-sec"] ?? 300);
  if (!Number.isFinite(threshold) || threshold < 0) throw Error("Invalid idle threshold");
  const stop = startBridge(
    {
      server,
      nodeId,
      token,
      tenantId: saved?.tenantId,
      home,
      repos: v.repo ?? [],
      threshold,
      window: v["active-window"],
      preempt: !v["no-preempt"],
    },
    await capabilities(),
  );
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
