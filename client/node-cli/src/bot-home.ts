import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  isValidBotSlug,
  isValidBotTopicName,
  type BotHomeBundle,
  type BotHomeCasSyncInput,
  type BotHomeCasSyncResult,
  type ExpertBot,
  type CreateExpertBotInput,
} from "@aifc/protocol";

type Fingerprint = { revision: number; sha256: string };
interface Metadata {
  botId: string;
  slug: string;
  soulRevision: number;
  soulSha256: string;
  memoryRevision: number;
  memorySha256: string;
  topicMeta: Record<string, Fingerprint>;
  syncedAt: number;
}

export type Gateway = <T>(path: string, body?: object) => Promise<T>;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function atomicWrite(path: string, text: string) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Never follow links in the managed subtree, including when discovering local topics.
function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error("Invalid Bot Home directory: " + path);
  return !!stat;
}
function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw Error("Invalid Bot Home file: " + path);
  return readFileSync(path, "utf8");
}

export function localBots(home: string) {
  const root = join(home, "bots");
  if (!directory(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        isValidBotSlug(d.name) &&
        lstatSync(join(root, d.name, "BOT.json"), { throwIfNoEntry: false })?.isFile(),
    )
    .map((d) => d.name);
}

function botPath(home: string, slug: string) {
  if (!isValidBotSlug(slug)) throw Error("Invalid bot slug");
  const root = join(home, "bots");
  directory(root);
  return join(root, slug);
}

export async function registerBot(home: string, input: CreateExpertBotInput, api: Gateway) {
  const dir = botPath(home, input.slug);
  if (directory(dir)) throw Error("Bot Home already exists: " + dir);
  mkdirSync(join(home, "bots"), { recursive: true, mode: 0o700 });
  const { bot } = await api<{ bot: ExpertBot }>("/api/bots", input);
  if (bot.slug !== input.slug || !bot.botId) throw Error("Unexpected bot identity");
  directory(join(home, "bots"));
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(dir, "memory"), { mode: 0o700 });
  saveBundle(dir, { bot, topics: [] }, new Map());
  return bot.botId;
}

function saveBundle(
  dir: string,
  { bot, topics }: BotHomeBundle,
  disk: Map<string, string | undefined>,
  old?: Metadata,
) {
  const writes = new Map<string, string>();
  function plan(file: string, text: string, revision: number, previous?: Fingerprint) {
    const sha256 = hash(text);
    if (
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (previous &&
        (revision < previous.revision || (revision === previous.revision && sha256 !== previous.sha256)))
    )
      throw Error("Invalid or stale gateway revision for " + file);
    if (disk.get(file) !== text) writes.set(file, text);
    return { revision, sha256 };
  }
  const soul = plan(
    "SOUL.md",
    bot.soulMd,
    bot.soulRevision,
    old && { revision: old.soulRevision, sha256: old.soulSha256 },
  );
  const memory = plan(
    "MEMORY.md",
    bot.memoryMd,
    bot.memoryRevision,
    old && { revision: old.memoryRevision, sha256: old.memorySha256 },
  );
  const topicMeta: Metadata["topicMeta"] = Object.create(null);
  for (const { topic, botId, contentMd, revision } of topics) {
    if (!isValidBotTopicName(topic) || botId !== bot.botId || topicMeta[topic])
      throw Error("Invalid gateway topic");
    topicMeta[topic] = plan(
      join("memory", topic + ".md"),
      contentMd,
      revision,
      old && Object.hasOwn(old.topicMeta, topic) ? old.topicMeta[topic] : undefined,
    );
  }
  for (const topic of Object.keys(old?.topicMeta ?? {}))
    if (!topicMeta[topic]) throw Error("Missing gateway topic: " + topic);
  const meta: Metadata = {
    botId: bot.botId,
    slug: bot.slug,
    soulRevision: soul.revision,
    soulSha256: soul.sha256,
    memoryRevision: memory.revision,
    memorySha256: memory.sha256,
    topicMeta,
    syncedAt: Date.now(),
  };

  // Recheck the disk snapshot after network I/O, including newly arriving topics.
  if (!directory(dir) || !directory(join(dir, "memory"))) throw Error("Missing Bot Home");
  const check = (file: string) => {
    if (read(join(dir, file)) !== disk.get(file))
      throw Error("Local edit during sync, preserved " + file);
  };
  check("BOT.json");
  for (const file of writes.keys()) check(file);
  for (const [file, text] of writes) {
    check(file);
    atomicWrite(join(dir, file), text);
  }
  atomicWrite(join(dir, "BOT.json"), JSON.stringify(meta, null, 2) + "\n");
}

export async function syncBotWithGateway(home: string, slug: string, api: Gateway) {
  const dir = botPath(home, slug);
  const memory = join(dir, "memory");
  if (!directory(dir) || !directory(memory)) throw Error("Missing Bot Home: " + slug);
  const disk = new Map<string, string | undefined>();
  function snapshot(file: string) {
    const text = read(join(dir, file));
    disk.set(file, text);
    return text;
  }
  const meta: Metadata = JSON.parse(snapshot("BOT.json") ?? "null");
  if (meta?.slug !== slug || !meta.botId || !meta.topicMeta) throw Error("Invalid BOT.json for " + slug);
  const input: BotHomeCasSyncInput = {};
  const soul = snapshot("SOUL.md"),
    index = snapshot("MEMORY.md");
  if (soul !== undefined && hash(soul) !== meta.soulSha256) {
    input.soulMd = soul;
    input.expectedSoulRevision = meta.soulRevision;
  }
  if (index !== undefined && hash(index) !== meta.memorySha256) {
    input.memoryMd = index;
    input.expectedMemoryRevision = meta.memoryRevision;
  }
  for (const file of readdirSync(memory)) {
    if (!file.endsWith(".md")) continue;
    const topic = file.slice(0, -3);
    if (!isValidBotTopicName(topic)) throw Error("Invalid topic file: " + file);
    const contentMd = snapshot(join("memory", file));
    const prev = Object.hasOwn(meta.topicMeta, topic) ? meta.topicMeta[topic] : undefined;
    if (contentMd !== undefined && hash(contentMd) !== prev?.sha256)
      (input.topics ??= []).push({ topic, contentMd, expectedRevision: prev?.revision ?? 0 });
  }
  const path = "/api/bots/" + encodeURIComponent(meta.botId);
  const { bundle } = Object.keys(input).length
    ? await api<BotHomeCasSyncResult>(path + "/sync", input)
    : await api<{ bundle: BotHomeBundle }>(path + "/home");
  if (bundle.bot.botId !== meta.botId || bundle.bot.slug !== slug)
    throw Error("Unexpected bot identity");
  // A successful CAS must acknowledge every submitted document before replacing local edits.
  if (
    (input.soulMd !== undefined && bundle.bot.soulRevision !== meta.soulRevision + 1) ||
    (input.memoryMd !== undefined && bundle.bot.memoryRevision !== meta.memoryRevision + 1) ||
    input.topics?.some(
      ({ topic, expectedRevision }) =>
        bundle.topics.find((doc) => doc.topic === topic)?.revision !== (expectedRevision ?? 0) + 1,
    )
  )
    throw Error("Incomplete sync response, local edits preserved");
  directory(join(home, "bots"));
  saveBundle(dir, bundle, disk, meta);
}
