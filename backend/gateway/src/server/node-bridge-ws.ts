import type {
  NodeGrant,
  ProjectSpaceStore,
} from "../db/project-space-store.js";
import { randomUUID } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";

import {
  isNodeAvailability,
  isNodeEventFrame,
  isNodeHeartbeatFrame,
  isNodeIdleTelemetry,
  isNodeRegisterFrame,
  isNodeRpcResponseFrame,
  NODE_BRIDGE_WS_PATH,
  NODE_HEARTBEAT_INTERVAL_MS,
  NODE_HEARTBEAT_SWEEP_INTERVAL_MS,
  NODE_HEARTBEAT_TIMEOUT_MS,
  normalizeNodeHostType,
  type NodeActiveStatus,
  type NodeAvailability,
  type NodeBridgeReadyFrame,
  type NodeCapabilities,
  type NodeEventFrame,
  type NodeHeartbeatFrame,
  type NodeHostType,
  type NodeIdleTelemetry,
  type NodePreemptedEventData,
  type NodeRegisterErrorFrame,
  type NodeRegisterFrame,
  type NodeRegisterOkFrame,
  type NodeRpcMethod,
  type NodeRpcParamsMap,
  type NodeRpcRequestFrame,
  type NodeRpcResultMap,
  type NodeStatus,
  type NodeSummary,
} from "@aifc/protocol";
import { WebSocketServer, type WebSocket } from "ws";

import type { IMetricsStore } from "../db/metrics-store.js";
import type { IOrchestrationStore } from "../db/orchestration-store.js";
import type { DeviceManager } from "../devices/device-manager.js";
import { realtimeEvents } from "../services/realtime-events.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";
import { isSameTenant, verifyNodeToken } from "./auth-middleware.js";

// ============================================================================
// Shared HTTP Server WebSocket Upgrade Multiplexer
// ============================================================================

const serverUpgradeRoutes = new WeakMap<
  http.Server,
  Map<string, WebSocketServer>
>();

/**
 * Multiplexes multiple `WebSocketServer({ noServer: true })` instances onto a single
 * `http.Server` by `URL.pathname`, preventing `ws` v8's default `abortHandshake(400)`
 * conflict when `/ws`, `/ws/node-bridge`, and `/ws/openclaw-inbound` share one server.
 */
export function registerWsUpgradeRoute(
  server: http.Server,
  routePath: string,
  wss: WebSocketServer,
): void {
  let routes = serverUpgradeRoutes.get(server);
  if (!routes) {
    routes = new Map<string, WebSocketServer>();
    serverUpgradeRoutes.set(server, routes);

    server.on(
      "upgrade",
      (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        const { pathname } = new URL(req.url ?? "/", "http://localhost");
        const target = routes!.get(pathname);
        if (!target) {
          socket.write(
            "HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n",
          );
          socket.destroy();
          return;
        }
        target.handleUpgrade(req, socket, head, (ws) => {
          target.emit("connection", ws, req);
        });
      },
    );
  }
  routes.set(routePath, wss);
}

// ============================================================================
// Multi-Connection Node Bridge Registry
// ============================================================================

export interface ManagedNodeConnection {
  grant?: NodeGrant;
  nodeId: string;
  tenantId: string;
  hostType: NodeHostType;
  hostname: string;
  repoRoots: string[];
  capabilities: NodeCapabilities;
  status: NodeActiveStatus;
  reportedAvailability?: NodeAvailability;
  telemetry?: NodeIdleTelemetry;
  activeSlots: number;
  maxSlots: number;
  allocatedDispatches: Set<string>;
  registeredAt: number;
  lastHeartbeatAt: number;
  socket: WebSocket;
  /** True when mirrored from legacy `/ws/openclaw-inbound` (frames handled by InboundOpenClawRegistry). */
  legacyInbound?: boolean;
}

type PendingNodeRpc = {
  nodeId: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type NodeOfflineReason = "disconnected" | "heartbeat_timeout";

export interface NodeBridgeRegistryOptions {
  projectSpaceStore?: ProjectSpaceStore;
  validTokens?: Set<string>;
  jwtSecret?: string;
  store?: IOrchestrationStore;
  metricsStore?: IMetricsStore;
  devices?: DeviceManager;
  heartbeatTimeoutMs?: number;
  sweepIntervalMs?: number;
  /** Disable background interval timer if false (defaults to true). */
  autoStartSweep?: boolean;
}

function deriveAvailability(
  conn: ManagedNodeConnection,
  connected: boolean,
): NodeAvailability {
  if (!connected) {
    return "offline";
  }
  if (conn.status === "draining") {
    return "draining";
  }
  if (conn.activeSlots >= conn.maxSlots) {
    return "slot_full";
  }
  if (
    conn.reportedAvailability &&
    conn.reportedAvailability !== "offline" &&
    conn.reportedAvailability !== "slot_full"
  ) {
    return conn.reportedAvailability;
  }
  if (conn.telemetry) {
    if (!conn.telemetry.inAllowedWindow) {
      return "outside_window";
    }
    if (conn.telemetry.userActive) {
      return "user_active_busy";
    }
  }
  return "idle_ready";
}

export class NodeBridgeRegistry {
  private readonly connections = new Map<string, ManagedNodeConnection>();
  private readonly knownOfflineNodes = new Map<string, NodeSummary>();
  private readonly pendingRpcs = new Map<string, PendingNodeRpc>();
  private readonly eventListeners = new Set<
    (nodeId: string, frame: NodeEventFrame) => void | Promise<void>
  >();
  private readonly preemptedListeners = new Set<
    (nodeId: string, data: NodePreemptedEventData) => void | Promise<void>
  >();
  private readonly availabilityListeners = new Set<
    (node: NodeSummary) => void | Promise<void>
  >();
  private readonly offlineListeners = new Set<
    (nodeId: string, reason: NodeOfflineReason) => void | Promise<void>
  >();

  projectSpaceStore?: ProjectSpaceStore;
  private readonly revoked = new Set<string>();

  getGrant(nodeId: string) {
    return this.connections.get(nodeId)?.grant;
  }

  revokeNodeConnection(nodeId: string) {
    this.revoked.add(nodeId);
    const conn = this.connections.get(nodeId);
    if (conn) {
      conn.socket.close(4001, "Credential revoked");
      this.evictConnection(nodeId, conn.socket, "disconnected", true);
    }
  }

  private readonly validTokens: Set<string>;
  private readonly jwtSecret?: string;
  private readonly store?: IOrchestrationStore;
  private metricsStore?: IMetricsStore;
  private readonly devices?: DeviceManager;
  private readonly heartbeatTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options?: NodeBridgeRegistryOptions) {
    this.projectSpaceStore = options?.projectSpaceStore;
    this.validTokens = options?.validTokens ?? new Set<string>();
    this.jwtSecret = options?.jwtSecret;
    this.store = options?.store;
    this.metricsStore = options?.metricsStore;
    this.devices = options?.devices;
    this.heartbeatTimeoutMs =
      options?.heartbeatTimeoutMs ?? NODE_HEARTBEAT_TIMEOUT_MS;
    this.sweepIntervalMs =
      options?.sweepIntervalMs ?? NODE_HEARTBEAT_SWEEP_INTERVAL_MS;

    if (options?.autoStartSweep !== false) {
      this.startSweepTimer();
    }
  }

  get size(): number {
    return this.listOnlineNodes().length;
  }

  attachMetricsStore(metricsStore: IMetricsStore): void {
    this.metricsStore = metricsStore;
  }

  startSweepTimer(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweepStaleNodes();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  stopSweepTimer(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  isConnected(nodeId: string): boolean {
    const conn = this.connections.get(nodeId);
    return Boolean(conn && conn.socket.readyState === 1);
  }

  getNode(nodeId: string): NodeSummary | undefined {
    const conn = this.connections.get(nodeId);
    if (conn && conn.socket.readyState === 1) {
      return this.toNodeSummary(conn, true);
    }
    return this.knownOfflineNodes.get(nodeId);
  }

  /**
   * Reserves an execution slot synchronously when the gateway dispatches a worker
   * so rapid consecutive scheduler picks never over-commit a node before its next heartbeat.
   */
  acquireSlot(nodeId: string, dispatchId: string): void {
    const conn = this.connections.get(nodeId);
    if (!conn) return;
    if (!conn.allocatedDispatches.has(dispatchId)) {
      conn.allocatedDispatches.add(dispatchId);
      conn.activeSlots = Math.min(
        conn.maxSlots,
        Math.max(conn.activeSlots + 1, conn.allocatedDispatches.size),
      );
      if (conn.status === "idle" && conn.activeSlots > 0) {
        conn.status = "busy";
      }
      const summary = this.toNodeSummary(conn, true);
      void this.persistNode(summary);
      this.recordTelemetry(summary);
      realtimeEvents.broadcastTo("node.updated", { node: summary }, conn.tenantId);
    }
  }

  /**
   * Releases a previously reserved execution slot upon settlement, failure, or preemption.
   */
  releaseSlot(nodeId: string, dispatchId: string): void {
    const conn = this.connections.get(nodeId);
    if (!conn) return;
    if (conn.allocatedDispatches.delete(dispatchId)) {
      conn.activeSlots = Math.max(0, conn.activeSlots - 1);
      if (conn.status === "busy" && conn.activeSlots === 0) {
        conn.status = "idle";
      }
      const summary = this.toNodeSummary(conn, true);
      void this.persistNode(summary);
      this.recordTelemetry(summary);
      realtimeEvents.broadcastTo("node.updated", { node: summary }, conn.tenantId);
    }
  }

  listOnlineNodes(filter?: {
    tenantId?: string;
    status?: NodeActiveStatus;
    availability?: NodeAvailability;
  }): NodeSummary[] {
    const list: NodeSummary[] = [];
    for (const [nodeId, conn] of this.connections.entries()) {
      if (conn.socket.readyState !== 1) {
        if (conn.socket.readyState > 1) {
          this.connections.delete(nodeId);
        }
        continue;
      }
      const summary = this.toNodeSummary(conn, true);
      if (
        filter?.tenantId &&
        !isSameTenant(summary.tenantId, filter.tenantId)
      ) {
        continue;
      }
      if (filter?.status && summary.status !== filter.status) {
        continue;
      }
      if (filter?.availability && summary.availability !== filter.availability) {
        continue;
      }
      list.push(summary);
    }
    return list;
  }

  /**
   * Merges live connected nodes in memory with persisted `execution_nodes` records from DB.
   * Any DB node not currently connected in memory is presented with `status: "offline"`,
   * `availability: "offline"`, and `connected: false`.
   */
  async listMergedNodes(filter?: {
    tenantId?: string;
    status?: NodeStatus;
    availability?: NodeAvailability;
  }): Promise<NodeSummary[]> {
    const byKey = new Map<string, NodeSummary>();

    if (this.store) {
      const persisted = await this.store.listNodes();
      for (const n of persisted) {
        byKey.set(n.nodeId, {
          ...n,
          hostType: normalizeNodeHostType(n.hostType),
          status: "offline",
          availability: "offline",
          activeSlots: 0,
          connected: false,
        });
      }
    }

    for (const [nodeId, offlineSummary] of this.knownOfflineNodes.entries()) {
      if (!byKey.has(nodeId)) {
        byKey.set(nodeId, {
          ...offlineSummary,
          hostType: normalizeNodeHostType(offlineSummary.hostType),
          status: "offline",
          availability: "offline",
          activeSlots: 0,
          connected: false,
        });
      }
    }

    for (const live of this.listOnlineNodes()) {
      byKey.set(live.nodeId, live);
    }

    const credentials = await this.projectSpaceStore?.credentials(
      filter?.tenantId,
    );
    for (const credential of credentials ?? []) {
      const node = byKey.get(credential.nodeId);
      if (node) node.credentialRevoked = credential.revoked;
    }
    for (const node of byKey.values()) {
      node.os = node.capabilities.os;
      node.arch = node.capabilities.arch;
    }
    return [...byKey.values()]
      .filter((node) => {
        if (
          filter?.tenantId &&
          !isSameTenant(node.tenantId, filter.tenantId)
        ) {
          return false;
        }
        if (filter?.status && node.status !== filter.status) {
          return false;
        }
        if (
          filter?.availability &&
          node.availability !== filter.availability
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.connected) !== Boolean(b.connected)) {
          return a.connected ? -1 : 1;
        }
        return b.lastHeartbeatAt - a.lastHeartbeatAt;
      });
  }

  async registerNode(
    socket: WebSocket,
    frame: NodeRegisterFrame,
  ): Promise<
    | { ok: true; summary: NodeSummary; ack: NodeRegisterOkFrame }
    | { ok: false; errorFrame: NodeRegisterErrorFrame }
  > {
    const id = frame.nodeId.trim();
    const grant = await this.projectSpaceStore?.verifyNodeToken(
      id,
      frame.token,
      frame.tenantId?.trim(),
    );
    const tokenRes =
      grant === null || this.revoked.has(id) || socket.readyState !== 1
        ? { ok: false as const, error: "Invalid node credential" }
        : grant
          ? { ok: true as const, tenantId: grant.tenantId }
          : verifyNodeToken(frame.token, this.validTokens, this.jwtSecret);
    if (
      !tokenRes.ok ||
      (tokenRes.tenantId &&
        frame.tenantId &&
        tokenRes.tenantId !== frame.tenantId.trim())
    ) {
      return {
        ok: false,
        errorFrame: {
          type: "node.register_error",
          code: "UNAUTHORIZED",
          error: tokenRes.ok ? "Invalid tenant" : tokenRes.error,
        },
      };
    }

    const nodeId = frame.nodeId.trim();
    const tenantId =
      (frame.tenantId && frame.tenantId.trim()) ||
      tokenRes.tenantId ||
      DEFAULT_TENANT_ID;
    const now = Date.now();
    const hostType = normalizeNodeHostType(frame.hostType);

    // Only replace if the exact same nodeId re-registers; never touch other nodeIds
    const existing = this.connections.get(nodeId);
    if (existing && existing.socket !== socket) {
      this.evictConnection(nodeId, existing.socket, "disconnected", false);
    }

    const maxSlots = Math.max(1, frame.capabilities.maxConcurrentSlots || 1);
    const conn: ManagedNodeConnection = {
      nodeId,
      tenantId,
      hostType,
      hostname: frame.hostname || "unknown-host",
      repoRoots: [...frame.repoRoots],
      grant: grant ?? undefined,
      capabilities: {
        ...frame.capabilities,
        maxConcurrentSlots: maxSlots,
      },
      status: "idle",
      ...(isNodeAvailability(frame.availability)
        ? { reportedAvailability: frame.availability }
        : {}),
      ...(isNodeIdleTelemetry(frame.telemetry)
        ? { telemetry: { ...frame.telemetry } }
        : {}),
      activeSlots: 0,
      maxSlots,
      allocatedDispatches: new Set<string>(),
      registeredAt: now,
      lastHeartbeatAt: now,
      socket,
    };

    this.connections.set(nodeId, conn);
    this.knownOfflineNodes.delete(nodeId);

    this.bindSocketListeners(nodeId, socket);

    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    this.recordTelemetry(summary, now);
    this.recordNodeAudit({
      tenantId,
      nodeId,
      action: "node.registered",
      severity: "info",
      summary: `Execution node ${nodeId} (${hostType}@${conn.hostname}) registered with ${maxSlots} slot(s)`,
      metadata: {
        hostType,
        hostname: conn.hostname,
        availability: summary.availability,
        maxSlots,
      },
      createdAt: now,
    });
    this.syncDeviceStatus(conn, "online");
    realtimeEvents.broadcastTo("node.updated", { node: summary }, tenantId);

    if (summary.availability === "idle_ready" && summary.activeSlots < summary.maxSlots) {
      this.notifyAvailabilityListeners(summary);
    }

    return {
      ok: true,
      summary,
      ack: {
        type: "node.register_ok",
        nodeId,
        tenantId,
        registeredAt: now,
        heartbeatIntervalMs: NODE_HEARTBEAT_INTERVAL_MS,
      },
    };
  }

  /**
   * Mirrors a legacy `/ws/openclaw-inbound` registration into the unified multi-node pool
   * as `hostType: "openclaw"` without attaching conflicting message parsers.
   */
  registerLegacyOpenClawNode(params: {
    nodeId: string;
    socket: WebSocket;
    tenantId?: string;
    hostname?: string;
  }): NodeSummary {
    const now = Date.now();
    const tenantId = params.tenantId || DEFAULT_TENANT_ID;
    const existing = this.connections.get(params.nodeId);
    if (existing && existing.socket !== params.socket) {
      this.connections.delete(params.nodeId);
    }

    const conn: ManagedNodeConnection = {
      nodeId: params.nodeId,
      tenantId,
      hostType: "openclaw",
      hostname: params.hostname || params.nodeId,
      repoRoots: [],
      capabilities: {
        dialects: ["openclaw"],
        supportsWorktree: false,
        sandboxBackends: ["process-guarded"],
        maxConcurrentSlots: 1,
      },
      status: "idle",
      reportedAvailability: "idle_ready",
      activeSlots: 0,
      maxSlots: 1,
      allocatedDispatches: new Set<string>(),
      registeredAt: now,
      lastHeartbeatAt: now,
      socket: params.socket,
      legacyInbound: true,
    };

    this.connections.set(params.nodeId, conn);
    this.knownOfflineNodes.delete(params.nodeId);

    params.socket.on("pong", () => this.touchHeartbeat(params.nodeId));
    params.socket.on("message", () => this.touchHeartbeat(params.nodeId));
    params.socket.on("close", () =>
      this.unregisterLegacyOpenClawNode(params.nodeId, params.socket),
    );
    params.socket.on("error", () =>
      this.unregisterLegacyOpenClawNode(params.nodeId, params.socket),
    );

    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    this.recordTelemetry(summary, now);
    this.recordNodeAudit({
      tenantId,
      nodeId: params.nodeId,
      action: "node.registered",
      severity: "info",
      summary: `OpenClaw inbound node ${params.nodeId} connected`,
      metadata: { hostType: "openclaw" },
      createdAt: now,
    });
    realtimeEvents.broadcastTo("node.updated", { node: summary }, tenantId);
    return summary;
  }

  unregisterLegacyOpenClawNode(nodeId: string, socket?: WebSocket): void {
    const current = this.connections.get(nodeId);
    if (!current) return;
    if (socket && current.socket !== socket) return;
    this.evictConnection(nodeId, current.socket, "disconnected", true);
  }

  touchHeartbeat(nodeId: string, now = Date.now()): boolean {
    const conn = this.connections.get(nodeId);
    if (!conn) return false;
    conn.lastHeartbeatAt = now;
    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    return true;
  }

  handleHeartbeatFrame(nodeId: string, frame: NodeHeartbeatFrame): void {
    const conn = this.connections.get(nodeId);
    if (!conn) return;
    conn.activeSlots = Math.max(0, frame.activeSlots);
    conn.maxSlots = Math.max(1, frame.maxSlots);
    conn.status = frame.status;
    if (frame.availability !== undefined && isNodeAvailability(frame.availability)) {
      conn.reportedAvailability = frame.availability;
    } else {
      conn.reportedAvailability = undefined;
    }
    if (frame.telemetry !== undefined && isNodeIdleTelemetry(frame.telemetry)) {
      conn.telemetry = { ...frame.telemetry };
    }
    conn.lastHeartbeatAt = Date.now();

    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    this.recordTelemetry(summary, conn.lastHeartbeatAt);
    realtimeEvents.broadcastTo(
      "node.updated",
      { node: summary },
      conn.tenantId,
    );

    if (summary.availability === "idle_ready" && summary.activeSlots < summary.maxSlots) {
      this.notifyAvailabilityListeners(summary);
    }
  }

  /**
   * Sweeps active node connections that have exceeded `heartbeatTimeoutMs` (default 60s)
   * without sending `node.heartbeat` or `ping`/`pong`. Marks them `offline` and triggers
   * `onNodeOffline` so active dispatches transition to `liveness = "unverifiable"`.
   */
  sweepStaleNodes(now = Date.now()): string[] {
    const timedOut: string[] = [];
    for (const [nodeId, conn] of [...this.connections.entries()]) {
      if (now - conn.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        timedOut.push(nodeId);
        this.evictConnection(nodeId, conn.socket, "heartbeat_timeout", true);
      }
    }
    return timedOut;
  }

  async request<M extends NodeRpcMethod>(
    nodeId: string,
    method: M,
    params: NodeRpcParamsMap[M],
    timeoutMs = 30_000,
  ): Promise<NodeRpcResultMap[M]> {
    const conn = this.connections.get(nodeId);
    if (!conn || conn.socket.readyState !== 1) {
      throw new Error(
        `NODE_OFFLINE: Execution node "${nodeId}" is not connected.`,
      );
    }

    const id = randomUUID();
    const reqFrame: NodeRpcRequestFrame<M> = {
      type: "req",
      id,
      method,
      params,
    };

    return new Promise<NodeRpcResultMap[M]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(
          new Error(
            `NODE_RPC_TIMEOUT: Request "${method}" to node "${nodeId}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        nodeId,
        method,
        resolve: (val) => resolve(val as NodeRpcResultMap[M]),
        reject,
        timer,
      });

      conn.socket.send(JSON.stringify(reqFrame));
    });
  }

  onNodeEvent(
    listener: (nodeId: string, frame: NodeEventFrame) => void | Promise<void>,
  ): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onNodePreempted(
    listener: (
      nodeId: string,
      data: NodePreemptedEventData,
    ) => void | Promise<void>,
  ): () => void {
    this.preemptedListeners.add(listener);
    return () => this.preemptedListeners.delete(listener);
  }

  onNodeAvailabilityChanged(
    listener: (node: NodeSummary) => void | Promise<void>,
  ): () => void {
    this.availabilityListeners.add(listener);
    return () => this.availabilityListeners.delete(listener);
  }

  onNodeOffline(
    listener: (
      nodeId: string,
      reason: NodeOfflineReason,
    ) => void | Promise<void>,
  ): () => void {
    this.offlineListeners.add(listener);
    return () => this.offlineListeners.delete(listener);
  }

  closeAll(): void {
    this.stopSweepTimer();
    for (const [nodeId, conn] of [...this.connections.entries()]) {
      this.evictConnection(nodeId, conn.socket, "disconnected", false);
    }
  }

  private notifyAvailabilityListeners(summary: NodeSummary): void {
    for (const listener of this.availabilityListeners) {
      void Promise.resolve(listener(summary)).catch((err) => {
        console.error(
          `[gateway:node-bridge] Error in availability listener for ${summary.nodeId}:`,
          err,
        );
      });
    }
  }

  private bindSocketListeners(nodeId: string, socket: WebSocket): void {
    socket.on("ping", () => {
      const current = this.connections.get(nodeId);
      if (current && current.socket === socket) {
        current.lastHeartbeatAt = Date.now();
      }
    });

    socket.on("pong", () => {
      const current = this.connections.get(nodeId);
      if (current && current.socket === socket) {
        current.lastHeartbeatAt = Date.now();
      }
    });

    socket.on("message", (raw) => {
      const current = this.connections.get(nodeId);
      if (!current || current.socket !== socket) return;
      this.handleNodeMessage(nodeId, raw);
    });

    socket.on("close", () => {
      const current = this.connections.get(nodeId);
      if (!current || current.socket !== socket) return;
      this.evictConnection(nodeId, socket, "disconnected", true);
    });

    socket.on("error", () => {
      const current = this.connections.get(nodeId);
      if (!current || current.socket !== socket) return;
      this.evictConnection(nodeId, socket, "disconnected", true);
    });
  }

  private handleNodeMessage(
    nodeId: string,
    raw: Buffer | ArrayBuffer | Buffer[],
  ): void {
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (isNodeHeartbeatFrame(parsed)) {
      this.handleHeartbeatFrame(nodeId, parsed);
      return;
    }

    if (isNodeRpcResponseFrame(parsed)) {
      const pending = this.pendingRpcs.get(parsed.id);
      if (!pending) return;
      this.pendingRpcs.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.ok) {
        pending.resolve(parsed.result);
      } else {
        pending.reject(
          new Error(`[${parsed.error.code}] ${parsed.error.message}`),
        );
      }
      return;
    }

    // Fallback compatibility for legacy `{ type: "res", id, ok, payload }` frames
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).type === "res" &&
      typeof (parsed as Record<string, unknown>).id === "string"
    ) {
      const rawRes = parsed as {
        id: string;
        ok?: boolean;
        result?: unknown;
        payload?: unknown;
        error?: { code?: string; message?: string } | string;
      };
      const pending = this.pendingRpcs.get(rawRes.id);
      if (!pending) return;
      this.pendingRpcs.delete(rawRes.id);
      clearTimeout(pending.timer);
      if (rawRes.ok) {
        pending.resolve(
          rawRes.result !== undefined ? rawRes.result : rawRes.payload,
        );
      } else {
        const msg =
          typeof rawRes.error === "string"
            ? rawRes.error
            : rawRes.error?.message ?? "Node RPC failed";
        pending.reject(new Error(msg));
      }
      return;
    }

    if (isNodeEventFrame(parsed)) {
      const conn = this.connections.get(nodeId);
      if (conn) {
        conn.lastHeartbeatAt = Date.now();
        if (parsed.event === "node.preempted") {
          this.applyNodePreemptedState(conn, parsed.data);
        }
      }

      if (parsed.event === "node.preempted") {
        const preemptData: NodePreemptedEventData = {
          ...parsed.data,
          nodeId: parsed.data.nodeId || nodeId,
        };
        for (const listener of this.preemptedListeners) {
          void Promise.resolve(listener(nodeId, preemptData)).catch((err) => {
            console.error(
              `[gateway:node-bridge] Error handling node.preempted from ${nodeId}:`,
              err,
            );
          });
        }
      }

      for (const listener of this.eventListeners) {
        void Promise.resolve(listener(nodeId, parsed)).catch((err) => {
          console.error(
            `[gateway:node-bridge] Error handling event ${parsed.event} from ${nodeId}:`,
            err,
          );
        });
      }
    }
  }

  private applyNodePreemptedState(
    conn: ManagedNodeConnection,
    data: NodePreemptedEventData,
  ): void {
    conn.allocatedDispatches.delete(data.dispatchId);
    conn.activeSlots = Math.max(0, conn.activeSlots - 1);
    if (conn.activeSlots === 0 && conn.status === "busy") {
      conn.status = "idle";
    }

    if (data.reason === "outside_allowed_window") {
      conn.reportedAvailability = "outside_window";
    } else if (data.reason === "node_draining") {
      conn.status = "draining";
      conn.reportedAvailability = "draining";
    } else {
      conn.reportedAvailability = "user_active_busy";
    }

    const prevTelemetry = conn.telemetry;
    conn.telemetry = {
      hidIdleSec:
        typeof data.hidIdleSec === "number"
          ? data.hidIdleSec
          : (prevTelemetry?.hidIdleSec ?? 0),
      cpuLoad1m: prevTelemetry?.cpuLoad1m ?? 0,
      memoryFreePct: prevTelemetry?.memoryFreePct ?? 50,
      userActive:
        data.reason === "user_activity_detected"
          ? true
          : (prevTelemetry?.userActive ?? true),
      inAllowedWindow:
        data.reason === "outside_allowed_window"
          ? false
          : (prevTelemetry?.inAllowedWindow ?? true),
      preemptCount: (prevTelemetry?.preemptCount ?? 0) + 1,
    };

    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    this.recordTelemetry(summary);
    realtimeEvents.broadcastTo("node.updated", { node: summary }, conn.tenantId);
  }

  private evictConnection(
    nodeId: string,
    socket: WebSocket,
    reason: NodeOfflineReason,
    notifyOffline: boolean,
  ): void {
    const current = this.connections.get(nodeId);
    if (current && current.socket === socket) {
      this.connections.delete(nodeId);
    }

    if (!current?.legacyInbound) {
      socket.removeAllListeners();
      try {
        if (socket.readyState === 0 || socket.readyState === 1) {
          socket.terminate();
        }
      } catch {
        // ignore
      }
    }

    for (const [reqId, pending] of this.pendingRpcs.entries()) {
      if (pending.nodeId === nodeId) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(
            `Node "${nodeId}" disconnected (${reason}) while awaiting "${pending.method}"`,
          ),
        );
        this.pendingRpcs.delete(reqId);
      }
    }

    if (current) {
      const now = Date.now();
      const offlineSummary: NodeSummary = {
        ...this.toNodeSummary(current, false),
        status: "offline",
        availability: "offline",
        activeSlots: 0,
        updatedAt: now,
      };
      this.knownOfflineNodes.set(nodeId, offlineSummary);
      void this.markNodeOfflineInStore(nodeId, now, current.tenantId);
      this.recordTelemetry(offlineSummary, now);
      this.recordNodeAudit({
        tenantId: current.tenantId,
        nodeId,
        action: "node.offline",
        severity: reason === "heartbeat_timeout" ? "warn" : "info",
        summary: `Execution node ${nodeId} went offline (${reason})`,
        metadata: { reason },
        createdAt: now,
      });
      this.syncDeviceStatus(current, "offline");
      realtimeEvents.broadcastTo(
        "node.updated",
        { node: offlineSummary },
        current.tenantId,
      );
    }

    if (notifyOffline) {
      for (const listener of this.offlineListeners) {
        void Promise.resolve(listener(nodeId, reason)).catch((err) => {
          console.error(
            `[gateway:node-bridge] Error in offline listener for ${nodeId}:`,
            err,
          );
        });
      }
    }
  }

  private toNodeSummary(
    conn: ManagedNodeConnection,
    connected: boolean,
  ): NodeSummary {
    return {
      nodeId: conn.nodeId,
      tenantId: conn.tenantId,
      hostType: normalizeNodeHostType(conn.hostType),
      hostname: conn.hostname,
      status: connected ? conn.status : "offline",
      availability: deriveAvailability(conn, connected),
      ...(conn.telemetry ? { telemetry: { ...conn.telemetry } } : {}),
      activeSlots: connected ? conn.activeSlots : 0,
      maxSlots: conn.maxSlots,
      capabilities: conn.capabilities,
      os: conn.capabilities.os,
      arch: conn.capabilities.arch,
      credentialRevoked: this.revoked.has(conn.nodeId),
      repoRoots: conn.repoRoots,
      lastHeartbeatAt: conn.lastHeartbeatAt,
      connected,
      updatedAt: Date.now(),
    };
  }

  private async persistNode(summary: NodeSummary): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.upsertNode(summary);
    } catch (err) {
      console.error("[gateway:node-bridge] Failed to persist node:", err);
    }
  }

  private recordTelemetry(summary: NodeSummary, sampledAt = Date.now()): void {
    if (!this.metricsStore) return;
    void this.metricsStore
      .recordTelemetrySample({
        tenantId: summary.tenantId,
        nodeId: summary.nodeId,
        status: summary.status,
        availability: summary.availability,
        activeSlots: summary.activeSlots,
        maxSlots: summary.maxSlots,
        telemetry: summary.telemetry,
        sampledAt,
      })
      .catch((err) => {
        console.error(
          "[gateway:node-bridge] Failed to record telemetry sample:",
          err,
        );
      });
  }

  private recordNodeAudit(params: {
    tenantId: string;
    nodeId: string;
    action: string;
    severity: "info" | "warn" | "error";
    summary: string;
    metadata?: Record<string, unknown>;
    createdAt?: number;
  }): void {
    if (!this.metricsStore) return;
    void this.metricsStore
      .recordAuditEvent({
        tenantId: params.tenantId,
        category: "node",
        action: params.action,
        severity: params.severity,
        actorId: params.nodeId,
        nodeId: params.nodeId,
        summary: params.summary,
        metadata: params.metadata,
        createdAt: params.createdAt,
      })
      .catch((err) => {
        console.error(
          "[gateway:node-bridge] Failed to record node audit event:",
          err,
        );
      });
  }

  private async markNodeOfflineInStore(
    nodeId: string,
    updatedAt: number,
    tenantId: string,
  ): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.markNodeOffline(nodeId, updatedAt, tenantId);
    } catch (err) {
      console.error("[gateway:node-bridge] Failed to mark node offline:", err);
    }
  }

  private syncDeviceStatus(
    conn: ManagedNodeConnection,
    status: "online" | "offline",
  ): void {
    if (!this.devices || conn.legacyInbound) return;
    const existing = this.devices.get(conn.nodeId);
    this.devices.upsert({
      id: conn.nodeId,
      kind: conn.hostType === "openclaw" ? "openclaw" : "sdk",
      status,
      lastSeenAt: Date.now(),
      name: existing?.name ?? `${conn.hostType}:${conn.hostname}`,
    });
  }
}

export function attachNodeBridgeWs(params: {
  server: http.Server;
  path?: string;
  registry: NodeBridgeRegistry;
}) {
  const wsPath = params.path ?? NODE_BRIDGE_WS_PATH;
  const wss = new WebSocketServer({ noServer: true });
  registerWsUpgradeRoute(params.server, wsPath, wss);

  wss.on("connection", (socket) => {
    let registered = false;

    const readyFrame: NodeBridgeReadyFrame = {
      type: "event",
      event: "node.bridge.ready",
      data: {
        message: "Send node.register frame with valid token to complete handshake.",
        heartbeatIntervalMs: NODE_HEARTBEAT_INTERVAL_MS,
        heartbeatTimeoutMs: NODE_HEARTBEAT_TIMEOUT_MS,
      },
    };
    socket.send(JSON.stringify(readyFrame));

    const onHandshakeMessage = async (raw: Buffer | ArrayBuffer | Buffer[]) => {
      if (registered) return;
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        const errFrame: NodeRegisterErrorFrame = {
          type: "node.register_error",
          code: "INVALID_JSON",
          error: "Invalid JSON payload",
        };
        socket.send(JSON.stringify(errFrame));
        return;
      }

      // Normalize legacy pre-P1 hostType identifiers transparently before frame validation
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).type === "node.register" &&
        typeof (parsed as Record<string, unknown>).hostType === "string"
      ) {
        (parsed as Record<string, unknown>).hostType = normalizeNodeHostType(
          (parsed as Record<string, unknown>).hostType,
        );
      }

      if (!isNodeRegisterFrame(parsed)) {
        const errFrame: NodeRegisterErrorFrame = {
          type: "node.register_error",
          code: "INVALID_FRAME",
          error: "Expected valid node.register frame",
        };
        socket.send(JSON.stringify(errFrame));
        socket.close(4000, errFrame.error);
        return;
      }

      socket.removeListener("message", onHandshakeMessage);
      const res = await params.registry
        .registerNode(socket, parsed)
        .catch(() => undefined);
      if (!res) {
        socket.close(1011, "Registration unavailable");
        return;
      }
      if (res.ok) {
        registered = true;
        socket.send(JSON.stringify(res.ack));
      } else {
        socket.send(JSON.stringify(res.errorFrame));
        socket.close(4001, res.errorFrame.error);
      }
    };

    socket.on("message", onHandshakeMessage);
  });

  return wss;
}
