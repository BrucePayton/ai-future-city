import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import {
  BOT_MEMORY_SEED_INTRO,
  BOT_MEMORY_SOURCE_SEPARATOR,
  starterBotSoul,
  isValidBotSlug,
  isExpertBotRole,
  isValidBotTopicName,
  extractBotSpecialty,
  loadedBotMemoryLines,
  redactBotMemorySecrets,
  type ExpertBot,
  type CreateExpertBotInput,
  type UpdateExpertBotInput,
  type BotHomeBundle,
  type BotHomeCasSyncInput,
  type BotHomeCasSyncResult,
  type BindProjectBotInput,
  type ProjectBotBinding,
} from "@aifc/protocol";
import { ProjectError } from "./project-space-store.js";

type Row = Record<string, any>;
type Query = (
  sql: string,
  ...args: (string | number | null)[]
) => Promise<Row[]>;
function check(ok: unknown): asserts ok {
  if (!ok) throw new ProjectError(400, "Invalid bot input");
}
const settingsKeys = [
  "name",
  "role",
  "dialect",
  "model",
  "effort",
  "paused",
  "primaryNodeId",
  "backupNodeIds",
  "mcpIds",
  "skillIds",
  "permissionMode",
  "maxDailyTokens",
] as const;
function settings(s: UpdateExpertBotInput) {
  check(
    typeof s.name === "string" &&
      s.name.trim() &&
      isExpertBotRole(s.role) &&
      [
        "codex",
        "gemini",
        "claude-code",
        "openclaw",
        "deepseek-harness",
      ].includes(s.dialect ?? ""),
  );
  check(
    typeof s.paused === "boolean" &&
      ["readonly", "workspace_write", "approval_required"].includes(
        s.permissionMode ?? "",
      ),
  );
  check(
    s.effort === undefined ||
      ["low", "medium", "high", "xhigh"].includes(s.effort),
  );
  check(
    s.maxDailyTokens === undefined ||
      (Number.isSafeInteger(s.maxDailyTokens) && s.maxDailyTokens >= 0),
  );
  for (const v of [s.model, s.primaryNodeId])
    check(v === undefined || (typeof v === "string" && v.trim()));
  for (const ids of [s.backupNodeIds, s.mcpIds, s.skillIds]) {
    check(
      Array.isArray(ids) &&
        ids.every((id) => typeof id === "string" && id.trim()),
    );
  }
  return JSON.stringify(s, [...settingsKeys]);
}
function bot(r: Row): ExpertBot {
  return {
    ...JSON.parse(r.settings_json),
    tenantId: r.tenant_id,
    botId: r.bot_id,
    slug: r.slug,
    soulMd: r.soul_md,
    soulRevision: r.soul_revision,
    specialty: r.specialty,
    memoryMd: r.memory_md,
    memoryRevision: r.memory_revision,
    memoryLineCount: r.memory_line_count,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
function binding(r: Row): ProjectBotBinding {
  return {
    tenantId: r.tenant_id,
    projectId: r.project_id,
    botId: r.bot_id,
    teamRole: r.team_role,
    isPrimarySuperAgent: !!r.is_primary_super_agent,
    isPrimaryQaReviewer: !!r.is_primary_qa_reviewer,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
function validateSync(i: BotHomeCasSyncInput) {
  check(
    Object.keys(i).every((k) =>
      [
        "soulMd",
        "memoryMd",
        "expectedSoulRevision",
        "expectedMemoryRevision",
        "topics",
      ].includes(k),
    ),
  );
  for (const [md, rev] of [
    [i.soulMd, i.expectedSoulRevision],
    [i.memoryMd, i.expectedMemoryRevision],
  ] as const) {
    check(
      md === undefined
        ? rev === undefined
        : typeof md === "string" &&
            typeof rev === "number" &&
            Number.isSafeInteger(rev) &&
            rev > 0,
    );
  }
  check(i.topics === undefined || Array.isArray(i.topics));
  check(i.soulMd !== undefined || i.memoryMd !== undefined || i.topics?.length);
  const seen = new Set<string>();
  for (const t of i.topics ?? []) {
    check(
      t &&
        isValidBotTopicName(t.topic) &&
        !seen.has(t.topic) &&
        typeof t.contentMd === "string" &&
        (t.expectedRevision === undefined ||
          (Number.isSafeInteger(t.expectedRevision) &&
            t.expectedRevision >= 0)),
    );
    seen.add(t.topic);
  }
}

// SQLite transactions span awaits. Queue access so another call never joins an open transaction.
let sqliteTail = Promise.resolve();
export class BotStore {
  private db?: DatabaseSync;
  private pool?: Pool;
  constructor(source: string | Pool = ":memory:") {
    if (typeof source === "string") {
      mkdirSync(dirname(source), { recursive: true });
      this.db = new DatabaseSync(source);
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    } else this.pool = source;
  }
  async init() {
    const ddl = readFileSync(new URL("./schema.sql", import.meta.url), "utf8")
      .split("-- BEGIN R1")[1]
      ?.split("-- END R1")[0];
    if (!ddl) throw new Error("Bot schema missing");
    if (this.db) this.db.exec(ddl);
    else await this.pool!.query(ddl);
  }
  close() {
    this.db?.close();
  }
  private async transaction<T>(
    fn: (q: Query) => Promise<T>,
    write = false,
  ): Promise<T> {
    const db = this.db;
    const client = await this.pool?.connect();
    const q: Query = async (sql, ...args) => {
      if (db) return db.prepare(sql).all(...args);
      let n = 0;
      return (
        await client!.query(
          sql.replace(/\?/g, () => "$" + ++n),
          args,
        )
      ).rows;
    };
    let release: (() => void) | undefined;
    if (db) {
      const before = sqliteTail;
      sqliteTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await before;
    }
    try {
      await q(
        db && write
          ? "BEGIN IMMEDIATE"
          : !db && !write
            ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
            : "BEGIN",
      );
      try {
        const result = await fn(q);
        await q("COMMIT");
        return result;
      } catch (e) {
        await q("ROLLBACK");
        const err = e as { code?: string; errcode?: number };
        if (
          err.code === "23505" ||
          err.errcode === 2067 ||
          err.errcode === 1555
        )
          throw new ProjectError(409, "Bot already exists");
        throw e;
      }
    } finally {
      client?.release();
      release?.();
    }
  }
  private async read(q: Query, tenant: string, id: string, lock = false) {
    const [r] = await q(
      "SELECT * FROM expert_bots WHERE tenant_id=? AND bot_id=?" +
        (lock && this.pool ? " FOR UPDATE" : ""),
      tenant,
      id,
    );
    if (!r) throw new ProjectError(404, "Bot not found");
    return bot(r);
  }
  createBot(tenant: string, i: CreateExpertBotInput) {
    return this.transaction(async (q) => {
      check(
        Object.keys(i).every((k) =>
          [...settingsKeys, "slug", "soulMd", "memoryMd"].includes(k),
        ) && isValidBotSlug(i.slug),
      );
      const json = settings({
        paused: false,
        permissionMode: "readonly",
        backupNodeIds: [],
        mcpIds: [],
        skillIds: [],
        ...i,
      });
      check(
        (i.soulMd === undefined || typeof i.soulMd === "string") &&
          (i.memoryMd === undefined || typeof i.memoryMd === "string"),
      );
      const soul = i.soulMd ?? starterBotSoul(i.name),
        memory = redactBotMemorySecrets(i.memoryMd ?? BOT_MEMORY_SEED_INTRO),
        now = Date.now();
      return bot(
        (
          await q(
            "INSERT INTO expert_bots(bot_id,tenant_id,slug,settings_json,soul_md,specialty,soul_revision,memory_md,memory_line_count,memory_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?,1,?,?) RETURNING *",
            "bot_" + randomUUID(),
            tenant,
            i.slug,
            json,
            soul,
            extractBotSpecialty(soul),
            memory,
            loadedBotMemoryLines(memory).totalLines,
            now,
            now,
          )
        )[0],
      );
    }, true);
  }
  getBot(tenant: string, id: string) {
    return this.transaction((q) => this.read(q, tenant, id));
  }
  getBotBySlug(tenant: string, slug: string) {
    return this.transaction(async (q) => {
      const [r] = await q(
        "SELECT * FROM expert_bots WHERE tenant_id=? AND slug=?",
        tenant,
        slug,
      );
      if (!r) throw new ProjectError(404, "Bot not found");
      return bot(r);
    });
  }
  listBots(tenant: string) {
    return this.transaction(async (q) =>
      (
        await q(
          "SELECT * FROM expert_bots WHERE tenant_id=? ORDER BY slug",
          tenant,
        )
      ).map(bot),
    );
  }
  bindSkill(tenant: string, ids: string[], skillId: string) {
    return this.transaction(async (q) => {
      for (const id of [...ids].sort()) {
        const prior = await this.read(q, tenant, id, true);
        const skillIds = [...new Set([...prior.skillIds, skillId])];
        await q(
          "UPDATE expert_bots SET settings_json=?,updated_at=? WHERE bot_id=?",
          settings({ ...prior, skillIds }),
          Date.now(),
          id,
        );
      }
    }, true);
  }
  updateBot(tenant: string, id: string, i: UpdateExpertBotInput) {
    return this.transaction(async (q) => {
      check(Object.keys(i).every((k) => settingsKeys.some((key) => key === k)));
      const prior = await this.read(q, tenant, id, true);
      return bot(
        (
          await q(
            "UPDATE expert_bots SET settings_json=?,updated_at=? WHERE bot_id=? RETURNING *",
            settings({ ...prior, ...i }),
            Date.now(),
            id,
          )
        )[0],
      );
    }, true);
  }
  deleteBot(tenant: string, id: string, active?: () => boolean) {
    return this.transaction(async (q) => {
      await this.read(q, tenant, id, true);
      if (
        (await q("SELECT 1 FROM project_bot_bindings WHERE bot_id=?", id))
          .length ||
        active?.()
      )
        throw new ProjectError(409, "Bot in use");
      await q("DELETE FROM expert_bots WHERE bot_id=?", id);
    }, true);
  }
  private async home(
    q: Query,
    tenant: string,
    id: string,
    lock = false,
  ): Promise<BotHomeBundle> {
    const bot = await this.read(q, tenant, id, lock);
    const topics = (
      await q(
        "SELECT * FROM bot_memory_topics WHERE bot_id=? ORDER BY topic",
        id,
      )
    ).map((r) => ({
      botId: id,
      topic: r.topic,
      contentMd: r.content_md,
      revision: r.revision,
      updatedAt: Number(r.updated_at),
    }));
    return { bot, topics };
  }
  getBotHome(tenant: string, id: string) {
    return this.transaction((q) => this.home(q, tenant, id));
  }
  private async writeMemory(q: Query, id: string, text: string) {
    const memory = redactBotMemorySecrets(text);
    await q(
      "UPDATE expert_bots SET memory_md=?,memory_line_count=?,memory_revision=memory_revision+1,updated_at=? WHERE bot_id=?",
      memory,
      loadedBotMemoryLines(memory).totalLines,
      Date.now(),
      id,
    );
  }
  syncBotHomeCas(
    tenant: string,
    id: string,
    i: BotHomeCasSyncInput,
  ): Promise<BotHomeCasSyncResult> {
    return this.transaction(async (q) => {
      validateSync(i);
      const bundle = await this.home(q, tenant, id, true),
        conflictFields: string[] = [];
      if (
        i.soulMd !== undefined &&
        bundle.bot.soulRevision !== i.expectedSoulRevision
      )
        conflictFields.push("soulMd");
      if (
        i.memoryMd !== undefined &&
        bundle.bot.memoryRevision !== i.expectedMemoryRevision
      )
        conflictFields.push("memoryMd");
      const revisions = new Map(
        bundle.topics.map((t) => [t.topic, t.revision]),
      );
      for (const t of i.topics ?? [])
        if ((revisions.get(t.topic) ?? 0) !== (t.expectedRevision ?? 0))
          conflictFields.push("topics." + t.topic);
      if (conflictFields.length)
        return { ok: false, conflict: true, conflictFields, bundle };
      if (i.soulMd !== undefined)
        await q(
          "UPDATE expert_bots SET soul_md=?,specialty=?,soul_revision=soul_revision+1,updated_at=? WHERE bot_id=?",
          i.soulMd,
          extractBotSpecialty(i.soulMd),
          Date.now(),
          id,
        );
      if (i.memoryMd !== undefined) await this.writeMemory(q, id, i.memoryMd);
      for (const t of i.topics ?? [])
        await q(
          "INSERT INTO bot_memory_topics(bot_id,topic,content_md,revision,updated_at) VALUES(?,?,?,1,?) ON CONFLICT(bot_id,topic) DO UPDATE SET content_md=excluded.content_md,revision=bot_memory_topics.revision+1,updated_at=excluded.updated_at",
          id,
          t.topic,
          redactBotMemorySecrets(t.contentMd),
          Date.now(),
        );
      return { ok: true, bundle: await this.home(q, tenant, id) };
    }, true);
  }
  appendBotMemoryFact(tenant: string, id: string, line: string, runId: string) {
    return this.transaction(async (q) => {
      const b = await this.read(q, tenant, id, true);
      await this.writeMemory(
        q,
        id,
        line.trim().replace(/[\r\n]+/g, " ") +
          BOT_MEMORY_SOURCE_SEPARATOR +
          "run:" +
          runId +
          "\n" +
          b.memoryMd,
      );
    }, true);
  }
  connectorProjectId(slug: string) {
    return this.transaction(async (q) => {
      const rows = await q(
        "SELECT p.project_id FROM project_bot_bindings p JOIN expert_bots b ON b.bot_id=p.bot_id AND b.tenant_id=p.tenant_id WHERE b.slug=? LIMIT 2",
        slug,
      );
      if (rows.length !== 1)
        throw new ProjectError(404, "Missing or ambiguous project binding");
      return String(rows[0].project_id);
    });
  }
  listRosterMembers(tenant: string, project: string) {
    return this.transaction(async (q) => {
      const rows = await q(
        "SELECT b.bot_id, b.slug, b.settings_json, b.specialty, b.memory_line_count, p.team_role, p.is_primary_super_agent, p.is_primary_qa_reviewer FROM project_bot_bindings p JOIN expert_bots b ON b.bot_id=p.bot_id AND b.tenant_id=p.tenant_id WHERE p.tenant_id=? AND p.project_id=? ORDER BY p.created_at,p.bot_id",
        tenant,
        project,
      );
      return rows.map((r) => ({
        botId: String(r.bot_id),
        slug: String(r.slug),
        specialty: r.specialty as string | null,
        memoryLineCount: Number(r.memory_line_count),
        teamRole: r.team_role as ProjectBotBinding["teamRole"],
        isPrimarySuperAgent: Boolean(r.is_primary_super_agent),
        isPrimaryQaReviewer: Boolean(r.is_primary_qa_reviewer),
        ...(JSON.parse(r.settings_json) as Required<
          Pick<
            ExpertBot,
            | "name"
            | "role"
            | "dialect"
            | "paused"
            | "backupNodeIds"
            | "mcpIds"
            | "skillIds"
          >
        > &
          Pick<ExpertBot, "model" | "primaryNodeId">),
      }));
    });
  }
  listProjectBindings(tenant: string, project: string) {
    return this.transaction(async (q) =>
      (
        await q(
          "SELECT * FROM project_bot_bindings WHERE tenant_id=? AND project_id=? ORDER BY created_at,bot_id",
          tenant,
          project,
        )
      ).map(binding),
    );
  }
  unbindBotFromProject(tenant: string, project: string, id: string) {
    return this.transaction(async (q) => {
      await q(
        "DELETE FROM project_bot_bindings WHERE tenant_id=? AND project_id=? AND bot_id=?",
        tenant,
        project,
        id,
      );
    }, true);
  }
  bindBotToProject(tenant: string, project: string, i: BindProjectBotInput) {
    return this.transaction(async (q) => {
      check(
        typeof i.botId === "string" &&
          i.botId &&
          Object.keys(i).every((k) =>
            [
              "botId",
              "teamRole",
              "isPrimarySuperAgent",
              "isPrimaryQaReviewer",
            ].includes(k),
          ),
      );
      if (this.pool)
        await q("SELECT pg_advisory_xact_lock(hashtext(?))", project);
      const b = await this.read(q, tenant, i.botId, true);
      const [prior] = await q(
        "SELECT * FROM project_bot_bindings WHERE tenant_id=? AND project_id=? AND bot_id=?",
        tenant,
        project,
        b.botId,
      );
      const {
        teamRole,
        isPrimarySuperAgent: a,
        isPrimaryQaReviewer: r,
      } = {
        teamRole: b.role,
        isPrimarySuperAgent: false,
        isPrimaryQaReviewer: false,
        ...(prior ? binding(prior) : {}),
        ...i,
      };
      check(
        isExpertBotRole(teamRole) &&
          typeof a === "boolean" &&
          typeof r === "boolean" &&
          (!a || teamRole === "super_agent") &&
          (!r || teamRole === "qa_reviewer"),
      );
      const now = Date.now();
      if (a || r) {
        const col = a ? "is_primary_super_agent" : "is_primary_qa_reviewer";
        await q(
          "UPDATE project_bot_bindings SET " +
            col +
            "=0,updated_at=? WHERE tenant_id=? AND project_id=? AND " +
            col +
            "=1",
          now,
          tenant,
          project,
        );
      }
      return binding(
        (
          await q(
            "INSERT INTO project_bot_bindings(tenant_id,project_id,bot_id,team_role,is_primary_super_agent,is_primary_qa_reviewer,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,project_id,bot_id) DO UPDATE SET team_role=excluded.team_role,is_primary_super_agent=excluded.is_primary_super_agent,is_primary_qa_reviewer=excluded.is_primary_qa_reviewer,updated_at=excluded.updated_at RETURNING *",
            tenant,
            project,
            b.botId,
            teamRole,
            Number(a),
            Number(r),
            now,
            now,
          )
        )[0],
      );
    }, true);
  }
}
