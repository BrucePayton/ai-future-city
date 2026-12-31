import type {
  CapabilityLayerSource,
  EffectiveCapabilityManifest,
  ExpertBot,
  MountedAssetIds,
  ProjectSpace,
} from "@aifc/protocol";
import type { IAssetsStore } from "../db/assets-store.js";
import { TeamError } from "./harness-arbiter.js";

export interface ParentCapabilityRestriction {
  parentManifest: EffectiveCapabilityManifest;
  /** Explicitly requested `mountedAssetIds` from spawn or dispatch call (escalation yields 403). */
  explicitAssetIds?: MountedAssetIds;
  /** Inherit parent manifest items (e.g. parent `task_override`) when bot is unchanged and explicit override omitted. */
  inheritParentManifestItems?: boolean;
}

export async function assembleCapabilities(
  store: IAssetsStore | undefined,
  tenantId: string,
  project?: ProjectSpace,
  bot?: ExpertBot,
  override?: MountedAssetIds,
  parentRestriction?: ParentCapabilityRestriction,
) {
  if (parentRestriction) {
    const allowedMcps = new Set(parentRestriction.parentManifest.mcpIds);
    const allowedSkills = new Set(parentRestriction.parentManifest.skillIds);
    const explicit = parentRestriction.explicitAssetIds;
    for (const rawId of explicit?.mcpIds ?? []) {
      const id = rawId.trim();
      if (!allowedMcps.has(id)) {
        throw new TeamError(
          403,
          "CAPABILITY_ESCALATION_FORBIDDEN",
          `Subagent requested MCP asset "${id}" outside parent effective capability manifest`,
        );
      }
    }
    for (const rawId of explicit?.skillIds ?? []) {
      const id = rawId.trim();
      if (!allowedSkills.has(id)) {
        throw new TeamError(
          403,
          "CAPABILITY_ESCALATION_FORBIDDEN",
          `Subagent requested Skill asset "${id}" outside parent effective capability manifest`,
        );
      }
    }
  }

  const filter = { requesterTenantId: tenantId, status: "active" as const };
  const [mcps, skills] = store
    ? await Promise.all([
        store.listMcpAssets(filter),
        store.listSkillAssets(filter),
      ])
    : [{ items: [] }, { items: [] }];
  const baseline = (a: { tags: string[]; visibility: string }) =>
    a.visibility === "public" || a.tags.includes("baseline");

  const sources = {
    mcp: new Map<string, CapabilityLayerSource>(),
    skill: new Map<string, CapabilityLayerSource>(),
  };

  if (parentRestriction) {
    const { parentManifest, explicitAssetIds, inheritParentManifestItems } =
      parentRestriction;
    const allowedMcps = new Set(parentManifest.mcpIds);
    const allowedSkills = new Set(parentManifest.skillIds);

    const implicitLayers: [CapabilityLayerSource, MountedAssetIds | undefined][] =
      [
        [
          "platform_baseline",
          {
            mcpIds: mcps.items.filter(baseline).map((a) => a.id),
            skillIds: skills.items.filter(baseline).map((a) => a.id),
          },
        ],
        [
          "project_space",
          {
            mcpIds: project?.defaultMcpIds,
            skillIds: project?.defaultSkillIds,
          },
        ],
        ["expert_bot", bot],
      ];

    for (const [layer, ids] of implicitLayers) {
      for (const rawId of ids?.mcpIds ?? []) {
        const id = rawId.trim();
        if (allowedMcps.has(id)) sources.mcp.set(id, layer);
      }
      for (const rawId of ids?.skillIds ?? []) {
        const id = rawId.trim();
        if (allowedSkills.has(id)) sources.skill.set(id, layer);
      }
    }

    if (inheritParentManifestItems) {
      for (const item of parentManifest.items) {
        const targetMap = item.kind === "mcp" ? sources.mcp : sources.skill;
        if (!targetMap.has(item.id)) {
          targetMap.set(item.id, item.layer);
        }
      }
    }

    if (explicitAssetIds?.mcpIds !== undefined) {
      const explicitMcpSet = new Set(
        explicitAssetIds.mcpIds.map((id) => id.trim()),
      );
      for (const id of [...sources.mcp.keys()]) {
        if (!explicitMcpSet.has(id)) sources.mcp.delete(id);
      }
      for (const id of explicitMcpSet) {
        if (allowedMcps.has(id)) sources.mcp.set(id, "task_override");
      }
    }

    if (explicitAssetIds?.skillIds !== undefined) {
      const explicitSkillSet = new Set(
        explicitAssetIds.skillIds.map((id) => id.trim()),
      );
      for (const id of [...sources.skill.keys()]) {
        if (!explicitSkillSet.has(id)) sources.skill.delete(id);
      }
      for (const id of explicitSkillSet) {
        if (allowedSkills.has(id)) sources.skill.set(id, "task_override");
      }
    }
  } else {
    const layers: [CapabilityLayerSource, MountedAssetIds | undefined][] = [
      [
        "platform_baseline",
        {
          mcpIds: mcps.items.filter(baseline).map((a) => a.id),
          skillIds: skills.items.filter(baseline).map((a) => a.id),
        },
      ],
      [
        "project_space",
        { mcpIds: project?.defaultMcpIds, skillIds: project?.defaultSkillIds },
      ],
      ["expert_bot", bot],
      ["task_override", override],
    ];
    for (const [layer, ids] of layers) {
      for (const id of ids?.mcpIds ?? []) sources.mcp.set(id.trim(), layer);
      for (const id of ids?.skillIds ?? []) sources.skill.set(id.trim(), layer);
    }
  }

  const ids = {
    mcpIds: [...sources.mcp.keys()],
    skillIds: [...sources.skill.keys()],
  };
  const mountedAssets = await store?.resolveMountedAssets(tenantId, ids);
  const manifest: EffectiveCapabilityManifest = {
    items: [],
    mcpIds: [],
    skillIds: [],
    resolvedAt: Date.now(),
  };

  const parentItemByKey = parentRestriction
    ? new Map(
        parentRestriction.parentManifest.items.map((item) => [
          `${item.kind}:${item.id}`,
          item,
        ]),
      )
    : undefined;

  for (const kind of ["mcp", "skill"] as const) {
    const assets =
      kind === "mcp" ? mountedAssets?.mcpServers : mountedAssets?.skills;
    const catalog = kind === "mcp" ? mcps.items : skills.items;
    const tagsById = new Map(catalog.map((a) => [a.id, a.tags]));
    for (const { id, name, version } of assets ?? []) {
      const tags = tagsById.get(id) ?? [];
      const parentRequiresApproval =
        parentItemByKey?.get(`${kind}:${id}`)?.requiresApproval === true;
      const requiresApproval =
        parentRequiresApproval ||
        bot?.permissionMode === "approval_required" ||
        tags.some((t) =>
          ["approval_required", "requires_approval", "high-risk"].includes(t),
        );
      manifest.items.push({
        id,
        name,
        version,
        kind,
        layer: sources[kind].get(id)!,
        requiresApproval,
      });
      manifest[kind === "mcp" ? "mcpIds" : "skillIds"].push(id);
    }
  }
  return {
    capabilityManifest: manifest,
    mountedAssets,
    effectiveMountedAssetIds:
      ids.mcpIds.length || ids.skillIds.length ? ids : undefined,
  };
}
