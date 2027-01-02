"""Synthetic private framing/files tests. No engine, VM, service, or member state."""

import base64
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import MagicMock, PropertyMock, mock_open, patch


HERE = Path(__file__).resolve().parents[1]
for name in ("member_worker_resources", "member_worker_relay_network",
             "member_worker_relay_protocol", "member_worker_relay_files", "member_worker_relay_ipc",
             "member_worker_relay_engine", "member_worker_relay"):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)

protocol = sys.modules["member_worker_relay_protocol"]
files_module = sys.modules["member_worker_relay_files"]
relay_module = sys.modules["member_worker_relay"]
REQUEST_ID = "11111111-1111-4111-8111-111111111111"
WORKSPACE_ID = "22222222-2222-4222-8222-222222222222"
TRANSFER_ID = "33333333-3333-4333-8333-333333333333"


def request(op, **fields):
    return {"version": protocol.VERSION, "requestId": REQUEST_ID, "op": op, **fields}


class FramingTest(unittest.TestCase):
    def test_bootstrap_eof_emits_a_fixed_host_console_reason(self):
        service = relay_module.Service(None, MagicMock())
        self.assertTrue(service.slots.acquire(blocking=False))
        connection, peer = socket.socketpair()
        peer.close()
        console = mock_open()
        with patch.object(socket, "VMADDR_CID_HOST", 2, create=True), \
                patch.object(relay_module, "open", console, create=True):
            service.connection(connection, (2, 1234))
        console.assert_called_once_with("/dev/console", "w", encoding="ascii")
        self.assertEqual("".join(call.args[0] for call in console().write.call_args_list),
                         "GROGU_WORKER_CLOSE:boot-read:truncated-frame:refused\n")

    def test_bootstrap_close_separates_frame_size_from_invalid_json(self):
        for data, reason in (
            (b"\x00\x00\x00\x00", "invalid-frame"),
            (b"\x00\x00\x00\x01{", "invalid-json"),
        ):
            with self.subTest(reason=reason):
                service = relay_module.Service(None, MagicMock())
                self.assertTrue(service.slots.acquire(blocking=False))
                console = mock_open()
                client, connection = socket.socketpair()
                with client, connection, patch.object(socket, "VMADDR_CID_HOST", 2, create=True), \
                        patch.object(relay_module, "open", console, create=True):
                    client.sendall(data)
                    service.connection(connection, (2, 1234))
                self.assertEqual("".join(call.args[0] for call in console().write.call_args_list),
                                 f"GROGU_WORKER_CLOSE:boot-read:{reason}:refused\n")

    def test_native_startup_refusal_keeps_exit_evidence_without_child_output(self):
        engine_module = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryFile() as stderr:
            group = Path(directory)
            stderr.write(b"private child output\nNative Copilot session did not settle normally.\n")
            stderr.seek(0)
            process = SimpleNamespace(stderr=stderr, stdout=MagicMock(),
                                      poll=lambda: 1, wait=MagicMock())
            engine = SimpleNamespace(available=True, native_network="fixture", image="fixture")
            relay = relay_module.Relay(engine)
            workspace = SimpleNamespace(identity=WORKSPACE_ID, job=None, closing=False,
                                        settled=False, group=group, last_used=time.monotonic(),
                                        release_scratch=MagicMock())
            relay.workspaces[WORKSPACE_ID] = workspace
            job_fields = {"workspaceId": WORKSPACE_ID, "jobId": TRANSFER_ID}
            workspace.job = job = engine_module.Job(
                engine, workspace, request("native.start", **job_fields), networkless=True)
            channel = SimpleNamespace(
                path=group / "socket", admitted=True, settle=MagicMock(),
                exchange=MagicMock(side_effect=protocol.Refused("execution-failed")),
            )
            job.native_channel = channel
            poll = {**request("native.exchange", **job_fields, frame=None), "requestId": TRANSFER_ID}
            with patch.object(job, "_container_args", return_value=[]), \
                    patch.object(engine_module, "NativeJobChannel", return_value=channel), \
                    patch.object(engine_module.subprocess, "Popen", return_value=process), \
                    patch.object(engine_module, "command", return_value=b"0"), \
                    patch.object(job.native_admission_settled, "wait",
                                 side_effect=lambda timeout: job.run()):
                refusal = relay.dispatch(poll)
            self.assertEqual(refusal["requestId"], TRANSFER_ID)
            self.assertEqual(refusal["error"], "execution-failed")
            self.assertEqual(refusal["admissionTermination"], {
                "stage": "early-exit", "exitCode": 1, "stderr": "runtime-failed",
            })
            self.assertNotIn("private child output", json.dumps(refusal))
            channel.settle.assert_called_once()

    def test_native_journal_transfers_only_the_bound_job_after_settlement(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()):
            mount = Path(temp)
            (mount / "stage").mkdir()
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True))
            workspace = SimpleNamespace(identity=WORKSPACE_ID, mount=mount, job=None, closing=False,
                                        settled=False, used_jobs=set(), file_busy=False,
                                        journal_limit=protocol.SCRATCH_BYTES)
            relay.workspaces[WORKSPACE_ID] = workspace
            scope = {"workspaceId": WORKSPACE_ID, "jobId": REQUEST_ID}
            start = request("native.start", **scope, journal={
                "sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": True,
            })
            with patch.object(threading.Thread, "start"):
                self.assertTrue(relay.dispatch(start)["accepted"])
            job = workspace.job
            read = request("native.journal.read", **scope, leaseId=TRANSFER_ID, name="events.jsonl",
                           offset=0, limit=protocol.CHUNK_BYTES)
            manifest = request("native.journal.manifest", **scope, leaseId=TRANSFER_ID)
            self.assertEqual(relay.dispatch(read)["error"], "not-ready")
            self.assertFalse(job.journal_ready.is_set())
            restore_bytes = protocol.JOURNAL_RESTORE_CHUNK_BYTES
            inputs = {"events.jsonl": b"a" * restore_bytes + b"end",
                      "workspace.yaml": b"fixture: true\n"}
            for name, data in inputs.items():
                for offset in range(0, len(data), restore_bytes):
                    chunk = data[offset:offset + restore_bytes]
                    end = offset + len(chunk)
                    restore = request("native.journal.restore", **scope, leaseId=TRANSFER_ID,
                                      name=name, offset=offset, chunk={
                                          "data": chunk,
                                          "totalBytes": len(data), "eof": end == len(data),
                                      })
                    self.assertEqual(relay.dispatch({**restore, "leaseId": WORKSPACE_ID})["error"],
                                     "not-ready")
                    self.assertFalse(job.journal_ready.is_set())
                    if not offset and len(chunk) == restore_bytes:
                        restore["expectedBootGeneration"] = TRANSFER_ID
                        malformed = {**restore["chunk"], "data": chunk[:-1]}
                        with self.assertRaises(protocol.Refused) as refusal:
                            relay.dispatch({**restore, "chunk": malformed})
                        self.assertEqual(refusal.exception.code, "invalid_bytes")
                        self.assertEqual(job.journal.restored, {})
                        payload = b"\0" + json.dumps({
                            **restore, "chunk": {"totalBytes": len(data), "eof": False},
                        }).encode() + b"\0" + chunk
                        self.assertGreater(len(payload), protocol.NATIVE_TURN_FRAME_BYTES)
                        host, guest = socket.socketpair()
                        with host, guest, ThreadPoolExecutor(max_workers=1) as runner:
                            sent = runner.submit(host.sendall, struct.pack("!I", len(payload)) + payload)
                            restore = protocol.receive(guest, member_request=True)
                            sent.result()
                            self.assertEqual(relay.dispatch(restore)["nextOffset"], end)
                    else:
                        self.assertEqual(relay.dispatch(restore)["nextOffset"], end)
            self.assertTrue(job.journal_ready.is_set())
            job.journal.begin()
            self.assertEqual(relay.dispatch(manifest)["error"], "not-ready")
            child = "a47a763f-4b16-4e44-92d1-c93f1d2ea86c"
            job.state = "running"
            job.native_channel = SimpleNamespace(
                admitted=True, exchange=MagicMock(side_effect=[
                    {"type": "historyForked", "turnId": TRANSFER_ID, "sdkSessionId": child},
                    None,
                ]))
            def send(frame):
                return relay.dispatch(request("native.exchange", **scope, frame=frame))
            forked = send({"type": "historyFork", "turnId": TRANSFER_ID})
            self.assertEqual(forked["frame"]["sdkSessionId"], child)
            self.assertEqual(relay.dispatch(manifest)["error"], "not-ready")
            self.assertEqual(send({"type": "historyFork", "turnId": TRANSFER_ID})["error"], "not-ready")
            directory = job.journal.root / "session-state" / child
            directory.mkdir()
            inputs["events.jsonl"] = inputs["events.jsonl"][:-3] + b"new"
            for name, data in inputs.items():
                (directory / name).write_bytes(data)
            self.assertIsNone(send({"type": "close"})["frame"])
            job.journal.seal()
            self.assertEqual(relay.dispatch(read)["error"], "not-ready")
            job.settled, job.state, job.exit_code = True, "exited", 0
            self.assertEqual(relay.dispatch(manifest)["files"], [
                {"name": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                for name, data in inputs.items()
            ])
            self.assertEqual(relay.dispatch({**read, "jobId": TRANSFER_ID})["error"], "not-found")
            final = relay.dispatch({**read, "offset": restore_bytes})
            self.assertEqual(base64.b64decode(final["data"]), b"new")
            self.assertTrue(final["eof"])
            state = job.journal.root / "session-state"
            state.rename(job.journal.root / "unbound")
            state.symlink_to(job.journal.root / "unbound", target_is_directory=True)
            self.assertNotIn("data", relay.dispatch(read))

    def test_first_message_checkpoint_is_readable_only_before_its_bound_ack(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()), \
                patch.object(threading.Thread, "start"):
            mount = Path(temp)
            (mount / "stage").mkdir()
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True))
            readiness = request("readiness.nativeJournal")
            self.assertNotIn("journalRouting", relay.dispatch(readiness))
            self.assertTrue(relay.dispatch({**readiness, "journalRouting": True})["journalRouting"])
            workspace = SimpleNamespace(identity=WORKSPACE_ID, mount=mount, job=None, closing=False,
                                        settled=False, used_jobs=set(), file_busy=False,
                                        journal_limit=protocol.SCRATCH_BYTES)
            relay.workspaces[WORKSPACE_ID] = workspace
            scope = {"workspaceId": WORKSPACE_ID, "jobId": REQUEST_ID}
            self.assertTrue(relay.dispatch(request("native.start", **scope, journal={
                "sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": False,
            }))["accepted"])
            job = workspace.job
            job.state = "running"
            job.journal.begin()
            directory = job.journal.root / "session-state" / WORKSPACE_ID
            (directory / "events.jsonl").write_bytes(b"synthetic first message\n")
            (directory / "workspace.yaml").write_bytes(b"fixture: true\n")
            checkpoint = {"type": "firstMessageSaved", "turnId": TRANSFER_ID,
                          "messageId": WORKSPACE_ID}
            job.native_channel = SimpleNamespace(
                admitted=True, exchange=MagicMock(side_effect=[checkpoint, None]))
            def send(frame):
                return relay.dispatch(request("native.exchange", **scope, frame=frame))
            manifest = request("native.journal.manifest", **scope, leaseId=TRANSFER_ID)
            self.assertEqual(relay.dispatch(manifest)["error"], "not-ready")
            turn = {"type": "turn", "turnId": TRANSFER_ID, "model": "sparky/fixture",
                    "prompt": "fixture", "tools": [], "clientTurnId": TRANSFER_ID}
            self.assertEqual(send({**turn, "resumeFirstMessage": True})["error"], "not-ready")
            self.assertEqual(send({**turn, "commitFirstMessage": True})["frame"], checkpoint)
            self.assertEqual(relay.dispatch(manifest)["files"][0]["bytes"], 24)
            ack = {**checkpoint, "type": "firstMessageCommitted"}
            self.assertEqual(send({**ack, "messageId": REQUEST_ID})["error"], "not-ready")
            self.assertIsNone(send(ack)["frame"])
            self.assertEqual(relay.dispatch(manifest)["error"], "not-ready")
            self.assertEqual(send(ack)["error"], "not-ready")

    def test_final_journal_refuses_a_live_writer_then_seals_without_cleaning_up(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()):
            mount = Path(temp)
            (mount / "stage").mkdir()
            group = mount / "cgroup"
            group.mkdir()
            (group / "cgroup.procs").write_text("")
            staging_group = group / "staging"
            staging_group.mkdir()
            container_group = group / "docker"
            container_group.mkdir()
            events = container_group / "cgroup.events"
            events.write_text("populated 1\nfrozen 0\n")
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True))
            workspace = SimpleNamespace(identity=WORKSPACE_ID, mount=mount, job=None, closing=False,
                                        settled=False, used_jobs=set(), file_busy=False,
                                        group=group, staging_group=staging_group,
                                        journal_limit=protocol.SCRATCH_BYTES)
            relay.workspaces[WORKSPACE_ID] = workspace
            scope = {"workspaceId": WORKSPACE_ID, "jobId": REQUEST_ID}
            with patch.object(threading.Thread, "start"):
                self.assertTrue(relay.dispatch(request("native.start", **scope, journal={
                    "sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": False,
                }))["accepted"])
            job = workspace.job
            job.journal.begin()
            directory = job.journal.root / "session-state" / WORKSPACE_ID
            (directory / "events.jsonl").write_bytes(b"synthetic reply\n")
            (directory / "workspace.yaml").write_bytes(b"fixture: true\n")
            job.journal_close_requested = True
            job.exit_code = 0
            job._seal_journal_before_cleanup()
            self.assertFalse(job.journal_final_ready.is_set())
            self.assertEqual(job.journal.phase, "running")

            events.write_text("populated 0\nfrozen 0\n")
            finishing = threading.Thread(target=job._seal_journal_before_cleanup)
            finishing.start()
            try:
                manifest = relay.dispatch(request("native.journal.manifest", **scope,
                                                  leaseId=TRANSFER_ID))
                self.assertEqual(manifest["files"][0]["bytes"], 16)
                self.assertTrue(finishing.is_alive(), "The journal must be readable before cleanup.")
                self.assertFalse(job.settled)
                self.assertEqual(job.current_refusal(workspace, REQUEST_ID), "job-settled")
            finally:
                job.request_cancel()
                finishing.join(timeout=2)
            self.assertFalse(finishing.is_alive())

    def test_journal_requests_bind_exact_names_and_aligned_ranges(self):
        context = {"workspaceId": WORKSPACE_ID, "jobId": REQUEST_ID, "leaseId": TRANSFER_ID}
        read = request("native.journal.read", **context, name="events.jsonl",
                       offset=protocol.CHUNK_BYTES, limit=5)
        restore = request("native.journal.restore", **context, name="workspace.yaml",
                          offset=0, chunk={"data": b"a\0\xff", "totalBytes": 3, "eof": True})
        self.assertEqual(protocol.validate_request(read), read)
        self.assertEqual(protocol.validate_request(restore), restore)
        header = {**restore, "chunk": {"totalBytes": 3, "eof": True}}
        for payload in (
            json.dumps({**restore, "chunk": {**restore["chunk"], "data": "YQD/"}}).encode(),
            b"\0" + json.dumps(header).encode(),
            b"\0" + json.dumps(header).encode() + b"\0ab",
            b"\0" + json.dumps(read).encode() + b"\0abc",
        ):
            with self.subTest(payload=payload):
                host, guest = socket.socketpair()
                with host, guest:
                    host.sendall(struct.pack("!I", len(payload)) + payload)
                    with self.assertRaises(protocol.Refused):
                        protocol.receive(guest, member_request=True)
        for invalid in (
            {**read, "name": "../events.jsonl"},
            {**read, "name": "workspace.json"},
            {**read, "offset": 1},
            {**read, "limit": protocol.CHUNK_BYTES + 1},
            {**read, "leaseId": "stale"},
            {**restore, "path": "events.jsonl"},
            {**restore, "offset": protocol.CHUNK_BYTES},
            {**restore, "chunk": {**restore["chunk"], "eof": False}},
            {**restore, "chunk": {**restore["chunk"], "data": "YQD/"}},
        ):
            with self.subTest(invalid=invalid):
                with self.assertRaises(protocol.Refused):
                    protocol.validate_request(invalid)

    def test_journal_chunk_matches_exact_file_extent_and_terminal_bit(self):
        offset = protocol.JOURNAL_RESTORE_CHUNK_BYTES
        full = bytes(offset)
        self.assertEqual(
            protocol.validate_journal_chunk(
                {"data": full, "totalBytes": 2 * offset + 3, "eof": False}, offset,
            ),
            bytes(offset),
        )
        final = {"data": b"abc", "totalBytes": offset + 3, "eof": True}
        self.assertEqual(protocol.validate_journal_chunk(final, offset), b"abc")
        for chunk in (
            {**final, "eof": 1},
            {**final, "data": b""},
            {**final, "data": b"ab"},
            {**final, "totalBytes": offset},
            {**final, "totalBytes": protocol.MAX_NATIVE_JOURNAL_BYTES + 1},
            {**final, "data": full + b"AAAA"},
        ):
            with self.assertRaises(protocol.Refused):
                protocol.validate_journal_chunk(chunk, offset)

    def test_connection_waits_for_previous_handler_to_return_its_slot(self):
        relay = MagicMock()
        bootstrap = MagicMock()
        bootstrap.relay = relay
        bootstrap.shutdown.return_value = True
        service = relay_module.Service(None, bootstrap)
        for _ in range(service.connection_limit):
            self.assertTrue(service.slots.acquire(blocking=False))
        acquire = service.slots.acquire
        handoffs = []

        def acquire_during_handoff(*, blocking=True, timeout=None):
            if blocking:
                service.slots.release()
            return acquire(blocking=blocking, timeout=timeout)

        listener = MagicMock()
        listener.__enter__.return_value = listener
        connection = MagicMock()
        peer = (2, 1234)

        def accept_next():
            service.stop.set()
            return connection, peer

        def handle_next(connection, peer):
            handoffs.append((connection, peer))
            service.slots.release()

        listener.accept.side_effect = accept_next
        with (patch.object(relay_module.socket, "socket", return_value=listener),
              patch.object(relay_module.socket, "AF_VSOCK", 40, create=True),
              patch.object(relay_module.socket, "VMADDR_CID_ANY", -1, create=True),
              patch.object(service.slots, "acquire", side_effect=acquire_during_handoff),
              patch.object(service, "connection", side_effect=handle_next),
              patch.object(relay_module.threading, "Thread",
                           side_effect=lambda *, target, args, daemon:
                           SimpleNamespace(start=lambda: target(*args)))):
            service.run()
        self.assertEqual(handoffs, [(connection, peer)])
        connection.close.assert_not_called()

    def test_guest_capacity_tracks_balloon_when_memtotal_does_not(self):
        engine = sys.modules["member_worker_relay_engine"]
        mib = 1024**2
        features = Path("/sys/bus/virtio/drivers/virtio_balloon/virtio0/features")
        counters = {
            Path("/proc/meminfo"): "MemTotal: 4194304 kB\nMemAvailable: 1048576 kB\n",
            Path("/proc/vmstat"): "balloon_inflate 262144\nballoon_deflate 0\n",
            features: "001" + "0" * 61 + "\n",
        }
        with (patch.object(Path, "glob", return_value=[features.parent]),
              patch.object(Path, "read_text", autospec=True, side_effect=counters.__getitem__),
              patch.object(engine.os, "sysconf", return_value=4096)):
            self.addCleanup(engine.balloon_page_size.cache_clear)
            engine.balloon_page_size.cache_clear()
            self.assertEqual(engine.guest_memory(), (3072 * mib, 1024 * mib))
            counters[Path("/proc/vmstat")] = "balloon_inflate 262144\nballoon_deflate 131072\n"
            self.assertEqual(engine.guest_memory(), (3584 * mib, 1024 * mib))
            counters[Path("/proc/vmstat")] = "balloon_inflate 262144\n"
            with self.assertRaises(ValueError):
                engine.guest_memory()
            engine.balloon_page_size.cache_clear()
            counters[features] = "0" * 64 + "\n"
            self.assertEqual(engine.guest_memory(), (4096 * mib, 1024 * mib))

    def test_foreground_open_can_use_memory_reserved_after_shrink(self):
        engine = sys.modules["member_worker_relay_engine"]
        mib = 1024**2
        total, available = 4096 * mib, 2048 * mib
        with (patch.object(engine, "guest_memory", return_value=(total, available)) as memory,
              patch.object(engine, "memory_stalled", return_value=False),
              patch.object(engine.shutil, "disk_usage", return_value=SimpleNamespace(free=8192 * mib))):
            policy = engine.MemoryAdmission(0)
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                       memory_admission=policy)
            opening = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID)
            warm = {**opening, "priority": "warm", "workspaceId": TRANSFER_ID}
            self.assertFalse(policy.prepare_budget(3072 * mib, total, available, idle=False))
            self.assertFalse(policy.prepare_budget(2048 * mib, total, available, idle=True))
            squeezed_budget_accepted = policy.prepare_budget(2560 * mib, total, available, idle=True)
            self.assertTrue(policy.prepare_budget(3072 * mib, total, available, idle=True))
            with (patch.object(relay_module, "Workspace",
                               side_effect=lambda identity, _: SimpleNamespace(identity=identity, group=None)) as workspace,
                  patch.object(relay.capacity_changed, "wait") as wait):
                refusal = relay.dispatch(warm)
                self.assertEqual(refusal["error"], "capacity")
                self.assertEqual(refusal.get("workspaceOpenDiagnostic"), "admission:memory-shrink")
                memory.return_value = (total, 1664 * mib)
                low_budget = relay.dispatch(opening)
                self.assertEqual(low_budget["error"], "capacity")
                workspace.assert_not_called()
                memory.return_value = (total, available)
                self.assertTrue(relay.dispatch(opening).get("opened"))
                self.assertFalse(squeezed_budget_accepted)
                self.assertEqual(low_budget.get("workspaceOpenDiagnostic"), "admission:startup-memory")
                wait.assert_not_called()
                self.assertEqual(relay.dispatch(warm)["workspaceOpenDiagnostic"], "admission:memory-shrink")
                self.assertTrue(policy.prepare_budget(None, total, available, idle=False))
                with patch.object(engine, "cgroup_memory", return_value=policy.startup_reservation_bytes):
                    self.assertTrue(relay.dispatch(warm)["opened"])

    def test_native_journal_scratch_geometry_leaves_room_for_a_turn(self):
        missing = [tool for tool in ("mkfs.ext4", "dumpe2fs", "mount") if not shutil.which(tool)]
        if missing:
            message = "ext4 test tools are unavailable: " + ", ".join(missing)
            if os.environ.get("CI"):
                self.fail(message)
            self.skipTest(message)
        engine = sys.modules["member_worker_relay_engine"]
        resources = sys.modules["member_worker_resources"]
        mib = 1024**2
        with tempfile.TemporaryDirectory() as directory:
            image = Path(directory) / "journal.img"
            for size in (100, 169, 200, 250, 256, 300, 408, 450, 891):
                for fork in (False, True):
                    with self.subTest(size=size, fork=fork):
                        journal = size * mib - 1024
                        reserved = resources.native_journal_scratch_bytes(journal, fork)
                        with image.open("wb") as stream:
                            stream.truncate(reserved)
                        subprocess.run([*engine.NATIVE_JOURNAL_EXT4_FORMAT, str(image)],
                                       check=True, capture_output=True)
                        report = subprocess.run(["dumpe2fs", "-h", str(image)], check=True,
                                                capture_output=True, text=True).stdout
                        fields = dict(line.split(":", 1) for line in report.splitlines()
                                      if ":" in line)
                        self.assertEqual(int(fields["Reserved block count"]), 0)
                        # Leave one block per directory created before the guest measures free space.
                        free = (int(fields["Free blocks"]) - 4) * int(fields["Block size"])
                        required = (journal * (2 if fork else 1)
                                    + resources.NATIVE_JOURNAL_TURN_BYTES
                                    + resources.NATIVE_JOURNAL_WORK_BYTES)
                        self.assertGreaterEqual(free, required)

    def test_native_journal_scratch_distinguishes_pending_reservations_from_full_disk(self):
        engine = sys.modules["member_worker_relay_engine"]
        journal = 450 * 1024**2
        reserved = relay_module.native_journal_scratch_bytes(journal, False)
        opening = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                          journalBytes=journal)
        disk = SimpleNamespace(free=protocol.SCRATCH_BYTES + 2 * reserved)
        limit = journal + engine.NATIVE_JOURNAL_TURN_BYTES
        with (patch.object(engine, "guest_memory", return_value=(4 * 1024**3, 2 * 1024**3)),
              patch.object(engine, "memory_stalled", return_value=False),
              patch.object(engine.shutil, "disk_usage", return_value=disk),
              patch.object(relay_module, "Workspace",
                           return_value=SimpleNamespace(identity=WORKSPACE_ID,
                                                        journal_limit=limit)) as workspace):
            policy = engine.MemoryAdmission(protocol.SCRATCH_BYTES)
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True),
                                       memory_admission=policy)
            oversize = relay.dispatch({**opening, "journalBytes": journal + 1})
            self.assertEqual(oversize["error"], "storage-full")
            self.assertEqual(oversize["workspaceOpenDiagnostic"], "admission:journal-limit")
            self.assertFalse(relay.disk_status()["spaceBlocked"])
            workspace.assert_not_called()
            relay.opening[TRANSFER_ID] = reserved
            disk.free -= 1
            refused = relay.dispatch(opening)
            self.assertEqual(refused["error"], "capacity")
            self.assertEqual(refused["workspaceOpenDiagnostic"], "admission:scratch-reserve")
            self.assertTrue(relay.disk_status()["spaceBlocked"])
            workspace.assert_not_called()
            disk.free += 1
            admitted = relay.dispatch(opening)
            self.assertEqual(admitted["scratchBytes"], reserved)
            self.assertEqual(admitted["journalLimitBytes"], limit)
            workspace.assert_called_once_with(
                WORKSPACE_ID, REQUEST_ID, scratch_bytes=reserved,
                journal_bytes=journal, journal_fork=False)
            relay.workspaces.clear()
            relay.opening.clear()
            disk.free = protocol.SCRATCH_BYTES + reserved - 1
            refused = relay.dispatch(opening)
            self.assertEqual(refused["error"], "storage-full")
            self.assertEqual(refused["scratchBytes"], reserved)
            workspace.assert_called_once()
            closing = SimpleNamespace(
                identity=TRANSFER_ID,
                scratch_released=False, scratch_retirement_failure=None, closing=True, job=None,
                image_path=SimpleNamespace(stat=lambda: SimpleNamespace(
                    st_blocks=protocol.SCRATCH_BYTES // 512)),
            )
            relay.workspaces[TRANSFER_ID] = closing
            relay.warm[TRANSFER_ID] = relay_module.WarmWorkspace(False, 0)
            self.assertEqual(relay.disk_status()["reclaimableWarmBytes"], 0)
            closing.closing = False
            closing.file_busy = False
            self.assertEqual(relay.disk_status()["reclaimableWarmBytes"], protocol.SCRATCH_BYTES)
            closing.closing = True

            def release(_timeout):
                del relay.workspaces[TRANSFER_ID]
                del relay.warm[TRANSFER_ID]
                disk.free += protocol.SCRATCH_BYTES
                return True

            with patch.object(relay.capacity_changed, "wait", side_effect=release) as wait:
                self.assertTrue(relay.dispatch(opening)["opened"])
                wait.assert_called_once()

    def test_foreground_reclaim_succeeds_without_claiming_a_disk_block(self):
        policy = SimpleNamespace(capacity_refusal=MagicMock(side_effect=["scratch-reserve", None]))
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True),
                                   memory_admission=policy)
        relay.workspaces[TRANSFER_ID] = SimpleNamespace(closing=True)
        incoming = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                           journalBytes=0)

        def finish_reclaim(_timeout):
            del relay.workspaces[TRANSFER_ID]
            return True

        with (patch.object(relay, "reclaim_idle"),
              patch.object(relay.capacity_changed, "wait", side_effect=finish_reclaim),
              patch.object(relay_module, "Workspace", return_value=SimpleNamespace(journal_limit=0)),
              patch.object(relay_module.shutil, "disk_usage", return_value=SimpleNamespace(free=0))):
            self.assertTrue(relay.dispatch(incoming)["opened"])
            self.assertFalse(relay.disk_status()["spaceBlocked"])
        self.assertEqual(policy.capacity_refusal.call_count, 2)

    def test_host_above_floor_does_not_charge_warm_workspaces(self):
        engine = sys.modules["member_worker_relay_engine"]
        with (patch.object(engine, "guest_memory", return_value=(4 * 1024**3, 2 * 1024**3)),
              patch.object(engine, "memory_stalled", return_value=False),
              patch.object(engine.shutil, "disk_usage", return_value=SimpleNamespace(free=60 * 1024**3)),
              patch.object(engine, "cgroup_memory", return_value=engine.MemoryAdmission.startup_reservation_bytes),
              patch.object(relay_module, "Workspace", return_value=SimpleNamespace(journal_limit=0))):
            policy = engine.MemoryAdmission(engine.SCRATCH_BYTES)
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True),
                                       memory_admission=policy)
            for identity in range(8):
                relay.workspaces[identity] = SimpleNamespace(
                    identity=identity, scratch_released=False, scratch_retirement_failure=None,
                    job=None, image_path=MagicMock(), group=None)
                relay.workspaces[identity].image_path.stat().st_blocks = engine.SCRATCH_BYTES // 512
                relay.warm[identity] = relay_module.WarmWorkspace(False, 0)
            relay.set_host_disk_low(False)
            self.assertTrue(relay.dispatch(request(
                "workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                journalBytes=450 * 1024**2))["opened"])
            self.assertEqual(len(relay.warm), 8)

    def test_host_below_floor_reclaims_idle_work_retries_and_recovers(self):
        policy = SimpleNamespace(capacity_refusal=MagicMock(return_value=None))
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True),
                                   memory_admission=policy)
        busy = SimpleNamespace(closing=False)
        relay.workspaces[REQUEST_ID] = busy
        relay.workspaces[TRANSFER_ID] = SimpleNamespace(closing=False)
        relay.warm[TRANSFER_ID] = relay_module.WarmWorkspace(False, 0)
        incoming = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                           journalBytes=0)

        def finish_reclaim(_timeout):
            del relay.workspaces[TRANSFER_ID]
            del relay.warm[TRANSFER_ID]
            return True

        relay.set_host_disk_low(True)
        with (patch.object(relay, "begin_close") as close,
              patch.object(relay.capacity_changed, "wait", side_effect=finish_reclaim) as wait,
              patch.object(relay_module, "Workspace", return_value=SimpleNamespace(journal_limit=0)) as build):
            idle = relay.workspaces[TRANSFER_ID]
            refusal = relay.dispatch(incoming)
            close.assert_called_once_with(idle)
            wait.assert_called_once()
            build.assert_not_called()
            self.assertEqual(refusal["error"], "capacity")
            self.assertEqual(refusal["workspaceOpenDiagnostic"], "admission:scratch-reserve")
            self.assertIs(relay.workspaces[REQUEST_ID], busy)
            relay.set_host_disk_low(False)
            self.assertTrue(relay.dispatch(incoming)["opened"])
            build.assert_called_once()

    def test_journal_restore_reports_full_disk_without_admitting_the_chunk(self):
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network=True))
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()), \
                patch.object(relay_module.shutil, "disk_usage", return_value=SimpleNamespace(free=4 * 1024**3)):
            journal = files_module.NativeJournalTransfer(Path(directory) / "sdk", {
                "sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": True,
            }, protocol.SCRATCH_BYTES, on_disk_exhausted=relay.mark_disk_blocked)
            with patch.object(files_module.os, "write",
                              side_effect=OSError(errno.ENOSPC, "synthetic full disk")):
                with self.assertRaises(protocol.Refused) as refusal:
                    journal.restore({"leaseId": TRANSFER_ID, "name": "events.jsonl", "offset": 0,
                                     "chunk": {"data": b"a", "totalBytes": 1, "eof": True}})
            self.assertEqual(refusal.exception.code, "storage-full")
            self.assertFalse(journal.ready())
            self.assertFalse(journal.restored)
            self.assertTrue(journal.storage_full)
            self.assertTrue(relay.disk_status()["spaceBlocked"])

    def test_near_limit_journal_seals_a_photo_and_refuses_a_second_over_budget(self):
        resources = sys.modules["member_worker_resources"]
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()):
            prior = protocol.SCRATCH_BYTES - 1024
            limit = prior + resources.NATIVE_JOURNAL_TURN_BYTES
            journal = files_module.NativeJournalTransfer(Path(directory) / "sdk", {
                "sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": False,
            }, limit)
            journal.begin()
            state = journal.root / "session-state" / WORKSPACE_ID
            (state / "workspace.yaml").write_bytes(b"fixture: true\n")
            with (state / "events.jsonl").open("wb") as events:
                events.truncate(prior)
                events.seek(prior)
                image = base64.b64encode(bytes(24 * 1024**2))
                events.write(b'{"type":"session.binary_asset","data":"' + image + b'"}\n')
            journal.seal()
            sealed = journal.manifest({"leaseId": TRANSFER_ID})
            self.assertGreater(sealed["files"][0]["bytes"], protocol.SCRATCH_BYTES)
            journal.resume_after_admission()
            with (state / "events.jsonl").open("ab") as events:
                events.truncate(limit)
            with self.assertRaises(protocol.Refused) as refusal:
                journal.seal()
            self.assertEqual(refusal.exception.code, "storage-full")
            self.assertTrue(journal.storage_full)
            self.assertFalse(journal.sealed)

    def test_journal_seal_digests_the_admitted_prefix_and_new_tail(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()):
            journal = files_module.NativeJournalTransfer(Path(directory) / "sdk", {
                "sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": False,
            })
            journal.begin()
            state = journal.root / "session-state" / WORKSPACE_ID
            (state / "workspace.yaml").write_bytes(b"fixture: true\n")
            events = state / "events.jsonl"
            old = b"x" * protocol.CHUNK_BYTES + b"\n"
            new = b"new reply\n"
            events.write_bytes(old)
            journal.seal()
            self.assertNotIn("prefix", journal.manifest({"leaseId": TRANSFER_ID})["files"][0])
            journal.resume_after_admission()
            events.write_bytes(old + new)
            journal.seal()
            result = journal.manifest({"leaseId": TRANSFER_ID})["files"][0]
            self.assertEqual(result["sha256"], hashlib.sha256(old + new).hexdigest())
            self.assertEqual(result["prefix"], {
                "bytes": len(old), "sha256": hashlib.sha256(old).hexdigest(),
                "tailSha256": hashlib.sha256(new).hexdigest(), "recordBoundary": True,
            })

    def test_foreground_open_charges_balloon_growth_during_the_memory_sample(self):
        engine = sys.modules["member_worker_relay_engine"]
        mib = 1024**2
        account_shrink = False
        inflated = 0

        def read(path):
            nonlocal inflated
            if path == Path("/proc/vmstat"):
                return f"balloon_inflate {inflated}\nballoon_deflate 0\n"
            if path == Path("/proc/meminfo"):
                if account_shrink:
                    inflated = 512 * mib // 4096
                available = 1216 if account_shrink else 1600
                return f"MemTotal: 4194304 kB\nMemAvailable: {available * 1024} kB\n"
            raise AssertionError(path)

        with (patch.object(Path, "read_text", autospec=True, side_effect=read),
              patch.object(engine, "balloon_page_size", return_value=4096),
              patch.object(engine, "memory_stalled", return_value=False),
              patch.object(engine.shutil, "disk_usage", return_value=SimpleNamespace(free=8192 * mib)),
              patch.object(relay_module, "Workspace") as workspace):
            policy = engine.MemoryAdmission(0)
            relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                       memory_admission=policy)
            self.assertTrue(relay.prepare_memory_budget(3456 * mib, 4096 * mib, 1600 * mib))
            account_shrink = True
            opening = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID)
            self.assertEqual(relay.dispatch(opening).get("workspaceOpenDiagnostic"),
                             "admission:startup-memory")
            workspace.assert_not_called()

    def test_pressure_blocks_openings_without_throttling_running_work(self):
        engine = sys.modules["member_worker_relay_engine"]
        mib = 1024**2
        total, available = 4096 * mib, 2048 * mib
        with (tempfile.TemporaryDirectory() as directory,
              patch.object(engine, "guest_memory", return_value=(total, available)) as memory,
              patch.object(engine, "memory_stalled", return_value=False) as pressure,
              patch.object(engine.shutil, "disk_usage", return_value=SimpleNamespace(free=8192 * mib))):
            group = Path(directory)
            (group / "memory.current").write_text(str(700 * mib))
            (group / "memory.high").write_text("max")
            workspace = SimpleNamespace(identity=WORKSPACE_ID, group=group)
            policy = engine.MemoryAdmission(0)
            pressure.return_value = True
            self.assertEqual(policy.capacity_refusal([workspace], {}), "memory-pressure")
            pressure.return_value = False
            memory.return_value = (total, 500 * mib)
            self.assertEqual(policy.capacity_refusal([workspace], {}), "memory-pressure")
            memory.return_value = (total, available)
            self.assertIsNone(policy.capacity_refusal([workspace], {}))
            self.assertEqual((group / "memory.high").read_text(), "max")

    def test_native_job_mounts_only_the_admitted_chat_directory(self):
        resources = sys.modules["member_worker_resources"]
        engine_module = sys.modules["member_worker_relay_engine"]
        profile_directory = "a" * 64
        binding = {"profileDirectory": profile_directory, "chatId": TRANSFER_ID}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            root.chmod(0o750)
            chat = root / "members" / profile_directory / "chats" / TRANSFER_ID
            sibling = chat.with_name(WORKSPACE_ID)
            sibling.mkdir(parents=True)
            chat.mkdir()
            engine = engine_module.Engine.__new__(engine_module.Engine)
            engine.available = True
            engine.member_files = True
            engine.native_network = "fixture"
            engine.memory_admission = None
            engine.image = "synthetic"
            engine.seccomp = Path("/seccomp")
            workspace = SimpleNamespace(name=f"grogu-relay-{WORKSPACE_ID}", closing=False,
                                        settled=False, group=root, task_custody=object(),
                                        mount=resources.GUEST_ROOT / "relay/mounts" / WORKSPACE_ID)
            launch = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                             chatWorkspace=binding)

            def container():
                job = engine_module.Job(engine, workspace, protocol.validate_request(launch),
                                        networkless=True)
                workspace.job = job
                return job._container_args()

            lstat = Path.lstat

            def virtiofs_lstat(path, *args, **kwargs):
                result = lstat(path, *args, **kwargs)
                if path == root:
                    return os.stat_result((*result[:4], 0, 0, *result[6:]))
                return result

            with (patch.object(Path, "lstat", virtiofs_lstat),
                  patch.object(engine_module, "MEMBER_FILES_MOUNT", root),
                  patch.object(resources, "MEMBER_FILES_MOUNT", root),
                  patch.object(engine_module, "browser_profile_custody", return_value="profile"),
                  patch.object(engine_module, "set_browser_task_budget")):
                args = container()
                self.assertIn("--workdir=/work", args)
                self.assertIn("--user=10001:10001", args)
                self.assertFalse(any(arg.startswith("--group-add") for arg in args))
                self.assertIn("--pids-limit=1024", args)
                self.assertIn("--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=1g,mode=1777", args)
                self.assertEqual([arg for arg in args if ",target=/work" in arg],
                                 [f"type=bind,source={workspace.mount / 'work'},target=/work",
                                  f"type=bind,source={chat},target=/work/uploads,"
                                  "readonly,bind-recursive=disabled"])
                root.chmod(0o755)
                with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                    container()
                root.chmod(0o750)
                with self.assertRaisesRegex(protocol.Refused, "invalid-request"):
                    protocol.validate_request({
                        **launch, "chatWorkspace": {**binding, "profileDirectory": "../../state"},
                    })
                chat.rmdir()
                chat.symlink_to(sibling, target_is_directory=True)
                with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                    container()
                engine.member_files = False
                with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                    container()

    def test_warm_job_survives_other_work_and_requires_readiness_and_exact_claim(self):
        engine = SimpleNamespace(available=True, native_network="fixture")
        relay = relay_module.Relay(engine,
                                   memory_admission=SimpleNamespace(capacity_refusal=lambda *a, **kw: None))
        workspace = SimpleNamespace(
            identity=WORKSPACE_ID, member_key=REQUEST_ID, job=None, closing=False,
            settled=False, file_busy=False, used_jobs=set(), last_used=time.monotonic(),
        )
        start = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID)
        claim = {**start, "op": "native.claim"}
        keepalive = request("workspace.keepalive", workspaceId=WORKSPACE_ID)

        def exchange(frame):
            return relay.dispatch({**start, "op": "native.exchange", "frame": frame})

        with patch.object(relay_module, "Workspace", return_value=workspace):
            self.assertTrue(relay.dispatch(request("workspace.open", workspaceId=WORKSPACE_ID,
                                                   memberKey=REQUEST_ID, priority="warm"))["opened"])
        foreground = SimpleNamespace(
            identity=TRANSFER_ID, member_key=REQUEST_ID, job=None, closing=False,
            settled=False, file_busy=False, used_jobs=set(),
        )
        with patch.object(relay_module, "Workspace", return_value=foreground), \
                patch.object(threading.Thread, "start"):
            self.assertTrue(relay.dispatch(request("workspace.open", workspaceId=TRANSFER_ID,
                                                   memberKey=REQUEST_ID))["opened"])
            self.assertFalse(workspace.closing)
            self.assertTrue(relay.dispatch(request(
                "workspace.executeLocal", workspaceId=TRANSFER_ID, jobId=REQUEST_ID,
                language="python", path="check.py",
            ))["accepted"])
        self.assertFalse(relay.dispatch(claim)["claimed"])
        self.assertEqual(relay.dispatch({**start, "sdkCache": TRANSFER_ID})["error"], "not-ready")
        with patch.object(threading.Thread, "start"):
            self.assertTrue(relay.dispatch({**start, "traceSdk": True})["accepted"])
        job = workspace.job
        self.assertTrue(job.warm_sdk_timing)
        job.state = "running"
        job.native_launch = tuple(job.started + elapsed for elapsed in (0.1, 0.3, 0.6))
        job.native_channel = SimpleNamespace(admitted=True, exchange=MagicMock(),
                                             connected_at=job.started + 1)
        channel = job.native_channel.exchange
        turn = {"type": "turn", "turnId": TRANSFER_ID, "model": "gpt-6-luna",
                "prompt": "synthetic", "tools": [], "traceWarmSdk": True}
        self.assertEqual(exchange(turn)["error"], "not-ready")
        channel.assert_not_called()
        channel.return_value = None
        opening = {"type": "open", "sessionId": REQUEST_ID, "model": "gpt-6-luna",
                   "github": None, "sparky": None, "prepareSdk": True}
        self.assertIsNone(exchange(opening)["frame"])
        self.assertFalse(relay.dispatch(claim)["claimed"])
        self.assertEqual(relay.dispatch(keepalive)["error"], "not-ready")

        clock = [workspace.last_used]

        def prepared(*_):
            clock[0] += 2
            return {"type": "ready", "prepareSdk": True}

        channel.side_effect = prepared
        with patch.object(time, "monotonic", side_effect=lambda: clock[0]):
            self.assertEqual(exchange(None)["frame"], {
                "type": "ready", "prepareSdk": True,
                "launchTiming": {"prepareMs": 100, "containerCreateMs": 200,
                                 "containerPidMs": 300, "peerAdmissionMs": 400},
            })
        ready_at = clock[0]
        channel.side_effect = None
        self.assertFalse(relay.dispatch({**claim, "jobId": TRANSFER_ID})["claimed"])
        self.assertFalse(relay.dispatch(claim)["claimed"])
        self.assertFalse(workspace.closing)
        foreground.job.settled = True
        with patch.object(time, "monotonic", return_value=ready_at + protocol.IDLE_SECONDS - 60):
            self.assertTrue(relay.dispatch(keepalive)["retained"])
            self.assertEqual(workspace.last_used, ready_at + protocol.IDLE_SECONDS - 60)
        with patch.object(time, "monotonic", return_value=ready_at + protocol.IDLE_SECONDS + 1):
            self.assertTrue(relay.dispatch(claim)["claimed"])
        self.assertEqual(relay.dispatch(keepalive)["error"], "invalid-request")
        self.assertFalse(relay.dispatch(claim)["claimed"])
        self.assertIsNone(exchange(turn)["frame"])

        activity = {"type": "activity", "turnId": TRANSFER_ID, "callId": REQUEST_ID,
                    "name": "bash", "status": "done", "shellExitCode": 7}
        channel.return_value = activity
        self.assertEqual(exchange(None)["frame"], activity)
        for invalid in ({**activity, "name": "view"}, {**activity, "status": "running"},
                        {**activity, "shellExitCode": True}, {**activity, "shellExitCode": 256}):
            channel.return_value = invalid
            self.assertNotIn("frame", exchange(None))

        job.native_failed = True
        job.native_channel.admitted = False
        self.assertFalse(job.status()["settled"])
        self.assertEqual(exchange(None)["error"], "execution-failed")
        self.assertEqual(relay.dispatch({
            **start, "op": "native.exchange", "jobId": TRANSFER_ID, "frame": None,
        })["error"], "not-ready")

    def test_claim_refusal_names_the_guest_state_without_consuming_the_spare(self):
        for reason in (
                "workspace-missing", "native-job-missing", "idle-expired", "not-warm",
                "not-prepared", "preempted", "job-mismatch", "workspace-retired",
                "job-cancelled", "job-settled", "job-expired", "engine-unavailable", "channel-unavailable",
                "conflicting-job"):
            with self.subTest(reason=reason):
                engine = SimpleNamespace(available=True, native_network="fixture")
                relay = relay_module.Relay(engine)
                now = 1000
                workspace = SimpleNamespace(
                    identity=WORKSPACE_ID, member_key=REQUEST_ID, closing=False,
                    settled=False, last_used=now - 77,
                )
                start = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID)
                with patch.object(time, "monotonic", return_value=now - 78):
                    job = relay_module.Job(engine, workspace, start, networkless=True)
                workspace.job = job
                job.native_channel = SimpleNamespace(admitted=True)
                relay.workspaces[WORKSPACE_ID] = workspace
                spare = relay_module.WarmWorkspace(False, now - 80, sdk_ready=True)
                relay.warm[WORKSPACE_ID] = spare
                claim = {**start, "op": "native.claim"}
                if reason == "workspace-missing":
                    del relay.workspaces[WORKSPACE_ID]
                elif reason == "native-job-missing":
                    workspace.job = None
                elif reason == "idle-expired":
                    workspace.last_used = now - protocol.IDLE_SECONDS
                elif reason == "not-warm":
                    del relay.warm[WORKSPACE_ID]
                elif reason == "not-prepared":
                    spare.sdk_ready = False
                elif reason == "preempted":
                    spare.preempted = True
                    workspace.closing = True
                elif reason == "job-mismatch":
                    claim["jobId"] = TRANSFER_ID
                elif reason == "workspace-retired":
                    workspace.closing = True
                elif reason == "job-cancelled":
                    job.cancel.set()
                elif reason == "job-settled":
                    job.settled = True
                elif reason == "engine-unavailable":
                    engine = MagicMock(native_network="fixture")
                    type(engine).available = PropertyMock(side_effect=[True, False])
                    relay.engine = job.engine = engine
                elif reason == "job-expired":
                    job.native_channel.admitted = False
                elif reason == "channel-unavailable":
                    job.started = now - 1
                    job.native_channel = None
                elif reason == "conflicting-job":
                    relay.workspaces[TRANSFER_ID] = SimpleNamespace(
                        identity=TRANSFER_ID, member_key=REQUEST_ID,
                        job=SimpleNamespace(
                            request={"op": "workspace.executeLocal"},
                            status=lambda: {"settled": False}, cleanup_failure=None,
                        ),
                    )
                with patch.object(time, "monotonic", return_value=now):
                    self.assertEqual(relay.dispatch(claim), {
                        **claim, "claimed": False, "refusal": reason,
                    })
                if reason != "not-warm":
                    self.assertIs(relay.warm.get(WORKSPACE_ID), spare)

    def test_warm_journal_claims_fresh_or_restored_state_once(self):
        for restore in (False, True):
            with self.subTest(restore=restore):
                self._assert_warm_journal_claim(restore)

    def _assert_warm_journal_claim(self, restore):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(files_module, "UID", os.getuid()), \
                patch.object(files_module, "GID", os.getgid()), \
                patch.object(threading.Thread, "start"):
            mount = Path(temp)
            (mount / "stage").mkdir()
            engine = SimpleNamespace(available=True, native_network="fixture")
            relay = relay_module.Relay(engine, memory_admission=SimpleNamespace(capacity_refusal=lambda *a, **kw: None))
            workspace = SimpleNamespace(
                identity=WORKSPACE_ID, member_key=REQUEST_ID, mount=mount, job=None,
                closing=False, settled=False, file_busy=False, used_jobs=set(),
                journal_limit=protocol.SCRATCH_BYTES,
                last_used=time.monotonic(),
            )
            with patch.object(relay_module, "Workspace", return_value=workspace):
                self.assertTrue(relay.dispatch(request("workspace.open", workspaceId=WORKSPACE_ID,
                                                       memberKey=REQUEST_ID, priority="warm"))["opened"])
            scope = {"workspaceId": WORKSPACE_ID, "jobId": REQUEST_ID}
            journal = {"sessionId": WORKSPACE_ID, "leaseId": TRANSFER_ID, "restore": restore}
            self.assertTrue(relay.dispatch(request(
                "native.start", **scope, journal=journal,
            ))["accepted"])
            self.assertFalse(relay.dispatch(request("native.claim", **scope))["claimed"])
            job = workspace.job
            job.state = "running"
            channel = MagicMock(side_effect=[
                {"type": "ready", "prepareSdk": True, "retainedState": True},
                None,
            ])
            job.native_channel = SimpleNamespace(admitted=True, exchange=channel)
            opening = {"type": "open", "sessionId": WORKSPACE_ID, "model": "gpt-6-luna",
                       "github": {"kind": "member-oauth", "token": "gho_synthetic"},
                       "alternateGithub": {"kind": "delegated-copilot", "token": "github_pat_synthetic"},
                       "sparky": None, "prepareSdk": True}
            for name in ("events.jsonl", "workspace.yaml"):
                chunk = {"data": b"abc", "totalBytes": 3, "eof": True}
                restore_request = request("native.journal.restore", **scope, leaseId=TRANSFER_ID,
                                          offset=0, name=name, chunk=chunk)
                self.assertEqual(relay.dispatch({**restore_request, "leaseId": WORKSPACE_ID})["error"],
                                 "not-ready")
                restored = relay.dispatch(restore_request)
                if restore:
                    self.assertEqual(restored["nextOffset"], 3)
                else:
                    self.assertEqual(restored["error"], "not-ready")
            self.assertTrue(job.journal_ready.is_set())
            job.journal.begin()
            turn = {"type": "turn", "turnId": TRANSFER_ID, "model": "gpt-6-luna", "prompt": "fixture",
                    "tools": [], "clientTurnId": TRANSFER_ID}
            if not restore:
                turn["commitFirstMessage"] = True
            self.assertEqual(relay.dispatch(request("native.exchange", **scope,
                                                    frame={**opening, "sessionId": REQUEST_ID}))["error"],
                             "not-ready")
            self.assertEqual(relay.dispatch(request("native.exchange", **scope,
                                                    frame=opening))["frame"]["type"], "ready")
            self.assertEqual(relay.dispatch(request("native.exchange", **scope, frame=turn))["error"],
                             "not-ready")
            self.assertTrue(relay.dispatch(request("native.claim", **scope))["claimed"])
            self.assertFalse(relay.dispatch(request("native.claim", **scope))["claimed"])
            self.assertEqual(relay.dispatch(request("native.exchange", **scope, frame=opening))["error"],
                             "not-ready")
            self.assertIsNone(relay.dispatch(request("native.exchange", **scope, frame=turn))["frame"])

    def test_native_channel_distinguishes_worker_exit_from_truncated_frame(self):
        ipc = sys.modules["member_worker_relay_ipc"]
        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            root = Path(directory)
            (root / "relay/channels").mkdir(parents=True)
            job = SimpleNamespace(identity=REQUEST_ID)
            with patch.object(ipc, "GUEST_ROOT", root), patch.object(os, "chown"):
                channel = ipc.NativeJobChannel(job)
            process, marker = socket.socketpair()
            channel.pidfd = process.detach()
            try:
                for payload, reason in ((b"", "execution-failed"), (b"\x00", "truncated_frame")):
                    with self.subTest(reason=reason):
                        client, worker = socket.socketpair()
                        with client, worker:
                            channel.connection = client
                            worker.sendall(payload)
                            worker.shutdown(socket.SHUT_WR)
                            with self.assertRaisesRegex(protocol.Refused, f"^{reason}$"):
                                channel.exchange(None, time.monotonic() + 1)
            finally:
                channel.connection = None
                marker.close()
                channel.settle()

    def test_resident_native_job_requires_claim_and_yields_only_while_idle(self):
        engine = SimpleNamespace(available=True, native_network="fixture")
        policy = SimpleNamespace(capacity_refusal=MagicMock(return_value=None))
        relay = relay_module.Relay(engine, memory_admission=policy,
                                   sdk_idle=MagicMock())
        workspace = SimpleNamespace(identity=WORKSPACE_ID, member_key=REQUEST_ID, job=None,
                                    closing=False, settled=False, file_busy=False, used_jobs=set())
        start = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID)
        claim = {**start, "op": "native.claim"}
        turn = {"type": "turn", "turnId": TRANSFER_ID, "model": "gpt-6-luna",
                "prompt": "synthetic", "tools": []}

        def exchange(frame):
            return relay.dispatch({**start, "op": "native.exchange", "frame": frame})

        with patch.object(relay_module, "Workspace", return_value=workspace):
            self.assertTrue(relay.dispatch(request("workspace.open", workspaceId=WORKSPACE_ID,
                                                   memberKey=REQUEST_ID))["opened"])
        with patch.object(threading.Thread, "start"):
            self.assertTrue(relay.dispatch(start)["accepted"])
        job = workspace.job
        job.state = "running"
        channel = MagicMock()
        job.native_launch = tuple(job.started + elapsed for elapsed in (0.1, 0.3, 0.6))
        job.native_channel = SimpleNamespace(admitted=True, exchange=channel,
                                             connected_at=job.started + 1)
        opening = {"type": "open", "sessionId": REQUEST_ID, "model": "gpt-6-luna",
                   "github": None, "sparky": None}
        channel.return_value = {"type": "ready"}
        self.assertEqual(exchange(opening)["frame"], {
            "type": "ready",
            "launchTiming": {"prepareMs": 100, "containerCreateMs": 200,
                             "containerPidMs": 300, "peerAdmissionMs": 400},
        })
        park = {"type": "park", "turnId": TRANSFER_ID, "resident": True}
        receipt = {"type": "parked", "turnId": TRANSFER_ID}
        channel.side_effect = [None, receipt, None, receipt]
        self.assertIsNone(exchange(park)["frame"])
        self.assertFalse(relay.dispatch(claim)["claimed"])
        self.assertEqual(exchange(turn)["error"], "not-ready")
        self.assertEqual(exchange(None)["frame"], receipt)
        self.assertFalse(relay.dispatch({**claim, "jobId": TRANSFER_ID})["claimed"])
        self.assertEqual(exchange(turn)["error"], "not-ready")

        script_workspace = SimpleNamespace(
            identity=REQUEST_ID, member_key=REQUEST_ID, job=None, closing=False,
            settled=False, file_busy=False, used_jobs=set(),
        )
        with patch.object(relay_module, "Workspace", return_value=script_workspace), \
                patch.object(threading.Thread, "start"):
            self.assertTrue(relay.dispatch(request("workspace.open", workspaceId=REQUEST_ID,
                                                   memberKey=REQUEST_ID))["opened"])
            self.assertTrue(relay.dispatch(request(
                "workspace.executeLocal", workspaceId=REQUEST_ID, jobId=REQUEST_ID,
                language="python", path="check.py",
            ))["accepted"])
        self.assertFalse(relay.dispatch(claim)["claimed"])
        script_workspace.job.settled = True
        self.assertTrue(relay.dispatch(claim)["claimed"])
        self.assertFalse(relay.dispatch(claim)["claimed"])
        self.assertIsNone(exchange(turn)["frame"])

        policy.capacity_refusal.return_value = "memory-pressure"
        foreground = request("workspace.open", workspaceId=TRANSFER_ID, memberKey=REQUEST_ID)
        with patch.object(relay, "close_workspace") as cleanup, patch.object(threading.Thread, "start"):
            self.assertEqual(relay.dispatch(foreground)["error"], "capacity")
            self.assertFalse(workspace.closing)
            self.assertEqual(exchange(park)["frame"], receipt)
            self.assertEqual(relay.dispatch(foreground)["error"], "capacity")
            self.assertTrue(workspace.closing)
            self.assertFalse(relay.dispatch(claim)["claimed"])
            self.assertIs(relay.workspaces[WORKSPACE_ID], workspace)
            cleanup.assert_not_called()

    def test_pressure_reclaims_warm_before_least_recent_idle_resident(self):
        for cleanup_fails in (False, True):
            with self.subTest(cleanup_fails=cleanup_fails):
                engine_class = sys.modules["member_worker_relay_engine"].Engine
                with patch.object(engine_class, "admit", return_value=None):
                    engine = engine_class(None, None, None)
                engine.available = True
                policy = SimpleNamespace(reclaiming=True, sample=MagicMock())
                relay = relay_module.Relay(engine, memory_admission=policy, sdk_idle=MagicMock())
                # Whole seconds keep now + 1 + 1 == now + 2 exact when the clock starts near zero.
                now = float(int(time.monotonic()))

                def workspace(identity, last_used, parked=None):
                    job = None if parked is None else SimpleNamespace(
                        identity=REQUEST_ID, sdk_park_resident=parked, sdk_parked=parked,
                        journal_close_requested=False,
                        cancel=threading.Event(), request_cancel=MagicMock(),
                        wait_for_settlement=MagicMock(return_value=True),
                        status=MagicMock(return_value={"settled": False}), cleanup_failure=None,
                    )
                    return SimpleNamespace(identity=identity, last_used=last_used, job=job,
                                           closing=False, settled=False, file_busy=False,
                                           close=MagicMock())

                warm = workspace("warm", now)
                older_chat = workspace("older-chat", now - 1)
                draft = workspace("draft", now - 10)
                newest = workspace("newest", now - 2, parked=True)
                oldest = workspace(WORKSPACE_ID, now - 3, parked=True)
                active = workspace("active", now - 4, parked=False)
                relay.workspaces = {
                    entry.identity: entry for entry in (newest, oldest, active, warm, older_chat, draft)
                }
                relay.warm = {
                    warm.identity: relay_module.WarmWorkspace(True, now - 20),
                    older_chat.identity: relay_module.WarmWorkspace(True, now - 10),
                    draft.identity: relay_module.WarmWorkspace(False, now - 30),
                    "constructing": relay_module.WarmWorkspace(True, now - 35),
                }
                relay.opening["constructing"] = protocol.SCRATCH_BYTES

                with patch.object(threading.Thread, "start") as cleanup:
                    self.assertFalse(relay.dispatch(request(
                        "workspace.status", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                    ))["settled"])
                    relay.expire(now)
                    self.assertTrue(older_chat.closing)
                    self.assertFalse(warm.closing)
                    self.assertFalse(draft.closing)
                    self.assertFalse(oldest.closing)
                    relay.expire(now + 1)
                    cleanup.assert_called_once()
                    self.assertIn(older_chat.identity, relay.workspaces)

                    if cleanup_fails:
                        older_chat.close.side_effect = OSError("synthetic teardown failure")
                        with self.assertLogs(relay_module.LOG, level="ERROR"):
                            relay.close_workspace(older_chat)
                        self.assertFalse(engine.available)
                        self.assertEqual(engine.failure, "engine-workspace-cleanup")
                    else:
                        relay.close_workspace(older_chat)
                        self.assertNotIn(older_chat.identity, relay.workspaces)
                        relay.expire(now + 2)
                        self.assertTrue(warm.closing)
                        relay.close_workspace(warm)
                    policy.reclaiming = False
                    relay.expire(now + 2)
                    self.assertFalse(oldest.closing)
                    policy.reclaiming = True
                    relay.expire(now + 3)
                    self.assertEqual(oldest.closing, not cleanup_fails)
                    self.assertFalse(newest.closing)
                    self.assertFalse(active.closing)
                    self.assertFalse(draft.closing)
                    self.assertEqual(cleanup.call_count, 1 if cleanup_fails else 3)
                    if not cleanup_fails:
                        relay.close_workspace(oldest)
                        relay.expire(now + 4)
                        self.assertTrue(newest.closing)
                        relay.close_workspace(newest)
                        relay.expire(now + 5)
                        self.assertTrue(draft.closing)
                        self.assertFalse(active.closing)
                        self.assertFalse(relay.warm["constructing"].preempted)
                        relay.close_workspace(draft)
                        relay.expire(now + 6)
                        self.assertTrue(relay.warm["constructing"].preempted)

    def test_foreground_reclaims_warm_only_when_admission_needs_capacity(self):
        observed = MagicMock(side_effect=[None, None, "memory-pressure", "memory-pressure"])
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                   memory_admission=SimpleNamespace(capacity_refusal=observed))
        warm = SimpleNamespace(identity=WORKSPACE_ID, job=None, closing=False, settled=False)
        foreground = SimpleNamespace(identity=TRANSFER_ID, job=None, closing=False, settled=False)
        opening = request("workspace.open", workspaceId=WORKSPACE_ID,
                          memberKey=REQUEST_ID, priority="warm")
        send = request("workspace.open", workspaceId=TRANSFER_ID, memberKey=REQUEST_ID)
        with (patch.object(relay_module, "Workspace", side_effect=[warm, foreground]),
              patch.object(relay.capacity_changed, "wait", return_value=False),
              patch.object(threading.Thread, "start") as start_cleanup):
            self.assertTrue(relay.dispatch(opening)["opened"])
            self.assertTrue(relay.dispatch(send)["opened"])
            self.assertFalse(warm.closing)
            self.assertFalse(foreground.closing)
            self.assertEqual(relay.dispatch({**send, "workspaceId": REQUEST_ID})["error"], "capacity")
            self.assertTrue(warm.closing)
            start_cleanup.assert_called_once()
            self.assertIn(warm, tuple(observed.call_args.args[0]))

    def test_member_keeps_multiple_warm_chats_and_a_spare_without_pressure(self):
        policy = SimpleNamespace(capacity_refusal=MagicMock(return_value=None))
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                   memory_admission=policy)
        foreground_id = "44444444-4444-4444-8444-444444444444"
        another_workspace = "66666666-6666-4666-8666-666666666666"
        first = SimpleNamespace(identity=WORKSPACE_ID, job=None, closing=False)
        second = SimpleNamespace(identity=TRANSFER_ID, job=None, closing=False)
        another = SimpleNamespace(identity=another_workspace, job=None, closing=False)
        foreground = SimpleNamespace(identity=foreground_id, job=None, closing=False)
        opening = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                          priority="warm")
        second_hint = {**opening, "priority": "chat-warm", "workspaceId": TRANSFER_ID}
        send = request("workspace.open", workspaceId=foreground_id, memberKey=REQUEST_ID)
        with (patch.object(relay_module, "Workspace", side_effect=[first, second, another, foreground]),
              patch.object(threading.Thread, "start") as cleanup):
            self.assertTrue(relay.dispatch(opening)["opened"])
            self.assertTrue(relay.dispatch(second_hint)["opened"])
            third_hint = {**second_hint, "workspaceId": another_workspace}
            self.assertTrue(relay.dispatch(third_hint)["opened"])
            self.assertTrue(relay.dispatch(send)["opened"])
            self.assertFalse(first.closing)
            self.assertFalse(second.closing)
            self.assertFalse(another.closing)
            cleanup.assert_not_called()

    def test_foreground_open_keeps_constructing_spare_when_capacity_allows(self):
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                   memory_admission=SimpleNamespace(capacity_refusal=lambda *a, **kw: None))
        warm = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                       priority="warm")
        send = request("workspace.open", workspaceId=TRANSFER_ID, memberKey=REQUEST_ID)
        next_warm = {**warm, "workspaceId": REQUEST_ID}
        overflow = {**warm, "workspaceId": "44444444-4444-4444-8444-444444444444"}

        def workspace(identity, _):
            if identity == WORKSPACE_ID:
                self.assertTrue(relay.dispatch(send)["opened"])
                self.assertTrue(relay.dispatch(next_warm)["opened"])
                self.assertEqual(relay.dispatch(overflow)["error"], "capacity")
            return SimpleNamespace(identity=identity, job=None, closing=False)

        with (patch.object(relay_module, "MAX_WORKSPACE_CUSTODY", 4),
              patch.object(relay_module, "Workspace", side_effect=workspace),
              patch.object(threading.Thread, "start")):
            self.assertTrue(relay.dispatch(warm)["opened"])
            self.assertEqual(relay.dispatch(overflow)["error"], "capacity")

    def test_warm_admission_reclaims_one_reopened_workspace_then_rechecks(self):
        for pressure in ("custody", "startup-memory", "memory-shrink", "no-reopened"):
            for priority in ("warm", "chat-warm"):
                with self.subTest(pressure=pressure, priority=priority):
                    now = time.monotonic()
                    older_id = "44444444-4444-4444-8444-444444444444"
                    closed = []
                    opened = {}

                    def workspace(identity, _):
                        entry = SimpleNamespace(
                            identity=identity, job=None, closing=False, last_used=now,
                            close=lambda: closed.append(identity))
                        opened[identity] = entry
                        return entry

                    def capacity(held, _opening, **_kwargs):
                        if len(list(held)) >= 3 and pressure in ("startup-memory", "memory-shrink"):
                            return pressure

                    relay = relay_module.Relay(
                        SimpleNamespace(available=True, native_network="fixture"),
                        memory_admission=SimpleNamespace(capacity_refusal=capacity))
                    hint = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID)
                    reopened = "warm" if pressure == "no-reopened" else "chat-warm"
                    limit = 4 if pressure in ("custody", "no-reopened") else 16
                    with (patch.object(relay_module, "MAX_WORKSPACE_CUSTODY", limit),
                          patch.object(relay_module, "Workspace", side_effect=workspace)):
                        self.assertTrue(relay.dispatch({**hint, "priority": "warm"})["opened"])
                        self.assertTrue(relay.dispatch({
                            **hint, "workspaceId": TRANSFER_ID, "priority": reopened,
                        })["opened"])
                        third = {**hint, "workspaceId": older_id}
                        if pressure != "no-reopened":
                            third["priority"] = reopened
                        self.assertTrue(relay.dispatch(third)["opened"])
                        opened[older_id].last_used = now - 1
                        reply = relay.dispatch({
                            **hint, "workspaceId": REQUEST_ID, "priority": priority,
                        })
                        if pressure in ("no-reopened", "memory-shrink"):
                            self.assertEqual(reply.get("error"), "capacity")
                            self.assertEqual(closed, [])
                        else:
                            self.assertTrue(reply.get("opened"), reply)
                            self.assertEqual(closed, [older_id])

    def test_foreground_open_waits_for_reclaimed_workspace_on_the_same_exchange(self):
        teardown_started = threading.Event()
        teardown_can_finish = threading.Event()
        result = []
        engine = SimpleNamespace(available=True, native_network="fixture")
        policy = SimpleNamespace(
            capacity_refusal=lambda held, _opening, **_kwargs: "memory-pressure" if list(held) else None)
        relay = relay_module.Relay(engine, memory_admission=policy)

        def tear_down():
            teardown_started.set()
            if not teardown_can_finish.wait(2):
                raise OSError("synthetic teardown did not finish")

        warm = SimpleNamespace(identity=WORKSPACE_ID, job=None, closing=False, close=tear_down)
        foreground = SimpleNamespace(identity=TRANSFER_ID, job=None, closing=False)
        warm_request = request("workspace.open", workspaceId=WORKSPACE_ID,
                               memberKey=REQUEST_ID, priority="warm")
        send = request("workspace.open", workspaceId=TRANSFER_ID, memberKey=REQUEST_ID)
        exchange = threading.Thread(target=lambda: result.append(relay.dispatch(send)))

        with patch.object(relay_module, "Workspace", side_effect=[warm, foreground]):
            self.assertTrue(relay.dispatch(warm_request)["opened"])
            exchange.start()
            try:
                self.assertTrue(teardown_started.wait(2))
                with relay.lock:
                    self.assertIn(WORKSPACE_ID, relay.workspaces)
                    self.assertNotIn(TRANSFER_ID, relay.opening)
            finally:
                teardown_can_finish.set()
                exchange.join(2)
            self.assertFalse(exchange.is_alive())
            self.assertTrue(result and result[0].get("opened"), result)
            self.assertNotIn(WORKSPACE_ID, relay.workspaces)
            self.assertIs(relay.workspaces[TRANSFER_ID], foreground)

    def test_pressure_preempts_warm_construction_only_after_a_valid_sample(self):
        engine = SimpleNamespace(available=True, native_network="fixture")
        sample = MagicMock(side_effect=[OSError("synthetic PSI read failure"), None])
        policy = SimpleNamespace(capacity_refusal=lambda *args, **kwargs: None, reclaiming=True,
                                 sample=sample)
        relay = relay_module.Relay(engine, memory_admission=policy)
        warm = SimpleNamespace(identity=WORKSPACE_ID, job=None, closing=False)
        opening = request("workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
                          priority="warm")

        def construct(*_):
            now = time.monotonic()
            with self.assertLogs(relay_module.LOG, level="WARNING"):
                relay.expire(now)
            self.assertFalse(relay.warm[WORKSPACE_ID].preempted)
            relay.expire(now + 1)
            return warm

        with (patch.object(relay_module, "Workspace", side_effect=construct),
              patch.object(threading.Thread, "start") as cleanup):
            self.assertEqual(relay.dispatch(opening)["error"], "not-ready")
            cleanup.assert_called_once()
            self.assertTrue(warm.closing)
            self.assertIs(relay.workspaces[WORKSPACE_ID], warm)

    def test_native_cache_miss_does_not_consume_the_workspace(self):
        engine = sys.modules["member_worker_relay_engine"]
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                   sdk_idle=engine.IdleSdkState(Path("/unused")))
        workspace = SimpleNamespace(member_key=REQUEST_ID, job=None, closing=False,
                                    file_busy=False, used_jobs=set())
        relay.workspaces[WORKSPACE_ID] = workspace
        start = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID)
        thread = MagicMock()
        with patch.object(relay_module, "Job", return_value=SimpleNamespace(thread=thread)):
            self.assertEqual(relay.dispatch({**start, "sdkCache": TRANSFER_ID})["error"], "not-found")
            thread.start.assert_not_called()
            self.assertTrue(relay.dispatch(start)["accepted"])
            thread.start.assert_called_once()

    def test_warm_workspace_can_seed_but_not_resume_retained_state(self):
        relay = relay_module.Relay(SimpleNamespace(available=True, native_network="fixture"),
                                   sdk_idle=MagicMock(),
                                   memory_admission=SimpleNamespace(capacity_refusal=lambda *a, **kw: None))
        workspace = SimpleNamespace(identity=WORKSPACE_ID, member_key=REQUEST_ID, job=None,
                                    closing=False, file_busy=False, used_jobs=set(),
                                    last_used=time.monotonic())
        start = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID)
        with (patch.object(relay_module, "Workspace", return_value=workspace),
              patch.object(threading.Thread, "start")):
            self.assertTrue(relay.dispatch(request("workspace.open", workspaceId=WORKSPACE_ID,
                                                   memberKey=REQUEST_ID, priority="warm"))["opened"])
            self.assertEqual(relay.dispatch({**start, "sdkCache": TRANSFER_ID})["error"], "not-ready")
            self.assertTrue(relay.dispatch({**start, "sdkCache": "seed"})["accepted"])
        relay.sdk_idle.take.assert_not_called()

    def test_native_sdk_timing_is_opt_in_at_launch_only(self):
        start = request("native.start", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                        traceSdk=True)
        self.assertEqual(protocol.validate_request(start), start)
        for invalid in ({**start, "traceSdk": False}, {**start, "traceSdk": 1},
                        {**start, "op": "workspace.status"}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request(invalid)

    def test_native_sdk_prepare_requires_literal_true_on_open(self):
        opening = {"type": "open", "sessionId": REQUEST_ID, "model": "gpt-6-luna",
                   "github": None, "sparky": None, "prepareSdk": True}
        preflight = request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                            frame=opening)
        self.assertEqual(protocol.validate_request(preflight), preflight)
        for frame in ({**opening, "prepareSdk": False}, {**opening, "prepareSdk": 1},
                      {**opening, "prepareSdk": None}, {"type": "close", "prepareSdk": True}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**preflight, "frame": frame})

    def test_history_compaction_frames_validate_editor_open_and_operation_ids(self):
        opening = {"type": "open", "sessionId": REQUEST_ID, "model": "sparky/fixture",
                   "github": None, "sparky": {"model": "fixture"},
                   "historyOnly": True, "historyCompaction": True}
        compact = {"type": "historyCompact", "turnId": TRANSFER_ID}
        copilot_opening = {**opening, "model": "gpt-6-luna", "sparky": None,
                           "github": {"kind": "delegated-copilot", "token": "github_pat_fixture"}}
        chunk = {"type": "historyImportChunk", "turnId": TRANSFER_ID,
                 "data": "Zw==", "last": True}
        result = {"type": "historyImport", "turnId": TRANSFER_ID, "text": "fixture",
                  "message": {"role": "tool", "phase": "complete", "sourceTurnId": REQUEST_ID,
                              "toolCallId": "fixture-history-call", "success": True}}

        def envelope(frame):
            return request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                           frame=frame)

        for frame in (opening, copilot_opening, compact, chunk, result):
            self.assertEqual(protocol.validate_request(envelope(frame)), envelope(frame))
        for frame in ({**opening, "historyOnly": False}, {**opening, "sparky": None},
                      {**opening, "github": copilot_opening["github"]},
                      {**compact, "turnId": "unbound"}, {**chunk, "last": 1},
                      {**result, "message": {**result["message"], "success": 1}}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request(envelope(frame))

    def test_native_true_flags_are_only_valid_on_a_turn(self):
        for flag in ("traceWarmSdk", "recordModelCalls", "finalAnswerOnly"):
            turn = {"type": "turn", "turnId": REQUEST_ID, "model": "gpt-6-luna",
                    "prompt": "Answer.", "tools": [], flag: True}
            send = request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                           frame=turn)
            self.assertEqual(protocol.validate_request(send), send)
            for frame in ({**turn, flag: False}, {**turn, flag: 1}, {**turn, flag: None},
                          {"type": "close", flag: True}):
                with self.assertRaises(protocol.Refused):
                    protocol.validate_request({**send, "frame": frame})

    def test_native_context_tier_is_closed_and_exclusive(self):
        turn = {"type": "turn", "turnId": REQUEST_ID, "model": "claude-haiku-5.5",
                "prompt": "Answer.", "tools": []}
        send = request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                       frame=turn)
        for tier in ("default", "long_context"):
            valid = {**send, "frame": {**turn, "contextTier": tier}}
            self.assertEqual(protocol.validate_request(valid), valid)
        for frame in ({**turn, "contextTier": "other"},
                      {**turn, "contextTier": "default", "contextSize": 100000},
                      {"type": "close", "contextTier": "default"}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**send, "frame": frame})

    def test_automation_compaction_is_only_valid_on_a_sparky_turn(self):
        turn = {"type": "turn", "turnId": REQUEST_ID, "model": "sparky/fixture",
                "prompt": "Answer.", "tools": [], "compactAutomation": True}
        send = request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                       frame=turn)
        self.assertEqual(protocol.validate_request(send), send)
        for frame in ({**turn, "model": "gpt-6-luna"}, {**turn, "model": 1},
                      {**turn, "compactAutomation": False},
                      {"type": "close", "compactAutomation": True}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**send, "frame": frame})

    def test_automation_preload_is_a_turn_only_bundled_skill(self):
        turn = {"type": "turn", "turnId": REQUEST_ID, "model": "gpt-6-luna",
                "prompt": "Set up an automation.", "tools": [], "preloadSkill": "automations"}
        send = request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                       frame=turn)
        self.assertEqual(protocol.validate_request(send), send)
        for frame in ({**turn, "preloadSkill": "travel"},
                      {"type": "close", "preloadSkill": "automations"}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**send, "frame": frame})

    def test_native_sparky_idle_is_a_bound_terminal_frame(self):
        frame = {"type": "sparkyResponse", "turnId": REQUEST_ID, "requestId": TRANSFER_ID,
                 "phase": "idle"}
        exchange = request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                           frame=frame)
        self.assertEqual(protocol.validate_request(exchange), exchange)
        disconnect = {**exchange, "frame": {**frame, "phase": "disconnect"}}
        self.assertEqual(protocol.validate_request(disconnect), disconnect)
        for invalid in ({**frame, "turnId": "invalid"}, {**frame, "requestId": "invalid"},
                        {**frame, "data": "e30="}, {**frame, "status": 504}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**exchange, "frame": invalid})

    def test_native_seats_frames_bind_turn_and_request(self):
        turn = {"type": "turn", "turnId": REQUEST_ID, "model": "gpt-6-luna",
                "prompt": "Answer.", "tools": [], "seatsAero": True}
        reply = {"type": "seatsResponse", "turnId": REQUEST_ID, "requestId": TRANSFER_ID,
                 "status": 200, "contentType": "application/json", "data": "e30="}
        binding = {key: reply[key] for key in ("type", "turnId", "requestId")}
        def exchange(frame):
            return request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                           frame=frame)
        for frame in (turn, {**turn, "loadedPlugins": [{"plugin": "travel", "skill": "award-flights"}]},
                      reply, {**reply, "status": 502},
                      {**binding, "phase": "status", "status": 200},
                      {**binding, "phase": "data", "data": "e30="},
                      {**binding, "phase": "end"}, {**binding, "phase": "error"}):
            protocol.validate_request(exchange(frame))
        for frame in ({**turn, "seatsAero": 1}, {**turn, "loadedPlugins": True},
                      {**turn, "loadedPlugins": [{"plugin": "travel", "skill": "../award-flights"}]},
                      {**reply, "requestId": "bad-id"},
                      {**reply, "data": ""}, {**reply, "authorization": "unexpected"},
                      {**reply, "phase": "status"}, {**binding, "phase": "data", "data": ""},
                      {**binding, "phase": "status", "status": 200, "sessionId": "\ud800"},
                      {**binding, "phase": "end", "status": 200}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request(exchange(frame))

    def test_native_reply_continuation_requires_a_turn_bound_model_selection(self):
        selection = {
            "model": "gpt-6-luna",
            "github": {"kind": "delegated-copilot", "token": "github_pat_synthetic"},
        }
        frame = {"type": "continueSettledTurn", "turnId": REQUEST_ID, "selection": selection}

        def exchange(frame):
            return request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                           frame=frame)

        for valid in (frame, {**frame, "selection": {**selection, "automationReply": "decide"}},
                      {**frame, "selection": {**selection, "automationReply": "post"}},
                      {**frame, "selection": {**selection, "resumeAutomation": True, "automationReply": "post"}},
                      {**frame, "selection": {**selection, "model": "claude-haiku-5.5", "resumeAutomation": True}},
                      {**frame, "selection": None}):
            self.assertEqual(protocol.validate_request(exchange(valid)), exchange(valid))
        for invalid in (
            {**frame, "turnId": "unbound"},
            {**frame, "selection": {**selection, "model": "invalid model"}},
            {**frame, "selection": {**selection, "github": None}},
            {**frame, "selection": {**selection, "automationReply": "research"}},
            {**frame, "selection": {**selection, "resumeAutomation": False}},
            {**frame, "selection": {**selection, "resumeAutomation": 1}},
            {**frame, "prompt": "unexpected replay"},
        ):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request(exchange(invalid))

    def test_native_turn_may_carry_an_admitted_copilot_credential(self):
        turn = {"type": "turn", "turnId": REQUEST_ID, "model": "claude-haiku-5.5", "prompt": "Hi",
                "tools": [], "github": {"kind": "delegated-copilot", "token": "github_pat_synthetic"}}

        def exchange(frame):
            return request("native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID,
                           frame=frame)

        for valid in (turn, {**turn, "github": {"kind": "member-oauth", "token": "gho_synthetic"}}):
            self.assertEqual(protocol.validate_request(exchange(valid)), exchange(valid))
        for github in (None, {"kind": "member-oauth", "token": "github_pat_synthetic"},
                       {"kind": "delegated-copilot", "token": "github_pat_synthetic", "extra": 1},
                       {"kind": "delegated-copilot", "token": "github_pat_" + "a" * 512}):
            with self.subTest(github=github), self.assertRaises(protocol.Refused):
                protocol.validate_request(exchange({**turn, "github": github}))

    def test_native_readiness_requires_the_admitted_job_network(self):
        probe = request("readiness.native")
        for network, available in ((None, True), ("grogu-native-jobs", False),
                                   ("grogu-native-jobs", True)):
            with self.subTest(network=network, available=available):
                relay = relay_module.Relay(SimpleNamespace(native_network=network, available=available))
                expected = {"ready": True, "contextTiers": True} if network and available else {"error": "not-ready"}
                self.assertEqual(relay.dispatch(probe), {**probe, **expected})

    def test_same_member_inference_can_fill_both_worker_slots_beside_one_ordinary_script(self):
        for first, second, accepted in (
            ("native.start", "native.start", True),
            ("native.start", "workspace.executeLocal", False),
            ("workspace.executeLocal", "native.start", False),
            ("native.start", "workspace.execute", True),
            ("workspace.execute", "native.start", False),
        ):
            with self.subTest(first=first, second=second):
                relay = relay_module.Relay(SimpleNamespace(
                    available=True, native_network="grogu-native-jobs"))

                def workspace(identity, member_key):
                    return SimpleNamespace(identity=identity, member_key=member_key, job=None,
                                           closing=False, file_busy=False, used_jobs=set())

                def job(_engine, _workspace, frame, **_options):
                    return SimpleNamespace(
                        request=frame, thread=MagicMock(), status=lambda: {"settled": False},
                        cleanup_failure=None,
                    )

                def start(op, identity):
                    if op in ("workspace.execute", "workspace.executeLocal"):
                        return request(op, workspaceId=identity, jobId=REQUEST_ID,
                                       language="python", path="check.py")
                    return request(op, workspaceId=identity, jobId=REQUEST_ID)

                with patch.object(relay_module, "Workspace", side_effect=workspace), \
                        patch.object(relay_module, "Job", side_effect=job) as launch:
                    for identity in (WORKSPACE_ID, TRANSFER_ID):
                        self.assertTrue(relay.dispatch(request(
                            "workspace.open", workspaceId=identity, memberKey=REQUEST_ID,
                        ))["opened"])
                    self.assertTrue(relay.dispatch(start(first, WORKSPACE_ID))["accepted"])
                    result = relay.dispatch(start(second, TRANSFER_ID))
                    if accepted:
                        self.assertEqual(result.get("accepted"), True, result)
                    else:
                        self.assertEqual(result.get("error"), "capacity", result)
                    self.assertEqual(launch.call_count, 2 if accepted else 1)
                    self.assertEqual(relay.dispatch(request(
                        "workspace.open", workspaceId=REQUEST_ID, memberKey=TRANSFER_ID,
                    ))["error"], "capacity")

    def test_boot_failure_is_bound_terminal_and_startup_only(self):
        request = {"version": protocol.BOOT_VERSION, "op": "ready",
                   "bootId": REQUEST_ID, "guestBootId": WORKSPACE_ID, "control": False}
        response = {**request, "ready": False, "sampledUnixTimeNs": 1, "readbackUnixTimeNs": 2,
                    "failure": {"phase": "image-import", "reason": "no-space"}}
        self.assertEqual(protocol.validate_boot_response(request, response), response)
        for phase in ("root", "media", "layout", "containerd", "network", "dockerd"):
            with self.subTest(phase=phase):
                refused = {**response, "failure": {"phase": phase, "reason": "refused"}}
                self.assertEqual(protocol.validate_boot_response(request, refused), refused)
        for fields in ({"ready": True}, {"bootId": WORKSPACE_ID},
                       {"failure": {"phase": "private details", "reason": "refused"}},
                       {"failure": {"phase": "image-import", "reason": "private details"}}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_boot_response(request, {**response, **fields})
        with self.assertRaises(protocol.Refused):
            protocol.validate_boot_response({**request, "control": True},
                                            {**response, "control": True})

    def test_maintenance_is_bounded_and_only_present_on_private_readiness(self):
        request = {"version": protocol.BOOT_VERSION, "op": "ready",
                   "bootId": REQUEST_ID, "guestBootId": WORKSPACE_ID, "control": False}
        status = {"sequence": 1, "result": "ok", "freeBytes": 900 * 1024**2}
        response = {**request, "ready": True, "sampledUnixTimeNs": 1, "readbackUnixTimeNs": 2,
                    "maintenance": status}
        self.assertEqual(protocol.validate_boot_response(request, response), response)
        pressure = {**status, "reclaimableWarmBytes": 256 * 1024**2, "spaceBlocked": True}
        extended = {**response, "maintenance": pressure}
        self.assertEqual(protocol.validate_boot_response(request, extended), extended)
        for bad_status in ({**status, "result": "private details"},
                           {**status, "freeBytes": True}, {**status, "sequence": 0},
                           {**status, "spaceBlocked": True}, {**pressure, "spaceBlocked": 1},
                           {**pressure, "reclaimableWarmBytes": 2**63 - 1}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_boot_response(request, {**response, "maintenance": bad_status})
        with self.assertRaises(protocol.Refused):
            protocol.validate_boot_response({**request, "control": True},
                                            {**response, "control": True})

    def test_host_disk_sample_is_bound_to_private_readiness(self):
        boot = {"version": protocol.BOOT_VERSION, "op": "hello", "bootId": REQUEST_ID}
        hello = {**boot, "guestBootId": WORKSPACE_ID, "hostDiskPressure": True}
        self.assertEqual(protocol.validate_boot_response(boot, hello), hello)
        ready = {**boot, "op": "ready", "guestBootId": WORKSPACE_ID,
                 "control": False, "hostDiskLow": False}
        self.assertEqual(protocol.validate_boot_request(ready), ready)
        for invalid in ({"control": True}, {"hostDiskLow": 0}, {"hostDiskLow": None}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_boot_request({**ready, **invalid})
        reply = {**ready, "ready": True, "sampledUnixTimeNs": 1, "readbackUnixTimeNs": 2}
        self.assertEqual(protocol.validate_boot_response(ready, reply), reply)
        with self.assertRaises(protocol.Refused):
            protocol.validate_boot_response(ready, {**reply, "hostDiskLow": True})

    def test_memory_telemetry_counts_bytes_pressure_and_idle_spares(self):
        engine = sys.modules["member_worker_relay_engine"]
        proc = {
            "/proc/meminfo": "AnonPages: 8 kB\nSlab: 4 kB\nKernelStack: 2 kB\n"
                             "PageTables: 1 kB\nPercpu: 5 kB\nMemFree: 99 kB\n",
            "/proc/pressure/memory": "some avg10=1.23 avg60=4.56\nfull avg10=0.07 avg60=1.99\n",
            "/proc/vmstat": "pgfree 99\noom_kill 3\n",
        }
        with patch.object(Path, "read_text", autospec=True, side_effect=lambda path: proc[str(path)]):
            self.assertEqual(engine.guest_memory_telemetry(), {
                "anonymousBytes": 8192, "kernelBytes": 12288,
                "pressureSomeBasisPoints": 123, "pressureFullBasisPoints": 7, "oomKills": 3,
            })
            proc["/proc/meminfo"] = proc["/proc/meminfo"].replace("8 kB", "8 MB")
            with self.assertRaises(ValueError):
                engine.guest_memory_telemetry()
        relay = relay_module.Relay(SimpleNamespace(available=True))
        jobs = {key: SimpleNamespace(lock=threading.Lock(), sdk_parked=False, settled=False)
                for key in ("spare", "active", "preparing")}
        relay.workspaces.update({
            key: SimpleNamespace(closing=False, file_busy=False, job=job) for key, job in jobs.items()
        })
        relay.warm["spare"] = relay_module.WarmWorkspace(False, 0, sdk_ready=True)
        relay.warm["preparing"] = relay_module.WarmWorkspace(False, 0, opening_sdk=True)
        self.assertEqual(relay.workspace_memory_counts(), {"openWorkspaces": 3, "idleWorkspaces": 1})
        with jobs["active"].lock:
            self.assertIsNone(relay.workspace_memory_counts())

    def test_memory_sampling_requires_an_explicit_private_readiness_request(self):
        request = {"version": protocol.BOOT_VERSION, "op": "ready", "bootId": REQUEST_ID,
                   "guestBootId": WORKSPACE_ID, "control": False, "sampleMemory": True}
        self.assertEqual(protocol.validate_boot_request(request), request)
        for bad in ({"control": True}, {"sampleMemory": 1}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_boot_request({**request, **bad})
        response = {**request, "ready": True, "sampledUnixTimeNs": 1, "readbackUnixTimeNs": 2}
        sample = {"totalBytes": 2 * 1024**3, "availableBytes": 1024**3, "stalled": False,
                  "admissionPressure": False}
        self.assertEqual(protocol.validate_boot_response(request, response), response)
        with_sample = {**response, "memory": sample}
        self.assertEqual(protocol.validate_boot_response(request, with_sample), with_sample)
        for bad in ({"availableBytes": sample["totalBytes"] + 1}, {"stalled": 0}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_boot_response(request, {**response, "memory": {**sample, **bad}})
        legacy = {key: value for key, value in request.items() if key != "sampleMemory"}
        with self.assertRaises(protocol.Refused):
            protocol.validate_boot_response(legacy, {**legacy, "ready": True,
                "sampledUnixTimeNs": 1, "readbackUnixTimeNs": 2, "memory": sample})
        budget = {**request, "memoryBudgetBytes": sample["totalBytes"]}
        self.assertEqual(protocol.validate_boot_request(budget), budget)
        ack = {**response, "memoryBudgetBytes": budget["memoryBudgetBytes"],
               "memory": {**sample, "budgetReady": True}}
        self.assertEqual(protocol.validate_boot_response(budget, ack), ack)
        for bad in ({"memoryBudgetBytes": 1}, {"memory": sample},
                    {"memory": {**sample, "budgetReady": 1}}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_boot_response(budget, {**ack, **bad})

    def test_actual_fragmented_socket_frame_and_unknown_fields(self):
        left, right = socket.socketpair()
        self.addCleanup(left.close)
        self.addCleanup(right.close)
        payload = json.dumps(request("readiness")).encode()
        framed = struct.pack("!I", len(payload)) + payload
        sender = threading.Thread(target=lambda: [left.sendall(bytes([byte])) for byte in framed])
        sender.start()
        self.assertEqual(protocol.receive(right), request("readiness"))
        sender.join()
        for changes in ({"actorId": REQUEST_ID}, {"resource": 128}, {"version": "other"},
                        {"requestId": "../root"}):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**request("readiness"), **changes})

    def test_oversized_truncated_duplicate_and_non_json_frames(self):
        for payload, size in (
            (b"", protocol.FRAME_BYTES + 1),
            (b"{}", 10),
            (b'{"op":"readiness","op":"workspace.close"}', None),
            (b"\xff", None),
            (b'{"x":NaN}', None),
            (b"[" * 2000, None),
        ):
            left, right = socket.socketpair()
            with left, right:
                left.sendall(struct.pack("!I", len(payload) if size is None else size) + payload)
                left.shutdown(socket.SHUT_WR)
                with self.assertRaises(protocol.Refused):
                    protocol.receive(right)

    def test_large_native_turn_keeps_prompt_and_tools_through_guest_framing(self):
        # U+0001 costs six JSON bytes per input byte, U+0800 six per UTF-16 unit.
        turn = {
            "type": "turn", "turnId": TRANSFER_ID, "model": "sparky/fixture",
            "prompt": "\x01" * (16384 + 4096) + "\u0800" * (2000 + 16384 + 16000),
            "tools": [{"name": "synthetic_lookup", "description": "Look up a fixture.",
                       "parameters": {"type": "object"}}],
        }
        host_request = request("native.exchange", workspaceId=WORKSPACE_ID,
                               jobId=REQUEST_ID, frame=turn)
        host_bytes = json.dumps(host_request, ensure_ascii=False).encode()
        self.assertGreater(len(host_bytes), 96 * 1024)
        ipc = sys.modules["member_worker_relay_ipc"]
        for candidate, reason in (
            (host_bytes, None),
            (json.dumps(request("readiness")).encode().ljust(len(host_bytes)), "invalid_frame"),
        ):
            host, relay = socket.socketpair()
            with host, relay:
                sender = threading.Thread(
                    target=host.sendall, args=(struct.pack("!I", len(candidate)) + candidate,))
                sender.start()
                if reason:
                    with self.assertRaisesRegex(protocol.Refused, f"^{reason}$"):
                        protocol.receive(relay, member_request=True)
                else:
                    admitted = protocol.receive(relay, member_request=True)
                sender.join()

        relay, child = socket.socketpair()
        process, marker = socket.socketpair()
        with relay, child, process, marker:
            channel = object.__new__(ipc.NativeJobChannel)
            channel.lock = threading.Lock()
            channel.closed, channel.connection, channel.pidfd = False, relay, process.fileno()
            with ThreadPoolExecutor(max_workers=1) as runner:
                delivered = runner.submit(channel.exchange, admitted["frame"], time.monotonic() + 5)
                header = protocol.receive_exact(child, 4, time.monotonic() + 5)
                size = struct.unpack("!I", header)[0]
                self.assertGreater(size, len(host_bytes))
                actual = protocol.receive_exact(child, size, time.monotonic() + 5)
                self.assertEqual(json.loads(actual), turn)
                self.assertIsNone(delivered.result())

    def test_steering_controls_do_not_take_reply_frames_from_the_turn_reader(self):
        ipc = sys.modules["member_worker_relay_ipc"]
        relay, child = socket.socketpair()
        process, marker = socket.socketpair()
        with relay, child, process, marker:
            channel = object.__new__(ipc.NativeJobChannel)
            channel.lock = threading.Lock()
            channel.closed, channel.connection, channel.pidfd = False, relay, process.fileno()
            delta = {"type": "delta", "turnId": REQUEST_ID, "text": "Fixture reply."}
            protocol.send(child, delta)
            for frame in (
                {"type": "steer", "turnId": REQUEST_ID, "steeringId": TRANSFER_ID,
                 "prompt": "Fixture addition."},
                {"type": "withdrawSteer", "turnId": REQUEST_ID, "steeringId": TRANSFER_ID},
                {"type": "stopSteeringTurn", "turnId": REQUEST_ID},
            ):
                admission = protocol.validate_request(request(
                    "native.exchange", workspaceId=WORKSPACE_ID, jobId=REQUEST_ID, frame=frame))
                deadline = time.monotonic() + 5
                self.assertIsNone(channel.exchange(admission["frame"], deadline))
                self.assertEqual(protocol.receive(child, deadline=deadline, validator=lambda value: value),
                                 frame)
            self.assertEqual(channel.exchange(None, time.monotonic() + 5), delta)

    def test_shared_absolute_phase_and_smaller_frame_limit(self):
        left, right = socket.socketpair()
        with left, right:
            protocol.send(left, request("readiness"))
            connection = MagicMock(wraps=right)
            clock = iter((100, 102, 104, 106))
            with patch.object(protocol, "time", SimpleNamespace(monotonic=lambda: next(clock))):
                admitted = protocol.receive(connection, deadline=105, limit=1024)
                protocol.send(connection, protocol.response(admitted, ready=True),
                              deadline=105, limit=1024)
                self.assertEqual([call.args[0] for call in connection.settimeout.call_args_list],
                                 [5, 3, 1])
                with self.assertRaisesRegex(protocol.Refused, "transport_timeout"):
                    protocol.send(connection, protocol.response(admitted, ready=True),
                                  deadline=105, limit=1024)
        left, right = socket.socketpair()
        with left, right:
            left.sendall(struct.pack("!I", 1025))
            with self.assertRaisesRegex(protocol.Refused, "invalid_frame"):
                protocol.receive(right, limit=1024)
            with self.assertRaisesRegex(protocol.Refused, "invalid_frame"):
                protocol.send(right, {"text": "x" * 1024}, limit=1024)

    def test_chunk_path_handle_and_byte_ranges_are_independently_bounded(self):
        good = request("workspace.write", workspaceId=WORKSPACE_ID, path="input/a.bin",
                       transferId=TRANSFER_ID, offset=0, totalBytes=1,
                       sha256=hashlib.sha256(b"x").hexdigest(), data="eA==")
        protocol.validate_request(good)
        for field, values in {
            "path": ["../escape", "/root", "a//b", "a/./b", "a/../b", "a\x00b", ".stage/x"],
            "offset": [True, -1, 2],
            "totalBytes": [protocol.SCRATCH_BYTES + 1, 0],
            "data": ["eA", "eB==", "eA==\n", base64.b64encode(b"x" * (protocol.CHUNK_BYTES + 1)).decode()],
            "sha256": ["0" * 63, "A" * 64],
            "workspaceId": ["0" * 36, "aaaaaaaa-AAAA-4aaa-8aaa-aaaaaaaaaaaa", "../../x"],
        }.items():
            for value in values:
                with self.subTest(field=field, value=str(value)[:50]):
                    with self.assertRaises(protocol.Refused):
                        protocol.validate_request({**good, field: value})

    def test_disabled_production_entrypoint_cannot_start_or_accept_overrides(self):
        for args in ([], ["--image", "unreviewed"]):
            result = subprocess.run([sys.executable, "-B", str(HERE / "member_worker_relay.py"), *args],
                                    capture_output=True, text=True, check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Private member relay unavailable", result.stderr)

    def test_network_hook_refuses_direction_credit_chunk_and_queue_violations(self):
        network = sys.modules["member_worker_relay_network"]
        good = request("network.exchange", workspaceId=WORKSPACE_ID, jobId=TRANSFER_ID,
                       channelId=REQUEST_ID, networkVersion=network.VERSION, messages=[],
                       maxMessages=8)
        protocol.validate_request(good)
        packet = {"type": "data", "streamId": TRANSFER_ID,
                  "base64": base64.b64encode(b"x" * network.DATA_BYTES).decode()}
        for messages in (
            [{"type": "open.browser", "streamId": TRANSFER_ID, "hostname": "example.com", "port": 443}],
            [{"type": "credit", "streamId": TRANSFER_ID, "bytes": True}],
            [{"type": "credit", "streamId": TRANSFER_ID, "bytes": 65537}],
            [{"type": "revoked", "reason": []}],
            [{"type": "data", "streamId": TRANSFER_ID, "base64": "eB=="}],
            [packet, packet, packet],
        ):
            with self.assertRaises(protocol.Refused):
                protocol.validate_request({**good, "messages": messages})
        for field, validator, invalid in (
            ("hostname", network.validate_guest_packets,
             {"type": "open.browser", "streamId": TRANSFER_ID,
              "hostname": "example.com\x00", "port": 443}),
            ("contentType", network.validate_host_packets,
             {"type": "opened", "streamId": TRANSFER_ID, "kind": "fetch",
              "headers": {"contentType": "text/plain\x00binary"}}),
        ):
            with self.subTest(field=field):
                with self.assertRaises(protocol.Refused):
                    validator([invalid], protocol.handle, protocol.integer, protocol.Refused)
        job = SimpleNamespace(cancel=threading.Event(), settled=False)
        hook = network.JobNetwork(job)
        with self.assertRaisesRegex(protocol.Refused, "not-ready"):
            hook.local([{"type": "open.fetch", "streamId": TRANSFER_ID,
                         "recipeId": "fixture", "method": "GET"}], 8, protocol.Refused)
        hook.exchange(REQUEST_ID, [{"type": "revoked", "reason": "turn_closed"}], 8, protocol.Refused)
        with self.assertRaisesRegex(protocol.Refused, "revoked"):
            hook.local([], 8, protocol.Refused)

    def test_initial_binding_barrier_waits_for_host_and_pending_is_not_ready(self):
        network = sys.modules["member_worker_relay_network"]
        job = SimpleNamespace(cancel=threading.Event(), settled=False)
        hook = network.JobNetwork(job)
        # Expired admission is deterministic; the fixture never supplies a grant.
        with patch.object(hook.condition, "wait_for", return_value=False):
            with self.assertRaisesRegex(protocol.Refused, "^pending$"):
                hook.local([], 1, protocol.Refused)
        pending = threading.Event()
        original_wait = hook.condition.wait
        result, errors = [], []

        def observe_wait(timeout=None):
            pending.set()
            return original_wait(timeout)

        opened = {"type": "open.fetch", "streamId": TRANSFER_ID,
                  "recipeId": "fixture", "method": "GET"}

        def helper():
            try:
                result.append(hook.local([], 1, protocol.Refused))
                hook.local([opened], 1, protocol.Refused)
            except BaseException as error:
                errors.append(error)

        with patch.object(hook.condition, "wait", side_effect=observe_wait):
            thread = threading.Thread(target=helper)
            thread.start()
            try:
                self.assertTrue(pending.wait(timeout=2))
                self.assertEqual(result, [])
                self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), [])
                thread.join(timeout=2)
                self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), [opened])
            finally:
                hook.close()
                thread.join(timeout=2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(result, [[]])
        hook.revoke()
        self.assertFalse(job.cancel.is_set())

    def test_delayed_execute_reply_cannot_launch_before_owned_host_binding(self):
        for delay, bind, slow_create in ((15, True, False), (60, True, False),
                                        (15, False, False), (15, True, True)):
            with self.subTest(delay=delay, bind=bind, slow_create=slow_create):
                self.exercise_delayed_execute_reply(delay, bind, slow_create)

    def test_local_execution_uses_owned_container_without_a_channel(self):
        for cancel in (False, True):
            with self.subTest(cancel=cancel):
                self.exercise_local_execution(cancel)

    def test_disposable_orchestration_uses_fixed_entrypoint_and_rejects_late_exchange(self):
        for cancel, state in ((False, "exited"), (False, "created"), (True, "exited")):
            with self.subTest(cancel=cancel, state=state):
                self.exercise_local_execution(cancel, copilot=True, state=state)

    def exercise_local_execution(self, cancel, copilot=False, state="exited"):
        engine_module = sys.modules["member_worker_relay_engine"]
        resources = sys.modules["member_worker_resources"]
        create_entered, release_create = threading.Event(), threading.Event()
        clock = SimpleNamespace(monotonic=lambda: 100.0, time=lambda: 1100.0)
        with tempfile.TemporaryDirectory() as directory:
            group = Path(directory) / ("grogu-relay-" + WORKSPACE_ID)
            staging = group / "staging"
            staging.mkdir(parents=True)
            worker = MagicMock()
            fields = dict(
                identity=WORKSPACE_ID, member_key=REQUEST_ID, name=group.name,
                group=group, staging_group=staging, used_jobs=set(), file_busy=False,
                closing=False, settled=False, last_used=0, job=None,
                mount=Path(directory) / "relay/mounts" / WORKSPACE_ID,
                worker=worker,
            )
            if copilot:
                workspace = object.__new__(engine_module.Workspace)
                workspace.__dict__.update(
                    fields, lock=threading.RLock(), scratch_released=False, scratch_retirement_failure=None,
                    image_path=Path(directory) / "scratch.img", loop="/dev/loop0",
                )
                workspace.image_path.touch()
            else:
                workspace = SimpleNamespace(**fields)
                workspace.close = lambda: setattr(workspace, "settled", True)
            (workspace.mount / "stage").mkdir(parents=True)
            relay = relay_module.Relay(
                SimpleNamespace(available=True, image="fixture-image", seccomp=Path("/fixture")),
                copilot_proof=copilot)
            relay.workspaces[WORKSPACE_ID] = workspace
            self.assertTrue(relay.dispatch(request("readiness.networkless"))["ready"])
            job = {"workspaceId": WORKSPACE_ID, "jobId": TRANSFER_ID}
            with self.assertRaisesRegex(protocol.Refused, "invalid_language"):
                relay.dispatch(request("workspace.executeLocal", **job,
                                       language="browser", path="test.js"))
            self.assertIsNone(workspace.job)
            begin = request("orchestration.start", **job) if copilot else request(
                "workspace.executeLocal", **job, language="python", path="test.py")
            exchange_turn = request("orchestration.exchange", **job, afterSequence=0)
            if copilot:
                self.assertEqual(relay_module.Relay(relay.engine).dispatch(begin)["error"],
                                 "not-ready")
                probe = request("readiness.orchestration")
                self.assertEqual(relay_module.Relay(relay.engine).dispatch(probe)["error"],
                                 "not-ready")
                self.assertTrue(relay.dispatch(probe)["ready"])

            def docker_command(args, **_):
                if "create" in args:
                    create_args.append(args)
                    create_entered.set()
                    if not release_create.wait(timeout=2):
                        raise OSError("Fixture did not release create")
                if "inspect" in args:
                    return json.dumps({"ExitCode": 0, "Status": state, "Error": ""}).encode()
                if args[0] == "umount":
                    (workspace.mount / "stage").rmdir()
                return b""

            def start_container(*_args, **_kwargs):
                if copilot:
                    with (workspace.mount / "stage/copilot-events").open("wb") as stream:
                        stream.write(b'{"text":"Worker "}\n{"text":"complete."}\n')
                return process

            create_args = []
            output = b"local fixture\n"
            read_fd, write_fd = os.pipe()
            with os.fdopen(read_fd, "rb") as stdout, os.fdopen(write_fd, "wb") as writer:
                writer.write(output)
                writer.close()
                process = SimpleNamespace(stdout=stdout, poll=lambda: 0, wait=lambda timeout: 0)
                with patch.object(resources, "GUEST_ROOT", Path(directory)), \
                    patch.multiple(engine_module, UID=os.getuid(), GID=os.getgid(),
                                   ROOT=Path(os.path.relpath(directory)), time=clock), \
                    patch.object(engine_module, "wait_empty"), \
                    patch.object(engine_module, "JobNetwork") as channel, \
                    patch.object(engine_module, "command", side_effect=docker_command) as command, \
                    patch.object(engine_module.subprocess, "Popen",
                                 side_effect=start_container) as start_process:
                    try:
                        self.assertTrue(relay.dispatch(begin)["accepted"])
                        if copilot:
                            self.assertEqual(relay.dispatch({**exchange_turn, "jobId": REQUEST_ID})["error"],
                                             "not-found")
                            self.assertFalse(create_entered.is_set())
                            self.assertFalse(relay.dispatch(exchange_turn)["complete"])
                        self.assertTrue(create_entered.wait(timeout=2))
                        exchange = request(
                            "network.exchange", **job, channelId=REQUEST_ID,
                            networkVersion=protocol.NETWORK_VERSION, messages=[], maxMessages=1,
                        )
                        self.assertEqual(relay.dispatch(exchange)["error"], "not-ready")
                        self.assertIn("--network=none", create_args[0])
                        self.assertIn("--user=10001:10001", create_args[0])
                        self.assertIn(f"type=bind,source={workspace.mount}/work,target=/work",
                                      create_args[0])
                        self.assertEqual(create_args[0].count("--mount"), 2 if copilot else 1)
                        if copilot:
                            self.assertEqual(create_args[0][-1], "/opt/member-runtime/copilot-control-proof.mjs")
                            worker.call.assert_not_called()
                        else:
                            worker.call.assert_called_once_with({"op": "script-check", "path": "test.py"})
                        if cancel:
                            relay.dispatch(request("workspace.cancel", **job))
                    finally:
                        release_create.set()
                        if workspace.job is not None:
                            workspace.job.thread.join(timeout=2)
                    self.assertFalse(workspace.job.thread.is_alive())
                    if copilot:
                        self.assertFalse(workspace.image_path.exists())
                        self.assertFalse(workspace.mount.exists())
                        self.assertFalse(workspace.group.exists())
                    status = relay.dispatch(request("workspace.status", **job))
                    self.assertTrue(status["executionSettled"])
                    expected = "cancelled" if cancel else "failed" if state != "exited" else "exited"
                    self.assertEqual(status["state"], expected)
                    self.assertEqual(status["exitCode"], None if cancel or state != "exited" else 0)
                    self.assertEqual(relay.dispatch(exchange)["error"], "not-ready")
                    self.assertTrue(any("rm" in call.args[0] for call in command.call_args_list))
                    if cancel:
                        start_process.assert_not_called()
                        if copilot:
                            self.assertIn(relay.dispatch(exchange_turn)["error"], ("conflict", "not-found"))
                    else:
                        start_process.assert_called_once()
                        result = relay.dispatch(request("workspace.output", **job, offset=0, limit=64))
                        if copilot:
                            self.assertEqual(result["error"], "not-ready")
                            if state == "exited":
                                self.assertEqual(relay.dispatch(exchange_turn)["event"],
                                                 {"sequence": 1, "text": "Worker "})
                                self.assertEqual(relay.dispatch({**exchange_turn, "afterSequence": 1})["event"],
                                                 {"sequence": 2, "text": "complete."})
                                self.assertEqual(relay.dispatch({**exchange_turn, "afterSequence": 3})["error"],
                                                 "conflict")
                                self.assertTrue(relay.dispatch({**exchange_turn, "afterSequence": 2})["complete"])
                            else:
                                self.assertEqual(relay.dispatch(exchange_turn)["error"], "execution-failed")
                        else:
                            self.assertEqual(base64.b64decode(result["data"]), output)
                    channel.assert_not_called()

    def exercise_delayed_execute_reply(self, delay, bind, slow_create):
        network = sys.modules["member_worker_relay_network"]
        engine_module = sys.modules["member_worker_relay_engine"]
        clock = [100.0]
        source_clock = SimpleNamespace(monotonic=lambda: clock[0], time=lambda: 1000 + clock[0])
        held_reply, deliver_reply = threading.Event(), threading.Event()
        boundary, finish_launch = threading.Event(), threading.Event()
        launch_bound = []
        original_send = relay_module.send
        original_wait = threading.Condition.wait
        with tempfile.TemporaryDirectory() as directory:
            group = Path(directory) / ("grogu-relay-" + WORKSPACE_ID)
            staging = group / "staging"
            staging.mkdir(parents=True)
            workspace = SimpleNamespace(
                identity=WORKSPACE_ID, member_key=REQUEST_ID, name=group.name,
                group=group, staging_group=staging, used_jobs=set(), file_busy=False,
                closing=False, settled=False, last_used=0, job=None,
                mount=Path("/var/lib/grogu-worker/relay/mounts") / WORKSPACE_ID,
                worker=SimpleNamespace(call=lambda _: {}),
            )
            engine = SimpleNamespace(available=True, image="fixture-image", seccomp=Path("/fixture"))
            relay = relay_module.Relay(engine)
            relay.workspaces[WORKSPACE_ID] = workspace
            service = relay_module.Service(relay)

            def hold_send(connection, value):
                held_reply.set()
                if not deliver_reply.wait(timeout=2):
                    raise OSError("Fixture execute reply did not release")
                original_send(connection, value)

            def observe_wait(condition, timeout=None):
                if (workspace.job is not None and condition is workspace.job.network.condition
                        and threading.current_thread() is workspace.job.thread):
                    boundary.set()
                return original_wait(condition, timeout)

            def socket_fixture(hook):
                hook.endpoint = SimpleNamespace(
                    path=Path("/var/lib/grogu-worker/relay/channels") / hook.job.identity / "network.sock",
                    close=lambda: None, settle=lambda: None,
                )

            def engine_boundary(args, **_):
                if "create" in args:
                    launch_bound.append(workspace.job.network.channel_id == REQUEST_ID)
                    self.assertIn("--env=GROGU_JOB_DEADLINE_UNIX_MS=1160000", args)
                    boundary.set()
                    finish_launch.wait(timeout=2)
                    if slow_create:
                        clock[0] += 45
                        return b"fixture-container"
                    raise protocol.Refused("not-ready")
                return b""

            left, right = socket.socketpair()
            service.slots.acquire()
            connection_thread = threading.Thread(target=service.connection, args=(right, (2, 0)))
            with left, right, patch.object(relay_module, "send", side_effect=hold_send), \
                    patch.object(relay_module.socket, "VMADDR_CID_HOST", 2, create=True), \
                    patch.object(engine_module, "time", source_clock), \
                    patch.object(network, "time", source_clock), \
                    patch.object(threading.Condition, "wait", new=observe_wait), \
                    patch.object(network.JobNetwork, "start", new=socket_fixture), \
                    patch.object(engine_module.subprocess, "Popen") as start_process, \
                    patch.object(engine_module, "command", side_effect=engine_boundary):
                try:
                    connection_thread.start()
                    protocol.send(left, request("workspace.execute", workspaceId=WORKSPACE_ID,
                                                jobId=TRANSFER_ID, language="python", path="script.py"))
                    self.assertTrue(held_reply.wait(timeout=2))
                    self.assertTrue(boundary.wait(timeout=2))
                    clock[0] += delay
                    deliver_reply.set()
                    deadline = time.monotonic() + 2
                    count = int.from_bytes(protocol.receive_exact(left, 4, deadline), "big")
                    accepted = json.loads(protocol.receive_exact(left, count, deadline))
                    self.assertTrue(accepted["accepted"])
                    if bind:
                        bound = relay.dispatch(request(
                            "network.exchange", workspaceId=WORKSPACE_ID, jobId=TRANSFER_ID,
                            channelId=REQUEST_ID, networkVersion=network.VERSION,
                            messages=[], maxMessages=1,
                        ))
                        self.assertEqual(bound["messages"], [])
                    else:
                        workspace.job.network.revoke()
                    finish_launch.set()
                finally:
                    deliver_reply.set()
                    finish_launch.set()
                    connection_thread.join(timeout=2)
                    if workspace.job is not None:
                        workspace.job.thread.join(timeout=2)
                start_process.assert_not_called()
            self.assertFalse(connection_thread.is_alive())
            self.assertFalse(workspace.job.thread.is_alive())
            self.assertEqual(launch_bound, [True] if bind and delay < 60 else [])
            if not bind:
                self.assertEqual(workspace.job.status()["state"], "cancelled")

    def test_owned_channel_credit_reservation_and_direction_are_bounded(self):
        network = sys.modules["member_worker_relay_network"]
        job = SimpleNamespace(cancel=threading.Event(), settled=False)
        hook = network.JobNetwork(job)
        opened = {"type": "open.browser", "streamId": TRANSFER_ID, "hostname": "example.com", "port": 443}
        # A host-owned grant/exchange activates this already-bound Job, not a packet identity.
        with patch.object(hook.condition, "wait", return_value=False):
            hook.exchange(REQUEST_ID, [], 8, protocol.Refused)
        self.assertEqual(hook.local([opened], 8, protocol.Refused), [])
        self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), [opened])
        host_opened = {"type": "opened", "streamId": TRANSFER_ID, "kind": "browser"}
        credit = {"type": "credit", "streamId": TRANSFER_ID, "bytes": 65536}
        hook.exchange(REQUEST_ID, [host_opened, credit], 8, protocol.Refused)
        data = {"type": "data", "streamId": TRANSFER_ID,
                "base64": base64.b64encode(b"x" * 32768).decode()}
        self.assertEqual(hook.local([data, data], 8, protocol.Refused), [host_opened, credit])
        # Reserved queued bytes still occupy the budget despite consumed write credit.
        with self.assertRaises(protocol.Refused):
            hook.exchange(REQUEST_ID, [credit], 8, protocol.Refused)
        self.assertTrue(job.cancel.is_set())
        with self.assertRaises(protocol.Refused):
            hook.local([opened], 8, protocol.Refused)

    def test_terminal_stream_ignores_late_consumption_without_revoking_other_streams(self):
        network = sys.modules["member_worker_relay_network"]
        job = SimpleNamespace(cancel=threading.Event(), settled=False)
        hook = network.JobNetwork(job)
        with patch.object(hook.condition, "wait", return_value=False):
            hook.exchange(REQUEST_ID, [], 8, protocol.Refused)
        opens = [{"type": "open.browser", "streamId": identity,
                  "hostname": "example.com", "port": 443}
                 for identity in (TRANSFER_ID, WORKSPACE_ID)]
        hook.local(opens, 8, protocol.Refused)
        self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), opens)
        opened = [{"type": "opened", "streamId": identity, "kind": "browser"}
                  for identity in (TRANSFER_ID, WORKSPACE_ID)]
        hook.exchange(REQUEST_ID, opened, 8, protocol.Refused)
        self.assertEqual(hook.local([], 8, protocol.Refused), opened)
        credits = [{"type": "credit", "streamId": identity, "bytes": size}
                   for identity, size in ((TRANSFER_ID, 3), (WORKSPACE_ID, 1))]
        upload_credit = {"type": "credit", "streamId": TRANSFER_ID, "bytes": 6}
        hook.exchange(REQUEST_ID, [upload_credit], 8, protocol.Refused)
        self.assertEqual(hook.local(credits, 8, protocol.Refused), [upload_credit])
        self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), credits)
        data = {"type": "data", "streamId": TRANSFER_ID, "base64": "YWJj"}
        hook.exchange(REQUEST_ID, [data], 8, protocol.Refused)
        self.assertEqual(hook.local([], 8, protocol.Refused), [data])
        hook.local([data], 8, protocol.Refused)
        outcome = {"type": "outcome", "streamId": TRANSFER_ID,
                   "status": "complete", "reason": "complete"}
        hook.exchange(REQUEST_ID, [outcome], 8, protocol.Refused)
        late = [credits[0], data, {"type": "end", "streamId": TRANSFER_ID},
                {"type": "cancel", "streamId": TRANSFER_ID}]
        self.assertEqual(hook.local(late + [credits[1]], 8, protocol.Refused), [outcome])
        self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), [credits[1]])
        other_data = {"type": "data", "streamId": WORKSPACE_ID, "base64": "eA=="}
        hook.exchange(REQUEST_ID, [other_data], 8, protocol.Refused)
        self.assertEqual(hook.local([], 8, protocol.Refused), [other_data])
        self.assertFalse(job.cancel.is_set())
        with self.assertRaises(protocol.Refused):
            hook.local([opens[0]], 8, protocol.Refused)

    def test_denied_streams_keep_bounded_lifetime_custody(self):
        network = sys.modules["member_worker_relay_network"]
        job = SimpleNamespace(cancel=threading.Event(), settled=False)
        hook = network.JobNetwork(job)
        with patch.object(hook.condition, "wait", return_value=False):
            hook.exchange(REQUEST_ID, [], 8, protocol.Refused)
        for index in range(52):
            identity = f"{index + 1:08x}-1111-4111-8111-111111111111"
            opened = ({"type": "open.browser", "streamId": identity,
                       "hostname": "example.com", "port": 443} if index < 32 else
                      {"type": "open.fetch", "streamId": identity,
                       "recipeId": "fixture", "method": "GET"})
            hook.local([opened], 8, protocol.Refused)
            self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), [opened])
            outcome = {"type": "outcome", "streamId": identity,
                       "status": "policy_denied", "reason": "grant_inactive"}
            hook.exchange(REQUEST_ID, [outcome], 8, protocol.Refused)
            self.assertEqual(hook.local([], 8, protocol.Refused), [outcome])
        self.assertEqual(hook.local([{"type": "cancel", "streamId":
                                     "00000001-1111-4111-8111-111111111111"}], 8,
                                    protocol.Refused), [])
        with self.assertRaises(protocol.Refused):
            hook.local([{"type": "open.fetch", "streamId": TRANSFER_ID,
                         "recipeId": "fixture", "method": "GET"}], 8, protocol.Refused)

    def test_retired_upload_allowance_cannot_mint_credit_or_accept_excess_data(self):
        network = sys.modules["member_worker_relay_network"]
        for violation in ("credit", "data"):
            with self.subTest(violation=violation):
                job = SimpleNamespace(cancel=threading.Event(), settled=False)
                hook = network.JobNetwork(job)
                with patch.object(hook.condition, "wait", return_value=False):
                    hook.exchange(REQUEST_ID, [], 8, protocol.Refused)
                opens = [{"type": "open.browser", "streamId": identity,
                          "hostname": "example.com", "port": 443}
                         for identity in (TRANSFER_ID, WORKSPACE_ID)]
                hook.local(opens, 8, protocol.Refused)
                self.assertEqual(hook.exchange(REQUEST_ID, [], 8, protocol.Refused), opens)
                opened = [{"type": "opened", "streamId": identity, "kind": "browser"}
                          for identity in (TRANSFER_ID, WORKSPACE_ID)]
                hook.exchange(REQUEST_ID, opened + [{"type": "credit", "streamId":
                                                   TRANSFER_ID, "bytes": 2}], 8, protocol.Refused)
                hook.local([], 8, protocol.Refused)
                hook.exchange(REQUEST_ID, [{"type": "outcome", "streamId": TRANSFER_ID,
                                           "status": "complete", "reason": "complete"}],
                              8, protocol.Refused)
                hook.local([{"type": "credit", "streamId": TRANSFER_ID, "bytes": 65536}],
                           8, protocol.Refused)
                self.assertFalse(job.cancel.is_set())
                with self.assertRaisesRegex(protocol.Refused, "^invalid-request$"):
                    if violation == "credit":
                        hook.exchange(REQUEST_ID, [{"type": "credit", "streamId":
                                                   WORKSPACE_ID, "bytes": 65536}], 8,
                                      protocol.Refused)
                    else:
                        hook.local([{"type": "data", "streamId": TRANSFER_ID,
                                     "base64": "YWJj"}], 8, protocol.Refused)


class IdleLifecycleTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        group = root / ("grogu-relay-" + WORKSPACE_ID)
        staging = group / "staging"
        staging.mkdir(parents=True)
        self.scratch = root / "scratch"
        self.scratch.write_bytes(b"synthetic turn files")
        self.cleaned = threading.Event()
        self.workspace = SimpleNamespace(
            identity=WORKSPACE_ID, last_used=100, job=None, closing=False, settled=False,
            group=group, staging_group=staging,
        )

        def teardown_boundary():
            self.scratch.unlink()
            staging.rmdir()
            group.rmdir()
            self.workspace.settled = True

        self.workspace.close = teardown_boundary
        self.relay = relay_module.Relay(SimpleNamespace(available=True, release=MagicMock()))
        self.relay.workspaces[WORKSPACE_ID] = self.workspace
        close_workspace = self.relay.close_workspace

        def observe_cleanup(workspace, **options):
            try:
                close_workspace(workspace, **options)
            finally:
                self.cleaned.set()

        self.relay.close_workspace = observe_cleanup
        self.addCleanup(self.relay.shutdown)

    def assert_retained(self):
        self.assertFalse(self.workspace.closing)
        self.assertFalse(self.cleaned.is_set())
        self.assertTrue(self.scratch.exists())
        self.assertIn(WORKSPACE_ID, self.relay.workspaces)

    def assert_cleaned(self):
        self.assertTrue(self.cleaned.wait(timeout=2))
        self.assertTrue(self.workspace.settled)
        self.assertFalse(self.scratch.exists())
        self.assertNotIn(WORKSPACE_ID, self.relay.workspaces)

    def test_idle_workspace_retains_files_below_600_and_closes_at_600(self):
        self.relay.expire(699.999)
        self.assert_retained()
        self.relay.expire(700)
        self.assert_cleaned()

    def test_run_renewals_keep_scratch_past_idle_and_close_still_settles(self):
        renew = request("workspace.keepalive", workspaceId=WORKSPACE_ID)
        for now in (400, 690, 980, 1270):
            self.relay.expire(now)
            with patch.object(relay_module.time, "monotonic", return_value=now):
                self.assertTrue(self.relay.dispatch(renew).get("retained"))
        self.assert_retained()
        self.assertEqual(self.scratch.read_bytes(), b"synthetic turn files")
        self.assertTrue(self.relay.dispatch(
            request("workspace.close", workspaceId=WORKSPACE_ID))["closing"])
        self.assert_cleaned()
        self.assertEqual(self.relay.dispatch(renew)["error"], "workspace-missing")

    def test_warm_close_acknowledges_guest_retirement_without_a_second_request(self):
        self.relay.warm[WORKSPACE_ID] = relay_module.WarmWorkspace(False, 100)
        finish = threading.Event()
        cleanup = self.workspace.close

        def close():
            if finish.wait(timeout=2):
                cleanup()

        self.workspace.close = close
        wait_for = self.relay.capacity_changed.wait_for

        def release_cleanup(predicate, *, timeout):
            finish.set()
            return wait_for(predicate, timeout=timeout)

        try:
            with patch.object(self.relay.capacity_changed, "wait_for", side_effect=release_cleanup):
                receipt = self.relay.dispatch(request("workspace.close", workspaceId=WORKSPACE_ID))
            self.assertTrue(receipt["settled"])
            self.assert_cleaned()
            self.assertNotIn(WORKSPACE_ID, self.relay.warm)
        finally:
            finish.set()
            self.cleaned.wait(timeout=2)

    def test_relay_shutdown_retires_unexpired_sdk_receipts(self):
        engine = sys.modules["member_worker_relay_engine"]
        root = self.scratch.parent / "native-sdk"
        root.mkdir()
        cache = engine.IdleSdkState(root)
        self.relay.sdk_idle = cache
        with patch.object(engine, "command", return_value=b""):
            identity, path = cache.create(REQUEST_ID)
            receipt = cache.settle(identity, keep=True, now=100)
            self.assertTrue(self.relay.shutdown())
            self.assertFalse(path.exists())
            self.assertIsNone(cache.take(REQUEST_ID, receipt, 101))

    def test_cache_expiry_does_not_wait_for_unmount_on_the_listener(self):
        engine = sys.modules["member_worker_relay_engine"]
        root = self.scratch.parent / "native-sdk"
        root.mkdir()
        cache = engine.IdleSdkState(root)
        self.relay.sdk_idle = cache
        entered, released = threading.Event(), threading.Event()

        def command(args, **_):
            if args[0] == "findmnt":
                entered.set()
                self.assertTrue(released.wait(timeout=2))
            return b""

        with patch.object(engine, "command", side_effect=command):
            identity, path = cache.create(REQUEST_ID)
            receipt = cache.settle(identity, keep=True, now=100)
            try:
                self.relay.expire(220)
                self.assertTrue(entered.wait(timeout=2))
                self.assertIsNone(cache.take(REQUEST_ID, receipt, 220))
                self.assertTrue(path.is_dir())
                self.assertTrue(self.relay.dispatch(request("readiness"))["ready"])
            finally:
                released.set()
                self.assertTrue(self.relay.shutdown())
            self.assertFalse(path.exists())

    def test_unsettled_execution_is_retained_and_settlement_restarts_idle_budget(self):
        engine_module = sys.modules["member_worker_relay_engine"]
        entered, finish = threading.Event(), threading.Event()
        self.addCleanup(finish.set)

        def script_boundary(_):
            entered.set()
            if not finish.wait(timeout=2):
                raise OSError("Synthetic script check did not settle")
            raise protocol.Refused("execution-failed")

        self.workspace.worker = SimpleNamespace(call=script_boundary)
        with patch.object(engine_module, "time", SimpleNamespace(monotonic=lambda: 700)):
            job = engine_module.Job(self.relay.engine, self.workspace,
                                    request("workspace.execute", jobId=TRANSFER_ID,
                                            language="python", path="script.py"))
            self.workspace.job = job
            job.thread.start()
            try:
                self.assertTrue(entered.wait(timeout=2))
                self.relay.expire(700)
                self.assert_retained()
                self.assertFalse(job.cancel.is_set())
                self.assertFalse(job.status()["settled"])
            finally:
                finish.set()
                job.thread.join(timeout=2)
            self.assertFalse(job.thread.is_alive())
            self.assertTrue(job.status()["settled"])
            self.assertEqual(self.workspace.last_used, 700)
            self.relay.expire(1299.999)
            self.assert_retained()
            self.relay.expire(1300)
            self.assert_cleaned()

    def test_accept_timeouts_drive_idle_cleanup_before_service_shutdown(self):
        service = relay_module.Service(self.relay)
        listener = MagicMock()
        listener.__enter__.return_value = listener
        attempts = []

        def accept_timeout():
            attempts.append(None)
            self.assertEqual(listener.settimeout.call_args.args, (1,))
            if len(attempts) == 1:
                self.assert_retained()
            else:
                service.stop.set()
                self.assert_cleaned()
            raise socket.timeout()

        listener.accept.side_effect = accept_timeout
        clock = iter((699.999, 700))
        with patch.object(relay_module.socket, "socket", return_value=listener), \
                patch.object(relay_module.socket, "AF_VSOCK", 40, create=True), \
                patch.object(relay_module.socket, "VMADDR_CID_ANY", -1, create=True), \
                patch.object(relay_module, "time", SimpleNamespace(monotonic=lambda: next(clock))):
            service.run()
        self.assertEqual(len(attempts), 2)
        self.relay.engine.release.assert_called_once_with()


class WorkspaceCustodyTest(unittest.TestCase):
    def test_close_job_container_eio_retains_custody_and_fences_readiness(self):
        engine_module = sys.modules["member_worker_relay_engine"]
        with patch.object(engine_module.Engine, "admit"):
            engine = engine_module.Engine("synthetic", None, None, native_network=True)
        engine.available = engine.native_network = True
        receipts = []
        relay = relay_module.Relay(engine, workspace_open_receipt=receipts.append)
        diagnostic = f"job-container:errno-{errno.EIO}"
        workspace = SimpleNamespace(
            identity=WORKSPACE_ID, settled=False, closing=True,
            job=SimpleNamespace(wait_for_settlement=lambda: False, cleanup_failure=diagnostic),
        )
        relay.workspaces[WORKSPACE_ID] = workspace
        with self.assertLogs(level="ERROR"):
            relay.close_workspace(workspace)
        self.assertEqual(receipts, [f"GROGU_WORKSPACE_CLOSE:{diagnostic}:retained"])
        self.assertIs(relay.workspaces[WORKSPACE_ID], workspace)
        self.assertIn(WORKSPACE_ID, relay.retained_scratch)
        self.assertEqual(relay.dispatch(request("readiness.native"))["error"], "not-ready")
        self.assertEqual(engine.failure, "engine-workspace-io")

    def test_native_close_retains_failed_scratch_without_fencing_unrelated_work(self):
        engine_module = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = engine_module.Workspace.__new__(engine_module.Workspace)
            workspace.identity = WORKSPACE_ID
            workspace.group = root / "cgroup"
            workspace.staging_group = workspace.group / "staging"
            workspace.staging_group.mkdir(parents=True)
            (workspace.group / "cgroup.events").write_text("populated 0\n")
            workspace.mount = root / "mount"
            workspace.mount.mkdir()
            workspace.image_path = root / "scratch.img"
            workspace.image_path.touch()
            workspace.worker = None
            workspace.loop = "/dev/loop0"
            workspace.lock = threading.RLock()
            workspace.closing = workspace.settled = workspace.scratch_released = False
            workspace.scratch_retirement_failure = None
            workspace.retiring_group = False
            workspace.last_used = time.monotonic()
            with patch.object(engine_module.Engine, "admit"):
                engine = engine_module.Engine("synthetic", None, None, native_network=True)
            engine.available = engine.native_network = True
            diagnostics = []
            relay = relay_module.Relay(engine, workspace_open_receipt=diagnostics.append)
            relay.workspaces[WORKSPACE_ID] = workspace
            workspace.job = job = engine_module.Job(
                engine, workspace,
                request("native.start", workspaceId=WORKSPACE_ID, jobId=TRANSFER_ID),
                networkless=True,
            )
            close = request("workspace.close", workspaceId=WORKSPACE_ID)

            def refuse_unmount(args, **_):
                self.assertEqual(args, ["umount", str(workspace.mount)])
                raise protocol.Refused("internal-error")

            def run_cleanup(thread):
                thread.run()

            with self.assertLogs(level="ERROR"), \
                    patch.object(engine_module, "command", side_effect=refuse_unmount), \
                    patch.object(threading.Thread, "start", run_cleanup), \
                    patch.object(threading.Thread, "join"):
                job.request_cancel()
                job.run()
                receipt = relay.dispatch(close)

            self.assertEqual(receipt["error"], "workspace-scratch-retained")
            self.assertNotIn("settled", receipt)
            self.assertEqual(diagnostics, ["GROGU_WORKSPACE_CLOSE:unmount:refused:retained"])
            self.assertEqual(relay.dispatch(request("readiness.native")).get("ready"), True)
            self.assertEqual(relay.dispatch(request(
                "workspace.open", workspaceId=WORKSPACE_ID, memberKey=REQUEST_ID,
            ))["error"], "conflict")
            self.assertTrue(workspace.image_path.exists())
            other = SimpleNamespace(identity=REQUEST_ID, job=None, closing=False, settled=False)
            other.close = lambda: setattr(other, "settled", True)
            with patch.object(relay_module, "Workspace", return_value=other):
                self.assertTrue(relay.dispatch(request(
                    "workspace.open", workspaceId=REQUEST_ID, memberKey=REQUEST_ID,
                ))["opened"])

            # The fixture's cgroup.events is a regular file, unlike the kernel's control file.
            (workspace.group / "cgroup.events").unlink()
            with patch.object(threading.Thread, "join"), \
                    patch.object(engine_module, "command", return_value=b'{"loopdevices":[]}'):
                self.assertTrue(relay.shutdown())
            self.assertFalse(workspace.image_path.exists())

    def test_spare_refill_retains_unsettled_job_cleanup_and_stays_ready(self):
        engine_module = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = engine_module.Workspace.__new__(engine_module.Workspace)
            workspace.identity = WORKSPACE_ID
            workspace.group = root / "cgroup"
            workspace.staging_group = workspace.group / "staging"
            workspace.staging_group.mkdir(parents=True)
            # A container cgroup that outlives docker removal leaves the job unsettled.
            (workspace.group / "container").mkdir()
            workspace.worker = None
            workspace.lock = threading.RLock()
            workspace.closing = workspace.settled = workspace.scratch_released = False
            workspace.scratch_retirement_failure = None
            workspace.last_used = time.monotonic()
            workspace.member_key = REQUEST_ID
            with patch.object(engine_module.Engine, "admit"):
                engine = engine_module.Engine("synthetic", None, None, native_network=True)
            engine.available = engine.native_network = True
            diagnostics = []
            relay = relay_module.Relay(engine, workspace_open_receipt=diagnostics.append)
            relay.memory_admission = MagicMock(capacity_refusal=MagicMock(return_value=None))
            relay.workspaces[WORKSPACE_ID] = workspace
            relay.warm[WORKSPACE_ID] = relay_module.WarmWorkspace(False, time.monotonic())
            workspace.job = job = engine_module.Job(
                engine, workspace,
                request("native.start", workspaceId=WORKSPACE_ID, jobId=TRANSFER_ID),
                networkless=True,
            )
            # A parked SDK resident is the other common route into an unsettled cleanup.
            job.sdk_park_resident = job.sdk_parked = True

            with self.assertLogs(level="ERROR"), \
                    patch.object(engine_module, "command", side_effect=AssertionError), \
                    patch.object(threading.Thread, "start", lambda thread: thread.run()), \
                    patch.object(threading.Thread, "join"):
                job.request_cancel()
                job.run()
                receipt = relay.dispatch(request("workspace.close", workspaceId=WORKSPACE_ID))

            self.assertEqual(receipt["error"], "workspace-scratch-retained")
            self.assertEqual(diagnostics, ["GROGU_WORKSPACE_CLOSE:job-cgroup:refused:retained"])
            self.assertTrue(engine.available)
            self.assertIsNone(engine.failure)
            self.assertNotIn(WORKSPACE_ID, relay.warm)
            self.assertEqual(relay.dispatch(request("readiness.native")).get("ready"), True)
            spare = SimpleNamespace(identity=REQUEST_ID, job=None, closing=False, settled=False,
                                    member_key=REQUEST_ID, file_busy=False)
            with patch.object(relay_module, "Workspace", return_value=spare):
                self.assertTrue(relay.dispatch(request(
                    "workspace.open", workspaceId=REQUEST_ID, memberKey=REQUEST_ID, priority="warm",
                ))["opened"])
            self.assertIn(REQUEST_ID, relay.warm)
            # The retained job never settles; it must not block this member or idle reclaim.
            self.assertFalse(relay.job_conflicts(spare, request("native.start")))
            relay.sdk_idle = MagicMock()
            with patch.object(relay, "begin_close") as begin_close:
                relay.reclaim_idle()
            begin_close.assert_called_once_with(spare)

    def test_boot_warmup_settles_when_boot_authority_is_revoked_after_create(self):
        engine = sys.modules["member_worker_relay_engine"]
        worker = engine.Engine.__new__(engine.Engine)
        worker.image = "docker.io/library/grogu-runtime@sha256:" + "a" * 64
        worker.seccomp = Path("/private/fixture/seccomp.json")
        daemon = set()

        def command(args, **_):
            op = args[3]
            if op == "create":
                self.assertIn("--network=none", args)
                self.assertIn("--read-only", args)
                daemon.add(args[args.index("--name") + 1])
            elif op == "ps":
                return "\n".join(daemon).encode()
            elif op == "rm":
                daemon.remove(args[-1])
            else:
                self.fail(f"Revoked boot attempted Docker {op}")
            return b""

        with tempfile.TemporaryDirectory() as temp:
            cgroups = Path(temp)
            with patch.object(engine, "CGROUP", cgroups), \
                    patch.object(engine, "create_leaf",
                                 side_effect=lambda name: (cgroups / name).mkdir()), \
                    patch.object(engine, "wait_empty"), \
                    patch.object(engine, "command", side_effect=command):
                worker.warm_native_runtime(lambda: not daemon, time.monotonic() + 10)
            self.assertEqual(daemon, set())
            self.assertEqual(list(cgroups.iterdir()), [])

    def test_sdk_cache_mount_refusal_leaves_no_slot_in_use(self):
        engine = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = engine.IdleSdkState(root)

            def command(args, **_):
                if args[0] == "mount":
                    raise protocol.Refused("not-ready")
                self.assertEqual(args[0], "findmnt")
                return b""

            with patch.object(engine, "command", side_effect=command):
                with self.assertLogs(engine.__name__, level="WARNING"):
                    self.assertIsNone(cache.create(REQUEST_ID))
            self.assertEqual(list(root.iterdir()), [])
            with patch.object(engine, "command", return_value=b""):
                for _ in range(engine.SDK_IDLE_SLOTS):
                    self.assertIsNotNone(cache.create(REQUEST_ID))

    def test_idle_sdk_mount_is_bounded_single_use_and_member_owned(self):
        engine = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as directory, patch.object(engine, "command") as command:
            command.side_effect = lambda args, **_: (
                json.dumps({"filesystems": [{"target": args[3], "source": "grogu-native-sdk",
                                             "fstype": "tmpfs"}]}).encode()
                if args[0] == "findmnt" else b""
            )
            cache = engine.IdleSdkState(Path(directory))
            leases = [cache.create(REQUEST_ID) for _ in range(4)]
            identity, path = leases[0]
            self.assertIsNone(cache.create(TRANSFER_ID))
            self.assertIsNone(cache.take(REQUEST_ID, identity, 0))
            receipt = cache.settle(identity, keep=True, now=0)
            self.assertIsNone(cache.take(TRANSFER_ID, receipt, 1))
            self.assertEqual(cache.take(REQUEST_ID, receipt, 1), path)
            self.assertIsNone(cache.take(REQUEST_ID, receipt, 1))
            cache.expire(120)
            self.assertTrue(path.is_dir())
            renewed = cache.settle(receipt, keep=True, now=120)
            self.assertIsNone(cache.take(REQUEST_ID, receipt, 121))
            cache.expire(240)
            self.assertFalse(path.exists())
            self.assertIsNone(cache.take(REQUEST_ID, renewed, 240))
            command.assert_called_with(["umount", str(path)], seconds=30)
            self.assertIsNotNone(cache.create(TRANSFER_ID))

    def test_recovery_removes_native_socket_after_its_container(self):
        engine = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory(dir="/tmp") as temporary:
            root = Path(temporary)
            for name in ("images", "mounts", "channels", "cgroup"):
                (root / name).mkdir()
            channel = root / "channels" / WORKSPACE_ID
            channel.mkdir(mode=0o700)
            endpoint = channel / "copilot.sock"
            container = "grogu-relay-" + WORKSPACE_ID
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
                listener.bind(str(endpoint))
            original_lstat = Path.lstat
            removed = False

            def owned_inode(path):
                info = original_lstat(path)
                if path == endpoint:
                    self.assertTrue(removed)
                return SimpleNamespace(st_mode=info.st_mode, st_nlink=info.st_nlink,
                                       st_uid=10001 if path == endpoint else 0)

            def command(args, **_):
                nonlocal removed
                if args[0] == "losetup":
                    return b'{"loopdevices":[]}'
                if container in args:
                    self.assertTrue(endpoint.exists())
                    removed = True
                    return b""
                return container.encode() + b"\n"

            with patch.object(engine, "ROOT", root), patch.object(engine, "CGROUP", root / "cgroup"), \
                    patch.object(engine, "command", side_effect=command), \
                    patch.object(Path, "lstat", new=owned_inode):
                engine.Engine.recover(object())
            self.assertTrue(removed)
            self.assertFalse(channel.exists())

    def test_mounted_root_satisfies_unchanged_recovery_custody_guard(self):
        engine = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("images", "mounts"):
                (root / name).mkdir()
            group = root / ("grogu-relay-" + WORKSPACE_ID)
            group.mkdir()

            def unavailable_kernel(args, **_):
                if args[0] == "losetup":
                    return b"/dev/loop42\n"
                if args[0] == "mount":
                    # mke2fs creates a separate root inode with its own 0755 mode.
                    Path(args[-1]).chmod(0o755)
                return b""

            with patch.object(engine, "ROOT", root), \
                    patch.object(engine, "create_leaf", return_value=group), \
                    patch.object(engine, "task_budget_custody"), \
                    patch.object(engine, "command", side_effect=unavailable_kernel), \
                    patch.object(engine, "FileWorker"), \
                    patch.object(engine.os, "posix_fallocate", create=True), \
                    patch.object(engine.os, "chown"):
                workspace = engine.Workspace(WORKSPACE_ID, REQUEST_ID)
            # Only root ownership is synthetic; the inode mode comes from the filesystem.
            with patch.object(Path, "lstat",
                              new=lambda path: SimpleNamespace(st_uid=0, st_mode=path.stat().st_mode)):
                engine.private_directory(workspace.mount)
                workspace.mount.chmod(0o755)
                with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                    engine.private_directory(workspace.mount)

    def test_boot_recovery_reclaims_only_unattached_partial_scratch(self):
        engine = sys.modules["member_worker_relay_engine"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("channels", "images", "mounts", "cgroup"):
                (root / name).mkdir()
            image = root / "images" / (WORKSPACE_ID + ".img")
            image.touch(mode=0o600)
            original_lstat = Path.lstat

            def owned_inode(path):
                info = original_lstat(path)
                if path == image:
                    return SimpleNamespace(st_mode=info.st_mode, st_nlink=info.st_nlink,
                                           st_uid=0, st_size=info.st_size)
                return info

            loops = [{"name": "/dev/loop42", "back-file": str(image)}]

            def command(args, **_):
                return json.dumps({"loopdevices": loops}).encode() if args[0] == "losetup" else b""

            with patch.object(engine, "ROOT", root), patch.object(engine, "CGROUP", root / "cgroup"), \
                    patch.object(engine, "command", side_effect=command), \
                    patch.object(Path, "lstat", new=owned_inode):
                with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                    engine.Engine.recover(object())
                self.assertTrue(image.exists())
                loops.clear()
                engine.Engine.recover(object())
                self.assertFalse(image.exists())


class FileBoundaryTest(unittest.TestCase):
    def setUp(self):
        # The independent filesystem boundary needs real descriptors and actual links.
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        work, stage = self.root / "work", self.root / "stage"
        work.mkdir()
        stage.mkdir()
        self.work = work
        work_fd = os.open(work, os.O_RDONLY | os.O_DIRECTORY)
        stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, work_fd)
        self.addCleanup(os.close, stage_fd)
        self.files = files_module.Files(work_fd, stage_fd)
        self.addCleanup(self.files.abort)
        self.uid_patch = patch.object(files_module, "UID", os.getuid())
        self.gid_patch = patch.object(files_module, "GID", os.getgid())
        self.uid_patch.start()
        self.gid_patch.start()
        self.addCleanup(self.uid_patch.stop)
        self.addCleanup(self.gid_patch.stop)

    def write(self, path, total, data, offset=0, digest=None):
        value = request("workspace.write", workspaceId=WORKSPACE_ID, path=path,
                        transferId=TRANSFER_ID, offset=offset, totalBytes=len(total),
                        sha256=digest or hashlib.sha256(total).hexdigest(),
                        data=base64.b64encode(data).decode())
        protocol.validate_request(value)
        return self.files.write(value)

    def test_binary_staging_keeps_old_file_until_complete_and_pinned(self):
        data = bytes(range(256)) * 400
        self.write("images/input.bin", b"old", b"old")
        self.write("images/input.bin", data, data[:protocol.CHUNK_BYTES])
        self.assertEqual((self.work / "images/input.bin").read_bytes(), b"old")
        with self.assertRaises(protocol.Refused):
            self.write("images/input.bin", data, data[:1], offset=1)
        offset = protocol.CHUNK_BYTES
        while offset < len(data):
            chunk = data[offset:offset + protocol.CHUNK_BYTES]
            result = self.write("images/input.bin", data, chunk, offset)
            offset += len(chunk)
        self.assertEqual(result, {"nextOffset": len(data), "complete": True})
        actual = bytearray()
        for offset in range(0, len(data), 40000):
            result = self.files.read("images/input.bin", offset, 40000)
            actual.extend(base64.b64decode(result["data"]))
        self.assertEqual(bytes(actual), data)
        with self.assertRaises(protocol.Refused):
            self.write("images/input.bin", b"bad", b"bad", digest="0" * 64)
        self.assertEqual((self.work / "images/input.bin").read_bytes(), data)
        self.assertEqual(list((self.root / "stage").iterdir()), [])

    def test_links_special_files_and_parent_replacement_never_escape(self):
        outside = self.root / "outside"
        outside.write_bytes(b"must remain unchanged")
        os.symlink(outside, self.work / "symbolic")
        os.link(outside, self.work / "hard")
        os.symlink(self.root, self.work / "parent")
        os.mkfifo(self.work / "fifo")
        for path in ("symbolic", "hard", "fifo", "parent/outside"):
            for action in (lambda: self.files.read(path, 0, 10),
                           lambda: self.write(path, b"x", b"x")):
                with self.assertRaises((protocol.Refused, OSError)):
                    action()
        self.assertEqual(outside.read_bytes(), b"must remain unchanged")
        self.write("changed", b"original", b"orig")
        os.symlink(outside, self.work / "changed")
        with self.assertRaises((OSError, protocol.Refused)):
            self.write("changed", b"original", b"inal", 4)
        self.assertEqual(outside.read_bytes(), b"must remain unchanged")

    def test_byte_edit_empty_file_and_script_size_do_not_reencode_inputs(self):
        initial = b"a\x00\xffBC"
        self.write("script.py", initial, initial)
        result = self.files.edit({"path": "script.py", "start": 1, "end": 3,
                                  "data": base64.b64encode(b"\x80x").decode()})
        self.assertEqual(result, {"writtenBytes": 5})
        self.assertEqual((self.work / "script.py").read_bytes(), b"a\x80xBC")
        with self.assertRaises(protocol.Refused):
            self.files.edit({"path": "script.py", "start": 0, "end": 100, "data": ""})
        self.assertEqual((self.work / "script.py").read_bytes(), b"a\x80xBC")
        self.write("empty", b"", b"")
        with self.assertRaises(protocol.Refused):
            self.files.script("empty")
        (self.work / "big.py").write_bytes(b"x" * (protocol.TEXT_BYTES + 1))
        with self.assertRaises(protocol.Refused):
            self.files.script("big.py")


if __name__ == "__main__":
    unittest.main()
