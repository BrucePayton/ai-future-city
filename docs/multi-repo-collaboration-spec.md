# AIFutureCity × Web × Orca 三仓多智能体协作总规范

本文档定义 `ai-future-city`（平台网关与协议主仓）、`Aifuturecity`（主 Web 门户前端仓）与 `orca`（多智能体执行宿主与 Agent IDE 底座仓）之间的跨仓协同边界、多智能体角色分工、Git Worktree 隔离机制与串行轮次门禁。

---

## 一、三仓定位与拓扑关系

| 仓库简称 | 本地标准路径 | 默认基线分支 | 协作角色定位 | 核心职责边界 |
| :--- | :--- | :--- | :--- | :--- |
| **`ai-future-city`**（主控仓） | `/Users/aiassistant/Projects/MyProjects/AIFutureCity/ai-future-city` | `main`（禁止未经授权操作 `dev_zp`） | **唯一契约发起方与总控方** | `backend/gateway`（HTTP + WebSocket RPC 网关，默认 `:3001`）、`packages/*`（协议/SDK/工具注册表）、`client/*`（`openclaw-adapter`、`agent-sdk`、`sync-cli`）、`backend/services/*`（知识与推荐 Python 服务） |
| **`Aifuturecity`**（前端消费仓） | `/Users/aiassistant/Projects/MyProjects/AIFutureCity-Web/Aifuturecity` | `main` | **门户展示与交互消费方** | Vite + React 18 主前端门户：仪表盘、助手接入与人格配置、训练场、任务集市、多智能体协作空间（Planner / Executor / Critic）、虚拟城市与生态页 |
| **`orca`**（执行宿主仓） | `/Users/aiassistant/Projects/MyProjects/OCRA/orca` | `main`（`origin/main` 定制基线，`upstream/main` 跟踪上游） | **多智能体执行宿主与编排底座** | Electron + CLI Agent IDE：并行 Git Worktree 隔离、跨 CLI Agent 编排（Coordinator + Worker）、Orca Bots（`SOUL.md` / `MEMORY.md`）、`orca` CLI、远程主机与 CDP 后台验证 |

---

## 二、多智能体角色分工与闭环流转

三仓统一由 **Gemini（Neon / Carbon）** 与 **独立验收智能体（DeepSeek `deepseek-v4.1-flash` / Codex）** 按职责协同推进，严禁角色越界与无契约并行改码：

1. **Gemini · Neon（需求分析、架构审查与契约设计）**
   - 默认在现有工作区以**只读方式**审查三仓代码、接口一致性与缺陷根因，不直接修改业务生产代码。
   - 发起跨仓任务前输出设计包：**轮次编号、三仓受影响文件边界、共享协议/接口契约、合入先后顺序及联合验收判据**。
2. **Gemini · Carbon（独立 Worktree 开发与工程优化）**
   - 依据 Neon 设计包或用户指令，在受影响仓库基于最新远端 `origin/main` 新建独立 `wt/<task-name>` 工作树完成编码、类型检查与本仓门禁自测。
   - 获授权后按约定顺序完成合入、工作树即时清零与本地联调服务热更新，并向验收智能体输出**精确提交号（SHA）、服务端口、测试范围与验收步骤**。
3. **DeepSeek（`deepseek-v4.1-flash`）/ Codex（独立功能测试与联合准出验收）**
   - 区分 **A 类离线验证**（类型门禁、契约单测、故障注入）与 **B 类真实环境联调**（真实网关 `:3001` + PostgreSQL/文件持久化 + OpenClaw/Orca 执行端 + 前端页面/CDP 零报错实测）。
   - 发现阻塞或缺陷时输出**最小复现步骤、实测证据（HTTP 状态码、WS 帧日志、终端输出、控制台错误计数）及代码定位**回传 Neon / Carbon；未经用户明确授权，不替代 Carbon 直接合入业务代码。

**标准闭环**：`Gemini Neon 分析定契约 → Gemini Carbon 独立 worktree 开发自测并按序合入 → DeepSeek / Codex 独立联调验收 →（未通过则回传缺陷迭代，通过则清零收口）`。

---

## 三、三仓串行轮次门禁与跨仓契约平面

### 1. 三大跨仓契约平面与内化自 Orca 的五大运行时机制（单一事实源 SSOT）

- **Plane A（网关 ↔ 主前端 HTTP / WebSocket RPC 契约）**
  - **事实源**：`ai-future-city/packages/protocol`（含 `orchestration.ts`）与 `ai-future-city/docs/frontend-api-contract.md`。
  - **生产方**：`ai-future-city/backend/gateway`（含 `/api/orchestration/*` 与 `orchestration.*` WS RPC）；**消费方**：`Aifuturecity/src/app/api/{gateway,training,orchestration}.ts`。
- **Plane B（内化 Orca 核心编排内核 ↔ 多宿主执行桥接契约）**
  - **事实源**：`ai-future-city/backend/gateway/src/collaboration/orchestrator.ts`、`packages/device-sdk`、`client/openclaw-adapter` 与 `orca` CLI / Daemon 编排接口。
  - **内化落地的五大核心运行时机制**：
    1. **三级有状态编排状态机（`Run → Task DAG → WorkerDispatch`）与 Closed-Worker 原址上下文复活**；
    2. **零轮询反应式唤醒信箱（Typed Reactive Mailbox：`status` 仅落账本不打断，24h Mail Hold 锁防噪音覆盖）**；
    3. **物理 Worktree 沙箱租约与 `VerificationReceipt` 自证门禁（门禁未过严禁伪造 `settled`，合入后自动清零临时分支）**；
    4. **`Needs You` 人机决策升级队列与存活感知故障恢复（严格区分 `lost` 存活未知禁重放防双写 vs `exited` 确认退出安全重派）**；
    5. **异构 CLI Agent 方言统一调度（`openclaw` / `claude-code` / `codex` / `gemini` / `deepseek-harness`）与后台非抢占验证（`ORCA_BACKGROUND_LAUNCH=1` + 隐藏渲染器 CDP）**。
- **Plane C（助手灵魂 `SOUL.md` 与持久经验 `MEMORY.md` 双向同步契约）**
  - **事实源**：网关助手配置 Schema（`backend/gateway/src/assistants/assistant-config.ts` 的 `memoryEntries`）与 `client/sync-cli`（任务结项自动蒸馏经验并原子写盘至平行目录 `~/.aifuturecity/{SOUL.md,MEMORY.md}`，零侵入用户原生 `~/.openclaw`）。

### 2. 合入先后序与串行门禁

1. **主仓发起与单轮唯一性**：任何跨仓改造必须先由 `ai-future-city` 明确轮次编号（如 `P0 / P1 / P2`）与契约变更。在当前轮次所有受影响仓库完成合入、临时 `wt/*` 清零且联合验收签核通过前，**严禁跨轮并发开启下一轮跨仓任务**。
2. **标准合入顺序**：
   `锁定协议契约（ai-future-city） → 执行宿主/底座能力就绪（orca，若涉及） → 网关服务与适配器实现（ai-future-city） → 前端门户消费适配（Aifuturecity，禁止残留假装成功的静默 Mock 兜底） → B 类端到端联合验收`。
3. **保护工作区与上游同步线**：
   - 三仓主工作区可能存在用户未提交的本地调试改动，修改任务**一律在新建的 `wt/<task-name>` 独立 worktree 中进行**，严禁在主工作区执行 `git reset --hard` 或 `git checkout -- .`。
   - `orca` 仓库存在 `upstream`（`stablyai/orca`），跨仓定制应通过插件、CLI 子命令、配置或独立模块桥接扩展，最小化侵入上游核心渲染/主进程文件，确保 `pnpm check:changed` 一次通过。

---

## 四、Git Worktree 标准作业与清零规范

```bash
# 1. 开工前核对工作区与现有 worktree
git status --short --branch
git worktree list
git fetch origin main

# 2. 基于最新 origin/main 创建独立任务 worktree
task_name=orca-workspace-bridge
task_dir=$(mktemp -d "${TMPDIR:-/tmp}/aifc-wt.XXXXXX")
git worktree add -b "wt/$task_name" "$task_dir/worktree" origin/main

# 3. 任务合入目标基线并确认干净后，立即清零（严禁遗留悬空 wt/*）
git worktree remove "$task_dir/worktree"
git worktree prune
git branch -d "wt/$task_name"
```

---

## 五、跨仓交接必备台账模板

每一轮跨仓任务交接与收口报告必须完整提供以下台账（未涉及改动的仓库显式填写 `N/A（本轮无代码变更）`）：

- **轮次编号与目标**：如 `Round-P1 / 协作空间任务派发接入 Orca 并行 Worktree`
- **`ai-future-city`（主控仓）**：目标分支、精确提交号（SHA）、`pnpm typecheck && pnpm build` 结果
- **`orca`（执行宿主仓）**：目标分支、精确提交号（SHA）、`timeout 900 pnpm check:changed` 结果
- **`Aifuturecity`（前端消费仓）**：目标分支、精确提交号（SHA）、`pnpm build` 及联调验证结果（勿将构建产物 `dist/*` 误提交入库，除非仓库发布流程明确要求）
- **联合验收结论**：验收智能体签核状态（A 类 / B 类证据摘要）及三仓 `git worktree list` 清零确认
