"""Focused bootstrap tests. No VM, service, network, or real guest state."""

import ast
import base64
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import hashlib
import io
import json
from pathlib import Path
import socket
import struct
import os
import re
import selectors
import shlex
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, mock_open, patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


health = load("member-worker-health")
prepare = load("member-worker-prepare")
media = load("member-worker-media")
service_media = load("compose-member-worker-service")
resources = load("member_worker_resources")
sys.modules["member_worker_resources"] = resources
control = load("member-worker-guest")
retained_proof = load("member-worker-retained-proof")
native_measurement = load("member_worker_native_measurement")


def matching_service_engine_pin():
    revision, pins = media.SERVICE_RELAY_SOURCE
    engine = Path(__file__).with_name("member_worker_relay_engine.py")
    return patch.object(media, "SERVICE_RELAY_SOURCE",
                        (revision, {**pins, engine.name: media.digest(engine)}))


class BootstrapTests(unittest.TestCase):
    def test_service_shutdown_reason_reaches_console_and_exit_receipt(self):
        from member_worker_relay import Service

        for reason in ("signal:SIGTERM", "exception:maintenance:RuntimeError"):
            with (self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory,
                  patch.object(control, "require_root_path"),
                  patch.object(control, "write_console_line") as console,
                  patch.object(socket, "AF_VSOCK", 40, create=True),
                  patch.object(socket, "VMADDR_CID_ANY", -1, create=True),
                  patch.object(socket, "socket")):
                path = Path(directory)
                receipt = control.DeathReceipt(path)
                boot = control.GuestBoot({}, receipt)
                service = Service(None, bootstrap=boot)
                diagnostic = "ready:generation-mismatch:refused"
                boot.record_connection_failure(diagnostic)

                def shutdown():
                    self.assertIsNone(receipt.read()[-1], "Receipt I/O must follow custody cleanup.")
                    console.assert_any_call(f"GROGU_WORKER_SHUTDOWN:reason:{reason}")
                    return True

                with patch.object(boot, "shutdown", side_effect=shutdown):
                    if reason.startswith("signal:"):
                        with patch.object(boot, "maintenance_tick",
                                          side_effect=lambda: service.request_stop("SIGTERM")):
                            service.run()
                    else:
                        with (patch.object(boot, "maintenance_tick",
                                           side_effect=RuntimeError("private detail")),
                              self.assertRaisesRegex(RuntimeError, "private detail")):
                            service.run()
                console.assert_any_call(f"GROGU_WORKER_SHUTDOWN:reason:{reason}")
                with redirect_stdout(io.StringIO()) as output:
                    control.DeathReceipt.terminate(
                        path, {"SERVICE_RESULT": "exit-code", "EXIT_CODE": "exited", "EXIT_STATUS": "1"})
                self.assertEqual(output.getvalue(), f"GROGU_WORKER_EXIT:exit:1:boot:{diagnostic}\n")
                for name in ("last", "last-exit"):
                    self.assertEqual((path / name).read_text(),
                                     f"exit:1:boot:-:{diagnostic}:shutdown:{reason}")
                previous_console = mock_open()
                with patch.object(control, "open", previous_console, create=True):
                    control.DeathReceipt(path).report_previous()
                self.assertEqual("".join(call.args[0] for call in previous_console().write.call_args_list),
                                 f"GROGU_WORKER_DEATH:exit:1:boot:-:{diagnostic}\n"
                                 f"GROGU_WORKER_SHUTDOWN:reason:{reason}\n")

    def test_guest_readiness_refusal_reaches_console_and_both_death_receipts(self):
        from member_worker_relay import Relay, Service
        from member_worker_relay_engine import Engine
        from member_worker_relay_protocol import BOOT_VERSION, Refused, send

        for reason in ("generation-mismatch", "clock-not-acknowledged", "relay-stopping",
                       "engine-unavailable", "engine-workspace-open", "engine-daemon-exited", "clock-readback"):
            with (self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory,
                  patch.object(control, "require_root_path"),
                  patch.object(control.os, "geteuid", return_value=0),
                  patch.object(socket, "VMADDR_CID_HOST", 2, create=True),
                  patch.object(control.time, "time_ns", return_value=0)):
                path = Path(directory)
                receipt = control.DeathReceipt(path)
                boot = control.GuestBoot({}, receipt)
                boot_id = "11111111-1111-4111-8111-111111111111"
                hello = {"version": BOOT_VERSION, "op": "hello", "bootId": boot_id}
                ack = boot.reply(hello)
                request = {**hello, "op": "ready", "guestBootId": ack["guestBootId"], "control": True}
                if reason == "generation-mismatch":
                    request["guestBootId"] = "22222222-2222-4222-8222-222222222222"
                if reason not in ("generation-mismatch", "clock-not-acknowledged"):
                    boot.phase = "ready"
                    boot.relay = SimpleNamespace(stopping=reason == "relay-stopping",
                                                 engine=SimpleNamespace(available=reason != "engine-unavailable",
                                                                        failure=None))
                if reason == "engine-workspace-open":
                    with patch.object(Engine, "admit", return_value=None):
                        engine = Engine(None, None, None)
                    engine.available = True
                    boot.relay = Relay(engine)
                    with (patch("member_worker_relay.Workspace", side_effect=OSError("private detail")),
                          self.assertRaisesRegex(Refused, "not-ready")):
                        boot.relay.open_workspace({"workspaceId": "fixture", "memberKey": "fixture"})
                    # A second failure during cleanup must not erase the initiating reason.
                    boot.relay.close_workspace(SimpleNamespace(
                        job=None, close=MagicMock(side_effect=OSError("private cleanup detail"))))
                daemons = [SimpleNamespace(poll=lambda: 1)] if reason == "engine-daemon-exited" else []
                service = Service(None, bootstrap=boot)
                client, connection = socket.socketpair()
                console = mock_open()
                with (client, connection,
                      patch.object(control, "DAEMONS", daemons),
                      patch("member_worker_relay.open", console, create=True)):
                    send(client, request)
                    service.slots.acquire()
                    service.connection(connection, (2, 0))
                    self.assertEqual(client.recv(1), b"")
                diagnostic = f"ready:{reason}:refused"
                self.assertEqual("".join(call.args[0] for call in console().write.call_args_list),
                                 f"GROGU_WORKER_CLOSE:{diagnostic}\n")
                self.assertEqual((path / "last").read_text(), f"running:0:boot:-:{diagnostic}")
                with (redirect_stdout(io.StringIO()) as output,
                      patch.object(control, "write_console_line")):
                    control.DeathReceipt.terminate(
                        path, {"SERVICE_RESULT": "signal", "EXIT_CODE": "killed", "EXIT_STATUS": "KILL"})
                self.assertEqual(output.getvalue(), f"GROGU_WORKER_EXIT:signal:9:boot:{diagnostic}\n")
                self.assertEqual((path / "last-exit").read_text(), f"signal:9:boot:-:{diagnostic}")
                console = mock_open()
                with patch.object(control, "open", console, create=True):
                    control.DeathReceipt(path).report_previous()
                self.assertEqual("".join(call.args[0] for call in console().write.call_args_list),
                                 f"GROGU_WORKER_DEATH:signal:9:boot:-:{diagnostic}\n")

    def test_root_check_reports_both_streams_and_exact_repair_exit_without_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            console = root / "console"
            checker = root / "e2fsck"
            checker.write_text(
                "#!/bin/sh\n"
                "echo 'Inode 12, /private/name, reconnecting'\n"
                "echo 'Entry /another/private/name (inode 34) fixed' >&2\n"
                "echo 'Inode 12, duplicate diagnostic' >&2\n"
                "exit 1\n"
            )
            checker.chmod(0o700)
            hook = Path(__file__).with_name("member-worker-root-check.sh").read_text()
            hook = (hook.replace("/usr/sbin/grogu-e2fsck", f'"{checker}"')
                    .replace("/run/grogu-root-check.", f'"{root}"/grogu-root-check.')
                    .replace(">/dev/console", f'>>"{console}"'))
            subprocess.run(["/bin/sh"], input=hook, text=True, check=True, timeout=5,
                           env={**os.environ, "ROOT": "/dev/vda"})
            self.assertEqual(console.read_text().split(), [
                "GROGU_FSCK_INODE:12", "GROGU_FSCK_INODE:34",
                "GROGU_FSCK_EXIT:1", "GROGU_ROOT_CHECK:REPAIRED",
            ])
            for failed_command, replacement in (
                ("mktemp -d", "false"),
                ("LC_ALL=C awk", "false"),
            ):
                with self.subTest(failed_command=failed_command):
                    console.unlink()
                    subprocess.run(["/bin/sh"], input=hook.replace(failed_command, replacement),
                                   text=True, check=True, timeout=5,
                                   env={**os.environ, "ROOT": "/dev/vda"})
                    self.assertEqual(console.read_text().split(), [
                        "GROGU_FSCK_EXIT:1", "GROGU_ROOT_CHECK:REPAIRED",
                    ])

    def test_stop_post_reports_unexpected_signal_now_and_as_previous_death(self):
        for result, code, reason in (
            ("signal", "TERM", "signal:15"),
            ("oom-kill", "KILL", "oom-kill:9"),
        ):
            with (self.subTest(result=result), tempfile.TemporaryDirectory() as directory,
                  patch.object(control, "require_root_path"),
                  patch.object(Path, "read_text", autospec=True, side_effect=lambda path: {
                      "/proc/meminfo": "MemAvailable: 1024 kB\n",
                      "/proc/pressure/memory": "some avg10=10.20 avg60=2.00\n",
                      str(control.CGROUP / "memory.events"): "oom 2\noom_kill 1\n",
                  }[str(path)])):
                path = Path(directory)
                receipt = control.DeathReceipt(path)
                receipt.stage = "workspace-open"
                receipt.sample()
                observed = io.StringIO()
                with (redirect_stdout(observed),
                      patch.object(control, "write_console_line") as immediate_console):
                    control.DeathReceipt.terminate(
                        path, {"SERVICE_RESULT": result, "EXIT_CODE": "killed", "EXIT_STATUS": code})
                expected = f"GROGU_WORKER_EXIT:{reason}:workspace-open\n"
                self.assertEqual(observed.getvalue(), expected)
                self.assertEqual([call.args[0] for call in immediate_console.call_args_list],
                                 ["GROGU_WORKER_STOP:post-start-with-exit", expected.rstrip("\n")])
                console = mock_open()
                with patch.object(control, "open", console, create=True):
                    control.DeathReceipt(path).report_previous()
                wire = "".join(call.args[0] for call in console().write.call_args_list)
                self.assertEqual(wire, f"GROGU_WORKER_DEATH:{reason}:workspace-open:1024,1020,2,1\n")
                with (path / "last-exit").open() as retained:
                    self.assertEqual(retained.read(), f"{reason}:workspace-open:1024,1020,2,1")

    def test_stop_post_records_clean_exits_without_reporting_a_previous_death(self):
        for kind, status, expected in (
            ("exited", "0", "clean-exit:0"),
            ("killed", "TERM", "clean-signal:15"),
        ):
            with (self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory,
                  patch.object(control, "require_root_path"), redirect_stdout(io.StringIO()) as output):
                path = Path(directory)
                receipt = control.DeathReceipt(path)
                with patch.object(control, "write_console_line"):
                    control.DeathReceipt.terminate(
                        path, {"SERVICE_RESULT": "success", "EXIT_CODE": kind, "EXIT_STATUS": status})
                self.assertEqual(output.getvalue(), f"GROGU_WORKER_EXIT:{expected}:boot\n")
                previous_console = mock_open()
                with patch.object(control, "open", previous_console, create=True):
                    receipt.report_previous()
                previous_console.assert_not_called()
                receipt.write("running", 0, "ready", "-")
                self.assertEqual((path / "last-exit").read_text(), f"{expected}:boot:-")

    def test_stop_post_records_failed_start_and_exit_without_main_status(self):
        for environment, expected in (
            ({"SERVICE_RESULT": "exit-code", "EXIT_CODE": "exited", "EXIT_STATUS": "203"}, "exit:203"),
            ({"SERVICE_RESULT": "resources"}, "unclean:0"),
        ):
            with (self.subTest(environment=environment), tempfile.TemporaryDirectory() as directory,
                  patch.object(control, "require_root_path"), redirect_stdout(io.StringIO()) as output,
                  patch.object(control, "write_console_line") as console):
                control.DeathReceipt.terminate(Path(directory), environment)
                self.assertEqual(output.getvalue(), f"GROGU_WORKER_EXIT:{expected}:boot\n")
                witness = "post-start-with-exit" if "EXIT_CODE" in environment else "post-start"
                self.assertEqual(console.call_args_list[0].args, (f"GROGU_WORKER_STOP:{witness}",))

    def test_stop_post_reports_exit_when_receipt_storage_is_unavailable(self):
        with (patch.object(control, "require_root_path", side_effect=FileNotFoundError),
              redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()) as error,
              patch.object(control, "write_console_line")):
            control.DeathReceipt.terminate(Path("missing"), {
                "SERVICE_RESULT": "exit-code", "EXIT_CODE": "exited", "EXIT_STATUS": "1"})
        self.assertEqual(output.getvalue(), "GROGU_WORKER_EXIT:exit:1:boot\n")
        self.assertEqual(error.getvalue(), "Guest service exit receipt could not be saved.\n")

    def test_stop_post_persists_exit_before_trying_a_backed_up_console(self):
        open_fd = os.open
        environment = {"SERVICE_RESULT": "success", "EXIT_CODE": "exited", "EXIT_STATUS": "0"}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            console = path / "console"
            os.mkfifo(console)
            with open(console, "rb", opener=lambda name, flags: open_fd(name, flags | os.O_NONBLOCK)):
                writer = open_fd(console, os.O_WRONLY | os.O_NONBLOCK)
                try:
                    with self.assertRaises(BlockingIOError):
                        while True:
                            os.write(writer, b"x" * 512)

                    receipt_seen = []

                    def open_console(name, flags, *args, **kwargs):
                        if name != "/dev/console":
                            return open_fd(name, flags, *args, **kwargs)
                        saved = path / "last-exit"
                        receipt_seen.append(saved.read_text() if saved.exists() else None)
                        self.assertTrue(flags & os.O_NONBLOCK, "Console backpressure must not block shutdown")
                        return open_fd(console, flags, *args, **kwargs)

                    def open_text_console(name, _mode, **_kwargs):
                        return os.fdopen(open_console(name, os.O_WRONLY), "w")

                    with (patch.object(control, "require_root_path"),
                          patch.object(control, "open", open_text_console, create=True),
                          patch.object(control.os, "open", open_console),
                          redirect_stdout(io.StringIO()),
                          redirect_stderr(io.StringIO()) as error):
                        control.DeathReceipt.terminate(path, environment)

                    self.assertEqual((path / "last").read_text(), "clean-exit:0:boot:-")
                    self.assertEqual(receipt_seen, [None, "clean-exit:0:boot:-"])
                    self.assertEqual(error.getvalue(), "Guest service exit could not reach the native console.\n")
                finally:
                    os.close(writer)

    def test_failed_daemon_reports_only_the_bounded_printable_stderr_tail(self):
        processes = []
        with patch.multiple(control, DAEMONS=processes, END=time.monotonic() + 5,
                            execute=MagicMock(return_value=(1, b""))):
            with self.assertRaises(ValueError) as failure:
                control.launch(
                    [sys.executable, "-c",
                     "import os; os.write(2, b'discarded' + b'x' * 8192 + b'\\x1b final startup error');"
                     "raise SystemExit(23)"],
                    ["unused-readiness-probe"],
                )
        self.assertIn("(status 23)", str(failure.exception))
        self.assertIn("final startup error", str(failure.exception))
        self.assertNotIn("discarded", str(failure.exception))
        self.assertNotIn("\x1b", str(failure.exception))
        self.assertLess(len(str(failure.exception)), 1200)

    def test_native_retained_proof_refuses_completion_without_native_inference(self):
        child = SimpleNamespace(poll=lambda: None)
        with patch.object(retained_proof, "exchange", return_value={"ready": True}) as control:
            self.assertEqual(retained_proof.probe("old", child, "native"), 0)
            control.assert_called_once_with("readiness")

        def exchange(op, **fields):
            if op == "readiness.native":
                return dict(native_readiness)
            if op == "readiness":
                return {"ready": True}
            if op == "workspace.open":
                return {"opened": True}
            if op == "native.start":
                return {"accepted": True}
            if op == "workspace.close":
                return {"closing": True, "settled": True}
            if op == "native.exchange":
                frame = fields["frame"]
                reply = None
                if frame is not None:
                    if frame["type"] == "open":
                        reply = {"type": "ready"}
                    else:
                        reply = {"type": "complete", "turnId": frame["turnId"],
                                 "text": retained_proof.FIXTURE_REPLY}
                return {"admitted": True, "frame": reply}
            self.fail(f"Unexpected proof operation: {op}")

        for native_readiness, error, last_operation in (
                ({"ready": True}, "did not request inference", "workspace.close"),
                ({"ready": True, "sdkCache": True}, "did not request inference", "workspace.close"),
                ({"ready": True, "residentAdmission": True}, "did not request inference", "workspace.close"),
                ({"ready": True, "residentAdmission": 1}, "did not admit native", "readiness.native"),
                ({"ready": True, "sdkCache": 1}, "did not admit native", "readiness.native")):
            with self.subTest(native_readiness=native_readiness), \
                    patch.object(retained_proof, "exchange", side_effect=exchange) as control:
                with self.assertRaisesRegex(RuntimeError, error):
                    retained_proof.probe("next", child, "native")
                self.assertEqual(control.call_args.args[0], last_operation)

    def test_offline_host_send_open_is_accepted_by_relay(self):
        from member_worker_relay_protocol import VERSION, Refused, validate_request

        support = (Path(__file__).resolve().parents[1] / "protected"
                   / "member-worker-host-send.proof-support.mjs").as_uri()
        identifier = "11111111-1111-4111-8111-111111111111"
        frame = {"type": "open", "sessionId": identifier, "model": "sparky/owner-proof",
                 "sparky": {"model": "owner-proof"}, "githubSearchStartup": "bounded",
                 "github": {"kind": "member-oauth", "token": "gho_syntheticWorkerProof"}}
        request = {"op": "native.exchange", "version": VERSION, "requestId": identifier,
                   "workspaceId": identifier, "jobId": identifier, "frame": frame}
        validate_request(request)
        with self.assertRaisesRegex(Refused, "invalid-request"):
            validate_request({**request, "frame": {**frame, "github": None}})
        adapted = json.loads(subprocess.run(
            ["node", "--input-type=module", "-e",
             "import { readFileSync } from 'node:fs';"
             "const { withoutProofGithub } = await import(process.argv[1]);"
             "console.log(JSON.stringify(withoutProofGithub(JSON.parse(readFileSync(0)))));", support],
            input=json.dumps(frame), text=True, capture_output=True, check=True, timeout=5,
        ).stdout)
        validate_request({**request, "frame": adapted})
        self.assertEqual(adapted, {**{key: value for key, value in frame.items()
                                      if key != "githubSearchStartup"}, "github": None})

    def test_native_retained_proof_checks_answer_ready_and_timing(self):
        for variant, error in (
            ("boundaries", None),
            ("recorded", None),
            ("early", "invalid answerReady"),
            ("duplicate", "invalid answerReady"),
            ("foreign-turn", "invalid answerReady"),
            ("extra-key", "invalid answerReady"),
            ("unknown-timing", "SDK timing report did not match"),
            ("out-of-range-timing", "SDK timing report did not match"),
            ("nonzero-send-timing", "SDK timing report did not match"),
        ):
            with self.subTest(variant=variant):
                pending = []
                turn_id = None

                def exchange(op, **fields):
                    nonlocal turn_id
                    if op == "workspace.open":
                        return {"opened": True}
                    if op == "native.start":
                        return {"accepted": True}
                    if op == "workspace.close":
                        return {"closing": True, "settled": True}
                    self.assertEqual(op, "native.exchange")
                    frame = fields["frame"]
                    reply = None
                    if frame is None:
                        reply = pending.pop(0) if pending else None
                    elif frame["type"] == "open":
                        reply = {"type": "ready"}
                    elif frame["type"] == "turn":
                        turn_id = frame["turnId"]
                        body = {"model": retained_proof.FIXTURE_MODEL, "stream": True,
                                "messages": [{"role": "user", "content": frame["prompt"]}]}
                        reply = {"type": "sparkyRequest", "turnId": turn_id,
                                 "requestId": "00112233-4455-6677-8899-aabbccddeeff",
                                 "data": base64.b64encode(json.dumps(body).encode()).decode(),
                                 "last": True}
                    else:
                        self.assertEqual(frame["type"], "sparkyResponse")
                        if frame["phase"] == "data":
                            chunk = base64.b64decode(frame["data"]).splitlines()[0]
                            text = json.loads(chunk.removeprefix(b"data: "))["choices"][0]["delta"]["content"]
                            ready = {"type": "answerReady", "turnId": turn_id}
                            if variant == "foreign-turn":
                                ready["turnId"] = "00112233-4455-6677-8899-aabbccddeeff"
                            if variant == "extra-key":
                                ready["text"] = text
                            delta = {"type": "delta", "turnId": turn_id, "text": text}
                            pending.extend((ready, delta) if variant == "early" else (delta, ready))
                            if variant == "duplicate":
                                pending.append(ready.copy())
                            report = {"status": "boundaries", "sendMs": 0, "spans": [],
                                      "modelSettingsMs": 3, "toolBindingMs": 4,
                                      "firstPublicReasoningMs": 21}
                            if variant in ("recorded", "nonzero-send-timing"):
                                report["status"] = "recorded"
                                report["spans"] = [{"phase": "session.first_turn",
                                                    "startMs": 1, "durationMs": 2}]
                            if variant == "nonzero-send-timing":
                                report["sendMs"] = 5
                            if variant == "unknown-timing":
                                report["unknownDurationMs"] = 9
                            if variant == "out-of-range-timing":
                                report["toolBindingMs"] = 120_001
                            pending.append({"type": "sdkTiming", "turnId": turn_id, "report": report})
                            pending.append({"type": "complete", "turnId": turn_id, "text": text})
                    return {"admitted": True, "frame": reply}

                with (patch.object(retained_proof, "exchange", side_effect=exchange),
                      redirect_stdout(io.StringIO())):
                    if error is None:
                        self.assertEqual(retained_proof.native_fixture(), 4)
                    else:
                        with self.assertRaisesRegex(RuntimeError, error):
                            retained_proof.native_fixture()

    def test_retained_proof_timing_fields_match_host_contract(self):
        contract = Path(__file__).parents[1] / "protected" / "member-worker-contract.ts"
        boundaries = re.search(r"^const nativeSdkBoundaries = \{\n(.*?)^\};",
                               contract.read_text(), re.MULTILINE | re.DOTALL)
        self.assertIsNotNone(boundaries)
        self.assertEqual(retained_proof.SDK_TIMING_BOUNDARIES,
                         set(re.findall(r"^\s+(\w+):", boundaries[1], re.MULTILINE)))

    def test_native_ready_receipt_preserves_launch_evidence_without_requiring_new_media(self):
        legacy = {"type": "ready", "reasoningSummaries": True, "streamReasoning": True}
        self.assertTrue(all(value is None
                            for value in retained_proof.native_ready_timings(legacy).values()))
        current = {
            **legacy, "contextTiers": True, "workspacePublication": True, "futureCapability": True,
            "launchTiming": {"prepareMs": 11, "containerCreateMs": 17,
                             "containerPidMs": 43, "peerAdmissionMs": 7},
            "openTiming": {"runtimeStartMs": 28, "runtimeWaitMs": 12,
                           "sessionMs": 31, "guestOpenMs": 47},
        }
        evidence = retained_proof.native_ready_timings(current)
        self.assertEqual(evidence["launchTiming.containerPidMs"], 43)
        self.assertEqual(evidence["openTiming.sessionMs"], 31)
        for invalid in ({"type": None}, {"type": "prepareFailed"}, {"contextTiers": False}):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(RuntimeError, "did not open"):
                retained_proof.native_ready_timings({**current, **invalid})
        current["launchTiming"]["peerAdmissionMs"] = True
        with self.assertRaisesRegex(RuntimeError, "ready timing was invalid"):
            retained_proof.native_ready_timings(current)

    def test_retained_proof_refuses_before_socket_when_live_health_fails(self):
        with (patch.object(retained_proof.qualification.http.client, "HTTPConnection") as live_http,
              patch.object(retained_proof.qualification, "require_isolated_operator"),
              patch.object(retained_proof.socket, "socket") as socket_open):
            live_http.return_value.getresponse.return_value.status = 503
            with self.assertRaisesRegex(ValueError, "Live /healthz returned HTTP 503"):
                retained_proof.run_boot(Path("/unused/stage"), Path("/unused/worker"), "old")
        socket_open.assert_not_called()

    def test_retained_host_proof_admits_only_reviewed_same_guest_media(self):
        installer = load("member-worker-install")
        installed = installer.PRODUCTION_PINS
        matching = {"old": dict(installed), "next": installer.payload_pins(installed)}
        for serve in (False, True):
            with self.subTest(serve=serve):
                retained_proof.admit_media_pair(matching, installer, True, serve)
        arbitrary = {**installed, "worker": "1" * 64}
        with self.assertRaises(RuntimeError):
            retained_proof.admit_media_pair(
                {"old": arbitrary, "next": installer.payload_pins(arbitrary)},
                installer, True, True,
            )
        with self.assertRaises(RuntimeError):
            retained_proof.admit_media_pair(matching, installer, False, False)

    @unittest.skipUnless(sys.platform == "darwin" and os.getuid() != 0, "native operator host only")
    def test_native_measurement_refuses_an_unreviewed_retained_disk_before_boot(self):
        original = Path.cwd()
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve()
            run = stage / "run"
            run.mkdir(mode=0o700)
            disk = run / "disk.img"
            disk.touch(mode=0o600)
            try:
                with (patch.object(retained_proof, "admit"),
                      patch.object(retained_proof, "run_boot") as boot):
                    info = disk.stat()
                    with self.assertRaisesRegex(RuntimeError, "reviewed identity"):
                        retained_proof.native_measurement_pair(
                            stage, stage, "unused", stage, "unused",
                            (info.st_dev, info.st_ino + 1, info.st_size))
                boot.assert_not_called()
                self.assertTrue(disk.is_file())
            finally:
                os.chdir(original)

    def test_native_measurement_refuses_missing_or_invalid_console_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            console = Path(directory) / "next-console.log"
            console.touch(mode=0o600)
            with self.assertRaisesRegex(RuntimeError, "evidence was incomplete"):
                retained_proof.read_native_measurements(console)
            console.write_bytes(
                b'GROGU_DISPOSABLE_NATIVE_MEASUREMENT {"phase":"sdk-ready","text":"unexpected"}\n')
            with self.assertRaisesRegex(RuntimeError, "did not match the measured counters"):
                retained_proof.read_native_measurements(console)
            with self.assertRaisesRegex(RuntimeError, "baseline emitted instrumented"):
                retained_proof.read_native_measurements(console, instrumented=False)

    def test_native_measurement_preserves_working_set_inputs_and_pressure(self):
        with tempfile.TemporaryDirectory() as directory:
            group = Path(directory)
            counters = {
                "memory.current": "512\n",
                "memory.peak": "512\n",
                "memory.stat": "anon 70\nfile 410\nkernel 20\nactive_file 10\ninactive_file 400\n",
                "memory.events": "low 0\nhigh 1\nmax 2\noom 0\noom_kill 0\n",
                "memory.pressure": ("some avg10=0.01 avg60=0.00 avg300=0.00 total=50\n"
                                    "full avg10=0.00 avg60=0.00 avg300=0.00 total=20\n"),
                "cpu.stat": "usage_usec 12\nnr_throttled 0\nthrottled_usec 0\n",
            }
            for name, content in counters.items():
                (group / name).write_text(content)
            sample = native_measurement._counters(group)
            self.assertEqual(sample["memoryBytes"],
                             {"anon": 70, "file": 410, "kernel": 20, "active_file": 10})
            self.assertEqual(sample["memoryPressureUs"], {"some": 50, "full": 20})
            (group / "memory.pressure").write_text(counters["memory.pressure"].splitlines()[0])
            with self.assertRaises(KeyError):
                native_measurement._counters(group)

    def test_retained_proof_requires_both_settled_shutdown_and_success(self):
        started = b"Disposable native control listener started.\n"
        stopped = b"Disposable VM stopped.\n"
        clean = b"Disposable guest shut down cleanly.\n"
        failure = RuntimeError("synthetic boot-bound exchange failure")
        for exit_code, marker, probe_failure, expected in (
            (143, clean, None, None),
            (143, stopped, None, "without a clean guest shutdown"),
            (70, stopped, failure, "synthetic boot-bound exchange failure"),
            (70, clean, None, "native proof failed"),
            (70, b"", failure, "Native shutdown was not confirmed"),
            (143, b"", None, "Native shutdown was not confirmed"),
        ):
            with (self.subTest(exit_code=exit_code, marker=marker, probe_failure=probe_failure),
                  tempfile.TemporaryDirectory(dir="/tmp") as directory,
                  patch.object(retained_proof, "ENDPOINT", str(Path(directory) / "control.sock")),
                  patch.object(retained_proof.qualification, "require_isolated_operator"),
                  patch.object(retained_proof.qualification, "require_live_health"),
                  patch.object(retained_proof.subprocess, "Popen") as launch,
                  patch.object(retained_proof.select, "select", return_value=([True], [], [])),
                  patch.object(retained_proof, "probe", side_effect=probe_failure, return_value=3),
                  redirect_stderr(io.StringIO()) as stderr):
                child = launch.return_value
                child.stdout = io.BytesIO(started + marker)
                child.poll.return_value = None if exit_code == 143 else exit_code
                child.wait.return_value = exit_code
                measurements = {}
                if expected is None:
                    self.assertEqual(retained_proof.run_boot(directory, Path("/proof"), "next",
                                                             measurements=measurements), 3)
                    self.assertEqual(measurements, {"shutdownExitCode": 143})
                    child.terminate.assert_called_once()
                else:
                    with self.assertRaisesRegex(RuntimeError, expected) as raised:
                        retained_proof.run_boot(directory, Path("/proof"), "next",
                                                measurements=measurements)
                    self.assertEqual(measurements, {})
                    if marker and probe_failure:
                        self.assertIs(raised.exception, failure)
                        self.assertIn("stopped after a failure", stderr.getvalue())
                self.assertFalse(Path(retained_proof.ENDPOINT).exists())

    @unittest.skipUnless(sys.platform == "darwin" and os.getuid() != 0, "native operator host only")
    def test_native_measurement_refuses_mismatched_boot_inputs(self):
        original = Path.cwd()
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve()
            run = stage / "run"
            run.mkdir(mode=0o700)
            disk = run / "disk.img"
            disk.touch(mode=0o600)
            common = {"worker": "launcher", "old": {"seed.iso": "old"}}
            next_media = dict.fromkeys(retained_proof.MEDIA, "baseline")
            baseline = {**common, "next": next_media}
            measured = {**common, "next": {**next_media, "seed.iso": "measured", "kernel": "changed"}}
            try:
                with (patch.object(retained_proof, "admit",
                                   side_effect=[(stage, baseline), (stage, measured)]),
                      patch.object(retained_proof, "run_boot") as boot):
                    with self.assertRaisesRegex(RuntimeError, "differ only by its next seed"):
                        retained_proof.native_measurement_pair(
                            stage, stage, "baseline", stage, "measured",
                            retained_proof.disk_identity(disk))
                boot.assert_not_called()
            finally:
                os.chdir(original)

    def test_browser_artifact_refuses_wrong_pin_size_links_and_modes_before_fetch(self):
        payload = b"a" * 29905
        pin = hashlib.sha256(payload).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory).resolve()
            directory.chmod(0o700)
            artifact = directory / "browser.mjs"
            for operation, content, linked in (
                ("relay-proof", b"b" * 29905, False),
                ("relay-proof", payload[:-1], False),
                ("relay-proof", payload + b"a", False),
                ("relay-proof", payload, True),
                ("service", payload, False),
                ("sandbox", payload, False),
                ("runtime", payload, False),
            ):
                with self.subTest(operation=operation, size=len(content), linked=linked):
                    artifact.write_bytes(content)
                    artifact.chmod(0o600)
                    if linked:
                        os.link(artifact, directory / "linked")
                    with patch.object(media.sys, "platform", "darwin"), \
                            patch.object(media, "BROWSER_PROOF_SHA256", pin), \
                            patch.object(media.urllib.request, "urlopen") as network:
                        with self.assertRaises(ValueError):
                            media.prepare(directory, operation, browser_proof_artifact=artifact)
                    network.assert_not_called()
                    self.assertFalse((directory / "control-media").exists())
                    self.assertFalse((directory / "control.iso").exists())
                    if linked:
                        (directory / "linked").unlink()

    def test_browser_artifact_composes_only_fixed_fifth_payload_and_rechecks_after_fetch(self):
        payload = b"a" * 29905
        pin = hashlib.sha256(payload).hexdigest()
        sources = {name: "pass\n" for name in prepare.RELAY_FILES}
        sources["member_worker_relay_proof.py"] = "def run_mcp(engine, wrapper, evidence=None): pass\n"
        for browser, tamper, ready in ((False, False, True), (True, False, True),
                                      (True, True, True), (True, False, False),
                                      (True, "grow-at-copy", True)):
            with self.subTest(browser=browser, tamper=tamper, ready=ready), \
                    tempfile.TemporaryDirectory() as directory:
                directory = Path(directory).resolve()
                directory.chmod(0o700)
                stage = directory / "stage"
                stage.mkdir(mode=0o700)
                artifact = directory / "browser.mjs"
                artifact.write_bytes(payload)
                artifact.chmod(0o600)
                inputs = directory / "image.tar"
                with tarfile.open(inputs, "w") as archive:
                    entry = tarfile.TarInfo("index.json")
                    entry.size = 2
                    archive.addfile(entry, io.BytesIO(b"{}"))
                inputs.chmod(0o600)
                engine_bytes = b"synthetic engine input"
                pins = {name: ("https://fixture.invalid/" + name,
                               hashlib.sha256(engine_bytes).hexdigest()) for name in media.PINS}
                captured = {}

                def download(_request, **_kwargs):
                    if tamper is True:
                        artifact.write_bytes(b"b" * 29905)
                    return io.BytesIO(engine_bytes)

                original_open = Path.open

                def open_path(path, *args, **kwargs):
                    if (tamper == "grow-at-copy" and path == stage / "control-media" / "browser.mjs"
                            and args == ("xb",)):
                        with original_open(artifact, "ab") as source:
                            source.write(b"changed after validation" * 3000)
                    return original_open(path, *args, **kwargs)

                def make_iso(args, **_kwargs):
                    root = Path(args[-1])
                    if root.name == "control-media":
                        captured["manifest"] = json.loads((root / "manifest.json").read_bytes())
                        if browser:
                            captured["browser"] = (root / "browser.mjs").read_bytes()
                    Path(args[args.index("-o") + 1]).write_bytes(b"synthetic ISO")

                with patch.object(media.sys, "platform", "darwin"), \
                        patch.object(media, "BROWSER_PROOF_SHA256", pin), \
                        patch.object(media, "BROWSER_PROOF_BYTES", len(payload)), \
                        patch.object(media, "PINS", pins), \
                        patch.object(media, "fetch_relay_sources", return_value={
                            **sources, "member_worker_relay_proof.py":
                            sources["member_worker_relay_proof.py"] if ready else "pass\n"}), \
                        patch.object(Path, "open", open_path), \
                        patch.object(media.urllib.request, "urlopen", side_effect=download) as network, \
                        patch.object(media.subprocess, "run", side_effect=make_iso):
                    if not ready:
                        with self.assertRaisesRegex(ValueError, "lacks its finite run_mcp"):
                            media.prepare(stage, "relay-proof", inputs, media.digest(inputs),
                                          image_digest="sha256:" + "a" * 64,
                                          browser_proof_artifact=artifact)
                        network.assert_not_called()
                        self.assertFalse((stage / "control-media").exists())
                    elif tamper is True:
                        with self.assertRaisesRegex(ValueError, "fixed size/hash admission|differs from the delivery hash"):
                            media.prepare(stage, "relay-proof", inputs, media.digest(inputs),
                                          image_digest="sha256:" + "a" * 64,
                                          browser_proof_artifact=artifact)
                        self.assertFalse((stage / "control.iso").exists())
                    else:
                        media.prepare(stage, "relay-proof", inputs, media.digest(inputs),
                                      image_digest="sha256:" + "a" * 64,
                                      browser_proof_artifact=artifact if browser else None)
                        expected = set(pins) | {"inputs.tar"} | ({"browser.mjs"} if browser else set())
                        self.assertEqual(set(captured["manifest"]["files"]), expected)
                        if browser:
                            self.assertEqual(captured["browser"], payload)
                            self.assertEqual(captured["manifest"]["files"]["browser.mjs"],
                                             {"bytes": 29905, "sha256": pin})
                        self.assertFalse((stage / "control-media").exists())

    def test_guest_media_accepts_service_pins_and_only_fixed_relay_browser_artifact(self):
        payload = b"a" * media.BROWSER_PROOF_BYTES
        descriptor = {"bytes": media.BROWSER_PROOF_BYTES,
                      "sha256": media.BROWSER_PROOF_SHA256}
        proof_path = Path(__file__).with_name("member_worker_relay_proof.py")
        proof_pins = {node.targets[0].id: ast.literal_eval(node.value)
                      for node in ast.parse(proof_path.read_bytes()).body
                      if isinstance(node, ast.Assign) and len(node.targets) == 1
                      and isinstance(node.targets[0], ast.Name)
                      and node.targets[0].id in ("MCP_WRAPPER_BYTES", "MCP_WRAPPER_SHA256")}
        self.assertEqual(descriptor, {"bytes": proof_pins["MCP_WRAPPER_BYTES"],
                                     "sha256": proof_pins["MCP_WRAPPER_SHA256"]})
        for operation, content, browser_descriptor, accepted in (
            ("relay-proof", None, None, True),
            ("relay-proof", payload, descriptor, True),
            ("relay-proof", b"b" * len(payload), descriptor, False),
            ("relay-proof", payload[:-1], descriptor, False),
            ("relay-proof", payload, {**descriptor, "bytes": 29905}, False),
            ("relay-proof", payload, {**descriptor, "sha256":
             "63b6dee5f675c8ce155f5b213666d76bca4e8d4144d301a7a854f0259e961f70"}, False),
            ("sandbox", payload, descriptor, False),
            ("service", payload, descriptor, False),
            ("service", None, None, True),
        ):
            with self.subTest(operation=operation, descriptor=browser_descriptor,
                              content=content is not None), \
                    tempfile.TemporaryDirectory() as directory:
                mounted = Path(directory).resolve() / "mounted"
                files = {name: b"synthetic" for name in
                         ("docker.tgz", "buildkit.tgz", "seccomp.json", "inputs.tar")}
                if content is not None:
                    files["browser.mjs"] = content
                manifest = {"kind": "member-worker-service-v1" if operation == "service"
                            else "grogu-trusted-build-v1", "operation": operation,
                            "imageDigest": "sha256:" + "a" * 64,
                            "files": {name: {"bytes": len(value),
                                            "sha256": hashlib.sha256(value).hexdigest()}
                                      for name, value in files.items()}}
                if operation == "service":
                    manifest["liveImageDigest"] = "sha256:" + "b" * 64
                if content is not None:
                    manifest["files"]["browser.mjs"] = browser_descriptor
                encoded = json.dumps(manifest).encode()

                def mount(_args):
                    for name, value in files.items():
                        (mounted / name).write_bytes(value)
                    (mounted / "manifest.json").write_bytes(encoded)

                original_sha = control.sha

                def artifact_sha(path):
                    # The fixture substitutes only the admitted static wrapper bytes.
                    if path.name == "browser.mjs" and path.read_bytes() == payload:
                        return descriptor["sha256"]
                    return original_sha(path)

                with patch.object(control, "MEDIA", mounted), \
                        patch.object(control, "OPERATION", operation, create=True), \
                        patch.object(control, "MANIFEST_SHA", hashlib.sha256(encoded).hexdigest(), create=True), \
                        patch.object(control, "sha", side_effect=artifact_sha), \
                        patch.object(control, "IMAGE_DIGEST", None), \
                        patch.object(control, "require_root_path"), \
                        patch.object(control, "execute", side_effect=mount), \
                        patch.object(subprocess, "Popen",
                                     side_effect=AssertionError("Kernel/Docker/VM execution is unavailable.")):
                    if accepted:
                        live_image = control.verify_media()
                        self.assertEqual(control.IMAGE_DIGEST, manifest["imageDigest"])
                        if operation == "service":
                            self.assertEqual(live_image, "docker.io/library/grogu-runtime@sha256:" + "b" * 64)
                    else:
                        refusal = ("browser proof artifact differs"
                                   if operation == "relay-proof" and browser_descriptor != descriptor
                                   else "Unexpected control media" if operation != "relay-proof"
                                   else "Control artifact failed")
                        with self.assertRaisesRegex(ValueError, refusal):
                            control.verify_media()

    def test_verified_browser_payload_dispatches_optional_harness_and_always_releases_engine(self):
        for browser, failure in ((False, False), (True, False), (True, True)):
            with self.subTest(browser=browser, failure=failure), \
                    tempfile.TemporaryDirectory() as directory:
                mounted = Path(directory).resolve()
                payload = b"synthetic verified wrapper"
                if browser:
                    (mounted / "browser.mjs").write_bytes(payload)
                engine = SimpleNamespace(release=MagicMock())

                def complete(_engine, evidence):
                    evidence["completed"] = True

                def mcp(_engine, wrapper, evidence):
                    self.assertEqual(wrapper, payload)
                    if failure:
                        raise RuntimeError("synthetic MCP refusal")
                    evidence["completed"] = True

                default = MagicMock(side_effect=complete)
                optional = MagicMock(side_effect=mcp)
                modules = {"member_worker_relay": SimpleNamespace(PRODUCTION_PINS=None),
                           "member_worker_relay_engine": SimpleNamespace(Engine=lambda *_: engine),
                           "member_worker_relay_protocol": SimpleNamespace(Refused=RuntimeError),
                           "member_worker_relay_proof": SimpleNamespace(run=default, run_mcp=optional)}
                with patch.dict(sys.modules, modules), patch.object(control, "MEDIA", mounted), \
                        patch.object(control, "sha", return_value="a" * 64), \
                        patch.object(control, "RELAY_SOURCE_SHA256", {"proof.py": "a" * 64}, create=True), \
                        patch.object(control, "RELAY_SOURCE_REVISION", "b" * 40, create=True), \
                        patch.object(control, "EVIDENCE", {}):
                    if failure:
                        with self.assertRaisesRegex(ValueError, "Fixed relay proof refused"):
                            control.prove_relay("fixture-image", None)
                    else:
                        control.prove_relay("fixture-image", None)
                self.assertEqual(default.call_count, 0 if browser else 1)
                self.assertEqual(optional.call_count, 1 if browser else 0)
                engine.release.assert_called_once_with()

    def test_guest_boot_clock_is_once_bound_and_reports_actual_readback(self):
        boot_id = "11111111-1111-4111-8111-111111111111"
        hello = {"version": "member-worker-boot-v1", "op": "hello", "bootId": boot_id}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns") as setter, \
                patch.object(control.time, "time_ns", return_value=1796000000000000050):
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": 1796000000000000000}
            with self.assertRaisesRegex(ValueError, "generation changed"):
                boot.reply({**clock, "guestBootId": "22222222-2222-4222-8222-222222222222"})
            setter.assert_not_called()
            self.assertEqual(boot.reply(clock), {**clock, "readbackUnixTimeNs": 1796000000000000050})
            setter.assert_called_once_with(control.time.CLOCK_REALTIME, 1796000000000000000)
            with self.assertRaisesRegex(ValueError, "already consumed"):
                boot.reply(clock)
            ready = {**hello, "op": "ready", "guestBootId": ack["guestBootId"], "control": False}
            with self.assertRaisesRegex(ValueError, "acknowledgement is incomplete"):
                boot.reply(ready)
            self.assertIsNone(boot.thread)
            self.assertFalse(boot.live(boot_id, ack["guestBootId"]))

    def test_guest_clock_syscall_failure_cannot_be_replayed(self):
        hello = {"version": "member-worker-boot-v1", "op": "hello",
                 "bootId": "11111111-1111-4111-8111-111111111111"}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns", side_effect=OSError("synthetic refusal")) as setter:
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": 1796000000000000000}
            with self.assertRaisesRegex(OSError, "synthetic refusal"):
                boot.reply(clock)
            with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                boot.reply(clock)
            self.assertEqual(setter.call_count, 1)
            self.assertIsNone(boot.thread)

    def test_guest_keeps_the_last_host_disk_sample_when_the_probe_omits_it(self):
        boot = control.GuestBoot({"ownerCopilot": True})
        boot.phase = "ready"
        boot.boot_id = "11111111-1111-4111-8111-111111111111"
        boot.guest_id = "22222222-2222-4222-8222-222222222222"
        boot.sample = 1796000000000000000
        boot.relay = MagicMock()
        boot.relay.disk_status.return_value = {"freeBytes": 64 * 1024**3}
        ready = {"version": "member-worker-boot-v1", "op": "ready", "bootId": boot.boot_id,
                 "guestBootId": boot.guest_id, "control": False}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(boot, "live_failure", return_value=None):
            self.assertTrue(boot.reply(ready)["ready"])
            boot.relay.set_host_disk_low.assert_not_called()
            self.assertIs(boot.reply({**ready, "hostDiskLow": True})["hostDiskLow"], True)
            self.assertNotIn("hostDiskLow", boot.reply(ready))
            boot.relay.set_host_disk_low.assert_called_once_with(True)
            self.assertIs(boot.reply({**ready, "hostDiskLow": False})["hostDiskLow"], False)
            self.assertNotIn("hostDiskLow", boot.reply(ready))
            self.assertEqual([entry.args for entry in boot.relay.set_host_disk_low.call_args_list],
                             [(True,), (False,)])

    def test_guest_resync_uses_a_new_sample_without_restarting_bootstrap(self):
        hello = {"version": "member-worker-boot-v1", "op": "hello",
                 "bootId": "11111111-1111-4111-8111-111111111111"}
        epoch = 1796000000000000000
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns") as setter, \
                patch.object(control.time, "time_ns", return_value=epoch), \
                patch.object(control.threading, "Thread") as thread:
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": epoch}
            boot.reply(clock)
            boot.reply_sent(clock)
            refreshed = {**clock, "sampledUnixTimeNs": epoch + 2_000_000_000}
            with patch.object(control.time, "time_ns", return_value=epoch + 2_000_000_050):
                self.assertEqual(boot.reply(refreshed)["readbackUnixTimeNs"], epoch + 2_000_000_050)
                boot.reply_sent(refreshed)
                ready = boot.reply({**hello, "op": "ready", "guestBootId": ack["guestBootId"],
                                    "control": False})
            self.assertFalse(ready["ready"])
            self.assertEqual(ready["sampledUnixTimeNs"], refreshed["sampledUnixTimeNs"])
            self.assertEqual(setter.call_count, 2)
            setter.assert_called_with(control.time.CLOCK_REALTIME, refreshed["sampledUnixTimeNs"])
            thread.assert_called_once()
            for replay in (clock, refreshed):
                with self.assertRaisesRegex(ValueError, "sample is stale"):
                    boot.reply(replay)
            self.assertEqual(setter.call_count, 2)

    def test_idle_clock_correction_defers_active_work_and_keeps_readiness_on_failure(self):
        hello = {"version": "member-worker-boot-v1", "op": "hello",
                 "bootId": "11111111-1111-4111-8111-111111111111"}
        epoch = 1796000000000000000
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns") as setter, \
                patch.object(control.time, "time_ns", return_value=epoch), \
                patch.object(control.threading, "Thread"):
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": epoch}
            boot.reply(clock)
            boot.reply_sent(clock)
            boot.phase = "ready"
            spare = SimpleNamespace(job=None, closing=False, file_busy=False)
            boot.relay = SimpleNamespace(
                lock=threading.Lock(), workspaces={"active": object(), "spare": spare},
                warm={"spare": SimpleNamespace(sdk_ready=False)}, opening=set(),
            )
            ready = {**hello, "op": "ready", "guestBootId": ack["guestBootId"], "control": True}
            correction = {**clock, "sampledUnixTimeNs": epoch + 1, "idleOnly": True}
            with patch.object(boot, "live_failure", return_value=None):
                self.assertEqual(boot.reply(correction), {**correction, "deferred": True})
                setter.assert_called_once()
                self.assertTrue(boot.reply(ready)["ready"])
                del boot.relay.workspaces["active"]
                with boot.relay.lock:
                    self.assertEqual(boot.reply(correction), {**correction, "deferred": True})
                setter.assert_called_once()
                spare.job = object()
                self.assertEqual(boot.reply(correction), {**correction, "deferred": True})
                boot.relay.warm["spare"].sdk_ready = True
                setter.side_effect = OSError("clock write failed")
                with self.assertRaises(OSError):
                    boot.reply(correction)
                self.assertEqual(boot.reply(ready), {
                    **ready, "ready": True, "sampledUnixTimeNs": epoch, "readbackUnixTimeNs": epoch,
                })
                setter.side_effect = None
                control.time.time_ns.return_value = epoch + 1
                self.assertEqual(boot.reply(correction), {**correction, "readbackUnixTimeNs": epoch + 1})
                self.assertEqual(boot.reply(ready)["sampledUnixTimeNs"], epoch + 1)

    def test_production_composition_refuses_absent_admission_before_outputs(self):
        sources = {name: "pass\n" for name in prepare.RELAY_FILES}
        for admission in (None, {}, {
            "image": "sha256:3e96df7a42deb5c78fc78b7e560ab364be65acb8785bba0cb2380ff2002b61ba",
            "seccomp": "/var/lib/grogu-worker/seccomp.json",
            "seccompSha256": "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406",
        }):
            sources["member_worker_relay.py"] = "PRODUCTION_PINS = " + repr(admission) + "\n"
            with self.subTest(admission=admission), tempfile.TemporaryDirectory() as directory:
                stage = Path(directory).resolve() / "new-stage"
                with patch.object(media.sys, "platform", "darwin"), \
                        patch.object(media.os, "getuid", return_value=501), \
                        matching_service_engine_pin(), \
                        patch.object(media, "fetch_relay_sources", return_value=sources), \
                        patch.object(media.urllib.request, "urlopen") as network:
                    with self.assertRaisesRegex(ValueError, "exact live OCI image digest"):
                        media.prepare(stage, "service", Path("/synthetic/image.tar"), "a" * 64)
                    with self.assertRaisesRegex(ValueError, "remains disabled"):
                        media.prepare(stage, "service", Path("/synthetic/image.tar"), "a" * 64,
                                      live_image_digest="sha256:" + "b" * 64)
                self.assertFalse(stage.exists())
                network.assert_not_called()
                with self.assertRaisesRegex(ValueError, "never a refreshed seed"):
                    media.refresh_seed(stage, "service")

    def test_production_composition_refuses_stale_relay_engine_before_outputs(self):
        revision, pins = media.SERVICE_RELAY_SOURCE
        old_closure = (revision, {**pins, "member_worker_relay_engine.py": "0" * 64})
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve() / "new-stage"
            with patch.object(media.sys, "platform", "darwin"), \
                    patch.object(media.os, "getuid", return_value=501), \
                    patch.object(media, "SERVICE_RELAY_SOURCE", old_closure), \
                    patch.object(media, "fetch_relay_sources") as fetch:
                with self.assertRaisesRegex(ValueError, "guest and pinned relay engine"):
                    media.prepare(stage, "service", Path("/synthetic/image.tar"), "a" * 64,
                                  live_image_digest="sha256:" + "b" * 64)
                fetch.assert_not_called()
            self.assertFalse(stage.exists())

    def test_service_preflight_passes_only_the_pinned_predecessor_digest(self):
        image = "sha256:" + "b" * 64

        def control(digest):
            output = io.BytesIO()
            manifest = json.dumps({
                "kind": "member-worker-service-v1", "operation": "service", "imageDigest": digest,
            }).encode()
            with tarfile.open(fileobj=output, mode="w") as archive:
                entry = tarfile.TarInfo("manifest.json")
                entry.size = len(manifest)
                archive.addfile(entry, io.BytesIO(manifest))
            return output.getvalue()

        active = control(image)
        installer = {
            "CONTRACT": "member-worker-service-v1",
            "LIMITS": {"control.iso": len(active)},
            "Refused": RuntimeError,
            "production_pins": lambda: {"control.iso": hashlib.sha256(active).hexdigest()},
        }
        args = ["/synthetic/stage", "--inputs", "/synthetic/image.tar", "--inputs-sha256", "a" * 64,
                "--predecessor-control-stdin", "--owner-copilot"]
        with patch.object(service_media, "runpy") as loader:
            loader.run_path.return_value = installer
            with self.assertRaisesRegex(ValueError, "does not match the predecessor installer pin"):
                service_media.main(args, io.BytesIO(control("sha256:" + "c" * 64)))
            loader.run_path.assert_called_once_with(
                str(Path(__file__).with_name("member-worker-install.py")))
            composer = MagicMock()
            loader.run_path.side_effect = [installer, {"prepare": composer}]
            service_media.main(args, io.BytesIO(active))
            composer.assert_called_once_with(
                Path("/synthetic/stage"), "service", Path("/synthetic/image.tar"), "a" * 64,
                image_digest=None, copilot_control_proof=False, owner_copilot=True,
                live_image_digest=image,
            )

    def test_service_preflight_uses_the_admitted_target_for_a_fresh_install(self):
        image = "sha256:" + "b" * 64
        args = ["/synthetic/stage", "--inputs", "/synthetic/image.tar", "--inputs-sha256", "a" * 64,
                "--fresh-install", "--image-digest", image]
        with patch.object(service_media, "runpy") as loader:
            composer = MagicMock()
            loader.run_path.return_value = {"prepare": composer}
            service_media.main(args, None)
            loader.run_path.assert_called_once_with(str(Path(__file__).with_name("member-worker-media.py")))
            composer.assert_called_once_with(
                Path("/synthetic/stage"), "service", Path("/synthetic/image.tar"), "a" * 64,
                image_digest=image, copilot_control_proof=False, owner_copilot=False,
                live_image_digest=image,
            )

    def test_production_composition_admits_manifest_and_refuses_image_or_profile_override(self):
        sources = {name: "pass\n" for name in prepare.RELAY_FILES}
        sources["member_worker_relay.py"] = Path(__file__).with_name("member_worker_relay.py").read_text()
        admitted = {
            "image": "docker.io/library/grogu-runtime@sha256:8884fda9e7d483da2689fd95cf1553e43d9da2863cbb908e8b7869cc72386aba",
            "seccomp": "/var/lib/grogu-worker/seccomp.json",
            "seccompSha256": "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406",
        }
        self.assertEqual(prepare.production_relay_pins(sources), admitted)
        original_relay = sources["member_worker_relay.py"]
        for flag in (True, False, 1, "true"):
            candidate = {**admitted, "copilotControlProof": flag}
            sources["member_worker_relay.py"] = "PRODUCTION_PINS = " + repr(candidate) + "\n"
            if flag is True:
                self.assertEqual(prepare.production_relay_pins(sources), candidate)
            else:
                with self.assertRaisesRegex(ValueError, "remains disabled"):
                    prepare.production_relay_pins(sources)
        sources["member_worker_relay.py"] = original_relay
        loader = SimpleNamespace(util=SimpleNamespace(
            spec_from_file_location=lambda *args: SimpleNamespace(
                loader=SimpleNamespace(exec_module=lambda module: None)),
            module_from_spec=lambda spec: prepare,
        ))
        for image_digest, changed_profile, refusal in (
            (None, False, None),
            ("sha256:3e96df7a42deb5c78fc78b7e560ab364be65acb8785bba0cb2380ff2002b61ba",
             False, "cannot replace the relay owner's admitted image"),
            (None, True, "differs from the admitted ordinary seccomp profile"),
        ):
            with self.subTest(image=image_digest, profile=changed_profile), \
                    tempfile.TemporaryDirectory() as directory:
                directory = Path(directory).resolve()
                stage = directory / "new-stage"
                inputs = directory / "image.tar"
                with tarfile.open(inputs, "w") as archive:
                    entry = tarfile.TarInfo("index.json")
                    entry.size = 2
                    archive.addfile(entry, io.BytesIO(b"{}"))
                inputs.chmod(0o600)
                selected_sources = dict(sources)
                if changed_profile:
                    selected_sources["member_worker_relay.py"] = (
                        "PRODUCTION_PINS = " + repr({**admitted, "seccompSha256": "a" * 64}) + "\n")
                with patch.object(media.sys, "platform", "darwin"), \
                        patch.object(media, "importlib", loader), \
                        matching_service_engine_pin(), \
                        patch.object(media, "fetch_relay_sources", return_value=selected_sources), \
                        patch.object(prepare, "prepare",
                                     side_effect=RuntimeError("Native preparation boundary unavailable.")) as native, \
                        patch.object(media.urllib.request, "urlopen") as network, \
                        patch.object(media.subprocess, "run") as process:
                    if refusal is None:
                        with self.assertRaisesRegex(RuntimeError, "Native preparation boundary unavailable"):
                            media.prepare(stage, "service", inputs, media.digest(inputs),
                                          live_image_digest="sha256:" + "b" * 64)
                        native.assert_called_once_with(stage, production=True)
                    else:
                        with self.assertRaisesRegex(ValueError, refusal):
                            media.prepare(stage, "service", inputs, media.digest(inputs),
                                          image_digest=image_digest, live_image_digest="sha256:" + "b" * 64)
                        native.assert_not_called()
                    network.assert_not_called()
                    process.assert_not_called()
                self.assertFalse(stage.exists())

    def test_owner_service_oci_verifier_loads_without_operator_python_path(self):
        with tempfile.TemporaryDirectory() as directory:
            script = """
import importlib.util
import sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("media", sys.argv[1])
media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media)
try:
    media.verify_owner_service_oci(Path(sys.argv[2]), "sha256:" + "a" * 64)
except FileNotFoundError:
    pass
else:
    raise AssertionError("Expected OCI inspection to reject the missing archive")
"""
            subprocess.run([sys.executable, "-B", "-I", "-S", "-c", script, media.__file__,
                            str(Path(directory) / "absent.tar")], check=True, timeout=10)

    def test_service_copilot_composition_refuses_unqualified_archive_before_source_fetch(self):
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve() / "new-stage"
            with patch.object(media.sys, "platform", "darwin"), \
                    patch.object(media, "OWNER_SERVICE_OCI", ("sha256:" + "b" * 64, "c" * 64)), \
                    patch.object(media, "fetch_relay_sources") as fetch:
                with self.assertRaisesRegex(ValueError, "exact qualified OCI archive"):
                    media.prepare(stage, "service", Path("/synthetic/image.tar"), "a" * 64,
                                  copilot_control_proof=True, live_image_digest="sha256:" + "b" * 64)
                with self.assertRaisesRegex(ValueError, "exact qualified OCI archive"):
                    media.prepare(stage, "service", Path("/synthetic/image.tar"), "a" * 64,
                                  owner_copilot=True, live_image_digest="sha256:" + "b" * 64)
                with self.assertRaisesRegex(ValueError, "only for service media"):
                    media.prepare(stage, "relay-proof", Path("/synthetic/image.tar"), "c" * 64,
                                  owner_copilot=True)
            fetch.assert_not_called()
            self.assertFalse(stage.exists())

    def test_acknowledged_clock_start_failure_refuses_readiness_and_settles(self):
        hello = {"version": "member-worker-boot-v1", "op": "hello",
                 "bootId": "11111111-1111-4111-8111-111111111111"}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns"), \
                patch.object(control.time, "time_ns", return_value=1796000000000000050), \
                patch.object(control.threading.Thread, "start", side_effect=RuntimeError("synthetic capacity")), \
                patch.object(control, "STOP_EXECUTION", threading.Event()):
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": 1796000000000000000}
            boot.reply(clock)
            with self.assertRaisesRegex(ValueError, "initialization could not start"):
                boot.reply_sent(clock)
            ready = {**hello, "op": "ready", "guestBootId": ack["guestBootId"], "control": False}
            with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                boot.reply(ready)
            self.assertIs(boot.shutdown(), True)

    def test_guest_shutdown_reports_where_cleanup_stalls(self):
        boot = control.GuestBoot({})
        boot.cleanup_thread = SimpleNamespace(join=MagicMock(), is_alive=lambda: True)
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        try:
            with (patch.object(control.os, "open", side_effect=lambda *args: os.dup(write_fd)),
                  patch.object(control, "STOP_EXECUTION", threading.Event()),
                  redirect_stderr(io.StringIO())):
                self.assertIs(boot.shutdown(), False)
        finally:
            os.close(write_fd)
        self.assertEqual(os.read(read_fd, 1024).splitlines(), [
            b"GROGU_WORKER_SHUTDOWN:admission",
            b"GROGU_WORKER_SHUTDOWN:commands",
            b"GROGU_WORKER_SHUTDOWN:maintenance",
        ])

    def test_guest_boot_admits_owner_only_when_seed_and_control_agree(self):
        image = "sha256:" + "a" * 64
        image_ref = "docker.io/library/grogu-runtime@" + image
        live_ref = "docker.io/library/grogu-runtime@sha256:" + "d" * 64
        seccomp = "b" * 64
        for seed, media_owner, scenario in (
            (False, False, None), (True, False, "media"), (False, True, "media"),
            (True, True, None), (True, True, "import-error"), (True, True, "space-floor"),
            (True, True, "import-headroom"), (True, True, "retained-image"),
            (True, True, "recover-then-import"), (True, True, "no-reclaim"),
            (True, True, "unsettled-native-warmup"), (True, True, "member-files"),
        ):
            with self.subTest(seed=seed, media_owner=media_owner, scenario=scenario), \
                    tempfile.TemporaryDirectory() as directory:
                media_dir = Path(directory)
                # Match the admitted release archive size without materializing payload bytes.
                with (media_dir / "inputs.tar").open("wb") as archive:
                    archive.truncate(520357376)
                pins = {"image": image_ref, "seccompSha256": seccomp, "copilotControlProof": True}
                if seed:
                    pins["ownerCopilot"] = True
                boot = control.GuestBoot(pins)
                boot.phase = "initializing"
                boot.boot_id = "11111111-1111-4111-8111-111111111111"
                boot.sample = 1796000000000000000
                relay = MagicMock()
                engine = MagicMock()
                retained_container = scenario == "recover-then-import"
                old_image = b"docker.io/library/grogu-runtime@sha256:" + b"b" * 64
                refs = {live_ref.encode()}
                if retained_container:
                    refs.add(old_image)
                if scenario == "retained-image":
                    refs.add(image_ref.encode())

                def admit_engine(*_, prepare_image=None, **__):
                    nonlocal retained_container
                    retained_container = False
                    if prepare_image is not None:
                        prepare_image()
                    return engine

                create_engine = MagicMock(side_effect=admit_engine)
                def warm_runtime(is_current, _deadline):
                    self.assertTrue(is_current())
                    self.assertIsNone(boot.relay)
                    self.assertEqual(boot.phase, "initializing")
                    if scenario == "unsettled-native-warmup":
                        raise RuntimeError("Synthetic worker did not settle.")

                engine.warm_native_runtime.side_effect = warm_runtime
                modules = {
                    "member_worker_relay": SimpleNamespace(Relay=relay),
                    "member_worker_relay_engine": SimpleNamespace(Engine=create_engine),
                    "member_worker_relay_protocol": SimpleNamespace(Refused=RuntimeError),
                }
                def disk_usage(_):
                    if scenario == "space-floor":
                        return SimpleNamespace(free=16 * 1024**2)
                    if scenario == "no-reclaim" or old_image in refs:
                        return SimpleNamespace(free=551497728)
                    if scenario == "recover-then-import":
                        return SimpleNamespace(free=788792832)
                    if scenario in ("import-headroom", "retained-image"):
                        return SimpleNamespace(free=256 * 1024**2 + 1)
                    return SimpleNamespace(free=1024**3)

                def run(args, **_):
                    if scenario == "member-files" and args[:3] == ["mount", "-t", "virtiofs"]:
                        raise ValueError("Synthetic mount refusal.")
                    if args == control.ctr("images", "list", "--quiet"):
                        return 0, b"\n".join(sorted(refs))
                    if args == control.ctr("containers", "list", "--quiet") and retained_container:
                        return 0, b"interrupted-container\n"
                    if args == control.ctr("containers", "info", "interrupted-container"):
                        return 0, json.dumps({"Image": old_image.decode()}).encode()
                    if args[:8] == control.ctr("images", "rm", "--sync"):
                        refs.difference_update(ref.encode() for ref in args[8:])
                    return 0, b""

                def import_image(*_, **__):
                    if scenario == "import-error" or old_image in refs:
                        raise OSError(28, "private path")
                    return image_ref

                with patch.dict(sys.modules, modules), \
                        patch.object(control.shutil, "disk_usage", side_effect=disk_usage), \
                        patch.multiple(control, execute=MagicMock(side_effect=run),
                                       bootstrap=MagicMock(return_value=live_ref), IMAGE_DIGEST=image,
                                       member_files_requested=MagicMock(
                                           return_value=scenario == "member-files"),
                                       MEMBER_FILES_MOUNT=media_dir / "member-files",
                                       require_root_path=MagicMock(),
                                       native_network_requested=MagicMock(return_value=True),
                                       install_native_job_network=MagicMock(return_value="grogu-native-jobs"),
                                       COPILOT_CONTROL_PROOF=True, OWNER_COPILOT=media_owner,
                                       MEDIA=media_dir, EVIDENCE={"seccompSHA256": seccomp},
                                       inspect_service_oci=MagicMock(),
                                       import_runtime=MagicMock(side_effect=import_image)):
                    boot.initialize()
                    if scenario in ("space-floor", "import-headroom", "retained-image", "no-reclaim"):
                        control.import_runtime.assert_not_called()
                    if scenario in ("recover-then-import", "no-reclaim"):
                        self.assertEqual(refs, {live_ref.encode()})
                    if scenario == "member-files":
                        control.execute.assert_any_call(
                            ["mount", "-t", "virtiofs", "-o", "ro,nosuid,nodev,noexec", "grogu-member-files",
                             str(media_dir / "member-files")], seconds=10)
                if scenario in ("media", "import-error", "space-floor", "import-headroom", "no-reclaim",
                                "unsettled-native-warmup", "member-files"):
                    self.assertEqual(boot.phase, "failed")
                    relay.assert_not_called()
                    if scenario == "unsettled-native-warmup":
                        engine.warm_native_runtime.assert_called_once()
                    else:
                        engine.warm_native_runtime.assert_not_called()
                    if scenario == "member-files":
                        create_engine.assert_not_called()
                    ready = {"version": "member-worker-boot-v1", "op": "ready",
                             "bootId": boot.boot_id, "guestBootId": boot.guest_id, "control": False}
                    with patch.object(control.os, "geteuid", return_value=0):
                        result = boot.reply(ready)
                        self.assertIs(result["ready"], False)
                        self.assertEqual(result["failure"], {
                            "phase": {"media": "media", "member-files": "member-files",
                                      "unsettled-native-warmup": "engine"}.get(scenario, "image-import"),
                            "reason": "refused" if scenario in (
                                "media", "member-files", "unsettled-native-warmup")
                            else "no-space",
                        })
                        with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                            boot.reply({**ready, "control": True})
                else:
                    self.assertEqual(boot.phase, "ready")
                    self.assertEqual(boot.retained_images, frozenset({image_ref}))
                    self.assertTrue(boot.cleanup_due)
                    if media_owner:
                        engine.warm_native_runtime.assert_called_once()
                    else:
                        engine.warm_native_runtime.assert_not_called()
                    create_engine.assert_called_once()
                    self.assertEqual(create_engine.call_args.kwargs["native_network"],
                                     "grogu-native-jobs")
                    relay.assert_called_once_with(engine, copilot_proof=True,
                                                 workspace_open_receipt=control.report_workspace_open,
                                                 **({"sdk_idle": engine.sdk_idle,
                                                     "memory_admission": engine.memory_admission}
                                                    if seed else {}))

    def test_ready_maintenance_removes_old_image_with_active_workspaces_and_trims_root(self):
        current = "docker.io/library/grogu-runtime@sha256:" + "a" * 64
        old = "docker.io/library/grogu-runtime@sha256:" + "b" * 64
        other = "docker.io/library/other@sha256:" + "c" * 64
        live = "docker.io/library/grogu-runtime@sha256:" + "d" * 64
        refs = {current, live, old, other}
        boot = control.GuestBoot({"image": current})
        boot.retained_images = frozenset({current})
        boot.relay = SimpleNamespace(workspaces={"warm": object()})
        stored_image = old
        container_gone = False
        trims = []

        def run(args, **_):
            nonlocal container_gone
            if args[0] in ("systemd-tmpfiles", "apt-get"):
                return 0, b""
            if args == ["fstrim", "/"]:
                trims.append(args)
                return 0, b""
            if args[0] == "docker":
                self.assertIn(args[-1], {f"ancestor={old}", f"ancestor={live}"})
                return 0, b""
            self.assertEqual(args[1:5], ["--address", "/run/grogu/containerd.sock", "--namespace", "grogu"])
            if args[5:] == ["containers", "list", "--quiet"]:
                return 0, b"" if container_gone else b"stored-container\n"
            if args[5:] == ["containers", "info", "stored-container"]:
                if stored_image is None:
                    container_gone = True
                    return 1, b""
                return 0, json.dumps({"Image": stored_image}).encode()
            if args[5:] == ["images", "list", "--quiet"]:
                return 0, "\n".join(sorted(refs)).encode()
            self.assertEqual(args[5:8], ["images", "rm", "--sync"])
            refs.difference_update(args[8:])
            return 0, b""

        with patch.object(control, "execute", side_effect=run):
            boot.maintain()
            self.assertEqual(boot.cleanup_result, "busy")
            self.assertEqual(refs, {current, old, other})
            stored_image = None
            boot.maintain()
            self.assertEqual(boot.cleanup_result, "ok")
            self.assertTrue(container_gone)
            self.assertEqual(refs, {current, other})
            self.assertEqual(len(trims), 2)

    def test_installed_engine_reuse_repairs_owned_bytes_and_refuses_unknown_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory).resolve()
            archive_path, installed = directory / "engine.tgz", directory / "installed"
            with tarfile.open(archive_path, "w:gz") as archive:
                entry = tarfile.TarInfo("bin/engine")
                entry.mode, entry.size = 0o755, 3
                archive.addfile(entry, io.BytesIO(b"abc"))
            control.extract(archive_path, installed)
            original_lstat = Path.lstat

            def root_metadata(path, *args, **kwargs):
                info = original_lstat(path, *args, **kwargs)
                return SimpleNamespace(st_uid=0, st_mode=info.st_mode, st_nlink=info.st_nlink,
                                       st_size=info.st_size)

            with patch.object(Path, "lstat", root_metadata):
                control.extract(archive_path, installed, reuse=True)
                (installed / "bin").chmod(0o777)
                with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                    control.extract(archive_path, installed, reuse=True)
                self.assertEqual((installed / "bin").stat().st_mode & 0o777, 0o777)
                (installed / "bin").chmod(0o755)
                for damaged in (b"\0\0\0", b"a", b"abcd"):
                    (installed / "bin/engine").write_bytes(damaged)
                    control.extract(archive_path, installed, reuse=True)
                    self.assertEqual((installed / "bin/engine").read_bytes(), b"abc")
                    self.assertEqual((installed / "bin/engine").stat().st_mode & 0o777, 0o755)
                (installed / "bin/engine").write_bytes(b"xyz")
                (installed / "unexpected").write_bytes(b"unknown")
                with self.assertRaisesRegex(ValueError, "unknown paths"):
                    control.extract(archive_path, installed, reuse=True)
                self.assertTrue((installed / "unexpected").exists())
                self.assertEqual((installed / "bin/engine").read_bytes(), b"xyz")

    def test_production_payload_refuses_extra_links_and_actual_slot_overflow(self):
        limits = prepare.service_limits()
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve()
            stage.chmod(0o700)
            for name in limits:
                (stage / name).write_bytes(b"synthetic")
                (stage / name).chmod(0o600)
            self.assertEqual(set(media.service_payload(stage, limits)), set(limits))
            extra = stage / "prototype"
            extra.write_bytes(b"not an installer input")
            with self.assertRaisesRegex(ValueError, "exactly the installer's six inputs"):
                media.service_payload(stage, limits)
            extra.unlink()
            worker = stage / "worker"
            worker.unlink()
            worker.symlink_to(stage / "kernel")
            with self.assertRaisesRegex(ValueError, "without links"):
                media.service_payload(stage, limits)
            worker.unlink()
            worker.write_bytes(b"synthetic")
            worker.chmod(0o600)
            with (stage / "seed.iso").open("wb") as output:
                output.truncate(limits["seed.iso"] + 1)
            with self.assertRaisesRegex(ValueError, "installer slot: seed.iso"):
                media.service_payload(stage, limits)

    def test_health_request_and_response(self):
        host, guest = socket.socketpair()
        with host, guest:
            host.sendall(struct.pack("!I", len(health.REQUEST)) + health.REQUEST)
            health.handshake(guest)
            self.assertEqual(host.recv(256), struct.pack("!I", len(health.RESPONSE)) + health.RESPONSE)

    def test_refuse_length_before_body_read(self):
        for count in (0, 257, 0xFFFFFFFF):
            with self.subTest(count=count):
                host, guest = socket.socketpair()
                with host, guest:
                    host.sendall(struct.pack("!I", count))
                    with self.assertRaises(ValueError):
                        health.handshake(guest)

    def test_refuse_unknown_and_truncated_request(self):
        for data in (b"X" * len(health.REQUEST), b"x"):
            host, guest = socket.socketpair()
            with host, guest:
                host.sendall(struct.pack("!I", len(health.REQUEST)) + data)
                host.shutdown(socket.SHUT_WR)
                with self.assertRaises(ValueError):
                    health.handshake(guest)

    def test_deadline_does_not_reset_per_read(self):
        host, guest = socket.socketpair()
        with host, guest:
            host.sendall(b"\x00")
            with patch.object(health.time, "monotonic", side_effect=[0, 0, 6]):
                with self.assertRaises(TimeoutError):
                    health.handshake(guest)

    def test_seed_only_contains_trusted_probe(self):
        seed = prepare.seed_user_data("print('synthetic')")
        self.assertIn("      print('synthetic')", seed)
        self.assertIn("package_update: false", seed)
        self.assertIn("resize_rootfs: false", seed)
        control_seed = prepare.seed_user_data("print('synthetic')", "capacity", "a" * 64)
        self.assertIn("path: /usr/local/lib/member_worker_resources.py", control_seed)
        self.assertIn("path: /usr/local/lib/member-worker-guest.py", control_seed)

    def test_service_stop_keeps_engine_children_alive_during_grace(self):
        relay_sources = {
            name: Path(__file__).with_name(name).read_text() for name in prepare.RELAY_FILES
        }
        seed = prepare.seed_user_data("print('synthetic')", "service", "a" * 64,
                                      relay_sources, "c" * 40)
        unit = seed.split("  - path: /etc/systemd/system/grogu-member-runtime-v2.service\n", 1)[1]
        unit = unit.split("  - path:", 1)[0]
        modes = [line.strip() for line in unit.splitlines() if line.strip().startswith("KillMode=")]
        self.assertEqual(modes, ["KillMode=mixed"])
        self.assertIn("      TimeoutStopSec=15\n", unit)
        self.assertIn(" --record-service-exit\n", unit)

    def test_service_seed_changes_instance_identity_only_when_contents_change(self):
        relay_sources = {
            name: Path(__file__).with_name(name).read_text() for name in prepare.RELAY_FILES
        }
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory)
            identities = []
            bodies = []
            network_configs = []

            def compose(args, **_):
                seed = Path(args[-1])
                identities.append((seed / "meta-data").read_text())
                bodies.append((seed / "user-data").read_text())
                network_configs.append((seed / "network-config").read_text())
                Path(args[-2]).write_bytes(b"synthetic ISO")

            with patch.object(prepare.subprocess, "run", side_effect=compose):
                prepare.write_seed(stage)
                for manifest in ("a" * 64, "a" * 64, "b" * 64):
                    prepare.write_seed(stage, "service", manifest, relay_sources, "c" * 40)
                prepare.write_seed(stage, "service", "b" * 64, relay_sources, "c" * 40,
                                   copilot_control_proof=True)
                owner_image = "sha256:" + "d" * 64
                prepare.write_seed(stage, "service", "b" * 64, relay_sources, "c" * 40,
                                   owner_image=owner_image)
            self.assertEqual(network_configs[0], "version: 2\nethernets: {}\n")
            self.assertEqual(set(network_configs[1:]), {"version: 2\nethernets:\n  eth0:\n    dhcp4: true\n"})
            identities.pop(0)
            bodies.pop(0)
            self.assertEqual(identities[0], identities[1])
            self.assertNotEqual(identities[0], identities[2])
            self.assertNotEqual(identities[0], "instance-id: member-worker-service-v1\n")
            self.assertNotEqual(identities[2], identities[3])
            self.assertNotIn("SERVICE_PROOF_PINS = ", bodies[2])
            self.assertIn("SERVICE_PROOF_PINS = ", bodies[3])
            self.assertNotEqual(identities[3], identities[4])
            self.assertIn(f"docker.io/library/grogu-runtime@{owner_image}", bodies[4])
            self.assertIn("'ownerCopilot': True", bodies[4])

    def test_shared_policy_keeps_task_boundaries_without_workspace_memory_caps(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(resources, "CGROUP", Path(directory)):
            for name, trial, browser, tasks, shm in (
                ("grogu-relay-ordinary", False, False, "64", "64"),
                ("grogu-proof-default", False, False, "64", "64"),
                ("grogu-proof-capacity", True, False, "128", "32"),
                ("grogu-proof-browser", False, True, "1024", "64"),
            ):
                group = resources.create_leaf(name, capacity_trial=trial, browser=browser)
                self.assertEqual((group / "pids.max").read_text(), tasks)
                self.assertEqual((group / "memory.max").read_text(), "max")
                self.assertEqual((group / "memory.high").read_text(), "max")
                self.assertEqual((group / "memory.swap.max").read_text(), "0")
                args = resources.container_args(name, name, "fixture-image", Path("/fixture"),
                                                capacity_trial=trial, browser=browser)
                for flag in ("--pids-limit=" + tasks, "--shm-size=" + shm + "m",
                             "--network=none", "--read-only", "--cap-drop=ALL"):
                    self.assertIn(flag, args)
                self.assertFalse(any(arg.startswith("--memory") for arg in args))
            with self.assertRaises(ValueError):
                resources.create_leaf("grogu-relay-forbidden", capacity_trial=True)
            with self.assertRaises(ValueError):
                resources.create_leaf("grogu-relay-forbidden", browser=True)
            self.assertFalse((Path(directory) / "grogu-relay-forbidden").exists())
            with self.assertRaises(ValueError):
                resources.container_args("grogu-relay-forbidden", "grogu-proof-capacity",
                                         "fixture-image", Path("/fixture"), capacity_trial=True)

    def test_refuse_unsafe_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / "source.tar.gz"
            with tarfile.open(archive, "w:gz") as output:
                for name in ("README", "noble-server-cloudimg-arm64.img"):
                    entry = tarfile.TarInfo(name)
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "/etc/passwd"
                    output.addfile(entry)
            with self.assertRaises(ValueError):
                prepare.extract_root(archive, Path(directory) / "root.img")
            self.assertFalse((Path(directory) / "root.img").exists())

    def test_aggregate_admission_checks_semantic_kernel_io_limits(self):
        original_read = Path.read_text

        def read_device(path, *args, **kwargs):
            if path == Path("/sys/class/block/vda/dev"):
                return "253:0\n"
            return original_read(path, *args, **kwargs)

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(resources, "CGROUP", Path(directory)), \
                patch.object(Path, "read_text", new=read_device):
            group = Path(directory)
            for name, value in (("cpu.max", "100000 100000"),
                                ("memory.max", "max"), ("memory.high", "max"), ("memory.swap.max", "0")):
                (group / name).write_text(value)
            (group / "io.max").write_text("253:0 rbps=10485760 wbps=10485760\n")
            for name in ("memory.max", "memory.high"):
                with self.subTest(capped=name):
                    (group / name).write_text("1073741824")
                    with self.assertRaisesRegex(RuntimeError, "aggregate resource contract"):
                        resources.verify_aggregate()
                    (group / name).write_text("max")
            for record in (
                "253:0 rbps=10485760 wbps=10485760 riops=max wiops=max\n",
                "253:0 wiops=max wbps=10485760 riops=max rbps=10485760\n",
                "253:0 rbps=10485760 wbps=10485760\n",
            ):
                with self.subTest(record=record):
                    (group / "io.max").write_text(record)
                    resources.verify_aggregate()
            for record in (
                "",
                "253:0 rbps=max wbps=10485760",
                "253:0 rbps=10485760 wbps=20971520",
                "253:1 rbps=10485760 wbps=10485760",
                "253:0 rbps=10485760",
                "253:0 rbps=10485760 wbps=10485760 rbps=10485760",
                "253:0 rbps=10485760 wbps=10485760 riops=10 wiops=max",
                "253:0 rbps=10485760 wbps=10485760 unknown=max",
                "253:0 rbps=10485760 wbps=10485760 malformed",
                "253:0 rbps=10485760 wbps=10485760\n253:1 rbps=max wbps=max",
            ):
                with self.subTest(record=record):
                    (group / "io.max").write_text(record)
                    with self.assertRaisesRegex(RuntimeError, "backing-device I/O"):
                        resources.verify_aggregate()

    def test_bootstrap_materializes_admitted_seccomp_in_private_guest_custody(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            root, inputs = directory / "root", directory / "media"
            inputs.mkdir()
            profile = b'{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[]}\n'
            (inputs / "seccomp.json").write_bytes(profile)
            controllers = directory / "controllers"
            controllers.write_text("cpu memory pids io\n")
            disk_bytes = 64 * 1024**3
            filesystem_bytes = 8 * 1024**3

            def execute(args, **kwargs):
                nonlocal filesystem_bytes
                if args == ["resize2fs", "/dev/vda"]:
                    filesystem_bytes = disk_bytes
                return 0, {
                    "findmnt": b"/dev/vda\n", "blockdev": str(disk_bytes).encode(),
                }.get(args[0], b"")

            with patch.multiple(control, ROOT=root, MEDIA=inputs, EVIDENCE={},
                                OPERATOR_EPOCH=1795944128, MANIFEST_SHA="a" * 64, create=True):
                with patch.object(control.os, "geteuid", return_value=0), \
                        patch.object(control.os, "statvfs",
                                     side_effect=lambda _: SimpleNamespace(
                                         f_blocks=filesystem_bytes, f_frsize=1)), \
                        patch.object(control, "Path", side_effect=lambda value:
                                     controllers if value == "/sys/fs/cgroup/cgroup.controllers"
                                     else Path(value)), \
                        patch.object(control, "execute", side_effect=execute), \
                        patch.object(control, "verify_media"), \
                        patch.object(control, "install_browser_profile"), \
                        patch.object(control, "extract",
                                     side_effect=RuntimeError("Stop before engine installation.")), \
                        patch.dict(os.environ):
                    with self.assertRaisesRegex(RuntimeError, "Stop before engine installation"):
                        control.bootstrap()
                installed = root / "seccomp.json"
                self.assertEqual(installed.read_bytes(), profile)
                self.assertEqual(installed.stat().st_mode & 0o777, 0o600)
                self.assertEqual(installed.stat().st_uid, os.getuid())
                self.assertEqual(installed.stat().st_nlink, 1)
                self.assertEqual(control.EVIDENCE["seccompSHA256"], hashlib.sha256(profile).hexdigest())
                self.assertEqual(control.EVIDENCE["filesystemBytes"], disk_bytes)

    def test_refuse_unpinned_download(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(prepare.urllib.request, "urlopen", return_value=io.BytesIO(b"not Ubuntu")):
                with self.assertRaisesRegex(ValueError, "source pin"):
                    prepare.download(next(iter(prepare.PINS)), Path(directory) / "download")

    def test_control_media_refuses_links_traversal_and_expansion(self):
        for name, kind, size in (("../escape", tarfile.REGTYPE, 0),
                                 ("link", tarfile.SYMTYPE, 0),
                                 ("large", tarfile.REGTYPE, 5)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "input.tar"
                with tarfile.open(path, "w") as archive:
                    entry = tarfile.TarInfo(name)
                    entry.type, entry.size = kind, size
                    archive.addfile(entry, io.BytesIO(b"x" * size))
                with tarfile.open(path) as archive:
                    with self.assertRaises(ValueError):
                        media.safe_entries(archive, limit=4)
                with self.assertRaises(ValueError):
                    control.extract(path, Path(directory) / "output", limit=4)
                self.assertFalse((Path(directory) / "escape").exists())

    def test_docker_context_includes_all_local_copy_sources(self):
        recipe = Path(__file__).resolve().parents[1] / "member-runtime"
        tracked = subprocess.check_output(
            ["git", "ls-files", "-z", "--", "."], cwd=recipe, text=True
        ).split("\0")
        rules = []
        for line in (recipe / ".dockerignore").read_text().splitlines():
            rule = line.strip()
            if not rule or rule.startswith("#"):
                continue
            pattern = rule.removeprefix("!").strip("/")
            root = pattern.removesuffix("/**")
            # The recipe uses root exclusions, literal paths, and recursive suffixes.
            self.assertTrue(pattern == "*" or not any(c in root for c in "*?[]\\"),
                            f"Unsupported .dockerignore pattern: {rule}")
            rules.append((pattern, rule.startswith("!")))

        excluded = set()
        dockerfile = (recipe / "Dockerfile").read_text().replace("\\\n", " ")
        for line in dockerfile.splitlines():
            instruction = line.strip().split(maxsplit=1)
            if not instruction or instruction[0].upper() != "COPY":
                continue
            args = shlex.split(instruction[1])
            if any(arg.startswith("--from=") for arg in args):
                continue
            while args and args[0].startswith("--"):
                args.pop(0)
            self.assertGreaterEqual(len(args), 2, line)
            for source in args[:-1]:
                self.assertFalse(any(c in source for c in "*?[]$"), line)
                path = Path(source).as_posix().lstrip("/")
                files = [name for name in tracked if name == path or name.startswith(path + "/")]
                self.assertTrue(files, f"No tracked files for COPY source {source}")
                for name in {path, *files}:
                    parents = {name, *(str(parent) for parent in Path(name).parents)}
                    included = True
                    for pattern, allow in rules:
                        if (pattern == "*" or pattern in parents
                                or (pattern.endswith("/**")
                                    and name.startswith(pattern.removesuffix("**")))):
                            included = allow
                    if not included:
                        excluded.add(name)
        self.assertFalse(excluded, f"COPY paths excluded by .dockerignore: {sorted(excluded)}")

    def test_build_admits_canonical_recipe_but_refuses_unknown_files_before_inputs(self):
        recipe = Path(__file__).resolve().parents[1] / "member-runtime"
        host_only_tests = {
            "copilot-native-prompt-parity.test.mjs",
            "copilot-native-sparky.test.mjs",
            "send-path-invariants.test.mjs",
        }
        for unknown in (
            None, "unknown.mjs", "travel/unknown.mjs", "automations/unknown.mjs",
            "shopping/unknown.mjs", "system-admin/unknown.mjs",
        ):
            with self.subTest(unknown=unknown), tempfile.TemporaryDirectory() as directory:
                root, inputs = Path(directory) / "root", Path(directory) / "media"
                root.mkdir()
                inputs.mkdir()
                with tarfile.open(inputs / "recipe.tar", "w") as archive:
                    for source in sorted(recipe.iterdir()):
                        if (source.is_file() and source.name not in host_only_tests
                                or source.name in {"travel", "automations", "shopping", "system-admin"}):
                            archive.add(source, arcname=source.name)
                    if unknown:
                        archive.addfile(tarfile.TarInfo(unknown))
                with tarfile.open(inputs / "inputs.tar", "w"):
                    pass
                refusal = {
                    None: "image handoff has unknown artifact roots",
                    "unknown.mjs": "reviewed recipe has unknown or missing files",
                    "travel/unknown.mjs": "reviewed Travel plugin has unknown or missing files",
                    "automations/unknown.mjs": "reviewed Automations plugin has unknown or missing files",
                    "shopping/unknown.mjs": "reviewed Shopping plugin has unknown or missing files",
                    "system-admin/unknown.mjs": "reviewed System Admin plugin has unknown or missing files",
                }[unknown]
                with patch.multiple(control, ROOT=root, MEDIA=inputs, EVIDENCE={}):
                    with self.assertRaisesRegex(ValueError, refusal):
                        control.build()

    def test_control_result_has_bounded_report_and_artifact_frames(self):
        host, guest = socket.socketpair()
        control.END = time.monotonic() + 5
        with host, guest:
            report = {"ok": True, "operation": "bootstrap", "evidence": {}}
            control.send_result(guest, report)
            count = struct.unpack("!I", host.recv(4))[0]
            self.assertLessEqual(count, 65536)
            self.assertEqual(json.loads(host.recv(count)), report)
            self.assertEqual(host.recv(4), b"\0\0\0\0")
            with self.assertRaisesRegex(ValueError, "64 KiB"):
                control.send_result(guest, {"output": "x" * 65536})

    def test_producer_retains_harness_failure_in_the_bounded_control_report(self):
        partial = {"completed": False, "stage": {"name": "synthetic-control"}}

        def refused_harness(engine, evidence=None):
            target = {} if evidence is None else evidence
            target.update(partial)
            raise RuntimeError("not-ready")

        modules = {
            "member_worker_relay": SimpleNamespace(PRODUCTION_PINS=None),
            "member_worker_relay_engine": SimpleNamespace(
                Engine=lambda *_: SimpleNamespace(release=lambda: None)),
            "member_worker_relay_protocol": SimpleNamespace(Refused=RuntimeError),
            "member_worker_relay_proof": SimpleNamespace(run=refused_harness),
        }
        with patch.dict(sys.modules, modules), \
                patch.object(control, "RELAY_SOURCE_SHA256", {}, create=True), \
                patch.object(control, "RELAY_SOURCE_REVISION", "a" * 40, create=True), \
                patch.object(control, "EVIDENCE", {}), \
                patch.object(control, "sha", return_value="b" * 64):
            with self.assertRaisesRegex(ValueError, "Fixed relay proof refused: not-ready"):
                control.prove_relay("synthetic-image", None)
            self.assertEqual(control.EVIDENCE["relay"], partial)
            host, guest = socket.socketpair()
            control.END = time.monotonic() + 5
            with host, guest:
                control.send_result(guest, {"ok": False, "evidence": control.EVIDENCE})
                count = int.from_bytes(host.recv(4), "big")
                report = json.loads(host.recv(count))
                self.assertEqual(report["evidence"]["relay"], partial)

    def test_wrong_control_mode_cannot_be_seeded(self):
        with self.assertRaises(ValueError):
            prepare.seed_user_data("", "member-shell", "a" * 64)

    def test_relay_seed_refuses_unknown_source_and_combined_utf8_over_budget(self):
        sources = {name: "pass" for name in prepare.RELAY_FILES}
        with self.assertRaisesRegex(ValueError, "exact published source"):
            prepare.seed_user_data("", "relay-proof", "a" * 64,
                                   {"../escape.py": "pass"}, "b" * 40)
        with self.assertRaisesRegex(ValueError, "Only the fixed relay proof"):
            prepare.seed_user_data("", relay_sources=sources, relay_revision="b" * 40)
        sources = dict.fromkeys(sources, "\u20ac" * 21846)
        with self.assertRaisesRegex(ValueError, "combined code budget"):
            prepare.seed_user_data("", "relay-proof", "a" * 64, sources, "b" * 40)

    def test_relay_download_and_seed_preserve_engine_larger_than_64_kib(self):
        engine = "member_worker_relay_engine.py"
        sources = dict.fromkeys(prepare.RELAY_FILES, b"# synthetic relay\n")
        sources[engine] = "# \u20ac\n".encode() * 12000
        resource = Path(media.__file__).with_name("member_worker_resources.py")
        pins = {name: hashlib.sha256(source).hexdigest() for name, source in sources.items()}
        pins[resource.name] = hashlib.sha256(resource.read_bytes()).hexdigest()

        def download(request, *, timeout):
            return io.BytesIO(sources[request.full_url.rsplit("/", 1)[1]])

        with patch.object(media.urllib.request, "urlopen", side_effect=download):
            fetched = media.fetch_relay_sources(prepare, "a" * 40, pins)
        self.assertEqual(fetched[engine].encode(), sources[engine])
        seed = prepare.seed_user_data("", "relay-proof", "b" * 64, fetched, "a" * 40)
        _, _, labels = seed.partition(f"path: /usr/local/lib/{engine}\n")
        _, _, content = labels.partition("content: ")
        self.assertEqual(base64.b64decode(content.splitlines()[0]), sources[engine])

    def test_relay_download_refuses_changed_source_before_seeding(self):
        with tempfile.TemporaryDirectory() as directory:
            resource = Path(directory) / "member_worker_resources.py"
            resource.write_bytes(b"synthetic resource owner\n")
            pins = {name: hashlib.sha256(b"pinned source\n").hexdigest()
                    for name in prepare.RELAY_FILES}
            pins[resource.name] = hashlib.sha256(resource.read_bytes()).hexdigest()
            with patch.object(media, "__file__", str(Path(directory) / "member-worker-media.py")):
                with patch.object(media.urllib.request, "urlopen",
                                  return_value=io.BytesIO(b"changed source\n")):
                    with self.assertRaisesRegex(ValueError, "byte/digest contract"):
                        media.fetch_relay_sources(prepare, "a" * 40, pins)

    def test_plan_export_refuses_failed_or_active_guest_result(self):
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve()
            report = stage / "control-report.json"
            report.write_text(json.dumps({"ok": False, "operation": "apt-plan",
                                          "evidence": {"aptPlan": "not a successful plan"}}))
            report.chmod(0o600)
            with self.assertRaisesRegex(ValueError, "did not complete APT"):
                media.export_plan(stage)
            self.assertFalse((stage / "apt-plan.txt").exists())
            report.write_text(json.dumps({"ok": True, "operation": "apt-plan",
                                          "evidence": {"aptPlan": "bounded synthetic plan\n"}}))
            (stage / "run").mkdir()
            with self.assertRaisesRegex(ValueError, "settled bounded APT"):
                media.export_plan(stage)
            (stage / "run").rmdir()
            media.export_plan(stage)
            self.assertEqual((stage / "apt-plan.txt").read_text(), "bounded synthetic plan\n")
            self.assertEqual((stage / "apt-plan.txt").stat().st_mode & 0o777, 0o600)

    def test_oci_import_refuses_changed_blob_and_outside_descriptor(self):
        with tempfile.TemporaryDirectory() as directory:
            layout = Path(directory) / "layout"
            blobs = layout / "blobs/sha256"
            blobs.mkdir(parents=True)
            config = b'{"architecture":"arm64","os":"linux"}'
            config_sha = hashlib.sha256(config).hexdigest()
            (blobs / config_sha).write_bytes(config)
            manifest = json.dumps({"config": {"digest": "sha256:" + config_sha,
                                              "size": len(config)}, "layers": []}).encode()
            manifest_sha = hashlib.sha256(manifest).hexdigest()
            (blobs / manifest_sha).write_bytes(manifest)
            (layout / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')
            (layout / "index.json").write_text(json.dumps({"manifests": [
                {"digest": "sha256:" + manifest_sha, "size": len(manifest),
                 "platform": {"os": "linux", "architecture": "arm64"}}
            ]}))
            self.assertEqual(control.inspect_oci(layout, "sha256:" + manifest_sha)[0],
                             "sha256:" + manifest_sha)
            archive_path = Path(directory) / "control-inputs.tar"

            def archive_layout():
                with tarfile.open(archive_path, "w") as archive:
                    for entry in layout.iterdir():
                        archive.add(entry, arcname=entry.name)

            archive_layout()
            self.assertEqual(control.inspect_service_oci(archive_path, "sha256:" + manifest_sha)[0],
                             "sha256:" + manifest_sha)
            media.verify_owner_service_oci(archive_path, "sha256:" + manifest_sha)
            with self.assertRaisesRegex(ValueError, "The base digest changed"):
                control.inspect_oci(layout, "sha256:" + config_sha)
            (blobs / config_sha).write_bytes(config + b"changed")
            with self.assertRaisesRegex(ValueError, "OCI content digest mismatch"):
                control.inspect_oci(layout, "sha256:" + manifest_sha)
            archive_layout()
            with self.assertRaisesRegex(ValueError, "OCI content digest mismatch"):
                control.inspect_service_oci(archive_path, "sha256:" + manifest_sha)
            (blobs / config_sha).write_bytes(config)
            (Path(directory) / "outside.json").write_bytes(config)
            manifest = json.dumps({"config": {"digest": "sha256:../../../outside.json",
                                              "size": len(config)}, "layers": []}).encode()
            manifest_sha = hashlib.sha256(manifest).hexdigest()
            (blobs / manifest_sha).write_bytes(manifest)
            (layout / "index.json").write_text(json.dumps({"manifests": [
                {"digest": "sha256:" + manifest_sha, "size": len(manifest),
                 "platform": {"os": "linux", "architecture": "arm64"}}
            ]}))
            with self.assertRaisesRegex(ValueError, "unsafe digest"):
                control.inspect_oci(layout, "sha256:" + manifest_sha)


def boot_probe(stage, control_mode=False):
    """Operator-only live proof. Every child must exit and release its private run."""
    if sys.platform != "darwin" or os.getuid() == 0 or not stage.is_absolute():
        raise ValueError("Use an absolute prepared stage on the native operator Mac.")
    binary = stage / "member-worker"

    def run(label, seconds, expected, interrupt=None, before_boot=False, inputs=stage):
        started = time.monotonic()
        process = subprocess.Popen(
            [str(binary), str(inputs), str(seconds)] + (["--control", "bootstrap"] if control_mode else []),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        prefix = b""
        try:
            if interrupt is not None:
                if before_boot:
                    end = time.monotonic() + 20
                    while not (inputs / "run/disk.img").exists():
                        if process.poll() is not None or time.monotonic() >= end:
                            raise RuntimeError("The reservation phase did not start.")
                        time.sleep(0.01)
                else:
                    with selectors.DefaultSelector() as selector:
                        selector.register(process.stdout, selectors.EVENT_READ)
                        if not selector.select(timeout=30):
                            raise RuntimeError("The boot configuration did not arrive.")
                    prefix = process.stdout.readline()
                    if b"sparse=true nic=0 shares=0" not in prefix:
                        raise RuntimeError("The boot configuration is not isolated.")
                    info = (inputs / "run/disk.img").stat()
                    if info.st_size != prepare.WORKER_DISK_BYTES or info.st_blocks * 512 >= info.st_size:
                        raise RuntimeError("The launched disk does not have the expected sparse capacity.")
                process.send_signal(interrupt)
            output, errors = process.communicate(timeout=seconds + 40)
        except BaseException:
            if process.poll() is None:
                process.send_signal(signal.SIGTERM)
                process.communicate(timeout=10)
            raise
        output = prefix + output
        if process.returncode != expected or (inputs / "run").exists():
            raise RuntimeError(f"{label} failed ({process.returncode}): {errors[-2000:]!r}")
        if len(output) > 2048 or len(errors) > 20 * 1024:
            raise RuntimeError("The prototype returned unbounded output.")
        success = b"Bounded trusted guest operation passed." if control_mode else b"Bounded Noble virtio handshake passed."
        if expected == 0 and success not in output:
            raise RuntimeError("The guest handshake is missing.")
        report = inputs / "control-report.json"
        if control_mode and expected == 0:
            data = json.loads(report.read_text())
            if data["ok"] is not True or data["operation"] != "bootstrap":
                raise RuntimeError("The trusted bootstrap report did not pass.")
            report.unlink()
        elif control_mode and report.exists():
            raise RuntimeError("An interrupted operation retained a success-shaped report.")
        print(f"{label}: exit={expected} runRemoved=true wallSeconds={time.monotonic() - started:.2f}")

    run("offline trusted bootstrap" if control_mode else "offline boot/handshake", 90, 0)
    run("boot deadline", 1, 124)
    run("SIGTERM during boot", 90, 143, interrupt=signal.SIGTERM)
    run("SIGINT during reservation", 90, 130, interrupt=signal.SIGINT, before_boot=True)
    failure = stage / "failure-inputs"
    failure.mkdir(mode=0o700)
    try:
        names = ["root.img", "kernel", "initrd", "seed.iso"]
        if control_mode:
            names += ["control.iso", "control.sha256"]
        for name in names:
            path = failure / name
            path.write_bytes(b"invalid synthetic boot artifact\n")
            path.chmod(0o600)
        run("invalid boot inputs", 90, 69, inputs=failure)
    finally:
        if (failure / "run").exists():
            raise RuntimeError("Failed boot retained custody. Inspect failure-inputs/run before cleanup.")
        for name in names:
            (failure / name).unlink()
        failure.rmdir()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] in ("--boot-probe", "--control-probe"):
        boot_probe(Path(sys.argv[2]), control_mode=sys.argv[1] == "--control-probe")
    else:
        unittest.main()
