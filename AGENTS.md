# AIFutureCity Agent 开发与三仓协作规范

本仓库（`ai-future-city`）是 AIFutureCity 平台的后端网关、共享协议与设备/Agent 接入底座，同时作为三仓生态（`ai-future-city` × `AIFutureCity-Web/Aifuturecity` × `OCRA/orca`）的**唯一契约发起方与总控主仓**。详细跨仓拓扑与台账模板见 [三仓多智能体协作总规范](docs/multi-repo-collaboration-spec.md)。

## Monorepo layout

- 主 Web 门户为**外部仓库**（`/Users/aiassistant/Projects/MyProjects/AIFutureCity-Web/Aifuturecity`）；多智能体 IDE 与本地/远程 Worktree 执行宿主为**外部仓库**（`/Users/aiassistant/Projects/MyProjects/OCRA/orca`）；本仓 `web/console` 为网关**调试控制台**（可选）。
- `backend/gateway`: 平台核心后端（当前 `pnpm-workspace.yaml` 活跃网关包 `@aifc/backend-gateway`，默认端口 `3001`），负责 HTTP、WebSocket RPC（`/ws` 与 `/ws/openclaw-inbound`）、设备接入、助手配置与训练场、任务编排和会话管理。
- `client/`: 设备与宿主接入侧（`agent-sdk`、`openclaw-adapter`、`sync-cli`、`extensions/aifuturecity`）。
- `packages/*`: 共享协议、类型、注册表和基础设施抽象（`protocol`、`device-sdk`、`tool-registry`、`shared`、`db`）。
- `backend/services/*`: Python 独立服务（`knowledge-service`、`recommendation-service`），承接知识评估、推荐与洞察等 AI 计算任务。
- `apps/*` / `services/*` / `extensions/*`: 历史骨架或待独立演进目录；日常开发前先核对 `pnpm-workspace.yaml` 中的活跃包路径，避免改错目录。

## Editing guidance

- 优先在活跃网关包 `backend/gateway`（或架构规划对应的 `apps/gateway`）中放置平台后端逻辑，不要把服务端流程塞进 `client/` 目录。
- 共享类型和协议优先放入 `packages/protocol`、`packages/shared`、`packages/device-sdk`。
- OpenClaw 与外部 Agent 宿主（含 Orca CLI / Bot 桥接）相关对接优先复用 `client/openclaw-adapter`（及 `packages/openclaw-adapter`）与 `client/extensions/aifuturecity`。
- 助手人格与状态同步优先复用 `client/sync-cli` 输出到平行目录 `~/.aifuturecity`（如 `SOUL.md`），严禁擅自覆盖用户本机默认 `~/.openclaw` 配置。
- 只有在某个模块真正需要独立发布或独立部署时，再把它提升为独立 `apps/*` 或 `services/*`。

## 工作区与 Git Worktree 并行协作

1. 本仓默认开发与交付基线分支为 `main`（`origin/main`）。未经用户明确要求，严禁从个人分支（如 `dev_zp`）拉取或向其合入代码。只读分析直接在当前工作区进行；由于主工作区可能存在未提交调试改动，**任何代码修改任务必须从更新后的 `origin/main` 新建独立 worktree**，严禁在主工作区执行破坏性重置：

   ```bash
   git status --short --branch
   git worktree list
   git fetch origin main
   task_name=gateway-orca-dispatch
   task_dir=$(mktemp -d "${TMPDIR:-/tmp}/aifc-main.XXXXXX")
   git worktree add -b "wt/$task_name" "$task_dir/worktree" origin/main
   ```

2. 每个任务使用简短唯一的英文短横线名称，在各自的 `wt/*` worktree 中编辑、构建与自测。并行 Agent 开工前须先锁定各自负责的文件边界、共享协议与联调端口（默认网关 `:3001`、个人 OpenClaw `:18789`、平台 OpenClaw `:18790`）。
3. 任务合入目标分支并确认干净后，**必须立即清理工作树与本地任务分支**，严禁遗留悬空 `wt/*`：依次执行 `git worktree remove "$task_dir/worktree"`、`git worktree prune`、`git branch -d "wt/$task_name"`。

## 多智能体分工规范

本项目与配套仓库统一采用 **Gemini（Neon / Carbon）+ 独立验收智能体（DeepSeek `deepseek-v4.1-flash` / Codex）** 协同推进，严禁角色越界与无契约并行改码：

1. **Gemini · Neon（需求分析与契约设计）**：以只读方式完成代码/架构审查、跨仓契约核对与缺陷根因定位，输出文件边界、HTTP/WS 接口契约、合入顺序与验收清单交由 Carbon 实施，不直接修改业务生产代码。
2. **Gemini · Carbon（功能开发与工程优化）**：在新建的独立 `wt/*` worktree 内完成功能实现、缺陷修复、类型与构建门禁自测；获授权后负责分支合入、worktree 清零及本地联调服务重启，并向验收方输出精确提交号（SHA）、环境端口与验收范围。
3. **DeepSeek（`deepseek-v4.1-flash`）/ Codex（独立功能测试与准出验收）**：执行独立回归与准出签核（区分 **A 类** 离线类型/模拟单测与 **B 类** 真实网关 `:3001` + PostgreSQL/文件存储 + OpenClaw/Orca + 前端页面在线实测）。发现缺陷时回传最小复现步骤、HTTP/WS 帧实测证据与代码定位；未经用户明确授权，不替代 Carbon 直接合入业务代码。

## 三仓联动总控规范（ai-future-city × Aifuturecity × orca）

本仓为三仓联动的**唯一发起方与总控方**；`OCRA/orca`（基线 `main`）为多智能体执行宿主配合方；`AIFutureCity-Web/Aifuturecity`（基线 `main`）为主前端消费配合方：

1. **契约先行与单轮串行门禁**
   - 跨仓需求必须先由本仓输出设计包（明确轮次编号 `P0/P1/...`、三仓改动边界、共享契约及验收判据），同步更新 `packages/protocol` 与 `docs/frontend-api-contract.md` 后再通知配仓实施。
   - **严禁跨轮并发**：当前轮次所有受影响仓库完成合入、`wt/*` 清零并通过联合验收签核前，不得开启下一轮跨仓任务。
2. **标准合入与联调顺序**
   - 默认遵循：**契约锁定（本仓） → 执行宿主桥接就绪（`orca`，若涉及） → 网关与适配器合入锁定 SHA（本仓） → 主前端适配与联调（`Aifuturecity`） → 独立联合验收**。
3. **跨仓交接台账**
   - 每轮收口必须同步汇总三仓的**目标分支、精确 SHA（无变更标 `N/A`）、门禁验证命令与实测结果、B 类联调结论及三仓 `git worktree list` 清零确认**。

## 验证与交付

- TypeScript 工作区门禁：交付前在任务 worktree 根目录执行 `pnpm typecheck` 与 `pnpm build`；改动 OpenClaw 接入或桥接时按需运行 `pnpm test:client:connection` / `pnpm test:client:openai`。
- Python 服务（`backend/services/*`）：核对 `requirements.txt` 依赖，针对变更路由验证真实 HTTP 响应与错误码，严禁仅凭 `/healthz` 宣称业务可用。
- 交付前执行 `git diff --check`，严禁将真实 Token、私钥或本地 `.env` / `.env.local` 提交入库；在联调中创建的临时助手、测试会话与临时数据须在任务收口前清理干净。
