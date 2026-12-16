"""Operator driver boundary tests. No VM, network, sleep, or image execution."""

import hashlib
import importlib.util
import json
from pathlib import Path
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("runtime", Path(__file__).with_name("member-worker-runtime.py"))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimeDriverTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.stage = Path(self.temporary.name).resolve()
        self.stage.chmod(0o700)
        for name in runtime.INPUTS:
            path = self.stage / name
            path.write_bytes(b"synthetic prepared input")
            path.chmod(0o700 if name == "member-worker" else 0o600)
        self.pin = hashlib.sha256((self.stage / "member-worker").read_bytes()).hexdigest()
        (self.stage / "control.sha256").write_text(
            hashlib.sha256((self.stage / "control.iso").read_bytes()).hexdigest())
        (self.stage / "control-manifest.sha256").write_text("a" * 64)
        self.process = Mock(pid=123, returncode=0)
        self.process.poll.side_effect = lambda: self.process.returncode
        self.platform = patch.object(runtime.sys, "platform", "darwin")
        self.platform.start()
        self.addCleanup(self.platform.stop)
        patcher = patch.object(runtime.media, "PROTECTED_HOST_MARKERS", (self.stage / "not-installed",))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.capacity = patch.object(runtime.os, "statvfs",
                                     return_value=Mock(f_bavail=16 * 1024**3, f_frsize=1))
        self.capacity.start()
        self.addCleanup(self.capacity.stop)

    def publish(self, report=None, artifact=b"synthetic OCI export"):
        if report is None:
            report = {"operation": "runtime", "ok": True, "evidence": {
                "artifactSHA256": hashlib.sha256(artifact).hexdigest()}}
        for name, content in (("control-report.json", json.dumps(report).encode()),
                              ("runtime.oci.tar", artifact)):
            path = self.stage / name
            path.write_bytes(content)
            path.chmod(0o600)
        return b"native completed\n", b""

    def run_driver(self):
        with patch.object(runtime.subprocess, "Popen", return_value=self.process) as launch:
            result = runtime.run(self.stage, self.pin)
        return result, launch

    def test_success_reads_real_export_and_retains_private_bounded_receipt(self):
        self.process.communicate.side_effect = lambda **_: self.publish()
        result, launch = self.run_driver()
        self.assertTrue(result["ok"])
        self.assertEqual(result["artifact"]["sha256"], hashlib.sha256(b"synthetic OCI export").hexdigest())
        self.assertEqual(launch.call_args.args[0],
                         [str(self.stage / "member-worker"), str(self.stage), "1200", "--control", "runtime"])
        self.process.communicate.assert_called_once_with(timeout=1220)
        receipt = self.stage / "runtime-build-report.json"
        self.assertEqual(receipt.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(receipt.read_bytes()), result)

    def test_wrong_native_or_existing_run_refuses_before_launch_and_preserves_inputs(self):
        with patch.object(runtime.subprocess, "Popen") as launch:
            with self.assertRaisesRegex(ValueError, "admitted hash"):
                runtime.run(self.stage, "b" * 64)
            (self.stage / "run").mkdir()
            with self.assertRaisesRegex(ValueError, "prior outputs or a run"):
                runtime.run(self.stage, self.pin)
        launch.assert_not_called()
        self.assertTrue((self.stage / "run").exists())
        self.assertFalse((self.stage / "runtime-build-report.json").exists())

    def test_installed_service_refuses_before_launch_even_when_stopped(self):
        with tempfile.TemporaryDirectory() as installed:
            marker = Path(installed) / "ai.grogu.member-worker.plist"
            marker.touch()
            with (
                patch.object(runtime.media, "PROTECTED_HOST_MARKERS", (marker,)),
                patch.object(runtime.subprocess, "Popen",
                             side_effect=AssertionError("Started a VM on an installed service host")) as launch,
            ):
                with self.assertRaisesRegex(ValueError, "separate Mac"):
                    runtime.run(self.stage, self.pin)
            launch.assert_not_called()
        self.assertEqual({entry.name for entry in self.stage.iterdir()}, runtime.INPUTS)

    def test_guest_failure_retains_report_and_native_diagnostics(self):
        self.process.returncode = 65
        self.process.communicate.side_effect = lambda **_: (
            self.publish({"operation": "runtime", "ok": False, "evidence": {}, "error": "build refused"})[0],
            b"native refused\n")
        result, _ = self.run_driver()
        self.assertFalse(result["ok"])
        self.assertEqual(result["nativeExit"], 65)
        self.assertEqual(result["guestReport"]["error"], "build refused")
        self.assertEqual(result["stderr"], "native refused\n")

    def test_bad_report_digest_or_diagnostics_cannot_claim_success(self):
        cases = ("shape", "report-bound", "digest", "export-custody", "diagnostics")
        for case in cases:
            with self.subTest(case=case):
                for name in ("control-report.json", "runtime.oci.tar", "runtime-build-report.json"):
                    (self.stage / name).unlink(missing_ok=True)
                def communicate(**_):
                    self.publish()
                    if case == "shape":
                        (self.stage / "control-report.json").write_text(
                            '{"ok":"true","operation":"runtime","evidence":{}}')
                    if case == "report-bound":
                        (self.stage / "control-report.json").write_bytes(b"x" * 65537)
                    if case == "digest":
                        (self.stage / "runtime.oci.tar").write_bytes(b"wrong export")
                    if case == "export-custody":
                        (self.stage / "runtime.oci.tar").chmod(0o644)
                    return (b"x" * 2049 if case == "diagnostics" else b""), b""
                self.process.communicate.side_effect = communicate
                result, _ = self.run_driver()
                self.assertFalse(result["ok"])
                self.assertIn("error", result)
                self.assertLessEqual(len(result["stdout"].encode()), 2048)

    def test_unconfirmed_stop_keeps_run_and_records_owned_pid_without_kill(self):
        def communicate(**_):
            (self.stage / "run").mkdir(exist_ok=True)
            raise subprocess.TimeoutExpired("native", 1220, output=b"partial", stderr=b"held")
        self.process.returncode = None
        self.process.communicate.side_effect = communicate
        result, _ = self.run_driver()
        self.assertFalse(result["ok"])
        self.assertTrue(result["nativeStillRunning"])
        self.assertFalse(result["runRemoved"])
        self.assertEqual(result["nativePID"], 123)
        self.process.send_signal.assert_called_once_with(signal.SIGTERM)
        self.assertEqual([call.kwargs["timeout"] for call in self.process.communicate.call_args_list], [1220, 15])
        self.process.kill.assert_not_called()
        self.assertTrue((self.stage / "run").exists())

    def test_operator_interrupt_forwards_only_to_owned_native_and_cannot_succeed(self):
        handlers = {}
        def install(number, handler):
            previous = handlers.get(number, signal.SIG_DFL)
            handlers[number] = handler
            return previous
        def communicate(**_):
            handlers[signal.SIGINT](signal.SIGINT, None)
            return self.publish()
        self.process.communicate.side_effect = communicate
        with patch.object(runtime.signal, "signal", side_effect=install):
            result, _ = self.run_driver()
        self.assertFalse(result["ok"])
        self.assertEqual(result["interruptedSignals"], [signal.SIGINT])
        self.process.send_signal.assert_called_once_with(signal.SIGINT)
        self.assertEqual(handlers[signal.SIGINT], signal.SIG_DFL)


if __name__ == "__main__":
    unittest.main()
