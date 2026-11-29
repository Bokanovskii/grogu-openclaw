import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("personal-mcp-host-preflight.py").resolve()
SYNTHETIC_CONTENT = "synthetic-material-not-for-output"


class HostPreflightTest(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(dir=SCRIPT.parent)
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.root.chmod(0o755)
        self.service_uid = os.getuid() or 501
        self.runtime_uid = self.service_uid + 1
        service = self.root / "service"
        service.mkdir(mode=0o700)
        runtime = self.root / "runtime"
        runtime.mkdir(mode=0o700)
        state = service / "state"
        state.mkdir(mode=0o700)
        self.args = {
            "host": "127.0.0.1",
            "port": "43210",
            "service-uid": str(self.service_uid),
            "runtime-uid": str(self.runtime_uid),
            "provider-state": str(state),
        }
        # Model a shared root-owned path prefix. Mode, links, type and traversal
        # still come from the real fixture filesystem.
        self.owners = {p.stat().st_ino: 0 for p in (self.root, *self.root.parents)}
        self.owners[service.stat().st_ino] = self.service_uid
        self.owners[runtime.stat().st_ino] = self.runtime_uid
        for role, mode in (
            ("launch-agent", 0o644),
            ("service-executable", 0o755),
            ("provider-executable", 0o700),
            ("service-ca", 0o644),
            ("service-cert", 0o644),
            ("service-key", 0o600),
            ("runtime-ca", 0o644),
            ("runtime-cert", 0o644),
            ("runtime-key", 0o600),
        ):
            path = (runtime if role.startswith("runtime-") else service) / role
            path.write_text(SYNTHETIC_CONTENT)
            path.chmod(mode)
            self.args[role] = str(path)
            self.owners[path.stat().st_ino] = (
                self.runtime_uid if role.startswith("runtime-") else self.service_uid
            )
        self.owners[state.stat().st_ino] = self.service_uid

    def argv(self, **overrides):
        return [str(SCRIPT), *(
            item for name, value in (self.args | overrides).items() for item in (f"--{name}", value)
        )]

    def run_preflight(self, **overrides):
        real_stat, real_fstat = os.stat, os.fstat

        def inject_fixture_owner(info):
            owner = self.owners.get(info.st_ino)
            if owner is None:
                return info
            values = list(info)
            values[stat.ST_UID] = owner
            return os.stat_result(values)

        stdout, stderr = io.StringIO(), io.StringIO()
        with (
            patch.object(sys, "argv", self.argv(**overrides)),
            patch.object(os, "stat", lambda *a, **kw: inject_fixture_owner(real_stat(*a, **kw))),
            patch.object(os, "fstat", lambda fd: inject_fixture_owner(real_fstat(fd))),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
            self.assertRaises(SystemExit) as result,
        ):
            runpy.run_path(str(SCRIPT), run_name="__main__")
        for text in (stdout.getvalue(), stderr.getvalue()):
            self.assertNotIn(str(self.root), text)
            self.assertNotIn(SYNTHETIC_CONTENT, text)
        return result.exception.code, stdout.getvalue(), stderr.getvalue()

    def test_metadata_pass_never_reports_feature_ready(self):
        code, stdout, stderr = self.run_preflight()
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(json.loads(stdout), {"stage": "host-metadata-only", "featureReady": False})

    def test_rejects_host_alias_ephemeral_port_and_shared_uid(self):
        for override in (
            {"host": "localhost"}, {"host": "::1"}, {"port": "0"}, {"port": "65536"},
            {"port": "+443"}, {"runtime-uid": str(self.service_uid)},
        ):
            with self.subTest(override=override):
                code, stdout, _ = self.run_preflight(**override)
                self.assertEqual((code, stdout), (69, ""))

    def test_rejects_exposed_key_or_parent(self):
        key = Path(self.args["runtime-key"])
        key.chmod(0o640)
        self.assertIn("mode 0600", self.run_preflight()[2])
        key.chmod(0o600)
        self.owners[key.stat().st_ino] = self.service_uid
        self.assertIn("must belong to its role", self.run_preflight()[2])
        self.owners[key.stat().st_ino] = self.runtime_uid
        key.parent.chmod(0o750)
        self.assertIn("mode 0700", self.run_preflight()[2])

    def test_rejects_key_alias_and_symlinked_ancestor(self):
        key = Path(self.args["runtime-key"])
        self.assertIn("must not share a file", self.run_preflight(**{"runtime-cert": str(key)})[2])
        link = self.root / "linked-directory"
        link.symlink_to(key.parent, target_is_directory=True)
        self.assertIn("without following links", self.run_preflight(**{"runtime-key": str(link / key.name)})[2])
        os.link(key, key.with_suffix(".extra"))
        self.assertIn("one link", self.run_preflight()[2])

    def test_rejects_unsafe_launch_artifacts(self):
        executable = Path(self.args["service-executable"])
        executable.chmod(0o644)
        self.assertIn("service-executable: unexpected owner or file permissions", self.run_preflight()[2])
        executable.chmod(0o755)
        self.root.chmod(0o770)
        self.assertIn("an ancestor has an unexpected owner", self.run_preflight()[2])

    def test_refuses_root_owned_artifacts_without_role_access_bits(self):
        executable = Path(self.args["service-executable"])
        self.owners[executable.stat().st_ino] = 0
        executable.chmod(0o700)
        self.assertIn("service-executable: unexpected owner or file permissions", self.run_preflight()[2])
        executable.chmod(0o750)
        self.assertEqual(self.run_preflight()[0], 0)
        self.root.chmod(0o700)
        self.assertIn("no traversal mode bits for the role", self.run_preflight()[2])

    def test_bad_arguments_do_not_echo_operator_input(self):
        result = subprocess.run(
            [sys.executable, "-B", "-I", "-S", str(SCRIPT), SYNTHETIC_CONTENT],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual((result.returncode, result.stdout), (64, ""))
        self.assertEqual(result.stderr, "Invalid preflight arguments. See --help.\n")


if __name__ == "__main__":
    unittest.main()
