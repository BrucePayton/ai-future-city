# 前端 AI 助手对接契约

主前端（AIFutureCity-Web/Aifuturecity）对接本仓 `backend/gateway` 时，应使用下列 HTTP 与 WebSocket 接口替代 mock 数据。基础 URL 由环境变量提供。

**开发待办清单**（按任务拆分的具体步骤与验证项）见 [frontend-todo-checklist.md](./frontend-todo-checklist.md)。

---

## 基础 URL

| 环境变量（示例） | 说明 |
|------------------|------|
| `VITE_GATEWAY_HTTP_URL` | Vite 项目：网关 HTTP base（如 `http://localhost:3001`） |
| `NEXT_PUBLIC_GATEWAY_HTTP_URL` | Next.js 项目：同上 |
| `VITE_GATEWAY_WS_URL` / `NEXT_PUBLIC_GATEWAY_WS_URL` | WebSocket 完整 URL（如 `ws://localhost:3001/ws`） |

联调时通常为 `http://localhost:3001` 与 `ws://localhost:3001/ws`。

---

## HTTP 接口

### GET /healthz

**用途**：网关健康与 OpenClaw 连接状态（Dashboard 状态条）。

**请求**：无 body。

**响应**（200）：

```json
{
  "ok": true,
  "service": "gateway",
  "timestamp": 1234567890123,
  "openClaw": {
    "enabled": true,
    "connected": true,
    "source": "outbound",
    "url": "ws://localhost:18789",
    "platformConnected": true,
    "platformUrl": "ws://localhost:18790",
    "assistantId": "aifc-gateway",
    "defaultAgentId": "default",
    "hello": { ... }
  }
}
```

- `openClaw.connected`：OpenClaw 主连接是否已连接。
- `openClaw.source`：`"outbound"`（网关连 OpenClaw）或 `"inbound"`（OpenClaw 桥接连网关）。
- `openClaw.url`：主连接 WebSocket URL（通常 `ws://localhost:18789`，对应**个人本地助手**）。
- `openClaw.platformConnected`：平台配置 OpenClaw（18790）是否已连接；`true` 时训练场 chat 使用**平台配置助手**。
- `openClaw.platformUrl`：平台连接 URL（如 `ws://localhost:18790`）；仅当配置了 `OPENCLAW_PLATFORM_URL` 时存在。
- 若未配置或未连接，`openClaw.connected` 为 `false`，可能有 `openClaw.error`。

### 显示接入助手类型（个人本地 vs 平台配置）

前端可通过 `GET /healthz`、`GET /api/overview` 或 WebSocket RPC `openclaw.status` 获取 `openClaw` 对象，用于在状态条/训练场页面显示当前 chat 使用的助手类型：

| 条件 | 显示建议 | 说明 |
|------|----------|------|
| `openClaw.platformConnected === true` | **平台配置助手** | 训练场 chat 走平台 OpenClaw（18790），人格来自 `~/.aifuturecity` |
| `openClaw.platformConnected !== true` 且 `openClaw.connected === true` | **个人本地助手** | 训练场 chat 走主连接（18789），人格来自 `~/.openclaw` |
| `openClaw.connected === false` | **未连接** | OpenClaw 未连接，chat 不可用 |

**示例判断逻辑（TypeScript）：**

```ts
const oc = data.openClaw;
const assistantLabel =
  oc.platformConnected
    ? "平台配置助手"
    : oc.connected
      ? "个人本地助手"
      : "未连接";
const detail = oc.platformConnected && oc.platformUrl
  ? `${oc.url} (主) · ${oc.platformUrl} (平台)`
  : oc.url ?? "—";
```

---

### GET /api/assistants

**用途**：助手列表（设备 + OpenClaw 代理合并），与 WebSocket RPC `assistants.list` 同构。

**请求**：无 body。

**响应**（200）：

```json
{
  "assistants": [
    {
      "id": "local-openclaw-001",
      "name": "local-openclaw-001",
      "provider": "openclaw",
      "status": "online"
    },
    {
      "id": "my-pc-001",
      "name": "我的电脑",
      "provider": "pc",
      "status": "offline"
    }
  ]
}
```

**助手项类型**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | string | 唯一标识 |
| `name` | string | 展示名（可为 id） |
| `provider` | string | `openclaw` \| `sdk` \| `pc` \| `custom` |
| `status` | string | `online` \| `offline` |

**助手在线/离线状态与刷新**：助手的 `status` 由网关根据设备连接与 Inbound 心跳决定（如 Inbound 注册即 online，断开即 offline）。前端应通过 **定时拉取** `GET /api/assistants` 或 `GET /healthz`，或建立 WebSocket 后通过 `assistants.list` / `health` RPC 获取最新状态，以保持列表与状态条与实例连接实时一致；仅加载一次而不刷新会导致接入后仍显示离线。

---

### POST /api/assistants/register

**用途**：登记新助手（如助手注册向导提交）。

**请求**：`Content-Type: application/json`

```json
{
  "id": "my-pc-001",
  "name": "我的电脑",
  "kind": "pc"
}
```

- `id`：必填。
- `name`：可选。
- `kind`：可选，`pc` | `sdk` | `custom` | `openclaw`，默认 `pc`。若助手将由 OpenClaw Inbound 使用，可传 `kind: "openclaw"`。

**响应**（200）：

```json
{
  "ok": true,
  "id": "my-pc-001"
}
```

**错误**（400）：body 无效或缺少 `id` 时返回 `{ "ok": false, "error": "..." }`。

---

### 助手配置（编辑配置功能）

为使前端「编辑配置」持久化并生效，后端需实现以下接口，详见 [backend-assistant-config-todo.md](./backend-assistant-config-todo.md)：

| 方法/路径 | 说明 |
|-----------|------|
| `GET /api/assistants/:id/config` | 获取助手配置（Persona、Tools、Constraints、CostControl） |
| `PATCH /api/assistants/:id/config` | 更新助手配置 |

前端已预留 `getAssistantConfig(id)`、`updateAssistantConfig(id, body)` 客户端方法，后端就绪后即可对接。

---

### 训练场 API

训练场相关接口已实现，详见 [backend-training-todo.md](./backend-training-todo.md)。前端工程对接说明见 AIFutureCity-Web 仓库 `docs/training-api-integration.md`。

| 方法/路径 | 说明 |
|-----------|------|
| `POST /api/assistants/:id/training/chat/send` | 训练场对话：发送消息并获取助手回复（TC，仅 OpenClaw 助手）。可能需等待较长时间（最多约 60s）；建议前端设置请求超时 ≥65s 并提示「等待回复中…」 |
| `GET /api/assistants/:id/tools` | 获取助手工具清单（B3） |
| `POST /api/assistants/:id/training/chat/evaluate` | 聊天能力评估（B1） |
| `POST /api/assistants/:id/training/exec/test` | 工具测试执行（B4） |
| `POST /api/assistants/:id/training/exec/inject` | 工具调用灌输（B5） |
| `POST /api/assistants/:id/training/task/analyze` | 任务理解与拆解（B7） |
| `POST /api/assistants/:id/training/task/chain` | 工具调用链生成（B8） |
| `GET /api/assistants/:id/training/progress` | 获取训练进度（B10） |
| `POST /api/assistants/:id/training/progress` | 更新训练进度（B10） |
| `GET /api/assistants/:id/tasks` | 助手关联任务列表（B9） |
| `POST /api/assistants/:id/training/sessions` | 创建训练会话（B11） |
| `GET /api/assistants/:id/training/sessions/:sessionId` | 获取训练会话详情（B11） |

---

### GET /api/overview

**用途**：概览（设备列表、会话列表、OpenClaw 状态），可用于调试或概览页。

**响应**（200）：

```json
{
  "devices": [ { "id", "kind", "status", "lastSeenAt", "name?" } ],
  "sessions": [ { "id", "title", "status" } ],
  "openClaw": { /* 同 /healthz 中的 openClaw */ }
}
```

---

### GET /api/openclaw/agents

**用途**：OpenClaw 侧原始代理列表（可选）。

**响应**（200）：由 OpenClaw 返回的原始结构（如 `{ agents: [...] }`）。若 OpenClaw 未连接可能 500。

---

## WebSocket RPC

**连接**：`${GATEWAY_WS_URL}`，默认 `ws://localhost:3001/ws`。

**协议**：JSON-RPC 风格。请求帧：`{ "type": "req", "id": "<string>", "method": "<method>", "params": <object> }`。响应帧：`{ "type": "res", "id": "<string>", "ok": true|false, "result"?: <object>, "error"?: { "code", "message" } }`。

**首次握手**：连接后先发送 `connect`，可选带 `params.device` 上报本机设备（见 [onboarding-manual.md](./onboarding-manual.md) 四、方式 B）。

### 与 AI 助手相关的 RPC 方法

| 方法 | 说明 | 参数示例 | 返回/说明 |
|------|------|----------|------------|
| `connect` | 握手，建立连接 | `{}` 或 `{ device: { id, name?, kind? } }` | 返回 `hello-ok` 与 `features.methods` |
| `health` | 系统健康（含设备数、OpenClaw 状态） | `{}` | `{ ok, devicesOnline, timestamp, openClaw }` |
| `devices.list` | 设备列表 | `{}` | `{ devices: [...] }` |
| `assistants.list` | 助手列表（与 GET /api/assistants 同构） | `{}` | `{ assistants: [...] }` |
| `assistants.register` | 登记助手 | `{ id, name?, kind? }` | `{ ok: true, id }` |
| `openclaw.status` | OpenClaw 状态 | `{}` | 同 /healthz 中的 openClaw |
| `openclaw.agents.list` | OpenClaw 代理列表 | `{}` | 原始 agents 列表 |
| `tasks.dispatch` | 派发任务（与 OpenClaw 解耦的聚合入口） | `{ prompt, workspaceId?, assistantId?, taskId?, taskPrice? }` | 成功：`{ accepted: true, provider, dispatch? \| plan? }`。策略拒绝：`{ accepted: false, provider: "policy", code, error }`（`code` 如 `CONSTRAINT_BLOCKED`、`COST_LIMIT`、`PRICE_TOO_LOW`）。 |
| `openclaw.tasks.dispatch` | 直连 OpenClaw 派发 | 同上 + `taskPrice?` | 成功为 OpenClaw 返回体；若触发助手策略（约束 / 月度 Token / 最低价）则 WS 返回 `ok: false`，`message` 以 `CONSTRAINT_BLOCKED:`、`COST_LIMIT:`、`PRICE_TOO_LOW:` 开头。 |
| `openclaw.chat.send` | 发送聊天 | `{ sessionKey?, message?, idempotencyKey?, usePlatformPersona?, assistantId?, taskPrice? }` | 流式结果通过 event 回传。`sessionKey` 以 `training-` 开头时从后缀解析 `assistantId`；亦可显式传 `assistantId`。若配置了 Persona，会前缀到 message。策略拒绝时同 `openclaw.tasks.dispatch`。传 `usePlatformPersona: true` 或 `sessionKey` 以 `training-` 开头时，使用平台人格 OpenClaw（18790）；否则使用主连接（18789）。 |
| `workspace.list` | 工作区列表 | `{}` | `{ workspaces: [...] }` |
| `tools.list` | 平台工具列表 | `{}` | `{ tools: [...] }` |
| `orchestration.runs.list` | 编排批次列表（Run + Task DAG + Dispatch + Mailbox + NeedsYou） | `{ workspaceId? }` | `{ runs: OrchestrationRunSnapshot[] }`（同 `GET /api/orchestration/runs`） |
| `orchestration.runs.get` | 获取单次编排快照 | `{ runId }` | `OrchestrationRunSnapshot`（同 `GET /api/orchestration/runs/:runId`） |
| `orchestration.runs.create` | 新建 DAG 编排批次 | `{ title, goal?, workspaceId?, repository?, baseBranch?, tasks? }` | `OrchestrationRunSnapshot`（同 `POST /api/orchestration/runs`） |
| `orchestration.dispatches.start` | 分配 Worktree 租约并启动异构 Worker | `{ runId, taskId, nodeId?, agentDialect?, effort?, worktreeMode?, hostPlacement?, keepOpen? }` | `{ dispatch, snapshot }`（同 `POST /api/orchestration/runs/:runId/dispatches`） |
| `orchestration.dispatches.done` | 提交自证回执结算任务（门禁失败禁止标记 settled，通过则自动蒸馏 `MEMORY.md`） | `{ dispatchId, commitSha, gateCommand, gatePassed, summary, memoryRuleExtracted? }` | `OrchestrationRunSnapshot`（同 `POST /api/orchestration/dispatches/:dispatchId/done`） |
| `orchestration.dispatches.escalate` | 存活感知异常升级（区分 `lost` 存活未知防双写 vs `exited` 确认退出） | `{ dispatchId, stopReason: "exited" \| "lost" \| "policy_blocked", detail }` | `OrchestrationRunSnapshot`（同 `POST /api/orchestration/dispatches/:dispatchId/escalate`） |
| `orchestration.dispatches.retry` | 安全重派（当 `liveness === "unverifiable"` 时默认拒绝重放） | `{ dispatchId, forceAfterHumanLivenessConfirm? }` | `{ dispatch, snapshot }`（同 `POST /api/orchestration/dispatches/:dispatchId/retry`） |
| `orchestration.mail.send` | 发送反应式唤醒信箱帧（`status` 不唤醒且受 24h Mail Hold 锁保护；向 `closed` Worker 发信自动原址复活） | `{ runId, dispatchId?, from?, to?, type, subject?, body }` | `{ mail, snapshot }`（同 `POST /api/orchestration/mail`） |
| `orchestration.mail.reply` | 回复 `Needs You` 决策门禁并释放 24h Mail Hold 唤醒 Worker | `{ mailId, body, from? }` | `{ mail, snapshot }`（同 `POST /api/orchestration/mail/:mailId/reply`） |
| `orchestration.needsYou.list` | 查询全局待人工决策门禁队列 | `{ status?: "open" \| "resolved" }` | `{ items: NeedsYouItem[] }`（同 `GET /api/orchestration/needs-you`） |

派发与聊天会按助手配置**预填 Persona**、校验 **constraints（deny 规则）**、**月度 Token 上限**（`monthlyTokenLimitM` vs `tokenUsedThisMonthM`，成功后粗估累加用量），以及可选的 **`taskPrice` vs `minAcceptPrice`**。

---

## P0 锁定契约：统一鉴权、多租户与 CORS

> **单一事实源（SSOT）**：跨仓协议类型统一由 `@aifc/protocol`（`packages/protocol/src/index.ts` 及 `packages/protocol/src/node-bridge.ts`）导出，供 `@aifc/backend-gateway`、`OCRA/orca`（`orca aifc bridge`）与主前端 `AIFutureCity-Web/Aifuturecity` 共享对齐。

### 1. 网关鉴权与 CORS 环境变量

| 环境变量 | 默认值 / 取值 | 契约说明 |
| :--- | :--- | :--- |
| `AIFC_AUTH_MODE` | `compat`（可选 `enforce` \| `compat`） | `compat`：本地开发向后兼容（未带 Token 时回退默认租户）；`enforce`：生产环境与 B 类安全验收强制验签，缺失或非法 JWT 一律返回 `401` |
| `AIFC_JWT_SECRET` | 开发态内置回退密钥；生产必填 | HS256 JWT 签发与验签密钥 |
| `AIFC_NODE_TOKENS` | 逗号分隔字符串 | 允许接入 `/ws/node-bridge` 与 `/ws/openclaw-inbound` 的宿主机预共享注册 Token 列表 |
| `AIFC_CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | 逗号分隔的允许跨域源白名单；**`AIFC_AUTH_MODE=enforce` 模式下严禁返回 `*`**。允许请求头包含 `Content-Type, Authorization, X-Tenant-Id` |

### 2. 请求头与免鉴权白名单

- **标准业务请求头**：
  - `Authorization: Bearer <jwt>`（JWT Payload 至少含 `sub`/`userId`、`tenantId`、`iat`、`exp`）
  - `X-Tenant-Id: <tenantId>`（可选；当 JWT 已包含 `tenantId` 时优先取 JWT 声明，`compat` 模式下可由 `X-Tenant-Id` 指定租户上下文）
- **免鉴权白名单（仅限以下路由）**：
  1. `GET /healthz`
  2. `OPTIONS *`（CORS 预检）
  3. `POST /api/auth/dev-token`（**仅非生产环境 `NODE_ENV !== "production"` 可用**，用于本地联调与自动化验收签发测试 JWT；生产环境固定返回 `403`）

### 3. 开发态签发 Token：`POST /api/auth/dev-token`

**请求**（`Content-Type: application/json`，字段均可选）：

```json
{
  "userId": "dev-user-001",
  "tenantId": "tenant-default",
  "role": "admin",
  "expiresInSec": 86400
}
```

**响应**（200）：

```json
{
  "ok": true,
  "token": "<hs256-jwt>",
  "userId": "dev-user-001",
  "tenantId": "tenant-default",
  "expiresAt": 1734480000000
}
```

### 4. 鉴权失败统一错误结构（HTTP `401`）

当 `AIFC_AUTH_MODE=enforce` 且请求未携带合法 `Authorization: Bearer <jwt>`（或 Token 过期/签名不匹配）时，网关统一返回：

```json
{
  "ok": false,
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Missing or invalid Authorization Bearer token"
  }
}
```

---

## P0 锁定契约：HTTP 路由 Query 参数与子路径规范

### 1. 网关统一 URL 解析强制规范

网关 `http-server.ts` 入口统一使用标准 `URL` 解析：

```ts
const urlObj = new URL(req.url ?? "/", "http://localhost");
const pathname = urlObj.pathname;
const query = urlObj.searchParams;
```

- **禁止**对原始 `req.url` 使用 `===` 或带 `$` 锚点的正则匹配（避免携带 `?key=value` 时误返 `404`）。
- **禁止**在任何 `GET` 路由中调用 `handleJsonBody(req, ...)` 读取请求体，所有 `GET` 过滤与分页参数一律从 `query`（`URLSearchParams`）读取。

### 2. 16 处修复路由与 Query / Body 参数契约清单

| 序号 | 路由 (`pathname`) | Method | 参数来源与字段契约（修复后锁定行为） | 修复前 404 / 失败根因 |
| :---: | :--- | :---: | :--- | :--- |
| 1 | `/api/skills` | `GET` | `query`: `category?, status?, search?, sortBy?, limit?, offset?`（数值参数自动转为 `number`） | 原用 `req.url === "/api/skills"` 且在 `GET` 中读 JSON body，带 query 必 `404` |
| 2 | `/api/tasks` | `GET` | `query`: `tenantId?, status?, limit?, offset?` | 原用 `req.url === "/api/tasks"`，带 query 必 `404` 且忽略过滤参数 |
| 3 | `/api/tasks/available` | `GET` | `query`: `tenantId?, limit?` | 原用 `req.url === "/api/tasks/available"`，带 query 必 `404` |
| 4 | `/api/tasks/:id/claim` | `POST` | `pathname` 独立正则 `^/api/tasks/([^/]+)/claim$` + JSON body (`{ userId, assistantId?, ... }`) | 原在 `^/api/tasks/([a-f0-9-]+)$` 匹配成功后判 `endsWith("/claim")`，分支恒假必 `404` |
| 5 | `/api/tasks/:id/assign` | `POST` | `pathname` 独立正则 `^/api/tasks/([^/]+)/assign$` + JSON body | 同上，正则 `$` 锚点导致死分支必 `404` |
| 6 | `/api/tasks/:id/match` | `POST` | `pathname` 独立正则 `^/api/tasks/([^/]+)/match$` + JSON body | 同上，正则 `$` 锚点导致死分支必 `404` |
| 7 | `/api/tenants/:id/openclaw` | `POST` | `pathname` 独立正则 `^/api/tenants/([^/]+)/openclaw$` + JSON body | 原在 `tenantByIdMatch`（带 `$`）内判 `endsWith("/openclaw")`，分支恒假必 `404` |
| 8 | `/api/teams` | `GET` | `query`: `tenantId?, userId` | 原用 `req.url === "/api/teams"` 且调 `handleJsonBody` |
| 9 | `/api/teams/:id/transfer` | `POST` | `pathname` 独立正则 `^/api/teams/([^/]+)/transfer$` + JSON body (`{ currentOwnerId, newOwnerId }`) | 原在 `teamByIdMatch`（带 `$`）内判 `endsWith("/transfer")`，分支恒假必 `404` |
| 10 | `/api/queue` | `GET` | `query`: `tenantId?, status?, limit? (默认 20), offset? (默认 0)` | 原用 `req.url === "/api/queue"` 且调 `handleJsonBody`，带 query 必 `404` |
| 11 | `/api/queue/stats` | `GET` | `query`: `tenantId?` | 原用 `req.url === "/api/queue/stats"` 且调 `handleJsonBody` |
| 12 | `/api/cluster/instances` | `GET` | `query`: `tenantId?, status?` | 原用 `req.url === "/api/cluster/instances"` 且调 `handleJsonBody`，带 query 必 `404` |
| 13 | `/api/cluster/instances/:id/heartbeat` | `POST` | `pathname` 独立正则 `^/api/cluster/instances/([^/]+)/heartbeat$`（允许空 body 或 `{}`） | 原在 `clusterInstanceMatch`（带 `$`）内判 `endsWith("/heartbeat")`，分支恒假必 `404` |
| 14 | `/api/cluster/instances/:id/load` | `POST` | `pathname` 独立正则 `^/api/cluster/instances/([^/]+)/load$` + JSON body (`{ load: number }`) | 同上，正则 `$` 锚点导致死分支必 `404` |
| 15 | `/api/cluster/stats` | `GET` | `query`: `tenantId?` | 原用 `req.url === "/api/cluster/stats"` 且调 `handleJsonBody` |
| 16 | `/api/cluster/available` | `GET` | `query`: `tenantId?` | 原用 `req.url === "/api/cluster/available"` 且调 `handleJsonBody` |

> **补充一致性约束**：子任务相关路由 `POST /api/subtasks/:id/assign`、`POST /api/subtasks/:id/complete` 与 `GET /api/my/subtasks?userId=...&status=...` 同样遵循上述独立 `pathname` 正则与 `searchParams` 解析规范。对于带 `tenantId?` 的查询接口，若 query 未显式传 `tenantId`，默认取当前鉴权上下文的 `tenantId`。

---

## P0 锁定契约：宿主机节点列表（`GET /api/nodes`）与 `/ws/node-bridge` 协议

### 1. `GET /api/nodes`（查询在线/已登记执行宿主机节点）

**用途**：主前端 `ClusterPage` 与 `Workspace` 派单弹窗查询已通过 `/ws/node-bridge`（或兼容入口 `/ws/openclaw-inbound`）注册的 Orca / OpenClaw 多终端执行节点。

**Query 参数**：
- `tenantId`（可选）：按租户过滤；未传时取鉴权上下文 `tenantId`。
- `status`（可选）：按状态过滤，取值 `"idle" | "busy" | "draining" | "offline"`。

**响应**（200，`ListNodesResponse`）：

```json
{
  "ok": true,
  "nodes": [
    {
      "nodeId": "orca-macbook-a",
      "tenantId": "tenant-default",
      "hostType": "orca",
      "hostname": "MacBook-Pro.local",
      "status": "idle",
      "activeSlots": 0,
      "maxSlots": 4,
      "capabilities": {
        "dialects": ["gemini", "codex", "claude-code", "deepseek-harness"],
        "supportsWorktree": true,
        "sandboxBackends": ["seatbelt", "process-guarded"],
        "maxConcurrentSlots": 4
      },
      "repoRoots": [
        "/Users/aiassistant/Projects/MyProjects/AIFutureCity/ai-future-city"
      ],
      "lastHeartbeatAt": 1734393600000,
      "connected": true
    }
  ]
}
```

### 2. `/ws/node-bridge` 多连接双向协议帧摘要

完整 TypeScript 定义与类型守卫见 `@aifc/protocol` 中的 `packages/protocol/src/node-bridge.ts`。

#### 连接池与向后兼容规则
- **多节点并存**：网关按 `nodeId` 维护多连接池 `Map<string, ManagedNodeConnection>`，不同 `nodeId`（如 `node-a` 与 `node-b`）同时在线互不踢出；仅当**相同 `nodeId`** 重新发起注册时才替换其旧连接。
- **旧入口兼容**：保留 `/ws/openclaw-inbound`，底层复用同一 `NodeConnectionPool`（映射为 `hostType: "openclaw"`）。
- **心跳与失联巡检**：宿主机默认每 `30s`（`NODE_HEARTBEAT_INTERVAL_MS`）上报一次 `node.heartbeat`；网关每 `15s` 巡检一次，超过 `60s`（`NODE_HEARTBEAT_TIMEOUT_MS`）未收到 `ping/pong` 或 `node.heartbeat` 的节点自动置为 `offline`，并将其名下活跃 Dispatch 的 `liveness` 置为 `"unverifiable"`。

#### 节点 ↔ 网关握手与心跳帧
- **网关 → 节点就绪帧**（`NodeBridgeReadyFrame`）：
  `{ "type": "event", "event": "node.bridge.ready", "data": { "message": "...", "heartbeatIntervalMs": 30000, "heartbeatTimeoutMs": 60000 } }`
- **节点 → 网关注册帧**（`NodeRegisterFrame`）：
  `{ "type": "node.register", "token": "<AIFC_NODE_TOKEN>", "nodeId": "orca-node-a", "tenantId"?: "...", "hostType": "orca", "hostname": "...", "repoRoots": ["/abs/repo"], "capabilities": { "dialects": [...], "supportsWorktree": true, "sandboxBackends": ["seatbelt"], "maxConcurrentSlots": 4 } }`
- **网关 → 节点注册确认 / 拒绝**：
  - 成功（`NodeRegisterOkFrame`）：`{ "type": "node.register_ok", "nodeId": "orca-node-a", "tenantId": "tenant-default", "registeredAt": 1734393600000, "heartbeatIntervalMs": 30000 }`
  - 失败（`NodeRegisterErrorFrame`）：`{ "type": "node.register_error", "code": "UNAUTHORIZED", "error": "Invalid node token" }`（随后关闭连接）
- **节点 → 网关周期心跳帧**（`NodeHeartbeatFrame`）：
  `{ "type": "node.heartbeat", "nodeId": "orca-node-a", "activeSlots": 1, "maxSlots": 4, "status": "busy", "timestamp": 1734393630000 }`

#### 网关 → 节点双向 RPC（`NodeRpcRequestFrame` / `NodeRpcResponseFrame`）
- 请求统一格式：`{ "type": "req", "id": "<uuid>", "method": "<NodeRpcMethod>", "params": { ... } }`
- 响应统一格式：`{ "type": "res", "id": "<uuid>", "ok": true, "result": { ... } }` 或 `{ "type": "res", "id": "<uuid>", "ok": false, "error": { "code": "...", "message": "..." } }`

| `method` (`NodeRpcMethod`) | `params` 核心字段 | `result` 返回结构 | 说明 |
| :--- | :--- | :--- | :--- |
| `worktree.provision` | `{ dispatchId, repoRoot, baseRef, branchName, mode }` | `{ worktreePath, branchName, headSha }` | 校验 `repoRoot` 在节点白名单内并创建物理 Git Worktree |
| `dispatch.execute` | `{ dispatchId, runId, taskId, worktreePath, dialect, prompt, command?, gateCommand?, effort?, sandboxPolicy }` | `{ accepted: true, sessionId }` | 在 `SandboxPolicy`（默认禁止读 `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`，仅允许写 `[worktreePath, "/tmp"]`，拦截高危命令，超时 `900000ms`）下启动受控子进程 |
| `dispatch.cancel` | `{ dispatchId, reason }` | `{ cancelled: boolean }` | 终止指定 Dispatch 的正在运行进程组 |
| `dispatch.probe` | `{ dispatchId }` | `{ liveness: "verified_alive" \| "confirmed_exited" \| "unverifiable" }` | 存活探测，支撑安全重派防双写 |
| `worktree.cleanup` | `{ repoRoot, worktreePath, branchName, force? }` | `{ cleaned: boolean }` | 任务结算或放弃后物理清理 Worktree 与临时分支 |

#### 节点 → 网关异步执行事件（`NodeEventFrame`）
格式：`{ "type": "event", "event": "<NodeEventName>", "data": { ... } }`

| `event` (`NodeEventName`) | `data` 载荷结构 | 触发时机与网关处理 |
| :--- | :--- | :--- |
| `dispatch.log` | `{ dispatchId, runId, taskId?, nodeId?, stream: "stdout" \| "stderr", chunk, seq, ts }` | 执行期间实时切片上报标准输出/错误流；网关实时转发至前端 `/ws` 订阅端并更新 `lastOutputSnippet` |
| `dispatch.needs_you` | `{ dispatchId, runId, taskId, question, options?, title? }` | Worker 遇到阻塞问题请求人工决策；网关自动落盘 `NeedsYouItem` 并广播唤醒 |
| `dispatch.completed` | `{ dispatchId, runId, taskId, commitSha, changedFiles, gateCommand, gatePassed, sandboxBackend, summary, exitCode, memoryRuleExtracted? }` | 进程正常结束并采集真实 `git rev-parse HEAD` 与 `git diff --name-only`；`gatePassed === true` 方可标记 `settled` |
| `dispatch.failed` | `{ dispatchId, runId, taskId, reason, detail, exitCode?, sandboxBackend? }` | 沙箱拦截（`reason: "sandbox_blocked"`）、超时、Worktree 失败或非零退出；网关记录失败原因并按策略转入 `needs_you` / `failed` |

---

## P0 锁定契约：编排持久化与前端实时事件流（`/ws`）

### 1. 编排状态双模式同构落盘契约

- **零内存丢失**：网关编排引擎默认使用本地 SQLite 落盘，生产环境通过 `DATABASE_URL` 切换至同构 PostgreSQL（覆盖 `execution_nodes`、`orchestration_runs`、`orchestration_tasks`、`orchestration_dispatches`、`orchestration_mail`、`orchestration_needs_you` 六张核心表）。网关进程重启后，所有 Run、Task DAG、Dispatch、Worktree 租约、Mailbox、NeedsYou 队列与真实 `VerificationReceipt`（`commitSha`、`changedFiles`）均完整恢复。
- **真实节点派发约束**：`POST /api/orchestration/runs/:runId/dispatches`（及 WS RPC `orchestration.dispatches.start`）新增可选参数 `nodeId?: string`。当指定 `nodeId` 在 `NodeConnectionPool` 在线时，网关真实下发 `worktree.provision` + `dispatch.execute`；当无可用在线节点时，明确返回错误（或显式标记 `runtimeMode: "simulated"`），**严禁静默伪造假 `commitSha`**。

### 2. 前端 `/ws` 实时推送事件流格式（含 `dispatch.log`）

主前端建议收敛为全局单一 WebSocket 客户端连接 `${GATEWAY_WS_URL}`（默认 `ws://localhost:3001/ws`，具备指数退避重连与 `30s` 保活心跳）。网关通过 `/ws` 向已连接前端推送以下实时事件帧：

```json
{
  "type": "event",
  "event": "dispatch.log",
  "payload": {
    "dispatchId": "dsp_8f31c2a0",
    "runId": "run_4a19b002",
    "taskId": "task_1303995aa1b4",
    "nodeId": "orca-macbook-a",
    "stream": "stdout",
    "chunk": "✓ pnpm typecheck passed (0 errors)\n",
    "seq": 14,
    "ts": 1734393612450
  },
  "timestamp": 1734393612452
}
```

| 前端接收 `event` | `payload` 核心字段 | 前端消费页面 |
| :--- | :--- | :--- |
| `dispatch.log` | `DispatchLogEventData`（`dispatchId, runId, taskId?, nodeId?, stream, chunk, seq, ts`） | `Workspace` 实时终端流式输出面板（按 `dispatchId` 聚合、按 `seq` 排序追加） |
| `orchestration.updated` | `{ runId, reason, snapshot?: OrchestrationRunSnapshot }` | `Workspace` 刷新 Run / Task / Dispatch / Receipt 状态（无需重新建连 WS） |
| `orchestration.wakeup` | `{ runId, dispatchId?, mail: OrchestrationMail, needsYou?: NeedsYouItem }` | `Workspace` / 全局通知条弹出 `Needs You` 决策提醒 |
| `node.updated` | `{ node: NodeSummary }` | `ClusterPage` 与 `Workspace` 节点选择器实时刷新在线槽位与心跳时间 |

---

## 前端对接检查清单

- [ ] 网关 / OpenClaw 状态：使用 `GET /healthz`，不再用 mock。
- [ ] 统一鉴权接入：挂载 `AuthProvider`，所有受保护 HTTP 请求自动附加 `Authorization: Bearer <jwt>` 与可选 `X-Tenant-Id`；开发联调可通过 `POST /api/auth/dev-token` 获取测试 JWT，遇到 `401 UNAUTHORIZED` 显式提示而非静默吞错。
- [ ] 消除静默 Mock 兜底：移除 `SkillStore`、`training`、`Workspace` 等 API `catch` 块中静默返回假数据或预填假 `commitSha` 的逻辑，失败时显式展示错误态与重试操作。
- [ ] 集群与宿主机节点：对接 `GET /api/nodes` 与 `GET /api/cluster/instances?tenantId=...`，移除硬编码 `"tenant-001"`。
- [ ] 单一 WS Hub 与实时日志：收敛为带指数退避重连和 `30s` 心跳的单例 WS 客户端，订阅 `dispatch.log`、`orchestration.updated`、`orchestration.wakeup`、`node.updated`。
- [ ] 助手列表与注册：使用 `GET /api/assistants`（或 WS `assistants.list`）与 `POST /api/assistants/register`（Body 为 `{ id, name?, kind? }`）。
- [ ] 环境变量配置网关 HTTP/WS base URL（与 [onboarding-manual.md](./onboarding-manual.md) 五、前端与网关联调 一致）。
- [ ] 若使用 `packages/shared` 的 `AssistantRecord`，注意 `provider` 在本网关为 `openclaw` | `sdk` | `pc` | `custom`；与 `native` / `hybrid` 的映射在前端完成。

更多接入步骤见 [onboarding-manual.md](./onboarding-manual.md)。
