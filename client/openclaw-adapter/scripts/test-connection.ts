import { randomUUID } from "node:crypto";
import { OpenClawAdapter } from "../src/client.js";
import { checkReply, loadCheckEnv } from "./check-support.js";

loadCheckEnv();

const url = readRequiredEnv("OPENCLAW_LOCAL_URL");
const token = readRequiredEnv("OPENCLAW_LOCAL_TOKEN");
const assistantId = process.env.OPENCLAW_LOCAL_ASSISTANT_ID ?? "local-dev-agent";
const sessionKey = process.env.OPENCLAW_CHAT_SESSION_KEY?.trim() || "aifc-check-" + randomUUID();
const toolName = process.env.OPENCLAW_TOOL_NAME?.trim();
const toolInput = parseJsonEnv(process.env.OPENCLAW_TOOL_INPUT_JSON, {});

const adapter = new OpenClawAdapter({
  url,
  token,
  assistantId,
  requestTimeoutMs: 20_000,
});

try {
  const hello = await adapter.connect();
  console.log("Connected to OpenClaw protocol", hello.protocol);
  const inspection = await adapter.inspectGateway(
    toolName ? { toolCall: { tool: toolName, input: toolInput } } : {},
  );
  const agents = inspection.agents as { defaultId?: string; agents?: { id?: string }[] } | undefined;
  const agentId = process.env.OPENCLAW_LOCAL_AGENT_ID?.trim() ||
    agents?.defaultId || agents?.agents?.[0]?.id || "main";
  console.log("Checked agents.list, health, usage.cost and config.get");
  if (toolName) console.log("Checked tools.invoke");

  const result = await adapter.dispatchTask({
    message: "Hello! Please introduce yourself briefly.",
    agentId,
    workspaceId: sessionKey + "-dispatch",
    taskId: randomUUID(),
    timeoutSeconds: 60,
  });
  if (!result?.runId && result?.status !== "accepted") throw new Error("Agent did not accept the task");
  console.log("Dispatch accepted");

  let deltaCount = 0;
  const final = await adapter.sendChat({
    sessionKey,
    message: "Hello! How are you today? Please say hi in one short sentence.",
    idempotencyKey: randomUUID(),
    completionTimeoutMs: 60_000,
    onDelta: () => { deltaCount++; },
  });
  checkReply("Chat final (" + deltaCount + " updates)", final);
} finally {
  adapter.disconnect();
}

function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseJsonEnv(input: string | undefined, fallback: Record<string, unknown>): Record<string, unknown> {
  if (!input || input.trim().length === 0) {
    return fallback;
  }

  const parsed = JSON.parse(input) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPENCLAW_TOOL_INPUT_JSON must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}
