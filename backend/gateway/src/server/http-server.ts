import { createSkillMethods } from "../methods/skills.js";
import {
  providers,
  authUser,
  requirePermission,
  routePermission,
  exchangeSso,
  extractBearerToken,
  isAuthWhitelistedRoute,
  writeUnauthorized,
} from "./auth-middleware.js";
import { ArtifactStore } from "../db/artifact-store.js";
import { ImChannelStore } from "../db/im-channel-store.js";
import { ProviderStore } from "../db/provider-store.js";
import { ImChannelManager } from "../im/manager.js";
import { ProviderRouterService } from "../services/provider-router.js";
import { HostedWorkspaceManager } from "../services/hosted-workspace.js";
import { WorkspaceMcpServer } from "../services/workspace-mcp-server.js";
import { ExternalConnector } from "../connectors/external-connector.js";
import { mintScopedGitAuth } from "../services/git-credential-service.js";
import {
  isImPlatform,
  isProjectArtifactKind,
  isProviderAppType,
  type CreateAgentProviderInput,
  type CreateImChannelInput,
  type NodeProvidersInspectionResponse,
  type UpdateAgentProviderInput,
  type UpdateFailoverQueueInput,
  type UpdateImChannelInput,
} from "@aifc/protocol";
import { TeamError } from "../collaboration/orchestrator.js";
import { tidyUpBotMemory } from "../collaboration/memory-tidyup.js";
import { crystallizeSkill } from "../collaboration/crystallize-skill.js";
import type {
  SubAgentSpawnInput,
  SubmitReviewVerdictInput,
  ToolApprovalRequestInput,
} from "@aifc/protocol";
import { BotStore } from "../db/bot-store.js";
import { ProjectSpaceStore, ProjectError } from "../db/project-space-store.js";
import http from "node:http";

import {
  isAssetStatus,
  isAssetVisibility,
  isAuditEventCategory,
  isExperienceStatus,
  isMetricsTimeRange,
  isNodeAvailability,
  STATE_GRAPH_DEFAULT_AFTER,
  STATE_GRAPH_DEFAULT_LIMIT,
  STATE_GRAPH_MAX_LIMIT,
  STATE_GRAPH_MIN_LIMIT,
  type CreateExperienceInput,
  type CreateMcpAssetInput,
  type CreateSkillAssetInput,
  type DistillExperienceInput,
  type DistillExperienceResponse,
  type ExperienceHitFeedbackInput,
  type ListAuditEventsResponse,
  type ListExperiencesResponse,
  type ListMcpAssetsResponse,
  type ListNodesResponse,
  type ListSkillAssetsResponse,
  type ListTrainingExperienceCasesResponse,
  type MetricsTimeseriesResponse,
  type NodeAvailability,
  type NodeStatus,
  type PlatformInsightsResponse,
  type PlatformMetricsOverviewResponse,
  type SearchExperiencesResponse,
  type UpdateExperienceInput,
  type UpdateMcpAssetInput,
  type UpdateSkillAssetInput,
} from "@aifc/protocol";

import type {
  AssistantConfigPayload,
  AssistantConfigStore,
} from "../assistants/assistant-config.js";
import {
  buildPersonaSystemPrefix,
  contentViolatesDenyConstraints,
  costMonthlyLimitBlocks,
  estimateTokensM,
} from "../assistants/assistant-config-policy.js";
import type {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import {
  AssetStoreValidationError,
  PgAssetsStore,
  SqliteAssetsStore,
  type IAssetsStore,
} from "../db/assets-store.js";
import type { PgPool } from "../db/client.js";
import {
  ExperienceStoreValidationError,
  PgExperienceStore,
  SqliteExperienceStore,
  type IExperienceStore,
} from "../db/experience-store.js";
import {
  PgMetricsStore,
  SqliteMetricsStore,
  type IMetricsStore,
} from "../db/metrics-store.js";
import type { IOrchestrationStore } from "../db/orchestration-store.js";
import type {
  DeviceManager,
  RegisteredDevice,
} from "../devices/device-manager.js";
import { getAssistantsList, getAssistantsListRaw } from "../methods/assistants.js";
import { createOrchestrationMethods } from "../methods/orchestration.js";
import { createMarketplaceTaskMethods } from "../methods/tasks.js";
import { createTenantMethods } from "../methods/tenants.js";
import type { OpenClawGatewayService } from "../openclaw/service.js";
import { createOpenClawClusterService } from "../services/openclaw-cluster.js";
import { createTaskQueueService } from "../services/task-queue.js";
import { createTeamService } from "../services/team-service.js";
import { createTeamTaskService } from "../services/team-task-service.js";
import type { ISessionStore } from "../sessions/session-store.js";
import { DEFAULT_TENANT_ID } from "../tenant-context.js";
import {
  analyzeTask,
  evaluateChatWithKnowledgeService,
  testAsset,
  generateTaskChain,
  getAssistantTools,
  injectToolHints,
} from "../training/training-handlers.js";
import type { ITrainingSessionStore } from "../training/training-session-store.js";
import type { ITrainingProgressStore } from "../training/training-store.js";
import {
  applyCorsHeaders,
  authenticateHttpRequest,
  resolveAuthConfigFromEnv,
  resolvePgTenantId,
  signJwtHs256,
  type AuthConfig,
} from "./auth-middleware.js";
import type { NodeBridgeRegistry } from "./node-bridge-ws.js";

const ASSISTANT_CONFIG_PATH_RE = /^\/api\/assistants\/([^/]+)\/config$/;
const ASSISTANT_TOOLS_PATH_RE = /^\/api\/assistants\/([^/]+)\/tools$/;
const ASSISTANT_CONNECTION_PATH_RE = /^\/api\/assistants\/([^/]+)\/connection$/;
const ASSISTANT_TEST_CONNECTION_PATH_RE =
  /^\/api\/assistants\/([^/]+)\/test-connection$/;
const ASSISTANT_TRAINING_CHAT_SEND_RE =
  /^\/api\/assistants\/([^/]+)\/training\/chat\/send$/;
const ASSISTANT_TRAINING_CHAT_EVAL_RE =
  /^\/api\/assistants\/([^/]+)\/training\/chat\/evaluate$/;
const ASSISTANT_TRAINING_EXEC_TEST_RE =
  /^\/api\/assistants\/([^/]+)\/training\/exec\/test$/;
const ASSISTANT_TRAINING_EXEC_INJECT_RE =
  /^\/api\/assistants\/([^/]+)\/training\/exec\/inject$/;
const ASSISTANT_TRAINING_TASK_ANALYZE_RE =
  /^\/api\/assistants\/([^/]+)\/training\/task\/analyze$/;
const ASSISTANT_TRAINING_TASK_CHAIN_RE =
  /^\/api\/assistants\/([^/]+)\/training\/task\/chain$/;
const ASSISTANT_TRAINING_PROGRESS_RE =
  /^\/api\/assistants\/([^/]+)\/training\/progress$/;
const ASSISTANT_TASKS_RE = /^\/api\/assistants\/([^/]+)\/tasks$/;
const ASSISTANT_TRAINING_SESSIONS_RE =
  /^\/api\/assistants\/([^/]+)\/training\/sessions$/;
const ASSISTANT_TRAINING_SESSION_RE =
  /^\/api\/assistants\/([^/]+)\/training\/sessions\/([^/]+)$/;
const ASSISTANT_TRAINING_EXPERIENCE_CASES_RE =
  /^\/api\/assistants\/([^/]+)\/training\/experience-cases$/;

// Independent pathname regexes (eliminating dead `$`-anchor sub-route branches)

const TENANT_OPENCLAW_RE = /^\/api\/tenants\/([^/]+)\/openclaw$/;
const TENANT_USERS_RE = /^\/api\/tenants\/([^/]+)\/users$/;
const TENANT_BY_ID_RE = /^\/api\/tenants\/([^/]+)$/;

const TASK_CLAIM_RE = /^\/api\/tasks\/([^/]+)\/claim$/;
const TASK_ASSIGN_RE = /^\/api\/tasks\/([^/]+)\/assign$/;
const TASK_MATCH_RE = /^\/api\/tasks\/([^/]+)\/match$/;
const TASK_SUBTASKS_RE = /^\/api\/tasks\/([^/]+)\/subtasks$/;
const TASK_PROGRESS_RE = /^\/api\/tasks\/([^/]+)\/progress$/;
const TASK_BY_ID_RE = /^\/api\/tasks\/([^/]+)$/;

const TEAM_TRANSFER_RE = /^\/api\/teams\/([^/]+)\/transfer$/;
const TEAM_MEMBER_BY_ID_RE = /^\/api\/teams\/([^/]+)\/members\/([^/]+)$/;
const TEAM_MEMBERS_RE = /^\/api\/teams\/([^/]+)\/members$/;
const TEAM_LEAVE_RE = /^\/api\/teams\/([^/]+)\/leave$/;
const TEAM_ACCEPT_RE = /^\/api\/teams\/([^/]+)\/accept$/;
const TEAM_BY_ID_RE = /^\/api\/teams\/([^/]+)$/;

const QUEUE_BY_ID_RE = /^\/api\/queue\/([^/]+)$/;

const CLUSTER_INSTANCE_HEARTBEAT_RE =
  /^\/api\/cluster\/instances\/([^/]+)\/heartbeat$/;
const CLUSTER_INSTANCE_LOAD_RE = /^\/api\/cluster\/instances\/([^/]+)\/load$/;
const CLUSTER_INSTANCE_BY_ID_RE = /^\/api\/cluster\/instances\/([^/]+)$/;

const SUBTASK_ASSIGN_RE = /^\/api\/subtasks\/([^/]+)\/assign$/;
const SUBTASK_COMPLETE_RE = /^\/api\/subtasks\/([^/]+)\/complete$/;
const SUBTASK_BY_ID_RE = /^\/api\/subtasks\/([^/]+)$/;

const ASSET_MCP_BY_ID_RE = /^\/api\/assets\/mcp\/([^/]+)$/;
const ASSET_SKILL_BY_ID_RE = /^\/api\/assets\/skills\/([^/]+)$/;

const EXPERIENCE_HIT_RE = /^\/api\/experiences\/([^/]+)\/hit$/;
const EXPERIENCE_BY_ID_RE = /^\/api\/experiences\/([^/]+)$/;

function parseOptionalInt(
  raw: string | null,
  defaultVal: number,
  minVal: number,
): number {
  if (raw === null || raw.trim() === "") return defaultVal;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < minVal) return defaultVal;
  return parsed;
}

function parseStateGraphQuery(
  query: URLSearchParams,
):
  | { ok: true; after: number; limit: number }
  | { ok: false; message: string } {
  const afterValues = query.getAll("after");
  const limitValues = query.getAll("limit");
  if (afterValues.length > 1 || limitValues.length > 1) {
    return { ok: false, message: "Duplicate pagination query parameters" };
  }

  let after: number = STATE_GRAPH_DEFAULT_AFTER;
  if (afterValues.length === 1) {
    const raw = afterValues[0];
    if (!/^\d+$/.test(raw)) {
      return {
        ok: false,
        message: "Invalid 'after' cursor: expected non-negative integer",
      };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        message: "Invalid 'after' cursor: out of safe integer range",
      };
    }
    after = parsed;
  }

  let limit: number = STATE_GRAPH_DEFAULT_LIMIT;
  if (limitValues.length === 1) {
    const raw = limitValues[0];
    if (!/^\d+$/.test(raw)) {
      return {
        ok: false,
        message: `Invalid 'limit': expected integer in ${STATE_GRAPH_MIN_LIMIT}..${STATE_GRAPH_MAX_LIMIT}`,
      };
    }
    const parsed = Number(raw);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < STATE_GRAPH_MIN_LIMIT ||
      parsed > STATE_GRAPH_MAX_LIMIT
    ) {
      return {
        ok: false,
        message: `Invalid 'limit': expected integer in ${STATE_GRAPH_MIN_LIMIT}..${STATE_GRAPH_MAX_LIMIT}`,
      };
    }
    limit = parsed;
  }

  return { ok: true, after, limit };
}

export function createHttpServer(deps: {
  botStore?: BotStore;
  projectSpaceStore?: ProjectSpaceStore;
  imChannelStore?: ImChannelStore;
  imChannelManager?: ImChannelManager;
  providerStore?: ProviderStore;
  providerRouter?: ProviderRouterService;
  publicGatewayUrl?: string;
  nodeBridgeWsPath?: string;
  devices: DeviceManager;
  sessions: ISessionStore;
  openClaw: OpenClawGatewayService;
  assistantConfig: AssistantConfigStore;
  trainingProgress: ITrainingProgressStore;
  trainingSessions: ITrainingSessionStore;
  hiddenIds: HiddenAssistantIds;
  delistedIds: DelistedAssistantIds;
  orchestration?: OrchestrationRuntimeEngine;
  orchestrationStore?: IOrchestrationStore;
  assetsStore?: IAssetsStore;
  experienceStore?: IExperienceStore;
  metricsStore?: IMetricsStore;
  knowledgeServiceUrl?: string;
  recommendationServiceUrl?: string;
  nodeBridge?: NodeBridgeRegistry;
  auth?: Partial<AuthConfig>;
  pool?: PgPool;
  /** Optional: persist assistants state after mutations (e.g. to file). */
  persistAssistantsData?: () => void | Promise<void>;
}) {
  const authConfig = resolveAuthConfigFromEnv(deps.auth);
  const assetsStore: IAssetsStore =
    deps.assetsStore ??
    (deps.pool ? new PgAssetsStore(deps.pool) : new SqliteAssetsStore(":memory:"));
  const experienceStore: IExperienceStore =
    deps.experienceStore ??
    (deps.pool
      ? new PgExperienceStore(deps.pool, {
          knowledgeServiceUrl: deps.knowledgeServiceUrl,
        })
      : new SqliteExperienceStore(":memory:", {
          knowledgeServiceUrl: deps.knowledgeServiceUrl,
        }));
  const metricsStore: IMetricsStore =
    deps.metricsStore ??
    (deps.pool
      ? new PgMetricsStore(deps.pool, {
          recommendationServiceUrl: deps.recommendationServiceUrl,
        })
      : new SqliteMetricsStore(":memory:", {
          recommendationServiceUrl: deps.recommendationServiceUrl,
        }));

  metricsStore.attachProviders({
    orchestrationStore: deps.orchestrationStore,
    assetsStore,
    experienceStore,
    nodeBridge: deps.nodeBridge,
    devices: deps.devices,
    openClaw: deps.openClaw,
    hiddenIds: deps.hiddenIds,
    delistedIds: deps.delistedIds,
    sessions: deps.sessions,
    ...(deps.recommendationServiceUrl
      ? { recommendationServiceUrl: deps.recommendationServiceUrl }
      : {}),
  });

  if (deps.nodeBridge) {
    deps.nodeBridge.attachMetricsStore(metricsStore);
  }

  const orchestrationEngine =
    deps.orchestration ??
    new OrchestrationRuntimeEngine({
      gatewayHttpUrl: deps.publicGatewayUrl,
      openClaw: deps.openClaw,
      assistantConfig: deps.assistantConfig,
      persistAssistantsData: deps.persistAssistantsData,
      store: deps.orchestrationStore,
      assetsStore,
      experienceStore,
      metricsStore,
      nodeBridge: deps.nodeBridge,
    });
  const projects =
    deps.projectSpaceStore ??
    deps.nodeBridge?.projectSpaceStore ??
    new ProjectSpaceStore(deps.pool ?? ":memory:");
  const projectsReady = deps.projectSpaceStore
    ? Promise.resolve()
    : projects.init();
  if (deps.nodeBridge) deps.nodeBridge.projectSpaceStore = projects;
  orchestrationEngine.projectSpaceStore = projects;
  const ownedBots = !deps.botStore && !orchestrationEngine.botStore;
  const bots =
    deps.botStore ??
    orchestrationEngine.botStore ??
    new BotStore(deps.pool ?? ":memory:");
  const botsReady = ownedBots ? bots.init() : Promise.resolve();
  orchestrationEngine.botStore = bots;
  const pairAttempts = new Map<string, { count: number; until: number }>();
  orchestrationEngine.attachExperienceStore(experienceStore);
  orchestrationEngine.attachMetricsStore(metricsStore);
  const orchestrationHandlers = createOrchestrationMethods({
    orchestration: orchestrationEngine,
  });

  let tenantHandlers: ReturnType<typeof createTenantMethods> | null = null;
  let taskHandlers: ReturnType<typeof createMarketplaceTaskMethods> | null =
    null;
  let openClawClusterHandlers: ReturnType<
    typeof createOpenClawClusterService
  > | null = null;
  let teamHandlers: ReturnType<typeof createTeamService> | null = null;
  let taskQueueHandlers: ReturnType<typeof createTaskQueueService> | null =
    null;
  let teamTaskHandlers: ReturnType<typeof createTeamTaskService> | null = null;

  if (deps.pool) {
    tenantHandlers = createTenantMethods({ pool: deps.pool });
    taskHandlers = createMarketplaceTaskMethods({ pool: deps.pool });
    openClawClusterHandlers = createOpenClawClusterService({ pool: deps.pool });
    teamHandlers = createTeamService({ pool: deps.pool });
    taskQueueHandlers = createTaskQueueService({ pool: deps.pool });
    teamTaskHandlers = createTeamTaskService({ pool: deps.pool });
  }

  const artifacts = new ArtifactStore(projects.source);
  const artifactsReady = artifacts.init();
  orchestrationEngine.artifactStore = artifacts;

  const ownedImStore = !deps.imChannelStore && !deps.imChannelManager;
  const imStore =
    deps.imChannelStore ??
    deps.imChannelManager?.store ??
    new ImChannelStore(projects.source);
  const imStoreReady = deps.imChannelStore ? Promise.resolve() : imStore.init();

  const ownedProviderStore = !deps.providerStore && !deps.providerRouter;
  const providerStore =
    deps.providerStore ??
    deps.providerRouter?.store ??
    new ProviderStore(projects.source);
  const providerStoreReady = deps.providerStore
    ? Promise.resolve()
    : providerStore.init();

  const providerRouter =
    deps.providerRouter ?? new ProviderRouterService({ store: providerStore });
  orchestrationEngine.providerRouter = providerRouter;

  const unbindProviderHealth = deps.nodeBridge?.onNodeProviderHealth(
    (nodeId, nodeTenantId, snapshots) => {
      providerRouter.recordNodeProviderHealth(nodeId, nodeTenantId, snapshots);
    },
  );
  const unbindProviderNodeOffline = deps.nodeBridge?.onNodeOffline((nodeId) => {
    providerRouter.clearNodeProviderHealth(nodeId);
  });

  const ownedImManager = !deps.imChannelManager;
  const imManager =
    deps.imChannelManager ??
    new ImChannelManager({
      store: imStore,
      engine: orchestrationEngine,
      projectSpaceStore: projects,
      botStore: bots,
      nodeBridge: deps.nodeBridge,
    });
  imManager.attachBotStore(bots);
  const imManagerReady = Promise.all([
    projectsReady,
    botsReady,
    imStoreReady,
    providerStoreReady,
  ]).then(() => (ownedImManager ? imManager.init() : Promise.resolve()));

  const budget = orchestrationEngine.budgetService;
  const hosted = new HostedWorkspaceManager(authConfig.nodeEnv);
  const mcp = new WorkspaceMcpServer(hosted, authConfig.jwtSecret);
  const connector = new ExternalConnector(
    projects,
    orchestrationEngine,
    imStore,
    deps.nodeBridge,
  );
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    const urlObj = new URL(req.url ?? "/", "http://localhost");
    const pathname = urlObj.pathname;
    const query = urlObj.searchParams;

    applyCorsHeaders(req, res, authConfig);

    if (/^\/api\/(orders|wallet|payment|reviews)/.test(pathname)) {
      res.writeHead(410, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: {
            code: "DEPRECATED_ENDPOINT",
            message: "Legacy marketplace/payment endpoint has been retired",
          },
        }),
      );
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // ========================================
    // Whitelisted Endpoints (`/healthz` & `/api/auth/dev-token`)
    // ========================================
    if (req.method === "GET" && pathname === "/healthz") {
      void respondJson(res, 200, async () => ({
        ok: true,
        service: "gateway",
        timestamp: Date.now(),
        openClaw: await deps.openClaw.getStatus(),
      }));
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/dev-token") {
      if (
        authConfig.nodeEnv === "production" &&
        process.env.AIFC_ALLOW_DEV_TOKEN !== "true"
      ) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: {
              code: "DEV_TOKEN_DISABLED_IN_PRODUCTION",
              message:
                "dev-token endpoint is disabled in production; use OIDC or Feishu SSO",
            },
          }),
        );
        return;
      }

      void handleJsonBody(
        req,
        async (body) => {
          const userId =
            typeof body.userId === "string" && body.userId.trim()
              ? body.userId.trim()
              : typeof body.sub === "string" && body.sub.trim()
                ? body.sub.trim()
                : "dev-user-001";
          const sub =
            typeof body.sub === "string" && body.sub.trim()
              ? body.sub.trim()
              : userId;
          const tenantId =
            typeof body.tenantId === "string" && body.tenantId.trim()
              ? body.tenantId.trim()
              : DEFAULT_TENANT_ID;
          const role =
            typeof body.role === "string" && body.role.trim()
              ? body.role.trim()
              : "admin";
          const expiresInSec =
            typeof body.expiresInSec === "number"
              ? body.expiresInSec
              : undefined;

          const minted = signJwtHs256(
            {
              sub,
              userId,
              tenantId,
              role,
              expiresInSec,
              displayName:
                typeof body.displayName === "string"
                  ? body.displayName
                  : undefined,
              email: typeof body.email === "string" ? body.email : undefined,
              ssoProvider: "dev_token",
            },
            authConfig.jwtSecret,
          );
          return {
            ok: true,
            token: minted.token,
            sub: minted.claims.sub,
            userId: minted.claims.userId,
            tenantId: minted.claims.tenantId,
            role: minted.claims.role,
            expiresAt: minted.expiresAt,
          };
        },
        res,
      );
      return;
    }

    // ========================================
    // Unified Authentication Middleware
    // ========================================
    const projectRoute = pathname.match(/^\/api\/projects(?:\/([^/]+))?$/);
    const revokeRoute = pathname.match(/^\/api\/nodes\/([^/]+)\/revoke$/);
    const pairing = pathname === "/api/nodes/pair" && req.method === "POST";
    const botRoute = pathname.match(
      /^\/api\/bots(?:\/([^/]+)(?:\/(home|sync|tidy-up))?)?$/,
    );
    const teamRoute = pathname.match(
      /^\/api\/projects\/([^/]+)\/(bots|roster)(?:\/([^/]+))?$/,
    );
    const projectApi =
      botRoute ||
      teamRoute ||
      projectRoute ||
      revokeRoute ||
      pairing ||
      pathname === "/api/nodes/pairing-codes" ||
      pathname === "/api/nodes/credentials";
    // New endpoints return the flat ProjectSpace error envelope even under enforce mode.
    const authCtx = authenticateHttpRequest(
      req,
      res,
      pathname,
      authConfig,
      Boolean(projectApi),
    );
    if (!authCtx) {
      return;
    }

    const method = req.method,
      tenant = authCtx.tenantId;
    const harnessDiagMatch =
      method === "GET"
        ? pathname.match(
            /^\/api\/orchestration\/runs\/([^/]+)\/(analysis|state-graph)$/,
          )
        : null;
    if (harnessDiagMatch && !authCtx.authenticated) {
      res.setHeader("Cache-Control", "no-store");
      writeUnauthorized(res);
      return;
    }
    const resource = pathname.match(
      /^\/api\/projects\/([^/]+)\/(artifacts|hosted-workspaces|git-credentials\/mint)(?:\/([^/]+))?$/,
    );
    const mcpRoute = pathname.match(/^\/api\/mcp\/workspaces\/([^/]+)$/);
    const imWebhookRoute = pathname.match(/^\/api\/im\/webhooks\/([^/]+)$/);
    const imChannelRoute = pathname.match(
      /^\/api\/im\/channels(?:\/([^/]+)(?:\/(test|reconnect))?)?$/,
    );
    const imSessionsRoute = pathname === "/api/im/sessions";
    const providerProxyConfigRoute = pathname.match(
      /^\/api\/providers\/proxy-config\/([^/]+)$/,
    );
    const providerFailoverRoute = pathname === "/api/providers/failover-queue";
    const providerRoute =
      !providerProxyConfigRoute && !providerFailoverRoute
        ? pathname.match(
            /^\/api\/providers(?:\/([^/]+)(?:\/(activate|health-check))?)?$/,
          )
        : null;
    const nodeProvidersRoute = pathname.match(
      /^\/api\/nodes\/([^/]+)\/providers$/,
    );
    const usageRoute = "/api/metrics/resource-usage";
    const dispatchRoute = "/api/orchestration/dispatches";
    const permission = routePermission(method, pathname);
    if (permission && !requirePermission(authCtx, res, authConfig, permission))
      return;
    if (imWebhookRoute && (method === "GET" || method === "POST")) {
      const channelId = decodeURIComponent(imWebhookRoute[1]);
      res.setHeader("Cache-Control", "no-store");
      void (async () => {
        try {
          await imManagerReady;
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 10 * 1024 * 1024)
              throw new ProjectError(413, "Body too large");
            chunks.push(chunk);
          }
          const rawBody = Buffer.concat(chunks);
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
          }
          const webhookResult = await imManager.handleWebhook(channelId, {
            method,
            query,
            headers,
            rawBody,
          });
          const status = webhookResult.statusCode ?? 200;
          const contentType =
            webhookResult.contentType ?? "application/json; charset=utf-8";
          res.writeHead(status, { "Content-Type": contentType });
          if (typeof webhookResult.body === "string" && !contentType.includes("application/json")) {
            res.end(webhookResult.body);
          } else {
            res.end(JSON.stringify(webhookResult.body));
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (error instanceof TeamError) {
            res.writeHead(error.status, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: { code: error.code, message: msg },
              }),
            );
            return;
          }
          if (error instanceof ProjectError) {
            writeError(res, error.status, msg);
            return;
          }
          writeError(res, 500, msg, "IM_WEBHOOK_ERROR");
        }
      })();
      return;
    }
    if (
      imChannelRoute ||
      imSessionsRoute ||
      providerProxyConfigRoute ||
      providerFailoverRoute ||
      providerRoute ||
      nodeProvidersRoute
    ) {
      res.setHeader("Cache-Control", "no-store");
      void respondJson(res, 200, async () => {
        await imManagerReady;

        if (imSessionsRoute && method === "GET") {
          return {
            ok: true,
            sessions: await imManager.listSessions(tenant, {
              channelId: query.get("channelId") ?? undefined,
              runId: query.get("runId") ?? undefined,
            }),
          };
        }

        if (imChannelRoute) {
          const [, rawId, action] = imChannelRoute;
          const channelId = rawId ? decodeURIComponent(rawId) : undefined;
          if (!channelId && !action && method === "GET") {
            const rawPlatform = query.get("platform");
            if (rawPlatform !== null && !isImPlatform(rawPlatform)) {
              throw new ProjectError(400, "Invalid IM platform filter");
            }
            return {
              ok: true,
              channels: await imManager.listChannels(tenant, {
                platform: rawPlatform ?? undefined,
                projectId: query.get("projectId") ?? undefined,
              }),
            };
          }
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new ProjectError(400, "Expected JSON object");
          }
          if (!channelId && !action && method === "POST") {
            return {
              ok: true,
              channel: await imManager.createChannel(
                tenant,
                body as CreateImChannelInput,
              ),
            };
          }
          if (channelId && !action && method === "PATCH") {
            return {
              ok: true,
              channel: await imManager.updateChannel(
                tenant,
                channelId,
                body as UpdateImChannelInput,
              ),
            };
          }
          if (channelId && !action && method === "DELETE") {
            await imManager.deleteChannel(tenant, channelId);
            return { ok: true, channelId };
          }
          if (channelId && action === "test" && method === "POST") {
            return imManager.testChannel(tenant, channelId);
          }
          if (channelId && action === "reconnect" && method === "POST") {
            return imManager.reconnectChannel(tenant, channelId);
          }
          throw new ProjectError(404, "Unknown IM channel endpoint");
        }

        if (nodeProvidersRoute && method === "GET") {
          const nodeId = decodeURIComponent(nodeProvidersRoute[1]);
          const nodes = deps.nodeBridge
            ? await deps.nodeBridge.listMergedNodes({ tenantId: tenant })
            : deps.orchestrationStore
              ? await deps.orchestrationStore.listNodes({ tenantId: tenant })
              : [];
          const found = nodes.find((n) => n.nodeId === nodeId);
          if (!found) {
            throw new ProjectError(404, `Execution node not found: ${nodeId}`);
          }
          return {
            ok: true,
            nodeId: found.nodeId,
            ...(found.capabilities.ccSwitch
              ? { ccSwitch: found.capabilities.ccSwitch }
              : {}),
            supportedProviderAppTypes:
              found.capabilities.supportedProviderAppTypes ?? [],
            providerHealth:
              found.providerHealth ??
              providerRouter.getNodeProviderHealth(found.nodeId),
          } satisfies NodeProvidersInspectionResponse;
        }

        if (providerProxyConfigRoute) {
          const appTypeRaw = decodeURIComponent(providerProxyConfigRoute[1]);
          if (!isProviderAppType(appTypeRaw)) {
            throw new ProjectError(400, `Invalid provider appType "${appTypeRaw}"`);
          }
          if (method === "GET") {
            return {
              ok: true,
              config: await providerStore.getProxyConfig(tenant, appTypeRaw),
            };
          }
          if (method === "PUT") {
            const raw = await readRequestBody(req);
            const body = raw ? JSON.parse(raw) : {};
            if (!body || typeof body !== "object" || Array.isArray(body)) {
              throw new ProjectError(400, "Expected JSON object");
            }
            return {
              ok: true,
              config: await providerStore.upsertProxyConfig(
                tenant,
                appTypeRaw,
                body,
              ),
            };
          }
          throw new ProjectError(404, "Unknown proxy-config endpoint");
        }

        if (providerFailoverRoute && method === "PUT") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new ProjectError(400, "Expected JSON object");
          }
          const input = body as UpdateFailoverQueueInput;
          const updated = await providerStore.updateFailoverQueue(
            tenant,
            input,
          );
          return {
            ok: true,
            appType: input.appType,
            providers: updated,
          };
        }

        if (providerRoute) {
          const [, rawId, action] = providerRoute;
          const providerId = rawId ? decodeURIComponent(rawId) : undefined;
          if (!providerId && !action && method === "GET") {
            const rawAppType = query.get("appType");
            if (rawAppType !== null && !isProviderAppType(rawAppType)) {
              throw new ProjectError(400, "Invalid provider appType filter");
            }
            const list = await providerStore.listProviders(tenant, {
              appType: rawAppType ?? undefined,
            });
            return {
              ok: true,
              providers: list,
              healthByProviderId: providerRouter.getHealthMapForTenant(
                tenant,
                list,
              ),
            };
          }

          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new ProjectError(400, "Expected JSON object");
          }

          if (!providerId && !action && method === "POST") {
            const created = await providerStore.createProvider(
              tenant,
              body as CreateAgentProviderInput,
            );
            const health = providerRouter.getProviderHealthSnapshot(
              tenant,
              created,
            );
            return {
              ok: true,
              provider: created,
              ...(health ? { health } : {}),
            };
          }
          if (providerId && !action && method === "PATCH") {
            const updated = await providerStore.updateProvider(
              tenant,
              providerId,
              body as UpdateAgentProviderInput,
            );
            const health = providerRouter.getProviderHealthSnapshot(
              tenant,
              updated,
            );
            return {
              ok: true,
              provider: updated,
              ...(health ? { health } : {}),
            };
          }
          if (providerId && !action && method === "DELETE") {
            await providerStore.deleteProvider(tenant, providerId);
            return { ok: true, providerId };
          }
          if (providerId && action === "activate" && method === "POST") {
            const activated = await providerStore.activateProvider(
              tenant,
              providerId,
            );
            const health = providerRouter.getProviderHealthSnapshot(
              tenant,
              activated,
            );
            return {
              ok: true,
              provider: activated,
              ...(health ? { health } : {}),
            };
          }
          if (providerId && action === "health-check" && method === "POST") {
            const health = await providerRouter.probeProviderHealth(
              tenant,
              providerId,
            );
            return { ok: true, providerId, health };
          }
        }

        throw new ProjectError(404, "Resource not found");
      });
      return;
    }
    if (method === "GET" && pathname === "/metrics") {
      if (
        process.env.AIFC_METRICS_TOKEN &&
        extractBearerToken(req) !== process.env.AIFC_METRICS_TOKEN
      ) {
        writeError(res, 401, "Invalid metrics token");
        return;
      }
      const runs = orchestrationEngine.listRuns(),
        tasks = runs.flatMap((r) => r.tasks);
      res.writeHead(200, {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      });
      res.end(
        [
          "aifc_gateway_http_requests_total " + requests,
          "aifc_nodes_online_gauge " +
            (deps.nodeBridge?.listOnlineNodes().length ?? 0),
          "aifc_orchestration_runs_total " + runs.length,
          ...["ready", "dispatched", "needs_you", "settled", "failed"].map(
            (status) =>
              `aifc_orchestration_tasks_total{status="${status}"} ${tasks.filter((t) => t.status === status).length}`,
          ),
          "aifc_hosted_workspaces_active " + hosted.count,
          "aifc_preemptions_total " + budget.preemptions,
          "aifc_daily_tokens_used_total " + budget.dailyTokens,
          "",
        ].join("\n"),
      );
      return;
    }
    if (
      resource ||
      mcpRoute ||
      pathname.startsWith("/api/connectors/") ||
      pathname === usageRoute ||
      pathname === usageRoute + "/budget" ||
      (pathname === dispatchRoute && method === "POST") ||
      [
        "/api/auth/providers",
        "/api/auth/me",
        "/api/auth/sso/exchange",
      ].includes(pathname)
    ) {
      res.setHeader("Cache-Control", "no-store");
      void respondJson(res, 200, async () => {
        if (method === "GET" && pathname === "/api/auth/providers")
          return providers(authConfig);
        if (method === "GET" && pathname === "/api/auth/me")
          return {
            ok: true,
            authenticated: authCtx.authenticated,
            user: authUser(authCtx),
          };
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 26 * 1024 * 1024)
            throw new ProjectError(413, "Body too large");
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        if (
          method === "POST" &&
          pathname.startsWith("/api/connectors/") &&
          isAuthWhitelistedRoute(method, pathname)
        ) {
          await Promise.all([projectsReady, botsReady, imStoreReady]);
          if (pathname.includes("/webhook/")) res.statusCode = 201;
          return connector.handle(
            pathname,
            raw,
            req.headers["x-aifc-signature"]?.toString(),
          );
        }
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw new ProjectError(400, "Expected object");
        if (method === "POST" && pathname === "/api/auth/sso/exchange") {
          try {
            return await exchangeSso(body, authConfig);
          } catch {
            throw new TeamError(
              401,
              "SSO_EXCHANGE_FAILED",
              "SSO exchange failed",
            );
          }
        }
        if (method === "POST" && mcpRoute)
          return mcp.handle(mcpRoute[1], extractBearerToken(req), body);
        if (method === "GET" && pathname === usageRoute)
          return { ok: true, usage: budget.snapshot(tenant) };
        if (method === "PUT" && pathname === usageRoute + "/budget") {
          const { dailyTokenBudget: limit, tokensUsedDelta: delta = 0 } = body;
          if (
            (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0)) ||
            !Number.isSafeInteger(delta) ||
            delta < 0
          )
            throw new ProjectError(400, "Invalid budget");
          return { ok: true, usage: budget.setBudget(tenant, limit, delta) };
        }
        if (method === "POST" && pathname === dispatchRoute) {
          const snapshot = orchestrationEngine.getRunSnapshot(body.runId);
          if (
            !snapshot ||
            snapshot.run.tenantId !== tenant ||
            (snapshot.run.projectId && !authCtx.authenticated)
          )
            throw new ProjectError(404, "Run unavailable");
          return {
            ok: true,
            dispatch: await orchestrationEngine.startDispatch(body),
            snapshot: orchestrationEngine.getRunSnapshot(body.runId),
          };
        }
        if (resource) {
          const [, id, kind, key] = resource;
          await Promise.all([projectsReady, artifactsReady]);
          const project = await projects.getProject(tenant, id);
          if (kind === "git-credentials/mint" && method === "POST" && !key) {
            const grant = mintScopedGitAuth(project);
            if (!grant)
              throw new TeamError(
                400,
                "GIT_TOKEN_NOT_CONFIGURED",
                "Git token not configured",
              );
            return { ok: true, projectId: id, grant };
          }
          if (kind === "artifacts") {
            if (method === "GET" && !key) {
              const kind = query.get("kind");
              if (kind !== null && !isProjectArtifactKind(kind))
                throw new ProjectError(400, "Invalid artifact kind");
              return {
                ok: true,
                artifacts: await artifacts.list(tenant, id, {
                  kind: kind ?? undefined,
                  runId: query.get("runId") ?? undefined,
                  taskId: query.get("taskId") ?? undefined,
                }),
              };
            }
            if (method === "GET" && key) {
              const artifact = await artifacts.get(tenant, id, key);
              if (!artifact) throw new ProjectError(404, "Artifact not found");
              return { ok: true, artifact };
            }
            if (method === "POST" && !key) {
              res.statusCode = 201;
              return {
                ok: true,
                artifact: await artifacts.create(tenant, id, body),
              };
            }
            if (
              method === "DELETE" &&
              key &&
              (await artifacts.delete(tenant, id, key))
            )
              return { ok: true, deleted: true };
          }
          if (kind === "hosted-workspaces") {
            if (method === "POST" && !key) {
              res.statusCode = 201;
              return hosted.createWorkspace(
                tenant,
                project,
                authCtx.userId || "anonymous",
                body,
                authConfig.jwtSecret,
              );
            }
            if (method === "GET" && !key)
              return {
                ok: true,
                workspaces: hosted.listWorkspaces(tenant, id),
              };
            if (
              method === "DELETE" &&
              key &&
              (await hosted.closeWorkspace(tenant, id, key))
            )
              return { ok: true, closed: true };
          }
        }
        throw new ProjectError(404, "Resource not found");
      });
      return;
    }
    if (projectApi) {
      const tenant = authCtx.tenantId;
      const team =
        typeof authCtx.claims?.teamId === "string"
          ? authCtx.claims.teamId
          : undefined;
      res.setHeader("Cache-Control", "no-store");
      void respondJson(res, 200, async () => {
        await projectsReady;
        if (pairing) {
          const ip = req.socket.remoteAddress ?? "unknown";
          const now = Date.now();
          for (const [key, entry] of pairAttempts)
            if (entry.until <= now) pairAttempts.delete(key);
          const entry = pairAttempts.get(ip) ?? {
            count: 0,
            until: now + 60000,
          };
          pairAttempts.set(ip, entry);
          if (++entry.count > 10)
            throw new ProjectError(429, "Too many pairing attempts");
        }
        const raw = await readRequestBody(req);
        let body;
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          throw new ProjectError(400, "Malformed JSON");
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw new ProjectError(400, "Expected JSON object");
        if (botRoute || teamRoute) {
          await botsReady;
          if (!authCtx.authenticated)
            throw new ProjectError(401, "Authentication required");
          const method = req.method;
          if (botRoute) {
            const [, id, action] = botRoute;
            if (action === "tidy-up" && method === "POST")
              return tidyUpBotMemory(bots, id, { ...body, tenantId: tenant });
            if (action === "home" && method === "GET")
              return { ok: true, bundle: await bots.getBotHome(tenant, id) };
            if (action === "sync" && method === "POST") {
              const result = await bots.syncBotHomeCas(tenant, id, body);
              if (result.conflict) res.statusCode = 409;
              return result;
            }
            if (action) throw new ProjectError(404, "Unknown endpoint");
            if (method === "GET")
              return id
                ? { ok: true, bot: await bots.getBot(tenant, id) }
                : { ok: true, bots: await bots.listBots(tenant) };
            if (method === "DELETE" && id) {
              await bots.deleteBot(tenant, id, () =>
                orchestrationEngine.hasActiveBot(id),
              );
              return { ok: true, botId: id };
            }
            if ((!id && method === "POST") || (id && method === "PATCH")) {
              if (
                body.primaryNodeId !== undefined ||
                body.backupNodeIds !== undefined
              ) {
                if (
                  body.backupNodeIds !== undefined &&
                  !Array.isArray(body.backupNodeIds)
                )
                  throw new ProjectError(400, "Invalid backup nodes");
                const allowed = new Set(
                  (await projects.credentials(tenant))
                    .filter((c) => !c.revoked)
                    .map((c) => c.nodeId),
                );
                for (const node of deps.nodeBridge?.listOnlineNodes({
                  tenantId: tenant,
                }) ?? [])
                  if (!node.credentialRevoked) allowed.add(node.nodeId);
                for (const node of [
                  ...(body.backupNodeIds ?? []),
                  ...(body.primaryNodeId === undefined
                    ? []
                    : [body.primaryNodeId]),
                ]) {
                  if (typeof node !== "string" || !node.trim())
                    throw new ProjectError(400, "Invalid node");
                  if (!allowed.has(node))
                    throw new ProjectError(403, "Node not authorized");
                }
              }
              for (const key of ["mcpIds", "skillIds"]) {
                if (body[key] === undefined) continue;
                if (!Array.isArray(body[key]))
                  throw new ProjectError(400, "Invalid assets");
                for (const assetId of body[key]) {
                  if (typeof assetId !== "string" || !assetId.trim())
                    throw new ProjectError(400, "Invalid asset");
                  const asset =
                    key === "mcpIds"
                      ? await assetsStore.getMcpAsset(assetId)
                      : await assetsStore.getSkillAsset(assetId);
                  if (
                    !asset ||
                    asset.status !== "active" ||
                    (asset.tenantId !== tenant && asset.visibility !== "public")
                  )
                    throw new ProjectError(403, "Asset not authorized");
                }
              }
              return {
                ok: true,
                bot: id
                  ? await bots.updateBot(tenant, id, body)
                  : await bots.createBot(tenant, body),
              };
            }
          }
          if (teamRoute) {
            const [, project, resource, id] = teamRoute;
            await projects.getProject(tenant, project);
            if (!id && method === "GET")
              return resource === "roster"
                ? {
                    ok: true,
                    roster: await orchestrationEngine.buildProjectRoster(
                      tenant,
                      project,
                    ),
                  }
                : {
                    ok: true,
                    bindings: await bots.listProjectBindings(tenant, project),
                  };
            if (resource === "bots" && !id && method === "POST")
              return {
                ok: true,
                binding: await bots.bindBotToProject(tenant, project, body),
              };
            if (resource === "bots" && method === "DELETE") {
              const botId = id ?? query.get("botId");
              if (!botId) throw new ProjectError(400, "Missing botId");
              await bots.unbindBotFromProject(tenant, project, botId);
              return { ok: true, botId };
            }
          }
          throw new ProjectError(404, "Unknown endpoint");
        }
        if (projectRoute) {
          const id = projectRoute[1];
          if (req.method === "GET")
            return id
              ? { ok: true, project: await projects.getProject(tenant, id) }
              : {
                  ok: true,
                  projects: await projects.listProjects(
                    tenant,
                    query.get("status") ?? undefined,
                  ),
                };
          if (
            (!id && req.method === "POST") ||
            (id && (req.method === "PATCH" || req.method === "PUT"))
          )
            return {
              ok: true,
              project: await projects.saveProject(tenant, body, id, team),
            };
          if (id && req.method === "DELETE")
            return {
              ok: true,
              project: await projects.archiveProject(tenant, id),
            };
        }
        if (pathname === "/api/nodes/credentials" && req.method === "GET")
          return { ok: true, credentials: await projects.credentials(tenant) };
        if (revokeRoute && req.method === "POST") {
          const nodeId = decodeURIComponent(revokeRoute[1]);
          const credential = await projects.revoke(tenant, nodeId);
          deps.nodeBridge?.revokeNodeConnection(nodeId);
          await metricsStore.recordAuditEvent({
            tenantId: tenant,
            category: "node",
            action: "node.revoked",
            severity: "warn",
            actorId: authCtx.userId ?? undefined,
            nodeId,
            summary: "Node credential revoked",
            createdAt: Date.now(),
          });
          return { ok: true, credential };
        }
        if (
          pairing ||
          (pathname === "/api/nodes/pairing-codes" && req.method === "POST")
        ) {
          const origin = new URL(
            deps.publicGatewayUrl ?? "http://" + req.headers.host,
          );
          if (
            !/^https?:$/.test(origin.protocol) ||
            !/^[a-z0-9.:[\]-]+$/i.test(origin.host)
          )
            throw new ProjectError(400, "Invalid gateway URL");
          if (pairing) {
            origin.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
            return {
              ok: true,
              ...(await projects.pair(
                body,
                (id) => !!deps.nodeBridge?.getNode(id),
              )),
              gatewayWsUrl:
                origin.origin + (deps.nodeBridgeWsPath ?? "/ws/node-bridge"),
            };
          }
          const result = await projects.createPairingCode(
            tenant,
            body,
            authCtx.userId ?? undefined,
            team,
          );
          return {
            ok: true,
            ...result,
            joinCommand:
              "aifc-node join --server " +
              origin.origin +
              " --code " +
              result.code,
          };
        }
        throw new ProjectError(404, "Unknown endpoint");
      });
      return;
    }

    // ========================================
    // Core Overview, OpenClaw, Nodes & Assistants API
    // ========================================
    if (req.method === "GET" && pathname === "/api/overview") {
      void respondJson(res, 200, async () => ({
        devices: deps.devices.list(),
        sessions: await deps.sessions.list(),
        openClaw: await deps.openClaw.getStatus(),
      }));
      return;
    }

    if (req.method === "GET" && pathname === "/api/openclaw/agents") {
      void respondJson(res, 200, async () => deps.openClaw.listAgents());
      return;
    }

    if (req.method === "POST" && pathname === "/api/openclaw/platform-token") {
      void respondJson(res, 200, async () => {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const token = typeof body?.token === "string" ? body.token : "";
        if (!token) return { ok: false, error: "Missing token" };
        return deps.openClaw.updatePlatformToken(token);
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/nodes") {
      const tenantParam = authCtx.authenticated
        ? authCtx.tenantId
        : (query.get("tenantId") ?? undefined);
      const rawStatus = query.get("status");
      const statusFilter: NodeStatus | undefined =
        rawStatus === "idle" ||
        rawStatus === "busy" ||
        rawStatus === "draining" ||
        rawStatus === "offline"
          ? rawStatus
          : undefined;
      const rawAvailability = query.get("availability");
      const availabilityFilter: NodeAvailability | undefined =
        isNodeAvailability(rawAvailability) ? rawAvailability : undefined;

      void respondJson(res, 200, async (): Promise<ListNodesResponse> => {
        if (deps.nodeBridge) {
          const nodes = await deps.nodeBridge.listMergedNodes({
            tenantId: tenantParam,
            status: statusFilter,
            availability: availabilityFilter,
          });
          return { ok: true, nodes };
        }
        if (deps.orchestrationStore) {
          const nodes = await deps.orchestrationStore.listNodes({
            tenantId: tenantParam,
            status: statusFilter,
            availability: availabilityFilter,
          });
          return { ok: true, nodes };
        }
        return { ok: true, nodes: [] };
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/assistants") {
      void respondJson(res, 200, async () =>
        getAssistantsList({
          devices: deps.devices,
          openClaw: deps.openClaw,
          hiddenIds: deps.hiddenIds,
          delistedIds: deps.delistedIds,
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname === "/api/assistants/register") {
      void handleRegisterAssistant(req, res, deps);
      return;
    }

    // GET /api/assistants/:id, DELETE /api/assistants/:id, PATCH /api/assistants/:id
    const assistantIdMatch = pathname.match(/^\/api\/assistants\/([^/]+)$/);
    if (assistantIdMatch) {
      const id = assistantIdMatch[1];
      if (req.method === "GET") {
        void handleGetAssistant(req, res, id, deps);
        return;
      }
      if (req.method === "DELETE") {
        void handleDeleteAssistant(req, res, id, deps);
        return;
      }
      if (req.method === "PATCH") {
        void handlePatchAssistant(req, res, id, deps);
        return;
      }
    }

    // B3: GET /api/assistants/:id/tools
    const toolsMatch = pathname.match(ASSISTANT_TOOLS_PATH_RE);
    if (toolsMatch && req.method === "GET") {
      void handleTrainingTools(req, res, toolsMatch[1], deps);
      return;
    }

    // Connection config: POST /api/assistants/:id/connection
    const connectionMatch = pathname.match(ASSISTANT_CONNECTION_PATH_RE);
    if (connectionMatch && req.method === "POST") {
      void handleConnection(req, res, connectionMatch[1], deps);
      return;
    }

    // Test connection: POST /api/assistants/:id/test-connection
    const testConnectionMatch = pathname.match(
      ASSISTANT_TEST_CONNECTION_PATH_RE,
    );
    if (testConnectionMatch && req.method === "POST") {
      void handleTestConnection(req, res, testConnectionMatch[1], deps);
      return;
    }

    // TC: POST /api/assistants/:id/training/chat/send
    const chatSendMatch = pathname.match(ASSISTANT_TRAINING_CHAT_SEND_RE);
    if (chatSendMatch && req.method === "POST") {
      void handleTrainingChatSend(req, res, chatSendMatch[1], deps);
      return;
    }

    // B1: POST /api/assistants/:id/training/chat/evaluate
    const chatEvalMatch = pathname.match(ASSISTANT_TRAINING_CHAT_EVAL_RE);
    if (chatEvalMatch && req.method === "POST") {
      void handleChatEvaluate(req, res, chatEvalMatch[1], deps, deps.knowledgeServiceUrl);
      return;
    }

    // B4: POST /api/assistants/:id/training/exec/test
    const execTestMatch = pathname.match(ASSISTANT_TRAINING_EXEC_TEST_RE);
    if (execTestMatch && req.method === "POST") {
      void handleExecTest(req, res, execTestMatch[1], deps, assetsStore, authCtx.tenantId)
        .catch(() => writeError(res, 500, "Tool validation failed", "TOOL_VALIDATION_FAILED"));
      return;
    }

    // B5: POST /api/assistants/:id/training/exec/inject
    const execInjectMatch = pathname.match(ASSISTANT_TRAINING_EXEC_INJECT_RE);
    if (execInjectMatch && req.method === "POST") {
      void handleExecInject(req, res, execInjectMatch[1], deps, authCtx.tenantId);
      return;
    }

    // B7: POST /api/assistants/:id/training/task/analyze
    const taskAnalyzeMatch = pathname.match(ASSISTANT_TRAINING_TASK_ANALYZE_RE);
    if (taskAnalyzeMatch && req.method === "POST") {
      void handleTaskAnalyze(req, res, taskAnalyzeMatch[1], deps);
      return;
    }

    // B8: POST /api/assistants/:id/training/task/chain
    const taskChainMatch = pathname.match(ASSISTANT_TRAINING_TASK_CHAIN_RE);
    if (taskChainMatch && req.method === "POST") {
      void handleTaskChain(req, res, taskChainMatch[1], deps);
      return;
    }

    // B10: GET/POST /api/assistants/:id/training/progress
    const progressMatch = pathname.match(ASSISTANT_TRAINING_PROGRESS_RE);
    if (progressMatch) {
      if (req.method === "GET") {
        void handleGetTrainingProgress(req, res, progressMatch[1], deps);
        return;
      }
      if (req.method === "POST") {
        void handlePostTrainingProgress(req, res, progressMatch[1], deps);
        return;
      }
    }

    // B9: GET /api/assistants/:id/tasks
    const tasksMatch = pathname.match(ASSISTANT_TASKS_RE);
    if (tasksMatch && req.method === "GET") {
      void handleAssistantTasks(req, res, tasksMatch[1], deps);
      return;
    }

    // B11: POST /api/assistants/:id/training/sessions
    const sessionsMatch = pathname.match(ASSISTANT_TRAINING_SESSIONS_RE);
    if (sessionsMatch && req.method === "POST") {
      void handleCreateTrainingSession(req, res, sessionsMatch[1], deps);
      return;
    }

    // B11: GET /api/assistants/:id/training/sessions/:sessionId
    const sessionMatch = pathname.match(ASSISTANT_TRAINING_SESSION_RE);
    if (sessionMatch && req.method === "GET") {
      void handleGetTrainingSession(
        req,
        res,
        sessionMatch[1],
        sessionMatch[2],
        deps,
      );
      return;
    }

    // P2: GET /api/assistants/:id/training/experience-cases
    const trainingExpCasesMatch = pathname.match(
      ASSISTANT_TRAINING_EXPERIENCE_CASES_RE,
    );
    if (trainingExpCasesMatch && req.method === "GET") {
      const assistantId = decodeURIComponent(trainingExpCasesMatch[1]);
      const dialectParam = query.get("dialect") ?? undefined;
      const limitParam = parseOptionalInt(query.get("limit"), 20, 1);
      const tenantParam =
        query.get("tenantId") ??
        (authCtx.authenticated ? authCtx.tenantId : DEFAULT_TENANT_ID);

      void respondJson(
        res,
        200,
        async (): Promise<ListTrainingExperienceCasesResponse> => {
          const cases = await experienceStore.buildTrainingCases({
            tenantId: tenantParam,
            dialect: dialectParam,
            limit: limitParam,
          });
          return {
            ok: true,
            assistantId,
            cases,
          };
        },
      );
      return;
    }

    const configPathMatch = pathname.match(ASSISTANT_CONFIG_PATH_RE);
    if (configPathMatch) {
      const assistantId = configPathMatch[1];
      if (req.method === "GET") {
        void handleGetAssistantConfig(req, res, assistantId, deps);
        return;
      }
      if (req.method === "PATCH") {
        void handlePatchAssistantConfig(req, res, assistantId, deps);
        return;
      }
    }

    // ========================================
    const skillHandlers = deps.pool
      ? createSkillMethods(deps.pool, authCtx.tenantId)
      : null;
    if (req.method === "POST" && pathname === "/api/skills") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!skillHandlers) {
            throw new Error("PostgreSQL skill store is not configured");
          }
          return skillHandlers["skills.create"](body);
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/skills") {
      const category = query.get("category") ?? undefined;
      const status = query.get("status") ?? undefined;
      const ownerId = query.get("ownerId") ?? undefined;
      const search = query.get("search") ?? undefined;
      const sortBy = query.get("sortBy") ?? undefined;
      const sortOrder = query.get("sortOrder") ?? undefined;
      const limit = parseOptionalInt(query.get("limit"), 20, 1);
      const offset = parseOptionalInt(query.get("offset"), 0, 0);

      void respondJson(res, 200, async () => {
        if (!skillHandlers) {
          return { items: [], total: 0, limit, offset };
        }
        return skillHandlers["skills.list"]({
          category,
          status,
          ownerId,
          search,
          sortBy,
          sortOrder,
          limit,
          offset,
        });
      });
      return;
    }

    const skillIdMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
    if (skillIdMatch) {
      const skillId = skillIdMatch[1];
      if (req.method === "GET") {
        if (!skillHandlers) {
          writeError(res, 404, "Skill not found", "SKILL_NOT_FOUND");
          return;
        }
        void respondJson(res, 200, async () =>
          skillHandlers!["skills.get"]({ id: skillId }),
        );
        return;
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!skillHandlers) {
              throw new Error("PostgreSQL skill store is not configured");
            }
            return skillHandlers["skills.update"]({
              id: skillId,
              ...body,
            });
          },
          res,
        );
        return;
      }
      if (req.method === "DELETE") {
        void handleJsonBody(
          req,
          async () => {
            if (!skillHandlers) {
              throw new Error("PostgreSQL skill store is not configured");
            }
            return skillHandlers["skills.setStatus"]({
              id: skillId,
              status: "archived",
            });
          },
          res,
        );
        return;
      }
    }

    // Tenant API (多租户)
    // ========================================

    if (req.method === "POST" && pathname === "/api/tenants") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!tenantHandlers) {
            throw new Error("PostgreSQL tenant store is not configured");
          }
          return tenantHandlers["tenants.create"](body);
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/tenants") {
      void respondJson(res, 200, async () => {
        if (!tenantHandlers) {
          return [
            {
              id: DEFAULT_TENANT_ID,
              name: "Default Tenant",
              slug: "default",
              type: "individual",
              plan: "free",
              status: "active",
              openclawConfig: null,
              settings: {},
            },
          ];
        }
        return tenantHandlers["tenants.list"]({});
      });
      return;
    }

    const tenantOpenClawMatch = pathname.match(TENANT_OPENCLAW_RE);
    if (tenantOpenClawMatch) {
      const tenantId = resolvePgTenantId(tenantOpenClawMatch[1]);
      if (req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!tenantHandlers) {
              return { ok: true, tenantId, config: body };
            }
            return tenantHandlers["tenants.configureOpenClaw"]({
              tenantId,
              config: body,
            });
          },
          res,
        );
        return;
      }
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!tenantHandlers) {
            return {
              tenantId,
              openClaw: await deps.openClaw.getStatus(),
            };
          }
          return tenantHandlers["tenants.getOpenClawStatus"]({ tenantId });
        });
        return;
      }
    }

    const tenantUsersMatch = pathname.match(TENANT_USERS_RE);
    if (tenantUsersMatch) {
      const tenantId = resolvePgTenantId(tenantUsersMatch[1]);
      if (req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!tenantHandlers) {
              throw new Error("PostgreSQL tenant store is not configured");
            }
            return tenantHandlers["tenants.addUser"]({ tenantId, ...body });
          },
          res,
        );
        return;
      }
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!tenantHandlers) return [];
          return tenantHandlers["tenants.listUsers"]({ tenantId });
        });
        return;
      }
    }

    const tenantByIdMatch = pathname.match(TENANT_BY_ID_RE);
    if (tenantByIdMatch) {
      const tenantId = resolvePgTenantId(tenantByIdMatch[1]);
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!tenantHandlers) {
            return {
              id: tenantId,
              name: "Default Tenant",
              slug: "default",
              type: "individual",
              plan: "free",
              status: "active",
              openclawConfig: null,
              settings: {},
            };
          }
          return tenantHandlers["tenants.get"]({ id: tenantId });
        });
        return;
      }
      if (req.method === "PATCH") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!tenantHandlers) {
              throw new Error("PostgreSQL tenant store is not configured");
            }
            return tenantHandlers["tenants.update"]({ id: tenantId, ...body });
          },
          res,
        );
        return;
      }
    }

    // ========================================
    // Task API (任务派发)
    // ========================================

    if (req.method === "POST" && pathname === "/api/tasks") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!taskHandlers) {
            throw new Error("PostgreSQL task store is not configured");
          }
          const tenantId = resolvePgTenantId(
            (typeof body.tenantId === "string" ? body.tenantId : undefined) ??
              authCtx.tenantId,
          );
          return taskHandlers["marketplace.tasks.create"]({
            ...body,
            tenantId,
          });
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/tasks") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      const status = query.get("status") ?? undefined;
      const creatorId = query.get("creatorId") ?? undefined;
      const assignedUserId = query.get("assignedUserId") ?? undefined;
      const skillId = query.get("skillId") ?? undefined;
      const matchMode = query.get("matchMode") ?? undefined;
      const limit = parseOptionalInt(query.get("limit"), 20, 1);
      const offset = parseOptionalInt(query.get("offset"), 0, 0);

      void respondJson(res, 200, async () => {
        if (!taskHandlers) return [];
        return taskHandlers["marketplace.tasks.list"]({
          tenantId,
          status,
          creatorId,
          assignedUserId,
          skillId,
          matchMode,
          limit,
          offset,
        });
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/tasks/available") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      const limit = parseOptionalInt(query.get("limit"), 20, 1);
      const offset = parseOptionalInt(query.get("offset"), 0, 0);

      void respondJson(res, 200, async () => {
        if (!taskHandlers) return [];
        return taskHandlers["marketplace.tasks.available"]({
          tenantId,
          limit,
          offset,
        });
      });
      return;
    }

    const taskClaimMatch = pathname.match(TASK_CLAIM_RE);
    if (taskClaimMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          const userId =
            typeof body.userId === "string" && body.userId.trim()
              ? body.userId.trim()
              : authCtx.userId;
          if (!userId) {
            throw new Error("userId is required");
          }
          const tenantId = resolvePgTenantId(
            (typeof body.tenantId === "string" ? body.tenantId : undefined) ??
              authCtx.tenantId,
          );
          if (!taskHandlers) {
            throw new Error("PostgreSQL task store is not configured");
          }
          return taskHandlers["marketplace.tasks.claim"]({
            ...body,
            id: taskClaimMatch[1],
            userId,
            tenantId,
          });
        },
        res,
      );
      return;
    }

    const taskAssignMatch = pathname.match(TASK_ASSIGN_RE);
    if (taskAssignMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          const assignedUserId =
            typeof body.assignedUserId === "string" &&
            body.assignedUserId.trim()
              ? body.assignedUserId.trim()
              : typeof body.userId === "string" && body.userId.trim()
                ? body.userId.trim()
                : "";
          if (!assignedUserId) {
            throw new Error("assignedUserId is required");
          }
          const tenantId = resolvePgTenantId(
            (typeof body.tenantId === "string" ? body.tenantId : undefined) ??
              authCtx.tenantId,
          );
          if (!taskHandlers) {
            throw new Error("PostgreSQL task store is not configured");
          }
          return taskHandlers["marketplace.tasks.assign"]({
            ...body,
            id: taskAssignMatch[1],
            assignedUserId,
            tenantId,
          });
        },
        res,
      );
      return;
    }

    const taskMatchRoute = pathname.match(TASK_MATCH_RE);
    if (taskMatchRoute && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          const tenantId = resolvePgTenantId(
            (typeof body.tenantId === "string" ? body.tenantId : undefined) ??
              authCtx.tenantId,
          );
          if (!taskHandlers) {
            return {
              taskId: taskMatchRoute[1],
              matched: false,
              candidates: [],
            };
          }
          return taskHandlers["marketplace.tasks.match"]({
            ...body,
            id: taskMatchRoute[1],
            tenantId,
          });
        },
        res,
      );
      return;
    }

    const subtasksByTaskMatch = pathname.match(TASK_SUBTASKS_RE);
    if (subtasksByTaskMatch && req.method === "GET") {
      void respondJson(res, 200, async () => {
        if (!teamTaskHandlers) return [];
        return teamTaskHandlers["listSubtasks"](subtasksByTaskMatch[1]);
      });
      return;
    }

    const taskProgressMatch = pathname.match(TASK_PROGRESS_RE);
    if (taskProgressMatch && req.method === "GET") {
      void respondJson(res, 200, async () => {
        if (!teamTaskHandlers) {
          return {
            total: 0,
            completed: 0,
            doing: 0,
            pending: 0,
            percentage: 0,
          };
        }
        return teamTaskHandlers["getTaskProgress"](taskProgressMatch[1]);
      });
      return;
    }

    const taskByIdMatch = pathname.match(TASK_BY_ID_RE);
    if (taskByIdMatch) {
      const taskId = taskByIdMatch[1];
      if (req.method === "GET") {
        const tenantId = resolvePgTenantId(
          query.get("tenantId") ?? authCtx.tenantId,
        );
        void (async () => {
          try {
            if (taskHandlers) {
              const all = (await taskHandlers["marketplace.tasks.list"]({
                tenantId,
                limit: 200,
                offset: 0,
              })) as Array<{ id: string }>;
              const matched = all.find((item) => item.id === taskId);
              if (matched) {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(matched));
                return;
              }
            }

            // Fallback lookup across orchestration DAG tasks
            for (const snap of orchestrationEngine.listRuns()) {
              const orchTask = snap.tasks.find((t) => t.taskId === taskId);
              if (orchTask) {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    id: orchTask.taskId,
                    taskId: orchTask.taskId,
                    runId: orchTask.runId,
                    title: orchTask.title,
                    description: orchTask.spec.target,
                    status: orchTask.status,
                    spec: orchTask.spec,
                    receipt: orchTask.receipt,
                    createdAt: orchTask.createdAt,
                    updatedAt: orchTask.updatedAt,
                  }),
                );
                return;
              }
            }

            writeError(res, 404, "Task not found", "TASK_NOT_FOUND");
          } catch (err) {
            writeError(
              res,
              500,
              err instanceof Error ? err.message : String(err),
              "INTERNAL_ERROR",
            );
          }
        })();
        return;
      }
      if (req.method === "PATCH") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!taskHandlers) {
              throw new Error("PostgreSQL task store is not configured");
            }
            const tenantId = resolvePgTenantId(
              (typeof body.tenantId === "string" ? body.tenantId : undefined) ??
                authCtx.tenantId,
            );
            return taskHandlers["marketplace.tasks.updateStatus"]({
              ...body,
              id: taskId,
              tenantId,
            });
          },
          res,
        );
        return;
      }
    }

    // ========================================
    // Team API (临时组队)
    // ========================================

    if (req.method === "POST" && pathname === "/api/teams") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamHandlers) {
            throw new Error("PostgreSQL team store is not configured");
          }
          const { name, ownerId, description, taskId, maxMembers, tenantId } =
            body;
          if (!name || !ownerId) {
            throw new Error("name and ownerId are required");
          }
          return teamHandlers["createTeam"]({
            name: String(name),
            ownerId: String(ownerId),
            description: description ? String(description) : undefined,
            taskId: taskId ? String(taskId) : undefined,
            maxMembers: maxMembers ? Number(maxMembers) : undefined,
            tenantId: resolvePgTenantId(
              tenantId ? String(tenantId) : authCtx.tenantId,
            ),
          });
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/teams") {
      const userId = query.get("userId") ?? authCtx.userId ?? undefined;
      if (!userId) {
        writeError(res, 400, "Missing userId query parameter", "INVALID_QUERY");
        return;
      }
      void respondJson(res, 200, async () => {
        if (!teamHandlers) return [];
        return teamHandlers["listUserTeams"](userId);
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/teams/join") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamHandlers) {
            throw new Error("PostgreSQL team store is not configured");
          }
          const { inviteCode, userId } = body;
          if (!inviteCode || !userId) {
            throw new Error("inviteCode and userId are required");
          }
          return teamHandlers["joinByCode"](String(inviteCode), String(userId));
        },
        res,
      );
      return;
    }

    const teamTransferMatch = pathname.match(TEAM_TRANSFER_RE);
    if (teamTransferMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          const { currentOwnerId, newOwnerId } = body;
          if (!currentOwnerId || !newOwnerId) {
            throw new Error("currentOwnerId and newOwnerId are required");
          }
          if (!teamHandlers) {
            throw new Error("PostgreSQL team store is not configured");
          }
          return teamHandlers["transferOwnership"](
            teamTransferMatch[1],
            String(currentOwnerId),
            String(newOwnerId),
          );
        },
        res,
      );
      return;
    }

    const teamMemberByIdMatch = pathname.match(TEAM_MEMBER_BY_ID_RE);
    if (teamMemberByIdMatch && req.method === "DELETE") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamHandlers) {
            throw new Error("PostgreSQL team store is not configured");
          }
          const requesterId =
            (typeof body.requesterId === "string"
              ? body.requesterId
              : undefined) ??
            query.get("requesterId") ??
            authCtx.userId;
          if (!requesterId) {
            throw new Error("requesterId is required");
          }
          return teamHandlers["removeMember"](
            teamMemberByIdMatch[1],
            teamMemberByIdMatch[2],
            String(requesterId),
          );
        },
        res,
      );
      return;
    }

    const teamMembersMatch = pathname.match(TEAM_MEMBERS_RE);
    if (teamMembersMatch) {
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!teamHandlers) return [];
          return teamHandlers["listMembers"](teamMembersMatch[1]);
        });
        return;
      }
      if (req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!teamHandlers) {
              throw new Error("PostgreSQL team store is not configured");
            }
            const { userId, role } = body;
            if (!userId) {
              throw new Error("userId is required");
            }
            return teamHandlers["inviteMember"]({
              teamId: teamMembersMatch[1],
              userId: String(userId),
              role: role as "owner" | "admin" | "member" | undefined,
            });
          },
          res,
        );
        return;
      }
    }

    const teamLeaveMatch = pathname.match(TEAM_LEAVE_RE);
    if (teamLeaveMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamHandlers) {
            throw new Error("PostgreSQL team store is not configured");
          }
          const userId =
            (typeof body.userId === "string" ? body.userId : undefined) ??
            authCtx.userId;
          if (!userId) {
            throw new Error("userId is required");
          }
          return teamHandlers["leaveTeam"](teamLeaveMatch[1], String(userId));
        },
        res,
      );
      return;
    }

    const teamAcceptMatch = pathname.match(TEAM_ACCEPT_RE);
    if (teamAcceptMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamHandlers) {
            throw new Error("PostgreSQL team store is not configured");
          }
          const userId =
            (typeof body.userId === "string" ? body.userId : undefined) ??
            authCtx.userId;
          if (!userId) {
            throw new Error("userId is required");
          }
          return teamHandlers["acceptInvite"](
            teamAcceptMatch[1],
            String(userId),
          );
        },
        res,
      );
      return;
    }

    const teamByIdMatch = pathname.match(TEAM_BY_ID_RE);
    if (teamByIdMatch) {
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!teamHandlers) return null;
          return teamHandlers["getTeam"](teamByIdMatch[1]);
        });
        return;
      }
      if (req.method === "PATCH") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!teamHandlers) {
              throw new Error("PostgreSQL team store is not configured");
            }
            const { name, description } = body;
            return teamHandlers["updateTeam"](
              teamByIdMatch[1],
              {
                name: name ? String(name) : undefined,
                description: description ? String(description) : undefined,
              },
              authCtx.userId ?? "",
            );
          },
          res,
        );
        return;
      }
      if (req.method === "DELETE") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!teamHandlers) {
              throw new Error("PostgreSQL team store is not configured");
            }
            const userId =
              (typeof body.userId === "string" ? body.userId : undefined) ??
              query.get("userId") ??
              authCtx.userId;
            if (!userId) {
              throw new Error("userId is required");
            }
            return teamHandlers["dissolveTeam"](
              teamByIdMatch[1],
              String(userId),
            );
          },
          res,
        );
        return;
      }
    }

    // ========================================
    // Task Queue API
    // ========================================

    if (req.method === "POST" && pathname === "/api/queue") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!taskQueueHandlers) {
            throw new Error("PostgreSQL queue store is not configured");
          }
          const { type, payload, priority, scheduledAt, maxRetries, tenantId } =
            body;
          if (!type) {
            throw new Error("type is required");
          }
          return taskQueueHandlers["enqueue"]({
            type: String(type) as any,
            payload: (payload as Record<string, unknown>) ?? {},
            priority: priority ? Number(priority) : undefined,
            scheduledAt: scheduledAt ? new Date(String(scheduledAt)) : undefined,
            maxRetries: maxRetries ? Number(maxRetries) : undefined,
            tenantId: resolvePgTenantId(
              tenantId ? String(tenantId) : authCtx.tenantId,
            ),
          });
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/queue") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      const status = query.get("status") ?? undefined;
      const limit = parseOptionalInt(query.get("limit"), 20, 1);
      const offset = parseOptionalInt(query.get("offset"), 0, 0);

      void respondJson(res, 200, async () => {
        if (!taskQueueHandlers) return [];
        return taskQueueHandlers["list"](
          tenantId,
          status as any,
          limit,
          offset,
        );
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/queue/stats") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      void respondJson(res, 200, async () => {
        if (!taskQueueHandlers) {
          return { pending: 0, processing: 0, completed: 0, failed: 0 };
        }
        return taskQueueHandlers["getStats"](tenantId);
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/queue/process") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!taskQueueHandlers) return false;
          const tenantId = resolvePgTenantId(
            (typeof body.tenantId === "string" ? body.tenantId : undefined) ??
              authCtx.tenantId,
          );
          return taskQueueHandlers["processNext"](tenantId);
        },
        res,
      );
      return;
    }

    const queueByIdMatch = pathname.match(QUEUE_BY_ID_RE);
    if (queueByIdMatch) {
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!taskQueueHandlers) return null;
          return taskQueueHandlers["getStatus"](queueByIdMatch[1]);
        });
        return;
      }
      if (req.method === "DELETE") {
        void handleJsonBody(
          req,
          async () => {
            if (!taskQueueHandlers) return { ok: true };
            await taskQueueHandlers["cancel"](queueByIdMatch[1]);
            return { ok: true };
          },
          res,
        );
        return;
      }
    }

    // ========================================
    // OpenClaw Cluster API
    // ========================================

    if (req.method === "POST" && pathname === "/api/cluster/instances") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!openClawClusterHandlers) {
            throw new Error("PostgreSQL cluster store is not configured");
          }
          const { name, type, url, token, capacity, region, tenantId } = body;
          if (!name || !type || !url) {
            throw new Error("name, type, and url are required");
          }
          return openClawClusterHandlers["registerInstance"]({
            name: String(name),
            type: String(type) as any,
            url: String(url),
            token: token ? String(token) : undefined,
            capacity: capacity ? Number(capacity) : undefined,
            region: region ? String(region) : undefined,
            tenantId: resolvePgTenantId(
              tenantId ? String(tenantId) : authCtx.tenantId,
            ),
          });
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/cluster/instances") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      const status = query.get("status") ?? undefined;
      void respondJson(res, 200, async () => {
        if (!openClawClusterHandlers) return [];
        return openClawClusterHandlers["listInstances"](
          tenantId,
          status as any,
        );
      });
      return;
    }

    const clusterHeartbeatMatch = pathname.match(CLUSTER_INSTANCE_HEARTBEAT_RE);
    if (clusterHeartbeatMatch && req.method === "POST") {
      const instanceId = clusterHeartbeatMatch[1];
      void handleJsonBody(
        req,
        async () => {
          if (openClawClusterHandlers) {
            const ok = await openClawClusterHandlers["heartbeat"](instanceId);
            return { ok: true, instanceId, updated: ok };
          }
          const touched = deps.nodeBridge?.touchHeartbeat(instanceId) ?? false;
          return { ok: true, instanceId, updated: touched };
        },
        res,
      );
      return;
    }

    const clusterLoadMatch = pathname.match(CLUSTER_INSTANCE_LOAD_RE);
    if (clusterLoadMatch && req.method === "POST") {
      const instanceId = clusterLoadMatch[1];
      void handleJsonBody(
        req,
        async (body) => {
          const load = Number(body.load);
          if (!Number.isFinite(load) || load < 0) {
            throw new Error("load must be a non-negative number");
          }
          if (openClawClusterHandlers) {
            await openClawClusterHandlers["updateLoad"](instanceId, load);
          }
          return { ok: true, instanceId, load };
        },
        res,
      );
      return;
    }

    if (req.method === "GET" && pathname === "/api/cluster/stats") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      void respondJson(res, 200, async () => {
        if (openClawClusterHandlers) {
          return openClawClusterHandlers["getClusterStats"](tenantId);
        }
        const nodes = deps.nodeBridge
          ? await deps.nodeBridge.listMergedNodes({ tenantId })
          : [];
        const online = nodes.filter(
          (n) => n.status === "idle" || n.status === "draining",
        ).length;
        const busy = nodes.filter((n) => n.status === "busy").length;
        const offline = nodes.filter((n) => n.status === "offline").length;
        return {
          total: nodes.length,
          online: online + busy,
          offline,
          busy,
          totalCapacity: nodes.reduce((acc, n) => acc + n.maxSlots, 0),
          totalLoad: nodes.reduce((acc, n) => acc + n.activeSlots, 0),
        };
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/cluster/available") {
      const tenantId = resolvePgTenantId(
        query.get("tenantId") ?? authCtx.tenantId,
      );
      void respondJson(res, 200, async () => {
        if (!openClawClusterHandlers) return null;
        return openClawClusterHandlers["getAvailableInstance"](tenantId);
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/cluster/assign") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!openClawClusterHandlers) return null;
          const { requiredSkills, preferredRegion } = body;
          return openClawClusterHandlers["assignTask"](
            Array.isArray(requiredSkills)
              ? (requiredSkills as string[])
              : undefined,
            preferredRegion ? String(preferredRegion) : undefined,
          );
        },
        res,
      );
      return;
    }

    if (req.method === "POST" && pathname === "/api/cluster/release") {
      void handleJsonBody(
        req,
        async (body) => {
          const { instanceId } = body;
          if (!instanceId) {
            throw new Error("instanceId is required");
          }
          if (openClawClusterHandlers) {
            await openClawClusterHandlers["releaseTask"](String(instanceId));
          }
          return { ok: true };
        },
        res,
      );
      return;
    }

    const clusterInstanceMatch = pathname.match(CLUSTER_INSTANCE_BY_ID_RE);
    if (clusterInstanceMatch) {
      const instanceId = clusterInstanceMatch[1];
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          const instances =
            (await openClawClusterHandlers?.["listInstances"]()) ?? [];
          const instance = instances.find((i) => i.id === instanceId);
          return instance ?? { error: "Not found" };
        });
        return;
      }
      if (req.method === "DELETE") {
        void handleJsonBody(
          req,
          async () => {
            if (openClawClusterHandlers) {
              await openClawClusterHandlers["deregister"](instanceId);
            }
            return { ok: true };
          },
          res,
        );
        return;
      }
      if (req.method === "PATCH") {
        void handleJsonBody(
          req,
          async (body) => {
            const { status } = body;
            if (!status) {
              throw new Error("status is required");
            }
            if (openClawClusterHandlers) {
              await openClawClusterHandlers["setStatus"](
                instanceId,
                String(status) as any,
              );
            }
            return { ok: true };
          },
          res,
        );
        return;
      }
    }

    // ========================================
    // Team Task / Subtask API (任务拆分)
    // ========================================

    if (req.method === "POST" && pathname === "/api/subtasks") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamTaskHandlers) {
            throw new Error("PostgreSQL subtask store is not configured");
          }
          const {
            taskId,
            title,
            description,
            assigneeId,
            priority,
            orderIndex,
          } = body;
          if (!taskId || !title) {
            throw new Error("taskId and title are required");
          }
          return teamTaskHandlers["createSubtask"]({
            taskId: String(taskId),
            title: String(title),
            description: description ? String(description) : undefined,
            assigneeId: assigneeId ? String(assigneeId) : undefined,
            priority: priority ? Number(priority) : undefined,
            orderIndex: orderIndex ? Number(orderIndex) : undefined,
          });
        },
        res,
      );
      return;
    }

    if (req.method === "POST" && pathname === "/api/subtasks/batch") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamTaskHandlers) {
            throw new Error("PostgreSQL subtask store is not configured");
          }
          const { taskId, subtasks } = body;
          if (!taskId) {
            throw new Error("taskId is required");
          }
          const parsedSubtasks =
            (subtasks as Array<Record<string, unknown>>)?.map((s) => ({
              title: String(s.title),
              description: s.description ? String(s.description) : undefined,
              assigneeId: s.assigneeId ? String(s.assigneeId) : undefined,
              priority: s.priority ? Number(s.priority) : undefined,
            })) ?? [];
          return teamTaskHandlers["createSubtasks"](
            String(taskId),
            parsedSubtasks,
          );
        },
        res,
      );
      return;
    }

    const subtaskAssignMatch = pathname.match(SUBTASK_ASSIGN_RE);
    if (subtaskAssignMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          const userId =
            (typeof body.userId === "string" ? body.userId : undefined) ??
            authCtx.userId;
          if (!userId) {
            throw new Error("userId is required");
          }
          if (!teamTaskHandlers) {
            throw new Error("PostgreSQL subtask store is not configured");
          }
          return teamTaskHandlers["assignSubtask"](
            subtaskAssignMatch[1],
            String(userId),
          );
        },
        res,
      );
      return;
    }

    const subtaskCompleteMatch = pathname.match(SUBTASK_COMPLETE_RE);
    if (subtaskCompleteMatch && req.method === "POST") {
      void handleJsonBody(
        req,
        async (body) => {
          if (!teamTaskHandlers) {
            throw new Error("PostgreSQL subtask store is not configured");
          }
          const { result } = body;
          return teamTaskHandlers["completeSubtask"](
            subtaskCompleteMatch[1],
            result as Record<string, unknown> | undefined,
          );
        },
        res,
      );
      return;
    }

    const subtaskByIdMatch = pathname.match(SUBTASK_BY_ID_RE);
    if (subtaskByIdMatch) {
      const subtaskId = subtaskByIdMatch[1];
      if (req.method === "GET") {
        void respondJson(res, 200, async () => {
          if (!teamTaskHandlers) return null;
          return teamTaskHandlers["getSubtask"](subtaskId);
        });
        return;
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!teamTaskHandlers) {
              throw new Error("PostgreSQL subtask store is not configured");
            }
            const {
              title,
              description,
              assigneeId,
              status,
              priority,
              orderIndex,
              result,
            } = body;
            return teamTaskHandlers["updateSubtask"](subtaskId, {
              title: title ? String(title) : undefined,
              description:
                description !== undefined ? String(description) : undefined,
              assigneeId:
                assigneeId !== undefined ? String(assigneeId) : undefined,
              status: status ? (String(status) as any) : undefined,
              priority: priority ? Number(priority) : undefined,
              orderIndex: orderIndex ? Number(orderIndex) : undefined,
              result: result as Record<string, unknown> | undefined,
            });
          },
          res,
        );
        return;
      }
      if (req.method === "DELETE") {
        void handleJsonBody(
          req,
          async (body) => {
            if (!teamTaskHandlers) return { ok: true };
            const userId =
              (typeof body.userId === "string" ? body.userId : undefined) ??
              query.get("userId") ??
              authCtx.userId ??
              undefined;
            await teamTaskHandlers["deleteSubtask"](subtaskId, userId);
            return { ok: true };
          },
          res,
        );
        return;
      }
    }

    if (req.method === "GET" && pathname === "/api/my/subtasks") {
      const userId = query.get("userId") ?? authCtx.userId ?? undefined;
      const status = query.get("status") ?? undefined;
      if (!userId) {
        writeError(res, 400, "Missing userId query parameter", "INVALID_QUERY");
        return;
      }
      void respondJson(res, 200, async () => {
        if (!teamTaskHandlers) return [];
        return teamTaskHandlers["getUserSubtasks"](userId, status as any);
      });
      return;
    }

    // ========================================
    // Enterprise MCP & Skills Asset Center API (`/api/assets/*`)
    // ========================================
    if (pathname.startsWith("/api/assets")) {
      const parseAssetListQuery = () => {
        const rawVis = query.get("visibility");
        const rawStatus = query.get("status");
        const limitRaw = query.get("limit");
        const offsetRaw = query.get("offset");
        return {
          requesterTenantId: authCtx.tenantId,
          tenantId: query.get("tenantId") ?? undefined,
          visibility: isAssetVisibility(rawVis) ? rawVis : undefined,
          status: isAssetStatus(rawStatus) ? rawStatus : undefined,
          tag: query.get("tag") ?? undefined,
          search: query.get("search") ?? undefined,
          limit:
            limitRaw !== null && limitRaw.trim() !== ""
              ? parseOptionalInt(limitRaw, 50, 1)
              : undefined,
          offset: parseOptionalInt(offsetRaw, 0, 0),
        };
      };

      const respondAssetResult = async (
        statusCode: number,
        fn: () => Promise<unknown>,
      ): Promise<void> => {
        try {
          const payload = await fn();
          res.writeHead(statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
        } catch (err) {
          if (err instanceof AssetStoreValidationError) {
            writeError(res, err.statusCode, err.message, err.code);
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          writeError(res, 400, msg, "INVALID_ASSET_REQUEST");
        }
      };

      if (pathname === "/api/assets/mcp") {
        if (req.method === "GET") {
          void respondAssetResult(
            200,
            async (): Promise<ListMcpAssetsResponse> => {
              const { items, total } = await assetsStore.listMcpAssets(
                parseAssetListQuery(),
              );
              return { ok: true, items, total };
            },
          );
          return;
        }
        if (req.method === "POST") {
          void respondAssetResult(201, async () => {
            const raw = await readRequestBody(req);
            const body = (raw ? JSON.parse(raw) : {}) as CreateMcpAssetInput;
            const effectiveTenantId = authCtx.authenticated
              ? authCtx.tenantId
              : typeof body.tenantId === "string" && body.tenantId.trim()
                ? body.tenantId.trim()
                : authCtx.tenantId;
            const asset = await assetsStore.createMcpAsset({
              ...body,
              tenantId: effectiveTenantId,
            });
            return { ok: true, asset };
          });
          return;
        }
      }

      const mcpIdMatch = pathname.match(ASSET_MCP_BY_ID_RE);
      if (mcpIdMatch) {
        const assetId = decodeURIComponent(mcpIdMatch[1]);
        if (req.method === "GET") {
          void respondAssetResult(200, async () => {
            const asset = await assetsStore.getMcpAsset(assetId);
            if (!asset) {
              throw new AssetStoreValidationError(
                `MCP asset not found: ${assetId}`,
                "ASSET_NOT_FOUND",
                404,
              );
            }
            return { ok: true, asset };
          });
          return;
        }
        if (req.method === "PATCH") {
          void respondAssetResult(200, async () => {
            const raw = await readRequestBody(req);
            const body = (raw ? JSON.parse(raw) : {}) as UpdateMcpAssetInput;
            const asset = await assetsStore.updateMcpAsset(
              assetId,
              body,
              authCtx.tenantId,
            );
            return { ok: true, asset };
          });
          return;
        }
        if (req.method === "DELETE") {
          const hard = query.get("hard") === "true";
          void respondAssetResult(200, async () => {
            const result = await assetsStore.deleteMcpAsset(assetId, {
              requesterTenantId: authCtx.tenantId,
              hard,
            });
            return { ok: true, ...result };
          });
          return;
        }
      }

      if (pathname === "/api/assets/skills") {
        if (req.method === "GET") {
          void respondAssetResult(
            200,
            async (): Promise<ListSkillAssetsResponse> => {
              const { items, total } = await assetsStore.listSkillAssets(
                parseAssetListQuery(),
              );
              return { ok: true, items, total };
            },
          );
          return;
        }
        if (req.method === "POST") {
          void respondAssetResult(201, async () => {
            const raw = await readRequestBody(req);
            const body = (raw ? JSON.parse(raw) : {}) as CreateSkillAssetInput;
            const effectiveTenantId = authCtx.authenticated
              ? authCtx.tenantId
              : typeof body.tenantId === "string" && body.tenantId.trim()
                ? body.tenantId.trim()
                : authCtx.tenantId;
            const asset = await assetsStore.createSkillAsset({
              ...body,
              tenantId: effectiveTenantId,
            });
            return { ok: true, asset };
          });
          return;
        }
      }

      const skillIdMatch = pathname.match(ASSET_SKILL_BY_ID_RE);
      if (skillIdMatch) {
        const assetId = decodeURIComponent(skillIdMatch[1]);
        if (req.method === "GET") {
          void respondAssetResult(200, async () => {
            const asset = await assetsStore.getSkillAsset(assetId);
            if (!asset) {
              throw new AssetStoreValidationError(
                `Skill asset not found: ${assetId}`,
                "ASSET_NOT_FOUND",
                404,
              );
            }
            return { ok: true, asset };
          });
          return;
        }
        if (req.method === "PATCH") {
          void respondAssetResult(200, async () => {
            const raw = await readRequestBody(req);
            const body = (raw ? JSON.parse(raw) : {}) as UpdateSkillAssetInput;
            const asset = await assetsStore.updateSkillAsset(
              assetId,
              body,
              authCtx.tenantId,
            );
            return { ok: true, asset };
          });
          return;
        }
        if (req.method === "DELETE") {
          const hard = query.get("hard") === "true";
          void respondAssetResult(200, async () => {
            const result = await assetsStore.deleteSkillAsset(assetId, {
              requesterTenantId: authCtx.tenantId,
              hard,
            });
            return { ok: true, ...result };
          });
          return;
        }
      }
    }

    // ========================================
    // AIFutureCity Multi-Agent Orchestration Runtime API
    // ========================================
    if (pathname.startsWith("/api/orchestration")) {
      if (harnessDiagMatch) {
        res.setHeader("Cache-Control", "no-store");
        let runId: string;
        try {
          runId = decodeURIComponent(harnessDiagMatch[1]);
        } catch {
          writeError(res, 400, "Malformed runId parameter", "INVALID_QUERY");
          return;
        }
        const diagAction = harnessDiagMatch[2];
        const snapshot = orchestrationEngine.getRunSnapshot(runId);
        if (
          !snapshot ||
          (snapshot.run.tenantId || DEFAULT_TENANT_ID) !== authCtx.tenantId
        ) {
          writeError(res, 404, "Run not found", "RUN_NOT_FOUND");
          return;
        }

        if (diagAction === "state-graph") {
          const parsed = parseStateGraphQuery(query);
          if (!parsed.ok) {
            writeError(res, 400, parsed.message, "INVALID_QUERY");
            return;
          }

          void respondJson(res, 200, async () => {
            const graphResult = await orchestrationEngine.history.graph(
              runId,
              parsed.after,
              parsed.limit,
            );
            const latestSnap =
              orchestrationEngine.getRunSnapshot(runId) ?? snapshot;
            return {
              ...graphResult,
              runStatus: latestSnap.run.status,
            };
          });
          return;
        }

        void respondJson(res, 200, async () => {
          const latestSnap =
            orchestrationEngine.getRunSnapshot(runId) ?? snapshot;
          const hasReadyTask =
            latestSnap.run.status !== "completed" &&
            latestSnap.run.status !== "failed" &&
            latestSnap.tasks.some((t) => t.status === "ready");
          let budgetCircuitOpen = false;
          if (hasReadyTask) {
            const usageSnap = budget.snapshot(authCtx.tenantId);
            let effectiveBudget = usageSnap.dailyTokenBudget;
            if (latestSnap.run.projectId) {
              await projectsReady;
              const proj = await projects
                .getProject(authCtx.tenantId, latestSnap.run.projectId)
                .catch(() => undefined);
              if (
                typeof proj?.dailyTokenBudget === "number" &&
                proj.dailyTokenBudget > 0
              ) {
                effectiveBudget = proj.dailyTokenBudget;
              }
            }
            budgetCircuitOpen =
              effectiveBudget !== undefined &&
              effectiveBudget > 0 &&
              usageSnap.tokensUsed >= effectiveBudget;
          }
          return orchestrationEngine.history.analysis(latestSnap, {
            budgetCircuitOpen,
          });
        });
        return;
      }

      const target = pathname.match(
        /^\/api\/orchestration\/(runs|dispatches|tasks|mail)\/([^/]+)/,
      );
      const targetRun = !target
        ? undefined
        : orchestrationEngine.getTargetRun(target[1], target[2]);
      if (
        targetRun?.projectId &&
        (!authCtx.authenticated || targetRun.tenantId !== authCtx.tenantId)
      ) {
        writeError(res, authCtx.authenticated ? 404 : 401, "Run unavailable");
        return;
      }
      const teamPath = pathname.match(
        /^\/api\/orchestration\/(?:runs\/([^/]+)\/mail|tasks\/([^/]+)\/review-verdict|dispatches\/([^/]+)\/tool-approval|subagents\/spawn)$/,
      );
      if (req.method === "POST" && teamPath) {
        void handleJsonBody(
          req,
          async (body) => {
            const [, runId, taskId, dispatchId] = teamPath;
            const run = target
              ? targetRun
              : orchestrationEngine.getTargetRun(
                  "dispatches",
                  String(body.parentDispatchId),
                );
            if (!run || run.tenantId !== authCtx.tenantId)
              throw new ProjectError(404, "Run unavailable");
            if (run.projectId && !authCtx.authenticated)
              throw new ProjectError(401, "Authentication required");
            if (runId) {
              orchestrationEngine.authorizeMail(
                authCtx.tenantId,
                authCtx.claims,
                { ...body, runId },
              );
              return {
                ok: true,
                ...(await orchestrationHandlers["orchestration.mail.send"]({
                  ...body,
                  runId,
                })),
              };
            }
            if (taskId) {
              const actor =
                authCtx.claims?.botId ??
                (authCtx.role === "admin" ? undefined : authCtx.sub);
              const reviewerDispatch = authCtx.claims?.dispatchId;
              if (
                reviewerDispatch &&
                reviewerDispatch !== body.reviewerDispatchId
              )
                throw new ProjectError(403, "Reviewer dispatch mismatch");
              return orchestrationEngine.submitReviewVerdict(
                taskId,
                body as unknown as SubmitReviewVerdictInput,
                typeof actor === "string" ? actor : undefined,
              );
            }
            if (dispatchId)
              return orchestrationEngine.requestToolApproval(
                dispatchId,
                body as unknown as ToolApprovalRequestInput,
              );
            return orchestrationEngine.spawnSubagent(
              body as unknown as SubAgentSpawnInput,
            );
          },
          res,
        );
        return;
      }
      if (req.method === "GET" && pathname === "/api/orchestration/queue") {
        const status = query.get("status") ?? "all";
        const limit = query.get("limit") ?? "50";
        const offset = query.get("offset") ?? "0";
        if (!["all", "ready", "dispatched", "needs_you", "settled", "failed"].includes(status)
          || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 200
          || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
          writeError(res, 400, "Invalid queue status, limit or offset", "INVALID_QUERY");
          return;
        }
        void respondJson(res, 200, async () =>
          orchestrationEngine.listQueue(authCtx.tenantId, status, Number(limit), Number(offset)),
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/orchestration/runs") {
        const workspaceId = query.get("workspaceId") ?? undefined;
        void respondJson(res, 200, async () => ({
          runs: orchestrationEngine
            .listRuns(workspaceId, query.get("projectId") ?? undefined)
            .filter(({ run }) =>
              authCtx.authenticated
                ? run.tenantId === authCtx.tenantId
                : !run.projectId,
            ),
        }));
        return;
      }

      if (req.method === "POST" && pathname === "/api/orchestration/runs") {
        void handleJsonBody(
          req,
          async (body) => {
            if (typeof body.title !== "string" || !body.title.trim())
              throw new ProjectError(400, "Missing title");
            if ((body.projectId !== undefined || body.publishBranch === true) && !authCtx.authenticated)
              throw new ProjectError(401, "Authentication required");
            if (
              body.projectId === undefined &&
              body.publishBranch === undefined
            )
              return orchestrationHandlers["orchestration.runs.create"]({
                ...body,
                tenantId: authCtx.tenantId,
              });
            return orchestrationEngine.createRun({
              ...body,
              title: body.title,
              tenantId: authCtx.tenantId,
              runtimeMode: "live",
              goal:
                typeof body.goal === "string" && body.goal.trim()
                  ? body.goal
                  : body.title,
            });
          },
          res,
        );
        return;
      }

      const runPlanMatch = pathname.match(
        /^\/api\/orchestration\/runs\/([^/]+)\/plan$/,
      );
      if (runPlanMatch && req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            const id = decodeURIComponent(runPlanMatch[1]);
            if (
              (body.projectId !== undefined || body.publishBranch === true ||
                orchestrationEngine.getRunSnapshot(id)?.run.projectId) &&
              !authCtx.authenticated
            )
              throw new ProjectError(401, "Authentication required");
            return orchestrationEngine.planRun(id, {
              ...body,
              tenantId: authCtx.tenantId,
              goal: typeof body.goal === "string" ? body.goal : "",
            });
          },
          res,
        );
        return;
      }

      if (
        req.method === "POST" &&
        pathname === "/api/orchestration/scheduler/tick"
      ) {
        void handleJsonBody(
          req,
          async (body) =>
            orchestrationHandlers["orchestration.scheduler.tick"](body),
          res,
        );
        return;
      }

      const runMatch = pathname.match(/^\/api\/orchestration\/runs\/([^/]+)$/);
      if (runMatch && req.method === "GET") {
        void respondJson(res, 200, async () =>
          orchestrationHandlers["orchestration.runs.get"]({
            runId: runMatch[1],
          }),
        );
        return;
      }

      const runDispatchMatch = pathname.match(
        /^\/api\/orchestration\/runs\/([^/]+)\/dispatches$/,
      );
      if (runDispatchMatch && req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            const runId = runDispatchMatch[1];
            if (
              body.assignedBotId !== undefined ||
              body.assignedBotAddress !== undefined
            ) {
              if (typeof body.taskId !== "string")
                throw new ProjectError(400, "Missing taskId");
              const dispatch = await orchestrationEngine.startDispatch({
                runId,
                taskId: body.taskId,
                assignedBotId: body.assignedBotId,
                assignedBotAddress: body.assignedBotAddress,
                command: body.command,
                repoRoot: body.repoRoot,
                gateCommand: body.gateCommand,
                assistantId: body.assistantId,
                effort: body.effort,
                priority: body.priority,
                mountedAssetIds: body.mountedAssetIds,
                disableExperienceInjection: body.disableExperienceInjection,
                worktreeMode: body.worktreeMode,
                hostPlacement: body.hostPlacement,
                keepOpen: body.keepOpen,
              } as Parameters<typeof orchestrationEngine.startDispatch>[0]);
              return {
                dispatch,
                snapshot: orchestrationEngine.getRunSnapshot(runId),
              };
            }
            return orchestrationHandlers["orchestration.dispatches.start"]({
              ...body,
              runId,
            });
          },
          res,
        );
        return;
      }

      const dispatchActionMatch = pathname.match(
        /^\/api\/orchestration\/dispatches\/([^/]+)\/(done|escalate|retry|cleanup)$/,
      );
      if (dispatchActionMatch && req.method === "POST") {
        const [, dispatchId, action] = dispatchActionMatch;
        const handlerKey =
          action === "done"
            ? "orchestration.dispatches.done"
            : action === "escalate"
              ? "orchestration.dispatches.escalate"
              : action === "cleanup"
                ? "orchestration.dispatches.cleanup"
                : "orchestration.dispatches.retry";
        void handleJsonBody(
          req,
          async (body) => {
            if (
              action === "done" &&
              (targetRun?.projectId || targetRun?.publishBranch) &&
              typeof body.gatePassed !== "boolean"
            )
              throw new ProjectError(400, "Explicit gate result required");
            return orchestrationHandlers[handlerKey]({ ...body, dispatchId });
          },
          res,
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/orchestration/mail") {
        void handleJsonBody(
          req,
          async (body) => {
            orchestrationEngine.authorizeMail(
              authCtx.tenantId,
              authCtx.claims,
              body,
            );
            return orchestrationHandlers["orchestration.mail.send"](body);
          },
          res,
        );
        return;
      }

      const mailReplyMatch = pathname.match(
        /^\/api\/orchestration\/mail\/([^/]+)\/reply$/,
      );
      if (mailReplyMatch && req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            const mailId = mailReplyMatch[1];
            orchestrationEngine.authorizeMail(
              authCtx.tenantId,
              authCtx.claims,
              { mailId },
            );
            return orchestrationHandlers["orchestration.mail.reply"]({
              ...body,
              mailId,
            });
          },
          res,
        );
        return;
      }

      if (
        req.method === "GET" &&
        pathname === "/api/orchestration/needs-you"
      ) {
        const statusParam = query.get("status");
        const status =
          statusParam === "open" || statusParam === "resolved"
            ? statusParam
            : undefined;
        void respondJson(res, 200, async () =>
          orchestrationHandlers["orchestration.needsYou.list"]({ status }),
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/orchestration/memory") {
        const assistantId = query.get("assistantId") ?? undefined;
        void respondJson(res, 200, async () =>
          orchestrationHandlers["orchestration.memory.get"]({ assistantId }),
        );
        return;
      }
    }

    // ========================================
    // P2 Experience Compounding Flywheel API (`/api/experiences/*`)
    // ========================================
    if (pathname.startsWith("/api/experiences")) {
      const crystallize = pathname.match(
        /^\/api\/experiences\/([^/]+)\/crystallize-skill$/,
      );
      if (crystallize && req.method === "POST") {
        void handleJsonBody(
          req,
          async (body) => {
            await botsReady;
            if (!authCtx.authenticated && body.autoBindBotIds)
              throw new ProjectError(401, "Authentication required");
            return crystallizeSkill(
              experienceStore,
              assetsStore,
              bots,
              authCtx.tenantId,
              decodeURIComponent(crystallize[1]),
              body,
            );
          },
          res,
        );
        return;
      }
      const respondExperienceResult = async (
        statusCode: number,
        fn: () => Promise<unknown>,
      ): Promise<void> => {
        try {
          const payload = await fn();
          res.writeHead(statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
        } catch (err) {
          if (err instanceof ExperienceStoreValidationError) {
            writeError(res, err.statusCode, err.message, err.code);
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          writeError(res, 400, msg, "INVALID_EXPERIENCE_REQUEST");
        }
      };

      if (pathname === "/api/experiences") {
        if (req.method === "GET") {
          const rawStatus = query.get("status");
          const limitRaw = query.get("limit");
          const offsetRaw = query.get("offset");
          const reworkOnlyRaw = query.get("reworkOnly");
          const reworkOnly =
            reworkOnlyRaw === "true" || reworkOnlyRaw === "1"
              ? true
              : undefined;

          void respondExperienceResult(
            200,
            async (): Promise<ListExperiencesResponse> => {
              const { items, total } = await experienceStore.listExperiences({
                requesterTenantId: authCtx.tenantId,
                tenantId: query.get("tenantId") ?? undefined,
                repo: query.get("repo") ?? undefined,
                dialect: query.get("dialect") ?? undefined,
                tag: query.get("tag") ?? undefined,
                status: isExperienceStatus(rawStatus) ? rawStatus : undefined,
                reworkOnly,
                search: query.get("search") ?? undefined,
                limit:
                  limitRaw !== null && limitRaw.trim() !== ""
                    ? parseOptionalInt(limitRaw, 50, 1)
                    : undefined,
                offset: parseOptionalInt(offsetRaw, 0, 0),
              });
              return { ok: true, items, total };
            },
          );
          return;
        }

        if (req.method === "POST") {
          void respondExperienceResult(201, async () => {
            const raw = await readRequestBody(req);
            const body = (
              raw ? JSON.parse(raw) : {}
            ) as CreateExperienceInput;
            const effectiveTenantId = authCtx.authenticated
              ? authCtx.tenantId
              : typeof body.tenantId === "string" && body.tenantId.trim()
                ? body.tenantId.trim()
                : authCtx.tenantId;
            const entry = await experienceStore.createExperience({
              ...body,
              tenantId: effectiveTenantId,
            });
            await metricsStore.recordAuditEvent({
              tenantId: effectiveTenantId,
              category: "experience",
              action: "experience.created",
              severity: "info",
              actorId: authCtx.userId ?? "api",
              summary: `Created experience "${entry.title}" (${entry.id})`,
              metadata: {
                experienceId: entry.id,
                repoPattern: entry.repoPattern,
                dialect: entry.dialect,
              },
            });
            return { ok: true, entry };
          });
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/experiences/search") {
        const searchQueryText = query.get("query") ?? "";
        const rawStatus = query.get("status");
        const tagsRaw = query.get("tags");
        const tags = tagsRaw
          ? tagsRaw
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
        const topK = parseOptionalInt(query.get("topK"), 5, 1);
        const minScoreRaw = query.get("minScore");
        const minScore =
          minScoreRaw !== null && minScoreRaw.trim() !== ""
            ? Number.parseFloat(minScoreRaw)
            : undefined;
        const reworkOnly =
          query.get("reworkOnly") === "true" || query.get("reworkOnly") === "1";
        const recordHit =
          query.get("recordHit") === "true" || query.get("recordHit") === "1";

        void respondExperienceResult(
          200,
          async (): Promise<SearchExperiencesResponse> => {
            const hits = await experienceStore.search({
              tenantId: query.get("tenantId") ?? authCtx.tenantId,
              query: searchQueryText,
              repo: query.get("repo") ?? undefined,
              dialect: query.get("dialect") ?? undefined,
              tags,
              status: isExperienceStatus(rawStatus) ? rawStatus : "active",
              reworkOnly,
              topK,
              ...(minScore !== undefined && Number.isFinite(minScore)
                ? { minScore }
                : {}),
              recordHit,
            });
            if (recordHit && hits.length > 0) {
              await metricsStore.recordAuditEvent({
                tenantId: authCtx.tenantId,
                category: "experience",
                action: "experience.hit",
                severity: "info",
                actorId: authCtx.userId ?? "search",
                summary: `Search recalled and recorded hit on ${hits.length} experience(s) for query "${searchQueryText.slice(0, 64)}"`,
                metadata: {
                  injectedExperienceIds: hits.map((h) => h.entry.id),
                },
              });
            }
            return { ok: true, query: searchQueryText.trim(), hits };
          },
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/experiences/distill") {
        void respondExperienceResult(
          200,
          async (): Promise<DistillExperienceResponse> => {
            const raw = await readRequestBody(req);
            const body = (
              raw ? JSON.parse(raw) : {}
            ) as DistillExperienceInput;
            const effectiveTenantId = authCtx.authenticated
              ? authCtx.tenantId
              : typeof body.tenantId === "string" && body.tenantId.trim()
                ? body.tenantId.trim()
                : authCtx.tenantId;
            const result = await experienceStore.distill({
              ...body,
              tenantId: effectiveTenantId,
            });
            await metricsStore.recordAuditEvent({
              tenantId: effectiveTenantId,
              category: "experience",
              action: "experience.distilled",
              severity: "info",
              actorId: authCtx.userId ?? "api",
              runId: body.runId,
              taskId: body.taskId,
              dispatchId: body.dispatchId,
              summary: `Distilled experience "${result.entry.title}" (${result.entry.id}, deduplicated=${result.deduplicated})`,
              metadata: {
                experienceId: result.entry.id,
                deduplicated: result.deduplicated,
                reworkRecovered: result.entry.reworkRecovered,
              },
            });
            return {
              ok: true,
              entry: result.entry,
              deduplicated: result.deduplicated,
            };
          },
        );
        return;
      }

      const expHitMatch = pathname.match(EXPERIENCE_HIT_RE);
      if (expHitMatch && req.method === "POST") {
        const expId = decodeURIComponent(expHitMatch[1]);
        void respondExperienceResult(200, async () => {
          const raw = await readRequestBody(req);
          const body = (
            raw ? JSON.parse(raw) : {}
          ) as ExperienceHitFeedbackInput;
          const entry = await experienceStore.recordHit(
            expId,
            body,
            authCtx.tenantId,
          );
          await metricsStore.recordAuditEvent({
            tenantId: authCtx.tenantId,
            category: "experience",
            action: "experience.hit",
            severity: "info",
            actorId: authCtx.userId ?? "api",
            runId: body.runId,
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            summary: `Recorded hit #${entry.hitCount} on experience "${entry.title}" (${entry.id})`,
            metadata: {
              injectedExperienceIds: [entry.id],
              helpful: body.helpful,
              hitCount: entry.hitCount,
              helpfulScore: entry.helpfulScore,
            },
          });
          return { ok: true, entry };
        });
        return;
      }

      const expByIdMatch = pathname.match(EXPERIENCE_BY_ID_RE);
      if (expByIdMatch) {
        const expId = decodeURIComponent(expByIdMatch[1]);
        if (req.method === "GET") {
          void respondExperienceResult(200, async () => {
            const entry = await experienceStore.getExperience(
              expId,
              authCtx.tenantId,
            );
            if (!entry) {
              throw new ExperienceStoreValidationError(
                `Experience entry not found: ${expId}`,
                "EXPERIENCE_NOT_FOUND",
                404,
              );
            }
            return { ok: true, entry };
          });
          return;
        }
        if (req.method === "PATCH") {
          void respondExperienceResult(200, async () => {
            const raw = await readRequestBody(req);
            const body = (raw ? JSON.parse(raw) : {}) as UpdateExperienceInput;
            const entry = await experienceStore.updateExperience(
              expId,
              body,
              authCtx.tenantId,
            );
            return { ok: true, entry };
          });
          return;
        }
        if (req.method === "DELETE") {
          const hard = query.get("hard") === "true";
          void respondExperienceResult(200, async () => {
            const result = await experienceStore.deleteExperience(expId, {
              requesterTenantId: authCtx.tenantId,
              hard,
            });
            return { ok: true, ...result };
          });
          return;
        }
      }
    }

    // ========================================
    // P2 Real Observability & Engineering Efficiency Metrics API (`/api/metrics/*`)
    // ========================================
    if (pathname.startsWith("/api/metrics")) {
      const targetTenant = query.get("tenantId") ?? authCtx.tenantId;

      if (req.method === "GET" && pathname === "/api/metrics/overview") {
        const rawRange = query.get("range");
        if (rawRange !== null && !isMetricsTimeRange(rawRange)) {
          writeError(
            res,
            400,
            `Invalid range "${rawRange}": expected "24h" | "7d" | "30d"`,
            "INVALID_METRICS_RANGE",
          );
          return;
        }
        const range = rawRange ?? "7d";
        void respondJson(
          res,
          200,
          async (): Promise<PlatformMetricsOverviewResponse> => {
            const overview = await metricsStore.getOverview(
              targetTenant,
              range,
            );
            return { ok: true, overview };
          },
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/metrics/timeseries") {
        const rawRange = query.get("range");
        if (rawRange !== null && !isMetricsTimeRange(rawRange)) {
          writeError(
            res,
            400,
            `Invalid range "${rawRange}": expected "24h" | "7d" | "30d"`,
            "INVALID_METRICS_RANGE",
          );
          return;
        }
        const range = rawRange ?? "7d";
        void respondJson(
          res,
          200,
          async (): Promise<MetricsTimeseriesResponse> => {
            const points = await metricsStore.getTimeseries(
              targetTenant,
              range,
            );
            return { ok: true, range, points };
          },
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/metrics/insights") {
        const assistantId = query.get("assistantId") ?? undefined;
        void respondJson(
          res,
          200,
          async (): Promise<PlatformInsightsResponse> => {
            const insights = await metricsStore.getInsights(
              targetTenant,
              assistantId,
            );
            return { ok: true, insights };
          },
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/metrics/audit-logs") {
        const rawCategory = query.get("category");
        if (rawCategory !== null && !isAuditEventCategory(rawCategory)) {
          writeError(
            res,
            400,
            `Invalid audit category "${rawCategory}"`,
            "INVALID_AUDIT_CATEGORY",
          );
          return;
        }
        const limit = parseOptionalInt(query.get("limit"), 50, 1);
        const offset = parseOptionalInt(query.get("offset"), 0, 0);
        void respondJson(
          res,
          200,
          async (): Promise<ListAuditEventsResponse> => {
            const { items, total } = await metricsStore.listAuditLogs(
              targetTenant,
              {
                tenantId: targetTenant,
                category: rawCategory ?? undefined,
                runId: query.get("runId") ?? undefined,
                nodeId: query.get("nodeId") ?? undefined,
                limit,
                offset,
              },
            );
            return { ok: true, items, total };
          },
        );
        return;
      }
    }

    writeError(res, 404, "Not Found", "NOT_FOUND");
  });
  server.once("close", () => {
    unbindProviderHealth?.();
    unbindProviderNodeOffline?.();
    artifacts.close();
    void imManager
      .shutdown()
      .catch(() => console.warn("IM channel manager shutdown failed"))
      .finally(() => {
        if (ownedImStore) imStore.close();
        if (ownedProviderStore) providerStore.close();
      });
    void hosted
      .disposeAll()
      .catch(() => console.warn("Workspace cleanup failed"));
  });
  if (ownedBots) server.once("close", () => bots.close());
  Object.assign(server, {
    imChannelManager: imManager,
    imChannelStore: imStore,
    providerStore,
    providerRouter,
  });
  return server;
}

async function respondJson(
  res: http.ServerResponse,
  statusCode: number,
  buildPayload: () => Promise<unknown>,
): Promise<void> {
  try {
    res.statusCode = statusCode;
    const payload = await buildPayload();
    res.writeHead(res.statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (error instanceof TeamError) {
      res.writeHead(error.status, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: { code: error.code, message: msg },
        }),
      );
      return;
    }
    if (error instanceof SyntaxError)
      return writeError(res, 400, "Malformed JSON");
    if (error instanceof ProjectError)
      return writeError(res, error.status, msg);
    console.error("[gateway] 500 error:", msg);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "服务暂时不可用，请稍后重试" }));
  }
}

/**
 * Unified error response: `{ ok: false, error: string, code?: string }`.
 * Note: CORS headers are already applied at the top of the request handler via `applyCorsHeaders`.
 */
function writeError(
  res: http.ServerResponse,
  statusCode: number,
  error: string,
  code?: string,
): void {
  if (statusCode >= 500) {
    console.error(`[gateway] ${statusCode} error:`, error);
    error = "服务暂时不可用，请稍后重试";
  }
  const payload: { ok: false; error: string; code?: string } = {
    ok: false,
    error,
    ...(code ? { code } : {}),
  };
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

type RegisterBody = {
  id: string;
  name?: string;
  kind?: RegisteredDevice["kind"];
};

async function handleRegisterAssistant(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: {
    devices: DeviceManager;
    hiddenIds: HiddenAssistantIds;
    persistAssistantsData?: () => void | Promise<void>;
  },
): Promise<void> {
  let body: RegisterBody;
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as RegisterBody;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  if (!body?.id || typeof body.id !== "string") {
    writeError(res, 400, "Missing or invalid body.id", "INVALID_BODY");
    return;
  }
  const kind =
    body.kind === "pc" ||
    body.kind === "sdk" ||
    body.kind === "custom" ||
    body.kind === "openclaw"
      ? body.kind
      : "pc";
  deps.devices.upsert({
    id: body.id,
    kind,
    status: "offline",
    lastSeenAt: Date.now(),
    name: body.name,
  });
  deps.hiddenIds.remove(body.id);
  await deps.persistAssistantsData?.();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, id: body.id }));
}

async function handleConnection(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: {
    assistantConfig: AssistantConfigStore;
    persistAssistantsData?: () => void | Promise<void>;
  },
): Promise<void> {
  let body: {
    type?: string;
    url?: string;
    token?: string;
    restUrl?: string;
    restToken?: string;
  };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw);
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }

  const validTypes = ["plugin", "direct", "rest"];
  const connectionType = validTypes.includes(body.type ?? "")
    ? body.type
    : "plugin";

  const existingConfig = deps.assistantConfig.get(assistantId);
  const assistantName = existingConfig?.name ?? assistantId;

  const updated = deps.assistantConfig.update(assistantId, assistantName, {
    connection: {
      type: connectionType as "plugin" | "direct" | "rest",
      url: body.url,
      token: body.token,
      restUrl: body.restUrl,
      restToken: body.restToken,
    },
  });

  await deps.persistAssistantsData?.();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, connection: updated.connection }));
}

async function handleTestConnection(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  _deps: {
    assistantConfig: AssistantConfigStore;
  },
): Promise<void> {
  let body: {
    type?: string;
    url?: string;
    token?: string;
    restUrl?: string;
    restToken?: string;
  };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw);
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }

  const connectionType = body.type ?? "direct";

  try {
    if (connectionType === "rest") {
      const restUrl = body.restUrl;
      const restToken = body.restToken;
      if (!restUrl) {
        writeError(res, 400, "Missing REST URL", "INVALID_BODY");
        return;
      }

      const response = await fetch(`${restUrl}/v1/models`, {
        headers: restToken ? { Authorization: `Bearer ${restToken}` } : {},
      });

      if (response.ok) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            type: "rest",
            message: "REST API connection successful",
            agents: ["Available via REST (limited)"],
          }),
        );
      } else {
        writeError(
          res,
          400,
          `REST API error: ${response.status}`,
          "CONNECTION_FAILED",
        );
      }
      return;
    }

    const url = body.url;
    const token = body.token;
    if (!url) {
      writeError(res, 400, "Missing OpenClaw URL", "INVALID_BODY");
      return;
    }

    const { OpenClawAdapter } = await import("@aifc/client-openclaw-adapter");
    const adapter = new OpenClawAdapter({
      url,
      token: token ?? "",
      assistantId,
      requestTimeoutMs: 10000,
    });

    try {
      const hello = await adapter.connect();
      adapter.disconnect();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          type: "direct",
          message: "OpenClaw connection successful",
          hello: {
            protocol: hello.protocol,
            server: hello.server,
          },
        }),
      );
    } catch (err) {
      writeError(
        res,
        400,
        `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
        "CONNECTION_FAILED",
      );
    }
  } catch (err) {
    writeError(
      res,
      500,
      `Test failed: ${err instanceof Error ? err.message : String(err)}`,
      "INTERNAL_ERROR",
    );
  }
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleJsonBody(
  req: http.IncomingMessage,
  handler: (body: Record<string, unknown>) => Promise<unknown>,
  res: http.ServerResponse,
): Promise<void> {
  try {
    const bodyStr = await readRequestBody(req);
    const parsed = bodyStr ? (JSON.parse(bodyStr) as unknown) : {};
    const body =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const result = await handler(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (error instanceof TeamError) {
      res.writeHead(error.status, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: { code: error.code, message: msg },
        }),
      );
      return;
    }
    if (error instanceof ProjectError)
      return writeError(res, error.status, msg);
    console.error("[gateway] API error:", msg);
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: msg }));
  }
}

type AssistantConfigDeps = {
  devices: DeviceManager;
  sessions: ISessionStore;
  openClaw: OpenClawGatewayService;
  assistantConfig: AssistantConfigStore;
  trainingProgress: ITrainingProgressStore;
  trainingSessions: ITrainingSessionStore;
  hiddenIds: HiddenAssistantIds;
  delistedIds: DelistedAssistantIds;
  persistAssistantsData?: () => void | Promise<void>;
};

async function resolveAssistantById(
  deps: AssistantConfigDeps,
  id: string,
): Promise<{ id: string; name: string } | null> {
  const assistants = await getAssistantsListRaw({
    devices: deps.devices,
    openClaw: deps.openClaw,
  });
  const found = assistants.find((a) => a.id === id);
  return found ? { id: found.id, name: found.name } : null;
}

async function resolveAssistantWithProvider(
  deps: AssistantConfigDeps,
  id: string,
): Promise<{ id: string; name: string; provider: string } | null> {
  const assistants = await getAssistantsListRaw({
    devices: deps.devices,
    openClaw: deps.openClaw,
  });
  const found = assistants.find((a) => a.id === id);
  return found
    ? { id: found.id, name: found.name, provider: found.provider }
    : null;
}

async function handleGetAssistant(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const { assistants } = await getAssistantsList({
    devices: deps.devices,
    openClaw: deps.openClaw,
    hiddenIds: deps.hiddenIds,
    delistedIds: deps.delistedIds,
  });
  const found = assistants.find((a) => a.id === assistantId);
  if (!found) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(found));
}

async function handleDeleteAssistant(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const rawList = await getAssistantsListRaw({
    devices: deps.devices,
    openClaw: deps.openClaw,
  });
  const found = rawList.find((a) => a.id === assistantId);
  if (!found) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  deps.devices.remove(assistantId);
  deps.assistantConfig.delete(assistantId);
  deps.hiddenIds.add(assistantId);
  await deps.persistAssistantsData?.();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, id: assistantId }));
}

type PatchAssistantBody = { name?: string; isDelisted?: boolean };

async function handlePatchAssistant(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const { assistants } = await getAssistantsList({
    devices: deps.devices,
    openClaw: deps.openClaw,
    hiddenIds: deps.hiddenIds,
    delistedIds: deps.delistedIds,
  });
  const found = assistants.find((a) => a.id === assistantId);
  if (!found) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: PatchAssistantBody;
  try {
    const raw = await readRequestBody(req);
    body = (raw ? JSON.parse(raw) : {}) as PatchAssistantBody;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  if (body.name !== undefined && typeof body.name === "string") {
    const device = deps.devices.get(assistantId);
    if (device) {
      deps.devices.upsert({ ...device, name: body.name });
    }
  }
  if (body.isDelisted === true) {
    deps.delistedIds.add(assistantId);
  } else if (body.isDelisted === false) {
    deps.delistedIds.remove(assistantId);
  }
  await deps.persistAssistantsData?.();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, id: assistantId }));
}

function extractChatContent(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const obj = message as { content?: unknown; text?: unknown };
  if (typeof obj.text === "string") return obj.text;
  const content = obj.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        if (!entry || typeof entry !== "object") return "";
        const typed = entry as { type?: unknown; text?: unknown };
        return typed.type === "text" && typeof typed.text === "string"
          ? typed.text
          : "";
      })
      .join("");
  }
  return "";
}

async function handleGetAssistantConfig(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  const config = deps.assistantConfig.getOrDefault(
    assistant.id,
    assistant.name,
  );
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(config));
}

async function handlePatchAssistantConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: AssistantConfigPayload;
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as AssistantConfigPayload;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  deps.assistantConfig.update(assistant.id, assistant.name, body);
  await deps.persistAssistantsData?.();
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, id: assistant.id }));
}

// --- Training handlers ---

async function handleTrainingChatSend(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  if (!deps.openClaw.isEnabled()) {
    const status = await deps.openClaw.getStatus();
    writeError(
      res,
      503,
      status.connected ? "OpenClaw unavailable" : "OpenClaw not connected",
      "OPENCLAW_NOT_AVAILABLE",
    );
    return;
  }
  let body: { message?: string; sessionKey?: string };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  const message = typeof body?.message === "string" ? body.message : "";
  if (!message.trim()) {
    writeError(res, 400, "Missing or empty message", "INVALID_BODY");
    return;
  }
  const cfg = deps.assistantConfig.getOrDefault(assistant.id, assistant.name);
  const deny = contentViolatesDenyConstraints(message, cfg.constraints);
  if (deny.violated) {
    writeError(
      res,
      403,
      `Blocked by constraint: ${deny.rule}`,
      "CONSTRAINT_BLOCKED",
    );
    return;
  }
  const cost = costMonthlyLimitBlocks(cfg);
  if (cost.blocked) {
    writeError(
      res,
      429,
      cost.reason ?? "Monthly token limit reached",
      "COST_LIMIT",
    );
    return;
  }
  const sessionKey =
    typeof body?.sessionKey === "string" && body.sessionKey
      ? body.sessionKey
      : `training-${assistant.id}`;

  res.setTimeout(65_000, () => {
    if (!res.writableEnded) {
      res.destroy();
    }
  });

  try {
    const prefix = buildPersonaSystemPrefix(cfg);
    const augmented = prefix ? prefix + message : message;
    console.log("[training/chat/send] start", {
      assistantId,
      sessionKey,
      messageLen: message.length,
    });
    const rawMessage = await deps.openClaw.sendChatForTraining({
      sessionKey,
      message: augmented,
      idempotencyKey: undefined,
    });
    const content = extractChatContent(rawMessage);
    const usageDeltaM =
      estimateTokensM(augmented) + Math.max(estimateTokensM(content), 0.001);
    const used = cfg.costControl.tokenUsedThisMonthM ?? 0;
    deps.assistantConfig.update(assistant.id, assistant.name, {
      costControl: { tokenUsedThisMonthM: used + usageDeltaM },
    });
    await deps.persistAssistantsData?.();
    console.log("[training/chat/send] ok", {
      assistantId,
      contentLen: String(content).length,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ role: "assistant", content }));
  } catch (error) {
    const msg = error instanceof Error ? error.message : "OpenClaw chat failed";
    console.warn("[training/chat/send] failed", {
      assistantId,
      sessionKey,
      error: msg,
    });
    writeError(res, 502, msg, "OPENCLAW_CHAT_FAILED");
  }
}

async function handleTrainingTools(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  const tools = getAssistantTools(assistant.id, deps.assistantConfig);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(tools));
}

async function handleChatEvaluate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
  knowledgeUrl?: string,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: {
    messages?: Array<{ role: string; content: string }>;
    testPrompt?: string;
  };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  if (!body || (body.messages !== undefined && !Array.isArray(body.messages))) {
    writeError(res, 400, "Expected messages array", "INVALID_BODY");
    return;
  }
  let messages = body.messages ?? [];
  const testPrompt =
    typeof body.testPrompt === "string" ? body.testPrompt.trim() : "";
  const evalConfig = deps.assistantConfig.getOrDefault(
    assistant.id,
    assistant.name,
  );
  if (testPrompt) {
    const preDeny = contentViolatesDenyConstraints(
      testPrompt,
      evalConfig.constraints,
    );
    if (preDeny.violated) {
      writeError(
        res,
        403,
        `Blocked by constraint: ${preDeny.rule}`,
        "CONSTRAINT_BLOCKED",
      );
      return;
    }
  }
  if (testPrompt && deps.openClaw.isEnabled()) {
    const withProvider = await resolveAssistantWithProvider(deps, assistant.id);
    if (withProvider?.provider === "openclaw") {
      try {
        const tpPrefix = buildPersonaSystemPrefix(evalConfig);
        const augmentedPrompt = tpPrefix ? tpPrefix + testPrompt : testPrompt;
        const rawReply = await deps.openClaw.sendChatForTraining({
          sessionKey: `training-${assistant.id}`,
          message: augmentedPrompt,
          idempotencyKey: undefined,
        });
        const content = extractChatContent(rawReply);
        messages = [
          { role: "user", content: testPrompt },
          { role: "assistant", content },
        ];
      } catch {
        writeError(
          res,
          502,
          "Failed to get assistant reply",
          "OPENCLAW_CHAT_FAILED",
        );
        return;
      }
    }
  }
  const userBlob = messages
    .filter((m) => m?.role === "user" && typeof m.content === "string")
    .map((m) => m.content)
    .join("\n");
  const postDeny = contentViolatesDenyConstraints(
    userBlob,
    evalConfig.constraints,
  );
  if (postDeny.violated) {
    writeError(
      res,
      403,
      `Blocked by constraint: ${postDeny.rule}`,
      "CONSTRAINT_BLOCKED",
    );
    return;
  }
  const result = await evaluateChatWithKnowledgeService(assistant.id, evalConfig, { messages }, knowledgeUrl);
  await deps.trainingProgress.update(assistant.id, {
    chat: { score: result.score, lastEvaluatedAt: new Date().toISOString() },
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(result));
}

async function handleExecTest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
  assetsStore: IAssetsStore,
  tenantId: string,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: { toolId?: string; input?: unknown; schema?: unknown };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  const toolId = typeof body.toolId === "string" ? body.toolId : "";
  if (!toolId) {
    writeError(res, 400, "Missing toolId", "INVALID_BODY");
    return;
  }
  const execCfg = deps.assistantConfig.getOrDefault(
    assistant.id,
    assistant.name,
  );
  if (
    execCfg.tools.length > 0 &&
    !execCfg.tools.some((t) => t.id === toolId)
  ) {
    writeError(
      res,
      400,
      "Tool is not in this assistant's mounted tool list",
      "TOOL_NOT_MOUNTED",
    );
    return;
  }
  const tools = getAssistantTools(assistant.id, deps.assistantConfig);
  const result = await testAsset(assetsStore, tenantId, assistant.id, tools, { ...body, toolId });
  const progress = await deps.trainingProgress.getOrDefault(assistant.id);
  const toolResults = [
    ...(progress.exec.toolResults ?? []),
    {
      toolId: result.toolId,
      passed: result.passed,
      durationMs: result.durationMs,
      error: result.error ?? undefined,
    },
  ];
  const passed = toolResults.filter((r) => r.passed).length;
  await deps.trainingProgress.update(assistant.id, {
    exec: {
      passRate: Math.round((passed / toolResults.length) * 100),
      toolResults,
    },
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(result));
}

async function handleExecInject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
  tenantId: string,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: { toolId?: string; schema?: string; examples?: string[] };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  if (!body?.toolId || typeof body.toolId !== "string") {
    writeError(res, 400, "Missing toolId", "INVALID_BODY");
    return;
  }
  injectToolHints(assistant.id, {
    toolId: body.toolId,
    schema: body.schema,
    examples: body.examples,
  }, tenantId);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleTaskAnalyze(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: { taskDescription?: string; taskType?: "dev" | "data" | "audit" };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  const result = analyzeTask({
    taskDescription: body.taskDescription ?? "",
    taskType: body.taskType,
  });
  const progress = await deps.trainingProgress.getOrDefault(assistant.id);
  await deps.trainingProgress.update(assistant.id, {
    task: { analyzedCount: (progress.task.analyzedCount ?? 0) + 1 },
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(result));
}

async function handleTaskChain(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: {
    taskId?: string;
    subtasks?: Array<{ id: string; description: string }>;
  };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  const tools = getAssistantTools(assistant.id, deps.assistantConfig);
  const result = generateTaskChain(
    { taskId: body.taskId, subtasks: body.subtasks ?? [] },
    tools,
  );
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(result));
}

async function handleGetTrainingProgress(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  const progress = await deps.trainingProgress.getOrDefault(assistant.id);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      chat: progress.chat,
      exec: progress.exec,
      task: progress.task,
    }),
  );
}

async function handlePostTrainingProgress(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  let body: { chat?: object; exec?: object; task?: object };
  try {
    const raw = await readRequestBody(req);
    body = JSON.parse(raw) as typeof body;
  } catch {
    writeError(res, 400, "Invalid JSON body", "INVALID_BODY");
    return;
  }
  await deps.trainingProgress.update(assistant.id, body);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleAssistantTasks(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  const workspaceSessions = await deps.sessions.list();
  const tasks = workspaceSessions.map((s) => ({
    id: s.id,
    title: s.title,
    description: s.title,
    status: s.status === "active" ? "in_progress" : "idle",
  }));
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(tasks));
}

async function handleCreateTrainingSession(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  const record = await deps.trainingSessions.create(assistant.id);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ sessionId: record.id }));
}

async function handleGetTrainingSession(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  assistantId: string,
  sessionId: string,
  deps: AssistantConfigDeps,
): Promise<void> {
  const assistant = await resolveAssistantById(deps, assistantId);
  if (!assistant) {
    writeError(res, 404, "Assistant not found", "ASSISTANT_NOT_FOUND");
    return;
  }
  const session = await deps.trainingSessions.get(sessionId);
  if (!session || session.assistantId !== assistant.id) {
    writeError(res, 404, "Training session not found", "SESSION_NOT_FOUND");
    return;
  }
  const progress = await deps.trainingProgress.getOrDefault(assistant.id);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: session.id,
      assistantId: session.assistantId,
      createdAt: session.createdAt,
      progress: session.progress ?? progress,
    }),
  );
}
