/**
 * AIFutureCity Round 4 (R4) Unified IM Channel Protocol (SSOT)
 *
 * Covers multi-platform IM channel management (Feishu / Lark / WeCom / DingTalk / Slack / Telegram),
 * inbound normalized messages, thread/user <-> orchestration Run session bindings,
 * outbound streaming/interactive cards, and credential-safe environment variable references (`envRef`).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isMember<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/**
 * Approved environment variable identifier pattern (`^[A-Za-z_][A-Za-z0-9_]*$`).
 * Plaintext secrets, inline tokens, or shell expressions must never be stored in `*EnvRef` fields.
 */
export const ENV_REF_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidEnvRefName(value: unknown): value is string {
  return typeof value === "string" && ENV_REF_NAME_PATTERN.test(value);
}

export type ImPlatform =
  | "feishu"
  | "lark"
  | "wecom"
  | "dingtalk"
  | "slack"
  | "telegram";

export const IM_PLATFORMS: readonly ImPlatform[] = [
  "feishu",
  "lark",
  "wecom",
  "dingtalk",
  "slack",
  "telegram",
] as const;

export function isImPlatform(value: unknown): value is ImPlatform {
  return isMember(IM_PLATFORMS, value);
}

export type ImConnectionMode = "webhook" | "longconn";

export const IM_CONNECTION_MODES: readonly ImConnectionMode[] = [
  "webhook",
  "longconn",
] as const;

export function isImConnectionMode(value: unknown): value is ImConnectionMode {
  return isMember(IM_CONNECTION_MODES, value);
}

export type ImSessionMode = "thread" | "user";

export const IM_SESSION_MODES: readonly ImSessionMode[] = [
  "thread",
  "user",
] as const;

export function isImSessionMode(value: unknown): value is ImSessionMode {
  return isMember(IM_SESSION_MODES, value);
}

export type ImChannelStatus = "active" | "paused" | "error";

export const IM_CHANNEL_STATUSES: readonly ImChannelStatus[] = [
  "active",
  "paused",
  "error",
] as const;

export function isImChannelStatus(value: unknown): value is ImChannelStatus {
  return isMember(IM_CHANNEL_STATUSES, value);
}

export type ImRegion = "cn" | "intl";

export const IM_REGIONS: readonly ImRegion[] = ["cn", "intl"] as const;

export function isImRegion(value: unknown): value is ImRegion {
  return isMember(IM_REGIONS, value);
}

export type ImChatType = "direct" | "group";

export const IM_CHAT_TYPES: readonly ImChatType[] = ["direct", "group"] as const;

export function isImChatType(value: unknown): value is ImChatType {
  return isMember(IM_CHAT_TYPES, value);
}

export type ImMessageType = "text" | "file" | "image" | "card_action";

export const IM_MESSAGE_TYPES: readonly ImMessageType[] = [
  "text",
  "file",
  "image",
  "card_action",
] as const;

export function isImMessageType(value: unknown): value is ImMessageType {
  return isMember(IM_MESSAGE_TYPES, value);
}

/**
 * Tenant / project IM channel configuration.
 * Secrets are strictly stored via `envRef` names; plaintext secrets are never persisted or returned.
 */
export interface ImChannelConfig {
  channelId: string;
  tenantId: string;
  /** Optional default bound project; unbound channels route via `@bot:<slug>` or project bindings. */
  projectId?: string;
  platform: ImPlatform;
  name: string;
  /** `feishu`, `lark`, and `wecom` support `longconn` without requiring a public webhook domain. */
  connectionMode: ImConnectionMode;
  /** Defaults to `"thread"` (one thread per Run; WeCom falls back to `"user"` when thread IDs are absent). */
  sessionMode: ImSessionMode;
  /** `feishu` = `"cn"`, `lark` = `"intl"`. */
  region?: ImRegion;
  /** Optional self-hosted/reverse-proxy base URL (validated against SSRF rules). */
  apiBaseUrl?: string;
  appId: string;
  /** Environment variable name only (e.g. `AIFC_FEISHU_APP_SECRET` / `AIFC_WECOM_BOT_SECRET`); never plaintext. */
  appSecretEnvRef?: string;
  /** Environment variable name for callback Verification Token; never plaintext. */
  verificationTokenEnvRef?: string;
  /** Environment variable name for Feishu `EncryptKey` or WeCom `EncodingAESKey`; never plaintext. */
  encryptKeyEnvRef?: string;
  /** Optional WeCom CorpID (enterprise self-built app / intelligent bot mode). */
  corpId?: string;
  /** Optional WeCom AgentID / BotID. */
  agentId?: string;
  /** Optional custom WeCom long-connection `wss://` endpoint (validated against SSRF rules). */
  wsEndpoint?: string;
  hasAppSecret?: boolean;
  hasVerificationToken?: boolean;
  hasEncryptKey?: boolean;
  defaultBotSlug?: string;
  /** Defaults to `true` (Feishu CardKit streaming card / WeCom realtime stream). */
  streamOutputEnabled: boolean;
  status: ImChannelStatus;
  lastConnectedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ImQuotedMessage {
  messageId: string;
  content: string;
  senderId?: string;
  isBotMessage?: boolean;
  nonTextType?: string;
}

/** Normalized inbound IM message across platforms. */
export interface IncomingImMessage {
  channelId: string;
  tenantId: string;
  platform: ImPlatform;
  messageType: ImMessageType;
  /** Platform message ID used for 5-minute idempotent deduplication. */
  messageId: string;
  eventId?: string;
  /** Sender identifier (e.g. Feishu `open_id` or WeCom `userid`). */
  userId: string;
  userName?: string;
  chatId: string;
  chatType: ImChatType;
  /** Thread identifier (e.g. Feishu `root_id || message_id`). */
  threadId: string;
  content: string;
  /** Extracted from `@bot:<slug>` mention when present. */
  mentionedBotSlug?: string;
  quote?: ImQuotedMessage;
  fileKey?: string;
  fileName?: string;
  fileSize?: number;
  extra?: Record<string, string>;
}

/** Binding between an IM thread/user session and an orchestration Run. */
export interface ImSessionBinding {
  /** `${channelId}:${threadId}` (`thread` mode) or `${channelId}:${chatId}:${userId}` (`user` mode). */
  sessionKey: string;
  channelId: string;
  tenantId: string;
  platform: ImPlatform;
  chatId: string;
  threadId: string;
  userId: string;
  projectId: string;
  runId: string;
  botSlug?: string;
  /** Active streaming card/stream ID (e.g. Feishu CardKit card_id or WeCom stream_id). */
  activeStreamCardId?: string;
  createdAt: number;
  updatedAt: number;
}

export type OutgoingImCardKind = "progress" | "needs_you" | "settled" | "error";

export const OUTGOING_IM_CARD_KINDS: readonly OutgoingImCardKind[] = [
  "progress",
  "needs_you",
  "settled",
  "error",
] as const;

export function isOutgoingImCardKind(value: unknown): value is OutgoingImCardKind {
  return isMember(OUTGOING_IM_CARD_KINDS, value);
}

export interface OutgoingImAction {
  label: string;
  style?: "primary" | "default" | "danger";
  payload: Record<string, unknown>;
}

/** Unified outbound IM text/card/streaming reply payload. */
export interface OutgoingImReply {
  /** Markdown message body. */
  content: string;
  title?: string;
  isStreaming?: boolean;
  isFinal?: boolean;
  cardKind?: OutgoingImCardKind;
  actions?: OutgoingImAction[];
}

export interface CreateImChannelInput {
  projectId?: string;
  platform: ImPlatform;
  name: string;
  connectionMode?: ImConnectionMode;
  sessionMode?: ImSessionMode;
  region?: ImRegion;
  apiBaseUrl?: string;
  appId: string;
  /** Environment variable reference name only; plaintext secrets are rejected. */
  appSecretEnvRef?: string;
  verificationTokenEnvRef?: string;
  encryptKeyEnvRef?: string;
  corpId?: string;
  agentId?: string;
  wsEndpoint?: string;
  defaultBotSlug?: string;
  streamOutputEnabled?: boolean;
  status?: ImChannelStatus;
}

export interface UpdateImChannelInput {
  projectId?: string | null;
  name?: string;
  connectionMode?: ImConnectionMode;
  sessionMode?: ImSessionMode;
  region?: ImRegion;
  apiBaseUrl?: string | null;
  appId?: string;
  /** Environment variable reference name only, or `null` to clear; plaintext secrets are rejected. */
  appSecretEnvRef?: string | null;
  verificationTokenEnvRef?: string | null;
  encryptKeyEnvRef?: string | null;
  corpId?: string | null;
  agentId?: string | null;
  wsEndpoint?: string | null;
  defaultBotSlug?: string | null;
  streamOutputEnabled?: boolean;
  status?: ImChannelStatus;
}

export interface ImChannelTestResult {
  ok: boolean;
  channelId: string;
  platform: ImPlatform;
  connectionMode: ImConnectionMode;
  reachable: boolean;
  authenticated: boolean;
  botOpenId?: string;
  botName?: string;
  latencyMs?: number;
  checkedAt: number;
  error?: string;
}

export interface ListImChannelsResponse {
  ok: true;
  channels: ImChannelConfig[];
}

export interface ImChannelResponse {
  ok: true;
  channel: ImChannelConfig;
}

export interface DeleteImChannelResponse {
  ok: true;
  channelId: string;
}

export interface ImChannelReconnectResponse {
  ok: true;
  channel: ImChannelConfig;
  connected: boolean;
}

export interface ListImSessionsResponse {
  ok: true;
  sessions: ImSessionBinding[];
}

export function isImQuotedMessage(value: unknown): value is ImQuotedMessage {
  return (
    isRecord(value) &&
    typeof value.messageId === "string" &&
    typeof value.content === "string" &&
    (value.senderId === undefined || typeof value.senderId === "string") &&
    (value.isBotMessage === undefined || typeof value.isBotMessage === "boolean") &&
    (value.nonTextType === undefined || typeof value.nonTextType === "string")
  );
}

export function isImChannelConfig(value: unknown): value is ImChannelConfig {
  return (
    isRecord(value) &&
    typeof value.channelId === "string" &&
    typeof value.tenantId === "string" &&
    (value.projectId === undefined || typeof value.projectId === "string") &&
    isImPlatform(value.platform) &&
    typeof value.name === "string" &&
    isImConnectionMode(value.connectionMode) &&
    isImSessionMode(value.sessionMode) &&
    (value.region === undefined || isImRegion(value.region)) &&
    (value.apiBaseUrl === undefined || typeof value.apiBaseUrl === "string") &&
    typeof value.appId === "string" &&
    (value.appSecretEnvRef === undefined || isValidEnvRefName(value.appSecretEnvRef)) &&
    (value.verificationTokenEnvRef === undefined ||
      isValidEnvRefName(value.verificationTokenEnvRef)) &&
    (value.encryptKeyEnvRef === undefined || isValidEnvRefName(value.encryptKeyEnvRef)) &&
    (value.corpId === undefined || typeof value.corpId === "string") &&
    (value.agentId === undefined || typeof value.agentId === "string") &&
    (value.wsEndpoint === undefined || typeof value.wsEndpoint === "string") &&
    (value.hasAppSecret === undefined || typeof value.hasAppSecret === "boolean") &&
    (value.hasVerificationToken === undefined ||
      typeof value.hasVerificationToken === "boolean") &&
    (value.hasEncryptKey === undefined || typeof value.hasEncryptKey === "boolean") &&
    (value.defaultBotSlug === undefined || typeof value.defaultBotSlug === "string") &&
    typeof value.streamOutputEnabled === "boolean" &&
    isImChannelStatus(value.status) &&
    (value.lastConnectedAt === undefined || typeof value.lastConnectedAt === "number") &&
    (value.lastError === undefined || typeof value.lastError === "string") &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

export function isCreateImChannelInput(value: unknown): value is CreateImChannelInput {
  return (
    isRecord(value) &&
    isImPlatform(value.platform) &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    typeof value.appId === "string" &&
    value.appId.trim().length > 0 &&
    (value.projectId === undefined || typeof value.projectId === "string") &&
    (value.connectionMode === undefined || isImConnectionMode(value.connectionMode)) &&
    (value.sessionMode === undefined || isImSessionMode(value.sessionMode)) &&
    (value.region === undefined || isImRegion(value.region)) &&
    (value.apiBaseUrl === undefined || typeof value.apiBaseUrl === "string") &&
    (value.appSecretEnvRef === undefined || isValidEnvRefName(value.appSecretEnvRef)) &&
    (value.verificationTokenEnvRef === undefined ||
      isValidEnvRefName(value.verificationTokenEnvRef)) &&
    (value.encryptKeyEnvRef === undefined || isValidEnvRefName(value.encryptKeyEnvRef)) &&
    (value.corpId === undefined || typeof value.corpId === "string") &&
    (value.agentId === undefined || typeof value.agentId === "string") &&
    (value.wsEndpoint === undefined || typeof value.wsEndpoint === "string") &&
    (value.defaultBotSlug === undefined || typeof value.defaultBotSlug === "string") &&
    (value.streamOutputEnabled === undefined ||
      typeof value.streamOutputEnabled === "boolean") &&
    (value.status === undefined || isImChannelStatus(value.status))
  );
}

export function isUpdateImChannelInput(value: unknown): value is UpdateImChannelInput {
  if (!isRecord(value)) {
    return false;
  }
  const nullableString = (field: unknown) =>
    field === undefined || field === null || typeof field === "string";
  const nullableEnvRef = (field: unknown) =>
    field === undefined || field === null || isValidEnvRefName(field);
  return (
    nullableString(value.projectId) &&
    (value.name === undefined || (typeof value.name === "string" && value.name.trim().length > 0)) &&
    (value.connectionMode === undefined || isImConnectionMode(value.connectionMode)) &&
    (value.sessionMode === undefined || isImSessionMode(value.sessionMode)) &&
    (value.region === undefined || isImRegion(value.region)) &&
    nullableString(value.apiBaseUrl) &&
    (value.appId === undefined ||
      (typeof value.appId === "string" && value.appId.trim().length > 0)) &&
    nullableEnvRef(value.appSecretEnvRef) &&
    nullableEnvRef(value.verificationTokenEnvRef) &&
    nullableEnvRef(value.encryptKeyEnvRef) &&
    nullableString(value.corpId) &&
    nullableString(value.agentId) &&
    nullableString(value.wsEndpoint) &&
    nullableString(value.defaultBotSlug) &&
    (value.streamOutputEnabled === undefined ||
      typeof value.streamOutputEnabled === "boolean") &&
    (value.status === undefined || isImChannelStatus(value.status))
  );
}

export function isIncomingImMessage(value: unknown): value is IncomingImMessage {
  return (
    isRecord(value) &&
    typeof value.channelId === "string" &&
    typeof value.tenantId === "string" &&
    isImPlatform(value.platform) &&
    isImMessageType(value.messageType) &&
    typeof value.messageId === "string" &&
    (value.eventId === undefined || typeof value.eventId === "string") &&
    typeof value.userId === "string" &&
    (value.userName === undefined || typeof value.userName === "string") &&
    typeof value.chatId === "string" &&
    isImChatType(value.chatType) &&
    typeof value.threadId === "string" &&
    typeof value.content === "string" &&
    (value.mentionedBotSlug === undefined || typeof value.mentionedBotSlug === "string") &&
    (value.quote === undefined || isImQuotedMessage(value.quote)) &&
    (value.fileKey === undefined || typeof value.fileKey === "string") &&
    (value.fileName === undefined || typeof value.fileName === "string") &&
    (value.fileSize === undefined || typeof value.fileSize === "number")
  );
}

export function isImSessionBinding(value: unknown): value is ImSessionBinding {
  return (
    isRecord(value) &&
    typeof value.sessionKey === "string" &&
    typeof value.channelId === "string" &&
    typeof value.tenantId === "string" &&
    isImPlatform(value.platform) &&
    typeof value.chatId === "string" &&
    typeof value.threadId === "string" &&
    typeof value.userId === "string" &&
    typeof value.projectId === "string" &&
    typeof value.runId === "string" &&
    (value.botSlug === undefined || typeof value.botSlug === "string") &&
    (value.activeStreamCardId === undefined || typeof value.activeStreamCardId === "string") &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

export function isImChannelTestResult(value: unknown): value is ImChannelTestResult {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.channelId === "string" &&
    isImPlatform(value.platform) &&
    isImConnectionMode(value.connectionMode) &&
    typeof value.reachable === "boolean" &&
    typeof value.authenticated === "boolean" &&
    (value.botOpenId === undefined || typeof value.botOpenId === "string") &&
    (value.botName === undefined || typeof value.botName === "string") &&
    (value.latencyMs === undefined || typeof value.latencyMs === "number") &&
    typeof value.checkedAt === "number" &&
    (value.error === undefined || typeof value.error === "string")
  );
}
