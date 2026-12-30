import { BotStore } from "./db/bot-store.js";
import { ImChannelStore } from "./db/im-channel-store.js";
import { ProjectSpaceStore } from "./db/project-space-store.js";
import { ProviderStore } from "./db/provider-store.js";
import { ImChannelManager } from "./im/manager.js";
import { ProviderRouterService } from "./services/provider-router.js";
import { AssistantConfigStore } from "./assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "./assistants/assistant-list-state.js";
import {
  loadAssistantsState,
  saveAssistantsState,
} from "./assistants/persistence.js";
import { OrchestrationRuntimeEngine } from "./collaboration/orchestrator.js";
import { loadGatewayEnv } from "./config/env.js";
import { loadLocalEnvFiles } from "./config/load-local-env.js";
import {
  PgAssetsStore,
  SqliteAssetsStore,
  type IAssetsStore,
} from "./db/assets-store.js";
import {
  createPgPool,
  ensureDefaultTenant,
  initSchema,
} from "./db/client.js";
import {
  PgExperienceStore,
  SqliteExperienceStore,
  type IExperienceStore,
} from "./db/experience-store.js";
import {
  PgMetricsStore,
  SqliteMetricsStore,
  type IMetricsStore,
} from "./db/metrics-store.js";
import {
  PgOrchestrationStore,
  SqliteOrchestrationStore,
  type IOrchestrationStore,
} from "./db/orchestration-store.js";
import {
  loadAssistantsStatePg,
  saveAssistantsStatePg,
} from "./db/persistence-pg.js";
import { openAssistantsSqlitePersistence } from "./db/persistence-sqlite.js";
import {
  createPgSessionStore,
  createPgTrainingProgressStore,
  createPgTrainingSessionStore,
} from "./db/stores-pg.js";
import { DeviceManager } from "./devices/device-manager.js";
import { InboundOpenClawRegistry } from "./openclaw/inbound-registry.js";
import { OpenClawGatewayService } from "./openclaw/service.js";
import { verifyJwtHs256 } from "./server/auth-middleware.js";
import { createHttpServer } from "./server/http-server.js";
import {
  attachNodeBridgeWs,
  NodeBridgeRegistry,
} from "./server/node-bridge-ws.js";
import { attachOpenClawInboundWs } from "./server/openclaw-inbound-ws.js";
import { attachGatewayWebSocketServer } from "./server/ws-server.js";
import { SessionStore } from "./sessions/session-store.js";
import { TrainingSessionStore } from "./training/training-session-store.js";
import { TrainingProgressStore } from "./training/training-store.js";

loadLocalEnvFiles();
const env = loadGatewayEnv();

const assistantsDataPath =
  process.env.AIFC_ASSISTANTS_DATA_PATH ?? "data/assistants.json";
const assistantsSqlitePath =
  process.env.AIFC_ASSISTANTS_SQLITE_PATH ?? "data/assistants.sqlite";
const assetsSqlitePath =
  process.env.AIFC_ASSETS_SQLITE_PATH ?? "data/assets.sqlite";
const useJsonAssistants = /^(1|true|yes)$/i.test(
  process.env.AIFC_ASSISTANTS_USE_JSON ?? "",
);

const devices = new DeviceManager([]);
const assistantConfig = new AssistantConfigStore();
const hiddenIds = new HiddenAssistantIds();
const delistedIds = new DelistedAssistantIds();

let pgPool: import("pg").Pool | null = null;
let assistantsSqlite: ReturnType<typeof openAssistantsSqlitePersistence> | null =
  null;
let orchestrationStore: IOrchestrationStore;
let assetsStore: IAssetsStore;
let experienceStore: IExperienceStore;
let metricsStore: IMetricsStore;

let sessions: import("./sessions/session-store.js").ISessionStore;
let trainingProgress: import("./training/training-store.js").ITrainingProgressStore;
let trainingSessions: import("./training/training-session-store.js").ITrainingSessionStore;

if (env.databaseUrl) {
  pgPool = createPgPool(env.databaseUrl);
  await initSchema(pgPool);
  await ensureDefaultTenant(pgPool);
  orchestrationStore = new PgOrchestrationStore(pgPool);
  await orchestrationStore.init();
  assetsStore = new PgAssetsStore(pgPool);
  await assetsStore.init();
  experienceStore = new PgExperienceStore(pgPool, {
    knowledgeServiceUrl: env.knowledgeServiceUrl,
  });
  await experienceStore.init();
  metricsStore = new PgMetricsStore(pgPool, {
    recommendationServiceUrl: env.recommendationServiceUrl,
  });
  await metricsStore.init();

  const loaded = await loadAssistantsStatePg(pgPool);
  if (loaded) {
    devices.loadFromSnapshot(loaded.devices);
    assistantConfig.loadFromSnapshot(loaded.configs);
    hiddenIds.loadFromSnapshot(loaded.hiddenIds);
    delistedIds.loadFromSnapshot(loaded.delistedIds);
  }
  const pgSessions = createPgSessionStore(pgPool);
  await pgSessions.seedDefaultIfEmpty();
  sessions = pgSessions;
  trainingProgress = createPgTrainingProgressStore(pgPool);
  trainingSessions = createPgTrainingSessionStore(pgPool);
  console.log(
    "[gateway] Using PostgreSQL for assistants, orchestration, and enterprise assets persistence",
  );
} else if (useJsonAssistants) {
  orchestrationStore = new SqliteOrchestrationStore(
    env.orchestrationSqlitePath,
  );
  await orchestrationStore.init();
  assetsStore = new SqliteAssetsStore(assetsSqlitePath);
  await assetsStore.init();
  experienceStore = new SqliteExperienceStore(env.experienceSqlitePath, {
    knowledgeServiceUrl: env.knowledgeServiceUrl,
  });
  await experienceStore.init();
  metricsStore = new SqliteMetricsStore(env.metricsSqlitePath, {
    recommendationServiceUrl: env.recommendationServiceUrl,
  });
  await metricsStore.init();

  const loaded = await loadAssistantsState(assistantsDataPath);
  if (loaded) {
    devices.loadFromSnapshot(loaded.devices);
    assistantConfig.loadFromSnapshot(loaded.configs);
    hiddenIds.loadFromSnapshot(loaded.hiddenIds);
    delistedIds.loadFromSnapshot(loaded.delistedIds);
  } else {
    devices.upsert({
      id: "local-openclaw-001",
      kind: "openclaw",
      status: "online",
      lastSeenAt: Date.now(),
    });
  }
  sessions = new SessionStore([
    { id: "workspace-demo", title: "Phase 0 demo workspace", status: "active" },
  ]);
  trainingProgress = new TrainingProgressStore();
  trainingSessions = new TrainingSessionStore();
  console.log(
    `[gateway] Using JSON assistants persistence (${assistantsDataPath}) and SQLite persistence (orchestration: ${env.orchestrationSqlitePath}, assets: ${assetsSqlitePath})`,
  );
} else {
  orchestrationStore = new SqliteOrchestrationStore(
    env.orchestrationSqlitePath,
  );
  await orchestrationStore.init();
  assetsStore = new SqliteAssetsStore(assetsSqlitePath);
  await assetsStore.init();
  experienceStore = new SqliteExperienceStore(env.experienceSqlitePath, {
    knowledgeServiceUrl: env.knowledgeServiceUrl,
  });
  await experienceStore.init();
  metricsStore = new SqliteMetricsStore(env.metricsSqlitePath, {
    recommendationServiceUrl: env.recommendationServiceUrl,
  });
  await metricsStore.init();

  assistantsSqlite = openAssistantsSqlitePersistence(assistantsSqlitePath, {
    jsonFallbackPath: assistantsDataPath,
  });
  const loaded = await assistantsSqlite.load();
  if (loaded) {
    devices.loadFromSnapshot(loaded.devices);
    assistantConfig.loadFromSnapshot(loaded.configs);
    hiddenIds.loadFromSnapshot(loaded.hiddenIds);
    delistedIds.loadFromSnapshot(loaded.delistedIds);
  } else {
    devices.upsert({
      id: "local-openclaw-001",
      kind: "openclaw",
      status: "online",
      lastSeenAt: Date.now(),
    });
  }
  sessions = new SessionStore([
    { id: "workspace-demo", title: "Phase 0 demo workspace", status: "active" },
  ]);
  trainingProgress = new TrainingProgressStore();
  trainingSessions = new TrainingSessionStore();
  console.log(
    `[gateway] Using SQLite persistence (assistants: ${assistantsSqlitePath}, orchestration: ${env.orchestrationSqlitePath}, assets: ${assetsSqlitePath})`,
  );
}

const inboundTokens = new Set<string>(env.auth.nodeTokens ?? []);
if (env.openClaw.inboundToken) inboundTokens.add(env.openClaw.inboundToken);
if (env.openClaw.token) inboundTokens.add(env.openClaw.token);

const openClawInboundRegistry = new InboundOpenClawRegistry(inboundTokens, {
  verifyToken: (token) => {
    const res = verifyJwtHs256(token, env.auth.jwtSecret);
    return res.ok ? { ok: true, tenantId: res.claims.tenantId } : { ok: false };
  },
  onConnectionClosed: (id) => {
    const existing = devices.get(id);
    devices.upsert({
      id,
      kind: "openclaw",
      status: "offline",
      lastSeenAt: Date.now(),
      name: existing?.name,
    });
  },
});

const projectSpaceStore = new ProjectSpaceStore(pgPool ?? env.orchestrationSqlitePath);
await projectSpaceStore.init();
const botStore = new BotStore(pgPool ?? env.orchestrationSqlitePath);
await botStore.init();
const imChannelStore = new ImChannelStore(pgPool ?? env.orchestrationSqlitePath);
await imChannelStore.init();
const providerStore = new ProviderStore(pgPool ?? env.orchestrationSqlitePath);
await providerStore.init();
const providerRouter = new ProviderRouterService({ store: providerStore });
const nodeBridge = new NodeBridgeRegistry({
  projectSpaceStore,
  validTokens: inboundTokens,
  jwtSecret: env.auth.jwtSecret,
  store: orchestrationStore,
  metricsStore,
  devices,
});
nodeBridge.onNodeProviderHealth((nodeId, tenantId, snapshots) => {
  providerRouter.recordNodeProviderHealth(nodeId, tenantId, snapshots);
});
nodeBridge.onNodeOffline((nodeId) => {
  providerRouter.clearNodeProviderHealth(nodeId);
});

const openClaw = new OpenClawGatewayService({
  ...env.openClaw,
  inboundRegistry: openClawInboundRegistry,
});

const snapshotAssistantsState = () => ({
  devices: devices.list(),
  configs: assistantConfig.list(),
  hiddenIds: hiddenIds.getAll(),
  delistedIds: delistedIds.getAll(),
});

const persistAssistantsData = pgPool
  ? () => saveAssistantsStatePg(pgPool!, snapshotAssistantsState())
  : assistantsSqlite
    ? () => assistantsSqlite!.save(snapshotAssistantsState())
    : () => saveAssistantsState(snapshotAssistantsState(), assistantsDataPath);

const orchestration = new OrchestrationRuntimeEngine({
  gatewayHttpUrl: env.publicGatewayUrl || `http://127.0.0.1:${env.port}`,
  botStore,
  projectSpaceStore,
  providerRouter,
  openClaw,
  assistantConfig,
  persistAssistantsData,
  store: orchestrationStore,
  assetsStore,
  experienceStore,
  metricsStore,
  nodeBridge,
  seedDefaultRun: env.seedShowcase,
  autoStartScheduler: true,
});
await orchestration.init();

const imChannelManager = new ImChannelManager({
  store: imChannelStore,
  engine: orchestration,
  projectSpaceStore,
  botStore,
  nodeBridge,
});
await imChannelManager.init();

const server = createHttpServer({
  botStore,
  projectSpaceStore,
  imChannelStore,
  imChannelManager,
  providerStore,
  providerRouter,
  publicGatewayUrl: env.publicGatewayUrl,
  nodeBridgeWsPath: env.nodeBridgeWsPath,
  devices,
  sessions,
  openClaw,
  assistantConfig,
  trainingProgress,
  trainingSessions,
  hiddenIds,
  delistedIds,
  orchestration,
  orchestrationStore,
  assetsStore,
  experienceStore,
  metricsStore,
  knowledgeServiceUrl: env.knowledgeServiceUrl,
  recommendationServiceUrl: env.recommendationServiceUrl,
  nodeBridge,
  auth: env.auth,
  persistAssistantsData,
  pool: pgPool || undefined,
});

attachGatewayWebSocketServer({
  server,
  path: env.wsPath,
  devices,
  sessions,
  openClaw,
  assistantConfig,
  hiddenIds,
  delistedIds,
  orchestration,
  auth: env.auth,
  persistAssistantsData,
});

attachNodeBridgeWs({
  server,
  path: env.nodeBridgeWsPath,
  registry: nodeBridge,
});

if (env.openClaw.inboundWsPath) {
  attachOpenClawInboundWs({
    server,
    path: env.openClaw.inboundWsPath,
    registry: openClawInboundRegistry,
    devices,
    hiddenIds,
    nodeBridge,
  });
}

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `\nPort ${env.port} is already in use. Either:\n` +
        `  1) Kill the process: kill $(lsof -ti :${env.port})\n` +
        `  2) Use another port: AIFC_GATEWAY_PORT=3002 pnpm dev:backend\n`,
    );
    process.exit(1);
  }
  throw err;
});

server.listen(env.port, () => {
  const inboundHint = env.openClaw.inboundWsPath
    ? `, OpenClaw inbound: ${env.openClaw.inboundWsPath}`
    : "";
  console.log(
    `AIFutureCity gateway listening on http://localhost:${env.port} (ws: ${env.wsPath}, node-bridge: ${env.nodeBridgeWsPath}${inboundHint}, auth: ${env.auth.mode})`,
  );
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await imChannelManager.shutdown();
  orchestration.dispose();
  nodeBridge.closeAll();
  openClawInboundRegistry.closeAll();
  await openClaw.disconnect();
  await orchestrationStore.close();
  imChannelStore.close();
  providerStore.close();
  botStore.close();
  projectSpaceStore.close();
  await assetsStore.close();
  await experienceStore.close();
  await metricsStore.close();
  if (pgPool) await pgPool.end();
  assistantsSqlite?.close();
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
