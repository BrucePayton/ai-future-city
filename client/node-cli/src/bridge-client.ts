import { join } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  DEFAULT_SANDBOX_MAX_EXECUTION_MS,
  MAX_NODE_SLOTS,
  NODE_HEARTBEAT_INTERVAL_MS,
  NODE_BRIDGE_WS_PATH,
  isAgentDialectId,
  isNodeEventAckFrame,
  isNodeRpcRequestFrame,
  isProviderAppType,
  type DetectedAgentInfo,
  type LocalCcSwitchDiscovery,
  type NodeCapabilities,
  type NodeToGatewayFrame,
  type NodeRpcRequestFrame,
  type DispatchExecuteParams,
  type DispatchPriority,
  type NodeActiveDispatchState,
  type NodeAvailability,
  type DispatchLogStream,
  type NodeEventFrame,
  type NodeRegisterActiveDispatch,
  type ProviderAppType,
} from "@aifc/protocol";
import { Worktrees } from "./mirror-worktree.js";
import { detectInstalledAgents, resolveDriverCommand } from "./drivers/index.js";
import { DailyUsage, TokenBudgetTracker, ResourceExceeded } from "./resource-guard.js";
import {
  selectedBackend,
  detectAvailableSandboxBackends,
  OutboundBlockedError,
  Blocked,
  runGuarded,
} from "./sandbox.js";
import { mountAssets } from "./asset-mounter.js";
import { inWindow, createIdleSampler, type IdleReader } from "./idle-sensor.js";
import {
  detectLocalCcSwitch,
  type DetectCcSwitchOptions,
} from "./cc-switch-detector.js";
import {
  prepareDispatchProviderSession,
  ProviderHealthTracker,
  type DispatchProviderSession,
} from "./provider-proxy.js";

export function validateMaxSlots(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_NODE_SLOTS)
    throw Error(`Expected integer 1..${MAX_NODE_SLOTS} for --max-slots`);
  return value;
}

export function parseMaxSlots(raw?: string): number {
  if (raw === undefined) return 1;
  if (!/^\d+$/.test(raw))
    throw Error(`Expected integer 1..${MAX_NODE_SLOTS} for --max-slots`);
  return validateMaxSlots(Number(raw));
}

export function deriveSupportedProviderAppTypes(
  detectedAgents: readonly DetectedAgentInfo[],
  ccSwitch?: LocalCcSwitchDiscovery,
): ProviderAppType[] {
  const supported = new Set<ProviderAppType>();
  for (const { dialect, available } of detectedAgents) {
    if (!available) continue;
    switch (dialect) {
      case "claude-code":
        supported.add("claude");
        break;
      case "codex":
        supported.add("codex");
        supported.add("openai-compatible");
        break;
      case "gemini":
        supported.add("gemini");
        break;
      case "antigravity":
        supported.add("antigravity");
        break;
      case "openclaw":
        supported.add("openclaw");
        break;
      case "aider":
        supported.add("aider");
        supported.add("openai-compatible");
        break;
    }
  }
  if (ccSwitch?.detected) {
    for (const key of Object.keys(ccSwitch.activeByAppType)) {
      if (isProviderAppType(key)) {
        supported.add(key);
      }
    }
  }
  return [...supported];
}

export async function capabilities(
  maxSlotsOrOptions?: number | (DetectCcSwitchOptions & { maxSlots?: number }),
  ccSwitchOptions?: DetectCcSwitchOptions,
): Promise<NodeCapabilities> {
  const maxSlots =
    typeof maxSlotsOrOptions === "number"
      ? maxSlotsOrOptions
      : (maxSlotsOrOptions?.maxSlots ?? 1);
  const resolvedCcOpts =
    typeof maxSlotsOrOptions === "object" && maxSlotsOrOptions !== null
      ? maxSlotsOrOptions
      : ccSwitchOptions;
  validateMaxSlots(maxSlots);
  const [detectedAgents, ccSwitch] = await Promise.all([
    detectInstalledAgents(),
    detectLocalCcSwitch(resolvedCcOpts),
  ]);
  const dialects: NodeCapabilities["dialects"] = [];
  for (const { dialect, available } of detectedAgents)
    if (available && isAgentDialectId(dialect)) dialects.push(dialect);
  return {
    dialects,
    detectedAgents,
    ccSwitch,
    supportedProviderAppTypes: deriveSupportedProviderAppTypes(
      detectedAgents,
      ccSwitch,
    ),
    os: process.platform,
    arch: process.arch,
    sandboxBackends: detectAvailableSandboxBackends(),
    supportsWorktree: true,
    supportsEphemeralMirror: true,
    maxConcurrentSlots: maxSlots,
    harnessVersion: 1,
  };
}

export interface BridgeOptions {
  server: string;
  nodeId: string;
  token: string;
  tenantId?: string;
  home: string;
  repos: string[];
  threshold: number;
  window?: string;
  preempt: boolean;
  maxSlots?: number;
  useCcSwitch?: boolean;
  healthTracker?: ProviderHealthTracker;
  readIdle?: IdleReader;
  maxBufferedBytes?: number;
  maxLogFramesPerSec?: number;
  maxOutbox?: number;
  maxPendingEvents?: number;
  maxCompletedHistory?: number;
  ackTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

type TerminalEventFrame =
  | NodeEventFrame<"dispatch.completed">
  | NodeEventFrame<"dispatch.failed">
  | NodeEventFrame<"node.preempted">;

interface ActiveJob {
  dispatchId: string;
  runId: string;
  taskId: string;
  leaseToken?: number;
  worktreePath: string;
  priority?: DispatchPriority;
  negotiated: boolean;
  controller: AbortController;
  state: NodeActiveDispatchState;
  preemptIdleSec?: number;
}

interface OutboxEntry {
  eventId: string;
  dispatchId: string;
  runId: string;
  taskId: string;
  leaseToken: number;
  frame: TerminalEventFrame;
  raw: string;
  lastSentAt: number;
  attempts: number;
  sentOnSocket?: WebSocket;
}

export function bridgeUrl(server: string) {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw Error("Expected ws:// or wss:// server");
  }
  if (!["ws:", "wss:"].includes(url.protocol) || url.hash || url.username || url.password)
    throw Error("Expected ws:// or wss:// server");
  if (url.pathname === "/") url.pathname = NODE_BRIDGE_WS_PATH;
  return url.href;
}

export function startBridge(o: BridgeOptions, caps: NodeCapabilities) {
  const url = bridgeUrl(o.server);
  const maxSlots = validateMaxSlots(o.maxSlots ?? caps.maxConcurrentSlots ?? 1);
  const nodeCaps: NodeCapabilities = {
    ...caps,
    maxConcurrentSlots: maxSlots,
    harnessVersion: "harnessVersion" in caps ? caps.harnessVersion : 1,
  };
  inWindow(o.window);

  const maxBufferedBytes = o.maxBufferedBytes ?? 256 * 1024;
  const maxLogFramesPerSec = o.maxLogFramesPerSec ?? 250;
  const maxOutbox = o.maxOutbox ?? Math.max(64, maxSlots * 8);
  const maxPendingEvents = o.maxPendingEvents ?? 128;
  const maxCompletedHistory = o.maxCompletedHistory ?? 1024;
  const ackTimeoutMs = o.ackTimeoutMs ?? 5000;
  const reconnectBaseDelayMs = o.reconnectBaseDelayMs ?? 500;
  const reconnectMaxDelayMs = o.reconnectMaxDelayMs ?? 30_000;
  if (!Number.isSafeInteger(maxOutbox) || maxOutbox < 1) throw Error("Invalid maxOutbox");

  const daily = new DailyUsage();
  const trees = new Worktrees(o.home, o.repos, o.tenantId ?? o.nodeId);
  const healthTracker = o.healthTracker ?? new ProviderHealthTracker();
  healthTracker.seedFromCcSwitch(nodeCaps.ccSwitch);
  const idleSampler = createIdleSampler(o.readIdle);
  const jobs = new Map<string, ActiveJob>();
  const busyWorktrees = new Set<string>();
  const outbox = new Map<string, OutboxEntry>();
  const completed = new Set<string>();
  const pending: NodeEventFrame[] = [];

  let preemptCount = 0;
  let reconnectAttempt = 0;
  let sessionEpoch = 0;
  let registered = false;
  let negotiatedHarness = false;
  let stopped = false;
  let socket: WebSocket | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let preemptTimer: NodeJS.Timeout | undefined;
  let outboxTimer: NodeJS.Timeout | undefined;

  const maxOutboundBuffer = maxBufferedBytes * 4;
  const backpressureDelayMs = Math.max(50, Math.min(250, Math.floor(ackTimeoutMs / 2)));

  function isPositiveLeaseToken(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  }

  function isOutboxFull(): boolean {
    const harnessActive = registered ? negotiatedHarness : nodeCaps.harnessVersion === 1;
    return harnessActive && outbox.size + jobs.size >= maxOutbox;
  }

  function safeSend(target: WebSocket | undefined, payload: string | NodeToGatewayFrame): boolean {
    if (stopped || !target || target.readyState !== WebSocket.OPEN) return false;
    try {
      target.send(typeof payload === "string" ? payload : JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function markCompleted(dispatchId: string) {
    completed.delete(dispatchId);
    completed.add(dispatchId);
    while (completed.size > maxCompletedHistory) {
      const oldest = completed.values().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
    }
  }

  function outboxHasDispatch(dispatchId: string): boolean {
    for (const entry of outbox.values()) {
      if (entry.dispatchId === dispatchId) return true;
    }
    return false;
  }

  function collectActiveDispatches(): NodeRegisterActiveDispatch[] {
    const seen = new Set<string>();
    const items: NodeRegisterActiveDispatch[] = [];
    for (const job of jobs.values()) {
      if (!job.negotiated || !isPositiveLeaseToken(job.leaseToken)) continue;
      if (items.length >= 256) break;
      seen.add(job.dispatchId);
      items.push({
        dispatchId: job.dispatchId,
        runId: job.runId,
        taskId: job.taskId,
        leaseToken: job.leaseToken,
        state: job.state,
      });
    }
    for (const entry of outbox.values()) {
      if (seen.has(entry.dispatchId) || !isPositiveLeaseToken(entry.leaseToken)) continue;
      if (items.length >= 256) break;
      seen.add(entry.dispatchId);
      items.push({
        dispatchId: entry.dispatchId,
        runId: entry.runId,
        taskId: entry.taskId,
        leaseToken: entry.leaseToken,
        state: "finishing",
      });
    }
    return items;
  }

  function syncPreemptMonitor() {
    const needsMonitor =
      !stopped &&
      o.preempt &&
      [...jobs.values()].some((j) => j.priority === "idle" && j.state === "running");
    if (needsMonitor && !preemptTimer) {
      let checking = false;
      preemptTimer = setInterval(() => {
        if (checking || stopped) return;
        checking = true;
        void idleSampler
          .read()
          .then((idle) => {
            if (stopped || idle === undefined || idle >= 15) return;
            for (const job of jobs.values()) {
              if (job.priority === "idle" && job.state === "running") {
                job.preemptIdleSec = idle;
                job.controller.abort("preempted");
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            checking = false;
            syncPreemptMonitor();
          });
      }, 2000);
    } else if (!needsMonitor && preemptTimer) {
      clearInterval(preemptTimer);
      preemptTimer = undefined;
    }
  }

  function clearOutboxTimer() {
    if (outboxTimer) {
      clearTimeout(outboxTimer);
      outboxTimer = undefined;
    }
  }

  function flushOutbound() {
    clearOutboxTimer();
    const ws = socket;
    if (stopped || !registered || !ws || ws !== socket || ws.readyState !== WebSocket.OPEN) return;

    const now = Date.now();
    let sent = 0;
    let deferred = false;

    for (const entry of outbox.values()) {
      const unsentOnWs = entry.sentOnSocket !== ws;
      const retryDue =
        negotiatedHarness && (entry.lastSentAt === 0 || now - entry.lastSentAt >= ackTimeoutMs);
      if (!unsentOnWs && !retryDue) continue;

      if (
        ws.bufferedAmount > maxOutboundBuffer ||
        (sent > 0 && (ws.bufferedAmount > maxBufferedBytes || sent >= 8))
      ) {
        deferred = true;
        break;
      }
      if (!safeSend(ws, entry.raw)) {
        deferred = true;
        break;
      }
      entry.sentOnSocket = ws;
      entry.lastSentAt = Date.now();
      entry.attempts++;
      sent++;
    }

    while (!deferred && pending.length > 0) {
      if (
        ws.bufferedAmount > maxOutboundBuffer ||
        (sent > 0 && (ws.bufferedAmount > maxBufferedBytes || sent >= 8))
      ) {
        deferred = true;
        break;
      }
      const next = pending[0]!;
      if (!safeSend(ws, next)) {
        deferred = true;
        break;
      }
      pending.shift();
      sent++;
    }

    if (stopped || !registered || socket !== ws || ws.readyState !== WebSocket.OPEN) return;

    if (deferred) {
      outboxTimer = setTimeout(flushOutbound, backpressureDelayMs);
      return;
    }

    if (!negotiatedHarness || outbox.size === 0) return;

    const afterNow = Date.now();
    let earliest = Infinity;
    for (const entry of outbox.values()) {
      const due = entry.lastSentAt > 0 ? entry.lastSentAt + ackTimeoutMs : afterNow;
      if (due < earliest) earliest = due;
    }
    const waitMs = Math.max(25, earliest - afterNow);
    outboxTimer = setTimeout(flushOutbound, waitMs);
  }

  function sendFrame(frame: NodeToGatewayFrame) {
    if (stopped) return;
    if (
      socket?.readyState === WebSocket.OPEN &&
      (registered || frame.type === "node.register")
    ) {
      if (
        frame.type === "event" &&
        frame.event !== "dispatch.log" &&
        (pending.length > 0 || socket.bufferedAmount > maxOutboundBuffer)
      ) {
        if (pending.length < maxPendingEvents) {
          pending.push(frame);
          flushOutbound();
        }
        return;
      }
      safeSend(socket, frame);
    } else if (frame.type === "event" && frame.event !== "dispatch.log") {
      if (pending.length < maxPendingEvents) pending.push(frame);
    }
  }

  function emitTerminal(job: ActiveJob, frame: TerminalEventFrame) {
    if (stopped) return;
    if (job.negotiated && isPositiveLeaseToken(job.leaseToken)) {
      const eventId = randomUUID();
      frame.data.eventId = eventId;
      frame.data.leaseToken = job.leaseToken;
      const entry: OutboxEntry = {
        eventId,
        dispatchId: job.dispatchId,
        runId: job.runId,
        taskId: job.taskId,
        leaseToken: job.leaseToken,
        frame,
        raw: JSON.stringify(frame),
        lastSentAt: 0,
        attempts: 0,
      };
      outbox.set(eventId, entry);
      flushOutbound();
      return;
    }
    sendFrame(frame);
  }

  async function status() {
    const telemetry = await idleSampler.sample(o.threshold, o.window, preemptCount);
    const availability: NodeAvailability =
      jobs.size >= maxSlots
        ? "slot_full"
        : isOutboxFull()
          ? "draining"
          : !telemetry.inAllowedWindow
            ? "outside_window"
            : telemetry.userActive
              ? "user_active_busy"
              : "idle_ready";
    return { telemetry, availability };
  }
  async function beat(target = socket) {
    const epoch = sessionEpoch;
    if (
      stopped ||
      !registered ||
      !target ||
      target !== socket ||
      target.readyState !== WebSocket.OPEN
    )
      return;
    try {
      const s = await status();
      if (
        stopped ||
        !registered ||
        epoch !== sessionEpoch ||
        target !== socket ||
        target.readyState !== WebSocket.OPEN
      )
        return;
      safeSend(target, {
        type: "node.heartbeat",
        nodeId: o.nodeId,
        activeSlots: jobs.size,
        maxSlots,
        status:
          s.availability === "draining"
            ? "draining"
            : jobs.size > 0
              ? "busy"
              : "idle",
        providerHealth: healthTracker.listSnapshots(),
        timestamp: Date.now(),
        ...s,
      });
    } catch {
      /* Ignore disconnect race during async telemetry sampling */
    }
  }

  async function execute(p: DispatchExecuteParams, job: ActiveJob) {
    const { dispatchId, runId, taskId, worktreePath, dialect, prompt, gateCommand = "" } = p;
    const ids = {
      dispatchId,
      runId,
      taskId,
      ...(isPositiveLeaseToken(job.leaseToken) && { leaseToken: job.leaseToken }),
    };
    const { signal } = job.controller;
    let seq = 0;
    let truncatedLogChunks = 0;
    let logWindowStart = 0;
    let logWindowCount = 0;
    let exitCode: number | undefined;
    const sandboxPolicy = {
      ...p.sandboxPolicy,
      deniedReadPaths: [
        ...(p.sandboxPolicy?.deniedReadPaths ?? []),
        join(o.home, "node-credentials.json"),
      ],
    };
    const backend = selectedBackend(sandboxPolicy);
    let timeout: NodeJS.Timeout | undefined;
    let result: TerminalEventFrame | undefined;
    let providerSession: DispatchProviderSession | undefined;

    const log = (stream: DispatchLogStream, rawChunk: string) => {
      if (!rawChunk) return;
      const currentSeq = ++seq;
      if (stopped || !registered || socket?.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > maxBufferedBytes) return;
      const now = Date.now();
      if (now - logWindowStart >= 1000) {
        logWindowStart = now;
        logWindowCount = 0;
      }
      if (logWindowCount >= maxLogFramesPerSec) return;
      logWindowCount++;
      const truncated = rawChunk.length > 16384;
      const chunk = truncated ? rawChunk.slice(0, 16384) : rawChunk;
      if (
        safeSend(socket, {
          type: "event",
          event: "dispatch.log",
          data: { ...ids, nodeId: o.nodeId, stream, chunk, seq: currentSeq, ts: now },
        } satisfies NodeEventFrame<"dispatch.log">) &&
        truncated
      ) {
        truncatedLogChunks++;
      }
    };

    try {
      const tracker = new TokenBudgetTracker(sandboxPolicy.resourceLimits, daily);
      let wipAppliedArtifactId: string | undefined;
      timeout = setTimeout(
        () => job.controller.abort("timeout"),
        sandboxPolicy?.maxExecutionMs || DEFAULT_SANDBOX_MAX_EXECUTION_MS,
      );

      if (p.resumeWipPatch?.patch?.trim()) {
        await trees.applyWipPatch(worktreePath, p.resumeWipPatch);
        wipAppliedArtifactId = p.resumeWipPatch.artifactId;
        log("stdout", "[aifc] Resumed WIP patch " + wipAppliedArtifactId + " applied\n");
      }
      const mounted = mountAssets(
        worktreePath,
        p.mountedAssets,
        p.mountedExperiences,
        p.mountedBotHome,
        p.capabilityManifest,
      );
      try {
        const ctx = p.teamRuntimeContext;
        if (ctx) {
          const ctxUrl = new URL(ctx.gatewayHttpUrl);
          if (
            !["http:", "https:"].includes(ctxUrl.protocol) ||
            ctxUrl.username ||
            ctxUrl.password ||
            ctxUrl.search ||
            ctxUrl.hash ||
            ctx.runId !== runId ||
            ctx.taskId !== taskId ||
            ctx.dispatchId !== dispatchId ||
            !Number.isSafeInteger(ctx.nestedDepth) ||
            ctx.nestedDepth < 0
          )
            throw Error("Invalid team runtime context");
        }
        // Undefined values suppress stale task variables inherited from the node process.
        Object.assign(mounted.env, {
          AIFC_GATEWAY_HTTP_URL: ctx?.gatewayHttpUrl,
          AIFC_RUN_ID: ctx?.runId,
          AIFC_TASK_ID: ctx?.taskId,
          AIFC_DISPATCH_ID: ctx?.dispatchId,
          AIFC_NESTED_DEPTH: ctx?.nestedDepth.toString(),
        });
        if (process.env.AIFC_AUTH_TOKEN === o.token)
          Object.assign(mounted.env, { AIFC_AUTH_TOKEN: undefined });
        providerSession = await prepareDispatchProviderSession({
          dialect,
          providerRoute: p.providerRoute,
          useCcSwitch: o.useCcSwitch,
          ccSwitch: caps.ccSwitch,
          healthTracker,
        });
        const run = (
          script?: string,
          driverExtraEnv?: Record<string, string | undefined>,
        ) =>
          runGuarded(
            resolveDriverCommand(dialect, prompt, script, driverExtraEnv),
            worktreePath,
            mounted.env,
            sandboxPolicy,
            signal,
            log,
            tracker,
          );
        exitCode = await run(p.command, providerSession?.env);
        if (exitCode !== 0) throw Error("Agent exited with code " + exitCode);
        if (gateCommand.trim()) exitCode = await run(gateCommand);
      } finally {
        await providerSession?.close();
        mounted.cleanup();
      }
      job.state = "finishing";
      syncPreemptMonitor();
      const receipt = await trees.receipt(worktreePath);
      signal.throwIfAborted();
      if (exitCode === 0) trees.lease(worktreePath).verifiedHead = receipt.commitSha;
      result = {
        type: "event",
        event: "dispatch.completed",
        data: {
          ...ids,
          ...receipt,
          tokensUsed: tracker.tokensUsed,
          wipAppliedArtifactId,
          gateCommand,
          exitCode,
          gatePassed: exitCode === 0,
          sandboxBackend: backend,
          summary: exitCode === 0 ? "Completed" : "Gate exited with code " + exitCode,
          ...(job.negotiated && { lastLogSeq: seq, truncatedLogChunks }),
        },
      };
    } catch (e) {
      job.state = "finishing";
      syncPreemptMonitor();
      const reason =
        signal.reason ??
        (e instanceof ResourceExceeded
          ? e.reason
          : providerSession?.terminalFailureReason
            ? providerSession.terminalFailureReason
            : e instanceof OutboundBlockedError
              ? "network_blocked"
              : e instanceof Blocked
                ? "sandbox_blocked"
                : exitCode
                  ? "process_exited"
                  : "internal_error");
      if (reason === "preempted") {
        preemptCount++;
        const wip = await trees.captureWipPatch(worktreePath).catch((err) => {
          console.error("WIP capture failed", String(err));
          return undefined;
        });
        try {
          const { root, branchName } = trees.lease(worktreePath);
          await trees.cleanup({ repoRoot: root, branchName, worktreePath, force: true });
        } catch (err) {
          console.error("Cleanup failed", String(err));
        }
        result = {
          type: "event",
          event: "node.preempted",
          data: {
            ...ids,
            nodeId: o.nodeId,
            reason: "user_activity_detected",
            ...wip,
            wipPatch: wip?.wipPatch || undefined,
            hidIdleSec: job.preemptIdleSec ?? idleSampler.last() ?? 0,
            ts: Date.now(),
            ...(job.negotiated && { lastLogSeq: seq, truncatedLogChunks }),
          },
        };
      } else {
        result = {
          type: "event",
          event: "dispatch.failed",
          data: {
            ...ids,
            reason,
            detail: String(signal.reason ?? e),
            exitCode: exitCode || 1,
            sandboxBackend: backend,
            ...(job.negotiated && { lastLogSeq: seq, truncatedLogChunks }),
          },
        };
      }
    } finally {
      clearTimeout(timeout);
      jobs.delete(dispatchId);
      busyWorktrees.delete(worktreePath);
      syncPreemptMonitor();
      markCompleted(dispatchId);
    }
    if (result) emitTerminal(job, result);
    if (registered) await beat();
  }

  async function withWorktreeGuard<T>(worktreePath: string, fn: () => Promise<T>): Promise<T> {
    if (busyWorktrees.has(worktreePath)) throw Error("Worktree busy");
    busyWorktrees.add(worktreePath);
    try {
      return await fn();
    } finally {
      busyWorktrees.delete(worktreePath);
    }
  }

  async function rpc(frame: NodeRpcRequestFrame) {
    if (frame.method === "dispatch.probe") {
      const id = frame.params.dispatchId;
      return {
        liveness: jobs.has(id)
          ? "verified_alive"
          : outboxHasDispatch(id) || completed.has(id)
            ? "confirmed_exited"
            : "unverifiable",
      } as const;
    }
    if (frame.method === "dispatch.cancel") {
      const job = jobs.get(frame.params.dispatchId);
      if (job) job.controller.abort("cancelled");
      return { cancelled: !!job };
    }
    switch (frame.method) {
      case "worktree.provision":
        return trees.provision(frame.params);
      case "worktree.cleanup":
        return withWorktreeGuard(frame.params.worktreePath, () => trees.cleanup(frame.params));
      case "worktree.merge":
        return withWorktreeGuard(frame.params.worktreePath, () => trees.merge(frame.params));
      case "worktree.publish_branch":
        return withWorktreeGuard(frame.params.worktreePath, () => trees.publish(frame.params));
      case "dispatch.execute": {
        const p = frame.params;
        if (!p.dispatchId || !p.runId || !p.taskId) throw Error("Invalid dispatch identifiers");
        if (
          typeof p.prompt !== "string" ||
          (p.sandboxPolicy?.deniedReadPaths !== undefined &&
            !Array.isArray(p.sandboxPolicy.deniedReadPaths))
        )
          throw Error("Invalid execution parameters");
        if (negotiatedHarness) {
          if (
            typeof p.leaseToken !== "number" ||
            !Number.isSafeInteger(p.leaseToken) ||
            p.leaseToken <= 0
          )
            throw Error("Positive leaseToken required");
          if (jobs.has(p.dispatchId) || outboxHasDispatch(p.dispatchId) || completed.has(p.dispatchId))
            throw Error("Duplicate dispatch: " + p.dispatchId);
          if (outbox.size + jobs.size >= maxOutbox) throw Error("Outbox capacity full");
        } else {
          if (
            p.leaseToken !== undefined &&
            (typeof p.leaseToken !== "number" ||
              !Number.isSafeInteger(p.leaseToken) ||
              p.leaseToken <= 0)
          )
            throw Error("Invalid leaseToken");
          if (jobs.has(p.dispatchId)) throw Error("Duplicate dispatch: " + p.dispatchId);
          if (pending.length + jobs.size >= maxPendingEvents) throw Error("Pending event queue full");
        }
        const lease = trees.lease(p.worktreePath);
        if (lease.dispatchId !== p.dispatchId) throw Error("Dispatch mismatch");
        if (busyWorktrees.has(p.worktreePath)) throw Error("Worktree busy");
        if (jobs.size >= maxSlots) throw Error("Node busy");
        if (!inWindow(o.window)) throw Error("Outside allowed window");

        lease.verifiedHead = "";
        if (!negotiatedHarness) completed.delete(p.dispatchId);
        const job: ActiveJob = {
          dispatchId: p.dispatchId,
          runId: p.runId,
          taskId: p.taskId,
          leaseToken: p.leaseToken,
          worktreePath: p.worktreePath,
          priority: p.priority,
          negotiated: negotiatedHarness,
          controller: new AbortController(),
          state: "running",
        };
        jobs.set(p.dispatchId, job);
        busyWorktrees.add(p.worktreePath);
        syncPreemptMonitor();
        const currentSocket = socket;
        setImmediate(() => {
          void (async () => {
            await beat(currentSocket);
            await execute(p, job);
          })().catch((err) => {
            console.error(
              "Dispatch execution error:",
              err instanceof Error ? err.message : String(err),
            );
          });
        });
        return { accepted: true, sessionId: randomUUID() } as const;
      }
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    clearTimeout(retryTimer);
    const attempt = Math.min(reconnectAttempt++, 30);
    const exp = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** attempt);
    const jittered = Math.max(10, Math.round(exp * (0.5 + Math.random() * 0.5)));
    retryTimer = setTimeout(connect, jittered);
  }

  function connect() {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    sessionEpoch++;
    let registering = false;
    const ws = (socket = new WebSocket(url, { handshakeTimeout: 10000 }));
    const deadline = setTimeout(() => {
      if (socket === ws) ws.terminate();
    }, 20000);
    deadline.unref?.();

    ws.on("message", (raw) => {
      if (stopped || socket !== ws) return;
      let frame: unknown;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      const record = frame as Record<string, unknown>;

      if (
        record.type === "event" &&
        record.event === "node.bridge.ready" &&
        !registered &&
        !registering
      ) {
        registering = true;
        void (async () => {
          try {
            const s = await status();
            if (stopped || socket !== ws || registered || ws.readyState !== WebSocket.OPEN) return;
            safeSend(ws, {
              type: "node.register",
              nodeId: o.nodeId,
              tenantId: o.tenantId,
              token: o.token,
              hostname: hostname(),
              hostType: "aifc-node",
              repoRoots: trees.roots,
              capabilities: nodeCaps,
              activeDispatches: collectActiveDispatches(),
              ...s,
            });
          } catch {
            /* Ignore disconnect race during registration handshake */
          } finally {
            registering = false;
          }
        })();
      } else if (
        record.type === "node.register_ok" &&
        record.nodeId === o.nodeId &&
        !registered
      ) {
        clearTimeout(deadline);
        registered = true;
        negotiatedHarness = nodeCaps.harnessVersion === 1 && record.harnessVersion === 1;
        reconnectAttempt = 0;

        flushOutbound();

        void beat(ws);
        clearInterval(heartbeatTimer);
        const intervalMs =
          typeof record.heartbeatIntervalMs === "number" && record.heartbeatIntervalMs > 0
            ? record.heartbeatIntervalMs
            : NODE_HEARTBEAT_INTERVAL_MS;
        heartbeatTimer = setInterval(() => {
          void beat(ws);
        }, intervalMs);
      } else if (record.type === "node.register_error") {
        console.error("Registration rejected", record.code);
        if (record.code === "UNAUTHORIZED") {
          stop();
          process.exitCode = 1;
        } else ws.close();
      } else if (registered && isNodeEventAckFrame(frame)) {
        const wasFull = isOutboxFull();
        if (outbox.delete(frame.eventId)) {
          if (outbox.size === 0 && pending.length === 0) clearOutboxTimer();
          else flushOutbound();
          if (wasFull && !isOutboxFull()) void beat(ws);
        }
      } else if (registered && record.type === "req" && !isNodeRpcRequestFrame(frame)) {
        if (typeof record.id === "string") {
          safeSend(ws, {
            type: "res",
            id: record.id,
            ok: false,
            error: { code: "INVALID_REQUEST", message: "Invalid RPC method or parameters" },
          });
        }
      } else if (registered && isNodeRpcRequestFrame(frame)) {
        const request = frame;
        void (async () => {
          try {
            const result = await rpc(request);
            if (!stopped && registered && socket === ws) {
              safeSend(ws, { type: "res", id: request.id, ok: true, result });
            }
          } catch (e) {
            if (!stopped && registered && socket === ws) {
              safeSend(ws, {
                type: "res",
                id: request.id,
                ok: false,
                error: { code: "RPC_ERROR", message: (e as Error).message },
              });
            }
          }
        })();
      }
    });

    ws.on("error", (e) => {
      if (socket === ws) console.error("Bridge connection:", e.message);
    });

    ws.on("close", () => {
      clearTimeout(deadline);
      if (socket !== ws) return;
      sessionEpoch++;
      socket = undefined;
      registered = false;
      negotiatedHarness = false;
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
      clearOutboxTimer();
      if (!stopped) scheduleReconnect();
    });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    sessionEpoch++;
    registered = false;
    negotiatedHarness = false;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
    clearInterval(preemptTimer);
    preemptTimer = undefined;
    clearOutboxTimer();
    for (const job of jobs.values()) job.controller.abort("cancelled");
    const ws = socket;
    socket = undefined;
    ws?.terminate();
  }

  connect();
  return stop;
}
