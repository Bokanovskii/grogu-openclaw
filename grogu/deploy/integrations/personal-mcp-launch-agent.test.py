import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("personal-mcp-launch-agent.py")
SYNTHETIC_UID = 12345
ADMISSION = "/synthetic/local/admission"


class LaunchAgentTest(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.config = Path(fixture.name).resolve() / "operator & fixture.json"
        self.write_config()

    def write_config(self, **overrides):
        self.config.write_text(json.dumps({
            "serviceUid": SYNTHETIC_UID,
            "admissionDir": ADMISSION,
            "binding": {"runId": "synthetic-run-not-for-launchd"},
        } | overrides), encoding="utf-8")

    def render(self, **overrides):
        options = {
            "domain": f"user/{SYNTHETIC_UID}",
            "node": "/synthetic/Node Runtime/bin/node",
            "source": "/synthetic/Review & Source",
            "config": str(self.config),
            "admission-dir": ADMISSION,
        } | overrides
        return subprocess.run(
            [sys.executable, "-B", "-I", "-S", str(SCRIPT), *(
                item for key, value in options.items() for item in (f"--{key}", value)
            )],
            capture_output=True,
            check=False,
        )

    def test_literal_argv_and_no_launch_triggers(self):
        before = self.config.read_bytes()
        result = self.render()
        self.assertEqual((result.returncode, result.stderr), (0, b""))
        self.assertEqual(plistlib.loads(result.stdout), {
            "Label": "ai.openclaw.personal-mcp-pilot",
            "ProgramArguments": [
                "/synthetic/Node Runtime/bin/node",
                "--import",
                "/synthetic/Review & Source/scripts/tsx.mjs",
                "/synthetic/Review & Source/grogu/protected/personal-mcp-service-main.ts",
                "--config",
                str(self.config),
            ],
            "RunAtLoad": False,
            "KeepAlive": False,
        })
        self.assertEqual(self.render().stdout, result.stdout)
        self.assertEqual(self.config.read_bytes(), before)

    def test_refuses_unsafe_targets_and_paths_without_emitting_artifact(self):
        for overrides in (
            {"domain": "system"}, {"domain": f"gui/{SYNTHETIC_UID}"},
            {"domain": "user/0"}, {"domain": "user/4294967296"},
            {"node": "node"}, {"source": "/synthetic/../source"},
            {"config": f"{self.config}\n"}, {"admission-dir": ADMISSION + "/"},
        ):
            with self.subTest(overrides=overrides):
                result = self.render(**overrides)
                self.assertEqual((result.returncode, result.stdout), (64, b""))

    def test_refuses_unmatched_or_unreadable_operator_file(self):
        for overrides in (
            {"serviceUid": SYNTHETIC_UID + 1}, {"admissionDir": ADMISSION + "-other"},
        ):
            with self.subTest(overrides=overrides):
                self.write_config(**overrides)
                result = self.render()
                self.assertEqual((result.returncode, result.stdout), (78, b""))
        self.write_config()
        link = self.config.with_name("operator-link")
        link.symlink_to(self.config)
        self.config.with_name("malformed.json").write_text("{", encoding="utf-8")
        for path in (link, self.config.with_name("malformed.json")):
            with self.subTest(path=path):
                result = self.render(config=str(path))
                self.assertEqual((result.returncode, result.stdout), (78, b""))
                self.assertNotIn(str(path).encode(), result.stderr)


if __name__ == "__main__":
    unittest.main()
