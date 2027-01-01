import { OpenClawOpenAIProxy } from "../src/openai-proxy.js";
import { checkReply, loadCheckEnv } from "./check-support.js";

loadCheckEnv();

const baseUrl =
  process.env.OPENCLAW_BASE_URL?.trim() ||
  process.env.OPENCLAW_LOCAL_URL?.replace(/^ws/iu, "http") ||
  "";
const token = process.env.OPENCLAW_REST_TOKEN?.trim() || process.env.OPENCLAW_LOCAL_TOKEN?.trim() || "";
const agentId = process.env.OPENCLAW_LOCAL_AGENT_ID?.trim() || "default";
const sessionId = process.env.OPENCLAW_CHAT_SESSION_KEY?.trim() || `aifc-rest-${Date.now()}`;

if (!baseUrl) {
  throw new Error("Missing OPENCLAW_BASE_URL or OPENCLAW_LOCAL_URL");
}

if (!token) {
  throw new Error("Missing OPENCLAW_REST_TOKEN or OPENCLAW_LOCAL_TOKEN");
}

const proxy = new OpenClawOpenAIProxy(baseUrl, token);

console.log("Checking /v1/chat/completions");

const text = await proxy.runTask(
  agentId,
  "Hello! How are you today? Please greet me in one short sentence.",
  { sessionId },
);

checkReply("REST", text);

let streamed = "";
for await (const delta of proxy.runTaskStream(
  agentId,
  "Hello! What can you help me with today? Please reply in one short sentence.",
  `${sessionId}-stream`,
)) {
  streamed += delta;
}
checkReply("SSE", streamed);
