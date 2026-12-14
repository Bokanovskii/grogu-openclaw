from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
from io import StringIO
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
NATIVE_FILES = {
    "bin/ai.grogu.seaglass-reader": "ai.grogu.seaglass-reader",
    "lib/libpython3.13.dylib": "fixture.libpython",
    "lib/python3.13/lib-dynload/_sqlite3.so": "fixture.sqlite3",
}


def write_payload(payload):
    payload.mkdir(mode=0o700)
    files = {}
    for name in (
        *NATIVE_FILES, "lib/python3.13/encodings/__init__.py", "lib/python3.13/sqlite3/__init__.py",
        "deps/seaglass/mcp_server.py", "deps/seaglass/imessage/source.py",
        "deps/seaglass/imessage/window.py",
        "deps/mcp/server/__init__.py", "deps/pydantic/__init__.py", "deps/typedstream/stream.py",
    ):
        file = payload / name
        file.parent.mkdir(parents=True, exist_ok=True)
        data = f"synthetic bytes for {name}\n".encode()
        file.write_bytes(data)
        files[name] = hashlib.sha256(data).hexdigest()
    (payload / "bin/ai.grogu.seaglass-reader").chmod(0o700)
    return files


class PackageTest(unittest.TestCase):
    @unittest.skipUnless(os.uname().sysname == "Darwin", "macOS app bundle")
    def test_signed_app_probe_never_opens_store_or_requests_access(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            app = root / "Grogu Calendar Reader.app"
            contents = app / "Contents"
            (contents / "MacOS").mkdir(parents=True)
            shutil.copyfile(build.CALENDAR / "Info.plist", contents / "Info.plist")
            executable = contents / "MacOS/ai.grogu.calendar-reader"
            doubles = root / "ProbeFixture.swift"
            doubles.write_text("""
                func calendarAuthorizationProbeChannel() -> FileHandle? { .standardOutput }
                struct EventKitStore: CalendarStore {
                  init() { fatalError("opened EventKit") }
                  static func authorizationProbeByte() -> UInt8 { 2 }
                  static func authorization() -> CalendarState { fatalError("entered read mode") }
                  func calendar(id: String) -> CalendarEntry? { fatalError("read calendar") }
                  func allCalendars() -> [CalendarEntry] { fatalError("listed calendars") }
                  func enumerateEvents(calendarId: String?, window: DateInterval,
                    includeScheduledFields: Bool, visit: (CalendarEvent) -> Bool
                  ) throws { fatalError("read events") }
                }
                @MainActor enum CalendarPermission {
                  static func run() { fatalError("requested permission") }
                }
                import Foundation
            """, encoding="utf-8")
            subprocess.run(
                [*build.COMPILER, "-swift-version", "5", doubles, *(build.CALENDAR / path for path in (
                    "CalendarReader.swift", "CalendarMCP.swift", "main.swift",
                )), "-o", executable], check=True,
            )
            build.sign(app, "ai.grogu.calendar-reader", "-", "--timestamp=none",
                       'identifier "ai.grogu.calendar-reader"')
            probe = subprocess.run(
                [executable, "--authorization-status"], stdin=subprocess.DEVNULL,
                capture_output=True, check=True, timeout=5,
            )
            self.assertEqual(probe.stdout, b"\x02")
            self.assertEqual(probe.stderr, b"")
            invalid = subprocess.run(
                [executable, "--authorization-status", "synthetic-calendar"], stdin=subprocess.DEVNULL,
                capture_output=True, check=False, timeout=5,
            )
            self.assertEqual((invalid.returncode, invalid.stdout, invalid.stderr), (1, b"", b""))

    def test_seaglass_payload_preflight_checks_the_reviewed_inventory_without_running_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            payload = stage / "payload"
            manifest = stage / "manifest.json"
            files = write_payload(payload)
            pins = {
                "sourceRevision": "138d346514598a2293e273fe1468cdb38e0a5b75",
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
            identifiers = NATIVE_FILES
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
                with self.assertRaisesRegex(ValueError, "approved Apple Development team"):
                    build.check_signed_seaglass(payload, manifest, release_file, dry=release["manifestSha256"])
                self.assertFalse(seen)
                release_revision = pins["sourceRevision"]
                pins["sourceRevision"] = "ce4d6c4ea972239744508a0c89d4a91f403109c2"
                dry_release = {
                    **release, "team": "32NXR5CK7C",
                    "leafCommonName": "Apple Development: Synthetic Reader (32NXR5CK7C)",
                    "manifestSha256": pin(),
                }
                release_file.write_text(json.dumps(dry_release))
                with self.assertRaisesRegex(ValueError, "requires the pinned source"):
                    build.check_signed_seaglass(payload, manifest, release_file)
                with self.assertRaisesRegex(ValueError, "approved EOF witness host"):
                    build.check_signed_seaglass(
                        payload, manifest, release_file, dry=dry_release["manifestSha256"],
                    )
                self.assertFalse(seen)
                pins["sourceRevision"] = release_revision
                self.assertEqual(pin(), release["manifestSha256"])
                release_file.write_text(json.dumps(release))
                seal = build.check_signed_seaglass(payload, manifest, release_file)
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

    def test_dry_build_only_accepts_local_signing_and_the_exact_signed_witness(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            pins = stage / "pins.json"
            pins.write_text(json.dumps(PINS))
            manifest = stage / "manifest.json"
            payload = stage / "payload"
            files = write_payload(payload)
            for name in ("deps/grogu_seaglass_reader.py", "deps/reader_host.py"):
                path = payload / name
                path.write_text(f"synthetic witness fixture: {name}\n")
                files[name] = hashlib.sha256(path.read_bytes()).hexdigest()
            manifest.write_text(json.dumps({
                "sourceRevision": "ce4d6c4ea972239744508a0c89d4a91f403109c2",
                "pythonVersion": "3.13", "files": files,
            }))
            digest = hashlib.sha256(manifest.read_bytes()).hexdigest()
            release_file = stage / "release-pins.json"
            release = {
                "manifestSha256": digest, "team": "32NXR5CK7C", "leafSha1": "a" * 40,
                "intermediateSha1": "b" * 40,
                "leafCommonName": "Apple Development: Synthetic Reader (32NXR5CK7C)",
                "identifiers": NATIVE_FILES,
            }
            release_file.write_text(json.dumps(release))
            argv = [
                "personal-reader-build.py", "--stage", str(stage), "--pins", str(pins),
                "--seaglass-payload", str(payload), "--seaglass-manifest", str(manifest),
                "--seaglass-release-pins", str(release_file),
            ]
            dry = ["--seaglass-dry-manifest-sha256", digest]
            local = ["--signing", "local"]

            def run(*options, failure=None):
                with patch.object(sys, "argv", [*argv, *options]), redirect_stdout(StringIO()):
                    if failure:
                        with redirect_stderr(StringIO()) as stderr, self.assertRaises(SystemExit) as error:
                            build.main()
                        self.assertEqual(error.exception.code, 1)
                        self.assertIn(failure, stderr.getvalue())
                    else:
                        build.main()

            flags = b"CodeDirectory v=20500 flags=0x10000(runtime)\n"
            signature = subprocess.CompletedProcess([], 0, b"", flags)
            self.addCleanup(os.umask, os.umask(0o077))
            with (
                patch.object(build, "SEAGLASS_DRY_HOST_SHA256", files["deps/reader_host.py"]),
                patch.object(build.subprocess, "run", return_value=signature) as codesign,
                patch.object(build, "package") as package,
            ):
                run(*dry, failure="--signing local")
                run(*local, "--seaglass-dry-manifest-sha256", "", failure="signed EOF witness inventory")
                codesign.assert_not_called()
                package.assert_not_called()

                run(*local, failure="requires the pinned source")
                package.assert_not_called()
                release_file.write_text(json.dumps({
                    **release, "leafCommonName": "Developer ID Application: Synthetic Reader (32NXR5CK7C)",
                }))
                run(*local, *dry, failure="reviewed Apple Development release pins")
                release_file.write_text(json.dumps(release))
                codesign.return_value = subprocess.CompletedProcess([], 1, b"", b"requirement mismatch")
                run(*local, *dry, failure="did not match the reviewed Apple Development")
                package.assert_not_called()

                codesign.return_value = signature
                run(*local, *dry)
                self.assertTrue(package.call_args.kwargs["dry"])
                self.assertEqual(package.call_args.kwargs["signing"], "local")
                self.assertEqual(package.call_args.kwargs["seaglass"]["files"], files)

    @unittest.skipUnless(os.uname().sysname == "Darwin" and os.uname().machine == "arm64", "arm64 Mac")
    def test_local_dry_package_compiles_and_stages_the_dry_artifacts_without_developer_id(self):
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()
            seal = {
                "files": {"bin/ai.grogu.seaglass-reader": "a" * 64},
                "requirements": {"bin/ai.grogu.seaglass-reader": 'identifier "ai.grogu.seaglass-reader"'},
            }

            def synthetic_sign(path, identifier, identity, timestamp, requirement, *, designated=False):
                self.assertEqual((identity, timestamp, requirement), (
                    "-", "--timestamp=none", f'identifier "{identifier}"',
                ))
                if path.is_dir():
                    signature = path / "Contents/_CodeSignature/CodeResources"
                    signature.parent.mkdir()
                    signature.write_text("synthetic resource seal")

            with patch.object(build, "sign", side_effect=synthetic_sign):
                output = build.package(stage, PINS, signing="local", seaglass=seal, dry=True)
            included = {item.name for item in output.iterdir()}
            self.assertLessEqual({
                LABEL, "launch.plist", "Grogu Calendar Reader.app", "SHA256SUMS",
                "ai.grogu.seaglass-dry.py", "ai.grogu.seaglass-dry.mjs", "ai.grogu.seaglass-dry-client.json",
            }, included)
            client = json.loads((output / "ai.grogu.seaglass-dry-client.json").read_text())
            self.assertEqual(client["transportSha256"], hashlib.sha256(
                (output / "ai.grogu.seaglass-dry.mjs").read_bytes()
            ).hexdigest())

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
                (["--calendar-only", "--signing", "local", "--team", "TESTTEAM01"], b"does not accept"),
                (["--calendar-only", "--signing", "local", "--identity", "-"], b"persistent local"),
                (["--calendar-only"], b"certificate fingerprint is required"),
                ([], b"refuses every Messages launch"),
                (["--signing", "local", "--seaglass-payload", stage], b"refuses every Messages launch"),
                (["--calendar-only", "--seaglass-payload", stage], b"does not accept Seaglass inputs"),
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
                output = build.package(stage, PINS, signing="local", seaglass=seal, dry=True)
            app = output / "Grogu Calendar Reader.app"
            direct = subprocess.run(
                [app / "Contents/MacOS/ai.grogu.calendar-reader", "--authorization-status"],
                stdin=subprocess.DEVNULL, capture_output=True, check=False, timeout=5,
            )
            self.assertEqual((direct.returncode, direct.stdout, direct.stderr), (1, b"", b""))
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
    def test_local_production_rejects_an_ad_hoc_signature_for_a_pinned_certificate(self):
        run = subprocess.run
        with tempfile.TemporaryDirectory() as temporary:
            stage = Path(temporary).resolve()

            def replace_signer(argv, **kwargs):
                if argv[0] == "/usr/bin/codesign" and "--sign" in argv:
                    argv = list(argv)
                    argv[argv.index("--sign") + 1] = "-"
                if argv[0] == "/usr/bin/codesign" and "--verify" in argv:
                    return run(argv, capture_output=True, **kwargs)
                return run(argv, **kwargs)

            with patch.object(build.subprocess, "run", side_effect=replace_signer):
                with self.assertRaises(subprocess.CalledProcessError) as rejected:
                    build.package(stage, PINS, "a" * 40, signing="local")
            self.assertIn(b"failed to satisfy", rejected.exception.stderr)
            self.assertFalse((stage / "personal-reader").exists())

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
