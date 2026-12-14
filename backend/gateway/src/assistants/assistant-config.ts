/**
 * Assistant config types and in-memory store.
 * Contract: backend-assistant-config-todo.md / frontend-api-contract.md
 */

export type ConnectionConfig = {
  /** Connection type: plugin, direct, rest */
  type: "plugin" | "direct" | "rest";
  /** OpenClaw URL (for direct mode) */
  url?: string;
  /** Gateway token (for direct mode) */
  token?: string;
  /** REST API URL (for rest mode) */
  restUrl?: string;
  /** REST API token (for rest mode) */
  restToken?: string;
  /** Connection status */
  connected?: boolean;
  /** Last connected at */
  lastConnectedAt?: string;
};

export type PersonaConfig = {
  role?: string;
  description?: string;
  coreResponsibilities?: string[];
  skillTags?: string[];
};

export type ToolConfigItem = {
  id: string;
  name?: string;
  category?: string;
  requiresApproval?: boolean;
};

export type ConstraintConfigItem = {
  rule: string;
  severity: "critical" | "high" | "medium" | "low";
};

export type CostControlConfig = {
  monthlyTokenLimitM?: number;
  tokenUsedThisMonthM?: number;
  costWarningETH?: number;
  minAcceptPrice?: number;
};

export type MemoryConfigEntry = {
  id: string;
  runId?: string;
  summary: string;
  ruleExtracted?: string;
  commitSha?: string;
  createdAt: number;
};

export type AssistantConfigPayload = {
  name?: string;
  persona?: PersonaConfig;
  tools?: ToolConfigItem[] | Array<{ id: string; requiresApproval?: boolean }>;
  constraints?: ConstraintConfigItem[];
  costControl?: CostControlConfig;
  memoryEntries?: MemoryConfigEntry[];
  /** Chat evaluation pass threshold (0-100), default 80 */
  chatEvaluatePassThreshold?: number;
  /** Connection config for device/assistant */
  connection?: ConnectionConfig;
};

export type AssistantConfigFull = {
  id: string;
  name: string;
  persona: PersonaConfig;
  tools: ToolConfigItem[];
  constraints: ConstraintConfigItem[];
  costControl: CostControlConfig;
  memoryEntries?: MemoryConfigEntry[];
  chatEvaluatePassThreshold?: number;
  connection?: ConnectionConfig;
};

const defaultPersona: PersonaConfig = {};
const defaultCostControl: CostControlConfig = {};

function defaultConfig(id: string, name: string): AssistantConfigFull {
  return {
    id,
    name,
    persona: { ...defaultPersona },
    tools: [],
    constraints: [],
    costControl: { ...defaultCostControl },
    connection: { type: "plugin" },
  };
}

function normalizeTools(
  tools: AssistantConfigPayload["tools"],
): ToolConfigItem[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) =>
    typeof t === "object" && t && "id" in t
      ? {
          id: String(t.id),
          name: "name" in t ? t.name : undefined,
          category: "category" in t ? t.category : undefined,
          requiresApproval: "requiresApproval" in t ? t.requiresApproval : false,
        }
      : { id: String(t), requiresApproval: false },
  );
}

function normalizeConstraints(
  constraints: AssistantConfigPayload["constraints"],
): ConstraintConfigItem[] {
  if (!Array.isArray(constraints)) return [];
  const severities = ["critical", "high", "medium", "low"] as const;
  return constraints
    .filter((c): c is ConstraintConfigItem => typeof c?.rule === "string")
    .map((c) => ({
      rule: c.rule,
      severity: severities.includes(c.severity) ? c.severity : "medium",
    }));
}

export class AssistantConfigStore {
  private readonly configs = new Map<string, AssistantConfigFull>();

  get(id: string): AssistantConfigFull | undefined {
    return this.configs.get(id);
  }

  /** Get config for assistant; returns default-shaped object if none stored (caller should set id/name from list). */
  getOrDefault(id: string, name: string): AssistantConfigFull {
    const existing = this.configs.get(id);
    if (existing) return { ...existing };
    return defaultConfig(id, name);
  }

  /** Partial update: merge payload into existing or create from defaults. */
  update(
    id: string,
    name: string,
    payload: AssistantConfigPayload,
  ): AssistantConfigFull {
    const current = this.getOrDefault(id, name);
    const updated: AssistantConfigFull = {
      id: current.id,
      name: payload.name !== undefined ? String(payload.name) : current.name,
      persona:
        payload.persona !== undefined
          ? { ...current.persona, ...payload.persona }
          : current.persona,
      tools:
        payload.tools !== undefined
          ? normalizeTools(payload.tools)
          : current.tools,
      constraints:
        payload.constraints !== undefined
          ? normalizeConstraints(payload.constraints)
          : current.constraints,
      costControl:
        payload.costControl !== undefined
          ? { ...current.costControl, ...payload.costControl }
          : current.costControl,
      memoryEntries:
        payload.memoryEntries !== undefined
          ? payload.memoryEntries
          : current.memoryEntries ?? [],
      chatEvaluatePassThreshold:
        payload.chatEvaluatePassThreshold !== undefined
          ? Math.min(100, Math.max(0, Number(payload.chatEvaluatePassThreshold) || 80))
          : current.chatEvaluatePassThreshold,
      connection:
        payload.connection !== undefined
          ? { ...current.connection, ...payload.connection }
          : current.connection,
    };
    this.configs.set(id, updated);
    return updated;
  }

  /** Append a distilled run memory entry for MEMORY.md synchronization. */
  appendMemoryEntry(
    id: string,
    name: string,
    entry: MemoryConfigEntry,
  ): AssistantConfigFull {
    const current = this.getOrDefault(id, name);
    const existing = current.memoryEntries ?? [];
    const next = [...existing.slice(-49), entry];
    return this.update(id, name, { memoryEntries: next });
  }

  /** Remove stored config for assistant id. */
  delete(id: string): void {
    this.configs.delete(id);
  }

  /** List all stored configs (for persistence). */
  list(): AssistantConfigFull[] {
    return [...this.configs.values()];
  }

  /** Replace all configs from snapshot (for persistence load). */
  loadFromSnapshot(configs: AssistantConfigFull[]): void {
    this.configs.clear();
    for (const c of configs) {
      this.configs.set(c.id, { ...c });
    }
  }
}
