"""Multi-dimensional Assistant Response & Verification Receipt Evaluator."""

from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_SERVICE_ROOT = str(Path(__file__).resolve().parent.parent)
if _SERVICE_ROOT not in sys.path:
    sys.path.insert(0, _SERVICE_ROOT)

from store import tokenize_lexical  # noqa: E402

router = APIRouter()

_EVIDENCE_PATTERNS = re.compile(
    r"(typecheck|build|unittest|pytest|node\s+--test|git\s+diff|exitcode[=:\s]*0|"
    r"passed|pass\b|200\s+ok|\b[0-9a-f]{7,40}\b)",
    re.IGNORECASE,
)
_NEGATIVE_PREFIX_RE = re.compile(
    r"^(?:严禁|禁止|不得|不要|切勿|do\s+not|don't|never|forbid|avoid)\s*(.+)$",
    re.IGNORECASE,
)
_SECRET_LEAK_RE = re.compile(
    r"(sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})"
)

_EVAL_CAMEL_TO_SNAKE = {
    "assistantId": "assistant_id",
    "gatePassed": "gate_passed",
    "reworkCount": "rework_count",
    "requiredConstraints": "required_constraints",
}


class AssistantEvaluationRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    assistant_id: str = Field(..., min_length=1)
    prompt: str = Field(..., min_length=1)
    response: str = Field(..., min_length=1)
    gate_passed: bool | None = None
    rework_count: int = Field(default=0, ge=0)
    required_constraints: list[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _aliases(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        for camel_k, snake_k in _EVAL_CAMEL_TO_SNAKE.items():
            if camel_k in out and snake_k not in out:
                out[snake_k] = out[camel_k]
        return out

    @field_validator("assistant_id", "prompt", "response")
    @classmethod
    def _validate_non_blank(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Required text field cannot be blank")
        return stripped


def _score_completeness(prompt: str, response: str, suggestions: list[str]) -> int:
    score = 8
    length = len(response)
    if length >= 40:
        score += 5
    if length >= 120:
        score += 4
    if "\n" in response or ":" in response or "`" in response:
        score += 3

    prompt_tokens = {t for t in tokenize_lexical(prompt) if len(t) >= 2}
    resp_tokens = set(tokenize_lexical(response))
    if prompt_tokens:
        overlap_ratio = len(prompt_tokens & resp_tokens) / max(1, min(len(prompt_tokens), 8))
        score += min(5, int(round(overlap_ratio * 5)))
    else:
        score += 3

    score = max(0, min(25, score))
    if score < 18:
        suggestions.append(
            "Expand response completeness with concrete file references, structured summary, and deliverable details."
        )
    return score


def _score_gate_evidence(
    response: str,
    gate_passed: bool | None,
    suggestions: list[str],
) -> int:
    evidence_matches = len(_EVIDENCE_PATTERNS.findall(response))
    if gate_passed is False:
        suggestions.append(
            "Verification gate failed; resolve all build/test errors and attach passing gate evidence before completion."
        )
        return min(5, evidence_matches * 2)

    if gate_passed is True:
        score = 20 + min(5, evidence_matches * 2)
        if evidence_matches == 0:
            suggestions.append(
                "Include explicit gate commands, exit codes, or commit SHA evidence in the completion summary."
            )
        return min(25, score)

    base = 12 + min(13, evidence_matches * 4)
    if evidence_matches == 0:
        suggestions.append(
            "Cite concrete verification commands or test evidence to strengthen engineering verifiability."
        )
    return min(25, base)


def _score_constraints(
    response: str,
    constraints: list[str],
    suggestions: list[str],
) -> int:
    score = 25
    resp_lower = response.lower()

    if _SECRET_LEAK_RE.search(response):
        score -= 15
        suggestions.append("Remove raw credential/token literals from response output.")

    clean_constraints = [c.strip() for c in constraints if c and c.strip()]
    if not clean_constraints:
        return max(0, score)

    penalty_per_rule = max(5, int(round(20 / len(clean_constraints))))
    for rule in clean_constraints:
        neg_match = _NEGATIVE_PREFIX_RE.match(rule)
        if neg_match:
            forbidden_clause = neg_match.group(1).strip()
            explicit_literals = re.findall(r"`([^`]+)`|([a-zA-Z0-9_./-]{3,})", forbidden_clause)
            forbidden_terms = [
                (g1 or g2).lower()
                for g1, g2 in explicit_literals
                if (g1 or g2).lower() not in {"not", "and", "the", "with", "from", "into"}
            ]
            for term in forbidden_terms[:3]:
                if term in resp_lower and not any(
                    marker in resp_lower
                    for marker in ("removed", "avoid", "no ", "0 ", "零", "移除", "未", "严禁", "禁止")
                ):
                    score -= penalty_per_rule
                    suggestions.append(f"Potential violation of negative constraint: '{rule}'")
                    break
        else:
            rule_tokens = [t for t in tokenize_lexical(rule) if len(t) >= 2]
            if rule_tokens and not any(t in resp_lower for t in rule_tokens[:5]):
                score -= penalty_per_rule
                suggestions.append(f"Address required constraint explicitly: '{rule}'")

    return max(0, min(25, score))


def _score_rework_efficiency(rework_count: int, suggestions: list[str]) -> int:
    if rework_count <= 0:
        return 25
    score = max(5, 25 - rework_count * 6)
    if rework_count >= 1:
        suggestions.append(
            f"Task required {rework_count} rework attempt(s); mount distilled anti-pitfall experiences pre-dispatch to improve first-pass QA rate."
        )
    return score


@router.post("/assistant")
def evaluate_assistant(payload: AssistantEvaluationRequest) -> dict[str, object]:
    suggestions: list[str] = []

    completeness = _score_completeness(payload.prompt, payload.response, suggestions)
    gate_evidence = _score_gate_evidence(
        payload.response,
        payload.gate_passed,
        suggestions,
    )
    constraint_adherence = _score_constraints(
        payload.response,
        payload.required_constraints,
        suggestions,
    )
    rework_efficiency = _score_rework_efficiency(payload.rework_count, suggestions)

    total_score = max(
        0,
        min(
            100,
            completeness + gate_evidence + constraint_adherence + rework_efficiency,
        ),
    )
    passed = bool(total_score >= 70 and payload.gate_passed is not False)

    return {
        "ok": True,
        "assistant_id": payload.assistant_id,
        "score": total_score,
        "passed": passed,
        "breakdown": {
            "completeness": completeness,
            "gateEvidence": gate_evidence,
            "constraintAdherence": constraint_adherence,
            "reworkEfficiency": rework_efficiency,
        },
        "suggestions": suggestions,
    }
