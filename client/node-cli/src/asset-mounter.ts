import { join } from "node:path";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import type { MountedDispatchAssets, MountedExperienceItem } from "@aifc/protocol";

export function mountAssets(
  path: string,
  assets?: MountedDispatchAssets,
  items: MountedExperienceItem[] = [],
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
    return {
      cleanup,
      env: {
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
