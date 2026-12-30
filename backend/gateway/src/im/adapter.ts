import { isIP } from "node:net";
import type {
  ImChannelConfig,
  ImChannelTestResult,
  ImPlatform,
  IncomingImMessage,
  OutgoingImReply,
} from "@aifc/protocol";
import { ProjectError } from "../db/project-space-store.js";

/**
 * AIFutureCity Round 4 (R4) Unified IM Channel Adapter Interfaces & SSRF Guard
 *
 * Modeled after `KB-Engine/internal/im/adapter.go`:
 * - `ImAdapter` (mandatory callback verification, parsing & outbound replies)
 * - `ImStreamSender` (optional streaming card / incremental stream responder)
 * - `ImGroupCardSender` (optional group/thread interactive decision & settlement cards)
 * - `ImLongConnRunner` (optional inbound WebSocket long-connection runner)
 */

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.internal",
  "metadata.google.internal",
  "instance-data",
  "169.254.169.254",
  "100.100.100.200",
  "fd00:ec2::254",
]);

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return nums as [number, number, number, number];
}

export function isMetadataIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  // AWS / GCP / Azure / OpenStack link-local metadata 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  // Alibaba Cloud metadata 100.100.100.200
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

export function isPrivateOrReservedIpv4(
  octets: [number, number, number, number],
  allowLoopback = false,
): boolean {
  if (isMetadataIpv4(octets)) return true;
  const [a, b] = octets;
  if (a === 127) {
    return !(
      allowLoopback &&
      octets[0] === 127 &&
      octets[1] === 0 &&
      octets[2] === 0 &&
      octets[3] === 1
    );
  }
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a >= 224) return true; // Multicast & reserved 224.0.0.0/4, 240.0.0.0/4
  return false;
}

function extractMappedIpv4FromIpv6(ipv6: string): [number, number, number, number] | null {
  const lower = ipv6.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const tail = lower.slice("::ffff:".length);
  const dotted = parseIpv4Octets(tail);
  if (dotted) return dotted;
  // WHATWG URL normalizes ::ffff:169.254.169.254 -> ::ffff:a9fe:a9fe
  const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

export function isPrivateOrReservedIpv6(ip: string, allowLoopback = false): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::1") return !allowLoopback;
  if (normalized === "::" || normalized === "0:0:0:0:0:0:0:0") return true;
  if (normalized === "fd00:ec2::254") return true; // AWS IPv6 IMDS
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
    return true; // fe80::/10 link-local
  }
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true; // fc00::/7 unique local
  }
  const mappedV4 = extractMappedIpv4FromIpv6(normalized);
  if (mappedV4) {
    return isPrivateOrReservedIpv4(mappedV4, allowLoopback);
  }
  return false;
}

export interface SafeUrlValidationOptions {
  /** Allow `wss://` (and `ws://` on loopback when `allowLoopback` is enabled), masking as `https://` for URL/IP checks. */
  allowWs?: boolean;
  /** Allow `http://127.0.0.1` / `ws://127.0.0.1` (e.g. local mock upstream in tests or explicit local provider). */
  allowLoopback?: boolean;
  /** Allow non-loopback `http://` (never allowed for IM webhooks/endpoints; optional for local LLM providers). */
  allowHttp?: boolean;
}

/**
 * Validates an outbound endpoint URL against SSRF rules:
 * - Masks `wss://` as `https://` (and `ws://` as `http://` when `allowWs` is true) to validate host & IP literals.
 * - Rejects cloud metadata endpoints (`169.254.169.254`, `100.100.100.200`, `metadata.google.internal`, etc.) unconditionally.
 * - Rejects private RFC1918/CGNAT/link-local/loopback IPv4 & IPv6 addresses and `.local` / `.internal` hosts.
 */
export function validateSafeExternalUrl(
  rawUrl: string,
  options?: SafeUrlValidationOptions,
): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new ProjectError(400, "Endpoint URL must be a non-empty string");
  }
  const trimmed = rawUrl.trim();
  if (/[\s\\#]/.test(trimmed)) {
    throw new ProjectError(400, "Endpoint URL contains disallowed characters");
  }

  const allowWs = Boolean(options?.allowWs);
  const allowLoopback =
    options?.allowLoopback ?? process.env.AIFC_ALLOW_IM_LOOPBACK === "1";

  let masked = trimmed;
  let originalScheme = "";
  if (/^wss:\/\//i.test(trimmed)) {
    if (!allowWs) {
      throw new ProjectError(400, "WebSocket scheme wss:// is not permitted for this URL");
    }
    originalScheme = "wss:";
    masked = "https://" + trimmed.slice(6);
  } else if (/^ws:\/\//i.test(trimmed)) {
    if (!allowWs) {
      throw new ProjectError(400, "WebSocket scheme ws:// is not permitted for this URL");
    }
    originalScheme = "ws:";
    masked = "http://" + trimmed.slice(5);
  }

  let parsed: URL;
  try {
    parsed = new URL(masked);
  } catch {
    throw new ProjectError(400, "Malformed endpoint URL");
  }

  if (parsed.username || parsed.password) {
    throw new ProjectError(400, "Endpoint URL must not embed credentials");
  }

  const rawHostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const bareHost = rawHostname.replace(/^\[|\]$/g, "");
  if (!bareHost) {
    throw new ProjectError(400, "Endpoint URL is missing hostname");
  }

  if (BLOCKED_METADATA_HOSTS.has(bareHost)) {
    throw new ProjectError(400, `Blocked cloud metadata host in URL: ${bareHost}`);
  }

  const ipVersion = isIP(bareHost);
  const isLoopbackHost =
    bareHost === "127.0.0.1" ||
    (allowLoopback && (bareHost === "localhost" || bareHost === "::1"));

  if (parsed.protocol === "https:") {
    // valid secure transport (https:// or masked wss://)
  } else if (parsed.protocol === "http:") {
    if (!(allowLoopback && isLoopbackHost) && !options?.allowHttp) {
      const schemeLabel = originalScheme || "http:";
      throw new ProjectError(
        400,
        `Insecure scheme ${schemeLabel} is not allowed; use ${allowWs ? "wss://" : "https://"}`,
      );
    }
  } else {
    throw new ProjectError(400, `Unsupported URL protocol: ${parsed.protocol}`);
  }

  if (ipVersion === 4) {
    const octets = parseIpv4Octets(bareHost);
    if (!octets || isPrivateOrReservedIpv4(octets, allowLoopback)) {
      throw new ProjectError(
        400,
        `SSRF protection rejected private or reserved IPv4 address: ${bareHost}`,
      );
    }
  } else if (ipVersion === 6) {
    if (isPrivateOrReservedIpv6(bareHost, allowLoopback)) {
      throw new ProjectError(
        400,
        `SSRF protection rejected private or reserved IPv6 address: ${bareHost}`,
      );
    }
  } else {
    // Reject octal/hex/integer IPv4 bypasses such as 0x7f000001 or 2130706433
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(bareHost) || /^(?:0\d+\.){3}0\d+$/.test(bareHost)) {
      throw new ProjectError(
        400,
        `SSRF protection rejected non-canonical numeric IP host: ${bareHost}`,
      );
    }
    if (
      (!isLoopbackHost &&
        (bareHost === "localhost" ||
          bareHost.endsWith(".localhost") ||
          bareHost.endsWith(".local") ||
          bareHost.endsWith(".internal"))) ||
      bareHost.endsWith(". metadata.google.internal")
    ) {
      throw new ProjectError(
        400,
        `SSRF protection rejected internal hostname: ${bareHost}`,
      );
    }
  }

  return trimmed.replace(/\/+$/, "");
}

// ============================================================================
// Unified IM Adapter Interfaces
// ============================================================================

export interface ImWebhookRequest {
  method: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
  parsedBody?: unknown;
}

export interface ImWebhookResponse {
  statusCode?: number;
  contentType?: string;
  body: unknown;
}

export interface ImReplyTarget {
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  userId?: string;
}

export interface ImCardActionEvent {
  channelId: string;
  tenantId: string;
  platform: ImPlatform;
  eventId?: string;
  userId?: string;
  chatId?: string;
  threadId?: string;
  itemId?: string;
  resolution?: string;
  retry?: boolean;
  command?: string;
  runId?: string;
  rawPayload: Record<string, unknown>;
}

export type ImParsedCallback =
  | {
      kind: "url_verification";
      response: ImWebhookResponse;
    }
  | {
      kind: "stream_refresh";
      streamId: string;
      response: ImWebhookResponse;
    }
  | {
      kind: "message";
      message: IncomingImMessage;
      immediateResponse?: ImWebhookResponse;
    }
  | {
      kind: "card_action";
      action: ImCardActionEvent;
      immediateResponse?: ImWebhookResponse;
    }
  | {
      kind: "ignored";
      reason?: string;
      response?: ImWebhookResponse;
    };

export interface ImAdapter {
  readonly channel: ImChannelConfig;
  verifyCallback(req: ImWebhookRequest): Promise<void> | void;
  handleUrlVerification(
    req: ImWebhookRequest,
  ): Promise<ImWebhookResponse | null> | ImWebhookResponse | null;
  parseCallback(req: ImWebhookRequest): Promise<ImParsedCallback>;
  sendReply(
    target: ImReplyTarget,
    reply: OutgoingImReply,
  ): Promise<{ messageId?: string }>;
  testConnection(): Promise<ImChannelTestResult>;
}

export interface ImStreamSender {
  startStream(target: ImReplyTarget, initial: OutgoingImReply): Promise<string>;
  updateStreamContent(
    streamId: string,
    content: string,
    title?: string,
  ): Promise<void>;
  finalizeStream(streamId: string, reply: OutgoingImReply): Promise<void>;
  endStream?(streamId: string): Promise<void>;
}

export interface ImGroupCardSender {
  sendGroupCard(params: {
    chatId: string;
    rootMessageId?: string;
    dedupUuid?: string;
    card: OutgoingImReply;
  }): Promise<{ messageId?: string }>;
}

export interface ImLongConnStatus {
  connected: boolean;
  state: string;
  lastConnectedAt?: number;
  lastError?: string;
}

export interface ImLongConnHandlers {
  onMessage: (message: IncomingImMessage) => Promise<void> | void;
  onCardAction?: (action: ImCardActionEvent) => Promise<unknown> | unknown;
  onStateChange?: (status: ImLongConnStatus) => void;
}

export interface ImLongConnRunner {
  start(handlers: ImLongConnHandlers): Promise<void>;
  stop(): Promise<void>;
  status(): ImLongConnStatus;
}

export function isImStreamSender(
  adapter: unknown,
): adapter is ImAdapter & ImStreamSender {
  return Boolean(
    adapter &&
      typeof adapter === "object" &&
      typeof (adapter as ImStreamSender).startStream === "function" &&
      typeof (adapter as ImStreamSender).updateStreamContent === "function" &&
      typeof (adapter as ImStreamSender).finalizeStream === "function",
  );
}

export function isImGroupCardSender(
  adapter: unknown,
): adapter is ImAdapter & ImGroupCardSender {
  return Boolean(
    adapter &&
      typeof adapter === "object" &&
      typeof (adapter as ImGroupCardSender).sendGroupCard === "function",
  );
}

export function isImLongConnRunner(
  adapter: unknown,
): adapter is ImAdapter & ImLongConnRunner {
  return Boolean(
    adapter &&
      typeof adapter === "object" &&
      typeof (adapter as ImLongConnRunner).start === "function" &&
      typeof (adapter as ImLongConnRunner).stop === "function" &&
      typeof (adapter as ImLongConnRunner).status === "function",
  );
}
