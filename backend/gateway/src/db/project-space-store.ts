import { validateGitSettings } from "../services/git-pr-service.js";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool, PoolClient } from "pg";
import {
  isProjectAccessPolicy,
  isProjectWorkspaceMode,
  isProjectSpaceStatus,
  isNodeHostType,
  type ProjectSpace,
  type NodeCredentialSummary,
} from "@aifc/protocol";

export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Row = Record<string, any>;
type Value = string | number | null;
const defaults = {
  slug: "",
  name: "",
  repoUrl: "",
  description: "",
  defaultBranch: "main",
  defaultGateCommand: "",
  defaultMcpIds: [] as string[],
  defaultSkillIds: [] as string[],
  contextDocMd: "",
  accessPolicy: "tenant_open",
  allowedNodeIds: [] as string[],
  gitProvider: "none",
  gitApiBaseUrl: "",
  gitRepoPath: "",
  gitTokenEnvRef: "",
  workspaceMode: "",
  webhookSecretEnvRef: "",
  outboundAllowedDomains: [] as string[],
  dailyTokenBudget: 0,
  ownerUserId: "",
  autoCreatePr: false,
  requireQaReview: false,
  allowAutoMerge: false,
  publishPrBranchPrefix: "aifc/",
  status: "active",
};
const fields = Object.keys(defaults) as (keyof typeof defaults)[];
const columns = fields.map(
  (k) =>
    k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()) +
    (Array.isArray(defaults[k]) ? "_json" : ""),
);

function project(row: Row): ProjectSpace {
  const values = fields.map((key, i) => {
    const value = row[columns[i]];
    return [
      key,
      value == null
        ? undefined
        : key === "dailyTokenBudget"
          ? Number(value)
          : Array.isArray(defaults[key])
            ? JSON.parse(value)
            : typeof defaults[key] === "boolean"
              ? Boolean(value)
              : value,
    ];
  });
  return {
    ...Object.fromEntries(values.filter(([, v]) => v !== undefined)),
    projectId: row.project_id,
    tenantId: row.tenant_id,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  } as ProjectSpace;
}

function summary(row: Row): NodeCredentialSummary {
  return {
    nodeId: row.node_id,
    tenantId: row.tenant_id,
    label: row.label ?? undefined,
    revoked: row.revoked_at != null,
    createdAt: Number(row.created_at),
    revokedAt: row.revoked_at == null ? undefined : Number(row.revoked_at),
    lastUsedAt: row.last_used_at == null ? undefined : Number(row.last_used_at),
  };
}

function validIds(ids: unknown): ids is string[] {
  return (
    Array.isArray(ids) && ids.every((v) => typeof v === "string" && v.trim())
  );
}

function validRepo(url: string) {
  if (/[\s?#\\]/.test(url)) return false;
  if (/^git@[\w.-]+:[^@]+$/.test(url)) return true;
  if (!url.includes("://"))
    return !url.includes("@") && /^[\w./:-]+$/.test(url);
  try {
    const u = new URL(url);
    return (
      ["https:", "file:"].includes(u.protocol) && !u.username && !u.password
    );
  } catch {
    return false;
  }
}

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function uniqueError(error: unknown): never {
  const e = error as { code?: string; errcode?: number };
  if (e.code === "23505" || e.errcode === 1555 || e.errcode === 2067)
    throw new ProjectError(409, "Duplicate slug or node ID");
  throw error;
}

export interface NodeGrant {
  tenantId: string;
  teamId?: string;
  allowedProjectIds?: string[];
}
export type PlacementProject = ProjectSpace & { teamId?: string };

export class ProjectSpaceStore {
  private db?: DatabaseSync;
  private pool?: Pool;
  constructor(readonly source: string | Pool = ":memory:") {
    if (typeof source === "string") {
      mkdirSync(dirname(source), { recursive: true });
      this.db = new DatabaseSync(source);
      this.db.exec("PRAGMA busy_timeout=5000");
    } else this.pool = source;
  }

  async init() {
    const schema = readFileSync(
      new URL("./schema.sql", import.meta.url),
      "utf8",
    );
    const ddl = schema.match(/^-- BEGIN P3A.*\n([\s\S]*?)^-- END P3A/m)?.[1];
    if (!ddl) throw new Error("Project schema missing");
    if (this.db) this.db.exec(ddl);
    else await this.pool!.query(ddl);
    for (const column of [
      "workspace_mode",
      "webhook_secret_env_ref",
      "outbound_allowed_domains_json",
      "daily_token_budget",
      "owner_user_id",
      "git_provider",
      "git_api_base_url",
      "git_repo_path",
      "git_token_env_ref",
      "auto_create_pr",
      "require_qa_review",
    ]) {
      const definition = ddl
        .split(/[,\n]/)
        .map((v) => v.trim())
        .find((v) => v.startsWith(column + " "));
      if (!definition) throw new Error("Missing Git column definition");
      if (this.db) {
        if (
          this.db
            .prepare("PRAGMA table_info(project_spaces)")
            .all()
            .some((r) => r.name === column)
        )
          continue;
        try {
          this.db.exec("ALTER TABLE project_spaces ADD COLUMN " + definition);
        } catch (error) {
          if (
            !this.db
              .prepare("PRAGMA table_info(project_spaces)")
              .all()
              .some((r) => r.name === column)
          )
            throw error;
        }
      } else
        await this.pool!.query(
          "ALTER TABLE project_spaces ADD COLUMN IF NOT EXISTS " + definition,
        );
    }
  }

  close() {
    this.db?.close();
  }

  private query(
    sql: string,
    args: Value[] = [],
    client?: PoolClient,
  ): Row[] | Promise<Row[]> {
    if (this.db) return this.db.prepare(sql).all(...args);
    let n = 0;
    return (client ?? this.pool!)
      .query(
        sql.replace(/\?/g, () => "$" + ++n),
        args,
      )
      .then((r) => r.rows);
  }

  async listProjects(tenant: string, status?: string) {
    if (status !== undefined && !isProjectSpaceStatus(status))
      throw new ProjectError(400, "Invalid status");
    return (
      await this.query(
        "SELECT * FROM project_spaces WHERE tenant_id=?" +
          (status ? " AND status=?" : "") +
          " ORDER BY created_at DESC",
        status ? [tenant, status] : [tenant],
      )
    ).map(project);
  }

  async connectorProject(id: string) {
    const [row] = await this.query(
      "SELECT * FROM project_spaces WHERE project_id=? AND status='active'",
      [id],
    );
    if (!row) throw new ProjectError(404, "Project not found");
    return project(row);
  }
  async getProject(tenant: string, id: string): Promise<PlacementProject> {
    const [row] = await this.query(
      "SELECT * FROM project_spaces WHERE tenant_id=? AND project_id=?",
      [tenant, id],
    );
    if (!row) throw new ProjectError(404, "Project not found");
    return Object.defineProperty(project(row), "teamId", {
      value: row.team_id ?? undefined,
    });
  }

  async saveProject(tenant: string, body: Row, id?: string, team?: string) {
    if (
      Object.keys(body).some(
        (k) => !Object.hasOwn(defaults, k) || (!id && k === "status"),
      )
    )
      throw new ProjectError(400, "Invalid project field");
    const prior = id ? await this.getProject(tenant, id) : undefined;
    const p = { ...defaults, ...prior, ...body };
    const optional = [
      "workspaceMode",
      "webhookSecretEnvRef",
      "outboundAllowedDomains",
      "dailyTokenBudget",
      "ownerUserId",
    ];
    for (const key of fields) {
      if (optional.includes(key) && p[key] == null) continue;
      if (optional.includes(key) && !Object.hasOwn(body, key) && !prior)
        continue;
      if (
        Array.isArray(defaults[key])
          ? !validIds(p[key])
          : typeof defaults[key] !== typeof p[key]
      )
        throw new ProjectError(400, "Invalid " + key);
    }
    if (
      (body.workspaceMode != null &&
        !isProjectWorkspaceMode(body.workspaceMode)) ||
      (body.dailyTokenBudget != null &&
        (!Number.isSafeInteger(body.dailyTokenBudget) ||
          body.dailyTokenBudget <= 0)) ||
      (p.webhookSecretEnvRef &&
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.webhookSecretEnvRef))
    )
      throw new ProjectError(400, "Invalid enterprise settings");
    p.slug = p.slug.trim();
    if (
      !p.slug ||
      !p.name.trim() ||
      !validRepo(p.repoUrl) ||
      !p.defaultBranch.trim() ||
      !isProjectAccessPolicy(p.accessPolicy) ||
      !isProjectSpaceStatus(p.status) ||
      !/^[\w-][\w./-]*$/.test(p.publishPrBranchPrefix) ||
      p.publishPrBranchPrefix.includes("..")
    )
      throw new ProjectError(400, "Invalid project settings");
    if (!validateGitSettings({ ...p, tenantId: tenant }))
      throw new ProjectError(400, "Invalid or unauthorized Git settings");
    const now = Date.now();
    const values = fields.map((k) =>
      optional.includes(k) && (!Object.hasOwn(body, k) || p[k] == null)
        ? null
        : Array.isArray(p[k])
          ? JSON.stringify(p[k])
          : typeof p[k] === "boolean"
            ? Number(p[k])
            : p[k],
    ) as Value[];
    try {
      // PATCH writes only supplied fields so concurrent unrelated edits survive.
      const indexes = fields
        .map((_, i) => i)
        .filter((i) => Object.hasOwn(body, fields[i]));
      if (prior && !indexes.length) return prior;
      const [row] = id
        ? await this.query(
            "UPDATE project_spaces SET " +
              indexes.map((i) => columns[i] + "=?").join(",") +
              ",updated_at=? WHERE tenant_id=? AND project_id=? RETURNING *",
            [...indexes.map((i) => values[i]), now, tenant, id],
          )
        : await this.query(
            "INSERT INTO project_spaces(project_id,tenant_id,team_id,created_at,updated_at," +
              columns.join(",") +
              ") VALUES(?,?,?,?,?," +
              columns.map(() => "?").join(",") +
              ") RETURNING *",
            ["proj_" + randomUUID(), tenant, team ?? null, now, now, ...values],
          );
      return project(row);
    } catch (e) {
      return uniqueError(e);
    }
  }

  async archiveProject(tenant: string, id: string) {
    await this.query(
      "UPDATE project_spaces SET status='archived',updated_at=? WHERE tenant_id=? AND project_id=? AND status='active'",
      [Date.now(), tenant, id],
    );
    return this.getProject(tenant, id);
  }

  async createPairingCode(
    tenant: string,
    body: Row,
    user?: string,
    team?: string,
  ) {
    const { label, allowedProjectIds: ids } = body;
    if (
      (label !== undefined && typeof label !== "string") ||
      (ids !== undefined && !validIds(ids))
    )
      throw new ProjectError(400, "Invalid pairing scope");
    for (const id of ids ?? []) await this.getProject(tenant, id);
    const now = Date.now(),
      expiresAt = now + 300000;
    await this.query("DELETE FROM node_pairing_codes WHERE expires_at<?", [
      now - 86400000,
    ]);
    for (let i = 0; i < 20; i++) {
      const code = String(randomInt(1000000)).padStart(6, "0");
      const rows = await this.query(
        `INSERT INTO node_pairing_codes
        (code,tenant_id,team_id,created_by,label,allowed_project_ids_json,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(code) DO NOTHING RETURNING code`,
        [
          code,
          tenant,
          team ?? null,
          user ?? null,
          label ?? null,
          JSON.stringify(ids) ?? null,
          now,
          expiresAt,
        ],
      );
      if (rows.length) return { code, expiresAt };
    }
    throw new ProjectError(429, "Try again later");
  }

  async pair(body: Row, occupied?: (nodeId: string) => boolean) {
    const {
      code,
      nodeId = "node-" + randomUUID(),
      hostname,
      hostType = "aifc-node",
      os,
      arch,
    } = body;
    if (
      typeof code !== "string" ||
      !/^\d{6}$/.test(code) ||
      typeof nodeId !== "string" ||
      !/^[\w.-]{1,128}$/.test(nodeId) ||
      typeof hostname !== "string" ||
      !hostname.trim() ||
      !isNodeHostType(hostType) ||
      (body.capabilities !== undefined &&
        (!body.capabilities ||
          typeof body.capabilities !== "object" ||
          Array.isArray(body.capabilities))) ||
      [os, arch].some((v) => v !== undefined && typeof v !== "string")
    )
      throw new ProjectError(400, "Invalid node pairing request");
    const nodeToken = randomBytes(32).toString("base64url");
    const client = await this.pool?.connect();
    // Keep the synchronous SQLite transaction free of await points.
    try {
      if (client) await client.query("BEGIN");
      else this.db!.exec("BEGIN IMMEDIATE");
      const now = Date.now();
      const result = this.query(
        `UPDATE node_pairing_codes SET used_at=?,used_by_node_id=?
        WHERE code=? AND used_at IS NULL AND expires_at>? RETURNING *`,
        [now, nodeId, code, now],
        client,
      );
      const [row] = Array.isArray(result) ? result : await result;
      if (!row) throw new ProjectError(410, "Invalid or expired pairing code");
      if (occupied?.(nodeId))
        throw new ProjectError(409, "Node ID already registered");
      const inserted = this.query(
        `INSERT INTO node_credentials
        (node_id,tenant_id,team_id,label,allowed_project_ids_json,token_hash,hostname,host_type,os,arch,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          nodeId,
          row.tenant_id,
          row.team_id,
          row.label,
          row.allowed_project_ids_json,
          digest(nodeToken),
          hostname,
          hostType,
          os ?? null,
          arch ?? null,
          now,
        ],
        client,
      );
      if (client) {
        await inserted;
        await client.query("COMMIT");
      } else this.db!.exec("COMMIT");
      return { nodeId, tenantId: String(row.tenant_id), nodeToken };
    } catch (e) {
      if (client) await client.query("ROLLBACK");
      else if (this.db!.isTransaction) this.db!.exec("ROLLBACK");
      return uniqueError(e);
    } finally {
      client?.release();
    }
  }

  // undefined means legacy identity, null means an existing but invalid credential.
  async verifyNodeToken(
    id: string,
    token: string,
    tenant?: string,
  ): Promise<NodeGrant | null | undefined> {
    const [r] = await this.query(
      `UPDATE node_credentials SET last_used_at=?
      WHERE node_id=? AND token_hash=? AND revoked_at IS NULL` +
        (tenant ? " AND tenant_id=?" : "") +
        " RETURNING tenant_id,team_id,allowed_project_ids_json",
      [Date.now(), id, digest(token), ...(tenant ? [tenant] : [])],
    );
    if (!r)
      return (
        await this.query(
          "SELECT node_id FROM node_credentials WHERE node_id=?",
          [id],
        )
      ).length
        ? null
        : undefined;
    return {
      tenantId: r.tenant_id,
      teamId: r.team_id ?? undefined,
      allowedProjectIds: r.allowed_project_ids_json
        ? JSON.parse(r.allowed_project_ids_json)
        : undefined,
    };
  }

  async credentials(tenant?: string) {
    return (
      await this.query(
        "SELECT node_id,tenant_id,label,created_at,last_used_at,revoked_at FROM node_credentials" +
          (tenant ? " WHERE tenant_id=?" : ""),
        tenant ? [tenant] : [],
      )
    ).map(summary);
  }

  async revoke(tenant: string, id: string) {
    const [row] = await this.query(
      "UPDATE node_credentials SET revoked_at=COALESCE(revoked_at,?) WHERE tenant_id=? AND node_id=? RETURNING *",
      [Date.now(), tenant, id],
    );
    if (!row) throw new ProjectError(404, "Node credential not found");
    return summary(row);
  }
}
