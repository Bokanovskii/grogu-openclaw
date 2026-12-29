"""Owned Linux Docker tasks and disk-bounded, cgroup-charged temporary workspaces."""

from contextlib import nullcontext
import errno
import hashlib
import fcntl
from functools import cache
import json
import logging
import math
import os
from pathlib import Path
import selectors
import shutil
import signal
import socket
import stat
import re
import select
import subprocess
import threading
import time
from uuid import uuid4

from member_worker_relay_files import UID, GID, browser_paths
from member_worker_relay_ipc import NativeJobChannel
from member_worker_relay_protocol import Refused, SCRATCH_BYTES, TEXT_BYTES, receive_exact
from member_worker_relay_protocol import handle
from member_worker_relay_protocol import COPILOT_EVENT_LIMIT, COPILOT_TEXT_BYTES, IDLE_SECONDS, unique_object
from member_worker_relay_network import JobNetwork
from member_worker_resources import (
    CGROUP, GUEST_ROOT, EXECUTION_SECONDS,
    MAX_NATIVE_JOURNAL_BYTES, NATIVE_JOURNAL_TURN_BYTES, NATIVE_JOURNAL_WORK_BYTES,
    MEMBER_FILES_TAG, MEMBER_FILES_MOUNT,
    container_args, create_leaf, docker, verify_aggregate,
    LeafSetupUnsettled, TaskBudgetRefused, task_budget_custody, set_browser_task_budget,
)


ROOT = GUEST_ROOT / "relay"
LABEL = "ai.grogu.member-relay=v1"
NATIVE_BOOT_JOB = "grogu-proof-native-boot"
WORKSPACE_UNMOUNT_SECONDS = 30
WORKSPACE_LOOP_ALLOCATION = threading.Lock()
SDK_IDLE_TTL = 120
SDK_IDLE_SLOTS = 4
MAX_WORKSPACE_CUSTODY = 16
WORKSPACE_EXT4_FORMAT = ("mkfs.ext4", "-q", "-F", "-m", "0", "-O", "^has_journal")
NATIVE_JOURNAL_EXT4_FORMAT = (*WORKSPACE_EXT4_FORMAT, "-b", "4096", "-i", "16384", "-I", "256",
                              "-E", "lazy_itable_init=0,nodiscard")
LANGUAGES = {
    "bash": ("/bin/bash", "--noprofile", "--norc", "--"),
    "python": ("/usr/bin/python3", "-B"),
    "node": ("/usr/local/bin/node",),
}
BROWSER_SECCOMP_SHA256 = "aad7d66c4d3bf181f4d659943e052a60cc3f103b2c9d211335bc1b8439ceb364"


ENVIRONMENT = {
    "PATH": str(GUEST_ROOT / "docker/docker") + ":/usr/sbin:/usr/bin:/sbin:/bin",
    "LANG": "C", "HOME": "/var/empty",
}

class CommandRefused(Refused):
    """Keep trusted deadline facts without changing the private error code."""

    def __init__(self, args, budget, elapsed):
        super().__init__("not-ready")
        self.diagnostic = {"program": Path(args[0]).name[:64], "reason": "deadline",
                           "budgetSeconds": round(max(0, budget), 3),
                           "elapsedSeconds": round(elapsed, 3)}


def command(args, seconds=4, limit=96 * 1024, deadline=None, return_codes=(0,),
            synthetic_diagnostics=False):
    """Only trusted engine/filesystem arguments reach this bounded adapter."""
    process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, start_new_session=True, env=ENVIRONMENT)
    output = bytearray()
    started = time.monotonic()
    deadline = min(deadline or float("inf"), started + seconds)
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if not selector.get_map():
                    process.wait(timeout=max(0.01, remaining))
                    break
                if remaining <= 0:
                    raise CommandRefused(args, deadline - started, time.monotonic() - started)
                for key, _ in selector.select(remaining):
                    data = os.read(key.fd, 4096)
                    if not data:
                        selector.unregister(key.fileobj)
                    else:
                        output.extend(data)
                        if len(output) > limit:
                            raise Refused("internal-error")
        if process.returncode not in return_codes:
            if synthetic_diagnostics:
                logging.getLogger(__name__).warning(
                    "Synthetic Copilot engine command exited with %s: %r",
                    process.returncode, bytes(output[:512]))
            raise Refused("internal-error")
        return bytes(output)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.stdout.close()


def private_directory(path):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise Refused("not-ready")


def browser_profile_custody():
    """Read only the boot owner's fixed browser policy, never a request-supplied path."""
    private_directory(GUEST_ROOT)
    path = GUEST_ROOT / "browser-seccomp.json"
    if path.resolve(strict=True) != path:
        raise Refused("not-ready")

    def identity(info):
        return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
                info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= 256 * 1024):
            raise Refused("not-ready")
        payload = stream.read(256 * 1024 + 1)
        if (len(payload) != info.st_size or identity(os.fstat(stream.fileno())) != identity(info)
                or identity(path.lstat()) != identity(info)
                or hashlib.sha256(payload).hexdigest() != BROWSER_SECCOMP_SHA256):
            raise Refused("not-ready")
    return identity(info), payload


def wait_empty(group, seconds=4):
    fd = os.open(group / "cgroup.events", os.O_RDONLY)
    try:
        poll = select.poll()
        poll.register(fd, select.POLLPRI | select.POLLERR)
        deadline = time.monotonic() + seconds
        while True:
            os.lseek(fd, 0, os.SEEK_SET)
            if b"populated 0\n" in os.read(fd, 4096):
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Refused("not-ready")
            poll.poll(max(1, int(remaining * 1000)))
    finally:
        os.close(fd)


class FileWorker:
    """A private root helper in the workspace leaf owns staging first-touch."""

    def __init__(self, group, deadline):
        parent, child = socket.socketpair()
        self.lock = threading.Lock()
        try:
            self.process = subprocess.Popen(
                ["/usr/bin/python3", "-B", "-I", "-S",
                 str(Path(__file__).with_name("member_worker_relay_file_worker.py")),
                 str(child.fileno()), group.name[12:]],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(child.fileno(),), env=ENVIRONMENT,
            )
        except OSError:
            parent.close()
            raise
        finally:
            child.close()
        self.connection = parent
        self.closed = False
        try:
            if self.result(min(deadline, time.monotonic() + 4)) != {"ready": True}:
                raise Refused("not-ready")
        except (OSError, ValueError, Refused) as failure:
            try:
                self.close()
            except (OSError, subprocess.TimeoutExpired):
                raise WorkspaceOpenUnsettled(workspace_diagnostic("file-worker", failure)) from failure
            raise

    def result(self, deadline):
        size = int.from_bytes(receive_exact(self.connection, 4, deadline), "big")
        if not 0 < size <= 96 * 1024:
            raise Refused("internal-error")
        return json.loads(receive_exact(self.connection, size, deadline))

    def call(self, request):
        with self.lock:
            if self.closed:
                raise Refused("not-ready")
            payload = json.dumps(request, separators=(",", ":")).encode()
            self.connection.settimeout(4)
            self.connection.sendall(len(payload).to_bytes(4, "big") + payload)
            deadline = time.monotonic() + 4
            result = self.result(deadline)
            if "error" in result:
                raise Refused(result["error"])
            return result

    def close(self):
        with self.lock:
            if not self.closed:
                self.closed = True
                self.connection.close()
                if self.process.poll() is None:
                    self.process.kill()
                self.process.wait(timeout=4)


class IdleSdkState:
    """Own cache mounts outside workspace scratch. An entry is reusable only after its job settles."""

    def __init__(self, root):
        self.root = root
        self.lock = threading.Lock()
        self.entries = {}
        self.expiry_thread = None
        self.expiry_retry_at = 0

    def recover(self):
        self.root.mkdir(mode=0o700, exist_ok=True)
        private_directory(self.root)
        targets = list(self.root.iterdir())
        if len(targets) > SDK_IDLE_SLOTS:
            raise Refused("not-ready")
        for path in targets:
            handle(path.name)
            self.remove_mount(path)

    def create(self, member):
        with self.lock:
            if len(self.entries) >= SDK_IDLE_SLOTS:
                return None
            identity = str(uuid4())
            path = self.root / identity
            path.mkdir(mode=0o700)
            # Uncertain mounts retain their slot until the admission owner reconciles them.
            self.entries[identity] = (member, path, None)
        try:
            command(["mount", "-t", "tmpfs", "-o",
                     f"nodev,nosuid,noexec,size=16m,nr_inodes=1024,mode=0700,uid={UID},gid={GID}",
                     "grogu-native-sdk", str(path)])
        except (OSError, Refused, subprocess.SubprocessError):
            self.remove(identity, path)
            logging.getLogger(__name__).warning("Native SDK cache mount failed; running without it")
            return None
        return identity, path

    def take(self, member, identity, now):
        with self.lock:
            entry = self.entries.get(identity)
            if entry is None:
                return None
            owner, path, expires = entry
            if owner != member or expires is None or now >= expires:
                return None
            self.entries[identity] = (owner, path, None)
            return path

    def settle(self, identity, *, keep, now):
        with self.lock:
            member, path, expires = self.entries[identity]
            if expires is not None:
                raise Refused("not-ready")
            if keep:
                receipt = str(uuid4())
                self.entries[receipt] = (member, path, now + SDK_IDLE_TTL)
                del self.entries[identity]
                return receipt
        self.remove(identity, path)
        return None

    def schedule_expiry(self, now):
        if self.expiry_thread is not None and self.expiry_thread.is_alive():
            return
        with self.lock:
            if now < self.expiry_retry_at or not any(
                    expires is not None and now >= expires for _, _, expires in self.entries.values()):
                return
        self.expiry_thread = threading.Thread(target=self.retire_expired, args=(now,), daemon=True)
        self.expiry_thread.start()

    def retire_expired(self, now):
        try:
            self.expire(now)
        except (OSError, ValueError, Refused, subprocess.SubprocessError):
            logging.getLogger(__name__).exception("Native SDK cache expiry did not settle")
            with self.lock:
                self.expiry_retry_at = time.monotonic() + SDK_IDLE_TTL

    def expire(self, now):
        with self.lock:
            expired = [(identity, path) for identity, (_, path, expires) in self.entries.items()
                       if expires is not None and now >= expires]
        for identity, path in expired:
            self.remove(identity, path)

    def shutdown(self):
        if self.expiry_thread is not None:
            self.expiry_thread.join(timeout=4 + WORKSPACE_UNMOUNT_SECONDS)
            if self.expiry_thread.is_alive():
                raise Refused("not-ready")
        self.expire(float("inf"))

    def remove(self, identity, path):
        self.remove_mount(path)
        with self.lock:
            del self.entries[identity]

    def remove_mount(self, path):
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise Refused("not-ready")
        found = command(["findmnt", "--json", "--mountpoint", str(path),
                         "--output", "TARGET,SOURCE,FSTYPE"], return_codes=(0, 1))
        mounts = json.loads(found).get("filesystems") if found.strip() else None
        if mounts:
            if mounts != [{"target": str(path), "source": "grogu-native-sdk", "fstype": "tmpfs"}]:
                raise Refused("not-ready")
            command(["umount", str(path)], seconds=WORKSPACE_UNMOUNT_SECONDS)
        path.rmdir()


class WorkspaceOpenRefused(Refused):
    """Setup failed, but the request's partial resources were settled."""

    def __init__(self, code, diagnostic=None):
        super().__init__(code)
        self.diagnostic = diagnostic


class WorkspaceOpenUnsettled(Refused):
    def __init__(self, diagnostic, *, disk_io=False):
        super().__init__("not-ready")
        self.diagnostic = diagnostic
        self.disk_io = disk_io


class ScratchRetirementRefused(Refused):
    def __init__(self, diagnostic):
        super().__init__("not-ready")
        self.diagnostic = diagnostic


def workspace_diagnostic(stage, failure):
    if isinstance(failure, TaskBudgetRefused) and isinstance(failure.__cause__, OSError):
        failure = failure.__cause__
    if isinstance(failure, OSError) and type(failure.errno) is int and 0 < failure.errno < 256:
        reason = f"errno-{failure.errno}"
    elif isinstance(failure, (CommandRefused, TimeoutError, subprocess.TimeoutExpired)):
        reason = "timeout"
    elif isinstance(failure, OSError):
        reason = "io"
    elif isinstance(failure, ValueError):
        reason = "value-error"
    else:
        reason = "refused"
    return f"{stage}:{reason}"


def workspace_disk_io(diagnostic):
    return diagnostic is not None and diagnostic.endswith(f":errno-{errno.EIO}")


def workspace_loops(image, *, deadline=None):
    return json.loads(command(["losetup", "--json", "--list", "--associated", str(image),
                               "--output", "NAME,BACK-FILE"], deadline=deadline))


def detach_workspace_loop(image, mount, loops, *, recovering=False, deadline=None):
    matching = [entry for entry in loops["loopdevices"] if entry["back-file"] == str(image)]
    if len(matching) > 1:
        raise Refused("not-ready")
    if matching:
        loop = matching[0]["name"]
        if not loop.startswith("/dev/loop") or not loop[9:].isdigit():
            raise Refused("not-ready")
        # A failed mount command can still have installed the mount.
        raw = command(["findmnt", "--json", "--source", loop,
                       "--output", "TARGET,FSTYPE"], return_codes=(0, 1), deadline=deadline)
        actual = json.loads(raw)["filesystems"] if raw.strip() else []
        if actual and actual != [{"target": str(mount), "fstype": "ext4"}]:
            raise Refused("not-ready")
        if actual:
            if recovering:
                private_directory(mount)
            command(["umount", str(mount)], seconds=WORKSPACE_UNMOUNT_SECONDS, deadline=deadline)
        command(["losetup", "--detach", loop], deadline=deadline)


class Workspace:
    def __init__(self, identity, member_key, *, scratch_bytes=SCRATCH_BYTES,
                 journal_bytes=None, journal_fork=False):
        started = time.monotonic()
        deadline = started + 4
        self.identity = identity
        self.member_key = member_key
        self.name = "grogu-relay-" + identity
        self.image_path = ROOT / "images" / (identity + ".img")
        self.mount = ROOT / "mounts" / identity
        self.worker = None
        self.loop = None
        self.job = None
        self.used_jobs = set()
        self.file_busy = False
        self.last_used = time.monotonic()
        self.closing = False
        self.settled = False
        self.retiring_group = False
        self.scratch_released = False
        self.journal_limit = SCRATCH_BYTES
        self.scratch_retirement_failure = None
        self.lock = threading.RLock()
        group = staging = image = mount = attach_started = False
        stage = "cgroup"
        try:
            self.group = create_leaf(self.name)
            group = True
            self.task_custody = task_budget_custody(self.group)
            self.staging_group = self.group / "staging"
            self.staging_group.mkdir()
            staging = True
            stage = "image-open"
            fd = os.open(self.image_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600)
            image = True
            try:
                stage = "fallocate"
                os.posix_fallocate(fd, 0, scratch_bytes)
            finally:
                os.close(fd)
            stage = "mountpoint"
            self.mount.mkdir(mode=0o700)
            mount = True
            stage = "mkfs"
            format_args = (NATIVE_JOURNAL_EXT4_FORMAT if journal_bytes is not None else
                           (*WORKSPACE_EXT4_FORMAT, "-E", "lazy_itable_init=0"))
            command([*format_args, str(self.image_path)], deadline=deadline)
            stage = "loop"
            # losetup --find does not reserve the selected device before attaching it.
            if not WORKSPACE_LOOP_ALLOCATION.acquire(blocking=False):
                raise WorkspaceOpenRefused("capacity", "loop:busy")
            try:
                attach_started = True
                self.loop = command(["losetup", "--find", "--show", "--direct-io=on", str(self.image_path)],
                                    deadline=deadline).decode().strip()
            finally:
                WORKSPACE_LOOP_ALLOCATION.release()
            if not self.loop.startswith("/dev/loop") or not self.loop[9:].isdigit():
                raise Refused("not-ready")
            stage = "mount"
            command(["mount", "-t", "ext4", "-o", "nosuid,nodev,noexec", self.loop, str(self.mount)],
                    deadline=deadline)
            # The mounted ext4 root replaces the private mountpoint inode.
            stage = "ownership"
            self.mount.chmod(0o700)
            work, stage_dir = self.mount / "work", self.mount / "stage"
            work.mkdir(mode=0o700)
            os.chown(work, UID, GID)
            stage_dir.mkdir(mode=0o700)
            for name in ("home", "tmp"):
                path = work / name
                path.mkdir(mode=0o700)
                os.chown(path, UID, GID)
            if journal_bytes is not None:
                fs = os.statvfs(self.mount)
                self.journal_limit = (fs.f_bavail * fs.f_frsize - NATIVE_JOURNAL_WORK_BYTES
                                      - (journal_bytes if journal_fork else 0))
                if self.journal_limit < journal_bytes + NATIVE_JOURNAL_TURN_BYTES:
                    raise WorkspaceOpenRefused("storage-full", "admission:scratch-reserve")
            stage = "file-worker"
            self.worker = FileWorker(self.group, deadline)
        except WorkspaceOpenUnsettled:
            raise
        except (OSError, ValueError, Refused, subprocess.TimeoutExpired) as failure:
            diagnostic = (failure.diagnostic if isinstance(failure, WorkspaceOpenRefused)
                          else workspace_diagnostic(stage, failure))
            if isinstance(failure, LeafSetupUnsettled):
                raise WorkspaceOpenUnsettled(diagnostic) from failure
            try:
                if attach_started:
                    settlement_deadline = started + 9
                    loops = workspace_loops(self.image_path, deadline=settlement_deadline)
                    detach_workspace_loop(self.image_path, self.mount, loops, deadline=settlement_deadline)
                    if workspace_loops(self.image_path, deadline=settlement_deadline)["loopdevices"]:
                        raise Refused("not-ready")
                if mount:
                    self.mount.rmdir()
                if image:
                    self.image_path.unlink()
                if staging:
                    self.staging_group.rmdir()
                if group:
                    self.group.rmdir()
            except (OSError, ValueError, Refused, subprocess.SubprocessError) as cleanup:
                raise WorkspaceOpenUnsettled(
                    diagnostic or f"{stage}:refused",
                    disk_io=workspace_disk_io(workspace_diagnostic(stage, cleanup)),
                ) from failure
            reason = "workspace-open-failed"
            if isinstance(failure, WorkspaceOpenRefused):
                reason = failure.code
            elif isinstance(failure, OSError) and failure.errno in (errno.ENOSPC, errno.EDQUOT):
                reason = "capacity"
            raise WorkspaceOpenRefused(reason, diagnostic) from None

    def close(self, *, retry_retirement=False):
        with self.lock:
            self.release_scratch(retry_retirement=retry_retirement)
            self.settled = True

    def release_scratch(self, *, retry_retirement=False):
        with self.lock:
            if self.scratch_released:
                return
            previous = self.scratch_retirement_failure
            if previous is None:
                if self.worker is not None:
                    self.worker.close()
                wait_empty(self.group)
            elif not retry_retirement:
                raise ScratchRetirementRefused(previous[1])
            # With all writers gone, retain this workspace if retirement fails.
            # Keep the image until last so prior-boot recovery can find partial custody.
            stage = previous[0] if previous is not None else "staging"
            try:
                if stage == "staging":
                    self.staging_group.rmdir()
                    stage = "unmount"
                if stage in ("unmount", "loop-detach"):
                    if previous is not None:
                        # A failed command can still change a mount or loop attachment.
                        deadline = time.monotonic() + 4
                        loops = workspace_loops(self.image_path, deadline=deadline)
                        detach_workspace_loop(self.image_path, self.mount, loops, deadline=deadline)
                    else:
                        command(["umount", str(self.mount)], seconds=WORKSPACE_UNMOUNT_SECONDS)
                        stage = "loop-detach"
                        command(["losetup", "--detach", self.loop])
                    stage = "mountpoint"
                if stage == "mountpoint":
                    self.mount.rmdir()
                    stage = "cgroup"
                if stage == "cgroup":
                    self.retiring_group = True
                    self.group.rmdir()
                    stage = "image-unlink"
                self.image_path.unlink(missing_ok=previous is not None)
            except (OSError, ValueError, Refused, subprocess.SubprocessError) as failure:
                diagnostic = workspace_diagnostic(stage, failure)
                self.scratch_retirement_failure = stage, diagnostic
                raise ScratchRetirementRefused(diagnostic) from failure
            self.scratch_retirement_failure = None
            self.scratch_released = True


class Job:
    def __init__(self, engine, workspace, request, *, networkless=False):
        self.engine = engine
        self.workspace = workspace
        self.identity = request["jobId"]
        self.name = "grogu-relay-" + self.identity
        self.request = request
        self.cancel = threading.Event()
        self.copilot_proof = request.get("op") == "orchestration.start"
        self.native_session = request.get("op") == "native.start"
        self.native_channel = None
        self.native_launch = None
        self.native_failed = False
        self.native_admission_termination = None
        self.native_admission_reported = False
        self.native_admission_settled = threading.Event() if self.native_session else None
        self.warm_sdk_timing = False
        self.sdk_state = None
        self.journal = None
        self.journal_ready = threading.Event()
        self.journal_final_ready = threading.Event()
        self.journal_writer_sealed = False
        self.journal_cleanup_requested = threading.Event()
        self.journal_close_requested = False
        self.first_journal_turn = None
        self.first_journal_message = None
        self.journal_fork_turn = None
        self.journal_forked = False
        self.sdk_park_turn = None
        self.sdk_park_resident = False
        self.sdk_parked = False
        self.sdk_close_requested = False
        self.sdk_receipt = None
        self.cleanup_failure = None
        self.activate = threading.Event() if self.copilot_proof else None
        self.copilot_events = []
        self.state = "running"
        self.settled = False
        self.exit_code = None
        self.text = bytearray()
        self.truncated = False
        self.lock = threading.Lock()
        self._profile_binding_attempted = False
        self._browser_profile = None
        self._launch_started = False
        self._browser_inputs = False
        self._task_budget = None
        self.started = time.monotonic()
        self.network = None if networkless else JobNetwork(self)
        self.thread = threading.Thread(target=self.run, daemon=True)

    def expired(self):
        if self.native_session and self.native_channel is not None and self.native_channel.admitted:
            return time.monotonic() >= self.workspace.last_used + IDLE_SECONDS
        return time.monotonic() >= self.started + EXECUTION_SECONDS

    def request_cancel(self):
        with self.lock:
            if self.settled:
                return
            self.cancel.set()
        if self.activate is not None:
            self.activate.set()
        self.journal_ready.set()
        self.journal_final_ready.set()
        self.journal_cleanup_requested.set()
        if self.network is not None:
            self.network.close()

    def wait_for_settlement(self):
        timeout = 10
        if self.copilot_proof or self.native_session:
            # Create can spend the remaining execution budget. Scratch teardown
            # also waits up to four seconds each for the file helper, cgroup and loop device.
            timeout += max(0, self.started + EXECUTION_SECONDS - time.monotonic())
            timeout += WORKSPACE_UNMOUNT_SECONDS + 3 * 4
        self.thread.join(timeout=timeout)
        return self.status()["settled"]

    def current_refusal(self, workspace, identity):
        if (workspace is not self.workspace or workspace.job is not self
                or identity != self.identity or identity != self.request["jobId"]):
            return "job-mismatch"
        if workspace.closing or workspace.settled:
            return "workspace-retired"
        if self.cancel.is_set():
            return "job-cancelled"
        if self.settled or self.journal_writer_sealed or self.state != "running":
            return "job-settled"
        if not self.engine.available:
            return "engine-unavailable"
        if self.expired():
            return "job-expired"
        return None

    def _require_current(self, workspace, identity):
        if self.current_refusal(workspace, identity) is not None:
            raise Refused("not-ready")

    def _journal_writers_exited(self):
        group = self.workspace.group
        try:
            if (group / "cgroup.procs").read_text().strip():
                return False
            for child in group.iterdir():
                if child.is_dir() and child != self.workspace.staging_group:
                    try:
                        wait_empty(child, seconds=0)
                    except FileNotFoundError:
                        if child.exists():
                            return False
            return True
        except (OSError, Refused):
            return False

    def _seal_journal_before_cleanup(self):
        # Docker has reported a clean exit and this single-use job cannot restart.
        # The trusted staging helper is not part of the untrusted writer tree.
        if not self._journal_writers_exited():
            return
        with self.lock:
            if self.cancel.is_set():
                return
        self.journal.seal()
        with self.lock:
            self.journal_writer_sealed = True
        self.journal_final_ready.set()
        self.journal_cleanup_requested.wait(timeout=IDLE_SECONDS)

    def _bind_browser_profile(self, workspace, identity):
        """Trusted staged member or fixed-proof caller; never a member-selected profile."""
        if self.network is None:
            raise Refused("not-ready")
        # Network binding and profile admission share this ordering lock, not authority.
        with self.network.lock, self.lock:
            self._require_current(workspace, identity)
            if (self._profile_binding_attempted or self._launch_started
                    or self.network.closed or self.network.channel_id is not None):
                raise Refused("conflict")
            self._profile_binding_attempted = True
            held = browser_profile_custody()
            self._require_current(workspace, identity)
            self._browser_profile = workspace, identity, held

    def _admit_browser(self):
        self._require_current(self.workspace, self.identity)
        admitted = self.workspace.worker.call({
            "op": "browser-admit", "jobId": self.identity, "path": self.request["path"],
        })
        self._require_current(self.workspace, self.identity)
        if admitted != {"ready": True}:
            raise Refused("not-ready")
        self._bind_browser_profile(self.workspace, self.identity)
        self._require_current(self.workspace, self.identity)
        self._browser_inputs = True

    def _container_args(self):
        with (self.network.lock if self.network is not None else nullcontext()), self.lock:
            self._require_current(self.workspace, self.identity)
            if self._launch_started:
                raise Refused("conflict")
            self._launch_started = True
            if self.native_session:
                if self.network is not None or not self.engine.native_network:
                    raise Refused("not-ready")
                self._profile_binding_attempted = True
                self._browser_profile = self.workspace, self.identity, browser_profile_custody()
            seccomp = self.engine.seccomp
            if self._profile_binding_attempted:
                if self._browser_profile is None:
                    raise Refused("not-ready")
                workspace, identity, held = self._browser_profile
                self._require_current(workspace, identity)
                if browser_profile_custody() != held:
                    raise Refused("not-ready")
                seccomp = GUEST_ROOT / "browser-seccomp.json"
            self._require_current(self.workspace, self.identity)
            network_socket = None
            if self.network is not None:
                if self.network.endpoint is None:
                    raise Refused("not-ready")
                network_socket = self.network.endpoint.path
            chat_workspace = None
            if "chatWorkspace" in self.request:
                chat_workspace = self.engine.chat_workspace(self.request["chatWorkspace"])
            args = container_args(self.name, self.workspace.name, self.engine.image,
                                  seccomp, self.workspace.mount / "work",
                                  network_socket, browser=self._browser_profile is not None,
                                  chat_workspace=chat_workspace)
            if self.native_session:
                args[args.index("--network=none")] = f"--network={self.engine.native_network}"
                # Xvfb keeps its X11 socket here, and Playwright's --disable-dev-shm-usage puts
                # Chromium's shared memory under TMPDIR. Software compositing needs about 4 MiB
                # per 1280x800 frame, so script-heavy pages crashed in the old 8 MiB mount.
                # tmpfs pages are charged to this Job's memory cgroup only when used.
                args.append("--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=1g,mode=1777")
                args.append("--tmpfs=/run/grogu-sdk-timing:rw,nosuid,nodev,noexec,"
                            "size=4m,mode=0700,uid=10001,gid=10001")
                args += ["--sysctl=net.ipv6.conf.all.disable_ipv6=1",
                         "--sysctl=net.ipv6.conf.default.disable_ipv6=1"]
            if self.request.get("language") == "browser":
                if not self._browser_inputs or self._browser_profile is None:
                    raise Refused("not-ready")
                if self.workspace.worker.call({
                    "op": "browser-check", "jobId": self.identity,
                }) != {"ready": True}:
                    raise Refused("not-ready")
                self._require_current(self.workspace, self.identity)
                for path in browser_paths(self.identity):
                    source = self.workspace.mount / "stage/browser" / Path(path).name
                    args += ["--mount", f"type=bind,src={source},dst=/work/{path},readonly"]
            if self._browser_profile is not None:
                self._task_budget = (workspace, identity, workspace.group, workspace.task_custody)
                set_browser_task_budget(
                    workspace.group, workspace.task_custody, True,
                    lambda: self._require_current(workspace, identity),
                )
                self._require_current(workspace, identity)
            return args

    def _restore_task_budget(self):
        if self._task_budget is None:
            return
        workspace, identity, group, custody = self._task_budget

        def current():
            if (workspace is not self.workspace or workspace.job is not self
                    or workspace.group != group or identity != self.identity
                    or identity != self.request["jobId"] or self.settled or workspace.settled):
                raise Refused("not-ready")

        set_browser_task_budget(group, custody, False, current)
        self._task_budget = None

    def run(self):
        process = None
        stderr_stream = None
        failed = False
        container_exited = False
        create_attempted = False
        event_path = None
        event_fd = None
        pending_events = bytearray()
        phase = "prepare"
        failure_reason = None
        admission_stage = "launch"
        native_stderr = bytearray()

        def capture_native_stderr(data):
            native_stderr.extend(data)
            del native_stderr[:-4096]

        def capture_events(data):
            pending_events.extend(data)
            while (end := pending_events.find(b"\n")) != -1:
                if end >= 4096:
                    raise Refused("execution-failed")
                record = json.loads(pending_events[:end].decode("utf-8"),
                                    object_pairs_hook=unique_object)
                del pending_events[:end + 1]
                if (not isinstance(record, dict) or set(record) != {"text"}
                        or not isinstance(record["text"], str)
                        or not 0 < len(record["text"].encode()) <= COPILOT_TEXT_BYTES):
                    raise Refused("execution-failed")
                with self.lock:
                    if len(self.copilot_events) >= COPILOT_EVENT_LIMIT:
                        raise Refused("execution-failed")
                    self.copilot_events.append(record["text"])
            if len(pending_events) >= 4096:
                raise Refused("execution-failed")

        try:
            browser = self.request.get("language") == "browser"
            if self.journal is not None:
                if not self.journal_ready.wait(max(0, self.started + EXECUTION_SECONDS - time.monotonic())):
                    raise Refused("not-ready")
                with self.lock:
                    self._require_current(self.workspace, self.identity)
                    self.journal.begin()
            if self.copilot_proof:
                if not self.activate.wait(max(0, self.started + EXECUTION_SECONDS - time.monotonic())):
                    raise Refused("not-ready")
                with self.lock:
                    self._require_current(self.workspace, self.identity)
            elif browser:
                if not self._browser_inputs:
                    raise Refused("not-ready")
            elif not self.native_session:
                self.workspace.worker.call({"op": "script-check", "path": self.request["path"]})
            if self.network is not None:
                self.network.wait_for_binding(self.started + EXECUTION_SECONDS, Refused)
                self.network.start()
            interpreter, *flags = LANGUAGES["node" if browser or self.copilot_proof or self.native_session
                                            else self.request["language"]]
            script = ("/opt/member-runtime/copilot-control-proof.mjs" if self.copilot_proof
                      else "/opt/member-runtime/copilot-native-session.mjs" if self.native_session
                      else "/work/" + self.request["path"])
            args = self._container_args()
            deadline = self.started + EXECUTION_SECONDS
            if self.native_session:
                seed = self.request.get("sdkCache") == "seed"
                if seed:
                    self.sdk_state = self.engine.sdk_idle.create(self.workspace.member_key)
                with self.lock:
                    self._require_current(self.workspace, self.identity)
                    self.native_channel = NativeJobChannel(self)
                args += ["--mount", f"type=bind,src={self.native_channel.path},"
                         "dst=/run/grogu-copilot-session.sock,readonly"]
                if self.request.get("traceSdk") is True:
                    args.append("--env=GROGU_NATIVE_SDK_TIMING=" + ("buffer" if self.warm_sdk_timing else "1"))
                if self.sdk_state is not None:
                    _, path = self.sdk_state
                    args += ["--mount", f"type=bind,src={path},dst=/run/grogu-copilot-state",
                             "--env=GROGU_NATIVE_SDK_CACHE=" + ("seed" if seed else "resume")]
                if self.journal is not None:
                    mode = "resume" if self.request["journal"]["restore"] else "seed"
                    args += ["--mount", f"type=bind,src={self.journal.root},dst=/run/grogu-copilot-state",
                             "--env=GROGU_NATIVE_SDK_JOURNAL=" + mode]
            if self.copilot_proof:
                path = self.workspace.mount / "stage" / "copilot-events"
                os.mkfifo(path, 0o600)
                event_path = path
                event_fd = os.open(event_path, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
                os.fchown(event_fd, UID, GID)
                os.fchmod(event_fd, 0o200)
                args += ["--mount", f"type=bind,src={event_path},dst=/run/copilot-events,readonly"]
            wall = time.time()
            remaining = max(0, deadline - time.monotonic())
            deadline_ms = int((wall + remaining) * 1000)
            args.append("--env=GROGU_JOB_DEADLINE_UNIX_MS=" + str(deadline_ms))
            args += ["--label", LABEL, "--entrypoint", interpreter, self.engine.image,
                     *flags, script]
            with self.lock:
                self._require_current(self.workspace, self.identity)
            create_attempted = True
            phase = "container-create"
            create_started = time.monotonic() if self.native_session else None
            if self.copilot_proof or self.native_session:
                # Docker can still register a container after its CLI exits. Let an
                # admitted create finish within its deadline, then check cancellation before launch.
                command(args, seconds=EXECUTION_SECONDS, deadline=deadline,
                        synthetic_diagnostics=self.copilot_proof)
            else:
                command(args, deadline=deadline)
            if time.monotonic() - self.started >= EXECUTION_SECONDS:
                raise Refused("not-ready")
            if not self.cancel.is_set():
                phase = "container-output"
                launch_started = time.monotonic() if self.native_session else None
                process = subprocess.Popen(docker("start", "--attach", self.name),
                                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                           stderr=subprocess.PIPE if self.native_session else subprocess.STDOUT,
                                           start_new_session=True,
                                           env=ENVIRONMENT)
                if self.native_session:
                    stderr_stream = process.stderr
                    while not self.cancel.is_set() and time.monotonic() < deadline:
                        pid = int(command(docker("inspect", "--format={{.State.Pid}}", self.name),
                                          deadline=deadline))
                        if pid > 1:
                            self.native_launch = (create_started, launch_started, time.monotonic())
                            admission_stage = "bind"
                            self.native_channel.bind(pid, min(deadline, time.monotonic() + 5))
                            admission_stage = "early-exit"
                            break
                        if process.poll() is not None:
                            admission_stage = "early-exit"
                            raise Refused("execution-failed")
                        self.cancel.wait(0.05)
                    if not self.native_channel.admitted:
                        raise Refused("not-ready")
                with selectors.DefaultSelector() as selector:
                    selector.register(process.stdout, selectors.EVENT_READ)
                    if stderr_stream is not None:
                        selector.register(stderr_stream, selectors.EVENT_READ)
                    if event_fd is not None:
                        selector.register(event_fd, selectors.EVENT_READ)
                    while process.stdout.fileno() in selector.get_map() or (
                            stderr_stream is not None and stderr_stream.fileno() in selector.get_map()):
                        if self.cancel.is_set() or self.expired():
                            failed = not self.cancel.is_set()
                            break
                        for key, _ in selector.select(0.05):
                            data = os.read(key.fd, 4096)
                            if key.fd == event_fd:
                                capture_events(data)
                                continue
                            if not data:
                                selector.unregister(key.fileobj)
                                continue
                            if self.native_session:
                                if key.fileobj is stderr_stream and not self.native_admission_reported:
                                    capture_native_stderr(data)
                                continue
                            with self.lock:
                                space = TEXT_BYTES - len(self.text)
                                self.text.extend(data[:space])
                                if len(data) > space:
                                    self.truncated = True
                                    failed = True
                            if failed:
                                break
                        if failed:
                            break
                if not failed and not self.cancel.is_set():
                    if event_fd is not None:
                        # The FIFO's write end is retained by the supervisor until Docker settles.
                        while select.select([event_fd], [], [], 0)[0]:
                            capture_events(os.read(event_fd, 4096))
                        if pending_events or not self.copilot_events:
                            raise Refused("execution-failed")
                    phase = "container-inspect"
                    state = json.loads(command(docker("inspect", "--format={{json .State}}",
                                                       self.name),
                                               synthetic_diagnostics=self.copilot_proof))
                    container_exited = state.get("Status") == "exited" and state.get("Error") == ""
                    if self.copilot_proof and not container_exited:
                        raise Refused("execution-failed")
                    self.exit_code = state["ExitCode"]
                    if (self.journal is not None and self.journal_close_requested
                            and container_exited and self.exit_code == 74):
                        self.journal.report_disk_exhaustion()
                        failed = True
        except TaskBudgetRefused as error:
            logging.getLogger(__name__).error("Browser task budget admission refused: %s", error)
            self.engine.fence("engine-browser-task-budget")
            failed = True
        except (OSError, ValueError, Refused, subprocess.SubprocessError) as error:
            if self.copilot_proof:
                failure_reason = (error.diagnostic if isinstance(error, CommandRefused)
                                  else error.code if isinstance(error, Refused) else type(error).__name__)
            failed = True
        finally:
            if self.native_session:
                termination = None
                if not self.cancel.is_set() and not self.native_admission_reported:
                    termination = {"stage": admission_stage}
                    status = process.poll() if process is not None else None
                    if status is not None and admission_stage == "bind":
                        termination["stage"] = "early-exit"
                    if status is not None and 0 <= status <= 255:
                        termination["exitCode"] = status
                    elif status is not None and -127 <= status < 0:
                        termination["signal"] = -status
                    if stderr_stream is not None:
                        try:
                            os.set_blocking(stderr_stream.fileno(), False)
                            for _ in range(16):
                                data = os.read(stderr_stream.fileno(), 4096)
                                if not data:
                                    break
                                capture_native_stderr(data)
                        except BlockingIOError:
                            pass
                        except OSError:
                            logging.getLogger(__name__).warning("Native startup stderr was unavailable.")
                    if native_stderr:
                        # Child output may contain private data. Only a fixed diagnostic crosses custody.
                        known = b"Native Copilot session did not settle normally."
                        termination["stderr"] = ("runtime-failed" if known in native_stderr.splitlines()
                                                 else "unclassified")
                with self.lock:
                    if not self.native_admission_reported:
                        self.native_admission_termination = termination
                    self.native_failed = (failed or self.exit_code not in (0, None)
                                          or self.native_admission_termination is not None)
                self.native_admission_settled.set()
            if self.copilot_proof and not self.cancel.is_set() and (failed or self.exit_code not in (0, None)):
                logging.getLogger(__name__).warning(
                    "Synthetic Copilot job failed at %s (%s); captured output: %r",
                    phase, failure_reason or ("output or deadline bound" if failed else f"exit {self.exit_code}"),
                    bytes(self.text[:512]))
            if self.network is not None:
                self.network.close()
            cleanup_stage = "job-container"
            try:
                keep_journal = (self.journal is not None and self.journal_close_requested
                                and not failed and not self.cancel.is_set() and self.exit_code == 0)
                if keep_journal and container_exited:
                    try:
                        self._seal_journal_before_cleanup()
                    except (OSError, Refused) as error:
                        logging.getLogger(__name__).error("Native journal did not seal: %s", error)
                        keep_journal = False
                        failed = True
                self.journal_final_ready.set()
                # Removal owns the complete container tree, including detached descendants.
                if create_attempted:
                    command(docker("rm", "--force", self.name))
                cleanup_stage = "job-channel"
                if event_path is not None:
                    event_path.unlink(missing_ok=True)
                if event_fd is not None:
                    fd, event_fd = event_fd, None
                    os.close(fd)
                if self.native_channel is not None:
                    self.native_channel.settle()
                if self.network is not None:
                    self.network.settle()
                cleanup_stage = "job-process"
                if process is not None:
                    if process.poll() is None:
                        os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=4)
                    process.stdout.close()
                    if stderr_stream is not None:
                        stderr_stream.close()
                # The staging helper remains in the parent leaf. Container child cgroups must not.
                cleanup_stage = "job-cgroup"
                if any(path.is_dir() and path != self.workspace.staging_group
                       for path in self.workspace.group.iterdir()):
                    raise Refused("not-ready")
                cleanup_stage = "job-browser"
                if self.request.get("language") == "browser":
                    if self.workspace.worker.call({
                        "op": "browser-release", "jobId": self.identity,
                    }) != {"settled": True}:
                        raise Refused("not-ready")
                cleanup_stage = "job-task-budget"
                with self.lock:
                    self._restore_task_budget()
                cleanup_stage = "job-sdk-cache"
                keep_journal = keep_journal and (
                    self.journal_writer_sealed or not self.cancel.is_set())
                if keep_journal and not self.journal_writer_sealed:
                    try:
                        self.journal.seal()
                    except (OSError, Refused) as error:
                        logging.getLogger(__name__).error("Native journal did not seal: %s", error)
                        keep_journal = False
                        failed = True
                if (self.copilot_proof or self.native_session) and not keep_journal:
                    # These workspaces are single-use. Keep only bounded output in memory
                    # so the caller can finish draining it after the disk is released.
                    try:
                        self.workspace.release_scratch()
                    except ScratchRetirementRefused:
                        failed = True
                receipt = None
                discard = None
                with self.lock:
                    if self.sdk_state is not None:
                        identity, _ = self.sdk_state
                        if (self.sdk_parked and self.sdk_close_requested and not failed
                                and not self.cancel.is_set() and self.exit_code == 0):
                            receipt = self.engine.sdk_idle.settle(identity, keep=True, now=time.monotonic())
                        else:
                            discard = identity
                    if discard is None:
                        self.sdk_receipt = receipt
                        self.settled = True
                        self.state = "cancelled" if self.cancel.is_set() else "failed" if failed else "exited"
                if discard is not None:
                    self.engine.sdk_idle.settle(discard, keep=False, now=time.monotonic())
                    with self.lock:
                        self.settled = True
                        self.state = "cancelled" if self.cancel.is_set() else "failed" if failed else "exited"
                self.workspace.last_used = time.monotonic()
            except (OSError, ValueError, Refused, TaskBudgetRefused, subprocess.SubprocessError) as error:
                logging.getLogger(__name__).error("Job cleanup did not settle: %s", error)
                # Only this workspace holds the unsettled container, channel and cgroup.
                # Close retains it in custody instead of fencing every other workspace.
                with self.lock:
                    self.state = "failed"
                    self.cleanup_failure = workspace_diagnostic(cleanup_stage, error)
            finally:
                self.journal_final_ready.set()
                if event_fd is not None:
                    os.close(event_fd)

    def status(self):
        with self.lock:
            return {"state": self.state, "settled": self.settled, "exitCode": self.exit_code,
                    "textBytes": len(self.text), "textTruncated": self.truncated,
                    **({"journalStorageFull": True}
                       if (self.state == "failed" and self.journal is not None
                           and self.journal.storage_full) else {}),
                    **({"sdkCacheReceipt": self.sdk_receipt} if self.sdk_receipt else {})}


@cache
def balloon_page_size():
    devices = list(Path("/sys/bus/virtio/drivers/virtio_balloon").glob("virtio[0-9]*"))
    if not devices:
        return 0  # Fixed-memory guests have no balloon device.
    if len(devices) != 1:
        raise ValueError("Expected one guest memory balloon.")
    features = (devices[0] / "features").read_text().strip()
    if len(features) < 3 or set(features) - {"0", "1"}:
        raise ValueError("Invalid guest balloon features.")
    # Linux leaves balloon pages in MemTotal when it negotiates DEFLATE_ON_OOM (bit 2).
    return os.sysconf("SC_PAGE_SIZE") if features[2] == "1" else 0


def balloon_counters():
    counts = {}
    for line in Path("/proc/vmstat").read_text().splitlines():
        name, _, value = line.partition(" ")
        if name not in {"balloon_inflate", "balloon_deflate"}:
            continue
        if name in counts or not value.isdecimal():
            raise ValueError("Invalid guest balloon counter.")
        counts[name] = int(value)
    if counts.keys() != {"balloon_inflate", "balloon_deflate"}:
        raise ValueError("Missing guest balloon counters.")
    inflated, deflated = counts["balloon_inflate"], counts["balloon_deflate"]
    if inflated < deflated:
        raise ValueError("Invalid guest balloon occupancy.")
    return inflated, deflated


def guest_memory(*, conservative=False):
    page_size = balloon_page_size()
    before = balloon_counters() if page_size and conservative else None
    counts = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        name, _, rest = line.partition(":")
        if name not in {"MemTotal", "MemAvailable"}:
            continue
        value, unit = rest.split()
        if unit != "kB" or name in counts:
            raise ValueError("Invalid guest memory counter.")
        counts[name] = int(value) * 1024
    total, available = counts.get("MemTotal", 0), counts.get("MemAvailable", -1)
    if page_size:
        inflated, deflated = balloon_counters()
        if before is not None:
            if inflated < before[0] or deflated < before[1]:
                raise ValueError("Guest balloon counters moved backwards.")
            # Use the least occupancy possible while MemAvailable was sampled.
            inflated = before[0]
        total -= max(0, inflated - deflated) * page_size
    if not 0 <= available <= total or total <= 0:
        raise ValueError("Invalid guest memory headroom.")
    return total, available


def guest_memory_pressure():
    averages = {}
    for line in Path("/proc/pressure/memory").read_text().splitlines():
        fields = line.split()
        if len(fields) < 2 or not fields[1].startswith("avg10="):
            raise ValueError("Invalid guest memory pressure.")
        kind = fields[0]
        average = float(fields[1].removeprefix("avg10="))
        if kind in averages or not math.isfinite(average) or not 0 <= average <= 100:
            raise ValueError("Invalid guest memory pressure.")
        averages[kind] = average
    if averages.keys() != {"some", "full"}:
        raise ValueError("Missing guest memory pressure.")
    return averages


def memory_stalled():
    averages = guest_memory_pressure()
    return averages["some"] >= 10 or averages["full"] >= 1


def guest_memory_telemetry():
    counters = {"AnonPages", "Slab", "KernelStack", "PageTables", "Percpu"}
    memory = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        name, _, value = line.partition(":")
        if name in counters:
            count, unit = value.split()
            if unit != "kB" or not count.isdecimal():
                raise ValueError("Invalid guest memory telemetry.")
            memory[name] = int(count) * 1024
    if memory.keys() != counters:
        raise ValueError("Missing guest memory telemetry.")
    oom = next(
        (line.split()[1] for line in Path("/proc/vmstat").read_text().splitlines()
         if line.startswith("oom_kill ")), "",
    )
    if not oom.isdecimal():
        raise ValueError("Missing guest OOM counter.")
    pressure = guest_memory_pressure()
    return {
        "anonymousBytes": memory.pop("AnonPages"),
        "kernelBytes": sum(memory.values()),
        "pressureSomeBasisPoints": round(pressure["some"] * 100),
        "pressureFullBasisPoints": round(pressure["full"] * 100),
        "oomKills": int(oom),
    }


def cgroup_memory(group):
    value = int((group / "memory.current").read_text())
    if value < 0:
        raise ValueError("Invalid cgroup memory counter.")
    return value


class MemoryAdmission:
    reserve_bytes = 384 * 1024**2
    startup_reservation_bytes = 384 * 1024**2

    def __init__(self, disk_reserve):
        self.disk_reserve = disk_reserve
        self.reclaiming = False
        self.growth_deadline = 0
        self.shrink_budget = None
        guest_memory()
        memory_stalled()

    def sample(self):
        total, available = (guest_memory(conservative=True) if self.shrink_budget is not None
                            else guest_memory())
        if memory_stalled() or available * 100 < 10 * total:
            self.reclaiming = True
        elif available * 100 > 15 * total:
            self.reclaiming = False
        return total, available

    def prepare_budget(self, budget, total, available, *, idle):
        if budget is None:
            self.shrink_budget = None
            return True
        projected_total = min(total, budget)
        projected_available = projected_total - (total - available)
        if (not idle or projected_available < self.reserve_bytes + self.startup_reservation_bytes
                or projected_available * 100 <= 15 * projected_total):
            return False
        self.shrink_budget = budget
        return True

    def capacity_refusal(self, workspaces, opening, *, warm=False, scratch_bytes=SCRATCH_BYTES,
                         journal=False):
        if self.shrink_budget is not None and warm:
            return "memory-shrink"
        total, available = self.sample()
        if self.shrink_budget is not None:
            # The host may act on its existing shrink acknowledgment. Charge any
            # contraction the guest counters have not observed yet.
            remaining = max(0, total - self.shrink_budget)
            total -= remaining
            available -= remaining
        if self.reclaiming or available * 100 <= 15 * total:
            return "memory-pressure"
        pending_scratch = sum(opening.values())
        required_scratch = pending_scratch + scratch_bytes + int(warm) * SCRATCH_BYTES
        reclaimable = 0
        if journal:
            for workspace in workspaces:
                if (workspace.identity in opening or workspace.scratch_released
                        or workspace.scratch_retirement_failure is not None
                        or workspace.job is not None and workspace.job.cleanup_failure is not None):
                    continue
                try:
                    reclaimable += workspace.image_path.stat().st_blocks * 512
                except FileNotFoundError:
                    # Retirement already unlinked the image. The free-space sample follows.
                    continue
        free = shutil.disk_usage(GUEST_ROOT).free
        if journal and free + reclaimable - self.disk_reserve < scratch_bytes:
            # An opening image can hold blocks but is not yet published. Recheck
            # once it settles rather than crediting its nominal reservation as free.
            return "scratch-reserve" if opening else "storage-full"
        if free - self.disk_reserve < required_scratch:
            return "scratch-reserve"
        # Charge growth that is not yet visible in the kernel's counters.
        pending = len(opening) * self.startup_reservation_bytes
        for workspace in workspaces:
            if workspace.identity in opening:
                continue
            try:
                current = cgroup_memory(workspace.group)
            except FileNotFoundError:
                if not workspace.retiring_group:
                    raise
                continue
            pending += max(0, self.startup_reservation_bytes - current)
        required = pending + self.startup_reservation_bytes
        if available < self.reserve_bytes + required:
            self.growth_deadline = time.monotonic() + 30
            return "startup-memory"
        return None

    def growth_requested(self):
        return time.monotonic() < self.growth_deadline


class Engine:
    def __init__(self, image, seccomp, seccomp_sha256, *, native_network=None, prepare_image=None,
                 disk_reserve=None, member_files=False):
        self.control_fd = None
        self.failure = None
        self.failure_lock = threading.Lock()
        try:
            self.admit(image, seccomp, seccomp_sha256, native_network=native_network,
                       prepare_image=prepare_image, disk_reserve=disk_reserve,
                       member_files=member_files)
        except (OSError, ValueError, RuntimeError, Refused):
            self.release()
            raise

    def chat_workspace(self, binding):
        if not self.member_files:
            raise Refused("not-ready")
        path = MEMBER_FILES_MOUNT
        try:
            mode = path.lstat().st_mode
            if not stat.S_ISDIR(mode) or stat.S_IMODE(mode) != 0o750:
                raise Refused("not-ready")
            for component in ("members", binding["profileDirectory"], "chats", binding["chatId"]):
                path = path / component
                if not stat.S_ISDIR(path.lstat().st_mode):
                    raise Refused("not-ready")
        except OSError as error:
            logging.getLogger(__name__).warning("Native chat workspace unavailable: errno=%s", error.errno)
            raise Refused("not-ready") from error
        return path

    def admit(self, image, seccomp, seccomp_sha256, *, native_network=None, prepare_image=None,
              disk_reserve=None, member_files=False):
        self.image = image
        self.seccomp = Path(seccomp)
        self.available = False
        self.native_network = native_network
        network_devices = {"lo", "eth0", "grogu-native0"} if native_network else {"lo"}
        shared = []
        for line in Path("/proc/self/mountinfo").read_text().splitlines():
            mount, _, filesystem = line.partition(" - ")
            fields = filesystem.split()
            if fields and fields[0] in ("virtiofs", "9p"):
                _, _, _, root, target, options, *_ = mount.split()
                shared.append((fields[:2], root, target, set(options.split(","))))
        share_admitted = not shared if not member_files else (
            len(shared) == 1
            and shared[0][:3] == (["virtiofs", MEMBER_FILES_TAG], "/", str(MEMBER_FILES_MOUNT))
            and {"ro", "nosuid", "nodev", "noexec"} <= shared[0][3])
        if (os.geteuid() != 0 or os.uname().machine != "aarch64"
                or {p.name for p in Path("/sys/class/net").iterdir()} != network_devices
                or not share_admitted):
            raise Refused("not-ready")
        self.member_files = member_files
        if not re.fullmatch(r"docker.io/library/grogu-runtime@sha256:[0-9a-f]{64}", image):
            raise Refused("not-ready")
        info = self.seccomp.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or info.st_mode & 0o022 or info.st_size > 256 * 1024
                or hashlib.sha256(self.seccomp.read_bytes()).hexdigest() != seccomp_sha256):
            raise Refused("not-ready")
        verify_aggregate()
        private_directory(Path("/run/grogu"))
        self.control_fd = os.open("/run/grogu/member-relay.lock",
                                  os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        lock_info = os.fstat(self.control_fd)
        if (not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid != 0
                or lock_info.st_nlink != 1 or stat.S_IMODE(lock_info.st_mode) != 0o600):
            raise Refused("not-ready")
        fcntl.flock(self.control_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        socket_info = Path("/run/grogu/docker.sock").lstat()
        if not stat.S_ISSOCK(socket_info.st_mode) or socket_info.st_uid != 0:
            raise Refused("not-ready")
        private_directory(GUEST_ROOT)
        ROOT.mkdir(mode=0o700, exist_ok=True)
        private_directory(ROOT)
        for name in ("images", "mounts", "channels"):
            path = ROOT / name
            path.mkdir(mode=0o700, exist_ok=True)
            private_directory(path)
        self.recover()
        self.sdk_idle = None
        self.memory_admission = None
        if prepare_image is not None:
            self.settle_native_boot_job()
            prepare_image()
        # Admission pins come from the trusted boot owner, never from private requests.
        image_label = command(docker("image", "inspect", "--format",
                                     '{{index .Config.Labels "ai.grogu.native-sdk-cache"}}', image))
        if native_network:
            idle = IdleSdkState(Path("/run/grogu/native-sdk"))
            idle.recover()
            if image_label.strip() == b"1":
                self.sdk_idle = idle
            if disk_reserve is not None:
                self.memory_admission = MemoryAdmission(disk_reserve)
        self.available = True

    def settle_native_boot_job(self):
        # The service boot owns this fixed name under the engine lock.
        names = command(docker("ps", "--all", "--filter", f"name=^/{NATIVE_BOOT_JOB}$",
                               "--format={{.Names}}")).splitlines()
        if names:
            if names != [NATIVE_BOOT_JOB.encode("ascii")]:
                raise Refused("not-ready")
            command(docker("rm", "--force", NATIVE_BOOT_JOB))
        group = CGROUP / NATIVE_BOOT_JOB
        if group.exists():
            wait_empty(group)
            group.rmdir()

    def warm_native_runtime(self, is_current, deadline):
        if not is_current():
            return
        try:
            create_leaf(NATIVE_BOOT_JOB)
            args = container_args(NATIVE_BOOT_JOB, NATIVE_BOOT_JOB, self.image, self.seccomp)
            args += ["--entrypoint", "/bin/bash", self.image, "-c",
                     'mkdir -m 700 /work/home && exec "$@"', NATIVE_BOOT_JOB,
                     "/usr/local/bin/node", "--input-type=module", "--eval",
                     'import { prepareNativeCopilotRuntime } from "/opt/member-runtime/copilot-turn.mjs";'
                     'const runtime = prepareNativeCopilotRuntime(process.cwd());'
                     'try { await runtime.wait(); } finally { await runtime.stop(); }']
            if not is_current():
                return
            command(args, seconds=20, deadline=deadline)
            if not is_current():
                return
            try:
                command(docker("start", "--attach", NATIVE_BOOT_JOB), seconds=10,
                        deadline=deadline)
            except (Refused, subprocess.SubprocessError):
                logging.getLogger(__name__).warning("Native SDK boot warmup did not become ready.")
        finally:
            # Settlement must still run after the initializer loses launch authority.
            self.settle_native_boot_job()

    def fence(self, reason):
        with self.failure_lock:
            if self.failure is None:
                self.failure = reason
            self.available = False

    def release(self):
        self.available = False
        if self.control_fd is not None:
            os.close(self.control_fd)
            self.control_fd = None

    def recover(self):
        names = command(docker("ps", "--all", "--filter", "label=" + LABEL,
                               "--format={{.Names}}")).decode().splitlines()
        for name in names:
            if not name.startswith("grogu-relay-") or len(name) != 48:
                raise Refused("not-ready")
            handle(name[12:])
            command(docker("rm", "--force", name))
        channels = list((ROOT / "channels").iterdir())
        if len(channels) > MAX_WORKSPACE_CUSTODY:
            raise Refused("not-ready")
        for directory in channels:
            handle(directory.name)
            private_directory(directory)
            entries = list(directory.iterdir())
            if len(entries) != 1 or entries[0].name not in ("network.sock", "copilot.sock"):
                raise Refused("not-ready")
            info = entries[0].lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 10001 or info.st_nlink != 1:
                raise Refused("not-ready")
            entries[0].unlink()
            directory.rmdir()
        images = list((ROOT / "images").iterdir())
        mounts = list((ROOT / "mounts").iterdir())
        if len(images) > MAX_WORKSPACE_CUSTODY or len(mounts) > MAX_WORKSPACE_CUSTODY:
            raise Refused("not-ready")
        loops = json.loads(command(["losetup", "--json", "--list", "--output", "NAME,BACK-FILE"]))
        for image in images:
            if image.suffix != ".img":
                raise Refused("not-ready")
            identity = handle(image.stem)
            info = image.lstat()
            mount = ROOT / "mounts" / identity
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != 0
                    or stat.S_IMODE(info.st_mode) != 0o600
                    or not 0 <= info.st_size <= MAX_NATIVE_JOURNAL_BYTES):
                raise Refused("not-ready")
            # Allocation creates the image before either a mountpoint or a loop device.
            if (info.st_size < SCRATCH_BYTES or info.st_size % (1024**2)) and (mount in mounts or any(
                    entry["back-file"] == str(image) for entry in loops["loopdevices"])):
                raise Refused("not-ready")
            group = CGROUP / ("grogu-relay-" + identity)
            if group.exists():
                (group / "cgroup.kill").write_text("1")
                wait_empty(group)
                staging = group / "staging"
                if staging.exists():
                    staging.rmdir()
                if any(p.is_dir() for p in group.iterdir()):
                    raise Refused("not-ready")
                group.rmdir()
            detach_workspace_loop(image, mount, loops, recovering=True)
            if mount.exists():
                private_directory(mount)
                mount.rmdir()
                mounts.remove(mount)
            image.unlink()
        # Unknown partial directories/cgroups are not safe deletion targets.
        if mounts:
            raise Refused("not-ready")
        for group in CGROUP.iterdir():
            if group.name.startswith("grogu-relay-"):
                handle(group.name[12:])
                (group / "cgroup.kill").write_text("1")
                wait_empty(group)
                staging = group / "staging"
                if staging.exists():
                    staging.rmdir()
                if any(p.is_dir() for p in group.iterdir()):
                    raise Refused("not-ready")
                group.rmdir()
