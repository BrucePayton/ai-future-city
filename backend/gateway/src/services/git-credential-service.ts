import type { ProjectSpace, ScopedGitAuthGrant } from "@aifc/protocol";

export const gitTokenName =
  /^(AIFC_GIT_TOKEN|GITHUB_|GITLAB_|GITEA_)[A-Z0-9_]*$/;

export function mintScopedGitAuth(
  project: ProjectSpace,
  ttlMs = 30 * 60_000,
): ScopedGitAuthGrant | undefined {
  const ref = project.gitTokenEnvRef;
  if (!ref || !gitTokenName.test(ref)) return;
  const token = process.env[ref];
  if (!token?.trim()) return;
  return {
    username: project.gitProvider === "gitlab" ? "oauth2" : "x-access-token",
    token,
    expiresAt: Date.now() + ttlMs,
    provider: project.gitProvider,
  };
}
