import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import {
  isCreateImChannelInput,
  isImChannelStatus,
  isImConnectionMode,
  isImPlatform,
  isImRegion,
  isImSessionMode,
  isUpdateImChannelInput,
  isValidEnvRefName,
  type CreateImChannelInput,
  type ImChannelConfig,
  type ImPlatform,
  type ImSessionBinding,
  type UpdateImChannelInput,
} from "@aifc/protocol";
import { validateSafeExternalUrl } from "../im/adapter.js";
import { ProjectError } from "./project-space-store.js";

export const IM_MESSAGE_DEDUP_TTL_MS = 5 * 60 * 1000;

type Row = Record<string, any>;
type Query = (
  sql: string,
  ...args: (string | number | null)[]
) => Promise<Row[]>;

const FORBIDDEN_PLAINTEXT_SECRET_KEYS = new Set([
  "appSecret",
  "verificationToken",
  "encryptKey",
  "encodingAesKey",
  "botSecret",
  "secret",
  "token",
  "apiKey",
  "password",
]);

const SUSPICIOUS_TOKEN_PREFIXES = [
  "sk-",
  "sk_live_",
  "sk_test_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "xoxb-",
  "xoxp-",
  "AKIA",
];

export function assertSafeEnvRef(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ProjectError(400, `${fieldName} must be an environment variable name`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    !isValidEnvRefName(trimmed) ||
    SUSPICIOUS_TOKEN_PREFIXES.some(
      (prefix) =>
        trimmed.startsWith(prefix) && /\d/.test(trimmed.slice(prefix.length)),
    )
  ) {
    throw new ProjectError(
      400,
      `Invalid ${fieldName} "${trimmed}": must be a valid environment variable reference name (e.g. AIFC_FEISHU_APP_SECRET), never a plaintext secret`,
    );
  }
  return trimmed;
}

function assertNoPlaintextSecretFields(raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_PLAINTEXT_SECRET_KEYS.has(key)) {
      throw new ProjectError(
        400,
        `Plaintext secret field "${key}" is forbidden; configure environment variable reference (*EnvRef) instead`,
      );
    }
  }
}

function mapChannelRow(row: Row): ImChannelConfig {
  const appSecretEnvRef = row.app_secret_env_ref
    ? String(row.app_secret_env_ref)
    : undefined;
  const verificationTokenEnvRef = row.verification_token_env_ref
    ? String(row.verification_token_env_ref)
    : undefined;
  const encryptKeyEnvRef = row.encrypt_key_env_ref
    ? String(row.encrypt_key_env_ref)
    : undefined;

  return {
    channelId: String(row.channel_id),
    tenantId: String(row.tenant_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    platform: String(row.platform) as ImPlatform,
    name: String(row.name),
    connectionMode: isImConnectionMode(row.connection_mode)
      ? row.connection_mode
      : "webhook",
    sessionMode: isImSessionMode(row.session_mode)
      ? row.session_mode
      : "thread",
    ...(row.region && isImRegion(row.region) ? { region: row.region } : {}),
    ...(row.api_base_url ? { apiBaseUrl: String(row.api_base_url) } : {}),
    appId: String(row.app_id),
    ...(appSecretEnvRef ? { appSecretEnvRef } : {}),
    ...(verificationTokenEnvRef ? { verificationTokenEnvRef } : {}),
    ...(encryptKeyEnvRef ? { encryptKeyEnvRef } : {}),
    ...(row.corp_id ? { corpId: String(row.corp_id) } : {}),
    ...(row.agent_id ? { agentId: String(row.agent_id) } : {}),
    ...(row.ws_endpoint ? { wsEndpoint: String(row.ws_endpoint) } : {}),
    hasAppSecret: Boolean(
      appSecretEnvRef && process.env[appSecretEnvRef]?.trim(),
    ),
    hasVerificationToken: Boolean(
      verificationTokenEnvRef && process.env[verificationTokenEnvRef]?.trim(),
    ),
    hasEncryptKey: Boolean(
      encryptKeyEnvRef && process.env[encryptKeyEnvRef]?.trim(),
    ),
    ...(row.default_bot_slug
      ? { defaultBotSlug: String(row.default_bot_slug) }
      : {}),
    streamOutputEnabled: Boolean(Number(row.stream_output_enabled)),
    status: isImChannelStatus(row.status) ? row.status : "active",
    ...(row.last_connected_at !== null && row.last_connected_at !== undefined
      ? { lastConnectedAt: Number(row.last_connected_at) }
      : {}),
    ...(row.last_error !== null && row.last_error !== undefined && row.last_error !== ""
      ? { lastError: String(row.last_error) }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapSessionRow(row: Row): ImSessionBinding {
  return {
    sessionKey: String(row.session_key),
    channelId: String(row.channel_id),
    tenantId: String(row.tenant_id),
    platform: String(row.platform) as ImPlatform,
    chatId: String(row.chat_id),
    threadId: String(row.thread_id),
    userId: String(row.user_id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    ...(row.bot_slug ? { botSlug: String(row.bot_slug) } : {}),
    ...(row.active_stream_card_id
      ? { activeStreamCardId: String(row.active_stream_card_id) }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

let sqliteImTail = Promise.resolve();

export class ImChannelStore {
  private readonly db?: DatabaseSync;
  private readonly pool?: Pool;
  private readonly ownsDb: boolean;

  constructor(source: string | DatabaseSync | Pool = ":memory:") {
    if (typeof source === "string") {
      if (source !== ":memory:") {
        mkdirSync(dirname(source), { recursive: true });
      }
      this.db = new DatabaseSync(source);
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
      this.ownsDb = true;
    } else if (source instanceof DatabaseSync) {
      this.db = source;
      this.ownsDb = false;
    } else {
      this.pool = source;
      this.ownsDb = false;
    }
  }

  async init(): Promise<void> {
    const ddl = readFileSync(new URL("./schema.sql", import.meta.url), "utf8")
      .split("-- BEGIN R4 IM_PROVIDER")[1]
      ?.split("-- END R4 IM_PROVIDER")[0];
    if (!ddl) throw new Error("R4 IM_PROVIDER schema missing in schema.sql");
    if (this.db) this.db.exec(ddl);
    else await this.pool!.query(ddl);
  }

  close(): void {
    if (this.ownsDb) {
      this.db?.close();
    }
  }

  private async runTx<T>(
    fn: (q: Query) => Promise<T>,
    write = false,
  ): Promise<T> {
    const db = this.db;
    const client = await this.pool?.connect();
    const q: Query = async (sql, ...args) => {
      if (db) return db.prepare(sql).all(...args);
      let idx = 0;
      return (
        await client!.query(
          sql.replace(/\?/g, () => "$" + ++idx),
          args,
        )
      ).rows;
    };

    let release: (() => void) | undefined;
    if (db) {
      const prev = sqliteImTail;
      sqliteImTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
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
      } catch (err) {
        await q("ROLLBACK");
        throw err;
      }
    } finally {
      client?.release();
      release?.();
    }
  }

  async createChannel(
    tenantId: string,
    rawInput: CreateImChannelInput,
  ): Promise<ImChannelConfig> {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new ProjectError(400, "Invalid IM channel payload");
    }
    assertNoPlaintextSecretFields(rawInput as unknown as Record<string, unknown>);
    if (!isImPlatform(rawInput.platform)) {
      throw new ProjectError(400, "Invalid IM platform");
    }
    if (typeof rawInput.name !== "string" || !rawInput.name.trim()) {
      throw new ProjectError(400, "IM channel name is required");
    }
    if (typeof rawInput.appId !== "string" || !rawInput.appId.trim()) {
      throw new ProjectError(400, "IM channel appId is required");
    }

    const appSecretEnvRef = assertSafeEnvRef(
      rawInput.appSecretEnvRef,
      "appSecretEnvRef",
    );
    const verificationTokenEnvRef = assertSafeEnvRef(
      rawInput.verificationTokenEnvRef,
      "verificationTokenEnvRef",
    );
    const encryptKeyEnvRef = assertSafeEnvRef(
      rawInput.encryptKeyEnvRef,
      "encryptKeyEnvRef",
    );

    if (!isCreateImChannelInput(rawInput)) {
      throw new ProjectError(400, "Invalid IM channel input");
    }

    const apiBaseUrl = rawInput.apiBaseUrl?.trim()
      ? validateSafeExternalUrl(rawInput.apiBaseUrl, { allowWs: false })
      : null;
    const wsEndpoint = rawInput.wsEndpoint?.trim()
      ? validateSafeExternalUrl(rawInput.wsEndpoint, { allowWs: true })
      : null;

    const defaultSessionMode =
      rawInput.sessionMode ??
      (rawInput.platform === "wecom" ? "user" : "thread");
    const defaultRegion =
      rawInput.region ?? (rawInput.platform === "lark" ? "intl" : "cn");
    const connectionMode = rawInput.connectionMode ?? "webhook";
    const streamOutputEnabled = rawInput.streamOutputEnabled !== false;
    const status = rawInput.status ?? "active";
    const now = Date.now();
    const channelId = `imch_${rawInput.platform}_${randomUUID().slice(0, 8)}`;

    return this.runTx(async (q) => {
      const [row] = await q(
        `INSERT INTO im_channels(
          channel_id, tenant_id, project_id, platform, name,
          connection_mode, session_mode, region, api_base_url, app_id,
          app_secret_env_ref, verification_token_env_ref, encrypt_key_env_ref,
          corp_id, agent_id, ws_endpoint, default_bot_slug,
          stream_output_enabled, status, last_connected_at, last_error,
          created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?) RETURNING *`,
        channelId,
        tenantId,
        rawInput.projectId?.trim() || null,
        rawInput.platform,
        rawInput.name.trim(),
        connectionMode,
        defaultSessionMode,
        defaultRegion,
        apiBaseUrl,
        rawInput.appId.trim(),
        appSecretEnvRef ?? null,
        verificationTokenEnvRef ?? null,
        encryptKeyEnvRef ?? null,
        rawInput.corpId?.trim() || null,
        rawInput.agentId?.trim() || null,
        wsEndpoint,
        rawInput.defaultBotSlug?.trim() || null,
        streamOutputEnabled ? 1 : 0,
        status,
        now,
        now,
      );
      return mapChannelRow(row);
    }, true);
  }

  async listChannels(
    tenantId: string,
    filter?: { platform?: ImPlatform; projectId?: string },
  ): Promise<ImChannelConfig[]> {
    return this.runTx(async (q) => {
      let sql = "SELECT * FROM im_channels WHERE tenant_id=?";
      const args: (string | number | null)[] = [tenantId];
      if (filter?.platform) {
        sql += " AND platform=?";
        args.push(filter.platform);
      }
      if (filter?.projectId) {
        sql += " AND project_id=?";
        args.push(filter.projectId);
      }
      sql += " ORDER BY created_at DESC";
      const rows = await q(sql, ...args);
      return rows.map(mapChannelRow);
    });
  }

  async listAllActiveLongConnChannels(): Promise<ImChannelConfig[]> {
    return this.runTx(async (q) => {
      const rows = await q(
        "SELECT * FROM im_channels WHERE connection_mode='longconn' AND status='active' ORDER BY created_at ASC",
      );
      return rows.map(mapChannelRow);
    });
  }

  async getChannel(
    tenantId: string,
    channelId: string,
  ): Promise<ImChannelConfig> {
    return this.runTx(async (q) => {
      const [row] = await q(
        "SELECT * FROM im_channels WHERE tenant_id=? AND channel_id=?",
        tenantId,
        channelId,
      );
      if (!row) throw new ProjectError(404, "IM channel not found");
      return mapChannelRow(row);
    });
  }

  /** Used by whitelisted inbound webhook endpoints where `channelId` is in the URL. */
  async getChannelById(channelId: string): Promise<ImChannelConfig | null> {
    return this.runTx(async (q) => {
      const [row] = await q(
        "SELECT * FROM im_channels WHERE channel_id=?",
        channelId,
      );
      return row ? mapChannelRow(row) : null;
    });
  }

  async updateChannel(
    tenantId: string,
    channelId: string,
    patch: UpdateImChannelInput,
  ): Promise<ImChannelConfig> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new ProjectError(400, "Invalid IM channel update payload");
    }
    assertNoPlaintextSecretFields(patch as unknown as Record<string, unknown>);
    if (patch.appSecretEnvRef !== undefined && patch.appSecretEnvRef !== null) {
      assertSafeEnvRef(patch.appSecretEnvRef, "appSecretEnvRef");
    }
    if (
      patch.verificationTokenEnvRef !== undefined &&
      patch.verificationTokenEnvRef !== null
    ) {
      assertSafeEnvRef(
        patch.verificationTokenEnvRef,
        "verificationTokenEnvRef",
      );
    }
    if (
      patch.encryptKeyEnvRef !== undefined &&
      patch.encryptKeyEnvRef !== null
    ) {
      assertSafeEnvRef(patch.encryptKeyEnvRef, "encryptKeyEnvRef");
    }
    if (!isUpdateImChannelInput(patch)) {
      throw new ProjectError(400, "Invalid IM channel update input");
    }

    const validatedApiBase =
      patch.apiBaseUrl === undefined
        ? undefined
        : patch.apiBaseUrl === null || !patch.apiBaseUrl.trim()
          ? null
          : validateSafeExternalUrl(patch.apiBaseUrl, { allowWs: false });
    const validatedWsEndpoint =
      patch.wsEndpoint === undefined
        ? undefined
        : patch.wsEndpoint === null || !patch.wsEndpoint.trim()
          ? null
          : validateSafeExternalUrl(patch.wsEndpoint, { allowWs: true });

    return this.runTx(async (q) => {
      const [existingRow] = await q(
        "SELECT * FROM im_channels WHERE tenant_id=? AND channel_id=?",
        tenantId,
        channelId,
      );
      if (!existingRow) throw new ProjectError(404, "IM channel not found");
      const prior = mapChannelRow(existingRow);
      const now = Date.now();

      const resolveNullable = (
        next: string | null | undefined,
        prev?: string,
      ): string | null => {
        if (next === undefined) return prev ?? null;
        if (next === null || !next.trim()) return null;
        return next.trim();
      };

      const [updated] = await q(
        `UPDATE im_channels SET
          project_id=?,
          name=?,
          connection_mode=?,
          session_mode=?,
          region=?,
          api_base_url=?,
          app_id=?,
          app_secret_env_ref=?,
          verification_token_env_ref=?,
          encrypt_key_env_ref=?,
          corp_id=?,
          agent_id=?,
          ws_endpoint=?,
          default_bot_slug=?,
          stream_output_enabled=?,
          status=?,
          updated_at=?
        WHERE tenant_id=? AND channel_id=?
        RETURNING *`,
        resolveNullable(patch.projectId, prior.projectId),
        patch.name !== undefined ? patch.name.trim() : prior.name,
        patch.connectionMode ?? prior.connectionMode,
        patch.sessionMode ?? prior.sessionMode,
        patch.region ?? prior.region ?? "cn",
        validatedApiBase === undefined
          ? (prior.apiBaseUrl ?? null)
          : validatedApiBase,
        patch.appId !== undefined ? patch.appId.trim() : prior.appId,
        resolveNullable(patch.appSecretEnvRef, prior.appSecretEnvRef),
        resolveNullable(
          patch.verificationTokenEnvRef,
          prior.verificationTokenEnvRef,
        ),
        resolveNullable(patch.encryptKeyEnvRef, prior.encryptKeyEnvRef),
        resolveNullable(patch.corpId, prior.corpId),
        resolveNullable(patch.agentId, prior.agentId),
        validatedWsEndpoint === undefined
          ? (prior.wsEndpoint ?? null)
          : validatedWsEndpoint,
        resolveNullable(patch.defaultBotSlug, prior.defaultBotSlug),
        (patch.streamOutputEnabled ?? prior.streamOutputEnabled) ? 1 : 0,
        patch.status ?? prior.status,
        now,
        tenantId,
        channelId,
      );
      return mapChannelRow(updated);
    }, true);
  }

  async updateConnectionTelemetry(
    channelId: string,
    state: {
      lastConnectedAt?: number;
      lastError?: string | null;
      status?: ImChannelConfig["status"];
    },
  ): Promise<ImChannelConfig | null> {
    return this.runTx(async (q) => {
      const [existing] = await q(
        "SELECT * FROM im_channels WHERE channel_id=?",
        channelId,
      );
      if (!existing) return null;
      const now = Date.now();
      const nextConnectedAt =
        state.lastConnectedAt !== undefined
          ? state.lastConnectedAt
          : existing.last_connected_at !== null &&
              existing.last_connected_at !== undefined
            ? Number(existing.last_connected_at)
            : null;
      const nextError =
        state.lastError !== undefined
          ? state.lastError
          : (existing.last_error ?? null);
      const nextStatus = state.status ?? String(existing.status);
      const [row] = await q(
        "UPDATE im_channels SET last_connected_at=?, last_error=?, status=?, updated_at=? WHERE channel_id=? RETURNING *",
        nextConnectedAt,
        nextError,
        nextStatus,
        now,
        channelId,
      );
      return row ? mapChannelRow(row) : null;
    }, true);
  }

  async deleteChannel(tenantId: string, channelId: string): Promise<void> {
    return this.runTx(async (q) => {
      const rows = await q(
        "DELETE FROM im_channels WHERE tenant_id=? AND channel_id=? RETURNING channel_id",
        tenantId,
        channelId,
      );
      if (!rows.length) {
        throw new ProjectError(404, "IM channel not found");
      }
      await q("DELETE FROM im_sessions WHERE channel_id=?", channelId);
    }, true);
  }

  // ============================================================================
  // IM Sessions (`im_sessions`)
  // ============================================================================

  async getSession(sessionKey: string): Promise<ImSessionBinding | null> {
    return this.runTx(async (q) => {
      const [row] = await q(
        "SELECT * FROM im_sessions WHERE session_key=?",
        sessionKey,
      );
      return row ? mapSessionRow(row) : null;
    });
  }

  async upsertSession(binding: ImSessionBinding): Promise<ImSessionBinding> {
    return this.runTx(async (q) => {
      const [row] = await q(
        `INSERT INTO im_sessions(
          session_key, channel_id, tenant_id, platform,
          chat_id, thread_id, user_id, project_id, run_id,
          bot_slug, active_stream_card_id, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_key) DO UPDATE SET
          project_id=excluded.project_id,
          run_id=excluded.run_id,
          bot_slug=excluded.bot_slug,
          active_stream_card_id=excluded.active_stream_card_id,
          updated_at=excluded.updated_at
        RETURNING *`,
        binding.sessionKey,
        binding.channelId,
        binding.tenantId,
        binding.platform,
        binding.chatId,
        binding.threadId,
        binding.userId,
        binding.projectId,
        binding.runId,
        binding.botSlug ?? null,
        binding.activeStreamCardId ?? null,
        binding.createdAt,
        binding.updatedAt,
      );
      return mapSessionRow(row);
    }, true);
  }

  async updateSessionStreamCard(
    sessionKey: string,
    activeStreamCardId: string | null,
  ): Promise<void> {
    await this.runTx(async (q) => {
      await q(
        "UPDATE im_sessions SET active_stream_card_id=?, updated_at=? WHERE session_key=?",
        activeStreamCardId,
        Date.now(),
        sessionKey,
      );
    }, true);
  }

  async updateSessionBotSlug(
    sessionKey: string,
    botSlug: string | null,
  ): Promise<ImSessionBinding | null> {
    return this.runTx(async (q) => {
      const [row] = await q(
        "UPDATE im_sessions SET bot_slug=?, updated_at=? WHERE session_key=? RETURNING *",
        botSlug,
        Date.now(),
        sessionKey,
      );
      return row ? mapSessionRow(row) : null;
    }, true);
  }

  async deleteSession(sessionKey: string): Promise<boolean> {
    return this.runTx(async (q) => {
      const rows = await q(
        "DELETE FROM im_sessions WHERE session_key=? RETURNING session_key",
        sessionKey,
      );
      return rows.length > 0;
    }, true);
  }

  async listSessions(
    tenantId: string,
    filter?: { channelId?: string; runId?: string },
  ): Promise<ImSessionBinding[]> {
    return this.runTx(async (q) => {
      let sql = "SELECT * FROM im_sessions WHERE tenant_id=?";
      const args: (string | number | null)[] = [tenantId];
      if (filter?.channelId) {
        sql += " AND channel_id=?";
        args.push(filter.channelId);
      }
      if (filter?.runId) {
        sql += " AND run_id=?";
        args.push(filter.runId);
      }
      sql += " ORDER BY updated_at DESC";
      const rows = await q(sql, ...args);
      return rows.map(mapSessionRow);
    });
  }

  async listSessionsByRunId(runId: string): Promise<ImSessionBinding[]> {
    return this.runTx(async (q) => {
      const rows = await q(
        "SELECT * FROM im_sessions WHERE run_id=? ORDER BY updated_at DESC",
        runId,
      );
      return rows.map(mapSessionRow);
    });
  }

  // ============================================================================
  // 5-Minute TTL Idempotent Message Deduplication (`im_message_dedup`)
  // ============================================================================

  /**
   * Atomically purges expired deduplication keys and attempts to claim `dedupKey`.
   * Returns `true` if this is the FIRST time seeing `(channelId, eventOrMessageId)` within TTL;
   * returns `false` if it is a duplicate delivery within the 5-minute window.
   */
  async claimMessageDedup(
    channelId: string,
    eventOrMessageId: string,
    ttlMs = IM_MESSAGE_DEDUP_TTL_MS,
    now = Date.now(),
  ): Promise<boolean> {
    const dedupKey = `${channelId}:${eventOrMessageId}`;
    const expiresAt = now + Math.max(1_000, ttlMs);
    return this.runTx(async (q) => {
      await q("DELETE FROM im_message_dedup WHERE expires_at <= ?", now);
      const inserted = await q(
        "INSERT INTO im_message_dedup(dedup_key, expires_at) VALUES(?, ?) ON CONFLICT(dedup_key) DO NOTHING RETURNING dedup_key",
        dedupKey,
        expiresAt,
      );
      return inserted.length > 0;
    }, true);
  }

  async purgeExpiredDedup(now = Date.now()): Promise<number> {
    return this.runTx(async (q) => {
      const deleted = await q(
        "DELETE FROM im_message_dedup WHERE expires_at <= ? RETURNING dedup_key",
        now,
      );
      return deleted.length;
    }, true);
  }
}
