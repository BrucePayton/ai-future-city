import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runOpenClawInboundBridge } from "../src/inbound-bridge.js";

loadLocalEnv();

const gatewayUrl = (process.env.GATEWAY_WS_URL ?? "ws://localhost:3001/ws/openclaw-inbound").trim();
const inboundToken = (process.env.OPENCLAW_INBOUND_TOKEN ?? process.env.OPENCLAW_LOCAL_TOKEN ?? "").trim();
const localOpenClawUrl = (process.env.OPENCLAW_LOCAL_URL ?? "ws://localhost:18789").trim();
const localToken = (process.env.OPENCLAW_LOCAL_TOKEN ?? inboundToken).trim();
const assistantId = (process.env.OPENCLAW_GATEWAY_ASSISTANT_ID ?? "aifc-gateway").trim() || "aifc-gateway";
const defaultAgentId = (process.env.OPENCLAW_LOCAL_AGENT_ID ?? "default").trim() || "default";

if (!inboundToken) {
  console.error("Set OPENCLAW_INBOUND_TOKEN or OPENCLAW_LOCAL_TOKEN");
  process.exit(1);
}

const shutdown = new AbortController();
const onSignal = (): void => {
  if (!shutdown.signal.aborted) shutdown.abort();
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);

const ok = await runOpenClawInboundBridge({
  gatewayUrl,
  inboundToken,
  localOpenClawUrl,
  localToken,
  assistantId,
  defaultAgentId,
  signal: shutdown.signal,
});
process.off("SIGINT", onSignal);
process.off("SIGTERM", onSignal);
process.exitCode = ok ? 0 : 1;

function loadLocalEnv(): void {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = ["../../../.env.local", "../../.env.local", "../../../.env", "../../.env"];
  for (const rel of candidates) {
    const file = path.resolve(dir, rel);
    if (!existsSync(file)) continue;
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/u)) {
      const line = raw.trim();
      const eq = !line || line.startsWith("#") ? -1 : line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/gu, "");
      if (key && !(key in process.env)) process.env[key] = val;
    }
  }
}
