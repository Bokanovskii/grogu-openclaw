"""One fixed guest resource policy for trusted proof and private member execution."""

import os
import stat
from contextlib import contextmanager
from pathlib import Path


CGROUP = Path("/sys/fs/cgroup/grogu-jobs")
GUEST_ROOT = Path("/var/lib/grogu-worker")
ENGINE_SOCKET = "unix:///run/grogu/docker.sock"
LEAF_LIMITS = {
    "cpu.max": "100000 100000",
    "memory.max": "max",
    "memory.high": "max",
    "memory.swap.max": "0",
    "pids.max": "64",
}
AGGREGATE_LIMITS = {
    "cpu.max": "100000 100000",
    "memory.max": "max",
    "memory.high": "max",
    "memory.swap.max": "0",
}
EXECUTION_SECONDS = 60
SCRATCH_BYTES = 256 * 1024**2
MAX_NATIVE_JOURNAL_BYTES = 8 * 1024**3
MAX_ADMITTED_JOURNAL_BYTES = 450 * 1024**2
NATIVE_JOURNAL_TURN_BYTES = 96 * 1024**2
NATIVE_JOURNAL_WORK_BYTES = 32 * 1024**2
MEMBER_FILES_TAG = "grogu-member-files"
MEMBER_FILES_MOUNT = Path("/mnt/grogu-member-files")
TEXT_BYTES = 64 * 1024
# Counts threads. Real pages measured 315 (stevenspass.com) and 623 (snow-forecast.com)
# Chromium threads before the runtime's own; 256 crashed or hung those pages.
BROWSER_TASKS = 1024


def native_journal_scratch_bytes(journal_bytes, fork):
    data_bytes = journal_bytes * (2 if fork else 1) + NATIVE_JOURNAL_TURN_BYTES + NATIVE_JOURNAL_WORK_BYTES
    # Allow for ext4 metadata, then round to an integral MiB image.
    image_bytes = data_bytes + (data_bytes + 15) // 16
    mib = 1024**2
    return max(SCRATCH_BYTES, ((image_bytes + mib - 1) // mib) * mib)


class TaskBudgetRefused(ValueError):
    """The owned workspace controller cannot safely admit or restore its task budget."""


def _task_identity(info, directory=False):
    if (not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
            or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink < 1
            or not directory and info.st_nlink != 1):
        raise TaskBudgetRefused("Workspace task controller custody is unavailable.")
    return info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid


@contextmanager
def _task_controller(group):
    directory = controller = None
    try:
        if (group.parent != CGROUP or not group.name.startswith("grogu-relay-")
                or group.resolve(strict=True) != group):
            raise TaskBudgetRefused("Workspace task controller is outside its owned root.")
        directory = os.open(group, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        controller = os.open("pids.max", os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                             dir_fd=directory)
        held = (_task_identity(os.fstat(directory), True), _task_identity(os.fstat(controller)))

        def unchanged():
            if (_task_identity(os.fstat(directory), True) != held[0]
                    or _task_identity(group.lstat(), True) != held[0]
                    or _task_identity(os.fstat(controller)) != held[1]
                    or _task_identity(os.stat("pids.max", dir_fd=directory, follow_symlinks=False)) != held[1]):
                raise TaskBudgetRefused("Workspace task controller was replaced.")

        unchanged()
        yield controller, held, unchanged
        unchanged()
    except OSError as error:
        raise TaskBudgetRefused("Workspace task controller I/O refused.") from error
    finally:
        if controller is not None:
            os.close(controller)
        if directory is not None:
            os.close(directory)


def _task_max(controller):
    os.lseek(controller, 0, os.SEEK_SET)
    data = os.read(controller, 33)
    value = data.strip()
    if len(data) > 32 or value not in (b"64", str(BROWSER_TASKS).encode()):
        raise TaskBudgetRefused("Workspace task controller has an unexpected budget.")
    return value


def task_budget_custody(group):
    with _task_controller(group) as (controller, held, _):
        if _task_max(controller) != b"64":
            raise TaskBudgetRefused("A new workspace must retain the ordinary task budget.")
        return held


def set_browser_task_budget(group, custody, enabled, admit):
    """Only the held trusted browser Job may borrow this parent budget until settlement."""
    with _task_controller(group) as (controller, held, unchanged):
        value = _task_max(controller)
        if held != custody or enabled and value != b"64":
            raise TaskBudgetRefused("Workspace task budget admission was replaced or reused.")
        payload = (str(BROWSER_TASKS) if enabled else LEAF_LIMITS["pids.max"]).encode() + b"\n"
        os.lseek(controller, 0, os.SEEK_SET)
        unchanged()
        admit()
        if os.write(controller, payload) != len(payload) or _task_max(controller) != payload.strip():
            raise TaskBudgetRefused("Workspace task budget write did not take effect.")


def install_aggregate():
    controllers = Path("/sys/fs/cgroup/cgroup.controllers").read_text().split()
    if not all(c in controllers for c in ("cpu", "memory", "pids", "io")):
        raise RuntimeError("Required cgroup controllers are missing.")
    Path("/sys/fs/cgroup/cgroup.subtree_control").write_text("+cpu +memory +pids +io")
    CGROUP.mkdir()
    for name, value in AGGREGATE_LIMITS.items():
        (CGROUP / name).write_text(value)
    (CGROUP / "cgroup.subtree_control").write_text("+cpu +memory +pids +io")
    device = Path("/sys/class/block/vda/dev").read_text().strip()
    info = os.stat("/dev/vda")
    if device != f"{os.major(info.st_rdev)}:{os.minor(info.st_rdev)}":
        raise RuntimeError("The I/O device is not the fixed backing disk.")
    (CGROUP / "io.max").write_text(f"{device} rbps=10485760 wbps=10485760")
    return device


def verify_aggregate():
    for name, value in AGGREGATE_LIMITS.items():
        if (CGROUP / name).read_text().strip() != value:
            raise RuntimeError("The aggregate resource contract is unavailable.")
    device = Path("/sys/class/block/vda/dev").read_text().strip()
    records = (CGROUP / "io.max").read_text().splitlines()
    if len(records) != 1:
        raise RuntimeError("The fixed backing-device I/O limit is unavailable.")
    fields = records[0].split()
    if not fields or fields[0] != device:
        raise RuntimeError("The fixed backing-device I/O limit is unavailable.")
    expected = {"rbps": "10485760", "wbps": "10485760", "riops": "max", "wiops": "max"}
    limits = {}
    for field in fields[1:]:
        key, separator, value = field.partition("=")
        if not separator or key in limits or key not in expected or value != expected[key]:
            raise RuntimeError("The fixed backing-device I/O limit is unavailable.")
        limits[key] = value
    if not {"rbps", "wbps"}.issubset(limits):
        raise RuntimeError("The fixed backing-device I/O limit is unavailable.")


def job_policy(name, capacity_trial=False, browser=False):
    if not name.startswith(("grogu-proof-", "grogu-relay-")) or not all(
            c in "abcdefghijklmnopqrstuvwxyz0123456789-" for c in name):
        raise ValueError("Invalid supervisor-generated cgroup name.")
    if capacity_trial:
        if browser:
            raise ValueError("Browser jobs cannot use the separate capacity diagnostic policy.")
        if not name.startswith("grogu-proof-"):
            raise ValueError("Capacity diagnostics cannot change member resource policy.")
        return {**LEAF_LIMITS, "pids.max": "128"}, 32
    return ({**LEAF_LIMITS, "pids.max": str(BROWSER_TASKS)} if browser else LEAF_LIMITS), 64


class LeafSetupUnsettled(OSError):
    """The cgroup created by this request could not be removed."""


def create_leaf(name, capacity_trial=False, *, browser=False):
    if browser and not name.startswith("grogu-proof-"):
        raise ValueError("Member workspaces must acquire their browser task budget at launch.")
    limits, _ = job_policy(name, capacity_trial, browser=browser)
    group = CGROUP / name
    group.mkdir()
    try:
        for key, value in limits.items():
            (group / key).write_text(value)
        (group / "cgroup.subtree_control").write_text("+cpu +memory +pids +io")
    except OSError as failure:
        try:
            group.rmdir()
        except OSError as cleanup:
            raise LeafSetupUnsettled(failure.errno, "Workspace cgroup setup did not settle") from cleanup
        raise
    return group


def docker(*args):
    return ["docker", "--host", ENGINE_SOCKET, *args]


def container_args(name, group_name, image, seccomp, scratch=None, network_socket=None,
                   capacity_trial=False, browser=False, *, chat_workspace=None):
    """Inputs are supervisor-held facts, never fields from a member request."""
    limits, shm_mib = job_policy(group_name, capacity_trial, browser)
    if capacity_trial and not name.startswith("grogu-proof-"):
        raise ValueError("Capacity diagnostics cannot change member container policy.")
    args = docker(
        "create", "--name", name, "--network=none", "--user=10001:10001",
        "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--security-opt=seccomp=" + str(seccomp),
        f"--cgroup-parent=/grogu-jobs/{group_name}", "--cpus=1",
        "--pids-limit=" + limits["pids.max"], "--log-driver=none",
        f"--shm-size={shm_mib}m", "--env=HOME=/work/home", "--env=TMPDIR=/work",
        "--workdir=/work", "--pull=never",
    )
    if scratch is None:
        args.append("--tmpfs=/work:rw,nosuid,nodev,size=256m,mode=0700,uid=10001,gid=10001")
    else:
        # This is a fixed guest mount, not a host share or caller-selected Docker option.
        root = GUEST_ROOT / "relay/mounts"
        if scratch.parent.parent != root or scratch.name != "work":
            raise ValueError("Scratch is outside the supervisor-owned guest root.")
        args += ["--mount", f"type=bind,source={scratch},target=/work"]
    if chat_workspace is not None:
        if (scratch is None or capacity_trial or chat_workspace.parent.name != "chats"
                or chat_workspace.parent.parent.parent != MEMBER_FILES_MOUNT / "members"):
            raise ValueError("Chat workspace is outside the admitted member files share.")
        args += ["--mount", f"type=bind,source={chat_workspace},target=/work/uploads,"
                "readonly,bind-recursive=disabled"]
    if network_socket is not None:
        if (network_socket.parent.parent != GUEST_ROOT / "relay/channels"
                or network_socket.parent.name != name[12:] or network_socket.name != "network.sock"):
            raise ValueError("Network IPC is outside this owned Job.")
        args += ["--mount", f"type=bind,source={network_socket},target=/run/member-network.sock,readonly"]
    return args
