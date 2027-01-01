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
  isProviderHealthSnapshot,
  MAX_NODE_SLOTS,
  NODE_BRIDGE_WS_PATH,
  NODE_HEARTBEAT_INTERVAL_MS,
  NODE_HEARTBEAT_SWEEP_INTERVAL_MS,
  NODE_HEARTBEAT_TIMEOUT_MS,
  normalizeNodeHostType,
  type NodeActiveStatus,
  type NodeAvailability,
  type NodeBridgeReadyFrame,
  type NodeCapabilities,
  type NodeEventAckFrame,
  type NodeEventFrame,
  type NodeHeartbeatFrame,
  type NodeHostType,
  type NodeIdleTelemetry,
  type NodePreemptedEventData,
  type NodeRegisterActiveDispatch,
  type NodeRegisterErrorFrame,
  type NodeRegisterFrame,
  type NodeRegisterOkFrame,
  type NodeRpcMethod,
  type NodeRpcParamsMap,
  type NodeRpcRequestFrame,
  type NodeRpcResultMap,
  type NodeStatus,
  type NodeSummary,
  type ProviderHealthSnapshot,
} from "@aifc/protocol";
import { WebSocketServer, type WebSocket } from "ws";

import type { IMetricsStore } from "../db/metrics-store.js";
import type { IOrchestrationStore } from "../db/orchestration-store.js";
import type { DeviceManager } from "../devices/device-manager.js";
import { realtimeEvents } from "../services/realtime-events.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";
import { isSameTenant, verifyNodeToken } from "./auth-middleware.js";

export const DEFAULT_HARNESS_RECONNECT_GRACE_MS = 10_000 as const;
const MAX_TRACKED_PREEMPTED_IDS = 256;

function clampNodeSlots(raw: unknown): number {
  const num =
    typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 1;
  return Math.min(MAX_NODE_SLOTS, Math.max(1, num || 1));
}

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
  harnessVersion?: 1;
  status: NodeActiveStatus;
  reportedAvailability?: NodeAvailability;
  telemetry?: NodeIdleTelemetry;
  providerHealth?: ProviderHealthSnapshot[];
  activeSlots: number;
  maxSlots: number;
  allocatedDispatches: Set<string>;
  preemptedDispatches: Set<string>;
  registeredAt: number;
  lastHeartbeatAt: number;
  socket: WebSocket;
  reconciled: boolean;
  handshakeCompleted: boolean;
  handshakeReady: Promise<void>;
  resolveHandshakeReady: () => void;
  /** True when mirrored from legacy `/ws/openclaw-inbound` (frames handled by InboundOpenClawRegistry). */
  legacyInbound?: boolean;
}

type PendingNodeRpc = {
  nodeId: string;
  socket: WebSocket;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type NodeOfflineReason = "disconnected" | "heartbeat_timeout";

export interface NodeReconnectReconcileContext {
  nodeId: string;
  tenantId: string;
  harnessVersion?: 1;
  activeDispatches?: NodeRegisterActiveDispatch[];
  wasInGraceWindow: boolean;
  isCurrentConnection?: () => boolean;
  cancelStaleDispatch?: (dispatchId: string, reason: string) => void;
}

export interface RegisterNodeHandshakeHooks {
  sendAckOnSocket?: boolean;
  onBeforeSendAck?: () => void;
  onAfterSendAck?: () => void;
}

type PendingReconnectGrace = {
  nodeId: string;
  tenantId: string;
  reason: NodeOfflineReason;
  disconnectedAt: number;
  timer: NodeJS.Timeout;
};

export interface NodeBridgeRegistryOptions {
  projectSpaceStore?: ProjectSpaceStore;
  validTokens?: Set<string>;
  jwtSecret?: string;
  store?: IOrchestrationStore;
  metricsStore?: IMetricsStore;
  devices?: DeviceManager;
  heartbeatTimeoutMs?: number;
  sweepIntervalMs?: number;
  /** Short disconnect grace window for negotiated Harness v1 nodes (defaults to 10_000ms). */
  reconnectGraceMs?: number;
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
  private readonly reconnectGraceTimers = new Map<
    string,
    PendingReconnectGrace
  >();
  private readonly nodeEventQueues = new Map<string, Promise<void>>();
  private readonly nodeRegisterQueues = new Map<string, Promise<unknown>>();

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
  private readonly reconcileListeners = new Set<
    (ctx: NodeReconnectReconcileContext) => void | Promise<void>
  >();
  private readonly providerHealthListeners = new Set<
    (
      nodeId: string,
      tenantId: string,
      snapshots: ProviderHealthSnapshot[],
    ) => void | Promise<void>
  >();

  projectSpaceStore?: ProjectSpaceStore;
  private readonly revoked = new Set<string>();

  getGrant(nodeId: string) {
    return this.connections.get(nodeId)?.grant;
  }

  isHarnessNegotiated(nodeId: string): boolean {
    const conn = this.connections.get(nodeId);
    return Boolean(conn && conn.socket.readyState === 1 && conn.harnessVersion === 1);
  }

  revokeNodeConnection(nodeId: string) {
    this.revoked.add(nodeId);
    // Credential revocation must bypass any grace window and transition offline immediately
    this.flushGraceTimerImmediately(nodeId);
    const conn = this.connections.get(nodeId);
    if (conn) {
      try {
        conn.socket.close(4001, "Credential revoked");
      } catch {
        // ignore
      }
      this.evictConnection(nodeId, conn.socket, "disconnected", true, true);
    }
  }

  private readonly validTokens: Set<string>;
  private readonly jwtSecret?: string;
  private readonly store?: IOrchestrationStore;
  private metricsStore?: IMetricsStore;
  private readonly devices?: DeviceManager;
  private readonly heartbeatTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private reconnectGraceMs: number;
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
    this.reconnectGraceMs = Math.max(
      0,
      options?.reconnectGraceMs ?? DEFAULT_HARNESS_RECONNECT_GRACE_MS,
    );

    if (options?.autoStartSweep !== false) {
      this.startSweepTimer();
    }
  }

  setReconnectGraceMs(ms: number): void {
    this.reconnectGraceMs = Math.max(0, ms);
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
    return Boolean(
      conn &&
        conn.reconciled &&
        conn.socket.readyState === 1 &&
        !this.revoked.has(nodeId),
    );
  }

  isLegacyInbound(nodeId: string): boolean {
    return Boolean(this.connections.get(nodeId)?.legacyInbound);
  }

  getNode(nodeId: string): NodeSummary | undefined {
    const conn = this.connections.get(nodeId);
    if (conn && conn.reconciled && conn.socket.readyState === 1) {
      return this.toNodeSummary(conn, true);
    }
    return this.knownOfflineNodes.get(nodeId);
  }

  /**
   * Atomically reserves an execution slot for `dispatchId` on `nodeId`.
   * Returns `false` if the node is offline, draining, credential-revoked, or at full capacity.
   */
  tryAcquireSlot(nodeId: string, dispatchId: string): boolean {
    const conn = this.connections.get(nodeId);
    if (
      !conn ||
      !conn.reconciled ||
      conn.socket.readyState !== 1 ||
      conn.status === "draining" ||
      this.revoked.has(nodeId)
    ) {
      return false;
    }
    if (conn.allocatedDispatches.has(dispatchId)) {
      return true;
    }
    const effectiveOccupied = Math.max(
      conn.activeSlots,
      conn.allocatedDispatches.size,
    );
    if (effectiveOccupied >= conn.maxSlots) {
      return false;
    }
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
    return true;
  }

  /**
   * Reserves an execution slot synchronously when the gateway dispatches a worker
   * so rapid consecutive scheduler picks never over-commit a node before its next heartbeat.
   */
  acquireSlot(nodeId: string, dispatchId: string): void {
    this.tryAcquireSlot(nodeId, dispatchId);
  }

  /**
   * Restores verified live dispatch slot allocations on a reconnected node connection.
   */
  restoreAllocatedDispatches(
    nodeId: string,
    dispatchIds: readonly string[],
  ): void {
    const conn = this.connections.get(nodeId);
    if (!conn || conn.socket.readyState !== 1) return;
    for (const id of dispatchIds) {
      if (id) {
        conn.allocatedDispatches.add(id);
      }
    }
    conn.activeSlots = Math.min(
      conn.maxSlots,
      Math.max(conn.activeSlots, conn.allocatedDispatches.size),
    );
    if (conn.status === "idle" && conn.activeSlots > 0) {
      conn.status = "busy";
    } else if (conn.status === "busy" && conn.activeSlots === 0) {
      conn.status = "idle";
    }
    if (!conn.reconciled) {
      return;
    }
    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    this.recordTelemetry(summary);
    realtimeEvents.broadcastTo("node.updated", { node: summary }, conn.tenantId);
  }

  /**
   * Releases a previously reserved execution slot upon settlement, failure, or preemption.
   */
  releaseSlot(nodeId: string, dispatchId: string): void {
    const conn = this.connections.get(nodeId);
    if (!conn) return;
    if (conn.allocatedDispatches.delete(dispatchId)) {
      conn.activeSlots = Math.max(
        conn.allocatedDispatches.size,
        conn.activeSlots - 1,
      );
      if (conn.status === "busy" && conn.activeSlots === 0) {
        conn.status = "idle";
      }
      const summary = this.toNodeSummary(conn, true);
      void this.persistNode(summary);
      this.recordTelemetry(summary);
      realtimeEvents.broadcastTo("node.updated", { node: summary }, conn.tenantId);
    }
  }

  /**
   * Applies node preemption telemetry and releases the preempted dispatch slot at most once per dispatchId.
   */
  applyPreemption(nodeId: string, data: NodePreemptedEventData): boolean {
    const conn = this.connections.get(nodeId);
    if (!conn) return false;
    if (conn.preemptedDispatches.has(data.dispatchId)) {
      return false;
    }
    conn.preemptedDispatches.add(data.dispatchId);
    if (conn.preemptedDispatches.size > MAX_TRACKED_PREEMPTED_IDS) {
      const oldest = conn.preemptedDispatches.values().next().value;
      if (oldest !== undefined) {
        conn.preemptedDispatches.delete(oldest);
      }
    }

    if (conn.allocatedDispatches.delete(data.dispatchId)) {
      conn.activeSlots = Math.max(
        conn.allocatedDispatches.size,
        conn.activeSlots - 1,
      );
    }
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
    return true;
  }

  /**
   * Sends a `node.event_ack` frame to a negotiated Harness v1 node.
   * Never emits `node.event_ack` to legacy non-negotiated v1 clients.
   */
  sendEventAck(
    nodeId: string,
    ack: { eventId: string; accepted: boolean; duplicate?: boolean },
  ): boolean {
    if (!ack.eventId) return false;
    const conn = this.connections.get(nodeId);
    if (
      !conn ||
      conn.socket.readyState !== 1 ||
      conn.harnessVersion !== 1 ||
      this.revoked.has(nodeId)
    ) {
      return false;
    }
    const frame: NodeEventAckFrame = {
      type: "node.event_ack",
      eventId: ack.eventId,
      accepted: ack.accepted,
      ...(ack.duplicate !== undefined ? { duplicate: ack.duplicate } : {}),
    };
    conn.socket.send(JSON.stringify(frame));
    return true;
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
          conn.resolveHandshakeReady();
          this.connections.delete(nodeId);
        }
        continue;
      }
      if (!conn.reconciled) {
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
          maxSlots: clampNodeSlots(n.maxSlots),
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
          maxSlots: clampNodeSlots(offlineSummary.maxSlots),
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
    hooks?: RegisterNodeHandshakeHooks,
  ): Promise<
    | { ok: true; summary: NodeSummary; ack: NodeRegisterOkFrame }
    | { ok: false; errorFrame: NodeRegisterErrorFrame }
  > {
    const id = frame.nodeId.trim();
    const prev = this.nodeRegisterQueues.get(id) ?? Promise.resolve();
    const current = prev.then(
      () => this.registerNodeInternal(socket, frame, hooks),
      () => this.registerNodeInternal(socket, frame, hooks),
    );
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.nodeRegisterQueues.set(id, tail);
    try {
      return await current;
    } finally {
      if (this.nodeRegisterQueues.get(id) === tail) {
        this.nodeRegisterQueues.delete(id);
      }
    }
  }

  private async registerNodeInternal(
    socket: WebSocket,
    frame: NodeRegisterFrame,
    hooks?: RegisterNodeHandshakeHooks,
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

    const nodeId = id;
    const tenantId =
      (frame.tenantId && frame.tenantId.trim()) ||
      tokenRes.tenantId ||
      DEFAULT_TENANT_ID;
    const now = Date.now();
    const hostType = normalizeNodeHostType(frame.hostType);
    const harnessVersion: 1 | undefined =
      frame.capabilities.harnessVersion === 1 ? 1 : undefined;

    let wasInGraceWindow = false;
    const graceEntry = this.reconnectGraceTimers.get(nodeId);
    if (graceEntry) {
      if (isSameTenant(graceEntry.tenantId, tenantId)) {
        clearTimeout(graceEntry.timer);
        this.reconnectGraceTimers.delete(nodeId);
        wasInGraceWindow = true;
      } else {
        // Different tenant attempting to claim nodeId: flush old tenant's offline transition first
        this.flushGraceTimerImmediately(nodeId);
      }
    }

    // Replace existing live socket for the same nodeId without touching other nodeIds
    const existing = this.connections.get(nodeId);
    let replacedLiveSameTenant = false;
    if (existing && existing.socket !== socket) {
      if (isSameTenant(existing.tenantId, tenantId)) {
        replacedLiveSameTenant = true;
        existing.resolveHandshakeReady();
        this.detachSocketAndRejectRpcs(
          nodeId,
          existing.socket,
          "disconnected",
          Boolean(existing.legacyInbound),
        );
        this.connections.delete(nodeId);
      } else {
        this.evictConnection(
          nodeId,
          existing.socket,
          "disconnected",
          true,
          true,
        );
      }
    }

    const maxSlots = clampNodeSlots(frame.capabilities.maxConcurrentSlots);
    let resolveHandshakeReady!: () => void;
    const handshakeReady = new Promise<void>((resolve) => {
      resolveHandshakeReady = resolve;
    });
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
        ...(harnessVersion === 1 ? { harnessVersion: 1 } : {}),
      },
      ...(harnessVersion === 1 ? { harnessVersion: 1 } : {}),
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
      preemptedDispatches: new Set<string>(),
      registeredAt: now,
      lastHeartbeatAt: now,
      socket,
      reconciled: false,
      handshakeCompleted: false,
      handshakeReady,
      resolveHandshakeReady,
    };

    this.connections.set(nodeId, conn);
    this.knownOfflineNodes.delete(nodeId);

    this.bindSocketLifecycleListeners(nodeId, socket);
    if (!hooks?.sendAckOnSocket) {
      this.bindSocketMessageListener(nodeId, socket);
    }

    const isCurrentConn = (): boolean =>
      this.connections.get(nodeId) === conn &&
      conn.socket === socket &&
      socket.readyState === 1 &&
      !this.revoked.has(nodeId);

    // Reconcile in-flight dispatches synchronously/serially on the node's event queue before register_ok & availability tick.
    // Outbound RPCs (such as stale-lease dispatch.cancel) are gated behind conn.handshakeReady so they NEVER precede node.register_ok.
    if (
      wasInGraceWindow ||
      replacedLiveSameTenant ||
      frame.activeDispatches !== undefined
    ) {
      await this.enqueueNodeWork(nodeId, async () => {
        if (!isCurrentConn()) return;
        for (const listener of this.reconcileListeners) {
          if (!isCurrentConn()) return;
          await listener({
            nodeId,
            tenantId,
            harnessVersion,
            activeDispatches: frame.activeDispatches,
            wasInGraceWindow: wasInGraceWindow || replacedLiveSameTenant,
            isCurrentConnection: isCurrentConn,
            cancelStaleDispatch: (staleId, reason) => {
              void this.requestOnConnection(conn, "dispatch.cancel", {
                dispatchId: staleId,
                reason,
              }).catch(() => undefined);
            },
          });
        }
      });
    }

    if (!isCurrentConn()) {
      conn.resolveHandshakeReady();
      return {
        ok: false,
        errorFrame: {
          type: "node.register_error",
          code: "UNAUTHORIZED",
          error: this.revoked.has(nodeId)
            ? "Invalid node credential"
            : "Connection closed during registration",
        },
      };
    }

    conn.reconciled = true;
    const summary = this.toNodeSummary(conn, true);
    const ack: NodeRegisterOkFrame = {
      type: "node.register_ok",
      nodeId,
      tenantId,
      registeredAt: now,
      heartbeatIntervalMs: NODE_HEARTBEAT_INTERVAL_MS,
      ...(harnessVersion === 1 ? { harnessVersion: 1 } : {}),
    };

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
        ...(harnessVersion === 1 ? { harnessVersion: 1 } : {}),
        ...(wasInGraceWindow || replacedLiveSameTenant
          ? { reconnected: true }
          : {}),
      },
      createdAt: now,
    });
    this.syncDeviceStatus(conn, "online");
    realtimeEvents.broadcastTo("node.updated", { node: summary }, tenantId);

    if (hooks?.sendAckOnSocket) {
      hooks.onBeforeSendAck?.();
      this.bindSocketMessageListener(nodeId, socket);
      await new Promise<void>((resolve) => {
        if (socket.readyState !== 1) {
          resolve();
          return;
        }
        socket.send(JSON.stringify(ack), () => resolve());
      });

      if (!isCurrentConn()) {
        conn.resolveHandshakeReady();
        return {
          ok: false,
          errorFrame: {
            type: "node.register_error",
            code: "UNAUTHORIZED",
            error: "Connection closed during registration",
          },
        };
      }

      hooks.onAfterSendAck?.();

      // Release outbound RPC barrier and availability scheduling strictly after the client Poll turn processes node.register_ok
      setImmediate(() => {
        setImmediate(() => {
          if (!isCurrentConn()) {
            conn.resolveHandshakeReady();
            return;
          }
          conn.handshakeCompleted = true;
          conn.resolveHandshakeReady();
          const latestSummary = this.toNodeSummary(conn, true);
          if (
            latestSummary.availability === "idle_ready" &&
            latestSummary.activeSlots < latestSummary.maxSlots
          ) {
            this.notifyAvailabilityListeners(latestSummary);
          }
        });
      });
    } else {
      conn.handshakeCompleted = true;
      conn.resolveHandshakeReady();
      if (
        summary.availability === "idle_ready" &&
        summary.activeSlots < summary.maxSlots
      ) {
        this.notifyAvailabilityListeners(summary);
      }
    }

    return {
      ok: true,
      summary,
      ack,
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
      existing.resolveHandshakeReady();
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
      preemptedDispatches: new Set<string>(),
      registeredAt: now,
      lastHeartbeatAt: now,
      socket: params.socket,
      reconciled: true,
      handshakeCompleted: true,
      handshakeReady: Promise.resolve(),
      resolveHandshakeReady: () => undefined,
      legacyInbound: true,
    };

    this.connections.set(params.nodeId, conn);
    this.knownOfflineNodes.delete(params.nodeId);

    params.socket.on("pong", () => {
      if (this.connections.get(params.nodeId)?.socket === params.socket) {
        this.touchHeartbeat(params.nodeId);
      }
    });
    params.socket.on("message", () => {
      if (this.connections.get(params.nodeId)?.socket === params.socket) {
        this.touchHeartbeat(params.nodeId);
      }
    });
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
    this.evictConnection(nodeId, current.socket, "disconnected", true, true);
  }

  touchHeartbeat(nodeId: string, now = Date.now()): boolean {
    const conn = this.connections.get(nodeId);
    if (!conn) return false;
    conn.lastHeartbeatAt = now;
    const summary = this.toNodeSummary(conn, true);
    void this.persistNode(summary);
    return true;
  }

  handleHeartbeatFrame(
    nodeId: string,
    frame: NodeHeartbeatFrame,
    socket?: WebSocket,
  ): void {
    const conn = this.connections.get(nodeId);
    if (!conn) return;
    if (socket && conn.socket !== socket) return;
    if (frame.nodeId && frame.nodeId !== nodeId) return;

    conn.maxSlots = clampNodeSlots(frame.maxSlots);
    conn.capabilities = {
      ...conn.capabilities,
      maxConcurrentSlots: conn.maxSlots,
    };
    const reportedActive = Math.max(0, Math.floor(frame.activeSlots));
    // Never allow a stale heartbeat with lower activeSlots to wipe out gateway-reserved slots
    conn.activeSlots = Math.min(
      conn.maxSlots,
      Math.max(reportedActive, conn.allocatedDispatches.size),
    );
    conn.status =
      frame.status === "idle" && conn.activeSlots > 0 ? "busy" : frame.status;
    if (
      frame.availability !== undefined &&
      isNodeAvailability(frame.availability)
    ) {
      conn.reportedAvailability = frame.availability;
    } else {
      conn.reportedAvailability = undefined;
    }
    if (frame.telemetry !== undefined && isNodeIdleTelemetry(frame.telemetry)) {
      conn.telemetry = { ...frame.telemetry };
    }
    if (
      frame.providerHealth !== undefined &&
      Array.isArray(frame.providerHealth) &&
      frame.providerHealth.every(isProviderHealthSnapshot)
    ) {
      conn.providerHealth = frame.providerHealth.map((snap) => ({ ...snap }));
      for (const listener of this.providerHealthListeners) {
        void Promise.resolve(
          listener(nodeId, conn.tenantId, conn.providerHealth),
        ).catch((err) => {
          console.error(
            `[gateway:node-bridge] Error in providerHealth listener for ${nodeId}:`,
            err,
          );
        });
      }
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

    if (
      summary.availability === "idle_ready" &&
      summary.activeSlots < summary.maxSlots
    ) {
      this.notifyAvailabilityListeners(summary);
    }
  }

  /**
   * Sweeps active node connections that have exceeded `heartbeatTimeoutMs` (default 60s)
   * without sending `node.heartbeat` or `ping`/`pong`. Marks them `offline` and triggers
   * `onNodeOffline` (after the short grace window for negotiated Harness v1 nodes).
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
    if (!conn || conn.socket.readyState !== 1 || this.revoked.has(nodeId)) {
      throw new Error(
        `NODE_OFFLINE: Execution node "${nodeId}" is not connected.`,
      );
    }
    return this.requestOnConnection(conn, method, params, timeoutMs);
  }

  private async requestOnConnection<M extends NodeRpcMethod>(
    conn: ManagedNodeConnection,
    method: M,
    params: NodeRpcParamsMap[M],
    timeoutMs = 30_000,
  ): Promise<NodeRpcResultMap[M]> {
    const { nodeId, socket } = conn;
    if (socket.readyState !== 1 || this.revoked.has(nodeId)) {
      throw new Error(
        `NODE_OFFLINE: Execution node "${nodeId}" is not connected.`,
      );
    }
    if (conn.legacyInbound) {
      throw new Error(
        `NODE_CAPABILITY_MISMATCH: Legacy inbound node "${nodeId}" does not support worker RPC "${method}".`,
      );
    }

    if (!conn.handshakeCompleted) {
      await conn.handshakeReady;
      if (
        this.connections.get(nodeId) !== conn ||
        !conn.handshakeCompleted ||
        conn.socket !== socket ||
        socket.readyState !== 1 ||
        this.revoked.has(nodeId)
      ) {
        throw new Error(
          `NODE_OFFLINE: Execution node "${nodeId}" is not connected.`,
        );
      }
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
        socket,
        method,
        resolve: (val) => resolve(val as NodeRpcResultMap[M]),
        reject,
        timer,
      });

      socket.send(JSON.stringify(reqFrame));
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

  onNodeReconnectReconcile(
    listener: (ctx: NodeReconnectReconcileContext) => void | Promise<void>,
  ): () => void {
    this.reconcileListeners.add(listener);
    return () => this.reconcileListeners.delete(listener);
  }

  onNodeProviderHealth(
    listener: (
      nodeId: string,
      tenantId: string,
      snapshots: ProviderHealthSnapshot[],
    ) => void | Promise<void>,
  ): () => void {
    this.providerHealthListeners.add(listener);
    return () => this.providerHealthListeners.delete(listener);
  }

  closeAll(): void {
    this.stopSweepTimer();
    for (const grace of this.reconnectGraceTimers.values()) {
      clearTimeout(grace.timer);
    }
    this.reconnectGraceTimers.clear();
    for (const [nodeId, conn] of [...this.connections.entries()]) {
      this.evictConnection(nodeId, conn.socket, "disconnected", false, true);
    }
  }

  /**
   * Processes a raw message frame from an already-registered node socket.
   * Exposed as package-internal helper so post-handshake buffered frames can be replayed in order.
   */
  processRegisteredSocketMessage(
    nodeId: string,
    socket: WebSocket,
    raw: Buffer | ArrayBuffer | Buffer[],
  ): void {
    const current = this.connections.get(nodeId);
    if (!current || current.socket !== socket) return;
    this.handleNodeMessage(nodeId, socket, raw);
  }

  private enqueueNodeWork(
    nodeId: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const prev = this.nodeEventQueues.get(nodeId) ?? Promise.resolve();
    const next = prev
      .then(fn, fn)
      .catch((err) => {
        console.error(
          `[gateway:node-bridge] Error in serialized node queue for ${nodeId}:`,
          err,
        );
      });
    this.nodeEventQueues.set(nodeId, next);
    void next.finally(() => {
      if (this.nodeEventQueues.get(nodeId) === next) {
        this.nodeEventQueues.delete(nodeId);
      }
    });
    return next;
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

  private bindSocketLifecycleListeners(nodeId: string, socket: WebSocket): void {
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

  private bindSocketMessageListener(nodeId: string, socket: WebSocket): void {
    socket.on("message", (raw) => {
      this.processRegisteredSocketMessage(nodeId, socket, raw);
    });
  }

  private handleNodeMessage(
    nodeId: string,
    socket: WebSocket,
    raw: Buffer | ArrayBuffer | Buffer[],
  ): void {
    const current = this.connections.get(nodeId);
    if (!current || current.socket !== socket) return;

    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (isNodeHeartbeatFrame(parsed)) {
      this.handleHeartbeatFrame(nodeId, parsed, socket);
      return;
    }

    // RPC response frames MUST verify both nodeId and exact socket identity, and resolve immediately
    // without waiting behind serialized event handlers so outbound RPCs inside event handlers never deadlock.
    if (isNodeRpcResponseFrame(parsed)) {
      const pending = this.pendingRpcs.get(parsed.id);
      if (!pending || pending.nodeId !== nodeId || pending.socket !== socket) {
        return;
      }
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
      if (!pending || pending.nodeId !== nodeId || pending.socket !== socket) {
        return;
      }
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
            : (rawRes.error?.message ?? "Node RPC failed");
        pending.reject(new Error(msg));
      }
      return;
    }

    if (isNodeEventFrame(parsed)) {
      current.lastHeartbeatAt = Date.now();
      void this.enqueueNodeWork(nodeId, async () => {
        const live = this.connections.get(nodeId);
        if (!live || live.socket !== socket || this.revoked.has(nodeId)) {
          return;
        }

        // When no orchestrator event listener is bound (standalone registry), apply preemption state directly.
        // When orchestrator is bound, orchestrator validates leaseToken/eventId first and invokes applyPreemption().
        if (
          parsed.event === "node.preempted" &&
          this.eventListeners.size === 0
        ) {
          this.applyPreemption(nodeId, parsed.data);
        }

        if (parsed.event === "node.preempted") {
          const preemptData: NodePreemptedEventData = {
            ...parsed.data,
            nodeId: parsed.data.nodeId || nodeId,
          };
          for (const listener of this.preemptedListeners) {
            await Promise.resolve(listener(nodeId, preemptData)).catch(
              (err) => {
                console.error(
                  `[gateway:node-bridge] Error handling node.preempted from ${nodeId}:`,
                  err,
                );
              },
            );
          }
        }

        for (const listener of this.eventListeners) {
          await Promise.resolve(listener(nodeId, parsed)).catch((err) => {
            console.error(
              `[gateway:node-bridge] Error handling event ${parsed.event} from ${nodeId}:`,
              err,
            );
          });
        }
      });
    }
  }

  private detachSocketAndRejectRpcs(
    nodeId: string,
    socket: WebSocket,
    reason: NodeOfflineReason,
    legacyInbound = false,
  ): void {
    if (!legacyInbound) {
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
      if (pending.nodeId === nodeId && pending.socket === socket) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(
            `Node "${nodeId}" disconnected (${reason}) while awaiting "${pending.method}"`,
          ),
        );
        this.pendingRpcs.delete(reqId);
      }
    }
  }

  private flushGraceTimerImmediately(nodeId: string): void {
    const grace = this.reconnectGraceTimers.get(nodeId);
    if (!grace) return;
    clearTimeout(grace.timer);
    this.reconnectGraceTimers.delete(nodeId);
    this.finalizeNodeOffline(grace.nodeId, grace.tenantId, grace.reason);
  }

  private finalizeNodeOffline(
    nodeId: string,
    tenantId: string,
    reason: NodeOfflineReason,
  ): void {
    const now = Date.now();
    this.recordNodeAudit({
      tenantId,
      nodeId,
      action: "node.offline",
      severity: reason === "heartbeat_timeout" ? "warn" : "info",
      summary: `Execution node ${nodeId} went offline (${reason})`,
      metadata: { reason },
      createdAt: now,
    });

    void this.enqueueNodeWork(nodeId, async () => {
      // Do not mark dispatches lost if the same tenant already reconnected before this queued callback ran
      const live = this.connections.get(nodeId);
      if (live && isSameTenant(live.tenantId, tenantId)) {
        return;
      }
      for (const listener of this.offlineListeners) {
        await Promise.resolve(listener(nodeId, reason)).catch((err) => {
          console.error(
            `[gateway:node-bridge] Error in offline listener for ${nodeId}:`,
            err,
          );
        });
      }
    });
  }

  private evictConnection(
    nodeId: string,
    socket: WebSocket,
    reason: NodeOfflineReason,
    notifyOffline: boolean,
    forceImmediate = false,
  ): void {
    const current = this.connections.get(nodeId);
    const isActiveSocket = Boolean(current && current.socket === socket);

    this.detachSocketAndRejectRpcs(
      nodeId,
      socket,
      reason,
      Boolean(current?.legacyInbound),
    );

    // Stale socket close/error MUST NEVER overwrite or evict a newer active connection!
    if (!isActiveSocket || !current) {
      return;
    }

    current.resolveHandshakeReady();
    this.connections.delete(nodeId);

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
    this.syncDeviceStatus(current, "offline");
    realtimeEvents.broadcastTo(
      "node.updated",
      { node: offlineSummary },
      current.tenantId,
    );

    if (!notifyOffline) {
      return;
    }

    const useGraceWindow =
      !forceImmediate &&
      !this.revoked.has(nodeId) &&
      current.harnessVersion === 1 &&
      this.reconnectGraceMs > 0;

    if (useGraceWindow) {
      const existingGrace = this.reconnectGraceTimers.get(nodeId);
      if (existingGrace) {
        clearTimeout(existingGrace.timer);
      }
      const timer = setTimeout(() => {
        const pending = this.reconnectGraceTimers.get(nodeId);
        if (!pending || pending.timer !== timer) return;
        this.reconnectGraceTimers.delete(nodeId);
        this.finalizeNodeOffline(nodeId, current.tenantId, reason);
      }, this.reconnectGraceMs);
      timer.unref?.();
      this.reconnectGraceTimers.set(nodeId, {
        nodeId,
        tenantId: current.tenantId,
        reason,
        disconnectedAt: now,
        timer,
      });
      return;
    }

    this.recordNodeAudit({
      tenantId: current.tenantId,
      nodeId,
      action: "node.offline",
      severity: reason === "heartbeat_timeout" ? "warn" : "info",
      summary: `Execution node ${nodeId} went offline (${reason})`,
      metadata: { reason },
      createdAt: now,
    });

    for (const listener of this.offlineListeners) {
      void Promise.resolve(listener(nodeId, reason)).catch((err) => {
        console.error(
          `[gateway:node-bridge] Error in offline listener for ${nodeId}:`,
          err,
        );
      });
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
      ...(conn.providerHealth
        ? { providerHealth: conn.providerHealth.map((s) => ({ ...s })) }
        : {}),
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
    let registering = false;
    const bufferedFrames: Array<Buffer | ArrayBuffer | Buffer[]> = [];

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
      if (registering) {
        if (bufferedFrames.length < 128) {
          bufferedFrames.push(raw);
        }
        return;
      }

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

      registering = true;
      const res = await params.registry
        .registerNode(socket, parsed, {
          sendAckOnSocket: true,
          onBeforeSendAck: () => {
            registered = true;
            socket.removeListener("message", onHandshakeMessage);
          },
          onAfterSendAck: () => {
            const targetNodeId = parsed.nodeId.trim();
            for (const buffered of bufferedFrames.splice(0)) {
              params.registry.processRegisteredSocketMessage(
                targetNodeId,
                socket,
                buffered,
              );
            }
          },
        })
        .catch(() => undefined);
      socket.removeListener("message", onHandshakeMessage);

      if (!res) {
        bufferedFrames.length = 0;
        if (socket.readyState === 0 || socket.readyState === 1) {
          socket.close(1011, "Registration unavailable");
        }
        return;
      }
      if (!res.ok) {
        bufferedFrames.length = 0;
        if (socket.readyState === 1 && !registered) {
          socket.send(JSON.stringify(res.errorFrame));
        }
        if (socket.readyState === 0 || socket.readyState === 1) {
          socket.close(4001, res.errorFrame.error);
        }
      }
    };

    socket.once("close", () => {
      bufferedFrames.length = 0;
      socket.removeListener("message", onHandshakeMessage);
    });
    socket.on("message", onHandshakeMessage);
  });

  return wss;
}
