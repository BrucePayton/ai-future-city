import { join } from "node:path";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { atomicWrite } from "./bot-home.js";
import type {
  EffectiveCapabilityManifest,
  MountedBotHomeDescriptor,
  MountedDispatchAssets,
  MountedExperienceItem,
} from "@aifc/protocol";

export function mountAssets(
  path: string,
  assets?: MountedDispatchAssets,
  items: MountedExperienceItem[] = [],
  bot?: MountedBotHomeDescriptor,
  manifest?: EffectiveCapabilityManifest,
) {
  const root = join(path, ".aifc-runtime");
  mkdirSync(root, { mode: 0o700 });
  const cleanup = () => rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  try {
    const config = join(root, "mcp-servers.json"),
      skills = join(root, "skills"),
      experience = join(root, "EXPERIENCE.md");
    // Keep a blanket git add from staging even the ignore file itself.
    writeFileSync(join(root, ".gitignore"), "*\n");
    mkdirSync(skills);
    writeFileSync(
      config,
      JSON.stringify(
        { mcpServers: Object.fromEntries((assets?.mcpServers ?? []).map((s) => [s.name, s])) },
        null,
        2,
      ),
    );
    for (const skill of assets?.skills ?? []) {
      if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(skill.name)) throw Error("Invalid skill name");
      const dir = join(skills, skill.name);
      mkdirSync(dir);
      writeFileSync(join(dir, "SKILL.md"), skill.contentMd);
    }
    writeFileSync(
      experience,
      items
        .map((e) =>
          [
            "## " + e.title + " (" + e.id + ")",
            e.rootCause,
            e.solution,
            ...e.pitfalls.map((p) => "- " + p),
            e.tags.join(", "),
          ].join("\n"),
        )
        .join("\n\n"),
    );
    const env: NodeJS.ProcessEnv = { AIFC_CAPABILITIES_MANIFEST_PATH: undefined };
    if (manifest) {
      const file = join(root, "CAPABILITIES.json");
      writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
      env.AIFC_CAPABILITIES_MANIFEST_PATH = file;
    }
    if (bot) {
      const dir = join(root, "bot");
      mkdirSync(dir, { mode: 0o700 });
      const soul = join(dir, "SOUL.md"),
        memory = join(dir, "MEMORY.md");
      atomicWrite(soul, bot.soulMd);
      atomicWrite(memory, bot.memoryMd);
      Object.assign(env, {
        AIFC_BOT_ID: bot.botId,
        AIFC_BOT_SLUG: bot.slug,
        AIFC_BOT_ROLE: bot.role,
        AIFC_BOT_SOUL_PATH: soul,
        AIFC_BOT_MEMORY_PATH: memory,
      });
    }
    return {
      cleanup,
      env: {
        ...env,
        AIFC_MCP_CONFIG_PATH: config,
        AIFC_SKILLS_DIR: skills,
        AIFC_EXPERIENCE_PATH: experience,
        AIFC_EXPERIENCE_IDS: items.map((e) => e.id).join(","),
      },
    };
  } catch (e) {
    cleanup();
    throw e;
  }
}
