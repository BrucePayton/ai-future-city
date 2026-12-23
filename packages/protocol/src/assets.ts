/**
 * AIFutureCity Enterprise MCP & Skills Asset Registry and Ephemeral Mount Protocol (SSOT)
 *
 * Supports multi-tenant enterprise asset management (`/api/assets/mcp`, `/api/assets/skills`)
 * and zero-residue per-dispatch ephemeral mounting into `<worktreePath>/.aifc-runtime/`.
 */

export type AssetVisibility = "tenant" | "team" | "public";

export const ASSET_VISIBILITIES: readonly AssetVisibility[] = [
  "tenant",
  "team",
  "public",
] as const;

export type AssetStatus = "active" | "deprecated";

export const ASSET_STATUSES: readonly AssetStatus[] = [
  "active",
  "deprecated",
] as const;

export type McpTransportType = "stdio" | "sse" | "http";

export const MCP_TRANSPORT_TYPES: readonly McpTransportType[] = [
  "stdio",
  "sse",
  "http",
] as const;

export interface McpAsset {
  id: string;
  tenantId: string;
  namespace: string;
  name: string;
  /** Semantic version string, e.g. `"1.0.0"`. */
  version: string;
  description: string;
  transport: McpTransportType;
  /** Executable command when `transport === "stdio"`. */
  command?: string;
  /** Command-line arguments when `transport === "stdio"`. */
  args?: string[];
  /** Endpoint URL when `transport === "sse" | "http"`. */
  url?: string;
  /**
   * Secret/environment variable name references ONLY (e.g. `["GITHUB_TOKEN"]`).
   * Plaintext secret values must never be stored or transmitted here.
   */
  envRefs: string[];
  visibility: AssetVisibility;
  tags: string[];
  status: AssetStatus;
  createdAt: number;
  updatedAt: number;
}

export interface SkillAsset {
  id: string;
  tenantId: string;
  namespace: string;
  name: string;
  /** Semantic version string, e.g. `"1.0.0"`. */
  version: string;
  description: string;
  /** Markdown skill instructions materialized to `.aifc-runtime/skills/<name>/SKILL.md` on dispatch. */
  contentMd: string;
  visibility: AssetVisibility;
  tags: string[];
  status: AssetStatus;
  createdAt: number;
  updatedAt: number;
}

/**
 * Ephemeral MCP server descriptor delivered to an execution node for a single dispatch.
 * Materialized under `<worktreePath>/.aifc-runtime/mcp-servers.json` (`AIFC_MCP_CONFIG_PATH`).
 */
export interface MountedMcpAsset {
  id: string;
  namespace: string;
  name: string;
  version: string;
  transport: McpTransportType;
  command?: string;
  args?: string[];
  url?: string;
  envRefs: string[];
}

/**
 * Ephemeral Skill descriptor delivered to an execution node for a single dispatch.
 * Materialized under `<worktreePath>/.aifc-runtime/skills/<name>/SKILL.md` (`AIFC_SKILLS_DIR`).
 */
export interface MountedSkillAsset {
  id: string;
  namespace: string;
  name: string;
  version: string;
  description?: string;
  contentMd: string;
}

/**
 * Per-dispatch ephemeral assets payload attached to `DispatchExecuteParams.mountedAssets`.
 * Destroyed automatically alongside worktree cleanup with zero global host residue.
 */
export interface MountedDispatchAssets {
  mcpServers: MountedMcpAsset[];
  skills: MountedSkillAsset[];
}

/**
 * Asset ID references bound to an `OrchestrationRun`, `OrchestrationTask`, or dispatch request.
 */
export interface MountedAssetIds {
  mcpIds?: string[];
  skillIds?: string[];
}

// ============================================================================
// REST CRUD Input / Response Payloads (`/api/assets/mcp` & `/api/assets/skills`)
// ============================================================================

export interface CreateMcpAssetInput {
  id?: string;
  tenantId?: string;
  namespace: string;
  name: string;
  version?: string;
  description?: string;
  transport: McpTransportType;
  command?: string;
  args?: string[];
  url?: string;
  envRefs?: string[];
  visibility?: AssetVisibility;
  tags?: string[];
  status?: AssetStatus;
}

export interface UpdateMcpAssetInput {
  namespace?: string;
  name?: string;
  version?: string;
  description?: string;
  transport?: McpTransportType;
  command?: string;
  args?: string[];
  url?: string;
  envRefs?: string[];
  visibility?: AssetVisibility;
  tags?: string[];
  status?: AssetStatus;
}

export interface CreateSkillAssetInput {
  id?: string;
  tenantId?: string;
  namespace: string;
  name: string;
  version?: string;
  description?: string;
  contentMd: string;
  visibility?: AssetVisibility;
  tags?: string[];
  status?: AssetStatus;
}

export interface UpdateSkillAssetInput {
  namespace?: string;
  name?: string;
  version?: string;
  description?: string;
  contentMd?: string;
  visibility?: AssetVisibility;
  tags?: string[];
  status?: AssetStatus;
}

export interface ListMcpAssetsResponse {
  ok: true;
  items: McpAsset[];
  total: number;
}

export interface ListSkillAssetsResponse {
  ok: true;
  items: SkillAsset[];
  total: number;
}

export function isAssetVisibility(value: unknown): value is AssetVisibility {
  return (
    typeof value === "string" &&
    (ASSET_VISIBILITIES as readonly string[]).includes(value)
  );
}

export function isAssetStatus(value: unknown): value is AssetStatus {
  return (
    typeof value === "string" &&
    (ASSET_STATUSES as readonly string[]).includes(value)
  );
}

export function isMcpTransportType(value: unknown): value is McpTransportType {
  return (
    typeof value === "string" &&
    (MCP_TRANSPORT_TYPES as readonly string[]).includes(value)
  );
}
