/**
 * Dual-mode (SQLite + PostgreSQL) isomorphic persistence & real-time aggregation engine
 * for AIFutureCity Observability Metrics & Structured Audit Ledger (`telemetry_samples`, `audit_events`).
 *
 * 100% derived from real persisted & active platform entities:
 * - `execution_nodes` + `telemetry_samples`
 * - `orchestration_runs`, `orchestration_tasks`, `orchestration_dispatches`, `orchestration_needs_you`
 * - `mcp_assets`, `skill_assets`
 * - `experience_entries`
 * - `audit_events`
 * - `assistants_devices` / `DeviceManager` + `workspace_sessions` / `ISessionStore`
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isAuditEventCategory,
  isMetricsTimeRange,
  type AuditEventCategory,
  type AuditEventRecord,
  type AuditEventSeverity,
  type CreateAuditEventInput,
  type DialectRadarPoint,
  type DomainBreakdownItem,
  type EvolutionInsightCard,
  type ExperienceEntry,
  type ListAuditEventsFilter,
  type MetricsTimeRange,
  type MetricsTimeseriesPoint,
  type NodeAvailability,
  type NodeIdleTelemetry,
  type NodeStatus,
  type NodeSummary,
  type PlatformInsightsPayload,
  type PlatformMetricsOverview,
} from "@aifc/protocol";
import type { Pool } from "pg";

import type {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import type { DeviceManager } from "../devices/device-manager.js";
import { getAssistantsList } from "../methods/assistants.js";
import type { OpenClawGatewayService } from "../openclaw/service.js";
import { isSameTenant } from "../server/auth-middleware.js";
import type { NodeBridgeRegistry } from "../server/node-bridge-ws.js";
import type { ISessionStore } from "../sessions/session-store.js";
import type { IAssetsStore } from "./assets-store.js";
import { DEFAULT_TENANT_ID } from "./client.js";
import type { IExperienceStore } from "./experience-store.js";
import type {
  IOrchestrationStore,
  OrchestrationPersistedState,
} from "./orchestration-store.js";

export interface TelemetrySampleRecord {
  id: string;
  tenantId: string;
  nodeId: string;
  status: NodeStatus;
  availability: NodeAvailability;
  activeSlots: number;
  maxSlots: number;
  hidIdleSec: number;
  cpuLoad1m: number;
  memoryFreePct: number;
  userActive: boolean;
  inAllowedWindow: boolean;
  preemptCount: number;
  sampledAt: number;
}

export interface CreateTelemetrySampleInput {
  id?: string;
  tenantId?: string;
  nodeId: string;
  status: NodeStatus;
  availability?: NodeAvailability;
  activeSlots: number;
  maxSlots: number;
  telemetry?: NodeIdleTelemetry;
  sampledAt?: number;
}

export interface MetricsAggregationProviders {
  orchestrationStore?: IOrchestrationStore;
  assetsStore?: IAssetsStore;
  experienceStore?: IExperienceStore;
  nodeBridge?: NodeBridgeRegistry;
  devices?: DeviceManager;
  openClaw?: OpenClawGatewayService;
  hiddenIds?: HiddenAssistantIds;
  delistedIds?: DelistedAssistantIds;
  sessions?: ISessionStore;
  recommendationServiceUrl?: string;
  remoteTimeoutMs?: number;
}

export interface IMetricsStore {
  init(): Promise<void>;
  attachProviders(providers: Partial<MetricsAggregationProviders>): void;
  recordTelemetrySample(
    input: CreateTelemetrySampleInput,
  ): Promise<TelemetrySampleRecord>;
  recordAuditEvent(input: CreateAuditEventInput): Promise<AuditEventRecord>;
  listTelemetrySamples(
    tenantId?: string,
    sinceMs?: number,
  ): Promise<TelemetrySampleRecord[]>;
  listAuditLogs(
    tenantId?: string,
    filter?: ListAuditEventsFilter,
  ): Promise<{ items: AuditEventRecord[]; total: number }>;
  getOverview(
    tenantId?: string,
    range?: MetricsTimeRange,
  ): Promise<PlatformMetricsOverview>;
  getTimeseries(
    tenantId?: string,
    range?: MetricsTimeRange,
  ): Promise<MetricsTimeseriesPoint[]>;
  getInsights(
    tenantId?: string,
    assistantId?: string,
  ): Promise<PlatformInsightsPayload>;
  close(): void | Promise<void>;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function rangeDurationMs(range: MetricsTimeRange): number {
  switch (range) {
    case "24h":
      return 24 * HOUR_MS;
    case "30d":
      return 30 * DAY_MS;
    case "7d":
    default:
      return 7 * DAY_MS;
  }
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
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

function toBoolean(val: unknown, fallback = false): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "bigint") return val !== 0n;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "1" || lower === "true" || lower === "t") return true;
    if (lower === "0" || lower === "false" || lower === "f") return false;
  }
  return fallback;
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

function buildTelemetryRecord(
  input: CreateTelemetrySampleInput,
): TelemetrySampleRecord {
  const availability: NodeAvailability =
    input.status === "offline"
      ? "offline"
      : (input.availability ?? "idle_ready");
  return {
    id:
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `tsmp_${randomUUID().slice(0, 12)}`,
    tenantId:
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID,
    nodeId: input.nodeId.trim(),
    status: input.status,
    availability,
    activeSlots: Math.max(0, Math.trunc(input.activeSlots || 0)),
    maxSlots: Math.max(1, Math.trunc(input.maxSlots || 1)),
    hidIdleSec: input.telemetry?.hidIdleSec ?? 0,
    cpuLoad1m: input.telemetry?.cpuLoad1m ?? 0,
    memoryFreePct: input.telemetry?.memoryFreePct ?? 50,
    userActive: Boolean(input.telemetry?.userActive),
    inAllowedWindow: input.telemetry?.inAllowedWindow ?? true,
    preemptCount: Math.max(0, Math.trunc(input.telemetry?.preemptCount ?? 0)),
    sampledAt: input.sampledAt ?? Date.now(),
  };
}

function buildAuditRecord(input: CreateAuditEventInput): AuditEventRecord {
  const category: AuditEventCategory = isAuditEventCategory(input.category)
    ? input.category
    : "dispatch";
  const severity: AuditEventSeverity =
    input.severity === "warn" || input.severity === "error"
      ? input.severity
      : "info";
  return {
    id:
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `aud_${randomUUID().slice(0, 12)}`,
    tenantId:
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID,
    category,
    action: input.action.trim(),
    severity,
    ...(input.actorId ? { actorId: input.actorId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    summary: input.summary,
    ...(input.metadata ? { metadata: input.metadata } : {}),
    createdAt: input.createdAt ?? Date.now(),
  };
}

function mapTelemetryRow(row: Record<string, unknown>): TelemetrySampleRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    nodeId: String(row.node_id || ""),
    status: String(row.status || "offline") as NodeStatus,
    availability: String(row.availability || "offline") as NodeAvailability,
    activeSlots: Math.max(0, Math.trunc(toNumber(row.active_slots, 0))),
    maxSlots: Math.max(1, Math.trunc(toNumber(row.max_slots, 1))),
    hidIdleSec: toNumber(row.hid_idle_sec, 0),
    cpuLoad1m: toNumber(row.cpu_load_1m, 0),
    memoryFreePct: toNumber(row.memory_free_pct, 50),
    userActive: toBoolean(row.user_active, false),
    inAllowedWindow: toBoolean(row.in_allowed_window, true),
    preemptCount: Math.max(0, Math.trunc(toNumber(row.preempt_count, 0))),
    sampledAt: toNumber(row.sampled_at),
  };
}

function mapAuditRow(row: Record<string, unknown>): AuditEventRecord {
  const metadata = parseJsonValue<Record<string, unknown> | null>(
    row.metadata_json,
    null,
  );
  const rawCategory = String(row.category || "dispatch");
  const rawSeverity = String(row.severity || "info");
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    category: (isAuditEventCategory(rawCategory)
      ? rawCategory
      : "dispatch") as AuditEventCategory,
    action: String(row.action || ""),
    severity: (rawSeverity === "warn" || rawSeverity === "error"
      ? rawSeverity
      : "info") as AuditEventSeverity,
    ...(row.actor_id ? { actorId: String(row.actor_id) } : {}),
    ...(row.run_id ? { runId: String(row.run_id) } : {}),
    ...(row.task_id ? { taskId: String(row.task_id) } : {}),
    ...(row.dispatch_id ? { dispatchId: String(row.dispatch_id) } : {}),
    ...(row.node_id ? { nodeId: String(row.node_id) } : {}),
    summary: String(row.summary || ""),
    ...(metadata ? { metadata } : {}),
    createdAt: toNumber(row.created_at),
  };
}

function inferTaskDomain(title: string, target: string): string {
  const hay = `${title} ${target}`.toLowerCase();
  if (
    hay.includes("protocol") ||
    hay.includes("contract") ||
    hay.includes("schema") ||
    hay.includes("契约")
  ) {
    return "protocol";
  }
  if (
    hay.includes("python") ||
    hay.includes("knowledge") ||
    hay.includes("recommendation") ||
    hay.includes("fastapi")
  ) {
    return "python-ai";
  }
  if (
    hay.includes("dashboard") ||
    hay.includes("workspace") ||
    hay.includes("frontend") ||
    hay.includes("react") ||
    hay.includes(".tsx") ||
    hay.includes("前端")
  ) {
    return "frontend";
  }
  if (
    hay.includes("node-bridge") ||
    hay.includes("sandbox") ||
    hay.includes("worktree") ||
    hay.includes("seatbelt")
  ) {
    return "node-runtime";
  }
  if (
    hay.includes("gateway") ||
    hay.includes("http") ||
    hay.includes("orchestrat") ||
    hay.includes("metrics") ||
    hay.includes("网关") ||
    hay.includes("路由")
  ) {
    return "gateway";
  }
  return "general";
}

function buildBuiltinInsights(params: {
  nodes: NodeSummary[];
  orch: OrchestrationPersistedState;
  experiences: ExperienceEntry[];
  totalAssetMounts: number;
  tenantId: string;
}): Omit<PlatformInsightsPayload, "generatedAt" | "topExperiences"> {
  const tenantRunIds = new Set(
    params.orch.runs
      .filter((r) => isSameTenant(r.tenantId ?? DEFAULT_TENANT_ID, params.tenantId))
      .map((r) => r.runId),
  );
  const tasks = params.orch.tasks.filter((t) => tenantRunIds.has(t.runId));
  const dispatches = params.orch.dispatches.filter((d) =>
    tenantRunIds.has(d.runId),
  );
  const conflictTaskIds = new Set(
    params.orch.needsYou
      .filter(
        (ny) => tenantRunIds.has(ny.runId) && ny.reason === "merge_conflict",
      )
      .map((ny) => ny.taskId),
  );

  // 1. Dialect Radar
  const dialectMap = new Map<
    string,
    {
      dispatches: number;
      expDispatches: number;
      tasksTotal: number;
      firstPassSettled: number;
      reworkTasks: number;
      reworkRecovered: number;
      mergeClean: number;
    }
  >();

  const ensureDialect = (d: string) => {
    let entry = dialectMap.get(d);
    if (!entry) {
      entry = {
        dispatches: 0,
        expDispatches: 0,
        tasksTotal: 0,
        firstPassSettled: 0,
        reworkTasks: 0,
        reworkRecovered: 0,
        mergeClean: 0,
      };
      dialectMap.set(d, entry);
    }
    return entry;
  };

  for (const disp of dispatches) {
    const bucket = ensureDialect(disp.agentDialect || "openclaw");
    bucket.dispatches += 1;
    if ((disp.injectedExperienceIds?.length ?? 0) > 0) {
      bucket.expDispatches += 1;
    }
  }

  for (const task of tasks) {
    const bucket = ensureDialect(task.preferredDialect || "openclaw");
    if (
      task.status === "settled" ||
      task.status === "failed" ||
      task.status === "needs_you" ||
      task.status === "dispatched"
    ) {
      bucket.tasksTotal += 1;
      const rw = task.reworkCount ?? 0;
      if (task.status === "settled" && rw === 0) {
        bucket.firstPassSettled += 1;
      }
      if (rw > 0) {
        bucket.reworkTasks += 1;
        if (task.status === "settled") {
          bucket.reworkRecovered += 1;
        }
      }
      if (
        task.status === "settled" &&
        !conflictTaskIds.has(task.taskId) &&
        task.receipt?.merged !== false
      ) {
        bucket.mergeClean += 1;
      }
    }
  }

  const dialectRadar: DialectRadarPoint[] = [...dialectMap.entries()]
    .sort(
      (a, b) =>
        b[1].dispatches - a[1].dispatches || b[1].tasksTotal - a[1].tasksTotal,
    )
    .map(([dialect, st]) => {
      const dispatchesCount = Math.max(st.dispatches, st.tasksTotal);
      const firstPassQaRatePct =
        st.tasksTotal > 0
          ? round1((st.firstPassSettled / st.tasksTotal) * 100)
          : 0;
      const reworkRecoveryRatePct =
        st.reworkTasks > 0
          ? round1((st.reworkRecovered / st.reworkTasks) * 100)
          : st.firstPassSettled > 0
            ? 100
            : 0;
      const settledTotal = st.firstPassSettled + st.reworkRecovered;
      const zeroConflictMergeRatePct =
        settledTotal > 0 ? round1((st.mergeClean / settledTotal) * 100) : 0;
      const experienceReuseRatePct =
        st.dispatches > 0
          ? round1((st.expDispatches / st.dispatches) * 100)
          : 0;
      const overallScore = round1(
        Math.min(
          100,
          0.35 * firstPassQaRatePct +
            0.25 * reworkRecoveryRatePct +
            0.25 * zeroConflictMergeRatePct +
            0.15 * experienceReuseRatePct,
        ),
      );
      return {
        dialect,
        dispatchesCount,
        firstPassQaRatePct,
        reworkRecoveryRatePct,
        zeroConflictMergeRatePct,
        experienceReuseRatePct,
        overallScore,
      };
    });

  // 2. Domain Breakdown
  const domainMap = new Map<
    string,
    { tasks: number; settled: number; reworked: number; expHits: number }
  >();
  for (const task of tasks) {
    const dom = inferTaskDomain(task.title, task.spec.target);
    const cur = domainMap.get(dom) ?? {
      tasks: 0,
      settled: 0,
      reworked: 0,
      expHits: 0,
    };
    cur.tasks += 1;
    if (task.status === "settled") cur.settled += 1;
    if ((task.reworkCount ?? 0) > 0) cur.reworked += 1;
    cur.expHits += task.injectedExperienceIds?.length ?? 0;
    domainMap.set(dom, cur);
  }

  const totalTasks = Math.max(1, tasks.length);
  const domainBreakdown: DomainBreakdownItem[] = [...domainMap.entries()]
    .sort((a, b) => b[1].tasks - a[1].tasks)
    .map(([domain, st]) => ({
      domain,
      tasksCount: st.tasks,
      settledCount: st.settled,
      reworkRatePct: round1((st.reworked / Math.max(1, st.tasks)) * 100),
      experienceHits: st.expHits,
      sharePct: round1((st.tasks / totalTasks) * 100),
    }));

  // 3. Evolution Insight Cards
  const evolutionCards: EvolutionInsightCard[] = [];
  const reworkExps = params.experiences.filter((e) => e.reworkRecovered);
  const totalExpHits = params.experiences.reduce(
    (sum, e) => sum + e.hitCount,
    0,
  );
  const reworkedTasks = tasks.filter((t) => (t.reworkCount ?? 0) > 0);

  if (reworkExps.length > 0 || reworkedTasks.length > 0) {
    const topDomain = domainBreakdown[0]?.domain ?? "gateway";
    evolutionCards.push({
      id: "insight_exp_rework_flywheel",
      category: "experience",
      impact: "high",
      targetName: topDomain,
      title: `沉淀 ${reworkExps.length} 条返修收敛防坑经验，建议导入训练场强化演练`,
      description: `检测到 ${reworkedTasks.length} 个任务经历 Auto-QA 返修，经验库累计前置复用命中 ${totalExpHits} 次，可在训练场一键加载实战案例演练以提升一次通过率。`,
      metricLabel: `经验命中 ${totalExpHits} 次`,
      actionPath: "/training",
    });
  }

  const onlineNodes = params.nodes.filter((n) => n.status !== "offline");
  const idleReadyNodes = onlineNodes.filter(
    (n) => n.availability === "idle_ready",
  );
  const preemptTotal = params.nodes.reduce(
    (sum, n) => sum + (n.telemetry?.preemptCount ?? 0),
    0,
  );
  if (onlineNodes.length > 0) {
    const idleSlots = idleReadyNodes.reduce(
      (sum, n) => sum + Math.max(0, n.maxSlots - n.activeSlots),
      0,
    );
    evolutionCards.push({
      id: "insight_schedule_idle_capacity",
      category: "schedule",
      impact: idleSlots >= 2 ? "high" : "medium",
      targetName: `${idleReadyNodes.length}/${onlineNodes.length} idle_ready`,
      title: `当前 ${idleReadyNodes.length} 台终端处于闲时就绪态（${idleSlots} 空闲槽位）`,
      description: `开启 autoSchedule 可将回归验证与重构任务自动编排至闲时窗口执行；累计零打扰让出抢占 ${preemptTotal} 次。`,
      metricLabel: `闲时槽位 ${idleSlots} 个`,
      actionPath: "/cluster",
    });
  }

  if (params.totalAssetMounts > 0) {
    evolutionCards.push({
      id: "insight_skill_zero_residue_mounts",
      category: "skill",
      impact: "medium",
      targetName: "MCP & Skills",
      title: `企业资产按单零残留挂载已执行 ${params.totalAssetMounts} 次`,
      description:
        "可将高频通过质量门禁的工程规范封装为租户级 Skill 资产，供多终端节点按单动态挂载。",
      metricLabel: `累计挂载 ${params.totalAssetMounts} 次`,
      actionPath: "/ecosystem",
    });
  } else if (dispatches.length > 0) {
    evolutionCards.push({
      id: "insight_tool_mount_adoption",
      category: "tool",
      impact: "medium",
      targetName: "Asset Registry",
      title: "当前编排派单尚未挂载企业级 MCP / Skill 资产",
      description:
        "在编排批次或拆单阶段关联标准 MCP 工具与领域 Skill，可显著降低契约偏差与返修率。",
      metricLabel: "挂载覆盖率 0%",
      actionPath: "/ecosystem",
    });
  }

  if (evolutionCards.length === 0) {
    evolutionCards.push({
      id: "insight_bootstrap_pipeline",
      category: "experience",
      impact: "low",
      targetName: "Workspace",
      title: "启动编排任务以激活实战经验复利飞轮",
      description:
        "任务通过质量门禁结项后，系统将自动蒸馏防坑经验并在后续同类派单中自动前置挂载。",
      metricLabel: "待激活",
      actionPath: "/workspace",
    });
  }

  return {
    source: "gateway-builtin",
    evolutionCards,
    dialectRadar,
    domainBreakdown,
  };
}

abstract class BaseMetricsStore implements IMetricsStore {
  protected providers: MetricsAggregationProviders;

  constructor(providers?: MetricsAggregationProviders) {
    this.providers = {
      ...providers,
      recommendationServiceUrl:
        providers?.recommendationServiceUrl ??
        (process.env.AIFC_RECOMMENDATION_SERVICE_URL?.trim() || undefined),
      remoteTimeoutMs: providers?.remoteTimeoutMs ?? 1500,
    };
  }

  attachProviders(providers: Partial<MetricsAggregationProviders>): void {
    this.providers = {
      ...this.providers,
      ...providers,
      recommendationServiceUrl:
        providers.recommendationServiceUrl ??
        this.providers.recommendationServiceUrl,
    };
  }

  abstract init(): Promise<void>;
  abstract recordTelemetrySample(
    input: CreateTelemetrySampleInput,
  ): Promise<TelemetrySampleRecord>;
  abstract recordAuditEvent(
    input: CreateAuditEventInput,
  ): Promise<AuditEventRecord>;
  abstract listTelemetrySamples(
    tenantId?: string,
    sinceMs?: number,
  ): Promise<TelemetrySampleRecord[]>;
  abstract listAuditLogs(
    tenantId?: string,
    filter?: ListAuditEventsFilter,
  ): Promise<{ items: AuditEventRecord[]; total: number }>;
  abstract close(): void | Promise<void>;

  protected async collectDomainSnapshot(tenantId: string): Promise<{
    nodes: NodeSummary[];
    orch: OrchestrationPersistedState;
    activeMcpAssets: number;
    activeSkillAssets: number;
    experiences: ExperienceEntry[];
    totalAssistants: number;
    onlineAssistants: number;
    activeSessions: number;
  }> {
    const nodes = this.providers.nodeBridge
      ? await this.providers.nodeBridge.listMergedNodes({ tenantId })
      : this.providers.orchestrationStore
        ? await this.providers.orchestrationStore.listNodes({ tenantId })
        : [];

    const orch: OrchestrationPersistedState = this.providers.orchestrationStore
      ? await this.providers.orchestrationStore.loadAll()
      : { runs: [], tasks: [], dispatches: [], mail: [], needsYou: [] };

    let activeMcpAssets = 0;
    let activeSkillAssets = 0;
    if (this.providers.assetsStore) {
      const [mcpRes, skillRes] = await Promise.all([
        this.providers.assetsStore.listMcpAssets({
          requesterTenantId: tenantId,
          status: "active",
        }),
        this.providers.assetsStore.listSkillAssets({
          requesterTenantId: tenantId,
          status: "active",
        }),
      ]);
      activeMcpAssets = mcpRes.total;
      activeSkillAssets = skillRes.total;
    }

    let experiences: ExperienceEntry[] = [];
    if (this.providers.experienceStore) {
      const expRes = await this.providers.experienceStore.listExperiences({
        requesterTenantId: tenantId,
        status: "active",
        limit: 1000,
      });
      experiences = expRes.items;
    }

    let totalAssistants = 0;
    let onlineAssistants = 0;
    if (
      this.providers.devices &&
      this.providers.openClaw &&
      this.providers.hiddenIds &&
      this.providers.delistedIds
    ) {
      const { assistants } = await getAssistantsList({
        devices: this.providers.devices,
        openClaw: this.providers.openClaw,
        hiddenIds: this.providers.hiddenIds,
        delistedIds: this.providers.delistedIds,
      });
      totalAssistants = assistants.length;
      onlineAssistants = assistants.filter((a) => a.status === "online").length;
    } else if (this.providers.devices) {
      const devs = this.providers.devices.list();
      totalAssistants = devs.length;
      onlineAssistants = devs.filter((d) => d.status === "online").length;
    }

    let activeSessions = 0;
    if (this.providers.sessions) {
      const sess = await this.providers.sessions.list();
      activeSessions = sess.filter((s) => s.status === "active").length;
    }

    return {
      nodes,
      orch,
      activeMcpAssets,
      activeSkillAssets,
      experiences,
      totalAssistants,
      onlineAssistants,
      activeSessions,
    };
  }

  async getOverview(
    tenantId = DEFAULT_TENANT_ID,
    range: MetricsTimeRange = "7d",
  ): Promise<PlatformMetricsOverview> {
    const safeRange: MetricsTimeRange = isMetricsTimeRange(range)
      ? range
      : "7d";
    const now = Date.now();
    const sinceMs = now - rangeDurationMs(safeRange);

    const [snapshot, samples, auditRes] = await Promise.all([
      this.collectDomainSnapshot(tenantId),
      this.listTelemetrySamples(tenantId, sinceMs),
      this.listAuditLogs(tenantId, { limit: 2000, offset: 0 }),
    ]);

    const { nodes, orch, experiences } = snapshot;
    const recentAudits = auditRes.items.filter((a) => a.createdAt >= sinceMs);

    // 1. Node Utilization & Idle Window Metrics
    const totalNodes = nodes.length;
    const onlineNodes = nodes.filter((n) => n.status !== "offline").length;
    const idleReadyNodes = nodes.filter(
      (n) => n.status !== "offline" && n.availability === "idle_ready",
    ).length;
    const busyNodes = nodes.filter(
      (n) => n.status === "busy" || (n.status !== "offline" && n.activeSlots > 0),
    ).length;

    const onlineSamples = samples.filter((s) => s.status !== "offline");
    let effectiveUtilizationPct = 0;
    let idleWindowSharePct = 0;

    if (onlineSamples.length > 0) {
      const utilSum = onlineSamples.reduce(
        (acc, s) =>
          acc +
          (Math.min(s.activeSlots, s.maxSlots) / Math.max(1, s.maxSlots)) * 100,
        0,
      );
      effectiveUtilizationPct = round1(utilSum / onlineSamples.length);

      const idleWindowCount = onlineSamples.filter(
        (s) =>
          (s.inAllowedWindow && !s.userActive) ||
          s.availability === "idle_ready",
      ).length;
      idleWindowSharePct = round1(
        (idleWindowCount / onlineSamples.length) * 100,
      );
    } else if (onlineNodes > 0) {
      const activeNodes = nodes.filter((n) => n.status !== "offline");
      const slotCap = activeNodes.reduce((s, n) => s + Math.max(1, n.maxSlots), 0);
      const slotUsed = activeNodes.reduce((s, n) => s + n.activeSlots, 0);
      effectiveUtilizationPct = slotCap > 0 ? round1((slotUsed / slotCap) * 100) : 0;
      idleWindowSharePct = round1((idleReadyNodes / onlineNodes) * 100);
    }

    const auditPreemptions = recentAudits.filter(
      (a) => a.action === "node.preempted",
    ).length;
    const nodePreemptions = nodes.reduce(
      (sum, n) => sum + (n.telemetry?.preemptCount ?? 0),
      0,
    );
    const maxSamplePreemptByNode = new Map<string, number>();
    for (const s of samples) {
      const prev = maxSamplePreemptByNode.get(s.nodeId) ?? 0;
      if (s.preemptCount > prev) {
        maxSamplePreemptByNode.set(s.nodeId, s.preemptCount);
      }
    }
    const samplePreemptions = [...maxSamplePreemptByNode.values()].reduce(
      (a, b) => a + b,
      0,
    );

    // 2. Delivery Quality & Velocity Metrics
    const tenantRuns = orch.runs.filter(
      (r) =>
        isSameTenant(r.tenantId ?? DEFAULT_TENANT_ID, tenantId) &&
        r.updatedAt >= sinceMs,
    );
    const tenantRunIds = new Set(tenantRuns.map((r) => r.runId));
    const tenantTasks = orch.tasks.filter(
      (t) => tenantRunIds.has(t.runId) && t.updatedAt >= sinceMs,
    );
    const tenantDispatches = orch.dispatches.filter(
      (d) => tenantRunIds.has(d.runId) && d.updatedAt >= sinceMs,
    );

    const dispatchPreemptions = tenantDispatches.filter(
      (d) => (d.status as string) === "preempted",
    ).length;
    const totalPreemptions = Math.max(
      auditPreemptions,
      nodePreemptions,
      samplePreemptions,
      dispatchPreemptions,
    );

    const settledTasksList = tenantTasks.filter((t) => t.status === "settled");
    const failedTasksList = tenantTasks.filter((t) => t.status === "failed");

    // Earliest dispatch startedAt per task for delivery duration calculation
    const earliestStartByTask = new Map<string, number>();
    for (const d of tenantDispatches) {
      const cur = earliestStartByTask.get(d.taskId);
      if (cur === undefined || d.startedAt < cur) {
        earliestStartByTask.set(d.taskId, d.startedAt);
      }
    }

    let durationTotalMs = 0;
    let durationCount = 0;
    for (const task of settledTasksList) {
      const startTs = earliestStartByTask.get(task.taskId) ?? task.createdAt;
      const endTs = task.receipt?.verifiedAt ?? task.updatedAt;
      if (endTs >= startTs) {
        durationTotalMs += endTs - startTs;
        durationCount += 1;
      }
    }
    const avgDeliveryDurationMs =
      durationCount > 0 ? Math.round(durationTotalMs / durationCount) : 0;

    const gateFailedTaskIds = new Set(
      orch.needsYou
        .filter(
          (ny) =>
            tenantRunIds.has(ny.runId) &&
            (ny.reason === "gate_failed" || ny.reason === "rework_exhausted"),
        )
        .map((ny) => ny.taskId),
    );
    const qaEvaluatedTasks = tenantTasks.filter(
      (t) =>
        t.status === "settled" ||
        t.status === "failed" ||
        (t.reworkCount ?? 0) > 0 ||
        gateFailedTaskIds.has(t.taskId),
    );
    const firstPassSettled = settledTasksList.filter(
      (t) => (t.reworkCount ?? 0) === 0,
    ).length;
    const firstPassQaRatePct =
      qaEvaluatedTasks.length > 0
        ? round1((firstPassSettled / qaEvaluatedTasks.length) * 100)
        : 0;

    const reworkedTasks = tenantTasks.filter((t) => (t.reworkCount ?? 0) > 0);
    const reworkedSettled = reworkedTasks.filter(
      (t) => t.status === "settled",
    ).length;
    const reworkRecoveryRatePct =
      reworkedTasks.length > 0
        ? round1((reworkedSettled / reworkedTasks.length) * 100)
        : settledTasksList.length > 0
          ? 100
          : 0;

    const mergeConflictTaskIds = new Set(
      orch.needsYou
        .filter(
          (ny) =>
            tenantRunIds.has(ny.runId) && ny.reason === "merge_conflict",
        )
        .map((ny) => ny.taskId),
    );
    for (const t of tenantTasks) {
      if (t.receipt?.merged === false) {
        mergeConflictTaskIds.add(t.taskId);
      }
    }
    const mergeEvaluatedIds = new Set<string>([
      ...settledTasksList.map((t) => t.taskId),
      ...mergeConflictTaskIds,
    ]);
    const zeroConflictMergeRatePct =
      mergeEvaluatedIds.size > 0
        ? round1(
            ((mergeEvaluatedIds.size - mergeConflictTaskIds.size) /
              mergeEvaluatedIds.size) *
              100,
          )
        : 0;

    // 3. Asset & Experience Reuse Metrics
    const dispatchAssetMountCount = tenantDispatches.reduce(
      (sum, d) =>
        sum +
        (d.mountedAssetIds?.mcpIds?.length ?? 0) +
        (d.mountedAssetIds?.skillIds?.length ?? 0),
      0,
    );
    const auditAssetMountCount = recentAudits
      .filter((a) => a.action === "asset.mounted")
      .reduce((sum, a) => {
        const countMeta = a.metadata?.mountedCount;
        return sum + (typeof countMeta === "number" ? countMeta : 1);
      }, 0);
    const totalAssetMounts = Math.max(
      dispatchAssetMountCount,
      auditAssetMountCount,
    );

    const totalExperiences = experiences.length;
    const reworkRecoveredExperiences = experiences.filter(
      (e) => e.reworkRecovered,
    ).length;
    const totalExperienceHits = experiences.reduce(
      (sum, e) => sum + e.hitCount,
      0,
    );

    return {
      range: safeRange,
      generatedAt: now,
      nodes: {
        totalNodes,
        onlineNodes,
        idleReadyNodes,
        busyNodes,
        effectiveUtilizationPct,
        idleWindowSharePct,
        totalPreemptions,
      },
      delivery: {
        totalRuns: tenantRuns.length,
        settledTasks: settledTasksList.length,
        failedTasks: failedTasksList.length,
        totalDispatches: tenantDispatches.length,
        avgDeliveryDurationMs,
        firstPassQaRatePct,
        reworkRecoveryRatePct,
        zeroConflictMergeRatePct,
      },
      reuse: {
        activeMcpAssets: snapshot.activeMcpAssets,
        activeSkillAssets: snapshot.activeSkillAssets,
        totalAssetMounts,
        totalExperiences,
        reworkRecoveredExperiences,
        totalExperienceHits,
      },
      assistants: {
        totalAssistants: snapshot.totalAssistants,
        onlineAssistants: snapshot.onlineAssistants,
        activeSessions: snapshot.activeSessions,
      },
    };
  }

  async getTimeseries(
    tenantId = DEFAULT_TENANT_ID,
    range: MetricsTimeRange = "7d",
  ): Promise<MetricsTimeseriesPoint[]> {
    const safeRange: MetricsTimeRange = isMetricsTimeRange(range)
      ? range
      : "7d";
    const now = Date.now();
    const bucketCount = safeRange === "24h" ? 24 : safeRange === "30d" ? 30 : 7;
    const stepMs = safeRange === "24h" ? HOUR_MS : DAY_MS;

    // Align end of final bucket to include `now`
    const currentBucketEnd =
      safeRange === "24h"
        ? Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS
        : Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
    const startMs = currentBucketEnd - bucketCount * stepMs;

    const [snapshot, samples, auditRes] = await Promise.all([
      this.collectDomainSnapshot(tenantId),
      this.listTelemetrySamples(tenantId, startMs),
      this.listAuditLogs(tenantId, { limit: 2000, offset: 0 }),
    ]);

    const tenantRunIds = new Set(
      snapshot.orch.runs
        .filter((r) => isSameTenant(r.tenantId ?? DEFAULT_TENANT_ID, tenantId))
        .map((r) => r.runId),
    );
    const tenantTasks = snapshot.orch.tasks.filter((t) =>
      tenantRunIds.has(t.runId),
    );
    const tenantDispatches = snapshot.orch.dispatches.filter((d) =>
      tenantRunIds.has(d.runId),
    );
    const audits = auditRes.items.filter((a) => a.createdAt >= startMs);

    const points: MetricsTimeseriesPoint[] = [];
    for (let i = 0; i < bucketCount; i += 1) {
      const bStart = startMs + i * stepMs;
      const bEnd = bStart + stepMs;
      const dt = new Date(bStart);
      const bucketLabel =
        safeRange === "24h"
          ? `${String(dt.getUTCHours()).padStart(2, "0")}:00`
          : `${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;

      const dispatchesInBucket = tenantDispatches.filter(
        (d) => d.startedAt >= bStart && d.startedAt < bEnd,
      );
      const settledInBucket = tenantTasks.filter((t) => {
        if (t.status !== "settled") return false;
        const ts = t.receipt?.verifiedAt ?? t.updatedAt;
        return ts >= bStart && ts < bEnd;
      });

      const auditReworks = audits.filter(
        (a) =>
          a.action === "qa.rework_triggered" &&
          a.createdAt >= bStart &&
          a.createdAt < bEnd,
      ).length;
      const dispatchReworks = dispatchesInBucket.filter(
        (d) => (d.reworkAttempt ?? 0) > 0,
      ).length;
      const reworkCount = Math.max(auditReworks, dispatchReworks);

      const auditExpHits = audits
        .filter(
          (a) =>
            (a.action === "experience.injected" ||
              a.action === "experience.hit") &&
            a.createdAt >= bStart &&
            a.createdAt < bEnd,
        )
        .reduce((sum, a) => {
          const ids = a.metadata?.injectedExperienceIds;
          return sum + (Array.isArray(ids) ? ids.length : 1);
        }, 0);
      const dispatchExpHits = dispatchesInBucket.reduce(
        (sum, d) => sum + (d.injectedExperienceIds?.length ?? 0),
        0,
      );
      const experienceHits = Math.max(auditExpHits, dispatchExpHits);

      const bucketSamples = samples.filter(
        (s) =>
          s.status !== "offline" &&
          s.sampledAt >= bStart &&
          s.sampledAt < bEnd,
      );
      const avgUtilizationPct =
        bucketSamples.length > 0
          ? round1(
              bucketSamples.reduce(
                (acc, s) =>
                  acc +
                  (Math.min(s.activeSlots, s.maxSlots) /
                    Math.max(1, s.maxSlots)) *
                    100,
                0,
              ) / bucketSamples.length,
            )
          : 0;

      points.push({
        bucketLabel,
        timestamp: bStart,
        dispatchesCount: dispatchesInBucket.length,
        settledCount: settledInBucket.length,
        reworkCount,
        experienceHits,
        avgUtilizationPct,
      });
    }

    return points;
  }

  async getInsights(
    tenantId = DEFAULT_TENANT_ID,
    _assistantId?: string,
  ): Promise<PlatformInsightsPayload> {
    const snapshot = await this.collectDomainSnapshot(tenantId);
    const tenantRunIds = new Set(
      snapshot.orch.runs
        .filter((r) => isSameTenant(r.tenantId ?? DEFAULT_TENANT_ID, tenantId))
        .map((r) => r.runId),
    );
    const tenantTasks = snapshot.orch.tasks.filter((t) =>
      tenantRunIds.has(t.runId),
    );
    const tenantDispatches = snapshot.orch.dispatches.filter((d) =>
      tenantRunIds.has(d.runId),
    );
    const conflictTaskIds = new Set(
      snapshot.orch.needsYou
        .filter(
          (ny) => tenantRunIds.has(ny.runId) && ny.reason === "merge_conflict",
        )
        .map((ny) => ny.taskId),
    );
    const totalAssetMounts = tenantDispatches.reduce(
      (sum, d) =>
        sum +
        (d.mountedAssetIds?.mcpIds?.length ?? 0) +
        (d.mountedAssetIds?.skillIds?.length ?? 0),
      0,
    );

    const topExperiences = [...snapshot.experiences]
      .sort((a, b) => {
        if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
        if (a.reworkRecovered !== b.reworkRecovered) {
          return a.reworkRecovered ? -1 : 1;
        }
        if (b.helpfulScore !== a.helpfulScore) {
          return b.helpfulScore - a.helpfulScore;
        }
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, 5);

    const recUrl = this.providers.recommendationServiceUrl
      ?.trim()
      .replace(/\/+$/, "");
    if (recUrl) {
      try {
        const res = await fetch(`${recUrl}/insights/analyze`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            nodes: snapshot.nodes,
            tasks: tenantTasks.map((t) => ({
              taskId: t.taskId,
              title: t.title,
              target: t.spec.target,
              preferredDialect: t.preferredDialect,
              status: t.status,
              reworkCount: t.reworkCount ?? 0,
              mergeConflict:
                conflictTaskIds.has(t.taskId) || t.receipt?.merged === false,
              injectedExperienceIds: t.injectedExperienceIds ?? [],
            })),
            dispatches: tenantDispatches.map((d) => ({
              dispatchId: d.dispatchId,
              taskId: d.taskId,
              agentDialect: d.agentDialect,
              status: d.status,
              reworkAttempt: d.reworkAttempt ?? 0,
              injectedExperienceIds: d.injectedExperienceIds ?? [],
            })),
            experiences: snapshot.experiences,
            asset_mounts: totalAssetMounts,
          }),
          signal: AbortSignal.timeout(this.providers.remoteTimeoutMs ?? 1500),
        });
        if (res.ok) {
          const remoteBody = (await res.json()) as {
            ok?: boolean;
            evolutionCards?: EvolutionInsightCard[];
            dialectRadar?: DialectRadarPoint[];
            domainBreakdown?: DomainBreakdownItem[];
          };
          if (remoteBody?.ok && Array.isArray(remoteBody.evolutionCards)) {
            return {
              generatedAt: Date.now(),
              source: "recommendation-service",
              evolutionCards: remoteBody.evolutionCards,
              dialectRadar: remoteBody.dialectRadar ?? [],
              domainBreakdown: remoteBody.domainBreakdown ?? [],
              topExperiences,
            };
          }
        }
      } catch {
        // Seamlessly fall back to built-in isomorphic analyzer
      }
    }

    const builtin = buildBuiltinInsights({
      nodes: snapshot.nodes,
      orch: snapshot.orch,
      experiences: snapshot.experiences,
      totalAssetMounts,
      tenantId,
    });
    return {
      generatedAt: Date.now(),
      ...builtin,
      topExperiences,
    };
  }
}

// ============================================================================
// 1. SQLite Implementation (`node:sqlite` DatabaseSync)
// ============================================================================

const SQLITE_METRICS_DDL = `
CREATE TABLE IF NOT EXISTS telemetry_samples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  node_id TEXT NOT NULL,
  status TEXT NOT NULL,
  availability TEXT NOT NULL,
  active_slots INTEGER NOT NULL DEFAULT 0,
  max_slots INTEGER NOT NULL DEFAULT 1,
  hid_idle_sec REAL NOT NULL DEFAULT 0,
  cpu_load_1m REAL NOT NULL DEFAULT 0,
  memory_free_pct REAL NOT NULL DEFAULT 50,
  user_active INTEGER NOT NULL DEFAULT 0,
  in_allowed_window INTEGER NOT NULL DEFAULT 1,
  preempt_count INTEGER NOT NULL DEFAULT 0,
  sampled_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_samples_tenant_sampled
  ON telemetry_samples(tenant_id, sampled_at DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_samples_node_sampled
  ON telemetry_samples(node_id, sampled_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  actor_id TEXT,
  run_id TEXT,
  task_id TEXT,
  dispatch_id TEXT,
  node_id TEXT,
  summary TEXT NOT NULL,
  metadata_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_created
  ON audit_events(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_category
  ON audit_events(tenant_id, category, created_at DESC);
`;

export class SqliteMetricsStore extends BaseMetricsStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(
    dbPath = process.env.AIFC_METRICS_SQLITE_PATH ?? "data/metrics.sqlite",
    providers?: MetricsAggregationProviders,
  ) {
    super(providers);
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(SQLITE_METRICS_DDL);
  }

  async init(): Promise<void> {
    // Schema initialized synchronously in constructor.
  }

  async recordTelemetrySample(
    input: CreateTelemetrySampleInput,
  ): Promise<TelemetrySampleRecord> {
    const rec = buildTelemetryRecord(input);
    if (!this.closed) {
      this.db
        .prepare(
          `INSERT INTO telemetry_samples (
             id, tenant_id, node_id, status, availability, active_slots, max_slots,
             hid_idle_sec, cpu_load_1m, memory_free_pct, user_active,
             in_allowed_window, preempt_count, sampled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.tenantId,
          rec.nodeId,
          rec.status,
          rec.availability,
          rec.activeSlots,
          rec.maxSlots,
          rec.hidIdleSec,
          rec.cpuLoad1m,
          rec.memoryFreePct,
          rec.userActive ? 1 : 0,
          rec.inAllowedWindow ? 1 : 0,
          rec.preemptCount,
          rec.sampledAt,
        );
    }
    return rec;
  }

  async recordAuditEvent(
    input: CreateAuditEventInput,
  ): Promise<AuditEventRecord> {
    const rec = buildAuditRecord(input);
    if (!this.closed) {
      this.db
        .prepare(
          `INSERT INTO audit_events (
             id, tenant_id, category, action, severity, actor_id,
             run_id, task_id, dispatch_id, node_id, summary,
             metadata_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.tenantId,
          rec.category,
          rec.action,
          rec.severity,
          rec.actorId ?? null,
          rec.runId ?? null,
          rec.taskId ?? null,
          rec.dispatchId ?? null,
          rec.nodeId ?? null,
          rec.summary,
          rec.metadata ? JSON.stringify(rec.metadata) : null,
          rec.createdAt,
        );
    }
    return rec;
  }

  async listTelemetrySamples(
    tenantId = DEFAULT_TENANT_ID,
    sinceMs = 0,
  ): Promise<TelemetrySampleRecord[]> {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        "SELECT * FROM telemetry_samples WHERE sampled_at >= ? ORDER BY sampled_at ASC",
      )
      .all(sinceMs);
    return rows
      .map(mapTelemetryRow)
      .filter((r) => isSameTenant(r.tenantId, tenantId));
  }

  async listAuditLogs(
    tenantId = DEFAULT_TENANT_ID,
    filter?: ListAuditEventsFilter,
  ): Promise<{ items: AuditEventRecord[]; total: number }> {
    if (this.closed) return { items: [], total: 0 };
    const rows = this.db
      .prepare("SELECT * FROM audit_events ORDER BY created_at DESC")
      .all();
    const targetTenant = filter?.tenantId ?? tenantId;

    const filtered = rows.map(mapAuditRow).filter((item) => {
      if (targetTenant && !isSameTenant(item.tenantId, targetTenant)) {
        return false;
      }
      if (filter?.category && item.category !== filter.category) {
        return false;
      }
      if (filter?.runId && item.runId !== filter.runId) {
        return false;
      }
      if (filter?.nodeId && item.nodeId !== filter.nodeId) {
        return false;
      }
      return true;
    });

    const total = filtered.length;
    const offset = Math.max(0, filter?.offset ?? 0);
    const limit =
      filter?.limit !== undefined && filter.limit > 0 ? filter.limit : 50;

    return {
      items: filtered.slice(offset, offset + limit),
      total,
    };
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

const PG_METRICS_DDL = `
CREATE TABLE IF NOT EXISTS telemetry_samples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  node_id TEXT NOT NULL,
  status TEXT NOT NULL,
  availability TEXT NOT NULL,
  active_slots INT NOT NULL DEFAULT 0,
  max_slots INT NOT NULL DEFAULT 1,
  hid_idle_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
  cpu_load_1m DOUBLE PRECISION NOT NULL DEFAULT 0,
  memory_free_pct DOUBLE PRECISION NOT NULL DEFAULT 50,
  user_active BOOLEAN NOT NULL DEFAULT FALSE,
  in_allowed_window BOOLEAN NOT NULL DEFAULT TRUE,
  preempt_count INT NOT NULL DEFAULT 0,
  sampled_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_samples_tenant_sampled
  ON telemetry_samples(tenant_id, sampled_at DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_samples_node_sampled
  ON telemetry_samples(node_id, sampled_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  actor_id TEXT,
  run_id TEXT,
  task_id TEXT,
  dispatch_id TEXT,
  node_id TEXT,
  summary TEXT NOT NULL,
  metadata_json JSONB,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_created
  ON audit_events(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_category
  ON audit_events(tenant_id, category, created_at DESC);
`;

export class PgMetricsStore extends BaseMetricsStore {
  constructor(
    private readonly pool: Pool,
    providers?: MetricsAggregationProviders,
  ) {
    super(providers);
  }

  async init(): Promise<void> {
    await this.pool.query(PG_METRICS_DDL);
  }

  protected override async collectDomainSnapshot(tenantId: string) {
    const base = await super.collectDomainSnapshot(tenantId);

    // Enrich assistants & workspace_sessions directly from PG tables if in-memory providers had 0
    let { totalAssistants, onlineAssistants, activeSessions } = base;
    if (totalAssistants === 0) {
      try {
        const devRes = await this.pool.query<{ status: string }>(
          "SELECT status FROM assistants_devices WHERE tenant_id = $1",
          [tenantId],
        );
        totalAssistants = devRes.rows.length;
        onlineAssistants = devRes.rows.filter(
          (r) => r.status === "online",
        ).length;
      } catch {
        // ignore if table absent
      }
    }
    if (activeSessions === 0 && !this.providers.sessions) {
      try {
        const sessRes = await this.pool.query<{ status: string }>(
          "SELECT status FROM workspace_sessions WHERE tenant_id = $1",
          [tenantId],
        );
        activeSessions = sessRes.rows.filter(
          (r) => r.status === "active",
        ).length;
      } catch {
        // ignore if table absent
      }
    }

    return {
      ...base,
      totalAssistants,
      onlineAssistants,
      activeSessions,
    };
  }

  async recordTelemetrySample(
    input: CreateTelemetrySampleInput,
  ): Promise<TelemetrySampleRecord> {
    const rec = buildTelemetryRecord(input);
    await this.pool.query(
      `INSERT INTO telemetry_samples (
         id, tenant_id, node_id, status, availability, active_slots, max_slots,
         hid_idle_sec, cpu_load_1m, memory_free_pct, user_active,
         in_allowed_window, preempt_count, sampled_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        rec.id,
        rec.tenantId,
        rec.nodeId,
        rec.status,
        rec.availability,
        rec.activeSlots,
        rec.maxSlots,
        rec.hidIdleSec,
        rec.cpuLoad1m,
        rec.memoryFreePct,
        rec.userActive,
        rec.inAllowedWindow,
        rec.preemptCount,
        rec.sampledAt,
      ],
    );
    return rec;
  }

  async recordAuditEvent(
    input: CreateAuditEventInput,
  ): Promise<AuditEventRecord> {
    const rec = buildAuditRecord(input);
    await this.pool.query(
      `INSERT INTO audit_events (
         id, tenant_id, category, action, severity, actor_id,
         run_id, task_id, dispatch_id, node_id, summary,
         metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)`,
      [
        rec.id,
        rec.tenantId,
        rec.category,
        rec.action,
        rec.severity,
        rec.actorId ?? null,
        rec.runId ?? null,
        rec.taskId ?? null,
        rec.dispatchId ?? null,
        rec.nodeId ?? null,
        rec.summary,
        rec.metadata ? JSON.stringify(rec.metadata) : null,
        rec.createdAt,
      ],
    );
    return rec;
  }

  async listTelemetrySamples(
    tenantId = DEFAULT_TENANT_ID,
    sinceMs = 0,
  ): Promise<TelemetrySampleRecord[]> {
    const res = await this.pool.query(
      "SELECT * FROM telemetry_samples WHERE sampled_at >= $1 ORDER BY sampled_at ASC",
      [sinceMs],
    );
    return res.rows
      .map(mapTelemetryRow)
      .filter((r) => isSameTenant(r.tenantId, tenantId));
  }

  async listAuditLogs(
    tenantId = DEFAULT_TENANT_ID,
    filter?: ListAuditEventsFilter,
  ): Promise<{ items: AuditEventRecord[]; total: number }> {
    const res = await this.pool.query(
      "SELECT * FROM audit_events ORDER BY created_at DESC",
    );
    const targetTenant = filter?.tenantId ?? tenantId;

    const filtered = res.rows.map(mapAuditRow).filter((item) => {
      if (targetTenant && !isSameTenant(item.tenantId, targetTenant)) {
        return false;
      }
      if (filter?.category && item.category !== filter.category) {
        return false;
      }
      if (filter?.runId && item.runId !== filter.runId) {
        return false;
      }
      if (filter?.nodeId && item.nodeId !== filter.nodeId) {
        return false;
      }
      return true;
    });

    const total = filtered.length;
    const offset = Math.max(0, filter?.offset ?? 0);
    const limit =
      filter?.limit !== undefined && filter.limit > 0 ? filter.limit : 50;

    return {
      items: filtered.slice(offset, offset + limit),
      total,
    };
  }

  async close(): Promise<void> {
    // Shared pg.Pool lifecycle managed by gateway entrypoint.
  }
}
