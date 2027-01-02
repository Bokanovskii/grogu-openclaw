from contextlib import ExitStack
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
READER_ROLE = "connection-service.localhost"
RUNTIME_ROLE = "protected-runtime.localhost"
WITNESS = "SEAGLASS_NO_READ_V1"


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class DryReleaseTest(unittest.TestCase):
    def test_exact_disabled_registration_and_no_database(self):
        dry = load("dry", "personal-reader-dry.py")
        control = load("control", "personal_reader_control.py")
        runtime = SimpleNamespace(pw_uid=550, pw_gid=550)
        binding = {
            "profileId": "owner", "sessionId": "a" * 64, "connectionId": "messages",
            "registrationGeneration": "staged",
        }
        pins = {**binding, "tls": {role: f"/runtime/{role}" for role in ("ca", "cert", "key")}}
        reader = {role: f"/reader/{role}" for role in ("ca", "cert", "key")}
        calendar = {
            "mode": "apple-calendar", "command": "/calendar", "stateDir": "/state",
            "env": {}, "selectedCalendarIds": [],
        }
        messages = {
            key: binding[key] for key in ("connectionId", "registrationGeneration")
        } | {
            "enabled": False, "provider": {"mode": control.SEAGLASS_NATIVE_MODE, "stateDir": "/state"},
        }
        host = {
            "profileId": binding["profileId"], "sessionId": binding["sessionId"],
            "runtimeUid": runtime.pw_uid, "readerTls": reader, "connectors": [
                {"connectionId": "calendar", "registrationGeneration": "c", "enabled": False,
                 "provider": calendar},
                messages,
            ],
        }
        with tempfile.TemporaryDirectory() as name, ExitStack() as stack:
            root = Path(name)
            root.chmod(0o700)
            stack.enter_context(patch.object(dry, "HOST", root))
            stack.enter_context(patch.object(dry, "trusted_parents"))
            stack.enter_context(patch.object(dry, "no_acl"))
            stack.enter_context(patch.object(
                dry, "trusted_file", side_effect=lambda path, *_args, **_kwargs:
                json.dumps(pins).encode() if path == dry.RUNTIME_PINS else b"fixture file",
            ))
            stack.enter_context(patch.object(control, "trusted_file", side_effect=lambda *_: json.dumps(host).encode()))
            stack.enter_context(patch.object(control.MacReader, "current_login", return_value=True))
            stack.enter_context(patch.object(control.sqlite3, "connect", side_effect=AssertionError("database opened")))
            self.assertEqual(dry.disabled_tls(control, runtime), (pins, reader, messages))
            messages["enabled"] = True
            with self.assertRaisesRegex(ValueError, "Exact disabled"):
                dry.disabled_tls(control, runtime)
            messages["enabled"] = False
            pins["registrationGeneration"] = "stale"
            with self.assertRaisesRegex(ValueError, "Exact disabled"):
                dry.disabled_tls(control, runtime)

    def test_unknown_launch_settlement_fences_retries(self):
        for replacement in (False, True):
            if not replacement or sys.platform == "darwin":
                with self.subTest(replacement=replacement):
                    self.check_launch_fence(replacement)

    def check_launch_fence(self, replacement):
        dry = load("dry", "personal-reader-dry.py")
        with tempfile.TemporaryDirectory(dir="/tmp") as name, ExitStack() as stack:
            root = Path(name) / "dry"
            stack.enter_context(patch.object(dry, "ROOT", root))
            stack.enter_context(patch.object(dry, "installed_controller"))
            stack.enter_context(patch.object(dry.pwd, "getpwnam"))
            stack.enter_context(patch.object(dry, "pinned_client"))
            stack.enter_context(patch.object(dry, "trusted_parents"))
            stack.enter_context(patch.object(dry, "no_acl"))
            stack.enter_context(patch.object(dry, "disabled_tls", return_value=({}, {}, {})))

            def launch(action, *_args):
                if action == "bootstrap":
                    self.assertTrue((root / "intent").is_file())
                    self.assertEqual(
                        plistlib.loads((root / "launch.plist").read_bytes()),
                        {"Label": dry.LABEL, "ProgramArguments": [str(dry.LAUNCHER), "--seaglass-dry"]},
                    )
                    return SimpleNamespace(returncode=0 if replacement else 1)
                if action == "kickstart":
                    peer = stack.enter_context(socket.socket(socket.AF_UNIX))
                    peer.connect(str(root / "probe.sock"))
                    return SimpleNamespace(returncode=0, stdout=f"{os.getpid() + 1}\n".encode())
                return SimpleNamespace(returncode=113 if action == "print" else 1)

            command = stack.enter_context(patch.object(dry, "launchctl", side_effect=launch))
            diagnostic = "Dry socket peer is not" if replacement else "Dry launch was not confirmed"
            with self.assertRaisesRegex(ValueError, diagnostic):
                dry.qualify()
            actions = ["print", "bootstrap", "kickstart"] if replacement else ["print", "bootstrap"]
            self.assertEqual([call.args[0] for call in command.call_args_list], actions)
            command.reset_mock()
            with self.assertRaisesRegex(ValueError, "Dry state is not settled"):
                dry.qualify()
            command.assert_not_called()


@unittest.skipUnless(shutil.which("node") and shutil.which("openssl"), "requires Node and OpenSSL")
class DryTransportTest(unittest.TestCase):
    def test_exact_mutual_roles_and_reaped_empty_input_witness(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as name:
            root = Path(name)
            path = root / "probe.sock"
            pins = root / "runtime.json"
            child = root / "reader"
            invoked = root / "invoked"
            transport = root / "transport.mjs"
            transport.write_text(
                (HERE / "personal-reader-dry.mjs").read_text()
                .replace("/private/var/db/ai.grogu.seaglass-dry", str(root))
                .replace("/private/etc/ai.grogu.personal-reader-runtime.json", str(pins))
                .replace(
                    "/Library/PrivilegedHelperTools/ai.grogu.seaglass-reader/payload/bin/ai.grogu.seaglass-reader",
                    str(child),
                )
            )

            def identity(role):
                cert, key = root / f"{role}.pem", root / f"{role}.key"
                config = root / "openssl.conf"
                config.write_text(
                    f"[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n"
                    f"[dn]\nCN={role}\n[ext]\nsubjectAltName=DNS:{role}\n"
                )
                subprocess.run([
                    "openssl", "req", "-x509", "-newkey", "ec",
                    "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
                    "-config", config, "-keyout", key, "-out", cert,
                ], check=True, capture_output=True)
                return {"cert": str(cert), "key": str(key)}

            reader, runtime, wrong = map(identity, (READER_ROLE, RUNTIME_ROLE, "other.localhost"))

            def run(peer_role, output, error=False, code=0):
                invoked.unlink(missing_ok=True)
                child.write_text(
                    "#!/bin/sh\n"
                    'test "$#" -eq 0 || exit 23\n'
                    "if IFS= read -r line; then exit 24; fi\n"
                    f": > '{invoked}'\n"
                    f"printf '%s\\n' '{output}'\n"
                    + ("echo 'failure' >&2\n" if error else "")
                    + f"exit {code}\n"
                )
                child.chmod(0o700)
                (root / "reader-tls.json").write_text(json.dumps({**reader, "ca": peer_role["cert"]}))
                pins.write_text(json.dumps({"tls": {**peer_role, "ca": reader["cert"]}}))
                path.unlink(missing_ok=True)
                with socket.socket(socket.AF_UNIX) as server:
                    server.bind(str(path))
                    server.listen()
                    server.settimeout(5)
                    with subprocess.Popen(
                        ["node", transport, "reader"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    ) as launched:
                        try:
                            with server.accept()[0] as peer:
                                probe = subprocess.run(
                                    ["node", transport, "runtime"], stdin=peer,
                                    capture_output=True, timeout=12, check=False,
                                )
                            launched.communicate(timeout=12)
                        finally:
                            if launched.poll() is None:
                                launched.kill()
                        return launched.returncode, probe.returncode, invoked.exists()

            self.assertEqual(run(runtime, WITNESS), (0, 0, True))
            self.assertEqual(run(wrong, WITNESS), (1, 1, False))
            for output, error, code in [
                (WITNESS + " extra", False, 0), (WITNESS, True, 0), (WITNESS, False, 1),
            ]:
                with self.subTest(output=output, error=error, code=code):
                    self.assertEqual(run(runtime, output, error, code), (1, 1, True))


if __name__ == "__main__":
    unittest.main()
