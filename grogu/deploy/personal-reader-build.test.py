import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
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
    def test_seaglass_payload_preflight_checks_the_reviewed_inventory_without_running_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            payload = stage / "payload"
            payload.mkdir(mode=0o700)
            manifest = stage / "manifest.json"
            files = {}
            for name in (
                "bin/ai.grogu.seaglass-reader", "lib/libpython3.13.dylib",
                "lib/python3.13/encodings/__init__.py", "lib/python3.13/sqlite3/__init__.py",
                "lib/python3.13/lib-dynload/_sqlite3.so", "deps/seaglass/mcp_server.py",
                "deps/seaglass/imessage/source.py", "deps/mcp/server/__init__.py",
                "deps/pydantic/__init__.py", "deps/typedstream/stream.py",
            ):
                file = payload / name
                file.parent.mkdir(parents=True, exist_ok=True)
                data = f"synthetic bytes for {name}\n".encode()
                file.write_bytes(data)
                files[name] = hashlib.sha256(data).hexdigest()
            (payload / "bin/ai.grogu.seaglass-reader").chmod(0o700)
            pins = {
                "sourceRevision": "b56b92dc3036884e294bb6dcb608503a8557d780",
                "pythonVersion": "3.13", "files": files,
            }

            def pin():
                data = json.dumps(pins).encode()
                manifest.write_bytes(data)
                return hashlib.sha256(data).hexdigest()

            def check(expected, failure=None):
                result = subprocess.run(
                    [sys.executable, HERE / "personal-reader-build.py", "check-seaglass-payload",
                     "--payload", payload, "--manifest", manifest, "--manifest-sha256", expected],
                    capture_output=True, text=True,
                )
                if failure is None:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("not executed or signed", result.stdout)
                else:
                    self.assertEqual(result.returncode, 1, result.stdout)
                    self.assertIn(failure, result.stderr)

            expected = pin()
            check(expected)
            manifest.write_bytes(manifest.read_bytes() + b"\n")
            check(expected, "independently reviewed")
            self.assertEqual(pin(), expected)

            extension = payload / "lib/python3.13/lib-dynload/_sqlite3.so"
            original = extension.read_bytes()
            extension.write_bytes(b"substituted extension")
            check(expected, "digest mismatch")
            extension.unlink()
            check(expected, "Missing Seaglass payload file")
            outside = stage / "external"
            outside.write_bytes(original)
            extension.symlink_to(outside)
            check(expected, "Unsafe Seaglass payload path")
            extension.unlink()
            extension.write_bytes(original)

            hook = "deps/startup.pth"
            (payload / hook).write_bytes(b"import startup\n")
            check(expected, "Unpinned Seaglass payload path")
            files[hook] = hashlib.sha256(b"import startup\n").hexdigest()
            check(pin(), "Invalid Seaglass payload pin")
            (payload / hook).unlink()
            del files[hook]
            for name in ("deps/grogu_seaglass_reader.py", "deps/reader_host.py"):
                (payload / name).write_bytes(b"synthetic host")
                files[name] = hashlib.sha256(b"synthetic host").hexdigest()
            identifiers = {
                "bin/ai.grogu.seaglass-reader": "ai.grogu.seaglass-reader",
                "lib/libpython3.13.dylib": "fixture.libpython",
                "lib/python3.13/lib-dynload/_sqlite3.so": "fixture.sqlite3",
            }
            release = {
                "team": "TESTTEAM01", "leafSha1": "a" * 40, "intermediateSha1": "b" * 40,
                "leafCommonName": "Apple Development: Synthetic Reader (TESTTEAM01)",
                "identifiers": identifiers, "manifestSha256": pin(),
            }
            release_file = stage / "release-pins.json"
            release_file.write_text(json.dumps(release))
            seen = set()
            rejected = set()
            display_flags = b"CodeDirectory v=20500 flags=0x10000(runtime)\n"
            entitlements = b""

            def simulated_codesign(argv, *, capture_output):
                self.assertTrue(capture_output)
                relative = argv[-1].relative_to(payload).as_posix()
                if "--display" in argv:
                    return subprocess.CompletedProcess(argv, 0, entitlements, display_flags)
                self.assertEqual(argv[:-2], ["/usr/bin/codesign", "--verify", "--strict", "--all-architectures"])
                expected_requirement = (
                    f'-R=identifier "{identifiers[relative]}" and anchor apple generic'
                    ' and certificate leaf = H"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'
                    ' and certificate leaf[subject.OU] = "TESTTEAM01"'
                    ' and certificate leaf[subject.CN] = "Apple Development: Synthetic Reader (TESTTEAM01)"'
                    ' and certificate 1 = H"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"'
                    ' and certificate 1[field.1.2.840.113635.100.6.2.1] exists'
                )
                self.assertEqual(argv[-2], expected_requirement)
                seen.add(relative)
                return subprocess.CompletedProcess(argv, int(relative in rejected), b"", b"private diagnostic")

            with patch.object(build.subprocess, "run", side_effect=simulated_codesign):
                with self.assertRaisesRegex(ValueError, "separately reviewed signed EOF witness"):
                    build.check_signed_seaglass(payload, manifest, release_file, dry="0" * 64)
                self.assertFalse(seen)
                seal = build.check_signed_seaglass(payload, manifest, release_file, dry=release["manifestSha256"])
                self.assertEqual(seal["files"], files)
                self.assertEqual(seen, set(identifiers))
                for relative in identifiers:
                    rejected.add(relative)
                    with self.assertRaisesRegex(ValueError, "did not match the reviewed Apple Development"):
                        build.check_signed_seaglass(payload, manifest, release_file)
                    rejected.clear()
                hardened_flags = display_flags
                for display_flags, entitlements in (
                    (b"CodeDirectory v=20500 flags=0x0(none)\n", b""),
                    (hardened_flags, b"synthetic entitlements"),
                ):
                    with self.assertRaisesRegex(ValueError, "requires hardened runtime without entitlements"):
                        build.check_signed_seaglass(payload, manifest, release_file)
                extra = payload / "deps/hidden"
                hidden = bytes.fromhex("cffaedfe")
                extra.write_bytes(hidden)
                files["deps/hidden"] = hashlib.sha256(hidden).hexdigest()
                release_file.write_text(json.dumps({**release, "manifestSha256": pin()}))
                seen.clear()
                with self.assertRaisesRegex(ValueError, "Unexpected native component"):
                    build.check_signed_seaglass(payload, manifest, release_file)
                self.assertFalse(seen)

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
    def test_refuses_unsupported_mode_or_mixed_signing_options(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            pins = stage / "pins.json"
            pins.write_text(json.dumps(PINS))
            for options, message in (
                (["--signing", "unsigned"], b"invalid choice"),
                (["--signing", "local", "--team", "TESTTEAM01"], b"does not accept"),
                ([], b"certificate fingerprint is required"),
            ):
                result = subprocess.run(
                    ["/usr/bin/python3", HERE / "personal-reader-build.py",
                     "--stage", stage, "--pins", pins, *options], capture_output=True,
                )
                self.assertIn(message, result.stderr)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((stage / "personal-reader").exists())

    @unittest.skipUnless(os.uname().sysname == "Darwin" and os.uname().machine == "arm64", "arm64 Mac")
    def test_local_calendar_binds_exact_app_to_launcher_even_after_resigning(self):
        compile_launcher = build.compile_launcher
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            pins_source = stage / "ReaderPins.swift"

            def capture_pins(*args, **kwargs):
                compile_launcher(*args, **kwargs)
                shutil.copyfile(args[1], pins_source)

            payload = stage / "signed-fixture"
            seal = {"files": {}, "requirements": {}}
            for relative in (
                "bin/ai.grogu.seaglass-reader", "lib/libpython3.13.dylib",
                "lib/python3.13/lib-dynload/_sqlite3.so", "deps/reader_host.py",
            ):
                path = payload / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                if path.suffix == ".py":
                    path.write_bytes(b"synthetic bytes, not executed")
                else:
                    shutil.copyfile("/usr/bin/true", path)
                    subprocess.run([
                        "/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none",
                        "--options", "runtime", "--identifier", f"fixture.{path.name}", path,
                    ], check=True, capture_output=True)
                    seal["requirements"][relative] = f'identifier "fixture.{path.name}"'
                path.chmod(0o755 if relative.startswith("bin/") else 0o644)
                seal["files"][relative] = hashlib.sha256(path.read_bytes()).hexdigest()
            for directory in (payload, *(p for p in payload.rglob("*") if p.is_dir())):
                directory.chmod(0o755)
            with patch.object(build, "compile_launcher", side_effect=capture_pins):
                output = build.package(stage, PINS, signing="local", seaglass=seal)
            app = output / "Grogu Calendar Reader.app"
            for path, identifier in ((app, "ai.grogu.calendar-reader"), (output / LABEL, LABEL)):
                signature = subprocess.run(
                    ["/usr/bin/codesign", "-dv", path], capture_output=True, check=True,
                ).stderr.splitlines()
                self.assertIn(b"Signature=adhoc", signature)
                self.assertIn(f"Identifier={identifier}".encode(), signature)
            subprocess.run(
                ["/usr/bin/shasum", "-a", "256", "-c", "SHA256SUMS"], cwd=output, check=True,
            )
            tests = stage / "launch-tests"
            subprocess.run([
                "/usr/bin/xcrun", "swiftc", "-warnings-as-errors", "-swift-version", "6",
                HERE / "personal-reader-launch.swift", HERE / "personal-reader-launch-tests.swift",
                pins_source, "-o", tests,
            ], check=True)
            subprocess.run([tests, app, payload], check=True)
            info = app / "Contents" / "Info.plist"
            plist = plistlib.loads(info.read_bytes())
            plist["CFBundleVersion"] = "2"
            info.write_bytes(plistlib.dumps(plist))
            subprocess.run([
                "/usr/bin/codesign", "--force", "--sign", "-", "--identifier",
                "ai.grogu.calendar-reader", "--options", "runtime", "--timestamp=none",
                "--entitlements", build.CALENDAR / "CalendarReader.entitlements", app,
            ], check=True)
            subprocess.run([tests, app, "--reject-calendar"], check=True)
            receipt = subprocess.run(
                ["/usr/bin/shasum", "-a", "256", "-c", "SHA256SUMS"], cwd=output, capture_output=True,
            )
            self.assertNotEqual(receipt.returncode, 0)
            self.assertIn(b"Info.plist: FAILED", receipt.stdout)

    @unittest.skipUnless(os.uname().sysname == "Darwin" and os.uname().machine == "arm64", "arm64 Mac")
    def test_compiles_and_stages_only_after_signing_checks(self):
        run = subprocess.run
        verifications = []
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            failed = True

            def qualified_fixture(argv, **kwargs):
                if argv[0] != "/usr/bin/codesign":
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


if __name__ == "__main__":
    unittest.main()
