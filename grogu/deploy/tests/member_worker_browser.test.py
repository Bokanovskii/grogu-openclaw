# grogu-daily-requires: operator-supplied browser module and ordinary policy fixtures
"""Real private source composition; portable custody, no Docker/VM/browser execution."""

import base64
from contextlib import ExitStack, contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
import member_worker_relay as relay_module
import member_worker_relay_engine as engine_module
import member_worker_relay_files as files_module
import member_worker_relay_ipc as ipc_module
import member_worker_relay_protocol as protocol
import member_worker_resources as resources

ORDINARY_SHA256 = "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406"


@contextmanager
def portable_custody(root):
    """Normalize only platform identity, preserving actual inode/mode/link/size/time facts."""
    uid, gid = os.getuid(), os.getgid()
    original_stat, original_lstat, original_fstat = os.stat, os.lstat, os.fstat
    original_chown, original_fchown = os.chown, os.fchown

    def metadata(info):
        fields = {name: getattr(info, name) for name in dir(info) if name.startswith("st_")}
        if info.st_uid == uid:
            fields["st_uid"] = 0
        return SimpleNamespace(**fields)

    with ExitStack() as stack:
        stack.enter_context(patch.object(os, "stat", side_effect=lambda *a, **k: metadata(original_stat(*a, **k))))
        stack.enter_context(patch.object(os, "lstat", side_effect=lambda *a, **k: metadata(original_lstat(*a, **k))))
        stack.enter_context(patch.object(os, "fstat", side_effect=lambda *a, **k: metadata(original_fstat(*a, **k))))
        stack.enter_context(patch.object(os, "geteuid", return_value=0))
        stack.enter_context(patch.object(os, "chown", side_effect=lambda p, u, g, **k:
                                        original_chown(p, uid if u == 10001 else u,
                                                       gid if g == 10001 else g, **k)))
        stack.enter_context(patch.object(os, "fchown", side_effect=lambda f, u, g:
                                        original_fchown(f, uid if u == 10001 else u,
                                                        gid if g == 10001 else g)))
        for module in (engine_module, ipc_module, resources):
            stack.enter_context(patch.object(module, "GUEST_ROOT", root))
        stack.enter_context(patch.object(resources, "CGROUP", root / "groups"))
        stack.enter_context(patch.object(engine_module, "ROOT", root / "relay"))
        stack.enter_context(patch.object(relay_module.socket, "VMADDR_CID_HOST", 2, create=True))
        yield


def guest_boot_owner():
    spec = importlib.util.spec_from_file_location("source_browser_boot", DEPLOY / "member-worker-guest.py")
    owner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(owner)
    return owner


class SourceWorkspace(engine_module.Workspace):
    """Platform-only workspace admission; Files worker framing and operations remain real."""

    def __init__(self, identity, member_key):
        self.identity, self.member_key = identity, member_key
        self.name = "grogu-relay-" + identity
        self.mount = resources.GUEST_ROOT / "relay/mounts" / identity
        self.group = resources.GUEST_ROOT / "groups" / self.name
        self.staging_group = self.group / "staging"
        self.staging_group.mkdir(parents=True)
        (self.group / "pids.max").write_text("64\n")
        self.task_custody = resources.task_budget_custody(self.group)
        self.mount.mkdir(mode=0o700)
        work, stage = self.mount / "work", self.mount / "stage"
        work.mkdir(mode=0o700)
        stage.mkdir(mode=0o700)
        self.job, self.used_jobs, self.file_busy = None, set(), False
        self.closing, self.settled = False, False
        self.last_used = time.monotonic()
        self.lock = threading.RLock()
        work_fd = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        self.files = files_module.Files(work_fd, stage_fd)
        parent, child = socket.socketpair()
        import member_worker_relay_file_worker as file_worker

        def serve_files():
            try:
                with child:
                    file_worker.serve(child, self.files)
            except (OSError, protocol.Refused):
                pass  # Closing the actual private socket retires this fixture helper.
            finally:
                self.files.abort()
                os.close(work_fd)
                os.close(stage_fd)

        self.file_thread = threading.Thread(target=serve_files)
        self.file_thread.start()
        self.worker = engine_module.FileWorker.__new__(engine_module.FileWorker)
        self.worker.connection, self.worker.lock, self.worker.closed = parent, threading.Lock(), False
        self.worker.process = SimpleNamespace(poll=lambda: 0, wait=lambda **_: None)
        if self.worker.result(time.monotonic() + 4) != {"ready": True}:
            raise protocol.Refused("not-ready")

    def close(self):
        self.worker.close()
        self.file_thread.join(timeout=4)
        if self.file_thread.is_alive() or self.files.browser is not None:
            raise protocol.Refused("not-ready")
        self.settled = True


class Runtime:
    def __init__(self, root, ordinary):
        self.root, self.captures, self.mode = root, [], None
        root.chmod(0o700)
        for name in ("relay/mounts", "relay/channels", "groups"):
            (root / name).mkdir(parents=True, mode=0o700)
        payload = ordinary.read_bytes()
        if hashlib.sha256(payload).hexdigest() != ORDINARY_SHA256:
            raise ValueError("Ordinary fixture policy must match its unchanged source pin.")
        (root / "seccomp.json").write_bytes(payload)
        (root / "seccomp.json").chmod(0o600)
        boot = guest_boot_owner()
        boot.ROOT = root
        boot.install_browser_profile()
        # Re-admission must keep the actual fixed bytes and inode, not rewrite an installed policy.
        before = (root / "browser-seccomp.json").stat().st_ino
        boot.install_browser_profile()
        if (root / "browser-seccomp.json").stat().st_ino != before:
            raise AssertionError("Browser materialization replaced an admitted profile.")
        self.engine = SimpleNamespace(available=True, image="admitted-source-fixture-image",
                                      seccomp=root / "seccomp.json")
        self.relay = relay_module.Relay(self.engine)
        self.service = relay_module.Service(self.relay)

    def docker_boundary(self, args, **_):
        if "create" in args:
            inputs = {}
            for value in args:
                if value.startswith("type=bind,src=") and value.endswith(",readonly"):
                    source = value.split(",")[1][4:]
                    inputs[Path(source).name] = Path(source).read_bytes().decode("utf-8", errors="strict")
            workspace = next(item for item in self.relay.workspaces.values()
                             if "--cgroup-parent=/grogu-jobs/" + item.name in args)
            self.captures.append({"args": args, "inputs": inputs,
                                  "parentTasks": (workspace.group / "pids.max").read_text().strip()})
            raise protocol.Refused("not-ready")  # No Docker process or member code runs.
        if args[:1] != ["docker"] or "rm" not in args:
            raise AssertionError("Unexpected external program at the Docker-only boundary.")
        return b""

    def join(self):
        for workspace in list(self.relay.workspaces.values()):
            if workspace.job is not None:
                workspace.job.thread.join(timeout=4)
                if workspace.job.thread.is_alive():
                    raise AssertionError("Source Job did not settle.")
        return {"captures": self.captures,
                "stageFiles": [str(p) for p in self.root.glob("relay/mounts/*/stage/*")],
                "jobs": [workspace.job.status() for workspace in self.relay.workspaces.values()
                         if workspace.job is not None],
                "engineAvailable": self.engine.available}

    def send(self, original, connection, result, **kwargs):
        if result["op"] == "workspace.execute" and result.get("accepted"):
            workspace = self.relay.workspaces[result["workspaceId"]]
            mode, self.mode = self.mode, None
            if mode in ("work", "snapshot"):
                code = files_module.browser_paths(result["jobId"])[1]
                target = (workspace.mount / ("work" if mode == "work" else "stage/browser")
                          / (code if mode == "work" else Path(code).name))
                target.chmod(0o600)
                target.write_bytes(b"async () => 'changed after admission'")
                if mode == "snapshot":
                    target.chmod(0o444)
        original(connection, result, **kwargs)


def run_socket(root, ordinary):
    with portable_custody(root), ExitStack() as stack:
        runtime = Runtime(root, ordinary)
        stack.enter_context(patch.object(relay_module, "Workspace", SourceWorkspace))
        stack.enter_context(patch.object(engine_module, "command", side_effect=runtime.docker_boundary))
        original_send = relay_module.send
        stack.enter_context(patch.object(relay_module, "send",
                                        side_effect=lambda c, r, **k: runtime.send(original_send, c, r, **k)))
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(root / "control.sock"))
        os.chmod(root / "control.sock", 0o600)
        listener.listen(4)

        def connections():
            while True:
                try:
                    connection, _ = listener.accept()
                except OSError:
                    return
                runtime.service.slots.acquire()
                threading.Thread(target=runtime.service.connection,
                                 args=(connection, (2, 0)), daemon=True).start()

        thread = threading.Thread(target=connections, daemon=True)
        thread.start()
        print(json.dumps({"ready": True}), flush=True)
        try:
            for line in sys.stdin:
                command = json.loads(line)
                if command["op"] == "join":
                    print(json.dumps(runtime.join()), flush=True)
                elif command["op"] == "mode":
                    runtime.mode = command["mode"]
                    print("{}", flush=True)
                else:
                    raise ValueError("Unknown source fixture operation.")
        finally:
            listener.close()
            if not runtime.relay.shutdown():
                raise AssertionError("Source fixture retained unsettled custody.")


class BrowserAdmissionTest(unittest.TestCase):
    def test_actual_staged_browser_uses_transient_1024_then_same_workspace_node_uses_64(self):
        wrapper = Path(os.environ["GROGU_BROWSER_MODULE_FIXTURE"]).read_bytes()
        ordinary = Path(os.environ["GROGU_ORDINARY_POLICY_FIXTURE"])
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="gb-") as directory:
            root = Path(directory).resolve()
            with portable_custody(root), patch.object(relay_module, "Workspace", SourceWorkspace):
                runtime = Runtime(root, ordinary)
                identity, key = str(uuid.uuid4()), str(uuid.uuid4())

                def call(op, **fields):
                    return runtime.relay.dispatch({
                        "version": protocol.VERSION, "requestId": str(uuid.uuid4()), "op": op, **fields,
                    })

                self.assertTrue(call("workspace.open", workspaceId=identity, memberKey=key)["opened"])
                workspace = runtime.relay.workspaces[identity]

                def socket_boundary(network):
                    network.endpoint = SimpleNamespace(
                        path=root / "relay/channels" / network.job.identity / "network.sock",
                        close=lambda: None, settle=lambda: None,
                    )

                try:
                    for browser in (True, False):
                        job_id = str(uuid.uuid4())
                        paths = files_module.browser_paths(job_id) if browser else ("browser.js",)
                        payloads = (wrapper, b"async () => 'source'", files_module.browser_launcher(job_id)) \
                            if browser else (b"// ordinary Node, not trusted browser admission",)
                        for path, payload in zip(paths, payloads):
                            self.assertTrue(call(
                                "workspace.write", workspaceId=identity, path=path, transferId=str(uuid.uuid4()),
                                totalBytes=len(payload), offset=0, sha256=hashlib.sha256(payload).hexdigest(),
                                data=base64.b64encode(payload).decode(),
                            )["complete"])
                        self.assertEqual((workspace.group / "pids.max").read_text().strip(), "64")
                        with patch.object(engine_module, "command", side_effect=runtime.docker_boundary), \
                                patch.object(engine_module.JobNetwork, "start", socket_boundary), \
                                patch.object(engine_module.subprocess, "Popen",
                                             side_effect=AssertionError("No member code/kernel execution.")):
                            self.assertTrue(call(
                                "workspace.execute", workspaceId=identity, jobId=job_id,
                                language="browser" if browser else "node", path=paths[-1],
                            )["accepted"])
                            workspace.job.network.exchange(str(uuid.uuid4()), [], 1, protocol.Refused)
                            runtime.join()
                        capture = runtime.captures[-1]
                        tasks = "1024" if browser else "64"
                        self.assertEqual(capture["parentTasks"], tasks)
                        self.assertIn("--pids-limit=" + tasks, capture["args"])
                        self.assertIn("--shm-size=64m", capture["args"])
                        self.assertEqual(len(capture["inputs"]), 3 if browser else 0)
                        self.assertTrue(workspace.job.settled)
                        self.assertEqual((workspace.group / "pids.max").read_text().strip(), "64")
                        self.assertEqual(list((workspace.mount / "stage").iterdir()), [])
                finally:
                    self.assertTrue(runtime.relay.shutdown())

    def test_missing_changed_stale_cross_scope_and_reuse_refuse_without_docker(self):
        wrapper = Path(os.environ["GROGU_BROWSER_MODULE_FIXTURE"]).read_bytes()
        ordinary = Path(os.environ["GROGU_ORDINARY_POLICY_FIXTURE"])
        for change in ("missing", "hash", "launcher", "edit", "replacement", "link", "symlink",
                       "generation", "stage-mode", "stage-owner", "cross-scope", "utf8", "empty", "reuse"):
            with self.subTest(change=change), tempfile.TemporaryDirectory(dir="/tmp", prefix="gb-") as directory:
                root = Path(directory).resolve()
                with portable_custody(root), patch.object(relay_module, "Workspace", SourceWorkspace):
                    runtime = Runtime(root, ordinary)
                    identity, key, job_id = (str(uuid.uuid4()) for _ in range(3))

                    def call(op, **fields):
                        return runtime.relay.dispatch({"version": protocol.VERSION, "requestId": str(uuid.uuid4()),
                                                       "op": op, **fields})

                    self.assertTrue(call("workspace.open", workspaceId=identity, memberKey=key)["opened"])
                    workspace = runtime.relay.workspaces[identity]
                    code = b"async () => 'source'"
                    payloads = (wrapper, code, files_module.browser_launcher(job_id))
                    for path, payload in zip(files_module.browser_paths(job_id), payloads):
                        if change == "missing" and path.endswith("-code.js"):
                            continue
                        if change == "hash" and path.endswith("browser.mjs"):
                            payload = payload[:-1] + b"!"
                        if change == "utf8" and path.endswith("-code.js"):
                            payload = b"\xff"
                        if change == "empty" and path.endswith("-code.js"):
                            payload = b" \n"
                        if change == "launcher" and path.endswith("-launch.mjs"):
                            payload = b"process.exit(0)"
                        reply = call("workspace.write", workspaceId=identity, path=path,
                                     transferId=str(uuid.uuid4()), totalBytes=len(payload), offset=0,
                                     sha256=hashlib.sha256(payload).hexdigest(),
                                     data=base64.b64encode(payload).decode())
                        self.assertTrue(reply["complete"])
                    code_path = files_module.browser_paths(job_id)[1]
                    source = workspace.mount / "work" / code_path
                    if change == "edit":
                        self.assertIn("writtenBytes", call("workspace.edit", workspaceId=identity,
                                                          path=code_path, start=0, end=0, data="IA=="))
                    elif change == "replacement":
                        source.unlink()
                        source.write_bytes(code)
                    elif change == "link":
                        os.link(source, source.with_suffix(".linked"))
                    elif change == "symlink":
                        source.unlink()
                        os.symlink(workspace.mount / "stage", source)
                    elif change == "generation":
                        parent = source.parent
                        parent.rename(parent.with_name("moved"))
                        parent.with_name("moved").rename(parent)
                    elif change == "stage-mode":
                        (workspace.mount / "stage").chmod(0o755)
                    elif change == "cross-scope":
                        job_id = str(uuid.uuid4())
                    elif change == "reuse":
                        self.assertEqual(workspace.worker.call({"op": "browser-admit", "jobId": job_id,
                                                               "path": files_module.browser_paths(job_id)[2]}), {"ready": True})
                        self.assertEqual(workspace.worker.call({"op": "browser-release", "jobId": job_id}), {"settled": True})
                    with ExitStack() as refusal:
                        refusal.enter_context(patch.object(engine_module, "command", side_effect=runtime.docker_boundary))
                        if change == "stage-owner":
                            original = os.fstat
                            def wrong_owner(fd):
                                info = original(fd)
                                if fd == workspace.files.stage_fd:
                                    return SimpleNamespace(**{**vars(info), "st_uid": 10001})
                                return info
                            refusal.enter_context(patch.object(os, "fstat", side_effect=wrong_owner))
                        reply = call("workspace.execute", workspaceId=identity, jobId=job_id,
                                     language="browser", path=files_module.browser_paths(job_id)[2])
                        self.assertIn("error", reply)
                        self.assertTrue(workspace.job is not None)
                        runtime.join()
                        self.assertEqual(workspace.job.status()["state"], "failed")
                        self.assertTrue(workspace.job.status()["settled"])
                        self.assertEqual(runtime.captures, [])
                        self.assertEqual(list((workspace.mount / "stage").iterdir()), [])
                        self.assertTrue(runtime.relay.shutdown())


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--socket":
        run_socket(Path(sys.argv[2]).resolve(), Path(sys.argv[3]).resolve())
    else:
        unittest.main()
