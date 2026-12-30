"""Operator driver boundary tests. No VM, network, sleep, or image execution."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("runtime", Path(__file__).with_name("member-worker-runtime.py"))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimeDriverTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.stage = Path(self.temporary.name).resolve() / "native"
        self.stage.mkdir(mode=0o700)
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
        self.network = patch.object(runtime.qualification.http.client, "HTTPConnection")
        self.health_connection = self.network.start().return_value
        self.health_connection.getresponse.return_value.status = 200
        self.addCleanup(self.network.stop)
        principal = patch.object(runtime.qualification.pwd, "getpwuid",
                                 return_value=Mock(pw_name="groguQualification"))
        principal.start()
        self.addCleanup(principal.stop)
        groups = patch.object(runtime.qualification.grp, "getgrnam",
                             side_effect=lambda name: Mock(gr_gid={"wheel": 0, "admin": 80}[name]))
        groups.start()
        self.addCleanup(groups.stop)
        memberships = patch.object(runtime.qualification.os, "getgroups", return_value=[61])
        memberships.start()
        self.addCleanup(memberships.stop)
        directory_memberships = patch.object(runtime.qualification.os, "getgrouplist",
                                           return_value=[61])
        directory_memberships.start()
        self.addCleanup(directory_memberships.stop)
        self.capacity = patch.object(runtime.os, "statvfs",
                                     return_value=Mock(f_bavail=128 * 1024**3, f_frsize=1))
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
        with patch.object(runtime, "OUTER_SECONDS", 0):
            result, _ = self.run_driver()
        self.assertFalse(result["ok"])
        self.assertTrue(result["nativeStillRunning"])
        self.assertFalse(result["runRemoved"])
        self.assertEqual(result["nativePID"], 123)
        self.process.send_signal.assert_called_once_with(signal.SIGTERM)
        self.assertEqual([call.kwargs["timeout"] for call in self.process.communicate.call_args_list], [0, 15])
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

    def test_unhealthy_live_service_refuses_without_launch(self):
        self.health_connection.getresponse.return_value.status = 503
        with patch.object(runtime.subprocess, "Popen") as launch:
            with self.assertRaisesRegex(ValueError, "Live /healthz returned HTTP 503"):
                runtime.run(self.stage, self.pin)
        launch.assert_not_called()
        self.assertFalse((self.stage / "run").exists())

    def test_service_and_deployment_accounts_cannot_launch_qualification(self):
        for name in ("groguProtected", "groguMemberWorker", "deployment-operator"):
            with (self.subTest(name=name),
                  patch.object(runtime.qualification.pwd, "getpwuid", return_value=Mock(pw_name=name)),
                  patch.object(runtime.subprocess, "Popen") as launch):
                with self.assertRaisesRegex(ValueError, "dedicated groguQualification account"):
                    runtime.run(self.stage, self.pin)
                launch.assert_not_called()
        self.health_connection.request.assert_not_called()

    def test_elevated_qualification_account_refuses_without_launch(self):
        with (patch.object(runtime.qualification.os, "getgroups", return_value=[61, 80]),
              patch.object(runtime.subprocess, "Popen") as launch):
            with self.assertRaisesRegex(ValueError, "must not have admin or wheel"):
                runtime.run(self.stage, self.pin)
        launch.assert_not_called()
        self.health_connection.request.assert_not_called()

    def test_native_build_inherits_scratch_custody_and_refuses_without_it(self):
        lease = self.stage.parent
        lock = lease / ".grogu-scratch-lease"
        lock.touch(mode=0o600)
        with patch.dict(os.environ, {"GROGU_STAGE": str(lease)}):
            with patch.object(runtime.subprocess, "Popen") as launch:
                with self.assertRaisesRegex(ValueError, "did not inherit its active scratch lease"):
                    runtime.run(self.stage, self.pin)
                launch.assert_not_called()
            with lock.open("rb") as descriptor:
                self.process.communicate.side_effect = lambda **_: self.publish()
                result, launch = self.run_driver()
                self.assertTrue(result["ok"])
                self.assertEqual(launch.call_args.kwargs["pass_fds"], (descriptor.fileno(),))

    def test_health_loss_stops_only_owned_candidate_and_refuses_export(self):
        candidate_stopped = threading.Event()

        def signal_candidate(_number):
            candidate_stopped.set()

        def communicate(**_):
            self.health_connection.getresponse.return_value.status = 503
            self.assertTrue(candidate_stopped.wait(2), "Qualification did not signal the child")
            return self.publish()

        self.process.send_signal.side_effect = signal_candidate
        self.process.communicate.side_effect = communicate
        with (patch.object(runtime.qualification, "INTERVAL_SECONDS", 0.01),
              patch.object(runtime.os, "kill", side_effect=AssertionError("signaled an unowned PID"))):
            result, launch = self.run_driver()
        self.assertFalse(result["ok"])
        self.assertEqual(result["liveHealthFailure"], "Live /healthz returned HTTP 503.")
        self.assertNotIn("artifact", result)
        self.process.send_signal.assert_called_once_with(signal.SIGTERM)
        launch.assert_called_once()
        self.assertEqual(launch.call_args.args[0][0], str(self.stage / "member-worker"))
        for request in self.health_connection.request.call_args_list:
            self.assertEqual(request.args, ("GET", "/healthz"))


if __name__ == "__main__":
    unittest.main()
