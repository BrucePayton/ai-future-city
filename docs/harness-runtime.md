# H-01 节点接入、跨宿主协作与运行复盘

这套功能适用于同一个网关下的多个执行终端。举例说，开发机上的 Codex 完成实现，另一台机器上的 Gemini 获取通过门禁的提交凭证，独立评审后再放行后续任务。运行中可以查到阻塞点，结束后可以核对哪次返修解除了阻塞。

## 如何接入

在需参与执行的电脑上准备 Git、Node.js 22 以上版本和至少一个可非交互调用的 Agent CLI。以下命令均在仓库根目录执行。首次使用先从已获授权的平台取得一次性配对码，放入 `PAIR_CODE`。把 `REPO_ROOT` 设为允许节点操作的本地仓库绝对路径。

```bash
pnpm install --frozen-lockfile
pnpm build
NODE_CLI=client/node-cli/dist/cli.js
node "$NODE_CLI" doctor --max-slots 2
node "$NODE_CLI" join --server "$GATEWAY_HTTP" --code "$PAIR_CODE"
node "$NODE_CLI" start --repo "$REPO_ROOT" --max-slots 2
```

- `GATEWAY_HTTP` 是网关的 HTTP(S) 基址，例如本机的 `http://127.0.0.1:3001`。远程部署使用 HTTPS 和 WSS。配对记录默认保存在 `~/.aifuturecity`。可用 `--home` 或 `AIFC_NODE_HOME` 将不同身份分开。
- `doctor` 显示可执行文件、方言、沙箱后端和候选槽位数。能探测到命令只表示文件可执行，模型授权、依赖和额度由每个宿主自行配置。节点凭据只用于配对后的 WebSocket 连接。
- `start` 的 `--max-slots` 决定本次运行容量，取值 1 至 8，默认 1。按工作负载逐步增加，内存、仓库体积和并行模型的额度都会影响实际容量。多次传入 `--repo` 可登记多个仓库。
- 设备有使用时段限制时，加 `--active-window 22:00-07:00`。按节点所在时区计算。用户恢复活动时，只有 `idle` 任务参与自动抢占。
- 同一进程只维护一条 `/ws/node-bridge` 连接。各任务使用独立工作树和取消信号，修改共享 Git 元数据的操作按仓库串行。探活和取消由 `dispatchId` 定位，不等待其他任务完成。

常驻部署时，在最终运行目录生成启动配置。以下示例保留仓库路径、两个槽位、五分钟空闲阈值和跨午夜的运行时段。命令只打印配置，节点启动时从配对目录加载凭据。

```bash
node "$NODE_CLI" service print-launchd --repo "$REPO_ROOT" --max-slots 2 \
  --idle-threshold-sec 300 --active-window 22:00-07:00
node "$NODE_CLI" service print-systemd --repo "$REPO_ROOT" --max-slots 2 \
  --idle-threshold-sec 300 --active-window 22:00-07:00
```

## 如何分工

本轮借鉴《2026 生成式 AI Harness 工程化开源全景调研》中 OpenHuman 的共享常驻资源、OpenClaw 的长连接控制、ECC 与 Ruflo 的跨宿主治理、DeerFlow 与 DeepAgents 的增量状态记录。复用本仓现有 TypeScript 网关、节点和沙箱，部署时不需要引入新的编排服务。

1. **定义依赖。** 在 `POST /api/orchestration/runs` 的 `tasks` 中用 `key` 和 `dependsOnKeys` 声明先后关系。并行工作应显式拆分，重复键、未知依赖、自环和环路会在创建前被拒绝。每个任务的 `preferredDialect` 和 `spec.gateCommand` 分别约束执行终端与验收命令。
2. **按能力派单。** 网关统一检查租户、项目授权、仓库、方言与可用容量。同一任务同时只有一个写入者。子任务可用的 MCP 工具与技能受父任务的有效清单限制，需审批的工具保持审批要求。
3. **交接结果。** 下游收到直接上游的结构化回执，包括任务编号、提交和合并信息。未合并、未推送的提交在另一台主机上可能不可见。依赖代码内容时，要通过已有合并或发布流程让下游检出对应版本。回执本身不传输代码。
4. **评审特定提交。** 项目启用独立 QA 后，门禁通过还需评审。建议评审者用 `team review-verdict --task-id "$TASK_ID" --verdict approved --summary "$REVIEW_SUMMARY" --reviewed-commit-sha "$REVIEWED_SHA"` 提交与所查版本完全一致的 SHA。旧客户端仍可省略 SHA，此时无法做版本比对。

例如，同一项目可把“编写契约测试”和“核对文档”分配给两个终端，等两者完成后再调度集成检查。下例只展示创建运行时的任务定义。仓库、任务命令与项目授权按实际环境填写。

```json
{
  "tasks": [
    { "key": "spec", "title": "编写契约测试", "preferredDialect": "codex" },
    { "key": "docs", "title": "核对接口文档", "preferredDialect": "gemini" },
    {
      "key": "verify",
      "title": "核验两项交付结果",
      "preferredDialect": "deepseek-harness",
      "dependsOnKeys": ["spec", "docs"],
      "spec": { "gateCommand": "pnpm typecheck" }
    }
  ]
}
```

节点按以下标识声明一次性执行能力。可通过 `doctor` 核对本机实际可用的子集。

| 方言 | 本地命令 |
| --- | --- |
| `codex` | `codex exec` |
| `gemini` | `gemini -p` |
| `claude-code` | `claude -p` |
| `openclaw` | `openclaw agent --session-id <本次执行的 UUID> --message …` |
| `deepseek-harness` | `dsh headless` |
| `antigravity` | `agy -p` |
| `aider` | `aider --message` |

### 如何选用外部终端

| 任务需要 | 建议接入方式 | 可验证的结果 |
| --- | --- | --- |
| 并行编码、隔离执行、门禁和提交回执 | 用 `aifc-node` 登记仓库及可用方言，包括 `openclaw` | 每次尝试有独立租约、工作树和执行记录 |
| 使用已有 Orca 执行宿主 | 将 Orca 的 AIFC 桥接到 `/ws/node-bridge` | 依据节点上报能力调度。旧版本仍可交接提交回执 |
| 远程调用一台现有 OpenClaw | 启动[常驻入站桥](../client/openclaw-adapter/README.md)，为每台设备设置不同的标识 | 能接收聊天和 Agent 调用。接收请求只表示开始处理，不能据此认定已通过门禁或已提交代码 |

编排器会优先为支持工作树的任务寻找执行节点。只支持 OpenClaw RPC 的桥会在节点列表中显示 `hostType: "openclaw"`、`supportsWorktree: false`。向这类桥明确派发 `current` 模式的 OpenClaw 任务时，网关将请求发到指定桥的默认 Agent。请求隔离工作树会得到 `NODE_CAPABILITY_MISMATCH`。需按工作树和 Git 回执自动结项的任务，请登记完整执行节点。

原生 OpenClaw 驱动为每次派单创建独立会话。网关直接发起的编排调用也按运行和派单隔离会话与幂等键。所需上游信息通过任务回执和返修说明传递。用户聊天继续按原来的 `sessionKey` 维持上下文。自定义命令自行管理会话。

## 如何定位问题

在操作员终端使用具备 `metrics:read` 的用户 JWT。通过环境注入 `AIFC_AUTH_TOKEN`，不要把节点配对令牌作为用户凭据。将 `AIFC_GATEWAY_HTTP_URL` 设为签发该 JWT 的网关地址，`RUN_ID` 取自创建运行时返回的 `run.runId`。

```bash
NODE_CLI=client/node-cli/dist/cli.js
node "$NODE_CLI" analyze run "$RUN_ID"
node "$NODE_CLI" analyze run "$RUN_ID" --json
node "$NODE_CLI" analyze graph "$RUN_ID" --after 0 --limit 50 --json
node "$NODE_CLI" analyze graph "$RUN_ID" --follow
node "$NODE_CLI" analyze graph "$RUN_ID" --follow --after 120 --json > changes.ndjson
node "$NODE_CLI" analyze run "$RUN_ID" --html > run.html
```

打开导出的 `run.html` 可以离线查看依赖关系和证据。文件是生成时的快照，运行有新进展时需重新导出。节点和项目标识也可能属于内部信息，请限定分享范围。

`graph --follow` 先读完积压事件，再每秒查询一次新增状态。待人工处理的运行仍可恢复，命令会继续跟踪。运行完成或失败后会读完最后一页并退出。按 Ctrl+C 可随时停止查看，不会取消派单。断网后用最后看到的 `seq` 作为 `--after` 恢复，序号仅对当前运行有效。普通 `--json` 返回一页对象，和 `--follow` 同用时每行输出一条状态变化，适合流水线消费。

| 先看什么 | 如何判断 |
| --- | --- |
| `rootCauses` | 先处理 `active` 项，沿 `directTaskIds` 查故障任务。对照 `transitiveTaskIds` 判断下游影响，独立支线按各自证据处理。 |
| `evidence` | 用 `transitionSeq` 关联状态变化，`dispatchId`、`leaseToken` 和 `logSeq` 定位同一次尝试。门禁退出码与执行进程退出码须分开看。 |
| `tasks[].dispatches` | 对照设备、每次尝试的门禁、日志统计和重试。仅有 stderr 或日志关键字不足以确认根因。 |
| `recoveredByDispatchId` | 关联通过验证的后续尝试。已恢复记录会保留，避免下一次成功掩盖先前失败。 |
| `state-graph` | 从 `after=0` 开始，若 `hasMore` 为真，用 `nextSeq` 继续。运行中可在上次游标后查询新增事件。只根据已记录的因果引用和依赖边追溯。 |

例如，下游任务 D 依赖 A，另有独立任务 B。若 A 的门禁以 17 退出，B 正常结项，在 A 的故障下只会看到 D 受影响。返修通过后，可从该故障的 `recoveredAtSeq` 找到 A 的结项事件，并用 D 转为就绪时的 `causedBySeq` 核对解除阻塞的原因。

**相同退出码可能表示不同故障。** 如果工作进程在门禁启动前以 17 退出，分析会将它归为 `worker_exited`，并保留 `gate.executed=false`。如果 17 来自已执行的验收命令，才归为 `gate_failed`。评审要求修改也单独记录。遇到早期版本写入的返修记录，分析会核对原派单的失败原因、验收证据和协作消息，保留已存事件及其序号。

**结束后还有工作树时**，先核对 `dispatches[].leaseStatus`。工作树返回 `active` 且 `failureReason` 为 `worktree_error` 时，在原节点检查尚未提交的文件和派单进程，先保存需要保留的内容。确认无任务在使用后，通过 `POST /api/orchestration/dispatches/:dispatchId/cleanup` 发送 `{"force":false}`。核对响应中的 `cleaned` 和租约状态。任务通过门禁与 Git 成功清理是两件独立的事。

分析使用结构化证据和确定性规则。置信度代表现有证据强弱，无法从日志还原未观测到的代码缺陷。诊断接口只输出受限字段，既有运行快照、实时日志和原始工件仍按原权限与保留策略处理。

## 部署边界与验收

- 本轮覆盖本仓共享协议、网关和节点 CLI。主 Web 门户和 Orca 可按[接口契约](frontend-api-contract.md)单独接入，不需要切换现有外部宿主才能使用 CLI。
- 先升级网关再升级节点。双边协商后才启用租约校验和终态确认。网关按单实例仲裁，多个独立网关同时写同一套任务不在支持范围内。
- 旧版执行端未协商 `harnessVersion: 1` 时，没有上述终态重发和断线宽限保证，也可能不报告最后一段日志的序号。缺失分片为零只表示已有证据中未发现缺口。
- 终态重发队列仅在当前节点进程内保存。进程崩溃、设备断电和持续断网都可能需要人工核验。存活无法确认时先检查原工作树与进程，再做恢复决定，避免重复执行。
- SQLite 和 PostgreSQL 在初始化时创建增量表。历史运行保留其快照，旧事件不补造。状态变更和图增量同事务保存。高频日志先在内存聚合，随下一次状态持久化保存。网关异常退出时，最后一次落盘后的统计可能不完整。

```bash
pnpm typecheck
pnpm build
pnpm --filter @aifc/node-cli --filter @aifc/backend-gateway test
pnpm test:harness
AIFC_TEST_PG=1 pnpm test:harness
```

`test:harness` 在独立临时目录和回环端口启动网关、节点和 Git 仓库。网关从临时目录内的构建副本启动，避开仓库根目录的 `.env.local` 和 `.env`。先由两个节点接力执行，再让单个节点用 8 个槽位完成 16 个任务。模型 CLI 由本地脚本模拟。PostgreSQL 变体要求普通用户可执行 `initdb` 和 `pg_ctl`，数据库只监听测试专用 Unix 套接字。要保留脱敏的阻塞和恢复示例，可将 `AIFC_TEST_REPORT_DIR` 指向已有的空目录。正式上线前仍需在目标环境验证实际模型账号、外部门户和 Orca 联动。

可选的 `test:harness:live` 使用本机已经安装的 Orca CLI、OpenClaw CLI 和本地 Ollama 模型。先确认 `orca aifc bridge` 可用，且 `127.0.0.1:11434` 上已有指定的非云端模型。测试为 OpenClaw 生成独立配置和临时目录，禁用工具、渠道与定时任务，结束后回收。以下示例中的模型名可替换为本机已下载的聊天模型。

```bash
AIFC_TEST_ORCA_BIN="$(command -v orca)" \
AIFC_TEST_OPENCLAW_BIN="$(command -v openclaw)" \
AIFC_TEST_OLLAMA_MODEL="llama3.2:latest" \
AIFC_TEST_PG=1 pnpm test:harness:live
```

去掉 `AIFC_TEST_PG=1` 可改用 SQLite。测试依次检查两次本机执行的模型历史、Orca 对两份上游回执的核对、同退出码下的两种故障、网关重启后恢复，以及两次入站派单的独立模型历史。Orca 运行确定性的 Git 检查，不要求另行登录远程模型。
