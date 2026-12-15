# AIFutureCity 多仓库智能体协同与核心定位说明

## 一、平台核心定位

AIFutureCity 致力于打造**多终端闲时 Agent 共享调度与无人化工程交付平台**：

1. **多终端闲时 Agent 利用最大化**：统一接入个人办公电脑、远程工作站与云端实例上的各类 AI 助手，实时感知忙闲状态，自动将排队任务拆分派发给闲时终端并行处理。
2. **MCP 工具与 Skills 技能共享**：通过统一的技能商店与工具注册中心，让成员沉淀的工具连接器（MCP）与专业技能包（Skills）全员即插即用，免去重复配环境成本。
3. **实战经验持续沉淀赋能**：每次任务验收完结后自动提炼排障与交付经验入库，后续派发同类任务时自动前置注入给接单 Agent，减少重复踩坑。
4. **遵循技术全生命周期的无人化工程交付**：按照“需求拆解 → 标准锁定 → 独立空间并行实现 → 自动质检与失败返修 → 合并清零交付”闭环推进，仅在关键分歧节点提醒人工拍板，直接产出完整可验收的工程成果。

---

## 二、三仓库职责边界

| 仓库简称 | 本地路径 | 基线分支 | 角色定位 | 核心职责 |
| :--- | :--- | :--- | :--- | :--- |
| **`ai-future-city`**（主控仓） | `/Users/aiassistant/Projects/MyProjects/AIFutureCity/ai-future-city` | `main` | **调度中心与共享契约主仓** | 平台网关（`:3001`）、多终端集群与任务调度、MCP/Skills 注册表、经验与配置无侵入同步客户端（`sync-cli`）、知识与推荐服务 |
| **`Aifuturecity`**（前端门户仓） | `/Users/aiassistant/Projects/MyProjects/AIFutureCity-Web/Aifuturecity` | `main` | **可视化运营与协作门户** | 终端集群大盘、任务集市与队列、MCP/Skills 技能商店、助手训练场、无人化协作工作台 |
| **`orca`**（终端执行底座仓） | `/Users/aiassistant/Projects/MyProjects/OCRA/orca` | `main` | **多终端隔离执行宿主** | 本地/远程多 CLI 助手托管、独立 Git Worktree 物理隔离沙箱、后台静默界面与终端验证 |

---

## 三、跨仓库开发与交付守则

1. **独立空间隔离修改**：只读分析在当前目录进行；代码修改一律基于最新 `origin/main` 新建独立 `wt/<task-name>` 工作树执行，严禁覆盖主目录未提交文件；合入后立即执行 `git worktree remove`、`git worktree prune`、`git branch -d` 清零。
2. **标准先行与串行合入**：跨仓需求由主控仓 `ai-future-city` 先锁定接口标准（`docs/frontend-api-contract.md`）并合入网关，再由前端门户 `Aifuturecity` 实连适配（严禁接口失败时用静默假数据伪装成功），最后通过真实服务在线验收。
3. **自动质检门禁**：
   - `ai-future-city`：`pnpm typecheck && pnpm build` + `git diff --check`
   - `Aifuturecity`：`pnpm build` + `git diff --check`（不提交无关 `dist/` 构建产物）
   - `orca`：`timeout 900 pnpm check:changed`
4. **交接台账**：每轮跨仓交付同步记录各受影响仓库的目标分支、精确提交号（SHA）、门禁实测结果及工作树清零确认。
