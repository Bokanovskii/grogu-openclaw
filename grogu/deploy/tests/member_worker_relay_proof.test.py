"""Trusted operator diagnostics with unavailable kernel boundaries, not VM acceptance."""

from pathlib import Path
from contextlib import contextmanager, ExitStack
import base64
import hashlib
import json
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import member_worker_relay_engine as engine_module
import member_worker_relay_network as network_module
import member_worker_relay_proof as proof
import member_worker_resources as resources


IDENTITY = "11111111-1111-4111-8111-111111111111"


def admitted_engine(seccomp=None):
    with patch.object(engine_module.Engine, "admit", return_value=None):
        engine = engine_module.Engine(None, None, None)
    engine.available = True
    engine.image = "synthetic-admitted-image"
    engine.seccomp = seccomp
    return engine


class OperatorDiagnosticsTest(unittest.TestCase):
    @contextmanager
    def browser_policy_fixture(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root = Path(directory).resolve()
            root.chmod(0o700)
            payload = b'{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[]}'
            policy = root / "browser-seccomp.json"
            policy.write_bytes(payload)
            policy.chmod(0o600)
            original_fstat, original_lstat = engine_module.os.fstat, engine_module.os.lstat
            original_stat = engine_module.os.stat
            original_write = engine_module.os.write

            def root_metadata(info):
                fields = {name: getattr(info, name) for name in dir(info) if name.startswith("st_")}
                fields["st_uid"] = 0
                return SimpleNamespace(**fields)

            def write_controller(fd, data):
                count = original_write(fd, data)
                if data == b"64\n":
                    info = original_fstat(fd)
                    for controller in root.glob("*/pids.max"):
                        held = original_lstat(controller)
                        if (info.st_dev, info.st_ino) == (held.st_dev, held.st_ino):
                            # A cgroup write replaces the value; a regular file keeps its old tail.
                            engine_module.os.ftruncate(fd, count)
                            break
                return count

            stack.enter_context(patch.object(engine_module, "GUEST_ROOT", root))
            stack.enter_context(patch("member_worker_resources.GUEST_ROOT", root))
            stack.enter_context(patch.object(resources, "CGROUP", root))
            stack.enter_context(patch.object(proof, "CGROUP", root))
            stack.enter_context(patch.object(engine_module, "BROWSER_SECCOMP_SHA256",
                                             hashlib.sha256(payload).hexdigest(), create=True))
            stack.enter_context(patch.object(engine_module.os, "fstat",
                                             side_effect=lambda fd: root_metadata(original_fstat(fd))))
            stack.enter_context(patch.object(engine_module.os, "lstat",
                                             side_effect=lambda *a, **k: root_metadata(original_lstat(*a, **k))))
            stack.enter_context(patch.object(engine_module.os, "stat",
                                             side_effect=lambda *a, **k: root_metadata(original_stat(*a, **k))))
            stack.enter_context(patch.object(engine_module.os, "write", side_effect=write_controller))
            yield root, policy

    def profile_workspace(self, root, identity=IDENTITY, key=IDENTITY):
        group = root / ("grogu-relay-" + identity)
        staging = group / "staging"
        staging.mkdir(parents=True)
        (group / "pids.max").write_text("64\n")
        return SimpleNamespace(
            identity=identity, member_key=key, name=group.name, group=group, staging_group=staging,
            task_custody=resources.task_budget_custody(group),
            mount=root / "relay/mounts" / identity, closing=False, settled=False, job=None,
            used_jobs=set(), file_busy=False, last_used=proof.time.monotonic(),
            worker=SimpleNamespace(call=lambda _: {"complete": True}),
        )

    def profile_job(self, root):
        workspace = self.profile_workspace(root)
        engine = admitted_engine(root / "ordinary-seccomp.json")
        job = engine_module.Job(engine, workspace,
                                {"jobId": IDENTITY, "language": "node", "path": "script.js"})
        workspace.job = job
        job.network.endpoint = SimpleNamespace(path=root / "relay/channels" / job.identity / "network.sock",
                                                close=lambda: None,
                                                settle=lambda: None)
        return job

    def test_fixed_mcp_selects_browser_policy_without_changing_ordinary_jobs(self):
        fixture = MagicMock()
        fixture.__enter__.return_value = fixture
        fixture.open_channel.return_value.prepare.return_value = []
        finished = threading.Event()
        created = []
        workspaces = []
        wrapper = b"x" * proof.MCP_WRAPPER_BYTES

        with self.browser_policy_fixture() as (root, policy):
            engine = admitted_engine(root / "ordinary-seccomp.json")

            def workspace(identity, key):
                owned = self.profile_workspace(root, identity, key)
                workspaces.append(owned)
                return owned

            def endpoint(network):
                network.endpoint = SimpleNamespace(
                    path=root / "relay/channels" / network.job.identity / "network.sock", close=lambda: None,
                                                   settle=lambda: finished.set())

            def unavailable_engine(args, **_):
                if "create" in args:
                    created.append(args)
                    owned = next(item for item in workspaces if
                                 "--cgroup-parent=/grogu-jobs/" + item.name in args)
                    self.assertEqual((owned.group / "pids.max").read_text().strip(),
                                     "1024" if len(created) == 1 else "64")
                    raise proof.Refused("not-ready")
                return b""

            with patch.object(proof.os, "geteuid", return_value=0), \
                    patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                    patch.object(proof, "MCP_WRAPPER_SHA256", hashlib.sha256(wrapper).hexdigest()), \
                    patch.object(network_module, "create_fixed_network_fixture", return_value=fixture, create=True), \
                    patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                    patch("member_worker_relay.Workspace", side_effect=workspace), \
                    patch.object(engine_module.JobNetwork, "start", endpoint), \
                    patch.object(engine_module, "command", side_effect=unavailable_engine), \
                    patch.object(engine_module.subprocess, "Popen", side_effect=AssertionError("No kernel launch.")), \
                    patch.object(proof.time, "sleep", side_effect=lambda _: finished.wait(timeout=1)), \
                    patch.object(proof.Relay, "shutdown", return_value=True):
                with self.assertRaisesRegex(AssertionError, "Job did not exit successfully"):
                    proof.run_mcp(engine, wrapper)
                for owned in workspaces:
                    owned.job.thread.join(timeout=1)
                    self.assertFalse(owned.job.thread.is_alive())
                self.assertEqual(len(created), 1)
                self.assertIn("--security-opt=seccomp=" + str(policy), created[0])
                self.assertIn("--pids-limit=1024", created[0])
                self.assertEqual((workspaces[0].group / "pids.max").read_text().strip(), "64")
                self.assertEqual(engine.seccomp, root / "ordinary-seccomp.json")

                relay = proof.Relay(engine)
                ordinary = workspace("22222222-2222-4222-8222-222222222222", IDENTITY)
                relay.workspaces[ordinary.identity] = ordinary
                client = proof.Client(proof.Service(relay), {})
                finished.clear()
                try:
                    identity = client.execute(ordinary.identity, "node", "unused synthetic script")
                    ordinary.job.thread.join(timeout=1)
                    self.assertFalse(ordinary.job.thread.is_alive())
                    client.stop_all()
                finally:
                    ordinary.job.cancel.set()
                    ordinary.job.network.close()
                    ordinary.job.thread.join(timeout=1)
                    client.stop_all()
                self.assertEqual(identity, ordinary.job.identity)
                self.assertEqual(len(created), 2)
                self.assertIn("--security-opt=seccomp=" + str(engine.seccomp), created[1])
                self.assertIn("--pids-limit=64", created[1])
                for args in created:
                    for flag in ("--network=none", "--user=10001:10001", "--cap-drop=ALL",
                                 "--security-opt=no-new-privileges", "--cpus=1", "--shm-size=64m"):
                        self.assertIn(flag, args)
                    self.assertFalse(any(arg.startswith("--memory") for arg in args))

    def test_browser_parent_task_budget_refuses_custody_and_settles_before_reuse(self):
        for fault in ("cancelled", "closing", "write", "short-write", "restore", "cleanup", "replaced-job",
                      "controller-replaced", "controller-replaced-during-read", "controller-mode",
                      "controller-missing", "controller-symlink", "controller-malformed"):
            with self.subTest(fault=fault), self.browser_policy_fixture() as (root, _):
                job = self.profile_job(root)
                job._bind_browser_profile(job.workspace, IDENTITY)
                controller = job.workspace.group / "pids.max"
                foreign = root / "foreign-max"
                foreign.write_text("37\n")
                if fault == "controller-replaced":
                    replacement = controller.with_suffix(".replacement")
                    replacement.write_text("64\n")
                    replacement.replace(controller)
                elif fault == "controller-mode":
                    controller.chmod(0o666)
                elif fault == "controller-malformed":
                    controller.write_text("65\n")
                elif fault in ("controller-missing", "controller-symlink"):
                    controller.unlink()
                    if fault == "controller-symlink":
                        controller.symlink_to(foreign)
                job.network.exchange(IDENTITY, [], 1, proof.Refused)
                original_write = engine_module.os.write
                original_read = engine_module.os.read
                created = []
                replaced_during_read = False

                def read(fd, size):
                    nonlocal replaced_during_read
                    data = original_read(fd, size)
                    if (fault == "controller-replaced-during-read" and not replaced_during_read
                            and data.strip() == b"64"):
                        controller.rename(controller.with_suffix(".retired"))
                        controller.write_text("64\n")
                        replaced_during_read = True
                    return data

                def write(fd, data):
                    if fault == "write" and data == b"1024\n" or fault == "restore" and data == b"64\n":
                        raise OSError("Synthetic task controller write refused.")
                    if fault == "short-write" and data == b"1024\n":
                        return original_write(fd, data[:-1])
                    count = original_write(fd, data)
                    if data == b"1024\n":
                        if fault == "cancelled":
                            job.cancel.set()
                        elif fault == "closing":
                            job.workspace.closing = True
                    return count

                def command(args, **_):
                    if "create" in args:
                        created.append(args)
                        self.assertEqual(controller.read_text().strip(), "1024")
                        raise proof.Refused("not-ready")
                    if "rm" in args:
                        self.assertFalse(job.settled)
                        self.assertEqual(controller.read_text().strip(), "1024")
                        if fault == "cleanup":
                            raise proof.Refused("not-ready")
                        if fault == "replaced-job":
                            job.workspace.job = SimpleNamespace(status=lambda: {"settled": False})
                    return b""

                with patch.object(engine_module.JobNetwork, "start"), \
                        patch.object(engine_module.os, "write", side_effect=write), \
                        patch.object(engine_module.os, "read", side_effect=read), \
                        patch.object(engine_module, "command", side_effect=command), \
                        patch.object(engine_module.subprocess, "Popen",
                                     side_effect=AssertionError("No Docker/kernel execution.")), \
                        patch.object(engine_module.logging.getLogger(engine_module.__name__), "error"):
                    job.run()
                self.assertEqual(foreign.read_text(), "37\n")
                settled = fault in ("cancelled", "closing", "write", "short-write")
                admission_fenced = fault in ("write", "short-write") or fault.startswith("controller-")
                self.assertEqual(job.status()["settled"], settled)
                self.assertEqual(job.engine.available, not admission_fenced)
                if settled:
                    self.assertEqual(controller.read_text().strip(), "64")
                if fault in ("cancelled", "closing", "write", "short-write") or fault.startswith("controller-"):
                    self.assertEqual(created, [])
                if fault == "controller-replaced-during-read":
                    self.assertEqual(controller.with_suffix(".retired").read_text().strip(), "64")
                if admission_fenced or not settled:
                    relay = proof.Relay(job.engine)
                    relay.workspaces[IDENTITY] = job.workspace
                    reply = relay.dispatch({
                        "version": proof.VERSION, "requestId": IDENTITY, "op": "workspace.execute",
                        "workspaceId": IDENTITY, "jobId": "22222222-2222-4222-8222-222222222222",
                        "language": "node", "path": "ordinary.js",
                    })
                    self.assertEqual(reply["error"], "not-ready" if admission_fenced else "conflict")

    def test_browser_binding_refuses_stale_identity_lifecycle_and_reuse(self):
        mutations = {
            "wrong-workspace": lambda job: SimpleNamespace(),
            "wrong-job": lambda job: "22222222-2222-4222-8222-222222222222",
            "replaced-job": lambda job: setattr(job.workspace, "job", object()),
            "closing": lambda job: setattr(job.workspace, "closing", True),
            "workspace-settled": lambda job: setattr(job.workspace, "settled", True),
            "cancelled": lambda job: job.cancel.set(),
            "job-settled": lambda job: setattr(job, "settled", True),
            "exited": lambda job: setattr(job, "state", "exited"),
            "expired": lambda job: setattr(job, "started", job.started - proof.EXECUTION_SECONDS),
            "engine-unavailable": lambda job: setattr(job.engine, "available", False),
            "network-bound": lambda job: job.network.exchange(IDENTITY, [], 1, proof.Refused),
            "launched": lambda job: job._container_args(),
            "reuse": lambda job: job._bind_browser_profile(job.workspace, IDENTITY),
        }
        for name, mutate in mutations.items():
            with self.subTest(name=name), self.browser_policy_fixture() as (root, _):
                job = self.profile_job(root)
                result = mutate(job)
                workspace = result if name == "wrong-workspace" else job.workspace
                identity = result if name == "wrong-job" else IDENTITY
                with self.assertRaises(proof.Refused):
                    job._bind_browser_profile(workspace, identity)

    def test_browser_custody_changes_refuse_launch_without_ordinary_fallback(self):
        def replace(policy):
            replacement = policy.with_suffix(".replacement")
            replacement.write_bytes(policy.read_bytes())
            replacement.chmod(0o600)
            replacement.replace(policy)

        def symlink(policy):
            replacement = policy.with_suffix(".replacement")
            replacement.write_bytes(policy.read_bytes())
            replacement.chmod(0o600)
            policy.unlink()
            policy.symlink_to(replacement)

        mutations = {
            "bytes": lambda policy: policy.write_bytes(b"changed"),
            "mode": lambda policy: policy.chmod(0o644),
            "parent-mode": lambda policy: policy.parent.chmod(0o755),
            "hardlink": lambda policy: engine_module.os.link(policy, policy.with_suffix(".link")),
            "replacement-inode": replace,
            "symlink": symlink,
        }
        for name, mutate in mutations.items():
            with self.subTest(name=name), self.browser_policy_fixture() as (root, policy):
                job = self.profile_job(root)
                job._bind_browser_profile(job.workspace, IDENTITY)
                mutate(policy)
                job.network.exchange(IDENTITY, [], 1, proof.Refused)
                with patch.object(engine_module.JobNetwork, "start"), \
                        patch.object(engine_module, "command") as command, \
                        patch.object(engine_module.subprocess, "Popen") as process:
                    job.run()
                command.assert_not_called()
                process.assert_not_called()
                self.assertEqual(job.status()["state"], "failed")
                self.assertTrue(job.status()["settled"])
                with self.assertRaises(proof.Refused):
                    job._bind_browser_profile(job.workspace, IDENTITY)
        with self.browser_policy_fixture() as (root, policy):
            job = self.profile_job(root)
            policy.write_bytes(b"unadmitted")
            with self.assertRaises(proof.Refused):
                job._bind_browser_profile(job.workspace, IDENTITY)
            with self.assertRaises(proof.Refused):
                job._container_args()
            with self.assertRaises(proof.Refused):
                job._bind_browser_profile(job.workspace, IDENTITY)
        with self.browser_policy_fixture() as (root, _):
            job = self.profile_job(root)
            job._bind_browser_profile(job.workspace, IDENTITY)
            job.identity = job.request["jobId"] = "22222222-2222-4222-8222-222222222222"
            with self.assertRaises(proof.Refused):
                job._container_args()
        with self.browser_policy_fixture() as (root, _):
            job = self.profile_job(root)
            original = engine_module.browser_profile_custody

            def cancelled_read():
                held = original()
                job.cancel.set()
                return held

            with patch.object(engine_module, "browser_profile_custody", side_effect=cancelled_read):
                with self.assertRaises(proof.Refused):
                    job._bind_browser_profile(job.workspace, IDENTITY)
            with patch.object(engine_module, "command") as command, \
                    patch.object(engine_module.subprocess, "Popen") as process:
                job.run()
            command.assert_not_called()
            process.assert_not_called()
            self.assertEqual(job.status()["state"], "cancelled")

    def test_browser_binding_races_are_one_shot_and_ordered_before_network_launch(self):
        with self.browser_policy_fixture() as (root, policy):
            job = self.profile_job(root)
            barrier = threading.Barrier(3)
            results = []

            def bind():
                barrier.wait(timeout=1)
                try:
                    job._bind_browser_profile(job.workspace, IDENTITY)
                    results.append("bound")
                except proof.Refused:
                    results.append("refused")

            threads = [threading.Thread(target=bind) for _ in range(2)]
            for thread in threads:
                thread.start()
            barrier.wait(timeout=1)
            for thread in threads:
                thread.join(timeout=1)
                self.assertFalse(thread.is_alive())
            self.assertCountEqual(results, ["bound", "refused"])
            self.assertIn("--security-opt=seccomp=" + str(policy), job._container_args())

        with self.browser_policy_fixture() as (root, policy):
            job = self.profile_job(root)
            reading, release, exchanging = threading.Event(), threading.Event(), threading.Event()
            original = engine_module.browser_profile_custody
            calls, errors = [], []

            def held_read():
                reading.set()
                if not release.wait(timeout=1):
                    raise AssertionError("Policy admission was never released.")
                return original()

            def bind():
                try:
                    job._bind_browser_profile(job.workspace, IDENTITY)
                    calls.append("profile-bound")
                except BaseException as error:
                    errors.append(error)

            def exchange_and_launch():
                try:
                    exchanging.set()
                    job.network.exchange(IDENTITY, [], 1, proof.Refused)
                    calls.append(job._container_args())
                except BaseException as error:
                    errors.append(error)

            with patch.object(engine_module, "browser_profile_custody", side_effect=held_read):
                first, second = threading.Thread(target=bind), threading.Thread(target=exchange_and_launch)
                first.start()
                try:
                    self.assertTrue(reading.wait(timeout=1))
                    second.start()
                    self.assertTrue(exchanging.wait(timeout=1))
                    self.assertEqual(calls, [])
                    release.set()
                finally:
                    release.set()
                    first.join(timeout=1)
                    if second.ident is not None:
                        second.join(timeout=1)
                self.assertFalse(first.is_alive())
                self.assertFalse(second.is_alive())
            self.assertEqual(errors, [])
            self.assertIn("profile-bound", calls)
            args = next(call for call in calls if isinstance(call, list))
            self.assertIn("--security-opt=seccomp=" + str(policy), args)
            with self.assertRaises(proof.Refused):
                job._bind_browser_profile(job.workspace, IDENTITY)

    def test_wait_refuses_pump_failure_during_final_settled_status(self):
        client = proof.Client(None, {})
        status_requested = threading.Event()
        bound = False

        def call(op, **fields):
            nonlocal bound
            if op == "workspace.execute":
                return {"accepted": True}
            if not bound:
                bound = True
                return {"messages": []}
            if not status_requested.wait(timeout=1):
                raise AssertionError("Status never released the pump.")
            raise proof.Refused("not-ready")

        def status(workspace, job):
            status_requested.set()
            thread = client.pumps[job][1]
            thread.join(timeout=1)
            self.assertFalse(thread.is_alive())
            return {"settled": True}

        with patch.object(client, "write"), patch.object(client, "call", side_effect=call), \
                patch.object(client, "status", side_effect=status):
            job = client.execute(IDENTITY, "python", "print('unused')")
            try:
                with self.assertRaisesRegex(AssertionError, "Admission fixture failed: not-ready"):
                    client.wait(IDENTITY, job)
            finally:
                status_requested.set()
                client.stop_all()

    def test_failed_run_leaves_partial_stage_and_real_rpc_refusal_in_owned_evidence(self):
        evidence = {}
        owner_report = {"relay": evidence}
        engine = admitted_engine()
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=proof.Refused("not-ready")):
            with self.assertRaisesRegex(AssertionError, "Idle parent blocked"):
                proof.run(engine, evidence)
        self.assertIs(owner_report["relay"], evidence)
        self.assertFalse(evidence["completed"])
        self.assertEqual(evidence["stage"], {"name": "proof-shutdown"})
        self.assertEqual(evidence["control"], {"operation": "workspace.open", "error": "not-ready"})
        self.assertEqual(evidence["refusal"]["type"], "AssertionError")
        self.assertEqual(evidence["refusal"]["stage"], "workspace-admission")
        self.assertNotIn("controlRefusal", evidence)
        failed_cleanup = {}
        engine = admitted_engine()
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=proof.Refused("not-ready")), \
                patch.object(proof.Relay, "shutdown", return_value=False):
            with self.assertRaisesRegex(AssertionError, "Proof retained unsettled custody"):
                proof.run(engine, failed_cleanup)
        self.assertFalse(failed_cleanup["completed"])
        self.assertEqual(failed_cleanup["refusal"]["stage"], "workspace-admission")
        self.assertEqual(failed_cleanup["cleanupRefusal"]["stage"], "proof-shutdown")

    def test_actual_command_deadline_preserves_private_code_and_bounded_operator_facts(self):
        process = MagicMock()
        process.poll.return_value = 0
        selector = MagicMock()
        selector.__enter__.return_value = selector
        selector.get_map.return_value = True
        clock = iter((100, 105, 105))
        with patch.object(engine_module.subprocess, "Popen", return_value=process), \
                patch.object(engine_module.selectors, "DefaultSelector", return_value=selector), \
                patch.object(engine_module.os, "killpg"), \
                patch.object(engine_module, "time", SimpleNamespace(monotonic=lambda: next(clock))):
            with self.assertRaises(proof.Refused) as refused:
                engine_module.command(["/trusted/bin/docker", "ps"])
        self.assertEqual(str(refused.exception), "not-ready")
        self.assertEqual(refused.exception.code, "not-ready")
        self.assertEqual(refused.exception.diagnostic,
                         {"program": "docker", "reason": "deadline",
                          "budgetSeconds": 4, "elapsedSeconds": 5})
        evidence = {}
        client = proof.Client(None, evidence)
        client.stage("replacement-admission")
        client.failure(refused.exception)
        self.assertEqual(evidence["refusal"]["command"], refused.exception.diagnostic)
        first = dict(evidence["refusal"])
        client.failure(AssertionError("cleanup must not replace the first failure"))
        self.assertEqual(evidence["refusal"], first)

    def test_only_synthetic_command_failure_logs_bounded_output(self):
        args = [sys.executable, "-c", "import sys; sys.stderr.write('x' * 512 + 'hidden'); sys.exit(7)"]
        logger = engine_module.__name__
        with patch.object(engine_module.logging.getLogger(logger), "warning") as ordinary, \
                self.assertRaises(proof.Refused) as refused:
            engine_module.command(args)
        self.assertEqual(refused.exception.code, "internal-error")
        ordinary.assert_not_called()
        with self.assertLogs(logger) as logged, self.assertRaises(proof.Refused) as refused:
            engine_module.command(args, synthetic_diagnostics=True)
        self.assertEqual(refused.exception.code, "internal-error")
        self.assertIn("exited with 7", logged.output[0])
        self.assertIn("x" * 512, logged.output[0])
        self.assertNotIn("hidden", logged.output[0])

    def test_fixed_cold_create_can_spend_job_time_without_extending_authority(self):
        for remaining, cancel_at, expected in (
                (10, 5, "cancelled"), (3, None, "failed"), (30, 0.1, "cancelled")):
            with self.subTest(remaining=remaining, cancel_at=cancel_at), \
                    tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "stage").mkdir()
                workspace = SimpleNamespace(
                    mount=root, group=root, staging_group=root / "stage",
                    closing=False, settled=False, job=None, release_scratch=MagicMock(),
                )
                job = engine_module.Job(
                    SimpleNamespace(available=True, image="fixed-test-image"), workspace,
                    {"op": "orchestration.start", "jobId": IDENTITY}, networkless=True,
                )
                workspace.job = job
                job.activate.set()
                started = job.started + engine_module.EXECUTION_SECONDS - remaining
                elapsed = 0
                create_done_at = cancel_at + 0.25 if cancel_at is not None else None
                process = MagicMock(pid=321)
                process.returncode = 0

                def create_done():
                    return create_done_at is not None and elapsed >= create_done_at

                process.poll.side_effect = lambda: 0 if create_done() else None
                selector = MagicMock()
                selector.__enter__.return_value = selector
                selector.get_map.side_effect = lambda: not create_done()
                commands = []

                def select_for(timeout):
                    nonlocal elapsed
                    next_event = cancel_at if not job.cancel.is_set() else create_done_at
                    elapsed = round(min(elapsed + timeout, next_event or float("inf")), 3)
                    if cancel_at is not None and elapsed >= cancel_at and not job.cancel.is_set():
                        job.request_cancel()
                    return []

                selector.select.side_effect = select_for
                run_command = engine_module.command

                def run_engine(args, *params, **options):
                    commands.append(args)
                    if "--entrypoint" in args:
                        return run_command(args, *params, **options)

                with patch.object(engine_module.time, "monotonic", side_effect=lambda: started + elapsed), \
                        patch.object(engine_module, "command", side_effect=run_engine), \
                        patch.object(engine_module.subprocess, "Popen", return_value=process), \
                        patch.object(engine_module.selectors, "DefaultSelector", return_value=selector), \
                        patch.object(engine_module.os, "killpg") as kill, \
                        patch.object(engine_module.os, "fchown"), \
                        patch.object(job, "_container_args", return_value=["docker", "create"]):
                    job.run()
                self.assertTrue(job.settled)
                self.assertEqual(job.state, expected)
                self.assertEqual(len(commands), 2)
                self.assertEqual(commands[0][1], "create")
                self.assertEqual(commands[1][-3:], ["rm", "--force", job.name])
                self.assertAlmostEqual(elapsed, create_done_at if create_done_at is not None else remaining)
                kill.assert_any_call(process.pid, engine_module.signal.SIGKILL)

    def test_direct_delayed_absence_refusal_keeps_phase_and_operation_without_reply_success(self):
        evidence = {}
        relay = proof.Relay(SimpleNamespace(available=True))
        client = proof.Client(proof.Service(relay), evidence)
        client.stage("interpreter-bash")
        threads = []
        create_thread = threading.Thread

        def thread(*args, **kwargs):
            result = create_thread(*args, **kwargs)
            threads.append(result)
            return result

        try:
            with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                    patch.object(proof.threading, "Thread", side_effect=thread), \
                    patch.object(proof.time, "sleep"), \
                    patch.object(proof, "command", side_effect=proof.Refused("not-ready")):
                with self.assertRaisesRegex(proof.Refused, "not-ready"):
                    client.call("workspace.execute", delay_execute_reply=True,
                                workspaceId=IDENTITY, jobId=IDENTITY, language="bash", path="script.sh")
        finally:
            for thread in threads:
                thread.join(timeout=1)
                self.assertFalse(thread.is_alive())
        self.assertEqual(evidence["controlRefusal"]["stage"], "interpreter-bash")
        self.assertEqual(evidence["controlRefusal"]["operation"], "workspace.execute")
        self.assertEqual(evidence["controlRefusal"]["phase"], "delayed-container-absence")
        self.assertEqual(evidence["controlRefusal"]["code"], "not-ready")
        self.assertNotIn("control", evidence)


class FiniteMcpProofTest(unittest.TestCase):
    def cgroup(self, path, current=1, maximum="64", events=5, procs="", peak=None):
        path.mkdir(parents=True, exist_ok=True)
        for name, value in (("pids.current", str(current)), ("pids.max", maximum),
                            ("pids.events", f"max {events}"), ("cgroup.procs", procs)):
            (path / name).write_text(value + "\n")
        if peak is not None:
            (path / "pids.peak").write_text(str(peak) + "\n")

    @contextmanager
    def census_fixture(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            aggregate = root / "cgroup/grogu-jobs"
            proc = root / "proc"
            proc.mkdir()
            self.cgroup(aggregate.parent, maximum="max")
            self.cgroup(aggregate, maximum="max")
            with patch.object(proof, "CGROUP", aggregate), \
                    patch.object(proof, "_PROC", proc, create=True):
                yield aggregate, proc

    def proc_record(self, proc, group, pid, threads, command="node", start="123"):
        path = proc / str(pid)
        path.mkdir(exist_ok=True)
        (path / "stat").write_text(f"{pid} (fixture) " + " ".join(["S"] + ["0"] * 18 + [start]))
        (path / "status").write_text(f"Tgid:\t{pid}\nThreads:\t{threads}\n")
        (path / "comm").write_text(command + "\n")
        (path / "cgroup").write_text("0::/" + str(group.relative_to(proof.CGROUP.parent)) + "\n")

    def census_job(self, aggregate, peak=None):
        group = aggregate / ("grogu-relay-" + IDENTITY)
        self.cgroup(group, peak=peak)
        self.cgroup(group / "staging", events=0)
        workspace = SimpleNamespace(identity=IDENTITY, name=group.name, group=group,
                                    staging_group=group / "staging", closing=False, settled=False,
                                    job=None)
        job = engine_module.Job(SimpleNamespace(available=True), workspace, {"jobId": IDENTITY})
        workspace.job = job
        evidence = {}
        return job, proof._PidsCensus(workspace, job, IDENTITY, evidence), evidence

    def test_census_uses_first_discovered_child_not_a_fabricated_zero_and_freezes(self):
        with self.census_fixture() as (aggregate, proc):
            job, census, evidence = self.census_job(aggregate)
            child = job.workspace.group / "container"
            self.cgroup(child, events=2)
            census.observe()
            self.assertEqual(census.result["state"], "armed")
            discovered = next(row for row in census.result["firstDiscoveredChildren"]
                              if row["path"] == str(child))
            self.assertEqual(discovered["events"]["value"], 2)
            self.cgroup(child, events=5, current=3)
            census.observe()
            self.assertEqual(census.result["state"], "captured")
            self.assertEqual(census.result["changes"], [
                {"path": str(child), "role": "container", "delta": 3}])
            self.assertIsNone(census.result["rejectedForkTGID"])
            self.assertTrue(census.result["coalesced"])
            self.assertLessEqual(census.result["baselineStartedAt"], census.result["baselineObservedAt"])
            self.assertLessEqual(census.result["lastUnchangedStartedAt"], census.result["lastUnchangedObservedAt"])
            self.assertLessEqual(census.result["lastUnchangedObservedAt"], census.result["lastSampleStartedAt"])
            self.assertLessEqual(census.result["lastSampleStartedAt"], census.result["detectedAt"])
            self.assertLessEqual(census.result["detectedAt"], census.result["censusEndedAt"])
            frozen = json.dumps(evidence["pidsCensus"], sort_keys=True)
            self.cgroup(child, events=100, current=7)
            census.observe()
            tasks = next(row for row in evidence["pidsTasks"]["groups"] if row["path"] == str(child))
            self.assertEqual(tasks["sampledPeak"], 7)
            job.cancel.set()
            census.observe()
            census.finish()
            self.assertEqual(json.dumps(evidence["pidsCensus"], sort_keys=True), frozen)
            self.assertEqual(evidence["pidsTasks"]["state"], "cancelled")

    def test_task_peaks_survive_no_event_and_do_not_claim_kernel_or_child_baselines(self):
        with self.census_fixture() as (aggregate, proc):
            job, census, evidence = self.census_job(aggregate, peak=3)
            group, child = job.workspace.group, job.workspace.group / "container"
            self.cgroup(group, current=91, maximum="128", peak=124)
            self.cgroup(child, current=90, maximum="128", events=0, peak=110)
            census.observe()
            self.cgroup(group, current=95, maximum="128", peak=127)
            self.cgroup(child, current=85, maximum="128", events=0, peak=123)
            census.observe()
            self.cgroup(group, current=2, maximum="64", peak=127)
            for path in child.iterdir():
                path.unlink()
            child.rmdir()
            census.observe()
            census.finish()
            self.assertEqual(evidence["pidsCensus"]["state"], "no-event")
            rows = {row["path"]: row for row in evidence["pidsTasks"]["groups"]}
            parent = rows[str(group)]
            self.assertEqual(parent["baselineKernelPeak"]["value"], 3)
            self.assertEqual(parent["sampledPeak"], 95)
            self.assertEqual(parent["kernelPeak"]["value"], 127)
            self.assertEqual(parent["current"]["value"], 2)
            self.assertEqual(parent["largestObservedMaximum"], 128)
            self.assertEqual(parent["maximum"]["value"], 64)
            self.assertEqual(rows[str(child)]["baselineKind"], "first-discovered")
            self.assertEqual(rows[str(child)]["baselineKernelPeak"]["value"], 110)
            self.assertEqual(rows[str(child)]["sampledPeak"], 90)
            self.assertEqual(rows[str(child)]["largestObservedKernelPeak"], 123)
            self.assertEqual(rows[str(child)]["current"]["state"], "removed")
            self.assertEqual(evidence["pidsTasks"]["state"], "finished")
            self.assertLessEqual(len(json.dumps(evidence["pidsTasks"]).encode()), 4 * 1024)

    def test_census_scope_and_no_event_states_do_not_read_another_job(self):
        for fault in ("replaced", "identity", "cancelled", "closing", "settled", "engine-unavailable",
                      "deadline", "no-event", "removed", "unsupported", "group-replaced",
                      "group-path", "malformed", "oversized", "decreased"):
            with self.subTest(fault=fault), self.census_fixture() as (aggregate, proc):
                job, census, evidence = self.census_job(aggregate)
                if fault == "replaced":
                    job.workspace.job = object()
                elif fault == "identity":
                    job.identity = "another-job"
                elif fault == "cancelled":
                    job.cancel.set()
                elif fault == "closing":
                    job.workspace.closing = True
                elif fault == "settled":
                    job.workspace.settled = True
                elif fault == "engine-unavailable":
                    job.engine.available = False
                elif fault == "deadline":
                    census.deadline = 0
                elif fault == "removed":
                    for path in job.workspace.staging_group.iterdir():
                        path.unlink()
                    job.workspace.staging_group.rmdir()
                    for path in job.workspace.group.iterdir():
                        path.unlink()
                    job.workspace.group.rmdir()
                elif fault == "unsupported":
                    (job.workspace.group / "pids.events").unlink()
                elif fault == "group-replaced":
                    job.workspace.group.rename(aggregate / "retired")
                    self.cgroup(job.workspace.group, events=20)
                elif fault == "group-path":
                    job.workspace.group = aggregate
                elif fault == "malformed":
                    (job.workspace.group / "pids.events").write_text("max invalid\n")
                elif fault == "oversized":
                    (job.workspace.group / "pids.events").write_text("max " + "9" * 4000 + "\n")
                elif fault == "decreased":
                    (job.workspace.group / "pids.events").write_text("max 1\n")
                census.observe()
                census.finish()
                self.assertNotEqual(census.result["state"], "captured")
                self.assertEqual(census.result["processes"], [])
                if fault in ("replaced", "identity", "group-path"):
                    self.assertEqual(census.result["scopeState"], "replaced")
                    self.assertEqual(evidence["pidsTasks"]["state"], "replaced")
                elif fault == "group-replaced":
                    self.assertEqual(census.result["scopeState"], "reused")
                    self.assertEqual(evidence["pidsTasks"]["state"], "reused")
                elif fault in ("cancelled", "closing", "settled", "engine-unavailable", "deadline"):
                    self.assertEqual(census.result["scopeState"], fault)
                    self.assertEqual(evidence["pidsTasks"]["state"], fault)
                elif fault in ("removed", "unsupported"):
                    self.assertEqual(census.result["latest"][0]["events"]["state"],
                                     "removed" if fault == "removed" else "unsupported")
                elif fault in ("malformed", "oversized", "decreased"):
                    self.assertEqual(census.result["latest"][0]["events"]["state"],
                                     "inconsistent" if fault == "decreased" else "malformed")
                else:
                    self.assertEqual(census.result["state"], "no-event")

    def test_census_reports_ancestor_only_and_incomplete_process_identity(self):
        for fault in ("ok", "malformed", "vanished", "reused", "inconsistent", "truncated", "removed"):
            with self.subTest(fault=fault), self.census_fixture() as (aggregate, proc):
                job, census, evidence = self.census_job(aggregate)
                child = job.workspace.group / "container"
                self.cgroup(child, events=0, procs="222")
                self.proc_record(proc, child, 222, 2)
                census.observe()
                self.cgroup(aggregate, maximum="max", events=7)
                if fault == "malformed":
                    (proc / "222/status").write_text("Threads: invalid\n")
                elif fault == "vanished":
                    for path in (proc / "222").iterdir():
                        path.unlink()
                    (proc / "222").rmdir()
                elif fault == "inconsistent":
                    (proc / "222/cgroup").write_text("0::/foreign\n")
                elif fault == "truncated":
                    (proc / "222/comm").write_text("x" * 65)
                elif fault == "removed":
                    for path in child.iterdir():
                        path.unlink()
                    child.rmdir()
                original, reads = census.read, []

                def read(path, limit=4096):
                    if fault == "reused" and path == proc / "222/stat":
                        reads.append(path)
                        self.proc_record(proc, child, 222, 2, start=str(123 + len(reads)))
                    return original(path, limit)

                with patch.object(census, "read", side_effect=read):
                    census.observe()
                self.assertEqual(census.result["state"], "captured")
                self.assertTrue(census.result["ancestorOnly"])
                self.assertIsNone(census.result["rejectedForkTGID"])
                self.assertEqual(census.result["changes"][0]["delta"], 2)
                if fault != "removed":
                    self.assertEqual(census.result["processes"][0]["state"], fault)
                else:
                    self.assertEqual(census.result["processes"], [])

    def test_census_caps_processes_and_ordinary_wait_has_no_observer(self):
        with self.census_fixture() as (aggregate, proc):
            job, census, evidence = self.census_job(aggregate)
            group = job.workspace.group
            self.cgroup(group, events=6, procs="\n".join(str(pid) for pid in range(1000, 1065)))
            for pid in range(1000, 1065):
                self.proc_record(proc, group, pid, 1)
            census.observe()
            self.assertTrue(census.result["truncated"])
            self.assertLessEqual(len(census.result["processes"]), 64)
            self.assertLessEqual(len(json.dumps(census.result).encode()), 16 * 1024)
            self.assertLessEqual(len(json.dumps(census.result).encode())
                                 + len(json.dumps(evidence["pidsTasks"]).encode()), 16 * 1024)
            ordinary = proof.Client(SimpleNamespace(), {})
            with patch.object(ordinary, "status", return_value={"settled": True}) as status, \
                    patch.object(ordinary, "stop_pump"), \
                    patch.object(proof, "_PidsCensus", side_effect=AssertionError("Ordinary wait must not observe")):
                self.assertTrue(ordinary.wait(IDENTITY, IDENTITY)["settled"])
            status.assert_called_once()

    def test_actual_job_network_retirement_does_not_replace_failed_execution_status(self):
        poll_started, cleanup_started, finish_cleanup = (
            threading.Event(), threading.Event(), threading.Event())
        original_exchange = network_module.JobNetwork.exchange

        def exchange(network, *args):
            if network.channel_id is not None:
                poll_started.set()
            return original_exchange(network, *args)

        def socket_boundary(network):
            network.endpoint = SimpleNamespace(
                path=proof.ROOT / "channels" / network.job.identity / "network.sock",
                close=lambda: None, settle=lambda: None)

        def command_boundary(args, **kwargs):
            if "create" in args:
                if not poll_started.wait(timeout=2):
                    raise AssertionError("The actual framed pump never polled.")
                raise proof.Refused("not-ready")
            if "rm" in args:
                cleanup_started.set()
                if not finish_cleanup.wait(timeout=2):
                    raise AssertionError("The actual Job cleanup was not released.")
            return b""

        with tempfile.TemporaryDirectory() as directory, \
                network_module.create_fixed_network_fixture() as fixture:
            group = Path(directory) / ("grogu-relay-" + IDENTITY)
            staging = group / "staging"
            staging.mkdir(parents=True)
            workspace = SimpleNamespace(
                identity=IDENTITY, member_key=IDENTITY, name=group.name,
                group=group, staging_group=staging, mount=proof.ROOT / "mounts" / IDENTITY,
                used_jobs=set(), file_busy=False, closing=False, settled=False,
                last_used=proof.time.monotonic(), job=None,
                worker=SimpleNamespace(call=lambda request: {"complete": True}),
            )
            engine = SimpleNamespace(available=True, image="synthetic-image", seccomp=Path("/synthetic"))
            relay = proof.Relay(engine)
            relay.workspaces[IDENTITY] = workspace
            client = proof.Client(proof.Service(relay), {})
            with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                    patch.object(network_module.JobNetwork, "exchange", new=exchange), \
                    patch.object(network_module.JobNetwork, "start", new=socket_boundary), \
                    patch.object(engine_module, "command", side_effect=command_boundary), \
                    patch.object(engine_module.subprocess, "Popen",
                                 side_effect=AssertionError("Docker must not execute locally.")):
                try:
                    identity = client.execute(IDENTITY, "node", "synthetic kernel boundary", network=fixture)
                    self.assertTrue(cleanup_started.wait(timeout=2))
                    self.assertTrue(workspace.job.network.closed)
                    self.assertFalse(client.status(IDENTITY, identity)["settled"])
                    pump = client.pumps[identity][1]
                    pump.join(timeout=2)
                    self.assertFalse(pump.is_alive())
                    self.assertEqual(client.errors, [])
                    finish_cleanup.set()
                    workspace.job.thread.join(timeout=2)
                    status = client.wait(IDENTITY, identity)
                    self.assertEqual(status["state"], "failed")
                    self.assertIsNone(status["exitCode"])
                    self.assertTrue(status["executionSettled"])
                finally:
                    finish_cleanup.set()
                    if workspace.job is not None:
                        workspace.job.thread.join(timeout=2)
                        self.assertFalse(workspace.job.thread.is_alive())
                    client.stop_all()
            self.assertTrue(fixture.close()["closed"])
            self.assertEqual(fixture.snapshot()["openSockets"], 0)

    def test_wrapper_refuses_before_any_guest_work(self):
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof, "Relay", side_effect=AssertionError("Guest work must not start.")):
            for wrapper in (b"", b"x" * proof.MCP_WRAPPER_BYTES, bytearray(proof.MCP_WRAPPER_BYTES)):
                with self.subTest(kind=type(wrapper).__name__, size=len(wrapper)):
                    with self.assertRaisesRegex(AssertionError, "exact byte/digest"):
                        proof.run_mcp(SimpleNamespace(image="not-admitted"), wrapper)

    def test_complete_text_reads_actual_relay_chunks_and_requires_settled_eof(self):
        engine = SimpleNamespace(available=True)
        relay = proof.Relay(engine)
        workspace = SimpleNamespace(closing=False, job=None)
        job = engine_module.Job(engine, workspace, {"jobId": IDENTITY})
        job.text = bytearray(b"x" * (proof.CHUNK_BYTES + 137))
        job.settled = True
        workspace.job = job
        relay.workspaces[IDENTITY] = workspace
        client = proof.Client(proof.Service(relay), {})
        with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True):
            self.assertEqual(client.text(IDENTITY, IDENTITY, complete=True), bytes(job.text))
            job.settled = False
            with self.assertRaisesRegex(AssertionError, "settled EOF"):
                client.text(IDENTITY, IDENTITY, complete=True)
            job.text = bytearray(b"x" * (proof.TEXT_BYTES + 1))
            with self.assertRaisesRegex(AssertionError, "returned-text size"):
                client.text(IDENTITY, IDENTITY, complete=True)

    def test_fixture_is_bound_to_actual_job_and_retired_after_transport_failure(self):
        for fault in (None, proof.Refused("invalid-request"), RuntimeError("synthetic fixture I/O failure")):
            with self.subTest(fault=str(fault)):
                engine = SimpleNamespace(available=True)
                relay = proof.Relay(engine)
                workspace = SimpleNamespace(
                    identity=IDENTITY, member_key=IDENTITY, closing=False, settled=False, job=None,
                    used_jobs=set(), file_busy=False,
                    worker=SimpleNamespace(call=lambda request: {"complete": True}),
                )
                relay.workspaces[IDENTITY] = workspace
                client = proof.Client(proof.Service(relay), {})
                accepted = threading.Event()
                finished = threading.Event()
                calls, retired = [], []

                class Channel:
                    def grant_browser(self):
                        self.assert_current()
                        calls.append("grant")

                    def assert_current(self):
                        if not self.current():
                            raise AssertionError("The actual accepted Job is not current.")

                    def prepare(self, max_messages):
                        calls.append("prepare")
                        return []

                    def accept(self, packets):
                        calls.append(packets)
                        if packets:
                            accepted.set()
                            if fault is not None:
                                raise fault

                    def revoke(self, reason):
                        retired.append(reason)

                channel = Channel()

                def open_channel(current, deadline):
                    self.assertIsNotNone(workspace.job)
                    self.assertEqual(deadline, workspace.job.started + proof.EXECUTION_SECONDS)
                    channel.current = current
                    return channel

                def run(job):
                    try:
                        job.network.wait_for_binding(job.started + proof.EXECUTION_SECONDS, proof.Refused)
                        job.network.local([{"type": "open.browser", "streamId": IDENTITY,
                                            "hostname": "member-network-fixture.test", "port": 80}],
                                          8, proof.Refused)
                        if not accepted.wait(timeout=1):
                            raise AssertionError("The fixture never received the actual guest packet.")
                        job.exit_code = 0
                        job.state = "exited"
                    finally:
                        job.network.close()
                        job.settled = True
                        finished.set()

                fixture = SimpleNamespace(open_channel=open_channel)
                with patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                        patch.object(engine_module.Job, "run", run):
                    identity = client.execute(IDENTITY, "node", "synthetic kernel boundary", network=fixture)
                    try:
                        self.assertTrue(finished.wait(timeout=2))
                        if fault is None:
                            self.assertEqual(client.wait(IDENTITY, identity)["exitCode"], 0)
                        else:
                            with self.assertRaisesRegex(AssertionError, "Admission fixture failed"):
                                client.wait(IDENTITY, identity)
                    finally:
                        accepted.set()
                        workspace.job.thread.join(timeout=1)
                        client.stop_all()
                self.assertEqual(calls[0], "grant")
                self.assertIn([{"type": "open.browser", "streamId": IDENTITY,
                                "hostname": "member-network-fixture.test", "port": 80}], calls)
                self.assertFalse(channel.current())
                self.assertEqual(retired, ["job_complete"])
                self.assertFalse(workspace.job.thread.is_alive())

    def test_failed_guest_entrypoint_retains_evidence_and_attempts_every_cleanup(self):
        wrapper = b"x" * proof.MCP_WRAPPER_BYTES
        fixture = MagicMock()
        fixture.__enter__.return_value = fixture
        fixture.__exit__.return_value = False
        fixture.close.side_effect = RuntimeError("Synthetic fixture cleanup refused.")
        evidence = {}
        with patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof, "MCP_WRAPPER_SHA256", hashlib.sha256(wrapper).hexdigest()), \
                patch.object(network_module, "create_fixed_network_fixture", return_value=fixture, create=True), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=proof.Refused("not-ready")), \
                patch.object(proof.Relay, "shutdown", return_value=True) as shutdown:
            with self.assertRaisesRegex(AssertionError, "finite MCP workspace was not admitted"):
                proof.run_mcp(admitted_engine(), wrapper, evidence)
        self.assertFalse(evidence["completed"])
        self.assertFalse(evidence["fixtureBrowserAccepted"])
        self.assertEqual(evidence["refusal"]["stage"], "mcp-workspace")
        self.assertEqual(evidence["cleanupRefusal"]["stage"], "mcp-shutdown")
        self.assertEqual(evidence["cleanupRefusal"]["type"], "RuntimeError")
        self.assertEqual(evidence["refusal"]["message"], "The finite MCP workspace was not admitted.")
        self.assertEqual(evidence["cleanupRefusal"]["message"], "Synthetic fixture cleanup refused.")
        shutdown.assert_called_once()

    def test_zero_exit_with_wrapper_failure_is_not_browser_acceptance(self):
        wrapper = b"x" * proof.MCP_WRAPPER_BYTES
        fixture = network_module.create_fixed_network_fixture()
        fixture.open_channel = MagicMock()
        fixture.open_channel.return_value.prepare.return_value = []
        finished = threading.Event()
        baseline_at_release = []
        failed_text = json.dumps({
            "status": "unavailable", "reason": "destination_blocked", "network": [],
            "detail": "x" * 8192,
        }).encode()

        def workspace(identity, key):
            group = aggregate / ("grogu-relay-" + identity)
            self.cgroup(group)
            self.cgroup(group / "staging", events=0, procs="111")
            self.proc_record(proc, group / "staging", 111, 1, "python3")
            return SimpleNamespace(
                identity=identity, member_key=key, closing=False, settled=False, job=None,
                used_jobs=set(), file_busy=False, last_used=proof.time.monotonic(),
                name=group.name, group=group, staging_group=group / "staging",
                worker=SimpleNamespace(call=lambda request: {"complete": True}),
            )

        def run(job):
            try:
                job.network.wait_for_binding(job.started + proof.EXECUTION_SECONDS, proof.Refused)
                baseline_at_release.append(evidence.get("pidsCensus", {}).get("baseline"))
                group = job.workspace.group
                self.cgroup(group, current=64, events=5)
                child = group / "container"
                self.cgroup(child, current=63, events=0, procs="222\n223")
                self.proc_record(proc, child, 222, 40)
                self.proc_record(proc, child, 223, 23, "chrome")
                (group / "pids.events").write_text("max 8\n")
                job.text = bytearray(failed_text)
                job.state, job.exit_code = "exited", 0
            finally:
                job.network.close()
                job.settled = True
                finished.set()

        evidence = {}
        with self.census_fixture() as (aggregate, proc), \
                patch.object(proof.os, "geteuid", return_value=0), \
                patch.object(proof.os, "uname", return_value=SimpleNamespace(machine="aarch64")), \
                patch.object(proof, "MCP_WRAPPER_SHA256", hashlib.sha256(wrapper).hexdigest()), \
                patch.object(engine_module, "browser_profile_custody",
                             return_value=("synthetic-root-custody", b"synthetic-policy")), \
                patch.object(network_module, "create_fixed_network_fixture", return_value=fixture, create=True), \
                patch.object(proof.socket, "VMADDR_CID_HOST", 2, create=True), \
                patch("member_worker_relay.Workspace", side_effect=workspace), \
                patch.object(engine_module.Job, "run", run), \
                patch.object(proof.time, "sleep", side_effect=lambda seconds: finished.wait(timeout=1)), \
                patch.object(engine_module, "command",
                             side_effect=AssertionError("Kernel/Docker commands unavailable.")), \
                patch.object(proof.Relay, "shutdown", return_value=True):
            with self.assertRaisesRegex(AssertionError, "no successful structured result"):
                proof.run_mcp(SimpleNamespace(image="synthetic-admitted-image", available=True), wrapper, evidence)
        self.assertFalse(evidence["completed"])
        self.assertFalse(evidence["fixtureBrowserAccepted"])
        self.assertEqual(evidence["refusal"]["stage"], "mcp-result")
        self.assertEqual(evidence["refusal"]["message"],
                         "The maintained MCP returned no successful structured result.")
        self.assertEqual(evidence["jobStatus"]["exitCode"], 0)
        self.assertTrue(evidence["jobStatus"]["executionSettled"])
        self.assertEqual(base64.b64decode(evidence["jobOutput"]["base64"]), failed_text[:8192])
        self.assertEqual(evidence["jobOutput"]["totalBytes"], len(failed_text))
        self.assertEqual(evidence["jobOutput"]["prefixBytes"], 8192)
        self.assertTrue(evidence["jobOutput"]["prefixTruncated"])
        self.assertFalse(evidence["jobOutput"]["eof"])
        self.assertNotIn("diagnosticRefusal", evidence)
        census = evidence["pidsCensus"]
        self.assertEqual(baseline_at_release[0][0]["events"]["value"], 5)
        self.assertEqual(census["state"], "captured")
        self.assertEqual(census["changes"][0]["delta"], 3)
        self.assertTrue(census["coalesced"])
        self.assertFalse(census["ancestorOnly"])
        self.assertEqual([(p["command"], p["threads"]) for p in census["processes"]],
                         [("chrome", 23), ("node", 40), ("python3", 1)])
        self.assertEqual(census["firstDiscoveredChildren"][0]["events"]["value"], 0)
        self.assertEqual(census["firstDiscoveredChildren"][0]["baselineKind"], "first-discovered")
        self.assertLessEqual(len(json.dumps(census).encode()), 16 * 1024)
        self.assertLessEqual(len(json.dumps(evidence).encode()), 64 * 1024)
        tasks = evidence["pidsTasks"]
        parent = next(row for row in tasks["groups"] if row["role"] == "workspace")
        self.assertEqual(parent["sampledPeak"], 64)
        self.assertEqual(parent["kernelPeak"]["state"], "unsupported")
        self.assertTrue(evidence["fixture"]["closed"])
        self.assertEqual(evidence["fixture"]["outcomes"], [])
        self.assertEqual(evidence["fixture"]["attempts"], 0)


if __name__ == "__main__":
    unittest.main()
