import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import {
  createDefaultProviderProxyConfig,
  defaultDialectForProviderAppType,
  isAgentProviderType,
  isCreateAgentProviderInput,
  isProviderAppType,
  isProviderProxyConfig,
  isUpdateAgentProviderInput,
  isUpdateFailoverQueueInput,
  type AgentDialectId,
  type AgentProviderProfile,
  type CreateAgentProviderInput,
  type ProviderAppType,
  type ProviderProxyConfig,
  type UpdateAgentProviderInput,
  type UpdateFailoverQueueInput,
} from "@aifc/protocol";
import { validateSafeExternalUrl } from "../im/adapter.js";
import { assertSafeEnvRef } from "./im-channel-store.js";
import { ProjectError } from "./project-space-store.js";

type Row = Record<string, any>;
type Query = (
  sql: string,
  ...args: (string | number | null)[]
) => Promise<Row[]>;

const VALID_DIALECTS = new Set<AgentDialectId>([
  "codex",
  "gemini",
  "claude-code",
  "openclaw",
  "deepseek-harness",
]);

const FORBIDDEN_PROVIDER_SECRET_KEYS = new Set([
  "apiKey",
  "api_key",
  "secret",
  "secretKey",
  "token",
  "accessToken",
  "authToken",
  "password",
  "authorization",
]);

const FORBIDDEN_EXTRA_ENV_KEY_RE =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIAL|AUTHORIZATION)/i;

function assertNoPlaintextProviderSecrets(raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_PROVIDER_SECRET_KEYS.has(key)) {
      throw new ProjectError(
        400,
        `Plaintext secret field "${key}" is forbidden; configure apiKeyEnvRef instead`,
      );
    }
  }
}

function sanitizeExtraEnv(
  extraEnv: Record<string, string> | undefined,
): Record<string, string> {
  if (!extraEnv) return {};
  if (typeof extraEnv !== "object" || Array.isArray(extraEnv)) {
    throw new ProjectError(400, "extraEnv must be a string-to-string map");
  }
  const cleaned: Record<string, string> = {};
  for (const [key, val] of Object.entries(extraEnv)) {
    const trimmedKey = key.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedKey)) {
      throw new ProjectError(400, `Invalid extraEnv variable name "${key}"`);
    }
    if (FORBIDDEN_EXTRA_ENV_KEY_RE.test(trimmedKey)) {
      throw new ProjectError(
        400,
        `Sensitive secret variable "${trimmedKey}" is forbidden in extraEnv; use apiKeyEnvRef`,
      );
    }
    if (typeof val !== "string") {
      throw new ProjectError(400, `extraEnv["${trimmedKey}"] must be a string`);
    }
    cleaned[trimmedKey] = val;
  }
  return cleaned;
}

export function validateProviderBaseUrl(
  rawUrl: string,
  providerType: string,
): string {
  const isLocalKind =
    providerType === "local" || providerType === "cc-switch-mirror";
  const allowLoopback =
    isLocalKind || process.env.AIFC_ALLOW_IM_LOOPBACK === "1";
  return validateSafeExternalUrl(rawUrl, {
    allowWs: false,
    allowLoopback,
    allowHttp: allowLoopback,
  });
}

function mapProviderRow(row: Row): AgentProviderProfile {
  const apiKeyEnvRef = row.api_key_env_ref
    ? String(row.api_key_env_ref)
    : undefined;
  let extraEnv: Record<string, string> | undefined;
  if (row.extra_env_json) {
    try {
      const parsed = JSON.parse(String(row.extra_env_json));
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.keys(parsed).length > 0
      ) {
        extraEnv = parsed as Record<string, string>;
      }
    } catch {
      extraEnv = undefined;
    }
  }

  return {
    providerId: String(row.provider_id),
    tenantId: String(row.tenant_id),
    appType: String(row.app_type) as ProviderAppType,
    dialect: String(row.dialect) as AgentDialectId,
    name: String(row.name),
    providerType: isAgentProviderType(row.provider_type)
      ? row.provider_type
      : "official",
    baseUrl: String(row.base_url),
    ...(apiKeyEnvRef ? { apiKeyEnvRef } : {}),
    hasApiKey: Boolean(apiKeyEnvRef && process.env[apiKeyEnvRef]?.trim()),
    ...(row.default_model ? { defaultModel: String(row.default_model) } : {}),
    ...(extraEnv ? { extraEnv } : {}),
    isCurrent: Boolean(Number(row.is_current)),
    inFailoverQueue: Boolean(Number(row.in_failover_queue)),
    sortIndex: Number(row.sort_index),
    costMultiplier: Number(row.cost_multiplier),
    ...(row.limit_daily_usd !== null && row.limit_daily_usd !== undefined
      ? { limitDailyUsd: Number(row.limit_daily_usd) }
      : {}),
    ...(row.limit_monthly_usd !== null && row.limit_monthly_usd !== undefined
      ? { limitMonthlyUsd: Number(row.limit_monthly_usd) }
      : {}),
    enabled: Boolean(Number(row.enabled)),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

let sqliteProviderTail = Promise.resolve();

export class ProviderStore {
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
      const prev = sqliteProviderTail;
      sqliteProviderTail = new Promise<void>((resolve) => {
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

  async createProvider(
    tenantId: string,
    rawInput: CreateAgentProviderInput,
  ): Promise<AgentProviderProfile> {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new ProjectError(400, "Invalid provider payload");
    }
    assertNoPlaintextProviderSecrets(
      rawInput as unknown as Record<string, unknown>,
    );
    const apiKeyEnvRef = assertSafeEnvRef(
      rawInput.apiKeyEnvRef,
      "apiKeyEnvRef",
    );
    if (!isCreateAgentProviderInput(rawInput)) {
      throw new ProjectError(400, "Invalid provider input");
    }

    const dialect =
      rawInput.dialect ?? defaultDialectForProviderAppType(rawInput.appType);
    if (!VALID_DIALECTS.has(dialect)) {
      throw new ProjectError(400, `Unsupported dialect "${dialect}"`);
    }

    const providerType = rawInput.providerType ?? "official";
    const baseUrl = validateProviderBaseUrl(rawInput.baseUrl, providerType);
    const extraEnv = sanitizeExtraEnv(rawInput.extraEnv);
    const costMultiplier = rawInput.costMultiplier ?? 1.0;
    if (!Number.isFinite(costMultiplier) || costMultiplier <= 0) {
      throw new ProjectError(400, "costMultiplier must be a positive number");
    }
    if (
      (rawInput.limitDailyUsd !== undefined &&
        (!Number.isFinite(rawInput.limitDailyUsd) ||
          rawInput.limitDailyUsd <= 0)) ||
      (rawInput.limitMonthlyUsd !== undefined &&
        (!Number.isFinite(rawInput.limitMonthlyUsd) ||
          rawInput.limitMonthlyUsd <= 0))
    ) {
      throw new ProjectError(400, "Budget limits must be positive numbers");
    }

    const isCurrent = Boolean(rawInput.isCurrent);
    const inFailoverQueue = rawInput.inFailoverQueue ?? isCurrent;
    const sortIndex = Number.isInteger(rawInput.sortIndex)
      ? rawInput.sortIndex!
      : 0;
    const enabled = rawInput.enabled !== false;
    const now = Date.now();
    const providerId = `prov_${rawInput.appType}_${randomUUID().slice(0, 8)}`;

    return this.runTx(async (q) => {
      if (isCurrent) {
        await q(
          "UPDATE agent_providers SET is_current=0, updated_at=? WHERE tenant_id=? AND app_type=? AND is_current=1",
          now,
          tenantId,
          rawInput.appType,
        );
      }

      const [row] = await q(
        `INSERT INTO agent_providers(
          provider_id, tenant_id, app_type, dialect, name, provider_type,
          base_url, api_key_env_ref, default_model, extra_env_json,
          is_current, in_failover_queue, sort_index, cost_multiplier,
          limit_daily_usd, limit_monthly_usd, enabled, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
        providerId,
        tenantId,
        rawInput.appType,
        dialect,
        rawInput.name.trim(),
        providerType,
        baseUrl,
        apiKeyEnvRef ?? null,
        rawInput.defaultModel?.trim() || null,
        JSON.stringify(extraEnv),
        isCurrent ? 1 : 0,
        inFailoverQueue ? 1 : 0,
        sortIndex,
        costMultiplier,
        rawInput.limitDailyUsd ?? null,
        rawInput.limitMonthlyUsd ?? null,
        enabled ? 1 : 0,
        now,
        now,
      );
      return mapProviderRow(row);
    }, true);
  }

  async listProviders(
    tenantId: string,
    filter?: { appType?: ProviderAppType },
  ): Promise<AgentProviderProfile[]> {
    return this.runTx(async (q) => {
      const rows = filter?.appType
        ? await q(
            "SELECT * FROM agent_providers WHERE tenant_id=? AND app_type=? ORDER BY is_current DESC, in_failover_queue DESC, sort_index ASC, created_at ASC",
            tenantId,
            filter.appType,
          )
        : await q(
            "SELECT * FROM agent_providers WHERE tenant_id=? ORDER BY app_type ASC, is_current DESC, in_failover_queue DESC, sort_index ASC, created_at ASC",
            tenantId,
          );
      return rows.map(mapProviderRow);
    });
  }

  async getProvider(
    tenantId: string,
    providerId: string,
  ): Promise<AgentProviderProfile> {
    return this.runTx(async (q) => {
      const [row] = await q(
        "SELECT * FROM agent_providers WHERE tenant_id=? AND provider_id=?",
        tenantId,
        providerId,
      );
      if (!row) throw new ProjectError(404, "Provider not found");
      return mapProviderRow(row);
    });
  }

  async updateProvider(
    tenantId: string,
    providerId: string,
    patch: UpdateAgentProviderInput,
  ): Promise<AgentProviderProfile> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new ProjectError(400, "Invalid provider update payload");
    }
    assertNoPlaintextProviderSecrets(
      patch as unknown as Record<string, unknown>,
    );
    if (patch.apiKeyEnvRef !== undefined && patch.apiKeyEnvRef !== null) {
      assertSafeEnvRef(patch.apiKeyEnvRef, "apiKeyEnvRef");
    }
    if (!isUpdateAgentProviderInput(patch)) {
      throw new ProjectError(400, "Invalid provider update input");
    }
    if (patch.dialect !== undefined && !VALID_DIALECTS.has(patch.dialect)) {
      throw new ProjectError(400, `Unsupported dialect "${patch.dialect}"`);
    }
    if (
      (patch.limitDailyUsd !== undefined &&
        patch.limitDailyUsd !== null &&
        (!Number.isFinite(patch.limitDailyUsd) || patch.limitDailyUsd <= 0)) ||
      (patch.limitMonthlyUsd !== undefined &&
        patch.limitMonthlyUsd !== null &&
        (!Number.isFinite(patch.limitMonthlyUsd) || patch.limitMonthlyUsd <= 0))
    ) {
      throw new ProjectError(400, "Budget limits must be positive numbers");
    }

    const sanitizedExtra =
      patch.extraEnv !== undefined ? sanitizeExtraEnv(patch.extraEnv) : undefined;

    return this.runTx(async (q) => {
      const [existing] = await q(
        "SELECT * FROM agent_providers WHERE tenant_id=? AND provider_id=?",
        tenantId,
        providerId,
      );
      if (!existing) throw new ProjectError(404, "Provider not found");
      const prior = mapProviderRow(existing);
      const nextProviderType = patch.providerType ?? prior.providerType;
      const nextBaseUrl =
        patch.baseUrl !== undefined
          ? validateProviderBaseUrl(patch.baseUrl, nextProviderType)
          : prior.baseUrl;

      const now = Date.now();
      const nextIsCurrent = patch.isCurrent ?? prior.isCurrent;
      if (patch.isCurrent === true && !prior.isCurrent) {
        await q(
          "UPDATE agent_providers SET is_current=0, updated_at=? WHERE tenant_id=? AND app_type=? AND is_current=1",
          now,
          tenantId,
          prior.appType,
        );
      }

      const nextApiKeyEnvRef =
        patch.apiKeyEnvRef === undefined
          ? (prior.apiKeyEnvRef ?? null)
          : patch.apiKeyEnvRef === null || !patch.apiKeyEnvRef.trim()
            ? null
            : patch.apiKeyEnvRef.trim();

      const nextDefaultModel =
        patch.defaultModel === undefined
          ? (prior.defaultModel ?? null)
          : patch.defaultModel === null || !patch.defaultModel.trim()
            ? null
            : patch.defaultModel.trim();

      const [updated] = await q(
        `UPDATE agent_providers SET
          dialect=?,
          name=?,
          provider_type=?,
          base_url=?,
          api_key_env_ref=?,
          default_model=?,
          extra_env_json=?,
          is_current=?,
          in_failover_queue=?,
          sort_index=?,
          cost_multiplier=?,
          limit_daily_usd=?,
          limit_monthly_usd=?,
          enabled=?,
          updated_at=?
        WHERE tenant_id=? AND provider_id=?
        RETURNING *`,
        patch.dialect ?? prior.dialect,
        patch.name !== undefined ? patch.name.trim() : prior.name,
        nextProviderType,
        nextBaseUrl,
        nextApiKeyEnvRef,
        nextDefaultModel,
        JSON.stringify(sanitizedExtra ?? prior.extraEnv ?? {}),
        nextIsCurrent ? 1 : 0,
        (patch.inFailoverQueue ?? prior.inFailoverQueue) ? 1 : 0,
        patch.sortIndex ?? prior.sortIndex,
        patch.costMultiplier ?? prior.costMultiplier,
        patch.limitDailyUsd === undefined
          ? (prior.limitDailyUsd ?? null)
          : patch.limitDailyUsd,
        patch.limitMonthlyUsd === undefined
          ? (prior.limitMonthlyUsd ?? null)
          : patch.limitMonthlyUsd,
        (patch.enabled ?? prior.enabled) ? 1 : 0,
        now,
        tenantId,
        providerId,
      );
      return mapProviderRow(updated);
    }, true);
  }

  async deleteProvider(tenantId: string, providerId: string): Promise<void> {
    return this.runTx(async (q) => {
      const [existing] = await q(
        "SELECT * FROM agent_providers WHERE tenant_id=? AND provider_id=?",
        tenantId,
        providerId,
      );
      if (!existing) throw new ProjectError(404, "Provider not found");
      if (Number(existing.is_current) === 1) {
        throw new ProjectError(
          409,
          "Cannot delete the active current provider; activate another provider first",
        );
      }
      await q(
        "DELETE FROM agent_providers WHERE tenant_id=? AND provider_id=?",
        tenantId,
        providerId,
      );
    }, true);
  }

  /**
   * Atomically activates `providerId` as the sole `isCurrent: true` provider
   * for its `(tenantId, appType)`.
   */
  async activateProvider(
    tenantId: string,
    providerId: string,
  ): Promise<AgentProviderProfile> {
    return this.runTx(async (q) => {
      const [target] = await q(
        "SELECT * FROM agent_providers WHERE tenant_id=? AND provider_id=?",
        tenantId,
        providerId,
      );
      if (!target) throw new ProjectError(404, "Provider not found");
      const appType = String(target.app_type);
      const now = Date.now();

      await q(
        "UPDATE agent_providers SET is_current=0, updated_at=? WHERE tenant_id=? AND app_type=? AND is_current=1",
        now,
        tenantId,
        appType,
      );
      const [activated] = await q(
        "UPDATE agent_providers SET is_current=1, enabled=1, updated_at=? WHERE tenant_id=? AND provider_id=? RETURNING *",
        now,
        tenantId,
        providerId,
      );
      return mapProviderRow(activated);
    }, true);
  }

  /**
   * Atomically orders `providerIds` into `inFailoverQueue: true` (`sortIndex: 0..N-1`)
   * and sets `inFailoverQueue: false` on all other providers of `(tenantId, appType)`.
   */
  async updateFailoverQueue(
    tenantId: string,
    input: UpdateFailoverQueueInput,
  ): Promise<AgentProviderProfile[]> {
    if (!isUpdateFailoverQueueInput(input)) {
      throw new ProjectError(400, "Invalid failover queue input");
    }
    const uniqueIds = [...new Set(input.providerIds.map((id) => id.trim()))];
    if (uniqueIds.length !== input.providerIds.length) {
      throw new ProjectError(
        400,
        "Duplicate providerIds in failover queue input",
      );
    }

    return this.runTx(async (q) => {
      const existingRows = await q(
        "SELECT * FROM agent_providers WHERE tenant_id=? AND app_type=?",
        tenantId,
        input.appType,
      );
      const byId = new Map(
        existingRows.map((r) => [String(r.provider_id), r] as const),
      );
      for (const id of uniqueIds) {
        if (!byId.has(id)) {
          throw new ProjectError(
            404,
            `Provider "${id}" not found for appType "${input.appType}"`,
          );
        }
      }

      const now = Date.now();
      await q(
        "UPDATE agent_providers SET in_failover_queue=0, updated_at=? WHERE tenant_id=? AND app_type=?",
        now,
        tenantId,
        input.appType,
      );
      for (let i = 0; i < uniqueIds.length; i++) {
        await q(
          "UPDATE agent_providers SET in_failover_queue=1, sort_index=?, updated_at=? WHERE tenant_id=? AND provider_id=?",
          i,
          now,
          tenantId,
          uniqueIds[i],
        );
      }

      const updatedRows = await q(
        "SELECT * FROM agent_providers WHERE tenant_id=? AND app_type=? ORDER BY in_failover_queue DESC, sort_index ASC, is_current DESC, created_at ASC",
        tenantId,
        input.appType,
      );
      return updatedRows.map(mapProviderRow);
    }, true);
  }

  // ============================================================================
  // Proxy & Circuit-Breaker Policy (`provider_proxy_configs`)
  // ============================================================================

  async getProxyConfig(
    tenantId: string,
    appType: ProviderAppType,
  ): Promise<ProviderProxyConfig> {
    if (!isProviderAppType(appType)) {
      throw new ProjectError(400, `Invalid provider appType "${appType}"`);
    }
    return this.runTx(async (q) => {
      const [row] = await q(
        "SELECT * FROM provider_proxy_configs WHERE tenant_id=? AND app_type=?",
        tenantId,
        appType,
      );
      if (!row) {
        return createDefaultProviderProxyConfig(appType);
      }
      try {
        const parsed = JSON.parse(String(row.config_json));
        const merged = createDefaultProviderProxyConfig(appType, parsed);
        return isProviderProxyConfig(merged)
          ? merged
          : createDefaultProviderProxyConfig(appType);
      } catch {
        return createDefaultProviderProxyConfig(appType);
      }
    });
  }

  async upsertProxyConfig(
    tenantId: string,
    appType: ProviderAppType,
    patch: Partial<Omit<ProviderProxyConfig, "appType">>,
  ): Promise<ProviderProxyConfig> {
    if (!isProviderAppType(appType)) {
      throw new ProjectError(400, `Invalid provider appType "${appType}"`);
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new ProjectError(400, "Invalid proxy config payload");
    }

    const current = await this.getProxyConfig(tenantId, appType);
    const merged: ProviderProxyConfig = {
      ...current,
      ...patch,
      appType,
    };

    if (
      !isProviderProxyConfig(merged) ||
      merged.listenPort < 0 ||
      merged.listenPort > 65535 ||
      merged.maxRetries < 0 ||
      merged.maxRetries > 10 ||
      merged.streamingFirstByteTimeoutSec <= 0 ||
      merged.streamingIdleTimeoutSec <= 0 ||
      merged.nonStreamingTimeoutSec <= 0 ||
      merged.circuitFailureThreshold < 1 ||
      merged.circuitSuccessThreshold < 1 ||
      merged.circuitTimeoutSec < 1 ||
      merged.circuitErrorRateThreshold < 0 ||
      merged.circuitErrorRateThreshold > 1 ||
      merged.circuitMinRequests < 1
    ) {
      throw new ProjectError(400, "Invalid provider proxy configuration values");
    }

    const now = Date.now();
    await this.runTx(async (q) => {
      await q(
        `INSERT INTO provider_proxy_configs(tenant_id, app_type, config_json, updated_at)
         VALUES(?,?,?,?)
         ON CONFLICT(tenant_id, app_type) DO UPDATE SET
           config_json=excluded.config_json,
           updated_at=excluded.updated_at`,
        tenantId,
        appType,
        JSON.stringify(merged),
        now,
      );
    }, true);

    return merged;
  }
}
