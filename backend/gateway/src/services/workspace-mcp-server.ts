import {
  lstatSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { resolve, relative, dirname, join, sep } from "node:path";
import {
  WORKSPACE_MCP_TOOLS,
  DEFAULT_BLOCKED_COMMAND_PATTERNS,
  hasEnterprisePermission,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type WorkspaceMcpToolDefinition,
} from "@aifc/protocol";
import { verifyJwtHs256 } from "../server/auth-middleware.js";
import { ProjectError } from "../db/project-space-store.js";
import {
  git,
  execute,
  safeBranch,
  type Session,
  type HostedWorkspaceManager,
} from "./hosted-workspace.js";
import { createGitPr as createPullRequestForProject } from "./git-pr-service.js";

const hidden = (name: string) => /^\.(git|aifc-runtime)$/i.test(name);
function contained(root: string, name: string) {
  if (
    typeof name !== "string" ||
    name.split(/[\\/]/).some((p) => p === ".." || hidden(p))
  )
    throw Error("Forbidden path");
  const base = realpathSync(root),
    target = resolve(base, name);
  if (target !== base && !target.startsWith(base + sep))
    throw Error("Outside worktree");
  let current = base;
  for (const part of relative(base, target).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (
      stat.isSymbolicLink() ||
      realpathSync(current) !== current ||
      (stat.isFile() && stat.nlink > 1)
    )
      throw Error("Forbidden link");
  }
  return target;
}
const fields = [
  ["path"],
  ["path"],
  ["path", "content"],
  ["pattern", "path"],
  ["command"],
  [],
  ["staged"],
  ["message", "authorName", "authorEmail"],
  ["title", "summary"],
];
const tools: WorkspaceMcpToolDefinition[] = WORKSPACE_MCP_TOOLS.map(
  (name, i) => ({
    name,
    description: name.replaceAll("_", " "),
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        fields[i].map((k) => [
          k,
          { type: k === "staged" ? "boolean" : "string" },
        ]),
      ),
      required: fields[i].slice(0, [0, 1, 2, 1, 0, 0, 0, 1, 0][i]),
    },
  }),
);

export class WorkspaceMcpServer {
  constructor(
    private manager: HostedWorkspaceManager,
    private secret: string,
  ) {}
  async handle(
    id: string,
    token: string | null,
    request: JsonRpcRequest,
  ): Promise<JsonRpcResponse> {
    const verified = verifyJwtHs256(token || "", this.secret, true);
    if (!verified.ok)
      throw new ProjectError(401, "Invalid workspace credentials");
    const c = verified.claims,
      s = this.manager.getWorkspace(c.tenantId, id);
    if (
      !s ||
      s.workspace.expiresAt <= Date.now() ||
      (c.scope === "workspace_mcp" || c.role === "workspace_mcp"
        ? c.scope !== "workspace_mcp" ||
          c.workspaceId !== id ||
          c.projectId !== s.workspace.projectId
        : !hasEnterprisePermission(c.role, "workspace:hosted"))
    )
      throw new ProjectError(403, "Workspace access denied");
    const reply = { jsonrpc: "2.0" as const, id: request?.id ?? null };
    if (request?.jsonrpc !== "2.0")
      return { ...reply, error: { code: -32600, message: "Invalid request" } };
    switch (request.method) {
      case "initialize":
        return {
          ...reply,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "aifc-workspace-mcp", version: "1.0.0" },
          },
        };
      case "notifications/initialized":
        return { ...reply, result: { ok: true } };
      case "tools/list":
        return { ...reply, result: { tools } };
      case "tools/call": {
        try {
          const payload = await this.call(
            s,
            request.params?.name,
            request.params?.arguments ?? {},
          );
          return {
            ...reply,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: false,
            },
          };
        } catch (error) {
          return {
            ...reply,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : "Tool failed",
            },
          };
        }
      }
      default:
        return {
          ...reply,
          error: { code: -32601, message: "Method not found" },
        };
    }
  }
  private async call(
    { workspace: w, worktreePath, project }: Session,
    name: unknown,
    args: unknown,
  ) {
    const root = realpathSync(worktreePath);
    const a = args as Record<string, unknown>;
    function str(k: string, fallback?: string) {
      const v = a[k] ?? fallback;
      if (typeof v !== "string") throw Error("Expected string: " + k);
      return v;
    }
    const path = () => contained(root, str("path", "."));
    const entries = (dir: string) =>
      readdirSync(dir, { withFileTypes: true }).filter(
        (e) => !hidden(e.name) && !e.isSymbolicLink(),
      );
    switch (name) {
      case "fs_list":
        return {
          entries: entries(path()).map((e) => ({
            name: e.name,
            type: e.isDirectory() ? "directory" : "file",
          })),
        };
      case "fs_read": {
        const file = contained(root, str("path"));
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
          throw Error("Expected a text file up to 4 MiB");
        return { content: readFileSync(file, "utf8") };
      }
      case "fs_write": {
        const file = contained(root, str("path"));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, str("content"), "utf8");
        return { written: true };
      }
      case "code_search": {
        const pattern = str("pattern"),
          matches: { file: string; line: number; text: string }[] = [];
        function visit(file: string) {
          if (matches.length >= 100) return;
          const stat = lstatSync(file);
          if (stat.isDirectory()) {
            for (const e of entries(file))
              if (e.name !== "node_modules" && matches.length < 100)
                visit(contained(root, relative(root, join(file, e.name))));
          } else if (stat.isFile() && stat.size <= 4 * 1024 * 1024) {
            const text = readFileSync(file, "utf8");
            if (text.includes("\0")) return;
            for (const [i, line] of text.split("\n").entries())
              if (line.includes(pattern)) {
                matches.push({
                  file: relative(root, file),
                  line: i + 1,
                  text: line,
                });
                if (matches.length === 100) break;
              }
          }
        }
        visit(path());
        return { matches };
      }
      case "run_gate": {
        const command = str("command", "") || project.defaultGateCommand;
        if (
          !command ||
          DEFAULT_BLOCKED_COMMAND_PATTERNS.some((p) =>
            new RegExp(p, "i").test(command),
          )
        )
          throw Error("Blocked command");
        try {
          const { stdout, stderr } = await execute("/bin/sh", ["-c", command], {
            cwd: root,
            timeout: 60000,
            env: { PATH: process.env.PATH, HOME: root },
          });
          return { exitCode: 0, stdout, stderr };
        } catch (e) {
          const err = e as { code?: number; stdout: string; stderr: string };
          return {
            exitCode: err.code ?? 1,
            stdout: err.stdout,
            stderr: err.stderr,
          };
        }
      }
      case "git_status":
        return { status: await git(root, ["status", "--short", "--branch"]) };
      case "git_diff":
        return {
          diff: await git(root, ["diff", ...(a.staged ? ["--staged"] : [])]),
        };
      case "git_commit": {
        const message = str("message");
        await git(root, ["add", "-A"]);
        const summary = await git(root, [
          "-c",
          "user.name=" + str("authorName", "Workspace"),
          "-c",
          "user.email=" + str("authorEmail", "workspace@example.invalid"),
          "commit",
          "-m",
          message,
        ]);
        w.headSha = await git(root, ["rev-parse", "HEAD"]);
        w.updatedAt = Date.now();
        return { commitSha: w.headSha, summary };
      }
      case "git_publish_branch": {
        const branch = w.branchName;
        if (
          !safeBranch(branch) ||
          (await git(root, ["remote", "get-url", "--push", "origin"])) !==
            project.repoUrl
        )
          throw Error("Invalid publish target");
        const ref = "refs/heads/" + branch;
        await git(root, ["push", "origin", ref + ":" + ref], project);
        const pr = project.autoCreatePr
          ? await createPullRequestForProject(
              project,
              branch,
              project.defaultBranch,
              str("title", branch),
              str("summary", ""),
            )
          : {};
        return { pushed: true, branchName: branch, headSha: w.headSha, ...pr };
      }
      default:
        throw Error("Unknown tool");
    }
  }
}
