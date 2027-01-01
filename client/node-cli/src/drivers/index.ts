import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, isAbsolute } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentDialectId, DetectedAgentInfo } from "@aifc/protocol";

const drivers = [
  ["claude-code", "claude", "-p"],
  ["codex", "codex", "exec", "--"],
  ["gemini", "gemini", "-p"],
  ["antigravity", "agy", "-p"],
  ["openclaw", "openclaw", "agent", "--message"],
  ["aider", "aider", "--message"],
  ["deepseek-harness", "dsh", "headless"],
] as const satisfies ReadonlyArray<readonly [AgentDialectId, string, ...string[]]>;

async function probe(binary: string) {
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(delimiter).filter(isAbsolute)) {
    for (const ext of extensions) {
      const path = join(dir, binary + ext);
      try {
        accessSync(path, constants.X_OK);
        if (!statSync(path).isFile()) continue;
      } catch {
        continue;
      }
      try {
        const { stdout } = await promisify(execFile)(path, ["--version"], {
          timeout: 2500,
          maxBuffer: 16384,
        });
        return stdout.trim().split("\n")[0].slice(0, 120) || true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

type Probe = (binary: string) => boolean | string | Promise<boolean | string>;
export async function detectInstalledAgents(check: Probe = probe): Promise<DetectedAgentInfo[]> {
  return Promise.all(
    drivers.map(async ([dialect, binary]) => {
      const result = await check(binary);
      return {
        dialect,
        binary,
        available: !!result,
        version: typeof result === "string" ? result : undefined,
        supportsNonInteractive: true,
      };
    }),
  );
}

export function resolveDriverCommand(
  dialect: string,
  prompt: string,
  explicitCommand?: string,
  extraEnv?: Record<string, string | undefined>,
) {
  const env: Record<string, string | undefined> = {
    ...extraEnv,
    AIFC_AGENT_DIALECT: dialect,
    AIFC_PROMPT: prompt,
  };
  const script = explicitCommand?.trim() || process.env.AIFC_AGENT_COMMAND?.trim();
  if (script)
    return process.platform === "win32"
      ? { command: "cmd.exe", args: ["/d", "/s", "/c", script], env, script }
      : { command: "/bin/sh", args: ["-c", script], env, script };
  const driver = drivers.find(([id]) => id === dialect);
  if (!driver) throw Error("No driver for " + dialect);
  const [, command, ...args] = driver;
  const driverArgs =
    dialect === "openclaw" ? ["agent", "--session-id", randomUUID(), "--message"] : args;
  return { command, args: [...driverArgs, prompt], env, script: undefined };
}
