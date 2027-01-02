import errno
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
import plistlib
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("cleanup", HERE / "host-storage-cleanup.py")
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)


class HostStorageCleanup(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name).resolve()
        self.worker = self.home / "ai.grogu.member-worker"
        self.worker.mkdir()
        self.worker_lock = self.worker.with_name(self.worker.name + ".lock")
        self.worker_lock.touch(mode=0o600)
        self.recovery_root = self.worker / "recovery-root.img"
        self.recovery_root.write_bytes(b"synthetic pinned vendor root")
        self.recovery_root.chmod(0o400)
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(cleanup, "HOST_DB", self.home))
        stack.enter_context(patch.object(cleanup, "PROTECTED", self.home / "protected"))
        stack.enter_context(patch.object(cleanup, "protected_entry_ready", return_value=True))
        stack.enter_context(patch.object(cleanup.subprocess, "check_output",
                                         return_value=b'disabled services = {\n}\n'))
        floor = patch.object(cleanup, "BUILD_FLOOR", 0)
        floor.start()
        self.addCleanup(floor.stop)

    def stage(self, name, *, settled=True, leased=True):
        root = self.home / cleanup.MANAGED
        root.mkdir(mode=0o700, exist_ok=True)
        directory = root / name
        directory.mkdir()
        (directory / "output.bin").write_bytes(b"x" * 8192)
        if leased:
            (directory / cleanup.LEASE).touch()
        if settled:
            (directory / cleanup.STATE).touch()
        return directory

    def sweep(self, *, apply=True):
        return cleanup.sweep(self.home, os.getuid(), apply)

    def test_scratch_is_removed_once_no_process_holds_its_lease(self):
        settled = self.stage("grogu-build-aaaaaaaa")
        failed = self.stage("grogu-proof-bbbbbbbb", settled=False)
        orphan = self.stage("p0-qualify-cccccccc", settled=False, leased=False)
        running = self.stage("grogu-soak-dddddddd", settled=False)
        outside = self.home / "outside"
        outside.mkdir()
        (outside / "keep").touch()
        (settled / "link").symlink_to(outside)
        (self.home / cleanup.MANAGED / "alias").symlink_to(outside)
        with cleanup.lease(running / cleanup.LEASE, os.O_RDONLY):
            preview = self.sweep(apply=False)
            self.assertTrue(settled.exists())
            result = self.sweep()
        self.assertEqual(preview["removed"], result["removed"])
        reasons = {item["path"]: item["reason"] for item in result["removed"]}
        self.assertEqual(reasons, {
            settled.name: "settled",
            failed.name: "abandoned: lease released without settlement",
            orphan.name: "abandoned: no lease",
        })
        self.assertTrue(all(item["bytes"] >= 8192 for item in result["removed"]))
        self.assertEqual({item["path"] for item in result["kept"]}, {running.name, "alias"})
        self.assertEqual(result["failures"], [])
        self.assertTrue(running.exists())
        self.assertTrue((outside / "keep").exists())
        self.assertEqual(sorted(p.name for p in (self.home / cleanup.MANAGED).iterdir()),
                         ["alias", running.name])

    def test_sweep_reclaims_a_lease_after_its_producer_exits(self):
        stage = self.stage("grogu-build-aaaaaaaa", settled=False)
        take_lease = ("import fcntl, os, sys; "
                      "fd = os.open(sys.argv[1], os.O_RDONLY); "
                      "fcntl.flock(fd, fcntl.LOCK_EX); "
                      "print('leased', flush=True); sys.stdin.read()")
        with subprocess.Popen([sys.executable, "-c", take_lease, str(stage / cleanup.LEASE)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as producer:
            try:
                self.assertEqual(producer.stdout.readline(), b"leased\n")
                self.assertEqual(self.sweep()["removed"], [])
                self.assertTrue(stage.exists())
            finally:
                producer.stdin.close()
            self.assertEqual(producer.wait(timeout=5), 0)
        result = self.sweep()
        self.assertEqual([item["path"] for item in result["removed"]], [stage.name])
        self.assertFalse(stage.exists())

    def test_producer_settles_and_removes_its_scratch_on_every_outcome(self):
        command = [sys.executable, "-c",
                   "import os; from pathlib import Path; (Path(os.environ['GROGU_STAGE']) / 'root.img').touch()"]
        root = self.home / cleanup.MANAGED
        self.assertEqual(cleanup.run_stage(self.home, "proof", command), 0)
        self.assertEqual(list(root.iterdir()), [])
        self.assertEqual(cleanup.run_stage(self.home, "build", [sys.executable, "-c", "raise SystemExit(8)"]), 8)
        self.assertEqual(list(root.iterdir()), [])
        leftover = self.stage("grogu-build-eeeeeeee", settled=False, leased=False)
        self.assertEqual(cleanup.run_stage(self.home, "soak", [sys.executable, "-c", "pass"]), 0)
        self.assertFalse(leftover.exists())

    def test_stage_refuses_below_the_build_floor_after_its_own_cleanup(self):
        with patch.object(cleanup, "BUILD_FLOOR", 1 << 62), redirect_stderr(io.StringIO()) as log:
            self.assertEqual(cleanup.run_stage(self.home, "build", ["/usr/bin/false"]), 75)
        self.assertIn("below the build floor", log.getvalue())
        self.assertEqual(list((self.home / cleanup.MANAGED).iterdir()), [])

    def test_release_stage_accounts_for_the_measured_r35_peak(self):
        space = SimpleNamespace(free=40 * 1024**3 - 1)
        command = [sys.executable, "-c", "raise SystemExit(8)"]
        with patch.object(cleanup.shutil, "disk_usage", return_value=space):
            with redirect_stderr(io.StringIO()):
                self.assertEqual(cleanup.run_stage(self.home, "release", command, revision="a" * 40), 75)
                with self.assertRaises(SystemExit) as result:
                    cleanup.main(["check-release-space", str(self.home)])
                self.assertEqual(result.exception.code, 75)
            space.free += 1
            cleanup.main(["check-release-space", str(self.home)])
            self.assertEqual(cleanup.run_stage(self.home, "release", command, revision="a" * 40), 8)
        self.assertEqual(list((self.home / cleanup.MANAGED).iterdir()), [])

    def media_fixture(self, live, previous=None):
        db = self.home / "db"
        state = db / "ai.grogu.host-storage"
        retiring = state / "retiring"
        state.mkdir(mode=0o700, parents=True)
        retiring.mkdir(parents=True)
        protected = self.home / "protected"
        for directory, commit in (("service", live), ("releases/previous", previous)):
            if commit:
                (protected / directory).mkdir(parents=True)
                (protected / directory / "grogu-release.json").write_text(
                    json.dumps({"sourceCommit": commit}))
        roles = (("live", protected / "service"), ("predecessor", protected / "releases/previous"))
        for name in ("ai.grogu.member-worker", "ai.grogu.personal-reader",
                     f"ai.grogu.matched-{'a' * 8}-final", f"ai.grogu.matched-release-{'b' * 8}",
                     f"ai.grogu.matched-{'c' * 8}-measurement", f"ai.grogu.aiare-timeout-{'d' * 8}"):
            self.old_media(db / name)
        return db, state, retiring, roles

    def old_media(self, path):
        path.mkdir()
        (path / "disk.img").write_bytes(b"x" * 4096)
        os.utime(path, (1, 1))

    def test_media_holders_come_from_the_lsof_listing_not_its_exit_status(self):
        def probe(returncode, stdout, stderr=b""):
            result = SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)
            with patch.object(cleanup.subprocess, "run", return_value=result):
                return cleanup.media_held(self.home)

        self.assertFalse(probe(1, f"p{os.getpid()}\nf4\n".encode()))
        self.assertFalse(probe(1, b""))
        self.assertTrue(probe(1, b"p1\nf4\n"))
        self.assertTrue(probe(0, b"p1\nf4\n"))
        with self.assertRaisesRegex(ValueError, "Could not establish"):
            probe(1, f"p{os.getpid()}\nf4\n".encode(), b"lsof: incomplete scan")

    def test_run_media_is_removed_on_every_outcome_and_when_abandoned(self):
        db, state, retiring, _ = self.media_fixture("a" * 40)
        worker = db / "ai.grogu.member-worker"
        worker.with_name(worker.name + ".lock").touch(mode=0o600)
        root = worker / self.recovery_root.name
        root.write_bytes(self.recovery_root.read_bytes())
        root.chmod(0o400)
        release_lock = self.home / "release.lock"
        command = [sys.executable, "-c",
                   "import os; from pathlib import Path; (Path(os.environ['GROGU_MEDIA']) / 'disk.img').touch()"]
        with patch.object(cleanup, "HOST_DB", db), patch.object(cleanup, "ROOT_STATE", state), \
                patch.object(cleanup, "RELEASE_LOCK", release_lock), \
                patch.object(cleanup, "media_held", return_value=False):
            self.assertEqual(cleanup.run_media("a" * 40, command), 0)
            self.assertEqual(cleanup.run_media("a" * 40, [sys.executable, "-c", "raise SystemExit(3)"]), 3)
        self.assertEqual(sorted(db.glob("ai.grogu.media-*")), [])
        self.assertEqual(sorted(p.name for p in db.iterdir() if p.name.startswith(".")), [])
        self.assertEqual(list(retiring.iterdir()), [])
        abandoned = db / f"ai.grogu.media-{'e' * 40}-abcdefgh"
        running = db / f"ai.grogu.media-{'f' * 40}-abcdefgh"
        abandoned.mkdir()
        running.mkdir()
        (running / cleanup.MEDIA_LEASE).touch()
        interrupted = state / "run-media-retiring" / (cleanup.QUARANTINE + "interrupted")
        (interrupted / "tree").mkdir(parents=True)
        release = db / "ai.grogu.matched-bbbbbbbb-measurement"
        self.old_media(release)
        with (cleanup.lease(running / cleanup.MEDIA_LEASE, os.O_RDONLY),
              patch.object(cleanup, "HOST_DB", db), patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", release_lock),
              patch.object(cleanup, "media_held", return_value=False)):
            release_lock.mkdir()
            self.assertEqual(cleanup.run_media("a" * 40, command), 0)
            self.assertTrue(abandoned.exists())
            self.assertTrue(interrupted.exists())
            release_lock.rmdir()
            (worker / ".disk-recovery").touch()
            self.assertEqual(cleanup.run_media("a" * 40, command), 0)
            self.assertTrue(abandoned.exists())
            (worker / ".disk-recovery").unlink()
            self.assertEqual(cleanup.run_media("a" * 40, command), 0)
        self.assertFalse(abandoned.exists())
        self.assertFalse(interrupted.exists())
        self.assertTrue(running.exists())
        self.assertTrue(release.exists())

    def test_run_media_registration_is_atomic_with_cleanup(self):
        db, state, _, _ = self.media_fixture("a" * 40)
        (state / "daemon.lock").touch()
        real_mkdtemp = cleanup.tempfile.mkdtemp
        created = []

        def mkdir(*args, **kwargs):
            path = real_mkdtemp(*args, **kwargs)
            if kwargs.get("dir") == db:
                created.append(Path(path))
                with self.assertRaises(BlockingIOError):
                    with cleanup.lease(state / "daemon.lock", os.O_RDONLY):
                        self.fail("Cleanup can enter before the media lease exists.")
            return path

        def producer(_command, env, _lock):
            with cleanup.lease(state / "daemon.lock", os.O_RDONLY):
                with self.assertRaises(BlockingIOError):
                    with cleanup.lease(Path(env["GROGU_MEDIA"]) / cleanup.MEDIA_LEASE, os.O_RDONLY):
                        self.fail("Cleanup can take the running producer's media lease.")
            return 0

        def media_held(_path):
            with self.assertRaises(BlockingIOError):
                with cleanup.lease(state / "daemon.lock", os.O_RDONLY):
                    self.fail("Cleanup can drain quarantine during the producer's removal.")
            return False

        with (patch.object(cleanup, "HOST_DB", db), patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup.tempfile, "mkdtemp", side_effect=mkdir),
              patch.object(cleanup, "supervise", side_effect=producer),
              patch.object(cleanup, "media_held", side_effect=media_held)):
            self.assertEqual(cleanup.run_media("a" * 40, ["synthetic"]), 0)
        self.assertEqual(len(created), 1)
        self.assertFalse(created[0].exists())

    def test_setup_disables_indexing_and_erases_a_leftover_index_on_the_data_volume(self):
        index = self.home / ".Spotlight-V100"
        disable = (["/usr/bin/mdutil", "-i", "off", "/System/Volumes/Data"],)
        erase = (["/usr/bin/mdutil", "-X", "/System/Volumes/Data"],)
        for present, expected in ((False, [disable]), (True, [disable, erase])):
            if present:
                index.mkdir()
            with (patch.object(cleanup.os, "geteuid", return_value=0),
                  patch.object(cleanup, "operator_account"),
                  patch.object(cleanup, "SPOTLIGHT_INDEX", index),
                  patch.object(cleanup.subprocess, "run") as mdutil):
                cleanup.main(["setup", "operator"])
            self.assertEqual([call.args for call in mdutil.call_args_list], expected)

    def test_release_closeout_removes_only_its_settled_controller(self):
        state = self.home / "state"
        state.mkdir(mode=0o700)
        tmp = self.home / "tmp"
        tmp.mkdir()
        target = tmp / "grogu-release-owned"
        other = tmp / "grogu-release-unrelated"
        for path in (target, other):
            path.mkdir(mode=0o700)
            (path / "failure.log").touch()
        (target / cleanup.LEASE).touch()
        pending = cleanup.PROTECTED / "releases" / "candidate"
        pending.parent.mkdir(parents=True)
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        with (patch.object(cleanup, "TMP_ROOT", tmp),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "operator_account", return_value=user),
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "release_commits", return_value={"live": ["a" * 40]}),
              patch.object(cleanup, "media_held", return_value=False) as held,
              patch.object(cleanup, "publish") as report,
              redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO())):
            cleanup.update_tmp_scratch("operator", "keep", [target.name])
            with self.assertRaises(SystemExit):
                cleanup.closeout_controller("operator", target.name)
            self.assertEqual(report.call_args.args[0]["kept"][0]["reason"], "explicit release keep")
            alias = tmp / "grogu-release-OWNED"
            lexists = os.path.lexists
            with patch.object(cleanup.os.path, "lexists", side_effect=lambda path:
                              path == alias or lexists(path)):
                with self.assertRaises(SystemExit):
                    cleanup.closeout_controller("operator", alias.name)
            self.assertTrue(report.call_args.args[0]["failures"])
            self.assertTrue(target.exists())
            cleanup.update_tmp_scratch("operator", "unkeep", [target.name])
            pending.touch()
            with self.assertRaises(SystemExit):
                cleanup.closeout_controller("operator", target.name)
            self.assertEqual(report.call_args.args[0]["deferred"], "protected release is unsettled")
            pending.unlink()
            with cleanup.lease(target / cleanup.LEASE, os.O_RDONLY):
                with self.assertRaises(SystemExit):
                    cleanup.closeout_controller("operator", target.name)
            self.assertEqual(report.call_args.args[0]["kept"][0]["reason"],
                             "lease held by a running producer")
            held.return_value = True
            with self.assertRaises(SystemExit):
                cleanup.closeout_controller("operator", target.name)
            self.assertEqual(report.call_args.args[0]["kept"][0]["reason"],
                             "open in a running process")
            held.return_value = False
            cleanup.closeout_controller("operator", target.name)
            self.assertEqual([item["path"] for item in report.call_args.args[0]["removed"]],
                             [str(target)])
        self.assertFalse(target.exists())
        self.assertTrue(other.exists())

    def test_legacy_worker_closeout_requires_exact_inventory_and_idle_custody(self):
        state = self.home / "state"
        state.mkdir(mode=0o700)
        launch = self.worker / "state"
        launch.mkdir()
        disk = launch / "disk.img"
        disk.write_bytes(b"member data")
        live = self.home / "live"
        live.mkdir()
        (live / "grogu-release.json").write_text(json.dumps({"sourceCommit": "a" * 40}))
        historical = self.home / "ai.grogu.member-worker-payload.native-github-01234567-prior"
        historical.mkdir(mode=0o700)
        payload = historical / "worker"
        payload.write_bytes(b"legacy worker")
        payload.chmod(0o600)
        installer = self.home / "ai.grogu.member-worker-install.py.candidate-01234567"
        installer.write_bytes(b"legacy installer")
        installer.chmod(0o400)
        unrelated = self.home / "ai.grogu.member-worker-payload.native-github-76543210-prior"
        unrelated.mkdir(mode=0o700)
        before_cutoff = cleanup.LEGACY_WORKER_CUTOFF - 1
        for path in (historical, installer, unrelated):
            os.utime(path, (before_cutoff, before_cutoff))
        pins = cleanup.read_legacy_worker_aliases(json.dumps({
            historical.name: [historical.stat().st_ino, {"worker": hashlib.sha256(b"legacy worker").hexdigest()}],
            installer.name: [installer.stat().st_ino, hashlib.sha256(b"legacy installer").hexdigest()],
        }))
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        with (patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_ROLES", [("live", live)]),
              patch.object(cleanup, "media_held", return_value=False) as held):
            with cleanup.lease(self.worker_lock, os.O_RDONLY):
                busy = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertIn("deferred", busy)
            pending = self.home / "ai.grogu.release/receipt.json"
            pending.parent.mkdir()
            pending.touch()
            staged = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertEqual(staged["deferred"], "protected release is unsettled")
            pending.unlink()
            held.side_effect = lambda path, **_kwargs: path == installer
            opened = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertEqual(opened["removed"], [])
            self.assertIn("open in a running process", opened["failures"][0]["reason"])
            held.side_effect = [False, False, True]
            became_open = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertEqual(became_open["removed"], [])
            self.assertIn("installer became open", became_open["failures"][0]["reason"])
            held.side_effect = None
            payload.write_bytes(b"wrong bytes")
            mismatched = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertEqual(mismatched["removed"], [])
            self.assertIn("reviewed pin", mismatched["failures"][0]["reason"])
            payload.write_bytes(b"legacy worker")
            preview = cleanup.cleanup(user, False, worker_aliases=pins)
            self.assertTrue(installer.exists())
            self.assertTrue(payload.exists())
            applied = cleanup.cleanup(user, True, worker_aliases=pins)
        self.assertEqual(preview["removed"], applied["removed"])
        self.assertEqual(applied["failures"], [])
        self.assertEqual({row["path"] for row in applied["removed"]}, {historical.name, installer.name})
        self.assertFalse(historical.exists())
        self.assertFalse(installer.exists())
        self.assertTrue(unrelated.exists())
        self.assertEqual(disk.read_bytes(), b"member data")

    def test_historical_closeout_reclaims_only_completed_and_pinned_ingress(self):
        state = self.home / "state"
        state.mkdir(mode=0o700)
        disk = self.worker / "state" / "disk.img"
        disk.parent.mkdir()
        disk.write_bytes(b"member data")
        os.truncate(disk, cleanup.WORKER_DISK_BYTES)
        inode = disk.stat().st_ino
        witness = f"{inode} {cleanup.LEGACY_WORKER_DISK_BYTES}"
        old_boot = "10000000-0000-0000-0000-000000000001"
        new_boot = "20000000-0000-0000-0000-000000000002"
        earliest_boot = "30000000-0000-0000-0000-000000000003"
        names = ("control.iso", "root.img", "seed.iso", "worker")
        pins = {name: hashlib.sha256(name.encode()).hexdigest() for name in (*names, "initrd", "kernel")}
        installer = f"MEDIA_REPLACEMENT_FROM_PINS = {pins!r}\nPRODUCTION_PINS = {pins!r}\n"
        earlier_pins = {**pins, "worker": hashlib.sha256(b"earlier worker").hexdigest()}
        earlier_installer = f"MEDIA_REPLACEMENT_FROM_PINS = {earlier_pins!r}\nPRODUCTION_PINS = {pins!r}\n"
        roles = []
        for role, letter in (("live", "a"), ("predecessor", "b")):
            directory = self.home / role
            directory.mkdir()
            (directory / "grogu-release.json").write_text(json.dumps({"sourceCommit": letter * 40}))
            roles.append((role, directory))
        paths = {}
        receipts = []
        for letter in "0abcdef6789":
            transaction = self.home / f"grogu-cold-{letter * 40}"
            transaction.mkdir(mode=0o700)
            stored_boot = new_boot if letter == "b" else earliest_boot if letter in "0f" else old_boot
            source = earlier_installer if letter == "0" else installer
            disk_witness = (f"{inode} {cleanup.WORKER_DISK_BYTES}" if letter == "b" else
                            f"{inode + 1} {cleanup.LEGACY_WORKER_DISK_BYTES}" if letter == "6" else witness)
            for name, value in (("disk", disk_witness + "\n"), ("worker-boot", stored_boot + "\n"),
                                ("install.py", source)):
                path = transaction / name
                path.write_text(value)
                path.chmod(0o600)
            previous = transaction / "previous-input"
            if letter != "0":
                previous.mkdir(mode=0o700)
                inputs = ("root.img", "worker") if letter == "7" else ("root.img",) if letter == "8" else names
                for name in inputs:
                    path = previous / name
                    path.write_text("changed" if letter == "e" and name == "worker" else name)
                    path.chmod(0o600)
            paths[letter] = previous
            if letter != "d":
                boot = old_boot if letter == "0" else earliest_boot if letter == "f" else new_boot
                at = "05:09:44" if letter == "0" else "05:49:44"
                installer_sha = hashlib.sha256(source.encode()).hexdigest()
                receipts.append(f"{installer_sha} LIVE_UTC=2026-12-19T{at}Z "
                                f"HOST={letter * 40} GUEST=sha256:{'7' * 64} "
                                f"WORKER_BOOT={boot} DISK={witness}\n")
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        manifest_pins = roles[0][1] / cleanup.MEDIA_PINS
        manifest_pins.parent.mkdir(parents=True)
        manifest_pins.write_text(f'SEAL_SOURCE_COMMIT = "{"9" * 40}"\n')
        with (patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_ROLES", roles),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification")),
              patch.object(cleanup, "as_user", return_value='{"removed":[],"kept":[],"failures":[]}'),
              patch.object(cleanup, "media_held", return_value=False)):
            result = cleanup.cleanup(user, True, history=cleanup.read_paired_history("".join(receipts)))

        self.assertEqual({item["path"] for item in result["removed"]},
                         {str(paths[letter].relative_to(self.home)) for letter in "c7"})
        self.assertTrue(all(not paths[letter].exists() for letter in "c7"))
        self.assertTrue((paths["c"].parent / "install.py").is_file())
        self.assertTrue(all(paths[letter].is_dir() for letter in "abdef689"))
        self.assertEqual({item["path"] for item in result["failures"]},
                         {str(paths[letter].relative_to(self.home)) for letter in "ef8"})
        with disk.open("rb") as stream:
            self.assertEqual(stream.read(11), b"member data")

    def test_host_warning_requires_sustained_pressure_and_rearms_above_test_recovery(self):
        gib = cleanup.GIB
        user = SimpleNamespace(pw_dir=str(self.home))
        (self.home / "state.json").write_text('{"sent": [30]}')
        with (patch.object(cleanup, "ROOT_STATE", self.home),
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "operator_account", return_value=user),
              patch.object(cleanup, "collect_worker_faults"),
              patch.object(cleanup, "worker_alerts", return_value=True),
              patch.object(cleanup.pwd, "getpwnam"),
              patch.object(cleanup, "as_user") as dispatch,
              patch.object(cleanup.time, "time") as clock,
              patch.object(cleanup.shutil, "disk_usage") as usage):
            def sample(minute, free):
                clock.return_value = 6000 + minute * 60
                usage.return_value = SimpleNamespace(free=free * gib)
                cleanup.sample_host_space("operator")

            for minute, free in ((0, 29), (5, 23), (10, 35), (15, 24), (20, 35)):
                sample(minute, free)
            for minute in (*range(25, 86, 5), 87):
                sample(minute, 25)
            sample(90, 35)
            dispatch.assert_not_called()
            sample(95, 19)
            self.assertEqual([call.args[1][-1] for call in dispatch.call_args_list], ["20"])
            for minute in range(100, 215, 5):
                sample(minute, 25)
            self.assertEqual([call.args[1][-1] for call in dispatch.call_args_list], ["20"])
            sample(215, 25)
            for minute, free in ((220, 35), (225, 25), (230, 19), (235, 36)):
                sample(minute, free)
            for minute in range(240, 361, 5):
                sample(minute, 24)
        self.assertEqual([call.args[1][-1] for call in dispatch.call_args_list],
                         ["20", "30", "20", "30"])

    def test_managed_root_does_not_follow_symlinks(self):
        outside = self.home / "outside"
        outside.mkdir()
        (self.home / cleanup.MANAGED).symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "private directory"):
            cleanup.run_stage(self.home, "release", ["/usr/bin/true"], revision="a" * 40)
        self.assertEqual(list(outside.iterdir()), [])

    def test_alert_never_dispatches_when_its_claim_cannot_be_saved(self):
        receipt = {"swept": "", "sent": []}
        with patch.object(cleanup, "save", side_effect=OSError(errno.ENOSPC, "disk full")), patch.object(
            cleanup, "as_user"
        ) as dispatch:
            with self.assertRaises(OSError):
                cleanup.alert(receipt, set(), [30, 20])
            dispatch.assert_not_called()
        self.assertEqual(receipt["sent"], [])

    def test_host_space_reports_during_release_and_names_the_quarantine(self):
        with (HERE / "ai.grogu.host-space.plist").open("rb") as source:
            args = plistlib.load(source)["ProgramArguments"][4:]
        self.assertEqual(args, ["sample", "OPERATOR"])
        args[-1] = "testOperator"
        state = self.home / "state"
        state.mkdir(mode=0o700)
        old = state / "state.json"
        receipt = {"sent": [], "warningSince": 1, "workerSent": ["warning"]}
        old.write_text(json.dumps(receipt))
        quarantine = self.worker / ".quarantined-disk"
        quarantine.mkdir(mode=0o700)
        (quarantine / "disk.img").touch(mode=0o400)
        disk = self.worker / "state" / "disk.img"
        disk.parent.mkdir()
        disk.write_bytes(b"synthetic member disk")
        fault_name = cleanup.WORKER_ATTR_PREFIX + "last-storage-block-io"
        fault_time = int(time.time())
        raw = f"v1:01234567-89ab-cdef-0123-456789abcdef:{fault_time}:block-io".encode()

        def xattr(command, **_kwargs):
            self.assertEqual(command[-1], str(disk))
            return (fault_name.encode() + b"\n" if command[1] == "-s"
                    else raw.hex().encode())

        with (patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "release_lock", side_effect=AssertionError("release lock used")),
              patch.object(cleanup, "operator_account", return_value=SimpleNamespace(pw_dir=self.home)),
              patch.object(cleanup.os, "geteuid", return_value=0),
              patch.object(cleanup.shutil, "disk_usage", return_value=SimpleNamespace(free=19 * cleanup.GIB)),
              patch.object(cleanup.subprocess, "check_output", side_effect=xattr),
              patch.object(cleanup.pwd, "getpwnam"),
              patch.object(cleanup, "as_user", return_value=b"warning") as dispatch):
            cleanup.main(args)
            cleanup.main(args)
        actions = [call.args[1][2:] for call in dispatch.call_args_list]
        self.assertEqual(actions[:2], [
            ["host-storage-alert", "20", "quarantined"],
            ["host-storage-alert", "30", "quarantined"],
        ])
        saved = json.loads(old.read_text())
        identity = saved.pop("workerStorageReceipts")["block-io"]
        self.assertEqual(actions[2:], [
            ["record-worker-storage-fault", identity, str(fault_time * 1000), "block-io"],
            ["worker-storage-sample"],
            ["worker-storage-sample"],
        ])
        self.assertEqual(saved, {**receipt, "sent": [20, 30], "warningSince": None})

    def test_failed_alert_preserves_sweep_receipt_and_is_not_retried(self):
        receipt = {"swept": "2026-12-07", "sent": []}
        error = subprocess.CalledProcessError(1, ["maintenance"])
        log = io.StringIO()
        with patch.object(cleanup.pwd, "getpwnam"), patch.object(
            cleanup, "as_user", side_effect=error
        ) as dispatch, patch.object(cleanup, "save") as save, redirect_stderr(log):
            self.assertFalse(cleanup.alert(receipt, set(), [30]))
            self.assertTrue(cleanup.alert(receipt, {30}, []))
            dispatch.assert_called_once()
            save.assert_called_once_with({"swept": "2026-12-07", "sent": [30]})
        result = json.loads(log.getvalue().splitlines()[0])
        self.assertEqual(result["phase"], "maintenance-dispatch")
        self.assertEqual(result["reason"], "maintenance-exit")
        self.assertIsNone(result["httpStatus"])

    def test_panic_receipt_is_forwarded_once_without_guest_identity(self):
        panic = b"v1:d565fcf2-1dcd-40bd-90e7-bbbcab12cd51:1798360000:root-mount"
        receipt = {}
        attr = (cleanup.WORKER_ATTR_PREFIX + "last-panic").encode("ascii")
        with patch.object(cleanup, "current_paired_disk"), patch.object(
            cleanup.time, "time", return_value=1798360010
        ), patch.object(cleanup.pwd, "getpwnam"), patch.object(
            cleanup.subprocess, "check_output",
            side_effect=[attr, panic.hex().encode("ascii")] * 2
        ), patch.object(cleanup, "as_user") as dispatch, patch.object(cleanup, "save"):
            cleanup.collect_worker_faults(receipt)
            cleanup.collect_worker_faults(receipt)
        dispatch.assert_called_once()
        args = dispatch.call_args.args[1]
        self.assertEqual(args[2], "record-worker-panic")
        self.assertEqual(args[3], receipt["workerPanicReceipt"])
        self.assertNotIn(panic.decode("ascii").split(":")[1], args[3])
        self.assertEqual(args[4], "1798360000000")
        self.assertEqual(args[5], "root-mount")

    def test_storage_receipts_forward_each_bounded_kind_once_after_stop(self):
        boot = "d565fcf2-1dcd-40bd-90e7-bbbcab12cd51"
        categories = ("image-unlink-io", "ext4-error")
        attrs = b"\n".join((cleanup.WORKER_ATTR_PREFIX + "last-storage-" + kind).encode()
                           for kind in categories)
        reads = [attrs, *(f"v1:{boot}:1798360000:{kind}".encode().hex().encode()
                          for kind in categories)]
        receipt = {}
        with patch.object(cleanup, "current_paired_disk"), patch.object(
            cleanup.time, "time", return_value=1798360010
        ), patch.object(cleanup.pwd, "getpwnam"), patch.object(
            cleanup.subprocess, "check_output", side_effect=reads * 2
        ), patch.object(cleanup, "as_user") as dispatch, patch.object(cleanup, "save"):
            cleanup.collect_worker_faults(receipt)
            cleanup.collect_worker_faults(receipt)
        commands = [call.args[1][2:] for call in dispatch.call_args_list]
        self.assertEqual(commands, [
            ["record-worker-storage-fault", receipt["workerStorageReceipts"][kind],
             "1798360000000", kind] for kind in categories
        ])
        self.assertNotIn(boot, repr(commands))

    def test_worker_alerts_send_once_and_only_rearm_on_recovery(self):
        receipt = {"swept": "", "sent": [30]}
        sample = b"warning"
        pushes = []

        def run(_user, args, *, timeout):
            if args[2] == "worker-storage-sample":
                return sample + b"\n"
            self.assertEqual(args[2], "worker-storage-alert")
            level = args[3]
            self.assertIn(level, receipt["workerSent"])
            pushes.append(level)
            return b""

        with patch.object(cleanup.pwd, "getpwnam"), patch.object(
            cleanup, "as_user", side_effect=run
        ), patch.object(cleanup, "save"):
            self.assertTrue(cleanup.worker_alerts(receipt))
            self.assertTrue(cleanup.worker_alerts(receipt))
            sample = b"critical"
            self.assertTrue(cleanup.worker_alerts(receipt))
            sample = b"unavailable"
            self.assertTrue(cleanup.worker_alerts(receipt))
            sample = b"critical"
            self.assertTrue(cleanup.worker_alerts(receipt))
            self.assertEqual(pushes, ["warning"])
            sample = b"normal"
            self.assertTrue(cleanup.worker_alerts(receipt))
            self.assertEqual(receipt["workerSent"], [])
            sample = b"critical"
            self.assertTrue(cleanup.worker_alerts(receipt))
        self.assertEqual(pushes, ["warning", "critical"])
        self.assertEqual(receipt["sent"], [30])

    def test_cache_tool_requires_a_pinned_file_not_a_symlink(self):
        tools = self.home / ".local/share/grogu-runtime/tools"
        tools.mkdir(parents=True)
        tool = tools / "pnpm"
        tool.write_bytes(b"approved")
        tool.chmod(0o700)
        with patch.object(cleanup, "CACHE_TOOLS", (("pnpm", hashlib.sha256(b"approved").hexdigest()),)):
            self.assertEqual(list(cleanup.cached_tools(self.home)), [str(tool)])
            tool.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "hash changed"):
                list(cleanup.cached_tools(self.home))
            displaced = tools / "other"
            tool.rename(displaced)
            tool.symlink_to(displaced)
            with self.assertRaisesRegex(ValueError, "Invalid host cache tool"):
                list(cleanup.cached_tools(self.home))

    def test_build_cache_prunes_before_taking_the_shared_build_lease_when_space_is_short(self):
        space = SimpleNamespace(free=cleanup.RELEASE_BUILD_FLOOR - 1)
        events = []

        def prune(command, **_kwargs):
            events.append(command)
            with self.assertRaises(BlockingIOError):
                with cleanup.cache_lease(self.home, shared=True):
                    self.fail("A build can enter while pruning.")
            space.free = cleanup.RELEASE_BUILD_FLOOR

        def build(command, **_kwargs):
            events.append(command)
            with self.assertRaises(BlockingIOError):
                with cleanup.cache_lease(self.home):
                    self.fail("A prune can enter while building.")
            return 0

        with (patch.object(cleanup.os, "geteuid", return_value=501),
              patch.object(cleanup.pwd, "getpwuid", return_value=SimpleNamespace(pw_dir=self.home)),
              patch.object(cleanup.shutil, "disk_usage", return_value=space),
              patch.object(cleanup, "cached_tools", return_value=("node", "npm", "pnpm")),
              patch.object(cleanup.subprocess, "run", side_effect=prune),
              patch.object(cleanup.subprocess, "call", side_effect=build)):
            for _ in range(2):
                with self.assertRaises(SystemExit) as result:
                    cleanup.main(["cache-use", "build"])
                self.assertEqual(result.exception.code, 0)
        self.assertEqual(events, [
            ["pnpm", "store", "prune"], ["pnpm", "cache", "prune"],
            ["node", "npm", "cache", "verify"], ["build"], ["build"],
        ])


if __name__ == "__main__":
    unittest.main()
