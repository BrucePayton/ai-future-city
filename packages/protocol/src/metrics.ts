import type { ExperienceEntry } from "./experience.js";

/**
 * AIFutureCity Verifiable Engineering Efficiency & Observability Metrics Protocol (SSOT)
 *
 * Powers `/api/metrics/overview`, `/api/metrics/timeseries`, `/api/metrics/insights`,
 * `/api/metrics/audit-logs`, and Python `recommendation-service` insights analysis.
 */

export type MetricsTimeRange = "24h" | "7d" | "30d";

export const METRICS_TIME_RANGES: readonly MetricsTimeRange[] = [
  "24h",
  "7d",
  "30d",
] as const;

export interface PlatformNodeMetrics {
  totalNodes: number;
  onlineNodes: number;
  idleReadyNodes: number;
  busyNodes: number;
  effectiveUtilizationPct: number;
  idleWindowSharePct: number;
  totalPreemptions: number;
}

export interface PlatformDeliveryMetrics {
  totalRuns: number;
  settledTasks: number;
  failedTasks: number;
  totalDispatches: number;
  avgDeliveryDurationMs: number;
  firstPassQaRatePct: number;
  reworkRecoveryRatePct: number;
  zeroConflictMergeRatePct: number;
}

export interface PlatformReuseMetrics {
  activeMcpAssets: number;
  activeSkillAssets: number;
  totalAssetMounts: number;
  totalExperiences: number;
  reworkRecoveredExperiences: number;
  totalExperienceHits: number;
}

export interface PlatformAssistantMetrics {
  totalAssistants: number;
  onlineAssistants: number;
  activeSessions: number;
}

export interface PlatformMetricsOverview {
  range: MetricsTimeRange;
  generatedAt: number;
  nodes: PlatformNodeMetrics;
  delivery: PlatformDeliveryMetrics;
  reuse: PlatformReuseMetrics;
  assistants: PlatformAssistantMetrics;
}

export interface MetricsTimeseriesPoint {
  bucketLabel: string;
  timestamp: number;
  dispatchesCount: number;
  settledCount: number;
  reworkCount: number;
  experienceHits: number;
  avgUtilizationPct: number;
}

export type EvolutionInsightCategory =
  | "tool"
  | "skill"
  | "experience"
  | "schedule";

export const EVOLUTION_INSIGHT_CATEGORIES: readonly EvolutionInsightCategory[] =
  ["tool", "skill", "experience", "schedule"] as const;

export type EvolutionInsightImpact = "high" | "medium" | "low";

export const EVOLUTION_INSIGHT_IMPACTS: readonly EvolutionInsightImpact[] = [
  "high",
  "medium",
  "low",
] as const;

export interface EvolutionInsightCard {
  id: string;
  category: EvolutionInsightCategory;
  impact: EvolutionInsightImpact;
  targetName: string;
  title: string;
  description: string;
  metricLabel: string;
  actionPath: string;
}

export interface DialectRadarPoint {
  dialect: string;
  dispatchesCount: number;
  firstPassQaRatePct: number;
  reworkRecoveryRatePct: number;
  zeroConflictMergeRatePct: number;
  experienceReuseRatePct: number;
  overallScore: number;
}

export interface DomainBreakdownItem {
  domain: string;
  tasksCount: number;
  settledCount: number;
  reworkRatePct: number;
  experienceHits: number;
  sharePct: number;
}

export interface PlatformInsightsPayload {
  generatedAt: number;
  source?: "recommendation-service" | "gateway-builtin";
  evolutionCards: EvolutionInsightCard[];
  dialectRadar: DialectRadarPoint[];
  domainBreakdown: DomainBreakdownItem[];
  topExperiences: ExperienceEntry[];
}

export type AuditEventCategory =
  | "node"
  | "dispatch"
  | "qa"
  | "asset"
  | "experience"
  | "auth";

export const AUDIT_EVENT_CATEGORIES: readonly AuditEventCategory[] = [
  "node",
  "dispatch",
  "qa",
  "asset",
  "experience",
  "auth",
] as const;

export type AuditEventSeverity = "info" | "warn" | "error";

export interface AuditEventRecord {
  id: string;
  tenantId: string;
  category: AuditEventCategory;
  action: string;
  severity: AuditEventSeverity;
  actorId?: string;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
  nodeId?: string;
  summary: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface CreateAuditEventInput {
  id?: string;
  tenantId?: string;
  category: AuditEventCategory;
  action: string;
  severity?: AuditEventSeverity;
  actorId?: string;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
  nodeId?: string;
  summary: string;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

// ============================================================================
// REST Filter & Response Payloads (`/api/metrics/*`)
// ============================================================================

export interface PlatformMetricsOverviewResponse {
  ok: true;
  overview: PlatformMetricsOverview;
}

export interface MetricsTimeseriesResponse {
  ok: true;
  range: MetricsTimeRange;
  points: MetricsTimeseriesPoint[];
}

export interface PlatformInsightsResponse {
  ok: true;
  insights: PlatformInsightsPayload;
}

export interface ListAuditEventsFilter {
  tenantId?: string;
  category?: AuditEventCategory;
  runId?: string;
  nodeId?: string;
  limit?: number;
  offset?: number;
}

export interface ListAuditEventsResponse {
  ok: true;
  items: AuditEventRecord[];
  total: number;
}

// ============================================================================
// Runtime Type Guards
// ============================================================================

export function isMetricsTimeRange(value: unknown): value is MetricsTimeRange {
  return (
    typeof value === "string" &&
    (METRICS_TIME_RANGES as readonly string[]).includes(value)
  );
}

export function isAuditEventCategory(
  value: unknown,
): value is AuditEventCategory {
  return (
    typeof value === "string" &&
    (AUDIT_EVENT_CATEGORIES as readonly string[]).includes(value)
  );
}
