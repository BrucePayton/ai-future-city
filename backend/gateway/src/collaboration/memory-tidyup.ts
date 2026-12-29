import {
  BOT_MEMORY_INDEX_LINE_CAP,
  BOT_MEMORY_SOURCE_SEPARATOR,
  BOT_MEMORY_SEED_INTRO,
  loadedBotMemoryLines,
  type BotMemoryTidyUpInput,
  type BotMemoryTidyUpResult,
} from "@aifc/protocol";
import type { BotStore } from "../db/bot-store.js";
import { ProjectError } from "../db/project-space-store.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";

export async function tidyUpBotMemory(
  store: BotStore,
  botId: string,
  {
    tenantId = DEFAULT_TENANT_ID,
    lineCap = BOT_MEMORY_INDEX_LINE_CAP,
    dryRun = false,
  }: BotMemoryTidyUpInput & { tenantId?: string } = {},
): Promise<BotMemoryTidyUpResult> {
  if (
    !Number.isSafeInteger(lineCap) ||
    lineCap < 1 ||
    typeof dryRun !== "boolean"
  )
    throw new ProjectError(400, "Invalid tidy-up options");
  const { bot, topics } = await store.getBotHome(tenantId, botId);
  const { lines, totalLines } = loadedBotMemoryLines(bot.memoryMd, Infinity);
  const facts = new Map<
    string,
    { line: string; date: string; source: boolean }
  >();
  let deduplicatedCount = 0;
  const header: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.startsWith("# ") || line === BOT_MEMORY_SEED_INTRO) {
      header.push(line);
      continue;
    }
    const [text, source] = line.split(BOT_MEMORY_SOURCE_SEPARATOR);
    const plain = text.trim().replace(/^[-*+]\s+/, "");
    const date = plain.match(/^\[?(\d{4}-\d\d-\d\d(?:T[\d:.Z+-]+)?)\]?\s*/);
    const key =
      plain
        .slice(date?.[0].length ?? 0)
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim() || plain;
    const old = facts.get(key);
    const next = { line, date: date?.[1] ?? "", source: Boolean(source) };
    if (old) {
      deduplicatedCount++;
      if (
        old.date > next.date ||
        (old.date === next.date && (old.source || !next.source))
      )
        continue;
    }
    facts.set(key, next);
  }
  const sorted = [...facts.values()].sort((a, b) =>
    b.date.localeCompare(a.date),
  );
  const all = header.concat(sorted.map((f) => f.line));
  const memoryMd = all.slice(0, lineCap).join("\n");
  const archive = new Map<string, string[]>();
  for (const line of all.slice(lineCap)) {
    const topic =
      line
        .match(
          /(?:^|\s)(?:#|\[topic:)([a-z0-9][a-z0-9-]{0,39})(?=\]|\s|$)/i,
        )?.[1]
        .toLowerCase() ?? "archive";
    if (!archive.has(topic)) archive.set(topic, []);
    archive.get(topic)!.push(line);
  }
  let memoryRevision = bot.memoryRevision;
  if (!dryRun && memoryMd !== bot.memoryMd) {
    const result = await store.syncBotHomeCas(tenantId, botId, {
      memoryMd,
      expectedMemoryRevision: memoryRevision,
      topics: [...archive].map(([topic, items]) => {
        const prior = topics.find((t) => t.topic === topic);
        return {
          topic,
          expectedRevision: prior?.revision ?? 0,
          contentMd: [prior?.contentMd, ...items].filter(Boolean).join("\n"),
        };
      }),
    });
    if (!result.ok)
      throw new ProjectError(409, "Memory changed during tidy-up");
    memoryRevision = result.bundle.bot.memoryRevision;
  }
  return {
    ok: true,
    botId,
    beforeLines: totalLines,
    afterLines: loadedBotMemoryLines(memoryMd).totalLines,
    deduplicatedCount,
    archivedTopics: [...archive].map(([topic, items]) => ({
      topic,
      count: items.length,
    })),
    memoryRevision,
    memoryMd,
  };
}
