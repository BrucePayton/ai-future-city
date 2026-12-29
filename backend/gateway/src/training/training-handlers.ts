/**
 * Training module handlers.
 * Contract: backend-training-todo.md
 */

import type { AssistantConfigStore } from "../assistants/assistant-config.js";
import { getDefaultPlatformTools } from "../tools/tool-catalog.js";

import { DEFAULT_TENANT_ID } from "../tenant-context.js";
import { buildLifecycleTasks } from "../collaboration/orchestrator.js";
import { createAssetToolExecutor, type ReplayReport, type ToolExecutor } from "./tool-executor.js";
import type { IAssetsStore } from "../db/assets-store.js";
import { getTestCases } from "./test-cases.js";

export * from "./chat-evaluation.js";

// --- Types (from spec) ---

export type ToolListItem = {
  id: string;
  name: string;
  category: string;
  source: "native" | "mcp" | "skill";
};

export type ExecTestReq = { toolId: string; input?: unknown; schema?: unknown };
export type ExecTestRes = {
  toolId: string;
  toolName: string;
  passed: boolean;
  durationMs: number;
  error: string | null;
  report?: ReplayReport;
};

export type ExecInjectReq = {
  toolId: string;
  schema?: string;
  examples?: string[];
};

export type TaskAnalyzeReq = {
  taskDescription: string;
  taskType?: "dev" | "data" | "audit";
};
export type TaskAnalyzeRes = {
  summary: string;
  constraints: string[];
  deliverables: string[];
  subtasks: Array<{ id: string; description: string; dependsOn: string[]; gateCommand?: string }>;
};

export type TaskChainReq = {
  taskId?: string;
  subtasks: Array<{ id: string; description: string }>;
};
export type TaskChainRes = {
  steps: Array<{
    subtaskId: string;
    toolId: string;
    toolName: string;
    inputHint: string;
  }>;
};

// --- Tool name/category mapping ---
const TOOL_DISPLAY: Record<string, { name: string; category: string }> = {
  code_exec: { name: "代码执行", category: "compute" },
  web_search: { name: "Web 搜索", category: "data" },
  knowledge_search: { name: "知识检索", category: "data" },
  spawn_subagent: { name: "子代理", category: "compute" },
  file_read_write: { name: "文件读写", category: "data" },
  image_analyze: { name: "图像分析", category: "vision" },
  blockchain_query: { name: "区块链查询", category: "blockchain" },
};

function getToolDisplay(id: string, configName?: string): { name: string; category: string } {
  const mapped = TOOL_DISPLAY[id];
  if (mapped) return mapped;
  // MCP tools: mcp_server:tool_name
  if (id.includes(":")) return { name: configName ?? id.split(":").pop() ?? id, category: "code" };
  return { name: configName ?? id, category: "compute" };
}

// --- B3: Tools list ---

export function getAssistantTools(
  assistantId: string,
  assistantConfig: AssistantConfigStore,
): ToolListItem[] {
  const config = assistantConfig.getOrDefault(assistantId, assistantId);
  const platformTools = getDefaultPlatformTools();
  const result = new Map<string, ToolListItem>();

  // Add assistant config tools
  for (const t of config.tools) {
    const { name, category } = getToolDisplay(t.id, t.name);
    result.set(t.id, {
      id: t.id,
      name: name,
      category: t.category ?? category,
      source: t.id.includes(":") ? "mcp" : "native",
    });
  }

  // Add platform tools not yet in result
  for (const t of platformTools) {
    if (result.has(t.id)) continue;
    const { name, category } = getToolDisplay(t.id);
    result.set(t.id, {
      id: t.id,
      name: name,
      category,
      source: "native",
    });
  }

  return [...result.values()];
}

export async function executeToolTest(
  toolId: string,
  tools: ToolListItem[],
  executor?: ToolExecutor,
  input?: unknown,
): Promise<ExecTestRes> {
  const toolName = tools.find(t => t.id === toolId)?.name ?? toolId;
  if (!executor) return { toolId, toolName, passed: false, durationMs: 0, error: "未配置资产库或执行器" };
  const tc = input === undefined ? getTestCases(toolId)[0] : undefined;
  const result = await executor.execute(toolId, input === undefined ? tc?.input ?? {} : input);
  let error = result.error ?? null;
  if (!error && !result.report && tc) {
    if ((tc.expectedOutput !== undefined && !result.output.trim().includes(tc.expectedOutput)) ||
        (tc.validator && !tc.validator(result.output))) error = "输出不符合预期";
  }
  return {
    toolId, toolName: result.report?.asset?.name ?? toolName, passed: !error,
    durationMs: result.durationMs, error, report: result.report,
  };
}

export function testAsset(
  store: IAssetsStore, tenantId: string, assistantId: string, tools: ToolListItem[], req: ExecTestReq,
) {
  const injected = injectedToolHints.get(JSON.stringify([tenantId, assistantId]))?.get(req.toolId)?.schema;
  return executeToolTest(req.toolId, tools, createAssetToolExecutor(store, tenantId, req.schema, injected), req.input);
}

// --- B5: Exec inject (store in memory for now; could extend assistant config) ---

const injectedToolHints = new Map<string, Map<string, { schema?: string; examples?: string[] }>>();

export function injectToolHints(
  assistantId: string,
  req: ExecInjectReq,
  tenantId = DEFAULT_TENANT_ID,
): void {
  let map = injectedToolHints.get(JSON.stringify([tenantId, assistantId]));
  if (!map) {
    map = new Map();
    injectedToolHints.set(JSON.stringify([tenantId, assistantId]), map);
  }
  map.set(req.toolId, { schema: req.schema, examples: req.examples });
}

export function analyzeTask(req: TaskAnalyzeReq): TaskAnalyzeRes {
  const goal = (typeof req.taskDescription === "string" && req.taskDescription.trim()) || "未提供任务描述";
  const tasks = buildLifecycleTasks(req.taskType ? req.taskType + ": " + goal : goal, { runId: "training" });
  return {
    summary: goal.slice(0, 72),
    constraints: [...new Set(tasks.flatMap(t => t.spec.constraints))],
    deliverables: tasks.map(t => t.spec.deliverable),
    subtasks: tasks.map(({ taskId, spec, dependsOn }) => ({
      id: taskId, description: spec.target, dependsOn, gateCommand: spec.gateCommand,
    })),
  };
}

// --- B8: Task chain (rule-based tool mapping) ---

const DESC_TOOL_RULES: Array<{
  patterns: RegExp[];
  toolId: string;
  toolName: string;
  hint: string;
}> = [
  { patterns: [/搜索|查找|调研|了解|best practice|最佳实践/i], toolId: "web_search", toolName: "Web 搜索", hint: "查找相关最佳实践" },
  { patterns: [/知识|检索|知识库/i], toolId: "knowledge_search", toolName: "知识检索", hint: "检索知识库" },
  { patterns: [/代码|实现|执行|编写|运行|print|函数|class/i], toolId: "code_exec", toolName: "代码执行", hint: "实现核心逻辑" },
  { patterns: [/文件|读写|test_|测试文件|单元测试/i], toolId: "file_read_write", toolName: "文件读写", hint: "编写测试并执行" },
  { patterns: [/图像|图片|分析|vision/i], toolId: "image_analyze", toolName: "图像分析", hint: "分析图像" },
  { patterns: [/子代理|spawn|subagent/i], toolId: "spawn_subagent", toolName: "子代理", hint: "派发子任务" },
];

const TOOL_DEPENDENCY: Record<string, string[]> = {
  file_read_write: ["code_exec"],
};

function matchToolForDescription(desc: string, tools: ToolListItem[]): ToolListItem | null {
  const toolIds = new Set(tools.map((t) => t.id));
  for (const rule of DESC_TOOL_RULES) {
    if (rule.patterns.some((p) => p.test(desc)) && toolIds.has(rule.toolId)) {
      return tools.find((t) => t.id === rule.toolId) ?? null;
    }
  }
  return null;
}

export function generateTaskChain(
  req: TaskChainReq,
  tools: ToolListItem[],
): TaskChainRes {
  const subtasks = Array.isArray(req.subtasks) ? req.subtasks : [];
  const toolIds = new Set(tools.map((t) => t.id));
  const usedTools = new Set<string>();

  const steps = subtasks.map((st) => {
    const matched = matchToolForDescription(st.description, tools);
    if (matched) {
      usedTools.add(matched.id);
      const rule = DESC_TOOL_RULES.find((r) => r.toolId === matched.id);
      return {
        subtaskId: st.id,
        toolId: matched.id,
        toolName: matched.name,
        inputHint: rule?.hint ?? st.description,
      };
    }
    const fallback = tools.find((t) => t.id === "code_exec") ?? tools[0];
    return {
      subtaskId: st.id,
      toolId: fallback?.id ?? "code_exec",
      toolName: fallback?.name ?? "代码执行",
      inputHint: st.description,
    };
  });

  return { steps };
}
