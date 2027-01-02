import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path


COLLECTOR = Path(__file__).with_name("send-gate-sdk-send.py")
BOOT = "11111111-1111-4111-8111-111111111111"
NEXT_BOOT = "11111111-1111-4111-8111-111111111112"
EXCHANGE = "22222222-2222-4222-8222-222222222222"
REQUESTS = {
    "baseline": "33333333-3333-4333-8333-333333333333",
    "candidate": "44444444-4444-4444-8444-444444444444",
}
# Scrubbed cycle 1 captures from 91e389c8. Timing offsets, not wall-clock timestamps.
CAPTURE = {
    ("gpt-6-luna", "fresh"): (2094, 1867, 2062, 18355, 18479, 20371),
    ("gpt-6-luna", "reopened"): (1492, 1368, 1452, 0, 8, 1402),
    ("claude-haiku-5.5", "fresh"): (1799, 1570, 1758, 18378, 18482, 20080),
    ("claude-haiku-5.5", "reopened"): (1535, 1405, 1501, 0, 12, 1450),
}


def arm(root, label, rpc=1552, transit=20, dispatch=None, sdk_version="2.0.4",
        boot=None, guest_boot=None, repeat_receipt=False, missing_cycle=False,
        media_seal="a" * 64, expected_seal=None, client_delay=0, invalid=None):
    boot = boot or (BOOT if label == "baseline" else NEXT_BOOT)
    row_path = root / f"{label}.jsonl"
    db_path = root / f"{label}.sqlite"
    sdk_package = root / f"{label}-sdk.json"
    worker_log = root / f"{label}-worker.jsonl"
    lane_evidence = root / f"{label}-lane.jsonl"
    host_timing = root / f"{label}-host.log"
    timings = []
    sdk_package.write_text(json.dumps({"name": "@microsoft/copilot-sdk", "version": sdk_version}))
    lane_evidence.write_text(json.dumps({
        "kind": "warm-lane", "mediaSeal": media_seal, "diskRemoved": True,
        "stopped": [{"name": name, "code": 0} for name in ("host", "worker", "maintain", "maintain")],
    }) + "\n")
    selections = {model: {"model": model, "thinking": "medium", "contextSize": size}
                  for model, size in (("gpt-6-luna", 272000), ("claude-haiku-5.5", 100000))}
    rows = [{"start": True, "target": "lane", "selections": selections}]
    receipts = []
    with closing(sqlite3.connect(db_path)) as db, db:
        db.executescript("""
            CREATE TABLE traces(trace_id, request_id, outcome, started_at_ms, ended_at_ms);
            CREATE TABLE spans(trace_id, kind, provider, model, outcome, started_at_ms, ended_at_ms);
        """)
        cells = ((model, group, cycle) for model in selections
                 for group in ("reopened", "fresh", "fresh-after-reopen") for cycle in range(21))
        for index, (model, group, cycle) in enumerate(cells):
            request_id = REQUESTS[label][:-3] + f"{index:03x}"
            exchange = EXCHANGE[:-3] + f"{index:03x}"
            selected = model == "gpt-6-luna" and group == "reopened"
            changed = selected and cycle > 0
            if selected and missing_cycle and cycle == 20:
                continue
            row = {
                "requestId": request_id, "sendEpochMs": 1_800_000_000_000 + index, "firstTokenMs": 2100,
                "model": model, "group": group, "cycle": cycle, "warmup": cycle == 0, "terminal": "done",
                "warmHttp": 204, "sendHttp": 200,
            }
            rows.append(row)
            db.execute("INSERT INTO traces VALUES (?, ?, 'complete', 0, 2200)", (index, request_id))
            http_delay = dispatch if changed else None
            if expected_seal is not None:
                token, ttft, host, send, sdk_send, delta = CAPTURE[
                    model, "reopened" if group == "reopened" else "fresh"]
                row["firstTokenMs"] = token + (client_delay if changed else 0)
                row["toolOrFallback"] = False
                timing = {
                    "requestId": request_id,
                    "outcome": "complete",
                    "nativeSdkModel": {"provider": "github-copilot", "model": model},
                    "modelRequests": 1,
                    "modelFirstOutputMs": ttft,
                    "firstProviderOutputMs": host,
                    "nativeSdk": {
                        "status": "boundaries" if group == "reopened" else "recorded",
                        "sendMs": send,
                        "sdkSendStartMs": sdk_send,
                        "firstPublicDeltaMs": delta,
                    },
                }
                if changed and invalid:
                    invalid(row, timing)
                timings.append(timing)
            db.executemany(
                "INSERT INTO spans VALUES (?, ?, 'github-copilot', ?, 'complete', 0, ?)",
                [(index, kind, model, duration) for kind, duration in (
                    ("send_to_sdk_rpc", None if expected_seal else rpc if changed else 1552),
                    ("sdk_rpc_to_provider_dispatch", http_delay),
                ) if duration is not None],
            )
            receipts.append(f"GROGU_SEND_TRANSIT_HOST:{boot}:{exchange}:{request_id}:10000000:4000000")
            observed = transit if changed else 20
            if observed is not None:
                observed_boot = guest_boot if changed and guest_boot is not None else boot
                receipts.append(
                    f"Guest diagnostic: GROGU_SEND_TRANSIT_GUEST:{observed_boot}:{exchange}:{(observed + 8) * 1000000}"
                )
                if changed and repeat_receipt:
                    receipts.append(receipts[-1])
    rows.append({"done": True})
    row_path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    worker_log.write_text("".join(json.dumps({"eventMessage": receipt}) + "\n" for receipt in receipts))
    host_timing.write_text("".join(
        f"1800000000000 [protected-turn-timing] {json.dumps(timing)}\n" for timing in timings
    ))
    paired = (f"--{label}-paired-release", expected_seal, host_timing) if expected_seal else ()
    return (row_path, db_path, f"--{label}-sdk-package", sdk_package,
            f"--{label}-worker-log", worker_log, f"--{label}-lane-evidence", lane_evidence, *paired)


class SdkSendGateTest(unittest.TestCase):
    def run_probe(self, **candidate):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            baseline = {"expected_seal": "a" * 64} if "expected_seal" in candidate else {}
            run = subprocess.run(
                [sys.executable, "-B", str(COLLECTOR),
                 *map(str, arm(root, "baseline", **baseline)),
                 *map(str, arm(root, "candidate", **candidate))],
                check=False, capture_output=True, text=True,
            )
        return run

    def run_gate(self, **candidate):
        run = self.run_probe(**candidate)
        return run.returncode, json.loads(run.stdout)

    def test_paired_score_keeps_proxy_dispatch_and_transit_separate(self):
        code, result = self.run_gate(rpc=1702, transit=165, dispatch=13)
        self.assertEqual(code, 0)
        self.assertEqual(result["failures"], [])
        before, after = (result[label]["rows"][1] for label in ("baseline", "candidate"))
        self.assertEqual(after["sdkSendStartProxyMs"] - before["sdkSendStartProxyMs"], 150)
        self.assertIsNone(before["sdkSendStartToHttpDispatchMs"])
        self.assertEqual(after["sdkSendStartToHttpDispatchMs"], 13)
        self.assertAlmostEqual(before["hostToGuestTransitMs"], 20)
        self.assertAlmostEqual(after["hostToGuestTransitMs"], 165)
        self.assertLess(after["hostToGuestTransitBoundsMs"][0], 163)
        self.assertGreater(after["hostToGuestTransitBoundsMs"][1], 167)

    def test_equal_timings_cannot_pass_with_different_sdk_versions(self):
        code, result = self.run_gate(sdk_version="2.0.5")
        self.assertEqual(code, 1)
        self.assertEqual(result["failures"], ["Baseline and candidate used different Copilot SDK versions."])

    def test_equal_timings_cannot_pass_with_a_reused_worker_boot(self):
        code, result = self.run_gate(boot=BOOT)
        self.assertEqual(code, 1)
        self.assertEqual(result["failures"], ["Baseline and candidate reused a disposable worker boot."])

    def test_equal_timings_cannot_pass_with_different_worker_media(self):
        code, result = self.run_gate(media_seal="b" * 64)
        self.assertEqual(code, 1)
        self.assertEqual(result["failures"], ["Baseline and candidate used different worker media seals."])

    def test_paired_release_requires_each_seal_and_scores_derived_start(self):
        paired = {"media_seal": "b" * 64, "expected_seal": "b" * 64}
        code, result = self.run_gate(**paired, client_delay=150)
        self.assertEqual(code, 0)
        candidate = result["candidate"]
        self.assertEqual(candidate["metric"], "Send to model call start (derived)")
        summary = candidate["summary"]["gpt-6-luna/reopened"]
        self.assertEqual(summary["p95Ms"], 274)
        self.assertEqual(summary["hostDerivedTelemetry"]["p95Ms"], 84)
        code, result = self.run_gate(**paired, client_delay=151)
        self.assertEqual(code, 1)
        self.assertEqual(result["failures"], [
            "gpt-6-luna/reopened: derived model call start p95 increased by more than 150 ms",
        ])

        run = self.run_probe(**(paired | {"expected_seal": "a" * 64}))
        self.assertEqual(run.returncode, 1)
        self.assertIn("different seal from its reviewed media", run.stderr)

    def test_paired_release_rejects_unscorable_sends(self):
        for rule, invalid in (
            ("missing SDK TTFT", lambda row, timing: timing.pop("modelFirstOutputMs")),
            ("missing client output", lambda row, timing: row.pop("firstTokenMs")),
            ("missing host output", lambda row, timing: timing.pop("firstProviderOutputMs")),
            ("multiple requests", lambda row, timing: timing.update(modelRequests=2)),
            ("missing client activity evidence", lambda row, timing: row.pop("toolOrFallback")),
            ("client saw tool or fallback", lambda row, timing: row.update(toolOrFallback=True)),
            ("transport fallback ran", lambda row, timing: timing.update(nativeFirstRequestStartedWsFallback=1)),
            ("negative client score", lambda row, timing: row.update(firstTokenMs=1367)),
            ("crossed guest floor", lambda row, timing: timing["nativeSdk"].update(firstPublicDeltaMs=1370)),
            ("unbound request", lambda row, timing: timing.pop("requestId")),
            ("truncated receipt", lambda row, timing: timing["nativeSdk"].update(status="truncated")),
        ):
            with self.subTest(rule=rule):
                code, result = self.run_gate(media_seal="b" * 64, expected_seal="b" * 64, invalid=invalid)
                self.assertEqual(code, 1)
                self.assertEqual(result["failures"], [
                    "gpt-6-luna/reopened: missing derived model call start boundary",
                ])

    def test_equal_timings_cannot_pass_with_a_missing_cycle(self):
        run = self.run_probe(missing_cycle=True)
        self.assertEqual(run.returncode, 1)
        self.assertIn("Expected one warmup and 20 measured cycles", run.stderr)

    def test_fails_when_either_latency_boundary_is_missing_or_regresses(self):
        cases = [
            ({"rpc": None}, "missing SDK Send boundary"),
            ({"rpc": 2201}, "missing SDK Send boundary"),
            ({"rpc": 1703}, "SDK Send p95 increased by more than 150 ms"),
            ({"transit": None}, "host-to-guest transit is unmeasured"),
            ({"guest_boot": REQUESTS["baseline"]}, "host-to-guest transit is unmeasured"),
            ({"repeat_receipt": True}, "host-to-guest transit is unmeasured"),
            ({"transit": 175}, "host-to-guest transit p95 increased by more than 150 ms"),
            ({"transit": 170}, "host-to-guest transit p95 bound does not rule out a 150 ms increase"),
        ]
        for kwargs, failure in cases:
            with self.subTest(failure=failure, **kwargs):
                code, result = self.run_gate(**kwargs)
                self.assertEqual(code, 1)
                self.assertEqual(result["failures"], [f"gpt-6-luna/reopened: {failure}"])


if __name__ == "__main__":
    unittest.main()
