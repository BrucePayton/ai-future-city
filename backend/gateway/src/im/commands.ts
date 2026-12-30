import {
  isValidBotSlug,
  type ImChannelConfig,
  type ImSessionBinding,
  type OutgoingImReply,
} from "@aifc/protocol";
import type { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import type { BotStore } from "../db/bot-store.js";
import type { ImChannelStore } from "../db/im-channel-store.js";
import type { NodeBridgeRegistry } from "../server/node-bridge-ws.js";

export type ParsedImSlashCommand =
  | { name: "stop" }
  | { name: "status" }
  | { name: "bot"; slug: string }
  | { name: "clear" };

/**
 * Parses built-in slash commands (`/stop`, `/status`, `/bot <slug>`, `/clear`).
 * Returns `null` when `content` is a normal task or follow-up message.
 */
export function parseImSlashCommand(
  rawContent: string,
): ParsedImSlashCommand | null {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith("/")) return null;

  const [cmdRaw, arg1, ...rest] = trimmed.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();

  switch (cmd) {
    case "/stop":
      return rest.length === 0 && !arg1 ? { name: "stop" } : { name: "stop" };
    case "/status":
      return { name: "status" };
    case "/clear":
      return { name: "clear" };
    case "/bot": {
      const slug = (arg1 ?? "").replace(/^@bot:/, "").trim();
      return { name: "bot", slug };
    }
    default:
      return null;
  }
}

export interface ExecuteImSlashCommandContext {
  command: ParsedImSlashCommand;
  channel: ImChannelConfig;
  sessionKey: string;
  session: ImSessionBinding | null;
  store: ImChannelStore;
  engine: OrchestrationRuntimeEngine;
  botStore?: BotStore;
  nodeBridge?: NodeBridgeRegistry;
  onSessionBotOverride?: (sessionKey: string, slug: string) => void;
}

export async function executeImSlashCommand(
  ctx: ExecuteImSlashCommandContext,
): Promise<OutgoingImReply> {
  const { command, channel, sessionKey, session, store, engine, botStore, nodeBridge } =
    ctx;

  if (command.name === "clear") {
    const existed = await store.deleteSession(sessionKey);
    return {
      title: "会话已重置",
      cardKind: "progress",
      content: existed
        ? `已解除当前会话与旧任务 \`${session?.runId ?? ""}\` 的绑定。下一条消息将创建全新的编排 Run。`
        : "当前会话尚未绑定任何任务，直接发送消息即可开启新 Run。",
    };
  }

  if (command.name === "bot") {
    if (!command.slug || !isValidBotSlug(command.slug)) {
      return {
        title: "指令格式错误",
        cardKind: "error",
        content: "请指定有效的专家 Bot 标识，例如：`/bot backend-lead`",
      };
    }
    if (botStore) {
      try {
        await botStore.getBotBySlug(channel.tenantId, command.slug);
      } catch {
        return {
          title: "未找到专家 Bot",
          cardKind: "error",
          content: `当前租户下不存在 slug 为 \`${command.slug}\` 的专家 Bot。`,
        };
      }
    }
    if (session) {
      await store.updateSessionBotSlug(sessionKey, command.slug);
    }
    ctx.onSessionBotOverride?.(sessionKey, command.slug);
    return {
      title: "默认专家 Bot 已切换",
      cardKind: "progress",
      content: `当前会话默认指派专家 Bot 已切换为 \`@bot:${command.slug}\`。`,
    };
  }

  if (!session) {
    return {
      title: "暂无活跃任务",
      cardKind: "progress",
      content: "当前话题/会话尚未绑定编排 Run。发送任务目标即可自动创建并规划任务。",
    };
  }

  const snapshot = engine.getRunSnapshot(session.runId);
  if (!snapshot) {
    return {
      title: "任务不存在",
      cardKind: "error",
      content: `绑定的 Run \`${session.runId}\` 已不存在，可使用 \`/clear\` 重置会话。`,
    };
  }

  if (command.name === "status") {
    const taskLines = snapshot.tasks.map((t) => {
      const activeDisp = t.activeDispatchId
        ? snapshot.dispatches.find((d) => d.dispatchId === t.activeDispatchId)
        : undefined;
      const nodeLabel = activeDisp?.nodeId ? ` · 节点 \`${activeDisp.nodeId}\`` : "";
      const gateLabel = t.receipt
        ? t.receipt.gatePassed
          ? ` · 门禁 PASS (\`${t.receipt.commitSha.slice(0, 7)}\`)`
          : " · 门禁 FAIL"
        : "";
      return `- **[${t.status}]** ${t.title}${nodeLabel}${gateLabel}`;
    });
    const openNeedsYou = snapshot.needsYou.filter((n) => n.status === "open");

    const lines = [
      `**Run ID**: \`${snapshot.run.runId}\``,
      `**状态**: \`${snapshot.run.status}\``,
      `**目标**: ${snapshot.run.goal}`,
      "",
      "**任务进度**:",
      ...(taskLines.length > 0 ? taskLines : ["- （暂无子任务）"]),
    ];
    if (openNeedsYou.length > 0) {
      lines.push(
        "",
        `**待人工确认 (${openNeedsYou.length})**:`,
        ...openNeedsYou.map((n) => `- \`${n.itemId}\`: ${n.question}`),
      );
    }

    return {
      title: `任务状态 · ${snapshot.run.title}`,
      cardKind: snapshot.run.status === "needs_you" ? "needs_you" : "progress",
      content: lines.join("\n"),
    };
  }

  // `/stop`
  const activeDispatches = snapshot.dispatches.filter(
    (d) =>
      d.liveness !== "confirmed_exited" &&
      (d.status === "working" || d.status === "waiting_reply"),
  );
  if (activeDispatches.length === 0) {
    return {
      title: "无可中止的运行实例",
      cardKind: "progress",
      content: `Run \`${snapshot.run.runId}\` 当前没有正在执行的 Dispatch（状态：\`${snapshot.run.status}\`）。`,
    };
  }

  const stoppedIds: string[] = [];
  for (const disp of activeDispatches) {
    if (disp.nodeId && nodeBridge?.isConnected(disp.nodeId)) {
      await nodeBridge
        .request(disp.nodeId, "dispatch.cancel", {
          dispatchId: disp.dispatchId,
          reason: "Stopped by IM /stop command",
        })
        .catch(() => undefined);
    }
    await engine
      .escalateDispatch({
        dispatchId: disp.dispatchId,
        stopReason: "exited",
        detail: "Stopped via IM /stop command",
      })
      .catch(() => undefined);
    stoppedIds.push(disp.dispatchId);
  }

  return {
    title: "已中止任务执行",
    cardKind: "error",
    content: `已中止 Run \`${snapshot.run.runId}\` 下的 ${stoppedIds.length} 个执行实例：${stoppedIds
      .map((id) => `\`${id}\``)
      .join(", ")}。`,
  };
}
