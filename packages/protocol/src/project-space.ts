import type { NodeCapabilities, NodeHostType } from "./node-bridge.js";
import type { AgentDialectId } from "./orchestration.js";
import type { ProjectWorkspaceMode } from "./enterprise.js";

export type GitProviderKind = "none" | "github" | "gitlab" | "gitea";

export function isGitProviderKind(value: unknown): value is GitProviderKind {
  return value === "none" || value === "github" || value === "gitlab" || value === "gitea";
}

export type ProjectAccessPolicy = "tenant_open" | "team_only" | "allowlist";
export type ProjectSpaceStatus = "active" | "archived";

export function isProjectAccessPolicy(value: unknown): value is ProjectAccessPolicy {
  return value === "tenant_open" || value === "team_only" || value === "allowlist";
}

export function isProjectSpaceStatus(value: unknown): value is ProjectSpaceStatus {
  return value === "active" || value === "archived";
}

export interface ProjectSpace {
  workspaceMode?: ProjectWorkspaceMode;
  /** Gateway environment variable name only. */
  webhookSecretEnvRef?: string;
  outboundAllowedDomains?: string[];
  dailyTokenBudget?: number;
  ownerUserId?: string;
  requireQaReview?: boolean;
  projectId: string;
  tenantId: string;
  slug: string;
  name: string;
  description: string;
  repoUrl: string;
  gitProvider?: GitProviderKind;
  gitApiBaseUrl?: string;
  gitRepoPath?: string;
  /** Approved gateway environment variable name only. Never store a token value. */
  gitTokenEnvRef?: string;
  autoCreatePr?: boolean;
  defaultBranch: string;
  defaultGateCommand: string;
  defaultMcpIds: string[];
  defaultSkillIds: string[];
  contextDocMd: string;
  accessPolicy: ProjectAccessPolicy;
  allowedNodeIds: string[];
  allowAutoMerge: boolean;
  publishPrBranchPrefix: string;
  status: ProjectSpaceStatus;
  createdAt: number;
  updatedAt: number;
}

type ProjectSpaceFields = Omit<
  ProjectSpace,
  "projectId" | "tenantId" | "createdAt" | "updatedAt"
>;

export type CreateProjectSpaceInput = Pick<ProjectSpaceFields, "slug" | "name" | "repoUrl"> &
  Partial<Omit<ProjectSpaceFields, "slug" | "name" | "repoUrl" | "status">>;

export type UpdateProjectSpaceInput = Partial<ProjectSpaceFields>;

export interface ListProjectSpacesResponse {
  ok: true;
  projects: ProjectSpace[];
}

export interface CreatePairingCodeInput {
  label?: string;
  allowedProjectIds?: string[];
}

export interface PairingCodeRecord extends CreatePairingCodeInput {
  /** Six decimal digits, including any leading zeros. */
  code: string;
  tenantId: string;
  createdBy?: string;
  expiresAt: number;
  usedAt?: number;
  usedByNodeId?: string;
  createdAt: number;
}

export interface CreatePairingCodeResponse {
  ok: true;
  code: string;
  expiresAt: number;
  joinCommand: string;
}

export interface NodePairRequest {
  code: string;
  nodeId?: string;
  hostname: string;
  hostType?: NodeHostType;
  os?: string;
  arch?: string;
  capabilities?: Partial<NodeCapabilities>;
}

export interface NodePairResponse {
  ok: true;
  nodeId: string;
  tenantId: string;
  nodeToken: string;
  gatewayWsUrl: string;
  expiresAt?: number;
}

export interface NodeCredentialSummary {
  nodeId: string;
  tenantId: string;
  label?: string;
  revoked: boolean;
  revokedAt?: number;
  createdAt: number;
  lastUsedAt?: number;
}

export interface DetectedAgentInfo {
  dialect: AgentDialectId | string;
  binary: string;
  version?: string;
  available: boolean;
  supportsNonInteractive: boolean;
}
