"""Idle-aware & Skill-matched Engineering Task Recommendation Engine."""

from __future__ import annotations

import re
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

router = APIRouter()

_TOKEN_RE = re.compile(r"[a-z0-9_./:-]+|[\u4e00-\u9fff]{2,}")


class CandidateTaskItem(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    taskId: str = Field(..., min_length=1)
    title: str = ""
    target: str = ""
    preferredDialect: str = "*"
    priority: Literal["idle", "normal", "urgent"] = "normal"
    tags: list[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        for src in ("task_id", "id"):
            if src in out and "taskId" not in out:
                out["taskId"] = out[src]
        for src in ("preferred_dialect", "dialect"):
            if src in out and "preferredDialect" not in out:
                out["preferredDialect"] = out[src]
        for src in ("requiredSkills", "required_skills"):
            if src in out and "tags" not in out:
                out["tags"] = out[src]
        return out

    @field_validator("taskId")
    @classmethod
    def _non_blank_id(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("taskId cannot be blank")
        return stripped


class RecommendTasksRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    assistant_id: str = Field(..., min_length=1)
    skill_tags: list[str] = Field(default_factory=list)
    preferred_dialect: str = "*"
    first_pass_rate_pct: float = Field(default=80.0, ge=0.0, le=100.0)
    idle_ready: bool = True
    candidate_tasks: list[CandidateTaskItem] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        mapping = {
            "assistantId": "assistant_id",
            "skillTags": "skill_tags",
            "preferredDialect": "preferred_dialect",
            "dialect": "preferred_dialect",
            "firstPassRatePct": "first_pass_rate_pct",
            "idleReady": "idle_ready",
            "candidateTasks": "candidate_tasks",
        }
        for src, dst in mapping.items():
            if src in out and dst not in out:
                out[dst] = out[src]
        return out

    @field_validator("assistant_id")
    @classmethod
    def _non_blank_assistant(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("assistant_id cannot be blank")
        return stripped


_DEFAULT_CANDIDATE_TEMPLATES: list[CandidateTaskItem] = [
    CandidateTaskItem(
        taskId="tmpl_gateway_contract_audit",
        title="Audit Gateway HTTP route query contracts and error status codes",
        target="backend/gateway/src/server/http-server.ts",
        preferredDialect="gemini",
        priority="normal",
        tags=["gateway", "typescript", "protocol", "http"],
    ),
    CandidateTaskItem(
        taskId="tmpl_python_hybrid_retrieval",
        title="Optimize BM25 and subword hashing retrieval recall benchmarks",
        target="backend/services/knowledge-service/store.py",
        preferredDialect="codex",
        priority="idle",
        tags=["python", "fastapi", "sqlite", "retrieval"],
    ),
    CandidateTaskItem(
        taskId="tmpl_worktree_regression_suite",
        title="Run isolated worktree Auto-QA regression and zero-residue verification",
        target="backend/gateway/src/__tests__/",
        preferredDialect="claude-code",
        priority="idle",
        tags=["testing", "worktree", "typescript", "qa"],
    ),
]


def _score_candidate(
    req: RecommendTasksRequest,
    task: CandidateTaskItem,
) -> dict[str, object]:
    score = 0.0
    reasons: list[str] = []

    req_dialect = (req.preferred_dialect or "*").strip().lower()
    task_dialect = (task.preferredDialect or "*").strip().lower()
    if req_dialect != "*" and task_dialect == req_dialect:
        score += 30.0
        reasons.append(f"Exact dialect match ({task.preferredDialect})")
    elif task_dialect == "*" or req_dialect == "*":
        score += 16.0
        reasons.append("Compatible universal dialect")
    else:
        score += 5.0

    if req.idle_ready:
        score += 20.0
        reasons.append("Execution node is idle_ready for immediate dispatch")
    else:
        if task.priority == "idle":
            score -= 20.0
            reasons.append("Deferred: workstation user active while task priority is idle")
        elif task.priority == "urgent":
            score += 15.0
            reasons.append("Urgent task allowed during active workstation state")
        else:
            score += 8.0

    norm_skills = {s.strip().lower() for s in req.skill_tags if s and s.strip()}
    if norm_skills:
        task_hay = f"{task.title} {task.target} {' '.join(task.tags)}".lower()
        task_tokens = set(_TOKEN_RE.findall(task_hay)) | {
            t.strip().lower() for t in task.tags if t.strip()
        }
        matched_skills = sorted(
            s for s in norm_skills if s in task_tokens or s in task_hay
        )
        if matched_skills:
            skill_pts = min(30.0, len(matched_skills) * 12.0 + 6.0)
            score += skill_pts
            reasons.append(f"Matched skills: {', '.join(matched_skills)}")
    else:
        score += 10.0

    qa_pts = round((req.first_pass_rate_pct / 100.0) * 20.0, 1)
    score += qa_pts
    reasons.append(f"Historical first-pass QA rate {req.first_pass_rate_pct:.1f}%")

    final_score = round(max(0.0, min(100.0, score)), 1)
    return {
        "taskId": task.taskId,
        "title": task.title,
        "matchScore": final_score,
        "reasons": reasons,
    }


@router.post("/recommend")
def recommend_tasks_post(payload: RecommendTasksRequest) -> dict[str, object]:
    scored = [_score_candidate(payload, task) for task in payload.candidate_tasks]
    scored.sort(key=lambda item: float(item["matchScore"]), reverse=True)
    return {
        "ok": True,
        "assistant_id": payload.assistant_id,
        "recommendations": scored,
    }


@router.get("/recommend")
def recommend_tasks_get(
    assistant_id: str = Query(..., min_length=1),
    skills: str | None = Query(default=None),
    dialect: str = Query(default="*"),
    idle_ready: bool = Query(default=True),
    first_pass_rate_pct: float = Query(default=85.0, ge=0.0, le=100.0),
) -> dict[str, object]:
    clean_id = assistant_id.strip()
    if not clean_id:
        raise HTTPException(status_code=422, detail="assistant_id cannot be blank")

    skill_list = [s.strip() for s in skills.split(",") if s.strip()] if skills else []
    req = RecommendTasksRequest(
        assistant_id=clean_id,
        skill_tags=skill_list,
        preferred_dialect=dialect,
        first_pass_rate_pct=first_pass_rate_pct,
        idle_ready=idle_ready,
        candidate_tasks=_DEFAULT_CANDIDATE_TEMPLATES,
    )
    scored = [_score_candidate(req, task) for task in req.candidate_tasks]
    scored.sort(key=lambda item: float(item["matchScore"]), reverse=True)
    return {
        "ok": True,
        "assistant_id": clean_id,
        "tasks": scored,
        "recommendations": scored,
    }
