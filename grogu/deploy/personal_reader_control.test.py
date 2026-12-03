from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import plistlib
import tempfile
from threading import Event
import unittest
from unittest.mock import patch
from uuid import uuid4

import personal_reader_control as control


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
                        "mode": "seaglass-messages-only", "command": "/test/messages",
                        "stateDir": "/test/state", "env": {}, "chatDbSource": "/test/messages-db",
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

    def status(self, binding):
        return self.call("status", {
            key: value for key, value in binding.items() if key not in ("runId", "generation")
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

    def test_rejects_fields_that_could_select_native_operations(self):
        for extra in ("port", "uid", "path", "command", "calendarId", "arguments"):
            with self.subTest(extra=extra), self.assertRaises(control.Refused):
                self.call("admit", self.binding(**{extra: "synthetic"}))
        self.assertEqual(self.reader.launches, [])


if __name__ == "__main__":
    unittest.main()
