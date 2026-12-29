import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import type {
  WorktreeProvisionParams,
  WorktreeMergeParams,
  WorktreePublishBranchParams,
  WorktreeCleanupParams,
} from "@aifc/protocol";
import { checkPath } from "./sandbox.js";

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)("git", args, {
    cwd,
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
  readonly roots: string[];
  constructor(
    private home: string,
    roots: string[],
    private tenant: string,
  ) {
    this.roots = roots.map((r) => realpathSync(r));
  }
  private async mirror(url: string, projectId?: string) {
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
    if (!existsSync(root)) {
      await git(dir, "clone", "--bare", "--", url, root);
    } else if ((await git(root, "remote", "get-url", "origin")) !== url)
      throw Error("Mirror origin mismatch");
    // Bare clones lack a default fetch refspec. Keep incoming refs separate from task branches.
    await git(root, "fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*");
    return root;
  }
  async provision(p: WorktreeProvisionParams) {
    const branchName = ref(p.branchName),
      base = ref(p.baseRef.replace(/^(refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, ""));
    if (branchName === base || /^(main|master)$/i.test(branchName)) throw Error("Protected branch");
    let root: string;
    if (p.repoRoot) {
      root = realpathSync(p.repoRoot);
      if (
        !this.roots.includes(root) ||
        realpathSync(await git(root, "rev-parse", "--show-toplevel")) !== root
      )
        throw Error("Repository outside whitelist");
    } else if (p.repoUrl) root = await this.mirror(p.repoUrl, p.projectId);
    else throw Error("Expected repository");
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
  }
  lease(path: string, branch?: string) {
    const lease = this.leases.get(path);
    if (!lease || realpathSync(path) !== path || (branch !== undefined && lease.branchName !== branch))
      throw Error("Unknown worktree or branch");
    return lease;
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
      const info = await git(path, "ls-remote", "--symref", "origin", "HEAD");
      if (info.startsWith("ref: refs/heads/" + remoteBranch + "\t"))
        throw Error("Protected default branch");
      await git(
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
  }
  async merge(p: WorktreeMergeParams) {
    const { worktreePath: path, branchName } = p;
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
  }
  async cleanup(p: WorktreeCleanupParams) {
    const lease = this.lease(p.worktreePath, p.branchName);
    if (!lease.repoUrl && realpathSync(p.repoRoot) !== lease.root) throw Error("Repository mismatch");
    rmSync(join(p.worktreePath, runtime), { recursive: true, force: true });
    await git(lease.root, "worktree", "remove", ...(p.force ? ["--force"] : []), p.worktreePath);
    this.leases.delete(p.worktreePath);
    await git(lease.root, "branch", "-D", "--", lease.branchName);
    return { cleaned: true };
  }
}
