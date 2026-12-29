import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import {
  isProjectArtifactKind,
  type ProjectArtifact,
  type CreateProjectArtifactInput,
} from "@aifc/protocol";
import { ProjectError } from "./project-space-store.js";

export class ArtifactStore {
  private readonly db: DatabaseSync | Pool;
  constructor(
    source: string | DatabaseSync | Pool = ":memory:",
    private maxBytes = 4 * 1024 * 1024,
  ) {
    this.db = typeof source === "string" ? new DatabaseSync(source) : source;
  }
  async init() {
    const ddl = readFileSync(new URL("./schema.sql", import.meta.url), "utf8")
      .split("-- BEGIN R3 ARTIFACTS")[1]
      .split("-- END R3 ARTIFACTS")[0];
    if (this.db instanceof DatabaseSync) this.db.exec(ddl);
    else await this.db.query(ddl);
  }
  private async query(sql: string, args: (string | number | null)[]) {
    if (this.db instanceof DatabaseSync)
      return this.db.prepare(sql).all(...args);
    let i = 0;
    return (
      await this.db.query(
        sql.replace(/\?/g, () => "$" + ++i),
        args,
      )
    ).rows;
  }
  async create(
    tenantId: string,
    projectId: string,
    input: CreateProjectArtifactInput,
  ): Promise<ProjectArtifact> {
    const { kind, name, content, runId, taskId } = input;
    if (
      !isProjectArtifactKind(kind) ||
      typeof content !== "string" ||
      typeof name !== "string" ||
      !name.trim() ||
      [runId, taskId].some((v) => v !== undefined && typeof v !== "string")
    )
      throw new ProjectError(400, "Invalid artifact");
    const sizeBytes = Buffer.byteLength(content, "utf8");
    if (sizeBytes > this.maxBytes)
      throw new ProjectError(413, "Artifact too large");
    const art = {
      ...input,
      artifactId: randomUUID(),
      tenantId,
      projectId,
      contentType: input.contentType ?? "text/plain",
      sizeBytes,
      sha256: createHash("sha256").update(content).digest("hex"),
      createdAt: Date.now(),
    };
    await this.query(
      "INSERT INTO project_artifacts(artifact_id,tenant_id,project_id,kind,run_id,task_id,created_at,payload) VALUES(?,?,?,?,?,?,?,?)",
      [
        art.artifactId,
        tenantId,
        projectId,
        kind,
        runId ?? null,
        taskId ?? null,
        art.createdAt,
        JSON.stringify(art),
      ],
    );
    return art;
  }
  async list(
    tenant: string,
    project: string,
    filter: Partial<Pick<ProjectArtifact, "kind" | "runId" | "taskId">> = {},
  ): Promise<ProjectArtifact[]> {
    let sql =
      "SELECT payload FROM project_artifacts WHERE tenant_id=? AND project_id=?";
    const args = [tenant, project];
    for (const [key, value] of [
      ["kind", filter.kind],
      ["run_id", filter.runId],
      ["task_id", filter.taskId],
    ])
      if (value) {
        sql += " AND " + key + "=?";
        args.push(value);
      }
    return (await this.query(sql + " ORDER BY created_at DESC", args)).map(
      (r) => JSON.parse(r.payload),
    );
  }
  async getById(tenant: string, id: string): Promise<ProjectArtifact | null> {
    const [row] = await this.query(
      "SELECT payload FROM project_artifacts WHERE tenant_id=? AND artifact_id=?",
      [tenant, id],
    );
    return row ? JSON.parse(row.payload) : null;
  }
  async get(tenant: string, project: string, id: string) {
    const art = await this.getById(tenant, id);
    return art?.projectId === project ? art : null;
  }
  async delete(tenant: string, project: string, id: string) {
    return (
      (
        await this.query(
          "DELETE FROM project_artifacts WHERE tenant_id=? AND project_id=? AND artifact_id=? RETURNING artifact_id",
          [tenant, project, id],
        )
      ).length > 0
    );
  }
  close() {
    if (this.db instanceof DatabaseSync) this.db.close();
  }
}
