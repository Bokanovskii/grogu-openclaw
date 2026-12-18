import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


COLLECTOR = Path(__file__).with_name("send-gate-sdk-send.py")


class SdkSendGateTest(unittest.TestCase):
    def run_gate(self, marks=None, sdk=None, receipt_id="fixture", observed=2250):
        started = 1_800_000_000_000
        timing = {
            "requestId": receipt_id, "admissionMs": 40, "completionMs": 2200,
            "providerRequestStartMs": 1412, "outcome": "complete",
            "marks": {"nativeHotClaimed": 1441} if marks is None else marks,
            "nativeSdkModel": {"provider": "github-copilot", "model": "gpt-6-luna"},
            "nativeSdk": {"sendMs": 20, "sdkSendMs": 24, "sdkSendStartMs": 120}
            if sdk is None else sdk,
        }
        row = {
            "requestId": "fixture", "sendEpochMs": started, "firstTokenMs": 2100,
            "model": "gpt-6-luna", "group": "reopened", "warmup": False, "terminal": "done",
        }
        with tempfile.TemporaryDirectory() as directory:
            rows, host = (Path(directory) / name for name in ("rows", "host"))
            rows.write_text(json.dumps(row) + "\n")
            host.write_text(f"{started + observed} [protected-turn-timing] {json.dumps(timing)}\n")
            run = subprocess.run(
                [sys.executable, "-B", str(COLLECTOR), str(rows), str(host)],
                check=False, capture_output=True, text=True,
            )
        return run.returncode, json.loads(run.stdout)["rows"][0], run.stderr

    def test_scores_the_post_claim_continuation_even_without_http_span(self):
        for observed in (2250, 2450):
            with self.subTest(observed=observed):
                code, result, _ = self.run_gate(observed=observed)
                self.assertEqual(code, 0)
                self.assertEqual(result["sdkSendStartProxyMs"], 1552)
                self.assertIsNone(result["sdkSendStartToHttpDispatchMs"])

    def test_reports_http_only_after_the_rpc_boundary(self):
        phase = "session.timing.model_http_to_response_headers"
        code, result, _ = self.run_gate(sdk={
            "sendMs": 20, "sdkSendStartMs": 120,
            "spans": [{"phase": phase, "startMs": 119}, {"phase": phase, "startMs": 133}],
        })
        self.assertEqual(code, 0)
        self.assertEqual(result["sdkSendStartProxyMs"], 1552)
        self.assertEqual(result["sdkSendStartToHttpDispatchMs"], 13)

    def test_rejects_missing_or_inconsistent_request_evidence(self):
        cases = [
            ({"receipt_id": "other"}, "missing-request-receipt"),
            ({"sdk": {"sendMs": 20, "sdkSendMs": 24}}, "missing-sdk-send-boundary"),
            ({"marks": {"nativeSdkOpenReceipt": 1439}}, "missing-sdk-send-boundary"),
            ({"marks": {"nativeHotClaimed": 1500}}, "inconsistent-sdk-send-order"),
            ({"sdk": {"sendMs": 20, "sdkSendStartMs": 19}}, "inconsistent-sdk-send-order"),
            ({"sdk": {"sendMs": 20, "sdkSendStartMs": 800}}, "sdk-send-outside-turn"),
        ]
        for kwargs, failure in cases:
            with self.subTest(failure=failure, **kwargs):
                code, result, stderr = self.run_gate(**kwargs)
                self.assertEqual(code, 1)
                self.assertIsNone(result["sdkSendStartProxyMs"])
                self.assertEqual(result["attributionFailure"], failure)
                self.assertIn("gate rejected", stderr)


if __name__ == "__main__":
    unittest.main()
