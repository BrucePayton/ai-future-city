"""Experience CRUD, Auto-Distillation, and Hybrid Retrieval endpoints."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_SERVICE_ROOT = str(Path(__file__).resolve().parent.parent)
if _SERVICE_ROOT not in sys.path:
    sys.path.insert(0, _SERVICE_ROOT)

from store import DEFAULT_TENANT_ID, get_store  # noqa: E402

router = APIRouter()

_SNAKE_TO_CAMEL_MAP = {
    "tenant_id": "tenantId",
    "repo_pattern": "repoPattern",
    "root_cause": "rootCause",
    "source_run_id": "sourceRunId",
    "source_task_id": "sourceTaskId",
    "source_dispatch_id": "sourceDispatchId",
    "commit_sha": "commitSha",
    "rework_recovered": "reworkRecovered",
    "hit_count": "hitCount",
    "helpful_score": "helpfulScore",
    "run_id": "runId",
    "task_id": "taskId",
    "dispatch_id": "dispatchId",
    "task_title": "taskTitle",
    "task_target": "taskTarget",
    "changed_files": "changedFiles",
    "gate_command": "gateCommand",
    "gate_passed": "gatePassed",
    "rework_count": "reworkCount",
    "previous_failure_summary": "previousFailureSummary",
    "memory_rule_extracted": "memoryRuleExtracted",
    "delta_score": "deltaScore",
}


def _normalize_camel_keys(data: Any) -> Any:
    if not isinstance(data, dict):
        return data
    out = dict(data)
    for snake_key, camel_key in _SNAKE_TO_CAMEL_MAP.items():
        if snake_key in out and camel_key not in out:
            out[camel_key] = out[snake_key]
    return out


class CreateExperiencePayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    id: str | None = None
    tenantId: str = DEFAULT_TENANT_ID
    repoPattern: str = "*"
    dialect: str = "*"
    title: str = Field(..., min_length=1)
    rootCause: str = Field(..., min_length=1)
    solution: str = Field(..., min_length=1)
    pitfalls: list[str] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)
    sourceRunId: str | None = None
    sourceTaskId: str | None = None
    sourceDispatchId: str | None = None
    commitSha: str | None = None
    reworkRecovered: bool = False
    hitCount: int = Field(default=0, ge=0)
    helpfulScore: float | None = Field(default=None, ge=0.1, le=5.0)
    status: Literal["active", "archived"] = "active"

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _normalize_camel_keys(data)

    @field_validator("title", "rootCause", "solution")
    @classmethod
    def _must_not_be_blank(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Field cannot be blank")
        return stripped


class UpdateExperiencePayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    repoPattern: str | None = None
    dialect: str | None = None
    title: str | None = None
    rootCause: str | None = None
    solution: str | None = None
    pitfalls: list[str] | None = None
    tags: list[str] | None = None
    reworkRecovered: bool | None = None
    helpfulScore: float | None = Field(default=None, ge=0.1, le=5.0)
    status: Literal["active", "archived"] | None = None

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _normalize_camel_keys(data)


class DistillExperiencePayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    tenantId: str = DEFAULT_TENANT_ID
    runId: str | None = None
    taskId: str | None = None
    dispatchId: str | None = None
    repoPattern: str = "*"
    dialect: str = "*"
    taskTitle: str = Field(..., min_length=1)
    taskTarget: str | None = None
    summary: str = Field(..., min_length=1)
    changedFiles: list[str] = Field(default_factory=list)
    gateCommand: str | None = None
    gatePassed: bool = True
    commitSha: str | None = None
    reworkCount: int = Field(default=0, ge=0)
    previousFailureSummary: str | None = None
    memoryRuleExtracted: str | None = None
    tags: list[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _normalize_camel_keys(data)

    @field_validator("taskTitle", "summary")
    @classmethod
    def _must_not_be_blank(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Required field cannot be blank")
        return stripped


class HitFeedbackPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    helpful: bool | None = None
    deltaScore: float | None = Field(default=None, ge=-2.0, le=2.0)
    runId: str | None = None
    taskId: str | None = None
    dispatchId: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        return _normalize_camel_keys(data)


@router.post("/distill")
def distill_experience(payload: DistillExperiencePayload) -> dict[str, object]:
    store = get_store()
    entry, deduplicated = store.distill_entry(payload.model_dump())
    return {"ok": True, "entry": entry, "deduplicated": deduplicated}


@router.post("")
def create_experience(payload: CreateExperiencePayload) -> dict[str, object]:
    store = get_store()
    entry = store.create_entry(payload.model_dump())
    return {"ok": True, "entry": entry}


@router.get("")
def list_experiences(
    tenant_id: str | None = Query(default=None),
    tenantId: str | None = Query(default=None),
    repo: str | None = Query(default=None),
    dialect: str | None = Query(default=None),
    tag: str | None = Query(default=None),
    status: Literal["active", "archived"] | None = Query(default=None),
    rework_only: bool = Query(default=False),
    reworkOnly: bool = Query(default=False),
    search: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> dict[str, object]:
    store = get_store()
    effective_tenant = tenant_id or tenantId
    items, total = store.list_entries(
        tenant_id=effective_tenant,
        repo=repo,
        dialect=dialect,
        tag=tag,
        status=status,
        rework_only=bool(rework_only or reworkOnly),
        search=search,
        limit=limit,
        offset=offset,
    )
    return {"ok": True, "items": items, "total": total}


@router.get("/search")
def search_experience(
    query: str = Query(..., min_length=1),
    tenant_id: str | None = Query(default=None),
    tenantId: str | None = Query(default=None),
    repo: str | None = Query(default=None),
    dialect: str | None = Query(default=None),
    tags: str | None = Query(default=None),
    status: Literal["active", "archived"] = Query(default="active"),
    rework_only: bool = Query(default=False),
    reworkOnly: bool = Query(default=False),
    top_k: int = Query(default=5, ge=1, le=50),
    topK: int | None = Query(default=None, ge=1, le=50),
    min_score: float = Query(default=0.12, ge=0.0, le=1.0),
    minScore: float | None = Query(default=None, ge=0.0, le=1.0),
    record_hit: bool = Query(default=False),
    recordHit: bool = Query(default=False),
) -> dict[str, object]:
    clean_query = query.strip()
    if not clean_query:
        raise HTTPException(status_code=422, detail="query must not be empty")

    tag_list = [t.strip() for t in tags.split(",") if t.strip()] if tags else None
    store = get_store()
    hits = store.search_hybrid(
        query=clean_query,
        tenant_id=tenant_id or tenantId,
        repo=repo,
        dialect=dialect,
        tags=tag_list,
        status=status,
        rework_only=bool(rework_only or reworkOnly),
        top_k=topK if topK is not None else top_k,
        min_score=minScore if minScore is not None else min_score,
        record_hit=bool(record_hit or recordHit),
    )
    return {"ok": True, "query": clean_query, "hits": hits}


@router.get("/{entry_id}")
def get_experience(entry_id: str) -> dict[str, object]:
    store = get_store()
    entry = store.get_entry(entry_id)
    if entry is None:
        raise HTTPException(status_code=404, detail=f"Experience not found: {entry_id}")
    return {"ok": True, "entry": entry}


@router.patch("/{entry_id}")
def update_experience(
    entry_id: str,
    payload: UpdateExperiencePayload,
) -> dict[str, object]:
    store = get_store()
    updated = store.update_entry(entry_id, payload.model_dump(exclude_none=True))
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Experience not found: {entry_id}")
    return {"ok": True, "entry": updated}


@router.delete("/{entry_id}")
def delete_experience(
    entry_id: str,
    hard: bool = Query(default=False),
) -> dict[str, object]:
    store = get_store()
    result = store.delete_entry(entry_id, hard=hard)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Experience not found: {entry_id}")
    return {"ok": True, **result}


@router.post("/{entry_id}/hit")
def record_experience_hit(
    entry_id: str,
    payload: HitFeedbackPayload | None = None,
) -> dict[str, object]:
    store = get_store()
    feedback = payload or HitFeedbackPayload()
    updated = store.record_hit(
        entry_id=entry_id,
        helpful=feedback.helpful,
        delta_score=feedback.deltaScore,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Experience not found: {entry_id}")
    return {"ok": True, "entry": updated}


@router.post("/{entry_id}/crystallize")
def crystallize(entry_id: str, tenantId: str | None = None,
                name: str | None = None, version: str = "1.0.0") -> dict[str, object]:
    entry = get_store().get_entry(entry_id)
    if entry is None or (tenantId is not None and entry["tenantId"] != tenantId):
        raise HTTPException(status_code=404, detail="Experience not found")
    fields = {"name": name or f"experience-{entry_id}", "version": version,
              "description": entry["title"], "tags": entry["tags"]}
    header = "\n".join(f"{k}: {json.dumps(v, ensure_ascii=False, separators=(',', ':'))}"
                       for k, v in fields.items())
    pitfalls = "".join(f"\n- {p}" for p in entry["pitfalls"])
    content = f"""---
{header}
---

## When to Use
{entry['title']} (repo: {entry['repoPattern']}, dialect: {entry['dialect']})

## Root Cause & Anti-Pitfalls
{entry['rootCause']}
{pitfalls}

## Step-by-Step Procedure
1. Reproduce the issue in an isolated workspace.
2. {entry['solution']}

## Verification Checklist
- [ ] Confirm the original failure no longer reproduces.
- [ ] Run the repository checks and record the results.
"""
    return {"ok": True, "sourceExperienceId": entry_id, "contentMd": content}
