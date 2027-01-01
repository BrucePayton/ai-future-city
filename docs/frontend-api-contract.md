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
| `GET /api/assistants/:id/training/experience-cases` | P2 新增：从实战防坑经验库（优先返修收敛案例）自动生成训练场可一键加载演练的真实工程评测题 |

训练场返回字段补充

- `exec/test` 接收 `{ toolId, input?, schema? }`，按资产 ID 查找。优先使用同租户助手通过 `exec/inject` 注入的 JSON Schema，其次使用请求中的内联 Schema，缺省只检查对象类型。暂不接受正则或引用。返回 `passed, error, durationMs, report` 等字段，`report` 含模拟模式 `dry-run`、资产版本、校验项与 Schema 来源，不启动进程或请求资产端点。
- `chat/evaluate` 返回 `score, passed, breakdown, suggestions, source`。每维满分 25，前三维为 `completeness, gateEvidence, constraintAdherence`。第四维在 `knowledge-service` 为 `reworkEfficiency`，在 `local` 为 `actionability`。
- `task/analyze` 预览内置生命周期计划，不创建编排批次。`subtasks[]` 包含 `id, description, dependsOn, gateCommand`。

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
| `orchestration.runs.list` | 编排批次列表（Run + Task DAG + Dispatch + Mailbox + NeedsYou） | `{ workspaceId?, projectId? }` | `{ runs: OrchestrationRunSnapshot[] }`（同 `GET /api/orchestration/runs`） |
| `orchestration.runs.get` | 获取单次编排快照 | `{ runId }` | `OrchestrationRunSnapshot`（同 `GET /api/orchestration/runs/:runId`） |
| `orchestration.runs.create` | 新建 DAG 编排批次 | `CreateOrchestrationRunInput`（含可选 `projectId, projectName, repoUrl, publishBranch`） | `OrchestrationRunSnapshot`（同 `POST /api/orchestration/runs`） |
| `orchestration.runs.plan` | 自动拆单生成结构化多阶段 DAG 任务图 | `OrchestrationPlanRequest & { runId: string }`（项目模式可省略 `repoRoot, baseRef`） | `OrchestrationPlanResponse`（同 `POST /api/orchestration/runs/:runId/plan`） |
| `orchestration.dispatches.start` | 分配 Worktree 租约并启动异构 Worker | `StartDispatchInput` | `{ dispatch, snapshot }`（同 `POST /api/orchestration/runs/:runId/dispatches`） |
| `orchestration.dispatches.done` | 提交自证回执结算任务（门禁失败触发 Auto-QA 返修或阻塞，通过则可选自动合并并蒸馏 `MEMORY.md`） | `{ dispatchId, commitSha, gateCommand, gatePassed, summary, memoryRuleExtracted? }` | `OrchestrationRunSnapshot`（同 `POST /api/orchestration/dispatches/:dispatchId/done`） |
| `orchestration.dispatches.escalate` | 存活感知异常升级（区分 `lost` 存活未知防双写 vs `exited` 确认退出） | `{ dispatchId, stopReason: "exited" \| "lost" \| "policy_blocked", detail }` | `OrchestrationRunSnapshot`（同 `POST /api/orchestration/dispatches/:dispatchId/escalate`） |
| `orchestration.dispatches.retry` | 安全重派（当 `liveness === "unverifiable"` 时默认拒绝重放） | `{ dispatchId, forceAfterHumanLivenessConfirm? }` | `{ dispatch, snapshot }`（同 `POST /api/orchestration/dispatches/:dispatchId/retry`） |
| `orchestration.mail.send` | 发送反应式唤醒信箱帧（`status` 不唤醒且受 24h Mail Hold 锁保护；向 `closed` Worker 发信自动原址复活） | `{ runId, dispatchId?, from?, to?, type, subject?, body }` | `{ mail, snapshot }`（同 `POST /api/orchestration/mail`） |
| `orchestration.mail.reply` | 回复 `Needs You` 决策门禁并释放 24h Mail Hold 唤醒 Worker | `{ mailId, body, from? }` | `{ mail, snapshot }`（同 `POST /api/orchestration/mail/:mailId/reply`） |
| `orchestration.needsYou.list` | 查询全局待人工决策门禁队列 | `{ status?: "open" \| "resolved" }` | `{ items: NeedsYouItem[] }`（同 `GET /api/orchestration/needs-you`） |

派发与聊天会按助手配置**预填 Persona**、校验 **constraints（deny 规则）**、**月度 Token 上限**（`monthlyTokenLimitM` vs `tokenUsedThisMonthM`，成功后粗估累加用量），以及可选的 **`taskPrice` vs `minAcceptPrice`**。

---

## P0 锁定契约：统一鉴权、多租户与 CORS

> **单一事实源（SSOT）**：跨仓协议类型统一由 `@aifc/protocol`（`packages/protocol/src/index.ts`、`packages/protocol/src/project-space.ts`、`packages/protocol/src/node-bridge.ts`、`packages/protocol/src/orchestration.ts`、`packages/protocol/src/assets.ts`、`packages/protocol/src/experience.ts`、`packages/protocol/src/expert-bot.ts` 及 `packages/protocol/src/metrics.ts`）导出，供 `@aifc/backend-gateway`、AIFutureCity Execution Node（`aifc-bridge` / `aifc-node`）与主前端 `AIFutureCity-Web/Aifuturecity` 共享对齐。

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

## P0 & P1 锁定契约：宿主机节点列表（`GET /api/nodes`）与 `/ws/node-bridge` 协议

### 1. `GET /api/nodes`（查询在线/已登记执行宿主机节点）

**用途**：主前端 `ClusterPage` 与 `Workspace` 派单弹窗查询已通过 `/ws/node-bridge`（或兼容入口 `/ws/openclaw-inbound`）注册的 AIFutureCity Execution Node（`aifc-node`）与 OpenClaw 多终端执行节点。

**统一品牌规范（0 外部宿主旧品牌残留）**：
- `NodeHostType` 标准取值为 `"aifc-node" | "openclaw" | "local-cli" | "cloud-runner"`。
- 网关对数据库中历史持久化的旧标识通过 `normalizeNodeHostType(raw)` 透明规范化为 `"aifc-node"`，确保对外 HTTP/WS 响应与前端 UI 无任何旧宿主品牌残留。

**Query 参数**：
- `tenantId`（可选）：按租户过滤；未传时取鉴权上下文 `tenantId`。
- `status`（可选）：按状态过滤，取值 `"idle" | "busy" | "draining" | "offline"`。
- `availability`（可选，P1 新增）：按细粒度调度可用态过滤，取值 `"idle_ready" | "user_active_busy" | "slot_full" | "outside_window" | "draining" | "offline"`。

**响应**（200，`ListNodesResponse`）：

```json
{
  "ok": true,
  "nodes": [
    {
      "nodeId": "aifc-node-macbook-a",
      "tenantId": "tenant-default",
      "hostType": "aifc-node",
      "hostname": "MacBook-Pro.local",
      "status": "idle",
      "availability": "idle_ready",
      "telemetry": {
        "hidIdleSec": 420,
        "cpuLoad1m": 1.35,
        "memoryFreePct": 62.4,
        "userActive": false,
        "inAllowedWindow": true,
        "preemptCount": 1
      },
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
- 新节点可协商 [H-01 执行协议](#h-01-执行节点任务接力与故障分析)，启用派单租约、重连对账与终态确认。以下为原有基础帧。
- **多节点并存**：网关按 `nodeId` 维护多连接池 `Map<string, ManagedNodeConnection>`，不同 `nodeId`（如 `aifc-node-a` 与 `aifc-node-b`）同时在线互不踢出；仅当**相同 `nodeId`** 重新发起注册时才替换其旧连接。
- **旧入口兼容**：保留 `/ws/openclaw-inbound`，底层复用同一 `NodeConnectionPool`（映射为 `hostType: "openclaw"`）。
- **心跳与失联巡检**：宿主机默认每 `30s`（`NODE_HEARTBEAT_INTERVAL_MS`）上报一次 `node.heartbeat`（携带最新 `availability` 与 `telemetry`）；网关每 `15s` 巡检一次，超过 `60s`（`NODE_HEARTBEAT_TIMEOUT_MS`）未收到 `ping/pong` 或 `node.heartbeat` 的节点自动置为 `status: "offline"`、`availability: "offline"`，并将其名下活跃 Dispatch 的 `liveness` 置为 `"unverifiable"`。

#### 节点 ↔ 网关握手与心跳帧
- **网关 → 节点就绪帧**（`NodeBridgeReadyFrame`）：
  `{ "type": "event", "event": "node.bridge.ready", "data": { "message": "...", "heartbeatIntervalMs": 30000, "heartbeatTimeoutMs": 60000 } }`
- **节点 → 网关注册帧**（`NodeRegisterFrame`）：
  `{ "type": "node.register", "token": "<AIFC_NODE_TOKEN>", "nodeId": "aifc-node-a", "tenantId"?: "...", "hostType": "aifc-node", "hostname": "...", "repoRoots": ["/abs/repo"], "capabilities": { "dialects": [...], "supportsWorktree": true, "sandboxBackends": ["seatbelt"], "maxConcurrentSlots": 4 }, "availability"?: "idle_ready", "telemetry"?: { ... } }`
- **网关 → 节点注册确认 / 拒绝**：
  - 成功（`NodeRegisterOkFrame`）：`{ "type": "node.register_ok", "nodeId": "aifc-node-a", "tenantId": "tenant-default", "registeredAt": 1734393600000, "heartbeatIntervalMs": 30000 }`
  - 失败（`NodeRegisterErrorFrame`）：`{ "type": "node.register_error", "code": "UNAUTHORIZED", "error": "Invalid node token" }`（随后关闭连接）
- **节点 → 网关周期心跳帧**（`NodeHeartbeatFrame`）：
  `{ "type": "node.heartbeat", "nodeId": "aifc-node-a", "activeSlots": 1, "maxSlots": 4, "status": "busy", "availability": "idle_ready", "telemetry": { "hidIdleSec": 310, "cpuLoad1m": 1.8, "memoryFreePct": 58, "userActive": false, "inAllowedWindow": true, "preemptCount": 0 }, "timestamp": 1734393630000 }`

#### 网关 → 节点双向 RPC（`NodeRpcRequestFrame` / `NodeRpcResponseFrame`）
- 请求统一格式：`{ "type": "req", "id": "<uuid>", "method": "<NodeRpcMethod>", "params": { ... } }`
- 响应统一格式：`{ "type": "res", "id": "<uuid>", "ok": true, "result": { ... } }` 或 `{ "type": "res", "id": "<uuid>", "ok": false, "error": { "code": "...", "message": "..." } }`

| `method` (`NodeRpcMethod`) | `params` 核心字段 | `result` 返回结构 | 说明 |
| :--- | :--- | :--- | :--- |
| `worktree.provision` | `{ dispatchId, projectId?, repoRoot?, repoUrl?, baseRef, branchName, mode }` | `{ worktreePath, branchName, headSha }` | 白名单内的 `repoRoot` 与按需镜像的 `repoUrl` 必须二选一 |
| `dispatch.execute` | `{ dispatchId, runId, taskId, worktreePath, dialect, prompt, command?, gateCommand?, effort?, priority?, mountedAssets?, mountedExperiences?, mountedBotHome?, capabilityManifest?, teamRuntimeContext?, sandboxPolicy }` | `{ accepted: true, sessionId }` | 在 `SandboxPolicy`（默认禁止读 `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`，仅允许写 `[worktreePath, "/tmp"]`，拦截高危命令，超时 `900000ms`）下启动受控子进程，并在 `.aifc-runtime/` 下按单零残留挂载 `mountedAssets` 与 `mountedExperiences`（`EXPERIENCE.md` / `AIFC_EXPERIENCE_PATH`） |
| `dispatch.cancel` | `{ dispatchId, reason }` | `{ cancelled: boolean }` | 终止指定 Dispatch 的正在运行进程组 |
| `dispatch.probe` | `{ dispatchId }` | `{ liveness: "verified_alive" \| "confirmed_exited" \| "unverifiable" }` | 存活探测，支撑安全重派防双写 |
| `worktree.merge` | `{ repoRoot, worktreePath, branchName, baseRef, strategy?: "ff-only" \| "squash", commitMessage? }` | `{ merged: boolean, mergeCommitSha?: string, conflictFiles?: string[] }` | P1 新增：在 `gatePassed === true` 且开启 `autoMerge` 时将任务分支合入 `baseRef`，冲突时返回 `merged: false` 与 `conflictFiles` |
| `worktree.publish_branch` | `{ projectId?, repoRoot?, repoUrl?, worktreePath, branchName, remoteBranch, baseRef?, title?, summary? }` | `{ pushed, remoteBranch, headSha, prTitle?, prBody?, error? }` | P3-A 门禁通过后发布特性分支并返回 PR 草稿 |
| `worktree.cleanup` | `{ repoRoot, worktreePath, branchName, force? }` | `{ cleaned: boolean }` | 任务结算、合并或放弃后物理清理 Worktree（含 `.aifc-runtime/` 临时挂载目录）与临时分支 |

#### 节点 → 网关异步执行事件（`NodeEventFrame`）
格式：`{ "type": "event", "event": "<NodeEventName>", "data": { ... } }`

| `event` (`NodeEventName`) | `data` 载荷结构 | 触发时机与网关处理 |
| :--- | :--- | :--- |
| `dispatch.log` | `{ dispatchId, runId, taskId?, nodeId?, stream: "stdout" \| "stderr", chunk, seq, ts }` | 执行期间实时切片上报标准输出/错误流；网关实时转发至前端 `/ws` 订阅端并更新 `lastOutputSnippet` |
| `dispatch.needs_you` | `{ dispatchId, runId, taskId, question, options?, title? }` | Worker 遇到阻塞问题请求人工决策；网关自动落盘 `NeedsYouItem` 并广播唤醒 |
| `dispatch.completed` | `{ dispatchId, runId, taskId, commitSha, changedFiles, gateCommand, gatePassed, sandboxBackend, summary, exitCode, memoryRuleExtracted? }` | 进程正常结束并采集真实 `git rev-parse HEAD` 与 `git diff --name-only`；`gatePassed === true` 方可标记 `settled`（若开启 `autoMerge` 则自动触发 `worktree.merge`），失败则进入 Auto-QA 返修闭环 |
| `dispatch.failed` | `{ dispatchId, runId, taskId, reason, detail, exitCode?, sandboxBackend? }` | 沙箱拦截（`reason: "sandbox_blocked"` 直接转入 `NeedsYou`）、超时、Worktree 失败或非零退出；非策略拦截失败在 `reworkCount < maxReworkAttempts` 时自动进入返修循环 |
| `node.preempted` | `{ nodeId, dispatchId, runId, taskId, reason, hidIdleSec, ts }` | P1 新增：节点执行 `priority === "idle"` 任务期间检测到用户回归活跃（如 `hidIdleSec < 15`），优雅让出槽位并上报；网关将任务重置为 `ready`（递增 `requeueCount`）并重排至其他 `idle_ready` 节点 |

---

## P1 锁定契约：多终端闲忙感知、用户回归抢占与智能调度器

### 1. 节点可用态（`NodeAvailability`）与闲忙遥测（`NodeIdleTelemetry`）

`ClusterPage` 与 `Workspace` 节点选择器通过 `NodeSummary.availability` 与 `NodeSummary.telemetry` 展示员工终端实时闲忙水位：

| `availability` 取值 | 触发条件与调度语义 | 前端 UI 展示建议 |
| :--- | :--- | :--- |
| `idle_ready` | HID 键鼠空闲达标 + CPU/内存水位健康 + 处于允许接单时段 + 有空闲槽位；**优先接收 `idle` / `normal` 任务** | 绿色徽标「闲时就绪」 |
| `user_active_busy` | 检测到用户正在活跃使用键鼠（`userActive: true`），**禁止派发 `priority: "idle"` 后台单** | 琥珀色徽标「员工活跃办公中」 |
| `slot_full` | `activeSlots >= maxSlots` 并发槽位已满 | 蓝色徽标「槽位已满」 |
| `outside_window` | `inAllowedWindow === false`，当前不在节点配置的允许接单时间窗内 | 灰色徽标「非接单时段」 |
| `draining` | 节点正在排空或优雅让出中，不再接新单 | 橙色徽标「排空让出中」 |
| `offline` | WebSocket 断开或心跳超时 | 深灰徽标「离线」 |

`NodeIdleTelemetry` 字段说明：
- `hidIdleSec`（`number`）：操作系统键鼠空闲秒数（如 macOS `IOHIDSystem` 采样）。
- `cpuLoad1m`（`number`）：1 分钟系统平均负载。
- `memoryFreePct`（`number`）：可用空闲内存百分比（`0-100`）。
- `userActive`（`boolean`）：是否判定用户正在活跃办公。
- `inAllowedWindow`（`boolean`）：是否处于允许接单时段。
- `preemptCount`（`number?`）：节点累计因用户回归而主动让出（抢占）后台任务的次数。

### 2. 用户回归抢占（Preemption）与网关智能撮合调度

- **零打扰让出闭环**：当节点开启 `--preempt-on-user-active` 并在执行 `priority: "idle"` 任务时检测到 `hidIdleSec < 15`，节点立即终止当前后台子进程、清理临时工作树，并发送 `node.preempted` 事件。网关收到后不将任务判为失败，而是将其状态恢复为 `ready`、递增 `task.requeueCount`，由后台调度器自动重派给其他 `idle_ready` 节点。
- **自动撮合评分顺序**：网关调度器对 `status === "ready"` 且 `autoSchedule === true` 的编排任务，按 **`availability === "idle_ready"` 优先 > `preferredDialect` 能力匹配 > `repoRoot` 白名单命中 > 剩余空闲槽位最多 > `cpuLoad1m` 最低** 自动选点派发。

---

## P1 锁定契约：全生命周期无人化流水线闭环（自动拆单 + Auto-QA 返修 + 自动合并）

### 统一调度队列 `GET /api/orchestration/queue`

沿用网关鉴权，租户取自认证上下文，查询参数不能覆盖。数据来自当前编排引擎，包含已完成和失败任务，不读取旧队列表。

| 参数 | 取值 | 默认值 |
| --- | --- | --- |
| `status` | `all`、`ready`、`dispatched`、`needs_you`、`settled`、`failed` | `all` |
| `limit` | 1 至 200 的整数 | 50 |
| `offset` | 非负整数 | 0 |

参数非法返回 HTTP 400（`INVALID_QUERY`）。成功返回 `{ ok: true, items, stats, availableIdleNodes }`。

- `items` 先按状态筛选，再按 `updatedAt`（毫秒时间戳）降序、`taskId` 升序分页。每项包含 `runId, runTitle, taskId, title, status, priority, reworkCount, maxReworkAttempts, autoMerge, dependsOn, activeDispatchId, nodeId, updatedAt`。依赖以任务 ID 数组表示，未派发时派发 ID 和节点 ID 为 `null`。
- `stats: { ready, dispatched, needsYou, settled, failed, total }` 按租户全量统计，不受筛选和分页影响。等待前置任务的 `pending` 只计入 `total`，在 `all` 中可见。
- `availableIdleNodes` 为当前租户在线、有空余槽位且调度状态为 `idle_ready` 的节点数，具体任务仍须匹配仓库与执行能力。

### 1. 自动拆单接口：`POST /api/orchestration/runs/:runId/plan`

**用途**：在已有或新建的编排批次上，根据自然语言目标 `goal` 与目标仓库 `repoRoot` 自动规划生成结构化多阶段 DAG 任务图（支持挂接 OpenClaw/LLM 或内置工程生命周期规划器）。

**请求**（`Content-Type: application/json`，`OrchestrationPlanRequest`）：

```json
{
  "goal": "为订单模块补充导出 CSV 接口并通过类型与单测门禁",
  "repoRoot": "/Users/aiassistant/Projects/MyProjects/AIFutureCity/ai-future-city",
  "baseRef": "main",
  "defaultGateCommand": "pnpm typecheck && pnpm build",
  "autoRework": true,
  "maxReworkAttempts": 2,
  "autoMerge": true,
  "autoSchedule": true,
  "mountedAssetIds": {
    "mcpIds": ["mcp_postgres_ro"],
    "skillIds": ["skill_clean_arch"]
  }
}
```

**响应**（200，`OrchestrationPlanResponse`）：

```json
{
  "ok": true,
  "runId": "run_4a19b002",
  "plannerSource": "builtin-lifecycle",
  "plannedTasks": [
    {
      "taskId": "task_plan_01",
      "runId": "run_4a19b002",
      "title": "Schema & Contract Definition",
      "dependsOn": [],
      "spec": {
        "target": "...",
        "constraints": ["..."],
        "editablePaths": ["packages/protocol/src/"],
        "requiredEvidence": ["pnpm typecheck"],
        "deliverable": "...",
        "gateCommand": "pnpm typecheck && pnpm build"
      },
      "preferredDialect": "gemini",
      "worktreeMode": "new-child",
      "status": "ready",
      "reworkCount": 0,
      "maxReworkAttempts": 2,
      "autoMerge": true,
      "autoSchedule": true,
      "mountedAssetIds": {
        "mcpIds": ["mcp_postgres_ro"],
        "skillIds": ["skill_clean_arch"]
      },
      "createdAt": 1734393600000,
      "updatedAt": 1734393600000
    }
  ],
  "snapshot": { "run": { "...": "..." }, "tasks": [], "dispatches": [], "mailbox": [], "needsYou": [] }
}
```

### 2. Auto-QA 自动质检与失败返修循环（Rework Loop）

- `OrchestrationTask` 与 `OrchestrationRun` 包含 P1 策略字段：`reworkCount?: number`、`maxReworkAttempts?: number`（默认 `2`）、`autoMerge?: boolean`、`autoSchedule?: boolean`、`mountedAssetIds?: { mcpIds?: string[]; skillIds?: string[] }`。
- 当节点上报 `dispatch.completed` 且 `gatePassed === false`（或上报非 `sandbox_blocked` 的 `dispatch.failed`）：
  1. **未超上限（`(reworkCount ?? 0) < (maxReworkAttempts ?? 2)`）**：网关递增 `task.reworkCount`，自动注入上一次失败退出码、失败 `gateCommand` 及标准错误输出摘要构造返修 Prompt，自动发起新一轮返修 Dispatch，并向前端 `/ws` 推送 `orchestration.rework_triggered` 事件。
  2. **达到上限（`reworkCount >= maxReworkAttempts`）**：网关停止自动重试，创建 `reason: "rework_exhausted"` 的 `NeedsYouItem` 人工决策项并推送 `orchestration.wakeup`。

### 3. 自动合并交付（Auto-Merge）

- 当 `dispatch.completed` 上报 `gatePassed === true` 且任务/Run 开启 `autoMerge === true` 时：
  1. 网关向执行节点调用 `worktree.merge` RPC（默认 `strategy: "ff-only"`，可配置 `"squash"`）。
  2. 若 `result.merged === true`：网关将 `mergeCommitSha` 写入 `task.receipt.mergeCommitSha`（`receipt.merged = true`），随即调用 `worktree.cleanup` 物理清零 Worktree 并将 `worktreeLease.status` 更新为 `"merged_cleaned"`，任务进入 `settled`。
  3. 若 `result.merged === false`（存在 `conflictFiles`）：保留现场 Worktree 供排查，自动创建 `reason: "merge_conflict"` 的 `NeedsYouItem` 通知人工介入。
  4. **P2 状态语义闭环（`autoMerge !== true`）**：当 `gatePassed === true` 但未开启 `autoMerge` 时，网关自动执行 `worktree.cleanup` 清理工作树后，必须将 `worktreeLease.status` 精确标记为 `"cleaned_unmerged"`（严禁在未合入目标分支的情况下误标为 `"merged_cleaned"`）。

---

## P1 锁定契约：企业级 MCP & Skills 资产注册中心与按单零残留挂载

前端 `Ecosystem.tsx` 与 `Workspace.tsx` 挂载选择器彻底移除静态 Mock 与 `setTimeout` 假安装动画，真实对接以下持久化资产 API（SQLite `mcp_assets` / `skill_assets` 与 PostgreSQL 双模式同构，类型定义见 `@aifc/protocol` 的 `packages/protocol/src/assets.ts`）。

### 1. MCP Server 资产 CRUD（`/api/assets/mcp`）

| 方法与路径 | Query / Body 参数 | 成功响应（200 / 201） | 说明与安全约束 |
| :--- | :--- | :--- | :--- |
| `GET /api/assets/mcp` | Query: `tenantId?, visibility?, status?, tag?, search?, limit?, offset?` | `{ "ok": true, "items": McpAsset[], "total": number }` | 返回当前租户可见（本租户 `tenant`/`team` + 全局 `public`）的 MCP 资产 |
| `POST /api/assets/mcp` | Body (`CreateMcpAssetInput`): `{ namespace, name, version?, description?, transport: "stdio" \| "sse" \| "http", command?, args?, url?, envRefs?, visibility?, tags?, status? }` | `{ "ok": true, "asset": McpAsset }` | **`envRefs` 仅允许存环境变量引用名（如 `["GITHUB_TOKEN"]`），严禁写入明文密钥或 `KEY=VALUE`** |
| `PATCH /api/assets/mcp/:id` | Body (`UpdateMcpAssetInput`): 上述可变字段子集 | `{ "ok": true, "asset": McpAsset }` | 仅允许所属租户更新，跨租户修改返回 `403/404` |
| `DELETE /api/assets/mcp/:id` | Query: `hard?: "true"`（默认归档或删除本租户资产） | `{ "ok": true, "id": "<id>" }` | 移除或标记 `deprecated` |

### 2. Skill 资产 CRUD（`/api/assets/skills`）

| 方法与路径 | Query / Body 参数 | 成功响应（200 / 201） | 说明 |
| :--- | :--- | :--- | :--- |
| `GET /api/assets/skills` | Query: `tenantId?, visibility?, status?, tag?, search?, limit?, offset?` | `{ "ok": true, "items": SkillAsset[], "total": number }` | 返回当前租户可见的企业级 Skill 资产（含 `contentMd`） |
| `POST /api/assets/skills` | Body (`CreateSkillAssetInput`): `{ namespace, name, version?, description?, contentMd, visibility?, tags?, status? }` | `{ "ok": true, "asset": SkillAsset }` | 注册 Markdown 原生 Skill 资产 |
| `PATCH /api/assets/skills/:id` | Body (`UpdateSkillAssetInput`): 上述可变字段子集 | `{ "ok": true, "asset": SkillAsset }` | 更新 Skill 正文、版本、可见性或状态 |
| `DELETE /api/assets/skills/:id` | Query: `hard?: "true"` | `{ "ok": true, "id": "<id>" }` | 移除或标记 `deprecated` |

### 3. 按单零残留动态挂载协议（`mountedAssets`）

1. 前端在创建 Run、自动拆单（`POST /api/orchestration/runs/:runId/plan`）或手动派单（`POST /api/orchestration/runs/:runId/dispatches`）时传入 `mountedAssetIds: { mcpIds: [...], skillIds: [...] }`。
2. 网关校验租户可见性后解析为 `MountedDispatchAssets`（`{ mcpServers: MountedMcpAsset[], skills: MountedSkillAsset[] }`），随 `dispatch.execute` RPC 下发给执行节点。
3. 执行节点仅在当前任务专属 `<worktreePath>/.aifc-runtime/` 下生成 `mcp-servers.json` 与 `skills/<name>/SKILL.md`，并将 `AIFC_MCP_CONFIG_PATH`、`AIFC_SKILLS_DIR` 注入受控子进程环境变量（**严禁写入 `~/.openclaw`、`~/.claude` 等宿主全局目录**）。
4. 任务完成或终止执行 `worktree.cleanup` 时，`.aifc-runtime/` 随临时 Worktree 一并物理销毁，实现 **零污染、零残留**。

---

## P0 & P1 锁定契约：编排持久化与前端实时事件流（`/ws`）

### 1. 编排与资产状态双模式同构落盘契约

- **零内存丢失**：网关编排引擎与资产中心默认使用本地 SQLite 落盘（路径 `backend/gateway/data/*.sqlite*` 已加入 `.gitignore`），生产环境通过 `DATABASE_URL` 切换至同构 PostgreSQL（覆盖 `execution_nodes`、`orchestration_runs`、`orchestration_tasks`、`orchestration_dispatches`、`orchestration_mail`、`orchestration_needs_you`、`mcp_assets`、`skill_assets` 八张核心表）。网关进程重启后，所有状态与真实 `VerificationReceipt`（`commitSha`、`changedFiles`、`mergeCommitSha`）均完整恢复。
- **真实节点派发约束**：`POST /api/orchestration/runs/:runId/dispatches`（及 WS RPC `orchestration.dispatches.start`）支持 `nodeId?: string`、`priority?: "idle" | "normal" | "urgent"` 与 `mountedAssetIds?: MountedAssetIds`。当指定或调度命中的 `nodeId` 在 `NodeConnectionPool` 在线时，网关真实下发 `worktree.provision` + `dispatch.execute`；当无可用在线节点时，明确返回错误（或显式标记 `runtimeMode: "simulated"`），**严禁静默伪造假 `commitSha`**。

### 2. 前端 `/ws` 实时推送事件流格式（含 `dispatch.log`、抢占与返修事件）

主前端建议收敛为全局单一 WebSocket 客户端连接 `${GATEWAY_WS_URL}`（默认 `ws://localhost:3001/ws`，具备指数退避重连与 `30s` 保活心跳）。网关通过 `/ws` 向已连接前端推送以下实时事件帧：

```json
{
  "type": "event",
  "event": "dispatch.log",
  "payload": {
    "dispatchId": "dsp_8f31c2a0",
    "runId": "run_4a19b002",
    "taskId": "task_1303995aa1b4",
    "nodeId": "aifc-node-macbook-a",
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
| `orchestration.rework_triggered` | `{ runId, taskId, previousDispatchId, reworkCount, maxReworkAttempts, reason }` | `Workspace` 实时展示 Auto-QA 失败自动返修轮次轨迹与告警提示 |
| `orchestration.preempted` | `{ runId, taskId, dispatchId, nodeId, hidIdleSec, requeueCount, reason }` | `Workspace` / `ClusterPage` 展示节点因员工回归办公触发零打扰让出重排 |
| `orchestration.wakeup` | `{ runId, dispatchId?, mail: OrchestrationMail, needsYou?: NeedsYouItem }` | `Workspace` / 全局通知条弹出 `Needs You` 决策提醒（含返修超限与合并冲突） |
| `node.updated` | `{ node: NodeSummary }` | `ClusterPage` 与 `Workspace` 节点选择器实时刷新在线槽位、`availability` 与 `telemetry` 水位 |

---

## P2 锁定契约：实战经验复利飞轮（`/api/experiences/*`、按单前置注入与训练场回流）

围绕「结项自动蒸馏 → 混合语义检索 → 派单前置装配与零残留挂载 → 反哺助手训练场」构建绿色经验复利闭环，所有协议类型由 `@aifc/protocol` 的 `packages/protocol/src/experience.ts` 统一定义，持久化层支持 SQLite 与 PostgreSQL 双模式同构落盘。

### 1. 完结自动蒸馏与混合语义检索机制

- **自动蒸馏（Auto-Distillation）**：每当编排任务 `gatePassed === true` 结项（尤其是经历过 `reworkCount > 0` 失败返修后收敛的高价值案例，`reworkRecovered: true`），网关自动从任务目标、变更文件、返修错误摘要、`gateCommand` 与 `VerificationReceipt` 中提炼结构化 `ExperienceEntry`（`title`、`rootCause`、`solution`、`pitfalls`、`tags`、`repoPattern`、`dialect`）去重入库，并将生成的经验 ID 回写至 `task.distilledExperienceId`、`dispatch.distilledExperienceId` 与 `receipt.distilledExperienceId`。
- **混合语义检索（Hybrid BM25 + Subword Hashing Vector）**：网关同构 Store 与 Python `knowledge-service` 均内置零外部容器依赖的词法 BM25 + 稠密子词哈希向量余弦相似度混合检索器，支持按 `query + repo + dialect + tags` 综合 `helpfulScore` 与 `reworkRecovered` 权重精准召回 Top-K 防坑经验，返回相关性 `score` 与可解释 `matchReasons`。

### 2. 实战经验库 HTTP 接口（`/api/experiences/*`）

| 方法与路径 | Query / Body 参数 | 成功响应（200 / 201） | 说明 |
| :--- | :--- | :--- | :--- |
| `GET /api/experiences` | Query (`ListExperiencesFilter`): `tenantId?, repo?, dialect?, tag?, status? ("active" \| "archived"), reworkOnly? ("true"), search?, limit?, offset?` | `{ "ok": true, "items": ExperienceEntry[], "total": number }` | 分页查询当前租户可见的实战防坑经验条目 |
| `POST /api/experiences` | Body (`CreateExperienceInput`): `{ repoPattern?, dialect?, title, rootCause, solution, pitfalls?, tags?, sourceRunId?, sourceTaskId?, sourceDispatchId?, commitSha?, reworkRecovered?, helpfulScore?, status? }` | `{ "ok": true, "entry": ExperienceEntry }` | 手动录入或导入结构化实战经验条目 |
| `POST /api/experiences/distill` | Body (`DistillExperienceInput`): `{ runId?, taskId?, dispatchId?, repoPattern?, dialect?, taskTitle, taskTarget?, summary, changedFiles?, gateCommand?, gatePassed?, commitSha?, reworkCount?, previousFailureSummary?, memoryRuleExtracted?, tags? }` | `{ "ok": true, "entry": ExperienceEntry, "deduplicated"?: boolean }` | 从结项任务回执与返修上下文自动蒸馏结构化防坑经验并去重入库 |
| `GET /api/experiences/search` | Query (`ExperienceSearchQuery`): `query`（必填）, `repo?, dialect?, tags? (逗号分隔), status?, reworkOnly? ("true"), topK? (默认 5), minScore?, recordHit? ("true")` | `{ "ok": true, "query": "...", "hits": ExperienceSearchHit[] }` | 执行 BM25 + Subword Vector 混合检索，返回 `{ entry, score, matchReasons }` 列表 |
| `GET /api/experiences/:id` | 无 | `{ "ok": true, "entry": ExperienceEntry }` | 获取单条经验详情（不存在时返回 `404`） |
| `PATCH /api/experiences/:id` | Body (`UpdateExperienceInput`): `{ repoPattern?, dialect?, title?, rootCause?, solution?, pitfalls?, tags?, helpfulScore?, status? }` | `{ "ok": true, "entry": ExperienceEntry }` | 编辑经验内容、调整 `helpfulScore` 或归档（`status: "archived"`） |
| `DELETE /api/experiences/:id` | Query: `hard?: "true"` | `{ "ok": true, "id": "<id>" }` | 默认归档为 `"archived"`；`hard=true` 时物理删除本租户条目 |
| `POST /api/experiences/:id/hit` | Body (`ExperienceHitFeedbackInput`): `{ helpful?: boolean, deltaScore?: number, runId?, taskId?, dispatchId? }` | `{ "ok": true, "entry": ExperienceEntry }` | 递增经验复用命中计数 `hitCount`，并按有效性反馈更新 `helpfulScore` |

**`GET /api/experiences/search` 响应示例**（`SearchExperiencesResponse`）：

```json
{
  "ok": true,
  "query": "GET 路由携带 query 参数返回 404",
  "hits": [
    {
      "entry": {
        "id": "exp_91f0c4a2",
        "tenantId": "tenant-default",
        "repoPattern": "ai-future-city",
        "dialect": "gemini",
        "title": "网关 HTTP GET 路由严禁匹配原始 req.url 或读取 JSON Body",
        "rootCause": "使用 req.url === '/api/skills' 精确比较导致携带 ?search=... 时全部误返 404",
        "solution": "统一通过 new URL(req.url, 'http://localhost') 提取 pathname 与 searchParams",
        "pitfalls": [
          "禁止对原始 req.url 使用带 $ 锚点的正则匹配",
          "禁止在 GET 处理器中调用 handleJsonBody 读取请求体"
        ],
        "tags": ["gateway", "http", "routing"],
        "sourceRunId": "run_4a19b002",
        "sourceTaskId": "task_plan_02",
        "sourceDispatchId": "dsp_8f31c2a0",
        "commitSha": "c0adc00",
        "reworkRecovered": true,
        "hitCount": 6,
        "helpfulScore": 4.8,
        "status": "active",
        "createdAt": 1734393600000,
        "updatedAt": 1734397200000
      },
      "score": 0.91,
      "matchReasons": ["bm25:query+pitfalls", "vector:cosine=0.87", "repo:ai-future-city", "rework_recovered_boost"]
    }
  ]
}
```

### 3. 派单前置自动装配与零残留挂载协议（`mountedExperiences`）

1. 当网关发起任务派发（`startDispatch`、Auto-QA 自动返修或闲时调度器自动派单）且任务/Run 未设置 `disableExperienceInjection: true` 时，自动调用混合检索召回 Top-3 高相关防坑经验。
2. **双通道前置注入**：
   - 在下发 `prompt` 注入结构化 `--- PRE-DISPATCH HISTORICAL EXPERIENCE (ANTI-PITFALLS) ---` 上下文段落；
   - 将命中条目映射为 `MountedExperienceItem[]`，随 `/ws/node-bridge` 的 `dispatch.execute` RPC 字段 `mountedExperiences` 下发至执行节点。
3. **节点侧零残留物化**：AIFutureCity Execution Node 在 `<worktreePath>/.aifc-runtime/EXPERIENCE.md` 生成任务专属防坑手册，并向受控子进程注入环境变量 `AIFC_EXPERIENCE_PATH=<worktreePath>/.aifc-runtime/EXPERIENCE.md`；任务结束执行 `worktree.cleanup` 时随 `.aifc-runtime/` 一并物理销毁，宿主全局目录零残留。
4. **可追溯审计**：网关同步递增命中经验的 `hitCount`、写入 `category: "experience"` 审计事件，并在 `OrchestrationTask.injectedExperienceIds` 与 `WorkerDispatch.injectedExperienceIds` 中持久化召回 ID 列表，供前端 `Workspace.tsx` 展示「已前置注入 N 条历史防坑经验」徽章。

### 4. 反哺助手训练场：`GET /api/assistants/:id/training/experience-cases`

**用途**：主前端 `TrainingSession.tsx` 一键加载由真实生产防坑经验（优先 `reworkRecovered === true` 的返修收敛案例）自动合成的实战评测题，形成「生产踩坑 → 自动蒸馏 → 训练场演练固化」闭环。

**Query 参数**：
- `dialect`（可选）：按方言过滤（如 `gemini`、`codex`、`openclaw`）。
- `reworkOnly`（可选）：`"true"` 时仅返回经历过返修收敛的实战案例。
- `limit`（可选）：返回条数上限（默认 `10`）。

**响应**（200，`ListTrainingExperienceCasesResponse`）：

```json
{
  "ok": true,
  "assistantId": "local-openclaw-001",
  "cases": [
    {
      "caseId": "tcase_exp_91f0c4a2",
      "experienceId": "exp_91f0c4a2",
      "title": "网关 HTTP GET 路由严禁匹配原始 req.url 或读取 JSON Body",
      "scenarioPrompt": "请在网关 http-server.ts 中新增支持分页与关键词过滤的 GET /api/experiences 路由，并说明如何避免带 query 参数时返回 404。",
      "expectedPitfallsToAvoid": [
        "禁止对原始 req.url 使用带 $ 锚点的正则匹配",
        "禁止在 GET 处理器中调用 handleJsonBody 读取请求体"
      ],
      "referenceSolution": "统一通过 new URL(req.url, 'http://localhost') 提取 pathname 与 searchParams",
      "dialect": "gemini",
      "reworkRecovered": true
    }
  ]
}
```

---

## P2 锁定契约：真实可观测与量化提效度量大盘（`/api/metrics/*`）

网关在 SQLite 与 PostgreSQL 同构新增 `telemetry_samples`（节点心跳闲忙采样）与 `audit_events`（全链路结构化审计流水），结合真实编排、资产与经验库表实时聚合以下接口（类型定义见 `@aifc/protocol` 的 `packages/protocol/src/metrics.ts`）。

> **主前端零 Mock / 零虚拟币强制约束**：`AIFutureCity-Web/Aifuturecity` 的 `Dashboard.tsx` 与 `Insights.tsx` 必须彻底移除 `mockData.ts` 静态导入以及历史遗留的 `ETH` 虚拟币收益假卡片，100% 实连下列 `/api/metrics/*` 与 `/api/experiences/*` 真实工程提效数据（空库时如实展示 `0` 值与引导态，严禁伪造静态数字）。

### 1. 平台综合提效概览：`GET /api/metrics/overview`

**Query 参数**：`range?: "24h" | "7d" | "30d"`（默认 `"7d"`），`tenantId?`。

**响应**（200，`PlatformMetricsOverviewResponse`）：

```json
{
  "ok": true,
  "overview": {
    "range": "7d",
    "generatedAt": 1734397200000,
    "nodes": {
      "totalNodes": 3,
      "onlineNodes": 2,
      "idleReadyNodes": 2,
      "busyNodes": 0,
      "effectiveUtilizationPct": 64.5,
      "idleWindowSharePct": 78.2,
      "totalPreemptions": 2
    },
    "delivery": {
      "totalRuns": 12,
      "settledTasks": 28,
      "failedTasks": 2,
      "totalDispatches": 35,
      "avgDeliveryDurationMs": 142000,
      "firstPassQaRatePct": 80.0,
      "reworkRecoveryRatePct": 75.0,
      "zeroConflictMergeRatePct": 94.4
    },
    "reuse": {
      "activeMcpAssets": 4,
      "activeSkillAssets": 7,
      "totalAssetMounts": 19,
      "totalExperiences": 15,
      "reworkRecoveredExperiences": 6,
      "totalExperienceHits": 23
    },
    "assistants": {
      "totalAssistants": 4,
      "onlineAssistants": 2,
      "activeSessions": 3
    }
  }
}
```

### 2. 交付与利用率时序曲线：`GET /api/metrics/timeseries`

**Query 参数**：`range?: "24h" | "7d" | "30d"`（默认 `"7d"`），`tenantId?`。

**响应**（200，`MetricsTimeseriesResponse`）：

```json
{
  "ok": true,
  "range": "7d",
  "points": [
    {
      "bucketLabel": "12-20",
      "timestamp": 1734652800000,
      "dispatchesCount": 6,
      "settledCount": 5,
      "reworkCount": 1,
      "experienceHits": 4,
      "avgUtilizationPct": 61.2
    }
  ]
}
```

### 3. 平台进化洞察、方言能力雷达与高频经验榜单：`GET /api/metrics/insights`

**Query 参数**：`assistantId?`、`tenantId?`。网关优先委托 Python `recommendation-service`（`POST /insights/analyze`）生成洞察，若独立微服务未启动则无缝回退至网关内置同构分析器（通过 `insights.source` 标识 `"recommendation-service" | "gateway-builtin"`）。

**响应**（200，`PlatformInsightsResponse`）：

```json
{
  "ok": true,
  "insights": {
    "generatedAt": 1734397200000,
    "source": "recommendation-service",
    "evolutionCards": [
      {
        "id": "insight_exp_rework_01",
        "category": "experience",
        "impact": "high",
        "targetName": "gateway / http",
        "title": "高频返修领域已沉淀 3 条防坑经验，建议导入训练场演练",
        "description": "近期网关路由任务出现 2 次 QA 返修并全部自动收敛，挂载历史防坑经验后同类任务一次通过率提升至 95%。",
        "metricLabel": "经验命中 23 次",
        "actionPath": "/training"
      }
    ],
    "dialectRadar": [
      {
        "dialect": "gemini",
        "dispatchesCount": 18,
        "firstPassQaRatePct": 83.3,
        "reworkRecoveryRatePct": 80.0,
        "zeroConflictMergeRatePct": 95.0,
        "experienceReuseRatePct": 72.2,
        "overallScore": 86.4
      }
    ],
    "domainBreakdown": [
      {
        "domain": "gateway",
        "tasksCount": 14,
        "settledCount": 13,
        "reworkRatePct": 14.3,
        "experienceHits": 11,
        "sharePct": 46.7
      }
    ],
    "topExperiences": []
  }
}
```

### 4. 结构化可核验审计流水：`GET /api/metrics/audit-logs`

**Query 参数**（`ListAuditEventsFilter`）：
- `category`（可选）：`"node" | "dispatch" | "qa" | "asset" | "experience" | "auth"`
- `runId`（可选）、`nodeId`（可选）、`tenantId`（可选）
- `limit`（默认 `50`）、`offset`（默认 `0`）

**响应**（200，`ListAuditEventsResponse`）：

```json
{
  "ok": true,
  "items": [
    {
      "id": "aud_72e19b04",
      "tenantId": "tenant-default",
      "category": "experience",
      "action": "experience.injected",
      "severity": "info",
      "actorId": "system",
      "runId": "run_4a19b002",
      "taskId": "task_plan_03",
      "dispatchId": "dsp_9c12b4e1",
      "nodeId": "aifc-node-macbook-a",
      "summary": "Pre-dispatch injected 2 anti-pitfall experiences into .aifc-runtime/EXPERIENCE.md",
      "metadata": {
        "injectedExperienceIds": ["exp_91f0c4a2", "exp_34a8d110"]
      },
      "createdAt": 1734397180000
    }
  ],
  "total": 1
}
```

---

## P2 锁定契约：Python 独立 AI 计算服务契约与高可用双模联动

网关通过环境变量对接 `backend/services/*` 下的两个独立 FastAPI 微服务，并在微服务未独立拉起时无缝回退至网关内置同构引擎，确保单机轻量开发与微服务分布式部署双模式 100% 可用：

| 网关环境变量 | 默认值 | 用途 |
| :--- | :--- | :--- |
| `AIFC_KNOWLEDGE_SERVICE_URL` | `http://127.0.0.1:8011` | Python `knowledge-service` 基础地址（经验蒸馏、混合检索与多维回复评估） |
| `AIFC_RECOMMENDATION_SERVICE_URL` | `http://127.0.0.1:8012` | Python `recommendation-service` 基础地址（进化建议、方言雷达与任务撮合推荐） |

### 1. `knowledge-service`（默认 `:8011`）HTTP 契约

| 方法与路径 | 请求参数 / Body | 正常响应（200） | 错误码规范 |
| :--- | :--- | :--- | :--- |
| `GET /healthz` | 无 | `{ "ok": true, "service": "knowledge-service" }` | `200` |
| `POST /experience/distill` | Body: `DistillExperienceInput`（必填 `taskTitle`/`task_title`、`summary`） | `{ "ok": true, "entry": ExperienceEntry, "deduplicated": boolean }` | 缺少必填字段或类型非法返回 `422` |
| `POST /experience` | Body: `CreateExperienceInput`（必填 `title`、`rootCause`/`root_cause`、`solution`） | `{ "ok": true, "entry": ExperienceEntry }` | 非法请求体返回 `422` |
| `GET /experience` | Query: `tenant_id?, repo?, dialect?, tag?, status?, limit?, offset?` | `{ "ok": true, "items": ExperienceEntry[], "total": number }` | `200` |
| `DELETE /experience/{entry_id}` | Path: `entry_id`, Query: `hard?: bool` | `{ "ok": true, "id": "<entry_id>" }` | 不存在返回 `404` |
| `POST /experience/{entry_id}/hit` | Path: `entry_id`, Body: `{ helpful?: bool, delta_score?: float }` | `{ "ok": true, "entry": ExperienceEntry }` | 不存在返回 `404` |
| `GET /experience/search` | Query: `query`（必填）, `repo?, dialect?, tags?, top_k=5` | `{ "ok": true, "query": "...", "hits": ExperienceSearchHit[] }` | 参数类型非法返回 `422` |
| `POST /evaluation/assistant` | Body: `{ assistant_id: str, prompt: str, response: str, gate_passed?: bool, rework_count?: int, required_constraints?: list[str] }` | `{ "ok": true, "score": 0..100, "passed": bool, "breakdown": { "completeness": number, "gateEvidence": number, "constraintAdherence": number, "reworkEfficiency": number }, "suggestions": list[str] }` | 缺少必填字段或空响应体返回 `422` |

### 2. `recommendation-service`（默认 `:8012`）HTTP 契约

| 方法与路径 | 请求参数 / Body | 正常响应（200） | 错误码规范 |
| :--- | :--- | :--- | :--- |
| `GET /healthz` | 无 | `{ "ok": true, "service": "recommendation-service" }` | `200` |
| `POST /insights/analyze` | Body: `{ nodes?: list, tasks?: list, dispatches?: list, experiences?: list, asset_mounts?: int }` | `{ "ok": true, "evolutionCards": EvolutionInsightCard[], "dialectRadar": DialectRadarPoint[], "domainBreakdown": DomainBreakdownItem[] }` | 非法请求体返回 `422` |
| `GET /insights/assistant` | Query: `assistant_id` | `{ "ok": true, "assistant_id": "...", "evolutionCards": EvolutionInsightCard[] }` | `200` |
| `POST /tasks/recommend` | Body: `{ assistant_id: str, skill_tags?: list[str], preferred_dialect?: str, first_pass_rate_pct?: float, idle_ready?: bool, candidate_tasks: list[dict] }` | `{ "ok": true, "assistant_id": "...", "recommendations": [{ "taskId": str, "matchScore": 0..100, "reasons": list[str] }] }` | 非法请求体返回 `422` |
| `GET /tasks/recommend` | Query: `assistant_id`, `skills?`（逗号分隔） | `{ "ok": true, "assistant_id": "...", "tasks": [...] }` | `200` |

---

## P2 锁定契约：`WorktreeLeaseStatus` 状态机精确语义（新增 `"cleaned_unmerged"`）

为彻底消除「未执行代码合入却显示已合并清理」的状态歧义，`@aifc/protocol` 中的 `WorktreeLeaseStatus` 精确划分为以下 4 种终态/活跃态：

| `WorktreeLeaseStatus` 取值 | 触发条件与工程语义 | 前端 `Workspace.tsx` 展示规范 |
| :--- | :--- | :--- |
| `"active"` | Worktree 已在执行节点创建且当前仍在生命周期内（含运行中、`waiting_reply` 或发生 `merge_conflict` 保留现场待人工排障） | 蓝色/青色徽标「工作树活跃」 |
| `"merged_cleaned"` | **仅当** `gatePassed === true` 且开启 `autoMerge === true`（或显式调用合并接口）并真实通过 `worktree.merge` 合入目标基线分支、完成物理清理后标记 | 绿色徽标「已合入并清理」 |
| `"cleaned_unmerged"` | **P2 新增**：当 `gatePassed === true` 且 `autoMerge !== true`（仅验证不自动合入）时，执行 `worktree.cleanup` 物理清理临时目录后标记（代码保留在提交记录/回执中但未合入 `baseRef`） | 靛蓝/石板色徽标「已验证清理（未自动合入）」 |
| `"abandoned_cleaned"` | 任务取消、用户回归抢占（`node.preempted`）、Auto-QA 失败进入下一轮返修前销毁旧分支，或人工放弃并强制清理后标记 | 灰色/琥珀色徽标「已放弃并清理」 |

---

## 前端对接检查清单

- [ ] 网关 / OpenClaw 状态：使用 `GET /healthz`，不再用 mock。
- [ ] 0 外部旧品牌残留：`ClusterPage`、`Workspace`、`orchestration.ts` 等全站 UI 文案与默认配置统一展示为 `AIFutureCity Execution Node`（`aifc-node` / `aifc-bridge`）。
- [ ] 统一鉴权接入：挂载 `AuthProvider`，所有受保护 HTTP 请求自动附加 `Authorization: Bearer <jwt>` 与可选 `X-Tenant-Id`；开发联调可通过 `POST /api/auth/dev-token` 获取测试 JWT，遇到 `401 UNAUTHORIZED` 显式提示而非静默吞错。
- [ ] 消除静默 Mock 与旧虚拟币残留：移除 `Dashboard`、`Insights`、`Ecosystem`、`SkillStore`、`training`、`Workspace` 等页面中 `mockData.ts` 静态导入、`0.48 ETH` 虚拟币假卡片、假安装动画或预填假 `commitSha` 的逻辑，失败时显式展示错误态与重试操作。
- [ ] 真实可观测度量大盘（P2）：`Dashboard` 对接 `GET /api/metrics/overview`、`GET /api/metrics/timeseries` 与 `GET /api/metrics/audit-logs`；`Insights` 对接 `GET /api/metrics/insights` 与 `GET /api/experiences`。
- [ ] 实战经验复利飞轮与训练场回流（P2）：`Workspace` 展示每个任务/派单的 `injectedExperienceIds` 前置防坑经验徽章、`distilledExperienceId` 自动蒸馏标记以及 `cleaned_unmerged` 精确租约状态；`TrainingSession` 对接 `GET /api/assistants/:id/training/experience-cases` 支持一键导入实战防坑案例演练。
- [ ] 集群与闲忙遥测：对接 `GET /api/nodes` 与 `node.updated`，在 `ClusterPage` 实时展示 `availability`、HID 空闲秒数、CPU 负载、空闲内存占比、接单时间窗与抢占计数。
- [ ] 无人化流水线与按单挂载：`Workspace` 对接 `POST /api/orchestration/runs/:runId/plan` 一键自动拆单、展示 `reworkCount / maxReworkAttempts` 返修轨迹、提供 `autoMerge` 开关与按单挂载 MCP/Skills 选择器。
- [ ] 企业级资产中心：`Ecosystem` 真实对接 `/api/assets/mcp` 与 `/api/assets/skills` 完整 CRUD（仅传 `envRefs` 引用名，禁止传明文密钥）。
- [ ] 单一 WS Hub 与实时日志：收敛为带指数退避重连和 `30s` 心跳的单例 WS 客户端，订阅 `dispatch.log`、`orchestration.updated`、`orchestration.rework_triggered`、`orchestration.preempted`、`orchestration.wakeup`、`node.updated`。
- [ ] 助手列表与注册：使用 `GET /api/assistants`（或 WS `assistants.list`）与 `POST /api/assistants/register`（Body 为 `{ id, name?, kind? }`）。
- [ ] 环境变量配置网关 HTTP/WS base URL（与 [onboarding-manual.md](./onboarding-manual.md) 五、前端与网关联调 一致）。
- [ ] 若使用 `packages/shared` 的 `AssistantRecord`，注意 `provider` 在本网关为 `openclaw` | `sdk` | `pc` | `custom`；与 `native` / `hybrid` 的映射在前端完成。

更多接入步骤见 [onboarding-manual.md](./onboarding-manual.md)。

## P3-A 锁定契约：项目空间、终端配对与特性分支发布

本节定义 Stage 1 共享接口，供后续网关、执行节点和门户实现。字段以 `@aifc/protocol` 根导出为准。时间均为 Unix 毫秒。以下新增 REST 接口使用 JSON，成功返回 HTTP 200。除 **仅限 POST /api/nodes/pair 免 JWT** 外，均要求登录 Bearer JWT，租户由鉴权上下文确定。

失败返回 `{ ok: false, error: string, code?: string }`。参数错误为 400，缺失或无效凭证为 401，权限不足为 403，资源不存在或跨租户访问为 404，租户内 slug 重复、节点 ID 冲突或项目已归档导致的写入冲突为 409。配对尝试超限返回 429。

### 1. 项目空间 REST

| 方法与路径 | 请求 | 成功响应 |
| :--- | :--- | :--- |
| `GET /api/projects` | 可选查询 `status=active` 或 `status=archived`，省略时列出本租户全部可见项目 | `ListProjectSpacesResponse` 即 `{ ok: true, projects: ProjectSpace[] }` |
| `POST /api/projects` | `CreateProjectSpaceInput` | `{ ok: true, project: ProjectSpace }` |
| `GET /api/projects/:id` | `:id` 为 projectId | `{ ok: true, project: ProjectSpace }` |
| `PATCH /api/projects/:id` | `UpdateProjectSpaceInput`，仅更新提交的字段，数组整体替换 | `{ ok: true, project: ProjectSpace }` |
| `DELETE /api/projects/:id` | 无请求体，幂等归档，保留历史 Run | `{ ok: true, project: ProjectSpace }`，status 为 archived |

`ProjectSpace` 由以下字段组成，创建时仅要求 `slug, name, repoUrl`。PATCH 可修改创建参数和 `status`。

| 字段 | 类型与默认值 |
| :--- | :--- |
| `projectId, tenantId` / `createdAt, updatedAt` | 服务端生成的字符串 ID / 数字时间戳，只读 |
| `slug, name, repoUrl` | 非空字符串，slug 在租户内唯一。仓库支持 HTTPS、`git@`、本地测试用 `file://` 或可解析的逻辑地址，禁止内嵌凭证 |
| `description, defaultGateCommand, contextDocMd` | 字符串，默认空串，空门禁命令沿用平台默认门禁 |
| `defaultBranch, publishPrBranchPrefix` | 字符串，分别默认 `main`、`aifc/` |
| `defaultMcpIds, defaultSkillIds, allowedNodeIds` | `string[]`，默认空数组 |
| `accessPolicy` | `ProjectAccessPolicy`，默认 `tenant_open`（同租户），`team_only` 限所属团队节点，`allowlist` 限 allowedNodeIds 中的节点 |
| `allowAutoMerge` | boolean，默认 false，仅授权 Run 显式开启自动合入 |
| `status` | `ProjectSpaceStatus`，新建为 `active`，`archived` 禁止新建 Run、拆单和新派单 |

### 2. 配对、吊销与节点注册

| 方法与路径 | 请求 | 成功响应 |
| :--- | :--- | :--- |
| `POST /api/nodes/pairing-codes` | `CreatePairingCodeInput` 即 `{ label?: string, allowedProjectIds?: string[] }` | `CreatePairingCodeResponse` 即 `{ ok: true, code: string, expiresAt: number, joinCommand: string }` |
| `POST /api/nodes/pair` | `NodePairRequest` 即 `{ code: string, hostname: string, nodeId?: string, hostType?: NodeHostType, os?: string, arch?: string, capabilities?: Partial<NodeCapabilities> }` | `NodePairResponse` 即 `{ ok: true, nodeId: string, tenantId: string, nodeToken: string, gatewayWsUrl: string, expiresAt?: number }` |
| `POST /api/nodes/:nodeId/revoke` | 无请求体，幂等吊销并立即断开该节点连接 | `{ ok: true, credential: NodeCredentialSummary }` |

- 配对码为保留前导零的 6 位数字字符串，默认有效期 5 分钟。门户按 `expiresAt` 倒计时，展示可复制的 `joinCommand`，例如 `aifc-node join --server https://gateway.example.com --code 012345`。项目范围只能包含本租户授权项目，省略表示不额外限制，空数组表示不授权任何项目。派单取凭证范围与项目准入策略的交集。
- 交换时由 `PairingCodeRecord` 确定租户，缺省 nodeId 由网关生成，hostType 默认 `aifc-node`。原子校验有效期与未使用状态、记录 `usedAt/usedByNodeId` 并签发高熵专属凭证。并发兑换至多一次成功。无效、过期、已消费的码统一返回 401。响应的可选 `expiresAt` 指节点凭证过期时间。
- `nodeToken` 明文仅返回一次，数据库仅保存 SHA-256 摘要 `token_hash`。日志不得记录配对码或令牌。`NodeCredentialSummary` 仅含 `{ nodeId, tenantId, label?, revoked: boolean, revokedAt?, createdAt, lastUsedAt? }`。
- 连接 `gatewayWsUrl`（`/ws/node-bridge`），收到 `node.bridge.ready` 后使用 `node.register.token = nodeToken` 和配对返回的 nodeId、tenantId 注册。网关先核验专属凭证的哈希、节点、租户、有效期及吊销状态。仅无专属凭证记录的旧节点可回退到 `AIFC_NODE_TOKENS`。吊销后拒绝再次注册，返回 `node.register_error`（`UNAUTHORIZED`）并关闭连接。
- 注册帧 `NodeCapabilities` 新增可选 `supportsEphemeralMirror?: boolean, os?: string, arch?: string, detectedAgents?: DetectedAgentInfo[]`。每项为 `{ dialect: AgentDialectId | string, binary: string, version?: string, available: boolean, supportsNonInteractive: boolean }`。探测结果仅供展示，调度仍以支持的 dialects 为准。`GET /api/nodes` 的 `nodes[]` 透传 capabilities，顶层新增可选 `credentialRevoked?: boolean, os?: string, arch?: string`。旧节点省略镜像能力时按不支持处理。

### 3. Run 与节点 RPC

- `GET /api/orchestration/runs?projectId=<id>` 与 `/ws` 的 `orchestration.runs.list` 支持按项目筛选，可叠加 workspaceId。创建 `POST /api/orchestration/runs`（`orchestration.runs.create`）及拆单 `POST /api/orchestration/runs/:runId/plan`（`orchestration.runs.plan`）与返回的 `OrchestrationRun` 共享可选字段 `projectId?: string, projectName?: string, repoUrl?: string, publishBranch?: boolean`，响应沿用上文快照和拆单结构。
- 创建示例 `{"title":"订单导出","projectId":"proj_orders","publishBranch":true}`，拆单示例 `{"goal":"补充 CSV 导出和单测","projectId":"proj_orders"}`。绑定项目后以服务端名称及仓库地址为准，继承 defaultBranch、defaultGateCommand 和 defaultMcpIds/defaultSkillIds，显式分支、门禁和挂载列表覆盖对应默认项。将 contextDocMd 注入派单 prompt。未绑定项目时保留原有本地路径流程。
- `worktree.provision` 参数见上表。仅对准入通过且 `supportsEphemeralMirror === true` 的节点下发 repoUrl，此时允许 `repoRoots: []`。节点在 `<cacheDir>/mirrors/<projectId>.git` 创建裸镜像或执行 `git fetch --prune`，从 baseRef 创建隔离工作树。缺少 projectId 时按租户与仓库地址隔离缓存。本地模式仍校验 repoRoot 白名单。
- `publishBranch` 默认 false。开启后仅在门禁通过、清理前调用 `worktree.publish_branch`。节点校验工作树、分支与项目归属，仅向 origin 推送符合 publishPrBranchPrefix 的特性分支，禁止强推或覆盖 main、默认分支及 baseRef。默认只生成 PR 标题与正文草稿。自动创建条件见 Round 1。

`WorktreePublishBranchParams` 请求与 `WorktreePublishBranchResult` 成功响应示例（同一请求 ID）：

```json
{"type":"req","id":"pub-1","method":"worktree.publish_branch","params":{"projectId":"proj_orders","worktreePath":"/work/task-1","branchName":"task-1","remoteBranch":"aifc/task-1","baseRef":"main","title":"订单导出","summary":"增加 CSV 导出"}}
```

```json
{"type":"res","id":"pub-1","ok":true,"result":{"pushed":true,"remoteBranch":"aifc/task-1","headSha":"1234567890abcdef1234567890abcdef12345678","prTitle":"订单导出","prBody":"增加 CSV 导出"}}
```

推送失败返回 `{ pushed: false, remoteBranch, headSha, error }`，协议错误沿用 `ok: false` 帧。仅推送成功时将 remoteBranch 写入 `VerificationReceipt.publishedBranch` 并透传可选字符串 `prTitle, prBody`。发布与合入分别记录，未合入且已清理仍为 `cleaned_unmerged`。

### 4. 独立执行节点 `@aifc/node-cli`

支持 Node.js 22+，适用于 macOS、Linux 与 Windows WSL2。

```text
aifc-node join --server <http-url> --code <6位码> [--node-id <id>] [--work-dir <dir>]
aifc-node start [--server <ws-url>] [--idle-threshold-sec <n>] [--active-window <HH:MM-HH:MM>] [--no-preempt] [--repo <local-path>]
aifc-node doctor
aifc-node service print-launchd
aifc-node service print-systemd
```

- `join` 调用配对接口，将凭证及连接信息保存到 `~/.aifuturecity/node-credentials.json`，文件权限 `0600`。可指定工作目录。
- `start` 加载凭证，默认连接 gatewayWsUrl，注册时上报探测结果，按协商心跳周期上报闲忙与槽位。空闲阈值单位为秒，活动窗口按本地时间计算，`--no-preempt` 关闭用户回归抢占，`--repo` 声明本地白名单路径。按 dispatch.execute 的 dialect / command 选择非交互驱动，沿用沙箱和临时挂载清理规则。
- `doctor` 扫描 PATH 中的 `claude, codex, gemini, agy, openclaw, aider`，输出版本、可用性、非交互能力与沙箱后端状态。`service` 输出对应平台的守护配置。

## Round 1（P4-Core + Auto MR/PR）共享契约

Stage 1 锁定接口与数据结构。以下为后续网关、节点与门户的实现和验收依据。类型从 `@aifc/protocol` 导入。HTTP 沿用 P0 租户鉴权，时间为 Unix 毫秒。成功默认 200，参数非法返回 400，未认证 401，权限不足 403，资源不存在或跨租户 404，状态冲突 409。租户由网关确定。

### 1. 专家 Bot

| 方法与路径 | 请求 | 成功响应 |
| :--- | :--- | :--- |
| `GET /api/bots` | 当前租户可见范围，含暂停项 | `{ ok: true, bots: ExpertBot[] }` |
| `POST /api/bots` | `CreateExpertBotInput` | `{ ok: true, bot: ExpertBot }` |
| `GET /api/bots/:id` | `:id` 为 botId | `{ ok: true, bot: ExpertBot }` |
| `PATCH /api/bots/:id` | `UpdateExpertBotInput`，数组整体替换 | `{ ok: true, bot: ExpertBot }` |
| `DELETE /api/bots/:id` | 无请求体，有项目绑定或活动派单时返回 409 | `{ ok: true, botId: string }` |
| `GET /api/bots/:id/home` | 完整内容与版本 | `{ ok: true, bundle: BotHomeBundle }` |
| `POST /api/bots/:id/sync` | `BotHomeCasSyncInput` | `BotHomeCasSyncResult` |

- 创建必填 `slug, name, role, dialect`。slug 匹配 `^[a-z0-9][a-z0-9-]{1,47}$`，同租户唯一，重复返回 409，创建后固定。角色为 `super_agent | specialist | qa_reviewer | sub_agent_template`，执行方言与推理强度沿用 `AgentDialectId` 和 `AgentEffortLevel`。
- 可更新 `name, role, dialect, model, effort, paused, primaryNodeId, backupNodeIds, mcpIds, skillIds, permissionMode, maxDailyTokens`。默认未暂停，数组默认空，权限默认 `readonly`，另可选 `workspace_write` 或 `approval_required`。节点、资产必须在本租户授权范围内。暂停阻止新派单。
- 创建可附 `soulMd, memoryMd`，缺省分别使用 `starterBotSoul(name)` 和 `BOT_MEMORY_SEED_INTRO`。后续手工正文变更走 sync，服务端整理见 Round 2。服务端生成 ID、时间、版本、行数和可选的绑定项目数。名册摘要 `specialty` 跳过标题和默认提示，取首个正文段落，含省略号最多 120 字符，无正文为 null。

### 2. Bot Home 与版本冲突

`BotHomeBundle = { bot: ExpertBot, topics: BotMemoryTopicDoc[] }`。每个专题含 `botId, topic, contentMd, revision, updatedAt`。本地文件为 `SOUL.md`、`MEMORY.md`、`memory/<topic>.md`，topic 匹配 `^[a-z0-9][a-z0-9-]{0,39}$`，不接受路径或扩展名。

`POST /api/bots/:id/sync` 可同时写入多份文档，例如

```json
{
  "expectedSoulRevision": 3,
  "soulMd": "# Review\n\n检查订单导出边界。",
  "expectedMemoryRevision": 7,
  "memoryMd": "导出保留前导零 · from: run-42",
  "topics": [{ "topic": "csv", "contentMd": "覆盖空行和引号。", "expectedRevision": 0 }]
}
```

- 只比较和更新提交的文档。SOUL 与 MEMORY 各自从版本 1 开始，提交正文需携带对应预期版本。专题独立计数，新增用 0，省略 expectedRevision 也仅允许新增。空字符串清空正文，省略保留原值。空变更集、重复 topic、孤立版本或非法版本返回 400。
- 在同一事务中校验全部版本。成功返回 `{ ok: true, bundle }`，各写入文档版本加一。任一不匹配则全部不写，HTTP 409 返回 `{ ok: false, conflict: true, conflictFields: ["memoryMd", "topics.csv"], bundle }`。字段名为 `soulMd`、`memoryMd` 或 `topics.<topic>`，bundle 为服务器当前完整快照。客户端保留本地修改，展示差异，合并后带新版本重试。
- 记忆每行一条，新记录在前，来源用 ` · from: ` 分隔。索引及专题在落库、日志和挂载前应用 `redactBotMemorySecrets`，疑似密钥替换为 `[REDACTED]`。禁止主动写入凭证。
- `memoryLineCount` 计完整索引物理行，保留内部空行，末尾换行不额外计数。派单用 `loadedBotMemoryLines` 取前 200 行，存在余行时用 `botMemoryOmittedNote` 提示数量。提示不计入索引，截断结果不得回写。home 和 sync 返回完整脱敏内容。

### 3. 项目成员与指派

| 方法与路径 | 请求 | 成功响应 |
| :--- | :--- | :--- |
| `GET /api/projects/:id/bots` | `:id` 为 projectId | `{ ok: true, bindings: ProjectBotBinding[] }` |
| `POST /api/projects/:id/bots` | `BindProjectBotInput`，按项目与 botId 新增或更新 | `{ ok: true, binding: ProjectBotBinding }` |
| `DELETE /api/projects/:id/bots` | 查询参数 `?botId=<id>`，幂等解绑 | `{ ok: true, botId: string }` |
| `GET /api/projects/:id/roster` | 含暂停与离线成员 | `{ ok: true, roster: BotRosterEntry[] }` |

- 首次绑定必填 botId，teamRole 默认继承 Bot 的 role，`isPrimarySuperAgent` 与 `isPrimaryQaReviewer` 默认 false。更新时省略字段保持原值。两个主岗分别要求对应的 `super_agent` 和 `qa_reviewer` 团队角色，每项目每岗最多一人，指定新人时原子撤销旧标记。解绑保留 Bot 和历史回执。
- 名册含身份、`address`、全局和团队角色、方言与模型、暂停状态、摘要、主岗标记、主备节点、`activeTargetNodeId`、`availability`、`mcpCount, skillCount, memoryLineCount`，不暴露正文。先检查主节点，再按 backupNodeIds 顺序选择符合项目准入、凭证范围、方言和调度条件的节点。无目标时 ID 为 null，可用性展示主节点状态，缺失时为 `offline`。
- 门户将 `@bot:csv-review` 解析为规范地址 `bot:csv-review`。创建 Run 的 tasks[] 及 `POST /api/orchestration/runs/:runId/dispatches`（HTTP 路径提供 runId）或 WS `orchestration.dispatches.start` 可传 `assignedBotId` 或 `assignedBotAddress`，同时提供须指向同一项目成员。暂停、未绑定或无合格节点禁止派发，不自动换人。
- `StartDispatchInput`、`OrchestrationTask`、`WorkerDispatch` 共享可选指派字段及 `routedViaFailover`。网关重验路由，使用备用节点时置 true，实际执行节点见 dispatch.nodeId。未指派时兼容原流程。
- `dispatch.execute` 可附 `mountedBotHome: { botId, slug, name, role, soulMd, memoryMd }`，仅下发此单需要的人格和限行索引。节点在工作树的 `.aifc-runtime/` 临时挂载，结束、取消或失败均清理，不覆盖本机长期配置。

### 4. 项目自动创建 MR/PR

`ProjectSpace`、`CreateProjectSpaceInput`、`UpdateProjectSpaceInput` 共享以下可选配置。示例为项目 PATCH 请求体。

```json
{
  "gitProvider": "gitlab",
  "gitApiBaseUrl": "https://git.example.com/api/v4",
  "gitRepoPath": "team/orders",
  "gitTokenEnvRef": "AIFC_ORDERS_GIT_TOKEN",
  "autoCreatePr": true
}
```

- `gitProvider` 默认 `none`，支持 `github`、`gitlab`、`gitea`。开启自动创建需有效提供方、受信任的 HTTPS API 根地址、与项目匹配的仓库路径（含命名空间）和凭证引用。拒绝含凭证的 URL。仅允许网关批准的租户、仓库和 API 主机组合。
- `gitTokenEnvRef` 只存经授权的环境变量名（`^[A-Za-z_][A-Za-z0-9_]*$`）。拒绝明文 Token、任意环境变量读取及跨主机转发。网关运行时解析，密钥不得进入项目记录、节点参数、响应、日志或回执。
- `autoCreatePr` 默认 false。仅当 Run 开启 publishBranch、门禁通过且分支推送成功后，网关才可按此开关创建 GitLab MR 或 GitHub/Gitea PR。源为 publishedBranch，目标为 Run 的 baseBranch，缺省用项目 defaultBranch，复用 prTitle/prBody。重试先按仓库和源、目标分支查找已有开放请求。创建不授予自动合并权限。

| VerificationReceipt.prState | 语义与可选字段 |
| :--- | :--- |
| 缺省 | 未发布或旧回执，不能推断已提单 |
| `draft_only` | 已发布，仅保留标题和正文草稿，无远端提单 |
| `opened` | 已创建或复用，返回 `prProvider, prUrl, prNumber`，GitLab 使用项目内 IID |
| `failed` | 自动创建失败，返回 `prProvider` 和脱敏的 `prError`，保留已发布分支与真实门禁结果 |

### 5. @aifc/node-cli 的 Bot 命令

```text
aifc-node bot register --slug <slug> --name <name> --role <role> --dialect <dialect> [--home <dir>]
aifc-node bot sync --id <botId> [--home <dir>]
aifc-node bot list [--project <projectId>]
```

沿用已配置的网关地址和租户业务鉴权。默认目录为 `~/.aifuturecity/bots/<slug>/`。

- register 调用创建接口，可导入本地人格和索引，随后按 sync 规则上传专题。输出 botId 和规范地址，保存版本基线。slug 冲突禁止覆盖。
- sync 读取 home，与本地上次同步基线比较，拉取仅远端变化的文件，提交本地变更时使用基线版本。首次同步若已有不同内容，先报告差异。双端冲突或 409 时保留本地文件，输出冲突字段并以非零码退出，禁止盲目重试。
- list 默认读取租户 Bot 列表，指定项目时读取 roster，展示地址、角色和暂停状态，项目视图附目标节点与可用性。命令成功退出 0，失败退出非零，不打印凭证或记忆正文。

## Round 2（P5-Core）Agent Team 共享契约

Stage 1 锁定共享类型、调用方式和验收条件。网关、执行节点与前端在后续阶段实现。以下规则优先于前文同名行为。类型从 `@aifc/protocol` 导入，新增快照字段均可省略，时间戳使用 Unix 毫秒。

### 1. HTTP 接口

沿用租户业务鉴权和项目权限。请求体为 JSON，路径参数由调用方编码。成功返回 200，失败返回 `{ ok: false, error: string, code?: string }`。参数错误用 400，未认证用 401，权限不足用 403，资源不存在或跨租户用 404，状态冲突用 409。

| POST 路径 | 请求体 | 成功响应 |
| --- | --- | --- |
| `/api/orchestration/subagents/spawn` | `SubAgentSpawnInput`，必填 `parentDispatchId, title`，可选 `runId, target, editablePaths, assignedBotAddress, dialect, command, gateCommand, worktreeMode, mountedAssetIds, autoDispatch` | `SubAgentSpawnResponse`，含 `{ ok: true, runId, parentTaskId, nestedDepth, task, dispatch? }` |
| `/api/orchestration/runs/:runId/mail` | `{ dispatchId?: string, from?: string, to?: string, type: OrchestrationMailType, subject?: string, body: string, replyToMailId?: string }` | `{ ok: true, mail: OrchestrationMail, snapshot: OrchestrationRunSnapshot }` |
| `/api/orchestration/tasks/:taskId/review-verdict` | `SubmitReviewVerdictInput`，含 `{ reviewerBotId?, reviewerDispatchId?, reviewedCommitSha?, verdict, summary, blockingIssues?: string[] }` | `SubmitReviewVerdictResponse`，含 `{ ok: true, task, reworkTriggered, reworkDispatch? }` |
| `/api/orchestration/dispatches/:dispatchId/tool-approval` | `ToolApprovalRequestInput`，含 `{ toolName, argumentsSummary?, reason }` | `ToolApprovalRequestResponse`，含 `{ ok: true, itemId, status }` |
| `/api/bots/:id/tidy-up` | `BotMemoryTidyUpInput`，含 `{ lineCap?: number, dryRun?: boolean }` | `BotMemoryTidyUpResult`，含 `{ ok: true, botId, beforeLines, afterLines, deduplicatedCount, archivedTopics: Array<{ topic, count }>, memoryRevision, memoryMd }` |
| `/api/experiences/:id/crystallize-skill` | `CrystallizeSkillInput`，含 `{ namespace?, name?, version?, visibility?: AssetVisibility, autoBindBotIds?: string[] }` | `CrystallizeSkillResponse`，含 `{ ok: true, skill: SkillAsset, sourceExperienceId, boundBotIds: string[] }` |

### 2. 三层任务与信箱

根派单深度为 0，子任务为 1，孙任务为 2。网关从父派单确定 Run 和父任务，校验显式 runId 一致，按父深度加一计算子深度。旧根记录缺省按 0 处理。若 `nestedDepth > 2`，返回 `400 MAX_NESTED_DEPTH_EXCEEDED`，不得创建任务、派单或工作树。子任务写入 `parentTaskId, spawnedByDispatchId, nestedDepth`，子派单写入 `parentDispatchId, nestedDepth`。子任务可写范围受父任务约束。仅 `autoDispatch: true` 请求立即派发，实际派发后才返回 dispatch。

| type | 唤醒收件人 | 为发送派单建立 Hold |
| --- | --- | --- |
| `status` | 否 | 否 |
| `question`、`handoff`、`review_request` | 是 | 是 |
| `reply`、`escalation`、`worker_done`、`review_verdict` | 是 | 否 |

派单发信时用 dispatchId 标识发送方，网关校验其归属及 `from` 身份。建立 Hold 时置 `waiting_reply`，记录 `holdMailId = mail.mailId` 和 `holdExpiresAt = mail.createdAt + 86400000`。在 `now < holdExpiresAt` 且尚未解除时发送 `status` 返回 `409 HOLD_ACTIVE_REPLY_REQUIRED`，不入箱、不唤醒、不续期。匹配原信的 `reply` 或对应评审的 `review_verdict` 通过 replyToMailId 解除 Hold，无关邮件不能解除。到期即允许 status，超时不代表审批或评审通过。旧发送入口与 WS 遵循相同规则。

### 3. 异构 QA 与返修

项目创建和更新支持 `requireQaReview?: boolean`，缺省关闭。关闭时任务为 `not_required`。开启时执行门禁通过后转为 `pending_review`，选择不同于执行 Bot 且方言不同的 `qa_reviewer`，记录 `reviewerBotId, reviewerBotAddress, reviewerDispatchId` 并发送 `review_request`。无合格评审时保留待审并提示人工处理。待审期间保留工作树，禁止结项与自动合入。

网关按认证身份校验当前评审，显式评审 ID 必须匹配，禁止自审。非待审或过期派单提交返回 409。裁决写入 reviewStatus，摘要与阻断项写入 reviewFeedback，并发送 review_verdict。仅提交裁决接口可改变评审结果。

- `approved` 允许继续既有结项与合入流程，`reworkTriggered: false`。
- `changes_requested` 阻止合入，按现有返修预算处理。触发返修时返回 `reworkTriggered: true`，已派发则附 reworkDispatch。新回执过门禁后重新送审。预算耗尽转 Needs You，返回 `reworkTriggered: false`。

### 4. WS 装配与工具审批

`/ws/node-bridge` 的 `dispatch.execute` 保留原响应，新增两个可选参数。

- `capabilityManifest: EffectiveCapabilityManifest` 与 WorkerDispatch 同一份快照。按 `platform_baseline → project_space → expert_bot → task_override` 从低到高装配。按 kind 和 id 去重，同项取高层版本，低层强制审批不得被覆盖。items 每项含 `{ id, kind, name, version, layer, requiresApproval? }`，按 kind 分出 mcpIds 和 skillIds，resolvedAt 为解析时间。实际挂载仍使用通过权限校验的 mountedAssets。
- `teamRuntimeContext: { gatewayHttpUrl: string, runId: string, taskId: string, dispatchId: string, nestedDepth: number }` 用于本单 HTTP 回调。各 ID 与外层派单一致，URL 不携带凭证。旧节点可忽略新增字段。

高风险工具执行前提交 tool-approval，仅传脱敏参数摘要。itemId 关联 Needs You 的 `policy_gate` 项。审批状态 `pending` 时挂起，`rejected` 时拒绝，仅 `approved` 允许本次调用。请求成功本身不授予权限。

前端 `/ws` 复用 `orchestration.mail.send`（请求体另加 runId）和 `orchestration.mail.reply`（mailId 指向原信）。沿用原有响应帧，Hold 冲突在错误帧返回同名业务码。订阅上文的 `orchestration.updated` 刷新任务和派单快照，按 `orchestration.wakeup` 展示可唤醒邮件与审批项，按 `orchestration.rework_triggered` 跟踪返修。status 不产生 wakeup。

### 5. 记忆整理与技能结晶

整理完整 MEMORY.md，去重后将超限内容归档至专题，行数沿用 Round 1 口径。lineCap 为正整数，默认 200。dryRun 默认 false，设为 true 时返回预计正文、行数和归档统计，保留原版本且不写入。实际变更原子更新索引与专题版本，后续 sync 仍检查版本冲突。

结晶使用路径指定的可见经验生成 Skill，省略的元数据由网关生成，visibility 沿用资产权限。仅绑定有权限的目标 Bot，boundBotIds 返回实际绑定列表，未指定绑定时返回空数组。sourceExperienceId 保留来源，技能在后续派单装配时生效。

### 6. @aifc/node-cli team 子命令

以下六条命令依次映射第 1 节的六个 POST。每条均可追加 `--json <object>` 传入其余请求体字段，重复字段值冲突时报参数错误。

```text
aifc-node team spawn --title <title> [--parent-dispatch-id <id>] [--auto-dispatch]
aifc-node team mail --type <type> --body <text> [--to <address>] [--run-id <id>] [--dispatch-id <id>] [--reply-to-mail-id <id>]
aifc-node team review-verdict --task-id <reviewedTaskId> --verdict <verdict> --summary <text> [--reviewed-commit-sha <sha>]
aifc-node team tool-approval --tool-name <name> --reason <text> [--dispatch-id <id>]
aifc-node team tidy-up --bot-id <id> [--line-cap <n>] [--dry-run]
aifc-node team crystallize-skill --experience-id <id> [--name <name>] [--version <version>]
```

父派单、发送派单、工具派单和 Run 缺省取 teamRuntimeContext。缺少上下文时须显式提供必需 ID 并使用已配置网关。评审命令的 task-id 指被审任务，当前派单作为 reviewerDispatchId。沿用租户鉴权，成功向标准输出写响应 JSON，退出 0。失败向标准错误写脱敏错误及业务码，退出非零。不得记录凭证或将记忆正文写入诊断日志。

## Round 3 (Enterprise Security, Hosted Cloud Workspace MCP, WIP Patch Preemption Handoff & Production Observability)

Stage 1 锁定共享类型和接口语义。以下为后续实现与联调的验收依据，接口上线状态另行确认。类型从 `@aifc/protocol` 导入。新增的项目、任务与节点字段均可省略，旧客户端可继续沿用原流程。

### 1. 企业认证与权限（P3B-1）

| 接口 | 调用与响应 |
| --- | --- |
| `GET /api/auth/providers` | 登录前读取 `ListAuthProvidersResponse`。按 `mode`（`enforce` 或 `compat`）、`nodeEnv` 和各项 `enabled` 展示入口。提供方为 `oidc`、`feishu`、`dev_token`，只返回公开配置。 |
| `POST /api/auth/sso/exchange` | 提交 `SsoExchangeRequest`，选择 `oidc` 或 `feishu`，按流程提供 `code` 与 `redirectUri` 或 `idToken`。成功返回 `SsoExchangeResponse`，含 `token`、`expiresAt`、`user`。网关核验身份与租户，客户端的 `requestedRole` 仅为申请。 |
| `GET /api/auth/me` | 返回 `AuthMeResponse`。以 `authenticated` 判断认证状态，`user` 含用户与租户 ID、原始 `role`、`normalizedRole`、`permissions`、显示名和可选邮箱、身份提供方。 |
| `POST /api/auth/dev-token` | 沿用开发态签发协议。`NODE_ENV=production` 时禁用并返回 HTTP 403，前端隐藏该入口。 |

受保护请求沿用 `Authorization: Bearer <jwt>`。网关先验证身份、租户和项目访问范围，再校验权限。强制认证下缺少有效身份返回 `401 UNAUTHORIZED`，角色权限不足返回 `403 FORBIDDEN_ROLE`。前端按 `permissions` 控制按钮，服务端独立校验。项目的 `ownerUserId` 标识负责人。

| 规范角色 | 兼容的旧值 | 权限 |
| --- | --- | --- |
| `org_admin` | `admin`、`superadmin` | 全部 15 项，含 `org:manage`、`node:revoke` |
| `project_owner` | `owner`、`lead` | 除 `org:manage`、`node:revoke` 外的 13 项，即开发者权限加 `project:write`、`project:delete`、`node:pair`、`asset:write` |
| `developer` | `member`、`user` 及其他未知值 | `project:read`、`run:dispatch`、`run:approve`、`workspace:hosted`、`artifact:write`、`artifact:read`、`bot:write`、`bot:read`、`metrics:read` |
| `node_contributor` | `node`、`contributor` | `project:read`、`node:pair`、`bot:read`、`bot:write`、`artifact:read` |

### 2. 私有仓库短期凭证（P3B-2）

`POST /api/projects/:id/git-credentials/mint` 为已授权项目签发 `MintScopedGitAuthResponse`，含 `projectId` 和 `grant`（`username`、`token`、`expiresAt`、可选 `provider`）。网关从项目 `gitTokenEnvRef` 解析凭证，长期密钥留在网关。授权仅限目标仓库与有效期。

网关可在 `worktree.provision` 或 `worktree.publish_branch` 中附带 `gitAuth`。node-cli 仅为本次 Git 子进程设置临时 `GIT_ASKPASS`，成功、失败或取消后均清理。过期须重新签发。禁止把凭证写入仓库 URL、Git 配置、日志或制品。

### 3. 项目制品黑板与抢占恢复（P3B-4）

| 接口 | 权限 | 契约 |
| --- | --- | --- |
| `GET /api/projects/:id/artifacts` | `artifact:read` | 列出当前项目制品，按 `artifactId` 定位详情。 |
| `POST /api/projects/:id/artifacts` | `artifact:write` | 提交 `CreateProjectArtifactInput`，必填 `kind`、`name`、`content`。服务端生成 `ProjectArtifact` 的归属、ID、`sha256`、`sizeBytes` 和创建时间。 |
| `GET /api/projects/:id/artifacts/:artifactId` | `artifact:read` | 读取 `ProjectArtifact`，包含正文及可选的运行、任务、来源节点、派单与版本信息。 |
| `DELETE /api/projects/:id/artifacts/:artifactId` | `artifact:write` | 删除指定项目制品，成功后刷新列表。 |

制品类型为 `wip_patch`、`design_doc`、`test_report`、`bundle`、`note`。抢占交接按以下顺序进行。

1. 节点在清理工作树前通过 `node.preempted.wipPatch` 提交未提交改动，可附 `baseCommitSha`、`uncommittedFiles`。已有制品可传 `wipArtifactId`。缺少补丁和制品 ID 时沿用原抢占流程。
2. 网关保存 `wip_patch` 或验证已有制品的归属与类型，记录来源派单和节点，在任务写入 `pendingWipArtifactId`、`lastWipNodeId`。
3. 再派单时网关将正文映射到 `dispatch.execute` 的 `resumeWipPatch.patch`，携带 `artifactId` 及可用的基线、文件清单和 `fromNodeId`。接收节点先校验基线并应用补丁，再执行任务。
4. 成功后在 `dispatch.completed` 回报 `wipAppliedArtifactId`。仅当回执匹配当前待恢复 ID 时清除待恢复标记。冲突时保留制品和待恢复记录，避免覆盖新改动或误报成功。

### 4. Mode B 云端工作区与 Workspace MCP（P3B-5）

`ProjectSpace.workspaceMode` 支持 `hybrid`、`endpoint_mirror`、`hosted_mcp`。托管操作要求 `workspace:hosted`。

- `GET /api/projects/:id/hosted-workspaces` 列出 `HostedWorkspace`，含分支、基线、`headSha`、创建人、到期时间和状态（`active`、`closed`、`failed`）。列表不含令牌。
- `POST /api/projects/:id/hosted-workspaces` 接收 `CreateHostedWorkspaceInput`，可传 `runId`、`taskId`、`branchName`、`baseRef`、`ttlMinutes`。返回 `CreateHostedWorkspaceResponse`，含 `workspace`、`mcpToken`、`mcpEndpointPath`、`expiresAt`。
- `DELETE /api/projects/:id/hosted-workspaces/:workspaceId` 关闭工作区并终止访问。仅未过期且处于 `active` 的工作区接受工具调用。

客户端向返回的 `mcpEndpointPath`（`POST /api/mcp/workspaces/:workspaceId`）发送 JSON-RPC 2.0，使用 `Authorization: Bearer <mcpToken>`，令牌仅限该工作区。每次请求使用独立的 `id`，响应回显同一 `id`，返回 `result` 或 `error`（`code`、`message`、可选 `data`）。

| 方法 | 行为 |
| --- | --- |
| `initialize` | 交换协议版本、客户端与服务端信息、能力声明。 |
| `tools/list` | 从 `result.tools` 读取 `WorkspaceMcpToolDefinition[]`，每项含 `name`、`description`、`inputSchema`。 |
| `tools/call` | 传 `params.name` 和符合对应 schema 的 `params.arguments`。文件操作限制在工作区内。 |

工具集为 `fs_list`、`fs_read`、`fs_write`、`code_search`、`run_gate`、`git_status`、`git_diff`、`git_commit`、`git_publish_branch`。查询工作树状态示例：

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"git_status","arguments":{}}}
```

### 5. 沙箱、资源用量与预算熔断（P3B-3）

节点可声明 `bubblewrap` 后端。项目 `outboundAllowedDomains` 映射到 `SandboxPolicy.outboundPolicy.allowedDomains`，启用 `enforceAllowlist` 时阻止未获准的域名。`resourceLimits` 可设 `nice`、`maxMemoryMb`、`maxCpuPct`、`dailyTokenBudget`、`taskTokenBudget`。节点在完成事件上报 `tokensUsed`，失败原因可为 `budget_exceeded`、`memory_limit_exceeded` 或 `network_blocked`。

`GET /api/metrics/resource-usage` 要求 `metrics:read`，提供当前租户的 `ResourceUsageSnapshot`，按 `tenantId`、`dateKey` 展示 `tokensUsed`、`executionMs`、`preemptions`、可选日预算和 `circuitOpen`。达到适用日预算时熔断，新派单返回 `429 DAILY_BUDGET_EXCEEDED`。前端展示用量与预算，停止自动重试，刷新快照确认熔断解除后再派单。

### 6. 外部触发器（P4-4）

- `POST /api/connectors/webhook/:projectId` 按项目 `webhookSecretEnvRef` 引用的服务端密钥校验来源。请求为 `ExternalWebhookTriggerInput`，必填 `goal`，可带 `title`、`botSlug`、`baseRef`、`autoPlan`、`autoDispatch`、`externalRef`。成功返回 `ExternalTriggerRunReceipt`，含 `runId`、`projectId`、`plannedTaskCount` 和可选 `assignedBotSlug`。
- `POST /api/connectors/feishu/events` 处理回调验证与事件订阅。核验来源后将触发事件映射到已绑定租户和项目，按事件标识去重，避免重复创建运行。
- `POST /api/connectors/feishu/card-action` 将卡片操作归一为 `FeishuCardActionPayload`（必填 `itemId`、`resolution`，可选 `retry`、`operatorId`）。核验操作者身份与审批权限后处理目标事项。外部派单同样受项目范围和日预算约束。

### 7. Prometheus 生产观测

`GET /metrics` 供 Prometheus 抓取，返回文本格式指标。监控派单结果、执行耗时、抢占次数、令牌用量和预算熔断状态。限制抓取端访问范围，标签不得包含凭证、仓库 URL、补丁正文或用户输入。前端用量展示使用第 5 节的 JSON 接口。

## H-01 执行节点、任务接力与故障分析

类型由 [`@aifc/protocol`](../packages/protocol/src/index.ts) 导出。部署、操作和验收见[节点接入与运行复盘](harness-runtime.md)。本轮只更新主仓，旧端点和不声明扩展的宿主继续可用。

### 执行节点与回执

`/ws/openclaw-inbound` 注册的桥在节点池中显示为 `hostType: "openclaw"` 和 `supportsWorktree: false`。界面应区分消息调用和需要 Git 工作树的执行任务。显式选择桥时，仅可派发授权范围内的 `openclaw` 方言、`current` 模式任务。该桥只能受理 OpenClaw RPC，请勿将受理回执显示为已通过门禁或已提交代码。明确请求隔离模式将返回 `NODE_CAPABILITY_MISMATCH`。

有入站桥时，`openclaw.chat.send` 的显式 `assistantId` 定位到已注册的桥。新连接以同一 ID 接管时会关闭旧连接，关闭码为 `4009`。在途请求以失败结束，下一次调用才使用新连接。客户端不能将同一会话、同一运行在其他连接上的消息当作本次回复。`openclaw.status` 的 `hello` 和 `platformHello` 仅包含可公开的握手元数据。

| 位置 | 字段及行为 |
| --- | --- |
| `node.register.capabilities` | 节点用 `harnessVersion: 1` 请求扩展，`maxConcurrentSlots` 是 1 到 `MAX_NODE_SLOTS`（8）的整数。仅当 `node.register_ok` 同时回显 `harnessVersion: 1` 时生效。 |
| `node.heartbeat` | `activeSlots` 和 `maxSlots` 分别报告占用与容量。网关保留尚未反映在心跳中的派单占位。 |
| `dispatch.execute` | 协商后携带正整数 `leaseToken`，对应 `WorktreeLease.fenceToken`。同一任务每次新派单代次递增。日志、提问、完成、失败及抢占事件回显本次代次。 |
| `dispatch.completed`、`dispatch.failed`、`node.preempted` | 协商后携带稳定的 `eventId`，原事件重发沿用同一值。可附加 `lastLogSeq` 和 `truncatedLogChunks` 量化日志缺口。 |
| `node.event_ack` | 返回 `eventId`、`accepted` 和可选的 `duplicate`。同一终态重复到达不会重复结算。明确拒绝的过期事件停止重发。没有确认的终态暂留当前节点进程内重发。 |
| `node.register.activeDispatches` | 重连时上报 `{ dispatchId, runId, taskId, leaseToken, state }` 数组。`running` 为仍在运行，`finishing` 为正在收尾或等待确认。原派单无法核实则走失联处理，不根据缺席推断进程已退出。 |

新协议下，节点应收到 `node.register_ok` 后再处理 RPC。短暂断线后，默认有 10 秒重连时间。身份撤销立即生效。网关核对运行、任务、节点、派单和租约，再确认终态。相同事件的合法重发只结算一次。没有收到确认时，节点保留原事件并重试。客户端应保持 `gatePassed` 的布尔类型和 `exitCode` 的整数类型。

任务通过验收后，`leaseStatus: "active"` 与 `failureReason: "worktree_error"` 同时出现表示清理尚未确认。请提示操作员先检查未提交内容。已结束的派单可调用 `POST /api/orchestration/dispatches/:dispatchId/cleanup` 并传入 `{"force":false}` 重试，以 `cleaned` 和租约状态为准。

### 编排与评审

- 任务图必须无环，引用可解析且键唯一。无效图返回 HTTP 400 和 `INVALID_DEPENDENCY_GRAPH`。同一任务竞争派单返回 HTTP 409 和 `TASK_LEASE_CONFLICT`，节点没有空闲槽位时显式派单返回 HTTP 409 和 `NODE_SLOT_FULL`。
- `POST /api/orchestration/tasks/:taskId/review-verdict` 增加可选的 `reviewedCommitSha`。指定时须与当前待审回执完全一致，版本过期返回 HTTP 409 和 `REVIEW_COMMIT_MISMATCH`，保留原待审状态。
- 子任务能使用的 MCP 与 Skill 受父级有效授权约束。请求中显式超出授权时返回 HTTP 403，默认继承不会放宽父级审批要求。
- 派单与评审业务错误遵循 `{ ok: false, error: { code, message } }`，调用方应按状态码和 `code` 处理。

### 运行中和结束后的只读查询

区分执行和验收阶段时，先检查每次尝试的 `gate.executed`。进程在门禁启动前异常退出时，即使退出码与某次门禁失败相同，也不应报告成 `gate_failed`。新版分析会重新判断有充分证据的旧运行，已归档的状态记录及其序号保持原样。

两个端点都需要当前租户的已认证身份和 `metrics:read`。未认证返回 401，权限不足返回 403。跨租户与不存在的运行均返回 404。无需订阅实时日志即可使用。

| GET 路径 | 响应 |
| --- | --- |
| `/api/orchestration/runs/:runId/analysis` | [`RunAnalysis`](../packages/protocol/src/harness.ts)。包含 `runStatus`、`generatedAt`、`summary`、`tasks`、`edges` 和 `rootCauses`。 |
| `/api/orchestration/runs/:runId/state-graph?after=0&limit=200` | `RunStateGraph`。按运行内 `seq` 升序返回 `transitions`，只取 `seq > after` 的记录。`after` 默认 0，须为非负安全整数。`limit` 默认为 200，范围 1 到 500，参数不合法返回 400。 |

`nextSeq` 是本页最后一条序号，空页沿用 `after`。当 `hasMore` 为真时，用 `after=nextSeq` 请求下一页。若提供 `causedBySeq`，它指向同一运行内较早的关联事件。时间均为 Unix 毫秒，时长为毫秒。

故障记录区分 `active` 和 `recovered`，提供分类、置信度、直接任务、传递影响、可验证证据与处置建议。展示时应区分“无活动故障”和“全部任务已完成”。日志摘要提供字节数、块数、白名单信号及序号。若有 `missingChunks` 或 `truncatedChunks`，提示观测不完整。诊断响应不包含邮件正文、原始日志、命令、补丁、凭据或自由文本执行摘要。

依赖边 `depends_on` 从依赖方指向前置任务，展示数据流时应反向绘制。委派边 `delegated` 从父任务指向子任务，`retry` 从旧派单指向新派单。图与分析为只读查询。参数错误返回 400 和 `INVALID_QUERY`，查无运行时返回 404 和 `RUN_NOT_FOUND`，这两种错误体为 `{ ok: false, error: string, code: string }`。

## Round 4（R4）：统一 IM 渠道管理（飞书/企业微信）与多供应商切换/熔断代理

Step 1 锁定共享类型、HTTP 契约与 `/ws/node-bridge` 增量字段，作为网关（`@aifc/backend-gateway`）、执行节点（`@aifc/node-cli`）与主前端（`AIFutureCity-Web/Aifuturecity`）的唯一事实来源（SSOT）。所有类型均由 `@aifc/protocol` 导出，时间戳统一为 Unix 毫秒。

### 1. 安全与零侵入红线

1. **零明文密钥入库与回传**：所有密钥字段（`appSecretEnvRef`、`verificationTokenEnvRef`、`encryptKeyEnvRef`、`apiKeyEnvRef`）**仅允许存储合法环境变量名**（匹配 `^[A-Za-z_][A-Za-z0-9_]*$`，可使用 `isValidEnvRefName` 校验）。严禁传入、落库或在任何 HTTP/WS 响应中回传真实 `appSecret`、`encryptKey`、`EncodingAESKey` 或 `apiKey`；接口仅通过布尔标记（`hasAppSecret`、`hasVerificationToken`、`hasEncryptKey`、`hasApiKey`）提示服务端是否已解析到非空凭据。
2. **SSRF 强制校验**：自定义 `apiBaseUrl`、`wsEndpoint`（`wss://` 掩码为 `https://` 校验）及供应商 `baseUrl` 均须通过服务端主机与私网/元数据地址（如 `169.254.169.254`）防护校验；本地供应商仅在 `providerType === "local" | "cc-switch-mirror"` 时允许显式白名单回环地址。
3. **本机零侵入**：`aifc-node` 对 `~/.cc-switch/cc-switch.db` 严格采用 `readOnly: true` 只读打开，绝不读取 `settings_config` 中的敏感密钥、绝不改写本地库或 `~/.openclaw`；按单代理环境变量（`ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` / `GEMINI_API_BASE`）仅注入本次 CLI 子进程，任务结束立即销毁。

### 2. 统一 IM 渠道管理与多平台回调 HTTP API

管理端点统一走租户 JWT 鉴权（`enforce` / `compat`）与 RBAC 权限校验；回调端点加入免 JWT 白名单，按对应平台签名/Token 与加密规则核验。

| Method | Path | 权限 / 鉴权 | 请求体 / 查询参数 | 成功响应 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/im/channels` | `project:read` | 可选 `?platform=feishu\|lark\|wecom&projectId=<id>` | `ListImChannelsResponse`（`{ ok: true, channels: ImChannelConfig[] }`） |
| `POST` | `/api/im/channels` | `org:manage` 或 `project:write` | `CreateImChannelInput` | `ImChannelResponse`（`{ ok: true, channel: ImChannelConfig }`） |
| `PATCH` | `/api/im/channels/:channelId` | `project:write` | `UpdateImChannelInput`（可传 `null` 清空可选绑定） | `ImChannelResponse`（`{ ok: true, channel: ImChannelConfig }`） |
| `DELETE` | `/api/im/channels/:channelId` | `project:write` | 无请求体（自动停止活跃 `longconn` 长连接） | `DeleteImChannelResponse`（`{ ok: true, channelId: string }`） |
| `POST` | `/api/im/channels/:channelId/test` | `project:write` | 无请求体 | `ImChannelTestResult` |
| `POST` | `/api/im/channels/:channelId/reconnect` | `project:write` | 无请求体（仅 `connectionMode === "longconn"`） | `ImChannelReconnectResponse`（`{ ok: true, channel, connected }`） |
| `GET` | `/api/im/sessions` | `project:read` | 可选 `?channelId=<id>&runId=<id>` | `ListImSessionsResponse`（`{ ok: true, sessions: ImSessionBinding[] }`） |
| `POST` / `GET` | `/api/im/webhooks/:channelId` | 平台签名/加密校验（免 JWT 白名单） | 飞书 `url_verification`/加密事件/卡片回调；企微 `GET echostr` 验签或 `POST` AES-256-CBC 报文/`msgtype="stream"` 拉流 | 按平台协议原样返回 challenge / 明文或加密响应（`< 200ms` 异步 ACK，5 分钟 `eventId \|\| messageId` 幂等去重） |
| `POST` | `/api/connectors/feishu/events` | Token/签名校验（向后兼容白名单） | 飞书事件回调载荷 | 内部委托默认飞书 `ImChannelAdapter` 处理 |
| `POST` | `/api/connectors/feishu/card-action` | Token/签名校验（向后兼容白名单） | 飞书交互卡片动作回调载荷 | 支持 `needs_you` 审批、`/stop` 中止与重试按钮回调 |

#### 2.1 创建飞书长连接渠道请求与响应示例（`POST /api/im/channels`）

```json
{
  "platform": "feishu",
  "name": "研发协同飞书机器人",
  "projectId": "proj_orders",
  "connectionMode": "longconn",
  "sessionMode": "thread",
  "region": "cn",
  "appId": "cli_a6f01234567890ab",
  "appSecretEnvRef": "AIFC_FEISHU_APP_SECRET",
  "defaultBotSlug": "backend-lead",
  "streamOutputEnabled": true,
  "status": "active"
}
```

```json
{
  "ok": true,
  "channel": {
    "channelId": "imch_feishu_01",
    "tenantId": "tenant_default",
    "projectId": "proj_orders",
    "platform": "feishu",
    "name": "研发协同飞书机器人",
    "connectionMode": "longconn",
    "sessionMode": "thread",
    "region": "cn",
    "appId": "cli_a6f01234567890ab",
    "appSecretEnvRef": "AIFC_FEISHU_APP_SECRET",
    "hasAppSecret": true,
    "hasVerificationToken": false,
    "hasEncryptKey": false,
    "defaultBotSlug": "backend-lead",
    "streamOutputEnabled": true,
    "status": "active",
    "lastConnectedAt": 1767075000000,
    "createdAt": 1767075000000,
    "updatedAt": 1767075000000
  }
}
```

#### 2.2 创建企业微信（WeCom）渠道请求示例（`POST /api/im/channels`）

企业微信支持智能机器人长连接（`connectionMode: "longconn"`）与加密 Webhook（`connectionMode: "webhook"`）双模式；无原生嵌套话题时 `sessionMode` 默认使用 `"user"`（按 `${channelId}:${chatId}:${userId}` 绑定 Run）：

```json
{
  "platform": "wecom",
  "name": "企微研发智能助手",
  "projectId": "proj_orders",
  "connectionMode": "webhook",
  "sessionMode": "user",
  "appId": "wecom_bot_orders",
  "corpId": "ww1234567890abcdef",
  "agentId": "1000012",
  "appSecretEnvRef": "AIFC_WECOM_BOT_SECRET",
  "verificationTokenEnvRef": "AIFC_WECOM_TOKEN",
  "encryptKeyEnvRef": "AIFC_WECOM_ENCODING_AES_KEY",
  "streamOutputEnabled": true
}
```

#### 2.3 连通性探测响应示例（`POST /api/im/channels/:channelId/test`）

```json
{
  "ok": true,
  "channelId": "imch_feishu_01",
  "platform": "feishu",
  "connectionMode": "longconn",
  "reachable": true,
  "authenticated": true,
  "botOpenId": "ou_8899aabbccddeeff",
  "botName": "研发协同飞书机器人",
  "latencyMs": 142,
  "checkedAt": 1767075010000
}
```

#### 2.4 会话绑定与内置斜杠指令约定

- `ImSessionBinding.sessionKey` 在 `thread` 模式下为 `${channelId}:${threadId}`，在 `user` 模式下为 `${channelId}:${chatId}:${userId}`。
- 全平台统一支持内置斜杠指令：
  - `/stop`：中止当前会话绑定 Run 下正在执行的 Dispatch；
  - `/status`：返回当前 Run 任务进度、执行节点与门禁摘要；
  - `/bot <slug>`：切换当前会话默认指派的专家 Bot；
  - `/clear`：解绑当前会话与旧 Run，下一条消息开启全新 Run。

### 3. 多供应商档案、故障转移队列与熔断代理 HTTP API

`ProviderAppType` 支持 `"claude" | "codex" | "gemini" | "antigravity" | "openclaw" | "aider" | "openai-compatible"`。

| Method | Path | 权限 / 鉴权 | 请求体 / 查询参数 | 成功响应 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/providers` | `project:read` | 可选 `?appType=<ProviderAppType>` | `ListAgentProvidersResponse`（`{ ok: true, providers, healthByProviderId? }`） |
| `POST` | `/api/providers` | `org:manage` 或 `project:write` | `CreateAgentProviderInput` | `AgentProviderResponse`（`{ ok: true, provider, health? }`） |
| `PATCH` | `/api/providers/:providerId` | `project:write` | `UpdateAgentProviderInput` | `AgentProviderResponse`（`{ ok: true, provider, health? }`） |
| `DELETE` | `/api/providers/:providerId` | `project:write` | 无请求体（若 `isCurrent === true` 须先激活备用项，否则返回 `409`） | `DeleteAgentProviderResponse`（`{ ok: true, providerId }`） |
| `POST` | `/api/providers/:providerId/activate` | `project:write` | 无请求体（原子将该项设为同 `appType` 下唯一 `isCurrent: true`） | `AgentProviderResponse`（`{ ok: true, provider, health? }`） |
| `PUT` | `/api/providers/failover-queue` | `project:write` | `UpdateFailoverQueueInput`（`{ appType, providerIds }`） | `UpdateFailoverQueueResponse`（`{ ok: true, appType, providers }`） |
| `POST` | `/api/providers/:providerId/health-check` | `project:write` | 无请求体 | `ProviderHealthCheckResponse`（`{ ok: true, providerId, health }`） |
| `GET` | `/api/providers/proxy-config/:appType` | `project:read` | 路径参数 `:appType` | `ProviderProxyConfigResponse`（`{ ok: true, config }`） |
| `PUT` | `/api/providers/proxy-config/:appType` | `project:write` | `Partial<Omit<ProviderProxyConfig, "appType">>` | `ProviderProxyConfigResponse`（`{ ok: true, config }`） |
| `GET` | `/api/nodes/:nodeId/providers` | `project:read` | 路径参数 `:nodeId` | `NodeProvidersInspectionResponse` |

#### 3.1 新增供应商请求与响应示例（`POST /api/providers`）

```json
{
  "appType": "claude",
  "name": "Anthropic Enterprise Primary",
  "providerType": "official",
  "baseUrl": "https://api.anthropic.com",
  "apiKeyEnvRef": "AIFC_ANTHROPIC_PRIMARY_KEY",
  "defaultModel": "claude-sonnet-4-20250514",
  "extraEnv": {
    "ANTHROPIC_SMALL_FAST_MODEL": "claude-3-5-haiku-latest"
  },
  "isCurrent": true,
  "inFailoverQueue": true,
  "sortIndex": 0,
  "costMultiplier": 1.0,
  "limitDailyUsd": 50,
  "limitMonthlyUsd": 1000,
  "enabled": true
}
```

```json
{
  "ok": true,
  "provider": {
    "providerId": "prov_claude_01",
    "tenantId": "tenant_default",
    "appType": "claude",
    "dialect": "claude-code",
    "name": "Anthropic Enterprise Primary",
    "providerType": "official",
    "baseUrl": "https://api.anthropic.com",
    "apiKeyEnvRef": "AIFC_ANTHROPIC_PRIMARY_KEY",
    "hasApiKey": true,
    "defaultModel": "claude-sonnet-4-20250514",
    "extraEnv": {
      "ANTHROPIC_SMALL_FAST_MODEL": "claude-3-5-haiku-latest"
    },
    "isCurrent": true,
    "inFailoverQueue": true,
    "sortIndex": 0,
    "costMultiplier": 1.0,
    "limitDailyUsd": 50,
    "limitMonthlyUsd": 1000,
    "enabled": true,
    "createdAt": 1767075100000,
    "updatedAt": 1767075100000
  }
}
```

#### 3.2 更新故障转移队列示例（`PUT /api/providers/failover-queue`）

```json
{
  "appType": "claude",
  "providerIds": ["prov_claude_01", "prov_claude_backup_02", "prov_claude_local_03"]
}
```

列表内供应商按索引顺序更新 `inFailoverQueue: true` 与 `sortIndex: 0..N-1`，同租户同 `appType` 下未包含在数组中的其余供应商自动置 `inFailoverQueue: false`。

#### 3.3 代理与熔断策略默认参数（`GET / PUT /api/providers/proxy-config/:appType`）

由 `createDefaultProviderProxyConfig(appType)` 生成，默认与 `CC-Switch` 对齐：

```json
{
  "ok": true,
  "config": {
    "appType": "claude",
    "proxyEnabled": true,
    "listenAddress": "127.0.0.1",
    "listenPort": 0,
    "autoFailoverEnabled": true,
    "maxRetries": 3,
    "streamingFirstByteTimeoutSec": 60,
    "streamingIdleTimeoutSec": 120,
    "nonStreamingTimeoutSec": 600,
    "circuitFailureThreshold": 4,
    "circuitSuccessThreshold": 2,
    "circuitTimeoutSec": 60,
    "circuitErrorRateThreshold": 0.6,
    "circuitMinRequests": 10
  }
}
```

#### 3.4 查看节点上报的 CC-Switch 发现与健康快照（`GET /api/nodes/:nodeId/providers`）

```json
{
  "ok": true,
  "nodeId": "aifc-node-macbook-01",
  "ccSwitch": {
    "detected": true,
    "dbReadable": true,
    "proxyReachable": true,
    "proxyUrl": "http://127.0.0.1:15721",
    "activeByAppType": {
      "claude": {
        "providerName": "Anthropic Official",
        "failoverCount": 2,
        "costMultiplier": 1.0
      },
      "codex": {
        "providerName": "OpenAI Enterprise",
        "failoverCount": 1,
        "costMultiplier": 0.8
      }
    }
  },
  "supportedProviderAppTypes": ["claude", "codex", "gemini", "antigravity", "openclaw", "aider"],
  "providerHealth": [
    {
      "providerId": "prov_claude_01",
      "appType": "claude",
      "circuitStatus": "closed",
      "consecutiveFailures": 0,
      "errorRate": 0,
      "lastLatencyMs": 310,
      "dailySpendUsd": 4.25,
      "budgetExceeded": false,
      "lastCheckedAt": 1767075120000
    }
  ]
}
```

### 4. `NodeBridge`（`/ws/node-bridge`）增量帧契约（向后兼容）

以下字段均为**可选增量字段**，未升级的旧版 `aifc-node` 省略时网关按默认无代理（`node_default`）兼容处理：

1. **注册能力声明（`node.register.capabilities` / `NodeSummary.capabilities`）**：
   - `ccSwitch?: LocalCcSwitchDiscovery`：只读探测到的本机 `CC-Switch` 数据库与 `127.0.0.1:15721` 代理可达性摘要；
   - `supportedProviderAppTypes?: ProviderAppType[]`：当前节点支持的供应商应用类型集合。
2. **心跳与节点列表健康快照（`node.heartbeat` / `GET /api/nodes` 的 `NodeSummary`）**：
   - `providerHealth?: ProviderHealthSnapshot[]`：节点各供应商熔断器实时状态（`closed | open | half_open`）、连续失败次数、错误率、延迟与预算触顶标记。
3. **派单按单供应商路由（`dispatch.execute.params`）**：
   - `providerRoute?: DispatchProviderRoute`：

```json
{
  "mode": "gateway_profile",
  "appType": "claude",
  "preferredProviderId": "prov_claude_01",
  "failoverProviderIds": ["prov_claude_01", "prov_claude_backup_02"],
  "costBudgetUsd": 5.0,
  "upstreams": [
    {
      "providerId": "prov_claude_01",
      "name": "Anthropic Enterprise Primary",
      "baseUrl": "https://api.anthropic.com",
      "apiKeyEnvRef": "AIFC_ANTHROPIC_PRIMARY_KEY",
      "defaultModel": "claude-sonnet-4-20250514",
      "costMultiplier": 1.0
    },
    {
      "providerId": "prov_claude_backup_02",
      "name": "Backup Relay",
      "baseUrl": "https://relay.example.com/anthropic",
      "apiKeyEnvRef": "AIFC_ANTHROPIC_BACKUP_KEY",
      "costMultiplier": 1.2
    }
  ]
}
```

- `mode === "node_default"`：不注入代理覆盖，沿用节点本机 CLI 默认配置；
- `mode === "cc_switch_proxy"`：将本次 CLI 子进程的对应 `*_BASE_URL` 指向本机可达的 `CC-Switch` 代理（默认 `http://127.0.0.1:15721`）；
- `mode === "gateway_profile"`：由 `aifc-node` 启动绑定 `127.0.0.1:<随机空闲端口>` 的单任务轻量 Failover Proxy，签发一次性 `scopedProxyToken`，遇到 `429 / 502 / 503 / 504`、首字节超时或日/月预算触顶时自动按 `failoverProviderIds` 顺序切源；队列全部耗尽超预算时上报 `reason: "budget_exceeded"` 升级至 `NeedsYou`，绝不无限自动返修。
