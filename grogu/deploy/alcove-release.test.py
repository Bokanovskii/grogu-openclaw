import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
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
        self.stack.enter_context(patch.object(release.shutil, "disk_usage",
                                             return_value=SimpleNamespace(free=100 * release.GIB)))
        self.live = "a" * 40
        response = self.stack.enter_context(patch.object(release.urllib.request, "urlopen"))
        running = response.return_value.__enter__.return_value
        running.status = 200
        self.entry_status = "ready"
        running.read.side_effect = lambda _: json.dumps({"status": self.entry_status}).encode()
        self.native = self.stack.enter_context(patch.object(release.subprocess, "run"))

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
        with self.assertRaisesRegex(ValueError, "must settle"):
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
