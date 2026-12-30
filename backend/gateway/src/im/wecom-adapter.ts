import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import WebSocket from "ws";
import type {
  ImChannelConfig,
  ImChannelTestResult,
  ImQuotedMessage,
  IncomingImMessage,
  OutgoingImReply,
} from "@aifc/protocol";
import { TeamError } from "../collaboration/orchestrator.js";
import {
  validateSafeExternalUrl,
  type ImAdapter,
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

export const DEFAULT_WECOM_API_BASE_URL = "https://qyapi.weixin.qq.com";
export const DEFAULT_WECOM_WS_ENDPOINT = "wss://openws.work.weixin.qq.com";
const WECOM_PKCS7_BLOCK_SIZE = 32;
const WECOM_STREAM_BUFFER_TTL_MS = 10 * 60 * 1000;

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * WeCom `WXBizMsgCrypt` PKCS#7 padding with a 32-byte block size.
 */
export function pkcs7Pad32(data: Buffer): Buffer {
  let padLen = WECOM_PKCS7_BLOCK_SIZE - (data.length % WECOM_PKCS7_BLOCK_SIZE);
  if (padLen === 0) {
    padLen = WECOM_PKCS7_BLOCK_SIZE;
  }
  const pad = Buffer.alloc(padLen, padLen);
  return Buffer.concat([data, pad]);
}

/**
 * WeCom `WXBizMsgCrypt` PKCS#7 unpadding with a 32-byte block size.
 */
export function pkcs7Unpad32(padded: Buffer): Buffer {
  if (
    padded.length === 0 ||
    padded.length % WECOM_PKCS7_BLOCK_SIZE !== 0
  ) {
    throw new TeamError(
      400,
      "INVALID_WECOM_PADDING",
      "Invalid WeCom PKCS#7(32) padded block length",
    );
  }
  const padLen = padded[padded.length - 1];
  if (padLen < 1 || padLen > WECOM_PKCS7_BLOCK_SIZE || padLen > padded.length) {
    throw new TeamError(
      400,
      "INVALID_WECOM_PADDING",
      "Invalid WeCom PKCS#7(32) padding byte",
    );
  }
  for (let i = padded.length - padLen; i < padded.length; i++) {
    if (padded[i] !== padLen) {
      throw new TeamError(
        400,
        "INVALID_WECOM_PADDING",
        "Corrupted WeCom PKCS#7(32) padding bytes",
      );
    }
  }
  return padded.subarray(0, padded.length - padLen);
}

export function decodeWeComAesKey(encodingAesKey: string): Buffer {
  const trimmed = encodingAesKey.trim().replace(/=+$/, "");
  if (trimmed.length !== 43) {
    throw new TeamError(
      400,
      "INVALID_WECOM_AES_KEY",
      "WeCom EncodingAESKey must be 43 Base64 characters",
    );
  }
  const key = Buffer.from(trimmed + "=", "base64");
  if (key.length !== 32) {
    throw new TeamError(
      400,
      "INVALID_WECOM_AES_KEY",
      "Decoded WeCom EncodingAESKey must be 32 bytes",
    );
  }
  return key;
}

/**
 * Computes WeCom callback signature: `SHA1(sort(token, timestamp, nonce, encrypt).join(""))`.
 */
export function computeWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
): string {
  const joined = [token, timestamp, nonce, encrypt].sort().join("");
  return createHash("sha1").update(joined, "utf8").digest("hex");
}

/**
 * Encrypts a message string using WeCom's `AES-256-CBC + PKCS7(32)` envelope:
 * `random(16B) || uint32BE(msg.byteLength) || msg || receiveId`.
 */
export function encryptWeComPayload(
  message: string,
  encodingAesKey: string,
  receiveId = "",
  randomPrefix: Buffer = randomBytes(16),
): string {
  const key = decodeWeComAesKey(encodingAesKey);
  const iv = key.subarray(0, 16);
  const msgBuf = Buffer.from(message, "utf8");
  const receiveBuf = Buffer.from(receiveId, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);

  const raw = pkcs7Pad32(
    Buffer.concat([randomPrefix.subarray(0, 16), lenBuf, msgBuf, receiveBuf]),
  );
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
  return encrypted.toString("base64");
}

/**
 * Decrypts a Base64 WeCom `encrypt` / `echostr` string using `AES-256-CBC + PKCS7(32)`.
 */
export function decryptWeComPayload(
  encryptedBase64: string,
  encodingAesKey: string,
  expectedReceiveIds?: string[],
): { message: string; receiveId: string } {
  const key = decodeWeComAesKey(encodingAesKey);
  const iv = key.subarray(0, 16);
  let cipherBuf: Buffer;
  try {
    cipherBuf = Buffer.from(encryptedBase64, "base64");
  } catch {
    throw new TeamError(400, "INVALID_WECOM_BASE64", "Invalid Base64 ciphertext");
  }
  if (cipherBuf.length === 0 || cipherBuf.length % 16 !== 0) {
    throw new TeamError(
      400,
      "INVALID_WECOM_CIPHERTEXT",
      "Invalid WeCom ciphertext block size",
    );
  }

  let unpadded: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, iv);
    decipher.setAutoPadding(false);
    const decrypted = Buffer.concat([
      decipher.update(cipherBuf),
      decipher.final(),
    ]);
    unpadded = pkcs7Unpad32(decrypted);
  } catch (err) {
    if (err instanceof TeamError) throw err;
    throw new TeamError(
      401,
      "WECOM_DECRYPT_FAILED",
      "Failed to decrypt WeCom payload",
    );
  }

  if (unpadded.length < 20) {
    throw new TeamError(
      400,
      "INVALID_WECOM_PAYLOAD",
      "Decrypted WeCom payload is shorter than 20-byte header",
    );
  }
  const msgLen = unpadded.readUInt32BE(16);
  if (msgLen < 0 || 20 + msgLen > unpadded.length) {
    throw new TeamError(
      400,
      "INVALID_WECOM_MSG_LEN",
      "Invalid message length header in WeCom payload",
    );
  }
  const message = unpadded.subarray(20, 20 + msgLen).toString("utf8");
  const receiveId = unpadded.subarray(20 + msgLen).toString("utf8");

  const validIds = (expectedReceiveIds ?? []).filter(Boolean);
  if (receiveId && validIds.length > 0 && !validIds.includes(receiveId)) {
    throw new TeamError(
      401,
      "WECOM_CORPID_MISMATCH",
      `WeCom receiveId "${receiveId}" does not match channel configuration`,
    );
  }
  return { message, receiveId };
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const cdataRe = new RegExp(
    `<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`,
    "i",
  );
  const cdataMatch = xml.match(cdataRe);
  if (cdataMatch) return cdataMatch[1];
  const plainRe = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const plainMatch = xml.match(plainRe);
  return plainMatch ? plainMatch[1].trim() : undefined;
}

interface WeComStreamBuffer {
  streamId: string;
  reqId?: string;
  chatId: string;
  content: string;
  finished: boolean;
  updatedAt: number;
}

export interface WeComAdapterOptions {
  fetchImpl?: typeof fetch;
  reconnectBaseDelayMs?: number;
  heartbeatIntervalMs?: number;
}

export class WeComImAdapter
  implements ImAdapter, ImStreamSender, ImGroupCardSender, ImLongConnRunner
{
  readonly channel: ImChannelConfig;
  private readonly apiBaseUrl: string;
  private readonly wsEndpointUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly reconnectBaseDelayMs: number;
  private readonly heartbeatIntervalMs: number;

  private cachedAccessToken?: { token: string; expiresAt: number };
  private readonly streamBuffers = new Map<string, WeComStreamBuffer>();

  private ws?: WebSocket;
  private stopped = true;
  private reconnectTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private longConnHandlers?: ImLongConnHandlers;
  private longConnStatus: ImLongConnStatus = {
    connected: false,
    state: "idle",
  };

  constructor(channel: ImChannelConfig, options?: WeComAdapterOptions) {
    this.channel = channel;
    this.apiBaseUrl = channel.apiBaseUrl?.trim()
      ? validateSafeExternalUrl(channel.apiBaseUrl, { allowWs: false })
      : DEFAULT_WECOM_API_BASE_URL;
    this.wsEndpointUrl = channel.wsEndpoint?.trim()
      ? validateSafeExternalUrl(channel.wsEndpoint, { allowWs: true })
      : DEFAULT_WECOM_WS_ENDPOINT;
    this.fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.reconnectBaseDelayMs = options?.reconnectBaseDelayMs ?? 1_000;
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 25_000;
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

  private get encodingAesKey(): string | undefined {
    return this.channel.encryptKeyEnvRef
      ? process.env[this.channel.encryptKeyEnvRef]?.trim()
      : undefined;
  }

  private get expectedReceiveIds(): string[] {
    return [
      this.channel.corpId ?? "",
      this.channel.appId ?? "",
      this.channel.agentId ?? "",
    ].filter(Boolean);
  }

  private extractEncryptedField(req: ImWebhookRequest): string {
    if (req.method.toUpperCase() === "GET") {
      const echostr = req.query.get("echostr");
      if (!echostr) {
        throw new TeamError(
          400,
          "MISSING_WECOM_ECHOSTR",
          "Missing echostr query parameter on WeCom GET verification",
        );
      }
      return echostr;
    }

    const rawText = req.rawBody.toString("utf8").trim();
    if (!rawText) {
      throw new TeamError(400, "EMPTY_WECOM_BODY", "Empty WeCom callback body");
    }
    if (rawText.startsWith("<")) {
      const enc = extractXmlTag(rawText, "Encrypt");
      if (!enc) {
        throw new TeamError(
          400,
          "MISSING_WECOM_ENCRYPT",
          "Missing <Encrypt> in WeCom XML callback",
        );
      }
      return enc;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed =
        req.parsedBody && typeof req.parsedBody === "object"
          ? (req.parsedBody as Record<string, unknown>)
          : (JSON.parse(rawText) as Record<string, unknown>);
    } catch {
      throw new TeamError(400, "INVALID_WECOM_JSON", "Malformed WeCom JSON body");
    }
    if (typeof parsed.encrypt !== "string" || !parsed.encrypt.trim()) {
      throw new TeamError(
        400,
        "MISSING_WECOM_ENCRYPT",
        "Missing encrypt field in WeCom JSON callback",
      );
    }
    return parsed.encrypt.trim();
  }

  verifyCallback(req: ImWebhookRequest): void {
    const token = this.verificationToken;
    if (!token) {
      throw new TeamError(
        401,
        "WECOM_TOKEN_MISSING",
        "WeCom verificationTokenEnvRef is not configured",
      );
    }
    const msgSignature =
      req.query.get("msg_signature") ?? req.query.get("msgsignature") ?? "";
    const timestamp = req.query.get("timestamp") ?? "";
    const nonce = req.query.get("nonce") ?? "";
    if (!msgSignature || !timestamp || !nonce) {
      throw new TeamError(
        401,
        "MISSING_WECOM_SIGNATURE",
        "Missing msg_signature, timestamp, or nonce on WeCom callback",
      );
    }
    const encrypt = this.extractEncryptedField(req);
    const expected = computeWeComSignature(token, timestamp, nonce, encrypt);
    if (!safeEqualStrings(msgSignature.toLowerCase(), expected.toLowerCase())) {
      throw new TeamError(
        401,
        "INVALID_WECOM_SIGNATURE",
        "WeCom SHA1 msg_signature mismatch",
      );
    }
  }

  handleUrlVerification(req: ImWebhookRequest): ImWebhookResponse | null {
    if (req.method.toUpperCase() !== "GET") {
      return null;
    }
    const echostr = req.query.get("echostr");
    if (!echostr) return null;

    this.verifyCallback(req);
    const aesKey = this.encodingAesKey;
    if (!aesKey) {
      throw new TeamError(
        401,
        "WECOM_AES_KEY_MISSING",
        "WeCom encryptKeyEnvRef (EncodingAESKey) is not configured",
      );
    }
    const { message } = decryptWeComPayload(
      echostr,
      aesKey,
      this.expectedReceiveIds,
    );
    return {
      statusCode: 200,
      contentType: "text/plain; charset=utf-8",
      body: message,
    };
  }

  private wrapEncryptedJsonResponse(payload: Record<string, unknown>): ImWebhookResponse {
    const aesKey = this.encodingAesKey;
    const token = this.verificationToken;
    if (!aesKey || !token) {
      return { statusCode: 200, body: payload };
    }
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(8).toString("hex");
    const encrypt = encryptWeComPayload(
      JSON.stringify(payload),
      aesKey,
      this.channel.corpId ?? "",
    );
    const msgsignature = computeWeComSignature(token, timestamp, nonce, encrypt);
    return {
      statusCode: 200,
      body: {
        encrypt,
        msgsignature,
        timestamp,
        nonce,
      },
    };
  }

  private gcStreamBuffers(): void {
    const cutoff = Date.now() - WECOM_STREAM_BUFFER_TTL_MS;
    for (const [id, entry] of this.streamBuffers.entries()) {
      if (entry.updatedAt < cutoff) {
        this.streamBuffers.delete(id);
      }
    }
  }

  async parseCallback(req: ImWebhookRequest): Promise<ImParsedCallback> {
    const urlVerify = this.handleUrlVerification(req);
    if (urlVerify) {
      return { kind: "url_verification", response: urlVerify };
    }

    this.verifyCallback(req);
    const aesKey = this.encodingAesKey;
    if (!aesKey) {
      throw new TeamError(
        401,
        "WECOM_AES_KEY_MISSING",
        "WeCom encryptKeyEnvRef (EncodingAESKey) is not configured",
      );
    }
    const encrypt = this.extractEncryptedField(req);
    const { message: plain } = decryptWeComPayload(
      encrypt,
      aesKey,
      this.expectedReceiveIds,
    );

    const trimmed = plain.trim();
    if (trimmed.startsWith("<")) {
      const msgType = (extractXmlTag(trimmed, "MsgType") ?? "text").toLowerCase();
      if (msgType !== "text") {
        return {
          kind: "ignored",
          reason: `unsupported_wecom_xml:${msgType}`,
          response: { statusCode: 200, contentType: "text/plain", body: "success" },
        };
      }
      const msgId = extractXmlTag(trimmed, "MsgId") || `wecom_${randomUUID()}`;
      const userId = extractXmlTag(trimmed, "FromUserName") || "wecom-user";
      const chatId = extractXmlTag(trimmed, "ChatId") || userId;
      const rawContent = extractXmlTag(trimmed, "Content") || "";
      const normalized = this.buildIncomingMessage({
        messageId: msgId,
        userId,
        chatId,
        chatType: extractXmlTag(trimmed, "ChatId") ? "group" : "direct",
        rawText: rawContent,
      });
      return {
        kind: "message",
        message: normalized,
        immediateResponse: {
          statusCode: 200,
          contentType: "text/plain; charset=utf-8",
          body: "success",
        },
      };
    }

    let payload: Record<string, any>;
    try {
      payload = JSON.parse(trimmed) as Record<string, any>;
    } catch {
      throw new TeamError(
        400,
        "INVALID_DECRYPTED_WECOM_JSON",
        "Decrypted WeCom payload is neither valid XML nor JSON",
      );
    }

    const msgType = String(payload.msgtype || "").toLowerCase();
    if (msgType === "stream") {
      this.gcStreamBuffers();
      const streamId = String(payload.stream?.id || "").trim();
      const buf = this.streamBuffers.get(streamId);
      const streamReply = {
        msgtype: "stream",
        stream: {
          id: streamId,
          finish: buf ? buf.finished : true,
          content: buf ? buf.content : "（流式输出已结束）",
        },
      };
      return {
        kind: "stream_refresh",
        streamId,
        response: this.wrapEncryptedJsonResponse(streamReply),
      };
    }

    if (msgType === "text" || msgType === "mixed") {
      const normalized = this.normalizeBotJsonMessage(payload);
      if (!normalized) {
        return {
          kind: "ignored",
          reason: "empty_wecom_message",
          response: { statusCode: 200, body: {} },
        };
      }

      let immediateResponse: ImWebhookResponse = {
        statusCode: 200,
        body: {},
      };
      if (this.channel.streamOutputEnabled) {
        this.gcStreamBuffers();
        const streamId = `wcstream_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        this.streamBuffers.set(streamId, {
          streamId,
          chatId: normalized.chatId,
          content: "⏳ 正在分析请求并编排执行任务...",
          finished: false,
          updatedAt: Date.now(),
        });
        normalized.extra = {
          ...(normalized.extra ?? {}),
          preallocatedStreamId: streamId,
        };
        immediateResponse = this.wrapEncryptedJsonResponse({
          msgtype: "stream",
          stream: {
            id: streamId,
            finish: false,
            content: "⏳ 正在分析请求并编排执行任务...",
          },
        });
      }

      return {
        kind: "message",
        message: normalized,
        immediateResponse,
      };
    }

    return {
      kind: "ignored",
      reason: `unhandled_wecom_msgtype:${msgType}`,
      response: { statusCode: 200, body: {} },
    };
  }

  private parseQuote(rawQuote: any): ImQuotedMessage | undefined {
    if (!rawQuote || typeof rawQuote !== "object") return undefined;
    const qType = String(rawQuote.msgtype || "text");
    const content =
      qType === "text"
        ? String(rawQuote.text?.content ?? "")
        : `[${qType}]`;
    return {
      messageId: String(rawQuote.msgid || "quoted"),
      content,
      ...(typeof rawQuote.from?.userid === "string"
        ? { senderId: rawQuote.from.userid }
        : {}),
      ...(qType !== "text" ? { nonTextType: qType } : {}),
    };
  }

  private buildIncomingMessage(params: {
    messageId: string;
    eventId?: string;
    userId: string;
    chatId: string;
    chatType: "direct" | "group";
    rawText: string;
    quote?: ImQuotedMessage;
    reqId?: string;
  }): IncomingImMessage {
    let cleaned = params.rawText.trim();
    const mentionedBotSlug = cleaned.match(/@bot:([\w-]+)/)?.[1];
    if (mentionedBotSlug) {
      cleaned = cleaned.replace(/@bot:[\w-]+\s*/, "").trim();
    } else {
      // Strip leading WeCom `@BotName ` mention in group chats
      cleaned = cleaned.replace(/^@[^\s@]+\s+/, "").trim() || cleaned;
    }

    return {
      channelId: this.channel.channelId,
      tenantId: this.channel.tenantId,
      platform: "wecom",
      messageType: "text",
      messageId: params.messageId,
      eventId: params.eventId ?? params.messageId,
      userId: params.userId,
      chatId: params.chatId,
      chatType: params.chatType,
      // WeCom lacks nested threads; threadId defaults to messageId (manager binds by user sessionMode)
      threadId: params.messageId,
      content: cleaned || params.rawText.trim(),
      ...(mentionedBotSlug ? { mentionedBotSlug } : {}),
      ...(params.quote ? { quote: params.quote } : {}),
      ...(params.reqId ? { extra: { reqId: params.reqId } } : {}),
    };
  }

  private normalizeBotJsonMessage(
    payload: Record<string, any>,
    reqId?: string,
  ): IncomingImMessage | null {
    const messageId = String(payload.msgid || "").trim();
    if (!messageId) return null;
    const userId = String(payload.from?.userid || "wecom-user").trim();
    const chatType = payload.chattype === "group" ? "group" : "direct";
    const chatId =
      chatType === "group"
        ? String(payload.chatid || userId).trim()
        : String(payload.chatid || userId).trim();

    let rawText = "";
    if (payload.msgtype === "text") {
      rawText = String(payload.text?.content ?? "");
    } else if (
      payload.msgtype === "mixed" &&
      Array.isArray(payload.mixed?.msg_item)
    ) {
      rawText = payload.mixed.msg_item
        .map((item: any) =>
          item?.msgtype === "text" ? String(item.text?.content ?? "") : "",
        )
        .filter(Boolean)
        .join("\n");
    }
    if (!rawText.trim()) return null;

    const quote = this.parseQuote(payload.quote);
    return this.buildIncomingMessage({
      messageId,
      userId,
      chatId,
      chatType,
      rawText,
      quote,
      reqId,
    });
  }

  // ============================================================================
  // Outbound Replies, Stream Updates & Connectivity Probe
  // ============================================================================

  private async getWeComAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedAccessToken && this.cachedAccessToken.expiresAt > now) {
      return this.cachedAccessToken.token;
    }
    const corpId = this.channel.corpId?.trim();
    const secret = this.appSecret;
    if (!corpId || !secret) {
      throw new TeamError(
        400,
        "WECOM_CREDENTIALS_MISSING",
        "WeCom corpId or appSecretEnvRef is not configured for REST API calls",
      );
    }
    const url = `${this.apiBaseUrl}/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(secret)}`;
    const resp = await this.fetchFn(url, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await resp.json()) as {
      errcode?: number;
      errmsg?: string;
      access_token?: string;
      expires_in?: number;
    };
    if (!resp.ok || (data.errcode && data.errcode !== 0) || !data.access_token) {
      throw new TeamError(
        401,
        "WECOM_AUTH_FAILED",
        data.errmsg || `WeCom gettoken failed (HTTP ${resp.status})`,
      );
    }
    this.cachedAccessToken = {
      token: data.access_token,
      expiresAt: now + Math.max(60, (data.expires_in ?? 7200) - 300) * 1000,
    };
    return data.access_token;
  }

  async testConnection(): Promise<ImChannelTestResult> {
    const startedAt = Date.now();
    if (this.channel.connectionMode === "longconn") {
      const wsStatus = this.status();
      if (wsStatus.connected) {
        return {
          ok: true,
          channelId: this.channel.channelId,
          platform: "wecom",
          connectionMode: "longconn",
          reachable: true,
          authenticated: true,
          botName: this.channel.name,
          latencyMs: Date.now() - startedAt,
          checkedAt: Date.now(),
        };
      }
      if (!this.appSecret) {
        return {
          ok: false,
          channelId: this.channel.channelId,
          platform: "wecom",
          connectionMode: "longconn",
          reachable: false,
          authenticated: false,
          latencyMs: Date.now() - startedAt,
          checkedAt: Date.now(),
          error: `Environment variable ${this.channel.appSecretEnvRef ?? "appSecretEnvRef"} is not set`,
        };
      }
    }

    if (this.channel.corpId && this.appSecret) {
      try {
        await this.getWeComAccessToken();
        return {
          ok: true,
          channelId: this.channel.channelId,
          platform: "wecom",
          connectionMode: this.channel.connectionMode,
          reachable: true,
          authenticated: true,
          botName: this.channel.name,
          latencyMs: Date.now() - startedAt,
          checkedAt: Date.now(),
        };
      } catch (err) {
        return {
          ok: false,
          channelId: this.channel.channelId,
          platform: "wecom",
          connectionMode: this.channel.connectionMode,
          reachable: !(err instanceof TypeError),
          authenticated: false,
          latencyMs: Date.now() - startedAt,
          checkedAt: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const hasWebhookSecrets = Boolean(
      this.verificationToken && this.encodingAesKey,
    );
    return {
      ok: hasWebhookSecrets,
      channelId: this.channel.channelId,
      platform: "wecom",
      connectionMode: this.channel.connectionMode,
      reachable: hasWebhookSecrets,
      authenticated: hasWebhookSecrets,
      botName: this.channel.name,
      latencyMs: Date.now() - startedAt,
      checkedAt: Date.now(),
      ...(hasWebhookSecrets
        ? {}
        : {
            error:
              "WeCom webhook mode requires verificationTokenEnvRef and encryptKeyEnvRef environment variables",
          }),
    };
  }

  private sendWsFrame(frame: Record<string, unknown>): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
      return true;
    }
    return false;
  }

  async sendReply(
    target: ImReplyTarget,
    reply: OutgoingImReply,
  ): Promise<{ messageId?: string }> {
    const markdownBody = reply.title
      ? `### ${reply.title}\n${reply.content}`
      : reply.content;

    if (
      this.sendWsFrame({
        cmd: "aibot_respond_msg",
        headers: { req_id: target.replyToMessageId || randomUUID() },
        body: {
          chatid: target.chatId,
          msgtype: "markdown",
          markdown: { content: markdownBody },
        },
      })
    ) {
      return { messageId: `ws_${randomUUID().slice(0, 8)}` };
    }

    if (this.channel.corpId && this.appSecret) {
      const token = await this.getWeComAccessToken();
      const resp = await this.fetchFn(
        `${this.apiBaseUrl}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            touser: target.userId || target.chatId,
            msgtype: "markdown",
            ...(this.channel.agentId
              ? { agentid: Number(this.channel.agentId) || this.channel.agentId }
              : {}),
            markdown: { content: markdownBody },
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      const data = (await resp.json().catch(() => ({}))) as {
        msgid?: string;
      };
      return { messageId: data.msgid };
    }

    return {};
  }

  async sendGroupCard(params: {
    chatId: string;
    rootMessageId?: string;
    dedupUuid?: string;
    card: OutgoingImReply;
  }): Promise<{ messageId?: string }> {
    const actionHints =
      params.card.actions && params.card.actions.length > 0
        ? "\n\n" +
          params.card.actions
            .map((a) => `> - **${a.label}**: 回复 \`${String(a.payload.resolution ?? a.label)}\``)
            .join("\n")
        : "";
    return this.sendReply(
      {
        chatId: params.chatId,
        replyToMessageId: params.rootMessageId,
      },
      {
        ...params.card,
        content: params.card.content + actionHints,
      },
    );
  }

  async startStream(
    target: ImReplyTarget & { preallocatedStreamId?: string; reqId?: string },
    initial: OutgoingImReply,
  ): Promise<string> {
    this.gcStreamBuffers();
    const streamId =
      target.preallocatedStreamId ||
      `wcstream_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const content = initial.title
      ? `**${initial.title}**\n${initial.content}`
      : initial.content;

    this.streamBuffers.set(streamId, {
      streamId,
      reqId: target.reqId,
      chatId: target.chatId,
      content,
      finished: false,
      updatedAt: Date.now(),
    });

    this.sendWsFrame({
      cmd: "aibot_respond_msg",
      headers: { req_id: target.reqId || streamId },
      body: {
        chatid: target.chatId,
        msgtype: "stream",
        stream: {
          id: streamId,
          finish: false,
          content,
        },
      },
    });
    return streamId;
  }

  async updateStreamContent(
    streamId: string,
    content: string,
    title?: string,
  ): Promise<void> {
    const buf = this.streamBuffers.get(streamId);
    if (!buf || buf.finished) return;
    buf.content = title ? `**${title}**\n${content}` : content;
    buf.updatedAt = Date.now();

    this.sendWsFrame({
      cmd: "aibot_respond_msg",
      headers: { req_id: buf.reqId || streamId },
      body: {
        chatid: buf.chatId,
        msgtype: "stream",
        stream: {
          id: streamId,
          finish: false,
          content: buf.content,
        },
      },
    });
  }

  async finalizeStream(
    streamId: string,
    reply: OutgoingImReply,
  ): Promise<void> {
    const buf = this.streamBuffers.get(streamId);
    const finalContent = reply.title
      ? `**${reply.title}**\n${reply.content}`
      : reply.content;
    if (buf) {
      buf.content = finalContent;
      buf.finished = true;
      buf.updatedAt = Date.now();
    }

    this.sendWsFrame({
      cmd: "aibot_respond_msg",
      headers: { req_id: buf?.reqId || streamId },
      body: {
        chatid: buf?.chatId,
        msgtype: "stream",
        stream: {
          id: streamId,
          finish: true,
          content: finalContent,
        },
      },
    });
  }

  async endStream(streamId: string): Promise<void> {
    const buf = this.streamBuffers.get(streamId);
    if (buf) {
      buf.finished = true;
      buf.updatedAt = Date.now();
    }
  }

  /** Used for read-only inspection of current buffered stream state. */
  getStreamBufferSnapshot(
    streamId: string,
  ): { content: string; finished: boolean } | undefined {
    const buf = this.streamBuffers.get(streamId);
    return buf ? { content: buf.content, finished: buf.finished } : undefined;
  }

  // ============================================================================
  // WeCom Intelligent Bot WebSocket Long Connection (`longconn`)
  // ============================================================================

  private updateWsStatus(patch: Partial<ImLongConnStatus>): void {
    this.longConnStatus = {
      ...this.longConnStatus,
      ...patch,
    };
    this.longConnHandlers?.onStateChange?.({ ...this.longConnStatus });
  }

  async start(handlers: ImLongConnHandlers): Promise<void> {
    await this.stop();
    const secret = this.appSecret;
    if (!secret) {
      const errMsg = `Missing environment variable ${this.channel.appSecretEnvRef ?? "appSecretEnvRef"} for WeCom longconn`;
      this.longConnHandlers = handlers;
      this.updateWsStatus({
        connected: false,
        state: "failed",
        lastError: errMsg,
      });
      throw new TeamError(400, "WECOM_SECRET_MISSING", errMsg);
    }

    this.stopped = false;
    this.reconnectAttempt = 0;
    this.longConnHandlers = handlers;
    await this.openWebSocket(secret, true);
  }

  private openWebSocket(secret: string, waitInitialOpen: boolean): Promise<void> {
    this.updateWsStatus({
      connected: false,
      state: this.reconnectAttempt > 0 ? "reconnecting" : "connecting",
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsEndpointUrl);
      this.ws = ws;

      const finishOnce = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (!waitInitialOpen) {
          resolve();
          return;
        }
        if (err) reject(err);
        else resolve();
      };

      ws.on("open", () => {
        if (this.stopped || this.ws !== ws) {
          try {
            ws.terminate();
          } catch {}
          finishOnce();
          return;
        }
        this.reconnectAttempt = 0;
        const subReqId = `sub_${randomUUID().slice(0, 8)}`;
        ws.send(
          JSON.stringify({
            cmd: "aibot_subscribe",
            headers: { req_id: subReqId },
            body: {
              bot_id: this.channel.agentId || this.channel.appId,
              secret,
            },
          }),
        );
        this.updateWsStatus({
          connected: true,
          state: "connected",
          lastConnectedAt: Date.now(),
          lastError: undefined,
        });
        this.startHeartbeatLoop(ws);
        finishOnce();
      });

      ws.on("message", (raw) => {
        if (this.stopped || this.ws !== ws) return;
        this.handleWsFrame(raw);
      });

      ws.on("error", (err) => {
        if (this.ws === ws) {
          this.updateWsStatus({
            connected: false,
            state: this.stopped ? "idle" : "failed",
            lastError: err.message,
          });
        }
        finishOnce(err);
      });

      ws.on("close", () => {
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = undefined;
        }
        if (this.stopped || this.ws !== ws) {
          finishOnce();
          return;
        }
        this.ws = undefined;
        this.scheduleReconnect(secret);
        finishOnce();
      });
    });
  }

  private startHeartbeatLoop(ws: WebSocket): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    this.pingTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      ws.send(
        JSON.stringify({
          cmd: "ping",
          headers: { req_id: `ping_${Date.now()}` },
        }),
      );
    }, this.heartbeatIntervalMs);
    this.pingTimer.unref?.();
  }

  private scheduleReconnect(secret: string): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const delay = Math.min(
      30_000,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempt - 1),
    );
    this.updateWsStatus({
      connected: false,
      state: "reconnecting",
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) return;
      void this.openWebSocket(secret, false).catch(() => undefined);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private handleWsFrame(raw: WebSocket.RawData): void {
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    let frame: Record<string, any>;
    try {
      frame = JSON.parse(text) as Record<string, any>;
    } catch {
      return;
    }

    if (typeof frame.errcode === "number" && frame.errcode !== 0) {
      this.updateWsStatus({
        lastError: String(frame.errmsg || `WeCom WS errcode=${frame.errcode}`),
      });
      return;
    }

    const cmd = String(frame.cmd || "");
    if (
      cmd === "aibot_msg_callback" ||
      cmd === "message" ||
      frame.body?.msgtype
    ) {
      const body = frame.body ?? frame;
      const reqId =
        typeof frame.headers?.req_id === "string"
          ? frame.headers.req_id
          : undefined;
      const msg = this.normalizeBotJsonMessage(body, reqId);
      if (msg && this.longConnHandlers) {
        void Promise.resolve(this.longConnHandlers.onMessage(msg)).catch(
          (err) => {
            console.error("[gateway:im:wecom] Failed handling WS message:", err);
          },
        );
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = undefined;
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }
    this.longConnStatus = {
      ...this.longConnStatus,
      connected: false,
      state: "idle",
    };
  }

  status(): ImLongConnStatus {
    return { ...this.longConnStatus };
  }
}
