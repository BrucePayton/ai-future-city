"""SQLite-backed Experience Store with Hybrid Retrieval (BM25 + Subword Hashing Vector).

Relies exclusively on Python 3.10 standard library (`sqlite3`, `math`, `re`, `hashlib`, `json`).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

DEFAULT_TENANT_ID = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"
VECTOR_DIM = 256

_ASCII_TOKEN_RE = re.compile(r"[a-z0-9_./:-]+")
_SUBTOKEN_SPLIT_RE = re.compile(r"[_./:-]+")
_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")
_CJK_SEQ_RE = re.compile(r"[\u4e00-\u9fff]+")

_SCHEMA_DDL = """
CREATE TABLE IF NOT EXISTS experience_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  repo_pattern TEXT NOT NULL DEFAULT '*',
  dialect TEXT NOT NULL DEFAULT '*',
  title TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  solution TEXT NOT NULL,
  pitfalls_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  source_run_id TEXT,
  source_task_id TEXT,
  source_dispatch_id TEXT,
  commit_sha TEXT,
  rework_recovered INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  helpful_score REAL NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'active',
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_tenant_status
  ON experience_entries(tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_experience_tenant_fingerprint
  ON experience_entries(tenant_id, fingerprint);
"""


def now_ms() -> int:
    return int(time.time() * 1000)


def fnv1a_32(text: str) -> int:
    """Deterministic 32-bit FNV-1a hash (isomorphic with Gateway TypeScript implementation)."""
    h = 0x811C9DC5
    for byte in text.encode("utf-8"):
        h ^= byte
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def tokenize_lexical(text: str) -> list[str]:
    """Tokenizes mixed English/code identifiers and CJK text for Okapi BM25."""
    if not text:
        return []
    expanded = _CAMEL_BOUNDARY_RE.sub(r"\1 \2", text)
    lower = expanded.lower()
    tokens: list[str] = []

    for match in _ASCII_TOKEN_RE.finditer(lower):
        raw = match.group(0).strip("._/:-")
        if not raw:
            continue
        tokens.append(raw)
        if any(sep in raw for sep in ("_", ".", "/", ":", "-")):
            for part in _SUBTOKEN_SPLIT_RE.split(raw):
                if len(part) >= 2 and part != raw:
                    tokens.append(part)

    for cjk_match in _CJK_SEQ_RE.finditer(lower):
        seq = cjk_match.group(0)
        for ch in seq:
            tokens.append(ch)
        for idx in range(len(seq) - 1):
            tokens.append(seq[idx : idx + 2])

    return tokens


def build_subword_vector(text: str, dim: int = VECTOR_DIM) -> list[float]:
    """Builds an L2-normalized dense vector via signed subword (char 2/3-gram + word) feature hashing."""
    vec = [0.0] * dim
    if not text:
        return vec

    expanded = _CAMEL_BOUNDARY_RE.sub(r"\1 \2", text).lower()
    features: list[tuple[str, float]] = []

    for match in _ASCII_TOKEN_RE.finditer(expanded):
        word = match.group(0).strip("._/:-")
        if not word:
            continue
        features.append((f"w:{word}", 1.5))
        padded = f"^{word}$"
        if len(padded) >= 3:
            for i in range(len(padded) - 2):
                features.append((f"g3:{padded[i : i + 3]}", 1.0))

    for cjk_match in _CJK_SEQ_RE.finditer(expanded):
        seq = cjk_match.group(0)
        for ch in seq:
            features.append((f"c1:{ch}", 0.8))
        for i in range(len(seq) - 1):
            features.append((f"c2:{seq[i : i + 2]}", 1.4))
        for i in range(len(seq) - 2):
            features.append((f"c3:{seq[i : i + 3]}", 1.2))

    if not features:
        return vec

    for feat, weight in features:
        h = fnv1a_32(feat)
        bucket = h % dim
        sign = 1.0 if ((h >> 16) & 1) == 0 else -1.0
        vec[bucket] += sign * weight

    norm = math.sqrt(sum(v * v for v in vec))
    if norm > 1e-12:
        vec = [v / norm for v in vec]
    return vec


def cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    if not vec_a or not vec_b or len(vec_a) != len(vec_b):
        return 0.0
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    return max(0.0, min(1.0, dot))


def normalize_repo_name(repo: str | None) -> str:
    if not repo:
        return "*"
    cleaned = repo.strip().rstrip("/")
    if not cleaned or cleaned == "*":
        return "*"
    if "/" in cleaned:
        return cleaned.rsplit("/", 1)[-1].lower()
    return cleaned.lower()


def repo_matches(entry_repo_pattern: str, query_repo: str | None) -> bool:
    if not query_repo or not query_repo.strip() or query_repo.strip() == "*":
        return True
    pattern = (entry_repo_pattern or "*").strip()
    if not pattern or pattern == "*":
        return True
    norm_pattern = normalize_repo_name(pattern)
    norm_query = normalize_repo_name(query_repo)
    return (
        norm_pattern == norm_query
        or norm_pattern in query_repo.lower()
        or norm_query in pattern.lower()
    )


def compute_fingerprint(
    tenant_id: str,
    repo_pattern: str,
    title: str,
    root_cause: str,
) -> str:
    norm_title = re.sub(r"\s+", " ", title.strip().lower())
    norm_cause = re.sub(r"\s+", " ", root_cause.strip().lower())
    norm_repo = normalize_repo_name(repo_pattern)
    payload = f"{tenant_id}|{norm_repo}|{norm_title}|{norm_cause}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def infer_domain_tags(
    title: str,
    target: str = "",
    changed_files: list[str] | None = None,
    repo_pattern: str = "*",
    dialect: str = "*",
    rework_recovered: bool = False,
    explicit_tags: list[str] | None = None,
) -> list[str]:
    tags: list[str] = []
    seen: set[str] = set()

    def add_tag(tag: str) -> None:
        cleaned = tag.strip().lower()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            tags.append(cleaned)

    for item in explicit_tags or []:
        if isinstance(item, str):
            add_tag(item)

    if rework_recovered:
        add_tag("rework-recovered")

    hay = f"{title} {target} {' '.join(changed_files or [])}".lower()
    keyword_map = [
        ("protocol", ("packages/protocol", "protocol", "contract", "契约")),
        ("gateway", ("backend/gateway", "gateway", "http-server", "网关", "路由")),
        ("orchestration", ("orchestrat", "worktree", "dispatch", "lease", "编排")),
        ("python-ai", ("backend/services", ".py", "fastapi", "knowledge-service", "recommendation-service")),
        ("database", ("sqlite", "postgres", "schema.sql", "sql", "持久化")),
        ("frontend", ("src/app", ".tsx", "dashboard", "workspace", "前端")),
        ("security", ("auth", "jwt", "sandbox", "cors", "鉴权", "沙箱")),
    ]
    for tag_name, markers in keyword_map:
        if any(m in hay for m in markers):
            add_tag(tag_name)

    norm_repo = normalize_repo_name(repo_pattern)
    if norm_repo and norm_repo != "*":
        add_tag(norm_repo)

    if dialect and dialect.strip() and dialect.strip() != "*":
        add_tag(dialect.strip().lower())

    return tags[:10]


def distill_structured_fields(data: dict[str, Any]) -> dict[str, Any]:
    task_title = str(data.get("taskTitle") or "").strip()
    task_target = str(data.get("taskTarget") or "").strip()
    summary = str(data.get("summary") or "").strip()
    changed_files = [str(f).strip() for f in (data.get("changedFiles") or []) if str(f).strip()]
    gate_command = str(data.get("gateCommand") or "").strip()
    rework_count = int(data.get("reworkCount") or 0)
    prev_failure = str(data.get("previousFailureSummary") or "").strip()
    memory_rule = str(data.get("memoryRuleExtracted") or "").strip()
    repo_pattern = str(data.get("repoPattern") or "*").strip() or "*"
    dialect = str(data.get("dialect") or "*").strip() or "*"

    rework_recovered = rework_count > 0 or bool(prev_failure)

    # Extract concise root cause
    if prev_failure:
        lines = [
            ln.strip()
            for ln in prev_failure.splitlines()
            if ln.strip()
            and not ln.strip().startswith("[AUTO-QA REWORK")
            and not ln.strip().startswith("Previous Dispatch:")
        ]
        prioritized = [
            ln for ln in lines if ln.startswith(("Failure Summary:", "Blockers:"))
        ] + [
            ln for ln in lines if not ln.startswith(("Failure Summary:", "Blockers:"))
        ]
        failure_core = "; ".join(prioritized[:4]) if prioritized else prev_failure
        root_cause = failure_core[:400]
    elif memory_rule:
        root_cause = f"Key engineering guardrail required during '{task_title}': {memory_rule[:300]}"
    elif task_target:
        root_cause = f"Implementation & verification constraints on target ({task_target[:240]})"
    else:
        root_cause = f"Quality gate and contract verification requirements for '{task_title}'"

    # Build solution
    solution_parts = [summary]
    if memory_rule and memory_rule not in summary:
        solution_parts.append(f"Rule: {memory_rule}")
    if changed_files:
        preview = ", ".join(changed_files[:5])
        suffix = f" (+{len(changed_files) - 5} more)" if len(changed_files) > 5 else ""
        solution_parts.append(f"Verified files: {preview}{suffix}")
    if gate_command:
        solution_parts.append(f"Passing gate: `{gate_command}`")
    solution = " | ".join(solution_parts)

    # Build actionable pitfalls
    pitfalls: list[str] = []
    if memory_rule:
        pitfalls.append(memory_rule)
    if prev_failure:
        compact_fail = re.sub(r"\s+", " ", root_cause).strip()
        pitfalls.append(f"Prevent repeat QA failure: {compact_fail[:220]}")
    if gate_command:
        pitfalls.append(f"Always run and pass `{gate_command}` before marking worker_done.")
    if not pitfalls:
        pitfalls.append(f"Verify contract and file boundaries for {task_title} before completion.")

    # Deduplicate pitfalls preserving order
    unique_pitfalls: list[str] = []
    seen_p: set[str] = set()
    for p in pitfalls:
        key = p.strip().lower()
        if key and key not in seen_p:
            seen_p.add(key)
            unique_pitfalls.append(p.strip())

    title = (
        f"[Rework Guardrail] {task_title}"
        if rework_recovered and not task_title.lower().startswith("[rework")
        else task_title
    )

    tags = infer_domain_tags(
        title=task_title,
        target=task_target,
        changed_files=changed_files,
        repo_pattern=repo_pattern,
        dialect=dialect,
        rework_recovered=rework_recovered,
        explicit_tags=data.get("tags"),
    )

    return {
        "title": title,
        "rootCause": root_cause,
        "solution": solution,
        "pitfalls": unique_pitfalls,
        "tags": tags,
        "reworkRecovered": rework_recovered,
        "repoPattern": repo_pattern,
        "dialect": dialect,
    }


class KnowledgeExperienceStore:
    """Thread-safe SQLite store for ExperienceEntry persistence and BM25 + Subword Vector retrieval."""

    def __init__(self, db_path: str | None = None) -> None:
        resolved = db_path or os.environ.get("AIFC_KNOWLEDGE_DB_PATH")
        if not resolved:
            base_dir = Path(__file__).resolve().parent
            resolved = str(base_dir / "data" / "knowledge.sqlite")
        self.db_path = resolved
        if self.db_path != ":memory:":
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        if self.db_path != ":memory:":
            self._conn.execute("PRAGMA journal_mode = WAL;")
        self._conn.executescript(_SCHEMA_DDL)
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def _row_to_entry(self, row: sqlite3.Row) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "id": str(row["id"]),
            "tenantId": str(row["tenant_id"]),
            "repoPattern": str(row["repo_pattern"] or "*"),
            "dialect": str(row["dialect"] or "*"),
            "title": str(row["title"]),
            "rootCause": str(row["root_cause"]),
            "solution": str(row["solution"]),
            "pitfalls": json.loads(row["pitfalls_json"] or "[]"),
            "tags": json.loads(row["tags_json"] or "[]"),
            "reworkRecovered": bool(row["rework_recovered"]),
            "hitCount": int(row["hit_count"] or 0),
            "helpfulScore": round(float(row["helpful_score"] or 1.0), 4),
            "status": str(row["status"] or "active"),
            "createdAt": int(row["created_at"]),
            "updatedAt": int(row["updated_at"]),
        }
        if row["source_run_id"]:
            entry["sourceRunId"] = str(row["source_run_id"])
        if row["source_task_id"]:
            entry["sourceTaskId"] = str(row["source_task_id"])
        if row["source_dispatch_id"]:
            entry["sourceDispatchId"] = str(row["source_dispatch_id"])
        if row["commit_sha"]:
            entry["commitSha"] = str(row["commit_sha"])
        return entry

    def get_entry(self, entry_id: str) -> dict[str, Any] | None:
        cur = self._conn.execute(
            "SELECT * FROM experience_entries WHERE id = ?",
            (entry_id,),
        )
        row = cur.fetchone()
        return self._row_to_entry(row) if row else None

    def create_entry(self, payload: dict[str, Any]) -> dict[str, Any]:
        ts = now_ms()
        entry_id = str(payload.get("id") or "").strip() or f"exp_{uuid.uuid4().hex[:12]}"
        tenant_id = str(payload.get("tenantId") or DEFAULT_TENANT_ID).strip() or DEFAULT_TENANT_ID
        repo_pattern = str(payload.get("repoPattern") or "*").strip() or "*"
        dialect = str(payload.get("dialect") or "*").strip() or "*"
        title = str(payload["title"]).strip()
        root_cause = str(payload["rootCause"]).strip()
        solution = str(payload["solution"]).strip()
        pitfalls = [str(p).strip() for p in (payload.get("pitfalls") or []) if str(p).strip()]
        tags = [str(t).strip() for t in (payload.get("tags") or []) if str(t).strip()]
        rework_recovered = bool(payload.get("reworkRecovered", False))
        hit_count = max(0, int(payload.get("hitCount") or 0))
        default_helpful = 1.5 if rework_recovered else 1.0
        helpful_score = max(
            0.1,
            min(5.0, float(payload.get("helpfulScore") if payload.get("helpfulScore") is not None else default_helpful)),
        )
        status = str(payload.get("status") or "active")
        if status not in ("active", "archived"):
            status = "active"
        fingerprint = compute_fingerprint(tenant_id, repo_pattern, title, root_cause)

        self._conn.execute(
            """
            INSERT INTO experience_entries (
              id, tenant_id, repo_pattern, dialect, title, root_cause, solution,
              pitfalls_json, tags_json, source_run_id, source_task_id, source_dispatch_id,
              commit_sha, rework_recovered, hit_count, helpful_score, status,
              fingerprint, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              repo_pattern = excluded.repo_pattern,
              dialect = excluded.dialect,
              title = excluded.title,
              root_cause = excluded.root_cause,
              solution = excluded.solution,
              pitfalls_json = excluded.pitfalls_json,
              tags_json = excluded.tags_json,
              source_run_id = COALESCE(excluded.source_run_id, experience_entries.source_run_id),
              source_task_id = COALESCE(excluded.source_task_id, experience_entries.source_task_id),
              source_dispatch_id = COALESCE(excluded.source_dispatch_id, experience_entries.source_dispatch_id),
              commit_sha = COALESCE(excluded.commit_sha, experience_entries.commit_sha),
              rework_recovered = excluded.rework_recovered,
              helpful_score = excluded.helpful_score,
              status = excluded.status,
              fingerprint = excluded.fingerprint,
              updated_at = excluded.updated_at
            """,
            (
                entry_id,
                tenant_id,
                repo_pattern,
                dialect,
                title,
                root_cause,
                solution,
                json.dumps(pitfalls, ensure_ascii=False),
                json.dumps(tags, ensure_ascii=False),
                payload.get("sourceRunId") or None,
                payload.get("sourceTaskId") or None,
                payload.get("sourceDispatchId") or None,
                payload.get("commitSha") or None,
                1 if rework_recovered else 0,
                hit_count,
                helpful_score,
                status,
                fingerprint,
                ts,
                ts,
            ),
        )
        self._conn.commit()
        return self.get_entry(entry_id)  # type: ignore[return-value]

    def distill_entry(self, payload: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        tenant_id = str(payload.get("tenantId") or DEFAULT_TENANT_ID).strip() or DEFAULT_TENANT_ID
        distilled = distill_structured_fields(payload)
        fingerprint = compute_fingerprint(
            tenant_id,
            distilled["repoPattern"],
            distilled["title"],
            distilled["rootCause"],
        )

        existing_row = self._conn.execute(
            "SELECT * FROM experience_entries WHERE tenant_id = ? AND fingerprint = ? LIMIT 1",
            (tenant_id, fingerprint),
        ).fetchone()

        if existing_row is not None:
            existing = self._row_to_entry(existing_row)
            merged_tags = list(dict.fromkeys([*existing["tags"], *distilled["tags"]]))
            merged_pitfalls = list(dict.fromkeys([*existing["pitfalls"], *distilled["pitfalls"]]))
            ts = now_ms()
            self._conn.execute(
                """
                UPDATE experience_entries
                SET tags_json = ?, pitfalls_json = ?,
                    rework_recovered = CASE WHEN rework_recovered = 1 OR ? = 1 THEN 1 ELSE 0 END,
                    commit_sha = COALESCE(?, commit_sha),
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(merged_tags, ensure_ascii=False),
                    json.dumps(merged_pitfalls, ensure_ascii=False),
                    1 if distilled["reworkRecovered"] else 0,
                    payload.get("commitSha") or None,
                    ts,
                    existing["id"],
                ),
            )
            self._conn.commit()
            return self.get_entry(existing["id"]), True  # type: ignore[return-value]

        created = self.create_entry(
            {
                "tenantId": tenant_id,
                "repoPattern": distilled["repoPattern"],
                "dialect": distilled["dialect"],
                "title": distilled["title"],
                "rootCause": distilled["rootCause"],
                "solution": distilled["solution"],
                "pitfalls": distilled["pitfalls"],
                "tags": distilled["tags"],
                "sourceRunId": payload.get("runId"),
                "sourceTaskId": payload.get("taskId"),
                "sourceDispatchId": payload.get("dispatchId"),
                "commitSha": payload.get("commitSha"),
                "reworkRecovered": distilled["reworkRecovered"],
                "helpfulScore": 1.5 if distilled["reworkRecovered"] else 1.0,
                "status": "active",
            }
        )
        return created, False

    def update_entry(self, entry_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
        existing = self.get_entry(entry_id)
        if existing is None:
            return None

        repo_pattern = (
            str(patch["repoPattern"]).strip()
            if patch.get("repoPattern") is not None
            else existing["repoPattern"]
        ) or "*"
        dialect = (
            str(patch["dialect"]).strip()
            if patch.get("dialect") is not None
            else existing["dialect"]
        ) or "*"
        title = (
            str(patch["title"]).strip()
            if patch.get("title") is not None
            else existing["title"]
        )
        root_cause = (
            str(patch["rootCause"]).strip()
            if patch.get("rootCause") is not None
            else existing["rootCause"]
        )
        solution = (
            str(patch["solution"]).strip()
            if patch.get("solution") is not None
            else existing["solution"]
        )
        pitfalls = (
            [str(p).strip() for p in patch["pitfalls"] if str(p).strip()]
            if patch.get("pitfalls") is not None
            else existing["pitfalls"]
        )
        tags = (
            [str(t).strip() for t in patch["tags"] if str(t).strip()]
            if patch.get("tags") is not None
            else existing["tags"]
        )
        rework_recovered = (
            bool(patch["reworkRecovered"])
            if patch.get("reworkRecovered") is not None
            else existing["reworkRecovered"]
        )
        helpful_score = (
            max(0.1, min(5.0, float(patch["helpfulScore"])))
            if patch.get("helpfulScore") is not None
            else existing["helpfulScore"]
        )
        status = str(patch.get("status") or existing["status"])
        if status not in ("active", "archived"):
            status = existing["status"]

        fingerprint = compute_fingerprint(existing["tenantId"], repo_pattern, title, root_cause)
        ts = now_ms()

        self._conn.execute(
            """
            UPDATE experience_entries
            SET repo_pattern = ?, dialect = ?, title = ?, root_cause = ?, solution = ?,
                pitfalls_json = ?, tags_json = ?, rework_recovered = ?, helpful_score = ?,
                status = ?, fingerprint = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                repo_pattern,
                dialect,
                title,
                root_cause,
                solution,
                json.dumps(pitfalls, ensure_ascii=False),
                json.dumps(tags, ensure_ascii=False),
                1 if rework_recovered else 0,
                helpful_score,
                status,
                fingerprint,
                ts,
                entry_id,
            ),
        )
        self._conn.commit()
        return self.get_entry(entry_id)

    def delete_entry(self, entry_id: str, hard: bool = False) -> dict[str, Any] | None:
        existing = self.get_entry(entry_id)
        if existing is None:
            return None
        if hard:
            self._conn.execute("DELETE FROM experience_entries WHERE id = ?", (entry_id,))
            self._conn.commit()
            return {"id": entry_id, "deleted": True}
        ts = now_ms()
        self._conn.execute(
            "UPDATE experience_entries SET status = 'archived', updated_at = ? WHERE id = ?",
            (ts, entry_id),
        )
        self._conn.commit()
        return {"id": entry_id, "deleted": False, "status": "archived"}

    def record_hit(
        self,
        entry_id: str,
        helpful: bool | None = None,
        delta_score: float | None = None,
    ) -> dict[str, Any] | None:
        existing = self.get_entry(entry_id)
        if existing is None:
            return None
        delta = 0.0
        if delta_score is not None:
            delta = float(delta_score)
        elif helpful is True:
            delta = 0.1
        elif helpful is False:
            delta = -0.1

        new_score = max(0.1, min(5.0, float(existing["helpfulScore"]) + delta))
        new_hits = int(existing["hitCount"]) + 1
        ts = now_ms()

        self._conn.execute(
            "UPDATE experience_entries SET hit_count = ?, helpful_score = ?, updated_at = ? WHERE id = ?",
            (new_hits, new_score, ts, entry_id),
        )
        self._conn.commit()
        return self.get_entry(entry_id)

    def list_entries(
        self,
        tenant_id: str | None = None,
        repo: str | None = None,
        dialect: str | None = None,
        tag: str | None = None,
        status: str | None = None,
        rework_only: bool = False,
        search: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        rows = self._conn.execute(
            "SELECT * FROM experience_entries ORDER BY updated_at DESC"
        ).fetchall()
        entries = [self._row_to_entry(r) for r in rows]

        search_lower = search.strip().lower() if search and search.strip() else None
        tag_lower = tag.strip().lower() if tag and tag.strip() else None
        dialect_lower = dialect.strip().lower() if dialect and dialect.strip() else None

        filtered: list[dict[str, Any]] = []
        for item in entries:
            if tenant_id and item["tenantId"] != tenant_id:
                continue
            if status and item["status"] != status:
                continue
            if rework_only and not item["reworkRecovered"]:
                continue
            if repo and not repo_matches(item["repoPattern"], repo):
                continue
            if dialect_lower and item["dialect"].lower() not in (dialect_lower, "*"):
                continue
            if tag_lower and all(t.lower() != tag_lower for t in item["tags"]):
                continue
            if search_lower:
                hay = " ".join(
                    [
                        item["title"],
                        item["rootCause"],
                        item["solution"],
                        " ".join(item["pitfalls"]),
                        " ".join(item["tags"]),
                    ]
                ).lower()
                if search_lower not in hay:
                    continue
            filtered.append(item)

        total = len(filtered)
        safe_offset = max(0, offset)
        safe_limit = max(1, limit)
        return filtered[safe_offset : safe_offset + safe_limit], total

    def search_hybrid(
        self,
        query: str,
        tenant_id: str | None = None,
        repo: str | None = None,
        dialect: str | None = None,
        tags: list[str] | None = None,
        status: str = "active",
        rework_only: bool = False,
        top_k: int = 5,
        min_score: float = 0.12,
        record_hit: bool = False,
    ) -> list[dict[str, Any]]:
        clean_query = (query or "").strip()
        if not clean_query:
            return []

        rows = self._conn.execute("SELECT * FROM experience_entries").fetchall()
        candidates: list[dict[str, Any]] = []
        for row in rows:
            entry = self._row_to_entry(row)
            if tenant_id and entry["tenantId"] != tenant_id:
                continue
            if status and entry["status"] != status:
                continue
            if rework_only and not entry["reworkRecovered"]:
                continue
            if repo and not repo_matches(entry["repoPattern"], repo):
                continue
            candidates.append(entry)

        if not candidates:
            return []

        q_tokens = tokenize_lexical(clean_query)
        q_unique = list(dict.fromkeys(q_tokens))
        q_vec = build_subword_vector(clean_query)

        doc_tokens_list: list[list[str]] = []
        doc_tf_list: list[dict[str, int]] = []
        doc_texts: list[str] = []
        df: dict[str, int] = {}

        for entry in candidates:
            doc_text = " ".join(
                [
                    entry["title"],
                    entry["title"],
                    " ".join(entry["tags"]),
                    " ".join(entry["tags"]),
                    entry["rootCause"],
                    entry["solution"],
                    " ".join(entry["pitfalls"]),
                ]
            )
            doc_texts.append(doc_text)
            toks = tokenize_lexical(doc_text)
            doc_tokens_list.append(toks)
            tf: dict[str, int] = {}
            for tok in toks:
                tf[tok] = tf.get(tok, 0) + 1
            doc_tf_list.append(tf)
            for tok in tf.keys():
                df[tok] = df.get(tok, 0) + 1

        n_docs = len(candidates)
        avgdl = max(1.0, sum(len(toks) for toks in doc_tokens_list) / n_docs)
        k1 = 1.5
        b = 0.75

        query_tags = {t.strip().lower() for t in (tags or []) if t.strip()}
        dialect_lower = dialect.strip().lower() if dialect and dialect.strip() else None

        scored_hits: list[dict[str, Any]] = []
        for idx, entry in enumerate(candidates):
            tf = doc_tf_list[idx]
            dl = len(doc_tokens_list[idx])
            bm25_raw = 0.0
            matched_terms: list[str] = []

            for q_tok in q_unique:
                freq = tf.get(q_tok, 0)
                if freq <= 0:
                    continue
                matched_terms.append(q_tok)
                doc_freq = df.get(q_tok, 0)
                idf = math.log(1.0 + (n_docs - doc_freq + 0.5) / (doc_freq + 0.5))
                denom = freq + k1 * (1.0 - b + b * (dl / avgdl))
                bm25_raw += idf * ((freq * (k1 + 1.0)) / max(1e-9, denom))

            bm25_norm = bm25_raw / (bm25_raw + 2.6) if bm25_raw > 0 else 0.0
            doc_vec = build_subword_vector(doc_texts[idx])
            vec_sim = cosine_similarity(q_vec, doc_vec)

            if bm25_raw <= 0.0 and vec_sim < 0.20:
                continue

            text_score = 0.62 * bm25_norm + 0.38 * vec_sim
            reasons: list[str] = []
            if bm25_norm > 0:
                preview_terms = ", ".join(matched_terms[:4])
                reasons.append(f"BM25 lexical match ({preview_terms})")
            if vec_sim >= 0.15:
                reasons.append(f"Subword vector similarity (cos={vec_sim:.2f})")

            boost = 0.0
            if repo and entry["repoPattern"] != "*" and repo_matches(entry["repoPattern"], repo):
                boost += 0.08
                reasons.append(f"Repo match ({entry['repoPattern']})")

            if dialect_lower:
                entry_dialect = entry["dialect"].lower()
                if entry_dialect == dialect_lower:
                    boost += 0.07
                    reasons.append(f"Dialect match ({entry['dialect']})")
                elif entry_dialect == "*":
                    boost += 0.03

            if query_tags:
                entry_tags_lower = {t.lower() for t in entry["tags"]}
                overlap = sorted(query_tags & entry_tags_lower)
                if overlap:
                    boost += 0.05
                    reasons.append(f"Tag match ({', '.join(overlap)})")

            if entry["reworkRecovered"]:
                boost += 0.05
                reasons.append("Rework-recovered high-value case")

            helpful_delta = max(0.0, float(entry["helpfulScore"]) - 1.0)
            if helpful_delta > 0:
                boost += min(0.05, helpful_delta * 0.025)

            final_score = round(min(1.0, text_score * 0.78 + boost), 4)
            if final_score < min_score:
                continue

            scored_hits.append(
                {
                    "entry": entry,
                    "score": final_score,
                    "matchReasons": reasons,
                    "match_reasons": reasons,
                }
            )

        scored_hits.sort(
            key=lambda h: (
                h["score"],
                1 if h["entry"]["reworkRecovered"] else 0,
                h["entry"]["helpfulScore"],
                h["entry"]["updatedAt"],
            ),
            reverse=True,
        )
        top_hits = scored_hits[: max(1, top_k)]

        if record_hit and top_hits:
            for hit in top_hits:
                updated = self.record_hit(hit["entry"]["id"])
                if updated is not None:
                    hit["entry"] = updated

        return top_hits


_STORE_LOCK = threading.Lock()
_ACTIVE_STORE: KnowledgeExperienceStore | None = None
_ACTIVE_STORE_PATH: str | None = None


def get_store() -> KnowledgeExperienceStore:
    """Returns singleton store aligned with current `AIFC_KNOWLEDGE_DB_PATH`."""
    global _ACTIVE_STORE, _ACTIVE_STORE_PATH
    env_path = os.environ.get("AIFC_KNOWLEDGE_DB_PATH")
    base_dir = Path(__file__).resolve().parent
    target_path = env_path or str(base_dir / "data" / "knowledge.sqlite")
    # Concurrent first requests must not open two WAL connections during setup.
    with _STORE_LOCK:
        if _ACTIVE_STORE is None or _ACTIVE_STORE_PATH != target_path:
            if _ACTIVE_STORE is not None:
                try:
                    _ACTIVE_STORE.close()
                except Exception:
                    pass
            _ACTIVE_STORE = KnowledgeExperienceStore(target_path)
            _ACTIVE_STORE_PATH = target_path
        return _ACTIVE_STORE
