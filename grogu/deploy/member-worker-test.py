"""Focused bootstrap tests. No VM, service, network, or real guest state."""

import importlib.util
import hashlib
import io
import json
from pathlib import Path
import socket
import struct
import os
import selectors
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


health = load("member-worker-health")
prepare = load("member-worker-prepare")
media = load("member-worker-media")
resources = load("member_worker_resources")
sys.modules["member_worker_resources"] = resources
control = load("member-worker-guest")


class BootstrapTests(unittest.TestCase):
    def test_guest_boot_clock_is_once_bound_and_reports_actual_readback(self):
        boot_id = "11111111-1111-4111-8111-111111111111"
        hello = {"version": "member-worker-boot-v1", "op": "hello", "bootId": boot_id}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns") as setter, \
                patch.object(control.time, "time_ns", return_value=1796000000000000050):
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": 1796000000000000000}
            with self.assertRaisesRegex(ValueError, "generation changed"):
                boot.reply({**clock, "guestBootId": "22222222-2222-4222-8222-222222222222"})
            setter.assert_not_called()
            self.assertEqual(boot.reply(clock), {**clock, "readbackUnixTimeNs": 1796000000000000050})
            setter.assert_called_once_with(control.time.CLOCK_REALTIME, 1796000000000000000)
            with self.assertRaisesRegex(ValueError, "already consumed"):
                boot.reply(clock)
            ready = {**hello, "op": "ready", "guestBootId": ack["guestBootId"], "control": False}
            with self.assertRaisesRegex(ValueError, "acknowledgement is incomplete"):
                boot.reply(ready)
            self.assertIsNone(boot.thread)
            self.assertFalse(boot.live(boot_id, ack["guestBootId"]))

    def test_guest_clock_syscall_failure_cannot_be_replayed(self):
        hello = {"version": "member-worker-boot-v1", "op": "hello",
                 "bootId": "11111111-1111-4111-8111-111111111111"}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns", side_effect=OSError("synthetic refusal")) as setter:
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": 1796000000000000000}
            with self.assertRaisesRegex(OSError, "synthetic refusal"):
                boot.reply(clock)
            with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                boot.reply(clock)
            self.assertEqual(setter.call_count, 1)
            self.assertIsNone(boot.thread)

    def test_production_composition_refuses_absent_admission_before_outputs(self):
        sources = {name: "pass\n" for name in prepare.RELAY_FILES}
        sources["member_worker_relay.py"] = "PRODUCTION_PINS = None\n"
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve() / "new-stage"
            with patch.object(media.sys, "platform", "darwin"), \
                    patch.object(media.os, "getuid", return_value=501), \
                    patch.object(media, "fetch_relay_sources", return_value=sources), \
                    patch.object(media.urllib.request, "urlopen") as network:
                with self.assertRaisesRegex(ValueError, "remains disabled"):
                    media.prepare(stage, "service", Path("/synthetic/image.tar"), "a" * 64)
            self.assertFalse(stage.exists())
            network.assert_not_called()
            with self.assertRaisesRegex(ValueError, "never a refreshed seed"):
                media.refresh_seed(stage, "service")

    def test_acknowledged_clock_start_failure_refuses_readiness_and_settles(self):
        hello = {"version": "member-worker-boot-v1", "op": "hello",
                 "bootId": "11111111-1111-4111-8111-111111111111"}
        with patch.object(control.os, "geteuid", return_value=0), \
                patch.object(control.time, "clock_settime_ns"), \
                patch.object(control.time, "time_ns", return_value=1796000000000000050), \
                patch.object(control.threading.Thread, "start", side_effect=RuntimeError("synthetic capacity")), \
                patch.object(control, "STOP_EXECUTION", threading.Event()):
            boot = control.GuestBoot({})
            ack = boot.reply(hello)
            clock = {**hello, "op": "clock", "guestBootId": ack["guestBootId"],
                     "sampledUnixTimeNs": 1796000000000000000}
            boot.reply(clock)
            with self.assertRaisesRegex(ValueError, "initialization could not start"):
                boot.reply_sent(clock)
            ready = {**hello, "op": "ready", "guestBootId": ack["guestBootId"], "control": False}
            with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                boot.reply(ready)
            self.assertIs(boot.shutdown(), True)

    def test_installed_engine_reuse_admits_exact_bytes_and_refuses_changed_or_extra_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory).resolve()
            archive_path, installed = directory / "engine.tar", directory / "installed"
            with tarfile.open(archive_path, "w") as archive:
                entry = tarfile.TarInfo("bin/engine")
                entry.mode, entry.size = 0o755, 3
                archive.addfile(entry, io.BytesIO(b"abc"))
            control.extract(archive_path, installed)
            original_lstat = Path.lstat

            def root_metadata(path, *args, **kwargs):
                info = original_lstat(path, *args, **kwargs)
                return SimpleNamespace(st_uid=0, st_mode=info.st_mode, st_nlink=info.st_nlink,
                                       st_size=info.st_size)

            with patch.object(Path, "lstat", root_metadata):
                control.extract(archive_path, installed, reuse=True)
                (installed / "bin").chmod(0o777)
                with self.assertRaisesRegex(ValueError, "custody is unavailable"):
                    control.extract(archive_path, installed, reuse=True)
                self.assertEqual((installed / "bin").stat().st_mode & 0o777, 0o777)
                (installed / "bin").chmod(0o755)
                (installed / "bin/engine").write_bytes(b"xyz")
                with self.assertRaisesRegex(ValueError, "Installed engine bytes changed"):
                    control.extract(archive_path, installed, reuse=True)
                self.assertEqual((installed / "bin/engine").read_bytes(), b"xyz")
                (installed / "bin/engine").write_bytes(b"abc")
                (installed / "unexpected").write_bytes(b"unknown")
                with self.assertRaisesRegex(ValueError, "unknown paths"):
                    control.extract(archive_path, installed, reuse=True)
                self.assertTrue((installed / "unexpected").exists())

    def test_production_payload_refuses_extra_links_and_actual_slot_overflow(self):
        limits = prepare.service_limits()
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve()
            stage.chmod(0o700)
            for name in limits:
                (stage / name).write_bytes(b"synthetic")
                (stage / name).chmod(0o600)
            self.assertEqual(set(media.service_payload(stage, limits)), set(limits))
            extra = stage / "prototype"
            extra.write_bytes(b"not an installer input")
            with self.assertRaisesRegex(ValueError, "exactly the installer's six inputs"):
                media.service_payload(stage, limits)
            extra.unlink()
            worker = stage / "worker"
            worker.unlink()
            worker.symlink_to(stage / "kernel")
            with self.assertRaisesRegex(ValueError, "without links"):
                media.service_payload(stage, limits)
            worker.unlink()
            worker.write_bytes(b"synthetic")
            worker.chmod(0o600)
            with (stage / "seed.iso").open("wb") as output:
                output.truncate(limits["seed.iso"] + 1)
            with self.assertRaisesRegex(ValueError, "installer slot: seed.iso"):
                media.service_payload(stage, limits)

    def test_health_request_and_response(self):
        host, guest = socket.socketpair()
        with host, guest:
            host.sendall(struct.pack("!I", len(health.REQUEST)) + health.REQUEST)
            health.handshake(guest)
            self.assertEqual(host.recv(256), struct.pack("!I", len(health.RESPONSE)) + health.RESPONSE)

    def test_refuse_length_before_body_read(self):
        for count in (0, 257, 0xFFFFFFFF):
            with self.subTest(count=count):
                host, guest = socket.socketpair()
                with host, guest:
                    host.sendall(struct.pack("!I", count))
                    with self.assertRaises(ValueError):
                        health.handshake(guest)

    def test_refuse_unknown_and_truncated_request(self):
        for data in (b"X" * len(health.REQUEST), b"x"):
            host, guest = socket.socketpair()
            with host, guest:
                host.sendall(struct.pack("!I", len(health.REQUEST)) + data)
                host.shutdown(socket.SHUT_WR)
                with self.assertRaises(ValueError):
                    health.handshake(guest)

    def test_deadline_does_not_reset_per_read(self):
        host, guest = socket.socketpair()
        with host, guest:
            host.sendall(b"\x00")
            with patch.object(health.time, "monotonic", side_effect=[0, 0, 6]):
                with self.assertRaises(TimeoutError):
                    health.handshake(guest)

    def test_seed_only_contains_trusted_probe(self):
        seed = prepare.seed_user_data("print('synthetic')")
        self.assertIn("      print('synthetic')", seed)
        self.assertIn("package_update: false", seed)
        self.assertIn("resize_rootfs: false", seed)
        control_seed = prepare.seed_user_data("print('synthetic')", "capacity", "a" * 64)
        self.assertIn("path: /usr/local/lib/member_worker_resources.py", control_seed)
        self.assertIn("path: /usr/local/lib/member-worker-guest.py", control_seed)

    def test_shared_policy_constructs_default_and_fixed_operator_capacity_boundaries(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(resources, "CGROUP", Path(directory)):
            for name, trial, tasks, shm in (
                ("grogu-relay-ordinary", False, "64", "64"),
                ("grogu-proof-default", False, "64", "64"),
                ("grogu-proof-capacity", True, "128", "32"),
            ):
                group = resources.create_leaf(name, capacity_trial=trial)
                self.assertEqual((group / "pids.max").read_text(), tasks)
                self.assertEqual((group / "memory.max").read_text(), str(512 * 1024**2))
                self.assertEqual((group / "memory.swap.max").read_text(), "0")
                args = resources.container_args(name, name, "fixture-image", Path("/fixture"),
                                                capacity_trial=trial)
                for flag in ("--pids-limit=" + tasks, "--shm-size=" + shm + "m",
                             "--network=none", "--read-only", "--cap-drop=ALL",
                             "--memory=512m", "--memory-swap=512m"):
                    self.assertIn(flag, args)
            with self.assertRaises(ValueError):
                resources.create_leaf("grogu-relay-forbidden", capacity_trial=True)
            self.assertFalse((Path(directory) / "grogu-relay-forbidden").exists())
            with self.assertRaises(ValueError):
                resources.container_args("grogu-relay-forbidden", "grogu-proof-capacity",
                                         "fixture-image", Path("/fixture"), capacity_trial=True)

    def test_refuse_unsafe_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / "source.tar.gz"
            with tarfile.open(archive, "w:gz") as output:
                for name in ("README", "noble-server-cloudimg-arm64.img"):
                    entry = tarfile.TarInfo(name)
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "/etc/passwd"
                    output.addfile(entry)
            with self.assertRaises(ValueError):
                prepare.extract_root(archive, Path(directory) / "root.img")
            self.assertFalse((Path(directory) / "root.img").exists())

    def test_aggregate_admission_checks_semantic_kernel_io_limits(self):
        original_read = Path.read_text

        def read_device(path, *args, **kwargs):
            if path == Path("/sys/class/block/vda/dev"):
                return "253:0\n"
            return original_read(path, *args, **kwargs)

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(resources, "CGROUP", Path(directory)), \
                patch.object(Path, "read_text", new=read_device):
            group = Path(directory)
            for name, value in (("cpu.max", "100000 100000"),
                                ("memory.max", "1073741824"), ("memory.swap.max", "0")):
                (group / name).write_text(value)
            for record in (
                "253:0 rbps=10485760 wbps=10485760 riops=max wiops=max\n",
                "253:0 wiops=max wbps=10485760 riops=max rbps=10485760\n",
                "253:0 rbps=10485760 wbps=10485760\n",
            ):
                with self.subTest(record=record):
                    (group / "io.max").write_text(record)
                    resources.verify_aggregate()
            for record in (
                "",
                "253:0 rbps=max wbps=10485760",
                "253:0 rbps=10485760 wbps=20971520",
                "253:1 rbps=10485760 wbps=10485760",
                "253:0 rbps=10485760",
                "253:0 rbps=10485760 wbps=10485760 rbps=10485760",
                "253:0 rbps=10485760 wbps=10485760 riops=10 wiops=max",
                "253:0 rbps=10485760 wbps=10485760 unknown=max",
                "253:0 rbps=10485760 wbps=10485760 malformed",
                "253:0 rbps=10485760 wbps=10485760\n253:1 rbps=max wbps=max",
            ):
                with self.subTest(record=record):
                    (group / "io.max").write_text(record)
                    with self.assertRaisesRegex(RuntimeError, "backing-device I/O"):
                        resources.verify_aggregate()

    def test_bootstrap_materializes_admitted_seccomp_in_private_guest_custody(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            root, inputs = directory / "root", directory / "media"
            inputs.mkdir()
            profile = b'{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[]}\n'
            (inputs / "seccomp.json").write_bytes(profile)
            controllers = directory / "controllers"
            controllers.write_text("cpu memory pids io\n")

            def execute(args, **kwargs):
                return 0, {
                    "findmnt": b"/dev/vda\n", "blockdev": b"8589934592\n",
                }.get(args[0], b"")

            with patch.multiple(control, ROOT=root, MEDIA=inputs, EVIDENCE={},
                                OPERATOR_EPOCH=1795944128, MANIFEST_SHA="a" * 64, create=True):
                with patch.object(control.os, "geteuid", return_value=0), \
                        patch.object(control.os, "statvfs",
                                     return_value=SimpleNamespace(f_blocks=8 * 1024**3, f_frsize=1)), \
                        patch.object(control, "Path", side_effect=lambda value:
                                     controllers if value == "/sys/fs/cgroup/cgroup.controllers"
                                     else Path(value)), \
                        patch.object(control, "execute", side_effect=execute), \
                        patch.object(control, "verify_media"), \
                        patch.object(control, "extract",
                                     side_effect=RuntimeError("Stop before engine installation.")), \
                        patch.dict(os.environ):
                    with self.assertRaisesRegex(RuntimeError, "Stop before engine installation"):
                        control.bootstrap()
                installed = root / "seccomp.json"
                self.assertEqual(installed.read_bytes(), profile)
                self.assertEqual(installed.stat().st_mode & 0o777, 0o600)
                self.assertEqual(installed.stat().st_uid, os.getuid())
                self.assertEqual(installed.stat().st_nlink, 1)
                self.assertEqual(control.EVIDENCE["seccompSHA256"], hashlib.sha256(profile).hexdigest())

    def test_refuse_unpinned_download(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(prepare.urllib.request, "urlopen", return_value=io.BytesIO(b"not Ubuntu")):
                with self.assertRaisesRegex(ValueError, "source pin"):
                    prepare.download(next(iter(prepare.PINS)), Path(directory) / "download")

    def test_control_media_refuses_links_traversal_and_expansion(self):
        for name, kind, size in (("../escape", tarfile.REGTYPE, 0),
                                 ("link", tarfile.SYMTYPE, 0),
                                 ("large", tarfile.REGTYPE, 5)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "input.tar"
                with tarfile.open(path, "w") as archive:
                    entry = tarfile.TarInfo(name)
                    entry.type, entry.size = kind, size
                    archive.addfile(entry, io.BytesIO(b"x" * size))
                with tarfile.open(path) as archive:
                    with self.assertRaises(ValueError):
                        media.safe_entries(archive, limit=4)
                with self.assertRaises(ValueError):
                    control.extract(path, Path(directory) / "output", limit=4)
                self.assertFalse((Path(directory) / "escape").exists())

    def test_build_admits_canonical_recipe_but_refuses_unknown_files_before_inputs(self):
        recipe = Path(__file__).resolve().parents[1] / "member-runtime"
        for unknown in (False, True):
            with self.subTest(unknown=unknown), tempfile.TemporaryDirectory() as directory:
                root, inputs = Path(directory) / "root", Path(directory) / "media"
                root.mkdir()
                inputs.mkdir()
                with tarfile.open(inputs / "recipe.tar", "w") as archive:
                    for source in sorted(recipe.iterdir()):
                        if source.is_file():
                            archive.add(source, arcname=source.name)
                    if unknown:
                        archive.addfile(tarfile.TarInfo("unknown.mjs"))
                with tarfile.open(inputs / "inputs.tar", "w"):
                    pass
                refusal = "reviewed recipe has unknown or missing files" if unknown \
                    else "image handoff has unknown artifact roots"
                with patch.multiple(control, ROOT=root, MEDIA=inputs, EVIDENCE={}):
                    with self.assertRaisesRegex(ValueError, refusal):
                        control.build()

    def test_control_result_has_bounded_report_and_artifact_frames(self):
        host, guest = socket.socketpair()
        control.END = time.monotonic() + 5
        with host, guest:
            report = {"ok": True, "operation": "bootstrap", "evidence": {}}
            control.send_result(guest, report)
            count = struct.unpack("!I", host.recv(4))[0]
            self.assertLessEqual(count, 65536)
            self.assertEqual(json.loads(host.recv(count)), report)
            self.assertEqual(host.recv(4), b"\0\0\0\0")
            with self.assertRaisesRegex(ValueError, "64 KiB"):
                control.send_result(guest, {"output": "x" * 65536})

    def test_producer_retains_harness_failure_in_the_bounded_control_report(self):
        partial = {"completed": False, "stage": {"name": "synthetic-control"}}

        def refused_harness(engine, evidence=None):
            target = {} if evidence is None else evidence
            target.update(partial)
            raise RuntimeError("not-ready")

        modules = {
            "member_worker_relay": SimpleNamespace(PRODUCTION_PINS=None),
            "member_worker_relay_engine": SimpleNamespace(
                Engine=lambda *_: SimpleNamespace(release=lambda: None)),
            "member_worker_relay_protocol": SimpleNamespace(Refused=RuntimeError),
            "member_worker_relay_proof": SimpleNamespace(run=refused_harness),
        }
        with patch.dict(sys.modules, modules), \
                patch.object(control, "RELAY_SOURCE_SHA256", {}, create=True), \
                patch.object(control, "RELAY_SOURCE_REVISION", "a" * 40, create=True), \
                patch.object(control, "EVIDENCE", {}), \
                patch.object(control, "sha", return_value="b" * 64):
            with self.assertRaisesRegex(ValueError, "Fixed relay proof refused: not-ready"):
                control.prove_relay("synthetic-image")
            self.assertEqual(control.EVIDENCE["relay"], partial)
            host, guest = socket.socketpair()
            control.END = time.monotonic() + 5
            with host, guest:
                control.send_result(guest, {"ok": False, "evidence": control.EVIDENCE})
                count = int.from_bytes(host.recv(4), "big")
                report = json.loads(host.recv(count))
                self.assertEqual(report["evidence"]["relay"], partial)

    def test_wrong_control_mode_cannot_be_seeded(self):
        with self.assertRaises(ValueError):
            prepare.seed_user_data("", "member-shell", "a" * 64)

    def test_relay_seed_refuses_unknown_source_and_utf8_over_budget(self):
        sources = {name: "pass" for name in prepare.RELAY_FILES}
        with self.assertRaisesRegex(ValueError, "exact published source"):
            prepare.seed_user_data("", "relay-proof", "a" * 64,
                                   {"../escape.py": "pass"}, "b" * 40)
        with self.assertRaisesRegex(ValueError, "Only the fixed relay proof"):
            prepare.seed_user_data("", relay_sources=sources, relay_revision="b" * 40)
        sources[prepare.RELAY_FILES[0]] = "\u20ac" * 21846
        with self.assertRaisesRegex(ValueError, "per-file code budget"):
            prepare.seed_user_data("", "relay-proof", "a" * 64, sources, "b" * 40)

    def test_relay_download_refuses_changed_source_before_seeding(self):
        with tempfile.TemporaryDirectory() as directory:
            resource = Path(directory) / "member_worker_resources.py"
            resource.write_bytes(b"synthetic resource owner\n")
            pins = {name: hashlib.sha256(b"pinned source\n").hexdigest()
                    for name in prepare.RELAY_FILES}
            pins[resource.name] = hashlib.sha256(resource.read_bytes()).hexdigest()
            with patch.object(media, "__file__", str(Path(directory) / "member-worker-media.py")):
                with patch.object(media.urllib.request, "urlopen",
                                  return_value=io.BytesIO(b"changed source\n")):
                    with self.assertRaisesRegex(ValueError, "byte/digest contract"):
                        media.fetch_relay_sources(prepare, "a" * 40, pins)

    def test_plan_export_refuses_failed_or_active_guest_result(self):
        with tempfile.TemporaryDirectory() as directory:
            stage = Path(directory).resolve()
            report = stage / "control-report.json"
            report.write_text(json.dumps({"ok": False, "operation": "apt-plan",
                                          "evidence": {"aptPlan": "not a successful plan"}}))
            report.chmod(0o600)
            with self.assertRaisesRegex(ValueError, "did not complete APT"):
                media.export_plan(stage)
            self.assertFalse((stage / "apt-plan.txt").exists())
            report.write_text(json.dumps({"ok": True, "operation": "apt-plan",
                                          "evidence": {"aptPlan": "bounded synthetic plan\n"}}))
            (stage / "run").mkdir()
            with self.assertRaisesRegex(ValueError, "settled bounded APT"):
                media.export_plan(stage)
            (stage / "run").rmdir()
            media.export_plan(stage)
            self.assertEqual((stage / "apt-plan.txt").read_text(), "bounded synthetic plan\n")
            self.assertEqual((stage / "apt-plan.txt").stat().st_mode & 0o777, 0o600)

    def test_oci_import_refuses_changed_blob_and_outside_descriptor(self):
        with tempfile.TemporaryDirectory() as directory:
            layout = Path(directory) / "layout"
            blobs = layout / "blobs/sha256"
            blobs.mkdir(parents=True)
            config = b'{"architecture":"arm64","os":"linux"}'
            config_sha = hashlib.sha256(config).hexdigest()
            (blobs / config_sha).write_bytes(config)
            manifest = json.dumps({"config": {"digest": "sha256:" + config_sha,
                                              "size": len(config)}, "layers": []}).encode()
            manifest_sha = hashlib.sha256(manifest).hexdigest()
            (blobs / manifest_sha).write_bytes(manifest)
            (layout / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')
            (layout / "index.json").write_text(json.dumps({"manifests": [
                {"digest": "sha256:" + manifest_sha, "size": len(manifest),
                 "platform": {"os": "linux", "architecture": "arm64"}}
            ]}))
            control.inspect_oci(layout, "sha256:" + manifest_sha)
            (blobs / config_sha).write_bytes(config + b"changed")
            with self.assertRaisesRegex(ValueError, "OCI content digest mismatch"):
                control.inspect_oci(layout, "sha256:" + manifest_sha)
            (blobs / config_sha).write_bytes(config)
            (Path(directory) / "outside.json").write_bytes(config)
            manifest = json.dumps({"config": {"digest": "sha256:../../../outside.json",
                                              "size": len(config)}, "layers": []}).encode()
            manifest_sha = hashlib.sha256(manifest).hexdigest()
            (blobs / manifest_sha).write_bytes(manifest)
            (layout / "index.json").write_text(json.dumps({"manifests": [
                {"digest": "sha256:" + manifest_sha, "size": len(manifest),
                 "platform": {"os": "linux", "architecture": "arm64"}}
            ]}))
            with self.assertRaisesRegex(ValueError, "unsafe digest"):
                control.inspect_oci(layout, "sha256:" + manifest_sha)


def boot_probe(stage, control_mode=False):
    """Operator-only live proof. Every child must exit and release its private run."""
    if sys.platform != "darwin" or os.getuid() == 0 or not stage.is_absolute():
        raise ValueError("Use an absolute prepared stage on the native operator Mac.")
    binary = stage / "member-worker"

    def run(label, seconds, expected, interrupt=None, before_boot=False, inputs=stage):
        started = time.monotonic()
        process = subprocess.Popen(
            [str(binary), str(inputs), str(seconds)] + (["--control", "bootstrap"] if control_mode else []),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        prefix = b""
        try:
            if interrupt is not None:
                if before_boot:
                    end = time.monotonic() + 20
                    while not (inputs / "run/disk.img").exists():
                        if process.poll() is not None or time.monotonic() >= end:
                            raise RuntimeError("The reservation phase did not start.")
                        time.sleep(0.01)
                else:
                    with selectors.DefaultSelector() as selector:
                        selector.register(process.stdout, selectors.EVENT_READ)
                        if not selector.select(timeout=30):
                            raise RuntimeError("The boot configuration did not arrive.")
                    prefix = process.stdout.readline()
                    if b"reserved=true nic=0 shares=0" not in prefix:
                        raise RuntimeError("The boot configuration is not isolated.")
                    info = (inputs / "run/disk.img").stat()
                    if info.st_size != prepare.DISK_BYTES or info.st_blocks * 512 < prepare.DISK_BYTES:
                        raise RuntimeError("The launched disk is not fully reserved.")
                process.send_signal(interrupt)
            output, errors = process.communicate(timeout=seconds + 40)
        except BaseException:
            if process.poll() is None:
                process.send_signal(signal.SIGTERM)
                process.communicate(timeout=10)
            raise
        output = prefix + output
        if process.returncode != expected or (inputs / "run").exists():
            raise RuntimeError(f"{label} failed ({process.returncode}): {errors[-2000:]!r}")
        if len(output) > 2048 or len(errors) > 20 * 1024:
            raise RuntimeError("The prototype returned unbounded output.")
        success = b"Bounded trusted guest operation passed." if control_mode else b"Bounded Noble virtio handshake passed."
        if expected == 0 and success not in output:
            raise RuntimeError("The guest handshake is missing.")
        report = inputs / "control-report.json"
        if control_mode and expected == 0:
            data = json.loads(report.read_text())
            if data["ok"] is not True or data["operation"] != "bootstrap":
                raise RuntimeError("The trusted bootstrap report did not pass.")
            report.unlink()
        elif control_mode and report.exists():
            raise RuntimeError("An interrupted operation retained a success-shaped report.")
        print(f"{label}: exit={expected} runRemoved=true wallSeconds={time.monotonic() - started:.2f}")

    run("offline trusted bootstrap" if control_mode else "offline boot/handshake", 90, 0)
    run("boot deadline", 1, 124)
    run("SIGTERM during boot", 90, 143, interrupt=signal.SIGTERM)
    run("SIGINT during reservation", 90, 130, interrupt=signal.SIGINT, before_boot=True)
    failure = stage / "failure-inputs"
    failure.mkdir(mode=0o700)
    try:
        names = ["root.img", "kernel", "initrd", "seed.iso"]
        if control_mode:
            names += ["control.iso", "control.sha256"]
        for name in names:
            path = failure / name
            path.write_bytes(b"invalid synthetic boot artifact\n")
            path.chmod(0o600)
        run("invalid boot inputs", 90, 69, inputs=failure)
    finally:
        if (failure / "run").exists():
            raise RuntimeError("Failed boot retained custody. Inspect failure-inputs/run before cleanup.")
        for name in names:
            (failure / name).unlink()
        failure.rmdir()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] in ("--boot-probe", "--control-probe"):
        boot_probe(Path(sys.argv[2]), control_mode=sys.argv[1] == "--control-probe")
    else:
        unittest.main()
