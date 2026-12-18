import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


COLLECTOR = Path(__file__).with_name("send-gate-outbound.py")


class OutboundGateTest(unittest.TestCase):
    def run_gate(self, packets, marks=None, receipt=True):
        started = 1_800_000_000_000
        timing = {
            "requestId": "fixture",
            "admissionMs": 40,
            "completionMs": 2200,
            "providerRequestStartMs": 1412,
            "marks": {"nativeHotClaimed": 1441} if marks is None else marks,
            "outcome": "complete",
        }
        row = {
            "requestId": "fixture", "sendEpochMs": started, "firstTokenMs": 2100,
            "model": "fixture-luna", "group": "reopened", "warmup": False, "terminal": "done",
        }
        with tempfile.TemporaryDirectory() as directory:
            rows, capture, host = (Path(directory) / name for name in ("rows", "capture", "host"))
            rows.write_text(json.dumps(row) + "\n")
            capture.write_text("".join(
                f"{(started + offset) / 1000:.6f} IP 192.0.2.1.{port} > {dest}.443: "
                f"Flags [P.], length {length}\n"
                for offset, port, dest, length in packets
            ))
            prefix = f"{started + 2245} " if receipt else ""
            host.write_text(f"{prefix}[protected-turn-timing] {json.dumps(timing)}\n")
            run = subprocess.run(
                [sys.executable, "-B", str(COLLECTOR), str(rows), str(capture), str(host),
                 "--lane-ip", "192.0.2.1", "--provider-ip", "198.51.100.10"],
                check=False, capture_output=True, text=True,
            )
        return run.returncode, json.loads(run.stdout)["rows"][0], run.stderr

    def test_ignores_preclaim_provider_traffic_and_other_https_peers(self):
        status, result, _ = self.run_gate([
            (536, 50100, "198.51.100.10", 1200),
            (1470, 50101, "198.51.100.11", 1200),
            (1499, 50100, "198.51.100.10", 142),
            (1500, 50100, "198.51.100.10", 1400),
        ])
        self.assertEqual(status, 0)
        self.assertEqual(result["outboundMs"], 1499)
        self.assertEqual(result["burstBytes"], 1542)

    def test_accepts_cold_open_receipt_as_causal_evidence(self):
        status, result, _ = self.run_gate([
            (1499, 50100, "198.51.100.10", 100),
            (1500, 50100, "198.51.100.10", 1300),
        ], marks={"nativeSdkOpenReceipt": 1439})
        self.assertEqual(status, 0)
        self.assertEqual(result["outboundMs"], 1499)
        self.assertFalse(result["hotClaimed"])

    def test_refuses_missing_or_ambiguous_evidence(self):
        valid = (1500, 50100, "198.51.100.10", 1400)
        cases = [
            ([valid], {}, True, "missing-causal-receipt"),
            ([valid], None, False, "missing-causal-receipt"),
            ([(536, 50100, "198.51.100.10", 1400),
              (2101, 50100, "198.51.100.10", 1400)], None, True, "missing-provider-burst"),
            ([(1459, 50100, "198.51.100.10", 100),
              (1461, 50100, "198.51.100.10", 1300)], {"nativeSdkOpenReceipt": 1439}, True,
             "provider-burst-crosses-causal-floor"),
            ([valid, (1501, 50101, "198.51.100.10", 1400)], None, True, "ambiguous-provider-flows"),
        ]
        for packets, marks, receipt, failure in cases:
            with self.subTest(failure=failure, timestamped=receipt):
                status, result, stderr = self.run_gate(packets, marks, receipt)
                self.assertEqual(status, 1)
                self.assertIsNone(result["outboundMs"])
                self.assertEqual(result["attributionFailure"], failure)
                self.assertIn("gate rejected", stderr)


if __name__ == "__main__":
    unittest.main()
