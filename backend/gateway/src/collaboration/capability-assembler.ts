import type {
  CapabilityLayerSource,
  EffectiveCapabilityManifest,
  ExpertBot,
  MountedAssetIds,
  ProjectSpace,
} from "@aifc/protocol";
import type { IAssetsStore } from "../db/assets-store.js";

export async function assembleCapabilities(
  store: IAssetsStore | undefined,
  tenantId: string,
  project?: ProjectSpace,
  bot?: ExpertBot,
  override?: MountedAssetIds,
) {
  const filter = { requesterTenantId: tenantId, status: "active" as const };
  const [mcps, skills] = store
    ? await Promise.all([
        store.listMcpAssets(filter),
        store.listSkillAssets(filter),
      ])
    : [{ items: [] }, { items: [] }];
  const baseline = (a: { tags: string[]; visibility: string }) =>
    a.visibility === "public" || a.tags.includes("baseline");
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
  const sources = {
    mcp: new Map<string, CapabilityLayerSource>(),
    skill: new Map<string, CapabilityLayerSource>(),
  };
  for (const [layer, ids] of layers) {
    for (const id of ids?.mcpIds ?? []) sources.mcp.set(id.trim(), layer);
    for (const id of ids?.skillIds ?? []) sources.skill.set(id.trim(), layer);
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
  for (const kind of ["mcp", "skill"] as const) {
    const assets =
      kind === "mcp" ? mountedAssets?.mcpServers : mountedAssets?.skills;
    const catalog = kind === "mcp" ? mcps.items : skills.items;
    const tagsById = new Map(catalog.map((a) => [a.id, a.tags]));
    for (const { id, name, version } of assets ?? []) {
      const tags = tagsById.get(id) ?? [];
      const requiresApproval =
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
