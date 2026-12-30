import {
  DEFAULT_CC_SWITCH_PROXY_URL,
  mapDialectToProviderAppType,
  type AgentDialectId,
  type AgentProviderProfile,
  type DispatchProviderRoute,
  type DispatchProviderRouteUpstream,
  type NodeSummary,
  type ProviderAppType,
  type ProviderCircuitStatus,
  type ProviderHealthSnapshot,
} from "@aifc/protocol";
import {
  ProviderStore,
  validateProviderBaseUrl,
} from "../db/provider-store.js";

export interface ProviderRouterOptions {
  store: ProviderStore;
  fetchImpl?: typeof fetch;
  probeTimeoutMs?: number;
}

interface InternalCircuitMetrics {
  totalProbes: number;
  failedProbes: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  circuitStatus: ProviderCircuitStatus;
  openedAt?: number;
  lastLatencyMs?: number;
  lastError?: string;
  lastCheckedAt: number;
}

function redactPotentialSecrets(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
}

export class ProviderRouterService {
  readonly store: ProviderStore;
  private readonly fetchFn: typeof fetch;
  private readonly probeTimeoutMs: number;

  /** Keyed by `${tenantId}:${providerId}` */
  private readonly gatewayMetrics = new Map<string, InternalCircuitMetrics>();
  /** Latest telemetry snapshot reported per `nodeId` via `node.heartbeat`. */
  private readonly nodeSnapshots = new Map<string, ProviderHealthSnapshot[]>();
  /** Merged latest snapshot per `${tenantId}:${providerId}`. */
  private readonly mergedSnapshots = new Map<string, ProviderHealthSnapshot>();

  constructor(options: ProviderRouterOptions) {
    this.store = options.store;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.probeTimeoutMs = options.probeTimeoutMs ?? 8_000;
  }

  recordNodeProviderHealth(
    nodeId: string,
    tenantId: string,
    snapshots: ProviderHealthSnapshot[],
  ): void {
    const cloned = snapshots.map((s) => ({ ...s }));
    this.nodeSnapshots.set(nodeId, cloned);
    for (const snap of cloned) {
      const key = `${tenantId}:${snap.providerId}`;
      const existing = this.mergedSnapshots.get(key);
      if (!existing || snap.lastCheckedAt >= existing.lastCheckedAt) {
        this.mergedSnapshots.set(key, { ...snap });
      }
    }
  }

  clearNodeProviderHealth(nodeId: string): void {
    this.nodeSnapshots.delete(nodeId);
  }

  getNodeProviderHealth(nodeId: string): ProviderHealthSnapshot[] {
    return (this.nodeSnapshots.get(nodeId) ?? []).map((s) => ({ ...s }));
  }

  getProviderHealthSnapshot(
    tenantId: string,
    provider: Pick<AgentProviderProfile, "providerId" | "appType">,
  ): ProviderHealthSnapshot | undefined {
    const key = `${tenantId}:${provider.providerId}`;
    const snap = this.mergedSnapshots.get(key);
    return snap ? { ...snap } : undefined;
  }

  getHealthMapForTenant(
    tenantId: string,
    providers: readonly AgentProviderProfile[],
  ): Record<string, ProviderHealthSnapshot> {
    const out: Record<string, ProviderHealthSnapshot> = {};
    for (const p of providers) {
      const snap = this.getProviderHealthSnapshot(tenantId, p);
      if (snap) {
        out[p.providerId] = snap;
      }
    }
    return out;
  }

  /**
   * Actively probes an upstream provider's `baseUrl` to measure TTFB latency
   * and refresh its circuit-breaker state (`POST /api/providers/:providerId/health-check`).
   */
  async probeProviderHealth(
    tenantId: string,
    providerId: string,
  ): Promise<ProviderHealthSnapshot> {
    const provider = await this.store.getProvider(tenantId, providerId);
    const proxyConfig = await this.store.getProxyConfig(
      tenantId,
      provider.appType,
    );
    const safeBaseUrl = validateProviderBaseUrl(
      provider.baseUrl,
      provider.providerType,
    );

    const key = `${tenantId}:${provider.providerId}`;
    const now = Date.now();
    const metrics: InternalCircuitMetrics = this.gatewayMetrics.get(key) ?? {
      totalProbes: 0,
      failedProbes: 0,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      circuitStatus: "closed",
      lastCheckedAt: now,
    };

    // Cooldown transition open -> half_open
    if (
      metrics.circuitStatus === "open" &&
      metrics.openedAt &&
      now - metrics.openedAt >= proxyConfig.circuitTimeoutSec * 1000
    ) {
      metrics.circuitStatus = "half_open";
      metrics.consecutiveSuccesses = 0;
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const resolvedKey = provider.apiKeyEnvRef
      ? process.env[provider.apiKeyEnvRef]?.trim()
      : undefined;
    if (resolvedKey) {
      if (provider.appType === "claude") {
        headers["x-api-key"] = resolvedKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers.Authorization = `Bearer ${resolvedKey}`;
      }
    }

    const startedAt = Date.now();
    let probeFailed = false;
    let lastError: string | undefined;

    try {
      const resp = await this.fetchFn(safeBaseUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      });
      metrics.lastLatencyMs = Date.now() - startedAt;
      if (resp.status === 429 || resp.status >= 500) {
        probeFailed = true;
        lastError = `Upstream returned HTTP ${resp.status}`;
      }
    } catch (err) {
      metrics.lastLatencyMs = Date.now() - startedAt;
      probeFailed = true;
      lastError = redactPotentialSecrets(
        err instanceof Error ? err.message : String(err),
      );
    }

    metrics.totalProbes += 1;
    metrics.lastCheckedAt = Date.now();

    if (probeFailed) {
      metrics.failedProbes += 1;
      metrics.consecutiveFailures += 1;
      metrics.consecutiveSuccesses = 0;
      metrics.lastError = lastError;

      const errorRate = metrics.failedProbes / metrics.totalProbes;
      if (
        metrics.circuitStatus === "half_open" ||
        metrics.consecutiveFailures >= proxyConfig.circuitFailureThreshold ||
        (metrics.totalProbes >= proxyConfig.circuitMinRequests &&
          errorRate >= proxyConfig.circuitErrorRateThreshold)
      ) {
        metrics.circuitStatus = "open";
        metrics.openedAt = metrics.lastCheckedAt;
      }
    } else {
      metrics.consecutiveFailures = 0;
      metrics.consecutiveSuccesses += 1;
      metrics.lastError = undefined;
      if (metrics.circuitStatus === "half_open") {
        if (metrics.consecutiveSuccesses >= proxyConfig.circuitSuccessThreshold) {
          metrics.circuitStatus = "closed";
          metrics.openedAt = undefined;
        }
      } else {
        metrics.circuitStatus = "closed";
        metrics.openedAt = undefined;
      }
    }

    this.gatewayMetrics.set(key, metrics);
    const prevMerged = this.mergedSnapshots.get(key);
    const snapshot: ProviderHealthSnapshot = {
      providerId: provider.providerId,
      appType: provider.appType,
      circuitStatus: metrics.circuitStatus,
      consecutiveFailures: metrics.consecutiveFailures,
      errorRate: Number(
        (metrics.failedProbes / Math.max(1, metrics.totalProbes)).toFixed(4),
      ),
      ...(metrics.lastLatencyMs !== undefined
        ? { lastLatencyMs: metrics.lastLatencyMs }
        : {}),
      ...(prevMerged?.dailySpendUsd !== undefined
        ? { dailySpendUsd: prevMerged.dailySpendUsd }
        : {}),
      ...(prevMerged?.monthlySpendUsd !== undefined
        ? { monthlySpendUsd: prevMerged.monthlySpendUsd }
        : {}),
      budgetExceeded: prevMerged?.budgetExceeded ?? false,
      ...(metrics.lastError ? { lastError: metrics.lastError } : {}),
      lastCheckedAt: metrics.lastCheckedAt,
    };
    this.mergedSnapshots.set(key, snapshot);
    return { ...snapshot };
  }

  /**
   * Resolves the per-dispatch `DispatchProviderRoute` delivered to `aifc-node`
   * in `dispatch.execute.params.providerRoute`.
   *
   * Strictly omits plaintext API keys (`apiKeyEnvRef` only).
   */
  async resolveDispatchRoute(params: {
    tenantId: string;
    dialect: AgentDialectId;
    node?: NodeSummary;
    costBudgetUsd?: number;
    appTypeOverride?: ProviderAppType;
  }): Promise<DispatchProviderRoute | undefined> {
    const appType =
      params.appTypeOverride ?? mapDialectToProviderAppType(params.dialect);
    const allForApp = await this.store.listProviders(params.tenantId, {
      appType,
    });
    const enabled = allForApp.filter((p) => p.enabled);

    if (enabled.length > 0) {
      const proxyConfig = await this.store.getProxyConfig(
        params.tenantId,
        appType,
      );
      if (proxyConfig.proxyEnabled) {
        const current = enabled.find((p) => p.isCurrent);
        const queue = enabled
          .filter((p) => p.inFailoverQueue && p.providerId !== current?.providerId)
          .sort((a, b) => a.sortIndex - b.sortIndex);

        const rawOrdered = [
          ...(current ? [current] : []),
          ...(proxyConfig.autoFailoverEnabled ? queue : []),
        ];
        if (rawOrdered.length === 0 && enabled[0]) {
          rawOrdered.push(enabled[0]);
        }

        // Partition healthy vs degraded (`open`) while filtering out `budgetExceeded` when healthy backups exist
        const healthy: AgentProviderProfile[] = [];
        const openFallback: AgentProviderProfile[] = [];
        for (const p of rawOrdered) {
          const snap = this.getProviderHealthSnapshot(params.tenantId, p);
          if (snap?.budgetExceeded) {
            continue;
          }
          if (snap?.circuitStatus === "open") {
            openFallback.push(p);
          } else {
            healthy.push(p);
          }
        }
        const candidates =
          healthy.length > 0
            ? [...healthy, ...openFallback]
            : openFallback.length > 0
              ? openFallback
              : rawOrdered;

        const upstreams: DispatchProviderRouteUpstream[] = candidates.map((p) => ({
          providerId: p.providerId,
          name: p.name,
          baseUrl: p.baseUrl,
          ...(p.apiKeyEnvRef ? { apiKeyEnvRef: p.apiKeyEnvRef } : {}),
          ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
          ...(p.extraEnv ? { extraEnv: { ...p.extraEnv } } : {}),
          costMultiplier: p.costMultiplier,
          ...(p.limitDailyUsd !== undefined
            ? { limitDailyUsd: p.limitDailyUsd }
            : {}),
          ...(p.limitMonthlyUsd !== undefined
            ? { limitMonthlyUsd: p.limitMonthlyUsd }
            : {}),
        }));

        return {
          mode: "gateway_profile",
          appType,
          preferredProviderId: candidates[0]?.providerId,
          failoverProviderIds: candidates.map((p) => p.providerId),
          ...(params.costBudgetUsd !== undefined
            ? { costBudgetUsd: params.costBudgetUsd }
            : {}),
          upstreams,
          proxyConfig,
        };
      }
    }

    // Fallback to local CC-Switch proxy if the target node discovered a reachable CC-Switch daemon
    const ccSwitch = params.node?.capabilities?.ccSwitch;
    if (ccSwitch?.detected && ccSwitch.proxyReachable) {
      return {
        mode: "cc_switch_proxy",
        appType,
        proxyBaseUrl: ccSwitch.proxyUrl || DEFAULT_CC_SWITCH_PROXY_URL,
        ...(params.costBudgetUsd !== undefined
          ? { costBudgetUsd: params.costBudgetUsd }
          : {}),
      };
    }

    return undefined;
  }
}
