"""One fixed guest resource policy for trusted proof and private member execution."""

import os
from pathlib import Path


CGROUP = Path("/sys/fs/cgroup/grogu-jobs")
GUEST_ROOT = Path("/var/lib/grogu-worker")
ENGINE_SOCKET = "unix:///run/grogu/docker.sock"
LEAF_LIMITS = {
    "cpu.max": "100000 100000",
    "memory.max": str(512 * 1024**2),
    "memory.swap.max": "0",
    "pids.max": "64",
}
AGGREGATE_LIMITS = {
    "cpu.max": "100000 100000",
    "memory.max": str(1024**3),
    "memory.swap.max": "0",
}
EXECUTION_SECONDS = 60
SCRATCH_BYTES = 256 * 1024**2
TEXT_BYTES = 64 * 1024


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


def job_policy(name, capacity_trial=False):
    if not name.startswith(("grogu-proof-", "grogu-relay-")) or not all(
            c in "abcdefghijklmnopqrstuvwxyz0123456789-" for c in name):
        raise ValueError("Invalid supervisor-generated cgroup name.")
    if capacity_trial:
        if not name.startswith("grogu-proof-"):
            raise ValueError("Capacity diagnostics cannot change member resource policy.")
        return {**LEAF_LIMITS, "pids.max": "128"}, 32
    return LEAF_LIMITS, 64


def create_leaf(name, capacity_trial=False):
    limits, _ = job_policy(name, capacity_trial)
    group = CGROUP / name
    group.mkdir()
    for key, value in limits.items():
        (group / key).write_text(value)
    (group / "cgroup.subtree_control").write_text("+cpu +memory +pids +io")
    return group


def docker(*args):
    return ["docker", "--host", ENGINE_SOCKET, *args]


def container_args(name, group_name, image, seccomp, scratch=None, network_socket=None,
                   capacity_trial=False):
    """Inputs are supervisor-held facts, never fields from a member request."""
    limits, shm_mib = job_policy(group_name, capacity_trial)
    if capacity_trial and not name.startswith("grogu-proof-"):
        raise ValueError("Capacity diagnostics cannot change member container policy.")
    args = docker(
        "create", "--name", name, "--network=none", "--user=10001:10001",
        "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--security-opt=seccomp=" + str(seccomp),
        f"--cgroup-parent=/grogu-jobs/{group_name}", "--cpus=1", "--memory=512m",
        "--memory-swap=512m", "--pids-limit=" + limits["pids.max"], "--log-driver=none",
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
    if network_socket is not None:
        if (network_socket.parent.parent != GUEST_ROOT / "relay/channels"
                or network_socket.parent.name != name[12:] or network_socket.name != "network.sock"):
            raise ValueError("Network IPC is outside this owned Job.")
        args += ["--mount", f"type=bind,source={network_socket},target=/run/member-network.sock,readonly"]
    return args
