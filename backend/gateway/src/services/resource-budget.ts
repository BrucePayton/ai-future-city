import type { ResourceUsageSnapshot } from "@aifc/protocol";

export class ResourceBudgetService {
  private readonly limits = new Map<string, number | null>();
  private readonly usage = new Map<string, ResourceUsageSnapshot>();
  private readonly fallback = Number(process.env.AIFC_DAILY_TOKEN_BUDGET);
  preemptions = 0;
  getBudget(tenant: string) {
    if (this.limits.has(tenant)) return this.limits.get(tenant) ?? undefined;
    return Number.isFinite(this.fallback) && this.fallback > 0
      ? this.fallback
      : undefined;
  }
  setBudget(tenant: string, limit: number | null, delta = 0) {
    this.limits.set(tenant, limit);
    return this.record(tenant, delta);
  }
  record(tenantId: string, tokens = 0, ms = 0, preempted = false) {
    const dateKey = new Date().toISOString().slice(0, 10);
    const old = this.usage.get(tenantId);
    const value: ResourceUsageSnapshot =
      old?.dateKey === dateKey
        ? old
        : {
            tenantId,
            dateKey,
            tokensUsed: 0,
            executionMs: 0,
            preemptions: 0,
            circuitOpen: false,
          };
    if (Number.isFinite(tokens) && tokens > 0) value.tokensUsed += tokens;
    value.executionMs += Math.max(0, ms);
    if (preempted) {
      value.preemptions++;
      this.preemptions++;
    }
    value.dailyTokenBudget = this.getBudget(tenantId);
    value.circuitOpen =
      value.dailyTokenBudget !== undefined &&
      value.tokensUsed >= value.dailyTokenBudget;
    this.usage.set(tenantId, value);
    return { ...value };
  }
  snapshot(tenant: string) {
    return this.record(tenant);
  }
  get dailyTokens() {
    return [...this.usage.keys()].reduce(
      (sum, id) => sum + this.snapshot(id).tokensUsed,
      0,
    );
  }
}
