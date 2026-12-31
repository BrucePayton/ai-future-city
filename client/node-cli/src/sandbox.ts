import {
  existsSync,
  realpathSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  lstatSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve, join, dirname, basename, relative, isAbsolute, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { spawn, execFile, execFileSync } from "node:child_process";
import {
  DEFAULT_BLOCKED_COMMAND_PATTERNS,
  DEFAULT_DENIED_READ_PATHS,
  type SandboxBackend,
  type SandboxPolicy,
  type DispatchLogStream,
} from "@aifc/protocol";
import type { resolveDriverCommand } from "./drivers/index.js";

import {
  executable,
  lowerPriority,
  watchMemory,
  TokenBudgetTracker,
  ResourceExceeded,
} from "./resource-guard.js";

export function detectAvailableSandboxBackends(): SandboxBackend[] {
  const found: SandboxBackend[] = ["process-guarded"];
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) found.push("seatbelt");
  if (process.platform === "linux" && executable("bwrap", "/usr/bin/bwrap")) found.push("bubblewrap");
  if (executable("docker")) found.push("docker");
  return found;
}
const available = detectAvailableSandboxBackends();
export const backend: SandboxBackend = available.includes("seatbelt")
  ? "seatbelt"
  : available.includes("bubblewrap")
    ? "bubblewrap"
    : "process-guarded";
export function selectedBackend(policy?: Partial<Pick<SandboxPolicy, "backend">>): SandboxBackend {
  const requested = policy?.backend;
  // The protocol defaults to seatbelt even on non-Apple hosts.
  return !requested || requested === "process-guarded" || requested === "seatbelt" ? backend : requested;
}

export class Blocked extends Error {}
export class OutboundBlockedError extends Blocked {}

function offline(policy?: SandboxPolicy) {
  return policy?.outboundPolicy?.enforceAllowlist && !policy.outboundPolicy.allowedDomains?.length;
}
export function checkOutboundPolicy(commandText: string, policy?: SandboxPolicy) {
  if (!policy?.outboundPolicy?.enforceAllowlist) return;
  const domains = (policy.outboundPolicy.allowedDomains ?? [])
    .map((d) => d.toLowerCase().replace(/^\.|\.$/g, ""))
    .filter(Boolean);
  function check(target: string) {
    let host = "unknown";
    try {
      host = new URL(target.includes("://") ? target : "http://" + target).hostname
        .toLowerCase()
        .replace(/\.$/, "");
    } catch {
      /* Unresolved destinations fail closed. */
    }
    if (host === "unknown" || !domains.some((d) => host === d || host.endsWith("." + d)))
      throw new OutboundBlockedError("Outbound host '" + host + "' is not in allowedDomains");
  }
  const text = commandText.replace(/['"]/g, "");
  for (const [url] of text.matchAll(/(?:https?|wss?|ssh):\/\/[^\s;&|()<>`/?#]+/gi)) check(url);
  for (const [, host] of text.matchAll(/\bgit@([\w.-]+)/gi)) check(host);
  for (const [, tool, args] of text.matchAll(
    /(?:^|[\s;|&(/.])(?:(curl|wget|nc|ncat|ssh|scp)(?=\s|$)|fetch\s*\()([^;&|)\n]*)/gi,
  )) {
    let found = false;
    const words = args.trim().split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (!word) continue;
      const web = /^(curl|wget)$/i.test(tool ?? "");
      if (
        web ? /^(?:-[oHXAd]|--output|--header|--data|--request)$/.test(word) : /^-[pPiow]$/.test(word)
      ) {
        i++;
        continue;
      }
      if (/^--(?:url|proxy)=/.test(word)) {
        check(word.slice(word.indexOf("=") + 1));
        found = true;
        continue;
      }
      if (word.startsWith("-")) continue;
      if (tool?.toLowerCase() === "scp" && !word.includes(":")) continue;
      if (!word.includes("://")) {
        const target = word.replace(/,$/, "");
        check(tool?.toLowerCase() === "scp" ? target.replace(/:.*$/, "") : target);
      }
      found = true;
      if (!/^(curl|wget|scp)$/i.test(tool ?? "")) break;
    }
    if (!found) check("");
  }
}

function deniedPaths(cwd: string, policy?: SandboxPolicy) {
  return new Set(
    [...DEFAULT_DENIED_READ_PATHS, ...(policy?.deniedReadPaths ?? [])].map((p) =>
      resolve(cwd, expand(p)),
    ),
  );
}

export function buildBubblewrapCommand(
  cwd: string,
  policy: SandboxPolicy | undefined,
  command: string,
  args: string[],
) {
  const flags = ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  const roots = new Set([
    cwd,
    "/tmp",
    ...linkedGitRoots(cwd),
    ...(policy?.allowedWriteRoots ?? []).map((p) => resolve(cwd, expand(p))),
  ]);
  for (const path of roots) flags.push("--bind", path, path);
  for (const path of deniedPaths(cwd, policy)) {
    if (!existsSync(path)) continue;
    const target = realpathSync(path);
    if (lstatSync(target).isDirectory()) flags.push("--tmpfs", target);
    else flags.push("--ro-bind", "/dev/null", target);
  }
  if (offline(policy)) flags.push("--unshare-net");
  return { command: "bwrap", args: [...flags, "--chdir", cwd, "--", command, ...args] };
}

export function buildDockerCommand(
  cwd: string,
  policy: SandboxPolicy | undefined,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  const flags = ["run", "--rm", "--init", "--workdir", cwd];
  for (const root of [cwd, ...linkedGitRoots(cwd)]) {
    const path = canonical(root);
    for (const denied of deniedPaths(cwd, policy)) {
      const secret = canonical(denied);
      if (contains(secret, path) || contains(path, secret)) throw new Blocked("Unsafe Docker mount");
    }
    flags.push("-v", root + ":" + root + ":rw");
  }
  const limits = policy?.resourceLimits;
  if (limits?.maxMemoryMb) flags.push("--memory", limits.maxMemoryMb + "m");
  if (limits?.maxCpuPct) flags.push("--cpus", (limits.maxCpuPct / 100).toFixed(2));
  if (offline(policy)) flags.push("--network", "none");
  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      /^(PATH|AIFC_[A-Z0-9_]+)$/.test(key) &&
      !/TOKEN|SECRET|AUTH|PASSWORD|KEY|CREDENTIAL/.test(key)
    )
      flags.push("-e", key + "=" + value);
  }
  return {
    command: "docker",
    args: [...flags, process.env.AIFC_SANDBOX_DOCKER_IMAGE || "node:22-slim", command, ...args],
  };
}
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
  checkOutboundPolicy(command, policy);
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
    ...(offline(policy) ? ["(deny network-outbound)"] : []),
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
  tracker = new TokenBudgetTracker(policy?.resourceLimits),
) {
  signal.throwIfAborted();
  if (driver.script) checkCommand(driver.script, cwd, policy);
  else checkOutboundPolicy([driver.command, ...driver.args].join(" "), policy);
  tracker.check();
  const backend = selectedBackend(policy);
  if (!available.includes(backend)) throw new Blocked("Unsupported sandbox");
  let { command, args } = driver;
  let dir: string | undefined;
  let container: string | undefined;
  let stopped = false;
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
    if (backend === "bubblewrap") {
      ({ command, args } = buildBubblewrapCommand(cwd, policy, command, args));
      command = executable("bwrap", "/usr/bin/bwrap")!;
    }
    if (backend === "docker") {
      ({ command, args } = buildDockerCommand(cwd, policy, command, args, childEnv));
      container = "aifc-" + randomUUID();
      args.splice(1, 0, "--name", container);
    }
    ({ command, args } = lowerPriority(command, args, policy?.resourceLimits?.nice));
    return await new Promise<number>((done, reject) => {
      const child = spawn(command, args, {
        cwd,
        env: childEnv,
        detached: !windows,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stop = () => {
        if (!child.pid || stopped) return;
        stopped = true;
        try {
          if (windows) execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      signal.addEventListener("abort", stop, { once: true });
      let failure: unknown;
      const fail = (error: unknown) => {
        if (failure) return;
        failure = error;
        stop();
      };
      const clear = watchMemory(child.pid, policy?.resourceLimits?.maxMemoryMb, () =>
        fail(new ResourceExceeded("memory_limit_exceeded")),
      );
      for (const stream of ["stdout", "stderr"] as const) {
        const consume = (chunk: string, final = false) => {
          if (failure) return;
          try {
            tracker.record(stream, chunk, final);
            if (chunk) log(stream, chunk);
          } catch (error) {
            fail(error);
          }
        };
        child[stream]
          .setEncoding("utf8")
          .on("data", consume)
          .once("end", () => consume("", true));
      }
      child.once("error", reject);
      child.once("close", (code) => {
        clear();
        signal.removeEventListener("abort", stop);
        if (failure) reject(failure);
        else if (container && code === 137 && policy?.resourceLimits?.maxMemoryMb)
          reject(new ResourceExceeded("memory_limit_exceeded"));
        else done(code ?? 1);
      });
    });
  } finally {
    // Killing the Docker client alone can leave the daemon running the task.
    if (container && stopped)
      await promisify(execFile)("docker", ["container", "rm", "--force", container], {
        timeout: 5000,
      }).catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
