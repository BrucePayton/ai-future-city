import type { GitProviderKind } from "./project-space.js";

function isMember<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export type EnterpriseRole = "org_admin" | "project_owner" | "developer" | "node_contributor";

export const ENTERPRISE_ROLES: readonly EnterpriseRole[] = [
  "org_admin",
  "project_owner",
  "developer",
  "node_contributor",
] as const;

export function isEnterpriseRole(value: unknown): value is EnterpriseRole {
  return isMember(ENTERPRISE_ROLES, value);
}

export function normalizeEnterpriseRole(raw: unknown): EnterpriseRole {
  switch (raw) {
    case "org_admin":
    case "admin":
    case "superadmin":
      return "org_admin";
    case "project_owner":
    case "owner":
    case "lead":
      return "project_owner";
    case "node_contributor":
    case "node":
    case "contributor":
      return "node_contributor";
    default:
      return "developer";
  }
}

const ALL_PERMISSIONS = [
  "org:manage",
  "project:write",
  "project:delete",
  "project:read",
  "run:dispatch",
  "run:approve",
  "workspace:hosted",
  "artifact:write",
  "artifact:read",
  "node:pair",
  "node:revoke",
  "bot:write",
  "bot:read",
  "asset:write",
  "metrics:read",
] as const;

export type EnterprisePermission = (typeof ALL_PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<EnterpriseRole, readonly EnterprisePermission[]> = {
  org_admin: ALL_PERMISSIONS,
  project_owner: ALL_PERMISSIONS.filter(
    (permission) => permission !== "org:manage" && permission !== "node:revoke",
  ),
  developer: [
    "project:read",
    "run:dispatch",
    "run:approve",
    "workspace:hosted",
    "artifact:write",
    "artifact:read",
    "bot:write",
    "bot:read",
    "metrics:read",
  ],
  node_contributor: ["project:read", "node:pair", "bot:read", "bot:write", "artifact:read"],
};

export function getPermissionsForRole(roleInput: unknown): readonly EnterprisePermission[] {
  return ROLE_PERMISSIONS[normalizeEnterpriseRole(roleInput)];
}

export function hasEnterprisePermission(
  roleInput: unknown,
  permission: EnterprisePermission,
): boolean {
  return getPermissionsForRole(roleInput).includes(permission);
}

export type SsoProviderId = "oidc" | "feishu" | "dev_token";

export interface AuthProviderDescriptor {
  id: SsoProviderId;
  label: string;
  enabled: boolean;
  authorizeUrl?: string;
  clientId?: string;
}

export interface ListAuthProvidersResponse {
  ok: true;
  mode: "enforce" | "compat";
  nodeEnv: string;
  providers: AuthProviderDescriptor[];
}

export interface SsoExchangeRequest {
  provider: "oidc" | "feishu";
  code?: string;
  idToken?: string;
  redirectUri?: string;
  tenantId?: string;
  email?: string;
  displayName?: string;
  requestedRole?: EnterpriseRole;
}

export interface AuthMeUser {
  userId: string;
  tenantId: string;
  role: string;
  normalizedRole: EnterpriseRole;
  permissions: EnterprisePermission[];
  displayName: string;
  email?: string;
  ssoProvider?: SsoProviderId;
}

export interface SsoExchangeResponse {
  ok: true;
  token: string;
  expiresAt: number;
  user: AuthMeUser;
}

export interface AuthMeResponse {
  ok: true;
  authenticated: boolean;
  user: AuthMeUser;
}

/** Short-lived repository credential. Never persist in a remote URL or dispatch logs. */
export interface ScopedGitAuthGrant {
  username: string;
  token: string;
  expiresAt: number;
  provider?: GitProviderKind;
}

export interface MintScopedGitAuthResponse {
  ok: true;
  projectId: string;
  grant: ScopedGitAuthGrant;
}

export interface OutboundNetworkPolicy {
  enforceAllowlist: boolean;
  allowedDomains: string[];
}

export interface ResourceLimitPolicy {
  nice?: number;
  maxMemoryMb?: number;
  maxCpuPct?: number;
  dailyTokenBudget?: number;
  taskTokenBudget?: number;
}

export interface ResourceUsageSnapshot {
  tenantId: string;
  dateKey: string;
  tokensUsed: number;
  executionMs: number;
  preemptions: number;
  dailyTokenBudget?: number;
  circuitOpen: boolean;
}

export type ProjectArtifactKind = "wip_patch" | "design_doc" | "test_report" | "bundle" | "note";

export const PROJECT_ARTIFACT_KINDS: readonly ProjectArtifactKind[] = [
  "wip_patch",
  "design_doc",
  "test_report",
  "bundle",
  "note",
] as const;

export function isProjectArtifactKind(value: unknown): value is ProjectArtifactKind {
  return isMember(PROJECT_ARTIFACT_KINDS, value);
}

export interface ProjectArtifact {
  artifactId: string;
  projectId: string;
  tenantId: string;
  runId?: string;
  taskId?: string;
  sourceDispatchId?: string;
  sourceNodeId?: string;
  kind: ProjectArtifactKind;
  name: string;
  contentType: string;
  content: string;
  sha256: string;
  sizeBytes: number;
  baseCommitSha?: string;
  branchName?: string;
  uncommittedFiles?: string[];
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface CreateProjectArtifactInput {
  runId?: string;
  taskId?: string;
  sourceDispatchId?: string;
  sourceNodeId?: string;
  kind: ProjectArtifactKind;
  name: string;
  contentType?: string;
  content: string;
  baseCommitSha?: string;
  branchName?: string;
  uncommittedFiles?: string[];
  metadata?: Record<string, unknown>;
}

export interface ResumeWipPatchDescriptor {
  artifactId: string;
  patch: string;
  baseCommitSha?: string;
  uncommittedFiles?: string[];
  fromNodeId?: string;
}

export type ProjectWorkspaceMode = "hybrid" | "endpoint_mirror" | "hosted_mcp";

export function isProjectWorkspaceMode(value: unknown): value is ProjectWorkspaceMode {
  return value === "hybrid" || value === "endpoint_mirror" || value === "hosted_mcp";
}

export type HostedWorkspaceStatus = "active" | "closed" | "failed";

export interface HostedWorkspace {
  workspaceId: string;
  projectId: string;
  tenantId: string;
  runId?: string;
  taskId?: string;
  branchName: string;
  baseRef: string;
  headSha: string;
  status: HostedWorkspaceStatus;
  createdBy: string;
  mcpEndpointPath: string;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateHostedWorkspaceInput {
  runId?: string;
  taskId?: string;
  branchName?: string;
  baseRef?: string;
  ttlMinutes?: number;
}

export interface CreateHostedWorkspaceResponse {
  ok: true;
  workspace: HostedWorkspace;
  mcpToken: string;
  mcpEndpointPath: string;
  expiresAt: number;
}

export const WORKSPACE_MCP_TOOLS = [
  "fs_list",
  "fs_read",
  "fs_write",
  "code_search",
  "run_gate",
  "git_status",
  "git_diff",
  "git_commit",
  "git_publish_branch",
] as const;

export type WorkspaceMcpToolName = (typeof WORKSPACE_MCP_TOOLS)[number];

export function isWorkspaceMcpToolName(value: unknown): value is WorkspaceMcpToolName {
  return isMember(WORKSPACE_MCP_TOOLS, value);
}

export interface WorkspaceMcpToolDefinition {
  name: WorkspaceMcpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ExternalWebhookTriggerInput {
  title?: string;
  goal: string;
  botSlug?: string;
  baseRef?: string;
  autoPlan?: boolean;
  autoDispatch?: boolean;
  externalRef?: string;
}

export interface ExternalTriggerRunReceipt {
  ok: true;
  runId: string;
  projectId: string;
  plannedTaskCount: number;
  assignedBotSlug?: string;
}

export interface FeishuCardActionPayload {
  itemId: string;
  resolution: string;
  retry?: boolean;
  operatorId?: string;
}
