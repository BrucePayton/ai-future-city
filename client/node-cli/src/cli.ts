#!/usr/bin/env node
import { parseArgs } from "node:util";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import type { NodePairRequest, NodePairResponse } from "@aifc/protocol";
import { capabilities, startBridge, bridgeUrl } from "./bridge-client.js";
import { loadCredentials, nodeHome, saveCredentials } from "./credentials.js";

const usage = [
  "Usage:",
  "  aifc-node join --server <http-url> --code <6 digits> [--node-id <id>] [--home <dir>]",
  "  aifc-node start [--server <ws-url>] [--token <token>] [--node-id <id>] [--repo <path>]",
  "                  [--idle-threshold-sec <n>] [--active-window HH:MM-HH:MM]",
  "                  [--no-preempt | --preempt-on-user-active] [--home <dir>]",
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

async function main() {
  const {
    values: v,
    positionals: [cmd, sub],
  } = parseArgs({
    allowPositionals: true,
    options: {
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
