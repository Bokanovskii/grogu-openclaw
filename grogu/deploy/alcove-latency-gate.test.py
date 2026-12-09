import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4


GATE = Path(__file__).with_name("alcove-latency-gate.py")
MODELS = {"gpt-6-luna": 272000, "claude-haiku-5.5": 100000}


class AlcoveLatencyGateTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.baseline = self.root / "baseline"
        self.candidate = self.root / "candidate"
        self.baseline.mkdir()
        self.candidate.mkdir()
        for root in (self.baseline, self.candidate):
            for model in MODELS:
                for cohort in ("fresh-draft", "resumed"):
                    self.write_group(root, model, cohort, count=60 if root == self.baseline else 6)

    def write_group(
        self, root, model, cohort, tail=1000, count=6, late_timing=False, idle_ms=125_000,
    ):
        reopened = cohort == "resumed"
        settings = {
            "provider": "github-copilot", "account": "server", "model": model,
            "thinking": "medium", "contextSize": MODELS[model],
        }
        rows = []
        for index in range(count):
            chat = str(uuid4())
            cleanup = {"chatId": chat, "cleanup": 404, "deleteStatus": 200}
            if late_timing:
                rows.append(cleanup)
            for seed in (True, False) if reopened else (False,):
                ids = {"requestId": str(uuid4()), "runId": str(uuid4()), "chatId": chat}
                rows.append({
                    **ids, "http": 200, "done": True, "exactAnswer": True, "selectedModel": True,
                    "fallback": False, "settings": settings,
                    **({"seed": True} if seed else {
                        "cohort": cohort, "typingDelayMs": 1200,
                        "firstDeltaMs": (
                            (1000 if index < 56 else tail if index < 59 else 5000)
                            if count == 60
                            else (tail if index == count - 1 else 1000)
                        ),
                    }),
                })
                if reopened:
                    rows.append({"exactTiming": {
                        **ids, "model": model, "cohort": "seed" if seed else cohort,
                        "outcome": "complete",
                    }})
                    if seed:
                        rows.append({"reopenedHistory": {
                            "chatId": chat, "seedRequestId": ids["requestId"], "idleMs": idle_ms,
                        }})
            if not late_timing:
                rows.append(cleanup)
        prefix = "resumed" if reopened else "fresh"
        (root / f"{prefix}-{model}-01.jsonl").write_text(
            "".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8",
        )

    def run_gate(self):
        result = subprocess.run([
            sys.executable, str(GATE),
            "--fresh-baseline", str(self.baseline), "--resumed-baseline", str(self.baseline),
            "--candidate", str(self.candidate),
        ], capture_output=True, text=True, check=False)
        return result.returncode, json.loads(result.stdout)

    def test_one_tail_regression_fails_release_even_when_medians_are_unchanged(self):
        self.write_group(self.candidate, "claude-haiku-5.5", "resumed", tail=1150)
        status, report = self.run_gate()
        self.assertEqual(status, 0)
        self.assertTrue(report["passed"])
        self.write_group(self.candidate, "claude-haiku-5.5", "resumed", tail=1151)
        status, report = self.run_gate()
        self.assertEqual(status, 1)
        self.assertFalse(report["passed"])
        failed, = [row for row in report["results"] if not row["passed"]]
        self.assertEqual(
            (failed["cohort"], failed["model"], failed["p95ChangeMs"]),
            ("resumed", "claude-haiku-5.5", 151),
        )
        self.assertEqual(failed["candidate"]["p50Ms"], failed["baseline"]["p50Ms"])

    def test_refuses_small_baseline_and_timing_recorded_after_deletion(self):
        self.write_group(self.baseline, "gpt-6-luna", "fresh-draft", count=6)
        self.write_group(self.candidate, "gpt-6-luna", "resumed", late_timing=True)
        status, report = self.run_gate()
        self.assertEqual(status, 1)
        errors = {row["cohort"]: row["error"] for row in report["results"] if not row["passed"]}
        self.assertIn("Expected 60 Sends", errors["fresh-draft"])
        self.assertIn("before deletion", errors["resumed"])

    def test_refuses_a_copied_baseline_and_unqualified_reopen(self):
        name = "fresh-gpt-6-luna-01.jsonl"
        baseline = (self.baseline / name).read_text(encoding="utf-8").splitlines()
        (self.candidate / name).write_text("\n".join(baseline[:12]) + "\n", encoding="utf-8")
        self.write_group(self.candidate, "gpt-6-luna", "resumed", idle_ms=124_999)
        resumed = self.candidate / "resumed-claude-haiku-5.5-01.jsonl"
        resumed.write_text(
            resumed.read_text(encoding="utf-8").replace('"outcome": "complete"', '"outcome": "unknown"', 1),
            encoding="utf-8",
        )
        status, report = self.run_gate()
        self.assertEqual(status, 1)
        errors = {
            (row["cohort"], row["model"]): row["error"]
            for row in report["results"] if not row["passed"]
        }
        self.assertIn("repeats baseline", errors["fresh-draft", "gpt-6-luna"])
        self.assertIn("after 125 s idle", errors["resumed", "gpt-6-luna"])
        self.assertIn("Unknown timing outcome", errors["resumed", "claude-haiku-5.5"])


if __name__ == "__main__":
    unittest.main()
