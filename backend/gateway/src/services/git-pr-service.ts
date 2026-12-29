import { gitTokenName } from "./git-credential-service.js";
import {
  isGitProviderKind,
  type ProjectSpace,
  type VerificationReceipt,
} from "@aifc/protocol";

type Settings = {
  tenantId: string;
  repoUrl: string;
  gitProvider?: string;
  gitApiBaseUrl?: string;
  gitRepoPath?: string;
  gitTokenEnvRef?: string;
  autoCreatePr?: boolean;
};
type Result = Pick<
  VerificationReceipt,
  "prState" | "prUrl" | "prNumber" | "prProvider" | "prError"
>;

// AIFC_GIT_PR_ALLOWLIST is an operator-managed JSON array of exact Settings tuples.
export function validateGitSettings(p: Settings) {
  const {
    gitProvider: provider = "none",
    gitRepoPath: path = "",
    gitApiBaseUrl: base = "",
    gitTokenEnvRef: ref = "",
  } = p;
  if (
    !isGitProviderKind(provider) ||
    (ref && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref))
  )
    return false;
  if (
    path &&
    (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(path) ||
      path.split("/").some((s) => s === "." || s === ".."))
  )
    return false;
  try {
    if (base) {
      const url = new URL(base);
      if (
        url.username ||
        url.password ||
        /[?#\\\s@]/.test(base) ||
        !(
          url.protocol === "https:" ||
          (url.protocol === "http:" &&
            url.hostname === "127.0.0.1" &&
            process.env.NODE_ENV === "test")
        )
      )
        return false;
    }
    if (!ref && !p.autoCreatePr) return true;
    if (gitTokenName.test(ref) && !p.autoCreatePr) {
      // Restrict private repository bindings when an operator supplies a registry.
      const entries: Settings[] = JSON.parse(
        process.env.AIFC_GIT_PR_ALLOWLIST || "[]",
      );
      return (
        !entries.length ||
        entries.some(
          (e) =>
            e.tenantId === p.tenantId &&
            e.repoUrl === p.repoUrl &&
            e.gitTokenEnvRef === ref,
        )
      );
    }
    if (
      !ref ||
      !path ||
      !base ||
      provider === "none" ||
      !p.repoUrl
        .replace(/\.git$/, "")
        .replace(/^git@[^:]+:/, "/")
        .endsWith("/" + path)
    )
      return false;
    const entries: Settings[] = JSON.parse(
      process.env.AIFC_GIT_PR_ALLOWLIST ?? "[]",
    );
    return entries.some(
      (e) =>
        e.tenantId === p.tenantId &&
        e.repoUrl === p.repoUrl &&
        e.gitProvider === provider &&
        e.gitRepoPath === path &&
        e.gitApiBaseUrl === base &&
        e.gitTokenEnvRef === ref,
    );
  } catch {
    return false;
  }
}

export async function createGitPr(
  project: ProjectSpace,
  source: string,
  target: string,
  title: string,
  body: string,
): Promise<Result> {
  const {
    gitProvider: provider,
    gitTokenEnvRef: ref,
    gitRepoPath: path,
    gitApiBaseUrl: base,
  } = project;
  const draft = { prState: "draft_only" } as const;
  if (!project.autoCreatePr || !provider || provider === "none" || !ref)
    return draft;
  const failed = (prError: string): Result => ({
    prState: "failed",
    prProvider: provider,
    prError,
  });
  if (!base || !path || !validateGitSettings(project))
    return failed("Git configuration not authorized");
  const token = process.env[ref];
  if (!token) return draft;
  const lab = provider === "gitlab";
  const endpoint =
    base.replace(/\/+$/, "") +
    (lab
      ? "/projects/" + encodeURIComponent(path) + "/merge_requests"
      : "/repos/" + path + "/pulls");
  const headers: Record<string, string> = lab
    ? { "PRIVATE-TOKEN": token }
    : { Authorization: (provider === "github" ? "Bearer " : "token ") + token };
  const signal = AbortSignal.timeout(10000);
  const branches = lab
    ? { source_branch: source, target_branch: target }
    : { head: source, base: target };
  try {
    const query = new URLSearchParams(
      lab
        ? { state: "opened", source_branch: source, target_branch: target }
        : {
            state: "open",
            head: path.split("/")[0] + ":" + source,
            base: target,
          },
    );
    const existing = await fetch(endpoint + "?" + query, {
      headers,
      signal,
      redirect: "error",
    });
    if (!existing.ok) return failed("Git lookup HTTP " + existing.status);
    const items = (await existing.json()) as Record<string, any>[];
    let item = items.find((v) =>
      lab
        ? v.state === "opened" &&
          v.source_branch === source &&
          v.target_branch === target &&
          v.source_project_id === v.target_project_id
        : v.state === "open" &&
          v.head?.ref === source &&
          v.base?.ref === target &&
          v.head.repo?.full_name === path,
    );
    if (!item) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        signal,
        redirect: "error",
        body: JSON.stringify({
          ...branches,
          title,
          ...(lab ? { description: body } : { body }),
        }),
      });
      if (!response.ok) return failed("Git creation HTTP " + response.status);
      item = (await response.json()) as Record<string, unknown>;
    }
    const prNumber = lab ? item.iid : item.number,
      prUrl = lab ? item.web_url : item.html_url;
    if (
      !Number.isSafeInteger(prNumber) ||
      prNumber <= 0 ||
      typeof prUrl !== "string" ||
      prUrl.includes(token)
    )
      return failed("Invalid Git response");
    const url = new URL(prUrl);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(url.protocol === "https:" || url.origin === new URL(base).origin)
    )
      return failed("Invalid Git link");
    return { prState: "opened", prNumber, prUrl, prProvider: provider };
  } catch {
    return failed("Git API unavailable or invalid response");
  }
}
