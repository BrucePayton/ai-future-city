import { join } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  DEFAULT_SANDBOX_MAX_EXECUTION_MS,
  NODE_HEARTBEAT_INTERVAL_MS,
  NODE_BRIDGE_WS_PATH,
  isNodeRpcRequestFrame,
  type NodeCapabilities,
  type NodeToGatewayFrame,
  type NodeRpcRequestFrame,
  type DispatchExecuteParams,
  type NodeAvailability,
  type DispatchLogStream,
  type NodeEventFrame,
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
import { sample, hidSeconds, inWindow } from "./idle-sensor.js";

export async function capabilities(): Promise<NodeCapabilities> {
  const detectedAgents = await detectInstalledAgents();
  const dialects: NodeCapabilities["dialects"] = [];
  for (const { dialect, available } of detectedAgents)
    if (
      available &&
      (dialect === "claude-code" ||
        dialect === "codex" ||
        dialect === "gemini" ||
        dialect === "openclaw")
    )
      dialects.push(dialect);
  return {
    dialects,
    detectedAgents,
    os: process.platform,
    arch: process.arch,
    sandboxBackends: detectAvailableSandboxBackends(),
    supportsWorktree: true,
    supportsEphemeralMirror: true,
    maxConcurrentSlots: 1,
  };
}
interface Options {
  server: string;
  nodeId: string;
  token: string;
  tenantId?: string;
  home: string;
  repos: string[];
  threshold: number;
  window?: string;
  preempt: boolean;
  readIdle?: typeof hidSeconds;
}
export function bridgeUrl(server: string) {
  const url = new URL(server);
  if (!["ws:", "wss:"].includes(url.protocol) || url.hash || url.username || url.password)
    throw Error("Expected ws:// or wss:// server");
  if (url.pathname === "/") url.pathname = NODE_BRIDGE_WS_PATH;
  return url.href;
}
export function startBridge(o: Options, caps: NodeCapabilities) {
  const url = bridgeUrl(o.server);
  inWindow(o.window);
  const daily = new DailyUsage();
  const trees = new Worktrees(o.home, o.repos, o.tenantId ?? o.nodeId);
  let active: { id: string; controller: AbortController } | undefined;
  let preemptCount = 0,
    delay = 1000,
    registered = false,
    stopped = false;
  let socket: WebSocket, retry: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined;
  const completed = new Set<string>();
  const pending: NodeEventFrame[] = [];
  function send(frame: NodeToGatewayFrame) {
    if (socket.readyState === WebSocket.OPEN && (registered || frame.type === "node.register"))
      socket.send(JSON.stringify(frame));
    else if (frame.type === "event" && frame.event !== "dispatch.log" && !stopped) pending.push(frame);
  }
  function status() {
    const telemetry = sample(
      o.threshold,
      o.window,
      preemptCount,
      (o.readIdle ?? hidSeconds)(),
    );
    const availability: NodeAvailability = active
      ? "slot_full"
      : !telemetry.inAllowedWindow
        ? "outside_window"
        : telemetry.userActive
          ? "user_active_busy"
          : "idle_ready";
    return { telemetry, availability };
  }
  function beat() {
    send({
      type: "node.heartbeat",
      nodeId: o.nodeId,
      activeSlots: active ? 1 : 0,
      maxSlots: 1,
      status: active ? "busy" : "idle",
      timestamp: Date.now(),
      ...status(),
    });
  }
  async function execute(p: DispatchExecuteParams, controller: AbortController) {
    const { dispatchId, runId, taskId, worktreePath, dialect, prompt, gateCommand = "" } = p;
    const sandboxPolicy = {
      ...p.sandboxPolicy,
      deniedReadPaths: [
        ...(p.sandboxPolicy?.deniedReadPaths ?? []),
        join(o.home, "node-credentials.json"),
      ],
    };
    const backend = selectedBackend(sandboxPolicy);
    const tracker = new TokenBudgetTracker(sandboxPolicy.resourceLimits, daily);
    let wipAppliedArtifactId: string | undefined;
    const ids = { dispatchId, runId, taskId };
    const { signal } = controller;
    let seq = 0,
      exitCode: number | undefined,
      idle: number | undefined;
    const log = (stream: DispatchLogStream, chunk: string) =>
      send({
        type: "event",
        event: "dispatch.log",
        data: { ...ids, nodeId: o.nodeId, stream, chunk, seq: ++seq, ts: Date.now() },
      });
    const timeout = setTimeout(
      () => controller.abort("timeout"),
      sandboxPolicy?.maxExecutionMs || DEFAULT_SANDBOX_MAX_EXECUTION_MS,
    );
    const monitor =
      o.preempt && p.priority === "idle"
        ? setInterval(() => {
            idle = (o.readIdle ?? hidSeconds)();
            if (idle !== undefined && idle < 15) controller.abort("preempted");
          }, 2000)
        : undefined;
    let result: NodeEventFrame;
    try {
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
          const url = new URL(ctx.gatewayHttpUrl);
          if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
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
        const run = (script?: string) =>
          runGuarded(
            resolveDriverCommand(dialect, prompt, script),
            worktreePath,
            mounted.env,
            sandboxPolicy,
            signal,
            log,
            tracker,
          );
        exitCode = await run(p.command);
        if (exitCode !== 0) throw Error("Agent exited with code " + exitCode);
        if (gateCommand.trim()) exitCode = await run(gateCommand);
      } finally {
        mounted.cleanup();
      }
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
        },
      };
    } catch (e) {
      const reason =
        signal.reason ??
        (e instanceof ResourceExceeded
          ? e.reason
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
            hidIdleSec: idle ?? 0,
            ts: Date.now(),
          },
        };
      } else
        result = {
          type: "event",
          event: "dispatch.failed",
          data: {
            ...ids,
            reason,
            detail: String(signal.reason ?? e),
            exitCode: exitCode || 1,
            sandboxBackend: backend,
          },
        };
    } finally {
      clearTimeout(timeout);
      clearInterval(monitor);
      active = undefined;
      completed.add(dispatchId);
      if (completed.size > 1024) completed.delete(completed.values().next().value!);
    }
    send(result);
    if (registered) beat();
  }
  async function rpc(frame: NodeRpcRequestFrame) {
    if (frame.method === "dispatch.probe") {
      const id = frame.params.dispatchId;
      return {
        liveness:
          active?.id === id ? "verified_alive" : completed.has(id) ? "confirmed_exited" : "unverifiable",
      } as const;
    }
    if (frame.method === "dispatch.cancel") {
      const cancelled = !!active && active.id === frame.params.dispatchId;
      if (cancelled) active!.controller.abort("cancelled");
      return { cancelled };
    }
    if (active) throw Error("Node busy");
    switch (frame.method) {
      case "worktree.provision":
        return trees.provision(frame.params);
      case "worktree.cleanup":
        return trees.cleanup(frame.params);
      case "worktree.merge":
        return trees.merge(frame.params);
      case "worktree.publish_branch":
        return trees.publish(frame.params);
      case "dispatch.execute": {
        const p = frame.params;
        if (!p.dispatchId || trees.lease(p.worktreePath).dispatchId !== p.dispatchId)
          throw Error("Dispatch mismatch");
        if (
          typeof p.prompt !== "string" ||
          (p.sandboxPolicy?.deniedReadPaths !== undefined &&
            !Array.isArray(p.sandboxPolicy.deniedReadPaths))
        )
          throw Error("Invalid execution parameters");
        if (!inWindow(o.window)) throw Error("Outside allowed window");
        trees.lease(p.worktreePath).verifiedHead = "";
        const controller = new AbortController();
        active = { id: p.dispatchId, controller };
        setImmediate(() => {
          beat();
          void execute(p, controller);
        });
        return { accepted: true, sessionId: randomUUID() } as const;
      }
    }
  }
  let chain = Promise.resolve();
  function connect() {
    const ws = (socket = new WebSocket(url, { handshakeTimeout: 10000 }));
    const deadline = setTimeout(() => ws.terminate(), 20000);
    ws.on("message", (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (frame?.type === "event" && frame.event === "node.bridge.ready" && !registered) {
        send({
          type: "node.register",
          nodeId: o.nodeId,
          tenantId: o.tenantId,
          token: o.token,
          hostname: hostname(),
          hostType: "aifc-node",
          repoRoots: trees.roots,
          capabilities: caps,
          ...status(),
        });
      } else if (frame?.type === "node.register_ok" && frame.nodeId === o.nodeId && !registered) {
        clearTimeout(deadline);
        registered = true;
        delay = 1000;
        pending.splice(0).forEach(send);
        beat();
        heartbeat = setInterval(
          beat,
          frame.heartbeatIntervalMs > 0 ? frame.heartbeatIntervalMs : NODE_HEARTBEAT_INTERVAL_MS,
        );
      } else if (frame?.type === "node.register_error") {
        console.error("Registration rejected", frame.code);
        if (frame.code === "UNAUTHORIZED") {
          stop();
          process.exitCode = 1;
        } else ws.close();
      } else if (registered && frame?.type === "req" && !isNodeRpcRequestFrame(frame)) {
        send({
          type: "res",
          id: frame.id,
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Invalid RPC method or parameters" },
        });
      } else if (registered && isNodeRpcRequestFrame(frame)) {
        const request = frame;
        chain = chain.then(async () => {
          if (socket !== ws || !registered) return;
          try {
            const result = await rpc(request);
            if (socket === ws) send({ type: "res", id: request.id, ok: true, result });
          } catch (e) {
            if (socket === ws)
              send({
                type: "res",
                id: request.id,
                ok: false,
                error: { code: "RPC_ERROR", message: (e as Error).message },
              });
          }
        });
      }
    });
    ws.on("error", (e) => console.error("Bridge connection:", e.message));
    ws.on("close", () => {
      registered = false;
      clearInterval(heartbeat);
      clearTimeout(deadline);
      if (!stopped) {
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      }
    });
  }
  function stop() {
    stopped = true;
    clearTimeout(retry);
    active?.controller.abort("cancelled");
    socket.terminate();
  }
  connect();
  return stop;
}
