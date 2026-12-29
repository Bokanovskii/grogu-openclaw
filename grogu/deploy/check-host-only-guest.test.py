import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().with_name("check-host-only-guest.py")
RUNTIME = "grogu/member-runtime/"
DOCKERIGNORE = RUNTIME + ".dockerignore"
INSTALLER = "grogu/deploy/member-worker-install.py"


class CheckHostOnlyGuestTest(unittest.TestCase):
    def setUp(self):
        repository = tempfile.TemporaryDirectory()
        self.addCleanup(repository.cleanup)
        self.root = Path(repository.name)
        self.env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        self.git("init", "--quiet")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.test")
        rules = (SCRIPT.parents[2] / DOCKERIGNORE).read_text()
        self.base = self.commit({DOCKERIGNORE: rules, RUNTIME + "copilot-turn.mjs": "previous"})

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, env=self.env, text=True)

    def commit(self, files):
        for name, content in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            if content is None:
                path.unlink()
            else:
                path.write_text(content)
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", "fixture")
        return self.git("rev-parse", "HEAD").strip()

    def check(self, candidate):
        return subprocess.run(
            [sys.executable, "-B", str(SCRIPT), self.base, candidate],
            cwd=self.root, env=self.env, capture_output=True, text=True, check=False,
        )

    def test_guest_docs_and_unshipped_tests_do_not_block(self):
        candidate = self.commit({
            RUNTIME + "README.md": "Documentation",
            RUNTIME + "copilot-native-auth.test.mjs": "Test",
        })
        result = self.check(candidate)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_removal_and_addition_of_shipped_files_block(self):
        removed = RUNTIME + "copilot-turn.mjs"
        added = RUNTIME + "travel/new-input.mjs"
        result = self.check(self.commit({removed: None, added: "new"}))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(removed, result.stderr)
        self.assertIn(added, result.stderr)

    def test_build_controls_media_and_relay_block(self):
        for path in (RUNTIME + "Dockerfile", DOCKERIGNORE, "grogu/deploy/member-worker-media.py",
                     "grogu/deploy/member_worker_relay_engine.py"):
            with self.subTest(path=path):
                self.git("checkout", "--quiet", "--detach", self.base)
                result = self.check(self.commit({path: "changed"}))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(path, result.stderr)
        with self.subTest(path="noncanonical dockerignore"):
            self.base = self.commit({DOCKERIGNORE: "*\n!./copilot-turn.mjs\n"})
            result = self.check(self.commit({RUNTIME + "copilot-turn.mjs": "changed"}))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Unknown guest .dockerignore syntax", result.stderr)

    def test_installer_code_can_change_without_executing_either_revision(self):
        source = SCRIPT.with_name("member-worker-install.py").read_text()
        self.base = self.commit({INSTALLER: source + '\nraise RuntimeError("previous ran")\n'})
        candidate = self.commit({INSTALLER: source + '\nraise RuntimeError("candidate ran")\n'})
        result = self.check(candidate)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_installer_contract_change_or_unreadable_pins_block(self):
        source = SCRIPT.with_name("member-worker-install.py").read_text()
        self.base = self.commit({INSTALLER: source})
        pin = r'(PRODUCTION_PINS = \{\n    "control.iso": ")[a-f0-9]{64}'
        for name, changed in (
            ("pin", re.sub(pin, lambda match: match[1] + "0" * 64, source)),
            ("disk size", source.replace("DISK_BYTES = 64 *", "DISK_BYTES = 65 *")),
            ("computed pins", re.sub(r"(PRODUCTION_PINS = )(\{.*?\n\})", r"\1dict(\2)",
                                     source, count=1, flags=re.DOTALL)),
            ("syntax error", source + "\nPRODUCTION_PINS = {\n"),
            ("reassigned pins", source + "\nPRODUCTION_PINS |= {}\n"),
            ("in-place edit", source + f'\nPRODUCTION_PINS["worker"] = {"0" * 64!r}\n'),
        ):
            with self.subTest(name=name):
                self.git("checkout", "--quiet", "--detach", self.base)
                self.assertNotEqual(source, changed)
                result = self.check(self.commit({INSTALLER: changed}))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(INSTALLER, result.stderr)


if __name__ == "__main__":
    unittest.main()
