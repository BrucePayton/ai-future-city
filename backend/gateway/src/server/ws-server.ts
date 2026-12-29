import { hasEnterprisePermission } from "@aifc/protocol";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";
import { TeamError } from "../collaboration/orchestrator.js";
import type http from "node:http";

import { WebSocketServer } from "ws";

import type { AssistantConfigStore } from "../assistants/assistant-config.js";
import type { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import type { DelistedAssistantIds } from "../assistants/assistant-list-state.js";
import type { HiddenAssistantIds } from "../assistants/assistant-list-state.js";
import { isGatewayRequestFrame } from "../protocol/frames.js";
import type { GatewayRequestFrame, GatewayResponseFrame } from "../protocol/frames.js";
import {
  resolveAuthConfigFromEnv,
  verifyJwtHs256,
  type AuthConfig,
} from "./auth-middleware.js";
import { createMethodRouter } from "./method-router.js";
import { registerWsUpgradeRoute } from "./node-bridge-ws.js";
import type { DeviceManager } from "../devices/device-manager.js";
import type { OpenClawGatewayService } from "../openclaw/service.js";
import type { ISessionStore } from "../sessions/session-store.js";
import { realtimeEvents } from "../services/realtime-events.js";

function extractWsToken(req: http.IncomingMessage | undefined): string | null {
  const authHeader = req?.headers.authorization;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) {
      return match[1].trim();
    }
  }
  if (req?.url) {
    const parsedUrl = new URL(req.url, "http://localhost");
    const queryToken = parsedUrl.searchParams.get("token");
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
  }
  return null;
}

export function attachGatewayWebSocketServer(params: {
  server: http.Server;
  path: string;
  devices: DeviceManager;
  sessions: ISessionStore;
  openClaw: OpenClawGatewayService;
  assistantConfig: AssistantConfigStore;
  hiddenIds: HiddenAssistantIds;
  delistedIds: DelistedAssistantIds;
  orchestration?: OrchestrationRuntimeEngine;
  auth?: Partial<AuthConfig>;
  persistAssistantsData?: () => void | Promise<void>;
}) {
  const authConfig = resolveAuthConfigFromEnv(params.auth);

  const router = createMethodRouter({
    devices: params.devices,
    sessions: params.sessions,
    openClaw: params.openClaw,
    assistantConfig: params.assistantConfig,
    hiddenIds: params.hiddenIds,
    delistedIds: params.delistedIds,
    orchestration: params.orchestration,
    persistAssistantsData: params.persistAssistantsData,
  });

  const wss = new WebSocketServer({ noServer: true });
  registerWsUpgradeRoute(params.server, params.path, wss);

  // 设置 WebSocket Server 到实时事件服务
  realtimeEvents.setWebSocketServer(wss);

  // 客户端连接管理
  const clientSubscriptions = new Map<any, { tenantId?: string; userId?: string }>();

  wss.on("connection", (socket, req) => {
    const token = extractWsToken(req);
    const verified = token
      ? verifyJwtHs256(token, authConfig.jwtSecret)
      : undefined;
    const claims = verified?.ok ? verified.claims : undefined;
    if (
      authConfig.mode === "enforce" ||
      (verified && !verified.ok && verified.error === "Invalid token scope")
    ) {
      const originHeader =
        typeof req?.headers.origin === "string"
          ? req.headers.origin.trim()
          : "";
      if (originHeader) {
        const allowedOrigins = authConfig.corsOrigins.filter(
          (item) => item !== "*",
        );
        if (
          allowedOrigins.length > 0 &&
          !allowedOrigins.includes(originHeader)
        ) {
          socket.close(4401, "Unauthorized");
          return;
        }
      }

      if (!claims) {
        socket.close(4401, "Unauthorized");
        return;
      }
    }

    const conn = socket as typeof socket & { _registeredDeviceId?: string };

    // 注册客户端订阅信息
    clientSubscriptions.set(socket, {});

    conn.on("close", () => {
      const deviceId = conn._registeredDeviceId;
      if (deviceId) {
        const current = params.devices.get(deviceId);
        if (current) {
          params.devices.upsert({
            ...current,
            status: "offline",
            lastSeenAt: Date.now(),
          });
        }
      }
      // 清理订阅
      realtimeEvents.unsubscribe(socket as any);
      clientSubscriptions.delete(socket);
    });

    socket.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        data: {
          nonce: `nonce-${Date.now()}`,
        },
      }),
    );

    // 处理订阅消息
    socket.on("message", async (raw) => {
      const text = typeof raw === "string" ? raw : raw.toString();

      // 检查是否是订阅消息
      try {
        const parsed = JSON.parse(text);
        if (parsed.type === "subscribe") {
          const { tenantId, userId } = parsed;
          const sub = clientSubscriptions.get(socket);
          if (sub) {
            sub.tenantId = tenantId;
            sub.userId = userId;
          }
          realtimeEvents.subscribe(socket as any, tenantId);
          socket.send(JSON.stringify({ type: "subscribed", tenantId, userId }));
          return;
        }
        if (parsed.type === "unsubscribe") {
          realtimeEvents.unsubscribe(socket as any);
          clientSubscriptions.delete(socket);
          socket.send(JSON.stringify({ type: "unsubscribed" }));
          return;
        }
      } catch {
        // 不是订阅消息，继续处理 JSON-RPC
      }

      // ... 原有的 JSON-RPC 处理逻辑

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        socket.send(
          JSON.stringify({
            type: "res",
            id: "invalid-json",
            ok: false,
            error: { code: "INVALID_JSON", message: "Message was not valid JSON." },
          } satisfies GatewayResponseFrame),
        );
        return;
      }

      if (!isGatewayRequestFrame(parsed)) {
        socket.send(
          JSON.stringify({
            type: "res",
            id: "invalid-frame",
            ok: false,
            error: { code: "INVALID_FRAME", message: "Expected RPC request frame." },
          } satisfies GatewayResponseFrame),
        );
        return;
      }

      const frame = parsed as GatewayRequestFrame;

      try {
        if (frame.method === "connect") {
          const paramsConnect = frame.params as { device?: { id: string; kind?: string; name?: string } } | undefined;
          const deviceInfo = paramsConnect?.device;
          if (deviceInfo?.id) {
            const kind = (deviceInfo.kind === "pc" || deviceInfo.kind === "sdk" || deviceInfo.kind === "custom"
              ? deviceInfo.kind
              : "pc") as "pc" | "sdk" | "custom";
            params.devices.upsert({
              id: deviceInfo.id,
              kind,
              status: "online",
              lastSeenAt: Date.now(),
              name: deviceInfo.name,
            });
            conn._registeredDeviceId = deviceInfo.id;
          }

          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: true,
              result: {
                type: "hello-ok",
                protocol: 1,
                server: { version: "0.1.0" },
                features: {
                  methods: [
                    "connect",
                    "health",
                    "devices.list",
                    "assistants.list",
                    "assistants.register",
                    "workspace.list",
                    "workspace.create",
                    "tasks.dispatch",
                    "tools.list",
                    "openclaw.status",
                    "openclaw.inspect",
                    "openclaw.agents.list",
                    "openclaw.tasks.dispatch",
                    "openclaw.chat.send",
                  ],
                },
              },
            } satisfies GatewayResponseFrame),
          );
          return;
        }

        if (
          frame.method === "orchestration.mail.send" ||
          frame.method === "orchestration.mail.reply"
        ) {
          const body = (frame.params ?? {}) as Record<string, unknown>;
          params.orchestration?.authorizeMail(
            claims?.tenantId ?? DEFAULT_TENANT_ID,
            claims,
            frame.method === "orchestration.mail.reply"
              ? { mailId: body.mailId }
              : body,
          );
        }
        let rpcParams = frame.params;
        if (
          claims &&
          [
            "orchestration.runs.create",
            "orchestration.runs.plan",
            "orchestration.dispatches.start",
            "orchestration.dispatches.retry",
            "orchestration.scheduler.tick",
          ].includes(frame.method)
        ) {
          if (!hasEnterprisePermission(claims.role, "run:dispatch"))
            throw new TeamError(
              403,
              "FORBIDDEN_ROLE",
              "Missing run:dispatch permission",
            );
          const body = (frame.params ?? {}) as Record<string, unknown>;
          const target = frame.method === "orchestration.dispatches.retry"
            ? params.orchestration?.getTargetRun(
                "dispatches",
                String(body.dispatchId),
              )
            : params.orchestration?.getTargetRun("runs", String(body.runId));
          if (target && target.tenantId !== claims.tenantId)
            throw new TeamError(404, "NOT_FOUND", "Run unavailable");
          rpcParams = { ...body, tenantId: claims.tenantId };
        }
        const result = await router.handle(frame.method, rpcParams);
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            result,
          } satisfies GatewayResponseFrame),
        );
      } catch (error) {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: false,
            error: {
              code: error instanceof TeamError ? error.code : "METHOD_ERROR",
              message: error instanceof Error ? error.message : String(error),
            },
          } satisfies GatewayResponseFrame),
        );
      }
    });
  });

  return wss;
}
