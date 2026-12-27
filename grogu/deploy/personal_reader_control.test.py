from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import plistlib
import socket
import sqlite3
import subprocess
import tempfile
from threading import Event
import unittest
from unittest.mock import patch
from uuid import uuid4

import personal_reader_control as control


class CalendarAuthorizationStatusTest(unittest.TestCase):
    def test_only_exact_live_reader_status_is_reported_after_retirement(self):
        for scenario in ("success", "wrong-peer", "extra-output", "unknown-status", "wrong-job", "bootout-fails"):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary) / "probe"
                peer = socket.socket(socket.AF_UNIX)
                state = "absent"
                pid = 1234
                commands = []

                def launchctl(action, *args):
                    nonlocal state
                    commands.append(action)
                    stdout, status = b"", 0
                    if action == "print":
                        if state == "absent":
                            status = 113
                        else:
                            path = os.fsencode(root / "launch.plist")
                            job_pid = pid + 1 if scenario == "wrong-job" else pid
                            stdout = b"\tpath = %s\n\tpid = %d\n" % (path, job_pid)
                    elif action == "bootstrap":
                        self.assertEqual(args, ("gui/501", str(root / "launch.plist")))
                        self.assertEqual(plistlib.loads((root / "launch.plist").read_bytes()), {
                            "Label": "ai.grogu.calendar-status",
                            "ProgramArguments": [
                                "/Library/PrivilegedHelperTools/ai.grogu.personal-reader",
                                "--calendar-authorization-status",
                            ],
                        })
                        state = "loaded"
                    elif action == "kickstart":
                        peer.connect(str(root / "result"))
                        peer.sendall({
                            "extra-output": b"\x02!", "unknown-status": b"\xff",
                        }.get(scenario, b"\x02"))
                        stdout = b"1234\n"
                    elif action == "bootout":
                        if scenario == "bootout-fails":
                            status = 1
                        else:
                            state = "absent"
                    else:
                        self.fail(f"unexpected launchctl action {action}")
                    return subprocess.CompletedProcess(args, status, stdout)

                def verify_peer(_connection, actual_pid):
                    self.assertEqual(actual_pid, pid)
                    if scenario == "wrong-peer":
                        raise control.Refused

                def signal_probe(actual_pid, signal):
                    self.assertEqual((actual_pid, signal, state), (pid, 0, "absent"))
                    raise ProcessLookupError

                with (
                    peer,
                    patch.object(control, "status_launchctl", side_effect=launchctl),
                    patch.object(control, "verify_status_peer", side_effect=verify_peer),
                    patch.object(control.os, "kill", side_effect=signal_probe),
                ):
                    if scenario == "success":
                        self.assertEqual(control.calendar_authorization_status(root, lambda: True), "fullAccess")
                        self.assertFalse(root.exists())
                    else:
                        with self.assertRaises(control.Refused):
                            control.calendar_authorization_status(root, lambda: True)
                        uncleared = scenario in ("wrong-job", "bootout-fails")
                        self.assertEqual(root.is_dir(), uncleared)
                        if uncleared:
                            self.assertEqual((root / "pid").read_text(), "1234\n")
                    self.assertEqual("bootout" in commands, scenario != "wrong-job")


class Reader:
    def __init__(self, manifest):
        self.manifest = manifest
        self.login = True
        self.occupied = False
        self.launches = []
        self.launch_ok = True
        self.stop_ok = True
        self.stops = 0

    def current_login(self):
        return self.login

    def clear(self):
        return not self.occupied

    def launch(self):
        self.launches.append(json.loads(self.manifest.read_bytes()))
        return self.launch_ok

    def stop(self):
        self.stops += 1
        return self.stop_ok

    def clear_stale(self, binding):
        return False


class MacReaderStopTest(unittest.TestCase):
    def test_stop_waits_for_service_release_after_bootout(self):
        reader = control.MacReader(Path("/nonexistent"))
        checks = iter([False, False, True])
        reader.absent = lambda: False
        reader.launchctl = lambda *args: 0
        reader.clear = lambda: next(checks)
        self.assertTrue(reader.stop(settle_s=1))

    def test_stop_stays_uncertain_when_release_never_settles(self):
        reader = control.MacReader(Path("/nonexistent"))
        reader.absent = lambda: False
        reader.launchctl = lambda *args: 0
        reader.clear = lambda: False
        self.assertFalse(reader.stop(settle_s=0.2))


class ReaderControlTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.directory = Path(directory)
        self.manifest = self.directory / "manifest.json"
        self.reader = Reader(self.manifest)
        self.clock = 10_000
        self.caller = True
        self.config = {
            "profileId": "owner-profile", "sessionId": "a" * 64, "runtimeUid": 502,
            "readerTls": {"ca": "/test/ca", "cert": "/test/cert", "key": "/test/key"},
            "connectors": [
                {
                    "connectionId": "calendar", "registrationGeneration": "calendar-generation",
                    "enabled": True, "provider": {
                        "mode": "apple-calendar", "command": "/test/calendar",
                        "stateDir": "/test/state", "env": {}, "selectedCalendarIds": ["synthetic"],
                    },
                },
                {
                    "connectionId": "messages", "registrationGeneration": "messages-generation",
                    "enabled": True, "provider": {
                        "mode": "seaglass-native-one-shot-v1", "stateDir": "/test/state",
                    },
                },
            ],
        }
        # Test on an unprivileged host without relaxing the production root-file check.
        self.enterContext(patch.object(
            control, "trusted_file", side_effect=lambda file, _mode: file.read_bytes(),
        ))

    def binding(self, connector="calendar", **fields):
        return {
            "profileId": "owner-profile", "sessionId": "a" * 64,
            "connectionId": connector, "registrationGeneration": f"{connector}-generation",
            "generation": str(uuid4()), "runId": str(uuid4()), **fields,
        }

    def scheduled(self):
        registration = {
            "kind": "scheduled-calendar", "profileId": "owner-profile",
            "automationId": str(uuid4()), "definitionRevision": 3,
            "connectionId": "calendar", "connectionGeneration": "calendar-generation",
            "policyId": "reviewed-calendar-policy", "epoch": str(uuid4()),
        }
        self.config["scheduledCalendar"] = {
            **registration, "enabled": True,
            "provider": self.config["connectors"][0]["provider"],
        }
        return {
            **registration, "scheduledAtMs": 1_800_000_000_000,
            "runId": str(uuid4()), "generation": str(uuid4()),
        }

    def status(self, binding):
        return self.call("status", {
            key: value for key, value in binding.items()
            if key not in ("runId", "generation", "scheduledAtMs")
        })

    def call(self, action, binding):
        (self.directory / "host.json").write_text(json.dumps(self.config))
        return self.invoke(action, binding)

    def invoke(self, action, binding):
        return control.control(
            json.dumps({"action": action, "binding": binding}).encode(),
            self.directory, lambda _config: self.caller, self.reader, lambda: self.clock,
        )

    def test_exact_manifest_single_slot_rate_and_single_use_across_invocations(self):
        first = self.binding()
        second = self.binding("messages")
        self.assertEqual(self.call("admit", first), {"status": "launched", "binding": first})
        published = self.reader.launches[0]
        self.assertEqual(published["port"], 18792)
        self.assertEqual(published["serviceUid"], 501)
        self.assertEqual(published["binding"], {
            "profileId": first["profileId"], "connectionId": first["connectionId"],
            "generation": first["generation"], "runId": first["runId"],
        })
        self.assertEqual(self.call("admit", second), {"status": "unavailable"})
        self.assertEqual(self.call("retire", first), {"status": "retired", "binding": first})
        self.assertFalse(self.manifest.exists())
        self.assertEqual(self.call("admit", second), {"status": "unavailable"})
        self.clock += 1000
        self.assertEqual(self.call("admit", {**first, "generation": str(uuid4())})["status"], "unavailable")
        self.assertEqual(self.call("admit", {**second, "generation": first["generation"]})["status"], "unavailable")
        self.assertEqual(self.call("admit", second), {"status": "launched", "binding": second})
        self.config["connectors"][1]["enabled"] = False
        self.assertEqual(self.call("retire", second), {"status": "retired", "binding": second})
        self.assertEqual(self.reader.stops, 2)

    def test_status_never_launches_and_denies_disabled_wrong_or_stale_bindings(self):
        binding = self.binding()
        self.assertEqual(self.status(binding), {"status": "connected"})
        for fields in (
            {"profileId": "other"}, {"sessionId": "b" * 64},
            {"registrationGeneration": "stale"}, {"connectionId": "unknown"},
        ):
            self.assertEqual(self.call("admit", {**binding, **fields}), {"status": "unavailable"})
        self.reader.login = False
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.reader.login = True
        self.caller = False
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.caller = True
        self.config["connectors"][0]["enabled"] = False
        self.assertEqual(self.status(binding), {"status": "unavailable"})
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.assertEqual(self.reader.launches, [])
        self.assertEqual(self.reader.stops, 0)

    def test_native_messages_registration_publishes_no_command_or_source_overrides(self):
        registration = self.config["connectors"][1]
        provider = {"mode": "seaglass-native-one-shot-v1", "stateDir": "/fixtures/native-state"}
        binding = self.binding("messages")
        for extra in (
            {"command": "/fixtures/other"}, {"args": ["extra"]},
            {"env": {}}, {"chatDbSource": "/fixtures/other"},
        ):
            registration["provider"] = {**provider, **extra}
            with self.assertRaises(control.Refused):
                self.call("admit", binding)
        self.assertEqual(self.reader.launches, [])
        registration["provider"] = provider
        registration["enabled"] = False
        self.assertEqual(self.status(binding), {"status": "unavailable"})
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.assertFalse(self.manifest.exists())
        self.assertEqual(self.reader.launches, [])
        registration["enabled"] = True
        self.assertEqual(self.call("admit", binding), {"status": "launched", "binding": binding})
        self.assertEqual(self.reader.launches[0]["provider"], provider)

    def test_fixed_messages_does_not_fall_back_to_legacy_mcp(self):
        registration = self.config["connectors"][1]
        binding = self.binding("messages")
        self.assertEqual(self.call("admit", binding)["status"], "launched")
        registration["provider"] = {
            "mode": "seaglass-messages-only", "command": "/test/messages",
            "stateDir": "/test/state", "env": {}, "chatDbSource": "/test/messages-db",
        }
        self.assertEqual(self.status(binding), {"status": "unavailable"})
        self.assertEqual(self.call("retire", binding)["status"], "retired")
        self.clock += 1000
        self.assertEqual(self.call("admit", self.binding("messages"))["status"], "unavailable")
        self.assertEqual(len(self.reader.launches), 1)

    def test_calendar_only_registration_needs_no_messages_provider(self):
        self.config["connectors"].pop()
        binding = self.binding()
        self.assertEqual(self.status(binding), {"status": "connected"})
        self.assertEqual(self.status(self.binding("messages")), {"status": "unavailable"})
        self.assertEqual(self.reader.launches, [])
        self.assertEqual(self.call("admit", binding), {"status": "launched", "binding": binding})
        self.assertEqual(self.call("retire", binding), {"status": "retired", "binding": binding})

    def test_post_launch_status_confirms_only_the_current_registration(self):
        binding = self.binding()
        self.assertEqual(self.call("admit", binding)["status"], "launched")
        self.assertEqual(self.status(binding), {"status": "connected"})
        self.assertEqual(self.status(self.binding("messages")), {"status": "unavailable"})
        self.reader.login = False
        self.assertEqual(self.status(binding), {"status": "unavailable"})
        self.reader.login = True
        self.config["connectors"][0]["enabled"] = False
        self.assertEqual(self.status(binding), {"status": "unavailable"})
        self.assertEqual(len(self.reader.launches), 1)
        self.assertEqual(self.call("retire", binding)["status"], "retired")

    def test_retire_fences_delayed_admit_without_touching_unrelated_listener(self):
        binding = self.binding()
        self.reader.occupied = True
        self.assertEqual(self.call("admit", self.binding("messages")), {"status": "unavailable"})
        self.assertEqual(self.call("retire", binding), {"status": "retired", "binding": binding})
        self.reader.occupied = False
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.assertEqual(self.reader.launches, [])
        self.assertEqual(self.reader.stops, 0)

    def test_failed_manifest_cannot_launch_and_can_be_settled(self):
        binding = self.binding()
        with patch.object(control.os, "replace", side_effect=OSError):
            with self.assertRaises(OSError):
                self.call("admit", binding)
        self.assertEqual(self.reader.launches, [])
        self.assertEqual(self.call("admit", self.binding("messages")), {"status": "unavailable"})
        self.assertEqual(self.call("retire", binding), {"status": "retired", "binding": binding})
        self.assertEqual(self.reader.stops, 0)

    def test_retirement_waits_for_in_flight_launch_before_stopping(self):
        binding = self.binding()
        (self.directory / "host.json").write_text(json.dumps(self.config))
        starting, retire_requested, proceed = Event(), Event(), Event()
        launch = self.reader.launch

        def delayed_launch():
            starting.set()
            if not proceed.wait(2):
                raise TimeoutError
            return launch()

        def retire():
            retire_requested.set()
            return self.invoke("retire", binding)

        with patch.object(self.reader, "launch", side_effect=delayed_launch):
            with ThreadPoolExecutor(2) as pool:
                pending = pool.submit(self.invoke, "admit", binding)
                try:
                    self.assertTrue(starting.wait(2))
                    retiring = pool.submit(retire)
                    self.assertTrue(retire_requested.wait(2))
                finally:
                    proceed.set()
                self.assertEqual(pending.result()["status"], "launched")
                self.assertEqual(retiring.result()["status"], "retired")
        self.assertFalse(self.manifest.exists())
        self.assertEqual(self.reader.stops, 1)

    def test_native_launch_uses_the_reviewed_plist_and_fixed_target(self):
        plist = self.directory / "launch.plist"
        reader = control.MacReader(self.directory)
        with patch.object(reader, "launchctl", return_value=0) as launchctl:
            plist.write_bytes(plistlib.dumps({
                "Label": "ai.grogu.personal-reader", "ProgramArguments": ["/tmp/unreviewed"],
            }))
            self.assertFalse(reader.launch())
            launchctl.assert_not_called()
            plist.write_bytes(plistlib.dumps({
                "Label": "ai.grogu.personal-reader",
                "ProgramArguments": ["/Library/PrivilegedHelperTools/ai.grogu.personal-reader"],
            }))
            self.assertTrue(reader.launch())
            self.assertEqual([entry.args for entry in launchctl.call_args_list], [
                ("bootstrap", "gui/501", str(plist)),
                ("kickstart", "gui/501/ai.grogu.personal-reader"),
            ])

    def test_uncertain_launch_or_stop_stays_fenced_after_controller_reopens(self):
        for failure in ("launch", "stop"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                self.directory = Path(directory)
                self.manifest = self.directory / "manifest.json"
                self.reader = Reader(self.manifest)
                binding = self.binding()
                self.reader.launch_ok = failure != "launch"
                self.reader.stop_ok = False
                self.assertEqual(
                    self.call("admit", binding)["status"],
                    "launched" if failure == "stop" else "unavailable",
                )
                self.assertEqual(self.call("retire", binding), {"status": "unavailable"})
                self.reader = Reader(self.manifest)
                self.clock += 1000
                self.assertEqual(self.call("retire", binding), {"status": "unavailable"})
                self.assertEqual(self.call("admit", self.binding("messages")), {"status": "unavailable"})
                self.assertTrue(self.manifest.exists())
                self.assertEqual(self.reader.launches, [])

    def test_expired_uncertain_messages_read_recovers_without_reusing_its_grant(self):
        binding = self.binding("messages")
        self.assertEqual(self.call("admit", binding)["status"], "launched")
        self.reader.stop_ok = False
        self.assertEqual(self.call("retire", binding)["status"], "unavailable")
        admission = self.directory / "admission"
        admission.mkdir(mode=0o700)
        active = admission / "active"
        active.touch(mode=0o600)
        digest = hashlib.sha256(json.dumps(
            [binding["profileId"], binding["connectionId"], binding["generation"]],
            separators=(",", ":"),
        ).encode()).hexdigest()
        used = admission / f"used-{digest}"
        used.touch(mode=0o600)
        published = json.loads(self.manifest.read_bytes())
        reader = control.MacReader(self.directory)
        reader.current_login = lambda: True
        reader.absent = lambda: False
        self.reader = reader
        with (
            patch.object(control, "SERVICE_UID", os.getuid()),
            patch.object(control.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 0, os.fsencode(control.SEAGLASS_BINARY), b"",
            )) as processes,
            patch.object(reader, "port_free", return_value=False) as port,
        ):
            self.assertEqual(self.status(binding)["status"], "unavailable")
            self.clock = published["expiresAtMs"]
            self.assertEqual(self.status(binding)["status"], "unavailable")
            reader.absent = lambda: True
            self.assertEqual(self.status(binding)["status"], "unavailable")
            processes.return_value = subprocess.CompletedProcess([], 1, b"", b"unavailable")
            self.assertEqual(self.status(binding)["status"], "unavailable")
            processes.return_value = subprocess.CompletedProcess(
                [], 0, f"/usr/bin/python3 -I {control.LAUNCHER}-control\n/bin/ps\n".encode(), b"",
            )
            self.assertEqual(self.status(binding)["status"], "unavailable")
            port.return_value = True
            self.manifest.write_text(json.dumps({
                **published, "binding": {**published["binding"], "runId": str(uuid4())},
            }))
            self.assertEqual(self.status(binding)["status"], "unavailable")
            self.assertTrue(active.exists())
            self.manifest.write_text(json.dumps(published))
            self.assertEqual(self.status(binding)["status"], "connected")
        self.assertFalse(active.exists())
        self.assertFalse(self.manifest.exists())
        self.assertTrue(used.exists())
        self.reader = Reader(self.manifest)
        self.assertEqual(self.call("admit", binding)["status"], "unavailable")
        self.assertEqual(self.call("admit", self.binding("messages"))["status"], "launched")

    def test_rejects_fields_that_could_select_native_operations(self):
        for extra in ("port", "uid", "path", "command", "calendarId", "arguments"):
            with self.subTest(extra=extra), self.assertRaises(control.Refused):
                self.call("admit", self.binding(**{extra: "synthetic"}))
        self.assertEqual(self.reader.launches, [])

    def test_scheduled_status_and_launch_require_exact_tagged_registration(self):
        binding = self.scheduled()
        self.assertEqual(self.status(binding), {"status": "connected"})
        self.assertFalse((self.directory / "settlement.sqlite").exists())
        self.assertEqual(self.reader.launches, [])
        wrong = {
            "profileId": "another-owner", "automationId": str(uuid4()), "definitionRevision": 2,
            "connectionId": "messages", "connectionGeneration": "previous",
            "policyId": "different-policy", "epoch": str(uuid4()),
        }
        for key, value in wrong.items():
            with self.subTest(key=key):
                mismatch = {**binding, key: value}
                self.assertEqual(self.status(mismatch), {"status": "unavailable"})
                self.assertEqual(self.call("admit", mismatch), {"status": "unavailable"})
        for bad in (
            {**binding, "sessionId": self.config["sessionId"]},
            {key: value for key, value in binding.items() if key != "kind"},
            {**binding, "scheduledAtMs": True},
        ):
            with self.assertRaises(control.Refused):
                self.call("admit", bad)
        self.config["scheduledCalendar"]["enabled"] = False
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.config["scheduledCalendar"]["enabled"] = True
        self.config["connectors"][0]["enabled"] = False
        self.assertEqual(self.status(self.binding()), {"status": "unavailable"})
        self.assertEqual(self.call("admit", self.binding()), {"status": "unavailable"})
        saved = self.config.pop("scheduledCalendar")
        self.config["connectors"][0]["enabled"] = True
        self.assertEqual(self.call("admit", binding), {"status": "unavailable"})
        self.config["scheduledCalendar"] = saved
        saved["profileId"] = "another-owner"
        with self.assertRaises(control.Refused):
            self.call("admit", {**binding, "profileId": saved["profileId"]})
        saved["profileId"] = binding["profileId"]
        foreground = self.config["connectors"][0]["provider"]
        self.config["connectors"][0]["provider"] = {
            **foreground, "mode": control.SCHEDULED_CALENDAR_MODE,
        }
        with self.assertRaises(control.Refused):
            self.call("admit", self.binding())
        self.config["connectors"][0]["provider"] = foreground
        saved["provider"] = self.config["connectors"][1]["provider"]
        with self.assertRaises(control.Refused):
            self.call("admit", binding)
        self.assertEqual(self.reader.launches, [])

    def test_scheduled_runs_share_slot_and_retire_only_the_exact_binding(self):
        first = self.scheduled()
        registration = self.config["scheduledCalendar"]
        registration["provider"] = {
            **registration["provider"], "mode": control.SCHEDULED_CALENDAR_MODE,
        }
        second = {
            **first, "scheduledAtMs": first["scheduledAtMs"] + 60_000,
            "runId": str(uuid4()), "generation": str(uuid4()),
        }
        self.assertEqual(self.call("admit", first), {"status": "launched", "binding": first})
        self.assertEqual(self.reader.launches[0]["binding"], {
            key: first[key] for key in ("profileId", "connectionId", "generation", "runId")
        })
        self.assertEqual(self.reader.launches[0]["port"], 18792)
        self.assertEqual(self.reader.launches[0]["provider"], self.config["scheduledCalendar"]["provider"])
        self.assertEqual(self.status(first), {"status": "connected"})
        self.assertEqual(self.status(self.binding()), {"status": "unavailable"})
        self.clock += 1000
        self.assertEqual(self.call("admit", second), {"status": "unavailable"})
        self.assertEqual(self.call("admit", self.binding()), {"status": "unavailable"})
        wrong = {**first, "scheduledAtMs": second["scheduledAtMs"]}
        legacy = self.binding(runId=first["runId"], generation=first["generation"])
        for mismatch in (wrong, legacy):
            self.assertEqual(self.call("retire", mismatch), {"status": "unavailable"})
        self.assertEqual(self.reader.stops, 0)
        self.assertEqual(self.call("retire", first), {"status": "retired", "binding": first})
        self.reader = Reader(self.manifest)
        self.assertEqual(self.call("retire", wrong), {"status": "unavailable"})
        self.assertEqual(self.call("retire", first), {"status": "retired", "binding": first})
        self.assertEqual(self.call("admit", {**first, "generation": str(uuid4())})["status"], "unavailable")
        self.assertEqual(self.call("admit", {**second, "generation": first["generation"]})["status"], "unavailable")
        self.assertEqual(self.call("admit", second), {"status": "launched", "binding": second})
        self.assertEqual(self.call("retire", second), {"status": "retired", "binding": second})

    def test_scheduled_fence_reopens_legacy_ledger_and_survives_restart(self):
        legacy = self.binding()
        with sqlite3.connect(self.directory / "settlement.sqlite") as db:
            db.executescript(
                "CREATE TABLE used (run TEXT PRIMARY KEY, generation TEXT UNIQUE NOT NULL);"
                "CREATE TABLE slot (id INTEGER PRIMARY KEY CHECK(id=1), "
                "binding TEXT, phase TEXT NOT NULL, next_admit INTEGER NOT NULL);"
                "INSERT INTO slot VALUES (1, NULL, 'idle', 0);"
            )
            db.execute("INSERT INTO used VALUES (?, ?)", (legacy["runId"], legacy["generation"]))
        db.close()
        scheduled = self.scheduled()
        self.assertEqual(self.status(scheduled), {"status": "connected"})
        collision = {**scheduled, "runId": legacy["runId"]}
        self.assertEqual(self.call("retire", collision), {"status": "unavailable"})
        self.assertEqual(self.call("retire", scheduled), {"status": "retired", "binding": scheduled})
        self.reader = Reader(self.manifest)
        self.assertEqual(self.call("admit", scheduled), {"status": "unavailable"})
        self.assertEqual(self.call("admit", legacy), {"status": "unavailable"})
        fresh_legacy = self.binding()
        self.assertEqual(self.call("admit", fresh_legacy), {"status": "launched", "binding": fresh_legacy})
        self.assertEqual(self.status(scheduled), {"status": "unavailable"})
        self.assertEqual(self.call("retire", fresh_legacy), {"status": "retired", "binding": fresh_legacy})

    def test_scheduled_uncertain_settlement_persists_after_reopen(self):
        binding = self.scheduled()
        self.assertEqual(self.call("admit", binding), {"status": "launched", "binding": binding})
        self.reader.stop_ok = False
        self.assertEqual(self.call("retire", binding), {"status": "unavailable"})
        self.reader = Reader(self.manifest)
        self.clock += 1000
        self.assertEqual(self.call("retire", binding), {"status": "unavailable"})
        self.assertEqual(self.status(binding), {"status": "unavailable"})
        self.assertEqual(self.call("admit", self.binding()), {"status": "unavailable"})
        self.assertEqual(self.call("admit", {
            **binding, "runId": str(uuid4()), "generation": str(uuid4()),
        }), {"status": "unavailable"})
        self.assertTrue(self.manifest.exists())
        self.assertEqual(self.reader.launches, [])
        self.assertEqual(self.reader.stops, 0)


if __name__ == "__main__":
    unittest.main()
