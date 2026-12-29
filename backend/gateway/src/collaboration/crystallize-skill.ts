import type {
  CrystallizeSkillInput,
  CrystallizeSkillResponse,
  ExperienceEntry,
} from "@aifc/protocol";
import type { BotStore } from "../db/bot-store.js";
import type { IAssetsStore } from "../db/assets-store.js";
import type { IExperienceStore } from "../db/experience-store.js";
import { ProjectError } from "../db/project-space-store.js";

async function renderSkill(
  entry: ExperienceEntry,
  name: string,
  version: string,
) {
  const base = process.env.AIFC_KNOWLEDGE_SERVICE_URL;
  if (base) {
    try {
      const url = new URL(
        base.replace(/\/$/, "") +
          "/experience/" +
          encodeURIComponent(entry.id) +
          "/crystallize",
      );
      url.search = new URLSearchParams({
        name,
        version,
        tenantId: entry.tenantId,
      }).toString();
      const request = () =>
        fetch(url, { method: "POST", signal: AbortSignal.timeout(4000) });
      let res = await request();
      // Experience replication is asynchronous, so a just-created entry may still be in flight.
      if (res.status === 404) {
        await res.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 100));
        res = await request();
      }
      if (res.ok) {
        const result = (await res.json()) as {
          contentMd?: string;
          sourceExperienceId?: string;
        };
        if (
          result.sourceExperienceId === entry.id &&
          result.contentMd?.startsWith("---\n")
        )
          return result.contentMd;
      }
    } catch {
      // The gateway and knowledge service may run independently.
    }
  }
  const header = Object.entries({
    name,
    version,
    description: entry.title,
    tags: entry.tags,
  })
    .map(([k, v]) => k + ": " + JSON.stringify(v))
    .join("\n");
  return `---
${header}
---

## When to Use
${entry.title} (repo: ${entry.repoPattern}, dialect: ${entry.dialect})

## Root Cause & Anti-Pitfalls
${entry.rootCause}
${entry.pitfalls.map((p) => "\n- " + p).join("")}

## Step-by-Step Procedure
1. Reproduce the issue in an isolated workspace.
2. ${entry.solution}

## Verification Checklist
- [ ] Confirm the original failure no longer reproduces.
- [ ] Run the repository checks and record the results.
`;
}

export async function crystallizeSkill(
  experiences: IExperienceStore,
  assets: IAssetsStore,
  bots: BotStore,
  tenantId: string,
  id: string,
  input: CrystallizeSkillInput,
): Promise<CrystallizeSkillResponse> {
  const entry = await experiences.getExperience(id, tenantId);
  if (!entry) throw new ProjectError(404, "Experience not found");
  const targets = input.autoBindBotIds ?? [];
  if (
    !Array.isArray(targets) ||
    targets.some((v) => typeof v !== "string" || !v)
  )
    throw new ProjectError(400, "Invalid bot IDs");
  const boundBotIds = [...new Set(targets)];
  for (const botId of boundBotIds) await bots.getBot(tenantId, botId);
  const name =
    input.name?.trim() ||
    "experience-" + entry.id.replace(/[^a-z0-9_-]/gi, "-");
  const version = input.version?.trim() || "1.0.0";
  if (!/^[\w-][\w.-]*$/.test(name))
    throw new ProjectError(400, "Invalid skill name");
  const skill = await assets.createSkillAsset({
    tenantId,
    name,
    version,
    namespace: input.namespace ?? "experience",
    visibility: input.visibility ?? "tenant",
    description: entry.title,
    tags: entry.tags,
    contentMd: await renderSkill(entry, name, version),
  });
  try {
    if (boundBotIds.length)
      await bots.bindSkill(tenantId, boundBotIds, skill.id);
  } catch (error) {
    await assets.deleteSkillAsset(skill.id, {
      requesterTenantId: tenantId,
      hard: true,
    });
    throw error;
  }
  return { ok: true, skill, sourceExperienceId: id, boundBotIds };
}
