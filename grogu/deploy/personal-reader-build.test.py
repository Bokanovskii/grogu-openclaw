import importlib.util
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("reader_build", HERE / "personal-reader-build.py")
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)

PINS = {
    "node": "/fixtures/node", "source": "/fixtures/release",
    "nodeSha256": "a" * 64, "loaderSha256": "b" * 64, "entrySha256": "c" * 64,
    "tls": {"ca": "/fixtures/ca.pem", "cert": "/fixtures/reader.pem", "key": "/fixtures/key.pem"},
}
LABEL = "ai.grogu.personal-reader"


class PackageTest(unittest.TestCase):
    def test_pins_cannot_be_missing_relative_or_alias_tls_roles(self):
        with tempfile.TemporaryDirectory() as temporary:
            file = Path(temporary) / "pins.json"
            for pins in (
                {key: value for key, value in PINS.items() if key != "entrySha256"},
                {**PINS, "node": "/fixtures/../node"},
                {**PINS, "tls": {**PINS["tls"], "key": PINS["tls"]["cert"]}},
            ):
                file.write_text(json.dumps(pins))
                with self.assertRaises(ValueError):
                    build.read_pins(file)

    @unittest.skipUnless(os.uname().sysname == "Darwin" and os.uname().machine == "arm64", "arm64 Mac")
    def test_compiles_and_stages_only_after_signing_checks(self):
        run = subprocess.run
        verifications = []
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            pins_source = stage / "ReaderPins.swift"
            failed = True

            def qualified_fixture(argv, **kwargs):
                if argv[0] != "/usr/bin/codesign":
                    if argv[-1].name == LABEL:
                        pins_source.write_bytes(argv[-3].read_bytes())
                    return run(argv, **kwargs)
                if "--sign" in argv:
                    flags = argv[1:-1]
                    flags[flags.index("--sign") + 1] = "-"
                    flags.remove("--timestamp")
                    return run([argv[0], *flags, argv[-1]], **kwargs)
                index = next(i for i, arg in enumerate(argv) if str(arg).startswith("-R="))
                verifications.append((argv[-1].name, argv[index][3:]))
                if failed:
                    return run(argv, capture_output=True, **kwargs)
                # The fixture has no Developer ID. Check the real ad-hoc signature
                # and require the production build to ask for the Apple team pin.
                return run(argv[:index] + argv[index + 1:], **kwargs)

            with patch.object(build.subprocess, "run", side_effect=qualified_fixture):
                with self.assertRaises(subprocess.CalledProcessError) as rejected:
                    build.package(stage, PINS, "a" * 40, "TESTTEAM01")
                self.assertIn(b"failed to satisfy", rejected.exception.stderr)
                self.assertEqual(len(verifications), 1)
                self.assertFalse((stage / "personal-reader").exists())
                failed = False
                output = build.package(stage, PINS, "a" * 40, "TESTTEAM01")
            self.assertEqual({file.name for file in output.iterdir()}, {
                LABEL, "launch.plist", "Grogu Calendar Reader.app",
            })
            self.assertEqual(plistlib.loads((output / "launch.plist").read_bytes()), {
                "Label": LABEL, "ProgramArguments": [f"/Library/PrivilegedHelperTools/{LABEL}"],
            })
            app = output / "Grogu Calendar Reader.app" / "Contents"
            info = plistlib.loads((app / "Info.plist").read_bytes())
            self.assertEqual(info["CFBundleIdentifier"], "ai.grogu.calendar-reader")
            self.assertTrue(info["NSCalendarsFullAccessUsageDescription"])
            self.assertTrue(os.access(app / "MacOS" / info["CFBundleExecutable"], os.X_OK))
            for file, identifier in (("Grogu Calendar Reader.app", info["CFBundleIdentifier"]), (LABEL, LABEL)):
                self.assertIn((file, f'identifier "{identifier}" and anchor apple generic'
                    ' and certificate leaf[subject.OU] = "TESTTEAM01"'
                    " and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"), verifications)
            result = run([output / LABEL, "unexpected"], capture_output=True, check=False)
            self.assertEqual(result.returncode, 78)
            self.assertEqual(result.stderr, b"Personal reader launch refused.\n")
            tests = stage / "launch-tests"
            run([
                "/usr/bin/xcrun", "swiftc", "-warnings-as-errors", "-swift-version", "6",
                HERE / "personal-reader-launch.swift", HERE / "personal-reader-launch-tests.swift",
                pins_source, "-o", tests,
            ], check=True)
            run([tests], check=True)


if __name__ == "__main__":
    unittest.main()
