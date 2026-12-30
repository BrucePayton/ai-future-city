#!/usr/bin/env node
import { parseArgs } from "node:util";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { localBots, registerBot, syncBotWithGateway, type Gateway } from "./bot-home.js";
import {
  isAgentDialectId,
  isExpertBotRole,
  type BotRosterEntry,
  type ExpertBot,
  type NodePairRequest,
  type NodePairResponse,
} from "@aifc/protocol";
import { capabilities, startBridge, bridgeUrl, parseMaxSlots } from "./bridge-client.js";
import { loadCredentials, nodeHome, saveCredentials } from "./credentials.js";
import { inWindow } from "./idle-sensor.js";
import { runTeam, teamUsage } from "./team-cli.js";
import { runAnalyze, analyzeUsage } from "./analyze-cli.js";

const usage = [
  "Usage:",
  "  aifc-node join --server <http-url> --code <6 digits> [--node-id <id>] [--max-slots <1..8>] [--home <dir>]",
  "  aifc-node start [--server <ws-url>] [--token <token>] [--node-id <id>] [--repo <path>]",
  "                  [--max-slots <1..8>] [--idle-threshold-sec <n>] [--active-window HH:MM-HH:MM]",
  "                  [--no-preempt | --preempt-on-user-active] [--use-cc-switch] [--home <dir>]",
  "  aifc-node bot register --slug <slug> --name <name> [--role specialist|super_agent|qa_reviewer|sub_agent_template]",
  "                         [--dialect <d>] [--soul <file>]",
  "  aifc-node bot sync [--slug <slug>]",
  "  aifc-node bot list [--project <projectId>]",
  "  All bot commands accept [--token <jwt>] [--server <http-url>] [--home <dir>]",
  teamUsage,
  analyzeUsage,
  "  aifc-node doctor [--max-slots <1..8>] [--home <dir>]",
  "  aifc-node service print-launchd|print-systemd [--repo <path>] [--max-slots <1..8>]",
  "                    [--idle-threshold-sec <n>] [--active-window HH:MM-HH:MM]",
  "                    [--no-preempt | --preempt-on-user-active] [--home <dir>]",
  "                    (prints service config only; does not install or restart)",
].join("\n");

interface RuntimeOptions {
  repos: string[];
  maxSlots?: number;
  threshold?: number;
  window?: string;
  noPreempt: boolean;
  preemptOnUserActive: boolean;
}

function parseRuntimeOptions(v: {
  repo?: string[];
  "max-slots"?: string;
  "idle-threshold-sec"?: string;
  "active-window"?: string;
  "no-preempt"?: boolean;
  "preempt-on-user-active"?: boolean;
}): RuntimeOptions {
  const repos = (v.repo ?? []).map((r) => {
    if (!r.trim() || /[\0\r\n]/.test(r)) throw Error("Invalid service path");
    return resolve(r);
  });
  const maxSlots = v["max-slots"] === undefined ? undefined : parseMaxSlots(v["max-slots"]);
  let threshold: number | undefined;
  if (v["idle-threshold-sec"] !== undefined) {
    const raw = v["idle-threshold-sec"].trim();
    const n = raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(n) || n < 0) throw Error("Invalid idle threshold");
    threshold = n || 0;
  }
  const window = v["active-window"];
  if (window !== undefined) {
    if (!window) throw Error("Expected HH:MM-HH:MM");
    inWindow(window);
  }
  const noPreempt = Boolean(v["no-preempt"]);
  const preemptOnUserActive = Boolean(v["preempt-on-user-active"]);
  if (noPreempt && preemptOnUserActive)
    throw Error("Cannot combine --no-preempt and --preempt-on-user-active");
  return { repos, maxSlots, threshold, window, noPreempt, preemptOnUserActive };
}

function service(kind: string | undefined, home: string, opts: RuntimeOptions) {
  if (kind !== "print-launchd" && kind !== "print-systemd") throw Error(usage);
  const args = [
    process.execPath,
    fileURLToPath(import.meta.url),
    "start",
    "--home",
    home,
    ...opts.repos.flatMap((r) => ["--repo", r]),
    ...(opts.maxSlots !== undefined ? ["--max-slots", String(opts.maxSlots)] : []),
    ...(opts.threshold !== undefined ? ["--idle-threshold-sec", String(opts.threshold)] : []),
    ...(opts.window !== undefined ? ["--active-window", opts.window] : []),
    ...(opts.noPreempt ? ["--no-preempt"] : []),
    ...(opts.preemptOnUserActive ? ["--preempt-on-user-active"] : []),
  ];
  const path = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  if ([...args, path].some((v) => /[\0\r\n]/.test(v))) throw Error("Invalid service path");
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
  let server: URL;
  try {
    server = new URL(url);
  } catch {
    throw Error("Expected http:// or https:// server");
  }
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
  if (process.argv[2] === "analyze") return runAnalyze(process.argv.slice(3), gateway);
  let parsed;
  try {
    parsed = parseArgs({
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
        "max-slots": { type: "string" },
        "idle-threshold-sec": { type: "string" },
        "active-window": { type: "string" },
        "no-preempt": { type: "boolean" },
        "preempt-on-user-active": { type: "boolean" },
        "use-cc-switch": { type: "boolean" },
        help: { type: "boolean" },
      },
    });
  } catch {
    throw Error("Invalid CLI arguments. See aifc-node --help");
  }
  const {
    values: v,
    positionals: [cmd, sub, ...extra],
  } = parsed;
  const home = nodeHome(v.home ?? v["work-dir"]);
  if (v.help) return console.log(usage);
  if (cmd === "service") {
    if (extra.length) throw Error(usage);
    return console.log(service(sub, home, parseRuntimeOptions(v)));
  }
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
      if (!isAgentDialectId(dialect)) throw Error("Invalid bot dialect");
      const id = await registerBot(
        home,
        {
          slug: v.slug,
          name: v.name,
          role,
          dialect,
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
    const maxSlots = parseMaxSlots(v["max-slots"]);
    let server: URL;
    try {
      server = new URL(v.server);
    } catch {
      throw Error("Expected http:// or https:// server");
    }
    if (!["http:", "https:"].includes(server.protocol) || server.username || server.password)
      throw Error("Expected http:// or https:// server");
    const body: NodePairRequest = {
      code: v.code,
      nodeId: v["node-id"],
      hostname: hostname(),
      hostType: "aifc-node",
      os: process.platform,
      arch: process.arch,
      capabilities: await capabilities(maxSlots),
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
    const maxSlots = parseMaxSlots(v["max-slots"]);
    let credentials = "missing";
    try {
      if (loadCredentials(home)) credentials = "paired";
    } catch {
      credentials = "invalid";
    }
    const caps = await capabilities(maxSlots);
    return console.log(
      JSON.stringify(
        {
          ...caps,
          credentials,
          providerSummary: {
            supportedProviderAppTypes: caps.supportedProviderAppTypes ?? [],
            ccSwitchDetected: Boolean(caps.ccSwitch?.detected),
            ccSwitchDbReadable: Boolean(caps.ccSwitch?.dbReadable),
            ccSwitchProxyReachable: Boolean(caps.ccSwitch?.proxyReachable),
            ccSwitchProxyUrl: caps.ccSwitch?.proxyUrl ?? null,
            activeProvidersByAppType: caps.ccSwitch?.activeByAppType ?? {},
          },
        },
        null,
        2,
      ),
    );
  }
  if (cmd !== "start" || sub !== undefined) throw Error(usage);
  const runtime = parseRuntimeOptions(v);
  const maxSlots = runtime.maxSlots ?? 1;
  const saved = v.token && v.server && v["node-id"] ? undefined : loadCredentials(home);
  const server = v.server ?? saved?.gatewayWsUrl,
    nodeId = v["node-id"] ?? saved?.nodeId,
    token = v.token ?? saved?.nodeToken;
  if (!server || !nodeId || !token) throw Error("Join first or specify --server, --node-id and --token");
  if (!v.token && saved && new URL(bridgeUrl(server)).origin !== new URL(saved.gatewayWsUrl).origin)
    throw Error("Specify --token for another server");
  const stop = startBridge(
    {
      server,
      nodeId,
      token,
      tenantId: saved?.tenantId,
      home,
      repos: runtime.repos,
      threshold: runtime.threshold ?? 300,
      window: runtime.window,
      preempt: !runtime.noPreempt,
      maxSlots,
      useCcSwitch: Boolean(v["use-cc-switch"]),
    },
    await capabilities(maxSlots),
  );
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
