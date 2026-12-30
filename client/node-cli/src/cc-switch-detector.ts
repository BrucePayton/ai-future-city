import { existsSync, statSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_CC_SWITCH_PROXY_PORT,
  DEFAULT_CC_SWITCH_PROXY_URL,
  isProviderAppType,
  type CcSwitchActiveAppSummary,
  type LocalCcSwitchDiscovery,
  type ProviderAppType,
} from "@aifc/protocol";

export const DEFAULT_CC_SWITCH_PROBE_TIMEOUT_MS = 500 as const;
export const MAX_CC_SWITCH_PROBE_TIMEOUT_MS = 800 as const;

export interface DetectCcSwitchOptions {
  /**
   * Override path to `cc-switch.db`.
   * Defaults to `process.env.AIFC_CC_SWITCH_DB_PATH` or `~/.cc-switch/cc-switch.db`.
   */
  dbPath?: string;
  /**
   * Optional override for local CC-Switch proxy URL.
   * Defaults to `process.env.AIFC_CC_SWITCH_PROXY_URL`, `proxy_config` loopback host/port,
   * or `http://127.0.0.1:15721`.
   */
  proxyUrl?: string;
  /**
   * Short HTTP reachability timeout in milliseconds (strictly capped at <= 800ms).
   */
  probeTimeoutMs?: number;
}

function emptyDiscovery(): LocalCcSwitchDiscovery {
  return {
    detected: false,
    dbReadable: false,
    proxyReachable: false,
    activeByAppType: {},
  };
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1"
  );
}

export function resolveCcSwitchDbPath(overridePath?: string): string {
  const raw =
    overridePath?.trim() || process.env.AIFC_CC_SWITCH_DB_PATH?.trim();
  if (raw) {
    return resolve(raw.replace(/^~(?=\/|$)/, () => homedir()));
  }
  return join(homedir(), ".cc-switch", "cc-switch.db");
}

function normalizeAppType(raw: unknown): ProviderAppType | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "claude-code") {
    return "claude";
  }
  return isProviderAppType(normalized) ? normalized : undefined;
}

function isSqliteTruthy(value: unknown): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return Number(value) !== 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    return trimmed === "1" || trimmed === "true";
  }
  return false;
}

function normalizeLoopbackProxyUrl(
  addressRaw: unknown,
  portRaw: unknown,
): string | undefined {
  const port = Number(portRaw);
  const validPort =
    Number.isInteger(port) && port > 0 && port <= 65535
      ? port
      : DEFAULT_CC_SWITCH_PROXY_PORT;

  const rawHost =
    typeof addressRaw === "string" ? addressRaw.trim().toLowerCase() : "";
  const host =
    !rawHost ||
    rawHost === "0.0.0.0" ||
    rawHost === "::" ||
    rawHost === "[::]"
      ? "127.0.0.1"
      : rawHost.replace(/^\[|\]$/g, "");

  if (!isLoopbackHost(host)) {
    return undefined;
  }
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${validPort}`;
}

/**
 * Probes whether a local loopback HTTP proxy (such as CC-Switch `127.0.0.1:15721`)
 * is accepting HTTP connections within a strict short timeout (<= 800ms).
 */
export async function probeLocalProxyReachable(
  proxyUrl: string,
  timeoutMs: number = DEFAULT_CC_SWITCH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
    return false;
  }

  const boundedTimeout = Math.min(
    MAX_CC_SWITCH_PROBE_TIMEOUT_MS,
    Math.max(50, Math.floor(timeoutMs)),
  );

  return new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProbe(reachable);
    };

    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port || 80,
        path: parsed.pathname || "/",
        method: "GET",
        agent: false,
        headers: {
          Connection: "close",
          Accept: "application/json",
        },
      },
      (res) => {
        res.destroy();
        finish(typeof res.statusCode === "number" && res.statusCode >= 100);
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, boundedTimeout);

    req.on("error", () => {
      req.destroy();
      finish(false);
    });

    req.end();
  });
}

interface ProviderMetadataRow {
  app_type: unknown;
  name: unknown;
  is_current: unknown;
  in_failover_queue: unknown;
  cost_multiplier?: unknown;
}

interface ProxyConfigRow {
  app_type: unknown;
  proxy_enabled: unknown;
  listen_address: unknown;
  listen_port: unknown;
}

/**
 * Strictly read-only inspection of local `~/.cc-switch/cc-switch.db` non-sensitive metadata
 * and local CC-Switch proxy reachability.
 *
 * Security & Zero-Intrusion Guarantees:
 * - Opens SQLite exclusively with `{ readOnly: true }`, never writing or modifying `mtime`.
 * - Strictly queries ONLY whitelisted metadata columns on `providers` and `proxy_config`;
 *   never touches secret configuration columns.
 */
export async function detectLocalCcSwitch(
  options?: DetectCcSwitchOptions,
): Promise<LocalCcSwitchDiscovery> {
  const dbPath = resolveCcSwitchDbPath(options?.dbPath);
  if (!existsSync(dbPath)) {
    return emptyDiscovery();
  }
  const st = statSync(dbPath, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    return emptyDiscovery();
  }

  let providerRows: ProviderMetadataRow[] = [];
  let proxyRows: ProxyConfigRow[] = [];

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return emptyDiscovery();
  }

  try {
    const tables = new Set<string>();
    const masterRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('providers', 'proxy_config')",
      )
      .all();
    for (const row of masterRows) {
      if (typeof row.name === "string") {
        tables.add(row.name);
      }
    }

    if (tables.has("providers")) {
      try {
        providerRows = db
          .prepare(
            "SELECT app_type, name, is_current, in_failover_queue, cost_multiplier FROM providers",
          )
          .all() as unknown as ProviderMetadataRow[];
      } catch {
        providerRows = db
          .prepare(
            "SELECT app_type, name, is_current, in_failover_queue FROM providers",
          )
          .all() as unknown as ProviderMetadataRow[];
      }
    }

    if (tables.has("proxy_config")) {
      try {
        proxyRows = db
          .prepare(
            "SELECT app_type, proxy_enabled, listen_address, listen_port FROM proxy_config",
          )
          .all() as unknown as ProxyConfigRow[];
      } catch {
        proxyRows = [];
      }
    }
  } catch {
    return emptyDiscovery();
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors on read-only handle
    }
  }

  const grouped = new Map<ProviderAppType, ProviderMetadataRow[]>();
  for (const row of providerRows) {
    const appType = normalizeAppType(row.app_type);
    if (!appType) {
      continue;
    }
    const list = grouped.get(appType) ?? [];
    list.push(row);
    grouped.set(appType, list);
  }

  const activeByAppType: Partial<
    Record<ProviderAppType, CcSwitchActiveAppSummary>
  > = {};

  for (const [appType, rows] of grouped.entries()) {
    const failoverCount = rows.filter((r) =>
      isSqliteTruthy(r.in_failover_queue),
    ).length;
    const currentRow =
      rows.find((r) => isSqliteTruthy(r.is_current)) ??
      rows.find((r) => isSqliteTruthy(r.in_failover_queue)) ??
      rows[0];
    if (!currentRow || typeof currentRow.name !== "string") {
      continue;
    }
    const providerName = currentRow.name.trim();
    if (!providerName) {
      continue;
    }
    const rawMultiplier =
      currentRow.cost_multiplier !== undefined &&
      currentRow.cost_multiplier !== null
        ? Number(currentRow.cost_multiplier)
        : undefined;
    const costMultiplier =
      rawMultiplier !== undefined &&
      Number.isFinite(rawMultiplier) &&
      rawMultiplier > 0
        ? rawMultiplier
        : undefined;

    activeByAppType[appType] = {
      providerName,
      failoverCount,
      ...(costMultiplier !== undefined ? { costMultiplier } : {}),
    };
  }

  let configuredProxyUrl: string | undefined;
  const explicitOverride =
    options?.proxyUrl?.trim() || process.env.AIFC_CC_SWITCH_PROXY_URL?.trim();
  if (explicitOverride) {
    try {
      const parsed = new URL(explicitOverride);
      if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
        configuredProxyUrl = parsed.origin;
      }
    } catch {
      // Ignore malformed override
    }
  }

  if (!configuredProxyUrl && proxyRows.length > 0) {
    const enabledRow =
      proxyRows.find((r) => isSqliteTruthy(r.proxy_enabled)) ?? proxyRows[0];
    if (enabledRow) {
      configuredProxyUrl = normalizeLoopbackProxyUrl(
        enabledRow.listen_address,
        enabledRow.listen_port,
      );
    }
  }

  const candidateProxyUrl = configuredProxyUrl ?? DEFAULT_CC_SWITCH_PROXY_URL;
  const proxyReachable = await probeLocalProxyReachable(
    candidateProxyUrl,
    options?.probeTimeoutMs,
  );

  return {
    detected: true,
    dbReadable: true,
    proxyReachable,
    ...(proxyReachable || configuredProxyUrl
      ? { proxyUrl: candidateProxyUrl }
      : {}),
    activeByAppType,
  };
}
