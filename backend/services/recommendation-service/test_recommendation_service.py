"""Unit and HTTP contract tests for AIFutureCity Recommendation Service."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

_SERVICE_DIR = str(Path(__file__).resolve().parent)
if _SERVICE_DIR not in sys.path:
    sys.path.insert(0, _SERVICE_DIR)

from fastapi.testclient import TestClient  # noqa: E402

import main as recommendation_main  # noqa: E402


class RecommendationServiceTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(recommendation_main.app)

    def test_healthz(self) -> None:
        resp = self.client.get("/healthz")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "service": "recommendation-service"})

    def test_insights_analyze_and_422_validation(self) -> None:
        # Negative asset_mounts -> 422
        bad_resp = self.client.post("/insights/analyze", json={"asset_mounts": -3})
        self.assertEqual(bad_resp.status_code, 422)

        # Invalid nodes type -> 422
        bad_nodes = self.client.post("/insights/analyze", json={"nodes": "not-a-list"})
        self.assertEqual(bad_nodes.status_code, 422)

        resp = self.client.post(
            "/insights/analyze",
            json={
                "nodes": [
                    {
                        "nodeId": "aifc-node-mac-01",
                        "status": "idle",
                        "availability": "idle_ready",
                        "activeSlots": 0,
                        "maxSlots": 4,
                        "telemetry": {
                            "hidIdleSec": 600,
                            "cpuLoad1m": 1.1,
                            "memoryFreePct": 68.0,
                            "userActive": False,
                            "inAllowedWindow": True,
                            "preemptCount": 2,
                        },
                    }
                ],
                "tasks": [
                    {
                        "taskId": "t1",
                        "title": "Fix Gateway HTTP query routing",
                        "preferredDialect": "gemini",
                        "status": "settled",
                        "reworkCount": 1,
                        "injectedExperienceIds": ["exp_01"],
                    },
                    {
                        "taskId": "t2",
                        "title": "Lock protocol metrics contract",
                        "preferredDialect": "gemini",
                        "status": "settled",
                        "reworkCount": 0,
                        "injectedExperienceIds": ["exp_01"],
                    },
                ],
                "dispatches": [
                    {
                        "dispatchId": "d1",
                        "taskId": "t1",
                        "agentDialect": "gemini",
                        "status": "closed",
                        "injectedExperienceIds": ["exp_01"],
                    },
                    {
                        "dispatchId": "d2",
                        "taskId": "t2",
                        "agentDialect": "gemini",
                        "status": "closed",
                        "injectedExperienceIds": ["exp_01"],
                    },
                ],
                "experiences": [
                    {
                        "id": "exp_01",
                        "title": "HTTP query URL parsing guardrail",
                        "dialect": "gemini",
                        "reworkRecovered": True,
                        "hitCount": 4,
                    }
                ],
                "asset_mounts": 3,
            },
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertGreaterEqual(len(body["evolutionCards"]), 3)
        self.assertEqual(len(body["dialectRadar"]), 1)
        radar = body["dialectRadar"][0]
        self.assertEqual(radar["dialect"], "gemini")
        self.assertEqual(radar["firstPassQaRatePct"], 50.0)
        self.assertEqual(radar["reworkRecoveryRatePct"], 100.0)
        self.assertEqual(radar["experienceReuseRatePct"], 100.0)
        domains = {item["domain"] for item in body["domainBreakdown"]}
        self.assertIn("gateway", domains)
        self.assertIn("protocol", domains)

    def test_assistant_insights_get_and_422(self) -> None:
        missing = self.client.get("/insights/assistant")
        self.assertEqual(missing.status_code, 422)

        invalid_pct = self.client.get(
            "/insights/assistant",
            params={"assistant_id": "asst-1", "first_pass_rate_pct": 120.0},
        )
        self.assertEqual(invalid_pct.status_code, 422)

        ok_resp = self.client.get(
            "/insights/assistant",
            params={
                "assistant_id": "local-openclaw-001",
                "dialect": "gemini",
                "rework_count": 2,
                "experience_hits": 5,
            },
        )
        self.assertEqual(ok_resp.status_code, 200)
        body = ok_resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["assistant_id"], "local-openclaw-001")
        self.assertGreaterEqual(len(body["evolutionCards"]), 1)

    def test_tasks_recommend_post_get_and_422(self) -> None:
        # Missing assistant_id -> 422
        bad_post = self.client.post("/tasks/recommend", json={"candidate_tasks": []})
        self.assertEqual(bad_post.status_code, 422)

        # Out-of-range first_pass_rate_pct -> 422
        bad_rate = self.client.post(
            "/tasks/recommend",
            json={
                "assistant_id": "node-1",
                "first_pass_rate_pct": -5,
                "candidate_tasks": [],
            },
        )
        self.assertEqual(bad_rate.status_code, 422)

        post_resp = self.client.post(
            "/tasks/recommend",
            json={
                "assistant_id": "aifc-node-mac-01",
                "skill_tags": ["gateway", "typescript", "http"],
                "preferred_dialect": "gemini",
                "first_pass_rate_pct": 90.0,
                "idle_ready": False,
                "candidate_tasks": [
                    {
                        "taskId": "task_idle_py",
                        "title": "Background Python indexing",
                        "preferredDialect": "codex",
                        "priority": "idle",
                        "tags": ["python"],
                    },
                    {
                        "taskId": "task_gw_ts",
                        "title": "Implement Gateway HTTP metrics route",
                        "preferredDialect": "gemini",
                        "priority": "normal",
                        "tags": ["gateway", "typescript", "http"],
                    },
                ],
            },
        )
        self.assertEqual(post_resp.status_code, 200)
        recs = post_resp.json()["recommendations"]
        self.assertEqual(len(recs), 2)
        self.assertEqual(recs[0]["taskId"], "task_gw_ts")
        self.assertGreater(recs[0]["matchScore"], recs[1]["matchScore"])
        self.assertTrue(any("Matched skills" in r for r in recs[0]["reasons"]))

        # GET /tasks/recommend
        bad_get = self.client.get("/tasks/recommend")
        self.assertEqual(bad_get.status_code, 422)

        get_resp = self.client.get(
            "/tasks/recommend",
            params={
                "assistant_id": "local-openclaw-001",
                "skills": "gateway,typescript",
                "dialect": "gemini",
            },
        )
        self.assertEqual(get_resp.status_code, 200)
        get_body = get_resp.json()
        self.assertTrue(get_body["ok"])
        self.assertGreaterEqual(len(get_body["tasks"]), 3)
        self.assertEqual(get_body["tasks"][0]["taskId"], "tmpl_gateway_contract_audit")


if __name__ == "__main__":
    unittest.main()
