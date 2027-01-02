"""Synthetic bootstrap transport proof, not clock, Engine, or native admission."""

import errno
import importlib.util
import json
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
import member_worker_relay as service_module
import member_worker_relay_engine as engine_module
import member_worker_relay_protocol as protocol
import member_worker_resources as resources


guest_spec = importlib.util.spec_from_file_location(
    "member_worker_guest", DEPLOY / "member-worker-guest.py")
guest_module = importlib.util.module_from_spec(guest_spec)
guest_spec.loader.exec_module(guest_module)


BOOT_ID = "11111111-1111-4111-8111-111111111111"
GUEST_ID = "22222222-2222-4222-8222-222222222222"
SAMPLE = 1795997760000000000


def boot_request(op, **fields):
    return {"version": protocol.BOOT_VERSION, "op": op, "bootId": BOOT_ID, **fields}


def member_request():
    return {"version": protocol.VERSION, "op": "readiness", "requestId": BOOT_ID}


class BootstrapTransportTest(unittest.TestCase):
    def adapter(self, ready=True):
        # The external initializer supplies facts; this suite proves only their transport.
        relay = service_module.Relay(SimpleNamespace(available=True, release=MagicMock()))
        relay.dispatch = MagicMock(wraps=relay.dispatch)

        def reply(request):
            if request["op"] == "hello":
                return {**request, "guestBootId": GUEST_ID}
            if request["op"] == "clock":
                return {**request, "readbackUnixTimeNs": request["sampledUnixTimeNs"]}
            return {**request, "ready": ready, "sampledUnixTimeNs": SAMPLE,
                    "readbackUnixTimeNs": SAMPLE + 1}

        adapter = guest_module.GuestBoot({}, death=MagicMock())
        adapter.boot_id, adapter.guest_id = BOOT_ID, GUEST_ID
        adapter.phase, adapter.sample = "ready", SAMPLE
        adapter.relay = relay
        adapter.reply = MagicMock(side_effect=reply)
        adapter.reply_sent = MagicMock()
        adapter.maintenance_tick = MagicMock()
        adapter.shutdown = MagicMock(return_value=True)
        return adapter

    def exchange(self, adapter, *packets, peer=2, on_sent=None):
        client, server = socket.socketpair()
        self.addCleanup(client.close)
        client.settimeout(2)
        service = service_module.Service(None, bootstrap=adapter)
        if on_sent is not None:
            adapter.reply_sent.side_effect = lambda request: on_sent(client, request)
        for packet in packets:
            protocol.send(client, packet)
        service.slots.acquire()
        with patch.object(service_module.socket, "VMADDR_CID_HOST", 2, create=True):
            service.connection(server, (peer, 0))
        for _ in range(5):
            self.assertTrue(service.slots.acquire(blocking=False))
        self.assertFalse(service.slots.acquire(blocking=False))
        for _ in range(5):
            service.slots.release()
        return client

    def read(self, connection):
        return protocol.receive(connection, validator=lambda value: value)

    def assert_closed(self, connection):
        with self.assertRaises((protocol.Refused, OSError)):
            self.read(connection)

    def test_clock_ack_is_written_before_initializer_callback_and_failed_write_never_starts_it(self):
        request = boot_request("clock", guestBootId=GUEST_ID, sampledUnixTimeNs=SAMPLE)
        adapter = self.adapter()

        def ack_written(client, received):
            pending = client.recv(protocol.BOOT_FRAME_BYTES + 4, socket.MSG_PEEK)
            size = int.from_bytes(pending[:4], "big")
            self.assertEqual(len(pending), size + 4)
            self.assertEqual(json.loads(pending[4:]), {**received, "readbackUnixTimeNs": SAMPLE})

        client = self.exchange(adapter, request, on_sent=ack_written)
        self.assertEqual(self.read(client), {**request, "readbackUnixTimeNs": SAMPLE})
        adapter.reply_sent.assert_called_once_with(request)
        self.assert_closed(client)
        adapter = self.adapter()
        with patch.object(service_module, "send", side_effect=OSError("synthetic failed write")), \
                self.assertLogs(service_module.LOG, level="WARNING"):
            client = self.exchange(adapter, request)
        adapter.reply_sent.assert_not_called()
        self.assert_closed(client)
        for after_ack in (False, True):
            with self.subTest(after_ack=after_ack):
                adapter = self.adapter()
                clock = [100]
                receive = service_module.receive
                send = service_module.send

                def expire_receive(connection, **kwargs):
                    result = receive(connection, **kwargs)
                    if not after_ack:
                        clock[0] = 106
                    return result

                def expire_send(connection, value, **kwargs):
                    send(connection, value, **kwargs)
                    clock[0] = 106

                controlled_time = SimpleNamespace(monotonic=lambda: clock[0])
                with patch.object(service_module, "receive", side_effect=expire_receive), \
                        patch.object(service_module, "send", side_effect=expire_send), \
                        patch.object(service_module, "time", controlled_time), \
                        patch.object(protocol, "time", controlled_time), \
                        self.assertLogs(service_module.LOG, level="WARNING"):
                    client = self.exchange(adapter, request)
                adapter.reply_sent.assert_not_called()
                if after_ack:
                    self.assertEqual(self.read(client)["readbackUnixTimeNs"], SAMPLE)
                else:
                    adapter.reply.assert_not_called()
                self.assert_closed(client)

    def test_ready_proof_allows_one_private_exchange_and_no_extra_frame(self):
        adapter = self.adapter()
        hello = boot_request("hello")
        client = self.exchange(adapter, hello)
        self.assertEqual(self.read(client), {**hello, "guestBootId": GUEST_ID})
        self.assert_closed(client)
        request = boot_request("ready", guestBootId=GUEST_ID, control=True)
        member = member_request()
        client = self.exchange(adapter, request, member, member)
        self.assertEqual(self.read(client), {**request, "ready": True,
                                            "sampledUnixTimeNs": SAMPLE,
                                            "readbackUnixTimeNs": SAMPLE + 1})
        self.assertEqual(self.read(client), {**member, "ready": True})
        adapter.relay.dispatch.assert_called_once_with(member)
        self.assert_closed(client)
        for ready, control in ((False, True), (True, False)):
            with self.subTest(ready=ready, control=control):
                adapter = self.adapter(ready)
                request = boot_request("ready", guestBootId=GUEST_ID, control=control)
                client = self.exchange(adapter, request, member)
                self.assertEqual(self.read(client)["ready"], ready)
                adapter.relay.dispatch.assert_not_called()
                self.assert_closed(client)

    def test_opt_in_turn_reports_frame_receipt_before_json_parsing(self):
        request = boot_request("ready", guestBootId=GUEST_ID, control=True)
        member = {**member_request(), "op": "native.exchange", "requestId": GUEST_ID,
                  "workspaceId": BOOT_ID, "jobId": BOOT_ID, "frame": {
                      "type": "turn", "turnId": BOOT_ID, "clientTurnId": GUEST_ID,
                      "model": "gpt-6-luna", "prompt": "synthetic", "tools": [],
                  }}
        parse = protocol.json.loads
        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                adapter = self.adapter()
                adapter.relay.dispatch.return_value = {**member_request(), "admitted": True}
                if enabled:
                    member["frame"]["traceWarmSdk"] = True
                marks = [10_000_000, 30_000_000]

                def parse_at(value, **kwargs):
                    if '"native.exchange"' in value:
                        marks.append(99_000_000)
                    return parse(value, **kwargs)

                with patch.object(service_module, "monotonic_ns", side_effect=lambda: marks.pop(0)), \
                        patch.object(protocol.json, "loads", side_effect=parse_at), \
                        patch.object(guest_module, "write_console_line") as console:
                    client = self.exchange(adapter, request, member)
                    self.assertTrue(self.read(client)["ready"])
                    self.assertTrue(self.read(client)["admitted"])
                    if enabled:
                        console.assert_called_once_with(
                            f"GROGU_SEND_TRANSIT_GUEST:{BOOT_ID}:{GUEST_ID}:20000000")
                    else:
                        console.assert_not_called()

    def test_invalid_boot_input_and_non_host_peer_never_reach_adapter(self):
        invalid = (
            member_request(),
            {**boot_request("hello"), "extra": 1},
            boot_request("hello", bootId="00000000-0000-0000-0000-000000000000"),
            boot_request("clock", guestBootId=GUEST_ID, sampledUnixTimeNs=True),
            boot_request("clock", guestBootId=GUEST_ID, sampledUnixTimeNs=1.0),
            boot_request("clock", guestBootId=GUEST_ID, sampledUnixTimeNs=2**63),
            boot_request("ready", guestBootId=GUEST_ID, control=1),
        )
        for request in invalid:
            with self.subTest(request=request), self.assertLogs(service_module.LOG, level="WARNING"):
                adapter = self.adapter()
                client = self.exchange(adapter, request)
                adapter.reply.assert_not_called()
                adapter.reply_sent.assert_not_called()
                self.assert_closed(client)
        adapter = self.adapter()
        client = self.exchange(adapter, boot_request("hello"), peer=3)
        adapter.reply.assert_not_called()
        self.assert_closed(client)
        for invalid_reply in (
            {**boot_request("hello"), "guestBootId": GUEST_ID, "error": "not-ready"},
            {**boot_request("ready", guestBootId=GUEST_ID, control=True), "ready": 1,
             "sampledUnixTimeNs": SAMPLE, "readbackUnixTimeNs": SAMPLE},
        ):
            with self.subTest(reply=invalid_reply), self.assertLogs(service_module.LOG, level="WARNING"):
                adapter = self.adapter()
                adapter.reply.side_effect = None
                adapter.reply.return_value = invalid_reply
                request = {key: value for key, value in invalid_reply.items()
                           if key in {"version", "op", "bootId", "guestBootId", "control"}}
                if request["op"] == "hello":
                    request.pop("guestBootId")
                client = self.exchange(adapter, request)
                adapter.reply_sent.assert_not_called()
                self.assert_closed(client)

    def test_live_scope_relay_and_deadline_are_rechecked_after_frame_and_before_write(self):
        for failure in ("revoked", "replaced", "expired", "after-dispatch"):
            with self.subTest(failure=failure):
                adapter = self.adapter()
                admitted = adapter.relay
                original_receive = service_module.receive
                original_dispatch = admitted.dispatch
                clock = [100]

                def receive(connection, **kwargs):
                    value = original_receive(connection, **kwargs)
                    if value["version"] == protocol.VERSION:
                        if failure == "revoked":
                            adapter.phase = "stopping"
                        elif failure == "replaced":
                            adapter.relay = self.adapter().relay
                        elif failure == "expired":
                            clock[0] = 106
                    return value

                def dispatch(request):
                    result = original_dispatch(request)
                    adapter.phase = "stopping"
                    return result

                if failure == "after-dispatch":
                    admitted.dispatch = MagicMock(side_effect=dispatch)
                controlled_time = SimpleNamespace(monotonic=lambda: clock[0])
                with patch.object(service_module, "receive", side_effect=receive), \
                        patch.object(service_module, "time", controlled_time), \
                        patch.object(protocol, "time", controlled_time), \
                        self.assertLogs(service_module.LOG, level="WARNING"):
                    client = self.exchange(adapter, boot_request("ready", guestBootId=GUEST_ID,
                                                                  control=True), member_request())
                self.assertTrue(self.read(client)["ready"])
                self.assert_closed(client)
                self.assertEqual(admitted.dispatch.call_count, int(failure == "after-dispatch"))

    def test_workspace_open_engine_fault_keeps_its_reason_when_the_reply_is_fenced(self):
        with patch.object(engine_module.Engine, "admit"):
            engine = engine_module.Engine("synthetic", "/synthetic/seccomp", "synthetic")
        engine.available = True
        adapter = guest_module.GuestBoot({}, death=MagicMock())
        adapter.boot_id, adapter.guest_id = BOOT_ID, GUEST_ID
        adapter.phase, adapter.sample = "ready", SAMPLE
        adapter.relay = service_module.Relay(engine)
        open_request = {
            **member_request(), "op": "workspace.open", "workspaceId": GUEST_ID,
            "memberKey": BOOT_ID,
        }
        with patch.object(guest_module.os, "geteuid", return_value=0), \
                patch.object(service_module, "Workspace", side_effect=OSError("private path")), \
                self.assertLogs(service_module.LOG, level="WARNING") as logs:
            client = self.exchange(adapter, boot_request("ready", guestBootId=GUEST_ID,
                                                          control=True), open_request)
        self.assertTrue(self.read(client)["ready"])
        self.assert_closed(client)
        self.assertFalse(engine.available)
        self.assertEqual(adapter.relay.workspaces, {})
        adapter.death.record_failure.assert_called_once_with(
            "member-write:engine-workspace-open:refused")
        self.assertTrue(any("reason=engine-workspace-open" in entry for entry in logs.output))
        self.assertFalse(any("private path" in entry for entry in logs.output))

    def test_scratch_allocation_failure_settles_and_replies_before_retry(self):
        with patch.object(engine_module.Engine, "admit"):
            engine = engine_module.Engine("synthetic", "/synthetic/seccomp", "synthetic")
        engine.available = True
        adapter = guest_module.GuestBoot({}, death=MagicMock())
        adapter.boot_id, adapter.guest_id = BOOT_ID, GUEST_ID
        adapter.phase, adapter.sample = "ready", SAMPLE
        adapter.relay = service_module.Relay(engine, workspace_open_receipt=guest_module.report_workspace_open)
        open_request = {
            **member_request(), "op": "workspace.open", "workspaceId": GUEST_ID,
            "memberKey": BOOT_ID,
        }
        boot = boot_request("ready", guestBootId=GUEST_ID, control=True)

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            for name in ("images", "mounts", "cgroups"):
                (root / name).mkdir()

            def create_group(name):
                group = root / "cgroups" / name
                group.mkdir()
                return group

            first_group = True

            def task_custody(group):
                nonlocal first_group
                if first_group:
                    first_group = False
                    return resources.task_budget_custody(group)

            mkfs_failed = False
            mount_failed = False
            attached = False
            mounted = False
            clock = [100]
            raced = False
            selecting = False
            image = root / "images" / (GUEST_ID + ".img")
            mount = root / "mounts" / GUEST_ID
            image_open_failed = False
            open_file = engine_module.os.open

            def open_image(path, *args, **kwargs):
                nonlocal image_open_failed
                if path == image and not image_open_failed:
                    image_open_failed = True
                    raise OSError(errno.EACCES, "private path")
                return open_file(path, *args, **kwargs)

            def command(args, **_):
                nonlocal mkfs_failed, mount_failed, attached, mounted, raced, selecting
                if args[0] == "mkfs.ext4" and not mkfs_failed:
                    mkfs_failed = True
                    raise protocol.Refused("internal-error")
                if args[:2] == ["losetup", "--find"]:
                    self.assertFalse(selecting, "overlapping loop selection")
                    if not raced:
                        raced = True
                        selecting = True
                        competing = self.exchange(adapter, boot, {**open_request, "workspaceId": BOOT_ID})
                        selecting = False
                        self.assertTrue(self.read(competing)["ready"])
                        self.assertEqual(self.read(competing)["error"], "capacity")
                        self.assertFalse((root / "images" / (BOOT_ID + ".img")).exists())
                    self.assertFalse(attached)
                    attached = True
                    return b"/dev/loop42\n"
                if args[:2] == ["losetup", "--json"]:
                    loops = [{"name": "/dev/loop42", "back-file": str(image)}] if attached else []
                    return json.dumps({"loopdevices": loops}).encode()
                if args[0] == "mount" and not mount_failed:
                    mount_failed = mounted = True
                    raise protocol.Refused("not-ready")
                if args[0] == "findmnt":
                    filesystems = [{"target": str(mount), "fstype": "ext4"}] if mounted else []
                    return json.dumps({"filesystems": filesystems}).encode()
                if args[0] == "umount":
                    self.assertTrue(image.exists())
                    # The rollback completes after the ordinary frame deadline.
                    clock[0] += 6
                    mounted = False
                if args[:2] == ["losetup", "--detach"]:
                    self.assertFalse(mounted)
                    attached = False
                return b""

            with patch.object(guest_module.os, "geteuid", return_value=0), \
                    patch.object(guest_module, "write_console_line") as written, \
                    patch.object(service_module, "time", SimpleNamespace(monotonic=lambda: clock[0])), \
                    patch.object(protocol, "time", SimpleNamespace(monotonic=lambda: clock[0])), \
                    patch.object(engine_module, "ROOT", root), \
                    patch.object(engine_module, "create_leaf", side_effect=create_group), \
                    patch.object(resources, "CGROUP", root / "cgroups"), \
                    patch.object(engine_module, "task_budget_custody", side_effect=task_custody), \
                    patch.object(engine_module.os, "open", side_effect=open_image), \
                    patch.object(engine_module.os, "posix_fallocate", create=True,
                                 side_effect=[OSError(errno.ENOSPC, "private path"), None, None, None, None]), \
                    patch.object(engine_module.os, "chown"), \
                    patch.object(engine_module, "command", side_effect=command), \
                    patch.object(engine_module, "FileWorker"):
                for reason, diagnostic in (
                    ("workspace-open-failed", f"cgroup:errno-{errno.ENOENT}"),
                    ("workspace-open-failed", f"image-open:errno-{errno.EACCES}"),
                    ("capacity", f"fallocate:errno-{errno.ENOSPC}"),
                    ("workspace-open-failed", "mkfs:refused"),
                    ("workspace-open-failed", "mount:refused"),
                ):
                    client = self.exchange(adapter, boot, open_request)
                    self.assertTrue(self.read(client)["ready"])
                    reply = self.read(client)
                    self.assertEqual(reply["error"], reason)
                    self.assertEqual(reply.get("workspaceOpenDiagnostic"), diagnostic)
                    self.assertFalse(attached)
                    self.assertFalse(mounted)
                    for name in ("images", "mounts", "cgroups"):
                        self.assertEqual(list((root / name).iterdir()), [])
                client = self.exchange(adapter, boot, open_request)
                self.assertTrue(self.read(client)["ready"])
                self.assertTrue(self.read(client)["opened"])
                adapter.death.record_failure.assert_not_called()
                self.assertEqual(written.call_args_list, [
                    call(f"GROGU_WORKSPACE_OPEN:cgroup:errno-{errno.ENOENT}:settled"),
                    call(f"GROGU_WORKSPACE_OPEN:image-open:errno-{errno.EACCES}:settled"),
                    call(f"GROGU_WORKSPACE_OPEN:fallocate:errno-{errno.ENOSPC}:settled"),
                    call("GROGU_WORKSPACE_OPEN:mkfs:refused:settled"),
                    call("GROGU_WORKSPACE_OPEN:loop:busy:settled"),
                    call("GROGU_WORKSPACE_OPEN:mount:refused:settled"),
                ])

    def test_scratch_image_eio_replies_then_refuses_readiness(self):
        with patch.object(engine_module.Engine, "admit"):
            engine = engine_module.Engine("synthetic", "/synthetic/seccomp", "synthetic")
        engine.available = True
        adapter = guest_module.GuestBoot({}, death=MagicMock())
        adapter.boot_id, adapter.guest_id = BOOT_ID, GUEST_ID
        adapter.phase, adapter.sample = "ready", SAMPLE
        adapter.relay = service_module.Relay(engine, workspace_open_receipt=guest_module.report_workspace_open)
        request = {**member_request(), "op": "workspace.open", "workspaceId": GUEST_ID,
                   "memberKey": BOOT_ID}
        with tempfile.TemporaryDirectory() as directory:
            group = Path(directory) / "cgroup"
            group.mkdir()
            with patch.object(guest_module.os, "geteuid", return_value=0), \
                    patch.object(guest_module, "write_console_line") as written, \
                    patch.object(engine_module, "create_leaf", return_value=group), \
                    patch.object(engine_module, "task_budget_custody"), \
                    patch.object(engine_module.os, "open", side_effect=OSError(errno.EIO, "private path")):
                client = self.exchange(adapter, boot_request("ready", guestBootId=GUEST_ID,
                                                              control=True), request)
                self.assertTrue(self.read(client)["ready"])
                reply = self.read(client)
                self.assertEqual(reply["error"], "workspace-open-failed")
                self.assertEqual(reply["workspaceOpenDiagnostic"], f"image-open:errno-{errno.EIO}")
                self.assertFalse(group.exists())
                written.assert_called_once_with(f"GROGU_WORKSPACE_OPEN:image-open:errno-{errno.EIO}:settled")
                probe = self.exchange(adapter, boot_request("ready", guestBootId=GUEST_ID, control=False))
                self.assert_closed(probe)
        adapter.death.record_failure.assert_called_once_with("ready:engine-workspace-io:refused")

    def test_bootstrap_shutdown_owns_custody_and_legacy_main_stays_disabled(self):
        for settled in (True, False):
            with self.subTest(settled=settled):
                adapter = self.adapter()
                adapter.relay = None
                adapter.shutdown.return_value = settled
                service = service_module.Service(None, bootstrap=adapter)
                service.stop.set()
                listener = MagicMock()
                listener.__enter__.return_value = listener
                with patch.object(service_module.socket, "socket", return_value=listener), \
                        patch.object(service_module.socket, "AF_VSOCK", 40, create=True), \
                        patch.object(service_module.socket, "VMADDR_CID_ANY", -1, create=True):
                    if settled:
                        service.run()
                    else:
                        with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                            service.run()
                adapter.shutdown.assert_called_once_with()
        adapter = self.adapter()
        admitted = adapter.relay
        admitted.expire = MagicMock(wraps=admitted.expire)
        admitted.shutdown = MagicMock(wraps=admitted.shutdown)
        adapter.relay = None
        service = service_module.Service(None, bootstrap=adapter)
        listener = MagicMock()
        listener.__enter__.return_value = listener
        accepts = 0

        def accept():
            nonlocal accepts
            accepts += 1
            if accepts == 1:
                admitted.expire.assert_not_called()
                adapter.relay = admitted
            else:
                service.stop.set()
            raise socket.timeout()

        listener.accept.side_effect = accept
        with patch.object(service_module.socket, "socket", return_value=listener), \
                patch.object(service_module.socket, "AF_VSOCK", 40, create=True), \
                patch.object(service_module.socket, "VMADDR_CID_ANY", -1, create=True):
            service.run()
        admitted.expire.assert_called_once()
        admitted.shutdown.assert_not_called()
        admitted.engine.release.assert_not_called()
        adapter.shutdown.assert_called_once_with()
        with patch.object(service_module.os, "geteuid", return_value=0), \
                patch.object(service_module.sys, "argv", ["member_worker_relay.py"]), \
                patch.object(service_module, "PRODUCTION_PINS",
                             {"image": "synthetic", "seccomp": "/synthetic/seccomp.json",
                              "seccompSha256": "0" * 64}), \
                patch.object(service_module, "Engine", create=True,
                             side_effect=AssertionError("Clockless Engine admission attempted")):
            with self.assertRaisesRegex(protocol.Refused, "not-ready"):
                service_module.main()


if __name__ == "__main__":
    unittest.main()
