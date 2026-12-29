import { existsSync, realpathSync, mkdtempSync, writeFileSync, readFileSync, rmSync, lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve, join, dirname, basename, relative, isAbsolute, sep } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import {
  DEFAULT_BLOCKED_COMMAND_PATTERNS,
  DEFAULT_DENIED_READ_PATHS,
  type SandboxPolicy,
  type DispatchLogStream,
} from "@aifc/protocol";
import type { resolveDriverCommand } from "./drivers/index.js";

export const backend =
  process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "seatbelt" : "process-guarded";
export class Blocked extends Error {}
function contains(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
function canonical(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) throw new Blocked("Invalid path");
  return join(canonical(parent), basename(path));
}
const expand = (path: string) => path.replace(/^~(?=\/|$)/, () => homedir());
export function checkPath(root: string, path: string) {
  const target = canonical(resolve(root, expand(path)));
  if (
    !contains(realpathSync(root), target) ||
    DEFAULT_DENIED_READ_PATHS.some((p) => contains(expand(p), target))
  )
    throw new Blocked("Path outside permitted workspace");
  return target;
}
export function checkCommand(command: string, root: string, policy?: SandboxPolicy) {
  const patterns = [...DEFAULT_BLOCKED_COMMAND_PATTERNS, ...(policy?.blockedCommandPatterns ?? [])];
  if (patterns.some((p) => new RegExp(p, "i").test(command))) throw new Blocked("Dangerous command");
  const normalized = command.replaceAll("\\", "/").replace(/['"]/g, "");
  for (const p of [...DEFAULT_DENIED_READ_PATHS, ...(policy?.deniedReadPaths ?? [])]) {
    if (normalized.includes(expand(p).replaceAll("\\", "/")) || normalized.includes(p.replace(/^~/, "")))
      throw new Blocked("Denied read path");
  }
  for (const token of normalized.split(/[\s;&|<>=()]+/)) {
    if (!token || token === "/dev/null") continue;
    if (
      token.startsWith("~") ||
      isAbsolute(token) ||
      token.split("/").includes("..") ||
      token.includes("/") ||
      existsSync(resolve(root, token))
    ) {
      if (/^\/(usr\/)?(bin|sbin)\/[\w.-]+$/.test(token)) continue;
      if (token.includes("://")) continue;
      if (process.platform !== "win32" && token.startsWith("/tmp/")) checkPath("/tmp", token);
      else checkPath(root, token);
    }
  }
}
function linkedGitRoots(root: string): string[] {
  const marker = join(root, ".git");
  if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) return [];
  const match = /^gitdir: (.+)$/.exec(readFileSync(marker, "utf8").trimEnd());
  if (!match) return [];
  const gitDir = realpathSync(resolve(root, match[1]));
  const commonFile = join(gitDir, "commondir");
  if (!lstatSync(commonFile, { throwIfNoEntry: false })?.isFile()) return [];
  const common = realpathSync(resolve(gitDir, readFileSync(commonFile, "utf8").trimEnd()));
  // A writable .git marker alone must not grant access to arbitrary host directories.
  const backlink = readFileSync(join(gitDir, "gitdir"), "utf8").trimEnd();
  if (
    dirname(gitDir) !== join(common, "worktrees") ||
    realpathSync(resolve(gitDir, backlink)) !== marker
  )
    throw new Blocked("Invalid linked worktree");
  return [gitDir, common];
}

function profile(root: string, policy?: SandboxPolicy) {
  const sub = (p: string) => "(subpath " + JSON.stringify(p) + ")";
  const cwd = realpathSync(root);
  const writable = new Set([cwd, "/tmp", realpathSync("/tmp"), ...linkedGitRoots(cwd)]);
  for (const path of policy?.allowedWriteRoots ?? []) {
    writable.add(canonical(resolve(cwd, expand(path))));
  }
  const denied = [...DEFAULT_DENIED_READ_PATHS, ...(policy?.deniedReadPaths ?? [])].map((p) =>
    sub(resolve(expand(p))),
  );
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null"))',
    ...Array.from(writable, (path) => "(allow file-write* " + sub(path) + ")"),
    "(deny file-read* " + denied.join(" ") + ")",
  ].join("\n");
}

export async function runGuarded(
  driver: ReturnType<typeof resolveDriverCommand>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  policy: SandboxPolicy | undefined,
  signal: AbortSignal,
  log: (stream: DispatchLogStream, text: string) => void,
) {
  signal.throwIfAborted();
  if (driver.script) checkCommand(driver.script, cwd, policy);
  if (
    policy?.backend &&
    policy.backend !== backend &&
    !(policy.backend === "process-guarded" || policy.backend === "seatbelt")
  )
    throw new Blocked("Unsupported sandbox");
  let { command, args } = driver;
  let dir: string | undefined;
  try {
    if (backend === "seatbelt") {
      dir = mkdtempSync(join(tmpdir(), "aifc-sb-"));
      const file = join(dir, "policy.sb");
      writeFileSync(file, profile(cwd, policy), { mode: 0o600 });
      args = ["-f", file, command, ...args];
      command = "/usr/bin/sandbox-exec";
    }
    const windows = process.platform === "win32";
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, ...driver.env };
    delete childEnv.AIFC_NODE_TOKEN;
    delete childEnv.AIFC_NODE_TOKENS;
    if (backend === "seatbelt") childEnv.TMPDIR = "/tmp";
    return await new Promise<number>((done, reject) => {
      const child = spawn(command, args, {
        cwd,
        env: childEnv,
        detached: !windows,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stop = () => {
        if (!child.pid) return;
        try {
          if (windows) execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      signal.addEventListener("abort", stop, { once: true });
      for (const stream of ["stdout", "stderr"] as const)
        child[stream].setEncoding("utf8").on("data", (chunk) => log(stream, chunk));
      child.once("error", reject);
      child.once("close", (code) => {
        signal.removeEventListener("abort", stop);
        done(code ?? 1);
      });
    });
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
