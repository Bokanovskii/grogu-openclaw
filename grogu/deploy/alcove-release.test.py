import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "release", Path(__file__).with_name("alcove-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class FixedReleaseSlots(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name).resolve()
        self.root = base / "fixed-root"
        self.packet = base / "packet"
        (self.packet / "payload").mkdir(parents=True)
        self.lock = base / "native-lock"
        self.service = base / "service-home"
        (self.service / "service").mkdir(parents=True)
        (self.service / "releases").mkdir()
        self.worker = base / "worker"
        self.worker.mkdir()
        old_umask = os.umask(0o077)
        self.addCleanup(os.umask, old_umask)
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.stack.enter_context(patch.object(release, "NATIVE_LOCK", self.lock))
        self.stack.enter_context(patch.object(release, "SERVICE", self.service))
        self.stack.enter_context(patch.object(release, "WORKER", self.worker))
        self.storage = base / "storage"
        self.storage.mkdir(mode=0o700)
        self.stack.enter_context(patch.object(release, "STORAGE_STATE", self.storage))
        self.space = self.stack.enter_context(patch.object(
            release.shutil, "disk_usage", return_value=SimpleNamespace(free=100 * release.GIB)))
        self.live = "a" * 40
        response = self.stack.enter_context(patch.object(release.urllib.request, "urlopen"))
        running = response.return_value.__enter__.return_value
        running.status = 200
        self.entry_status = "ready"
        running.read.side_effect = lambda _: json.dumps({"status": self.entry_status}).encode()
        self.native = self.stack.enter_context(patch.object(release.subprocess, "run"))
        self.stack.enter_context(patch.object(release, "LAUNCH_DAEMONS", base / "launchd"))
        self.stack.enter_context(patch.object(release, "launchctl", return_value=SimpleNamespace(returncode=113)))
        cutover = release.settle_host_space
        self.cutover = self.stack.enter_context(patch.object(release, "settle_host_space"))
        self.run_cutover = cutover

    def test_resume_loads_sampler_after_daemon_retired_without_republishing(self):
        commit = "b" * 40
        sha = self.seal(self.live, commit, names=(release.ARCHIVE, release.INSTALLER))
        release.prepare(self.root, self.packet, sha)
        launch = self.root.parent / "launchd"
        launch.mkdir(mode=0o755)
        old = launch / (release.OLD_STORAGE_JOB + ".plist")
        current = launch / (release.HOST_SPACE_JOB + ".plist")
        installed_helper = launch / "storage-helper.py"
        installed_helper.write_text("# Old storage helper\n")
        installed_helper.chmod(0o555)
        old.write_bytes(plistlib.dumps({
            "Label": release.OLD_STORAGE_JOB,
            "ProgramArguments": [release.PYTHON, "-I", "-S", release.HOST_STORAGE, "apply", "charlieward"],
        }))
        loaded = {"system/" + release.OLD_STORAGE_JOB}
        registry = self.storage / "candidate-media.json"
        registry.write_text('{"commits":[]}')
        delay_unload = 0
        publications = 0
        failed = False

        def native(command, **_kwargs):
            nonlocal publications
            if command[-1] == release.INSTALLED_WORKER:
                return SimpleNamespace(returncode=1, stderr=b"Usage: worker |expire-quarantine FREE_BYTES\n")
            publications += 1
            self.live = commit
            return SimpleNamespace(returncode=0)

        def launchctl(action, *args, **_kwargs):
            nonlocal failed, delay_unload
            if action == "print":
                if delay_unload and args[0] == "system/" + release.OLD_STORAGE_JOB:
                    delay_unload -= 1
                    if not delay_unload:
                        loaded.remove(args[0])
                return SimpleNamespace(returncode=0 if args[0] in loaded else 113)
            if action == "bootout":
                with (self.storage / "daemon.lock").open("rb") as lock:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                delay_unload = 2
                self.assertEqual(installed_helper.read_text(), "# Old storage helper\n")
            if action == "bootstrap":
                self.assertFalse(old.exists())
                self.assertFalse(registry.exists())
                self.assertFalse(loaded)
                self.assertEqual(args, ("system", str(current)))
                self.assertEqual(installed_helper.read_bytes(),
                                 Path(__file__).with_name("host-storage-cleanup.py").read_bytes())
                if not failed:
                    failed = True
                    raise subprocess.CalledProcessError(1, ["launchctl", action])
                loaded.add("system/" + release.HOST_SPACE_JOB)

        self.native.side_effect = native
        self.cutover.side_effect = self.run_cutover
        install = release.install_launch_file
        custody = release.directory_custody

        def install_in_fixture(path, contents, mode):
            install(installed_helper if path == Path(release.HOST_STORAGE) else path, contents, mode)

        def custody_in_fixture(path, **kwargs):
            return custody(launch if path == Path(release.HOST_STORAGE).parent else path, **kwargs)

        with (patch.object(release, "LAUNCH_DAEMONS", launch),
              patch.object(release, "launchctl", launchctl),
              patch.object(release, "directory_custody", custody_in_fixture),
              patch.object(release.time, "sleep"),
              patch.object(release, "install_launch_file", install_in_fixture)):
            with self.assertRaisesRegex(ValueError, "Backend is live.*use resume; do not republish"):
                release.apply(self.root, commit)
            self.assertFalse(old.exists())
            self.assertEqual(release.read_receipt(self.root)["phase"], "applying")
            release.apply(self.root, resume=True)
        self.assertEqual(publications, 1)
        self.assertEqual(loaded, {"system/" + release.HOST_SPACE_JOB})
        self.assertEqual(list(self.root.iterdir()), [])

    def test_old_storage_job_stays_loaded_when_quarantine_owner_or_closeout_is_missing(self):
        launch = self.root.parent / "launchd"
        launch.mkdir(mode=0o755)
        old = launch / (release.OLD_STORAGE_JOB + ".plist")
        old.write_bytes(plistlib.dumps({
            "Label": release.OLD_STORAGE_JOB,
            "ProgramArguments": [release.PYTHON, "-I", "-S", release.HOST_STORAGE, "apply", "charlieward"],
        }))
        custody = release.directory_custody

        def custody_in_fixture(path, **kwargs):
            return custody(launch if path == Path(release.HOST_STORAGE).parent else path, **kwargs)

        with (patch.object(release, "LAUNCH_DAEMONS", launch),
              patch.object(release, "directory_custody", custody_in_fixture),
              patch.object(release, "job_loaded", return_value=True),
              patch.object(release, "launchctl") as launchctl):
            self.native.return_value = SimpleNamespace(returncode=1, stderr=b"Usage: worker status\n")
            with self.assertRaisesRegex(ValueError, "installed worker does not own expire-quarantine"):
                self.run_cutover()
            self.native.return_value.stderr = b"Usage: worker |expire-quarantine FREE_BYTES\n"
            for path, error in (
                (self.worker / ".quarantined-disk-20261201T124501Z-10", "Old worker disk quarantines remain"),
                (self.storage / "retiring/old-tree", "retiring directory is not empty"),
            ):
                path.parent.mkdir(mode=0o700, exist_ok=True)
                path.mkdir()
                with self.assertRaisesRegex(ValueError, error):
                    self.run_cutover()
                self.assertTrue(path.is_dir())
                path.rmdir()
            launchctl.assert_not_called()
        self.assertTrue(old.is_file())

    def test_storage_cutover_preflight_refusal_leaves_predecessor_live_and_slots_empty(self):
        release.LAUNCH_DAEMONS.mkdir()
        (release.LAUNCH_DAEMONS / (release.OLD_STORAGE_JOB + ".plist")).touch()
        commit = "b" * 40
        sha = self.seal(self.live, commit, names=(release.ARCHIVE, release.INSTALLER))
        registry = self.storage / "candidate-media.json"
        archive = self.worker / ".quarantined-disk-20261228T124501Z-10"
        for error, usage, leftover in (
            ("does not own expire-quarantine", b"Usage: worker status\n", None),
            ("old storage daemon enabled", b"Usage: worker |expire-quarantine FREE_BYTES\n", archive),
            ("candidate media registration is not empty", b"Usage: worker |expire-quarantine FREE_BYTES\n", registry),
        ):
            with self.subTest(error=error):
                if leftover == archive:
                    archive.mkdir()
                elif leftover == registry:
                    registry.write_text(json.dumps({"commits": [commit], "expiresAt": 1}))
                self.native.reset_mock()
                self.native.return_value = SimpleNamespace(returncode=1, stderr=usage)
                release.prepare(self.root, self.packet, sha)
                with self.assertRaisesRegex(ValueError, error):
                    release.apply(self.root, commit)
                self.assertEqual(self.live, "a" * 40)
                self.assertEqual(list(self.root.iterdir()), [])
                self.assertEqual([call.args[0][-1] for call in self.native.call_args_list],
                                 [release.INSTALLED_WORKER])
                self.cutover.assert_not_called()
                if leftover == archive:
                    archive.rmdir()
                elif leftover == registry:
                    registry.unlink()

    @property
    def live(self):
        return json.loads((self.service / "service/grogu-release.json").read_text())["sourceCommit"]

    @live.setter
    def live(self, commit):
        (self.service / "service/grogu-release.json").write_text(json.dumps({"sourceCommit": commit}))

    def seal(self, previous, commit, names=(release.ARCHIVE, release.INSTALLER, "payload/control.iso")):
        pins = {}
        for name in names:
            data = f"synthetic release bytes: {name}".encode()
            (self.packet / name).write_bytes(data)
            pins[name] = hashlib.sha256(data).hexdigest()
        manifest = {"commit": commit, "previous": previous, "files": pins}
        raw = json.dumps(manifest).encode()
        (self.packet / "release.json").write_bytes(raw)
        return hashlib.sha256(raw).hexdigest()

    def assert_empty(self):
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(self.root.stat().st_blocks, self.idle_blocks)

    def test_ten_releases_leave_no_allocated_staging_after_success_or_refusal(self):
        self.root.mkdir(mode=0o700)
        self.idle_blocks = self.root.stat().st_blocks
        for index in range(10):
            with self.subTest(index=index):
                commit = f"{index:040x}"
                sha = self.seal(self.live, commit)
                release.prepare(self.root, self.packet, sha)
                if index == 4:
                    def refused(*_args, **_kwargs):
                        return SimpleNamespace(returncode=1)
                    self.native.side_effect = refused
                    with self.assertRaisesRegex(ValueError, "ingress removed"):
                        release.apply(self.root, commit)
                else:
                    def publish(command, *, pass_fds, **_kwargs):
                        self.assertEqual(command[5], "release-paired")
                        self.assertEqual(Path(command[4]).parent, self.root / "staged")
                        self.assertEqual(command[6], commit)
                        self.assertEqual(len(pass_fds), 1)
                        with self.assertRaisesRegex(ValueError, "owns the fixed release slots"), \
                                release.locked(self.root):
                            self.fail("An active publisher lost its slot lease.")
                        self.live = commit
                        return SimpleNamespace(returncode=0)
                    self.native.side_effect = publish
                    release.apply(self.root, commit)
                self.assert_empty()
        self.assertEqual(self.native.call_count, 10)

    def test_new_prepare_replaces_an_unapplied_packet_without_external_settlement(self):
        old, new = "b" * 40, "c" * 40
        release.prepare(self.root, self.packet, self.seal(self.live, old))
        release.prepare(self.root, self.packet, self.seal(self.live, new))
        self.native.assert_not_called()
        receipt = release.read_receipt(self.root)
        self.assertEqual((receipt["phase"], receipt["packet"]["commit"]), ("prepared", new))
        self.assertEqual(self.live, "a" * 40)

    def test_preparation_preserves_publication_headroom_and_apply_rechecks_it(self):
        commit = "b" * 40
        sha = self.seal(self.live, commit)
        packet_bytes = sum((self.packet / name).stat().st_size for name in
                           (release.ARCHIVE, release.INSTALLER, "payload/control.iso"))
        minimum = 40 * release.GIB
        self.space.return_value.free = minimum + packet_bytes - 1
        with self.assertRaisesRegex(ValueError, "exceeds the available ingress budget"):
            release.prepare(self.root, self.packet, sha)
        self.assertEqual(list(self.root.iterdir()), [])
        self.space.return_value.free += 1
        release.prepare(self.root, self.packet, sha)
        self.space.return_value.free = minimum - 1
        with self.assertRaisesRegex(ValueError, "32 GiB free plus 8 GiB"):
            release.apply(self.root, commit)
        self.native.assert_not_called()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_prepare_and_apply_reclaim_quarantine_before_measuring_space(self):
        commit = "b" * 40
        sha = self.seal(self.live, commit)
        quarantine = self.worker / ".quarantined-disk"
        quarantine.mkdir()
        minimum = release.HOST_FLOOR + release.RELEASE_HEADROOM
        size = sum((self.packet / name).stat().st_size
                   for name in (release.ARCHIVE, release.INSTALLER, "payload/control.iso"))
        reclaim_floors = []

        def native(command, **_kwargs):
            if command[-2] == "expire-quarantine":
                self.assertEqual(command[-3], release.INSTALLED_WORKER)
                reclaim_floors.append(int(command[-1]))
                quarantine.rmdir()
                self.space.return_value.free = minimum + size
            else:
                self.live = commit
            return SimpleNamespace(returncode=0)

        self.native.side_effect = native
        self.space.return_value.free = minimum - 1
        release.prepare(self.root, self.packet, sha, preview=True)
        self.native.assert_not_called()
        self.assertTrue(quarantine.exists())
        release.prepare(self.root, self.packet, sha)
        quarantine.mkdir()
        self.space.return_value.free = minimum - 1
        release.apply(self.root, commit)
        self.assertEqual(reclaim_floors, [minimum + size, minimum])
        self.assertEqual(self.live, commit)
        self.assertFalse(quarantine.exists())

    def test_apply_still_refuses_low_space_when_installed_worker_cannot_reclaim(self):
        commit = "b" * 40
        release.prepare(self.root, self.packet, self.seal(self.live, commit))
        (self.worker / ".quarantined-disk").mkdir()
        self.space.return_value.free = release.HOST_FLOOR + release.RELEASE_HEADROOM - 1
        self.native.return_value = SimpleNamespace(returncode=1)
        with self.assertRaisesRegex(ValueError, "32 GiB free plus 8 GiB publication headroom"):
            release.apply(self.root, commit)
        self.assertNotEqual(self.live, commit)
        self.native.assert_called_once()
        self.assertEqual(self.native.call_args.args[0][-2], "expire-quarantine")

    def test_interrupted_paired_apply_keeps_one_exact_packet_for_native_recovery(self):
        commit = "b" * 40
        sha = self.seal(self.live, commit)
        release.prepare(self.root, self.packet, sha)

        def interrupted(command, **_kwargs):
            self.lock.mkdir()
            (self.lock / "paired-controller").write_text(" ".join(command[6:9]) + "\n")
            return SimpleNamespace(returncode=1)

        self.native.side_effect = interrupted
        with self.assertRaisesRegex(ValueError, "Retained exact slots"):
            release.apply(self.root, commit)
        self.assertEqual({p.name for p in self.root.iterdir()}, {"staged", release.RECEIPT})
        replacement = self.seal(self.live, "c" * 40)
        with self.assertRaisesRegex(ValueError, "Resume the applying release"):
            release.prepare(self.root, self.packet, replacement)

        def recovered(command, **_kwargs):
            self.assertEqual(command[5:7], ["recover-paired", commit])
            (self.lock / "paired-controller").unlink()
            self.lock.rmdir()
            self.live = commit
            return SimpleNamespace(returncode=0)

        self.native.side_effect = recovered
        release.apply(self.root, resume=True)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_single_archive_publications_share_the_fixed_slot_and_resume_by_kind(self):
        (self.packet / "payload").rmdir()
        for kind, name in (("backend", release.ARCHIVE), ("frontend", release.FRONTEND_ARCHIVE)):
            with self.subTest(kind=kind):
                previous = self.live
                commit = "b" * 40 if kind == "backend" else previous
                names = (name, release.INSTALLER) if kind == "backend" else (name,)
                sha = self.seal(previous, commit, names)
                raw = (self.packet / name).read_bytes()
                release.prepare(self.root, self.packet, sha)
                self.assertEqual({path.name for path in (self.root / "staged").iterdir()}, set(names))

                def publish(command, *, stdin, pass_fds, **_kwargs):
                    self.assertEqual(len(pass_fds), 1)
                    if kind == "backend":
                        self.assertEqual(command[5:8], ["release-host-only", commit,
                                                       hashlib.sha256(raw).hexdigest()])
                        self.assertEqual(command[-1], previous)
                        self.assertIs(stdin, release.subprocess.DEVNULL)
                        self.live = commit
                    else:
                        self.assertEqual(command, [release.NATIVE_RELEASE, kind, commit,
                                                   hashlib.sha256(raw).hexdigest(), previous])
                        self.assertEqual(stdin.read(), raw)
                    interrupted = -9 if kind == "backend" else 143
                    return SimpleNamespace(returncode=interrupted if self.native.call_count == 1 else 0)

                self.native.reset_mock()
                self.native.side_effect = publish
                with self.assertRaisesRegex(ValueError, "Retained exact slots"):
                    release.apply(self.root, commit)
                release.apply(self.root, resume=True)
                self.assertEqual(self.native.call_count, 1 if kind == "backend" else 2)
                self.assertEqual(list(self.root.iterdir()), [])

    def test_interrupted_refusal_cleanup_can_resume_without_the_deleted_archive(self):
        sha = self.seal(self.live, "b" * 40)
        release.prepare(self.root, self.packet, sha)
        self.native.return_value = SimpleNamespace(returncode=1)

        def partial_cleanup(root):
            (root / "staged" / release.ARCHIVE).unlink()
            raise OSError("interrupted cleanup")

        with patch.object(release, "clear", side_effect=partial_cleanup):
            with self.assertRaisesRegex(OSError, "interrupted cleanup"):
                release.apply(self.root, "b" * 40)

        release.apply(self.root, resume=True)
        self.assertEqual(list(self.root.iterdir()), [])
        self.native.assert_called_once()

    def test_resume_releases_its_slot_after_a_newer_host_install(self):
        commit, newer = "b" * 40, "c" * 40
        sha = self.seal(self.live, commit)
        release.prepare(self.root, self.packet, sha)

        def interrupted(command, **_kwargs):
            (self.root / "staged" / release.NATIVE_PREPARATION).write_text(
                " ".join(command[6:9]) + "\n" + command[9] + "\n")
            return SimpleNamespace(returncode=-9)

        self.native.side_effect = interrupted
        with self.assertRaisesRegex(ValueError, "Retained exact slots"):
            release.apply(self.root, commit)
        self.live = newer
        self.entry_status = "maintenance"

        def refuse_stale_recovery(command, **_kwargs):
            self.assertEqual(command[5], "recover-paired")
            return SimpleNamespace(returncode=1)

        self.native.side_effect = refuse_stale_recovery
        with self.assertRaisesRegex(ValueError, "Retained exact slots"):
            release.apply(self.root, resume=True)
        self.entry_status = "ready"
        release.apply(self.root, resume=True)
        self.assertEqual(self.native.call_count, 2)
        self.assertEqual(self.live, newer)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_refused_preparation_releases_its_slot_after_the_predecessor_reopens(self):
        previous = self.live
        sha = self.seal(previous, "b" * 40)
        release.prepare(self.root, self.packet, sha)
        marker = self.service / "releases/candidate.tar"

        def partial_preparation(command, **_kwargs):
            marker.touch()
            (self.root / "staged" / release.NATIVE_PREPARATION).write_text(
                " ".join(command[6:9]) + "\n" + command[9] + "\n")
            return SimpleNamespace(returncode=-9)

        self.native.side_effect = partial_preparation
        with self.assertRaisesRegex(ValueError, "Retained exact slots"):
            release.apply(self.root, "b" * 40)
        self.entry_status = "maintenance"

        def refused_preparation(command, **_kwargs):
            self.assertEqual(command[5], "recover-paired")
            marker.unlink()
            self.entry_status = "ready"
            return SimpleNamespace(returncode=1)

        self.native.side_effect = refused_preparation
        with self.assertRaisesRegex(ValueError, "ingress removed"):
            release.apply(self.root, resume=True)
        self.assertEqual(self.live, previous)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_resume_uses_the_durable_preparation_after_the_native_lock_disappears(self):
        checkpoints = [(self.service / f"releases/{name}", kind)
                       for name in ("candidate.tar", "generation.json")
                       for kind in ("paired", "host-only")]
        checkpoints += [(self.worker / name, "paired")
                        for name in (".paired-host", ".guest-media-start")]
        for marker, kind in checkpoints:
            with self.subTest(marker=marker.name, kind=kind):
                commit = "b" * 40 if self.live != "b" * 40 else "c" * 40
                names = (release.ARCHIVE, release.INSTALLER)
                if kind == "paired":
                    names += ("payload/control.iso",)
                sha = self.seal(self.live, commit, names)
                release.prepare(self.root, self.packet, sha)

                def interrupted(command, **_kwargs):
                    (self.root / "staged" / release.NATIVE_PREPARATION).write_text(
                        " ".join(command[6:9]) + "\n" + command[9] + "\n")
                    marker.touch()
                    return SimpleNamespace(returncode=-9)

                self.native.side_effect = interrupted
                with self.assertRaisesRegex(ValueError, "Retained exact slots"):
                    release.apply(self.root, commit)

                def recover(command, **_kwargs):
                    self.assertEqual(command[5:7], [f"recover-{kind}", commit])
                    self.assertTrue(marker.exists())
                    marker.unlink()
                    self.live = commit
                    return SimpleNamespace(returncode=0)

                self.native.side_effect = recover
                release.apply(self.root, resume=True)
                self.assertEqual(list(self.root.iterdir()), [])

    def test_preview_and_bad_archive_leave_no_staging(self):
        sha = self.seal(self.live, "b" * 40)
        release.prepare(self.root, self.packet, sha, preview=True)
        self.assertFalse(self.root.exists())
        (self.packet / release.ARCHIVE).write_bytes(b"unexpected archive")
        with self.assertRaisesRegex(ValueError, "input hash differs"):
            release.prepare(self.root, self.packet, sha)
        self.assertEqual(list(self.root.iterdir()), [])
        self.native.assert_not_called()

    def test_apply_refuses_the_wrong_commit_without_consuming_the_prepared_packet(self):
        commit = "b" * 40
        sha = self.seal(self.live, commit)
        release.prepare(self.root, self.packet, sha)
        with self.assertRaisesRegex(ValueError, "does not match the requested commit"):
            release.apply(self.root, "c" * 40)
        self.native.assert_not_called()
        self.native.return_value = SimpleNamespace(returncode=0)
        release.apply(self.root, commit)
        self.native.assert_called_once()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_apply_refuses_a_staged_installer_writable_by_others(self):
        sha = self.seal(self.live, "b" * 40)
        release.prepare(self.root, self.packet, sha)
        (self.root / "staged" / release.INSTALLER).chmod(0o666)
        with self.assertRaisesRegex(ValueError, "Unexpected staged file custody"):
            release.apply(self.root, "b" * 40)
        self.assertEqual(list(self.root.iterdir()), [])
        self.native.assert_not_called()


if __name__ == "__main__":
    unittest.main()
