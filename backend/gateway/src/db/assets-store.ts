/**
 * Dual-mode (SQLite + PostgreSQL) isomorphic persistence store for enterprise
 * MCP Server & Skill assets (`mcp_assets`, `skill_assets`) and per-dispatch
 * zero-residue asset resolution (`MountedDispatchAssets`).
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isAssetStatus,
  isAssetVisibility,
  isMcpTransportType,
  type AssetStatus,
  type AssetVisibility,
  type CreateMcpAssetInput,
  type CreateSkillAssetInput,
  type McpAsset,
  type McpTransportType,
  type MountedAssetIds,
  type MountedDispatchAssets,
  type MountedMcpAsset,
  type MountedSkillAsset,
  type SkillAsset,
  type UpdateMcpAssetInput,
  type UpdateSkillAssetInput,
} from "@aifc/protocol";
import type { Pool } from "pg";

import { isSameTenant } from "../server/auth-middleware.js";
import { DEFAULT_TENANT_ID } from "./client.js";

export class AssetStoreValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = "INVALID_ASSET_INPUT", statusCode = 400) {
    super(message);
    this.name = "AssetStoreValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ListAssetsFilter {
  requesterTenantId?: string;
  tenantId?: string;
  visibility?: AssetVisibility;
  status?: AssetStatus;
  tag?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface IAssetsStore {
  init(): Promise<void>;
  listMcpAssets(
    filter?: ListAssetsFilter,
  ): Promise<{ items: McpAsset[]; total: number }>;
  getMcpAsset(id: string): Promise<McpAsset | undefined>;
  createMcpAsset(input: CreateMcpAssetInput): Promise<McpAsset>;
  updateMcpAsset(
    id: string,
    input: UpdateMcpAssetInput,
    requesterTenantId?: string,
  ): Promise<McpAsset>;
  deleteMcpAsset(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean }>;

  listSkillAssets(
    filter?: ListAssetsFilter,
  ): Promise<{ items: SkillAsset[]; total: number }>;
  getSkillAsset(id: string): Promise<SkillAsset | undefined>;
  createSkillAsset(input: CreateSkillAssetInput): Promise<SkillAsset>;
  updateSkillAsset(
    id: string,
    input: UpdateSkillAssetInput,
    requesterTenantId?: string,
  ): Promise<SkillAsset>;
  deleteSkillAsset(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean }>;

  resolveMountedAssets(
    requesterTenantId: string,
    ids?: MountedAssetIds,
  ): Promise<MountedDispatchAssets | undefined>;

  close(): void | Promise<void>;
}

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

const SUSPICIOUS_SECRET_PREFIXES = [
  "SK_",
  "GHP_",
  "GHO_",
  "GHU_",
  "GHS_",
  "GHR_",
  "XOXB_",
  "XOXP_",
  "AKIA",
];

/**
 * Strictly validates that `envRefs` contains ONLY uppercase POSIX environment variable
 * reference names (e.g. `["GITHUB_TOKEN", "PG_RO_DSN"]`), never `KEY=VALUE` assignments
 * or raw plaintext tokens/secrets.
 */
export function validateEnvRefs(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new AssetStoreValidationError(
      "envRefs must be an array of environment variable names",
      "INVALID_ENV_REF",
      400,
    );
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new AssetStoreValidationError(
        "Each envRef entry must be a string environment variable name",
        "INVALID_ENV_REF",
        400,
      );
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      throw new AssetStoreValidationError(
        "envRefs cannot contain empty variable names",
        "INVALID_ENV_REF",
        400,
      );
    }
    if (
      trimmed.includes("=") ||
      trimmed.includes(":") ||
      /\s/.test(trimmed) ||
      !ENV_VAR_NAME_RE.test(trimmed)
    ) {
      throw new AssetStoreValidationError(
        `Invalid envRef "${trimmed}": envRefs must store uppercase environment variable names only (e.g. "GITHUB_TOKEN"), never plaintext secret values or KEY=VALUE pairs`,
        "INVALID_ENV_REF",
        400,
      );
    }
    if (
      SUSPICIOUS_SECRET_PREFIXES.some(
        (prefix) =>
          trimmed.startsWith(prefix) && /\d/.test(trimmed.slice(prefix.length)),
      )
    ) {
      throw new AssetStoreValidationError(
        `Rejected suspicious token-like envRef "${trimmed}": pass an environment variable reference name rather than a credential literal`,
        "INVALID_ENV_REF",
        400,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function normalizeStringArray(raw: unknown, fieldName: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new AssetStoreValidationError(
      `${fieldName} must be an array of strings`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  return raw.map((s) => s.trim()).filter(Boolean);
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "object") return raw as T;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function toNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function mapMcpRow(row: Record<string, unknown>): McpAsset {
  const args = parseJsonValue<string[] | null>(row.args_json, null);
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    namespace: String(row.namespace || ""),
    name: String(row.name || ""),
    version: String(row.version || "1.0.0"),
    description: String(row.description || ""),
    transport: (isMcpTransportType(row.transport)
      ? row.transport
      : "stdio") as McpTransportType,
    ...(row.command !== null && row.command !== undefined
      ? { command: String(row.command) }
      : {}),
    ...(args && Array.isArray(args) ? { args } : {}),
    ...(row.url !== null && row.url !== undefined
      ? { url: String(row.url) }
      : {}),
    envRefs: parseJsonValue<string[]>(row.env_refs_json, []),
    visibility: (isAssetVisibility(row.visibility)
      ? row.visibility
      : "tenant") as AssetVisibility,
    tags: parseJsonValue<string[]>(row.tags_json, []),
    status: (isAssetStatus(row.status) ? row.status : "active") as AssetStatus,
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapSkillRow(row: Record<string, unknown>): SkillAsset {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    namespace: String(row.namespace || ""),
    name: String(row.name || ""),
    version: String(row.version || "1.0.0"),
    description: String(row.description || ""),
    contentMd: String(row.content_md || ""),
    visibility: (isAssetVisibility(row.visibility)
      ? row.visibility
      : "tenant") as AssetVisibility,
    tags: parseJsonValue<string[]>(row.tags_json, []),
    status: (isAssetStatus(row.status) ? row.status : "active") as AssetStatus,
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function isVisibleToTenant(
  asset: { tenantId: string; visibility: AssetVisibility },
  requesterTenantId?: string,
): boolean {
  if (!requesterTenantId) return true;
  if (asset.visibility === "public") return true;
  return isSameTenant(asset.tenantId, requesterTenantId);
}

function filterAndPaginateAssets<
  T extends {
    tenantId: string;
    namespace: string;
    name: string;
    description: string;
    visibility: AssetVisibility;
    tags: string[];
    status: AssetStatus;
  },
>(items: T[], filter?: ListAssetsFilter): { items: T[]; total: number } {
  const searchLower = filter?.search?.trim().toLowerCase();
  const tagFilter = filter?.tag?.trim();

  const filtered = items.filter((item) => {
    if (!isVisibleToTenant(item, filter?.requesterTenantId)) {
      return false;
    }
    if (
      filter?.tenantId &&
      !isSameTenant(item.tenantId, filter.tenantId) &&
      item.visibility !== "public"
    ) {
      return false;
    }
    if (filter?.visibility && item.visibility !== filter.visibility) {
      return false;
    }
    if (filter?.status && item.status !== filter.status) {
      return false;
    }
    if (tagFilter && !item.tags.includes(tagFilter)) {
      return false;
    }
    if (searchLower) {
      const hay =
        `${item.namespace} ${item.name} ${item.description} ${item.tags.join(" ")}`.toLowerCase();
      if (!hay.includes(searchLower)) {
        return false;
      }
    }
    return true;
  });

  const total = filtered.length;
  const offset = Math.max(0, filter?.offset ?? 0);
  const limit =
    filter?.limit !== undefined && filter.limit > 0
      ? filter.limit
      : Math.max(total, 50);

  return {
    items: filtered.slice(offset, offset + limit),
    total,
  };
}

function buildValidatedMcpAsset(input: CreateMcpAssetInput): McpAsset {
  const namespace =
    typeof input.namespace === "string" ? input.namespace.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!namespace || !name) {
    throw new AssetStoreValidationError(
      "Both namespace and name are required for MCP asset",
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  if (!isMcpTransportType(input.transport)) {
    throw new AssetStoreValidationError(
      `Invalid transport "${String(input.transport)}": expected "stdio" | "sse" | "http"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  const command =
    typeof input.command === "string" && input.command.trim()
      ? input.command.trim()
      : undefined;
  const url =
    typeof input.url === "string" && input.url.trim()
      ? input.url.trim()
      : undefined;
  if (input.transport === "stdio" && !command) {
    throw new AssetStoreValidationError(
      'command is required when transport is "stdio"',
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  if ((input.transport === "sse" || input.transport === "http") && !url) {
    throw new AssetStoreValidationError(
      `url is required when transport is "${input.transport}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const visibility = input.visibility ?? "tenant";
  if (!isAssetVisibility(visibility)) {
    throw new AssetStoreValidationError(
      `Invalid visibility "${String(visibility)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  const status = input.status ?? "active";
  if (!isAssetStatus(status)) {
    throw new AssetStoreValidationError(
      `Invalid status "${String(status)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const args =
    input.args !== undefined
      ? normalizeStringArray(input.args, "args")
      : undefined;
  const envRefs = validateEnvRefs(input.envRefs);
  const tags = normalizeStringArray(input.tags, "tags");
  const now = Date.now();

  return {
    id:
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `mcp_${randomUUID().slice(0, 12)}`,
    tenantId:
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID,
    namespace,
    name,
    version:
      typeof input.version === "string" && input.version.trim()
        ? input.version.trim()
        : "1.0.0",
    description:
      typeof input.description === "string" ? input.description.trim() : "",
    transport: input.transport,
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(url ? { url } : {}),
    envRefs,
    visibility,
    tags,
    status,
    createdAt: now,
    updatedAt: now,
  };
}

function mergeUpdatedMcpAsset(
  existing: McpAsset,
  patch: UpdateMcpAssetInput,
  requesterTenantId?: string,
): McpAsset {
  if (
    requesterTenantId &&
    !isSameTenant(existing.tenantId, requesterTenantId)
  ) {
    throw new AssetStoreValidationError(
      "Cross-tenant modification of MCP asset is forbidden",
      "FORBIDDEN",
      403,
    );
  }

  const transport =
    patch.transport !== undefined ? patch.transport : existing.transport;
  if (!isMcpTransportType(transport)) {
    throw new AssetStoreValidationError(
      `Invalid transport "${String(transport)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  const visibility =
    patch.visibility !== undefined ? patch.visibility : existing.visibility;
  if (!isAssetVisibility(visibility)) {
    throw new AssetStoreValidationError(
      `Invalid visibility "${String(visibility)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  const status = patch.status !== undefined ? patch.status : existing.status;
  if (!isAssetStatus(status)) {
    throw new AssetStoreValidationError(
      `Invalid status "${String(status)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const namespace =
    patch.namespace !== undefined ? patch.namespace.trim() : existing.namespace;
  const name = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (!namespace || !name) {
    throw new AssetStoreValidationError(
      "namespace and name cannot be empty",
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const command =
    patch.command !== undefined
      ? patch.command.trim() || undefined
      : existing.command;
  const url =
    patch.url !== undefined ? patch.url.trim() || undefined : existing.url;
  const args =
    patch.args !== undefined
      ? normalizeStringArray(patch.args, "args")
      : existing.args;
  const envRefs =
    patch.envRefs !== undefined
      ? validateEnvRefs(patch.envRefs)
      : existing.envRefs;
  const tags =
    patch.tags !== undefined
      ? normalizeStringArray(patch.tags, "tags")
      : existing.tags;

  return {
    ...existing,
    namespace,
    name,
    version:
      patch.version !== undefined && patch.version.trim()
        ? patch.version.trim()
        : existing.version,
    description:
      patch.description !== undefined
        ? patch.description.trim()
        : existing.description,
    transport,
    command,
    args,
    url,
    envRefs,
    visibility,
    tags,
    status,
    updatedAt: Date.now(),
  };
}

function buildValidatedSkillAsset(input: CreateSkillAssetInput): SkillAsset {
  const namespace =
    typeof input.namespace === "string" ? input.namespace.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const contentMd =
    typeof input.contentMd === "string" ? input.contentMd.trim() : "";
  if (!namespace || !name || !contentMd) {
    throw new AssetStoreValidationError(
      "namespace, name, and contentMd are required for Skill asset",
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const visibility = input.visibility ?? "tenant";
  if (!isAssetVisibility(visibility)) {
    throw new AssetStoreValidationError(
      `Invalid visibility "${String(visibility)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  const status = input.status ?? "active";
  if (!isAssetStatus(status)) {
    throw new AssetStoreValidationError(
      `Invalid status "${String(status)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const tags = normalizeStringArray(input.tags, "tags");
  const now = Date.now();

  return {
    id:
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `skill_${randomUUID().slice(0, 12)}`,
    tenantId:
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID,
    namespace,
    name,
    version:
      typeof input.version === "string" && input.version.trim()
        ? input.version.trim()
        : "1.0.0",
    description:
      typeof input.description === "string" ? input.description.trim() : "",
    contentMd: input.contentMd,
    visibility,
    tags,
    status,
    createdAt: now,
    updatedAt: now,
  };
}

function mergeUpdatedSkillAsset(
  existing: SkillAsset,
  patch: UpdateSkillAssetInput,
  requesterTenantId?: string,
): SkillAsset {
  if (
    requesterTenantId &&
    !isSameTenant(existing.tenantId, requesterTenantId)
  ) {
    throw new AssetStoreValidationError(
      "Cross-tenant modification of Skill asset is forbidden",
      "FORBIDDEN",
      403,
    );
  }

  const visibility =
    patch.visibility !== undefined ? patch.visibility : existing.visibility;
  if (!isAssetVisibility(visibility)) {
    throw new AssetStoreValidationError(
      `Invalid visibility "${String(visibility)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }
  const status = patch.status !== undefined ? patch.status : existing.status;
  if (!isAssetStatus(status)) {
    throw new AssetStoreValidationError(
      `Invalid status "${String(status)}"`,
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const namespace =
    patch.namespace !== undefined ? patch.namespace.trim() : existing.namespace;
  const name = patch.name !== undefined ? patch.name.trim() : existing.name;
  const contentMd =
    patch.contentMd !== undefined ? patch.contentMd : existing.contentMd;
  if (!namespace || !name || !contentMd.trim()) {
    throw new AssetStoreValidationError(
      "namespace, name, and contentMd cannot be empty",
      "INVALID_ASSET_INPUT",
      400,
    );
  }

  const tags =
    patch.tags !== undefined
      ? normalizeStringArray(patch.tags, "tags")
      : existing.tags;

  return {
    ...existing,
    namespace,
    name,
    version:
      patch.version !== undefined && patch.version.trim()
        ? patch.version.trim()
        : existing.version,
    description:
      patch.description !== undefined
        ? patch.description.trim()
        : existing.description,
    contentMd,
    visibility,
    tags,
    status,
    updatedAt: Date.now(),
  };
}

async function resolveFromStore(
  store: IAssetsStore,
  requesterTenantId: string,
  ids?: MountedAssetIds,
): Promise<MountedDispatchAssets | undefined> {
  if (!ids) return undefined;
  const mcpIds = [...new Set((ids.mcpIds ?? []).map((s) => s.trim()).filter(Boolean))];
  const skillIds = [
    ...new Set((ids.skillIds ?? []).map((s) => s.trim()).filter(Boolean)),
  ];
  if (mcpIds.length === 0 && skillIds.length === 0) {
    return undefined;
  }

  const mcpServers: MountedMcpAsset[] = [];
  for (const id of mcpIds) {
    const asset = await store.getMcpAsset(id);
    if (
      asset &&
      asset.status === "active" &&
      isVisibleToTenant(asset, requesterTenantId)
    ) {
      mcpServers.push({
        id: asset.id,
        namespace: asset.namespace,
        name: asset.name,
        version: asset.version,
        transport: asset.transport,
        ...(asset.command !== undefined ? { command: asset.command } : {}),
        ...(asset.args !== undefined ? { args: [...asset.args] } : {}),
        ...(asset.url !== undefined ? { url: asset.url } : {}),
        envRefs: [...asset.envRefs],
      });
    }
  }

  const skills: MountedSkillAsset[] = [];
  for (const id of skillIds) {
    const asset = await store.getSkillAsset(id);
    if (
      asset &&
      asset.status === "active" &&
      isVisibleToTenant(asset, requesterTenantId)
    ) {
      skills.push({
        id: asset.id,
        namespace: asset.namespace,
        name: asset.name,
        version: asset.version,
        ...(asset.description ? { description: asset.description } : {}),
        contentMd: asset.contentMd,
      });
    }
  }

  if (mcpServers.length === 0 && skills.length === 0) {
    return undefined;
  }
  return { mcpServers, skills };
}

// ============================================================================
// 1. SQLite Implementation (`node:sqlite` DatabaseSync)
// ============================================================================

const SQLITE_ASSETS_DDL = `
CREATE TABLE IF NOT EXISTS mcp_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL,
  command TEXT,
  args_json TEXT,
  url TEXT,
  env_refs_json TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'tenant',
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_assets_tenant_status
  ON mcp_assets(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_mcp_assets_visibility_status
  ON mcp_assets(visibility, status);

CREATE TABLE IF NOT EXISTS skill_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'tenant',
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skill_assets_tenant_status
  ON skill_assets(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_skill_assets_visibility_status
  ON skill_assets(visibility, status);
`;

export class SqliteAssetsStore implements IAssetsStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath = "data/assets.sqlite") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SQLITE_ASSETS_DDL);
  }

  async init(): Promise<void> {
    // Schema already initialized synchronously in constructor.
  }

  async listMcpAssets(
    filter?: ListAssetsFilter,
  ): Promise<{ items: McpAsset[]; total: number }> {
    const rows = this.db
      .prepare("SELECT * FROM mcp_assets ORDER BY updated_at DESC")
      .all();
    return filterAndPaginateAssets(rows.map(mapMcpRow), filter);
  }

  async getMcpAsset(id: string): Promise<McpAsset | undefined> {
    const row = this.db
      .prepare("SELECT * FROM mcp_assets WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapMcpRow(row) : undefined;
  }

  async createMcpAsset(input: CreateMcpAssetInput): Promise<McpAsset> {
    const asset = buildValidatedMcpAsset(input);
    this.upsertMcpRow(asset);
    return asset;
  }

  async updateMcpAsset(
    id: string,
    input: UpdateMcpAssetInput,
    requesterTenantId?: string,
  ): Promise<McpAsset> {
    const existing = await this.getMcpAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `MCP asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    const updated = mergeUpdatedMcpAsset(existing, input, requesterTenantId);
    this.upsertMcpRow(updated);
    return updated;
  }

  async deleteMcpAsset(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean }> {
    const existing = await this.getMcpAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `MCP asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    if (
      options?.requesterTenantId &&
      !isSameTenant(existing.tenantId, options.requesterTenantId)
    ) {
      throw new AssetStoreValidationError(
        "Cross-tenant deletion of MCP asset is forbidden",
        "FORBIDDEN",
        403,
      );
    }
    if (options?.hard) {
      this.db.prepare("DELETE FROM mcp_assets WHERE id = ?").run(id);
      return { id, deleted: true };
    }
    this.db
      .prepare(
        "UPDATE mcp_assets SET status = 'deprecated', updated_at = ? WHERE id = ?",
      )
      .run(Date.now(), id);
    return { id, deleted: false };
  }

  async listSkillAssets(
    filter?: ListAssetsFilter,
  ): Promise<{ items: SkillAsset[]; total: number }> {
    const rows = this.db
      .prepare("SELECT * FROM skill_assets ORDER BY updated_at DESC")
      .all();
    return filterAndPaginateAssets(rows.map(mapSkillRow), filter);
  }

  async getSkillAsset(id: string): Promise<SkillAsset | undefined> {
    const row = this.db
      .prepare("SELECT * FROM skill_assets WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapSkillRow(row) : undefined;
  }

  async createSkillAsset(input: CreateSkillAssetInput): Promise<SkillAsset> {
    const asset = buildValidatedSkillAsset(input);
    this.upsertSkillRow(asset);
    return asset;
  }

  async updateSkillAsset(
    id: string,
    input: UpdateSkillAssetInput,
    requesterTenantId?: string,
  ): Promise<SkillAsset> {
    const existing = await this.getSkillAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `Skill asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    const updated = mergeUpdatedSkillAsset(existing, input, requesterTenantId);
    this.upsertSkillRow(updated);
    return updated;
  }

  async deleteSkillAsset(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean }> {
    const existing = await this.getSkillAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `Skill asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    if (
      options?.requesterTenantId &&
      !isSameTenant(existing.tenantId, options.requesterTenantId)
    ) {
      throw new AssetStoreValidationError(
        "Cross-tenant deletion of Skill asset is forbidden",
        "FORBIDDEN",
        403,
      );
    }
    if (options?.hard) {
      this.db.prepare("DELETE FROM skill_assets WHERE id = ?").run(id);
      return { id, deleted: true };
    }
    this.db
      .prepare(
        "UPDATE skill_assets SET status = 'deprecated', updated_at = ? WHERE id = ?",
      )
      .run(Date.now(), id);
    return { id, deleted: false };
  }

  async resolveMountedAssets(
    requesterTenantId: string,
    ids?: MountedAssetIds,
  ): Promise<MountedDispatchAssets | undefined> {
    return resolveFromStore(this, requesterTenantId, ids);
  }

  private upsertMcpRow(asset: McpAsset): void {
    this.db
      .prepare(
        `INSERT INTO mcp_assets (
           id, tenant_id, namespace, name, version, description, transport,
           command, args_json, url, env_refs_json, visibility, tags_json,
           status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           namespace = excluded.namespace,
           name = excluded.name,
           version = excluded.version,
           description = excluded.description,
           transport = excluded.transport,
           command = excluded.command,
           args_json = excluded.args_json,
           url = excluded.url,
           env_refs_json = excluded.env_refs_json,
           visibility = excluded.visibility,
           tags_json = excluded.tags_json,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        asset.id,
        asset.tenantId,
        asset.namespace,
        asset.name,
        asset.version,
        asset.description,
        asset.transport,
        asset.command ?? null,
        asset.args ? JSON.stringify(asset.args) : null,
        asset.url ?? null,
        JSON.stringify(asset.envRefs),
        asset.visibility,
        JSON.stringify(asset.tags),
        asset.status,
        asset.createdAt,
        asset.updatedAt,
      );
  }

  private upsertSkillRow(asset: SkillAsset): void {
    this.db
      .prepare(
        `INSERT INTO skill_assets (
           id, tenant_id, namespace, name, version, description, content_md,
           visibility, tags_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           namespace = excluded.namespace,
           name = excluded.name,
           version = excluded.version,
           description = excluded.description,
           content_md = excluded.content_md,
           visibility = excluded.visibility,
           tags_json = excluded.tags_json,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        asset.id,
        asset.tenantId,
        asset.namespace,
        asset.name,
        asset.version,
        asset.description,
        asset.contentMd,
        asset.visibility,
        JSON.stringify(asset.tags),
        asset.status,
        asset.createdAt,
        asset.updatedAt,
      );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

// ============================================================================
// 2. PostgreSQL Implementation (`pg.Pool`)
// ============================================================================

const PG_ASSETS_DDL = `
CREATE TABLE IF NOT EXISTS mcp_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL,
  command TEXT,
  args_json JSONB,
  url TEXT,
  env_refs_json JSONB NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'tenant',
  tags_json JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_assets_tenant_status
  ON mcp_assets(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_mcp_assets_visibility_status
  ON mcp_assets(visibility, status);

CREATE TABLE IF NOT EXISTS skill_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'tenant',
  tags_json JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skill_assets_tenant_status
  ON skill_assets(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_skill_assets_visibility_status
  ON skill_assets(visibility, status);
`;

export class PgAssetsStore implements IAssetsStore {
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> {
    await this.pool.query(PG_ASSETS_DDL);
  }

  async listMcpAssets(
    filter?: ListAssetsFilter,
  ): Promise<{ items: McpAsset[]; total: number }> {
    const res = await this.pool.query(
      "SELECT * FROM mcp_assets ORDER BY updated_at DESC",
    );
    return filterAndPaginateAssets(res.rows.map(mapMcpRow), filter);
  }

  async getMcpAsset(id: string): Promise<McpAsset | undefined> {
    const res = await this.pool.query(
      "SELECT * FROM mcp_assets WHERE id = $1",
      [id],
    );
    return res.rows[0] ? mapMcpRow(res.rows[0]) : undefined;
  }

  async createMcpAsset(input: CreateMcpAssetInput): Promise<McpAsset> {
    const asset = buildValidatedMcpAsset(input);
    await this.upsertMcpRow(asset);
    return asset;
  }

  async updateMcpAsset(
    id: string,
    input: UpdateMcpAssetInput,
    requesterTenantId?: string,
  ): Promise<McpAsset> {
    const existing = await this.getMcpAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `MCP asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    const updated = mergeUpdatedMcpAsset(existing, input, requesterTenantId);
    await this.upsertMcpRow(updated);
    return updated;
  }

  async deleteMcpAsset(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean }> {
    const existing = await this.getMcpAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `MCP asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    if (
      options?.requesterTenantId &&
      !isSameTenant(existing.tenantId, options.requesterTenantId)
    ) {
      throw new AssetStoreValidationError(
        "Cross-tenant deletion of MCP asset is forbidden",
        "FORBIDDEN",
        403,
      );
    }
    if (options?.hard) {
      await this.pool.query("DELETE FROM mcp_assets WHERE id = $1", [id]);
      return { id, deleted: true };
    }
    await this.pool.query(
      "UPDATE mcp_assets SET status = 'deprecated', updated_at = $1 WHERE id = $2",
      [Date.now(), id],
    );
    return { id, deleted: false };
  }

  async listSkillAssets(
    filter?: ListAssetsFilter,
  ): Promise<{ items: SkillAsset[]; total: number }> {
    const res = await this.pool.query(
      "SELECT * FROM skill_assets ORDER BY updated_at DESC",
    );
    return filterAndPaginateAssets(res.rows.map(mapSkillRow), filter);
  }

  async getSkillAsset(id: string): Promise<SkillAsset | undefined> {
    const res = await this.pool.query(
      "SELECT * FROM skill_assets WHERE id = $1",
      [id],
    );
    return res.rows[0] ? mapSkillRow(res.rows[0]) : undefined;
  }

  async createSkillAsset(input: CreateSkillAssetInput): Promise<SkillAsset> {
    const asset = buildValidatedSkillAsset(input);
    await this.upsertSkillRow(asset);
    return asset;
  }

  async updateSkillAsset(
    id: string,
    input: UpdateSkillAssetInput,
    requesterTenantId?: string,
  ): Promise<SkillAsset> {
    const existing = await this.getSkillAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `Skill asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    const updated = mergeUpdatedSkillAsset(existing, input, requesterTenantId);
    await this.upsertSkillRow(updated);
    return updated;
  }

  async deleteSkillAsset(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean }> {
    const existing = await this.getSkillAsset(id);
    if (!existing) {
      throw new AssetStoreValidationError(
        `Skill asset not found: ${id}`,
        "ASSET_NOT_FOUND",
        404,
      );
    }
    if (
      options?.requesterTenantId &&
      !isSameTenant(existing.tenantId, options.requesterTenantId)
    ) {
      throw new AssetStoreValidationError(
        "Cross-tenant deletion of Skill asset is forbidden",
        "FORBIDDEN",
        403,
      );
    }
    if (options?.hard) {
      await this.pool.query("DELETE FROM skill_assets WHERE id = $1", [id]);
      return { id, deleted: true };
    }
    await this.pool.query(
      "UPDATE skill_assets SET status = 'deprecated', updated_at = $1 WHERE id = $2",
      [Date.now(), id],
    );
    return { id, deleted: false };
  }

  async resolveMountedAssets(
    requesterTenantId: string,
    ids?: MountedAssetIds,
  ): Promise<MountedDispatchAssets | undefined> {
    return resolveFromStore(this, requesterTenantId, ids);
  }

  private async upsertMcpRow(asset: McpAsset): Promise<void> {
    await this.pool.query(
      `INSERT INTO mcp_assets (
         id, tenant_id, namespace, name, version, description, transport,
         command, args_json, url, env_refs_json, visibility, tags_json,
         status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13::jsonb, $14, $15, $16)
       ON CONFLICT (id) DO UPDATE SET
         namespace = EXCLUDED.namespace,
         name = EXCLUDED.name,
         version = EXCLUDED.version,
         description = EXCLUDED.description,
         transport = EXCLUDED.transport,
         command = EXCLUDED.command,
         args_json = EXCLUDED.args_json,
         url = EXCLUDED.url,
         env_refs_json = EXCLUDED.env_refs_json,
         visibility = EXCLUDED.visibility,
         tags_json = EXCLUDED.tags_json,
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at`,
      [
        asset.id,
        asset.tenantId,
        asset.namespace,
        asset.name,
        asset.version,
        asset.description,
        asset.transport,
        asset.command ?? null,
        asset.args ? JSON.stringify(asset.args) : null,
        asset.url ?? null,
        JSON.stringify(asset.envRefs),
        asset.visibility,
        JSON.stringify(asset.tags),
        asset.status,
        asset.createdAt,
        asset.updatedAt,
      ],
    );
  }

  private async upsertSkillRow(asset: SkillAsset): Promise<void> {
    await this.pool.query(
      `INSERT INTO skill_assets (
         id, tenant_id, namespace, name, version, description, content_md,
         visibility, tags_json, status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         namespace = EXCLUDED.namespace,
         name = EXCLUDED.name,
         version = EXCLUDED.version,
         description = EXCLUDED.description,
         content_md = EXCLUDED.content_md,
         visibility = EXCLUDED.visibility,
         tags_json = EXCLUDED.tags_json,
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at`,
      [
        asset.id,
        asset.tenantId,
        asset.namespace,
        asset.name,
        asset.version,
        asset.description,
        asset.contentMd,
        asset.visibility,
        JSON.stringify(asset.tags),
        asset.status,
        asset.createdAt,
        asset.updatedAt,
      ],
    );
  }

  async close(): Promise<void> {
    // Shared pg.Pool lifecycle is managed by gateway entrypoint.
  }
}
