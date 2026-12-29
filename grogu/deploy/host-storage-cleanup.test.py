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
        reader = patch.object(cleanup, "READER_RELEASES", self.home / "reader-releases")
        reader.start()
        self.addCleanup(reader.stop)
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

    def test_release_stage_keeps_five_gib_above_the_host_floor(self):
        space = SimpleNamespace(free=37 * 1024**3 - 1)
        command = [sys.executable, "-c", "raise SystemExit(8)"]
        with patch.object(cleanup.shutil, "disk_usage", return_value=space):
            with redirect_stderr(io.StringIO()):
                self.assertEqual(cleanup.run_stage(self.home, "release", command, revision="a" * 40), 75)
            space.free += 1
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

    def test_sweep_leaves_recovery_media_until_production_and_custody_are_ready(self):
        state = self.home / "state"
        state.mkdir()
        run = self.home / ("ai.grogu.media-" + "a" * 40 + "-xxxxxxxx")
        self.old_media(run)
        (run / cleanup.MEDIA_LEASE).touch()
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        scratch = {"removed": [], "kept": [], "failures": []}
        with (patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification account")),
              patch.object(cleanup, "as_user", return_value=json.dumps(scratch).encode()),
              patch.object(cleanup, "release_commits", return_value={"live": ["a" * 40]})):
            with patch.object(cleanup, "protected_entry_ready", side_effect=ConnectionRefusedError):
                self.assertEqual(cleanup.cleanup(user, True)["deferred"], "protected entry is not ready")
            checkpoint = self.worker / ".cold-paired-host"
            checkpoint.touch()
            self.assertEqual(cleanup.cleanup(user, True)["deferred"], "worker recovery is unsettled")
            checkpoint.unlink()
            with cleanup.lease(self.worker_lock, os.O_RDONLY):
                self.assertEqual(cleanup.cleanup(user, True)["deferred"],
                                 "worker installer or recovery holds custody")
            with patch.object(cleanup.subprocess, "check_output", return_value=(
                    b'disabled services = {\n "ai.grogu.member-worker" => disabled\n}\n')):
                self.assertEqual(cleanup.cleanup(user, True)["deferred"], "worker restart is inhibited")
            self.assertTrue(run.exists())
            pristine = self.recovery_root.read_bytes()
            self.recovery_root.unlink()
            self.assertEqual(cleanup.cleanup(user, True)["deferred"],
                             "verified worker recovery image is unavailable")
            self.assertTrue(run.exists())
            self.recovery_root.write_bytes(pristine)
            self.recovery_root.chmod(0o400)
            record = cleanup.cleanup(user, True)
        self.assertNotIn("deferred", record)
        self.assertFalse(run.exists())
        self.assertEqual(self.recovery_root.read_bytes(), pristine)

    def test_repair_release_preflight_defers_cleanup_but_still_enforces_space(self):
        state = self.home / "state"
        state.mkdir(mode=0o700)
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        with (patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "operator_account", return_value=user),
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "protected_entry_ready", return_value=False),
              patch.object(cleanup, "worker_alerts", side_effect=ConnectionRefusedError),
              patch.object(cleanup, "publish") as publish,
              patch.object(cleanup.shutil, "disk_usage", return_value=SimpleNamespace(free=100))):
            with patch.object(cleanup, "RELEASE_BUILD_FLOOR", 100):
                cleanup.driver("operator", "release")
                record = publish.call_args.args[0]
                self.assertEqual(record["deferred"], "protected entry is not ready")
                self.assertEqual(record["failures"], [])
            with patch.object(cleanup, "RELEASE_BUILD_FLOOR", 101), self.assertRaises(SystemExit):
                cleanup.driver("operator", "release")
            self.assertEqual(publish.call_args.args[0]["failures"][0]["path"], "release build floor")

    def old_media(self, path):
        path.mkdir()
        (path / "disk.img").write_bytes(b"x" * 4096)
        os.utime(path, (1, 1))

    def retire(self, db, state, retiring, roles, apply=True, held=None,
               keep='{"operation": "fixture", "expiresAt": 1, "commits": []}'):
        registration = state / cleanup.CANDIDATE_REGISTRATION
        if keep is None:
            registration.unlink(missing_ok=True)
        else:
            registration.write_text(keep)
        with (patch.object(cleanup, "HOST_DB", db), patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_ROLES", roles),
              patch.object(cleanup, "media_held", side_effect=held, return_value=False)):
            return cleanup.retire_media(apply, retiring)

    def test_release_media_retention_follows_the_installed_manifests(self):
        db, state, retiring, roles = self.media_fixture("a" * 40, "b" * 40)
        result = self.retire(db, state, retiring, roles,
                             held=lambda path: path.name == f"ai.grogu.aiare-timeout-{'d' * 8}")
        self.assertEqual(result["releases"], {"live": ["a" * 40], "predecessor": ["b" * 40]})
        self.assertEqual({item["path"] for item in result["removed"]},
                         {f"ai.grogu.matched-{'c' * 8}-measurement"})
        kept = {item["path"]: item["reason"] for item in result["kept"]}
        self.assertEqual(kept, {
            "ai.grogu.member-worker": "live worker",
            f"ai.grogu.matched-{'a' * 8}-final": "live release media",
            f"ai.grogu.matched-release-{'b' * 8}": "predecessor release media",
            f"ai.grogu.aiare-timeout-{'d' * 8}": "open in a running process",
        })
        self.assertIn("ai.grogu.personal-reader", result["unmanaged"])
        self.assertTrue((db / "ai.grogu.personal-reader").exists())
        self.assertEqual(list(retiring.iterdir()), [])

    def test_todays_grogubot_layout_keeps_every_commit_a_release_names(self):
        # Host-only releases moved the host commit; the guest and relay stayed on b7b242a4.
        # The active routing release registers its candidate seal and readiness proof.
        db = self.home / "db"
        retiring = db / "ai.grogu.host-storage" / "retiring"
        retiring.mkdir(parents=True)
        protected = self.home / "protected"
        pins = ('RELAY_SOURCE_REVISION = "7e5be083fae124fabd0c41922b9fa8a8bd8b1722"\n'
                'OWNER_SERVICE_RELAY_SOURCE = ("b7b242a497f3780dd4f6ffa8442eda522239bd52", {})\n'
                'ARCHIVE = "71e5ba797d5dfdacef415ff05d261cb70aef1bab3aedc515fe5eff680a5fc0cd"\n')
        for directory, commit in (("service", "d309c956e94a5bad817adf45cb702f50b9c8c664"),
                                  ("releases/previous", "d6901ffd08e65abe1a343317ab159fc558a3d22e")):
            (protected / directory / "grogu/deploy").mkdir(parents=True)
            (protected / directory / "grogu-release.json").write_text(
                json.dumps({"kind": "backend", "sourceCommit": commit}))
            (protected / directory / cleanup.MEDIA_PINS).write_text(pins)
        roles = (("live", protected / "service"), ("predecessor", protected / "releases/previous"))
        names = ["ai.grogu.member-worker", "ai.grogu.member-worker-payload",
                 "ai.grogu.matched-26d78044-final", "ai.grogu.matched-26d78044-measurement",
                 "ai.grogu.matched-b7b242a4-final", "ai.grogu.matched-b7b242a4-measurement",
                 "ai.grogu.matched-e1b87c5d-final", "ai.grogu.matched-e1b87c5d-measurement",
                 "ai.grogu.matched-release-067cb71b", "ai.grogu.aiare-timeout-a5f84e99",
                 "ai.grogu.aiare-browser-source-18c00ae0"]
        for name in names:
            self.old_media(db / name)
        keep = json.dumps({"operation": "routing", "expiresAt": int(time.time()) + 600,
                           "commits": ["26d780445949c5e447099cf3cb0f7b5523ec05ba",
                                       "067cb71b53ad7b4f115cddc3c54f36a790034b02"]})
        result = self.retire(db, retiring.parent, retiring, roles, keep=keep)
        self.assertEqual(result["failures"], [])
        kept = {item["path"]: item["reason"] for item in result["kept"]}
        self.assertEqual(kept, {
            "ai.grogu.member-worker": "live worker",
            "ai.grogu.member-worker-payload": "live worker",
            "ai.grogu.matched-b7b242a4-final": "live+predecessor release media",
            "ai.grogu.matched-b7b242a4-measurement": "live+predecessor release media",
            "ai.grogu.matched-26d78044-final": "registered candidate release media",
            "ai.grogu.matched-26d78044-measurement": "registered candidate release media",
            "ai.grogu.matched-release-067cb71b": "registered candidate release media",
        })
        self.assertEqual(sorted(item["path"] for item in result["removed"]), [
            "ai.grogu.aiare-browser-source-18c00ae0", "ai.grogu.aiare-timeout-a5f84e99",
            "ai.grogu.matched-e1b87c5d-final", "ai.grogu.matched-e1b87c5d-measurement"])
        self.assertEqual(sorted(p.name for p in db.iterdir()),
                         sorted(["ai.grogu.host-storage", *kept]))

    def test_registered_candidate_expires_and_fresh_media_gets_a_grace_period(self):
        db, state, retiring, roles = self.media_fixture("a" * 40, "b" * 40)
        candidate = db / "ai.grogu.matched-cccccccc-measurement"
        stale = db / "ai.grogu.aiare-timeout-dddddddd"
        fresh = db / "ai.grogu.matched-eeeeeeee-final"
        fresh.mkdir()
        staged = roles[0][1].parent / "releases/candidate"
        staged.mkdir()
        (staged / "grogu-release.json").write_text(json.dumps({"sourceCommit": "c" * 40}))
        (staged.parent.parent / "release-media.json").write_text(json.dumps(["d" * 40]))
        now = int(time.time())
        with (patch.object(cleanup, "ROOT_STATE", state), patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup.time, "time", return_value=now), redirect_stdout(io.StringIO())):
            cleanup.register_candidate_media("active-release", ["c" * 40])
            with self.assertRaisesRegex(ValueError, "registered to active-release"):
                cleanup.register_candidate_media("settled-release", [])
        keep = (state / cleanup.CANDIDATE_REGISTRATION).read_text()
        result = self.retire(db, state, retiring, roles, keep=keep)
        self.assertEqual(result["failures"], [])
        self.assertFalse(stale.exists())
        self.assertTrue(candidate.exists())
        self.assertTrue(fresh.exists())

        os.utime(fresh, (now + cleanup.CANDIDATE_MEDIA_TTL - 60,) * 2)
        with patch.object(cleanup.time, "time", return_value=now + cleanup.CANDIDATE_MEDIA_TTL):
            result = self.retire(db, state, retiring, roles, keep=keep)
        self.assertEqual(result["failures"], [])
        self.assertFalse(candidate.exists())
        self.assertTrue(fresh.exists())

    def test_media_closeout_only_clears_the_owned_registration(self):
        _, state, _, _ = self.media_fixture("a" * 40, "b" * 40)
        candidate = "c" * 40
        witness = "d" * 40
        with (patch.object(cleanup, "ROOT_STATE", state), patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              redirect_stdout(io.StringIO())):
            cleanup.register_candidate_media("active-release", [candidate, witness])
            record = state / cleanup.CANDIDATE_REGISTRATION
            original = record.read_bytes()
            cleanup.register_candidate_media("old-release", [], settled_commit=candidate)
            cleanup.register_candidate_media("active-release", [], settled_commit="e" * 40)
            self.assertEqual(record.read_bytes(), original)
            cleanup.RELEASE_LOCK.mkdir()
            cleanup.register_candidate_media("active-release", [], settled_commit=candidate)
            self.assertTrue(cleanup.RELEASE_LOCK.is_dir())
            cleanup.RELEASE_LOCK.rmdir()
            self.assertEqual(cleanup.candidate_registration(int(time.time())), (None, [], None))
            cleanup.register_candidate_media("new-release", [witness])
            cleanup.register_candidate_media("active-release", [], settled_commit=candidate)
            self.assertEqual(cleanup.candidate_registration(int(time.time())),
                             ("new-release", [witness], None))

    def test_missing_or_malformed_candidate_registration_removes_only_run_media(self):
        db, state, retiring, roles = self.media_fixture("a" * 40)
        abandoned = db / f"ai.grogu.media-{'e' * 40}-abcdefgh"
        for keep, reason in ((None, "missing"), ('{"commits": []}', "malformed"),
                             (json.dumps(["c" * 40]), "malformed")):
            abandoned.mkdir()
            result = self.retire(db, state, retiring, roles, keep=keep)
            self.assertEqual([item["path"] for item in result["removed"]], [abandoned.name])
            self.assertEqual(len(result["failures"]), 1)
            self.assertEqual(result["failures"][0]["path"], cleanup.CANDIDATE_REGISTRATION)
            self.assertTrue(result["failures"][0]["reason"].startswith(reason))
            self.assertIn(cleanup.entry(f"ai.grogu.matched-{'c' * 8}-measurement",
                                        "candidate registration unavailable"), result["kept"])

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

    def test_media_retention_fails_closed_without_a_live_manifest(self):
        db, state, retiring, roles = self.media_fixture(None)
        with self.assertRaisesRegex(ValueError, "release manifest is missing"):
            self.retire(db, state, retiring, roles)
        self.assertTrue((db / f"ai.grogu.matched-{'c' * 8}-measurement").exists())

    def test_run_media_is_removed_on_every_outcome_and_when_abandoned(self):
        db, state, retiring, roles = self.media_fixture("a" * 40)
        command = [sys.executable, "-c",
                   "import os; from pathlib import Path; (Path(os.environ['GROGU_MEDIA']) / 'disk.img').touch()"]
        with patch.object(cleanup, "HOST_DB", db), patch.object(cleanup, "ROOT_STATE", state), \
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
        with cleanup.lease(running / cleanup.MEDIA_LEASE, os.O_RDONLY):
            result = self.retire(db, state, retiring, roles)
        self.assertFalse(abandoned.exists())
        self.assertTrue(running.exists())
        self.assertIn(cleanup.entry(running.name, "lease held by a running proof"), result["kept"])

    def test_legacy_variant_media_respects_release_custody_and_active_proofs(self):
        db, state, retiring, roles = self.media_fixture("a" * 40, "b" * 40)
        live = db / "ai.grogu.matched-aaaaaaaa-clock-diag-measurement"
        candidate = db / "ai.grogu.matched-eeeeeeee-clock-pause-measurement"
        listed = db / "ai.grogu.matched-ffffffff-clock-pause-measurement"
        active = db / "ai.grogu.matched-11111111-clock-diag-measurement"
        closed = db / "ai.grogu.matched-22222222-clock-pause-measurement"
        retired_seal = db / "ai.grogu.matched-release-33333333"
        unknown = [db / "ai.grogu.clock-resume-abcdef", db / "ai.grogu.row219-active"]
        backup = db / "ai.grogu.member-worker-install.py.fixture-displaced"
        backup.touch()
        for path in [live, candidate, listed, active, closed, retired_seal, *unknown]:
            self.old_media(path)
        (active / cleanup.MEDIA_LEASE).touch()
        os.utime(active, (1, 1))
        with cleanup.lease(active / cleanup.MEDIA_LEASE, os.O_RDONLY):
            result = self.retire(db, state, retiring, roles,
                                 keep=json.dumps({"operation": "variant", "expiresAt": int(time.time()) + 600,
                                                  "commits": ["e" * 40, "f" * 40]}))
        self.assertEqual(result["failures"], [])
        self.assertFalse(closed.exists())
        self.assertFalse(retired_seal.exists())
        for path in [live, candidate, listed, active, *unknown, backup]:
            self.assertTrue(path.exists(), path.name)
        self.assertIn(cleanup.entry(active.name, "lease held by a running proof"), result["kept"])

    def test_one_off_maintenance_builds_require_matching_manifest_and_released_custody(self):
        db, state, retiring, roles = self.media_fixture("a" * 40, "b" * 40)
        closed, registered, open_build, unverified, opened_at_handoff = [
            db / f"ai.grogu.legacy-once-{prefix * 8}" for prefix in "ef124"
        ]
        recovery = db / "ai.grogu.member-worker-payload.example-reverse"
        builds = (closed, registered, open_build, unverified, opened_at_handoff, recovery)
        for path, prefix in zip(builds, "ef1343"):
            self.old_media(path)
            (path / "grogu-release.json").write_text(json.dumps({
                "kind": "backend", "sourceCommit": prefix * 40,
            }))
            os.utime(path, (1, 1))
        marker = "open-at-handoff"
        (opened_at_handoff / marker).touch()
        os.utime(opened_at_handoff, (1, 1))

        def held(path):
            return (path == open_build
                    or (path != opened_at_handoff and (path / marker).exists()))

        keep = json.dumps({"operation": "maintenance", "expiresAt": int(time.time()) + 600,
                           "commits": ["f" * 40]})
        result = self.retire(db, state, retiring, roles, held=held, keep=keep)
        self.assertIn(closed.name, {item["path"] for item in result["removed"]})
        self.assertEqual({item["path"] for item in result["failures"]},
                         {unverified.name, opened_at_handoff.name})
        self.assertEqual(len(list(retiring.rglob(marker))), 1)
        self.assertFalse(closed.exists())
        for path in (registered, open_build, unverified, recovery):
            self.assertTrue(path.exists(), path.name)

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
              patch.object(cleanup.tempfile, "mkdtemp", side_effect=mkdir),
              patch.object(cleanup, "supervise", side_effect=producer),
              patch.object(cleanup, "media_held", side_effect=media_held)):
            self.assertEqual(cleanup.run_media("a" * 40, ["synthetic"]), 0)
        self.assertEqual(len(created), 1)
        self.assertFalse(created[0].exists())

    def test_retired_image_queue_and_helper_copies_are_removed(self):
        db, state, retiring, _ = self.media_fixture("a" * 40)
        (state / "images").mkdir()
        (state / "images" / "protected.json").write_text("{}")
        (state / "helper-17e85c76.py").write_text("old")
        (state / "state.json").write_text("{}")
        (retiring / (cleanup.QUARANTINE + "x")).mkdir()
        with patch.object(cleanup, "ROOT_STATE", state):
            result = cleanup.retire_state(True, retiring)
        self.assertEqual(result["failures"], [])
        self.assertEqual(sorted(p.name for p in state.iterdir()), ["retiring", "state.json"])
        self.assertEqual(list(retiring.iterdir()), [])

    def test_reader_cleanup_keeps_installed_pins_and_only_the_latest_rollback(self):
        state = self.home / "state"
        retiring = state / "retiring"
        retiring.mkdir(parents=True)
        protected = self.home / "reader"
        protected.mkdir()
        launcher = self.home / "launcher"
        latest = protected / "signer-v2-cccccccc" / "previous" / "ai.grogu.personal-reader"
        latest.parent.mkdir(parents=True)
        previous = protected / "launcher-prior-dddddddd" / "prior"
        previous.parent.mkdir()
        releases = self.home / "reader-releases"
        releases.mkdir()
        for revision in "abcdef":
            self.old_media(releases / (revision * 40))
        (releases / ("a" * 40) / "node").touch()
        for revision in "bcdf":
            (releases / (revision * 40) / "source").mkdir()
        for name in "abcdef":
            os.utime(releases / (name * 40), (1, 1))
        def pins(file, node, source):
            file.write_bytes(b"MACHO\0" + str(releases / (node * 40) / "node").encode() + b"\0"
                             + str(releases / (source * 40) / "source").encode() + b"\0")

        pins(launcher, "a", "b")
        pins(latest, "a", "c")
        pins(previous, "a", "d")
        os.utime(latest, (1, 1))
        os.utime(latest.parent.parent, (200, 200))
        os.utime(previous.parent, (100, 100))

        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        scratch = {"removed": [], "kept": [], "failures": []}
        with (patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification account")),
              patch.object(cleanup, "as_user", return_value=json.dumps(scratch)),
              patch.object(cleanup, "retire_media", side_effect=lambda *_: {"releases": {}}),
              patch.object(cleanup, "READER_HOME", protected),
              patch.object(cleanup, "READER_LAUNCHER", launcher),
              patch.object(cleanup, "media_held", side_effect=lambda path: path.name == "e" * 40)):
            active_bytes = launcher.read_bytes()
            launcher.write_bytes(b"unknown launcher layout")
            refused = cleanup.cleanup(user, True)
            self.assertIn("Cannot establish exact reader release pins", refused["failures"][0]["reason"])
            self.assertTrue((releases / ("d" * 40)).exists())
            launcher.write_bytes(active_bytes)
            still_fresh = cleanup.cleanup(user, True)
            self.assertIn(cleanup.entry(f"{releases.name}/{'d' * 40}", "reader release grace period"),
                          still_fresh["kept"])
            now = int(time.time()) + cleanup.LEGACY_GRACE + 10
            os.utime(releases / ("f" * 40), (now - 60, now - 60))
            incomplete = protected / "signer-v2-ffffffff"
            incomplete.mkdir()
            with patch.object(cleanup.time, "time", return_value=now):
                refused = cleanup.cleanup(user, True)
                self.assertEqual(len(refused["failures"]), 1)
                self.assertTrue((releases / ("d" * 40)).exists())
                incomplete.rmdir()
                record = cleanup.cleanup(user, True)

        self.assertEqual(record["failures"], [])
        self.assertFalse((releases / ("d" * 40)).exists())
        self.assertTrue(all((releases / (revision * 40)).exists() for revision in "abcef"))
        self.assertEqual({item["reason"] for item in record["kept"]
                          if item["path"].startswith(f"{releases.name}/")},
                         {"installed reader launcher pins", "newest rollback reader launcher pins",
                          "installed and newest rollback reader launcher pins",
                          "open in a running process", "reader release grace period"})

    def test_each_run_publishes_queryable_telemetry(self):
        telemetry = self.home / "host-storage.jsonl"
        scratch = {"removed": [cleanup.entry("grogu-build-x", "settled", 10)], "kept": [], "failures": []}
        user = SimpleNamespace(pw_dir=str(self.home))
        (self.home / "state").mkdir()
        media = {"removed": [cleanup.entry("ai.grogu.matched-x", "old", 5)], "kept": [],
                 "failures": [], "unmanaged": [], "releases": {"live": "a" * 40}}
        with (patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ROOT_STATE", self.home / "state"),
              patch.object(cleanup, "TELEMETRY", telemetry),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification account")),
              patch.object(cleanup, "as_user", return_value=json.dumps(scratch).encode()),
              patch.object(cleanup, "retire_media", return_value=media),
              patch.object(cleanup.shutil, "disk_usage",
                           side_effect=[SimpleNamespace(free=free) for free in (100, 104, 104, 104)])):
            record = cleanup.cleanup(user, True)
            index = self.home / "spotlight"
            index.mkdir()
            with (patch.object(cleanup, "SPOTLIGHT_INDEX", index),
                  patch.object(cleanup.subprocess, "run",
                               return_value=SimpleNamespace(stdout=f"768\t{index}\n")) as du,
                  redirect_stdout(io.StringIO()) as output):
                cleanup.publish(record)
            (self.home / "release.lock").mkdir()
            deferred = cleanup.cleanup(user, True)
        line = json.loads(telemetry.read_text())
        # Removed sizes count shared clone blocks; only the free-space gain is freed.
        self.assertEqual(line["logicalBytes"], 15)
        self.assertEqual(line["freedBytes"], 4)
        self.assertEqual(line["spotlightIndexEstimateBytes"], 786432)
        self.assertIn("104 bytes free; Spotlight index estimate: 786432 bytes", output.getvalue())
        self.assertEqual(du.call_args.args[0], ["/usr/bin/du", "-skx", str(index)])
        self.assertEqual(line["releases"], {"live": "a" * 40})
        self.assertEqual([item["path"] for item in line["removed"]],
                         [f"~/{cleanup.MANAGED}/grogu-build-x", "ai.grogu.matched-x"])
        for key in ("freeBefore", "freeAfter", "buildFloor", "kept", "failures"):
            self.assertIn(key, line)
        self.assertEqual(deferred["deferred"], "protected release lock is held")
        self.assertEqual(deferred["removed"], [])

    def test_scheduled_sweep_locks_only_for_removal_and_checks_release_pins_again(self):
        state = self.home / "state"
        state.mkdir()
        lock = self.home / "release.lock"
        media = self.home / f"ai.grogu.matched-release-{'b' * 8}"
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        scratch = {"removed": [], "kept": [], "failures": []}
        keep_on_apply = True

        def candidate_registration(_now):
            return None, (["b" * 40] if keep_on_apply and lock.exists() else []), None

        with (patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", lock),
              patch.object(cleanup, "release_lock", wraps=cleanup.release_lock) as release_lock,
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "operator_account", return_value=user),
              patch.object(cleanup, "as_user", return_value=json.dumps(scratch)) as as_user,
              patch.object(cleanup, "release_commits", side_effect=lambda: {"live": ["a" * 40]}),
              patch.object(cleanup, "candidate_registration", side_effect=candidate_registration),
              patch.object(cleanup, "media_held", return_value=False),
              patch.object(cleanup, "record_host_alerts"),
              patch.object(cleanup, "worker_alerts", return_value=True),
              patch.object(cleanup, "collect_worker_faults"),
              patch.object(cleanup, "maintain_protected_store"),
              patch.object(cleanup, "publish") as publish):
            cleanup.driver("operator", "apply")
            self.assertEqual([call.args for call in release_lock.call_args_list], [(False,)])
            self.assertTrue(publish.call_args.args[0]["apply"])
            self.assertEqual(publish.call_args.args[0]["removed"], [])

            self.old_media(media)
            release_lock.reset_mock()
            cleanup.driver("operator", "apply")
            self.assertEqual([call.args for call in release_lock.call_args_list],
                             [(False,), (True,)])
            self.assertEqual(publish.call_args.args[0]["removed"], [])
            self.assertTrue(media.exists())

            keep_on_apply = False
            cleanup.driver("operator", "apply")
            self.assertEqual([item["path"] for item in publish.call_args.args[0]["removed"]],
                             [media.name])
            self.assertFalse(media.exists())
            self.assertFalse(lock.exists())

            as_user.reset_mock()
            release_lock.reset_mock()
            with (cleanup.lease(self.worker_lock, os.O_RDONLY),
                  patch.object(cleanup.shutil, "disk_usage", return_value=SimpleNamespace(free=0))):
                cleanup.driver("operator", "apply")
            self.assertEqual(publish.call_args.args[0]["deferred"],
                             "worker installer or recovery holds custody")
            self.assertEqual([call.args for call in release_lock.call_args_list], [(False,)])
            self.assertFalse(any("prune" in call.args[1] for call in as_user.call_args_list))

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

    def test_scheduled_cleanup_reclaims_abandoned_qualification_stages_without_touching_running_ones(self):
        state = self.home / "state"
        state.mkdir()
        qualification = self.home / "qualification"
        scratch = qualification / cleanup.MANAGED
        scratch.mkdir(mode=0o700, parents=True)
        finished = scratch / "grogu-proof-aaaaaaaa"
        active = scratch / "grogu-proof-bbbbbbbb"
        for path in (finished, active):
            path.mkdir()
            (path / cleanup.LEASE).touch()
        unrelated = qualification / "unmanaged"
        unrelated.mkdir()
        operator = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        account = SimpleNamespace(pw_dir=str(qualification), pw_uid=os.getuid())

        def sweep_as_account(user, _command, *, timeout):
            return json.dumps(cleanup.sweep(Path(user.pw_dir), user.pw_uid, True))

        with (patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "operator_account", return_value=account),
              patch.object(cleanup, "as_user", side_effect=sweep_as_account),
              patch.object(cleanup, "retire_media", return_value={"releases": {}}),
              cleanup.lease(active / cleanup.LEASE, os.O_RDONLY)):
            result = cleanup.cleanup(operator, True)
        label = f"~groguQualification/{cleanup.MANAGED}/"
        self.assertEqual(result["failures"], [])
        self.assertEqual([item["path"] for item in result["removed"]], [label + finished.name])
        self.assertIn(cleanup.entry(label + active.name, "lease held by a running producer"),
                      result["kept"])
        self.assertFalse(finished.exists())
        self.assertTrue(active.exists())
        self.assertTrue(unrelated.exists())

    def test_cleanup_previews_and_retires_only_closed_known_legacy_scratch(self):
        legacy = self.home / cleanup.LEGACY_SDK_SCRATCH
        legacy.mkdir(mode=0o700)
        (legacy / "old.img").write_bytes(b"legacy")
        unrelated = self.home / "unrelated"
        unrelated.mkdir()
        other_proofs = [
            self.home / "worker-pair-5a6d7896-proof",
            self.home / "grogu-member-proof",
            self.home / "grogu-wm-ffffffff",
            self.home / "p0-qualification",
            self.home / "haiku-tier-fixture",
            self.home / "grogu-launch" / "scheduler-fixture",
        ]
        for path in other_proofs:
            path.mkdir(mode=0o700, parents=True)
        warm_proof = self.home / "grogu-wm-096e4cf1"
        warm_proof.mkdir(mode=0o700)
        for path in (warm_proof, other_proofs[2]):
            (path / "qualification.tar").touch()
            (path / "wm-proof.py").touch()
            os.utime(path, (1, 1))
        (legacy / "link").symlink_to(unrelated)
        root_state = self.home / "state"
        root_state.mkdir()
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        scratch = {"removed": [], "kept": [], "failures": []}
        with (patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ROOT_STATE", root_state),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification account")),
              patch.object(cleanup, "as_user", return_value=json.dumps(scratch).encode()),
              patch.object(cleanup, "retire_media",
                           side_effect=lambda *_: {**scratch, "releases": {}, "unmanaged": []}),
              patch.object(cleanup, "media_held", side_effect=[True, True] + [False] * 6)):
            self.assertEqual(cleanup.cleanup(user, True)["removed"], [])
            preview = cleanup.cleanup(user, False)
            self.assertTrue(legacy.exists())
            self.assertTrue(warm_proof.exists())
            result = cleanup.cleanup(user, True)
        self.assertEqual(result["removed"], preview["removed"])
        self.assertEqual([item["path"] for item in result["removed"]],
                         [f"~/{legacy.name}", f"~/{warm_proof.name}"])
        self.assertEqual(result["failures"], [])
        self.assertFalse(legacy.exists())
        self.assertFalse(warm_proof.exists())
        self.assertTrue(unrelated.exists())
        self.assertTrue(all(path.exists() for path in other_proofs))

    def test_scheduled_tmp_retirement_requires_keeps_and_checks_the_entire_tree(self):
        tmp = self.home / "tmp"
        tmp.mkdir()
        names = ("grogu-paired-finished", "grogu-release-a.open", "grogu-proof-leased",
                 "grogu-release-b.kept", "grogu-release-b.changed", "grogu-proof-untrusted",
                 "grogu-proof-qualification")
        paths = [tmp / name for name in names]
        for path in paths:
            path.mkdir(mode=0o700)
        finished, opened, leased, kept, changed, untrusted, qualification = paths
        finished.chmod(0o711)
        untrusted.chmod(0o722)
        (kept / "failure.log").write_text("failure receipt")
        (leased / cleanup.LEASE).touch()
        deep = changed / "output" / "logs"
        deep.mkdir(parents=True)
        recent = deep / "latest.log"
        recent.touch()
        now = int(time.time()) + 2 * 86400
        os.utime(recent, (now - 60, now - 60))
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        state = self.home / "state"
        state.mkdir()
        scratch = {"removed": [], "kept": [], "failures": []}
        lstat = Path.lstat

        def with_fixture_owner(path):
            info = lstat(path)
            if path not in (finished, qualification):
                return info
            return SimpleNamespace(st_uid=0 if path == finished else 551, st_ino=info.st_ino,
                                   st_dev=info.st_dev, st_mode=info.st_mode, st_ctime=info.st_ctime,
                                   st_ctime_ns=info.st_ctime_ns, st_mtime=info.st_mtime)

        with (patch.object(cleanup, "TMP_ROOT", tmp),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "operator_account", return_value=user),
              patch.object(cleanup, "as_user", return_value=json.dumps(scratch).encode()),
              patch.object(cleanup, "retire_media",
                           side_effect=lambda *_: {**scratch, "releases": {
                               "live": ["a" * 40], "registered candidate": ["b" * 40]}}),
              patch.object(cleanup.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=551)),
              patch.object(cleanup.time, "time", return_value=now),
              patch.object(Path, "lstat", with_fixture_owner),
              patch.object(cleanup, "media_held", side_effect=lambda path: path == opened),
              cleanup.lease(leased / cleanup.LEASE, os.O_RDONLY)):
            uninitialized = cleanup.cleanup(user, True)
            self.assertFalse(uninitialized["removed"])
            self.assertIn(cleanup.entry(str(tmp), "temporary scratch keep file is missing"),
                          uninitialized["kept"])
            cleanup.update_tmp_scratch("operator", "keep", [kept.name])
            preview = cleanup.cleanup(user, False)
            self.assertTrue(finished.exists())
            applied = cleanup.cleanup(user, True)
            self.assertEqual(applied["removed"], preview["removed"])
            self.assertEqual([item["path"] for item in applied["removed"]],
                             sorted(map(str, (finished, qualification))))
            self.assertEqual(applied["failures"], [])
            (state / cleanup.TMP_KEEPS).write_text('["../not-a-basename"]')
            malformed = cleanup.cleanup(user, True)
            self.assertFalse(malformed["removed"])
            self.assertIn(cleanup.entry(str(tmp), "Invalid temporary scratch keep list."),
                          malformed["failures"])
        self.assertFalse(finished.exists())
        self.assertTrue(all(path.exists() for path in (opened, leased, kept, changed, untrusted)))
        self.assertEqual((kept / "failure.log").read_text(), "failure receipt")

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

    def test_cleanup_retires_settled_worker_disks_and_keeps_recovery_evidence(self):
        state = self.home / "state"
        state.mkdir()
        retiring = state / "retiring"
        retiring.mkdir()
        live = self.worker / "state" / "disk.img"
        live.parent.mkdir()
        live.write_bytes(b"live")

        def quarantine(name, size=cleanup.LEGACY_WORKER_DISK_BYTES):
            folder = self.worker / name
            folder.mkdir(mode=0o700)
            image = folder / "disk.img"
            image.write_bytes(b"disk")
            os.truncate(image, size)
            image.chmod(0o400)
            return image

        canonical = quarantine(".quarantined-disk")
        eligible = quarantine(".quarantined-disk-20261209")
        leased = quarantine(".quarantined-disk-20261210")
        owned = quarantine(".quarantined-disk-20261211")
        wrong_inode = quarantine(".quarantined-disk-20261218T013616Z-1")
        held = quarantine(".quarantined-disk-20261212")
        archived = quarantine(".quarantined-disk-20261213", cleanup.WORKER_DISK_BYTES)
        info = archived.stat()
        archived_dir = archived.parent.with_name(f".quarantined-disk-20261218T013616Z-{info.st_ino}")
        archived.parent.rename(archived_dir)
        archived = archived_dir / "disk.img"
        cutoff = min(disk.stat().st_ctime_ns for disk in (eligible, leased, owned, held, archived))
        recently = {"removed": [], "kept": [], "failures": []}
        receipt = "v1:cd5dc521-4d4b-4b61-9169-87153c461fbc:1797552787:init-exit"
        result = {"removed": [], "kept": [], "failures": []}
        grace = 7 * 24 * 3600 * 10**9
        real_rmtree = cleanup.shutil.rmtree

        def interrupt_once(path, *args, **kwargs):
            if not eligible.parent.exists() and archived.parent.exists():
                raise OSError("interrupted")
            return real_rmtree(path, *args, **kwargs)

        def xattr(command, *, timeout):
            path = Path(command[-1])
            if command[1] == "-px":
                return receipt.encode().hex().encode()
            suffix = "vm-owner" if path == owned else "last-panic"
            return (cleanup.WORKER_ATTR_PREFIX + suffix + "\n").encode()

        with (patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "media_held", side_effect=lambda path: path == held.parent),
              patch.object(cleanup.subprocess, "check_output", side_effect=xattr),
              cleanup.lease(leased, os.O_RDONLY)):
            with patch.object(cleanup.time, "time_ns", return_value=cutoff + grace - 1):
                cleanup.retire_quarantined_disks(True, retiring, recently)
            self.assertFalse(recently["removed"])
            self.assertTrue(eligible.exists())
            self.assertTrue(archived.exists())
            old_enough = max(disk.stat().st_ctime_ns for disk in (eligible, leased, owned, held, archived))
            with (patch.object(cleanup.time, "time_ns", return_value=old_enough + grace),
                  patch.object(cleanup.shutil, "rmtree", side_effect=interrupt_once)):
                cleanup.retire_quarantined_disks(True, retiring, result)
            self.assertFalse(eligible.parent.exists())
            held_disk, = retiring.glob("*/tree/disk.img")
            with held_disk.open("rb") as stream:
                self.assertEqual(stream.read(4), b"disk")
            with cleanup.lease(held_disk, os.O_RDONLY, shared=True):
                blocked = cleanup.retire_state(True, retiring)
                self.assertFalse(blocked["removed"])
                self.assertTrue(held_disk.exists())
            resumed = cleanup.retire_state(True, retiring)

        self.assertTrue(any(x["path"] == str(eligible.parent) and x["reason"] == "interrupted"
                            for x in result["failures"]))
        self.assertEqual(len(resumed["removed"]), 1)
        self.assertFalse(resumed["failures"])
        self.assertFalse(held_disk.exists())
        removed, = result["removed"]
        self.assertEqual((removed["path"], removed["inode"], removed["logicalSize"]),
                         (str(archived.parent), info.st_ino, cleanup.WORKER_DISK_BYTES))
        saved = state / f"worker-disk-{info.st_ino}-{info.st_ctime_ns}.json"
        self.assertEqual(json.loads(saved.read_text())["last-panic"], receipt)
        self.assertFalse(archived.parent.exists())
        self.assertTrue(all(path.exists() for path in (live, canonical, leased, owned, wrong_inode, held)))

    def test_cleanup_retires_only_settled_paired_previous_input(self):
        state = self.home / "state"
        state.mkdir()
        disk = self.worker / "state" / "disk.img"
        disk.parent.mkdir()
        disk.write_bytes(b"member data")
        output = io.StringIO()
        with redirect_stdout(output):
            cleanup.main(["paired-disk-witness"])
        witness = output.getvalue()
        info = disk.stat()
        legacy_witness = f"{info.st_dev}:{info.st_ino}:{info.st_size}\n"
        roles = []
        for role, commit in (("live", "a" * 40), ("predecessor", "b" * 40)):
            directory = self.home / role
            directory.mkdir()
            (directory / "grogu-release.json").write_text(json.dumps({
                "sourceCommit": commit, "guestSourceCommit": "d" * 40,
            }))
            roles.append((role, directory))
        paths = []
        for letter in "abd":
            transaction = self.home / f"grogu-cold-{letter * 40}"
            transaction.mkdir(mode=0o700)
            (transaction / "disk").write_text(legacy_witness if letter == "b" else witness)
            (transaction / "disk").chmod(0o600)
            previous = transaction / "previous-input"
            previous.mkdir(mode=0o700)
            for name in ("control.iso", "seed.iso", "worker"):
                media = previous / name
                media.write_bytes(b"old media")
                media.chmod(0o600)
            paths.append(previous)

        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        lock = self.home / "release.lock"
        with (patch.object(cleanup, "RELEASE_LOCK", lock),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_ROLES", roles),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification")),
              patch.object(cleanup, "as_user", return_value='{"removed":[],"kept":[],"failures":[]}'),
              patch.object(cleanup, "candidate_registration", return_value=(None, [], None)),
              patch.object(cleanup, "media_held", side_effect=lambda path: path == paths[1].parent)):
            lock.mkdir()
            self.assertIn("deferred", cleanup.cleanup(user, True))
            self.assertTrue(all(path.is_dir() for path in paths))
            lock.rmdir()
            preview = cleanup.cleanup(user, False)
            self.assertTrue(paths[0].is_dir())
            result = cleanup.cleanup(user, True)
            with patch.object(cleanup, "media_held", return_value=False):
                legacy = cleanup.cleanup(user, False)
                (paths[1].parent / "disk").write_text(f"{info.st_dev + 1}:{info.st_ino}:{info.st_size}\n")
                wrong_volume = cleanup.cleanup(user, False)
            (paths[1].parent / "disk").write_text(f"{disk.stat().st_ino} 1\n")
            with patch.object(cleanup, "media_held", return_value=False):
                stale = cleanup.cleanup(user, True)

        self.assertEqual(preview["removed"], result["removed"])
        self.assertEqual([item["path"] for item in result["removed"]],
                         [str(paths[0].relative_to(self.home))])
        self.assertEqual(result["failures"], [])
        self.assertEqual([item["path"] for item in legacy["removed"]],
                         [str(paths[1].relative_to(self.home))])
        self.assertEqual(wrong_volume["removed"], [])
        self.assertEqual(wrong_volume["failures"], [
            cleanup.entry(str(paths[1].relative_to(self.home)), "Invalid paired transaction disk witness."),
        ])
        self.assertEqual(stale["removed"], [])
        self.assertEqual(stale["failures"], [])
        self.assertIn(cleanup.entry(str(paths[1].relative_to(self.home)),
                                    "paired transaction disk differs from live"), stale["kept"])
        self.assertFalse(paths[0].exists())
        self.assertTrue((paths[0].parent / "disk").exists())
        self.assertTrue(all(path.is_dir() for path in paths[1:]))
        self.assertEqual(disk.read_bytes(), b"member data")
        self.assertEqual(self.recovery_root.read_bytes(), b"synthetic pinned vendor root")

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
              patch.object(cleanup, "candidate_registration", return_value=(None, [], None)),
              patch.object(cleanup, "media_held", return_value=False) as held):
            with cleanup.lease(self.worker_lock, os.O_RDONLY):
                busy = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertIn("deferred", busy)
            with patch.object(cleanup, "candidate_registration", return_value=("new", ["b" * 40], None)):
                registered = cleanup.cleanup(user, True, worker_aliases=pins)
            self.assertEqual(len(registered["failures"]), 1)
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
        with (patch.object(cleanup, "RELEASE_LOCK", self.home / "release.lock"),
              patch.object(cleanup, "ROOT_STATE", state),
              patch.object(cleanup, "RELEASE_ROLES", roles),
              patch.object(cleanup, "operator_account", side_effect=KeyError("no qualification")),
              patch.object(cleanup, "as_user", return_value='{"removed":[],"kept":[],"failures":[]}'),
              patch.object(cleanup, "candidate_registration", return_value=(None, ["9" * 40], None)),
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

    def test_legacy_sdk_scratch_that_opens_during_cleanup_stays_in_quarantine(self):
        legacy = self.home / cleanup.LEGACY_SDK_SCRATCH
        legacy.mkdir(mode=0o700)
        (legacy / "old.img").touch()
        root_state = self.home / "state"
        retiring = root_state / "retiring"
        retiring.mkdir(parents=True)
        user = SimpleNamespace(pw_dir=str(self.home), pw_uid=os.getuid())
        record = {"removed": [], "kept": [], "failures": []}
        with (patch.object(cleanup, "ROOT_STATE", root_state),
              patch.object(cleanup, "media_held", side_effect=[False, True, True, False])):
            cleanup.retire_legacy_scratch(user, True, retiring, record, cleanup.LEGACY_SDK_SCRATCH)
            moved = next(retiring.iterdir()) / "tree"
            self.assertFalse(legacy.exists())
            self.assertEqual(len(record["failures"]), 1)
            self.assertEqual(cleanup.retire_state(True, retiring)["removed"], [])
            self.assertTrue((moved / "old.img").exists())
            self.assertEqual(len(cleanup.retire_state(True, retiring)["removed"]), 1)
        self.assertEqual(list(retiring.iterdir()), [])

    def test_host_warning_requires_sustained_pressure_and_rearms_above_test_recovery(self):
        gib = cleanup.GIB
        user = SimpleNamespace(pw_dir=str(self.home))
        (self.home / "state.json").write_text('{"sent": [30]}')
        alerts_at_sweep = []

        def sweep(_user, _apply):
            alerts_at_sweep.append([call.args[1][-1] for call in dispatch.call_args_list])
            return {"at": int(time.time()), "freeBefore": 35 * gib, "freeAfter": 35 * gib,
                    "removed": [], "failures": [], "deferred": "fixture"}

        with (patch.object(cleanup, "ROOT_STATE", self.home),
              patch.object(cleanup, "ensure_root_state"),
              patch.object(cleanup, "operator_account", return_value=user),
              patch.object(cleanup, "cleanup", side_effect=sweep),
              patch.object(cleanup, "publish"),
              patch.object(cleanup, "worker_alerts", return_value=True),
              patch.object(cleanup.pwd, "getpwnam"),
              patch.object(cleanup, "as_user") as dispatch,
              patch.object(cleanup.time, "time") as clock,
              patch.object(cleanup.shutil, "disk_usage") as usage):
            def sample(minute, free):
                clock.return_value = 6000 + minute * 60
                usage.return_value = SimpleNamespace(free=free * gib)
                cleanup.driver("operator", "apply")

            for minute, free in ((0, 29), (5, 23), (10, 35), (15, 24), (20, 35)):
                sample(minute, free)
            for minute in (*range(25, 86, 5), 87):
                sample(minute, 25)
            sample(90, 35)
            dispatch.assert_not_called()
            sample(95, 19)
            self.assertEqual(alerts_at_sweep[-1], ["20"])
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
            with self.assertRaisesRegex(ValueError, "Invalid GroguBot cache tool"):
                list(cleanup.cached_tools(self.home))


if __name__ == "__main__":
    unittest.main()
