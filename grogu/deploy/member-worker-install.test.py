"""Synthetic custody tests. No root, accounts, sudo, service, or VM operations."""

import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import runpy
import shutil
from types import SimpleNamespace
import plistlib
import subprocess
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid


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

    @unittest.skipUnless(sys.platform == "darwin", "Native macOS member-files custody")
    def test_member_files_preflight_precedes_group_and_parent_changes(self):
        home = self.path / worker.PROTECTED_ACCOUNT
        state = home / "state"
        share = state / "member-files"
        members = share / "members"
        for directory in (home, state, share, members):
            directory.mkdir(mode=0o700)
        library = home / "Library"
        library.mkdir(mode=0o755)
        library.chmod(0o755)
        for name in ("Contacts", "Preferences"):
            (library / name).mkdir(mode=0o755)
        entry = home / "entry"
        entry.mkdir(mode=0o755)
        entry.chmod(0o755)
        for name in ("entry.mjs", "release.mjs"):
            (entry / name).write_bytes(b"// synthetic bundled code")
            (entry / name).chmod(0o644)
        sibling = home / "unexpected"
        sibling.mkdir(mode=0o755)
        sibling.chmod(0o755)
        private_file = state / "private.sqlite"
        private_file.write_bytes(b"synthetic private state")
        private_file.chmod(0o600)
        upload = members / "upload.bin"
        upload.write_bytes(b"synthetic upload")
        upload.chmod(0o600)
        group_changed = False
        original_stat, original_fstat = os.stat, os.fstat
        entry_inode = entry.stat().st_ino

        def as_wheel(info):
            if info.st_ino != entry_inode:
                return info
            fields = list(info)
            fields[5] = 0
            return os.stat_result(fields)

        def group(*, create=False):
            nonlocal group_changed
            group_changed |= create
            return os.getgid()

        with patch.object(worker, "directory", return_value=contextlib.nullcontext(self.fd)), \
                patch.object(worker, "protected_identity", return_value={"uid": os.getuid()}), \
                patch.object(worker, "require_paired_maintenance"), \
                patch.object(worker, "loaded", return_value=True) as loaded, \
                patch.object(worker, "production_pins"), \
                patch.object(worker, "locked") as locked, \
                patch.object(worker.sys, "platform", "darwin"), \
                patch.object(worker.os, "uname", return_value=SimpleNamespace(machine="arm64")), \
                patch.object(worker.os, "geteuid", return_value=0), \
                patch.object(worker.os, "stat", side_effect=lambda *a, **k: as_wheel(original_stat(*a, **k))), \
                patch.object(worker.os, "fstat", side_effect=lambda fd: as_wheel(original_fstat(fd))), \
                patch.object(worker, "member_files_group", side_effect=group):
            with self.assertRaisesRegex(worker.Refused, "protected sibling is not private"):
                worker.main(["preflight-member-files"])
            self.assertFalse(group_changed)
            self.assertEqual(state.stat().st_mode & 0o777, 0o700)
            sibling.rmdir()
            invalid = members / "not-an-upload"
            invalid.symlink_to(private_file)
            with self.assertRaisesRegex(worker.Refused, "links or special files"):
                worker.main(["preflight-member-files"])
            invalid.unlink()
            if sys.platform == "darwin":
                subprocess.run(["/bin/chmod", "+a", "everyone allow list", str(library)], check=True)
                try:
                    with self.assertRaisesRegex(worker.Refused, "Extended ACL"):
                        worker.main(["preflight-member-files"])
                finally:
                    subprocess.run(["/bin/chmod", "-N", str(library)], check=True)
            worker.main(["preflight-member-files"])
            self.assertFalse(group_changed)
            loaded.assert_not_called()
            locked.assert_not_called()
            self.assertEqual(library.stat().st_mode & 0o777, 0o755)
            self.assertEqual(upload.stat().st_mode & 0o777, 0o600)
            loaded.return_value = False
            sibling.mkdir(mode=0o755)
            sibling.chmod(0o755)
            with self.assertRaisesRegex(worker.Refused, "protected sibling is not private"):
                worker.prepare_member_files()
            self.assertFalse(group_changed)
            sibling.rmdir()
            worker.prepare_member_files()
            self.assertTrue(group_changed)
            self.assertEqual(library.stat().st_mode & 0o777, 0o700)
            self.assertEqual(entry.stat().st_mode & 0o777, 0o755)
            self.assertEqual(home.stat().st_mode & 0o777, 0o710)
            self.assertEqual(state.stat().st_mode & 0o777, 0o710)
            self.assertEqual(members.stat().st_mode & 0o777, 0o750)
            self.assertEqual(upload.stat().st_mode & 0o777, 0o640)
            self.assertEqual(private_file.stat().st_mode & 0o777, 0o600)
            self.assertEqual(upload.read_bytes(), b"synthetic upload")
            worker.prepare_member_files()

    def test_interrupted_member_files_group_can_resume_without_adopting_conflicts(self):
        prefix = "dsAttrTypeStandard:"
        name = worker.MEMBER_FILES_GROUP
        group = {prefix + "GeneratedUID": [str(uuid.uuid4())]}
        other_groups = {"staff": 20}
        receipt = {"groupUUID": str(uuid.uuid4()), "userUUID": str(uuid.uuid4())}
        other_memberships = []
        writes = []

        def dscl(argv):
            if "-read" in argv:
                if argv[-1] == f"/Groups/{worker.ACCOUNT}":
                    return plistlib.dumps({
                        prefix + "GeneratedUID": [receipt["groupUUID"]],
                        prefix + "PrimaryGroupID": [str(worker.GROUP_ID)],
                    })
                if argv[-1] == f"/Users/{worker.ACCOUNT}":
                    return plistlib.dumps({
                        prefix + "GeneratedUID": [receipt["userUUID"]],
                        prefix + "UniqueID": [str(worker.IDENTITY)],
                        prefix + "PrimaryGroupID": [str(worker.GROUP_ID)],
                        prefix + "NFSHomeDirectory": ["/var/empty"],
                        prefix + "UserShell": ["/usr/bin/false"],
                        prefix + "AuthenticationAuthority": [";DisabledUser;"],
                        "dsAttrTypeNative:IsHidden": ["1"],
                    })
                return plistlib.dumps(group)
            if argv[2] == "-list":
                if argv[3] == "/Users":
                    identifier = worker.IDENTITY if argv[4] == "UniqueID" else worker.GROUP_ID
                    return f"syntheticUser 20\n{worker.ACCOUNT} {identifier}\n".encode()
                if len(argv) == 4:
                    return f"staff\n{name}\n{worker.ACCOUNT}\n".encode()
                lines = [f"{key} {value}" for key, value in other_groups.items()]
                lines.append(f"{worker.ACCOUNT} {worker.GROUP_ID}")
                lines.append(" ".join([name, *group.get(prefix + "PrimaryGroupID", [])]))
                return "\n".join(lines).encode()
            if argv[2] == "-search":
                if argv[4] == "GroupMembers":
                    return b""
                return "\n".join(f"{key}\t\tGroupMembership = (\n    {worker.ACCOUNT}\n)"
                                 for key in [name, *other_memberships]).encode()
            field, *values = argv[4:]
            writes.append(field)
            group[prefix + field] = values
            return b""

        with patch.object(worker, "checked", side_effect=dscl), \
                patch.object(worker, "IDENTITY", 498), patch.object(worker, "GROUP_ID", 498):
            planned_gid = worker.member_files_group()
            self.assertFalse(writes)
            self.assertEqual(worker.member_files_group(create=True), planned_gid)
            self.assertEqual(set(group[prefix + "GroupMembership"]), {worker.PROTECTED_ACCOUNT, worker.ACCOUNT})
            self.assertEqual(writes, ["PrimaryGroupID", "GroupMembership"])
            writes.clear()
            worker.verify_identities(receipt)
            other_memberships.append("unrelated")
            with self.assertRaisesRegex(worker.Refused, "supplemental permissions"):
                worker.verify_identities(receipt)
            other_memberships.clear()
            other_groups["conflict"] = planned_gid
            with self.assertRaisesRegex(worker.Refused, "exclusive"):
                worker.member_files_group(create=True)
            other_groups.pop("conflict")
            group[prefix + "GroupMembership"].append("syntheticStranger")
            with self.assertRaisesRegex(worker.Refused, "only the two installed"):
                worker.verify_identities(receipt)
            self.assertFalse(writes)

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
                     ["rollback-guest-media", "/tmp/installer"],
                     ["recover-disk", "/tmp/disk.img"], ["restart"], []):
            with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
                with self.assertRaisesRegex(worker.Refused, "Usage"):
                    worker.main(args)

    @unittest.skipUnless(sys.platform == "darwin" and os.uname().machine == "arm64",
                         "Uses native disk reservation and atomic exchange.")
    def test_disk_recovery_preserves_original_inode_and_bytes(self):
        for interrupted, prior, rebooted in ((False, None, False), (True, None, False),
                                             (False, "settled", False), (False, "unsettled", False),
                                             (False, "copy-interrupted", False),
                                             (False, "rebooted", True)):
            with self.subTest(interrupted=interrupted, prior=prior, rebooted=rebooted):
                self.check_disk_recovery(interrupted, prior, rebooted)

    def check_disk_recovery(self, interrupted, prior, rebooted):
        base = self.path / (prior or ("interrupted" if interrupted else "complete"))
        base.mkdir(mode=0o700)
        state = base / "state"
        source = base / "source"
        state.mkdir(mode=0o750)
        source.mkdir(mode=0o700)
        pristine = b"reviewed root image"
        (source / "root.img").write_bytes(pristine)
        (source / "root.img").chmod(0o600)
        size = 8 * 1024**2
        disk = state / "disk.img"
        damaged = b"damaged guest disk" + bytes(size - len(b"damaged guest disk"))
        disk.write_bytes(damaged)
        disk.chmod(0o600)
        original = disk.stat()
        quarantine = base / worker.DISK_QUARANTINE
        start = base / worker.MEDIA_START
        older = quarantine / "disk.img"
        older_bytes = b"previously recovered guest disk".ljust(size, b"\0")
        if prior in ("settled", "unsettled"):
            quarantine.mkdir(mode=0o700)
            older.write_bytes(older_bytes)
            older.chmod(0o400 if prior == "settled" else 0o644)
            older_inode = older.stat().st_ino

        @contextlib.contextmanager
        def fixture_directory(path):
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                yield fd
            finally:
                os.close(fd)

        pins = {"root.img": "0" * 64 if interrupted else hashlib.sha256(pristine).hexdigest()}
        inhibited = False
        current_boot = b"2D803CFE-6643-4789-A641-F0FA26CC4F13"
        previous_boot = b"BE9FB726-2916-4686-B2B6-FB0F8D1D1127"

        def mark_owner(boot):
            subprocess.run(
                ["/usr/bin/xattr", "-w", worker.OWNER_XATTR.decode(), "v2:" + boot.decode(), disk],
                check=True,
            )

        def inhibit(disabled):
            nonlocal inhibited
            inhibited = disabled

        with patch.object(worker, "BASE", str(base)), \
                patch.object(worker, "INPUT", str(source)), \
                patch.object(worker, "DISK_BYTES", size), \
                patch.object(worker, "directory", fixture_directory), \
                patch.object(worker, "admission"), \
                patch.object(worker, "loaded", return_value=False), \
                patch.object(worker, "current_host_boot", return_value=current_boot), \
                patch.object(worker, "worker_disabled", side_effect=lambda: inhibited), \
                patch.object(worker, "set_worker_disabled", side_effect=inhibit):
            if rebooted:
                marker = f"{original.st_dev}:{original.st_ino}"
                mark_owner(previous_boot)
                with self.assertRaises(worker.Refused):
                    worker.recover_disk(marker, pins)
                inhibited = True
                mark_owner(current_boot)
                with self.assertRaises(worker.Refused):
                    worker.recover_disk(marker, pins)
                self.assertFalse(quarantine.exists())
                self.assertFalse(start.exists())
                mark_owner(previous_boot)
                with fixture_directory(str(base)) as base_fd, fixture_directory(str(source)) as source_fd:
                    worker.retain_recovery_root(base_fd, source_fd, pins["root.img"])
                (source / "root.img").unlink()
                source.rmdir()
            if not prior:
                with self.assertRaisesRegex(worker.Refused, "named disk"):
                    worker.recover_disk(f"{original.st_dev}:{original.st_ino + 1}", pins)
                self.assertFalse(quarantine.exists())
                self.assertFalse(inhibited)
                with patch.object(worker, "available_disk_bytes",
                                  return_value=worker.DISK_FREE_FLOOR + len(pristine)):
                    with self.assertRaisesRegex(worker.Refused, "Not enough free host space"):
                        worker.recover_disk(f"{original.st_dev}:{original.st_ino}",
                                            {"root.img": hashlib.sha256(pristine).hexdigest()})
                self.assertFalse((base / worker.RECOVERY_ROOT).exists())
                self.assertFalse(quarantine.exists())
                self.assertFalse(start.exists())
                self.assertFalse(inhibited)
                self.assertEqual(disk.stat().st_ino, original.st_ino)
            if prior == "unsettled":
                with self.assertRaisesRegex(worker.Refused, "Unexpected file custody"):
                    worker.recover_disk(f"{original.st_dev}:{original.st_ino}", pins)
                self.assertFalse(inhibited)
                self.assertEqual(older.stat().st_ino, older_inode)
                self.assertEqual(disk.stat().st_ino, original.st_ino)
                return
            if prior == "settled":
                image = source / "root.img"
                image.chmod(0o644)
                with self.assertRaisesRegex(worker.Refused, "Unexpected file custody"):
                    worker.recover_disk(f"{original.st_dev}:{original.st_ino}", pins)
                self.assertFalse(inhibited)
                self.assertEqual(older.stat().st_ino, older_inode)
                self.assertEqual(disk.stat().st_ino, original.st_ino)
                image.chmod(0o600)
                with fixture_directory(str(base)) as base_fd, fixture_directory(str(source)) as source_fd:
                    worker.retain_recovery_root(base_fd, source_fd, pins["root.img"])
                image.unlink()
                source.rmdir()
                recovery_root = base / worker.RECOVERY_ROOT
                recovery_root.chmod(0o600)
                recovery_root.write_bytes(b"wrong root")
                recovery_root.chmod(0o400)
                with self.assertRaisesRegex(worker.Refused, "Retained recovery root failed its installed pin"):
                    worker.recover_disk(f"{original.st_dev}:{original.st_ino}", pins)
                self.assertFalse(inhibited)
                self.assertEqual(older.stat().st_ino, older_inode)
                recovery_root.chmod(0o600)
                recovery_root.write_bytes(pristine)
                recovery_root.chmod(0o400)
            if interrupted:
                with self.assertRaisesRegex(worker.Refused, "Payload does not match"):
                    worker.recover_disk(f"{original.st_dev}:{original.st_ino}", pins)
                self.assertFalse(inhibited)
                self.assertFalse(start.exists())
                self.assertFalse((base / worker.RECOVERY_ROOT).exists())
                self.assertFalse(quarantine.exists())
                self.assertEqual(disk.stat().st_ino, original.st_ino)
                self.assertEqual(disk.read_bytes(), damaged)
                return
            if prior == "copy-interrupted":
                with fixture_directory(str(base)) as base_fd, fixture_directory(str(source)) as source_fd:
                    worker.retain_recovery_root(base_fd, source_fd, pins["root.img"])
                real_write = os.write

                def interrupt_copy(fd, chunk):
                    real_write(fd, chunk[:4])
                    raise OSError("copy interrupted")

                with patch.object(worker.os, "write", side_effect=interrupt_copy):
                    with self.assertRaisesRegex(OSError, "copy interrupted"):
                        worker.recover_disk(f"{original.st_dev}:{original.st_ino}", pins)
                self.assertTrue(inhibited)
                self.assertEqual(older.stat().st_size, 4)
                self.assertEqual(disk.stat().st_ino, original.st_ino)
                self.assertFalse(start.exists())
            worker.recover_disk(f"{original.st_dev}:{original.st_ino}", pins)

        self.assertTrue(inhibited)
        self.assertFalse((base / worker.DISK_RECOVERY).exists())
        self.assertEqual(start.read_bytes(), b"start\n")
        retained = quarantine / "disk.img"
        self.assertEqual(retained.stat().st_ino, original.st_ino)
        self.assertEqual(retained.read_bytes(), damaged)
        self.assertEqual(retained.stat().st_mode & 0o777, 0o400)
        with retained.open("rb") as file:
            self.assertIsNone(worker.disk_xattr(file.fileno(), worker.OWNER_XATTR))
        self.assertEqual(quarantine.stat().st_mode & 0o777, 0o700)
        self.assertEqual(disk.read_bytes(), pristine + bytes(size - len(pristine)))
        recovery_root = base / worker.RECOVERY_ROOT
        self.assertEqual(recovery_root.read_bytes(), pristine)
        self.assertEqual(recovery_root.stat().st_mode & 0o777, 0o400)
        if prior == "settled":
            self.assertEqual(list(base.glob(".quarantined-disk*")), [quarantine])
            receipt = plistlib.loads((base / worker.DISK_QUARANTINE_RECEIPT).read_bytes())
            self.assertEqual(receipt["inode"], older_inode)

    @unittest.skipUnless(sys.platform == "darwin", "Native quarantine custody")
    def test_expired_quarantine_waits_for_cold_pair_and_disk_lease_then_finishes_removal(self):
        state = self.path / "state"
        state.mkdir(mode=0o700)
        live = state / "disk.img"
        live.write_bytes(b"new")
        live.chmod(0o600)
        quarantine = self.path / worker.DISK_QUARANTINE
        quarantine.mkdir(mode=0o700)
        disk = quarantine / "disk.img"
        disk.write_bytes(b"old")
        subprocess.run(["/usr/bin/xattr", "-wx", "com.grogu.member-worker.root-check-failed",
                        "01", disk], check=True)
        fault = "v1:cd5dc521-4d4b-4b61-9169-87153c461fbc:1797552787:journal-abort"
        subprocess.run(["/usr/bin/xattr", "-w", "com.grogu.member-worker.last-storage-journal-abort",
                        fault, disk], check=True)
        disk.chmod(0o400)
        marker = self.path / worker.COLD_PAIR
        clock = disk.stat().st_ctime_ns

        with patch.object(worker, "BASE", str(self.path)), \
                patch.object(worker, "DISK_BYTES", disk.stat().st_size), \
                patch.object(worker.time, "time_ns", return_value=clock) as now:
            worker.retire_disk_quarantine(self.fd, live.stat())
            self.assertTrue(disk.exists())
            now.return_value += worker.DISK_QUARANTINE_GRACE_NS
            marker.touch()
            worker.retire_disk_quarantine(self.fd, live.stat(), early=True)
            self.assertTrue(disk.exists())
            marker.unlink()
            with disk.open("rb") as held:
                fcntl.flock(held, fcntl.LOCK_SH)
                with self.assertRaises(BlockingIOError):
                    worker.retire_disk_quarantine(self.fd, live.stat())
                self.assertTrue(disk.exists())
            now.return_value = clock
            with patch.object(worker.os, "rmdir", side_effect=OSError("interrupted cleanup")):
                with self.assertRaisesRegex(OSError, "interrupted cleanup"):
                    worker.retire_disk_quarantine(self.fd, live.stat(), early=True)
            self.assertTrue(quarantine.is_dir())
            self.assertFalse(disk.exists())
            worker.retire_disk_quarantine(self.fd, live.stat())
        self.assertFalse(quarantine.exists())
        self.assertEqual(live.read_bytes(), b"new")
        receipt = plistlib.loads((self.path / worker.DISK_QUARANTINE_RECEIPT).read_bytes())
        self.assertEqual(receipt["root-check-failed"], b"\x01")
        self.assertEqual(receipt["last-storage-journal-abort"], fault.encode("ascii"))

    def test_guest_media_requires_a_reviewed_transition_before_the_host_lock(self):
        with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", None), \
                    self.assertRaisesRegex(worker.Refused, "reviewed prior installation"):
                worker.main(["replace-guest-media"])
            previous = {**worker.PRODUCTION_PINS, "control.iso": "0" * 64}
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous), \
                    patch.object(worker, "MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256", None), \
                    self.assertRaisesRegex(worker.Refused, "No reviewed clean-shutdown predecessor"):
                worker.main(["activate-paired-release"])
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous), \
                    patch.object(worker, "MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256", previous["worker"]), \
                    patch.object(worker, "MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST", True), \
                    self.assertRaisesRegex(worker.Refused, "requires paired host activation"):
                worker.main(["replace-guest-media"])
            previous["root.img"] = "1" * 64
            with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous):
                with self.assertRaisesRegex(worker.Refused, "change only"):
                    worker.main(["replace-guest-media"])

    def test_native_only_transition_requires_the_paired_host_path(self):
        previous = {**worker.PRODUCTION_PINS, "worker": "0" * 64}
        with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous), \
                patch.object(worker, "MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256", previous["worker"]), \
                patch.object(worker, "MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST", True), \
                patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
            self.assertEqual(worker.media_replacement_contract()[2], {"worker"})
            for action in ("replace-worker", "replace-guest-media"):
                with self.subTest(action=action), \
                        self.assertRaisesRegex(worker.Refused, "requires paired host activation"):
                    worker.main([action])
        with patch.object(worker, "MEDIA_REPLACEMENT_FROM_PINS", previous), \
                patch.object(worker, "MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST", False), \
                self.assertRaisesRegex(worker.Refused, "change only"):
            worker.media_replacement_contract()

    def test_cold_staging_uses_the_reviewed_scope_not_the_available_media(self):
        helper = SOURCE.with_name("member-worker-stage-cold-inputs.py")
        artifacts = {
            name: self.file(name, f"qualified synthetic {name}".encode())
            for name in worker.LIMITS
        }
        pins = {
            name: hashlib.sha256(path.read_bytes()).hexdigest()
            for name, path in artifacts.items()
        }
        for scope in ({"worker"}, {"worker", "seed.iso", "control.iso"}):
            with self.subTest(scope=scope):
                previous = {**pins, **dict.fromkeys(scope, "0" * 64)}
                source = SOURCE.read_bytes() + (
                    f"\nPRODUCTION_PINS = {pins!r}\n"
                    f"MEDIA_REPLACEMENT_FROM_PINS = {previous!r}\n"
                    "MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST = True\n"
                    f"ROOT = {os.getuid()}\n"
                ).encode()
                installer = self.file("reviewed-installer.py", source)
                destination = self.path / f"staged-{len(scope)}"
                subprocess.run([
                    sys.executable, "-B", "-I", "-S", str(helper), str(installer),
                    hashlib.sha256(source).hexdigest(), str(self.path),
                    str(artifacts["root.img"]), str(destination),
                ], check=True, capture_output=True)
                actual = {path.name: path.read_bytes() for path in destination.iterdir()}
                self.assertEqual(actual, {
                    name: artifacts[name].read_bytes() for name in scope | {"root.img"}
                })
                for path in destination.iterdir():
                    status = path.stat()
                    self.assertEqual((status.st_uid, status.st_gid, status.st_mode & 0o777),
                                     (self.path.stat().st_uid, self.path.stat().st_gid, 0o600))

    def test_paired_lock_admits_only_the_fixed_daemon_writable_runtime_directory(self):
        run = self.path / "run"
        leaf = run / "ai.grogu.protected.release"
        run.mkdir()
        leaf.mkdir()
        run_info = SimpleNamespace(st_uid=worker.ROOT, st_gid=1, st_mode=0o40775)
        leaf_info = SimpleNamespace(st_uid=worker.ROOT, st_gid=1, st_mode=0o40700)
        with patch.object(worker, "no_acl"):
            with patch.object(worker.os, "fstat", side_effect=[run_info, leaf_info]):
                worker.require_release_lock_at(self.fd)
            run_info.st_mode = 0o40777
            with patch.object(worker.os, "fstat", return_value=run_info), \
                    self.assertRaisesRegex(worker.Refused, "runtime directory custody"):
                worker.require_release_lock_at(self.fd)
            run_info.st_mode = 0o40775
            leaf.rmdir()
            leaf.symlink_to(run, target_is_directory=True)
            with patch.object(worker.os, "fstat", return_value=run_info), \
                    self.assertRaises(OSError):
                worker.require_release_lock_at(self.fd)

    def test_paired_activation_refuses_missing_or_unsettled_shutdown_receipt(self):
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        self.path.chmod(0o750)
        disk = self.file("disk.img")
        clean_receipt = self.release_receipt(disk, boot)
        other_disk_receipt = self.release_receipt(self.file("other.img"), boot)
        disk.write_bytes(b"changed disk after shutdown")
        for owner, clean in ((None, None), (b"v2:" + boot, self.release_receipt(disk, boot)),
                             (None, b"old boot"), (None, other_disk_receipt), (None, clean_receipt)):
            with self.subTest(owner=owner, clean=clean), \
                    patch.object(worker, "directory", return_value=contextlib.nullcontext(self.fd)), \
                    patch.object(worker, "loaded", return_value=False), \
                    patch.object(worker, "verify_disk"), \
                    patch.object(worker, "current_host_boot", return_value=boot), \
                    patch.object(worker, "disk_xattr",
                                 side_effect=lambda fd, name: owner if name == worker.OWNER_XATTR else clean), \
                    patch.object(worker, "check_stopped_filesystem") as check, \
                    patch.object(worker, "checked") as host, \
                    patch.object(worker, "replace_guest_media") as guest:
                with self.assertRaisesRegex(worker.Refused, "No clean guest shutdown receipt"):
                    worker.activate_paired_release()
                check.assert_not_called()
                host.assert_not_called()
                guest.assert_not_called()

    def test_paired_release_rejects_bad_installer_mode_before_maintenance(self):
        installer = self.file(SOURCE.name, SOURCE.read_bytes())
        archive = self.file("backend.tgz")
        media = self.path / "payload"
        media.mkdir(mode=0o700)
        previous = worker.MEDIA_REPLACEMENT_FROM_PINS
        pins = previous.copy()
        for name in ("control.iso", "seed.iso"):
            data = name.encode()
            (media / name).write_bytes(data)
            (media / name).chmod(0o600)
            pins[name] = hashlib.sha256(data).hexdigest()

        @contextlib.contextmanager
        def fixture_directory(directory):
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                yield fd
            finally:
                os.close(fd)

        installer.chmod(0o644)
        self.file("receipt.plist", plistlib.dumps({"pins": previous}))
        service = self.path / "service"
        service.mkdir()
        installed = service / "grogu-release.json"
        installed.write_text(json.dumps({"sourceCommit": "d" * 40}))
        args = ("a" * 40, hashlib.sha256(archive.read_bytes()).hexdigest(),
                hashlib.sha256(installer.read_bytes()).hexdigest(), "d" * 40)
        with patch.object(worker, "__file__", str(installer)), \
                patch.object(worker, "BASE", str(self.path)), \
                patch.object(worker, "PROTECTED_HOME", str(self.path)), \
                patch.object(worker, "PRODUCTION_PINS", pins), \
                patch.object(worker, "MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256", previous["worker"]), \
                patch.object(worker, "directory", fixture_directory), \
                patch.object(worker, "paired_release_lock", return_value=contextlib.nullcontext([False])), \
                patch.object(worker, "locked", return_value=contextlib.nullcontext()), \
                patch.object(worker, "admission"), \
                patch.object(worker, "service_disabled", return_value=False), \
                patch.object(worker, "protected_runtime_loaded", return_value=True), \
                patch.object(worker, "protected_entry_in_maintenance", return_value=False), \
                patch.object(worker, "read_prepared_pair", return_value=args[:2]), \
                patch.object(worker, "protected_release_phase") as host, \
                patch.object(worker, "checked", side_effect=worker.Refused("synthetic runtime stop")):
            installer.chmod(0o600)
            with self.assertRaisesRegex(worker.Refused, "predecessor changed before native admission"):
                worker.paired_release(*args[:3], "c" * 40)
            host.assert_not_called()
            installer.chmod(0o644)
            with self.assertRaisesRegex(worker.Refused, "file custody"):
                worker.paired_release(*args)
            host.assert_not_called()
            installer.chmod(0o600)
            archive.chmod(0o644)
            with self.assertRaisesRegex(worker.Refused, "file custody"):
                worker.paired_release(*args)
            archive.chmod(0o600)
            with self.assertRaisesRegex(worker.Refused, "backend archive does not match"):
                worker.paired_release(args[0], "b" * 64, *args[2:])
            host.assert_not_called()
            lock = [False]
            with patch.object(worker, "paired_release_lock",
                              return_value=contextlib.nullcontext(lock)):
                def refuse_archive(*phase, **options):
                    if phase[0] == "prepare-checked":
                        raise subprocess.CalledProcessError(1, phase)

                host.side_effect = refuse_archive
                with self.assertRaises(subprocess.CalledProcessError):
                    worker.paired_release(*args)
                self.assertFalse(lock[0])
                self.assertEqual([call.args[0] for call in host.call_args_list],
                                 ["entry-pin-check", "prepare-checked", "paired-preparation-clean"])
            host.reset_mock(side_effect=True)
            with self.assertRaisesRegex(worker.Refused, "synthetic runtime stop"):
                worker.paired_release(*args)
            self.assertEqual([call.args[0] for call in host.call_args_list],
                             ["entry-pin-check", "prepare-checked", "begin"])

    @unittest.skipUnless(sys.platform == "darwin", "Native directory exchange contract")
    def test_paired_release_recovers_after_each_cutover_step_with_its_real_lock(self):
        class Interrupted(BaseException):
            pass

        checkpoints = (
                "marker-write", "partial-preparation", "prepare-checked", "begin", "runtime-stop",
                "runtime-inhibit", "worker-shutdown-request", "worker-stop", "stage-record", "copy",
                "host-rename", "host-promoted",
                "activate-paired", "swap", "worker-receipt", "start-marker", "media-commit",
                "resume-check", "enable", "worker-start", "runtime-enable", "runtime-start",
                "entry-ready", "resume-paired", "checked-never-ready")
        guest_steps = {"worker-shutdown-request", "worker-stop", "stage-record", "copy", "swap",
                       "worker-receipt", "start-marker", "media-commit", "enable", "worker-start"}
        for host_only in (False, True):
            for interruption in checkpoints:
                if host_only and interruption in guest_steps:
                    continue
                for reboot in (False, True):
                    if interruption == "checked-never-ready" and (not host_only or not reboot):
                        continue
                    with self.subTest(interruption=interruption, reboot=reboot, host_only=host_only), \
                            tempfile.TemporaryDirectory(dir=self.path) as temporary:
                        self.exercise_paired_interruption(
                            Path(temporary), interruption, Interrupted, reboot, host_only=host_only)

    @unittest.skipUnless(sys.platform == "darwin", "Native release lock contract")
    def test_host_only_activation_refusal_restores_the_installed_predecessor(self):
        self.exercise_paired_interruption(
            self.path, "activation-refused", subprocess.CalledProcessError, False, host_only=True)

    @unittest.skipUnless(sys.platform == "darwin", "Native release lock contract")
    def test_host_only_resume_check_refusal_allows_forward_and_native_resume(self):
        self.exercise_paired_interruption(
            self.path, "check-refused", subprocess.CalledProcessError, False, host_only=True)

    @unittest.skipUnless(sys.platform == "darwin", "Native release lock contract")
    def test_host_only_readiness_refusal_allows_forward_without_reboot(self):
        self.exercise_paired_interruption(
            self.path, "readiness-refused", subprocess.CalledProcessError, False, host_only=True)

    def exercise_paired_interruption(self, root, interruption, interrupted, reboot, *, host_only=False):
        hold, db, helpers, daemons, run = [root / name for name in
                                          ("hold", "db", "helpers", "daemons", "run")]
        base = db / worker.LABEL
        for directory in (hold / "payload", base / "payload", helpers, daemons, run):
            directory.mkdir(parents=True, mode=0o700)
        hold.chmod(0o700)
        run.chmod(0o775)
        (base / "payload").chmod(0o750)
        (base / "state").mkdir(mode=0o750)
        disk = base / "state/disk.img"
        disk.touch(mode=0o600)
        disk_inode = disk.stat().st_ino
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        clean_receipt = self.release_receipt(disk, boot)
        installer_name = worker.LABEL + "-install.py"
        installer = hold / installer_name
        installer.write_bytes(b"candidate installer")
        installed_installer = helpers / installer_name
        installed_installer.write_bytes(b"predecessor installer")
        installed_installer.chmod(0o644)
        archive = hold / "backend.tgz"
        archive.write_bytes(b"candidate transport")
        for path in (installer, archive):
            path.chmod(0o600)
        previous, candidate = {}, {}
        for name in worker.LIMITS:
            data = name.encode()
            previous[name] = candidate[name] = hashlib.sha256(data).hexdigest()
            if name != "root.img":
                path = base / "payload" / name
                path.write_bytes(data)
                path.chmod(0o550 if name == "worker" else 0o440)
        changed = hold / "payload/control.iso"
        if host_only:
            changed.parent.rmdir()
        else:
            changed.write_bytes(b"candidate control.iso")
            changed.chmod(0o600)
            candidate["control.iso"] = hashlib.sha256(changed.read_bytes()).hexdigest()
        receipt = base / "receipt.plist"
        receipt.write_bytes(plistlib.dumps({
            "contract": worker.CONTRACT, "pins": previous, "protectedPeer": self.peer,
            "installerSHA256": hashlib.sha256(installed_installer.read_bytes()).hexdigest(),
        }))
        receipt.chmod(0o600)
        pair = ("a" * 40, hashlib.sha256(archive.read_bytes()).hexdigest())
        predecessor = "d" * 40
        args = (*pair, hashlib.sha256(installer.read_bytes()).hexdigest(), predecessor)
        service, releases = root / "service", root / "releases"
        service.mkdir()
        releases.mkdir()
        manifest = service / "grogu-release.json"
        manifest.write_text(json.dumps({"sourceCommit": predecessor}))
        generation = releases / "generation.json"
        temporary_generation = releases / f"generation.json.{uuid.uuid4()}"
        old_service = releases / "displaced"
        state = {"runtime": True, "runtime_disabled": False, "worker": True,
                 "disabled": False, "maintenance": False, "disk_owned": True}
        prepared = promoted = settled = False
        starts = []
        fired = False
        write_new, write, flock = worker.write_new, worker.write_replacement, worker.fcntl.flock
        copy, swap, discard = worker.copy_payload, worker.swap_media_payload, worker.discard

        def checkpoint(name):
            nonlocal fired
            if name == interruption and not fired:
                fired = True
                raise interrupted(name)

        @contextlib.contextmanager
        def fixture_directory(path):
            target = {"/private/var": root, "/private/var/db": db,
                      "/Library/PrivilegedHelperTools": helpers, "/Library/LaunchDaemons": daemons
                      }.get(path, path)
            fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                yield fd
            finally:
                os.close(fd)

        def host(phase, *values, **kwargs):
            nonlocal prepared, promoted, settled
            if phase in ("prepare-checked", "prepare-host-only"):
                if host_only:
                    self.assertEqual(phase, "prepare-host-only")
                    self.assertEqual(json.loads(values[-1]), previous)
                (releases / "candidate").mkdir()
                (releases / "candidate.tar").write_bytes(b"partial candidate")
                (releases / "preflight-home").mkdir()
                checkpoint("partial-preparation")
                (releases / "candidate").rmdir()
                (releases / "candidate.tar").unlink()
                (releases / "preflight-home").rmdir()
                if reboot and interruption == "partial-preparation":
                    raise subprocess.CalledProcessError(1, phase)
                generation.write_text(json.dumps({
                    "sourceCommit": pair[0], "transportSha256": pair[1], "predecessor": predecessor,
                    "phase": "prepared",
                }))
                if interruption == "prepare-checked" and not fired:
                    os.link(generation, temporary_generation)
                prepared = True
                checkpoint("prepare-checked")
            elif phase == "begin":
                self.assertFalse(temporary_generation.exists())
                state["maintenance"] = True
            elif phase == "drain":
                self.assertTrue(state["runtime"] and manifest.exists())
            elif phase == "paired-preparation-clean":
                self.assertFalse(list(releases.iterdir()))
                self.assertTrue(state["runtime"])
                if not host_only:
                    self.assertTrue(state["maintenance"])
                state["maintenance"] = False
            elif phase == "activate-paired":
                self.assertTrue(prepared and not state["runtime"])
                self.assertEqual(values, pair)
                if interruption == "activation-refused":
                    raise subprocess.CalledProcessError(1, phase)
                if manifest.exists() and not promoted:
                    service.rename(old_service)
                    checkpoint("host-rename")
                service.mkdir(exist_ok=True)
                manifest.write_text(json.dumps({"sourceCommit": pair[0]}))
                promoted = True
                checkpoint("host-promoted")
            elif phase == "resume-check":
                self.assertTrue(promoted and not state["runtime"])
                self.assertEqual(values, pair)
                if interruption == "check-refused":
                    raise subprocess.CalledProcessError(1, phase)
                record = json.loads(generation.read_text())
                record["phase"] = "checked"
                generation.write_text(json.dumps(record))
            elif phase == "ready":
                self.assertTrue(state["runtime"] and not promoted)
                self.assertEqual(json.loads(manifest.read_text())["sourceCommit"], predecessor)
                state["maintenance"] = False
                generation.unlink()
            elif phase == "resume-paired":
                self.assertTrue(promoted and state["runtime"] and state["worker"])
                self.assertEqual(values, pair)
                if interruption == "readiness-refused":
                    raise subprocess.CalledProcessError(1, phase)
                checkpoint("checked-never-ready")
                state["maintenance"] = False
                generation.unlink(missing_ok=True)
                checkpoint("entry-ready")
                settled = True
            checkpoint(phase)

        def lock_disk(fd, flags):
            if os.fstat(fd).st_ino == disk_inode and state["disk_owned"]:
                raise BlockingIOError
            return flock(fd, flags)

        def disk_xattr(_fd, name):
            if state["disk_owned"]:
                return b"v2:" + boot if name == worker.OWNER_XATTR else None
            return clean_receipt if name == worker.CLEAN_STOP_XATTR else None

        def set_disabled(value):
            state["disabled"] = value
            if not value:
                checkpoint("enable")

        def set_runtime_disabled(label, value):
            self.assertEqual(label, worker.PROTECTED_RUNTIME)
            self.assertFalse(state["runtime"])
            if not value and interruption != "activation-refused":
                self.assertEqual(json.loads(generation.read_text())["phase"], "checked")
            state["runtime_disabled"] = value
            checkpoint("runtime-inhibit" if value else "runtime-enable")

        def native(command, timeout=15):
            if command[0] == worker.PROTECTED_CONTROL:
                state["runtime"] = command[1] == "start"
                if state["runtime"]:
                    self.assertFalse(state["runtime_disabled"])
                    starts.append("runtime")
                checkpoint("runtime-" + command[1])
            elif command[1] == "bootstrap":
                self.assertFalse(state["worker"] or state["disabled"])
                state["worker"] = True
                starts.append("worker")
                checkpoint("worker-start")
            elif command[0] == "/bin/launchctl" and command[1] == "kill":
                self.assertFalse(host_only or state["runtime_disabled"] or state["disabled"])
                self.assertEqual(command[2:], ["SIGUSR2", "system/" + worker.LABEL])
                checkpoint("worker-shutdown-request")
                state["disk_owned"] = False
            elif command[0] == "/bin/launchctl" and command[1] == "bootout":
                self.assertFalse(host_only or state["disk_owned"])
                state["worker"] = False
                checkpoint("worker-stop")
            elif command[0] == "/usr/bin/sudo":
                subprocess.run(command[4:], check=True)
            return b""

        def admitted(pins=None, **kwargs):
            installed = plistlib.loads(receipt.read_bytes())
            expected = candidate if pins is None else pins
            self.assertEqual(installed["pins"], expected)
            with fixture_directory(str(base / "payload")) as payload:
                self.assertEqual(worker.payload_hashes(payload), worker.payload_pins(expected))
            return installed

        def interrupted_write(parent, name, data, mode):
            write(parent, name, data, mode)
            milestone = {worker.PAIRED_STAGE: "stage-record", worker.MEDIA_START: "start-marker",
                         "receipt.plist": "worker-receipt"}.get(name)
            if milestone:
                checkpoint(milestone)

        def interrupted_new(parent, name, data, mode=0o600):
            if name in (worker.PAIRED_PREPARATION, f".{worker.PAIRED_PREPARATION}.next"):
                if interruption == "marker-write" and not fired:
                    write_new(parent, name, b"", mode)
                    checkpoint("marker-write")
            write_new(parent, name, data, mode)

        def interrupted_discard(parent, name):
            discard(parent, name)
            if name == worker.PAIRED_STAGE:
                checkpoint("media-commit")

        def interrupted_copy(*values, **options):
            copy(*values, **options)
            checkpoint("copy")

        def interrupted_swap(parent):
            swap(parent)
            checkpoint("swap")

        with patch.object(worker.fcntl, "flock", side_effect=lock_disk), patch.multiple(
                worker, __file__=str(installer), BASE=str(base), PROTECTED_HOME=str(root),
                RELEASE_GROUP=os.getgid(),
                PRODUCTION_PINS=candidate, MEDIA_REPLACEMENT_FROM_PINS=previous,
                MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256=previous["worker"],
                directory=fixture_directory, protected_runtime_loaded=lambda: state["runtime"],
                protected_entry_in_maintenance=lambda: state["maintenance"],
                read_prepared_pair=lambda: pair, protected_release_phase=host,
                loaded=lambda: state["worker"], worker_disabled=lambda: state["disabled"],
                service_disabled=lambda label: state["runtime_disabled"],
                set_service_disabled=set_runtime_disabled,
                set_worker_disabled=set_disabled, current_host_boot=lambda: boot,
                disk_xattr=disk_xattr,
                stopped_release_disk=lambda **_options: contextlib.nullcontext(),
                checked=native, admission=admitted,
                verify_identities=lambda _receipt: None, write_new=interrupted_new,
                write_replacement=interrupted_write, discard=interrupted_discard,
                copy_payload=interrupted_copy, swap_media_payload=interrupted_swap):
            definition = daemons / (worker.LABEL + ".plist")
            definition.write_bytes(worker.daemon(self.peer))
            definition.chmod(0o644)
            if interruption == "activation-refused":
                with self.assertRaises(subprocess.CalledProcessError):
                    worker.paired_release(*args, host_only=True)
                self.assertTrue(state["runtime"] and state["worker"])
                self.assertFalse(state["runtime_disabled"] or state["maintenance"])
                self.assertFalse(generation.exists() or (hold / worker.PAIRED_PREPARATION).exists()
                                 or (run / worker.RELEASE_LOCK).exists())
                return
            expected_failure = {"check-refused": "resume-check",
                                "readiness-refused": "resume-paired"}.get(interruption, interruption)
            with self.assertRaisesRegex(interrupted, expected_failure):
                worker.paired_release(*args, host_only=host_only)
            lock = run / worker.RELEASE_LOCK
            if interruption in ("check-refused", "readiness-refused", "checked-never-ready"):
                record = json.loads(generation.read_text())
                self.assertEqual(record["phase"], "prepared" if interruption == "check-refused" else "checked")
                if reboot:
                    self.assertTrue(lock.is_dir())
                    (lock / worker.RELEASE_OWNER).unlink()
                    lock.rmdir()
                    state["runtime"] = not state["runtime_disabled"]
                self.assertFalse(lock.exists())
                if interruption != "check-refused":
                    # Disable first so KeepAlive cannot load another runtime during promotion.
                    state["runtime_disabled"] = True
                    worker.transition_protected_runtime("stop")
                self.assertTrue(state["maintenance"] and state["worker"])
                self.assertFalse(state["runtime"] or lock.exists())
                successor = ["c" * 40, "e" * 64]
                # The prepared-release suite exercises the real forward promotion.
                manifest.write_text(json.dumps({"sourceCommit": successor[0]}))
                generation.write_text(json.dumps({
                    "sourceCommit": successor[0], "transportSha256": successor[1],
                    "predecessor": pair[0], "phase": "prepared",
                }))
                wrapper = runpy.run_path(str(SOURCE.with_name("protected-release.test.py")))
                result, stderr, events, running = wrapper["PreparedReleaseCommandTest"]().run_release(
                    "resume", arguments=successor, runtime_status=113, release_lock=lock,
                    observe_lock=True)
                self.assertEqual(result, 0, stderr)
                self.assertEqual(events, ["control:status", "resume-check", "launchctl:enable",
                                          "control:start", "resume"])
                self.assertTrue(running and state["worker"])
                self.assertFalse(lock.exists())
                self.assertEqual(admitted()["pins"], previous)
                return
            if interruption == "marker-write":
                self.assertFalse((hold / worker.PAIRED_PREPARATION).exists())
            else:
                self.assertTrue(lock.is_dir())
                self.assertEqual((lock / worker.RELEASE_OWNER).read_text(), " ".join(args[:3]) + "\n")
            if reboot:
                if lock.exists():
                    (lock / worker.RELEASE_OWNER).unlink()
                    lock.rmdir()
                # Launchd reloads the enabled definitions, including the socket-activated worker.
                state.update(runtime=not state["runtime_disabled"], worker=not state["disabled"],
                             maintenance=generation.exists() or (releases / "candidate").exists())
                if promoted and generation.exists() and json.loads(generation.read_text())["phase"] == "prepared":
                    self.assertFalse(state["runtime"], "launchd admitted an unchecked candidate")
                if interruption == "partial-preparation":
                    lock.mkdir(mode=0o700)
                    with self.assertRaisesRegex(worker.Refused, "belongs to a different release"):
                        worker.paired_release(*args, recover=True, host_only=host_only)
                    self.assertTrue((releases / "candidate.tar").exists())
                    lock.rmdir()
                    with self.assertRaises(subprocess.CalledProcessError):
                        worker.paired_release(*args, recover=True, host_only=host_only)
                    self.assertFalse(lock.exists())
                    self.assertFalse(state["maintenance"])
                    self.assertTrue(state["runtime"] and state["worker"])
                    self.assertEqual(json.loads(manifest.read_text())["sourceCommit"], predecessor)
                    self.assertFalse((hold / worker.PAIRED_PREPARATION).exists())
                    self.assertEqual(admitted(previous)["pins"], previous)
                    return
                if interruption == "resume-paired":
                    newer = "c" * 40
                    manifest.write_text(json.dumps({"sourceCommit": newer}))
                    state["maintenance"] = True
                    with self.assertRaisesRegex(worker.Refused, "predecessor changed"):
                        worker.paired_release(*args, recover=True, host_only=host_only)
                    self.assertFalse(lock.exists())
                    self.assertTrue(state["maintenance"] and state["runtime"])
                    self.assertEqual(json.loads(manifest.read_text())["sourceCommit"], newer)
                    return
            retry_native = lock.exists() or (hold / worker.PAIRED_PREPARATION).exists()
            worker.paired_release(*args, recover=retry_native, host_only=host_only)
            self.assertFalse(lock.exists())
            self.assertTrue(settled and state["runtime"] and state["worker"])
            self.assertFalse(state["maintenance"] or state["disabled"] or state["runtime_disabled"])
            if host_only:
                self.assertNotIn("worker", starts)
            if not reboot:
                self.assertEqual(starts, ["runtime"] if host_only else ["worker", "runtime"])
            self.assertEqual(json.loads(manifest.read_text())["sourceCommit"], pair[0])
            self.assertEqual(admitted()["pins"], candidate)
            self.assertEqual(set(os.listdir(base)), {"payload", "receipt.plist", "state"})

    def release_receipt(self, disk, boot):
        info = disk.stat()
        sec, ns = divmod(info.st_mtime_ns, 10**9)
        return b":".join([boot, *(str(value).encode()
                                 for value in (info.st_dev, info.st_ino, info.st_size, sec, ns))])

    def test_cold_pair_requires_reboot_and_passes_the_same_locked_disk_to_fsck(self):
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        next_boot = b"5E3B02FC-0E14-4CDC-AF6E-9E9B3AC19ABA"
        self.path.chmod(0o750)
        path = self.file("disk.img", b"before reboot")
        previous = path.stat()
        host, archive = "1" * 40, "2" * 64
        installer = b"reviewed transition"
        pin = hashlib.sha256(installer).hexdigest()
        volume = uuid.UUID("351821de-e636-4717-9962-493112f0281a")
        stat_file, stat_fd = os.stat, os.fstat

        def pre_reboot(info):
            if info.st_ino != previous.st_ino:
                return info
            attrs = {name: getattr(info, name) for name in dir(info) if name.startswith("st_")}
            attrs["st_dev"] += 1
            return SimpleNamespace(**attrs)

        with patch.object(worker, "directory", return_value=contextlib.nullcontext(self.fd)), \
                patch.object(worker.os, "fstat", side_effect=lambda fd: pre_reboot(stat_fd(fd))), \
                patch.object(worker.os, "stat", side_effect=lambda *a, **k: pre_reboot(stat_file(*a, **k))), \
                patch.object(worker, "disk_volume_uuid", return_value=volume), \
                patch.object(worker, "installer_source", return_value=installer), \
                patch.object(worker, "read_small"), patch.object(worker, "verify_stop_definition"), \
                patch.object(worker, "current_host_boot", return_value=boot), \
                patch.object(worker, "disk_xattr", return_value=b"v2:" + boot), \
                patch.object(worker, "prepared_pair", return_value=(host, archive)), \
                patch.object(worker, "require_paired_maintenance"), \
                patch.object(worker, "worker_disabled", return_value=False), \
                patch.object(worker, "service_disabled", side_effect=[False, True, True]), \
                patch.object(worker.fcntl, "flock", side_effect=BlockingIOError), \
                patch.object(worker.time, "monotonic", side_effect=[0, 1, 121]), \
                patch.object(worker.time, "sleep"), \
                patch.object(worker, "checked") as launchctl, \
                patch.object(worker, "lifecycle") as lifecycle:
            worker.stop_for_release(
                on_timeout=lambda fd, current: worker.checkpoint_cold_pair(fd, current, (host, archive)))
            self.assertEqual(launchctl.call_args_list, [
                unittest.mock.call(["/bin/launchctl", "kill", "SIGUSR2", "system/" + worker.LABEL]),
                unittest.mock.call(["/bin/launchctl", "disable", "system/" + worker.LABEL]),
                unittest.mock.call(["/bin/launchctl", "disable", "system/" + worker.PROTECTED_RUNTIME]),
            ])
            lifecycle.assert_not_called()
        self.assertEqual((self.path / worker.COLD_PAIR).read_text(),
                         f"{boot.decode()} {volume} {previous.st_ino} {previous.st_size} {host} {archive} {pin}\n")

        def verify_exact_disk(fd):
            self.assertEqual(os.fstat(fd).st_ino, previous.st_ino)
            with path.open("rb") as competing:
                with self.assertRaises(BlockingIOError):
                    worker.fcntl.flock(competing.fileno(), worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)

        with patch.object(worker, "directory", return_value=contextlib.nullcontext(self.fd)), \
                patch.object(worker, "DISK_BYTES", previous.st_size), \
                patch.object(worker, "installer_source", return_value=installer), \
                patch.object(worker, "current_host_boot", return_value=boot) as current, \
                patch.object(worker, "loaded", return_value=False), \
                patch.object(worker, "worker_disabled", return_value=True), \
                patch.object(worker, "verify_disk"), \
                patch.object(worker, "disk_volume_uuid", return_value=volume) as current_volume, \
                patch.object(worker, "disk_xattr", return_value=None), \
                patch.object(worker, "check_stopped_filesystem", side_effect=verify_exact_disk) as check:
            with self.assertRaisesRegex(worker.Refused, "needs a new host boot"):
                worker.read_cold_pair(self.fd)
            check.assert_not_called()
            current.return_value = next_boot
            old_boot, identity, pair, replacement = worker.read_cold_pair(self.fd)
            self.assertEqual(pair, (host, archive))
            current_volume.return_value = uuid.UUID(int=42)
            with self.assertRaisesRegex(worker.Refused, "disk or worker changed"):
                with worker.cold_release_disk(self.fd, {}, old_boot, identity, replacement, recover=True):
                    self.fail("A different volume reached media promotion.")
            check.assert_not_called()
            current_volume.return_value = volume
            with worker.cold_release_disk(self.fd, {}, old_boot, identity, replacement, recover=True):
                check.assert_called_once()
            self.assertFalse((self.path / worker.DISK_QUARANTINE).exists())
            path.rename(self.path / "original")
            self.file("disk.img", b"after reboot!")
            with self.assertRaisesRegex(worker.Refused, "disk or worker changed"):
                with worker.cold_release_disk(self.fd, {}, old_boot, identity, replacement, recover=True):
                    self.fail("A different inode reached media promotion.")
            check.assert_called_once()

    @unittest.skipUnless(sys.platform == "darwin", "Native APFS reservation and swap contract")
    def test_cold_fsck_damage_quarantines_exact_old_inode_but_tool_failure_does_not(self):
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        base = self.path / "base"
        state = base / "state"
        source = self.path / "source"
        base.mkdir(mode=0o750)
        state.mkdir(mode=0o750)
        source.mkdir(mode=0o700)
        root = b"fresh pinned guest disk"
        (source / "root.img").write_bytes(root)
        (source / "root.img").chmod(0o600)
        old = state / "disk.img"
        damaged = b"damaged guest disk"
        size = 8 * 1024**2
        old.write_bytes(damaged)
        with old.open("r+b") as image:
            image.truncate(size)
        old.chmod(0o600)
        owner = "v2:" + boot.decode("ascii")
        subprocess.run(["/usr/bin/xattr", "-w", worker.OWNER_XATTR.decode("ascii"), owner, old],
                       check=True)
        with old.open("rb") as admitted:
            info = os.fstat(admitted.fileno())
            identity = (worker.disk_volume_uuid(admitted.fileno()), info.st_ino, info.st_size)
        checkpoint = b"checkpoint\n"
        (base / worker.COLD_PAIR).write_bytes(checkpoint)
        (base / worker.COLD_PAIR).chmod(0o600)
        pins = {"root.img": hashlib.sha256(root).hexdigest()}
        events = []

        def verify(fd):
            info = os.fstat(fd)
            events.append(info.st_ino)
            if info.st_ino == identity[1]:
                raise worker.StoppedFilesystemDamaged("ext4 uncorrected errors")

        @contextlib.contextmanager
        def synthetic_directory(path):
            self.assertIn(Path(path), (base, state, source, base / worker.DISK_QUARANTINE))
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                yield fd
            finally:
                os.close(fd)

        with patch.object(worker, "BASE", str(base)), patch.object(worker, "INPUT", str(source)), \
                patch.object(worker, "directory", synthetic_directory), \
                patch.object(worker, "DISK_BYTES", size), \
                patch.object(worker, "DISK_FREE_FLOOR", 0), \
                patch.object(worker, "loaded", return_value=False), \
                patch.object(worker, "worker_disabled", return_value=True), \
                patch.object(worker, "verify_disk"), \
                patch.object(worker, "check_stopped_filesystem", side_effect=OSError("checker unavailable")) as check, \
                worker.directory(str(base)) as base_fd:
            with self.assertRaisesRegex(OSError, "checker unavailable"):
                with worker.cold_release_disk(base_fd, pins, boot, identity, None, recover=True):
                    self.fail("An unavailable checker allowed promotion.")
            self.assertFalse((base / worker.DISK_QUARANTINE).exists())
            with old.open("rb") as admitted:
                self.assertEqual(worker.disk_xattr(admitted.fileno(), worker.OWNER_XATTR), owner.encode())
            check.side_effect = verify
            with patch.object(worker, "available_disk_bytes", return_value=len(root) - 1):
                with self.assertRaisesRegex(worker.Refused, "Not enough free host space"):
                    with worker.cold_release_disk(base_fd, pins, boot, identity, None, recover=True):
                        self.fail("A short host volume allowed a cold replacement.")
            self.assertFalse((base / worker.DISK_QUARANTINE).exists())
            self.assertEqual((base / worker.COLD_PAIR).read_bytes(), checkpoint)
            with old.open("rb") as admitted:
                self.assertEqual(worker.disk_xattr(admitted.fileno(), worker.OWNER_XATTR), owner.encode())
            self.assertEqual(events, [identity[1]])
            events.clear()
            real_write = os.write

            def interrupt_copy(fd, chunk):
                real_write(fd, chunk[:4])
                raise OSError("copy interrupted")

            with patch.object(worker.os, "write", side_effect=interrupt_copy):
                with self.assertRaisesRegex(OSError, "copy interrupted"):
                    with worker.cold_release_disk(base_fd, pins, boot, identity, None, recover=True):
                        self.fail("An incomplete copy allowed promotion.")
            self.assertEqual((base / worker.DISK_QUARANTINE / "disk.img").stat().st_size, 4)
            self.assertEqual((base / worker.COLD_PAIR).read_bytes(), checkpoint)
            self.assertEqual(old.stat().st_ino, identity[1])
            events.clear()
            with worker.cold_release_disk(base_fd, pins, boot, identity, None, recover=True):
                retained = base / worker.DISK_QUARANTINE / "disk.img"
                self.assertEqual(retained.stat().st_ino, identity[1])
                self.assertEqual(retained.read_bytes(), damaged.ljust(size, b"\0"))
                self.assertEqual(retained.stat().st_mode & 0o777, 0o400)
                with retained.open("rb") as quarantined:
                    self.assertIsNone(worker.disk_xattr(quarantined.fileno(), worker.OWNER_XATTR))
                self.assertEqual(old.read_bytes()[:len(root)], root)
                self.assertEqual(events, [identity[1], old.stat().st_ino])
                with old.open("rb") as competing:
                    with self.assertRaises(BlockingIOError):
                        worker.fcntl.flock(competing.fileno(), worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)

    def test_zeroed_ext4_directory_refuses_both_generation_switches(self):
        tools = {name: shutil.which(name) for name in ("mke2fs", "debugfs", "e2fsck")}
        if not all(tools.values()):
            self.skipTest("Put the e2fsprogs executables on PATH to run the real ext4 fixture.")
        self.path.chmod(0o750)
        disk = self.file("disk.img")
        with disk.open("r+b") as image:
            image.truncate(32 * 1024**2)
        subprocess.run([tools["mke2fs"], "-q", "-F", "-t", "ext4", "-b", "4096", disk], check=True)
        commands = self.file("debugfs-commands", b"mkdir /disposable\nblocks /disposable\n")
        output = subprocess.run([tools["debugfs"], "-w", "-f", commands, disk],
                                capture_output=True, check=True, text=True).stdout
        block = int(re.search(r"^(\d+)\s*$", output, re.MULTILINE).group(1))
        checker = self.path / "e2fsck"
        shutil.copyfile(tools["e2fsck"], checker)
        checker.chmod(0o500)
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        calls = []

        def record_switch(name):
            with disk.open("rb") as independent:
                with self.assertRaises(BlockingIOError):
                    worker.fcntl.flock(independent.fileno(), worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)
            calls.append(name)

        def switch_media(*, activate_host, pair, input_path):
            activate_host()
            record_switch("guest")

        with patch.object(worker, "directory", side_effect=lambda _: contextlib.nullcontext(self.fd)), \
                patch.object(worker, "loaded", return_value=False), \
                patch.object(worker, "verify_disk"), \
                patch.object(worker, "current_host_boot", return_value=boot), \
                patch.object(worker, "disk_xattr",
                             side_effect=lambda fd, name: self.release_receipt(disk, boot)
                             if name == worker.CLEAN_STOP_XATTR else None), \
                patch.object(worker, "FSCK_PATH", str(checker)), \
                patch.object(worker, "FSCK_SHA256", hashlib.sha256(checker.read_bytes()).hexdigest()), \
                patch.object(worker, "prepared_pair", return_value=("a" * 40, "b" * 64)), \
                patch.object(worker, "protected_release_phase",
                             side_effect=lambda *a, **kw: record_switch("host")), \
                patch.object(worker, "replace_guest_media", side_effect=switch_media):
            worker.activate_paired_release()
            self.assertEqual(calls, ["host", "guest"])
            calls.clear()
            with disk.open("r+b") as image:
                image.seek(block * 4096)
                self.assertNotEqual(image.read(4096), b"\0" * 4096)
                image.seek(block * 4096)
                image.write(b"\0" * 4096)
            before = worker.disk_identity(disk.stat())
            with self.assertRaisesRegex(worker.Refused, "Read-only ext4 check failed"):
                worker.activate_paired_release()
            self.assertEqual(calls, [])
            self.assertEqual(worker.disk_identity(disk.stat()), before)

    def test_release_stop_timeout_does_not_unload_or_force_worker(self):
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        self.path.chmod(0o750)
        self.file("disk.img")
        with patch.object(worker, "directory", side_effect=lambda _: contextlib.nullcontext(self.fd)), \
                patch.object(worker, "read_small"), patch.object(worker, "verify_stop_definition"), \
                patch.object(worker, "current_host_boot", return_value=boot), \
                patch.object(worker, "disk_xattr", return_value=b"v2:" + boot), \
                patch.object(worker.fcntl, "flock", side_effect=BlockingIOError), \
                patch.object(worker.time, "monotonic", side_effect=[0, 1, 121]), \
                patch.object(worker.time, "sleep"), patch.object(worker, "checked") as launchctl, \
                patch.object(worker, "lifecycle") as lifecycle:
            with self.assertRaisesRegex(worker.Refused, "Worker disk custody did not settle in time"):
                worker.stop_for_release()
        launchctl.assert_called_once_with(["/bin/launchctl", "kill", "SIGUSR2", "system/" + worker.LABEL])
        lifecycle.assert_not_called()

    def test_confirmed_unclean_stop_cannot_activate_paired_release(self):
        self.path.chmod(0o750)
        self.file("disk.img")
        boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        with patch.object(worker, "directory", side_effect=lambda _: contextlib.nullcontext(self.fd)), \
                patch.object(worker, "read_small"), patch.object(worker, "verify_stop_definition"), \
                patch.object(worker, "current_host_boot", return_value=boot), \
                patch.object(worker, "disk_xattr", return_value=None), \
                patch.object(worker, "loaded", return_value=False), \
                patch.object(worker, "verify_disk"), \
                patch.object(worker, "check_stopped_filesystem") as check, \
                patch.object(worker, "replace_guest_media") as replace, \
                patch.object(worker, "lifecycle") as lifecycle:
            for operation in (worker.stop_for_release, worker.activate_paired_release):
                with self.assertRaisesRegex(worker.Refused, "No clean guest shutdown receipt"):
                    operation()
        check.assert_not_called()
        replace.assert_not_called()
        lifecycle.assert_not_called()

    def test_paired_disk_recovery_requires_an_unchanged_clean_stop_receipt(self):
        self.path.chmod(0o750)
        disk = self.file("disk.img")
        previous_boot = b"8841CD5C-64F0-471B-834A-35877C5C7D20"
        boot = b"8C9498B2-67B2-4BE4-A18E-85896E2C9DFD"
        parts = self.release_receipt(disk, previous_boot).split(b":")
        parts[1] = str(disk.stat().st_dev + 1).encode("ascii")
        receipt = b":".join(parts)
        with patch.object(worker, "directory", return_value=contextlib.nullcontext(self.fd)), \
                patch.object(worker, "current_host_boot", return_value=boot), \
                patch.object(worker, "disk_xattr", side_effect=lambda _fd, name:
                             receipt if name == worker.CLEAN_STOP_XATTR else None), \
                patch.object(worker, "loaded", return_value=False), \
                patch.object(worker, "verify_disk"), \
                patch.object(worker, "check_stopped_filesystem") as check:
            with self.assertRaisesRegex(worker.Refused, "No clean guest shutdown receipt"):
                with worker.stopped_release_disk():
                    self.fail("An ordinary switch accepted a prior boot's receipt.")
            with worker.stopped_release_disk(allow_prior_boot=True):
                check.assert_called_once()
            receipt = b":".join([boot, *parts[1:]])
            with self.assertRaisesRegex(worker.Refused, "No clean guest shutdown receipt"):
                with worker.stopped_release_disk(allow_prior_boot=True):
                    self.fail("Recovery ignored a changed device number on the current boot.")
            receipt = b":".join(parts)
            disk.write_bytes(b"changed disk")
            with self.assertRaisesRegex(worker.Refused, "No clean guest shutdown receipt"):
                with worker.stopped_release_disk(allow_prior_boot=True):
                    self.fail("Recovery accepted a changed disk.")

    def test_production_media_transition_is_forward_only(self):
        if worker.MEDIA_REPLACEMENT_FROM_PINS is None:
            with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
                for action in ("replace-guest-media", "rollback-guest-media"):
                    with self.subTest(action=action), \
                            self.assertRaisesRegex(worker.Refused, "reviewed prior installation"):
                        worker.main([action])
            return
        previous, target, changed = worker.media_replacement_contract()
        with patch.object(worker, "locked", side_effect=AssertionError("no lock allowed")):
            with self.assertRaisesRegex(worker.Refused, "forward-only"):
                worker.main(["rollback-guest-media"])
        stage = self.path / "stage"
        stage.mkdir()
        dest = os.open("stage", os.O_RDONLY | os.O_DIRECTORY, dir_fd=self.fd)
        self.addCleanup(os.close, dest)
        for name in changed:
            with self.subTest(name=name):
                self.file(name)
                with patch.object(worker, "digest", return_value=previous[name]):
                    with self.assertRaisesRegex(worker.Refused, "source pin"):
                        worker.copy_payload(self.fd, dest, name, target[name], 0o440)
                with patch.object(worker, "digest", return_value=target[name]):
                    worker.copy_payload(self.fd, dest, name, target[name], 0o440)
                self.assertTrue((stage / name).is_file())

    def test_guest_media_admits_only_directional_root_check_initrd_transition(self):
        source, target = worker.ROOT_CHECK_INITRD_TRANSITION
        previous = {**worker.PRODUCTION_PINS, "initrd": source, "control.iso": "0" * 64}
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
    def test_sparse_disk_retains_the_root_and_refuses_recreation(self):
        content = b"synthetic ext4 input"
        self.file("root.img", content)
        state = self.path / "state"
        state.mkdir(mode=0o700)
        fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        # Exercise the real sparse file allocation with a small synthetic disk.
        size = 16 * 1024 * 1024
        with patch.object(worker, "DISK_BYTES", size):
            pin = hashlib.sha256(content).hexdigest()
            worker.reserve_disk(fd, self.fd, pin)
            disk = state / "disk.img"
            self.assertEqual(disk.stat().st_size, size)
            self.assertLess(disk.stat().st_blocks * 512, size)
            with disk.open("rb") as stream:
                self.assertEqual(stream.read(21), b"synthetic ext4 input\0")
            with self.assertRaises(FileExistsError):
                worker.reserve_disk(fd, self.fd, pin)
            disk.chmod(0o600)
            handle = worker.open_file(fd, "disk.img", os.getuid(), 0o600)
            self.addCleanup(os.close, handle)
            worker.verify_disk(handle)

            def volume(available):
                return os.statvfs_result((4096, 4096, 0, 0, available // 4096, 0, 0, 0, 0, 255))

            # The operating floor does not depend on holes in the disk.
            sparse = SimpleNamespace(st_size=size, st_blocks=0)
            with patch.object(worker, "inspect", return_value=sparse), \
                        patch.object(worker.os, "fstatvfs",
                                 return_value=volume(1024**3)):
                worker.verify_disk(handle)
            with patch.object(worker, "inspect", return_value=sparse), \
                    patch.object(worker.os, "fstatvfs",
                                 return_value=volume(1024**3 - 4096)):
                with self.assertRaisesRegex(worker.Refused, "lacks host space"):
                    worker.verify_disk(handle)
            os.truncate(disk, 128)
            with self.assertRaisesRegex(worker.Refused, "unexpected size"):
                worker.verify_disk(handle)

    def test_disk_reservation_refuses_one_byte_below_required_host_space(self):
        content = b"synthetic root image"
        self.file("root.img", content)
        pin = hashlib.sha256(content).hexdigest()
        disk_bytes = 1024**2
        volume = SimpleNamespace(f_bavail=1024**3 + len(content) - 1, f_frsize=1)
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
                            return SimpleNamespace(f_bavail=1024**3 + len(content) + surplus, f_frsize=1)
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
            elif args[0] == "/usr/sbin/lsof":
                self.assertEqual(args, ["/usr/sbin/lsof", "-Fp", "--",
                                        worker.BASE + "/" + worker.DISK_QUARANTINE + "/disk.img"])
                return subprocess.CompletedProcess(args, 1, b"", b"")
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
            old_floor = worker.DISK_BYTES + worker.DISK_FREE_FLOOR
            with patch.object(worker.os, "fstatvfs",
                              return_value=SimpleNamespace(f_bavail=old_floor, f_frsize=1)):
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
            quarantine = installed / worker.DISK_QUARANTINE
            quarantine.mkdir(mode=0o700)
            quarantined = quarantine / "disk.img"
            quarantined.touch(mode=0o600)
            os.truncate(quarantined, worker.DISK_BYTES)
            quarantined.chmod(0o400)
            expired = quarantined.stat().st_ctime_ns + worker.DISK_QUARANTINE_GRACE_NS
            with patch.object(worker, "disk_xattr", return_value=None), \
                    patch.object(worker.time, "time_ns", return_value=expired), \
                    patch.object(worker, "available_disk_bytes",
                                 side_effect=lambda fd: 0 if quarantined.exists() else old_floor):
                worker.lifecycle("start")
            self.assertTrue(service_loaded)
            self.assertFalse(quarantine.exists())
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
                host_switch = unittest.mock.Mock()
                pair = ("a" * 40, "b" * 64)
                with self.assertRaisesRegex(worker.Refused, "source pin"):
                    worker.replace_guest_media(activate_host=host_switch, pair=pair)
                host_switch.assert_not_called()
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
                worker.lifecycle("stop")
                for name, data in next_media.items():
                    (roots["inputs"] / name).write_bytes(data)
                with patch.object(worker, "swap_media_payload", side_effect=OSError("swap refused")):
                    with self.assertRaisesRegex(worker.Refused, "Paired guest switch did not settle"):
                        worker.replace_guest_media(activate_host=host_switch, pair=pair)
                host_switch.assert_called_once_with()
                self.assertFalse(service_loaded)
                self.assertTrue(service_disabled)
                self.assertTrue((installed / worker.MEDIA_STAGE).exists())
                with patch.object(worker, "stopped_release_disk",
                                  return_value=contextlib.nullcontext()), \
                        patch.object(worker, "require_paired_maintenance"), \
                        patch.object(worker, "protected_release_phase") as phase:
                    with self.assertRaisesRegex(worker.Refused, "does not belong"):
                        worker.resume_paired_media(expected_pair=(pair[0], "0" * 64))
                    phase.assert_not_called()
                with patch.object(worker, "stopped_release_disk",
                                  return_value=contextlib.nullcontext()), \
                        patch.object(worker, "require_paired_maintenance"), \
                        patch.object(worker, "protected_release_phase",
                                     side_effect=worker.Refused("host was not promoted")) as phase:
                    with self.assertRaisesRegex(worker.Refused, "host was not promoted"):
                        worker.resume_paired_media()
                    self.assertEqual(worker.admission(repaired)["pins"], repaired)
                    phase.side_effect = None
                    phase.reset_mock()
                    worker.resume_paired_media(expected_pair=pair)
                    self.assertEqual([call.args for call in phase.call_args_list],
                                     [("activate-paired", *pair), ("resume-check", *pair)])
                self.assertEqual(worker.admission(candidate)["pins"], candidate)
                self.assertFalse(service_loaded)
                self.assertTrue(service_disabled)
                self.assertFalse((installed / worker.MEDIA_STAGE).exists())
                self.assertFalse((installed / worker.PAIRED_STAGE).exists())
                self.assertEqual((installed / worker.MEDIA_START).read_bytes(), b"start\n")


if __name__ == "__main__":
    unittest.main()
