// Live checks must not print private session history, handshake credentials or tool output.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function loadCheckEnv() {
  for (const name of [".env.local", ".env"]) {
    const file = fileURLToPath(new URL("../../../" + name, import.meta.url));
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
      const i = line.indexOf("=");
      if (i < 1 || line.trimStart().startsWith("#")) continue;
      const key = line.slice(0, i).trim();
      if (!(key in process.env)) process.env[key] = line.slice(i + 1).trim().replace(/^['"]|['"]$/gu, "");
    }
  }
}

export function checkReply(label: string, message: unknown) {
  const content = typeof message === "object" && message !== null
    ? (message as { content?: unknown; text?: unknown }).content ?? (message as { text?: unknown }).text
    : message;
  const text = Array.isArray(content)
    ? content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("")
    : content;
  // Some versions emit only the initial "NO" delta before suppressing NO_REPLY.
  // Neither is a response to our fixed greeting probes.
  if (typeof text !== "string" || !text.trim() ||
      /^(?:NO|NO_REPLY|No response from OpenClaw\.?|No reply from agent\.?)$/i.test(text.trim())) {
    throw new Error(label + " returned no model text");
  }
  console.log(label + " received " + Buffer.byteLength(text) + " bytes of model text");
}
