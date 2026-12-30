import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import type {
  ImChannelConfig,
  ImChannelTestResult,
  IncomingImMessage,
  OutgoingImAction,
  OutgoingImReply,
} from "@aifc/protocol";
import { TeamError } from "../collaboration/orchestrator.js";
import {
  validateSafeExternalUrl,
  type ImAdapter,
  type ImCardActionEvent,
  type ImGroupCardSender,
  type ImLongConnHandlers,
  type ImLongConnRunner,
  type ImLongConnStatus,
  type ImParsedCallback,
  type ImReplyTarget,
  type ImStreamSender,
  type ImWebhookRequest,
  type ImWebhookResponse,
} from "./adapter.js";

export const FEISHU_CN_BASE_URL = "https://open.feishu.cn";
export const LARK_INTL_BASE_URL = "https://open.larksuite.com";
export const FEISHU_STREAM_THROTTLE_MS = 300;
const TOKEN_REFRESH_MARGIN_SEC = 300; // Refresh 5 minutes before expiry

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Encrypts a UTF-8 JSON string using Feishu's AES-256-CBC event encryption specification:
 * `key = SHA256(encryptKey)`, `iv = randomBytes(16)`, output = `Base64(iv || ciphertext)`.
 */
export function encryptFeishuPayload(
  plaintextJson: string,
  encryptKey: string,
  iv: Buffer = randomBytes(16),
): string {
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintextJson, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, encrypted]).toString("base64");
}

/**
 * Decrypts a Base64 `encrypt` field using Feishu's AES-256-CBC event specification.
 */
export function decryptFeishuPayload(
  encryptedBase64: string,
  encryptKey: string,
): string {
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const raw = Buffer.from(encryptedBase64, "base64");
  if (raw.length <= 16) {
    throw new TeamError(
      400,
      "INVALID_FEISHU_CIPHERTEXT",
      "Encrypted Feishu payload is too short",
    );
  }
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, iv);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    throw new TeamError(
      401,
      "FEISHU_DECRYPT_FAILED",
      "Failed to decrypt Feishu payload with configured encryptKey",
    );
  }
}

export function computeFeishuSignature(
  timestamp: string,
  nonce: string,
  encryptKey: string,
  rawBody: string,
): string {
  return createHash("sha256")
    .update(timestamp + nonce + encryptKey + rawBody, "utf8")
    .digest("hex");
}

interface ActiveCardStreamState {
  cardId: string;
  messageId?: string;
  sequence: number;
  lastSentAt: number;
  pendingContent?: string;
  pendingTitle?: string;
  throttleTimer?: NodeJS.Timeout;
  inFlight: Promise<void>;
  finalized: boolean;
}

function buildFeishuInteractiveCard(reply: OutgoingImReply): Record<string, unknown> {
  const templateByKind: Record<string, string> = {
    progress: "blue",
    needs_you: "orange",
    settled: "green",
    error: "red",
  };
  const headerColor = templateByKind[reply.cardKind ?? "progress"] ?? "blue";
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: reply.content,
    },
  ];

  if (reply.actions && reply.actions.length > 0) {
    elements.push({
      tag: "action",
      actions: reply.actions.map((act: OutgoingImAction) => ({
        tag: "button",
        text: {
          tag: "plain_text",
          content: act.label,
        },
        type:
          act.style === "primary"
            ? "primary"
            : act.style === "danger"
              ? "danger"
              : "default",
        value: act.payload,
      })),
    });
  }

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    ...(reply.title
      ? {
          header: {
            template: headerColor,
            title: {
              tag: "plain_text",
              content: reply.title,
            },
          },
        }
      : {}),
    elements,
  };
}

function buildCardKitStreamingJson(initial: OutgoingImReply): Record<string, unknown> {
  return {
    schema: "2.0",
    config: {
      streaming_mode: true,
      summary: {
        content: initial.title || "AIFutureCity 任务执行中...",
      },
    },
    ...(initial.title
      ? {
          header: {
            template: "blue",
            title: {
              tag: "plain_text",
              content: initial.title,
            },
          },
        }
      : {}),
    body: {
      elements: [
        {
          tag: "markdown",
          element_id: "md_stream",
          content: initial.content || "⏳ 正在准备任务执行...",
        },
      ],
    },
  };
}

export interface FeishuAdapterOptions {
  /** Optional throttle window override for deterministic tests (defaults to 300ms). */
  streamThrottleMs?: number;
  /** Optional custom fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
}

export class FeishuImAdapter
  implements ImAdapter, ImStreamSender, ImGroupCardSender, ImLongConnRunner
{
  readonly channel: ImChannelConfig;
  private readonly baseUrl: string;
  private readonly throttleMs: number;
  private readonly fetchFn: typeof fetch;

  private cachedToken?: { token: string; expiresAt: number };
  private cachedBotInfo?: { botOpenId?: string; botName?: string };
  private readonly streams = new Map<string, ActiveCardStreamState>();

  private wsClient?: lark.WSClient;
  private longConnStatus: ImLongConnStatus = {
    connected: false,
    state: "idle",
  };

  constructor(channel: ImChannelConfig, options?: FeishuAdapterOptions) {
    this.channel = channel;
    this.baseUrl = this.resolveBaseUrl(channel);
    this.throttleMs = options?.streamThrottleMs ?? FEISHU_STREAM_THROTTLE_MS;
    this.fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private resolveBaseUrl(channel: ImChannelConfig): string {
    if (channel.apiBaseUrl && channel.apiBaseUrl.trim()) {
      return validateSafeExternalUrl(channel.apiBaseUrl, { allowWs: false });
    }
    if (channel.platform === "lark" || channel.region === "intl") {
      return LARK_INTL_BASE_URL;
    }
    return FEISHU_CN_BASE_URL;
  }

  private get appSecret(): string | undefined {
    return this.channel.appSecretEnvRef
      ? process.env[this.channel.appSecretEnvRef]?.trim()
      : undefined;
  }

  private get verificationToken(): string | undefined {
    return this.channel.verificationTokenEnvRef
      ? process.env[this.channel.verificationTokenEnvRef]?.trim()
      : undefined;
  }

  private get encryptKey(): string | undefined {
    return this.channel.encryptKeyEnvRef
      ? process.env[this.channel.encryptKeyEnvRef]?.trim()
      : undefined;
  }

  private decodeEnvelope(req: ImWebhookRequest): Record<string, any> {
    let body: Record<string, any>;
    if (req.parsedBody && typeof req.parsedBody === "object" && !Array.isArray(req.parsedBody)) {
      body = req.parsedBody as Record<string, any>;
    } else {
      const rawText = req.rawBody.toString("utf8").trim();
      if (!rawText) return {};
      try {
        body = JSON.parse(rawText) as Record<string, any>;
      } catch {
        throw new TeamError(400, "INVALID_JSON", "Malformed Feishu JSON body");
      }
    }

    if (typeof body.encrypt === "string" && body.encrypt.trim()) {
      const key = this.encryptKey;
      if (!key) {
        throw new TeamError(
          401,
          "FEISHU_ENCRYPT_KEY_MISSING",
          "Received encrypted Feishu event but encryptKeyEnvRef is not configured",
        );
      }
      const decryptedJson = decryptFeishuPayload(body.encrypt.trim(), key);
      try {
        body = JSON.parse(decryptedJson) as Record<string, any>;
      } catch {
        throw new TeamError(
          400,
          "INVALID_DECRYPTED_JSON",
          "Decrypted Feishu payload is not valid JSON",
        );
      }
    }
    return body;
  }

  verifyCallback(req: ImWebhookRequest): void {
    const sig = req.headers["x-lark-signature"];
    const ts = req.headers["x-lark-request-timestamp"];
    const nonce = req.headers["x-lark-request-nonce"];
    const encryptKey = this.encryptKey;

    if (sig) {
      if (!ts || !nonce || !encryptKey) {
        throw new TeamError(
          401,
          "INVALID_FEISHU_SIGNATURE",
          "Missing timestamp, nonce, or encryptKey for x-lark-signature verification",
        );
      }
      const expected = computeFeishuSignature(
        ts,
        nonce,
        encryptKey,
        req.rawBody.toString("utf8"),
      );
      if (!safeEqualStrings(sig.trim().toLowerCase(), expected.toLowerCase())) {
        throw new TeamError(
          401,
          "INVALID_FEISHU_SIGNATURE",
          "Invalid Feishu x-lark-signature",
        );
      }
    }

    const decoded = this.decodeEnvelope(req);
    const expectedToken = this.verificationToken;
    if (expectedToken) {
      const actualToken =
        (typeof decoded.header?.token === "string" && decoded.header.token) ||
        (typeof decoded.token === "string" && decoded.token) ||
        "";
      if (!actualToken || !safeEqualStrings(actualToken, expectedToken)) {
        throw new TeamError(
          401,
          "INVALID_FEISHU_TOKEN",
          "Invalid Feishu verification token",
        );
      }
    }
  }

  handleUrlVerification(req: ImWebhookRequest): ImWebhookResponse | null {
    const decoded = this.decodeEnvelope(req);
    if (
      decoded.type === "url_verification" ||
      typeof decoded.challenge === "string"
    ) {
      const expectedToken = this.verificationToken;
      if (expectedToken) {
        const actualToken =
          (typeof decoded.token === "string" && decoded.token) ||
          (typeof decoded.header?.token === "string" && decoded.header.token) ||
          "";
        if (!actualToken || !safeEqualStrings(actualToken, expectedToken)) {
          throw new TeamError(
            401,
            "INVALID_FEISHU_TOKEN",
            "Invalid Feishu verification token on url_verification",
          );
        }
      }
      return {
        statusCode: 200,
        body: { challenge: String(decoded.challenge ?? "") },
      };
    }
    return null;
  }

  async parseCallback(req: ImWebhookRequest): Promise<ImParsedCallback> {
    const urlVerify = this.handleUrlVerification(req);
    if (urlVerify) {
      return { kind: "url_verification", response: urlVerify };
    }
    this.verifyCallback(req);
    const decoded = this.decodeEnvelope(req);

    const eventType =
      decoded.header?.event_type || decoded.event?.type || decoded.type;

    if (
      eventType === "card.action.trigger" ||
      decoded.action?.value ||
      decoded.event?.action?.value
    ) {
      const action = this.normalizeCardAction(decoded);
      return { kind: "card_action", action };
    }

    if (
      eventType === "im.message.receive_v1" ||
      decoded.event?.message
    ) {
      const msg = this.normalizeMessageEvent(decoded);
      if (!msg) {
        return {
          kind: "ignored",
          reason: "not_mentioned_or_unsupported",
          response: { statusCode: 200, body: { code: 0, msg: "ignored" } },
        };
      }
      return {
        kind: "message",
        message: msg,
        immediateResponse: { statusCode: 200, body: { code: 0, msg: "ok" } },
      };
    }

    return {
      kind: "ignored",
      reason: `unhandled_event:${String(eventType ?? "unknown")}`,
      response: { statusCode: 200, body: { code: 0, msg: "ignored" } },
    };
  }

  normalizeCardAction(decoded: Record<string, any>): ImCardActionEvent {
    const value =
      decoded.event?.action?.value ??
      decoded.action?.value ??
      decoded;
    const valObj =
      typeof value === "string"
        ? (() => {
            try {
              return JSON.parse(value) as Record<string, unknown>;
            } catch {
              return { resolution: value };
            }
          })()
        : value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : {};

    const eventId =
      decoded.header?.event_id ||
      decoded.uuid ||
      decoded.token_id ||
      undefined;
    const userId =
      decoded.event?.operator?.open_id ||
      decoded.open_id ||
      decoded.user_id ||
      undefined;
    const chatId =
      decoded.event?.context?.open_chat_id ||
      decoded.open_chat_id ||
      (typeof valObj.chatId === "string" ? valObj.chatId : undefined);
    const threadId =
      decoded.event?.context?.open_message_id ||
      decoded.open_message_id ||
      (typeof valObj.threadId === "string" ? valObj.threadId : undefined);

    return {
      channelId: this.channel.channelId,
      tenantId: this.channel.tenantId,
      platform: this.channel.platform,
      ...(typeof eventId === "string" ? { eventId } : {}),
      ...(typeof userId === "string" ? { userId } : {}),
      ...(typeof chatId === "string" ? { chatId } : {}),
      ...(typeof threadId === "string" ? { threadId } : {}),
      ...(typeof valObj.itemId === "string" ? { itemId: valObj.itemId } : {}),
      ...(typeof valObj.resolution === "string"
        ? { resolution: valObj.resolution }
        : {}),
      ...(typeof valObj.retry === "boolean" ? { retry: valObj.retry } : {}),
      ...(typeof valObj.command === "string" ? { command: valObj.command } : {}),
      ...(typeof valObj.runId === "string" ? { runId: valObj.runId } : {}),
      rawPayload: valObj,
    };
  }

  normalizeMessageEvent(decoded: Record<string, any>): IncomingImMessage | null {
    const event = decoded.event ?? decoded;
    const message = event?.message;
    if (!message || typeof message !== "object") return null;

    const senderType = event?.sender?.sender_type;
    if (senderType === "app") {
      // Ignore bot self-messages to prevent echo loops
      return null;
    }

    const messageId = String(message.message_id || "").trim();
    if (!messageId) return null;
    const eventId =
      (typeof decoded.header?.event_id === "string" &&
        decoded.header.event_id.trim()) ||
      (typeof decoded.uuid === "string" && decoded.uuid.trim()) ||
      messageId;
    const chatId = String(message.chat_id || "").trim() || "unknown-chat";
    const chatType = message.chat_type === "p2p" ? "direct" : "group";
    const threadId =
      String(message.root_id || message.thread_id || messageId).trim() ||
      messageId;
    const userId =
      String(
        event?.sender?.sender_id?.open_id ||
          event?.sender?.sender_id?.user_id ||
          "unknown-user",
      ).trim();

    const msgTypeRaw = String(message.message_type || "text");
    let parsedContent: Record<string, any> = {};
    if (typeof message.content === "string") {
      try {
        parsedContent = JSON.parse(message.content) as Record<string, any>;
      } catch {
        parsedContent = { text: message.content };
      }
    }

    // Group chat @bot precision filtering when botOpenId is known
    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    const rawText = String(parsedContent.text ?? "").trim();
    const explicitBotSlug = rawText.match(/@bot:([\w-]+)/)?.[1];
    if (
      chatType === "group" &&
      this.cachedBotInfo?.botOpenId &&
      !explicitBotSlug
    ) {
      if (mentions.length > 0) {
        const mentionedMe = mentions.some(
          (m: any) => m?.id?.open_id === this.cachedBotInfo?.botOpenId,
        );
        if (!mentionedMe) {
          return null;
        }
      }
    }

    // Strip Feishu mention placeholders like `@_user_1`
    let cleanedText = rawText.replace(/@_user_\d+\s*/g, "").trim();
    const mentionedBotSlug =
      explicitBotSlug || cleanedText.match(/@bot:([\w-]+)/)?.[1];
    if (mentionedBotSlug) {
      cleanedText = cleanedText.replace(/@bot:[\w-]+\s*/, "").trim();
    }

    const messageType =
      msgTypeRaw === "file"
        ? "file"
        : msgTypeRaw === "image"
          ? "image"
          : "text";

    return {
      channelId: this.channel.channelId,
      tenantId: this.channel.tenantId,
      platform: this.channel.platform,
      messageType,
      messageId,
      eventId,
      userId,
      chatId,
      chatType,
      threadId,
      content: cleanedText || rawText,
      ...(mentionedBotSlug ? { mentionedBotSlug } : {}),
      ...(typeof message.parent_id === "string" && message.parent_id
        ? {
            quote: {
              messageId: message.parent_id,
              content: "",
            },
          }
        : {}),
      ...(messageType === "file" && typeof parsedContent.file_key === "string"
        ? {
            fileKey: parsedContent.file_key,
            ...(typeof parsedContent.file_name === "string"
              ? { fileName: parsedContent.file_name }
              : {}),
          }
        : {}),
      ...(messageType === "image" && typeof parsedContent.image_key === "string"
        ? { fileKey: parsedContent.image_key }
        : {}),
    };
  }

  // ============================================================================
  // Authentication & Bot Identity Caching
  // ============================================================================

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.cachedToken.expiresAt > now
    ) {
      return this.cachedToken.token;
    }

    const secret = this.appSecret;
    if (!secret) {
      throw new TeamError(
        400,
        "FEISHU_SECRET_MISSING",
        `Environment variable ${this.channel.appSecretEnvRef ?? "appSecretEnvRef"} is not configured`,
      );
    }

    const resp = await this.fetchFn(
      `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          app_id: this.channel.appId,
          app_secret: secret,
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const data = (await resp.json()) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if (!resp.ok || data.code !== 0 || !data.tenant_access_token) {
      throw new TeamError(
        401,
        "FEISHU_AUTH_FAILED",
        data.msg || `Feishu token exchange failed (HTTP ${resp.status})`,
      );
    }

    const expireSec = Math.max(
      60,
      (typeof data.expire === "number" ? data.expire : 7200) -
        TOKEN_REFRESH_MARGIN_SEC,
    );
    this.cachedToken = {
      token: data.tenant_access_token,
      expiresAt: now + expireSec * 1000,
    };
    return data.tenant_access_token;
  }

  async fetchBotInfo(forceRefresh = false): Promise<{
    botOpenId?: string;
    botName?: string;
  }> {
    if (!forceRefresh && this.cachedBotInfo) {
      return this.cachedBotInfo;
    }
    const token = await this.getTenantAccessToken(forceRefresh);
    const resp = await this.fetchFn(`${this.baseUrl}/open-apis/bot/v3/info`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await resp.json()) as {
      code?: number;
      msg?: string;
      bot?: { open_id?: string; app_name?: string };
    };
    if (resp.ok && data.code === 0 && data.bot) {
      this.cachedBotInfo = {
        botOpenId: data.bot.open_id,
        botName: data.bot.app_name,
      };
      return this.cachedBotInfo;
    }
    return {};
  }

  async testConnection(): Promise<ImChannelTestResult> {
    const startedAt = Date.now();
    try {
      await this.getTenantAccessToken(true);
      const botInfo = await this.fetchBotInfo(true).catch(() => ({}));
      const latencyMs = Date.now() - startedAt;
      return {
        ok: true,
        channelId: this.channel.channelId,
        platform: this.channel.platform,
        connectionMode: this.channel.connectionMode,
        reachable: true,
        authenticated: true,
        ...("botOpenId" in botInfo && botInfo.botOpenId
          ? { botOpenId: botInfo.botOpenId }
          : {}),
        ...("botName" in botInfo && botInfo.botName
          ? { botName: botInfo.botName }
          : {}),
        latencyMs,
        checkedAt: Date.now(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        channelId: this.channel.channelId,
        platform: this.channel.platform,
        connectionMode: this.channel.connectionMode,
        reachable: !(err instanceof TypeError),
        authenticated: false,
        latencyMs: Date.now() - startedAt,
        checkedAt: Date.now(),
        error: msg,
      };
    }
  }

  // ============================================================================
  // Outbound Messages, Group Cards & CardKit 300ms Throttled Streaming
  // ============================================================================

  private async callFeishuApi(
    path: string,
    method: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    const token = await this.getTenantAccessToken();
    const resp = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await resp.json().catch(() => ({}))) as Record<string, any>;
    if (!resp.ok || (typeof json.code === "number" && json.code !== 0)) {
      throw new Error(
        `Feishu API ${method} ${path} failed: ${json.msg || resp.statusText || resp.status}`,
      );
    }
    return json;
  }

  async sendReply(
    target: ImReplyTarget,
    reply: OutgoingImReply,
  ): Promise<{ messageId?: string }> {
    const useCard = Boolean(
      reply.title || (reply.actions && reply.actions.length > 0) || reply.cardKind,
    );
    const msgType = useCard ? "interactive" : "text";
    const content = useCard
      ? JSON.stringify(buildFeishuInteractiveCard(reply))
      : JSON.stringify({ text: reply.content });

    const replyMsgId = target.replyToMessageId || target.threadId;
    if (replyMsgId) {
      const res = await this.callFeishuApi(
        `/open-apis/im/v1/messages/${encodeURIComponent(replyMsgId)}/reply`,
        "POST",
        {
          msg_type: msgType,
          content,
          reply_in_thread: true,
        },
      );
      return { messageId: res.data?.message_id };
    }

    const res = await this.callFeishuApi(
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
      "POST",
      {
        receive_id: target.chatId,
        msg_type: msgType,
        content,
      },
    );
    return { messageId: res.data?.message_id };
  }

  async sendGroupCard(params: {
    chatId: string;
    rootMessageId?: string;
    dedupUuid?: string;
    card: OutgoingImReply;
  }): Promise<{ messageId?: string }> {
    const content = JSON.stringify(buildFeishuInteractiveCard(params.card));
    const uuid = params.dedupUuid || randomUUID();

    if (params.rootMessageId) {
      const res = await this.callFeishuApi(
        `/open-apis/im/v1/messages/${encodeURIComponent(params.rootMessageId)}/reply`,
        "POST",
        {
          msg_type: "interactive",
          content,
          reply_in_thread: true,
          uuid,
        },
      );
      return { messageId: res.data?.message_id };
    }

    const res = await this.callFeishuApi(
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
      "POST",
      {
        receive_id: params.chatId,
        msg_type: "interactive",
        content,
        uuid,
      },
    );
    return { messageId: res.data?.message_id };
  }

  async startStream(
    target: ImReplyTarget,
    initial: OutgoingImReply,
  ): Promise<string> {
    const cardJson = buildCardKitStreamingJson(initial);
    const created = await this.callFeishuApi(
      "/open-apis/cardkit/v1/cards",
      "POST",
      {
        type: "card_json",
        data: JSON.stringify(cardJson),
      },
    );
    const cardId = String(created.data?.card_id || `card_${randomUUID()}`);

    const cardContent = JSON.stringify({
      type: "card",
      data: { card_id: cardId },
    });
    const replyMsgId = target.replyToMessageId || target.threadId;
    let messageId: string | undefined;
    if (replyMsgId) {
      const sent = await this.callFeishuApi(
        `/open-apis/im/v1/messages/${encodeURIComponent(replyMsgId)}/reply`,
        "POST",
        {
          msg_type: "interactive",
          content: cardContent,
          reply_in_thread: true,
        },
      );
      messageId = sent.data?.message_id;
    } else {
      const sent = await this.callFeishuApi(
        "/open-apis/im/v1/messages?receive_id_type=chat_id",
        "POST",
        {
          receive_id: target.chatId,
          msg_type: "interactive",
          content: cardContent,
        },
      );
      messageId = sent.data?.message_id;
    }

    this.streams.set(cardId, {
      cardId,
      messageId,
      sequence: 1,
      lastSentAt: 0,
      inFlight: Promise.resolve(),
      finalized: false,
    });
    return cardId;
  }

  private enqueueStreamPut(
    state: ActiveCardStreamState,
    content: string,
  ): Promise<void> {
    state.lastSentAt = Date.now();
    const seq = ++state.sequence;
    state.inFlight = state.inFlight
      .then(async () => {
        if (state.finalized) return;
        await this.callFeishuApi(
          `/open-apis/cardkit/v1/cards/${encodeURIComponent(state.cardId)}/elements/md_stream/content`,
          "PUT",
          {
            content,
            sequence: seq,
          },
        );
      })
      .catch(() => undefined);
    return state.inFlight;
  }

  async updateStreamContent(
    streamId: string,
    content: string,
    title?: string,
  ): Promise<void> {
    const state = this.streams.get(streamId);
    if (!state || state.finalized) return;

    const now = Date.now();
    const elapsed = now - state.lastSentAt;
    if (elapsed >= this.throttleMs && !state.throttleTimer) {
      await this.enqueueStreamPut(state, content);
      return;
    }

    state.pendingContent = content;
    if (title !== undefined) state.pendingTitle = title;
    if (!state.throttleTimer) {
      const delay = Math.max(10, this.throttleMs - elapsed);
      state.throttleTimer = setTimeout(() => {
        state.throttleTimer = undefined;
        if (state.finalized || state.pendingContent === undefined) return;
        const textToFlush = state.pendingContent;
        state.pendingContent = undefined;
        void this.enqueueStreamPut(state, textToFlush);
      }, delay);
      state.throttleTimer.unref?.();
    }
  }

  async finalizeStream(
    streamId: string,
    reply: OutgoingImReply,
  ): Promise<void> {
    const state = this.streams.get(streamId);
    if (!state || state.finalized) return;
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = undefined;
    }
    state.pendingContent = undefined;
    await state.inFlight;

    const finalSeq = ++state.sequence;
    await this.callFeishuApi(
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(state.cardId)}/elements/md_stream/content`,
      "PUT",
      {
        content: reply.content,
        sequence: finalSeq,
      },
    ).catch(() => undefined);

    const closeSeq = ++state.sequence;
    await this.callFeishuApi(
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(state.cardId)}/settings`,
      "PATCH",
      {
        settings: JSON.stringify({
          config: { streaming_mode: false },
        }),
        sequence: closeSeq,
      },
    ).catch(() => undefined);

    state.finalized = true;
    this.streams.delete(streamId);
  }

  async endStream(streamId: string): Promise<void> {
    const state = this.streams.get(streamId);
    if (!state) return;
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = undefined;
    }
    state.finalized = true;
    this.streams.delete(streamId);
  }

  // ============================================================================
  // Official `@larksuiteoapi/node-sdk` `WSClient` Long Connection
  // ============================================================================

  async start(handlers: ImLongConnHandlers): Promise<void> {
    await this.stop();
    if (!/^cli_[0-9a-fA-F]{16}$/.test(this.channel.appId)) {
      const errMsg = `Feishu longconn WSClient requires appId matching /^cli_[0-9a-fA-F]{16}$/ (received "${this.channel.appId}")`;
      this.longConnStatus = {
        connected: false,
        state: "failed",
        lastError: errMsg,
      };
      handlers.onStateChange?.(this.longConnStatus);
      throw new TeamError(400, "INVALID_FEISHU_APP_ID", errMsg);
    }
    const secret = this.appSecret;
    if (!secret) {
      const errMsg = `Missing environment variable ${this.channel.appSecretEnvRef ?? "appSecretEnvRef"} for Feishu longconn`;
      this.longConnStatus = {
        connected: false,
        state: "failed",
        lastError: errMsg,
      };
      handlers.onStateChange?.(this.longConnStatus);
      throw new TeamError(400, "FEISHU_SECRET_MISSING", errMsg);
    }

    // Best-effort prefetch botOpenId so group @bot filtering works immediately
    await this.fetchBotInfo().catch(() => undefined);

    const domain =
      this.channel.apiBaseUrl && this.channel.apiBaseUrl.trim()
        ? this.baseUrl
        : this.channel.platform === "lark" || this.channel.region === "intl"
          ? lark.Domain.Lark
          : lark.Domain.Feishu;

    const dispatcher = new lark.EventDispatcher({
      verificationToken: this.verificationToken ?? "",
      encryptKey: this.encryptKey ?? "",
      loggerLevel: lark.LoggerLevel.error,
    }).register({
      "im.message.receive_v1": async (data: any) => {
        const normalized = this.normalizeMessageEvent(
          data?.event ? data : { event: data },
        );
        if (normalized) {
          await handlers.onMessage(normalized);
        }
      },
      "card.action.trigger": async (data: any) => {
        if (!handlers.onCardAction) return {};
        const action = this.normalizeCardAction(
          data?.event ? data : { event: data },
        );
        return (await handlers.onCardAction(action)) ?? {};
      },
    });

    const updateStatus = (patch: Partial<ImLongConnStatus>) => {
      this.longConnStatus = {
        ...this.longConnStatus,
        ...patch,
      };
      handlers.onStateChange?.({ ...this.longConnStatus });
    };

    let resolveInitial: (() => void) | undefined;
    let rejectInitial: ((err: Error) => void) | undefined;
    const initialHandshake = new Promise<void>((resolve, reject) => {
      resolveInitial = resolve;
      rejectInitial = reject;
    });

    const client = new lark.WSClient({
      appId: this.channel.appId,
      appSecret: secret,
      domain,
      loggerLevel: lark.LoggerLevel.fatal,
      autoReconnect: true,
      handshakeTimeoutMs: 10_000,
      onReady: () => {
        updateStatus({
          connected: true,
          state: "connected",
          lastConnectedAt: Date.now(),
          lastError: undefined,
        });
        resolveInitial?.();
      },
      onReconnecting: () => {
        updateStatus({
          connected: false,
          state: "reconnecting",
        });
      },
      onReconnected: () => {
        updateStatus({
          connected: true,
          state: "connected",
          lastConnectedAt: Date.now(),
          lastError: undefined,
        });
      },
      onError: (err: Error) => {
        updateStatus({
          connected: false,
          state: "failed",
          lastError: err.message,
        });
        rejectInitial?.(err);
      },
    });

    this.wsClient = client;
    updateStatus({ connected: false, state: "connecting" });
    await client.start({ eventDispatcher: dispatcher });

    let handshakeTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        initialHandshake,
        new Promise<void>((resolve) => {
          handshakeTimer = setTimeout(resolve, 5_000);
          handshakeTimer.unref?.();
        }),
      ]);
    } finally {
      if (handshakeTimer) clearTimeout(handshakeTimer);
    }

    const sdkStatus = client.getConnectionStatus();
    if (sdkStatus.state === "connected") {
      updateStatus({
        connected: true,
        state: "connected",
        lastConnectedAt: this.longConnStatus.lastConnectedAt ?? Date.now(),
        lastError: undefined,
      });
    } else if (sdkStatus.state === "failed") {
      updateStatus({
        connected: false,
        state: "failed",
        lastError: this.longConnStatus.lastError ?? "Feishu WSClient failed to connect",
      });
    }
  }

  async stop(): Promise<void> {
    for (const streamId of [...this.streams.keys()]) {
      await this.endStream(streamId);
    }
    if (this.wsClient) {
      try {
        this.wsClient.close({ force: true });
      } catch {
        // ignore
      }
      this.wsClient = undefined;
    }
    this.longConnStatus = {
      ...this.longConnStatus,
      connected: false,
      state: "idle",
    };
  }

  status(): ImLongConnStatus {
    if (this.wsClient) {
      const sdk = this.wsClient.getConnectionStatus();
      return {
        connected: sdk.state === "connected",
        state: sdk.state,
        lastConnectedAt:
          this.longConnStatus.lastConnectedAt ?? sdk.lastConnectTime,
        lastError: this.longConnStatus.lastError,
      };
    }
    return { ...this.longConnStatus };
  }
}
