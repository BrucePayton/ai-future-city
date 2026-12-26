"""Dynamic Platform Insights, Dialect Capability Radar, and Domain Breakdown Analyzer."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator

router = APIRouter()


def _copy_aliases(data: Any, mapping: dict[str, str]) -> Any:
    if not isinstance(data, dict):
        return data
    out = dict(data)
    for src, dst in mapping.items():
        if src in out and dst not in out:
            out[dst] = out[src]
    return out


class NodeTelemetryInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    hidIdleSec: float = Field(default=0.0, ge=0.0)
    cpuLoad1m: float = Field(default=0.0, ge=0.0)
    memoryFreePct: float = Field(default=50.0, ge=0.0, le=100.0)
    userActive: bool = False
    inAllowedWindow: bool = True
    preemptCount: int = Field(default=0, ge=0)


class NodeSnapshotInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    nodeId: str = "node"
    status: str = "idle"
    availability: str = "idle_ready"
    activeSlots: int = Field(default=0, ge=0)
    maxSlots: int = Field(default=1, ge=1)
    telemetry: NodeTelemetryInput | None = None

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _copy_aliases(
            data,
            {
                "node_id": "nodeId",
                "active_slots": "activeSlots",
                "max_slots": "maxSlots",
            },
        )


class TaskSnapshotInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    taskId: str = ""
    title: str = ""
    target: str = ""
    domain: str | None = None
    preferredDialect: str = "openclaw"
    status: str = "pending"
    reworkCount: int = Field(default=0, ge=0)
    mergeConflict: bool = False
    injectedExperienceIds: list[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _copy_aliases(
            data,
            {
                "task_id": "taskId",
                "preferred_dialect": "preferredDialect",
                "dialect": "preferredDialect",
                "rework_count": "reworkCount",
                "merge_conflict": "mergeConflict",
                "injected_experience_ids": "injectedExperienceIds",
            },
        )


class DispatchSnapshotInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    dispatchId: str = ""
    taskId: str = ""
    agentDialect: str = "openclaw"
    status: str = "closed"
    reworkAttempt: int = Field(default=0, ge=0)
    injectedExperienceIds: list[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _copy_aliases(
            data,
            {
                "dispatch_id": "dispatchId",
                "task_id": "taskId",
                "agent_dialect": "agentDialect",
                "dialect": "agentDialect",
                "rework_attempt": "reworkAttempt",
                "injected_experience_ids": "injectedExperienceIds",
            },
        )


class ExperienceSnapshotInput(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    id: str = ""
    title: str = ""
    dialect: str = "*"
    tags: list[str] = Field(default_factory=list)
    reworkRecovered: bool = False
    hitCount: int = Field(default=0, ge=0)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _copy_aliases(
            data,
            {
                "rework_recovered": "reworkRecovered",
                "hit_count": "hitCount",
            },
        )


class AnalyzeInsightsRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    nodes: list[NodeSnapshotInput] = Field(default_factory=list)
    tasks: list[TaskSnapshotInput] = Field(default_factory=list)
    dispatches: list[DispatchSnapshotInput] = Field(default_factory=list)
    experiences: list[ExperienceSnapshotInput] = Field(default_factory=list)
    asset_mounts: int = Field(default=0, ge=0)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _copy_aliases(data, {"assetMounts": "asset_mounts"})


def _infer_task_domain(task: TaskSnapshotInput) -> str:
    if task.domain and task.domain.strip():
        return task.domain.strip().lower()
    hay = f"{task.title} {task.target}".lower()
    if any(k in hay for k in ("protocol", "contract", "schema", "契约")):
        return "protocol"
    if any(k in hay for k in ("python", "knowledge", "recommendation", "fastapi")):
        return "python-ai"
    if any(k in hay for k in ("dashboard", "workspace", "frontend", "react", ".tsx", "前端")):
        return "frontend"
    if any(k in hay for k in ("node-bridge", "sandbox", "worktree", "seatbelt")):
        return "node-runtime"
    if any(k in hay for k in ("gateway", "http", "orchestrat", "metrics", "网关", "路由")):
        return "gateway"
    return "general"


def _analyze_snapshot(payload: AnalyzeInsightsRequest) -> dict[str, object]:
    tasks_by_id = {t.taskId: t for t in payload.tasks if t.taskId}

    # 1. Dialect Capability Radar
    dialect_buckets: dict[str, dict[str, int]] = {}
    for disp in payload.dispatches:
        d = (disp.agentDialect or "openclaw").strip()
        bucket = dialect_buckets.setdefault(
            d,
            {
                "dispatches": 0,
                "exp_dispatches": 0,
                "tasks_total": 0,
                "first_pass_settled": 0,
                "rework_tasks": 0,
                "rework_recovered": 0,
                "merge_clean": 0,
            },
        )
        bucket["dispatches"] += 1
        if disp.injectedExperienceIds:
            bucket["exp_dispatches"] += 1

    counted_task_dialects: set[tuple[str, str]] = set()
    for task in payload.tasks:
        d = (task.preferredDialect or "openclaw").strip()
        key = (d, task.taskId or task.title)
        if key in counted_task_dialects:
            continue
        counted_task_dialects.add(key)
        bucket = dialect_buckets.setdefault(
            d,
            {
                "dispatches": 0,
                "exp_dispatches": 0,
                "tasks_total": 0,
                "first_pass_settled": 0,
                "rework_tasks": 0,
                "rework_recovered": 0,
                "merge_clean": 0,
            },
        )
        if task.status in ("settled", "failed", "needs_you", "dispatched"):
            bucket["tasks_total"] += 1
            if task.status == "settled" and task.reworkCount == 0:
                bucket["first_pass_settled"] += 1
            if task.reworkCount > 0:
                bucket["rework_tasks"] += 1
                if task.status == "settled":
                    bucket["rework_recovered"] += 1
            if task.status == "settled" and not task.mergeConflict:
                bucket["merge_clean"] += 1

    dialect_radar: list[dict[str, object]] = []
    for dialect, stats in sorted(
        dialect_buckets.items(),
        key=lambda kv: (kv[1]["dispatches"], kv[1]["tasks_total"]),
        reverse=True,
    ):
        dispatches_count = max(stats["dispatches"], stats["tasks_total"])
        t_total = stats["tasks_total"]
        first_pass_pct = (
            round((stats["first_pass_settled"] / t_total) * 100.0, 1)
            if t_total > 0
            else 0.0
        )
        rework_rec_pct = (
            round((stats["rework_recovered"] / stats["rework_tasks"]) * 100.0, 1)
            if stats["rework_tasks"] > 0
            else (100.0 if stats["first_pass_settled"] > 0 else 0.0)
        )
        settled_total = stats["first_pass_settled"] + stats["rework_recovered"]
        zero_conflict_pct = (
            round((stats["merge_clean"] / settled_total) * 100.0, 1)
            if settled_total > 0
            else 0.0
        )
        exp_reuse_pct = (
            round((stats["exp_dispatches"] / stats["dispatches"]) * 100.0, 1)
            if stats["dispatches"] > 0
            else 0.0
        )
        overall = round(
            min(
                100.0,
                0.35 * first_pass_pct
                + 0.25 * rework_rec_pct
                + 0.25 * zero_conflict_pct
                + 0.15 * exp_reuse_pct,
            ),
            1,
        )
        dialect_radar.append(
            {
                "dialect": dialect,
                "dispatchesCount": dispatches_count,
                "firstPassQaRatePct": first_pass_pct,
                "reworkRecoveryRatePct": rework_rec_pct,
                "zeroConflictMergeRatePct": zero_conflict_pct,
                "experienceReuseRatePct": exp_reuse_pct,
                "overallScore": overall,
            }
        )

    # 2. Domain Breakdown
    domain_stats: dict[str, dict[str, int]] = {}
    for task in payload.tasks:
        dom = _infer_task_domain(task)
        d_bucket = domain_stats.setdefault(
            dom,
            {"tasks": 0, "settled": 0, "reworked": 0, "exp_hits": 0},
        )
        d_bucket["tasks"] += 1
        if task.status == "settled":
            d_bucket["settled"] += 1
        if task.reworkCount > 0:
            d_bucket["reworked"] += 1
        d_bucket["exp_hits"] += len(task.injectedExperienceIds)

    for disp in payload.dispatches:
        linked_task = tasks_by_id.get(disp.taskId)
        if (
            linked_task is not None
            and not linked_task.injectedExperienceIds
            and disp.injectedExperienceIds
        ):
            dom = _infer_task_domain(linked_task)
            if dom in domain_stats:
                domain_stats[dom]["exp_hits"] += len(disp.injectedExperienceIds)

    total_tasks = max(1, len(payload.tasks))
    domain_breakdown: list[dict[str, object]] = []
    for dom, d_stat in sorted(
        domain_stats.items(),
        key=lambda kv: kv[1]["tasks"],
        reverse=True,
    ):
        t_cnt = d_stat["tasks"]
        domain_breakdown.append(
            {
                "domain": dom,
                "tasksCount": t_cnt,
                "settledCount": d_stat["settled"],
                "reworkRatePct": round((d_stat["reworked"] / max(1, t_cnt)) * 100.0, 1),
                "experienceHits": d_stat["exp_hits"],
                "sharePct": round((t_cnt / total_tasks) * 100.0, 1),
            }
        )

    # 3. Dynamic Evolution Cards
    evolution_cards: list[dict[str, object]] = []
    rework_exps = [e for e in payload.experiences if e.reworkRecovered]
    total_exp_hits = sum(e.hitCount for e in payload.experiences)
    reworked_tasks = [t for t in payload.tasks if t.reworkCount > 0]

    if rework_exps or reworked_tasks:
        top_dom = domain_breakdown[0]["domain"] if domain_breakdown else "gateway"
        evolution_cards.append(
            {
                "id": "insight_exp_rework_flywheel",
                "category": "experience",
                "impact": "high",
                "targetName": str(top_dom),
                "title": f"沉淀 {len(rework_exps)} 条返修收敛防坑经验，建议导入训练场强化演练",
                "description": (
                    f"检测到 {len(reworked_tasks)} 个工程任务经历 Auto-QA 返修，经验库累计前置命中 "
                    f"{total_exp_hits} 次，可在助手训练场一键加载实战案例演练以提升一次通过率。"
                ),
                "metricLabel": f"经验命中 {total_exp_hits} 次",
                "actionPath": "/training",
            }
        )

    online_nodes = [n for n in payload.nodes if n.status != "offline"]
    idle_ready_nodes = [n for n in online_nodes if n.availability == "idle_ready"]
    preempt_total = sum((n.telemetry.preemptCount if n.telemetry else 0) for n in payload.nodes)

    if online_nodes:
        idle_slots = sum(max(0, n.maxSlots - n.activeSlots) for n in idle_ready_nodes)
        evolution_cards.append(
            {
                "id": "insight_schedule_idle_capacity",
                "category": "schedule",
                "impact": "high" if idle_slots >= 2 else "medium",
                "targetName": f"{len(idle_ready_nodes)}/{len(online_nodes)} idle_ready",
                "title": f"当前 {len(idle_ready_nodes)} 台终端处于闲时就绪态（{idle_slots} 空闲槽位）",
                "description": (
                    f"开启 autoSchedule 可将回归测试与重构任务自动编排至闲时窗口执行；"
                    f"累计零打扰让出抢占 {preempt_total} 次。"
                ),
                "metricLabel": f"闲时槽位 {idle_slots} 个",
                "actionPath": "/cluster",
            }
        )

    if payload.asset_mounts > 0:
        evolution_cards.append(
            {
                "id": "insight_skill_zero_residue_mounts",
                "category": "skill",
                "impact": "medium",
                "targetName": "MCP & Skills",
                "title": f"企业资产按单零残留挂载已执行 {payload.asset_mounts} 次",
                "description": "可将高频通过门禁的任务规范进一步封装为租户级 Skill 资产，供跨方言节点共享挂载。",
                "metricLabel": f"累计挂载 {payload.asset_mounts} 次",
                "actionPath": "/ecosystem",
            }
        )
    elif payload.dispatches:
        evolution_cards.append(
            {
                "id": "insight_tool_mount_adoption",
                "category": "tool",
                "impact": "medium",
                "targetName": "Asset Registry",
                "title": "当前编排派单尚未挂载企业级 MCP / Skill 资产",
                "description": "在编排创建或自动拆单时绑定标准 MCP 工具与领域 Skill，可显著减少契约偏差与返修轮次。",
                "metricLabel": "挂载覆盖率 0%",
                "actionPath": "/ecosystem",
            }
        )

    if not evolution_cards:
        evolution_cards.append(
            {
                "id": "insight_bootstrap_pipeline",
                "category": "experience",
                "impact": "low",
                "targetName": "Workspace",
                "title": "启动首个编排任务以激活实战经验复利飞轮",
                "description": "任务通过质量门禁结项后，系统将自动蒸馏防坑经验并在后续同类派单中前置挂载。",
                "metricLabel": "待激活",
                "actionPath": "/workspace",
            }
        )

    return {
        "ok": True,
        "evolutionCards": evolution_cards,
        "dialectRadar": dialect_radar,
        "domainBreakdown": domain_breakdown,
    }


@router.post("/analyze")
def analyze_insights(payload: AnalyzeInsightsRequest) -> dict[str, object]:
    return _analyze_snapshot(payload)


@router.get("/assistant")
def assistant_insights(
    assistant_id: str = Query(..., min_length=1),
    dialect: str = Query(default="gemini", min_length=1),
    first_pass_rate_pct: float = Query(default=82.0, ge=0.0, le=100.0),
    rework_count: int = Query(default=1, ge=0),
    experience_hits: int = Query(default=2, ge=0),
    asset_mounts: int = Query(default=1, ge=0),
    idle_ready_nodes: int = Query(default=1, ge=0),
) -> dict[str, object]:
    clean_id = assistant_id.strip()
    if not clean_id:
        raise HTTPException(status_code=422, detail="assistant_id cannot be blank")

    synthetic_tasks = [
        TaskSnapshotInput(
            taskId="task_recent_1",
            title="Gateway contract & verification",
            preferredDialect=dialect,
            status="settled",
            reworkCount=0 if first_pass_rate_pct >= 50.0 else 1,
            injectedExperienceIds=["exp_1"] if experience_hits > 0 else [],
        )
    ]
    if rework_count > 0:
        synthetic_tasks.append(
            TaskSnapshotInput(
                taskId="task_recent_rework",
                title="Auto-QA rework convergence task",
                preferredDialect=dialect,
                status="settled",
                reworkCount=rework_count,
                injectedExperienceIds=["exp_1"] if experience_hits > 1 else [],
            )
        )

    synthetic_nodes = [
        NodeSnapshotInput(
            nodeId=f"node-{i + 1}",
            status="idle",
            availability="idle_ready",
            activeSlots=0,
            maxSlots=2,
        )
        for i in range(idle_ready_nodes)
    ]
    synthetic_dispatches = [
        DispatchSnapshotInput(
            dispatchId=f"dsp_{i + 1}",
            taskId=t.taskId,
            agentDialect=dialect,
            status="closed",
            injectedExperienceIds=t.injectedExperienceIds,
        )
        for i, t in enumerate(synthetic_tasks)
    ]
    synthetic_exps = (
        [
            ExperienceSnapshotInput(
                id="exp_1",
                title="Distilled anti-pitfall guardrail",
                dialect=dialect,
                reworkRecovered=rework_count > 0,
                hitCount=experience_hits,
            )
        ]
        if (experience_hits > 0 or rework_count > 0)
        else []
    )

    analyzed = _analyze_snapshot(
        AnalyzeInsightsRequest(
            nodes=synthetic_nodes,
            tasks=synthetic_tasks,
            dispatches=synthetic_dispatches,
            experiences=synthetic_exps,
            asset_mounts=asset_mounts,
        )
    )
    return {
        "ok": True,
        "assistant_id": clean_id,
        "evolutionCards": analyzed["evolutionCards"],
        "dialectRadar": analyzed["dialectRadar"],
        "domainBreakdown": analyzed["domainBreakdown"],
    }
