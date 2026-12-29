/**
 * Dual-mode (SQLite + PostgreSQL) isomorphic persistence store for:
 * - `execution_nodes`
 * - `orchestration_runs`
 * - `orchestration_tasks`
 * - `orchestration_dispatches`
 * - `orchestration_mail`
 * - `orchestration_needs_you`
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isNodeAvailability,
  isNodeIdleTelemetry,
  normalizeNodeHostType,
  type AgentDialectId,
  type AgentEffortLevel,
  type DispatchPriority,
  type EscalationStopReason,
  type MountedAssetIds,
  type NeedsYouItem,
  type NeedsYouReason,
  type NodeAvailability,
  type NodeCapabilities,
  type NodeIdleTelemetry,
  type NodeStatus,
  type NodeSummary,
  type OrchestrationMail,
  type OrchestrationMailType,
  type OrchestrationRun,
  type OrchestrationRunStatus,
  type OrchestrationTask,
  type OrchestrationTaskStatus,
  type TaskSpec,
  type VerificationReceipt,
  type WorkerDispatch,
  type WorkerDispatchStatus,
  type WorkerLivenessState,
  type WorktreeIsolationMode,
  type WorktreeLease,
} from "@aifc/protocol";
import type { Pool } from "pg";

import { isSameTenant } from "../server/auth-middleware.js";
import { DEFAULT_TENANT_ID } from "./client.js";

export type OrchestrationRuntimeMode = "live" | "simulated";

export type PersistedOrchestrationRun = OrchestrationRun & {
  tenantId?: string;
  runtimeMode?: OrchestrationRuntimeMode;
};

export type PersistedWorkerDispatch = WorkerDispatch & {
  nodeId?: string;
  repoRoot?: string;
  runtimeMode?: OrchestrationRuntimeMode;
  sessionId?: string;
};

export type PersistedRunSnapshot = {
  run: PersistedOrchestrationRun;
  tasks: OrchestrationTask[];
  dispatches: PersistedWorkerDispatch[];
  mailbox: OrchestrationMail[];
  needsYou: NeedsYouItem[];
};

export interface OrchestrationPersistedState {
  runs: PersistedOrchestrationRun[];
  tasks: OrchestrationTask[];
  dispatches: PersistedWorkerDispatch[];
  mail: OrchestrationMail[];
  needsYou: NeedsYouItem[];
}

export interface ListNodesFilter {
  tenantId?: string;
  status?: NodeStatus;
  availability?: NodeAvailability;
}

export interface IOrchestrationStore {
  init(): Promise<void>;
  loadAll(): Promise<OrchestrationPersistedState>;
  loadAllSync?(): OrchestrationPersistedState;
  saveRunSnapshot(snapshot: PersistedRunSnapshot): void | Promise<void>;
  upsertDispatch(dispatch: PersistedWorkerDispatch): void | Promise<void>;
  upsertNode(node: NodeSummary): void | Promise<void>;
  markNodeOffline(
    nodeId: string,
    updatedAt?: number,
    tenantId?: string,
  ): void | Promise<void>;
  listNodes(filter?: ListNodesFilter): Promise<NodeSummary[]>;
  listNodesSync?(filter?: ListNodesFilter): NodeSummary[];
  close(): void | Promise<void>;
}

const DEFAULT_CAPABILITIES: NodeCapabilities = {
  dialects: ["openclaw"],
  supportsWorktree: false,
  sandboxBackends: ["process-guarded"],
  maxConcurrentSlots: 1,
};

const DEFAULT_TASK_SPEC: TaskSpec = {
  target: "",
  constraints: [],
  editablePaths: [],
  requiredEvidence: [],
  deliverable: "",
};

const DEFAULT_WORKTREE_LEASE: WorktreeLease = {
  leaseId: "lease-default",
  mode: "current",
  branchName: "origin/main",
  worktreePath: "/workspace",
  baseRef: "origin/main",
  hostPlacement: "local",
  hostLabel: "local-aifc-daemon",
  status: "active",
  createdAt: 0,
};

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

function toNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function toOptionalNumber(val: unknown): number | undefined {
  if (val === null || val === undefined) return undefined;
  return toNumber(val);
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

function normalizePriority(raw: unknown): DispatchPriority {
  if (raw === "idle" || raw === "normal" || raw === "urgent") {
    return raw;
  }
  return "normal";
}

// Keep the optional team fields in existing JSON columns on both databases.
function taskTeam(t: Partial<OrchestrationTask>) {
  const {
    parentTaskId,
    spawnedByDispatchId,
    nestedDepth,
    reviewStatus,
    reviewerBotId,
    reviewerBotAddress,
    reviewerDispatchId,
    reviewFeedback,
    pendingWipArtifactId,
    lastWipNodeId,
  } = t;
  return {
    parentTaskId,
    spawnedByDispatchId,
    nestedDepth,
    reviewStatus,
    reviewerBotId,
    reviewerBotAddress,
    reviewerDispatchId,
    reviewFeedback,
    pendingWipArtifactId,
    lastWipNodeId,
  };
}

function dispatchTeam({
  parentDispatchId,
  nestedDepth,
  capabilityManifest,
}: PersistedWorkerDispatch) {
  return { parentDispatchId, nestedDepth, capabilityManifest };
}

type DispatchExtraMetadata = Partial<ReturnType<typeof dispatchTeam>> & {
  repoRoot?: string;
  runtimeMode?: OrchestrationRuntimeMode;
  sessionId?: string;
  priority?: DispatchPriority;
  mountedAssetIds?: MountedAssetIds;
  injectedExperienceIds?: string[];
  distilledExperienceId?: string;
  disableExperienceInjection?: boolean;
  reworkAttempt?: number;
};

type MailExtraMetadata = {
  subject?: string;
  wakesRecipient?: boolean;
  replyToMailId?: string;
  stopReason?: EscalationStopReason;
};

function mapNodeRow(row: Record<string, unknown>): NodeSummary {
  const status = String(row.status || "offline") as NodeStatus;
  const rawAvailability = row.availability;
  const availability: NodeAvailability =
    status === "offline"
      ? "offline"
      : isNodeAvailability(rawAvailability)
        ? rawAvailability
        : "offline";
  const parsedTelemetry = parseJsonValue<unknown>(row.telemetry_json, null);
  const telemetry: NodeIdleTelemetry | undefined = isNodeIdleTelemetry(
    parsedTelemetry,
  )
    ? parsedTelemetry
    : undefined;

  return {
    nodeId: String(row.node_id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    hostType: normalizeNodeHostType(row.host_type),
    hostname: String(row.hostname || "localhost"),
    status,
    availability,
    ...(telemetry ? { telemetry } : {}),
    activeSlots: toNumber(row.active_slots, 0),
    maxSlots: toNumber(row.max_slots, 1),
    capabilities: parseJsonValue<NodeCapabilities>(
      row.capabilities_json,
      DEFAULT_CAPABILITIES,
    ),
    repoRoots: parseJsonValue<string[]>(row.repo_roots_json, []),
    lastHeartbeatAt: toNumber(row.last_heartbeat_at, 0),
    updatedAt: toNumber(row.updated_at, 0),
    connected: false,
  };
}

function mapRunRow(row: Record<string, unknown>): PersistedOrchestrationRun {
  const runtimeModeRaw = String(row.runtime_mode || "live");
  const runtimeMode: OrchestrationRuntimeMode =
    runtimeModeRaw === "simulated" ? "simulated" : "live";
  const mountedAssetIds = parseJsonValue<MountedAssetIds | null>(
    row.mounted_asset_ids_json,
    null,
  );
  return {
    runId: String(row.run_id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    workspaceId: String(row.workspace_id || "workspace-demo"),
    title: String(row.title || ""),
    goal: String(row.goal || ""),
    repository: String(row.repo_root || "ai-future-city"),
    baseBranch: String(row.base_ref || "origin/main"),
    status: String(row.status || "active") as OrchestrationRunStatus,
    runtimeMode,
    reworkCount: toNumber(row.rework_count, 0),
    maxReworkAttempts: toNumber(row.max_rework_attempts, 2),
    autoMerge: toBoolean(row.auto_merge, false),
    autoSchedule: toBoolean(row.auto_schedule, false),
    ...(mountedAssetIds ? { mountedAssetIds } : {}),
    ...(toBoolean(row.disable_experience_injection, false)
      ? { disableExperienceInjection: true }
      : {}),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapTaskRow(row: Record<string, unknown>): OrchestrationTask {
  const { team, ...spec } = parseJsonValue<
    TaskSpec & { team?: Partial<OrchestrationTask> }
  >(row.spec_json, DEFAULT_TASK_SPEC);
  const receipt = parseJsonValue<VerificationReceipt | null>(
    row.receipt_json,
    null,
  );
  const mountedAssetIds = parseJsonValue<MountedAssetIds | null>(
    row.mounted_asset_ids_json,
    null,
  );
  const injectedExperienceIds = parseJsonValue<string[] | null>(
    row.injected_experience_ids_json,
    null,
  );
  return {
    taskId: String(row.task_id),
    runId: String(row.run_id),
    title: String(row.title || ""),
    dependsOn: parseJsonValue<string[]>(row.depends_on_json, []),
    spec,
    ...taskTeam(team ?? {}),
    preferredDialect: String(
      row.preferred_dialect || "openclaw",
    ) as AgentDialectId,
    worktreeMode: String(
      row.worktree_mode || "new-child",
    ) as WorktreeIsolationMode,
    status: String(row.status || "pending") as OrchestrationTaskStatus,
    ...(row.active_dispatch_id
      ? { activeDispatchId: String(row.active_dispatch_id) }
      : {}),
    ...(receipt ? { receipt } : {}),
    reworkCount: toNumber(row.rework_count, 0),
    maxReworkAttempts: toNumber(row.max_rework_attempts, 2),
    autoMerge: toBoolean(row.auto_merge, false),
    autoSchedule: toBoolean(row.auto_schedule, false),
    requeueCount: toNumber(row.requeue_count, 0),
    priority: normalizePriority(row.priority),
    ...(mountedAssetIds ? { mountedAssetIds } : {}),
    ...(injectedExperienceIds && Array.isArray(injectedExperienceIds)
      ? { injectedExperienceIds }
      : {}),
    ...(row.distilled_experience_id
      ? { distilledExperienceId: String(row.distilled_experience_id) }
      : {}),
    ...(toBoolean(row.disable_experience_injection, false)
      ? { disableExperienceInjection: true }
      : {}),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapDispatchRow(row: Record<string, unknown>): PersistedWorkerDispatch {
  const meta = parseJsonValue<DispatchExtraMetadata>(row.metadata_json, {});
  const holdExpiresAt = toOptionalNumber(row.hold_expires_at);
  return {
    ...(meta.parentDispatchId
      ? { parentDispatchId: meta.parentDispatchId }
      : {}),
    nestedDepth: meta.nestedDepth ?? 0,
    capabilityManifest: meta.capabilityManifest,
    dispatchId: String(row.dispatch_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    assistantId: String(row.assistant_id || "local-openclaw-001"),
    ...(row.node_id ? { nodeId: String(row.node_id) } : {}),
    agentDialect: String(row.agent_dialect || "openclaw") as AgentDialectId,
    effort: String(row.effort || "high") as AgentEffortLevel,
    ...(meta.priority ? { priority: meta.priority } : {}),
    ...(meta.mountedAssetIds ? { mountedAssetIds: meta.mountedAssetIds } : {}),
    ...(meta.injectedExperienceIds
      ? { injectedExperienceIds: meta.injectedExperienceIds }
      : {}),
    ...(meta.distilledExperienceId
      ? { distilledExperienceId: meta.distilledExperienceId }
      : {}),
    ...(meta.disableExperienceInjection
      ? { disableExperienceInjection: true }
      : {}),
    ...(meta.reworkAttempt !== undefined
      ? { reworkAttempt: meta.reworkAttempt }
      : {}),
    worktreeLease: parseJsonValue<WorktreeLease>(
      row.worktree_lease_json,
      DEFAULT_WORKTREE_LEASE,
    ),
    status: String(row.status || "working") as WorkerDispatchStatus,
    liveness: String(row.liveness || "verified_alive") as WorkerLivenessState,
    ...(row.hold_mail_id ? { holdMailId: String(row.hold_mail_id) } : {}),
    ...(holdExpiresAt !== undefined ? { holdExpiresAt } : {}),
    keepOpen: Boolean(row.keep_open),
    followUpCount: toNumber(row.follow_up_count, 0),
    ...(row.last_output_snippet !== null &&
    row.last_output_snippet !== undefined
      ? { lastOutputSnippet: String(row.last_output_snippet) }
      : {}),
    ...(meta.repoRoot ? { repoRoot: meta.repoRoot } : {}),
    ...(meta.runtimeMode ? { runtimeMode: meta.runtimeMode } : {}),
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    startedAt: toNumber(row.started_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function mapMailRow(row: Record<string, unknown>): OrchestrationMail {
  const meta = parseJsonValue<MailExtraMetadata>(row.metadata_json, {});
  const type = String(row.type || "status") as OrchestrationMailType;
  return {
    mailId: String(row.mail_id),
    runId: String(row.run_id),
    ...(row.task_id ? { taskId: String(row.task_id) } : {}),
    ...(row.dispatch_id ? { dispatchId: String(row.dispatch_id) } : {}),
    from: String(row.from_actor || "coordinator"),
    to: String(row.to_actor || "coordinator"),
    type,
    subject: meta.subject ?? "",
    body: String(row.body || ""),
    wakesRecipient:
      typeof meta.wakesRecipient === "boolean"
        ? meta.wakesRecipient
        : type !== "status",
    ...(meta.replyToMailId ? { replyToMailId: meta.replyToMailId } : {}),
    ...(meta.stopReason ? { stopReason: meta.stopReason } : {}),
    createdAt: toNumber(row.created_at),
  };
}

function mapNeedsYouRow(row: Record<string, unknown>): NeedsYouItem {
  const options = parseJsonValue<string[] | null>(row.options_json, null);
  const resolvedAt = toOptionalNumber(row.resolved_at);
  return {
    itemId: String(row.item_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    dispatchId: String(row.dispatch_id),
    mailId: String(row.mail_id),
    reason: String(row.reason || "decision_question") as NeedsYouReason,
    title: String(row.title || ""),
    question: String(row.question || ""),
    ...(options && Array.isArray(options) ? { options } : {}),
    retryAllowed: Boolean(row.retry_allowed),
    status: (row.status === "resolved" ? "resolved" : "open") as
      "open" | "resolved",
    ...(row.resolution !== null && row.resolution !== undefined
      ? { resolution: String(row.resolution) }
      : {}),
    createdAt: toNumber(row.created_at),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  };
}

// ============================================================================
// 1. SQLite Implementation (`node:sqlite` DatabaseSync)
// ============================================================================

const SQLITE_ORCHESTRATION_DDL = `
CREATE TABLE IF NOT EXISTS execution_nodes (
  node_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  host_type TEXT NOT NULL,
  hostname TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  availability TEXT NOT NULL DEFAULT 'offline',
  telemetry_json TEXT,
  active_slots INTEGER NOT NULL DEFAULT 0,
  max_slots INTEGER NOT NULL DEFAULT 1,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  repo_roots_json TEXT NOT NULL DEFAULT '[]',
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_status
  ON execution_nodes(tenant_id, status);

CREATE TABLE IF NOT EXISTS orchestration_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  workspace_id TEXT NOT NULL DEFAULT 'workspace-demo',
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  runtime_mode TEXT NOT NULL DEFAULT 'live',
  rework_count INTEGER NOT NULL DEFAULT 0,
  max_rework_attempts INTEGER NOT NULL DEFAULT 2,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  auto_schedule INTEGER NOT NULL DEFAULT 0,
  mounted_asset_ids_json TEXT,
  disable_experience_injection INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_runs_tenant_updated
  ON orchestration_runs(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS orchestration_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  spec_json TEXT NOT NULL DEFAULT '{}',
  preferred_dialect TEXT NOT NULL,
  worktree_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  active_dispatch_id TEXT,
  receipt_json TEXT,
  rework_count INTEGER NOT NULL DEFAULT 0,
  max_rework_attempts INTEGER NOT NULL DEFAULT 2,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  auto_schedule INTEGER NOT NULL DEFAULT 0,
  requeue_count INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  mounted_asset_ids_json TEXT,
  injected_experience_ids_json TEXT,
  distilled_experience_id TEXT,
  disable_experience_injection INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_tasks_run_status
  ON orchestration_tasks(run_id, status);

CREATE TABLE IF NOT EXISTS orchestration_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  node_id TEXT,
  agent_dialect TEXT NOT NULL,
  effort TEXT NOT NULL,
  worktree_lease_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  liveness TEXT NOT NULL,
  hold_mail_id TEXT,
  hold_expires_at INTEGER,
  keep_open INTEGER NOT NULL DEFAULT 0,
  follow_up_count INTEGER NOT NULL DEFAULT 0,
  last_output_snippet TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_run_task
  ON orchestration_dispatches(run_id, task_id);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_node_status
  ON orchestration_dispatches(node_id, status);

CREATE TABLE IF NOT EXISTS orchestration_mail (
  mail_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  dispatch_id TEXT,
  task_id TEXT,
  type TEXT NOT NULL,
  from_actor TEXT NOT NULL,
  to_actor TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_mail_run_created
  ON orchestration_mail(run_id, created_at);

CREATE TABLE IF NOT EXISTS orchestration_needs_you (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  mail_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'decision_question',
  title TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options_json TEXT,
  retry_allowed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  resolution TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_orchestration_needs_you_run_status
  ON orchestration_needs_you(run_id, status);
`;

function ensureSqliteColumn(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
  columnDefinition: string,
): void {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name?: string;
  }>;
  if (!rows.some((r) => r.name === columnName)) {
    db.exec(
      `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`,
    );
  }
}

function migrateSqliteP1Columns(db: DatabaseSync): void {
  ensureSqliteColumn(
    db,
    "execution_nodes",
    "availability",
    "TEXT NOT NULL DEFAULT 'offline'",
  );
  ensureSqliteColumn(db, "execution_nodes", "telemetry_json", "TEXT");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_availability ON execution_nodes(tenant_id, availability);",
  );

  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "rework_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "max_rework_attempts",
    "INTEGER NOT NULL DEFAULT 2",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "auto_merge",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "auto_schedule",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "mounted_asset_ids_json",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_runs",
    "disable_experience_injection",
    "INTEGER NOT NULL DEFAULT 0",
  );

  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "rework_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "max_rework_attempts",
    "INTEGER NOT NULL DEFAULT 2",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "auto_merge",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "auto_schedule",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "requeue_count",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "priority",
    "TEXT NOT NULL DEFAULT 'normal'",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "mounted_asset_ids_json",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "injected_experience_ids_json",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "distilled_experience_id",
    "TEXT",
  );
  ensureSqliteColumn(
    db,
    "orchestration_tasks",
    "disable_experience_injection",
    "INTEGER NOT NULL DEFAULT 0",
  );
}

export class SqliteOrchestrationStore implements IOrchestrationStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath = "data/orchestration.sqlite") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SQLITE_ORCHESTRATION_DDL);
    migrateSqliteP1Columns(this.db);
  }

  async init(): Promise<void> {
    // Schema and P1 column migrations already initialized synchronously in constructor.
  }

  loadAllSync(): OrchestrationPersistedState {
    const runRows = this.db
      .prepare("SELECT * FROM orchestration_runs ORDER BY created_at ASC")
      .all();
    const taskRows = this.db
      .prepare("SELECT * FROM orchestration_tasks ORDER BY created_at ASC")
      .all();
    const dispatchRows = this.db
      .prepare("SELECT * FROM orchestration_dispatches ORDER BY started_at ASC")
      .all();
    const mailRows = this.db
      .prepare("SELECT * FROM orchestration_mail ORDER BY created_at ASC")
      .all();
    const needsYouRows = this.db
      .prepare("SELECT * FROM orchestration_needs_you ORDER BY created_at ASC")
      .all();

    return {
      runs: runRows.map(mapRunRow),
      tasks: taskRows.map(mapTaskRow),
      dispatches: dispatchRows.map(mapDispatchRow),
      mail: mailRows.map(mapMailRow),
      needsYou: needsYouRows.map(mapNeedsYouRow),
    };
  }

  async loadAll(): Promise<OrchestrationPersistedState> {
    return this.loadAllSync();
  }

  saveRunSnapshot(snapshot: PersistedRunSnapshot): void {
    if (this.closed) return;
    const { run, tasks, dispatches, mailbox, needsYou } = snapshot;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO orchestration_runs (
             run_id, tenant_id, workspace_id, title, goal, repo_root, base_ref,
             status, runtime_mode, rework_count, max_rework_attempts, auto_merge,
             auto_schedule, mounted_asset_ids_json, disable_experience_injection,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             tenant_id = excluded.tenant_id,
             workspace_id = excluded.workspace_id,
             title = excluded.title,
             goal = excluded.goal,
             repo_root = excluded.repo_root,
             base_ref = excluded.base_ref,
             status = excluded.status,
             runtime_mode = excluded.runtime_mode,
             rework_count = excluded.rework_count,
             max_rework_attempts = excluded.max_rework_attempts,
             auto_merge = excluded.auto_merge,
             auto_schedule = excluded.auto_schedule,
             mounted_asset_ids_json = excluded.mounted_asset_ids_json,
             disable_experience_injection = excluded.disable_experience_injection,
             updated_at = excluded.updated_at`,
        )
        .run(
          run.runId,
          run.tenantId ?? DEFAULT_TENANT_ID,
          run.workspaceId || "workspace-demo",
          run.title,
          run.goal,
          run.repository,
          run.baseBranch,
          run.status,
          run.runtimeMode ?? "live",
          run.reworkCount ?? 0,
          run.maxReworkAttempts ?? 2,
          run.autoMerge ? 1 : 0,
          run.autoSchedule ? 1 : 0,
          run.mountedAssetIds ? JSON.stringify(run.mountedAssetIds) : null,
          run.disableExperienceInjection ? 1 : 0,
          run.createdAt,
          run.updatedAt,
        );

      // Delete stale tasks removed during re-planning when they have no dispatches
      const keepTaskIds = new Set(tasks.map((t) => t.taskId));
      const existingTaskIds = this.db
        .prepare("SELECT task_id FROM orchestration_tasks WHERE run_id = ?")
        .all(run.runId) as Array<{ task_id: string }>;
      for (const row of existingTaskIds) {
        if (!keepTaskIds.has(row.task_id)) {
          this.db
            .prepare(
              "DELETE FROM orchestration_tasks WHERE task_id = ? AND run_id = ?",
            )
            .run(row.task_id, run.runId);
        }
      }

      const upsertTask = this.db.prepare(
        `INSERT INTO orchestration_tasks (
           task_id, run_id, title, depends_on_json, spec_json, preferred_dialect,
           worktree_mode, status, active_dispatch_id, receipt_json,
           rework_count, max_rework_attempts, auto_merge, auto_schedule,
           requeue_count, priority, mounted_asset_ids_json,
           injected_experience_ids_json, distilled_experience_id,
           disable_experience_injection, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           title = excluded.title,
           depends_on_json = excluded.depends_on_json,
           spec_json = excluded.spec_json,
           preferred_dialect = excluded.preferred_dialect,
           worktree_mode = excluded.worktree_mode,
           status = excluded.status,
           active_dispatch_id = excluded.active_dispatch_id,
           receipt_json = excluded.receipt_json,
           rework_count = excluded.rework_count,
           max_rework_attempts = excluded.max_rework_attempts,
           auto_merge = excluded.auto_merge,
           auto_schedule = excluded.auto_schedule,
           requeue_count = excluded.requeue_count,
           priority = excluded.priority,
           mounted_asset_ids_json = excluded.mounted_asset_ids_json,
           injected_experience_ids_json = excluded.injected_experience_ids_json,
           distilled_experience_id = excluded.distilled_experience_id,
           disable_experience_injection = excluded.disable_experience_injection,
           updated_at = excluded.updated_at`,
      );
      for (const t of tasks) {
        upsertTask.run(
          t.taskId,
          t.runId,
          t.title,
          JSON.stringify(t.dependsOn ?? []),
          JSON.stringify({ ...t.spec, team: taskTeam(t) }),
          t.preferredDialect,
          t.worktreeMode,
          t.status,
          t.activeDispatchId ?? null,
          t.receipt ? JSON.stringify(t.receipt) : null,
          t.reworkCount ?? 0,
          t.maxReworkAttempts ?? 2,
          t.autoMerge ? 1 : 0,
          t.autoSchedule ? 1 : 0,
          t.requeueCount ?? 0,
          t.priority ?? "normal",
          t.mountedAssetIds ? JSON.stringify(t.mountedAssetIds) : null,
          t.injectedExperienceIds
            ? JSON.stringify(t.injectedExperienceIds)
            : null,
          t.distilledExperienceId ?? null,
          t.disableExperienceInjection ? 1 : 0,
          t.createdAt,
          t.updatedAt,
        );
      }

      for (const d of dispatches) {
        this.runUpsertDispatchStmt(d);
      }

      const upsertMail = this.db.prepare(
        `INSERT INTO orchestration_mail (
           mail_id, run_id, dispatch_id, task_id, type, from_actor, to_actor,
           body, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mail_id) DO UPDATE SET
           body = excluded.body,
           metadata_json = excluded.metadata_json`,
      );
      for (const m of mailbox) {
        const meta: MailExtraMetadata = {
          subject: m.subject,
          wakesRecipient: m.wakesRecipient,
          ...(m.replyToMailId ? { replyToMailId: m.replyToMailId } : {}),
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        };
        upsertMail.run(
          m.mailId,
          m.runId,
          m.dispatchId ?? null,
          m.taskId ?? null,
          m.type,
          m.from,
          m.to,
          m.body,
          JSON.stringify(meta),
          m.createdAt,
        );
      }

      const upsertNeedsYou = this.db.prepare(
        `INSERT INTO orchestration_needs_you (
           item_id, run_id, task_id, dispatch_id, mail_id, reason, title,
           question, options_json, retry_allowed, status, resolution, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           status = excluded.status,
           resolution = excluded.resolution,
           resolved_at = excluded.resolved_at,
           retry_allowed = excluded.retry_allowed`,
      );
      for (const ny of needsYou) {
        upsertNeedsYou.run(
          ny.itemId,
          ny.runId,
          ny.taskId,
          ny.dispatchId,
          ny.mailId,
          ny.reason,
          ny.title,
          ny.question,
          ny.options ? JSON.stringify(ny.options) : null,
          ny.retryAllowed ? 1 : 0,
          ny.status,
          ny.resolution ?? null,
          ny.createdAt,
          ny.resolvedAt ?? null,
        );
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  upsertDispatch(dispatch: PersistedWorkerDispatch): void {
    if (this.closed) return;
    this.runUpsertDispatchStmt(dispatch);
  }

  private runUpsertDispatchStmt(d: PersistedWorkerDispatch): void {
    const meta: DispatchExtraMetadata = {
      ...dispatchTeam(d),
      ...(d.repoRoot ? { repoRoot: d.repoRoot } : {}),
      ...(d.runtimeMode ? { runtimeMode: d.runtimeMode } : {}),
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      ...(d.priority ? { priority: d.priority } : {}),
      ...(d.mountedAssetIds ? { mountedAssetIds: d.mountedAssetIds } : {}),
      ...(d.injectedExperienceIds
        ? { injectedExperienceIds: d.injectedExperienceIds }
        : {}),
      ...(d.distilledExperienceId
        ? { distilledExperienceId: d.distilledExperienceId }
        : {}),
      ...(d.disableExperienceInjection
        ? { disableExperienceInjection: true }
        : {}),
      ...(d.reworkAttempt !== undefined
        ? { reworkAttempt: d.reworkAttempt }
        : {}),
    };
    this.db
      .prepare(
        `INSERT INTO orchestration_dispatches (
           dispatch_id, run_id, task_id, assistant_id, node_id, agent_dialect,
           effort, worktree_lease_json, status, liveness, hold_mail_id,
           hold_expires_at, keep_open, follow_up_count, last_output_snippet,
           metadata_json, started_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dispatch_id) DO UPDATE SET
           assistant_id = excluded.assistant_id,
           node_id = excluded.node_id,
           agent_dialect = excluded.agent_dialect,
           effort = excluded.effort,
           worktree_lease_json = excluded.worktree_lease_json,
           status = excluded.status,
           liveness = excluded.liveness,
           hold_mail_id = excluded.hold_mail_id,
           hold_expires_at = excluded.hold_expires_at,
           keep_open = excluded.keep_open,
           follow_up_count = excluded.follow_up_count,
           last_output_snippet = excluded.last_output_snippet,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        d.dispatchId,
        d.runId,
        d.taskId,
        d.assistantId,
        d.nodeId ?? null,
        d.agentDialect,
        d.effort,
        JSON.stringify(d.worktreeLease),
        d.status,
        d.liveness,
        d.holdMailId ?? null,
        d.holdExpiresAt ?? null,
        d.keepOpen ? 1 : 0,
        d.followUpCount,
        d.lastOutputSnippet ?? null,
        JSON.stringify(meta),
        d.startedAt,
        d.updatedAt,
      );
  }

  upsertNode(node: NodeSummary): void {
    if (this.closed) return;
    const now = node.updatedAt ?? Date.now();
    const hostType = normalizeNodeHostType(node.hostType);
    const availability: NodeAvailability =
      node.status === "offline"
        ? "offline"
        : (node.availability ?? "idle_ready");
    this.db
      .prepare(
        `INSERT INTO execution_nodes (
           node_id, tenant_id, host_type, hostname, status, availability,
           telemetry_json, active_slots, max_slots, capabilities_json,
           repo_roots_json, last_heartbeat_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, node_id) DO UPDATE SET
           host_type = excluded.host_type,
           hostname = excluded.hostname,
           status = excluded.status,
           availability = excluded.availability,
           telemetry_json = excluded.telemetry_json,
           active_slots = excluded.active_slots,
           max_slots = excluded.max_slots,
           capabilities_json = excluded.capabilities_json,
           repo_roots_json = excluded.repo_roots_json,
           last_heartbeat_at = excluded.last_heartbeat_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        node.nodeId,
        node.tenantId || DEFAULT_TENANT_ID,
        hostType,
        node.hostname,
        node.status,
        availability,
        node.telemetry ? JSON.stringify(node.telemetry) : null,
        node.activeSlots,
        node.maxSlots,
        JSON.stringify(node.capabilities),
        JSON.stringify(node.repoRoots ?? []),
        node.lastHeartbeatAt,
        now,
      );
  }

  markNodeOffline(
    nodeId: string,
    updatedAt = Date.now(),
    tenantId?: string,
  ): void {
    if (this.closed) return;
    if (tenantId) {
      this.db
        .prepare(
          `UPDATE execution_nodes
           SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = ?
           WHERE node_id = ? AND tenant_id = ?`,
        )
        .run(updatedAt, nodeId, tenantId);
    } else {
      this.db
        .prepare(
          `UPDATE execution_nodes
           SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = ?
           WHERE node_id = ?`,
        )
        .run(updatedAt, nodeId);
    }
  }

  listNodesSync(filter?: ListNodesFilter): NodeSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM execution_nodes ORDER BY updated_at DESC")
      .all();
    return rows.map(mapNodeRow).filter((n) => {
      if (filter?.tenantId && !isSameTenant(n.tenantId, filter.tenantId)) {
        return false;
      }
      if (filter?.status && n.status !== filter.status) {
        return false;
      }
      if (filter?.availability && n.availability !== filter.availability) {
        return false;
      }
      return true;
    });
  }

  async listNodes(filter?: ListNodesFilter): Promise<NodeSummary[]> {
    return this.listNodesSync(filter);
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

const PG_ORCHESTRATION_DDL = `
CREATE TABLE IF NOT EXISTS execution_nodes (
  node_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  host_type TEXT NOT NULL,
  hostname TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  availability TEXT NOT NULL DEFAULT 'offline',
  telemetry_json JSONB,
  active_slots INT NOT NULL DEFAULT 0,
  max_slots INT NOT NULL DEFAULT 1,
  capabilities_json JSONB NOT NULL DEFAULT '{}',
  repo_roots_json JSONB NOT NULL DEFAULT '[]',
  last_heartbeat_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, node_id)
);

ALTER TABLE execution_nodes ADD COLUMN IF NOT EXISTS availability TEXT NOT NULL DEFAULT 'offline';
ALTER TABLE execution_nodes ADD COLUMN IF NOT EXISTS telemetry_json JSONB;

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_status
  ON execution_nodes(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_availability
  ON execution_nodes(tenant_id, availability);

CREATE TABLE IF NOT EXISTS orchestration_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  workspace_id TEXT NOT NULL DEFAULT 'workspace-demo',
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  runtime_mode TEXT NOT NULL DEFAULT 'live',
  rework_count INT NOT NULL DEFAULT 0,
  max_rework_attempts INT NOT NULL DEFAULT 2,
  auto_merge BOOLEAN NOT NULL DEFAULT FALSE,
  auto_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  mounted_asset_ids_json JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS rework_count INT NOT NULL DEFAULT 0;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS max_rework_attempts INT NOT NULL DEFAULT 2;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS auto_merge BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS auto_schedule BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS mounted_asset_ids_json JSONB;
ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS disable_experience_injection BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_orchestration_runs_tenant_updated
  ON orchestration_runs(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS orchestration_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  depends_on_json JSONB NOT NULL DEFAULT '[]',
  spec_json JSONB NOT NULL DEFAULT '{}',
  preferred_dialect TEXT NOT NULL,
  worktree_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  active_dispatch_id TEXT,
  receipt_json JSONB,
  rework_count INT NOT NULL DEFAULT 0,
  max_rework_attempts INT NOT NULL DEFAULT 2,
  auto_merge BOOLEAN NOT NULL DEFAULT FALSE,
  auto_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  requeue_count INT NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  mounted_asset_ids_json JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS rework_count INT NOT NULL DEFAULT 0;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS max_rework_attempts INT NOT NULL DEFAULT 2;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS auto_merge BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS auto_schedule BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS requeue_count INT NOT NULL DEFAULT 0;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS mounted_asset_ids_json JSONB;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS injected_experience_ids_json JSONB;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS distilled_experience_id TEXT;
ALTER TABLE orchestration_tasks ADD COLUMN IF NOT EXISTS disable_experience_injection BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_orchestration_tasks_run_status
  ON orchestration_tasks(run_id, status);

CREATE TABLE IF NOT EXISTS orchestration_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  node_id TEXT,
  agent_dialect TEXT NOT NULL,
  effort TEXT NOT NULL,
  worktree_lease_json JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  liveness TEXT NOT NULL,
  hold_mail_id TEXT,
  hold_expires_at BIGINT,
  keep_open BOOLEAN NOT NULL DEFAULT FALSE,
  follow_up_count INT NOT NULL DEFAULT 0,
  last_output_snippet TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  started_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE orchestration_dispatches DROP CONSTRAINT IF EXISTS orchestration_dispatches_status_check;

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_run_task
  ON orchestration_dispatches(run_id, task_id);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_node_status
  ON orchestration_dispatches(node_id, status);

CREATE TABLE IF NOT EXISTS orchestration_mail (
  mail_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  dispatch_id TEXT,
  task_id TEXT,
  type TEXT NOT NULL,
  from_actor TEXT NOT NULL,
  to_actor TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_mail_run_created
  ON orchestration_mail(run_id, created_at);

CREATE TABLE IF NOT EXISTS orchestration_needs_you (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  mail_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'decision_question',
  title TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options_json JSONB,
  retry_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL,
  resolution TEXT,
  created_at BIGINT NOT NULL,
  resolved_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_orchestration_needs_you_run_status
  ON orchestration_needs_you(run_id, status);
`;

export class PgOrchestrationStore implements IOrchestrationStore {
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> {
    await this.pool.query(PG_ORCHESTRATION_DDL);
  }

  async loadAll(): Promise<OrchestrationPersistedState> {
    const [runsRes, tasksRes, dispatchesRes, mailRes, needsYouRes] =
      await Promise.all([
        this.pool.query(
          "SELECT * FROM orchestration_runs ORDER BY created_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_tasks ORDER BY created_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_dispatches ORDER BY started_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_mail ORDER BY created_at ASC",
        ),
        this.pool.query(
          "SELECT * FROM orchestration_needs_you ORDER BY created_at ASC",
        ),
      ]);

    return {
      runs: runsRes.rows.map(mapRunRow),
      tasks: tasksRes.rows.map(mapTaskRow),
      dispatches: dispatchesRes.rows.map(mapDispatchRow),
      mail: mailRes.rows.map(mapMailRow),
      needsYou: needsYouRes.rows.map(mapNeedsYouRow),
    };
  }

  async saveRunSnapshot(snapshot: PersistedRunSnapshot): Promise<void> {
    const { run, tasks, dispatches, mailbox, needsYou } = snapshot;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `INSERT INTO orchestration_runs (
           run_id, tenant_id, workspace_id, title, goal, repo_root, base_ref,
           status, runtime_mode, rework_count, max_rework_attempts, auto_merge,
           auto_schedule, mounted_asset_ids_json, disable_experience_injection,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17)
         ON CONFLICT (run_id) DO UPDATE SET
           tenant_id = EXCLUDED.tenant_id,
           workspace_id = EXCLUDED.workspace_id,
           title = EXCLUDED.title,
           goal = EXCLUDED.goal,
           repo_root = EXCLUDED.repo_root,
           base_ref = EXCLUDED.base_ref,
           status = EXCLUDED.status,
           runtime_mode = EXCLUDED.runtime_mode,
           rework_count = EXCLUDED.rework_count,
           max_rework_attempts = EXCLUDED.max_rework_attempts,
           auto_merge = EXCLUDED.auto_merge,
           auto_schedule = EXCLUDED.auto_schedule,
           mounted_asset_ids_json = EXCLUDED.mounted_asset_ids_json,
           disable_experience_injection = EXCLUDED.disable_experience_injection,
           updated_at = EXCLUDED.updated_at`,
        [
          run.runId,
          run.tenantId ?? DEFAULT_TENANT_ID,
          run.workspaceId || "workspace-demo",
          run.title,
          run.goal,
          run.repository,
          run.baseBranch,
          run.status,
          run.runtimeMode ?? "live",
          run.reworkCount ?? 0,
          run.maxReworkAttempts ?? 2,
          Boolean(run.autoMerge),
          Boolean(run.autoSchedule),
          run.mountedAssetIds ? JSON.stringify(run.mountedAssetIds) : null,
          Boolean(run.disableExperienceInjection),
          run.createdAt,
          run.updatedAt,
        ],
      );

      if (tasks.length > 0) {
        await client.query(
          "DELETE FROM orchestration_tasks WHERE run_id = $1 AND NOT (task_id = ANY($2::text[]))",
          [run.runId, tasks.map((t) => t.taskId)],
        );
      } else {
        await client.query(
          "DELETE FROM orchestration_tasks WHERE run_id = $1",
          [run.runId],
        );
      }

      for (const t of tasks) {
        await client.query(
          `INSERT INTO orchestration_tasks (
             task_id, run_id, title, depends_on_json, spec_json, preferred_dialect,
             worktree_mode, status, active_dispatch_id, receipt_json,
             rework_count, max_rework_attempts, auto_merge, auto_schedule,
             requeue_count, priority, mounted_asset_ids_json,
             injected_experience_ids_json, distilled_experience_id,
             disable_experience_injection, created_at, updated_at
           ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::jsonb, $19, $20, $21, $22)
           ON CONFLICT (task_id) DO UPDATE SET
             title = EXCLUDED.title,
             depends_on_json = EXCLUDED.depends_on_json,
             spec_json = EXCLUDED.spec_json,
             preferred_dialect = EXCLUDED.preferred_dialect,
             worktree_mode = EXCLUDED.worktree_mode,
             status = EXCLUDED.status,
             active_dispatch_id = EXCLUDED.active_dispatch_id,
             receipt_json = EXCLUDED.receipt_json,
             rework_count = EXCLUDED.rework_count,
             max_rework_attempts = EXCLUDED.max_rework_attempts,
             auto_merge = EXCLUDED.auto_merge,
             auto_schedule = EXCLUDED.auto_schedule,
             requeue_count = EXCLUDED.requeue_count,
             priority = EXCLUDED.priority,
             mounted_asset_ids_json = EXCLUDED.mounted_asset_ids_json,
             injected_experience_ids_json = EXCLUDED.injected_experience_ids_json,
             distilled_experience_id = EXCLUDED.distilled_experience_id,
             disable_experience_injection = EXCLUDED.disable_experience_injection,
             updated_at = EXCLUDED.updated_at`,
          [
            t.taskId,
            t.runId,
            t.title,
            JSON.stringify(t.dependsOn ?? []),
            JSON.stringify({ ...t.spec, team: taskTeam(t) }),
            t.preferredDialect,
            t.worktreeMode,
            t.status,
            t.activeDispatchId ?? null,
            t.receipt ? JSON.stringify(t.receipt) : null,
            t.reworkCount ?? 0,
            t.maxReworkAttempts ?? 2,
            Boolean(t.autoMerge),
            Boolean(t.autoSchedule),
            t.requeueCount ?? 0,
            t.priority ?? "normal",
            t.mountedAssetIds ? JSON.stringify(t.mountedAssetIds) : null,
            t.injectedExperienceIds
              ? JSON.stringify(t.injectedExperienceIds)
              : null,
            t.distilledExperienceId ?? null,
            Boolean(t.disableExperienceInjection),
            t.createdAt,
            t.updatedAt,
          ],
        );
      }

      for (const d of dispatches) {
        const meta: DispatchExtraMetadata = {
          ...dispatchTeam(d),
          ...(d.repoRoot ? { repoRoot: d.repoRoot } : {}),
          ...(d.runtimeMode ? { runtimeMode: d.runtimeMode } : {}),
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
          ...(d.priority ? { priority: d.priority } : {}),
          ...(d.mountedAssetIds ? { mountedAssetIds: d.mountedAssetIds } : {}),
          ...(d.injectedExperienceIds
            ? { injectedExperienceIds: d.injectedExperienceIds }
            : {}),
          ...(d.distilledExperienceId
            ? { distilledExperienceId: d.distilledExperienceId }
            : {}),
          ...(d.disableExperienceInjection
            ? { disableExperienceInjection: true }
            : {}),
          ...(d.reworkAttempt !== undefined
            ? { reworkAttempt: d.reworkAttempt }
            : {}),
        };
        await client.query(
          `INSERT INTO orchestration_dispatches (
             dispatch_id, run_id, task_id, assistant_id, node_id, agent_dialect,
             effort, worktree_lease_json, status, liveness, hold_mail_id,
             hold_expires_at, keep_open, follow_up_count, last_output_snippet,
             metadata_json, started_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18)
           ON CONFLICT (dispatch_id) DO UPDATE SET
             assistant_id = EXCLUDED.assistant_id,
             node_id = EXCLUDED.node_id,
             agent_dialect = EXCLUDED.agent_dialect,
             effort = EXCLUDED.effort,
             worktree_lease_json = EXCLUDED.worktree_lease_json,
             status = EXCLUDED.status,
             liveness = EXCLUDED.liveness,
             hold_mail_id = EXCLUDED.hold_mail_id,
             hold_expires_at = EXCLUDED.hold_expires_at,
             keep_open = EXCLUDED.keep_open,
             follow_up_count = EXCLUDED.follow_up_count,
             last_output_snippet = EXCLUDED.last_output_snippet,
             metadata_json = EXCLUDED.metadata_json,
             updated_at = EXCLUDED.updated_at`,
          [
            d.dispatchId,
            d.runId,
            d.taskId,
            d.assistantId,
            d.nodeId ?? null,
            d.agentDialect,
            d.effort,
            JSON.stringify(d.worktreeLease),
            d.status,
            d.liveness,
            d.holdMailId ?? null,
            d.holdExpiresAt ?? null,
            d.keepOpen,
            d.followUpCount,
            d.lastOutputSnippet ?? null,
            JSON.stringify(meta),
            d.startedAt,
            d.updatedAt,
          ],
        );
      }

      for (const m of mailbox) {
        const meta: MailExtraMetadata = {
          subject: m.subject,
          wakesRecipient: m.wakesRecipient,
          ...(m.replyToMailId ? { replyToMailId: m.replyToMailId } : {}),
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        };
        await client.query(
          `INSERT INTO orchestration_mail (
             mail_id, run_id, dispatch_id, task_id, type, from_actor, to_actor,
             body, metadata_json, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
           ON CONFLICT (mail_id) DO UPDATE SET
             body = EXCLUDED.body,
             metadata_json = EXCLUDED.metadata_json`,
          [
            m.mailId,
            m.runId,
            m.dispatchId ?? null,
            m.taskId ?? null,
            m.type,
            m.from,
            m.to,
            m.body,
            JSON.stringify(meta),
            m.createdAt,
          ],
        );
      }

      for (const ny of needsYou) {
        await client.query(
          `INSERT INTO orchestration_needs_you (
             item_id, run_id, task_id, dispatch_id, mail_id, reason, title,
             question, options_json, retry_allowed, status, resolution, created_at, resolved_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14)
           ON CONFLICT (item_id) DO UPDATE SET
             status = EXCLUDED.status,
             resolution = EXCLUDED.resolution,
             resolved_at = EXCLUDED.resolved_at,
             retry_allowed = EXCLUDED.retry_allowed`,
          [
            ny.itemId,
            ny.runId,
            ny.taskId,
            ny.dispatchId,
            ny.mailId,
            ny.reason,
            ny.title,
            ny.question,
            ny.options ? JSON.stringify(ny.options) : null,
            ny.retryAllowed,
            ny.status,
            ny.resolution ?? null,
            ny.createdAt,
            ny.resolvedAt ?? null,
          ],
        );
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async upsertDispatch(d: PersistedWorkerDispatch): Promise<void> {
    const meta: DispatchExtraMetadata = {
      ...dispatchTeam(d),
      ...(d.repoRoot ? { repoRoot: d.repoRoot } : {}),
      ...(d.runtimeMode ? { runtimeMode: d.runtimeMode } : {}),
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      ...(d.priority ? { priority: d.priority } : {}),
      ...(d.mountedAssetIds ? { mountedAssetIds: d.mountedAssetIds } : {}),
      ...(d.injectedExperienceIds
        ? { injectedExperienceIds: d.injectedExperienceIds }
        : {}),
      ...(d.distilledExperienceId
        ? { distilledExperienceId: d.distilledExperienceId }
        : {}),
      ...(d.disableExperienceInjection
        ? { disableExperienceInjection: true }
        : {}),
      ...(d.reworkAttempt !== undefined
        ? { reworkAttempt: d.reworkAttempt }
        : {}),
    };
    await this.pool.query(
      `INSERT INTO orchestration_dispatches (
         dispatch_id, run_id, task_id, assistant_id, node_id, agent_dialect,
         effort, worktree_lease_json, status, liveness, hold_mail_id,
         hold_expires_at, keep_open, follow_up_count, last_output_snippet,
         metadata_json, started_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18)
       ON CONFLICT (dispatch_id) DO UPDATE SET
         assistant_id = EXCLUDED.assistant_id,
         node_id = EXCLUDED.node_id,
         agent_dialect = EXCLUDED.agent_dialect,
         effort = EXCLUDED.effort,
         worktree_lease_json = EXCLUDED.worktree_lease_json,
         status = EXCLUDED.status,
         liveness = EXCLUDED.liveness,
         hold_mail_id = EXCLUDED.hold_mail_id,
         hold_expires_at = EXCLUDED.hold_expires_at,
         keep_open = EXCLUDED.keep_open,
         follow_up_count = EXCLUDED.follow_up_count,
         last_output_snippet = EXCLUDED.last_output_snippet,
         metadata_json = EXCLUDED.metadata_json,
         updated_at = EXCLUDED.updated_at`,
      [
        d.dispatchId,
        d.runId,
        d.taskId,
        d.assistantId,
        d.nodeId ?? null,
        d.agentDialect,
        d.effort,
        JSON.stringify(d.worktreeLease),
        d.status,
        d.liveness,
        d.holdMailId ?? null,
        d.holdExpiresAt ?? null,
        d.keepOpen,
        d.followUpCount,
        d.lastOutputSnippet ?? null,
        JSON.stringify(meta),
        d.startedAt,
        d.updatedAt,
      ],
    );
  }

  async upsertNode(node: NodeSummary): Promise<void> {
    const now = node.updatedAt ?? Date.now();
    const hostType = normalizeNodeHostType(node.hostType);
    const availability: NodeAvailability =
      node.status === "offline"
        ? "offline"
        : (node.availability ?? "idle_ready");
    await this.pool.query(
      `INSERT INTO execution_nodes (
         node_id, tenant_id, host_type, hostname, status, availability,
         telemetry_json, active_slots, max_slots, capabilities_json,
         repo_roots_json, last_heartbeat_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11::jsonb, $12, $13)
       ON CONFLICT (tenant_id, node_id) DO UPDATE SET
         host_type = EXCLUDED.host_type,
         hostname = EXCLUDED.hostname,
         status = EXCLUDED.status,
         availability = EXCLUDED.availability,
         telemetry_json = EXCLUDED.telemetry_json,
         active_slots = EXCLUDED.active_slots,
         max_slots = EXCLUDED.max_slots,
         capabilities_json = EXCLUDED.capabilities_json,
         repo_roots_json = EXCLUDED.repo_roots_json,
         last_heartbeat_at = EXCLUDED.last_heartbeat_at,
         updated_at = EXCLUDED.updated_at`,
      [
        node.nodeId,
        node.tenantId || DEFAULT_TENANT_ID,
        hostType,
        node.hostname,
        node.status,
        availability,
        node.telemetry ? JSON.stringify(node.telemetry) : null,
        node.activeSlots,
        node.maxSlots,
        JSON.stringify(node.capabilities),
        JSON.stringify(node.repoRoots ?? []),
        node.lastHeartbeatAt,
        now,
      ],
    );
  }

  async markNodeOffline(
    nodeId: string,
    updatedAt = Date.now(),
    tenantId?: string,
  ): Promise<void> {
    if (tenantId) {
      await this.pool.query(
        `UPDATE execution_nodes
         SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = $1
         WHERE node_id = $2 AND tenant_id = $3`,
        [updatedAt, nodeId, tenantId],
      );
    } else {
      await this.pool.query(
        `UPDATE execution_nodes
         SET status = 'offline', availability = 'offline', active_slots = 0, updated_at = $1
         WHERE node_id = $2`,
        [updatedAt, nodeId],
      );
    }
  }

  async listNodes(filter?: ListNodesFilter): Promise<NodeSummary[]> {
    const res = await this.pool.query(
      "SELECT * FROM execution_nodes ORDER BY updated_at DESC",
    );
    return res.rows.map(mapNodeRow).filter((n) => {
      if (filter?.tenantId && !isSameTenant(n.tenantId, filter.tenantId)) {
        return false;
      }
      if (filter?.status && n.status !== filter.status) {
        return false;
      }
      if (filter?.availability && n.availability !== filter.availability) {
        return false;
      }
      return true;
    });
  }

  async close(): Promise<void> {
    // Shared pg.Pool lifecycle is managed by gateway entrypoint.
  }
}
