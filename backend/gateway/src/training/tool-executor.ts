import { validate } from "jsonschema";
import type { McpAsset } from "@aifc/protocol";
import { validateEnvRefs, type IAssetsStore } from "../db/assets-store.js";

export type ReplayReport = {
  mode: "dry-run";
  asset?: { id: string; name: string; version: string; kind: "mcp" | "skill" };
  checks: Record<string, boolean>;
  schemaSource: "injected" | "request" | "object-default";
};

export type ToolExecuteResult = {
  output: string;
  error?: string;
  durationMs: number;
  report?: ReplayReport;
};

export type ToolExecutor = {
  execute(toolId: string, input: unknown): Promise<ToolExecuteResult>;
};

function validTransport(asset: McpAsset) {
  if (asset.transport === "stdio") {
    return Boolean(asset.command?.trim()) &&
      (!asset.args || (Array.isArray(asset.args) && asset.args.every(arg => typeof arg === "string")));
  }
  if (!["http", "sse"].includes(asset.transport) || !asset.url) return false;
  const url = URL.parse(asset.url);
  return !!url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
}

function matchesSchema(input: unknown, raw: unknown): boolean {
  try {
    const schema = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
    // Training accepts inline schemas only. Avoid user-defined regex and reference resolution.
    if (/"(?:pattern|patternProperties|\$ref)"\s*:/.test(JSON.stringify(schema))) return false;
    return validate(input, schema, { allowUnknownAttributes: false }).valid;
  } catch {
    return false;
  }
}

export function createAssetToolExecutor(
  store: IAssetsStore,
  tenantId: string,
  schema?: unknown,
  injected?: string,
): ToolExecutor {
  return {
    async execute(toolId, input) {
      const start = Date.now();
      const report: ReplayReport = {
        mode: "dry-run", checks: {},
        schemaSource: injected !== undefined ? "injected" : schema !== undefined ? "request" : "object-default",
      };
      const finish = (error?: string) => ({
        output: JSON.stringify(report), durationMs: Date.now() - start, report, error,
      });
      const asset = await store.getMcpAsset(toolId) ?? await store.getSkillAsset(toolId);
      report.checks.registered = !!asset && asset.tenantId === tenantId;
      if (!asset || !report.checks.registered) return finish("当前租户未注册该 MCP 或 Skill 资产");
      const { id, name, version } = asset;
      report.asset = { id, name, version, kind: "transport" in asset ? "mcp" : "skill" };
      const checks = report.checks;
      checks.active = asset.status === "active";
      if ("transport" in asset) {
        checks.transport = validTransport(asset);
        try {
          validateEnvRefs(asset.envRefs);
          checks.envRefs = Array.isArray(asset.envRefs);
        } catch {
          checks.envRefs = false;
        }
      } else {
        checks.content = Boolean(asset.contentMd.trim());
      }
      checks.schema = matchesSchema(input, injected ?? (schema === undefined ? { type: "object" } : schema));
      const failed = Object.keys(checks).filter(key => !checks[key]);
      return finish(failed.length ? "校验失败：" + failed.join(", ") : undefined);
    },
  };
}
