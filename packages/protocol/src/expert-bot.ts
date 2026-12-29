import type { NodeAvailability } from "./node-bridge.js";
import type { AgentDialectId, AgentEffortLevel } from "./orchestration.js";

export const BOT_ADDRESS_PREFIX = "bot:" as const;
export const BOT_SPECIALTY_MAX_LENGTH = 120 as const;
export const BOT_MEMORY_INDEX_LINE_CAP = 200 as const;
export const BOT_MEMORY_SOURCE_SEPARATOR = " · from: " as const;
export const BOT_MEMORY_SEED_INTRO =
  "One line per fact, newest first. Longer notes go in memory/<topic>.md." as const;
export const BOT_TOPIC_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const BOT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export type ExpertBotRole = "super_agent" | "specialist" | "qa_reviewer" | "sub_agent_template";
export type BotPermissionMode = "readonly" | "workspace_write" | "approval_required";

export interface ExpertBot {
  botId: string;
  tenantId: string;
  slug: string;
  name: string;
  role: ExpertBotRole;
  dialect: AgentDialectId;
  model?: string;
  effort?: AgentEffortLevel;
  paused: boolean;
  soulMd: string;
  specialty: string | null;
  soulRevision: number;
  memoryMd: string;
  memoryLineCount: number;
  memoryRevision: number;
  primaryNodeId?: string;
  backupNodeIds: string[];
  mcpIds: string[];
  skillIds: string[];
  permissionMode: BotPermissionMode;
  maxDailyTokens?: number;
  linkedProjectCount?: number;
  createdAt: number;
  updatedAt: number;
}

type BotSettings = Pick<ExpertBot,
  | "name" | "role" | "dialect" | "model" | "effort" | "paused"
  | "primaryNodeId" | "backupNodeIds" | "mcpIds" | "skillIds"
  | "permissionMode" | "maxDailyTokens"
>;

export type CreateExpertBotInput = Pick<ExpertBot, "slug" | "name" | "role" | "dialect"> &
  Partial<BotSettings & Pick<ExpertBot, "soulMd" | "memoryMd">>;

/** Home edits use revision-checked sync. The address is stable. */
export type UpdateExpertBotInput = Partial<BotSettings>;

export interface BotMemoryTopicDoc {
  botId: string;
  topic: string;
  contentMd: string;
  revision: number;
  updatedAt: number;
}

export interface BotHomeBundle {
  bot: ExpertBot;
  topics: BotMemoryTopicDoc[];
}

export interface BotHomeCasSyncInput {
  expectedSoulRevision?: number;
  soulMd?: string;
  expectedMemoryRevision?: number;
  memoryMd?: string;
  topics?: Array<{ topic: string; contentMd: string; expectedRevision?: number }>;
}

export interface BotHomeCasSyncResult {
  ok: boolean;
  conflict?: boolean;
  conflictFields?: string[];
  bundle: BotHomeBundle;
}

export interface ProjectBotBinding {
  projectId: string;
  tenantId: string;
  botId: string;
  teamRole: ExpertBotRole;
  isPrimarySuperAgent: boolean;
  isPrimaryQaReviewer: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BindProjectBotInput {
  botId: string;
  teamRole?: ExpertBotRole;
  isPrimarySuperAgent?: boolean;
  isPrimaryQaReviewer?: boolean;
}

export interface BotRosterEntry {
  botId: string;
  slug: string;
  address: string;
  name: string;
  role: ExpertBotRole;
  teamRole: ExpertBotRole;
  dialect: AgentDialectId;
  model?: string;
  paused: boolean;
  specialty: string | null;
  isPrimarySuperAgent: boolean;
  isPrimaryQaReviewer: boolean;
  primaryNodeId?: string;
  backupNodeIds: string[];
  activeTargetNodeId: string | null;
  availability: NodeAvailability;
  mcpCount: number;
  skillCount: number;
  memoryLineCount: number;
}

const SOUL_GUIDE = "Describe your specialty, responsibilities, and working style here.";

export function starterBotSoul(name: string): string {
  return `# ${name.trim().replace(/\s+/g, " ")}\n\n${SOUL_GUIDE}\n`;
}

export function isStarterBotSoul(soul: string): boolean {
  const lines = soul.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length === 2 && /^#(?: |$)/.test(lines[0]) && lines[1] === SOUL_GUIDE;
}

export function extractBotSpecialty(soul: string | null | undefined): string | null {
  const paragraph: string[] = [];
  for (const raw of (soul ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line === SOUL_GUIDE || line === BOT_MEMORY_SEED_INTRO) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(line);
  }
  const body = paragraph.join(" ");
  if (!body) return null;
  if (body.length <= BOT_SPECIALTY_MAX_LENGTH) return body;

  // Reserve room for the ellipsis and keep grapheme clusters intact.
  let prefix = "";
  for (const { segment } of new Intl.Segmenter().segment(body)) {
    if (prefix.length + segment.length >= BOT_SPECIALTY_MAX_LENGTH) break;
    prefix += segment;
  }
  const boundary = prefix.lastIndexOf(" ");
  if (boundary > prefix.length / 2 && body[prefix.length] !== " ") {
    prefix = prefix.slice(0, boundary);
  }
  return prefix.trimEnd() + "…";
}

export function loadedBotMemoryLines(
  text: string,
  cap: number = BOT_MEMORY_INDEX_LINE_CAP,
): { lines: string[]; omitted: number; totalLines: number } {
  const all = text.split(/\r\n?|\n/);
  if (all.at(-1) === "") all.pop();
  const lines = all.slice(0, Math.max(0, cap));
  return { lines, omitted: all.length - lines.length, totalLines: all.length };
}

export function botMemoryOmittedNote(omitted: number): string {
  if (omitted <= 0) return "";
  return `[MEMORY.md: ${omitted} more ${omitted === 1 ? "line" : "lines"} omitted]`;
}

export function redactBotMemorySecrets(text: string): string {
  return text
    .replace(/\bBearer[ \t]+[\w.~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(\b(?:[\w-]+[_-])?token["']?[ \t]*[:=][ \t]*["']?)(?:\[REDACTED\]|[^\s"',;&}\]]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-|ghp_|github_pat_|glpat-)[\w-]+/gi, "[REDACTED]")
    .replace(/\beyJ[\w-]*\.[\w-]+\.[\w-]+/g, "[REDACTED]")
    .replace(/\b[a-f0-9]{32,}\b/gi, "[REDACTED]");
}

export function formatBotAddress(slug: string): string {
  return BOT_ADDRESS_PREFIX + slug;
}

export function parseBotAddress(address: string): string | null {
  const normalized = address.trim().replace(/^@/, "");
  if (!normalized.startsWith(BOT_ADDRESS_PREFIX)) return null;
  const slug = normalized.slice(BOT_ADDRESS_PREFIX.length);
  return isValidBotSlug(slug) ? slug : null;
}

export function isValidBotSlug(slug: string): boolean {
  return typeof slug === "string" && BOT_SLUG_RE.test(slug);
}

export function isValidBotTopicName(topic: string): boolean {
  return typeof topic === "string" && BOT_TOPIC_NAME_RE.test(topic);
}

export function isExpertBotRole(v: unknown): v is ExpertBotRole {
  return v === "super_agent" || v === "specialist" || v === "qa_reviewer" || v === "sub_agent_template";
}
