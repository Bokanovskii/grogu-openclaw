"""Synthetic custody tests. No root, accounts, sudo, service, or VM operations."""

import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
from types import SimpleNamespace
import plistlib
import subprocess
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).with_name("member-worker-install.py")
spec = importlib.util.spec_from_file_location("worker_install", SOURCE)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
read_protected_identity = worker.protected_identity


class WorkerCustodyTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.fd = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.fd)
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(worker, "ROOT", os.getuid()))
        stack.enter_context(patch.object(worker, "IDENTITY", os.getuid()))
        stack.enter_context(patch.object(worker, "GROUP_ID", os.getgid()))
        self.peer = {"uid": 900, "gid": 901, "uuid": "synthetic-protected-uuid"}
        stack.enter_context(patch.object(worker, "protected_identity", return_value=self.peer))

    def file(self, name, contents=b"synthetic reviewed input"):
        path = self.path / name
        path.write_bytes(contents)
        path.chmod(0o600)
        return path

    def test_pinned_cli_still_requires_native_approval_with_environment_overrides(self):
        if sys.platform == "darwin" and os.uname().machine == "arm64" and os.geteuid() == 0:
            self.skipTest("Run CLI refusal coverage without native administrator privileges.")
        overrides = {
            "PRODUCTION_DISTRIBUTION": "member-worker-source-qualified-candidate-v1",
            "PRODUCTION_PINS": json.dumps({name: "0" * 64 for name in worker.LIMITS}),
        }
        for environment in (os.environ.copy(), {**os.environ, **overrides}):
            for action in ("bootstrap", "start", "verify"):
                with self.subTest(action=action, overrides=bool(environment.get("PRODUCTION_PINS"))):
                    result = subprocess.run(
                        [sys.executable, "-B", "-I", "-S", str(SOURCE), action],
                        capture_output=True, text=True, check=False, env=environment,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("native administrator grant", result.stderr)
                    self.assertEqual(result.stdout, "")

    def test_absent_source_pins_still_refuse_before_native_custody(self):
        with patch.object(worker, "PRODUCTION_PINS", None), \
                patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
            for action in ("bootstrap", "start", "verify"):
                with self.subTest(action=action):
                    with self.assertRaisesRegex(worker.Refused, "Production payload is absent"):
                        worker.main([action])

    def test_cli_never_accepts_paths_services_programs_or_pin_overrides(self):
        for args in (["start", "/bin/sh"], ["stop", "ai.grogu.protected"],
                     ["bootstrap", "--sha256", "0" * 64],
                     ["replace-guest-media", "--sha256", "0" * 64],
                     ["rollback-guest-media", "/tmp/installer"], ["restart"], []):
            with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
                with self.assertRaisesRegex(worker.Refused, "Usage"):
                    worker.main(args)

    def test_guest_media_requires_a_reviewed_transition_before_the_host_lock(self):
        with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", None), \
                    self.assertRaisesRegex(worker.Refused, "reviewed prior installation"):
                worker.main(["replace-guest-media"])
            previous = {**worker.PRODUCTION_PINS, "control.iso": "0" * 64, "root.img": "1" * 64}
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous):
                with self.assertRaisesRegex(worker.Refused, "change only"):
                    worker.main(["replace-guest-media"])

    def test_production_media_transition_is_forward_only(self):
        predecessor = {
            "worker": "9de7fafd9a40fb3343ba00389c843d87ac0f879e6f9283588211937cdc22ec1a",
            "seed.iso": "49ed90ed14e63c38dfedfb4de8e803b15f74fb07196046ae05b12628d1f2001d",
            "control.iso": "b39cba4ece8e084f7d550b9d1de9784ba3d3b7165dbda85dbb913de1ba8645dc",
        }
        routing = {
            "worker": "ad0abf9b130f98062b24211a814a7992b422ff2a5d3791baa06673463e0c1d7f",
            "seed.iso": "cc9fcd1eb7659f8b12de7667ae5ba2e34ca718a79bcfebbe35db739ebe656a2b",
            "control.iso": "b0e50fc1a3f49e60c9669440f5354c6f3490c0a05a475a1fd78b3faa53369706",
        }
        previous, target, changed = worker.media_replacement_contract()
        self.assertEqual(changed, set(routing))
        self.assertEqual({name: previous[name] for name in changed}, predecessor)
        stage = self.path / "stage"
        stage.mkdir()
        dest = os.open("stage", os.O_RDONLY | os.O_DIRECTORY, dir_fd=self.fd)
        self.addCleanup(os.close, dest)
        for name, approved_digest in routing.items():
            with self.subTest(name=name):
                self.file(name)
                with patch.object(worker, "digest", return_value=predecessor[name]):
                    with self.assertRaisesRegex(worker.Refused, "source pin"):
                        worker.copy_payload(self.fd, dest, name, target[name], 0o440)
                with patch.object(worker, "digest", return_value=approved_digest):
                    worker.copy_payload(self.fd, dest, name, target[name], 0o440)
                self.assertTrue((stage / name).is_file())
        with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
            with self.assertRaisesRegex(worker.Refused, "forward-only"):
                worker.main(["rollback-guest-media"])

    def test_guest_media_admits_only_directional_root_check_initrd_transition(self):
        source, target = worker.ROOT_CHECK_INITRD_TRANSITION
        previous = {**worker.MEDIA_REPLACEMENT_FROM_PINS, "initrd": source}
        good = {**worker.PRODUCTION_PINS, "initrd": target}
        with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous), \
                patch.object(worker, "PRODUCTION_PINS", good):
            self.assertIn("initrd", worker.media_replacement_contract()[2])
            with self.assertRaisesRegex(worker.Refused, "rollback cannot change the initrd"):
                worker.media_replacement_contract(reverse=True)
        for old, new in ((target, source), (source, "f" * 64)):
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", {**previous, "initrd": old}), \
                    patch.object(worker, "PRODUCTION_PINS", {**good, "initrd": new}), \
                    self.assertRaisesRegex(worker.Refused, "exact admitted root-check"):
                worker.media_replacement_contract()

    def test_regular_file_admission_refuses_links_permissions_and_special_files(self):
        original = self.file("original")
        os.symlink(original, self.path / "symbolic")
        os.link(original, self.path / "hard")
        os.mkfifo(self.path / "pipe", 0o600)
        for name in ("original", "hard", "symbolic", "pipe"):
            with self.assertRaises((OSError, worker.Refused)):
                worker.open_file(self.fd, name, os.getuid(), 0o600)
        os.unlink(self.path / "hard")
        original.chmod(0o660)
        with self.assertRaises(worker.Refused):
            worker.open_file(self.fd, "original", os.getuid(), 0o600)
        for name in ("../original", "/tmp/unrelated", ".", ""):
            with self.assertRaises(worker.Refused):
                worker.write_new(self.fd, name, b"must not escape")

    def test_transfer_pins_the_copied_bytes_and_never_overwrites_existing_custody(self):
        content = b"reviewed production input"
        self.file("kernel", content)
        destination = self.path / "destination"
        destination.mkdir(mode=0o700)
        fd = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        pin = hashlib.sha256(content).hexdigest()
        worker.copy_payload(self.fd, fd, "kernel", pin, 0o440)
        installed = destination / "kernel"
        self.assertEqual(installed.read_bytes(), content)
        self.assertEqual(installed.stat().st_mode & 0o777, 0o440)
        with self.assertRaises(FileExistsError):
            worker.copy_payload(self.fd, fd, "kernel", pin, 0o440)
        self.assertEqual(installed.read_bytes(), content)
        with self.assertRaisesRegex(worker.Refused, "source pin"):
            worker.copy_payload(self.fd, fd, "kernel", "0" * 64, 0o440)

    def test_mutation_between_admission_and_copy_does_not_certify_changed_payload(self):
        original = b"original reviewed bytes"
        source = self.file("kernel", original)
        destination = self.path / "destination"
        destination.mkdir(mode=0o700)
        fd = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        real_digest = worker.digest

        def mutate_after_hash(handle, limit):
            value = real_digest(handle, limit)
            source.write_bytes(b"unreviewed replacement")
            return value

        with patch.object(worker, "digest", side_effect=mutate_after_hash):
            with self.assertRaisesRegex(worker.Refused, "changed during custody transfer"):
                worker.copy_payload(self.fd, fd, "kernel",
                                    hashlib.sha256(original).hexdigest(), 0o440)
        self.assertEqual((destination / "kernel").stat().st_mode & 0o777, 0o600)

    def test_descriptor_custody_does_not_follow_replaced_input_name(self):
        original = self.file("kernel")
        fd = worker.open_file(self.fd, "kernel", os.getuid(), 0o600)
        self.addCleanup(os.close, fd)
        original.rename(self.path / "retained")
        os.symlink("/dev/null", original)
        self.assertEqual(worker.digest(fd, 1024),
                         hashlib.sha256(b"synthetic reviewed input").hexdigest())
        with self.assertRaises(OSError):
            worker.open_file(self.fd, "kernel", os.getuid(), 0o600)

    @unittest.skipUnless(sys.platform == "darwin", "Native APFS reservation contract")
    def test_native_reservation_is_complete_and_does_not_recreate_a_disk(self):
        content = b"synthetic ext4 input"
        self.file("root.img", content)
        state = self.path / "state"
        state.mkdir(mode=0o700)
        fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        # Exercise the real native allocator with a small synthetic disk, not 8 GiB.
        with patch.object(worker, "DISK_BYTES", 1024 * 1024):
            pin = hashlib.sha256(content).hexdigest()
            worker.reserve_disk(fd, self.fd, pin)
            disk = state / "disk.img"
            self.assertEqual(disk.stat().st_size, 1024 * 1024)
            self.assertGreaterEqual(disk.stat().st_blocks * 512, 1024 * 1024)
            self.assertEqual(disk.read_bytes()[:21], b"synthetic ext4 input\0")
            with self.assertRaises(FileExistsError):
                worker.reserve_disk(fd, self.fd, pin)
            disk.chmod(0o600)
            handle = worker.open_file(fd, "disk.img", os.getuid(), 0o600)
            self.addCleanup(os.close, handle)
            worker.verify_disk(handle)

            def volume(available):
                return os.statvfs_result((4096, 4096, 0, 0, available // 4096, 0, 0, 0, 0, 255))

            # A discarded (partially allocated) disk stays admitted only with backing host space.
            sparse = SimpleNamespace(st_size=1024 * 1024, st_blocks=0)
            with patch.object(worker, "inspect", return_value=sparse), \
                        patch.object(worker.os, "fstatvfs",
                                 return_value=volume(1024**3 + 1024 * 1024)):
                worker.verify_disk(handle)
            with patch.object(worker, "inspect", return_value=sparse), \
                    patch.object(worker.os, "fstatvfs",
                                 return_value=volume(1024**3 + 1024 * 1024 - 4096)):
                with self.assertRaisesRegex(worker.Refused, "lost its fixed"):
                    worker.verify_disk(handle)
            os.truncate(disk, 128)
            with self.assertRaisesRegex(worker.Refused, "lost its fixed"):
                worker.verify_disk(handle)

    def test_disk_reservation_refuses_one_byte_below_required_host_space(self):
        content = b"synthetic root image"
        self.file("root.img", content)
        pin = hashlib.sha256(content).hexdigest()
        disk_bytes = 1024**2
        volume = SimpleNamespace(f_bavail=1024**3 + disk_bytes - 1, f_frsize=1)
        with patch.object(worker.os, "fstatvfs", return_value=volume), \
                patch.object(worker, "DISK_BYTES", disk_bytes):
            with self.assertRaisesRegex(worker.Refused, "Not enough free host space"):
                worker.reserve_disk(self.fd, self.fd, pin)
        self.assertFalse((self.path / "disk.img").exists())

    @unittest.skipUnless(sys.platform == "darwin", "Native APFS reservation contract")
    def test_disk_reservation_accepts_exact_and_surplus_host_space(self):
        content = b"synthetic root image"
        self.file("root.img", content)
        pin = hashlib.sha256(content).hexdigest()
        disk_bytes = 1024**2
        for surplus in (0, 1):
            with self.subTest(surplus=surplus), patch.object(worker, "DISK_BYTES", disk_bytes):
                state = self.path / str(surplus)
                state.mkdir()
                fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    fstatvfs = os.fstatvfs

                    def volume(handle):
                        if handle == fd:
                            return SimpleNamespace(f_bavail=1024**3 + disk_bytes + surplus, f_frsize=1)
                        return fstatvfs(handle)

                    with patch.object(worker.os, "fstatvfs", side_effect=volume):
                        worker.reserve_disk(fd, self.fd, pin)
                finally:
                    os.close(fd)
                self.assertEqual((state / "disk.img").stat().st_size, disk_bytes)

    def test_identity_collision_never_adopts_an_unrelated_record(self):
        for inventory in ({worker.ACCOUNT: 900}, {"unrelated": worker.IDENTITY}):
            with patch.object(worker, "identity_inventory", return_value=inventory):
                with patch.object(worker, "checked", side_effect=AssertionError("no writes")):
                    with self.assertRaisesRegex(worker.Refused, "already exists"):
                        worker.create_identities("synthetic-user", "synthetic-group")

    def test_signed_system_ids_do_not_block_inventory_or_hide_worker_collisions(self):
        rows = b"system -2\nlegacy -1\nlower -2147483648\nupper 2147483647\n"
        collision = None

        def directory_service(args, timeout=15):
            kind = args[3].strip("/")
            if len(args) == 4:
                return b"system\nlegacy\nlower\nupper\n"
            self.assertEqual(args[:3], ["/usr/bin/dscl", ".", "-list"])
            return rows + (b"collision 498\n" if kind == collision else b"")

        with patch.object(worker, "checked", side_effect=directory_service), \
                patch.object(worker, "IDENTITY", 498), patch.object(worker, "GROUP_ID", 498):
            worker.refuse_existing_identities()
            self.assertEqual(worker.identity_inventory("Users", "UniqueID"), {
                "system": 4294967294, "legacy": 4294967295,
                "lower": 2147483648, "upper": 2147483647,
            })
            for collision in ("Users", "Groups"):
                with self.subTest(kind=collision):
                    with self.assertRaisesRegex(worker.Refused, "already exists"):
                        worker.create_identities("synthetic-user", "synthetic-group")

    def test_inventory_refuses_malformed_non_ascii_out_of_range_and_duplicate_rows(self):
        for rows in (
            b"missing\n", b"multiple 1 2\n", b"invalid --2\n",
            "nonascii ١٢\n".encode(), b"upper 2147483648\n", b"lower -2147483649\n",
            b"alias 498\nalias 900\n",
        ):
            with self.subTest(rows=rows), patch.object(worker, "checked", return_value=rows):
                with self.assertRaises(worker.Refused):
                    worker.identity_inventory("Users", "UniqueID")

    def test_protected_peer_derives_existing_identity_and_refuses_duplicate_uid(self):
        for uid, gid, native_uid, native_gid in (
            ("1234", "5678", 1234, 5678),
            ("-2147483648", "-1", 2147483648, 4294967295),
        ):
            record = plistlib.dumps({
                "dsAttrTypeStandard:GeneratedUID": ["synthetic-protected-uuid"],
                "dsAttrTypeStandard:UniqueID": [uid],
                "dsAttrTypeStandard:PrimaryGroupID": [gid],
            })
            inventory = (worker.PROTECTED_ACCOUNT + " " + uid + "\nsystem -2\n").encode()

            def directory_service(args, timeout=15):
                return record if "-plist" in args else inventory

            with self.subTest(uid=uid), \
                    patch.object(worker, "checked", side_effect=directory_service):
                self.assertEqual(read_protected_identity(), {
                    "uid": native_uid, "gid": native_gid, "uuid": "synthetic-protected-uuid",
                })
                inventory += ("alias " + uid + "\n").encode()
                with self.assertRaisesRegex(worker.Refused, "UID must remain exclusive"):
                    read_protected_identity()

    def test_protected_identity_refuses_invalid_fields_and_privileged_or_worker_uid(self):
        for uid, gid in (
            (["0"], ["20"]), (["498"], ["20"]), (["900", "901"], ["20"]),
            (["900"], ["-2147483649"]), (["2147483648"], ["20"]),
        ):
            record = plistlib.dumps({
                "dsAttrTypeStandard:GeneratedUID": ["synthetic-protected-uuid"],
                "dsAttrTypeStandard:UniqueID": uid,
                "dsAttrTypeStandard:PrimaryGroupID": gid,
            })

            def directory_service(args, timeout=15):
                return (record if "-plist" in args
                        else (worker.PROTECTED_ACCOUNT + " " + uid[0] + "\n").encode())

            with self.subTest(uid=uid, gid=gid), \
                    patch.object(worker, "IDENTITY", 498), \
                    patch.object(worker, "checked", side_effect=directory_service):
                with self.assertRaises(worker.Refused):
                    read_protected_identity()

    def test_fixed_lock_stays_in_the_trusted_database_parent(self):
        run = self.path / "run"
        run.mkdir(mode=0o775)

        @contextlib.contextmanager
        def synthetic_directory(path):
            target = run if path == "/private/var/run" else self.path
            self.assertIn(path, ("/private/var/db", "/private/var/run"))
            fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                yield fd
            finally:
                os.close(fd)

        with patch.object(worker, "directory", synthetic_directory):
            with worker.locked():
                lock = self.path / (worker.LABEL + ".lock")
                self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
                self.assertEqual(list(run.iterdir()), [])
                with self.assertRaises(BlockingIOError):
                    with worker.locked():
                        self.fail("The fixed custody lock must stay exclusive")

    def test_stop_refuses_an_unrelated_definition_without_touching_launchd(self):
        self.file(worker.LABEL + ".plist", plistlib.dumps({"Label": "unrelated"})).chmod(0o644)

        @contextlib.contextmanager
        def synthetic_directory(path):
            self.assertEqual(path, "/Library/LaunchDaemons")
            yield self.fd

        with patch.object(worker, "directory", synthetic_directory):
            with patch.object(worker, "command", side_effect=AssertionError("no launchd calls")):
                with self.assertRaisesRegex(worker.Refused, "unrelated definition"):
                    worker.lifecycle("stop")

    def test_stop_uses_only_the_fixed_service_and_preserves_disk_on_unknown_stop(self):
        self.file(worker.LABEL + ".plist", worker.daemon()).chmod(0o644)
        disk = self.file("disk.img", b"retain this active disk")
        calls = []

        @contextlib.contextmanager
        def synthetic_directory(path):
            self.assertEqual(path, "/Library/LaunchDaemons")
            yield self.fd

        def native(arguments, timeout=15):
            calls.append(arguments)
            return subprocess.CompletedProcess(arguments, 0, b"", b"")

        with patch.object(worker, "directory", synthetic_directory), \
                patch.object(worker, "command", side_effect=native), \
                patch.object(worker, "protected_identity", side_effect=AssertionError("stop uses installed identity")), \
                patch.object(worker.time, "monotonic", side_effect=[0, 121]):
            with self.assertRaisesRegex(worker.Refused, "stop is unconfirmed"):
                worker.lifecycle("stop")
        self.assertEqual(calls, [
            ["/bin/launchctl", "print", "system/" + worker.LABEL],
            ["/bin/launchctl", "bootout", "system/" + worker.LABEL],
            ["/bin/launchctl", "print", "system/" + worker.LABEL],
        ])
        self.assertEqual(disk.read_bytes(), b"retain this active disk")

    @unittest.skipUnless(sys.platform == "darwin", "Native APFS reservation contract")
    def test_pinned_bootstrap_admits_custody_and_start_rejects_later_permission_reuse(self):
        roots = {name: self.path / name for name in ("db", "inputs", "helpers", "daemons", "adopted", "run")}
        for path in roots.values():
            path.mkdir(mode=0o700)
        (roots["adopted"] / SOURCE.name).write_bytes(SOURCE.read_bytes())
        (roots["adopted"] / SOURCE.name).chmod(0o600)
        pins = {}
        for name in worker.LIMITS:
            content = (struct.pack("<II", 0xFEEDFACF, 0x0100000C) + b"synthetic binary"
                       if name == "worker" else b"synthetic " + name.encode())
            path = roots["inputs"] / name
            path.write_bytes(content)
            path.chmod(0o600)
            pins[name] = hashlib.sha256(content).hexdigest()
        mapping = {
            worker.INPUT: roots["inputs"], "/private/var/db": roots["db"],
            "/Library/PrivilegedHelperTools": roots["helpers"],
            "/Library/LaunchDaemons": roots["daemons"],
            str(SOURCE.parent): roots["adopted"],
            "/private/var/run": roots["run"],
        }
        records = {"Users": {}, "Groups": {}}
        calls = []
        extra_group = False
        service_loaded = False
        service_disabled = False

        @contextlib.contextmanager
        def synthetic_directory(path):
            if path in mapping:
                target = mapping[path]
            else:
                self.assertTrue(path == worker.BASE or path.startswith(worker.BASE + "/"))
                target = roots["db"] / worker.LABEL / path[len(worker.BASE):].lstrip("/")
            fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                yield fd
            finally:
                os.close(fd)

        def native(args, timeout=15):
            calls.append(args)
            output = b""
            if args[0] == "/usr/bin/dscl":
                if "-create" in args:
                    kind, name = args[3].strip("/").split("/")
                    records[kind].setdefault(name, {})[args[4]] = [args[5]]
                elif "-read" in args:
                    kind, name = args[4].strip("/").split("/")
                    output = plistlib.dumps({
                        ("dsAttrTypeNative:" if key == "IsHidden" else "dsAttrTypeStandard:") + key: value
                        for key, value in records[kind][name].items()
                    })
                elif "-search" in args:
                    output = b"unrelated group\n" if extra_group else b""
                else:
                    kind = args[3].strip("/")
                    attribute = args[4] if len(args) == 5 else None
                    output = "\n".join(
                        name + (" " + values[attribute][0] if attribute else "")
                        for name, values in records[kind].items()
                    ).encode()
            elif args[0] == "/usr/bin/codesign":
                if "--display" in args:
                    output = plistlib.dumps({"com.apple.security.virtualization": True})
            elif args[0] == "/bin/launchctl":
                nonlocal service_loaded, service_disabled
                if args[1] == "print":
                    if not service_loaded:
                        return subprocess.CompletedProcess(args, 113, b"", b"Could not find service")
                elif args[1] == "print-disabled":
                    state = "disabled" if service_disabled else "enabled"
                    output = f'disabled services = {{\n "{worker.LABEL}" => {state}\n}}\n'.encode()
                elif args[1] in ("disable", "enable"):
                    service_disabled = args[1] == "disable"
                else:
                    if args[1] == "bootstrap":
                        self.assertFalse(service_disabled)
                    service_loaded = args[1] == "bootstrap"
            else:
                self.fail("Bootstrap/admission cannot run another native program: " + repr(args))
            return subprocess.CompletedProcess(args, 0, output, b"")

        with patch.object(worker, "directory", synthetic_directory), \
                patch.object(worker, "command", side_effect=native), \
                patch.object(worker, "PRODUCTION_PINS", pins), \
                patch.object(worker, "DISK_BYTES", 1024 * 1024):
            existing_socket = roots["db"] / (worker.LABEL + ".sock")
            existing_socket.write_bytes(b"unrelated endpoint custody")
            with self.assertRaisesRegex(worker.Refused, "Existing worker socket"):
                worker.bootstrap()
            self.assertEqual(records, {"Users": {}, "Groups": {}})
            self.assertEqual(existing_socket.read_bytes(), b"unrelated endpoint custody")
            existing_socket.unlink()
            installed = roots["db"] / worker.LABEL
            with patch.object(worker.os, "fstatvfs",
                              return_value=SimpleNamespace(f_bavail=1, f_frsize=1)):
                with self.assertRaisesRegex(worker.Refused, "Not enough free host space"):
                    worker.bootstrap()
            self.assertFalse(installed.exists())
            self.assertEqual(records, {"Users": {}, "Groups": {}})
            worker.bootstrap()
            receipt = worker.admission()
            self.assertEqual(receipt["pins"], pins)
            self.assertEqual(receipt["protectedPeer"], self.peer)
            self.assertEqual(receipt["userUUID"],
                             records["Users"][worker.ACCOUNT]["GeneratedUID"][0])
            self.assertEqual(receipt["groupUUID"],
                             records["Groups"][worker.ACCOUNT]["GeneratedUID"][0])
            self.assertEqual(set((installed / "payload").iterdir()),
                             {installed / "payload" / name for name in pins if name != "root.img"})
            self.assertEqual(plistlib.loads((roots["daemons"] / (worker.LABEL + ".plist")).read_bytes())
                             ["ProgramArguments"],
                             ["/usr/bin/env", "-i", "HOME=/var/empty",
                              "PATH=/usr/bin:/bin", worker.BASE + "/payload/worker"])
            socket = plistlib.loads((roots["daemons"] / (worker.LABEL + ".plist")).read_bytes())["Sockets"]["Control"]
            self.assertEqual(socket["SockPathName"],
                             "/private/var/db/ai.grogu.member-worker-socket/control.sock")
            socket_dir = roots["db"] / (worker.LABEL + "-socket")
            self.assertEqual(oct(socket_dir.stat().st_mode & 0o7777), "0o731")
            self.assertEqual((socket["SockPathOwner"], socket["SockPathGroup"], socket["SockPathMode"]),
                             (900, 901, 0o600))
            self.assertFalse(any(args[0] == "/bin/launchctl" for args in calls))
            with patch.object(worker, "protected_identity",
                              return_value={**self.peer, "uid": 902}):
                with self.assertRaisesRegex(worker.Refused, "peer identity differs"):
                    worker.lifecycle("start")
            self.assertFalse(any(args[0] == "/bin/launchctl" for args in calls))
            extra_group = True
            with self.assertRaisesRegex(worker.Refused, "supplemental permissions"):
                worker.lifecycle("start")
            self.assertFalse(any(args[0] == "/bin/launchctl" for args in calls))
            self.assertEqual((installed / "state/disk.img").stat().st_size, 1024 * 1024)

            extra_group = False
            service_loaded = True
            replacement = struct.pack("<II", 0xFEEDFACF, 0x0100000C) + b"repaired binary"
            (roots["inputs"] / "worker").write_bytes(replacement)
            disk_before = (installed / "state/disk.img").stat().st_ino
            changed = {**pins, "kernel": "0" * 64,
                       "worker": hashlib.sha256(replacement).hexdigest()}
            with patch.object(worker, "PRODUCTION_PINS", changed):
                with self.assertRaisesRegex(worker.Refused, "Only the reviewed worker"):
                    worker.replace_worker()
            self.assertTrue(service_loaded)
            self.assertNotEqual((installed / "payload/worker").read_bytes(), replacement)
            # Existing installations predate the socket directory.
            definition = roots["daemons"] / (worker.LABEL + ".plist")
            definition.write_bytes(worker.daemon(
                self.peer, worker.LEGACY_SOCKET, process_type="Background"))
            socket_dir.rmdir()
            repaired = {**pins, "worker": changed["worker"]}
            with patch.object(worker, "PRODUCTION_PINS", repaired):
                worker.replace_worker()
                self.assertEqual(definition.read_bytes(), worker.daemon(self.peer))
                self.assertEqual(plistlib.loads(definition.read_bytes())["ProcessType"], "Standard")
                self.assertEqual(oct(socket_dir.stat().st_mode & 0o7777), "0o731")
                self.assertTrue(service_loaded)
                self.assertEqual((installed / "payload/worker").read_bytes(), replacement)
                self.assertEqual(oct((installed / "payload/worker").stat().st_mode & 0o777), "0o550")
                self.assertEqual(worker.admission()["pins"], repaired)
            self.assertEqual((installed / "state/disk.img").stat().st_ino, disk_before)
            self.assertEqual((roots["helpers"] / (worker.LABEL + "-install.py")).read_bytes(),
                             SOURCE.read_bytes())
            self.assertEqual(set((installed / "payload").iterdir()),
                             {installed / "payload" / name for name in pins if name != "root.img"})

            for entry in roots["inputs"].iterdir():
                entry.unlink()
            candidate = {**repaired}
            for name in ("seed.iso", "control.iso"):
                data = ("replacement " + name).encode()
                path = roots["inputs"] / name
                path.write_bytes(data)
                path.chmod(0o600)
                candidate[name] = hashlib.sha256(data).hexdigest()
            control = roots["inputs"] / "control.iso"
            original_control = control.read_bytes()
            old_receipt = (installed / "receipt.plist").read_bytes()
            native_definition = definition.read_bytes()
            socket_before = socket_dir.stat().st_ino
            old_installer = (roots["helpers"] / (worker.LABEL + "-install.py")).read_bytes()
            old_media = {name: (installed / "payload" / name).read_bytes()
                         for name in ("seed.iso", "control.iso")}
            next_media = {name: (roots["inputs"] / name).read_bytes() for name in old_media}
            (roots["adopted"] / SOURCE.name).write_bytes(old_installer + b"\n# Candidate\n")
            write = worker.write_replacement

            def refuse_candidate_receipt(parent, name, data, mode):
                if name == "receipt.plist" and plistlib.loads(data)["pins"] == candidate:
                    raise OSError("synthetic receipt failure")
                write(parent, name, data, mode)

            with patch.object(worker, "PRODUCTION_PINS", candidate), \
                    patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", repaired):
                control.write_bytes(b"wrong control")
                with self.assertRaisesRegex(worker.Refused, "source pin"):
                    worker.replace_guest_media()
                self.assertTrue(service_loaded)
                self.assertFalse((installed / worker.MEDIA_STAGE).exists())
                control.write_bytes(original_control)
                verify_disk = worker.verify_disk

                def refuse_lost_headroom(fd, headroom=0):
                    if headroom and (installed / worker.MEDIA_STAGE / "control.iso").exists():
                        raise worker.Refused("synthetic staged disk headroom failure")
                    verify_disk(fd, headroom)

                with patch.object(worker, "verify_disk", side_effect=refuse_lost_headroom):
                    with self.assertRaisesRegex(worker.Refused, "staged disk headroom"):
                        worker.replace_guest_media()
                self.assertTrue(service_loaded)
                self.assertFalse(service_disabled)
                self.assertFalse((installed / worker.MEDIA_STAGE).exists())
                with patch.object(worker, "write_replacement", side_effect=refuse_candidate_receipt):
                    with self.assertRaisesRegex(worker.Refused, "previous custody restored"):
                        worker.replace_guest_media()
                self.assertTrue(service_loaded)
                self.assertFalse(service_disabled)
                self.assertEqual((installed / "receipt.plist").read_bytes(), old_receipt)
                self.assertEqual((roots["helpers"] / (worker.LABEL + "-install.py")).read_bytes(),
                                 old_installer)
                self.assertFalse((installed / worker.MEDIA_STAGE).exists())
                worker.replace_guest_media()
                self.assertFalse(service_loaded)
                self.assertTrue(service_disabled)
                self.assertFalse((installed / worker.MEDIA_STAGE).exists())
                after = worker.admission()
                self.assertEqual(after["pins"], candidate)
                self.assertEqual(after["userUUID"], receipt["userUUID"])
                self.assertEqual(after["groupUUID"], receipt["groupUUID"])
                self.assertEqual(after["protectedPeer"], self.peer)
                self.assertEqual(definition.read_bytes(), native_definition)
                self.assertEqual(socket_dir.stat().st_ino, socket_before)
                self.assertEqual((installed / "state/disk.img").stat().st_ino, disk_before)
                worker.lifecycle("start")
                self.assertTrue(service_loaded)
                self.assertFalse(service_disabled)
                self.assertFalse((installed / worker.MEDIA_START).exists())
                for pending_start in (False, True):
                    with self.subTest(rollback_pending_start=pending_start):
                        if pending_start:
                            for name, data in next_media.items():
                                (roots["inputs"] / name).write_bytes(data)
                            worker.replace_guest_media()
                            self.assertTrue((installed / worker.MEDIA_START).exists())
                        for name, data in old_media.items():
                            (roots["inputs"] / name).write_bytes(data)
                        prior = roots["inputs"] / worker.MEDIA_ROLLBACK_INSTALLER
                        prior.write_bytes(b"wrong installer")
                        prior.chmod(0o600)
                        with patch.object(worker, "MEDIA_ROLLBACK_INSTALLER_SHA256",
                                          hashlib.sha256(old_installer).hexdigest()):
                            with self.assertRaisesRegex(worker.Refused, "rollback installer"):
                                worker.replace_guest_media(reverse=True)
                            self.assertEqual(service_loaded, not pending_start)
                            prior.write_bytes(old_installer)
                            worker.replace_guest_media(reverse=True)
                        prior.unlink()
                        self.assertFalse(service_loaded)
                        self.assertTrue(service_disabled)
                        self.assertEqual(worker.admission(repaired)["pins"], repaired)
                        self.assertEqual((roots["helpers"] / (worker.LABEL + "-install.py")).read_bytes(),
                                         old_installer)
                        self.assertEqual((installed / "state/disk.img").stat().st_ino, disk_before)
                        with patch.object(worker, "PRODUCTION_PINS", repaired):
                            worker.lifecycle("start")
                        self.assertTrue(service_loaded)
                        self.assertFalse(service_disabled)
                        self.assertFalse((installed / worker.MEDIA_START).exists())


if __name__ == "__main__":
    unittest.main()
