import type {
  CreateImChannelInput,
  ImChannelConfig,
  ImChannelReconnectResponse,
  ImChannelTestResult,
  ImPlatform,
  ImSessionBinding,
  IncomingImMessage,
  NeedsYouItem,
  OutgoingImAction,
  OutgoingImReply,
  UpdateImChannelInput,
} from "@aifc/protocol";
import {
  TeamError,
  type OrchestrationRuntimeEngine,
} from "../collaboration/orchestrator.js";
import type { BotStore } from "../db/bot-store.js";
import type { ImChannelStore } from "../db/im-channel-store.js";
import type { PersistedRunSnapshot } from "../db/orchestration-store.js";
import {
  ProjectError,
  type ProjectSpaceStore,
} from "../db/project-space-store.js";
import type { NodeBridgeRegistry } from "../server/node-bridge-ws.js";
import {
  realtimeEvents,
  type RealtimeEventsService,
  type RealtimeEventType,
} from "../services/realtime-events.js";
import {
  isImGroupCardSender,
  isImLongConnRunner,
  isImStreamSender,
  type ImAdapter,
  type ImCardActionEvent,
  type ImWebhookRequest,
  type ImWebhookResponse,
} from "./adapter.js";
import { executeImSlashCommand, parseImSlashCommand } from "./commands.js";
import { FeishuImAdapter, type FeishuAdapterOptions } from "./feishu-adapter.js";
import { WeComImAdapter, type WeComAdapterOptions } from "./wecom-adapter.js";

export interface ImChannelManagerOptions {
  store: ImChannelStore;
  engine: OrchestrationRuntimeEngine;
  projectSpaceStore: ProjectSpaceStore;
  botStore?: BotStore;
  nodeBridge?: NodeBridgeRegistry;
  realtime?: RealtimeEventsService;
  feishuOptions?: FeishuAdapterOptions;
  wecomOptions?: WeComAdapterOptions;
  adapterFactory?: (channel: ImChannelConfig) => ImAdapter;
}

export class ImChannelManager {
  readonly store: ImChannelStore;
  private readonly engine: OrchestrationRuntimeEngine;
  private readonly projectSpaceStore: ProjectSpaceStore;
  private botStore?: BotStore;
  private readonly nodeBridge?: NodeBridgeRegistry;
  private readonly realtime: RealtimeEventsService;
  private readonly feishuOptions?: FeishuAdapterOptions;
  private readonly wecomOptions?: WeComAdapterOptions;
  private readonly customAdapterFactory?: (channel: ImChannelConfig) => ImAdapter;

  private readonly adapters = new Map<string, ImAdapter>();
  private readonly pendingTasks = new Set<Promise<void>>();
  private readonly pendingBotOverrides = new Map<string, string>();
  private readonly runLogBuffers = new Map<string, string>();
  private readonly pushedNeedsYou = new Set<string>();
  private readonly pushedSettlements = new Set<string>();
  private unbindRealtime?: () => void;
  private initialized = false;

  constructor(options: ImChannelManagerOptions) {
    this.store = options.store;
    this.engine = options.engine;
    this.projectSpaceStore = options.projectSpaceStore;
    this.botStore = options.botStore ?? options.engine.botStore;
    this.nodeBridge = options.nodeBridge;
    this.realtime = options.realtime ?? realtimeEvents;
    this.feishuOptions = options.feishuOptions;
    this.wecomOptions = options.wecomOptions;
    this.customAdapterFactory = options.adapterFactory;
  }

  attachBotStore(botStore: BotStore): void {
    this.botStore = botStore;
  }

  async init(): Promise<void> {
    if (!this.unbindRealtime) {
      this.unbindRealtime = this.realtime.onEvent((event, payload, tenantId) =>
        this.handleRealtimeEvent(event, payload, tenantId),
      );
    }
    if (this.initialized) return;
    this.initialized = true;

    const activeLongConn = await this.store.listAllActiveLongConnChannels();
    for (const channel of activeLongConn) {
      await this.startLongConnForChannel(channel).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        void this.store.updateConnectionTelemetry(channel.channelId, {
          lastError: msg,
          status: "error",
        });
      });
    }
  }

  async shutdown(): Promise<void> {
    this.unbindRealtime?.();
    this.unbindRealtime = undefined;
    await this.flushPendingTasks();
    const stopPromises: Promise<void>[] = [];
    for (const [channelId, adapter] of this.adapters.entries()) {
      if (isImLongConnRunner(adapter)) {
        stopPromises.push(adapter.stop().catch(() => undefined));
      }
      this.adapters.delete(channelId);
    }
    await Promise.all(stopPromises);
    this.initialized = false;
  }

  /** Waits for all asynchronously ACKed webhook message handlers to finish. */
  async flushPendingTasks(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.allSettled([...this.pendingTasks]);
    }
  }

  private trackBackgroundTask(promise: Promise<void>): void {
    const wrapped = promise
      .catch((err) => {
        console.error(
          "[gateway:im] Background IM message processing error:",
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => {
        this.pendingTasks.delete(wrapped);
      });
    this.pendingTasks.add(wrapped);
  }

  private buildAdapter(channel: ImChannelConfig): ImAdapter {
    if (this.customAdapterFactory) {
      return this.customAdapterFactory(channel);
    }
    switch (channel.platform) {
      case "feishu":
      case "lark":
        return new FeishuImAdapter(channel, this.feishuOptions);
      case "wecom":
        return new WeComImAdapter(channel, this.wecomOptions);
      default:
        throw new ProjectError(
          400,
          `IM platform "${channel.platform}" adapter is not yet implemented in this runtime`,
        );
    }
  }

  getOrCreateAdapter(channel: ImChannelConfig): ImAdapter {
    const existing = this.adapters.get(channel.channelId);
    if (
      existing &&
      existing.channel.updatedAt === channel.updatedAt &&
      existing.channel.status === channel.status &&
      existing.channel.connectionMode === channel.connectionMode
    ) {
      return existing;
    }
    const created = this.buildAdapter(channel);
    this.adapters.set(channel.channelId, created);
    return created;
  }

  private async stopChannelRunner(channelId: string): Promise<void> {
    const existing = this.adapters.get(channelId);
    if (!existing) return;
    if (isImLongConnRunner(existing)) {
      await existing.stop().catch(() => undefined);
    }
    this.adapters.delete(channelId);
  }

  private async startLongConnForChannel(
    channel: ImChannelConfig,
  ): Promise<boolean> {
    await this.stopChannelRunner(channel.channelId);
    const adapter = this.buildAdapter(channel);
    this.adapters.set(channel.channelId, adapter);
    if (!isImLongConnRunner(adapter)) {
      throw new ProjectError(
        400,
        `Platform "${channel.platform}" does not support longconn mode`,
      );
    }

    await adapter.start({
      onMessage: async (msg) => {
        const dedupKey = msg.eventId || msg.messageId;
        const firstSeen = await this.store.claimMessageDedup(
          channel.channelId,
          dedupKey,
        );
        if (!firstSeen) return;
        await this.processIncomingMessage(channel, adapter, msg);
      },
      onCardAction: async (action) => {
        if (action.eventId) {
          const firstSeen = await this.store.claimMessageDedup(
            channel.channelId,
            `card:${action.eventId}`,
          );
          if (!firstSeen) return { ok: true, deduplicated: true };
        }
        return this.processCardAction(channel, action);
      },
      onStateChange: (st) => {
        void this.store
          .updateConnectionTelemetry(channel.channelId, {
            ...(st.lastConnectedAt !== undefined
              ? { lastConnectedAt: st.lastConnectedAt }
              : {}),
            lastError: st.lastError ?? null,
            ...(st.state === "failed"
              ? { status: "error" as const }
              : st.connected
                ? { status: "active" as const }
                : {}),
          })
          .catch(() => undefined);
      },
    });

    const st = adapter.status();
    await this.store.updateConnectionTelemetry(channel.channelId, {
      ...(st.connected ? { lastConnectedAt: st.lastConnectedAt ?? Date.now() } : {}),
      lastError: st.lastError ?? null,
      ...(st.state === "failed" ? { status: "error" } : {}),
    });
    return st.connected;
  }

  // ============================================================================
  // Channel Management Operations
  // ============================================================================

  async listChannels(
    tenantId: string,
    filter?: { platform?: ImPlatform; projectId?: string },
  ): Promise<ImChannelConfig[]> {
    return this.store.listChannels(tenantId, filter);
  }

  async createChannel(
    tenantId: string,
    input: CreateImChannelInput,
  ): Promise<ImChannelConfig> {
    const created = await this.store.createChannel(tenantId, input);
    if (created.connectionMode === "longconn" && created.status === "active") {
      try {
        await this.startLongConnForChannel(created);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.store.updateConnectionTelemetry(created.channelId, {
          lastError: msg,
          status: "error",
        });
      }
      return this.store.getChannel(tenantId, created.channelId);
    }
    return created;
  }

  async updateChannel(
    tenantId: string,
    channelId: string,
    patch: UpdateImChannelInput,
  ): Promise<ImChannelConfig> {
    await this.stopChannelRunner(channelId);
    const updated = await this.store.updateChannel(tenantId, channelId, patch);
    if (updated.connectionMode === "longconn" && updated.status === "active") {
      try {
        await this.startLongConnForChannel(updated);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.store.updateConnectionTelemetry(updated.channelId, {
          lastError: msg,
          status: "error",
        });
      }
      return this.store.getChannel(tenantId, updated.channelId);
    }
    return updated;
  }

  async deleteChannel(tenantId: string, channelId: string): Promise<void> {
    await this.stopChannelRunner(channelId);
    await this.store.deleteChannel(tenantId, channelId);
  }

  async testChannel(
    tenantId: string,
    channelId: string,
  ): Promise<ImChannelTestResult> {
    const channel = await this.store.getChannel(tenantId, channelId);
    const adapter = this.getOrCreateAdapter(channel);
    return adapter.testConnection();
  }

  async reconnectChannel(
    tenantId: string,
    channelId: string,
  ): Promise<ImChannelReconnectResponse> {
    const channel = await this.store.getChannel(tenantId, channelId);
    if (channel.connectionMode !== "longconn") {
      throw new ProjectError(
        400,
        `IM channel "${channelId}" uses "${channel.connectionMode}" mode; reconnect requires "longconn"`,
      );
    }
    let connected = false;
    try {
      const reactivated =
        channel.status === "error"
          ? await this.store.updateChannel(tenantId, channelId, {
              status: "active",
            })
          : channel;
      connected = await this.startLongConnForChannel(reactivated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.updateConnectionTelemetry(channelId, {
        lastError: msg,
        status: "error",
      });
    }
    const refreshed = await this.store.getChannel(tenantId, channelId);
    return {
      ok: true,
      channel: refreshed,
      connected,
    };
  }

  async listSessions(
    tenantId: string,
    filter?: { channelId?: string; runId?: string },
  ): Promise<ImSessionBinding[]> {
    return this.store.listSessions(tenantId, filter);
  }

  // ============================================================================
  // Inbound Webhook, Deduplication, Async ACK & Session Routing
  // ============================================================================

  computeSessionKey(channel: ImChannelConfig, msg: IncomingImMessage): string {
    const useUserMode =
      channel.sessionMode === "user" ||
      (channel.platform === "wecom" &&
        (!msg.threadId || msg.threadId === msg.messageId));
    if (useUserMode) {
      return `${channel.channelId}:${msg.chatId}:${msg.userId}`;
    }
    return `${channel.channelId}:${msg.threadId}`;
  }

  async handleWebhook(
    channelId: string,
    req: ImWebhookRequest,
  ): Promise<ImWebhookResponse> {
    const channel = await this.store.getChannelById(channelId);
    if (!channel) {
      throw new ProjectError(404, `IM channel not found: ${channelId}`);
    }

    const adapter = this.getOrCreateAdapter(channel);
    const urlVerify = await adapter.handleUrlVerification(req);
    if (urlVerify) {
      return urlVerify;
    }

    if (channel.status === "paused") {
      return {
        statusCode: 200,
        body: { ok: true, ignored: "channel_paused" },
      };
    }

    const parsed = await adapter.parseCallback(req);
    if (parsed.kind === "url_verification" || parsed.kind === "stream_refresh") {
      return parsed.response;
    }
    if (parsed.kind === "ignored") {
      return (
        parsed.response ?? {
          statusCode: 200,
          body: { ok: true, ignored: parsed.reason ?? "ignored" },
        }
      );
    }

    if (parsed.kind === "card_action") {
      if (parsed.action.eventId) {
        const firstSeen = await this.store.claimMessageDedup(
          channel.channelId,
          `card:${parsed.action.eventId}`,
        );
        if (!firstSeen) {
          return {
            statusCode: 200,
            body: { ok: true, deduplicated: true },
          };
        }
      }
      const actionResult = await this.processCardAction(channel, parsed.action);
      return (
        parsed.immediateResponse ?? {
          statusCode: 200,
          body: actionResult,
        }
      );
    }

    // `parsed.kind === "message"` -> 5-minute idempotent dedup + <200ms async ACK
    const dedupToken = parsed.message.eventId || parsed.message.messageId;
    const firstSeen = await this.store.claimMessageDedup(
      channel.channelId,
      dedupToken,
    );
    if (!firstSeen) {
      return {
        statusCode: 200,
        body: { code: 0, msg: "deduplicated", deduplicated: true },
      };
    }

    this.trackBackgroundTask(
      this.processIncomingMessage(channel, adapter, parsed.message),
    );

    return (
      parsed.immediateResponse ?? {
        statusCode: 200,
        body: { code: 0, msg: "ok" },
      }
    );
  }

  async processCardAction(
    channel: ImChannelConfig,
    action: ImCardActionEvent,
  ): Promise<Record<string, unknown>> {
    if (action.command === "stop" && action.runId) {
      const snap = this.engine.getRunSnapshot(action.runId);
      if (!snap || snap.run.tenantId !== channel.tenantId) {
        throw new ProjectError(404, "Run not found");
      }
      const active = snap.dispatches.filter(
        (d) =>
          d.liveness !== "confirmed_exited" &&
          (d.status === "working" || d.status === "waiting_reply"),
      );
      for (const disp of active) {
        if (disp.nodeId && this.nodeBridge?.isConnected(disp.nodeId)) {
          await this.nodeBridge
            .request(disp.nodeId, "dispatch.cancel", {
              dispatchId: disp.dispatchId,
              reason: "Stopped via IM interactive card",
            })
            .catch(() => undefined);
        }
        await this.engine
          .escalateDispatch({
            dispatchId: disp.dispatchId,
            stopReason: "exited",
            detail: "Stopped via IM card action",
          })
          .catch(() => undefined);
      }
      return {
        ok: true,
        stoppedCount: active.length,
        toast: { type: "info", content: "已中止当前任务" },
      };
    }

    if (!action.itemId) {
      throw new ProjectError(400, "Missing itemId in card action");
    }
    const item = this.engine
      .listNeedsYou("open")
      .find((i) => i.itemId === action.itemId);
    if (!item) {
      throw new ProjectError(404, "NeedsYou item not found or already resolved");
    }
    const targetRun = this.engine.getRunSnapshot(item.runId);
    if (targetRun && targetRun.run.tenantId !== channel.tenantId) {
      throw new ProjectError(404, "NeedsYou item not found");
    }
    const resolution = action.resolution?.trim();
    if (!resolution) {
      throw new ProjectError(400, "Missing resolution in card action");
    }

    await this.engine.replyToMail({
      mailId: item.mailId,
      body: resolution,
      from: `${channel.platform}:${action.userId ?? "card-operator"}`,
    });
    if (action.retry === true && item.retryAllowed) {
      await this.engine.retryDispatch({ dispatchId: item.dispatchId });
    }
    return {
      ok: true,
      item: this.engine
        .listNeedsYou()
        .find((i) => i.itemId === action.itemId) ?? item,
      toast: {
        type: "success",
        content: `已提交决策：${resolution}`,
      },
    };
  }

  private async deliverReplyOrFinalizePreallocated(
    adapter: ImAdapter,
    msg: IncomingImMessage,
    reply: OutgoingImReply,
  ): Promise<void> {
    const preStreamId = msg.extra?.preallocatedStreamId;
    if (preStreamId && isImStreamSender(adapter)) {
      await adapter.finalizeStream(preStreamId, reply);
      return;
    }
    await adapter.sendReply(
      {
        chatId: msg.chatId,
        threadId: msg.platform === "wecom" ? undefined : msg.threadId,
        replyToMessageId: msg.extra?.reqId ?? msg.messageId,
        userId: msg.userId,
      },
      reply,
    );
  }

  async processIncomingMessage(
    channel: ImChannelConfig,
    adapter: ImAdapter,
    msg: IncomingImMessage,
  ): Promise<void> {
    const sessionKey = this.computeSessionKey(channel, msg);
    const existingSession = await this.store.getSession(sessionKey);

    const slash = parseImSlashCommand(msg.content);
    if (slash) {
      if (slash.name === "clear") {
        this.pendingBotOverrides.delete(sessionKey);
      }
      const cmdReply = await executeImSlashCommand({
        command: slash,
        channel,
        sessionKey,
        session: existingSession,
        store: this.store,
        engine: this.engine,
        botStore: this.botStore ?? this.engine.botStore,
        nodeBridge: this.nodeBridge,
        onSessionBotOverride: (key, slug) => {
          this.pendingBotOverrides.set(key, slug);
        },
      });
      await this.deliverReplyOrFinalizePreallocated(adapter, msg, cmdReply);
      return;
    }

    const botStore = this.botStore ?? this.engine.botStore;
    const botSlug =
      msg.mentionedBotSlug ||
      existingSession?.botSlug ||
      this.pendingBotOverrides.get(sessionKey) ||
      channel.defaultBotSlug;

    // Follow-up in an existing bound thread/user session
    if (existingSession) {
      const snap = this.engine.getRunSnapshot(existingSession.runId);
      if (
        snap &&
        (snap.run.status === "active" || snap.run.status === "needs_you")
      ) {
        if (msg.mentionedBotSlug && msg.mentionedBotSlug !== existingSession.botSlug) {
          await this.store.updateSessionBotSlug(sessionKey, msg.mentionedBotSlug);
        }
        const openNy = snap.needsYou.find((n) => n.status === "open");
        if (openNy) {
          await this.engine.replyToMail({
            mailId: openNy.mailId,
            body: msg.content,
            from: `${channel.platform}:${msg.userId}`,
          });
          if (
            openNy.retryAllowed &&
            /^(retry|重试|继续|approved?|同意)$/i.test(msg.content.trim())
          ) {
            await this.engine
              .retryDispatch({ dispatchId: openNy.dispatchId })
              .catch(() => undefined);
          }
          await this.deliverReplyOrFinalizePreallocated(adapter, msg, {
            title: `已恢复任务 · ${snap.run.runId}`,
            cardKind: "progress",
            content: `已将您的回复同步至待决事项 \`${openNy.itemId}\` 并唤醒任务继续执行。`,
          });
          return;
        }

        const activeDisp = snap.dispatches.find(
          (d) => d.status === "working" || d.status === "waiting_reply",
        );
        await this.engine.sendMail({
          runId: snap.run.runId,
          ...(activeDisp ? { dispatchId: activeDisp.dispatchId } : {}),
          from: "human-operator",
          to: activeDisp ? `dispatch:${activeDisp.dispatchId}` : "coordinator",
          type: "status",
          subject: `IM follow-up from ${msg.userId}`,
          body: msg.content,
        });
        await this.deliverReplyOrFinalizePreallocated(adapter, msg, {
          title: `已追加上下文 · ${snap.run.runId}`,
          cardKind: "progress",
          content: `已将补充说明同步至当前活跃 Run \`${snap.run.runId}\`。发送 \`/status\` 查看进度，或 \`/clear\` 开启新任务。`,
        });
        return;
      }
    }

    // Resolve target project for new Run
    let projectId = existingSession?.projectId || channel.projectId;
    if (!projectId && botSlug && botStore) {
      projectId = await botStore
        .connectorProjectId(botSlug)
        .catch(() => undefined);
    }
    if (!projectId) {
      await this.deliverReplyOrFinalizePreallocated(adapter, msg, {
        title: "缺少项目绑定",
        cardKind: "error",
        content:
          "当前 IM 渠道未绑定默认项目，且未能从 `@bot:<slug>` 解析到唯一项目空间。请在渠道设置中绑定项目或使用 `@bot:<slug>` 指定专家 Bot。",
      });
      return;
    }

    const goalText = msg.quote?.content
      ? `${msg.content}\n\n> 引用上下文：${msg.quote.content}`
      : msg.content;
    if (!goalText.trim()) {
      return;
    }

    let project;
    try {
      project = await this.projectSpaceStore.getProject(
        channel.tenantId,
        projectId,
      );
    } catch {
      project = await this.projectSpaceStore.connectorProject(projectId);
    }

    const createdSnap = await this.engine.createRun({
      tenantId: project.tenantId,
      projectId: project.projectId,
      goal: goalText,
      title: msg.content.trim().slice(0, 72) || "IM Triggered Run",
    });
    const runId = createdSnap.run.runId;
    const plan = await this.engine.planRun(runId, {
      tenantId: project.tenantId,
      goal: goalText,
      assignedBotSlug: botSlug,
    });

    const initialSummary = [
      `**Run ID**: \`${runId}\``,
      `**项目**: ${project.name} (\`${project.slug}\`)`,
      ...(botSlug ? [`**指派专家**: \`@bot:${botSlug}\``] : []),
      `**已规划阶段**: ${plan.plannedTasks.length} 个子任务`,
      "",
      ...plan.plannedTasks.map((t, idx) => `${idx + 1}. ${t.title} (\`${t.preferredDialect}\`)`),
    ].join("\n");

    let activeStreamCardId: string | undefined;
    if (channel.streamOutputEnabled && isImStreamSender(adapter)) {
      const startTarget = {
        chatId: msg.chatId,
        threadId: msg.platform === "wecom" ? undefined : msg.threadId,
        replyToMessageId: msg.messageId,
        userId: msg.userId,
        ...(msg.extra?.preallocatedStreamId
          ? { preallocatedStreamId: msg.extra.preallocatedStreamId }
          : {}),
        ...(msg.extra?.reqId ? { reqId: msg.extra.reqId } : {}),
      };
      activeStreamCardId = await adapter
        .startStream(startTarget, {
          title: `🚀 任务执行中 · ${runId}`,
          cardKind: "progress",
          isStreaming: true,
          content: initialSummary,
        })
        .catch(() => undefined);
    }

    if (!activeStreamCardId) {
      await this.deliverReplyOrFinalizePreallocated(adapter, msg, {
        title: `🚀 已创建编排任务 · ${runId}`,
        cardKind: "progress",
        content: initialSummary,
      });
    }

    const now = Date.now();
    await this.store.upsertSession({
      sessionKey,
      channelId: channel.channelId,
      tenantId: channel.tenantId,
      platform: channel.platform,
      chatId: msg.chatId,
      threadId: msg.threadId,
      userId: msg.userId,
      projectId: project.projectId,
      runId,
      ...(botSlug ? { botSlug } : {}),
      ...(activeStreamCardId ? { activeStreamCardId } : {}),
      createdAt: existingSession?.createdAt ?? now,
      updatedAt: now,
    });
    this.pendingBotOverrides.delete(sessionKey);
  }

  // ============================================================================
  // Outbound Orchestration Event Dispatcher (Streaming / NeedsYou / Settled PR)
  // ============================================================================

  private async handleRealtimeEvent(
    event: RealtimeEventType,
    payload: Record<string, unknown>,
    _tenantId?: string,
  ): Promise<void> {
    if (event === "dispatch.log") {
      const runId = typeof payload.runId === "string" ? payload.runId : "";
      const chunk = typeof payload.chunk === "string" ? payload.chunk : "";
      if (!runId || !chunk.trim()) return;

      const prev = this.runLogBuffers.get(runId) ?? "";
      const combined = (prev + chunk).slice(-1600);
      this.runLogBuffers.set(runId, combined);

      const sessions = await this.store.listSessionsByRunId(runId);
      if (sessions.length === 0) return;

      const snap = this.engine.getRunSnapshot(runId);
      for (const session of sessions) {
        if (!session.activeStreamCardId) continue;
        const channel = await this.store.getChannelById(session.channelId);
        if (!channel || channel.status !== "active" || !channel.streamOutputEnabled) {
          continue;
        }
        const adapter = this.getOrCreateAdapter(channel);
        if (!isImStreamSender(adapter)) continue;

        const progressHeader = snap
          ? `**Run**: \`${runId}\` · 状态 \`${snap.run.status}\`\n\n`
          : `**Run**: \`${runId}\`\n\n`;
        const body = `${progressHeader}\`\`\`text\n${combined.trim()}\n\`\`\``;
        await adapter
          .updateStreamContent(
            session.activeStreamCardId,
            body,
            `🚀 任务执行中 · ${runId}`,
          )
          .catch(() => undefined);
      }
      return;
    }

    if (event === "orchestration.wakeup" && payload.needsYou) {
      const ny = payload.needsYou as NeedsYouItem;
      if (!ny?.runId || !ny?.itemId) return;
      const sessions = await this.store.listSessionsByRunId(ny.runId);
      if (sessions.length === 0) return;

      for (const session of sessions) {
        const dedupKey = `${session.sessionKey}:${ny.itemId}`;
        if (this.pushedNeedsYou.has(dedupKey)) continue;
        this.pushedNeedsYou.add(dedupKey);

        const channel = await this.store.getChannelById(session.channelId);
        if (!channel || channel.status !== "active") continue;
        const adapter = this.getOrCreateAdapter(channel);

        const actions: OutgoingImAction[] =
          ny.options && ny.options.length > 0
            ? ny.options.map((opt, idx) => ({
                label: opt,
                style: idx === 0 ? "primary" : "default",
                payload: {
                  itemId: ny.itemId,
                  resolution: opt,
                  retry: Boolean(ny.retryAllowed),
                  runId: ny.runId,
                  channelId: channel.channelId,
                },
              }))
            : [
                {
                  label: ny.retryAllowed ? "同意并重试" : "同意继续",
                  style: "primary",
                  payload: {
                    itemId: ny.itemId,
                    resolution: "approved",
                    retry: Boolean(ny.retryAllowed),
                    runId: ny.runId,
                    channelId: channel.channelId,
                  },
                },
                {
                  label: "拒绝",
                  style: "danger",
                  payload: {
                    itemId: ny.itemId,
                    resolution: "rejected",
                    retry: false,
                    runId: ny.runId,
                    channelId: channel.channelId,
                  },
                },
                {
                  label: "中止任务",
                  style: "default",
                  payload: {
                    command: "stop",
                    runId: ny.runId,
                    channelId: channel.channelId,
                  },
                },
              ];

        const card: OutgoingImReply = {
          title: `⚠️ 需要人工确认 · ${ny.title || ny.reason}`,
          cardKind: "needs_you",
          content: [
            `**Run ID**: \`${ny.runId}\``,
            `**待决项**: \`${ny.itemId}\``,
            `**问题**: ${ny.question}`,
          ].join("\n"),
          actions,
        };

        if (isImGroupCardSender(adapter)) {
          await adapter
            .sendGroupCard({
              chatId: session.chatId,
              rootMessageId:
                session.platform === "wecom" ? undefined : session.threadId,
              dedupUuid: `ny-${channel.channelId}-${ny.itemId}`,
              card,
            })
            .catch(() => undefined);
        } else {
          await adapter
            .sendReply(
              {
                chatId: session.chatId,
                threadId:
                  session.platform === "wecom" ? undefined : session.threadId,
                userId: session.userId,
              },
              card,
            )
            .catch(() => undefined);
        }
      }
      return;
    }

    if (event === "orchestration.updated" && payload.snapshot) {
      const snap = payload.snapshot as PersistedRunSnapshot;
      if (
        !snap?.run?.runId ||
        (snap.run.status !== "completed" && snap.run.status !== "failed")
      ) {
        return;
      }
      const sessions = await this.store.listSessionsByRunId(snap.run.runId);
      if (sessions.length === 0) return;

      const settledCard = this.buildSettledCard(snap);
      this.runLogBuffers.delete(snap.run.runId);

      for (const session of sessions) {
        const settleKey = `${session.sessionKey}:${snap.run.runId}:${snap.run.status}`;
        if (this.pushedSettlements.has(settleKey)) continue;
        this.pushedSettlements.add(settleKey);

        const channel = await this.store.getChannelById(session.channelId);
        if (!channel || channel.status !== "active") continue;
        const adapter = this.getOrCreateAdapter(channel);

        if (session.activeStreamCardId && isImStreamSender(adapter)) {
          await adapter
            .finalizeStream(session.activeStreamCardId, settledCard)
            .catch(() => undefined);
          await this.store
            .updateSessionStreamCard(session.sessionKey, null)
            .catch(() => undefined);
        } else if (isImGroupCardSender(adapter)) {
          await adapter
            .sendGroupCard({
              chatId: session.chatId,
              rootMessageId:
                session.platform === "wecom" ? undefined : session.threadId,
              dedupUuid: `settled-${channel.channelId}-${snap.run.runId}`,
              card: settledCard,
            })
            .catch(() => undefined);
        } else {
          await adapter
            .sendReply(
              {
                chatId: session.chatId,
                threadId:
                  session.platform === "wecom" ? undefined : session.threadId,
                userId: session.userId,
              },
              settledCard,
            )
            .catch(() => undefined);
        }
      }
    }
  }

  private buildSettledCard(snap: PersistedRunSnapshot): OutgoingImReply {
    const succeeded = snap.run.status === "completed";
    const changedFiles = [
      ...new Set(snap.tasks.flatMap((t) => t.receipt?.changedFiles ?? [])),
    ];
    const prUrls = snap.tasks
      .map((t) => t.receipt?.prUrl)
      .filter((u): u is string => Boolean(u));
    const branches = snap.tasks
      .map((t) => t.receipt?.publishedBranch)
      .filter((b): b is string => Boolean(b));

    const taskSummaries = snap.tasks.map((t) => {
      const sha = t.receipt?.commitSha
        ? ` · \`${t.receipt.commitSha.slice(0, 7)}\``
        : "";
      const gate = t.receipt
        ? t.receipt.gatePassed
          ? ` · 门禁 \`${t.receipt.gateCommand}\` PASS`
          : ` · 门禁 FAIL`
        : "";
      return `- **[${t.status}]** ${t.title}${sha}${gate}`;
    });

    const lines = [
      `**Run ID**: \`${snap.run.runId}\``,
      `**目标**: ${snap.run.goal}`,
      "",
      "**阶段结项结果**:",
      ...taskSummaries,
    ];
    if (changedFiles.length > 0) {
      lines.push(
        "",
        `**变更文件 (${changedFiles.length})**:`,
        ...changedFiles.slice(0, 12).map((f) => `- \`${f}\``),
      );
    }
    if (branches.length > 0) {
      lines.push(
        "",
        `**推送分支**: ${branches.map((b) => `\`${b}\``).join(", ")}`,
      );
    }
    if (prUrls.length > 0) {
      lines.push(
        "",
        `**Pull Request**: ${prUrls.map((u) => `[查看 PR](${u})`).join(" | ")}`,
      );
    }

    return {
      title: succeeded
        ? `✅ 任务已结项 · ${snap.run.title}`
        : `❌ 任务执行失败 · ${snap.run.title}`,
      cardKind: succeeded ? "settled" : "error",
      isFinal: true,
      content: lines.join("\n"),
    };
  }
}

export { TeamError };
