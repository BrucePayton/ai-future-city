/**
 * Dual-mode (SQLite + PostgreSQL) isomorphic persistence & Hybrid Retrieval store
 * for AIFutureCity Experience Compounding Flywheel (`experience_entries`).
 *
 * Features:
 * - Built-in isomorphic BM25 + Subword Trigram Hashing Vector cosine similarity retriever
 * - Auto-distillation from settled task receipts & rework failure summaries with SHA-256 content fingerprint deduplication
 * - Optional bidirectional sync / delegation to Python `knowledge-service` (`AIFC_KNOWLEDGE_SERVICE_URL`)
 *   with seamless zero-latency fallback to the built-in isomorphic engine
 * - Training Ground evaluation case synthesis (`TrainingExperienceCase[]`)
 * - Cold-start zero pollution (no static mock rows seeded)
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isExperienceStatus,
  type CreateExperienceInput,
  type DistillExperienceInput,
  type ExperienceEntry,
  type ExperienceHitFeedbackInput,
  type ExperienceSearchHit,
  type ExperienceSearchQuery,
  type ExperienceStatus,
  type ListExperiencesFilter,
  type TrainingExperienceCase,
  type UpdateExperienceInput,
} from "@aifc/protocol";
import type { Pool } from "pg";

import { isSameTenant } from "../server/auth-middleware.js";
import { DEFAULT_TENANT_ID } from "./client.js";

export class ExperienceStoreValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(
    message: string,
    code = "INVALID_EXPERIENCE_INPUT",
    statusCode = 400,
  ) {
    super(message);
    this.name = "ExperienceStoreValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ExperienceStoreOptions {
  /** Optional Python `knowledge-service` base URL (e.g. `http://127.0.0.1:8011`). */
  knowledgeServiceUrl?: string;
  /** HTTP timeout in milliseconds when syncing/delegating to `knowledge-service`. */
  remoteTimeoutMs?: number;
}

export interface IExperienceStore {
  init(): Promise<void>;
  listExperiences(
    filter?: ListExperiencesFilter & { requesterTenantId?: string },
  ): Promise<{ items: ExperienceEntry[]; total: number }>;
  getExperience(
    id: string,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry | undefined>;
  createExperience(input: CreateExperienceInput): Promise<ExperienceEntry>;
  updateExperience(
    id: string,
    input: UpdateExperienceInput,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry>;
  deleteExperience(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean; status?: ExperienceStatus }>;
  distill(
    input: DistillExperienceInput,
  ): Promise<{ entry: ExperienceEntry; deduplicated: boolean }>;
  search(query: ExperienceSearchQuery): Promise<ExperienceSearchHit[]>;
  recordHit(
    id: string,
    feedback?: ExperienceHitFeedbackInput,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry>;
  buildTrainingCases(params?: {
    tenantId?: string;
    dialect?: string;
    limit?: number;
  }): Promise<TrainingExperienceCase[]>;
  close(): void | Promise<void>;
}

const VECTOR_DIM = 256;
const ASCII_TOKEN_RE = /[a-z0-9_./:-]+/g;
const SUBTOKEN_SPLIT_RE = /[_./:-]+/;
const CAMEL_BOUNDARY_RE = /([a-z0-9])([A-Z])/g;
const CJK_SEQ_RE = /[\u4e00-\u9fff]+/g;

/**
 * Deterministic 32-bit FNV-1a hash (bit-for-bit isomorphic with Python `knowledge-service/store.py`).
 */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  const bytes = Buffer.from(text, "utf8");
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Tokenizes mixed English/code identifiers and CJK characters/bigrams for Okapi BM25.
 */
export function tokenizeLexical(text: string): string[] {
  if (!text) return [];
  const expanded = text.replace(CAMEL_BOUNDARY_RE, "$1 $2").toLowerCase();
  const tokens: string[] = [];

  for (const match of expanded.matchAll(ASCII_TOKEN_RE)) {
    const raw = match[0].replace(/^[._/:-]+|[._/:-]+$/g, "");
    if (!raw) continue;
    tokens.push(raw);
    if (/[_./:-]/.test(raw)) {
      for (const part of raw.split(SUBTOKEN_SPLIT_RE)) {
        if (part.length >= 2 && part !== raw) {
          tokens.push(part);
        }
      }
    }
  }

  for (const cjkMatch of expanded.matchAll(CJK_SEQ_RE)) {
    const seq = cjkMatch[0];
    for (let i = 0; i < seq.length; i += 1) {
      tokens.push(seq[i]!);
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      tokens.push(seq.slice(i, i + 2));
    }
  }

  return tokens;
}

/**
 * Builds an L2-normalized dense vector via signed subword (char 2/3-gram + word) feature hashing.
 */
export function buildSubwordVector(
  text: string,
  dim = VECTOR_DIM,
): Float64Array {
  const vec = new Float64Array(dim);
  if (!text) return vec;

  const expanded = text.replace(CAMEL_BOUNDARY_RE, "$1 $2").toLowerCase();
  const features: Array<[string, number]> = [];

  for (const match of expanded.matchAll(ASCII_TOKEN_RE)) {
    const word = match[0].replace(/^[._/:-]+|[._/:-]+$/g, "");
    if (!word) continue;
    features.push([`w:${word}`, 1.5]);
    const padded = `^${word}$`;
    for (let i = 0; i <= padded.length - 3; i += 1) {
      features.push([`g3:${padded.slice(i, i + 3)}`, 1.0]);
    }
  }

  for (const cjkMatch of expanded.matchAll(CJK_SEQ_RE)) {
    const seq = cjkMatch[0];
    for (let i = 0; i < seq.length; i += 1) {
      features.push([`c1:${seq[i]!}`, 0.8]);
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      features.push([`c2:${seq.slice(i, i + 2)}`, 1.4]);
    }
    for (let i = 0; i < seq.length - 2; i += 1) {
      features.push([`c3:${seq.slice(i, i + 3)}`, 1.2]);
    }
  }

  if (features.length === 0) return vec;

  for (const [feat, weight] of features) {
    const h = fnv1a32(feat);
    const bucket = h % dim;
    const sign = ((h >>> 16) & 1) === 0 ? 1.0 : -1.0;
    vec[bucket] += sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    normSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(normSq);
  if (norm > 1e-12) {
    for (let i = 0; i < dim; i += 1) {
      vec[i] /= norm;
    }
  }
  return vec;
}

export function cosineSimilarity(a: Float64Array, b: Float64Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
  }
  return Math.max(0, Math.min(1, dot));
}

export function normalizeRepoName(repo?: string): string {
  if (!repo) return "*";
  const cleaned = repo.trim().replace(/\/+$/, "");
  if (!cleaned || cleaned === "*") return "*";
  const lastSlash = cleaned.lastIndexOf("/");
  return (lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : cleaned).toLowerCase();
}

export function repoMatches(
  entryRepoPattern: string,
  queryRepo?: string,
): boolean {
  if (!queryRepo || !queryRepo.trim() || queryRepo.trim() === "*") {
    return true;
  }
  const pattern = (entryRepoPattern || "*").trim();
  if (!pattern || pattern === "*") {
    return true;
  }
  const normPattern = normalizeRepoName(pattern);
  const normQuery = normalizeRepoName(queryRepo);
  return (
    normPattern === normQuery ||
    queryRepo.toLowerCase().includes(normPattern) ||
    pattern.toLowerCase().includes(normQuery)
  );
}

export function computeExperienceFingerprint(
  tenantId: string,
  repoPattern: string,
  title: string,
  rootCause: string,
): string {
  const normTitle = title.trim().toLowerCase().replace(/\s+/g, " ");
  const normCause = rootCause.trim().toLowerCase().replace(/\s+/g, " ");
  const normRepo = normalizeRepoName(repoPattern);
  return createHash("sha256")
    .update(`${tenantId}|${normRepo}|${normTitle}|${normCause}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function normalizeStringArray(raw: unknown, fieldName: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new ExperienceStoreValidationError(
      `${fieldName} must be an array of strings`,
      "INVALID_EXPERIENCE_INPUT",
      400,
    );
  }
  return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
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

function mapExperienceRow(row: Record<string, unknown>): ExperienceEntry {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id || DEFAULT_TENANT_ID),
    repoPattern: String(row.repo_pattern || "*"),
    dialect: String(row.dialect || "*"),
    title: String(row.title || ""),
    rootCause: String(row.root_cause || ""),
    solution: String(row.solution || ""),
    pitfalls: parseJsonValue<string[]>(row.pitfalls_json, []),
    tags: parseJsonValue<string[]>(row.tags_json, []),
    ...(row.source_run_id ? { sourceRunId: String(row.source_run_id) } : {}),
    ...(row.source_task_id ? { sourceTaskId: String(row.source_task_id) } : {}),
    ...(row.source_dispatch_id
      ? { sourceDispatchId: String(row.source_dispatch_id) }
      : {}),
    ...(row.commit_sha ? { commitSha: String(row.commit_sha) } : {}),
    reworkRecovered: toBoolean(row.rework_recovered, false),
    hitCount: Math.max(0, Math.trunc(toNumber(row.hit_count, 0))),
    helpfulScore: Number(toNumber(row.helpful_score, 1.0).toFixed(4)),
    status: (isExperienceStatus(row.status)
      ? row.status
      : "active") as ExperienceStatus,
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

function inferDomainTags(params: {
  title: string;
  target?: string;
  changedFiles?: string[];
  repoPattern: string;
  dialect: string;
  reworkRecovered: boolean;
  explicitTags?: string[];
}): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const addTag = (raw: string) => {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      tags.push(cleaned);
    }
  };

  for (const t of params.explicitTags ?? []) {
    if (typeof t === "string") addTag(t);
  }
  if (params.reworkRecovered) {
    addTag("rework-recovered");
  }

  const hay =
    `${params.title} ${params.target ?? ""} ${(params.changedFiles ?? []).join(" ")}`.toLowerCase();
  const keywordMap: Array<[string, string[]]> = [
    ["protocol", ["packages/protocol", "protocol", "contract", "契约"]],
    ["gateway", ["backend/gateway", "gateway", "http-server", "网关", "路由"]],
    ["orchestration", ["orchestrat", "worktree", "dispatch", "lease", "编排"]],
    [
      "python-ai",
      [
        "backend/services",
        ".py",
        "fastapi",
        "knowledge-service",
        "recommendation-service",
      ],
    ],
    ["database", ["sqlite", "postgres", "schema.sql", "sql", "持久化"]],
    ["frontend", ["src/app", ".tsx", "dashboard", "workspace", "前端"]],
    ["security", ["auth", "jwt", "sandbox", "cors", "鉴权", "沙箱"]],
  ];
  for (const [tagName, markers] of keywordMap) {
    if (markers.some((m) => hay.includes(m))) {
      addTag(tagName);
    }
  }

  const normRepo = normalizeRepoName(params.repoPattern);
  if (normRepo && normRepo !== "*") {
    addTag(normRepo);
  }
  if (params.dialect && params.dialect !== "*") {
    addTag(params.dialect);
  }
  return tags.slice(0, 10);
}

export function distillStructuredFields(input: DistillExperienceInput): {
  title: string;
  rootCause: string;
  solution: string;
  pitfalls: string[];
  tags: string[];
  reworkRecovered: boolean;
  repoPattern: string;
  dialect: string;
} {
  const taskTitle =
    typeof input.taskTitle === "string" ? input.taskTitle.trim() : "";
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!taskTitle || !summary) {
    throw new ExperienceStoreValidationError(
      "taskTitle and summary are required to distill an experience entry",
      "INVALID_DISTILL_INPUT",
      400,
    );
  }

  const taskTarget =
    typeof input.taskTarget === "string" ? input.taskTarget.trim() : "";
  const changedFiles = (input.changedFiles ?? [])
    .map((f) => String(f).trim())
    .filter(Boolean);
  const gateCommand =
    typeof input.gateCommand === "string" ? input.gateCommand.trim() : "";
  const reworkCount = Math.max(0, Math.trunc(input.reworkCount ?? 0));
  const prevFailure =
    typeof input.previousFailureSummary === "string"
      ? input.previousFailureSummary.trim()
      : "";
  const memoryRule =
    typeof input.memoryRuleExtracted === "string"
      ? input.memoryRuleExtracted.trim()
      : "";
  const rawRepo =
    typeof input.repoPattern === "string" && input.repoPattern.trim()
      ? input.repoPattern.trim()
      : "*";
  const repoPattern =
    rawRepo === "*" ? "*" : normalizeRepoName(rawRepo) || rawRepo;
  const dialect =
    typeof input.dialect === "string" && input.dialect.trim()
      ? input.dialect.trim()
      : "*";

  const reworkRecovered = reworkCount > 0 || Boolean(prevFailure);

  let rootCause: string;
  if (prevFailure) {
    const lines = prevFailure
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .filter(
        (ln) =>
          ln &&
          !ln.startsWith("[AUTO-QA REWORK") &&
          !ln.startsWith("Previous Dispatch:"),
      );
    const prioritized = [
      ...lines.filter(
        (ln) =>
          ln.startsWith("Failure Summary:") || ln.startsWith("Blockers:"),
      ),
      ...lines.filter(
        (ln) =>
          !ln.startsWith("Failure Summary:") && !ln.startsWith("Blockers:"),
      ),
    ];
    rootCause = (
      prioritized.length > 0 ? prioritized.slice(0, 4).join("; ") : prevFailure
    ).slice(0, 400);
  } else if (memoryRule) {
    rootCause = `Key engineering guardrail required during '${taskTitle}': ${memoryRule.slice(0, 300)}`;
  } else if (taskTarget) {
    rootCause = `Implementation & verification constraints on target (${taskTarget.slice(0, 240)})`;
  } else {
    rootCause = `Quality gate and contract verification requirements for '${taskTitle}'`;
  }

  const solutionParts: string[] = [summary];
  if (memoryRule && !summary.includes(memoryRule)) {
    solutionParts.push(`Rule: ${memoryRule}`);
  }
  if (changedFiles.length > 0) {
    const preview = changedFiles.slice(0, 5).join(", ");
    const suffix =
      changedFiles.length > 5 ? ` (+${changedFiles.length - 5} more)` : "";
    solutionParts.push(`Verified files: ${preview}${suffix}`);
  }
  if (gateCommand) {
    solutionParts.push(`Passing gate: \`${gateCommand}\``);
  }
  const solution = solutionParts.join(" | ");

  const rawPitfalls: string[] = [];
  if (memoryRule) {
    rawPitfalls.push(memoryRule);
  }
  if (prevFailure) {
    const compact = rootCause.replace(/\s+/g, " ").trim();
    rawPitfalls.push(`Prevent repeat QA failure: ${compact.slice(0, 220)}`);
  }
  if (gateCommand) {
    rawPitfalls.push(
      `Always run and pass \`${gateCommand}\` before marking worker_done.`,
    );
  }
  if (rawPitfalls.length === 0) {
    rawPitfalls.push(
      `Verify contract and file boundaries for ${taskTitle} before completion.`,
    );
  }

  const seenPitfalls = new Set<string>();
  const pitfalls: string[] = [];
  for (const p of rawPitfalls) {
    const key = p.trim().toLowerCase();
    if (key && !seenPitfalls.has(key)) {
      seenPitfalls.add(key);
      pitfalls.push(p.trim());
    }
  }

  const title =
    reworkRecovered && !taskTitle.toLowerCase().startsWith("[rework")
      ? `[Rework Guardrail] ${taskTitle}`
      : taskTitle;

  const tags = inferDomainTags({
    title: taskTitle,
    target: taskTarget,
    changedFiles,
    repoPattern,
    dialect,
    reworkRecovered,
    explicitTags: input.tags,
  });

  return {
    title,
    rootCause,
    solution,
    pitfalls,
    tags,
    reworkRecovered,
    repoPattern,
    dialect,
  };
}

function buildValidatedExperienceEntry(
  input: CreateExperienceInput,
): ExperienceEntry {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const rootCause =
    typeof input.rootCause === "string" ? input.rootCause.trim() : "";
  const solution =
    typeof input.solution === "string" ? input.solution.trim() : "";
  if (!title || !rootCause || !solution) {
    throw new ExperienceStoreValidationError(
      "title, rootCause, and solution are required for ExperienceEntry",
      "INVALID_EXPERIENCE_INPUT",
      400,
    );
  }

  const status = input.status ?? "active";
  if (!isExperienceStatus(status)) {
    throw new ExperienceStoreValidationError(
      `Invalid experience status "${String(status)}"`,
      "INVALID_EXPERIENCE_INPUT",
      400,
    );
  }

  const pitfalls = normalizeStringArray(input.pitfalls, "pitfalls");
  const tags = normalizeStringArray(input.tags, "tags");
  const reworkRecovered = Boolean(input.reworkRecovered);
  const defaultHelpful = reworkRecovered ? 1.5 : 1.0;
  const rawHelpful =
    typeof input.helpfulScore === "number" && Number.isFinite(input.helpfulScore)
      ? input.helpfulScore
      : defaultHelpful;
  const helpfulScore = Number(
    Math.max(0.1, Math.min(5.0, rawHelpful)).toFixed(4),
  );
  const hitCount =
    typeof input.hitCount === "number" && Number.isFinite(input.hitCount)
      ? Math.max(0, Math.trunc(input.hitCount))
      : 0;
  const now = Date.now();
  const rawRepo =
    typeof input.repoPattern === "string" && input.repoPattern.trim()
      ? input.repoPattern.trim()
      : "*";

  return {
    id:
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : `exp_${randomUUID().slice(0, 12)}`,
    tenantId:
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID,
    repoPattern: rawRepo === "*" ? "*" : normalizeRepoName(rawRepo) || rawRepo,
    dialect:
      typeof input.dialect === "string" && input.dialect.trim()
        ? input.dialect.trim()
        : "*",
    title,
    rootCause,
    solution,
    pitfalls,
    tags,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId.trim() } : {}),
    ...(input.sourceTaskId ? { sourceTaskId: input.sourceTaskId.trim() } : {}),
    ...(input.sourceDispatchId
      ? { sourceDispatchId: input.sourceDispatchId.trim() }
      : {}),
    ...(input.commitSha ? { commitSha: input.commitSha.trim() } : {}),
    reworkRecovered,
    hitCount,
    helpfulScore,
    status,
    createdAt: now,
    updatedAt: now,
  };
}

function mergeUpdatedExperience(
  existing: ExperienceEntry,
  patch: UpdateExperienceInput,
  requesterTenantId?: string,
): ExperienceEntry {
  if (
    requesterTenantId &&
    !isSameTenant(existing.tenantId, requesterTenantId)
  ) {
    throw new ExperienceStoreValidationError(
      "Cross-tenant modification of experience entry is forbidden",
      "FORBIDDEN",
      403,
    );
  }

  const status = patch.status !== undefined ? patch.status : existing.status;
  if (!isExperienceStatus(status)) {
    throw new ExperienceStoreValidationError(
      `Invalid experience status "${String(status)}"`,
      "INVALID_EXPERIENCE_INPUT",
      400,
    );
  }

  const title =
    patch.title !== undefined ? patch.title.trim() : existing.title;
  const rootCause =
    patch.rootCause !== undefined ? patch.rootCause.trim() : existing.rootCause;
  const solution =
    patch.solution !== undefined ? patch.solution.trim() : existing.solution;
  if (!title || !rootCause || !solution) {
    throw new ExperienceStoreValidationError(
      "title, rootCause, and solution cannot be empty",
      "INVALID_EXPERIENCE_INPUT",
      400,
    );
  }

  const rawRepo =
    patch.repoPattern !== undefined
      ? patch.repoPattern.trim() || "*"
      : existing.repoPattern;
  const repoPattern =
    rawRepo === "*" ? "*" : normalizeRepoName(rawRepo) || rawRepo;
  const dialect =
    patch.dialect !== undefined
      ? patch.dialect.trim() || "*"
      : existing.dialect;
  const pitfalls =
    patch.pitfalls !== undefined
      ? normalizeStringArray(patch.pitfalls, "pitfalls")
      : existing.pitfalls;
  const tags =
    patch.tags !== undefined
      ? normalizeStringArray(patch.tags, "tags")
      : existing.tags;
  const reworkRecovered =
    patch.reworkRecovered !== undefined
      ? Boolean(patch.reworkRecovered)
      : existing.reworkRecovered;
  const helpfulScore =
    patch.helpfulScore !== undefined && Number.isFinite(patch.helpfulScore)
      ? Number(Math.max(0.1, Math.min(5.0, patch.helpfulScore)).toFixed(4))
      : existing.helpfulScore;

  return {
    ...existing,
    repoPattern,
    dialect,
    title,
    rootCause,
    solution,
    pitfalls,
    tags,
    reworkRecovered,
    helpfulScore,
    status,
    updatedAt: Date.now(),
  };
}

function filterAndPaginateExperiences(
  items: ExperienceEntry[],
  filter?: ListExperiencesFilter & { requesterTenantId?: string },
): { items: ExperienceEntry[]; total: number } {
  const searchLower = filter?.search?.trim().toLowerCase();
  const tagLower = filter?.tag?.trim().toLowerCase();
  const dialectLower = filter?.dialect?.trim().toLowerCase();

  const filtered = items.filter((item) => {
    if (
      filter?.requesterTenantId &&
      !isSameTenant(item.tenantId, filter.requesterTenantId)
    ) {
      return false;
    }
    if (filter?.tenantId && !isSameTenant(item.tenantId, filter.tenantId)) {
      return false;
    }
    if (filter?.status && item.status !== filter.status) {
      return false;
    }
    if (filter?.reworkOnly && !item.reworkRecovered) {
      return false;
    }
    if (filter?.repo && !repoMatches(item.repoPattern, filter.repo)) {
      return false;
    }
    if (
      dialectLower &&
      item.dialect.toLowerCase() !== dialectLower &&
      item.dialect !== "*"
    ) {
      return false;
    }
    if (tagLower && !item.tags.some((t) => t.toLowerCase() === tagLower)) {
      return false;
    }
    if (searchLower) {
      const hay =
        `${item.title} ${item.rootCause} ${item.solution} ${item.pitfalls.join(" ")} ${item.tags.join(" ")}`.toLowerCase();
      if (!hay.includes(searchLower)) {
        return false;
      }
    }
    return true;
  });

  const total = filtered.length;
  const offset = Math.max(0, filter?.offset ?? 0);
  const limit =
    filter?.limit !== undefined && filter.limit > 0
      ? filter.limit
      : Math.max(total, 50);

  return {
    items: filtered.slice(offset, offset + limit),
    total,
  };
}

/**
 * Built-in TypeScript isomorphic BM25 + Subword Trigram Hashing Vector hybrid ranker.
 */
export function rankHybridExperiences(
  entries: ExperienceEntry[],
  searchQuery: ExperienceSearchQuery,
): ExperienceSearchHit[] {
  const cleanQuery = (searchQuery.query ?? "").trim();
  if (!cleanQuery) return [];

  const targetStatus = searchQuery.status ?? "active";
  const candidates = entries.filter((entry) => {
    if (
      searchQuery.tenantId &&
      !isSameTenant(entry.tenantId, searchQuery.tenantId)
    ) {
      return false;
    }
    if (targetStatus && entry.status !== targetStatus) {
      return false;
    }
    if (searchQuery.reworkOnly && !entry.reworkRecovered) {
      return false;
    }
    if (searchQuery.repo && !repoMatches(entry.repoPattern, searchQuery.repo)) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) return [];

  const qTokens = [...new Set(tokenizeLexical(cleanQuery))];
  const qVec = buildSubwordVector(cleanQuery);

  const docTokensList: string[][] = [];
  const docTfList: Array<Map<string, number>> = [];
  const docTexts: string[] = [];
  const df = new Map<string, number>();

  for (const entry of candidates) {
    const docText = [
      entry.title,
      entry.title,
      entry.tags.join(" "),
      entry.tags.join(" "),
      entry.rootCause,
      entry.solution,
      entry.pitfalls.join(" "),
    ].join(" ");
    docTexts.push(docText);
    const toks = tokenizeLexical(docText);
    docTokensList.push(toks);
    const tf = new Map<string, number>();
    for (const tok of toks) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    docTfList.push(tf);
    for (const tok of tf.keys()) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
  }

  const nDocs = candidates.length;
  const totalLen = docTokensList.reduce((acc, t) => acc + t.length, 0);
  const avgDl = Math.max(1.0, totalLen / nDocs);
  const k1 = 1.5;
  const b = 0.75;

  const queryTags = new Set(
    (searchQuery.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  );
  const dialectLower = searchQuery.dialect?.trim().toLowerCase();
  const minScore = searchQuery.minScore ?? 0.12;

  const hits: ExperienceSearchHit[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i]!;
    const tf = docTfList[i]!;
    const dl = docTokensList[i]!.length;

    let bm25Raw = 0;
    const matchedTerms: string[] = [];
    for (const qTok of qTokens) {
      const freq = tf.get(qTok) ?? 0;
      if (freq <= 0) continue;
      matchedTerms.push(qTok);
      const docFreq = df.get(qTok) ?? 0;
      const idf = Math.log(1.0 + (nDocs - docFreq + 0.5) / (docFreq + 0.5));
      const denom = freq + k1 * (1.0 - b + b * (dl / avgDl));
      bm25Raw += idf * ((freq * (k1 + 1.0)) / Math.max(1e-9, denom));
    }

    const bm25Norm = bm25Raw > 0 ? bm25Raw / (bm25Raw + 2.6) : 0;
    const docVec = buildSubwordVector(docTexts[i]!);
    const vecSim = cosineSimilarity(qVec, docVec);

    if (bm25Raw <= 0 && vecSim < 0.2) {
      continue;
    }

    const textScore = 0.62 * bm25Norm + 0.38 * vecSim;
    const matchReasons: string[] = [];
    if (bm25Norm > 0) {
      matchReasons.push(
        `BM25 lexical match (${matchedTerms.slice(0, 4).join(", ")})`,
      );
    }
    if (vecSim >= 0.15) {
      matchReasons.push(`Subword vector similarity (cos=${vecSim.toFixed(2)})`);
    }

    let boost = 0;
    if (
      searchQuery.repo &&
      entry.repoPattern !== "*" &&
      repoMatches(entry.repoPattern, searchQuery.repo)
    ) {
      boost += 0.08;
      matchReasons.push(`Repo match (${entry.repoPattern})`);
    }
    if (dialectLower) {
      const entryDialect = entry.dialect.toLowerCase();
      if (entryDialect === dialectLower) {
        boost += 0.07;
        matchReasons.push(`Dialect match (${entry.dialect})`);
      } else if (entryDialect === "*") {
        boost += 0.03;
      }
    }
    if (queryTags.size > 0) {
      const overlap = entry.tags.filter((t) => queryTags.has(t.toLowerCase()));
      if (overlap.length > 0) {
        boost += 0.05;
        matchReasons.push(`Tag match (${overlap.join(", ")})`);
      }
    }
    if (entry.reworkRecovered) {
      boost += 0.05;
      matchReasons.push("Rework-recovered high-value case");
    }
    const helpfulDelta = Math.max(0, entry.helpfulScore - 1.0);
    if (helpfulDelta > 0) {
      boost += Math.min(0.05, helpfulDelta * 0.025);
    }

    const score = Number(Math.min(1.0, textScore * 0.78 + boost).toFixed(4));
    if (score < minScore) continue;

    hits.push({
      entry,
      score,
      matchReasons,
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.reworkRecovered !== b.entry.reworkRecovered) {
      return a.entry.reworkRecovered ? -1 : 1;
    }
    if (b.entry.helpfulScore !== a.entry.helpfulScore) {
      return b.entry.helpfulScore - a.entry.helpfulScore;
    }
    return b.entry.updatedAt - a.entry.updatedAt;
  });

  const topK = Math.max(1, searchQuery.topK ?? 5);
  return hits.slice(0, topK);
}

function synthesizeTrainingCases(
  entries: ExperienceEntry[],
  params?: { tenantId?: string; dialect?: string; limit?: number },
): TrainingExperienceCase[] {
  const dialectLower = params?.dialect?.trim().toLowerCase();
  const active = entries.filter((e) => {
    if (e.status !== "active") return false;
    if (params?.tenantId && !isSameTenant(e.tenantId, params.tenantId)) {
      return false;
    }
    if (
      dialectLower &&
      e.dialect.toLowerCase() !== dialectLower &&
      e.dialect !== "*"
    ) {
      return false;
    }
    return true;
  });

  active.sort((a, b) => {
    if (a.reworkRecovered !== b.reworkRecovered) {
      return a.reworkRecovered ? -1 : 1;
    }
    if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
    if (b.helpfulScore !== a.helpfulScore) {
      return b.helpfulScore - a.helpfulScore;
    }
    return b.updatedAt - a.updatedAt;
  });

  const limit = Math.max(1, params?.limit ?? 20);
  return active.slice(0, limit).map((entry) => ({
    caseId: `case_${entry.id}`,
    experienceId: entry.id,
    title: entry.title,
    scenarioPrompt: [
      `[实战防坑演练 · ${entry.repoPattern}] 请针对以下真实工程案例给出修复实现要点与门禁自证方案，确保不触发历史返修陷阱：`,
      `任务场景：${entry.title}`,
      `历史失败/防坑背景：${entry.rootCause}`,
    ].join("\n"),
    expectedPitfallsToAvoid:
      entry.pitfalls.length > 0 ? [...entry.pitfalls] : [entry.rootCause],
    referenceSolution: entry.solution,
    dialect: entry.dialect,
    reworkRecovered: entry.reworkRecovered,
  }));
}

async function tryCallKnowledgeService<T>(
  baseUrl: string | undefined,
  path: string,
  init: RequestInit,
  timeoutMs = 1500,
): Promise<T | null> {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const res = await fetch(`${trimmed}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function computeNextHitStats(
  existing: ExperienceEntry,
  feedback?: ExperienceHitFeedbackInput,
): { hitCount: number; helpfulScore: number } {
  let delta = 0;
  if (
    feedback?.deltaScore !== undefined &&
    Number.isFinite(feedback.deltaScore)
  ) {
    delta = feedback.deltaScore;
  } else if (feedback?.helpful === true) {
    delta = 0.1;
  } else if (feedback?.helpful === false) {
    delta = -0.1;
  }
  const helpfulScore = Number(
    Math.max(0.1, Math.min(5.0, existing.helpfulScore + delta)).toFixed(4),
  );
  return {
    hitCount: existing.hitCount + 1,
    helpfulScore,
  };
}

// ============================================================================
// 1. SQLite Implementation (`node:sqlite` DatabaseSync)
// ============================================================================

const SQLITE_EXPERIENCE_DDL = `
CREATE TABLE IF NOT EXISTS experience_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  repo_pattern TEXT NOT NULL DEFAULT '*',
  dialect TEXT NOT NULL DEFAULT '*',
  title TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  solution TEXT NOT NULL,
  pitfalls_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  source_run_id TEXT,
  source_task_id TEXT,
  source_dispatch_id TEXT,
  commit_sha TEXT,
  rework_recovered INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  helpful_score REAL NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'active',
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_entries_tenant_status
  ON experience_entries(tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_experience_entries_tenant_fingerprint
  ON experience_entries(tenant_id, fingerprint);
`;

export class SqliteExperienceStore implements IExperienceStore {
  private readonly db: DatabaseSync;
  private readonly knowledgeServiceUrl?: string;
  private readonly remoteTimeoutMs: number;
  private closed = false;

  constructor(
    dbPath = process.env.AIFC_EXPERIENCE_SQLITE_PATH ?? "data/experience.sqlite",
    options?: ExperienceStoreOptions,
  ) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(SQLITE_EXPERIENCE_DDL);
    this.knowledgeServiceUrl =
      options?.knowledgeServiceUrl ??
      (process.env.AIFC_KNOWLEDGE_SERVICE_URL?.trim() || undefined);
    this.remoteTimeoutMs = options?.remoteTimeoutMs ?? 1500;
  }

  async init(): Promise<void> {
    // Initialized synchronously in constructor.
  }

  private loadAllLocal(): ExperienceEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM experience_entries ORDER BY updated_at DESC")
      .all();
    return rows.map(mapExperienceRow);
  }

  private upsertLocal(entry: ExperienceEntry): void {
    const fingerprint = computeExperienceFingerprint(
      entry.tenantId,
      entry.repoPattern,
      entry.title,
      entry.rootCause,
    );
    this.db
      .prepare(
        `INSERT INTO experience_entries (
           id, tenant_id, repo_pattern, dialect, title, root_cause, solution,
           pitfalls_json, tags_json, source_run_id, source_task_id,
           source_dispatch_id, commit_sha, rework_recovered, hit_count,
           helpful_score, status, fingerprint, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           repo_pattern = excluded.repo_pattern,
           dialect = excluded.dialect,
           title = excluded.title,
           root_cause = excluded.root_cause,
           solution = excluded.solution,
           pitfalls_json = excluded.pitfalls_json,
           tags_json = excluded.tags_json,
           source_run_id = COALESCE(excluded.source_run_id, experience_entries.source_run_id),
           source_task_id = COALESCE(excluded.source_task_id, experience_entries.source_task_id),
           source_dispatch_id = COALESCE(excluded.source_dispatch_id, experience_entries.source_dispatch_id),
           commit_sha = COALESCE(excluded.commit_sha, experience_entries.commit_sha),
           rework_recovered = excluded.rework_recovered,
           hit_count = excluded.hit_count,
           helpful_score = excluded.helpful_score,
           status = excluded.status,
           fingerprint = excluded.fingerprint,
           updated_at = excluded.updated_at`,
      )
      .run(
        entry.id,
        entry.tenantId,
        entry.repoPattern,
        entry.dialect,
        entry.title,
        entry.rootCause,
        entry.solution,
        JSON.stringify(entry.pitfalls),
        JSON.stringify(entry.tags),
        entry.sourceRunId ?? null,
        entry.sourceTaskId ?? null,
        entry.sourceDispatchId ?? null,
        entry.commitSha ?? null,
        entry.reworkRecovered ? 1 : 0,
        entry.hitCount,
        entry.helpfulScore,
        entry.status,
        fingerprint,
        entry.createdAt,
        entry.updatedAt,
      );
  }

  async listExperiences(
    filter?: ListExperiencesFilter & { requesterTenantId?: string },
  ): Promise<{ items: ExperienceEntry[]; total: number }> {
    return filterAndPaginateExperiences(this.loadAllLocal(), filter);
  }

  async getExperience(
    id: string,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry | undefined> {
    const rows = this.db
      .prepare("SELECT * FROM experience_entries WHERE id = ?")
      .all(id);
    if (rows.length === 0) return undefined;
    const entry = mapExperienceRow(rows[0]!);
    if (
      requesterTenantId &&
      !isSameTenant(entry.tenantId, requesterTenantId)
    ) {
      return undefined;
    }
    return entry;
  }

  async createExperience(input: CreateExperienceInput): Promise<ExperienceEntry> {
    const entry = buildValidatedExperienceEntry(input);
    this.upsertLocal(entry);
    void tryCallKnowledgeService(
      this.knowledgeServiceUrl,
      "/experience",
      { method: "POST", body: JSON.stringify(entry) },
      this.remoteTimeoutMs,
    );
    return entry;
  }

  async updateExperience(
    id: string,
    input: UpdateExperienceInput,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry> {
    const rows = this.db
      .prepare("SELECT * FROM experience_entries WHERE id = ?")
      .all(id);
    if (rows.length === 0) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const existing = mapExperienceRow(rows[0]!);
    const updated = mergeUpdatedExperience(existing, input, requesterTenantId);
    this.upsertLocal(updated);
    void tryCallKnowledgeService(
      this.knowledgeServiceUrl,
      `/experience/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(input) },
      this.remoteTimeoutMs,
    );
    return updated;
  }

  async deleteExperience(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean; status?: ExperienceStatus }> {
    const rows = this.db
      .prepare("SELECT * FROM experience_entries WHERE id = ?")
      .all(id);
    if (rows.length === 0) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const existing = mapExperienceRow(rows[0]!);
    if (
      options?.requesterTenantId &&
      !isSameTenant(existing.tenantId, options.requesterTenantId)
    ) {
      throw new ExperienceStoreValidationError(
        "Cross-tenant deletion of experience entry is forbidden",
        "FORBIDDEN",
        403,
      );
    }
    if (options?.hard) {
      this.db.prepare("DELETE FROM experience_entries WHERE id = ?").run(id);
      void tryCallKnowledgeService(
        this.knowledgeServiceUrl,
        `/experience/${encodeURIComponent(id)}?hard=true`,
        { method: "DELETE" },
        this.remoteTimeoutMs,
      );
      return { id, deleted: true };
    }
    this.db
      .prepare(
        "UPDATE experience_entries SET status = 'archived', updated_at = ? WHERE id = ?",
      )
      .run(Date.now(), id);
    void tryCallKnowledgeService(
      this.knowledgeServiceUrl,
      `/experience/${encodeURIComponent(id)}`,
      { method: "DELETE" },
      this.remoteTimeoutMs,
    );
    return { id, deleted: false, status: "archived" };
  }

  async distill(
    input: DistillExperienceInput,
  ): Promise<{ entry: ExperienceEntry; deduplicated: boolean }> {
    const tenantId =
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID;

    // Validate required fields locally first (guarantees deterministic 400/422 handling)
    const distilled = distillStructuredFields(input);

    // Optional delegation to Python `knowledge-service` with local SQLite mirror
    const remoteRes = await tryCallKnowledgeService<{
      ok?: boolean;
      entry?: ExperienceEntry;
      deduplicated?: boolean;
    }>(
      this.knowledgeServiceUrl,
      "/experience/distill",
      {
        method: "POST",
        body: JSON.stringify({ ...input, tenantId }),
      },
      this.remoteTimeoutMs,
    );

    if (remoteRes?.ok && remoteRes.entry && typeof remoteRes.entry.id === "string") {
      const mirrored = buildValidatedExperienceEntry({
        ...remoteRes.entry,
        tenantId,
      });
      mirrored.createdAt = remoteRes.entry.createdAt || mirrored.createdAt;
      mirrored.updatedAt = remoteRes.entry.updatedAt || mirrored.updatedAt;
      this.upsertLocal(mirrored);
      return {
        entry: mirrored,
        deduplicated: Boolean(remoteRes.deduplicated),
      };
    }

    const fingerprint = computeExperienceFingerprint(
      tenantId,
      distilled.repoPattern,
      distilled.title,
      distilled.rootCause,
    );
    const existingRows = this.db
      .prepare(
        "SELECT * FROM experience_entries WHERE tenant_id = ? AND fingerprint = ? LIMIT 1",
      )
      .all(tenantId, fingerprint);

    if (existingRows.length > 0) {
      const existing = mapExperienceRow(existingRows[0]!);
      const mergedTags = [...new Set([...existing.tags, ...distilled.tags])];
      const mergedPitfalls = [
        ...new Set([...existing.pitfalls, ...distilled.pitfalls]),
      ];
      const updated: ExperienceEntry = {
        ...existing,
        tags: mergedTags,
        pitfalls: mergedPitfalls,
        reworkRecovered: existing.reworkRecovered || distilled.reworkRecovered,
        commitSha: input.commitSha?.trim() || existing.commitSha,
        updatedAt: Date.now(),
      };
      this.upsertLocal(updated);
      return { entry: updated, deduplicated: true };
    }

    const entry = buildValidatedExperienceEntry({
      tenantId,
      repoPattern: distilled.repoPattern,
      dialect: distilled.dialect,
      title: distilled.title,
      rootCause: distilled.rootCause,
      solution: distilled.solution,
      pitfalls: distilled.pitfalls,
      tags: distilled.tags,
      sourceRunId: input.runId,
      sourceTaskId: input.taskId,
      sourceDispatchId: input.dispatchId,
      commitSha: input.commitSha,
      reworkRecovered: distilled.reworkRecovered,
      helpfulScore: distilled.reworkRecovered ? 1.5 : 1.0,
      status: "active",
    });
    this.upsertLocal(entry);
    return { entry, deduplicated: false };
  }

  async recordHit(
    id: string,
    feedback?: ExperienceHitFeedbackInput,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry> {
    const rows = this.db
      .prepare("SELECT * FROM experience_entries WHERE id = ?")
      .all(id);
    if (rows.length === 0) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const existing = mapExperienceRow(rows[0]!);
    if (
      requesterTenantId &&
      !isSameTenant(existing.tenantId, requesterTenantId)
    ) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const { hitCount, helpfulScore } = computeNextHitStats(existing, feedback);
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE experience_entries SET hit_count = ?, helpful_score = ?, updated_at = ? WHERE id = ?",
      )
      .run(hitCount, helpfulScore, now, id);
    void tryCallKnowledgeService(
      this.knowledgeServiceUrl,
      `/experience/${encodeURIComponent(id)}/hit`,
      { method: "POST", body: JSON.stringify(feedback ?? {}) },
      this.remoteTimeoutMs,
    );
    return {
      ...existing,
      hitCount,
      helpfulScore,
      updatedAt: now,
    };
  }

  async search(query: ExperienceSearchQuery): Promise<ExperienceSearchHit[]> {
    const cleanQuery = typeof query.query === "string" ? query.query.trim() : "";
    if (!cleanQuery) {
      throw new ExperienceStoreValidationError(
        "Search query cannot be empty",
        "INVALID_EXPERIENCE_QUERY",
        400,
      );
    }

    // Optional remote search delegation when Python knowledge-service is configured
    if (this.knowledgeServiceUrl) {
      const qs = new URLSearchParams({ query: cleanQuery });
      if (query.tenantId) qs.set("tenant_id", query.tenantId);
      if (query.repo) qs.set("repo", query.repo);
      if (query.dialect) qs.set("dialect", query.dialect);
      if (query.tags && query.tags.length > 0) {
        qs.set("tags", query.tags.join(","));
      }
      if (query.status) qs.set("status", query.status);
      if (query.reworkOnly) qs.set("rework_only", "true");
      if (query.topK !== undefined) qs.set("top_k", String(query.topK));
      if (query.minScore !== undefined) {
        qs.set("min_score", String(query.minScore));
      }

      const remoteRes = await tryCallKnowledgeService<{
        ok?: boolean;
        hits?: Array<{
          entry: ExperienceEntry;
          score: number;
          matchReasons?: string[];
          match_reasons?: string[];
        }>;
      }>(
        this.knowledgeServiceUrl,
        `/experience/search?${qs.toString()}`,
        { method: "GET" },
        this.remoteTimeoutMs,
      );

      if (remoteRes?.ok && Array.isArray(remoteRes.hits) && remoteRes.hits.length > 0) {
        const mappedHits: ExperienceSearchHit[] = [];
        for (const h of remoteRes.hits) {
          let entry = (await this.getExperience(h.entry.id)) ?? h.entry;
          this.upsertLocal(entry);
          if (query.recordHit) {
            entry = await this.recordHit(entry.id);
          }
          mappedHits.push({
            entry,
            score: h.score,
            matchReasons: h.matchReasons ?? h.match_reasons ?? [],
          });
        }
        return mappedHits;
      }
    }

    const hits = rankHybridExperiences(this.loadAllLocal(), {
      ...query,
      query: cleanQuery,
    });
    if (query.recordHit && hits.length > 0) {
      for (const hit of hits) {
        hit.entry = await this.recordHit(hit.entry.id);
      }
    }
    return hits;
  }

  async buildTrainingCases(params?: {
    tenantId?: string;
    dialect?: string;
    limit?: number;
  }): Promise<TrainingExperienceCase[]> {
    return synthesizeTrainingCases(this.loadAllLocal(), params);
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

const PG_EXPERIENCE_DDL = `
CREATE TABLE IF NOT EXISTS experience_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  repo_pattern TEXT NOT NULL DEFAULT '*',
  dialect TEXT NOT NULL DEFAULT '*',
  title TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  solution TEXT NOT NULL,
  pitfalls_json JSONB NOT NULL DEFAULT '[]',
  tags_json JSONB NOT NULL DEFAULT '[]',
  source_run_id TEXT,
  source_task_id TEXT,
  source_dispatch_id TEXT,
  commit_sha TEXT,
  rework_recovered BOOLEAN NOT NULL DEFAULT FALSE,
  hit_count INT NOT NULL DEFAULT 0,
  helpful_score DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'active',
  fingerprint TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_entries_tenant_status
  ON experience_entries(tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_experience_entries_tenant_fingerprint
  ON experience_entries(tenant_id, fingerprint);
`;

export class PgExperienceStore implements IExperienceStore {
  private readonly knowledgeServiceUrl?: string;
  private readonly remoteTimeoutMs: number;

  constructor(
    private readonly pool: Pool,
    options?: ExperienceStoreOptions,
  ) {
    this.knowledgeServiceUrl =
      options?.knowledgeServiceUrl ??
      (process.env.AIFC_KNOWLEDGE_SERVICE_URL?.trim() || undefined);
    this.remoteTimeoutMs = options?.remoteTimeoutMs ?? 1500;
  }

  async init(): Promise<void> {
    await this.pool.query(PG_EXPERIENCE_DDL);
  }

  private async loadAllPg(): Promise<ExperienceEntry[]> {
    const res = await this.pool.query(
      "SELECT * FROM experience_entries ORDER BY updated_at DESC",
    );
    return res.rows.map(mapExperienceRow);
  }

  private async upsertPg(entry: ExperienceEntry): Promise<void> {
    const fingerprint = computeExperienceFingerprint(
      entry.tenantId,
      entry.repoPattern,
      entry.title,
      entry.rootCause,
    );
    await this.pool.query(
      `INSERT INTO experience_entries (
         id, tenant_id, repo_pattern, dialect, title, root_cause, solution,
         pitfalls_json, tags_json, source_run_id, source_task_id,
         source_dispatch_id, commit_sha, rework_recovered, hit_count,
         helpful_score, status, fingerprint, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       ON CONFLICT (id) DO UPDATE SET
         tenant_id = EXCLUDED.tenant_id,
         repo_pattern = EXCLUDED.repo_pattern,
         dialect = EXCLUDED.dialect,
         title = EXCLUDED.title,
         root_cause = EXCLUDED.root_cause,
         solution = EXCLUDED.solution,
         pitfalls_json = EXCLUDED.pitfalls_json,
         tags_json = EXCLUDED.tags_json,
         source_run_id = COALESCE(EXCLUDED.source_run_id, experience_entries.source_run_id),
         source_task_id = COALESCE(EXCLUDED.source_task_id, experience_entries.source_task_id),
         source_dispatch_id = COALESCE(EXCLUDED.source_dispatch_id, experience_entries.source_dispatch_id),
         commit_sha = COALESCE(EXCLUDED.commit_sha, experience_entries.commit_sha),
         rework_recovered = EXCLUDED.rework_recovered,
         hit_count = EXCLUDED.hit_count,
         helpful_score = EXCLUDED.helpful_score,
         status = EXCLUDED.status,
         fingerprint = EXCLUDED.fingerprint,
         updated_at = EXCLUDED.updated_at`,
      [
        entry.id,
        entry.tenantId,
        entry.repoPattern,
        entry.dialect,
        entry.title,
        entry.rootCause,
        entry.solution,
        JSON.stringify(entry.pitfalls),
        JSON.stringify(entry.tags),
        entry.sourceRunId ?? null,
        entry.sourceTaskId ?? null,
        entry.sourceDispatchId ?? null,
        entry.commitSha ?? null,
        entry.reworkRecovered,
        entry.hitCount,
        entry.helpfulScore,
        entry.status,
        fingerprint,
        entry.createdAt,
        entry.updatedAt,
      ],
    );
  }

  async listExperiences(
    filter?: ListExperiencesFilter & { requesterTenantId?: string },
  ): Promise<{ items: ExperienceEntry[]; total: number }> {
    return filterAndPaginateExperiences(await this.loadAllPg(), filter);
  }

  async getExperience(
    id: string,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry | undefined> {
    const res = await this.pool.query(
      "SELECT * FROM experience_entries WHERE id = $1",
      [id],
    );
    if (res.rows.length === 0) return undefined;
    const entry = mapExperienceRow(res.rows[0]);
    if (
      requesterTenantId &&
      !isSameTenant(entry.tenantId, requesterTenantId)
    ) {
      return undefined;
    }
    return entry;
  }

  async createExperience(input: CreateExperienceInput): Promise<ExperienceEntry> {
    const entry = buildValidatedExperienceEntry(input);
    await this.upsertPg(entry);
    void tryCallKnowledgeService(
      this.knowledgeServiceUrl,
      "/experience",
      { method: "POST", body: JSON.stringify(entry) },
      this.remoteTimeoutMs,
    );
    return entry;
  }

  async updateExperience(
    id: string,
    input: UpdateExperienceInput,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry> {
    const res = await this.pool.query(
      "SELECT * FROM experience_entries WHERE id = $1",
      [id],
    );
    if (res.rows.length === 0) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const existing = mapExperienceRow(res.rows[0]);
    const updated = mergeUpdatedExperience(existing, input, requesterTenantId);
    await this.upsertPg(updated);
    void tryCallKnowledgeService(
      this.knowledgeServiceUrl,
      `/experience/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(input) },
      this.remoteTimeoutMs,
    );
    return updated;
  }

  async deleteExperience(
    id: string,
    options?: { requesterTenantId?: string; hard?: boolean },
  ): Promise<{ id: string; deleted: boolean; status?: ExperienceStatus }> {
    const res = await this.pool.query(
      "SELECT * FROM experience_entries WHERE id = $1",
      [id],
    );
    if (res.rows.length === 0) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const existing = mapExperienceRow(res.rows[0]);
    if (
      options?.requesterTenantId &&
      !isSameTenant(existing.tenantId, options.requesterTenantId)
    ) {
      throw new ExperienceStoreValidationError(
        "Cross-tenant deletion of experience entry is forbidden",
        "FORBIDDEN",
        403,
      );
    }
    if (options?.hard) {
      await this.pool.query("DELETE FROM experience_entries WHERE id = $1", [
        id,
      ]);
      return { id, deleted: true };
    }
    await this.pool.query(
      "UPDATE experience_entries SET status = 'archived', updated_at = $1 WHERE id = $2",
      [Date.now(), id],
    );
    return { id, deleted: false, status: "archived" };
  }

  async distill(
    input: DistillExperienceInput,
  ): Promise<{ entry: ExperienceEntry; deduplicated: boolean }> {
    const tenantId =
      typeof input.tenantId === "string" && input.tenantId.trim()
        ? input.tenantId.trim()
        : DEFAULT_TENANT_ID;
    const distilled = distillStructuredFields(input);

    const remoteRes = await tryCallKnowledgeService<{
      ok?: boolean;
      entry?: ExperienceEntry;
      deduplicated?: boolean;
    }>(
      this.knowledgeServiceUrl,
      "/experience/distill",
      {
        method: "POST",
        body: JSON.stringify({ ...input, tenantId }),
      },
      this.remoteTimeoutMs,
    );

    if (remoteRes?.ok && remoteRes.entry && typeof remoteRes.entry.id === "string") {
      const mirrored = buildValidatedExperienceEntry({
        ...remoteRes.entry,
        tenantId,
      });
      mirrored.createdAt = remoteRes.entry.createdAt || mirrored.createdAt;
      mirrored.updatedAt = remoteRes.entry.updatedAt || mirrored.updatedAt;
      await this.upsertPg(mirrored);
      return {
        entry: mirrored,
        deduplicated: Boolean(remoteRes.deduplicated),
      };
    }

    const fingerprint = computeExperienceFingerprint(
      tenantId,
      distilled.repoPattern,
      distilled.title,
      distilled.rootCause,
    );
    const existingRes = await this.pool.query(
      "SELECT * FROM experience_entries WHERE tenant_id = $1 AND fingerprint = $2 LIMIT 1",
      [tenantId, fingerprint],
    );

    if (existingRes.rows.length > 0) {
      const existing = mapExperienceRow(existingRes.rows[0]);
      const updated: ExperienceEntry = {
        ...existing,
        tags: [...new Set([...existing.tags, ...distilled.tags])],
        pitfalls: [...new Set([...existing.pitfalls, ...distilled.pitfalls])],
        reworkRecovered: existing.reworkRecovered || distilled.reworkRecovered,
        commitSha: input.commitSha?.trim() || existing.commitSha,
        updatedAt: Date.now(),
      };
      await this.upsertPg(updated);
      return { entry: updated, deduplicated: true };
    }

    const entry = buildValidatedExperienceEntry({
      tenantId,
      repoPattern: distilled.repoPattern,
      dialect: distilled.dialect,
      title: distilled.title,
      rootCause: distilled.rootCause,
      solution: distilled.solution,
      pitfalls: distilled.pitfalls,
      tags: distilled.tags,
      sourceRunId: input.runId,
      sourceTaskId: input.taskId,
      sourceDispatchId: input.dispatchId,
      commitSha: input.commitSha,
      reworkRecovered: distilled.reworkRecovered,
      helpfulScore: distilled.reworkRecovered ? 1.5 : 1.0,
      status: "active",
    });
    await this.upsertPg(entry);
    return { entry, deduplicated: false };
  }

  async recordHit(
    id: string,
    feedback?: ExperienceHitFeedbackInput,
    requesterTenantId?: string,
  ): Promise<ExperienceEntry> {
    const res = await this.pool.query(
      "SELECT * FROM experience_entries WHERE id = $1",
      [id],
    );
    if (res.rows.length === 0) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const existing = mapExperienceRow(res.rows[0]);
    if (
      requesterTenantId &&
      !isSameTenant(existing.tenantId, requesterTenantId)
    ) {
      throw new ExperienceStoreValidationError(
        `Experience entry not found: ${id}`,
        "EXPERIENCE_NOT_FOUND",
        404,
      );
    }
    const { hitCount, helpfulScore } = computeNextHitStats(existing, feedback);
    const now = Date.now();
    await this.pool.query(
      "UPDATE experience_entries SET hit_count = $1, helpful_score = $2, updated_at = $3 WHERE id = $4",
      [hitCount, helpfulScore, now, id],
    );
    return {
      ...existing,
      hitCount,
      helpfulScore,
      updatedAt: now,
    };
  }

  async search(query: ExperienceSearchQuery): Promise<ExperienceSearchHit[]> {
    const cleanQuery = typeof query.query === "string" ? query.query.trim() : "";
    if (!cleanQuery) {
      throw new ExperienceStoreValidationError(
        "Search query cannot be empty",
        "INVALID_EXPERIENCE_QUERY",
        400,
      );
    }
    const hits = rankHybridExperiences(await this.loadAllPg(), {
      ...query,
      query: cleanQuery,
    });
    if (query.recordHit && hits.length > 0) {
      for (const hit of hits) {
        hit.entry = await this.recordHit(hit.entry.id);
      }
    }
    return hits;
  }

  async buildTrainingCases(params?: {
    tenantId?: string;
    dialect?: string;
    limit?: number;
  }): Promise<TrainingExperienceCase[]> {
    return synthesizeTrainingCases(await this.loadAllPg(), params);
  }

  async close(): Promise<void> {
    // Shared pg.Pool lifecycle managed by gateway entrypoint.
  }
}
