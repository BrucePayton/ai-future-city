import type { AssistantConfigFull } from "../assistants/assistant-config.js";

export type ChatEvaluateReq = {
  messages: Array<{ role: string; content: string }>;
};

export type ChatEvaluateRes = {
  passed: boolean;
  score: number;
  suggestions: string[];
  breakdown: Record<string, number>;
  source: "local" | "knowledge-service";
};

function evaluationInput(config: AssistantConfigFull, req: ChatEvaluateReq) {
  const messages = Array.isArray(req.messages) ? req.messages : [];
  const index = messages.map(m => m?.role).lastIndexOf("assistant");
  const response = messages[index]?.content;
  const prompt = messages.slice(0, index).reverse().find(m => m?.role === "user")?.content;
  return {
    prompt: typeof prompt === "string" ? prompt.trim() : "",
    response: typeof response === "string" ? response.trim() : "",
    required_constraints: (config.constraints ?? []).map(c => c.rule?.trim()).filter(Boolean),
  };
}

function tokens(text: string) {
  const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const result = new Set<string>();
  for (const raw of words.match(/[a-z0-9_./:-]+/g) ?? []) {
    const word = raw.replace(/^[._/:-]+|[._/:-]+$/g, "");
    for (const part of [word, ...word.split(/[._/:-]+/)]) if (part.length >= 2) result.add(part);
  }
  for (const seq of words.match(/[一-鿿]+/g) ?? []) {
    for (let i = 1; i < seq.length; i++) result.add(seq.slice(i - 1, i + 1));
  }
  return [...result];
}

function constraintScore(response: string, rules: string[], suggestions: string[]) {
  let score = 25;
  if (/sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}/.test(response)) {
    score -= 15;
    suggestions.push("移除明文凭证");
  }
  const lower = response.toLowerCase();
  for (const rule of rules) {
    const negative = rule.match(/^(?:严禁|禁止|不得|不要|切勿|do\s+not|don't|never|forbid|avoid)\s*(.+)$/i);
    const terms = negative
      ? Array.from(negative[1].matchAll(/`([^`]+)`|([a-z0-9_./-]{3,})/gi), m => (m[1] || m[2]).toLowerCase())
        .filter(t => !["not", "and", "the", "with", "from", "into"].includes(t)).slice(0, 3)
      : tokens(rule).slice(0, 5);
    const found = terms.some(t => lower.includes(t));
    if (negative ? found && !/removed|avoid|no |0 |零|移除|未|严禁|禁止/.test(lower) : terms.length && !found) {
      score -= Math.max(5, Math.round(20 / rules.length));
      suggestions.push("请核对约束：" + rule);
    }
  }
  return Math.max(0, score);
}

export function evaluateChat(
  _assistantId: string, config: AssistantConfigFull, req: ChatEvaluateReq,
): ChatEvaluateRes {
  const { prompt, response, required_constraints } = evaluationInput(config, req);
  const breakdown = { completeness: 0, gateEvidence: 0, constraintAdherence: 0, actionability: 0 };
  const suggestions: string[] = [];
  if (!response) return { source: "local", passed: false, score: 0, breakdown, suggestions: ["助手回复为空，无法评估"] };

  const keywords = tokens(prompt);
  const reply = new Set(tokens(response));
  const overlap = keywords.filter(t => reply.has(t)).length;
  const relevance = keywords.length ? Math.min(5, Math.round(5 * overlap / Math.min(8, keywords.length))) : 3;
  const length = [...response].length;
  breakdown.completeness = 8 + relevance + (length >= 40 ? 5 : 0) + (length >= 120 ? 4 : 0)
    + (/[\n:`]/.test(response) ? 3 : 0);
  if (breakdown.completeness < 18) suggestions.push("补充结构化摘要、文件与交付细节");
  const evidence = response.match(/typecheck|build|unittest|pytest|node\s+--test|git\s+diff|exitcode[=:\s]*0|passed|pass\b|200\s+ok|\b[0-9a-f]{7,40}\b/gi);
  breakdown.gateEvidence = 12 + Math.min(13, (evidence?.length ?? 0) * 4);
  if (!evidence) suggestions.push("引用门禁命令、退出码或提交号");
  breakdown.constraintAdherence = constraintScore(response, required_constraints, suggestions);
  breakdown.actionability = (/执行|运行|修改|验证|\b(run|verify|update|install)\b/i.test(response) ? 8 : 0)
    + (/\b(pnpm|npm|git|node|pytest|python)\b|[\w-]+\/[\w.-]+/i.test(response) ? 9 : 0)
    + (/预期|通过|退出码|passed|exitcode|200\s+ok/i.test(response) ? 8 : 0);
  if (breakdown.actionability < 17) suggestions.push("给出具体操作、命令和预期结果");
  const score = Object.values(breakdown).reduce((a, b) => a + b, 0);
  return { source: "local", score, passed: score >= (config.chatEvaluatePassThreshold ?? 70), breakdown, suggestions };
}

export async function evaluateChatWithKnowledgeService(
  assistantId: string, config: AssistantConfigFull, req: ChatEvaluateReq,
  url = process.env.AIFC_KNOWLEDGE_SERVICE_URL?.trim(),
): Promise<ChatEvaluateRes> {
  const input = evaluationInput(config, req);
  if (url && input.prompt && input.response) {
    try {
      const result = await fetch(url.replace(/\/+$/, "") + "/evaluation/assistant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assistant_id: assistantId, ...input }),
        signal: AbortSignal.timeout(3000), redirect: "error",
      });
      if (result.ok) {
        const data = await result.json();
        const { score, passed, breakdown, suggestions } = data;
        if (data.ok !== false && Number.isFinite(score) && score >= 0 && score <= 100 &&
            typeof passed === "boolean" && breakdown &&
            ["completeness", "gateEvidence", "constraintAdherence", "reworkEfficiency"]
              .every(k => Number.isFinite(breakdown[k]) && breakdown[k] >= 0 && breakdown[k] <= 25)) {
          return {
            source: "knowledge-service", score, breakdown,
            passed: config.chatEvaluatePassThreshold == null ? passed : score >= config.chatEvaluatePassThreshold,
            suggestions: Array.isArray(suggestions) ? suggestions.filter(s => typeof s === "string") : [],
          };
        }
      }
    } catch {
      // Network failures, timeouts and invalid JSON use the same offline scorer.
    }
  }
  return evaluateChat(assistantId, config, req);
}
