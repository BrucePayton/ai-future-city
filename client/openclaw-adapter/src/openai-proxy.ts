import { randomUUID } from "node:crypto";

const REQUEST_TIMEOUT_MS = 60_000;
const STREAM_IDLE_TIMEOUT_MS = 45_000;
const MAX_SSE_EVENT_CHARS = 2 * 1024 * 1024;

export class OpenClawOpenAIProxy {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/u, "");
  }

  async runTask(
    agentId: string,
    prompt: string,
    options: { sessionId?: string } = {},
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await this.post(
        {
          model: agentId,
          stream: false,
          user: options.sessionId ?? `aifc-${randomUUID()}`,
          messages: [{ role: "user", content: prompt }],
        },
        controller.signal,
      );
      const data = await res.json().catch(() => {
        throw new Error("OpenClaw REST response returned invalid JSON");
      });
      return extractCompletionText(data);
    } catch (err) {
      if (controller.signal.aborted) throw new Error("OpenClaw REST request timed out");
      throw toSafeError(err);
    } finally {
      clearTimeout(timer);
    }
  }

  async *runTaskStream(agentId: string, prompt: string, sessionId: string): AsyncGenerator<string> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const armTimer = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, STREAM_IDLE_TIMEOUT_MS);
    };

    armTimer();
    try {
      const res = await this.post(
        {
          model: agentId,
          stream: true,
          user: sessionId,
          messages: [{ role: "user", content: prompt }],
        },
        controller.signal,
      );
      if (!res.body) throw new Error("OpenClaw REST stream response has no body");

      const decoder = new TextDecoder("utf-8");
      let buf = "";
      let first = true;
      let eventType = "";
      let dataLines: string[] = [];
      let dataChars = 0;
      let sawDone = false;
      let hasText = false;
      const checkEventSize = (extra = 0): void => {
        if (extra + dataChars + eventType.length > MAX_SSE_EVENT_CHARS) {
          controller.abort();
          throw new Error("OpenClaw REST stream event exceeded maximum size");
        }
      };

      const flush = (): string | null => {
        const type = eventType.trim().toLowerCase();
        const raw = dataLines.join("\n").trim();
        eventType = "";
        dataLines = [];
        dataChars = 0;
        if (type === "error") throw new Error("OpenClaw REST stream returned upstream error");
        if (!raw) return null;
        if (raw === "[DONE]") {
          sawDone = true;
          return null;
        }
        const delta = extractStreamDelta(raw);
        if (delta && /\S/u.test(delta)) hasText = true;
        return delta;
      };

      const onLine = (line: string): string | null => {
        if (sawDone || line.startsWith(":")) return null;
        if (line === "") return flush();
        const idx = line.indexOf(":");
        const field = idx === -1 ? line : line.slice(0, idx);
        const rawVal = idx === -1 ? "" : line.slice(idx + 1);
        const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;
        if (field === "data") {
          dataChars += val.length + (dataLines.length > 0 ? 1 : 0);
          dataLines.push(val);
        } else if (field === "event") {
          eventType = val;
        }
        checkEventSize();
        return null;
      };

      for await (const chunk of res.body) {
        armTimer();
        let text = decoder.decode(chunk, { stream: true });
        if (first && text.startsWith("\uFEFF")) text = text.slice(1);
        first = false;
        if (!/[\r\n]/u.test(text)) checkEventSize(buf.length + text.length);
        buf += text;
        let m: RegExpExecArray | null;
        while ((m = /\r\n|\n|\r(?!$)/u.exec(buf)) !== null) {
          checkEventSize(m.index);
          const delta = onLine(buf.slice(0, m.index));
          buf = buf.slice(m.index + m[0].length);
          if (delta) yield delta;
          if (sawDone) break;
        }
        checkEventSize(buf.length);
        if (sawDone) break;
      }

      if (!sawDone) {
        const tail = decoder.decode();
        if (!/[\r\n]/u.test(tail)) checkEventSize(buf.length + tail.length);
        buf += tail;
        for (const line of buf ? buf.split(/\r\n|\n|\r/u) : []) {
          checkEventSize(line.length);
          const delta = onLine(line);
          if (delta) yield delta;
          if (sawDone) break;
        }
        for (const line of buf ? buf.split(/\r\n|\n|\r/u) : []) {
          const delta = onLine(line);
          if (delta) yield delta;
          if (sawDone) break;
        }
        if (!sawDone && (dataLines.length > 0 || eventType)) {
          const delta = flush();
          if (delta) yield delta;
        }
      }
      if (!sawDone) throw new Error("OpenClaw REST stream ended before [DONE]");
      if (!hasText) throw new Error("OpenClaw REST stream returned empty content");
    } catch (err) {
      if (timedOut) throw new Error("OpenClaw REST stream timed out");
      throw toSafeError(err);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async post(body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`OpenClaw REST request failed: ${res.status}`);
    }
    return res;
  }
}

function asObj(v: unknown, err?: string): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (err) throw new Error(err);
  return null;
}

function hasErr(r: Record<string, unknown>): boolean {
  return Boolean(r.error) || r.ok === false || r.status === "error";
}

function extractCompletionText(payload: unknown): string {
  const root = asObj(payload, "OpenClaw REST response returned invalid JSON")!;
  const choice = !hasErr(root) && Array.isArray(root.choices) ? asObj(root.choices[0]) : null;
  const msg = choice && !hasErr(choice) && choice.finish_reason !== "error" ? asObj(choice.message) : null;
  if (!msg || hasErr(msg) || typeof msg.content !== "string" || !msg.content.trim()) {
    throw new Error("OpenClaw REST response returned invalid or empty content");
  }
  return msg.content;
}

function extractStreamDelta(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("OpenClaw REST stream received invalid SSE JSON");
  }
  const root = asObj(parsed, "OpenClaw REST stream received invalid SSE JSON")!;
  if (hasErr(root)) throw new Error("OpenClaw REST stream returned upstream error");
  if (!Array.isArray(root.choices)) {
    if ("usage" in root) return null;
    throw new Error("OpenClaw REST stream frame missing choices");
  }
  if (root.choices.length === 0) return null;
  const choice = asObj(root.choices[0], "OpenClaw REST stream frame invalid choice")!;
  if (hasErr(choice) || choice.finish_reason === "error") {
    throw new Error("OpenClaw REST stream returned upstream error");
  }
  const delta = choice.delta == null ? null : asObj(choice.delta, "OpenClaw REST stream frame invalid delta");
  return typeof delta?.content === "string" && delta.content.length > 0 ? delta.content : null;
}

function toSafeError(err: unknown): Error {
  return err instanceof Error && err.message.startsWith("OpenClaw REST ")
    ? err
    : new Error("OpenClaw REST request failed");
}
