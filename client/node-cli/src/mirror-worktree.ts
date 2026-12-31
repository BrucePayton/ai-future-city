import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import type {
  ResumeWipPatchDescriptor,
  ScopedGitAuthGrant,
  WorktreeProvisionParams,
  WorktreeMergeParams,
  WorktreePublishBranchParams,
  WorktreeCleanupParams,
} from "@aifc/protocol";
import { checkPath } from "./sandbox.js";

export async function withGitAuth<T>(
  grant: ScopedGitAuthGrant | undefined,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  if (!grant) return fn({});
  if (!grant.token?.trim() || !(grant.expiresAt > Date.now()))
    throw Error("Scoped Git credential has expired");
  const dir = mkdtempSync(join(tmpdir(), "aifc-auth-"));
  try {
    const script = join(dir, "askpass.sh");
    writeFileSync(
      script,
      `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' "$AIFC_GIT_AUTH_USER" ;;
  *) printf '%s\\n' "$AIFC_GIT_AUTH_TOKEN" ;;
esac
`,
      { mode: 0o700 },
    );
    return await fn({
      GIT_ASKPASS: script,
      GIT_TERMINAL_PROMPT: "0",
      AIFC_GIT_AUTH_USER: grant.username || "x-access-token",
      AIFC_GIT_AUTH_TOKEN: grant.token,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function remoteGit(grant: ScopedGitAuthGrant | undefined, cwd: string, ...args: string[]) {
  return withGitAuth(grant, (env) =>
    runGit(
      cwd,
      grant ? ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", ...args] : args,
      env,
    ),
  );
}
function git(cwd: string, ...args: string[]) {
  return runGit(cwd, args);
}
async function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const { stdout } = await promisify(execFile)("git", args, {
    cwd,
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
  return stdout.trimEnd();
}
interface Lease {
  root: string;
  branchName: string;
  base: string;
  headSha: string;
  projectId?: string;
  repoUrl?: string;
  dispatchId: string;
  verifiedHead?: string;
}
function ref(name: string) {
  if (
    typeof name !== "string" ||
    !name ||
    /^[-+@]/.test(name) ||
    name.startsWith("refs/") ||
    /[\s\p{Cc}:~^?*\[\\]/u.test(name) ||
    name.includes("..")
  )
    throw Error("Invalid branch");
  return name;
}
const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
const current = (cwd: string) => git(cwd, "symbolic-ref", "--short", "HEAD");
const runtime = ".aifc-runtime";
export class Worktrees {
  private leases = new Map<string, Lease>();
  private repoLocks = new Map<string, Promise<void>>();
  readonly roots: string[];
  constructor(
    private home: string,
    roots: string[],
    private tenant: string,
  ) {
    this.roots = roots.map((r) => realpathSync(r));
  }
  private withRepoLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.repoLocks.set(repoKey, next);
    return prev.then(fn).finally(() => {
      release();
      if (this.repoLocks.get(repoKey) === next) this.repoLocks.delete(repoKey);
    });
  }
  private resolveMirrorRoot(url: string, projectId?: string) {
    if (!/^(file|https):\/\//.test(url) || new URL(url).password)
      throw Error("Expected file:// or https:// repository");
    const id =
      projectId && /^[\w-][\w.-]{0,120}$/.test(projectId)
        ? projectId
        : createHash("sha256")
            .update(JSON.stringify([this.tenant, projectId, url]))
            .digest("hex");
    const dir = join(this.home, "mirrors");
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const root = checkPath(this.home, join(dir, id + ".git"));
    mkdirSync(dir, { recursive: true });
    return { dir, root };
  }
  private async ensureMirror(
    dir: string,
    root: string,
    url: string,
    grant?: ScopedGitAuthGrant,
  ) {
    if (!existsSync(root)) {
      await remoteGit(grant, dir, "clone", "--bare", "--", url, root);
    } else if ((await git(root, "remote", "get-url", "origin")) !== url)
      throw Error("Mirror origin mismatch");
    // Bare clones lack a default fetch refspec. Keep incoming refs separate from task branches.
    await remoteGit(grant, root, "fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*");
    return root;
  }
  async provision(p: WorktreeProvisionParams) {
    const branchName = ref(p.branchName),
      base = ref(p.baseRef.replace(/^(refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, ""));
    if (branchName === base || /^(main|master)$/i.test(branchName)) throw Error("Protected branch");
    let root: string;
    let mirrorDir: string | undefined;
    if (p.repoRoot) {
      root = realpathSync(p.repoRoot);
      if (!this.roots.includes(root)) throw Error("Repository outside whitelist");
    } else if (p.repoUrl) {
      const resolved = this.resolveMirrorRoot(p.repoUrl, p.projectId);
      root = resolved.root;
      mirrorDir = resolved.dir;
    } else throw Error("Expected repository");

    return this.withRepoLock(root, async () => {
      if (p.repoRoot) {
        if (realpathSync(await git(root, "rev-parse", "--show-toplevel")) !== root)
          throw Error("Repository outside whitelist");
      } else if (p.repoUrl && mirrorDir) {
        await this.ensureMirror(mirrorDir, root, p.repoUrl, p.gitAuth);
      }
      await git(root, "check-ref-format", "--branch", branchName);
      const localLease =
        Boolean(p.repoUrl) &&
        [...this.leases.values()].some(
          (l) => l.root === root && l.projectId === p.projectId && l.branchName === base,
        );
      const start =
        p.repoUrl && !/^[a-f0-9]{40}$/i.test(base)
          ? (localLease ? "refs/heads/" : "refs/remotes/origin/") + base
          : p.baseRef;
      const headSha = await git(root, "rev-parse", "--verify", "--end-of-options", start + "^{commit}");
      if (await git(root, "ls-tree", headSha, "--", runtime))
        throw Error("Reserved runtime directory already tracked");
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const worktreePath = checkPath(this.home, join(this.home, "worktrees", randomUUID()));
      mkdirSync(join(this.home, "worktrees"), { recursive: true });
      await git(root, "worktree", "add", "-b", branchName, worktreePath, headSha);
      this.leases.set(worktreePath, {
        root,
        branchName,
        base,
        headSha,
        projectId: p.projectId,
        repoUrl: p.repoUrl,
        dispatchId: p.dispatchId,
      });
      return { worktreePath, branchName, headSha };
    });
  }
  lease(path: string, branch?: string) {
    const lease = this.leases.get(path);
    if (!lease || realpathSync(path) !== path || (branch !== undefined && lease.branchName !== branch))
      throw Error("Unknown worktree or branch");
    return lease;
  }
  async captureWipPatch(path: string) {
    this.lease(path);
    rmSync(join(path, runtime), { recursive: true, force: true });
    const baseCommitSha = await head(path);
    const paths = ["--", ".", ":!.aifc-runtime", ":!.aifc-runtime/**"];
    await git(path, "add", "-N", ...paths);
    const status = await git(path, "status", "--porcelain", "-z", "--no-renames", ...paths);
    const uncommittedFiles = status
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3));
    // Preserve trailing whitespace and the terminating newline required by git apply.
    const { stdout: wipPatch } = await promisify(execFile)(
      "git",
      ["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", ...paths],
      { cwd: path, timeout: 120000, maxBuffer: 2 * 1024 * 1024 },
    ).catch((error) => {
      // A truncated binary patch cannot safely be resumed. Retain the file manifest.
      if (error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
      console.warn("WIP patch exceeded 2 MiB and was omitted");
      return { stdout: "" };
    });
    return { baseCommitSha, uncommittedFiles, wipPatch };
  }
  async applyWipPatch(path: string, resume: ResumeWipPatchDescriptor) {
    this.lease(path);
    const dir = mkdtempSync(join(tmpdir(), "aifc-wip-"));
    try {
      const file = join(dir, "changes.patch");
      writeFileSync(file, resume.patch, { mode: 0o600 });
      const args = [
        "--whitespace=nowarn",
        "--exclude=.aifc-runtime",
        "--exclude=.aifc-runtime/**",
        file,
      ];
      try {
        await git(path, "apply", "--3way", ...args);
      } catch {
        await git(path, "apply", ...args);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  async receipt(path: string) {
    const lease = this.lease(path);
    if ((await current(path)) !== lease.branchName) throw Error("Branch changed");
    const files = [
      await git(path, "diff", "--name-only", "-z", lease.headSha, "--"),
      await git(path, "ls-files", "-z", "--others", "--exclude-standard"),
    ];
    const changedFiles = [
      ...new Set(
        files
          .flatMap((s) => s.split("\0"))
          .filter((f) => f && f !== runtime && !f.startsWith(runtime + "/")),
      ),
    ];
    return { commitSha: await head(path), changedFiles };
  }
  async publish(p: WorktreePublishBranchParams) {
    const { worktreePath: path, branchName } = p;
    const initialLease = this.lease(path, branchName);
    return this.withRepoLock(initialLease.root, async () => {
      const lease = this.lease(path, branchName);
      if (lease.verifiedHead !== undefined && lease.verifiedHead !== (await head(path)))
        throw Error("Gate has not passed on current commit");
      const remoteBranch = ref(p.remoteBranch);
      if (
        /^(main|master|HEAD)$/i.test(remoteBranch) ||
        [lease.base, p.baseRef].includes(remoteBranch) ||
        (p.projectId !== undefined && p.projectId !== lease.projectId) ||
        (p.repoUrl !== undefined && p.repoUrl !== lease.repoUrl) ||
        (p.repoRoot && !lease.repoUrl && realpathSync(p.repoRoot) !== lease.root) ||
        (await current(path)) !== branchName
      )
        throw Error("Invalid publish target");
      await git(path, "check-ref-format", "--branch", remoteBranch);
      const headSha = await head(path);
      if (await git(path, "status", "--porcelain")) throw Error("Commit changes before publishing");
      if (await git(path, "log", "-1", "--format=%H", lease.headSha + "..HEAD", "--", runtime))
        throw Error("Runtime assets cannot be published");
      if (lease.repoUrl && (await git(path, "remote", "get-url", "--push", "origin")) !== lease.repoUrl)
        throw Error("Unexpected origin");
      try {
        const info = await remoteGit(p.gitAuth, path, "ls-remote", "--symref", "origin", "HEAD");
        if (info.startsWith("ref: refs/heads/" + remoteBranch + "\t"))
          throw Error("Protected default branch");
        await remoteGit(
          p.gitAuth,
          path,
          "push",
          "--no-follow-tags",
          "origin",
          "refs/heads/" + branchName + ":refs/heads/" + remoteBranch,
        );
        return {
          pushed: true,
          remoteBranch,
          headSha,
          prTitle: p.title ?? branchName,
          prBody: p.summary ?? "",
        };
      } catch (e) {
        return { pushed: false, remoteBranch, headSha, error: (e as Error).message };
      }
    });
  }
  async merge(p: WorktreeMergeParams) {
    const { worktreePath: path, branchName } = p;
    const initialLease = this.lease(path, branchName);
    return this.withRepoLock(initialLease.root, async () => {
      const lease = this.lease(path, branchName);
      if (lease.verifiedHead !== undefined && lease.verifiedHead !== (await head(path)))
        throw Error("Gate has not passed on current commit");
      const { root, base } = lease;
      if (!lease.repoUrl && realpathSync(p.repoRoot) !== root) throw Error("Repository mismatch");
      if (
        base !== p.baseRef.replace(/^(refs\/heads\/|origin\/)/, "") ||
        (await current(path)) !== branchName ||
        (await git(path, "status", "--porcelain"))
      )
        throw Error("Unexpected merge source or base");
      let target = root;
      if (lease.repoUrl) {
        target = join(this.home, "worktrees", randomUUID());
        await git(root, "worktree", "add", target, base);
      }
      try {
        if ((await current(target)) !== base || (await git(target, "status", "--porcelain")))
          throw Error("Merge requires clean checked-out base");
        if (lease.repoUrl) await git(target, "merge", "--ff-only", "refs/remotes/origin/" + base);
        const before = await head(target);
        try {
          await git(
            target,
            "merge",
            p.strategy === "squash" ? "--squash" : "--ff-only",
            "refs/heads/" + branchName,
          );
          if (p.strategy === "squash")
            await git(target, "commit", "-m", p.commitMessage || "Merge " + branchName);
          return { merged: true, mergeCommitSha: await head(target) };
        } catch {
          const conflictFiles = (await git(target, "diff", "--name-only", "--diff-filter=U", "-z"))
            .split("\0")
            .filter(Boolean);
          // Squash does not create MERGE_HEAD, so abort alone cannot restore the index.
          try {
            await git(target, "merge", "--abort");
          } catch {
            if (p.strategy === "squash") await git(target, "reset", "--merge", before);
          }
          return { merged: false, conflictFiles };
        }
      } finally {
        if (lease.repoUrl) await git(root, "worktree", "remove", target);
      }
    });
  }
  async cleanup(p: WorktreeCleanupParams) {
    const initialLease = this.lease(p.worktreePath, p.branchName);
    return this.withRepoLock(initialLease.root, async () => {
      const lease = this.lease(p.worktreePath, p.branchName);
      if (!lease.repoUrl && realpathSync(p.repoRoot) !== lease.root)
        throw Error("Repository mismatch");
      rmSync(join(p.worktreePath, runtime), { recursive: true, force: true });
      await git(lease.root, "worktree", "remove", ...(p.force ? ["--force"] : []), p.worktreePath);
      this.leases.delete(p.worktreePath);
      await git(lease.root, "branch", "-D", "--", lease.branchName);
      return { cleaned: true };
    });
  }
}
