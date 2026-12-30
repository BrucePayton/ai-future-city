import {
  normalizeEnterpriseRole,
  getPermissionsForRole,
  hasEnterprisePermission,
  type EnterprisePermission,
  type SsoProviderId,
  type AuthMeUser,
  type SsoExchangeRequest,
  type ListAuthProvidersResponse,
  type SsoExchangeResponse,
} from "@aifc/protocol";
import { createHmac, timingSafeEqual } from "node:crypto";
import type http from "node:http";

import { DEFAULT_TENANT_ID } from "../tenant-context.js";

export type AuthMode = "enforce" | "compat";

export const DEV_FALLBACK_JWT_SECRET =
  "aifc-dev-jwt-secret-do-not-use-in-production";

export const DEFAULT_CORS_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
] as const;

const DEFAULT_TENANT_ALIASES = new Set<string>([
  DEFAULT_TENANT_ID,
  "tenant-default",
  "default",
]);

let warnedMissingJwtSecret = false;

export interface JwtClaims {
  sub: string;
  userId: string;
  tenantId: string;
  role: string;
  iat: number;
  exp: number;
  [key: string]: unknown;
}

export interface AuthConfig {
  mode: AuthMode;
  jwtSecret: string;
  corsOrigins: string[];
  /** True when `AIFC_CORS_ORIGINS` was explicitly provided in env/options. */
  explicitCorsOrigins?: boolean;
  nodeEnv: string;
  nodeTokens?: Set<string>;
}

export interface RequestAuthContext {
  authenticated: boolean;
  sub: string | null;
  userId: string | null;
  tenantId: string;
  role: string | null;
  claims?: JwtClaims;
}

export function resolveAuthConfigFromEnv(
  overrides?: Partial<AuthConfig>,
): AuthConfig {
  const rawMode = (overrides?.mode ?? process.env.AIFC_AUTH_MODE ?? "compat")
    .toString()
    .trim()
    .toLowerCase();
  const mode: AuthMode = rawMode === "enforce" ? "enforce" : "compat";

  const envSecret = overrides?.jwtSecret ?? process.env.AIFC_JWT_SECRET?.trim();
  let jwtSecret = envSecret || "";
  if (!jwtSecret) {
    jwtSecret = DEV_FALLBACK_JWT_SECRET;
    if (!warnedMissingJwtSecret) {
      warnedMissingJwtSecret = true;
      console.warn(
        "[gateway:auth] AIFC_JWT_SECRET is not set; using development fallback secret.",
      );
    }
  }

  const rawCors = process.env.AIFC_CORS_ORIGINS;
  const explicitCorsOrigins =
    overrides?.explicitCorsOrigins ?? Boolean(rawCors && rawCors.trim());
  const parsedCors =
    overrides?.corsOrigins ??
    (rawCors && rawCors.trim()
      ? rawCors
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : [...DEFAULT_CORS_ORIGINS]);

  const corsOrigins =
    mode === "enforce"
      ? parsedCors.filter((origin) => origin !== "*")
      : parsedCors;

  const nodeTokens =
    overrides?.nodeTokens ??
    new Set(
      (process.env.AIFC_NODE_TOKENS ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );

  return {
    mode,
    jwtSecret,
    corsOrigins:
      corsOrigins.length > 0 ? corsOrigins : [...DEFAULT_CORS_ORIGINS],
    explicitCorsOrigins,
    nodeEnv: overrides?.nodeEnv ?? process.env.NODE_ENV ?? "development",
    nodeTokens,
  };
}

export function isDefaultTenantAlias(tenantId?: string | null): boolean {
  if (!tenantId) return true;
  return DEFAULT_TENANT_ALIASES.has(tenantId.trim());
}

export function isSameTenant(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return true;
  if (a === b) return true;
  return isDefaultTenantAlias(a) && isDefaultTenantAlias(b);
}

/**
 * Normalizes default tenant aliases (`"tenant-default"`, `"default"`) to the
 * canonical UUID `DEFAULT_TENANT_ID` so PostgreSQL `UUID` columns do not fail
 * with `22P02 invalid input syntax for type uuid`.
 */
export function resolvePgTenantId(tenantId?: string | null): string {
  if (!tenantId || isDefaultTenantAlias(tenantId)) {
    return DEFAULT_TENANT_ID;
  }
  return tenantId;
}

export function signJwtHs256(
  input: {
    sub?: string;
    userId?: string;
    tenantId?: string;
    role?: string;
    expiresInSec?: number;
    email?: string;
    displayName?: string;
    ssoProvider?: SsoProviderId;
    scope?: string;
    workspaceId?: string;
    projectId?: string;
  },
  secret: string,
): { token: string; claims: JwtClaims; expiresAt: number } {
  const userId =
    (input.userId ?? input.sub ?? "dev-user-001").trim() || "dev-user-001";
  const sub = (input.sub ?? userId).trim() || userId;
  const tenantId =
    (input.tenantId ?? DEFAULT_TENANT_ID).trim() || DEFAULT_TENANT_ID;
  const role = (input.role ?? "admin").trim() || "admin";
  const expiresInSec =
    typeof input.expiresInSec === "number" &&
    Number.isFinite(input.expiresInSec) &&
    input.expiresInSec > 0
      ? Math.floor(input.expiresInSec)
      : 86_400;

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + expiresInSec;

  const header = { alg: "HS256", typ: "JWT" };
  const claims: JwtClaims = {
    email: input.email,
    displayName: input.displayName,
    ssoProvider: input.ssoProvider,
    scope: input.scope,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sub,
    userId,
    tenantId,
    role,
    iat,
    exp,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString(
    "base64url",
  );
  const encodedPayload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createHmac("sha256", secret)
    .update(signingInput)
    .digest("base64url");

  return {
    token: `${signingInput}.${signature}`,
    claims,
    expiresAt: exp * 1000,
  };
}

export function verifyJwtHs256(
  token: string,
  secret: string,
  workspaceAllowed = false,
): { ok: true; claims: JwtClaims } | { ok: false; error: string } {
  if (!token || typeof token !== "string") {
    return { ok: false, error: "Missing token" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, error: "Malformed JWT" };
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(
      Buffer.from(encodedHeader, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "Invalid JWT header" };
  }

  if (header?.alg !== "HS256") {
    return { ok: false, error: "Unsupported JWT algorithm" };
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = createHmac("sha256", secret)
    .update(signingInput)
    .digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(encodedSignature, "base64url");
  } catch {
    return { ok: false, error: "Invalid JWT signature encoding" };
  }

  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
  ) {
    return { ok: false, error: "Invalid JWT signature" };
  }

  let rawClaims: Record<string, unknown>;
  try {
    rawClaims = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "Invalid JWT payload" };
  }

  if (
    !rawClaims ||
    (!workspaceAllowed &&
      (rawClaims.scope === "workspace_mcp" ||
        rawClaims.role === "workspace_mcp"))
  )
    return { ok: false, error: "Invalid token scope" };
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof rawClaims.exp === "number" && nowSec >= rawClaims.exp) {
    return { ok: false, error: "JWT has expired" };
  }

  const sub =
    typeof rawClaims.sub === "string" && rawClaims.sub.trim()
      ? rawClaims.sub.trim()
      : typeof rawClaims.userId === "string" && rawClaims.userId.trim()
        ? rawClaims.userId.trim()
        : "";
  if (!sub) {
    return { ok: false, error: "JWT missing subject claim" };
  }

  const userId =
    typeof rawClaims.userId === "string" && rawClaims.userId.trim()
      ? rawClaims.userId.trim()
      : sub;
  const tenantId =
    typeof rawClaims.tenantId === "string" && rawClaims.tenantId.trim()
      ? rawClaims.tenantId.trim()
      : DEFAULT_TENANT_ID;
  const role =
    typeof rawClaims.role === "string" && rawClaims.role.trim()
      ? rawClaims.role.trim()
      : "member";
  const iat = typeof rawClaims.iat === "number" ? rawClaims.iat : nowSec;
  const exp =
    typeof rawClaims.exp === "number" ? rawClaims.exp : nowSec + 86_400;

  return {
    ok: true,
    claims: {
      ...rawClaims,
      sub,
      userId,
      tenantId,
      role,
      iat,
      exp,
    },
  };
}

export function applyCorsHeaders(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: AuthConfig,
): void {
  const originHeader =
    typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Tenant-Id, X-Tenant-Slug, X-User-Id",
  );

  if (config.mode === "enforce") {
    const allowed = config.corsOrigins.filter((item) => item !== "*");
    if (originHeader && allowed.includes(originHeader)) {
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Vary", "Origin");
    } else if (!originHeader && allowed.length > 0) {
      res.setHeader("Access-Control-Allow-Origin", allowed[0]);
      res.setHeader("Vary", "Origin");
    }
    return;
  }

  // compat mode
  if (originHeader && config.corsOrigins.includes(originHeader)) {
    res.setHeader("Access-Control-Allow-Origin", originHeader);
    res.setHeader("Vary", "Origin");
  } else if (config.explicitCorsOrigins && !config.corsOrigins.includes("*")) {
    if (!originHeader && config.corsOrigins.length > 0) {
      res.setHeader("Access-Control-Allow-Origin", config.corsOrigins[0]);
      res.setHeader("Vary", "Origin");
    }
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
}

export function isAuthWhitelistedRoute(
  method: string | undefined,
  pathname: string,
): boolean {
  const upper = (method ?? "GET").toUpperCase();
  if (upper === "GET" && ["/metrics", "/api/auth/providers"].includes(pathname))
    return true;
  if (
    (upper === "GET" || upper === "POST") &&
    /^\/api\/im\/webhooks\/[^/]+$/.test(pathname)
  )
    return true;
  if (
    upper === "POST" &&
    (/^\/api\/(?:mcp\/workspaces\/[^/]+|connectors\/(?:webhook\/[^/]+|feishu\/(?:events|card-action)))$/.test(
      pathname,
    ) ||
      pathname === "/api/auth/sso/exchange")
  )
    return true;
  if (upper === "OPTIONS") return true;
  if (upper === "POST" && pathname === "/api/nodes/pair") return true;
  if (upper === "GET" && pathname === "/healthz") return true;
  if (upper === "POST" && pathname === "/api/auth/dev-token") return true;
  return false;
}

export function writeUnauthorized(
  res: http.ServerResponse,
  message = "Missing or invalid Authorization Bearer token",
): void {
  res.writeHead(401, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      ok: false,
      error: {
        code: "UNAUTHORIZED",
        message,
      },
    }),
  );
}

export function extractBearerToken(req: http.IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match && match[1].trim() ? match[1].trim() : null;
}

function extractHeaderString(
  req: http.IncomingMessage,
  name: string,
): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === "string" && val.trim()) return val.trim();
  if (Array.isArray(val) && val[0]?.trim()) return val[0].trim();
  return undefined;
}

/**
 * Authenticates an incoming HTTP request.
 * Returns `RequestAuthContext` if allowed to proceed, or `null` when a `401`
 * response has already been written in `enforce` mode.
 */
export function authenticateHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  config: AuthConfig,
  requireLogin = false,
): RequestAuthContext | null {
  const headerTenantId = extractHeaderString(req, "x-tenant-id");
  const headerUserId = extractHeaderString(req, "x-user-id") ?? null;

  if (isAuthWhitelistedRoute(req.method, pathname)) {
    return {
      authenticated: false,
      sub: headerUserId,
      userId: headerUserId,
      tenantId: headerTenantId ?? DEFAULT_TENANT_ID,
      role: null,
    };
  }

  const bearer = extractBearerToken(req);
  if (bearer) {
    const verified = verifyJwtHs256(bearer, config.jwtSecret);
    if (verified.ok) {
      return {
        authenticated: true,
        sub: verified.claims.sub,
        userId: verified.claims.userId,
        tenantId:
          verified.claims.tenantId || headerTenantId || DEFAULT_TENANT_ID,
        role: verified.claims.role,
        claims: verified.claims,
      };
    }
    if (requireLogin || verified.error === "Invalid token scope") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Invalid credentials" }));
      return null;
    }
    if (config.mode === "enforce") {
      writeUnauthorized(
        res,
        `Missing or invalid Authorization Bearer token (${verified.error})`,
      );
      return null;
    }
  } else if (requireLogin) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Authentication required" }));
    return null;
  } else if (config.mode === "enforce") {
    writeUnauthorized(res, "Missing or invalid Authorization Bearer token");
    return null;
  }

  return {
    authenticated: false,
    sub: headerUserId,
    userId: headerUserId,
    tenantId: headerTenantId ?? DEFAULT_TENANT_ID,
    role: null,
  };
}

/**
 * Validates a host registration token for `/ws/node-bridge` or `/ws/openclaw-inbound`.
 * Accepts pre-shared tokens in `validTokens` as well as valid HS256 JWTs signed with `jwtSecret`.
 */
export function verifyNodeToken(
  token: string,
  validTokens: Set<string>,
  jwtSecret?: string,
): { ok: true; tenantId?: string } | { ok: false; error: string } {
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Invalid or missing token" };
  }
  if (validTokens.has(trimmed)) {
    return { ok: true };
  }
  if (jwtSecret) {
    const verified = verifyJwtHs256(trimmed, jwtSecret);
    if (verified.ok) {
      return { ok: true, tenantId: verified.claims.tenantId };
    }
  }
  return { ok: false, error: "Invalid node token" };
}

export function requirePermission(
  reqAuth: RequestAuthContext,
  res: http.ServerResponse,
  config: AuthConfig,
  permission: EnterprisePermission,
) {
  if (!reqAuth.authenticated && config.mode === "compat") return true;
  if (hasEnterprisePermission(reqAuth.role, permission)) return true;
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      ok: false,
      error: {
        code: "FORBIDDEN_ROLE",
        message: `Role '${reqAuth.role ?? "anonymous"}' lacks required permission '${permission}'`,
      },
    }),
  );
  return false;
}

export function providers({
  mode,
  nodeEnv,
}: AuthConfig): ListAuthProvidersResponse {
  const env = process.env;
  return {
    ok: true,
    mode,
    nodeEnv,
    providers: [
      {
        id: "oidc",
        label: "Enterprise OIDC",
        enabled: true,
        authorizeUrl: env.AIFC_OIDC_AUTHORIZE_URL || "/login?provider=oidc",
        clientId: env.AIFC_OIDC_CLIENT_ID || "aifc-enterprise",
      },
      {
        id: "feishu",
        label: "Feishu Enterprise SSO",
        enabled: true,
        authorizeUrl: env.AIFC_FEISHU_AUTHORIZE_URL || "/login?provider=feishu",
        clientId: env.AIFC_FEISHU_APP_ID || "aifc-feishu",
      },
      {
        id: "dev_token",
        label: "Development Token",
        enabled:
          nodeEnv !== "production" || env.AIFC_ALLOW_DEV_TOKEN === "true",
      },
    ],
  };
}

export function authUser(
  ctx: Pick<RequestAuthContext, "userId" | "role" | "tenantId" | "claims">,
): AuthMeUser {
  const { claims, tenantId } = ctx,
    userId = ctx.userId ?? "anonymous",
    role = ctx.role ?? "anonymous";
  return {
    userId,
    tenantId,
    role,
    normalizedRole: normalizeEnterpriseRole(role),
    permissions: [...getPermissionsForRole(role)],
    displayName:
      typeof claims?.displayName === "string" ? claims.displayName : userId,
    email: typeof claims?.email === "string" ? claims.email : undefined,
    ssoProvider: claims?.ssoProvider as SsoProviderId | undefined,
  };
}

export async function exchangeSso(
  body: SsoExchangeRequest,
  config: AuthConfig,
): Promise<SsoExchangeResponse> {
  const { provider, code, idToken, redirectUri } = body,
    env = process.env;
  if (provider !== "oidc" && provider !== "feishu")
    throw Error("Invalid provider");
  const url =
    provider === "oidc"
      ? env.AIFC_OIDC_TOKEN_EXCHANGE_URL
      : env.AIFC_FEISHU_TOKEN_EXCHANGE_URL;
  let identity: Record<string, unknown>;
  if (idToken !== undefined) {
    const result = verifyJwtHs256(
      idToken,
      env.AIFC_SSO_CLIENT_SECRET || config.jwtSecret,
    );
    if (!result.ok) throw Error(result.error);
    identity = result.claims;
  } else {
    if (typeof code !== "string" || !code.trim()) throw Error("Missing code");
    if (url) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, redirectUri }),
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
      if (!response.ok) throw Error("Exchange failed");
      identity = (await response.json()) as Record<string, unknown>;
    } else {
      if (config.nodeEnv === "production" && code !== env.AIFC_SSO_SHARED_CODE)
        throw Error("Invalid code");
      identity = {
        userId:
          body.email ||
          provider +
            "-" +
            createHmac("sha256", config.jwtSecret)
              .update(code)
              .digest("hex")
              .slice(0, 16),
        email: body.email,
        tenantId: body.tenantId,
        displayName: body.displayName,
        role: body.requestedRole,
      };
    }
  }
  const userId = identity.userId ?? identity.sub;
  if (typeof userId !== "string" || !userId.trim())
    throw Error("Missing identity");
  const { claims, token, expiresAt } = signJwtHs256(
    {
      userId,
      role: normalizeEnterpriseRole(identity.role),
      ssoProvider: provider,
      tenantId:
        typeof identity.tenantId === "string"
          ? identity.tenantId
          : DEFAULT_TENANT_ID,
      email: typeof identity.email === "string" ? identity.email : undefined,
      displayName: String(identity.displayName || identity.name || userId),
    },
    config.jwtSecret,
  );
  return { ok: true, token, expiresAt, user: authUser({ ...claims, claims }) };
}

export function routePermission(
  method: string | undefined,
  path: string,
): EnterprisePermission | undefined {
  if (method === "GET") {
    if (
      /^\/api\/orchestration\/runs\/[^/]+\/(?:analysis|state-graph)$/.test(path)
    )
      return "metrics:read";
    if (
      path === "/api/im/channels" ||
      path === "/api/im/sessions" ||
      path === "/api/providers" ||
      /^\/api\/providers\/proxy-config\/[^/]+$/.test(path) ||
      /^\/api\/nodes\/[^/]+\/providers$/.test(path)
    )
      return "project:read";
  }
  if (method === "POST") {
    if (path === "/api/projects") return "project:write";
    if (
      path === "/api/im/channels" ||
      /^\/api\/im\/channels\/[^/]+\/(?:test|reconnect)$/.test(path) ||
      path === "/api/providers" ||
      /^\/api\/providers\/[^/]+\/(?:activate|health-check)$/.test(path)
    )
      return "project:write";
    if (path === "/api/nodes/pairing-codes") return "node:pair";
    if (/^\/api\/nodes\/[^/]+\/revoke$/.test(path)) return "node:revoke";
    if (
      /^\/api\/orchestration\/(runs(?:\/[^/]+\/(plan|dispatches))?|dispatches(?:\/[^/]+\/retry)?|scheduler\/tick)$/.test(
        path,
      ) ||
      path.endsWith("/git-credentials/mint")
    )
      return "run:dispatch";
    if (["/api/assets/mcp", "/api/assets/skills"].includes(path))
      return "asset:write";
  }
  if (
    ((method === "PATCH" || method === "PUT") &&
      (/^\/api\/projects\/[^/]+$/.test(path) ||
        /^\/api\/im\/channels\/[^/]+$/.test(path) ||
        /^\/api\/providers\/[^/]+$/.test(path))) ||
    (method === "PUT" &&
      (path === "/api/metrics/resource-usage/budget" ||
        path === "/api/providers/failover-queue" ||
        /^\/api\/providers\/proxy-config\/[^/]+$/.test(path)))
  )
    return "project:write";
  if (method === "DELETE") {
    if (/^\/api\/projects\/[^/]+$/.test(path)) return "project:delete";
    if (
      /^\/api\/im\/channels\/[^/]+$/.test(path) ||
      /^\/api\/providers\/[^/]+$/.test(path)
    )
      return "project:write";
  }
  if (method === "POST" || method === "DELETE") {
    if (/^\/api\/projects\/[^/]+\/artifacts(?:\/|$)/.test(path))
      return "artifact:write";
    if (/^\/api\/projects\/[^/]+\/hosted-workspaces(?:\/|$)/.test(path))
      return "workspace:hosted";
  }
}
