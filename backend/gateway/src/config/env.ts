import {
  LEGACY_OPENCLAW_INBOUND_WS_PATH,
  NODE_BRIDGE_WS_PATH,
} from "@aifc/protocol";

import {
  resolveAuthConfigFromEnv,
  type AuthConfig,
} from "../server/auth-middleware.js";

export type GatewayEnv = {
  port: number;
  wsPath: string;
  publicGatewayUrl?: string;
  nodeBridgeWsPath: string;
  /** PostgreSQL connection URL. When set, assistants and orchestration state are stored in PG. Otherwise defaults to SQLite. */
  databaseUrl?: string;
  orchestrationSqlitePath: string;
  experienceSqlitePath: string;
  metricsSqlitePath: string;
  knowledgeServiceUrl?: string;
  recommendationServiceUrl?: string;
  seedShowcase: boolean;
  nodeEnv: string;
  auth: AuthConfig;
  openClaw: {
    enabled: boolean;
    /** Connection mode: local, cloud, or hybrid (auto) */
    mode: "local" | "cloud" | "hybrid";
    /** Outbound: gateway connects to OpenClaw (OPENCLAW_LOCAL_URL + token) */
    url?: string;
    token?: string;
    /** Optional outbound: platform-persona OpenClaw for training (OPENCLAW_PLATFORM_URL + token) */
    platformUrl?: string;
    platformToken?: string;
    /** Inbound: OpenClaw/bridge connects to gateway (token only) */
    inboundToken?: string;
    inboundWsPath: string;
    assistantId: string;
    defaultAgentId: string;
    requestTimeoutMs: number;
    /** Cloud backend configuration */
    cloud?: {
      baseUrl: string;
      apiKey: string;
      organizationId?: string;
    };
  };
  payment: {
    enabled: boolean;
    /** Escrow contract address */
    escrowContractAddress?: string;
    /** Private key for contract interactions (platform operator) */
    escrowPrivateKey?: string;
    /** RPC URL for blockchain */
    escrowRpcUrl?: string;
    /** Default commission rate (0.1 = 10%) */
    defaultCommissionRate: number;
  };
};

export function loadGatewayEnv(): GatewayEnv {
  const hasOutbound = Boolean(
    process.env.OPENCLAW_LOCAL_URL && process.env.OPENCLAW_LOCAL_TOKEN,
  );
  const inboundToken =
    process.env.OPENCLAW_INBOUND_TOKEN ?? process.env.OPENCLAW_LOCAL_TOKEN;
  const auth = resolveAuthConfigFromEnv();
  const hasInbound =
    Boolean(inboundToken) || (auth.nodeTokens?.size ?? 0) > 0;

  // Check cloud mode configuration
  const cloudMode =
    process.env.AIFC_CLOUD_MODE === "true" ||
    process.env.AIFC_CLOUD_MODE === "1";
  const hasCloudConfig = Boolean(
    process.env.AIFC_API_KEY && process.env.AIFC_CLOUD_URL,
  );

  // Determine connection mode
  let mode: "local" | "cloud" | "hybrid" = "local";
  if (cloudMode && hasCloudConfig) {
    mode = "cloud";
  } else if (hasCloudConfig && hasOutbound) {
    mode = "hybrid";
  } else if (cloudMode) {
    mode = "cloud";
  }

  const paymentEnabled = Boolean(
    process.env.ESCROW_CONTRACT_ADDRESS &&
      process.env.ESCROW_PRIVATE_KEY &&
      process.env.ESCROW_RPC_URL,
  );

  const rawSeed = process.env.AIFC_SEED_SHOWCASE;
  const seedShowcase =
    rawSeed === undefined
      ? true
      : /^(1|true|yes)$/i.test(rawSeed.trim());

  return {
    port: Number.parseInt(
      process.env.PORT ?? process.env.AIFC_GATEWAY_PORT ?? "3001",
      10,
    ),
    databaseUrl: process.env.DATABASE_URL ?? undefined,
    wsPath: process.env.AIFC_GATEWAY_WS_PATH ?? "/ws",
    publicGatewayUrl: process.env.AIFC_PUBLIC_GATEWAY_URL,
    nodeBridgeWsPath:
      process.env.AIFC_NODE_BRIDGE_WS_PATH ?? NODE_BRIDGE_WS_PATH,
    orchestrationSqlitePath:
      process.env.AIFC_ORCHESTRATION_SQLITE_PATH ??
      "data/orchestration.sqlite",
    experienceSqlitePath:
      process.env.AIFC_EXPERIENCE_SQLITE_PATH ?? "data/experience.sqlite",
    metricsSqlitePath:
      process.env.AIFC_METRICS_SQLITE_PATH ?? "data/metrics.sqlite",
    knowledgeServiceUrl:
      process.env.AIFC_KNOWLEDGE_SERVICE_URL?.trim() || undefined,
    recommendationServiceUrl:
      process.env.AIFC_RECOMMENDATION_SERVICE_URL?.trim() || undefined,
    seedShowcase,
    nodeEnv: auth.nodeEnv,
    auth,
    openClaw: {
      enabled: hasOutbound || hasInbound || hasCloudConfig,
      mode,
      url: process.env.OPENCLAW_LOCAL_URL,
      token: process.env.OPENCLAW_LOCAL_TOKEN,
      platformUrl: process.env.OPENCLAW_PLATFORM_URL,
      platformToken: process.env.OPENCLAW_PLATFORM_TOKEN,
      inboundToken: inboundToken || undefined,
      inboundWsPath:
        process.env.OPENCLAW_INBOUND_WS_PATH ??
        process.env.AIFC_OPENCLAW_INBOUND_WS_PATH ??
        LEGACY_OPENCLAW_INBOUND_WS_PATH,
      assistantId: process.env.OPENCLAW_GATEWAY_ASSISTANT_ID ?? "aifc-gateway",
      defaultAgentId: process.env.OPENCLAW_LOCAL_AGENT_ID ?? "default",
      requestTimeoutMs: Number.parseInt(
        process.env.OPENCLAW_REQUEST_TIMEOUT_MS ?? "20000",
        10,
      ),
      cloud: hasCloudConfig
        ? {
            baseUrl: process.env.AIFC_CLOUD_URL!,
            apiKey: process.env.AIFC_API_KEY!,
            organizationId: process.env.AIFC_ORGANIZATION_ID,
          }
        : undefined,
    },
    payment: {
      enabled: paymentEnabled,
      escrowContractAddress: process.env.ESCROW_CONTRACT_ADDRESS,
      escrowPrivateKey: process.env.ESCROW_PRIVATE_KEY,
      escrowRpcUrl: process.env.ESCROW_RPC_URL,
      defaultCommissionRate: Number.parseFloat(
        process.env.DEFAULT_COMMISSION_RATE ?? "0.1",
      ),
    },
  };
}
