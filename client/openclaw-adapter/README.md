# `@aifc/client-openclaw-adapter`

网关可通过 WebSocket 直连 OpenClaw，也可以让设备通过常驻桥主动接入平台。需要自动建工作树、运行验收命令和回传 Git 提交的机器，请按[执行节点接入指南](../../docs/harness-runtime.md)运行 `aifc-node`。

## 直连检查

在仓库根目录执行 `pnpm install --frozen-lockfile` 和 `pnpm build`。通过进程环境注入 OpenClaw 颁发的 `OPENCLAW_LOCAL_TOKEN`。如果 REST 入口使用不同的凭据，另设 `OPENCLAW_REST_TOKEN`。检查脚本也可以从本仓未跟踪的本地环境文件读取配置，环境变量优先。

```bash
export OPENCLAW_LOCAL_URL=ws://127.0.0.1:18789
export OPENCLAW_BASE_URL=http://127.0.0.1:18789
export OPENCLAW_LOCAL_AGENT_ID=main
pnpm test:client:connection
pnpm test:client:openai
```

这两个命令会实际请求模型，可能产生费用。将 `main` 换成本机的 Agent ID。使用未设置会话名的默认探测会创建新会话。REST 入口需已启用 `/v1/chat/completions`。连接检查执行握手、可用 Agent 和健康状态查询、用量和配置查询、任务派发及聊天。REST 检查分别验证一次性和流式回复。成功日志只报告连接信息和响应大小。只做本地模拟回归可在构建后执行 `pnpm test:harness`。

## 常驻入站桥

先在平台授权该设备，将平台签发或预配置的注册凭据注入 `OPENCLAW_INBOUND_TOKEN`，同时保留独立的本机 `OPENCLAW_LOCAL_TOKEN`。下例适用于本机联调。远程网关请用受信任的 `wss://` 地址。

```bash
export GATEWAY_WS_URL=ws://127.0.0.1:3001/ws/openclaw-inbound
export OPENCLAW_GATEWAY_ASSISTANT_ID=workstation-a
export OPENCLAW_LOCAL_AGENT_ID=main
pnpm --filter @aifc/client-openclaw-adapter bridge:inbound
```

- 每个常驻进程使用不同的 `OPENCLAW_GATEWAY_ASSISTANT_ID`。这是平台选择桥的标识。桥内默认执行 Agent 由 `OPENCLAW_LOCAL_AGENT_ID` 指定。
- 网关的 `GET /api/nodes` 会列出该桥，`hostType` 为 `openclaw`，`supportsWorktree` 为 `false`。在平台 `openclaw.chat.send` 请求中显式传入已注册的 `assistantId` 可选择目标桥。
- 本机或平台链路断开后，桥会释放另一侧并退避重连。明确拒绝注册或同名新桥接管时，原进程停止，避免反复抢占。先核对凭据和标识再重启。SIGINT 或 SIGTERM 可停止当前进程。
- 断开时正在等待的调用会失败。先核对上游是否已接收，防止重复派单。自动重连只负责恢复后续调用。
- 为了兼容早期配置，缺省时两个令牌会相互回退。跨机器部署应分别提供两项，并使用各自的授权范围。脚本无需改写默认 OpenClaw 配置。

## 事件和错误

`sendChat()` 在发请求前监听聊天事件，依据当前连接和受理回执的 `runId` 关联回复。早到的事件只作有限缓存。老版本若不返回 `runId`，一次只在同一会话发起一个请求，避免歧义。终态错误、取消、断连、超时或回调异常都会结束等待。

`OpenClawOpenAIProxy.runTaskStream()` 支持分段 UTF-8、CRLF、注释和多行数据。流式调用方应等待迭代正常结束再提交完整结果。回复为空、上游返回错误、单条事件过大或缺少 `[DONE]` 时会失败。状态和诊断输出不应作为保存原始握手、设备令牌或模型正文的途径。
