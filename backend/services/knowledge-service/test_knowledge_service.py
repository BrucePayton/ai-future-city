"""Unit and HTTP contract tests for AIFutureCity Knowledge Service."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

_SERVICE_DIR = str(Path(__file__).resolve().parent)
if _SERVICE_DIR not in sys.path:
    sys.path.insert(0, _SERVICE_DIR)

from fastapi.testclient import TestClient  # noqa: E402

import main as knowledge_main  # noqa: E402
from store import KnowledgeExperienceStore  # noqa: E402


class KnowledgeServiceTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmpdir.name, "knowledge_test.sqlite")
        os.environ["AIFC_KNOWLEDGE_DB_PATH"] = self.db_path
        self.client = TestClient(knowledge_main.app)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_crystallize(self) -> None:
        data = {"title": "Cache: stale", "rootCause": "missing key",
                "solution": "add key", "pitfalls": ["avoid reuse"], "tags": ["cache"],
                "repoPattern": "orders", "dialect": "codex"}
        entry = self.client.post("/experience", json=data).json()["entry"]
        path = f"/experience/{entry['id']}/crystallize"
        response = self.client.post(path)
        self.assertEqual(response.status_code, 200)
        md = response.json()["contentMd"]
        for token in ["---", "name:", 'version: "1.0.0"', 'description: "Cache: stale"',
                      'tags: ["cache"]', "## When to Use", "## Root Cause & Anti-Pitfalls",
                      "## Step-by-Step Procedure", "## Verification Checklist",
                      "orders", "codex", "missing key", "add key", "avoid reuse"]:
            self.assertIn(token, md)
        self.assertEqual(self.client.post(path + "?tenantId=other").status_code, 404)

    def test_crystallize_missing(self) -> None:
        self.assertEqual(self.client.post("/experience/missing/crystallize").status_code, 404)

    def test_healthz(self) -> None:
        resp = self.client.get("/healthz")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["service"], "knowledge-service")

    def test_crud_hit_and_404_422_errors(self) -> None:
        # Missing required fields -> 422
        bad_resp = self.client.post("/experience", json={"title": "Only title"})
        self.assertEqual(bad_resp.status_code, 422)

        blank_resp = self.client.post(
            "/experience",
            json={"title": "   ", "rootCause": "cause", "solution": "fix"},
        )
        self.assertEqual(blank_resp.status_code, 422)

        # Valid create
        create_resp = self.client.post(
            "/experience",
            json={
                "repoPattern": "ai-future-city",
                "dialect": "gemini",
                "title": "网关 HTTP GET 路由严禁匹配原始 req.url",
                "rootCause": "使用 req.url === '/api/skills' 导致携带 ?limit=10 query 参数时误返 404",
                "solution": "统一使用 new URL(req.url, 'http://localhost') 解析 pathname 与 searchParams",
                "pitfalls": ["禁止在 GET 路由中调用 handleJsonBody 读取请求体"],
                "tags": ["gateway", "http", "routing"],
                "reworkRecovered": True,
            },
        )
        self.assertEqual(create_resp.status_code, 200)
        entry = create_resp.json()["entry"]
        entry_id = entry["id"]
        self.assertEqual(entry["hitCount"], 0)
        self.assertTrue(entry["reworkRecovered"])

        # List & get
        list_resp = self.client.get("/experience", params={"rework_only": True})
        self.assertEqual(list_resp.status_code, 200)
        self.assertEqual(list_resp.json()["total"], 1)

        get_resp = self.client.get(f"/experience/{entry_id}")
        self.assertEqual(get_resp.status_code, 200)
        self.assertEqual(get_resp.json()["entry"]["id"], entry_id)

        # Increment hit & feedback score
        hit_resp = self.client.post(
            f"/experience/{entry_id}/hit",
            json={"helpful": True},
        )
        self.assertEqual(hit_resp.status_code, 200)
        updated = hit_resp.json()["entry"]
        self.assertEqual(updated["hitCount"], 1)
        self.assertGreater(updated["helpfulScore"], entry["helpfulScore"])

        # Hit on unknown ID -> 404
        missing_hit = self.client.post("/experience/exp_nonexistent/hit", json={})
        self.assertEqual(missing_hit.status_code, 404)

        # Soft delete -> archived
        soft_del = self.client.delete(f"/experience/{entry_id}")
        self.assertEqual(soft_del.status_code, 200)
        self.assertEqual(soft_del.json()["status"], "archived")

        # Hard delete -> physically removed, next delete returns 404
        hard_del = self.client.delete(f"/experience/{entry_id}", params={"hard": True})
        self.assertEqual(hard_del.status_code, 200)
        self.assertTrue(hard_del.json()["deleted"])

        del_404 = self.client.delete(f"/experience/{entry_id}")
        self.assertEqual(del_404.status_code, 404)

    def test_distill_deduplication_and_sqlite_persistence(self) -> None:
        # Missing required summary -> 422
        invalid = self.client.post("/experience/distill", json={"taskTitle": "Fix lease"})
        self.assertEqual(invalid.status_code, 422)

        payload = {
            "runId": "run_p2_01",
            "taskId": "task_p2_01",
            "dispatchId": "dsp_p2_01",
            "repoPattern": "ai-future-city",
            "dialect": "gemini",
            "taskTitle": "精确区分 cleaned_unmerged 与 merged_cleaned 租约状态",
            "taskTarget": "backend/gateway/src/collaboration/orchestrator.ts",
            "summary": "当 autoMerge=false 门禁通过清理工作树时将 worktreeLease.status 设为 cleaned_unmerged",
            "changedFiles": ["backend/gateway/src/collaboration/orchestrator.ts"],
            "gateCommand": "pnpm typecheck && pnpm build",
            "gatePassed": True,
            "commitSha": "ccccd2e",
            "reworkCount": 1,
            "previousFailureSummary": "[AUTO-QA REWORK ATTEMPT 1/2]\nFailure Summary: Expected lease status cleaned_unmerged but got merged_cleaned",
            "memoryRuleExtracted": "仅当 autoMerge=true 且 worktree.merge 成功时才可设为 merged_cleaned",
        }

        first = self.client.post("/experience/distill", json=payload)
        self.assertEqual(first.status_code, 200)
        first_body = first.json()
        self.assertFalse(first_body["deduplicated"])
        distilled_entry = first_body["entry"]
        self.assertTrue(distilled_entry["reworkRecovered"])
        self.assertIn("cleaned_unmerged", distilled_entry["rootCause"])
        self.assertGreaterEqual(len(distilled_entry["pitfalls"]), 2)
        self.assertIn("rework-recovered", distilled_entry["tags"])

        # Duplicate distillation -> deduplicated=True and total count remains 1
        second = self.client.post("/experience/distill", json=payload)
        self.assertEqual(second.status_code, 200)
        self.assertTrue(second.json()["deduplicated"])
        self.assertEqual(second.json()["entry"]["id"], distilled_entry["id"])

        # Re-open SQLite store directly to verify disk persistence
        reopened = KnowledgeExperienceStore(self.db_path)
        try:
            items, total = reopened.list_entries()
            self.assertEqual(total, 1)
            self.assertEqual(items[0]["id"], distilled_entry["id"])
        finally:
            reopened.close()

    def test_bm25_and_subword_hybrid_search_ranking(self) -> None:
        self.client.post(
            "/experience",
            json={
                "repoPattern": "ai-future-city",
                "dialect": "gemini",
                "title": "网关 HTTP GET 路由查询参数解析防坑",
                "rootCause": "使用 req.url 精确等于匹配导致带 ?range=7d query 参数时返回 404",
                "solution": "使用 new URL(req.url, 'http://localhost') 提取 pathname 和 searchParams",
                "pitfalls": ["GET 路由严禁读取 JSON body"],
                "tags": ["gateway", "http"],
                "reworkRecovered": True,
            },
        )
        self.client.post(
            "/experience",
            json={
                "repoPattern": "ai-future-city",
                "dialect": "codex",
                "title": "MCP 资产 envRefs 环境变量校验规则",
                "rootCause": "传入了明文密钥或 KEY=VALUE 导致 AssetStoreValidationError",
                "solution": "仅存储大写环境变量引用名如 GITHUB_TOKEN",
                "pitfalls": ["严禁落盘明文私钥"],
                "tags": ["assets", "security"],
                "reworkRecovered": False,
            },
        )

        # Invalid top_k -> 422
        bad_search = self.client.get(
            "/experience/search",
            params={"query": "GET 路由", "top_k": 0},
        )
        self.assertEqual(bad_search.status_code, 422)

        # Hybrid search should rank the HTTP GET query entry #1 with explainable matchReasons
        search_resp = self.client.get(
            "/experience/search",
            params={
                "query": "GET 路由携带 query 参数返回 404",
                "repo": "ai-future-city",
                "dialect": "gemini",
                "top_k": 3,
                "record_hit": True,
            },
        )
        self.assertEqual(search_resp.status_code, 200)
        hits = search_resp.json()["hits"]
        self.assertGreaterEqual(len(hits), 1)
        top_hit = hits[0]
        self.assertIn("GET 路由", top_hit["entry"]["title"])
        self.assertGreater(top_hit["score"], 0.25)
        self.assertGreaterEqual(len(top_hit["matchReasons"]), 2)
        self.assertEqual(top_hit["matchReasons"], top_hit["match_reasons"])
        self.assertEqual(top_hit["entry"]["hitCount"], 1)

    def test_assistant_evaluation_scoring_and_422(self) -> None:
        # Empty response -> 422
        bad_eval = self.client.post(
            "/evaluation/assistant",
            json={"assistant_id": "asst-1", "prompt": "Implement API", "response": "   "},
        )
        self.assertEqual(bad_eval.status_code, 422)

        # High-quality first-pass delivery -> passed=True, high score
        good_eval = self.client.post(
            "/evaluation/assistant",
            json={
                "assistant_id": "asst-1",
                "prompt": "Implement /api/metrics/overview endpoint and verify build",
                "response": (
                    "Implemented /api/metrics/overview in http-server.ts using SQLite telemetry_samples.\n"
                    "Verified with `pnpm typecheck && pnpm build` (exitCode=0, commit ccccd2e) and removed mockData."
                ),
                "gate_passed": True,
                "rework_count": 0,
                "required_constraints": ["严禁使用 `mockData`", "Verify typecheck and build"],
            },
        )
        self.assertEqual(good_eval.status_code, 200)
        good_body = good_eval.json()
        self.assertTrue(good_body["ok"])
        self.assertTrue(good_body["passed"])
        self.assertGreaterEqual(good_body["score"], 80)
        self.assertEqual(good_body["breakdown"]["reworkEfficiency"], 25)

        # Failed gate with multiple reworks -> passed=False, lower score, actionable suggestions
        fail_eval = self.client.post(
            "/evaluation/assistant",
            json={
                "assistant_id": "asst-1",
                "prompt": "Implement /api/metrics/overview",
                "response": "Partial draft",
                "gate_passed": False,
                "rework_count": 2,
                "required_constraints": ["Include SQLite migration test"],
            },
        )
        self.assertEqual(fail_eval.status_code, 200)
        fail_body = fail_eval.json()
        self.assertFalse(fail_body["passed"])
        self.assertLess(fail_body["score"], good_body["score"])
        self.assertGreaterEqual(len(fail_body["suggestions"]), 2)


if __name__ == "__main__":
    unittest.main()
