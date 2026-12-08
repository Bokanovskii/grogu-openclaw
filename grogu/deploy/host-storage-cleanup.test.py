import errno
from contextlib import redirect_stderr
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
        self.now = int(time.time())

    def stage(self, name, *, age=2 * cleanup.DAY, settled=True):
        directory = self.home / name
        directory.mkdir()
        (directory / cleanup.LEASE).touch()
        if settled:
            mark = directory / cleanup.STATE
            mark.touch()
            os.utime(mark, (self.now - age, self.now - age))
        os.utime(directory, (self.now - age, self.now - age))
        return directory

    def sweep(self, *, apply=True, pins=()):
        return cleanup.sweep(self.home, os.getuid(), self.now, pins, apply)

    def test_only_old_settled_unleased_unpinned_allowlist_is_removed(self):
        eligible = self.stage("grogu-build-aaaaaaaa")
        unknown = self.stage("grogu-build-anything-else")
        young = self.stage("grogu-stage-bbbbbbbb", age=cleanup.DAY - 1)
        failed = self.stage("grogu-proof-cccccccc", settled=False)
        leased = self.stage("grogu-soak-dddddddd")
        pinned = self.stage("grogu-release-12345678.EFGHIJKL")
        with cleanup.lease(leased / cleanup.LEASE, os.O_RDONLY):
            self.assertEqual(self.sweep(apply=False, pins=(pinned / "sub",)), 1)
            self.assertTrue(eligible.exists())
            self.assertEqual(self.sweep(pins=(pinned / "sub",)), 1)
        self.assertFalse(eligible.exists())
        for path in (unknown, young, failed, leased, pinned):
            self.assertTrue(path.exists())

    def test_keeps_recovery_and_disks_and_does_not_follow_aliases(self):
        targets = [self.stage(f"grogu-proof-0000000{i}") for i in range(4)]
        for path, name in zip(targets, ["retained.json", "root.img", "service.sock", "stage.lock"]):
            (path / "nested").mkdir()
            (path / "nested" / name).touch()
            os.utime(path, (self.now - cleanup.DAY, self.now - cleanup.DAY))
        outside = self.home / "protected"
        outside.mkdir()
        (outside / "proof").touch()
        alias = self.home / "grogu-proof-12345678"
        alias.symlink_to(outside)
        disposable = self.stage("grogu-proof-a1a1a1a1")
        (disposable / "link").symlink_to(outside)
        os.utime(disposable, (self.now - cleanup.DAY, self.now - cleanup.DAY))
        self.assertEqual(self.sweep(), 1)
        self.assertTrue((outside / "proof").exists())
        self.assertTrue(alias.is_symlink())
        self.assertTrue(all(path.exists() for path in targets))

    def image_fixture(self):
        state = self.home / "cleanup"
        queue = state / "images"
        state.mkdir(mode=0o700)
        queue.mkdir(mode=0o700)
        for key, value in {"ROOT_STATE": state, "HOST_DB": self.home,
                           "RELEASE_LOCK": self.home / "release.lock"}.items():
            patcher = patch.object(cleanup, key, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        protected = {
            "current": cleanup.LIVE_IMAGE,
            "predecessor": "ai.grogu.member-worker-recovery-older/prior.img",
            "recovery": "ai.grogu.haiku-cutover-older/disk-recovery/retained.img",
        }
        policy = {}
        for role, relative in protected.items():
            path = self.home / relative
            path.parent.mkdir(parents=True)
            path.write_bytes(role.encode())
            policy[role] = {"path": relative, "identity": self.image_identity(path)[:3]}
        self.write_image_receipt(queue / "protected.json", policy)
        (state / "daemon.lock").touch()
        return queue

    @staticmethod
    def image_identity(path):
        info = path.stat()
        return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]

    @staticmethod
    def write_image_receipt(path, fields):
        path.write_text(json.dumps(fields))
        path.chmod(0o600)

    def seal_image(self, queue, path, *, digest=None):
        relative = path.relative_to(self.home).as_posix()
        receipt = queue / (hashlib.sha256(relative.encode()).hexdigest() + ".json")
        self.write_image_receipt(receipt, {
            "path": relative, "identity": self.image_identity(path),
            "sha256": digest or hashlib.sha256(path.read_bytes()).hexdigest(),
            "settlement": "Disposable proof stopped and exact file released by the producer.",
        })
        return receipt

    def test_retires_only_the_exact_settled_image_and_preserves_receipts(self):
        queue = self.image_fixture()
        proof = self.home / "ai.grogu.retained-proof-older"
        proof.mkdir()
        eligible = proof / "root.img"
        unrecorded = proof / "control.iso"
        changed = proof / "old.img"
        for path in (eligible, unrecorded, changed):
            path.write_bytes(b"synthetic proof")
        receipt = self.seal_image(queue, eligible)
        self.seal_image(queue, changed, digest="0" * 64)
        protected = self.home / "ai.grogu.haiku-cutover-older/disk-recovery/retained.img"
        self.seal_image(queue, protected)
        os.utime(self.home / cleanup.LIVE_IMAGE, (self.now + 10, self.now + 10))
        with patch.object(cleanup, "image_unheld", return_value=True):
            self.assertEqual(cleanup.retire_images(False), 1)
            self.assertTrue(eligible.exists())
            self.assertEqual(cleanup.retire_images(True), 1)
            self.assertEqual(cleanup.retire_images(True), 0)
        self.assertFalse(eligible.exists())
        self.assertTrue(receipt.exists())
        self.assertTrue(all(path.exists() for path in (protected, unrecorded, changed)))

    def test_holder_discovered_after_move_keeps_the_quarantined_image(self):
        queue = self.image_fixture()
        source = self.home / "ai.grogu.p0-baseline/control.iso"
        source.parent.mkdir()
        source.write_bytes(b"synthetic installer")
        receipt = self.seal_image(queue, source)
        held = receipt.with_suffix(".held")
        with patch.object(cleanup, "image_unheld", side_effect=[True, False]):
            self.assertEqual(cleanup.retire_images(True), 0)
        self.assertFalse(source.exists())
        self.assertTrue(held.exists())
        with patch.object(cleanup, "image_unheld", return_value=True):
            self.assertEqual(cleanup.retire_images(True), 1)
        self.assertFalse(held.exists())
        self.assertTrue(receipt.exists())

    def test_image_sweep_fails_closed_on_a_missing_live_lineage_or_release_lock(self):
        queue = self.image_fixture()
        source = self.home / "ai.grogu.p0-baseline/control.iso"
        source.parent.mkdir()
        source.write_bytes(b"synthetic installer")
        self.seal_image(queue, source)
        cleanup.RELEASE_LOCK.mkdir()
        with self.assertRaisesRegex(RuntimeError, "protected release lock exists"):
            cleanup.image_driver("apply")
        cleanup.RELEASE_LOCK.rmdir()
        (self.home / cleanup.LIVE_IMAGE).rename(self.home / "old-live.img")
        with self.assertRaises(FileNotFoundError):
            cleanup.image_driver("apply")
        self.assertFalse(cleanup.RELEASE_LOCK.exists())
        self.assertTrue(source.exists())
        with patch.object(cleanup, "as_user", return_value=b"1"):
            self.assertTrue(cleanup.scan(None, self.now, True))

    def test_protection_publication_and_revocation_share_the_retirement_lock(self):
        queue = self.image_fixture()
        candidate = self.home / "ai.grogu.p0-baseline/next-recovery.img"
        candidate.parent.mkdir()
        candidate.write_bytes(b"synthetic disk")
        receipt = self.seal_image(queue, candidate)
        policy = json.loads((queue / "protected.json").read_bytes())
        relative = candidate.relative_to(self.home).as_posix()
        policy["recovery"] = {"path": relative, "identity": self.image_identity(candidate)[:3]}

        def publish(action, data):
            with patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(json.dumps(data).encode()))):
                cleanup.image_driver(action)

        with cleanup.lease(queue.parent / "daemon.lock", os.O_RDWR):
            with self.assertRaises(BlockingIOError):
                publish("protect", policy)
            with self.assertRaises(BlockingIOError):
                publish("revoke", {"path": relative})
        publish("protect", policy)
        self.assertEqual(cleanup.retire_images(True), 0)
        publish("revoke", {"path": relative})
        self.assertFalse(receipt.exists())
        self.assertTrue(receipt.with_suffix(".revoked").exists())
        self.assertTrue(candidate.exists())

    def test_producer_removes_success_and_retains_failure_or_custody(self):
        command = [sys.executable, "-c",
                   "import os; from pathlib import Path; (Path(os.environ['GROGU_STAGE']) / 'proof.txt').touch()"]
        self.assertEqual(cleanup.run_stage(self.home, "proof", command), 0)
        root = self.home / cleanup.MANAGED
        self.assertEqual(list(root.iterdir()), [])
        self.assertEqual(cleanup.run_stage(self.home, "build", [sys.executable, "-c", "raise SystemExit(8)"]), 8)
        command[2] = command[2].replace("proof.txt", "root.img")
        self.assertEqual(cleanup.run_stage(self.home, "soak", command), 0)
        self.assertEqual(len(list(root.iterdir())), 2)
        for stage in root.iterdir():
            self.assertFalse((stage / cleanup.STATE).exists())

    def test_tiers_alert_once_during_one_low_space_episode(self):
        sent, due = cleanup.tiers(30 * cleanup.GIB, {20, 30})
        self.assertEqual((sent, due), (set(), []))
        sent, due = cleanup.tiers(30 * cleanup.GIB - 1, sent)
        self.assertEqual(due, [30])
        sent.update(due)
        self.assertEqual(cleanup.tiers(20 * cleanup.GIB, sent), ({30}, []))
        sent, due = cleanup.tiers(20 * cleanup.GIB - 1, sent)
        self.assertEqual(due, [20])
        sent.update(due)
        self.assertEqual(cleanup.tiers(19 * cleanup.GIB, sent), ({30, 20}, []))
        self.assertEqual(cleanup.tiers(19 * cleanup.GIB, set()), (set(), [30, 20]))

    def test_completed_output_can_expire_after_the_retention_window(self):
        self.assertEqual(cleanup.run_stage(self.home, "build", ["/usr/bin/true"],
                                           keep_completed=True), 0)
        stage, = (self.home / cleanup.MANAGED).iterdir()
        self.assertTrue((stage / cleanup.STATE).exists())
        self.assertEqual(self.sweep(), 0)
        for path in (stage, stage / cleanup.STATE):
            os.utime(path, (self.now - cleanup.DAY, self.now - cleanup.DAY))
        self.assertEqual(self.sweep(), 1)
        self.assertFalse(stage.exists())

    def test_managed_sweep_only_retires_exact_immutable_boot_templates(self):
        root = cleanup.managed_root(self.home, os.getuid(), create=True)
        template = b"synthetic immutable boot template"
        cases = (
            (root, "grogu-build-00000001", "work/runtime/root.img", template),
            (root, "grogu-build-00000002", "work/runtime/root.img", b"x" * len(template)),
            (root, "grogu-build-00000003", "work/runtime/disk.img", template),
            (root, "grogu-build-00000004", "work/final-service/root.img", template),
            (self.home, "grogu-build-00000005", "work/runtime/root.img", template),
            (root, "grogu-build-00000006", "work/runtime/root.img", template),
        )
        stages = []
        for parent, name, relative, content in cases:
            stage = self.stage(name).rename(root / name) if parent == root else self.stage(name)
            image = stage / relative
            image.parent.mkdir(parents=True)
            image.write_bytes(content)
            os.utime(stage, (self.now - cleanup.DAY, self.now - cleanup.DAY))
            stages.append(stage)
        (stages[-1] / cleanup.STATE).unlink()
        os.utime(stages[-1], (self.now - cleanup.DAY, self.now - cleanup.DAY))
        with (patch.object(cleanup, "WORKER_BOOT_TEMPLATE_SHA256", hashlib.sha256(template).hexdigest()),
              patch.object(cleanup, "WORKER_BOOT_TEMPLATE_BYTES", len(template))):
            self.assertEqual(self.sweep(), 1)
        self.assertFalse(stages[0].exists())
        self.assertTrue(all(stage.exists() for stage in stages[1:]))

    def test_root_queue_accepts_only_named_sealed_media_layouts(self):
        for relative in (
            "ai.grogu.matched-1008d953-measurement/measure/next/control.iso",
            "ai.grogu.matched-1008d953-measurement/baseline/old/seed.iso",
        ):
            path = self.home / relative
            path.parent.mkdir(parents=True)
            with patch.object(cleanup, "HOST_DB", self.home):
                self.assertEqual(cleanup.image_path(relative), path)
        with patch.object(cleanup, "HOST_DB", self.home):
            for relative in (
                "ai.grogu.matched-1008d953-final/forward/next/control.iso",
                "ai.grogu.matched-1008d953-measurement/measure/next/root.img",
                "ai.grogu.matched-release-1ad66bf1/worker-input/control.iso",
                "ai.grogu.matched-release-1ad66bf1/predecessor-input/control.iso",
            ):
                with self.assertRaisesRegex(ValueError, "outside known"):
                    cleanup.image_path(relative)

    def test_p0_stages_require_producer_settlement_and_no_disk_custody(self):
        self.assertEqual(cleanup.run_stage(self.home, "p0-overlay", ["/usr/bin/true"],
                                           keep_completed=True), 0)
        eligible, = (self.home / cleanup.MANAGED).iterdir()
        self.assertTrue(eligible.name.startswith("p0-overlay-"))
        legacy = self.stage("p0-builder-a5f84e99", settled=False)
        delivery = self.stage("p0-final-a5f84e99")
        disk = self.stage("p0-qualify-a5f84e99")
        (disk / "root.img").touch()
        for path in (eligible, eligible / cleanup.STATE, disk):
            os.utime(path, (self.now - cleanup.DAY, self.now - cleanup.DAY))
        self.assertEqual(self.sweep(), 1)
        self.assertFalse(eligible.exists())
        self.assertTrue(all(path.exists() for path in (legacy, delivery, disk)))

    def test_release_finish_keeps_three_distinct_completed_revisions(self):
        root = self.home / cleanup.MANAGED
        template = b"synthetic immutable boot template"
        command = [sys.executable, "-c",
                   "import os, sys; from pathlib import Path; "
                   "path = Path(os.environ['GROGU_STAGE']) / 'work/final-service/root.img'; "
                   "path.parent.mkdir(parents=True); path.write_bytes(sys.argv[1].encode())",
                   template.decode()]
        with (patch.object(cleanup, "WORKER_BOOT_TEMPLATE_SHA256", hashlib.sha256(template).hexdigest()),
              patch.object(cleanup, "WORKER_BOOT_TEMPLATE_BYTES", len(template))):
            for digit in "abcdc":
                self.assertEqual(cleanup.run_stage(
                    self.home, "release", command, revision=digit * 40), 0)
        self.assertCountEqual([cleanup.RELEASE_STAGE.fullmatch(path.name)[1][0]
                               for path in root.iterdir()], ["b", "c", "d"])

    def test_regular_sweep_retries_stale_release_after_lease_ends(self):
        for digit in "abc":
            self.assertEqual(cleanup.run_stage(
                self.home, "release", ["/usr/bin/true"], revision=digit * 40), 0)
        root = self.home / cleanup.MANAGED
        oldest, = root.glob("release-" + "a" * 40 + "-*")
        with cleanup.lease(oldest / cleanup.LEASE, os.O_RDONLY):
            with self.assertRaisesRegex(ValueError, "retention limit"):
                cleanup.run_stage(self.home, "release", ["/usr/bin/true"], revision="d" * 40)
            self.assertEqual(self.sweep(), 0)
            self.assertTrue(oldest.exists())
        self.assertEqual(self.sweep(), 1)
        self.assertFalse(oldest.exists())

    def test_managed_root_does_not_follow_symlinks(self):
        outside = self.home / "outside"
        outside.mkdir()
        (self.home / cleanup.MANAGED).symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "private directory"):
            cleanup.run_stage(self.home, "release", ["/usr/bin/true"], revision="a" * 40)
        self.assertEqual(list(outside.iterdir()), [])

    def test_protected_store_prune_uses_fixed_account_and_release_lock(self):
        protected = self.home / "protected"
        store = protected / "Library/pnpm/store"
        target = store / "v11"
        target.mkdir(parents=True)
        release_lock = self.home / "release.lock"
        service = SimpleNamespace(pw_uid=os.getuid(), pw_dir=str(protected))

        def run(user, args, *, timeout):
            self.assertTrue(release_lock.is_dir())
            self.assertIs(user, service)
            self.assertEqual(args, [
                str(protected / "runtime/node/bin/node"),
                str(protected / "runtime/pnpm/lib/node_modules/pnpm/bin/pnpm.mjs"),
                "--store-dir", str(store), "store", args[-1],
            ])
            if args[-1] == "path":
                return os.fsencode(target) + b"\n"
            self.assertEqual(args[-1], "prune")

        with (patch.object(cleanup, "PROTECTED", protected),
              patch.object(cleanup, "RELEASE_LOCK", release_lock),
              patch.object(cleanup.pwd, "getpwnam", return_value=service) as account,
              patch.object(cleanup, "save"),
              patch.object(cleanup, "as_user", side_effect=run) as invoke):
            release_lock.mkdir()
            cleanup.maintain_protected_store({}, "today", True)
            invoke.assert_not_called()
            release_lock.rmdir()
            cleanup.maintain_protected_store({}, "today", True)
            self.assertEqual([call.args[1][-1] for call in invoke.call_args_list],
                             ["path", "prune"])
            account.assert_called_once_with("groguProtected")
            self.assertFalse(release_lock.exists())
            target.rmdir()
            target.symlink_to(self.home)
            with self.assertRaisesRegex(ValueError, "Invalid protected pnpm versioned store"):
                cleanup.maintain_protected_store({}, "today", True)
            target.unlink()
            target.mkdir()
            alias = target / "files"
            alias.symlink_to(self.home)
            with self.assertRaisesRegex(ValueError, "Protected pnpm store has an aliased entry"):
                cleanup.maintain_protected_store({}, "today", True)
            alias.unlink()
            target.rmdir()
            store.rmdir()
            store.symlink_to(self.home)
            with self.assertRaisesRegex(ValueError, "Invalid protected pnpm store"):
                cleanup.maintain_protected_store({}, "today", True)
            self.assertFalse(release_lock.exists())

    def test_prune_once_per_settled_activation_even_after_daily_prune(self):
        protected = self.home / "protected"
        releases = protected / "releases"
        manifest = protected / "service/grogu-release.json"
        releases.mkdir(parents=True)
        manifest.parent.mkdir()
        manifest.write_text("first")
        receipt = {"protectedPruned": "today"}

        with (patch.object(cleanup, "PROTECTED", protected),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "protected_entry_ready", return_value=False) as ready,
              patch.object(cleanup, "prune_protected_store") as prune,
              patch.object(cleanup, "save") as save):
            generation = releases / "generation.json"
            generation.touch()
            cleanup.maintain_protected_store(receipt, "today", False)
            ready.assert_not_called()
            generation.unlink()
            cleanup.maintain_protected_store(receipt, "today", False)
            prune.assert_not_called()
            save.assert_not_called()

            ready.return_value = True
            prune.side_effect = OSError("store unavailable")
            with self.assertRaisesRegex(OSError, "store unavailable"):
                cleanup.maintain_protected_store(receipt, "today", False)
            self.assertNotIn("protectedActivation", receipt)
            save.assert_not_called()
            prune.side_effect = None
            prune.reset_mock()
            cleanup.maintain_protected_store(receipt, "today", False)
            cleanup.maintain_protected_store(receipt, "today", False)
            prune.assert_called_once()
            save.assert_called_once_with(receipt)

            replacement = releases / "next.json"
            replacement.write_text("second")
            replacement.replace(manifest)
            cleanup.maintain_protected_store(receipt, "today", False)
            self.assertEqual(prune.call_count, 2)
            self.assertEqual(save.call_count, 2)

    def test_early_sweep_retries_during_sustained_pressure(self):
        free = cleanup.CLEANUP_FLOOR - 1
        self.assertTrue(cleanup.early_sweep_due(free, self.now, 0))
        self.assertFalse(cleanup.early_sweep_due(free, self.now + 300, self.now))
        self.assertTrue(cleanup.early_sweep_due(free, self.now + 3600, self.now))
        self.assertFalse(cleanup.early_sweep_due(cleanup.CLEANUP_FLOOR, self.now + 3600, self.now))

    def test_launchd_runs_a_fixed_root_driver_with_daily_and_space_checks(self):
        with (HERE / "ai.grogu.host-storage.plist").open("rb") as source:
            job = plistlib.load(source)
        self.assertNotIn("UserName", job)
        self.assertEqual(job["StartInterval"], 300)
        self.assertEqual(job["StartCalendarInterval"], {"Hour": 3, "Minute": 15})
        self.assertEqual(job["ProgramArguments"][:5], [
            "/usr/bin/python3", "-I", "-S",
            "/Library/PrivilegedHelperTools/ai.grogu.host-storage.py", "apply",
        ])

    def test_pin_snapshot_and_sweep_share_release_lock(self):
        release_lock = self.home / "release.lock"

        def scan_as_user(_user, _args, *, timeout):
            self.assertTrue(release_lock.is_dir())
            raise OSError("simulated sweep failure")

        with patch.object(cleanup, "RELEASE_LOCK", release_lock), patch.object(
            cleanup, "as_user", side_effect=scan_as_user
        ) as run:
            release_lock.mkdir()
            self.assertFalse(cleanup.scan(None, self.now, True))
            run.assert_not_called()
            release_lock.rmdir()
            with self.assertRaisesRegex(OSError, "simulated sweep failure"):
                cleanup.scan(None, self.now, True)
            self.assertFalse(release_lock.exists())

    def test_invalid_lease_does_not_block_other_candidates(self):
        invalid = self.stage("grogu-proof-aaaaaaaa")
        (invalid / cleanup.LEASE).unlink()
        (invalid / cleanup.LEASE).symlink_to(self.home / "missing")
        os.utime(invalid, (self.now - cleanup.DAY, self.now - cleanup.DAY))
        eligible = self.stage("grogu-proof-bbbbbbbb")
        self.assertEqual(self.sweep(), 1)
        self.assertTrue(invalid.exists())
        self.assertFalse(eligible.exists())

    def test_handoff_does_not_delete_a_replacement_inode(self):
        original = self.stage("grogu-proof-aaaaaaaa")
        info = original.lstat()
        original.rename(self.home / "saved")
        replacement = self.stage("grogu-proof-aaaaaaaa", settled=False)
        (replacement / "custody.txt").touch()
        with self.assertRaisesRegex(ValueError, "Scratch changed"):
            cleanup.remove_stage(replacement, info)
        quarantined, = self.home.glob(".grogu-scratch-quarantine-*")
        self.assertTrue((quarantined / "stage" / "custody.txt").exists())
        self.assertTrue((self.home / "saved").exists())

    def test_alert_never_dispatches_when_its_claim_cannot_be_saved(self):
        receipt = {"swept": "", "sent": []}
        with patch.object(cleanup, "save", side_effect=OSError(errno.ENOSPC, "disk full")), patch.object(
            cleanup, "as_user"
        ) as dispatch:
            with self.assertRaises(OSError):
                cleanup.alert(receipt, set(), [30, 20])
            dispatch.assert_not_called()
        self.assertEqual(receipt["sent"], [])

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

    def test_worker_alerts_escalate_once_and_only_rearm_on_recovery(self):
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
            self.assertEqual(pushes, ["warning", "critical"])
            sample = b"normal"
            self.assertTrue(cleanup.worker_alerts(receipt))
            self.assertEqual(receipt["workerSent"], [])
            sample = b"warning"
            self.assertTrue(cleanup.worker_alerts(receipt))
        self.assertEqual(pushes, ["warning", "critical", "warning"])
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
            with self.assertRaisesRegex(ValueError, "Invalid GroguBot cache tool"):
                list(cleanup.cached_tools(self.home))

    def test_retired_payload_media_can_be_retired_but_active_and_unknown_media_cannot(self):
        queue = self.image_fixture()
        retired = [
            "ai.grogu.member-worker-payload.trace-21a9e285-reverse.used/control.iso",
            "ai.grogu.member-worker-payload.relay-af08b039-reverse-used/control.iso",
            "ai.grogu.aiare-timeout-a5f84e99/predecessor-input/control.iso",
            "ai.grogu.member-worker-cap-33e0b56b/displaced-input/control.iso",
        ]
        kept = [
            "ai.grogu.member-worker-payload/control.iso",
            "ai.grogu.member-worker-payload.trace-21a9e285-incoming/control.iso",
            "ai.grogu.member-worker-payload.trace-21a9e285-prior/other.img",
            "ai.grogu.aiare-timeout-a5f84e99/forward/control.iso",
        ]
        for relative in retired + kept:
            path = self.home / relative
            path.parent.mkdir(parents=True)
            path.write_bytes(b"synthetic media")
            self.seal_image(queue, path)
        with patch.object(cleanup, "image_unheld", return_value=True):
            self.assertEqual(cleanup.retire_images(True), len(retired))
        for relative in retired:
            self.assertFalse((self.home / relative).exists())
        for relative in kept:
            self.assertTrue((self.home / relative).exists())


if __name__ == "__main__":
    unittest.main()
