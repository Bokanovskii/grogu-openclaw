import json
from pathlib import Path
import subprocess
import sys
import unittest


class NativeWarmProofTest(unittest.TestCase):
    def test_requires_the_claim_in_the_matching_turn(self):
        row = {"warmHttp": 204, "sentAtUnixMs": 18_000, "settledAtUnixMs": 21_000}
        matching = {
            "turnOrdinal": 2,
            "finishedAtSec": 21,
            "completionMs": 2900,
            "admissionMs": 100,
            "outcome": "complete",
            "nativeSdk": {"status": "recorded"},
            "marks": {"nativeWorkerReady": 200},
        }
        other = {**matching, "finishedAtSec": 16,
                 "marks": {"nativeHotClaimed": 100}}
        checker = [sys.executable, "-B", "-I", str(Path(__file__).with_name("native_warm_proof.py"))]

        def check(*records):
            return subprocess.run(
                checker,
                input="".join(json.dumps(item) + "\n" for item in (row, *records)),
                text=True,
                capture_output=True,
                check=False,
            )

        missed = check(other, matching)
        self.assertEqual(missed.returncode, 1)
        self.assertIn("actual native promotion disagree", missed.stderr)
        promoted = {**matching, "marks": {"nativeHotClaimed": 100}}
        confirmed = check(other, promoted, promoted)
        self.assertEqual(confirmed.returncode, 0, confirmed.stderr)
        ambiguous = check(promoted, {**promoted, "finishedAtSec": 22})
        self.assertEqual(ambiguous.returncode, 1)
        self.assertIn("not exactly one traced record", ambiguous.stderr)


if __name__ == "__main__":
    unittest.main()
