import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  ProjectSpace,
  HostedWorkspace,
  CreateHostedWorkspaceInput,
  CreateHostedWorkspaceResponse,
} from "@aifc/protocol";
import { ProjectError } from "../db/project-space-store.js";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { mintScopedGitAuth } from "./git-credential-service.js";

export type Session = {
  workspace: HostedWorkspace;
  project: ProjectSpace;
  worktreePath: string;
  mirror: string;
  timer: NodeJS.Timeout;
};
export const execute = promisify(execFile);
export async function git(cwd: string, args: string[], project?: ProjectSpace) {
  const grant = project && mintScopedGitAuth(project);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  let dir;
  try {
    if (grant) {
      dir = mkdtempSync(join(tmpdir(), "askpass-"));
      env.GIT_ASKPASS = join(dir, "ask");
      writeFileSync(
        env.GIT_ASKPASS,
        '#!/bin/sh\ncase "$1" in *Username*) echo "$GIT_USER";; *) echo "$GIT_PASSWORD";; esac\n',
        { mode: 0o700 },
      );
      env.LC_ALL = "C";
      env.GIT_USER = grant.username;
      env.GIT_PASSWORD = grant.token;
    }
    return (
      await execute(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args],
        { cwd, env, timeout: 60000 },
      )
    ).stdout.trimEnd();
  } catch {
    throw new ProjectError(400, "Git operation failed: " + args[0]);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
export function safeBranch(name: string) {
  return (
    typeof name === "string" &&
    /^[\w][\w./-]*$/.test(name) &&
    !name.includes("..") &&
    !/^(main|master)$/i.test(name)
  );
}
export class HostedWorkspaceManager {
  private sessions = new Map<string, Session>();
  constructor(
    private nodeEnv = process.env.NODE_ENV,
    private root = process.env.AIFC_HOSTED_WORKSPACE_ROOT ||
      join(tmpdir(), "aifc-hosted-workspaces"),
  ) {}
  get count() {
    return this.sessions.size;
  }
  async createWorkspace(
    tenantId: string,
    project: ProjectSpace,
    createdBy: string,
    input: CreateHostedWorkspaceInput,
    jwtSecret: string,
  ): Promise<CreateHostedWorkspaceResponse> {
    const { projectId, repoUrl } = project;
    if (
      tenantId !== project.tenantId ||
      project.status !== "active" ||
      (!/^https:\/\//.test(repoUrl) &&
        !(this.nodeEnv !== "production" && repoUrl.startsWith("file://")))
    )
      throw new ProjectError(400, "Invalid hosted repository");
    const remote = new URL(repoUrl);
    if (
      remote.username ||
      remote.password ||
      !/^[-a-zA-Z0-9_]+$/.test(projectId)
    )
      throw new ProjectError(400, "Invalid hosted project");
    const workspaceId = randomUUID(),
      branchName =
        input.branchName ||
        `${project.publishPrBranchPrefix || "aifc/"}hosted-${workspaceId.slice(0, 8)}`,
      baseRef = input.baseRef || project.defaultBranch || "main";
    const ttl = input.ttlMinutes ?? 30;
    if (
      !safeBranch(branchName) ||
      branchName === project.defaultBranch ||
      typeof baseRef !== "string" ||
      !/^\w[\w./-]*$/.test(baseRef) ||
      baseRef.includes("..") ||
      !Number.isFinite(ttl) ||
      ttl <= 0
    )
      throw new ProjectError(400, "Invalid branch, base or TTL");
    const mirrors = join(this.root, "mirrors"),
      mirror = join(mirrors, projectId + ".git"),
      worktreePath = join(this.root, "worktrees", workspaceId);
    for (const path of [mirrors, join(this.root, "worktrees")])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!existsSync(mirror))
      await git(mirrors, ["clone", "--bare", "--", repoUrl, mirror], project);
    if ((await git(mirror, ["remote", "get-url", "origin"])) !== repoUrl)
      throw new ProjectError(409, "Mirror origin changed");
    await git(
      mirror,
      ["fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*"],
      project,
    );
    const ref = baseRef.replace(/^(origin\/|refs\/heads\/)/, "");
    const headSha = await git(mirror, [
      "rev-parse",
      "--verify",
      (/^[a-f0-9]{40}$/.test(ref) ? ref : "refs/remotes/origin/" + ref) +
        "^{commit}",
    ]);
    await git(mirror, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      headSha,
    ]);
    const { token: mcpToken, expiresAt } = signJwtHs256(
      {
        sub: createdBy,
        userId: createdBy,
        tenantId,
        role: "workspace_mcp",
        scope: "workspace_mcp",
        workspaceId,
        projectId,
        expiresInSec: Math.max(1, Math.floor(Math.min(240, ttl) * 60)),
      },
      jwtSecret,
    );
    const mcpEndpointPath = "/api/mcp/workspaces/" + workspaceId,
      createdAt = Date.now();
    const workspace: HostedWorkspace = {
      workspaceId,
      tenantId,
      projectId,
      runId: input.runId,
      taskId: input.taskId,
      branchName,
      baseRef,
      headSha,
      createdBy,
      createdAt,
      updatedAt: createdAt,
      status: "active",
      expiresAt,
      mcpEndpointPath,
    };
    const timer = setTimeout(
      () =>
        void this.closeWorkspace(tenantId, projectId, workspaceId).catch(
          () => {},
        ),
      expiresAt - Date.now(),
    ).unref();
    this.sessions.set(workspaceId, {
      workspace,
      project,
      mirror,
      worktreePath,
      timer,
    });
    return { ok: true, workspace, mcpEndpointPath, mcpToken, expiresAt };
  }
  listWorkspaces(tenant: string, id: string) {
    return [...this.sessions.values()]
      .map((s) => s.workspace)
      .filter((w) => w.tenantId === tenant && w.projectId === id);
  }
  getWorkspace(tenant: string, id: string) {
    const s = this.sessions.get(id);
    return s?.workspace.tenantId === tenant ? s : undefined;
  }
  async closeWorkspace(tenant: string, project: string, id: string) {
    const s = this.getWorkspace(tenant, id);
    if (!s || s.workspace.projectId !== project) return false;
    await git(s.mirror, ["worktree", "remove", "--force", s.worktreePath]);
    await git(s.mirror, ["branch", "-D", "--", s.workspace.branchName]);
    clearTimeout(s.timer);
    s.workspace.status = "closed";
    this.sessions.delete(id);
    return true;
  }
  async disposeAll() {
    for (const { workspace: w } of this.sessions.values())
      await this.closeWorkspace(w.tenantId, w.projectId, w.workspaceId);
  }
}
