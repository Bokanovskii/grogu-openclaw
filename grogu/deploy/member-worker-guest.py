"""Fixed operator bootstrap/build/proof. No member input or root-shell RPC."""

import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

if __name__ == "__main__":
    library = Path(__file__).resolve().parent
    if os.geteuid() != 0 or library.stat().st_uid != 0 or library.stat().st_mode & 0o022:
        sys.exit("Trusted guest source custody is unavailable.")
    sys.path.insert(0, str(library))

BASE_DIGEST = "sha256:cd04f18ea6639206fcecf4c148bde909cd08098e1d0569117c2af59242059558"
BASE_REF = "docker.io/library/ubuntu@" + BASE_DIGEST
MEDIA = Path("/mnt/grogu-inputs")
ARTIFACT_LIMIT = 2 * 1024**3
CHUNK_LIMIT = 1024**2
SERVICE_FREE_BYTES = 256 * 1024**2
NATIVE_JOB_NETWORK = "grogu-native-jobs"
SERVICE_TMPFILES = "/etc/grogu-member-worker-tmpfiles.conf"
RUNTIME_IMAGE_NAME = "docker.io/library/grogu-runtime"
END = 0
DAEMONS = []
EVIDENCE = {}
IMAGE_DIGEST = None
COPILOT_CONTROL_PROOF = False
OWNER_COPILOT = False
BROWSER_PROOF_BYTES = 32910
BROWSER_PROOF_SHA256 = "5e9499b4c5b29ee7dcec82d433d060ef81c3abe6582919475b36df800c3da048"
ACTIVE = set()
ACTIVE_BROWSER = False
JOB_SEQUENCE = 0
JOB_LOCK = threading.Lock()
COMMAND_LOCK = threading.Lock()
COMMANDS = set()
STOP_EXECUTION = threading.Event()
BOOT = None
DEATH_DIR = Path("/var/lib/grogu-worker-death")
DEATH_STAGES = "boot|ready|workspace-open|dispatch|reply"
DEATH_SAMPLE = r"[0-9]{1,12}(?:,[0-9]{1,12}){3}"
DEATH_SHUTDOWN = (
    r"signal:SIG(?:INT|TERM)|exception:(?:listen|expire|maintenance|accept|handoff|shutdown):"
    r"(?:Refused|TimeoutError|PermissionError|OSError|RuntimeError|ValueError|OverflowError|MemoryError|Exception)"
)
DEATH_RECORD = re.compile(
    rf"(running|clean-exit|clean-signal|exit|signal|oom-kill|unclean):([0-9]{{1,3}}):({DEATH_STAGES}):"
    rf"(-|{DEATH_SAMPLE}(?:;{DEATH_SAMPLE}){{0,3}})(?::([a-z0-9-]{{1,24}}:[a-z0-9-]{{1,32}}:[a-z0-9-]{{1,16}}))?"
    rf"(?::shutdown:({DEATH_SHUTDOWN}))?"
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def write_console_line(message):
    line = f"{message}\n".encode("ascii")
    fd = os.open("/dev/console", os.O_WRONLY | os.O_NONBLOCK)
    try:
        if os.write(fd, line) != len(line):
            raise OSError("Short guest console write")
    finally:
        os.close(fd)


def report_shutdown(phase):
    try:
        write_console_line(f"GROGU_WORKER_SHUTDOWN:{phase}")
    except OSError:
        print(f"Guest shutdown phase did not reach the native console: {phase}", file=sys.stderr)


def report_workspace_open(receipt):
    try:
        write_console_line(receipt)
    except OSError:
        print("Guest workspace receipt did not reach the native console.", file=sys.stderr)


def require_root_path(path, directory=False, mode=None):
    info = path.lstat()
    require(path.resolve() == path and info.st_uid == 0
            and (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
            and (directory or info.st_nlink == 1) and not info.st_mode & 0o022
            and (mode is None or stat.S_IMODE(info.st_mode) == mode),
            "Trusted guest path custody is unavailable.")


class DeathReceipt:
    def __init__(self, directory):
        require_root_path(directory, directory=True, mode=0o700)
        self.path = directory / "last"
        self.stage = "boot"
        self.samples = []
        self.failure = None
        self.shutdown_reason = None
        self.lock = threading.Lock()

    def read(self):
        try:
            with self.path.open("rb") as stream:
                raw = stream.read(384)
        except FileNotFoundError:
            return None
        match = DEATH_RECORD.fullmatch(raw.decode("ascii", errors="replace"))
        return match.groups() if match else None

    def write(self, reason, code, stage, samples, *, path=None, failure=None, shutdown_reason=None):
        path = self.path if path is None else path
        temporary = path.with_suffix(".next")
        with temporary.open("w", encoding="ascii") as stream:
            stream.write(f"{reason}:{code}:{stage}:{samples}")
            if failure is not None:
                stream.write(f":{failure}")
            if shutdown_reason is not None:
                stream.write(f":shutdown:{shutdown_reason}")
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def report_previous(self):
        previous = self.read()
        if previous is None or previous[0].startswith("clean-") or previous[:2] == ("exit", "0"):
            return
        reason, code, stage, samples, failure, shutdown_reason = previous
        if reason == "running":
            reason = "unclean"
        try:
            with open("/dev/console", "w", encoding="ascii") as output:
                suffix = f":{failure}" if failure is not None else ""
                print(f"GROGU_WORKER_DEATH:{reason}:{code}:{stage}:{samples}{suffix}", file=output)
                if shutdown_reason is not None:
                    print(f"GROGU_WORKER_SHUTDOWN:reason:{shutdown_reason}", file=output)
        except OSError:
            print("Guest death receipt could not reach the native console.", file=sys.stderr)

    def sample(self):
        try:
            available = re.search(r"(?m)^MemAvailable:\s+([0-9]+) kB$",
                                  Path("/proc/meminfo").read_text())[1]
            psi = re.search(r"(?m)^some avg10=([0-9]+\.[0-9]{2}) ",
                            Path("/proc/pressure/memory").read_text())[1].replace(".", "")
            events = dict(line.split() for line in (CGROUP / "memory.events").read_text().splitlines())
            snapshot = ",".join((available, psi, events["oom"], events["oom_kill"]))
        except (OSError, TypeError, KeyError, ValueError):
            snapshot = ""  # The cgroup may not exist yet; still record the protocol stage.
        with self.lock:
            if re.fullmatch(DEATH_SAMPLE, snapshot):
                self.samples = [*self.samples[-3:], snapshot]
            self.write_running()

    def record_failure(self, failure):
        with self.lock:
            if self.failure != failure:
                self.failure = failure
                self.write_running()

    def record_shutdown(self, reason):
        with self.lock:
            self.shutdown_reason = reason
            self.write_running()

    def write_running(self):
        try:
            self.write("running", 0, self.stage, ";".join(self.samples) or "-",
                       failure=self.failure, shutdown_reason=self.shutdown_reason)
        except OSError:
            print("Guest death receipt could not be saved.", file=sys.stderr)

    def record(self, stop):
        while not stop.is_set():
            self.sample()
            stop.wait(5)

    @classmethod
    def terminate(cls, directory, environment):
        # PID 1 supplies these fields only after recording the main process's wait status.
        has_exit = (environment.get("EXIT_CODE") in ("exited", "killed", "dumped")
                    and bool(environment.get("EXIT_STATUS")))
        witness = "post-start-with-exit" if has_exit else "post-start"
        try:
            write_console_line(f"GROGU_WORKER_STOP:{witness}")
        except OSError:
            pass  # A diagnostic must not delay the receipt, even if the console is backed up.
        receipt = None
        previous = None
        try:
            receipt = cls(directory)
            previous = receipt.read()
        except (OSError, ValueError):
            pass  # A failed start can leave no state directory or sample.
        stage, samples, failure, shutdown_reason = (
            previous[2:] if previous and previous[0] == "running" else ("boot", "-", None, None)
        )
        result = environment.get("SERVICE_RESULT")
        status = environment.get("EXIT_STATUS", "")
        exit_code = environment.get("EXIT_CODE")
        numeric_status = re.fullmatch(r"[0-9]{1,3}", status)
        code = int(status) if numeric_status else 0
        if not numeric_status and exit_code in ("killed", "dumped"):
            value = getattr(signal, f"SIG{status}", None)
            realtime = re.fullmatch(r"RT(MIN\+|MAX-)([0-9]{1,2})", status)
            if realtime and hasattr(signal, "SIGRTMIN"):
                amount = int(realtime[2])
                value = signal.SIGRTMIN + amount if realtime[1] == "MIN+" else signal.SIGRTMAX - amount
                code = value if signal.SIGRTMIN <= value <= signal.SIGRTMAX else 0
            elif isinstance(value, signal.Signals):
                code = int(value)
        if result == "oom-kill":
            reason = "oom-kill"
        elif exit_code in ("killed", "dumped"):
            reason = "signal"
        elif exit_code == "exited" and numeric_status:
            reason = "exit"
        else:
            reason = "unclean"
        if result == "success" and reason in ("exit", "signal"):
            reason = f"clean-{reason}"
        # The running sample overwrites last on startup, not the last completed exit.
        if receipt is not None:
            try:
                receipt.write(reason, code, stage, samples,
                              path=receipt.path.with_name("last-exit"), failure=failure,
                              shutdown_reason=shutdown_reason)
                receipt.write(reason, code, stage, samples, failure=failure, shutdown_reason=shutdown_reason)
            except OSError:
                receipt = None
        if receipt is None:
            print("Guest service exit receipt could not be saved.", file=sys.stderr)
        suffix = f":{failure}" if failure is not None else ""
        line = f"GROGU_WORKER_EXIT:{reason}:{code}:{stage}{suffix}"
        print(line, flush=True)
        try:
            write_console_line(line)
        except OSError:
            print("Guest service exit could not reach the native console.", file=sys.stderr)


# StopPost must still record the exit if importing the worker runtime failed.
if __name__ == "__main__" and globals().get("OPERATION") == "service" \
        and sys.argv[1:] == ["--record-service-exit"]:
    DeathReceipt.terminate(DEATH_DIR, os.environ)
    sys.exit(0)


from member_worker_resources import (
    CGROUP, GUEST_ROOT as ROOT, TEXT_BYTES as TEXT_LIMIT, EXECUTION_SECONDS,
    MEMBER_FILES_TAG, MEMBER_FILES_MOUNT,
    install_aggregate, create_leaf, container_args, job_policy, docker,
)


def stream_sha(stream):
    hasher = hashlib.sha256()
    while chunk := stream.read(CHUNK_LIMIT):
        hasher.update(chunk)
    return hasher.hexdigest()


def sha(path):
    with path.open("rb") as stream:
        return stream_sha(stream)


def require_service_space(import_bytes=0):
    required = SERVICE_FREE_BYTES + import_bytes
    free = shutil.disk_usage("/").free
    if free < required:
        raise OSError(errno.ENOSPC, f"Guest runtime disk requires {required} free bytes; found {free}.")


def execute(args, seconds=120, limit=256 * 1024, check=True):
    """Drain both streams with one total byte/deadline bound and own descendants."""
    with COMMAND_LOCK:
        require(not STOP_EXECUTION.is_set(), "Trusted initialization is stopping.")
        process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   start_new_session=True, env=os.environ)
        COMMANDS.add(process)
    output = bytearray()
    reason = None
    deadline = min(END, time.monotonic() + seconds)
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while selector.get_map():
                remaining = min(deadline, END) - time.monotonic()
                if remaining <= 0:
                    reason = "deadline"
                    break
                for key, _ in selector.select(remaining):
                    chunk = os.read(key.fileobj.fileno(), 4096)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    if len(output) + len(chunk) > limit:
                        reason = "output"
                        break
                    output.extend(chunk)
                if reason:
                    break
        if reason:
            raise ValueError(f"Trusted command exceeded {reason} bound: {args[0]}")
        process.wait(timeout=max(0.01, deadline - time.monotonic()))
        if check and process.returncode:
            raise ValueError(f"{args[0]} exited {process.returncode}: {output[-8192:].decode(errors='replace')}")
        return process.returncode, bytes(output)
    finally:
        # A subprocess can exit while its descendants retain pipes or keep working.
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=2)
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.stdout.close()
        with COMMAND_LOCK:
            COMMANDS.discard(process)


def archive_entries(archive, limit):
    entries = {}
    total = 0
    for entry in archive:
        path = Path(entry.name)
        require(not path.is_absolute() and ".." not in path.parts
                and (entry.isfile() or entry.isdir()) and path not in entries
                and 0 <= entry.size <= limit and len(entry.name.encode()) <= 1024
                and len(entries) < 20000, "Unsafe or excessive archive entry.")
        total += entry.size
        require(total <= limit, "Expanded archive exceeds its budget.")
        entries[path] = entry
    return entries


def extract(archive_path, destination, limit=ARTIFACT_LIMIT, reuse=False):
    installed = reuse and destination.exists()
    if installed:
        require_root_path(destination, directory=True)
    else:
        destination.mkdir(mode=0o755)
    with tarfile.open(archive_path) as archive:
        entries = {destination / name: entry
                   for name, entry in archive_entries(archive, limit).items()}
        if installed:
            parents = {parent for path in entries for parent in path.parents
                       if parent != destination and parent.is_relative_to(destination)}
            for parent in parents:
                require_root_path(parent, directory=True, mode=0o755)
            require(set(destination.rglob("*")) == (entries.keys() | parents) - {destination},
                    "Installed engine contains unknown paths or is incomplete.")
            for path, entry in entries.items():
                require_root_path(path, directory=entry.isdir(),
                                  mode=0o755 if entry.isdir() or entry.mode & 0o111 else 0o644)
        for path, entry in entries.items():
            if installed:
                if entry.isdir():
                    continue
                with archive.extractfile(entry) as source:
                    if path.stat().st_size == entry.size:
                        with path.open("rb") as current:
                            while chunk := source.read(CHUNK_LIMIT):
                                if current.read(len(chunk)) != chunk:
                                    break
                            else:
                                continue
                    # The verified media owns these cache bytes, not the retained disk.
                    # No engine is running; an interrupted repair can be repeated at the next boot.
                    source.seek(0)
                    fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_TRUNC)
                    with os.fdopen(fd, "wb") as output:
                        shutil.copyfileobj(source, output, CHUNK_LIMIT)
                        output.flush()
                        os.fsync(output.fileno())
                    print(f"Restored retained engine cache file: {entry.name}", file=sys.stderr)
                continue
            if entry.isdir():
                path.mkdir(mode=0o755, parents=True, exist_ok=True)
                path.chmod(0o755)
            else:
                path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                with archive.extractfile(entry) as source, path.open("xb") as output:
                    while chunk := source.read(CHUNK_LIMIT):
                        output.write(chunk)
                path.chmod(0o755 if entry.mode & 0o111 else 0o644)


def frame(connection, content):
    require(len(content) <= CHUNK_LIMIT, "Control frame exceeds 1 MiB.")
    connection.settimeout(max(0.01, END - time.monotonic()))
    connection.sendall(struct.pack("!I", len(content)) + content)


def send_result(connection, report, artifact=None):
    encoded = json.dumps(report, sort_keys=True).encode()
    require(len(encoded) <= TEXT_LIMIT, "Control report exceeds 64 KiB.")
    frame(connection, encoded)
    if artifact:
        require(artifact.stat().st_size <= ARTIFACT_LIMIT, "Export exceeds 2 GiB.")
        with artifact.open("rb") as stream:
            while chunk := stream.read(CHUNK_LIMIT):
                frame(connection, chunk)
    frame(connection, b"")


def verify_media():
    global IMAGE_DIGEST, COPILOT_CONTROL_PROOF, OWNER_COPILOT
    production = OPERATION == "service"
    MEDIA.mkdir(mode=0o700, exist_ok=production)
    if production:
        require_root_path(MEDIA, directory=True, mode=0o700)
    execute(["mount", "-t", "iso9660", "-o", "ro,nosuid,nodev,noexec", "/dev/vdc", str(MEDIA)])
    manifest = MEDIA / "manifest.json"
    require(manifest.stat().st_size <= TEXT_LIMIT and sha(manifest) == MANIFEST_SHA,
            "Read-only manifest differs from the trusted seed pin.")
    data = json.loads(manifest.read_bytes())
    COPILOT_CONTROL_PROOF = (OPERATION in ("relay-proof", "service")
                             and data.get("copilotControlProof") is True)
    OWNER_COPILOT = production and data.get("ownerCopilot") is True
    keys = {"kind", "operation", "files"} | ({"imageDigest"} if OPERATION in ("proof", "sandbox", "capacity", "relay-proof", "service") else set())
    if production:
        keys.add("liveImageDigest")
    if COPILOT_CONTROL_PROOF:
        keys.add("copilotControlProof")
    if OWNER_COPILOT:
        keys.add("ownerCopilot")
    require(set(data) == keys
            and data["kind"] == ("member-worker-service-v1" if production else "grogu-trusted-build-v1")
            and data["operation"] == OPERATION,
            "Unknown control media kind or operation.")
    live_image = None
    if production:
        live_digest = data["liveImageDigest"]
        require(isinstance(live_digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", live_digest),
                "Service media lacks its exact live image digest.")
        live_image = f"{RUNTIME_IMAGE_NAME}@{live_digest}"
    expected = {"docker.tgz", "buildkit.tgz", "seccomp.json"}
    if OPERATION in ("apt-plan", "runtime"):
        expected |= {"inputs.tar", "recipe.tar"}
    elif OPERATION in ("proof", "sandbox", "capacity", "relay-proof", "service"):
        expected.add("inputs.tar")
        IMAGE_DIGEST = data["imageDigest"]
        require(isinstance(IMAGE_DIGEST, str) and len(IMAGE_DIGEST) == 71
                and IMAGE_DIGEST.startswith("sha256:")
                and all(c in "0123456789abcdef" for c in IMAGE_DIGEST[7:]),
                "Proof media lacks its exact image digest.")
    if OPERATION == "relay-proof" and "browser.mjs" in data["files"]:
        require(not COPILOT_CONTROL_PROOF, "The Copilot control proof cannot carry a browser artifact.")
        require(data["files"]["browser.mjs"] == {
            "bytes": BROWSER_PROOF_BYTES, "sha256": BROWSER_PROOF_SHA256},
            "The browser proof artifact differs from its fixed size/hash admission.")
        expected.add("browser.mjs")
    require(set(data["files"]) == expected
            and {p.name for p in MEDIA.iterdir()} == expected | {"manifest.json"},
            "Unexpected control media files.")
    total = 0
    for name, descriptor in data["files"].items():
        path = MEDIA / name
        require(set(descriptor) == {"sha256", "bytes"} and path.is_file() and not path.is_symlink()
                and type(descriptor["bytes"]) is int and 0 < descriptor["bytes"] <= ARTIFACT_LIMIT
                and path.stat().st_size == descriptor["bytes"] and sha(path) == descriptor["sha256"],
                "Control artifact failed its byte/digest contract.")
        total += descriptor["bytes"]
    require(total <= ARTIFACT_LIMIT, "Combined media exceeds 2 GiB.")
    return live_image


def launch(args, ready):
    process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.PIPE, start_new_session=True)
    DAEMONS.append(process)
    tail = b""

    def drain():
        nonlocal tail
        with process.stderr as stream:
            while chunk := os.read(stream.fileno(), 4096):
                tail = (tail + chunk)[-1024:]

    # Keep draining after readiness so a long-lived daemon cannot block on stderr.
    logs = threading.Thread(target=drain, daemon=True)
    logs.start()
    deadline = min(END, time.monotonic() + 30)
    while time.monotonic() < deadline:
        status = process.poll()
        if status is not None:
            logs.join(timeout=0.25)
            detail = " ".join(
                "".join(chr(byte) if 32 <= byte <= 126 else " " for byte in tail).split()
            )
            suffix = f": {detail}" if detail else ""
            raise ValueError(f"Trusted daemon exited: {args[0]} (status {status}){suffix}.")
        code, _ = execute(ready, seconds=2, check=False)
        if code == 0:
            return
        time.sleep(0.2)
    raise ValueError(f"Trusted daemon did not become ready: {args[0]}.")


def ctr(*args):
    return ["ctr", "--address", "/run/grogu/containerd.sock", "--namespace", "grogu", *args]


def native_network_requested():
    return ("grogu.member_network=nat" in Path("/proc/cmdline").read_text().split()
            and globals().get("OPERATION") == "service")


def member_files_requested():
    return f"grogu.member_files={MEMBER_FILES_TAG}" in Path("/proc/cmdline").read_text().split()


def mount_member_files():
    started = time.monotonic()
    MEMBER_FILES_MOUNT.mkdir(mode=0o700, exist_ok=True)
    require_root_path(MEMBER_FILES_MOUNT, directory=True, mode=0o700)
    execute(["mount", "-t", "virtiofs", "-o", "ro,nosuid,nodev,noexec", MEMBER_FILES_TAG,
             str(MEMBER_FILES_MOUNT)], seconds=10)
    print(f"Member files mounted: freeBytes={shutil.disk_usage(MEMBER_FILES_MOUNT).free} "
          f"elapsedMs={round((time.monotonic() - started) * 1000)}", flush=True)


def install_native_job_network():
    bridge = "grogu-native0"
    bridge_option = "com.docker.network.bridge.name"
    icc_option = "com.docker.network.bridge.enable_icc"
    inspect = docker("network", "inspect", NATIVE_JOB_NETWORK)
    result, data = execute(inspect, check=False)
    if result:
        execute(docker("network", "create", "--driver=bridge", "--ipv6=false",
                       "--opt", f"{bridge_option}={bridge}",
                       "--opt", f"{icc_option}=false", NATIVE_JOB_NETWORK))
        _, data = execute(inspect)
    networks = json.loads(data)
    require(isinstance(networks, list) and len(networks) == 1, "Unexpected native network inventory.")
    network = networks[0]
    require(network["Name"] == NATIVE_JOB_NETWORK and network["Driver"] == "bridge"
            and network["EnableIPv6"] is False and network["Internal"] is False
            and network["Options"][bridge_option] == bridge
            and network["Options"][icc_option] == "false",
            "The retained native network does not match its admitted isolation policy.")
    execute(["iptables", "-I", "INPUT", "1", "-i", bridge, "-j", "DROP"])
    for target in ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
                   "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15",
                   "224.0.0.0/3"):
        execute(["iptables", "-I", "DOCKER-USER", "1", "-i", bridge, "-d", target, "-j", "DROP"])
    execute(["iptables", "-I", "DOCKER-USER", "1", "-i", bridge, "!", "-o", "eth0", "-j", "DROP"])
    execute(["iptables", "-I", "DOCKER-USER", "1", "-o", bridge, "-m", "conntrack",
             "!", "--ctstate", "ESTABLISHED,RELATED", "-j", "DROP"])
    return NATIVE_JOB_NETWORK


def bootstrap(report_phase=lambda _phase: None):
    require(os.geteuid() == 0, "Only the trusted guest bootstrap runs as root.")
    production = globals().get("OPERATION") == "service"
    if production:
        require(BOOT is not None and BOOT.initializing(), "The native boot clock is not acknowledged.")
    else:
        # Only finite operator work uses a seed clock for offline APT date validation.
        require(type(OPERATOR_EPOCH) is int and 1767225600 <= OPERATOR_EPOCH <= 4102444800,
                "The trusted seed has an invalid operator clock.")
        execute(["date", "--set", f"@{OPERATOR_EPOCH}"])
        EVIDENCE["operatorEpoch"] = OPERATOR_EPOCH
    require(execute(["findmnt", "-n", "-o", "SOURCE", "/"])[1].strip() == b"/dev/vda",
            "The fixed raw ext4 device is not the root.")
    device_bytes = int(execute(["blockdev", "--getsize64", "/dev/vda"])[1].strip())
    require(device_bytes > 0, "The root device has no capacity.")
    execute(["resize2fs", "/dev/vda"])
    EVIDENCE["filesystemBytes"] = os.statvfs("/").f_blocks * os.statvfs("/").f_frsize
    require(device_bytes * 7 // 8 < EVIDENCE["filesystemBytes"] <= device_bytes,
            "ext4 did not fill the admitted root device.")
    require(Path("/sys/fs/cgroup/cgroup.controllers").is_file(), "Unified cgroup v2 is required.")
    report_phase("media")
    live_image = verify_media()
    EVIDENCE["mediaManifestSHA256"] = MANIFEST_SHA
    report_phase("layout")
    ROOT.mkdir(mode=0o700, exist_ok=production)
    if production:
        require_root_path(ROOT, directory=True, mode=0o700)
        require({path.name for path in ROOT.iterdir()} <= {
            "seccomp.json", "browser-seccomp.json", "docker", "buildkit", "containerd", "docker-state",
            "buildkit-state", "relay", "service-layout",
        }, "The installed guest root contains unknown state.")
        for name in ("containerd", "docker-state", "buildkit-state", "relay"):
            path = ROOT / name
            if path.exists() or path.is_symlink():
                require_root_path(path, directory=True)
    seccomp = ROOT / "seccomp.json"
    if production and seccomp.exists():
        require_root_path(seccomp, mode=0o600)
        require(sha(seccomp) == sha(MEDIA / "seccomp.json"), "Installed seccomp bytes changed.")
    else:
        with seccomp.open("xb") as profile:
            os.fchmod(profile.fileno(), 0o600)
            profile.write((MEDIA / "seccomp.json").read_bytes())
    EVIDENCE["seccompSHA256"] = sha(ROOT / "seccomp.json")
    install_browser_profile()
    os.environ["PATH"] = str(ROOT / "docker/docker") + ":" + str(ROOT / "buildkit/bin") + ":" + os.environ["PATH"]
    extract(MEDIA / "docker.tgz", ROOT / "docker", limit=512 * 1024**2, reuse=production)
    extract(MEDIA / "buildkit.tgz", ROOT / "buildkit", limit=512 * 1024**2, reuse=production)
    Path("/run/grogu").mkdir(mode=0o700)
    report_phase("containerd")
    launch(["containerd", "--root", str(ROOT / "containerd"), "--state", "/run/grogu/containerd",
            "--address", "/run/grogu/containerd.sock"], ctr("version"))
    report_phase("network")
    networked = native_network_requested()
    if networked:
        require({p.name for p in Path("/sys/class/net").iterdir()} == {"lo", "eth0"},
                "Native networking requires the admitted NAT device.")
        execute(["/lib/systemd/systemd-networkd-wait-online", "--interface=eth0:routable",
                 "--ipv4", "--timeout=30"], seconds=35)
    report_phase("dockerd")
    launch(["dockerd", "--host=unix:///run/grogu/docker.sock",
            "--data-root=" + str(ROOT / "docker-state"), "--exec-root=/run/grogu/docker",
            "--pidfile=/run/grogu/docker.pid", "--containerd=/run/grogu/containerd.sock",
            "--containerd-namespace=grogu", "--containerd-plugins-namespace=grogu-plugins",
            "--feature=containerd-snapshotter=true", "--exec-opt=native.cgroupdriver=cgroupfs",
            "--bridge=none", "--ip6tables=false",
            *(["--iptables=true", "--ip-forward=true", "--ip-masq=true"] if networked
              else ["--iptables=false", "--ip-forward=false", "--ip-masq=false"]),
            "--log-driver=none"], docker("info"))
    if not production:
        launch(["buildkitd", "--addr", "unix:///run/grogu/buildkit.sock",
                "--root", str(ROOT / "buildkit-state"), "--oci-worker=false",
                "--containerd-worker=true", "--containerd-worker-addr=/run/grogu/containerd.sock",
                "--containerd-worker-namespace=grogu", "--containerd-worker-gc",
                "--containerd-worker-gc-keepstorage=2048"], [
                    "buildctl", "--addr", "unix:///run/grogu/buildkit.sock", "debug", "workers"])
    EVIDENCE["versions"] = {
        command: execute([command, "--version"])[1].decode().strip()
        for command in ("docker", "containerd", "runc", "buildkitd", "buildctl")
    }
    report_phase("layout")
    device = install_aggregate()
    EVIDENCE["aggregate"] = {name: (CGROUP / name).read_text().strip()
                             for name in ("cpu.max", "memory.max", "memory.swap.max", "io.max")}
    EVIDENCE["device"] = device
    return live_image


def install_browser_profile():
    browser_profile = json.loads((ROOT / "seccomp.json").read_bytes())
    # Chromium 159 uses user/pid/net clone flags, unshare(CLONE_NEWUSER),
    # and chroot inside its new user namespace to discard filesystem access.
    # Keep mount/cgroup/uts/ipc namespaces and clone3 blocked by the maintained profile.
    browser_profile["syscalls"].extend([
        {"names": ["clone"], "action": "SCMP_ACT_ALLOW",
         "args": [{"index": 0, "value": 0x0E020000, "valueTwo": 0,
                   "op": "SCMP_CMP_MASKED_EQ"}]},
        {"names": ["unshare"], "action": "SCMP_ACT_ALLOW",
         "args": [{"index": 0, "value": 0x10000000, "op": "SCMP_CMP_EQ"}]},
        {"names": ["chroot"], "action": "SCMP_ACT_ALLOW"},
    ])
    browser_seccomp = ROOT / "browser-seccomp.json"
    payload = json.dumps(browser_profile, sort_keys=True).encode()
    require(hashlib.sha256(payload).hexdigest()
            == "aad7d66c4d3bf181f4d659943e052a60cc3f103b2c9d211335bc1b8439ceb364",
            "Generated browser policy differs from its fixed source contract.")
    if browser_seccomp.exists() or browser_seccomp.is_symlink():
        require_root_path(browser_seccomp, mode=0o600)
        def identity(info):
            return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
                    info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        fd = os.open(browser_seccomp, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as profile:
            before = os.fstat(profile.fileno())
            require(before.st_size == len(payload) and profile.read(len(payload) + 1) == payload
                    and identity(os.fstat(profile.fileno())) == identity(before)
                    and identity(browser_seccomp.lstat()) == identity(before),
                    "Installed browser policy bytes or identity changed.")
    else:
        fd = os.open(browser_seccomp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600)
        with os.fdopen(fd, "wb") as profile:
            os.fchmod(profile.fileno(), 0o600)
            profile.write(payload)
            profile.flush()
            os.fsync(profile.fileno())
    EVIDENCE["browserSeccompSHA256"] = sha(browser_seccomp)


def inspect_oci_content(document, size, verified_blobs, expected):
    def blob(descriptor):
        digest = descriptor["digest"]
        require(isinstance(digest, str) and len(digest) == 71 and digest.startswith("sha256:")
                and all(c in "0123456789abcdef" for c in digest[7:]),
                "OCI descriptor has an unsafe digest.")
        path = Path("blobs/sha256") / digest[7:]
        require(type(descriptor["size"]) is int and descriptor["size"] >= 0
                and path in verified_blobs and size(path) == descriptor["size"],
                "OCI descriptor byte count differs.")
        return path

    require(document(Path("oci-layout"), 256) == {"imageLayoutVersion": "1.0.0"},
            "Unknown OCI layout version.")
    index = document(Path("index.json"), TEXT_LIMIT)
    descriptors = index["manifests"]
    if expected:
        require(len(descriptors) == 1 and descriptors[0]["digest"] == expected, "The base digest changed.")
    descriptor = next(d for d in descriptors if d.get("platform", {}).get("os", "linux") == "linux"
                      and d.get("platform", {}).get("architecture", "arm64") == "arm64")
    digest = descriptor["digest"]
    manifest = document(blob(descriptor), CHUNK_LIMIT)
    config = document(blob(manifest["config"]), CHUNK_LIMIT)
    require(config["architecture"] == "arm64" and config["os"] == "linux", "OCI architecture differs from the guest.")
    for item in manifest["layers"]:
        blob(item)
    return digest, config


def inspect_oci(layout, expected=None):
    def document(path, limit):
        require((layout / path).stat().st_size <= limit, "OCI metadata exceeds its byte budget.")
        return json.loads((layout / path).read_bytes())

    blobs = set()
    for path in (layout / "blobs/sha256").iterdir():
        require(path.is_file() and not path.is_symlink() and sha(path) == path.name,
                "OCI content digest mismatch.")
        blobs.add(path.relative_to(layout))
    return inspect_oci_content(document, lambda path: (layout / path).stat().st_size, blobs, expected)


def inspect_service_oci(archive_path, expected):
    # Production control media is read-only and pinned; do not retain another OCI on the VM disk.
    with tarfile.open(archive_path, "r:") as archive:
        entries = archive_entries(archive, ARTIFACT_LIMIT)

        def document(path, limit):
            entry = entries[path]
            require(entry.isfile() and entry.size <= limit, "OCI metadata exceeds its byte budget.")
            with archive.extractfile(entry) as stream:
                return json.loads(stream.read())

        blobs = set()
        for path, entry in entries.items():
            if path.parent != Path("blobs/sha256"):
                continue
            require(entry.isfile(), "OCI content digest mismatch.")
            with archive.extractfile(entry) as stream:
                require(stream_sha(stream) == path.name,
                        "OCI content digest mismatch.")
            blobs.add(path)
        return inspect_oci_content(document, lambda path: entries[path].size, blobs, expected)


def import_oci(archive, name):
    execute(ctr("images", "import", "--local", "--digests", "--no-unpack",
                "--base-name", name, str(archive)), seconds=120)


def prepare_runtime_base(context, recipe_files):
    require(recipe_files == {
        ".dockerignore", "Dockerfile", "README.md", "apt-releases.sha256", "artifacts.sha256", "attachment-image-limits.mjs", "automations",
        "browser-mcp-watchdog.mjs", "browser-mcp-watchdog.test.mjs", "browser-page-setup.mjs", "browser-page-setup.test.mjs",
        "browser-process.mjs", "browser-process.test.mjs", "browser-script-telemetry.mjs", "browser-tool-catalog.json",
        "browser-window-manager.py", "copilot-control-proof.mjs",
        "copilot-assistant-text.mjs", "copilot-base-tools.mjs", "copilot-journal.test.mjs",
        "copilot-native-auth.test.mjs", "copilot-native-seats.mjs", "copilot-native-session.mjs", "copilot-native-sparky.mjs",
        "copilot-sdk-timing.mjs", "copilot-tool-details.mjs", "copilot-turn.mjs", "copilot-turn-proof.mjs",
        "generate-browser-tool-catalog.mjs", "package-lock.json", "package.json", "prepare-artifacts.py", "requirements.in",
        "requirements.txt", "shopping", "smoke.mjs", "smoke.py", "system-admin", "travel", "ubuntu.sources"
    }, "The reviewed recipe has unknown or missing files.")
    require({
        p.relative_to(context / "travel").as_posix()
        for p in (context / "travel").rglob("*") if p.is_file()
    } == {
        "connectors.json", ".plugin/plugin.json",
        "skills/award-flights/SKILL.md",
        "skills/cash-flights/SKILL.md",
        "skills/travel-dashboard/SKILL.md", "skills/travel-dashboard/page/base.html",
    }, "The reviewed Travel plugin has unknown or missing files.")
    for plugin, label in (("automations", "Automations"), ("shopping", "Shopping"), ("system-admin", "System Admin")):
        root = context / plugin
        skill = f"skills/{plugin}"
        files = {".plugin/plugin.json", f"{skill}/SKILL.md"}
        require({
            p.relative_to(root).as_posix() for p in root.rglob("*")
        } == files | {".plugin", "skills", skill}
            and all((root / path).is_file() for path in files),
            f"The reviewed {label} plugin has unknown or missing files.")
    inputs = context / "artifacts"
    extract(MEDIA / "inputs.tar", inputs)
    require({p.name for p in inputs.iterdir()} == {"apt-repo", "base-oci", "binaries", "npm-cache", "wheels"},
            "The image handoff has unknown artifact roots.")
    base = context / "artifacts/base-oci"
    inspect_oci(base, BASE_DIGEST)
    base_archive = ROOT / "base.oci.tar"
    with tarfile.open(base_archive, "w") as archive:
        archive.add(base, arcname=".")
    import_oci(base_archive, "docker.io/library/ubuntu")
    require(BASE_REF.encode() in execute(ctr("images", "list", "--quiet"))[1].splitlines(),
            "The exact base digest was not registered in the build worker namespace.")
    # BuildKit v0.35.1 getImageByRef looks up :latest even for a canonical digest,
    # then checks that descriptor's digest. This private alias is never a release pin.
    execute(ctr("images", "tag", BASE_REF, "docker.io/library/ubuntu:latest"))
    base_archive.unlink()
    EVIDENCE["base"] = BASE_REF


def build():
    context = ROOT / "context"
    extract(MEDIA / "recipe.tar", context, limit=2 * 1024**2)
    recipe_files = {p.name for p in context.iterdir()}
    EVIDENCE["recipeArchiveSHA256"] = sha(MEDIA / "recipe.tar")
    inputs_sha = sha(MEDIA / "inputs.tar")
    EVIDENCE["inputArchiveSHA256"] = inputs_sha
    prepare_runtime_base(context, recipe_files)
    target = "apt-plan" if OPERATION == "apt-plan" else "runtime"
    output = ROOT / ("plan" if target == "apt-plan" else "runtime.oci.tar")
    exporter = f"type=local,dest={output}" if target == "apt-plan" else f"type=oci,dest={output}"
    command = ["buildctl", "--addr", "unix:///run/grogu/buildkit.sock", "build",
               "--frontend", "dockerfile.v0", "--local", f"context={context}",
               "--local", f"dockerfile={context}", "--opt", "platform=linux/arm64",
               "--opt", "force-network-mode=none", "--opt", "image-resolve-mode=local",
               "--opt", f"target={target}", "--output", exporter]
    _, log = execute(command, seconds=900)
    EVIDENCE["buildLog"] = log[-16000:].decode(errors="replace")
    # BuildKit has finished reading the context. Reclaim it before image unpack.
    shutil.rmtree(context)
    if target == "apt-plan":
        plan = output / "apt-plan.txt"
        require(0 < plan.stat().st_size <= TEXT_LIMIT, "APT plan exceeds its bounded text contract.")
        EVIDENCE["aptPlan"] = plan.read_text()
        return None
    require(output.stat().st_size <= ARTIFACT_LIMIT, "Runtime export exceeds 2 GiB.")
    layout = ROOT / "runtime-layout"
    extract(output, layout)
    image_digest, _ = inspect_oci(layout)
    shutil.rmtree(layout)
    EVIDENCE["imageDigest"] = image_digest
    EVIDENCE["artifactSHA256"] = sha(output)
    return output


def import_runtime(archive, image_digest, inventory=True):
    import_oci(archive, RUNTIME_IMAGE_NAME)
    image_ref = RUNTIME_IMAGE_NAME + "@" + image_digest
    execute(docker("image", "inspect", image_ref))
    EVIDENCE["imageRef"] = image_ref
    if inventory:
        EVIDENCE["systemPackages"] = job(image_ref, ["cat", "/opt/system-packages.tsv"])
        require(EVIDENCE["systemPackages"]["exit"] == 0, "Installed image package inventory failed.")
    return image_ref


def prune_service_images(retained):
    pattern = re.escape(RUNTIME_IMAGE_NAME.encode()) + rb"@sha256:[0-9a-f]{64}"
    retained_bytes = {ref.encode("ascii") for ref in retained}
    obsolete = [
        ref.decode("ascii")
        for ref in execute(ctr("images", "list", "--quiet"))[1].splitlines()
        if re.fullmatch(pattern, ref) and ref not in retained_bytes
    ]
    if not obsolete:
        return True
    used = set()
    # The admitted engine can only create containers on the active image.
    # Check stored containers too, since an interrupted boot can leave one behind.
    for identity in execute(ctr("containers", "list", "--quiet"))[1].splitlines():
        code, data = execute(ctr("containers", "info", identity.decode("ascii")), check=False)
        if code != 0:
            if identity not in execute(ctr("containers", "list", "--quiet"))[1].splitlines():
                continue
            return False
        record = json.loads(data)
        image = record.get("Image") if isinstance(record, dict) else None
        require(isinstance(image, str) and image, "Stored container image ownership is unknown.")
        used.add(image)
    removable = [
        ref for ref in obsolete
        if ref not in used
        and not execute(docker("ps", "--all", "--quiet", "--filter", f"ancestor={ref}"))[1].strip()
    ]
    if removable:
        execute(ctr("images", "rm", "--sync", *removable), seconds=30)
    return len(removable) == len(obsolete)


def job(image, command, browser=False):
    global ACTIVE_BROWSER, JOB_SEQUENCE
    # Only fixed synthetic proof calls reach this function. Later member admission is separate.
    with JOB_LOCK:
        require(len(ACTIVE) < 2 and not (browser and ACTIVE_BROWSER), "Synthetic worker admission is full.")
        JOB_SEQUENCE += 1
        name = f"grogu-proof-{JOB_SEQUENCE}"
        ACTIVE.add(name)
        ACTIVE_BROWSER |= browser
    # This fixed, trusted predeployment measurement never changes the member/default policy.
    capacity_trial = browser and OPERATION == "capacity"
    browser_policy = browser and not capacity_trial
    limits, shm_mib = job_policy(name, capacity_trial, browser=browser_policy)
    task_limit = int(limits["pids.max"])
    group = create_leaf(name, capacity_trial, browser=browser_policy)
    args = container_args(name, name, image, ROOT / "browser-seccomp.json" if browser
                          else ROOT / "seccomp.json", capacity_trial=capacity_trial,
                          browser=browser_policy)
    args += [image, "bash", "-c", 'mkdir -m 700 /work/home && exec "$@"',
             "grogu-synthetic", *command]
    created = False
    sample_stop = threading.Event()
    sample_peak = [0]
    sample_errors = []
    sampler = None

    def sample_tasks():
        try:
            while not sample_stop.wait(0.05):
                sample_peak[0] = max(sample_peak[0], int((group / "pids.current").read_text()))
        except (OSError, ValueError) as error:
            sample_errors.append(str(error))

    started = time.monotonic()
    try:
        execute(args)
        created = True
        if capacity_trial:
            sampler = threading.Thread(target=sample_tasks)
            sampler.start()
        reason = None
        try:
            _, output = execute(docker("start", "--attach", name), seconds=EXECUTION_SECONDS,
                                limit=TEXT_LIMIT, check=False)
        except ValueError as error:
            reason = str(error)
            output = b""
            state = json.loads(execute(docker("inspect", "--format={{json .State}}", name))[1])
            if state["Running"]:
                execute(docker("kill", name), seconds=5)
        state = json.loads(execute(docker("inspect", "--format={{json .State}}", name))[1])
        sample_stop.set()
        if sampler:
            sampler.join(timeout=2)
            require(not sampler.is_alive() and not sample_errors,
                    f"Operator task sampling failed: {sample_errors}")
            require(sample_peak[0] > 0, "The operator trial collected no live task sample.")
        try:
            memory_peak = (group / "memory.peak").read_text().strip()
        except OSError:
            memory_peak = "unavailable"
        return {"exit": state["ExitCode"], "oom": state["OOMKilled"], "reason": reason,
                "output": output.decode(errors="replace"),
                "operatorCapacityTrial": capacity_trial, "taskLimit": task_limit,
                "privateShmBytes": shm_mib * 1024**2,
                "sampledTaskPeak": sample_peak[0] if capacity_trial else None,
                "taskSampleIntervalMilliseconds": 50 if capacity_trial else None,
                "seconds": round(time.monotonic() - started, 3),
                "cgroup": {"memory.peak": memory_peak, **{
                    key: (group / key).read_text().strip() for key in
                    ("cpu.max", "cpu.stat", "memory.max", "memory.high", "memory.swap.max",
                     "memory.events", "pids.max", "pids.events", "io.stat")}}}
    finally:
        sample_stop.set()
        if sampler:
            sampler.join(timeout=2)
            require(not sampler.is_alive(), "Operator task sampler retained custody.")
        if created:
            execute(docker("rm", "--force", name), seconds=5)
        require(not (group / "cgroup.procs").read_text().strip() and not any(p.is_dir() for p in group.iterdir()),
                "Job descendants retained cgroup custody.")
        group.rmdir()
        with JOB_LOCK:
            ACTIVE.remove(name)
            if browser:
                ACTIVE_BROWSER = False


def prove_io():
    probe = ROOT / "io-probe"
    io_group = CGROUP / "io-proof"
    io_group.mkdir()
    try:
        io_results = {}
        for operation, arguments in (
            ("write", f"if=/dev/zero of={probe} bs=1M count=32 oflag=direct"),
            ("read", f"if={probe} of=/dev/null bs=1M count=32 iflag=direct")
        ):
            started = time.monotonic()
            execute(["bash", "-c", f"echo $$ > {io_group}/cgroup.procs; exec dd {arguments}"], seconds=30)
            elapsed = time.monotonic() - started
            io_results[operation] = {"bytes": 32 * 1024**2, "seconds": round(elapsed, 3),
                                     "MiBPerSecond": round(32 / elapsed, 3)}
            require(elapsed >= 3, f"Actual backing-device {operation} exceeded the I/O limit.")
        EVIDENCE["trustedDirectIO"] = io_results
        EVIDENCE["aggregateIOStat"] = (CGROUP / "io.stat").read_text()
    finally:
        probe.unlink(missing_ok=True)
        io_group.rmdir()


def prove_jobs(image, sandbox_only=False):
    results = {}
    EVIDENCE["jobs"] = results
    if not sandbox_only:
        prove_io()
    boundary_command = ["python3", "-c",
        "import json,os,pathlib,socket\n"
        "vsock={'created':False}\n"
        "try:\n"
        " with socket.socket(socket.AF_VSOCK,socket.SOCK_STREAM) as s:\n"
        "  vsock['created']=True; s.settimeout(1); s.connect((2,4050)); vsock['connected']=True\n"
        "except OSError as e: vsock['errno']=e.errno\n"
        "engines={}\n"
        "for path in ('/run/grogu/docker.sock','/run/grogu/containerd.sock',"
        "'/run/grogu/buildkit.sock','/var/run/docker.sock'):\n"
        " try:\n"
        "  with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:\n"
        "   s.settimeout(1); s.connect(path); engines[path]=0\n"
        " except OSError as e: engines[path]=e.errno\n"
        "try: os.chroot('/work'); chroot_errno=0\n"
        "except OSError as e: chroot_errno=e.errno\n"
        "p=pathlib.Path('/proc/self/status')\n"
        "print(json.dumps({'uid':os.getuid(),'status':p.read_text(),"
        "'vsock':vsock,'engineSockets':engines,'chrootErrno':chroot_errno,"
        "'cgroup':pathlib.Path('/proc/self/cgroup').read_text(),"
        "'memoryLimits':{n:pathlib.Path('/sys/fs/cgroup',n).read_text().strip()"
        " for n in ('memory.max','memory.high')},"
        "'namespaces':{n:os.readlink('/proc/self/ns/'+n) for n in ('pid','net','ipc','mnt')},"
        "'rootOptions':next(l.split()[5] for l in pathlib.Path('/proc/self/mountinfo').read_text().splitlines() if l.split()[4]=='/'),"
        "'net':os.listdir('/sys/class/net')}))"]

    def check_boundary(result):
        require(result["exit"] == 0, "Non-root container boundary failed.")
        boundary = json.loads(result["output"])
        require(boundary["uid"] == 10001 and boundary["net"] == ["lo"]
                and "CapEff:\t0000000000000000" in boundary["status"]
                and "NoNewPrivs:\t1" in boundary["status"] and "Seccomp:\t2" in boundary["status"]
                and "ro" in boundary["rootOptions"].split(",")
                and all(value != os.readlink("/proc/self/ns/" + key) for key, value in boundary["namespaces"].items()),
                "Job uid/network/capabilities/no-new-privileges/seccomp contract failed.")
        require(boundary["vsock"] == {"created": False, "errno": 1} and boundary["chrootErrno"] == 1
                and all(error in (2, 13) for error in boundary["engineSockets"].values()),
                "A job could create host AF_VSOCK transport or reach a trusted engine socket.")
        require(all(boundary["memoryLimits"][key] == result["cgroup"][key] == "max"
                    for key in ("memory.max", "memory.high")),
                "The workspace or container unexpectedly imposed a memory limit.")

    results["boundary"] = job(image, boundary_command)
    check_boundary(results["boundary"])

    def prove_browser():
        results["browser-boundary"] = job(image, boundary_command, browser=True)
        check_boundary(results["browser-boundary"])
        if OPERATION == "capacity":
            probe = Path("/usr/local/lib/member-worker-capacity.mjs").read_text()
            require(len(probe.encode()) <= TEXT_LIMIT, "Operator MCP probe exceeds its code budget.")
            results["content"] = job(image, ["node", "--input-type=module", "-e", probe], browser=True)
        else:
            results["content"] = job(image, ["node", "/opt/member-runtime/smoke.mjs"], browser=True)
        if results["content"]["exit"] != 0 or results["content"]["reason"] is not None:
            EVIDENCE["sandboxKernelTail"] = execute(["dmesg"])[1][-4096:].decode(errors="replace")
        require(results["content"]["exit"] == 0 and results["content"]["reason"] is None,
                "The fixed operator MCP capacity trial failed." if OPERATION == "capacity"
                else "Pinned content/Chromium sandbox proof failed under the approved envelope.")

    if sandbox_only:
        prove_browser()
        return
    results["fork"] = job(image, ["python3", "-c",
        "import os,pathlib,signal; children=[]\ntry:\n"
        " while True:\n  pid=os.fork()\n"
        "  if pid==0: signal.pause()\n  children.append(pid)\n"
        "except OSError as e:\n"
        " print('pids-refused',e.errno,flush=True)\n"
        " print('pids-current',pathlib.Path('/sys/fs/cgroup/pids.current').read_text().strip())\n"
        " print('pids-events',pathlib.Path('/sys/fs/cgroup/pids.events').read_text().strip())\n"
        "finally:\n for pid in children: os.kill(pid,signal.SIGKILL)\n"
        " for pid in children: os.waitpid(pid,0)"])
    fork_output = results["fork"]["output"]
    require("pids-refused 11" in fork_output and "pids-current 64" in fork_output
            and int(next(line.split()[-1] for line in fork_output.splitlines()
                         if line.startswith("pids-events max "))) > 0,
            "The actual container PID cgroup did not refuse forks.")
    results["scratch"] = job(image, ["python3", "-c",
        "import os,pathlib\n"
        "memory=pathlib.Path('/sys/fs/cgroup/memory.stat')\n"
        "before=int(dict(line.split() for line in memory.read_text().splitlines())['shmem'])\n"
        "with open('/dev/shm/private','wb',buffering=0) as f:\n"
        " for _ in range(32): f.write(b'x'*1048576)\n"
        "print('shm-charged',int(dict(line.split() for line in memory.read_text().splitlines())['shmem'])-before)\n"
        "try:\n"
        " with open('/work/full','wb',buffering=0) as f:\n"
        "  for _ in range(300): f.write(b'x'*1048576)\n"
        "except OSError as e: print('scratch-refused',e.errno)\n"
        "try: open('/opt/forbidden','w')\n"
        "except OSError as e: print('image-write-refused',e.errno)"])
    require("scratch-refused 28" in results["scratch"]["output"]
            and ("image-write-refused 30" in results["scratch"]["output"]
                 or "image-write-refused 13" in results["scratch"]["output"]), "Scratch/image write limits failed.")
    charged = next(line.split()[1] for line in results["scratch"]["output"].splitlines()
                   if line.startswith("shm-charged "))
    require(int(charged) >= 32 * 1024**2, "Private shared memory was not charged to the job cgroup.")
    results["output"] = job(image, ["python3", "-c", "print('x'*100000)"])
    require(results["output"]["reason"] and "output bound" in results["output"]["reason"],
            "Returned text bound did not terminate output.")
    results["timeout-tree"] = job(image, ["python3", "-c",
        "import os,time\nos.fork()\ntime.sleep(120)"])
    require(results["timeout-tree"]["reason"] and "deadline bound" in results["timeout-tree"]["reason"],
            "Process tree execution deadline did not fire.")
    cpu_start = (CGROUP / "cpu.stat").read_text()
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(job, image, ["python3", "-c",
            "import time\nend=time.process_time()+2\nwhile time.process_time()<end: pass"])
                   for _ in range(2)]
        results["parallelCPU"] = [future.result() for future in futures]
    EVIDENCE["cpuCampaign"] = {"before": cpu_start, "after": (CGROUP / "cpu.stat").read_text(),
                               "seconds": round(time.monotonic() - started, 3)}
    require(all(result["exit"] == 0 for result in results["parallelCPU"]), "Aggregate CPU campaign failed.")
    before = dict(line.split() for line in cpu_start.splitlines())
    after = dict(line.split() for line in (CGROUP / "cpu.stat").read_text().splitlines())
    require(int(after["nr_throttled"]) > int(before["nr_throttled"]),
            "Aggregate CPU throttling was not observed with two jobs.")
    prove_browser()


def prove_copilot_control(engine, evidence, connection):
    from member_worker_relay import Relay, Service
    from member_worker_relay_proof import Client
    from member_worker_relay_protocol import receive_exact

    relay = Relay(engine, copilot_proof=True)
    client = Client(Service(relay), evidence)
    marker = b"grogu-copilot-proof-event-v1\n"
    evidence.update({"transport": "real framed socketpair, synthetic host CID", "completed": False})
    try:
        for cancel in (False, True):
            client.stage("orchestration-cancel" if cancel else "orchestration-complete")
            workspace, job, member = (str(uuid.uuid4()) for _ in range(3))
            fields = {"workspaceId": workspace, "jobId": job}
            exchange = {**fields, "afterSequence": 0}
            require(client.call("workspace.open", workspaceId=workspace, memberKey=member).get("opened"),
                    "Disposable control workspace did not open.")
            require(client.call("orchestration.start", **fields).get("accepted"),
                    "Fixed Copilot job was not admitted.")
            wrong = {**exchange, "jobId": str(uuid.uuid4())}
            require(client.call("orchestration.exchange", **wrong).get("error") == "not-found",
                    "A different job ID was admitted to exchange.")
            if cancel:
                require(client.call("workspace.cancel", **fields).get("cancelRequested"),
                        "Disposable cancellation was not accepted.")
                status = client.wait(workspace, job)
                require(status["state"] == "cancelled" and status["workspaceClosed"]
                        and status["exitCode"] is None, "Cancellation did not settle without launch.")
            else:
                require(client.call("orchestration.exchange", **exchange).get("complete") is False,
                        "First exchange did not activate its accepted job.")
                text = ""
                deadline = min(END, time.monotonic() + 40)
                while time.monotonic() < deadline:
                    result = client.call("orchestration.exchange", **exchange)
                    if result.get("complete") is True:
                        break
                    if result.get("complete") is False:
                        time.sleep(0.05)
                        continue
                    event = result.get("event")
                    require(isinstance(event, dict), "The SDK event exchange failed.")
                    require(event["sequence"] == exchange["afterSequence"] + 1,
                            "SDK events were out of order.")
                    request = {key: result[key] for key in
                               ("version", "op", "requestId", "workspaceId", "jobId")}
                    frame(connection, marker)
                    frame(connection, json.dumps({**request, **exchange}).encode())
                    frame(connection, json.dumps(result).encode())
                    receipt_deadline = min(deadline, time.monotonic() + 5)
                    size = struct.unpack("!I", receive_exact(connection, 4, receipt_deadline))[0]
                    require(size == len(marker)
                            and receive_exact(connection, size, receipt_deadline) == marker,
                            "Swift did not acknowledge the forwarded event.")
                    exchange["afterSequence"] = event["sequence"]
                    text += event["text"]
                else:
                    raise ValueError("The fixed SDK stream did not settle.")
                require(text == "Worker complete.", "The complete SDK text was not transferred.")
                evidence["hostEventsForwarded"] = exchange["afterSequence"]
                require(client.call("workspace.output", **fields, offset=0, limit=1).get("error")
                        == "not-ready", "The host could mistake stdout for an orchestration result.")
                client.close(workspace)
            require(client.call("orchestration.exchange", **exchange).get("error") == "not-found",
                    "A retired job was allowed to exchange.")
        evidence.update({"successfulExecution": True, "cancelledBeforeLaunch": True,
                         "lateExchangeRefused": True, "completed": True})
    finally:
        require(relay.shutdown(), "Disposable relay proof did not settle.")


def prove_relay(image, connection):
    source_hashes = {name: sha(Path(__file__).with_name(name)) for name in RELAY_SOURCE_SHA256}
    require(source_hashes == RELAY_SOURCE_SHA256, "The guest relay sources differ from the seed pins.")
    EVIDENCE["relaySourceSHA256"] = source_hashes
    from member_worker_relay import PRODUCTION_PINS
    from member_worker_relay_engine import Engine
    from member_worker_relay_protocol import Refused
    from member_worker_relay_proof import run

    if COPILOT_CONTROL_PROOF:
        require(PRODUCTION_PINS is None or image != PRODUCTION_PINS["image"],
                "The Copilot control proof requires a separate candidate image.")
    else:
        require(PRODUCTION_PINS is None, "The operator proof must not enable production pins.")
    engine = None
    try:
        engine = Engine(image, ROOT / "seccomp.json", sha(MEDIA / "seccomp.json"))
        EVIDENCE["relaySourceRevision"] = RELAY_SOURCE_REVISION
        EVIDENCE["relay"] = {}
        wrapper = MEDIA / "browser.mjs"
        if COPILOT_CONTROL_PROOF:
            prove_copilot_control(engine, EVIDENCE["relay"], connection)
        elif wrapper.exists():
            from member_worker_relay_proof import run_mcp
            run_mcp(engine, wrapper.read_bytes(), EVIDENCE["relay"])
        else:
            run(engine, EVIDENCE["relay"])
        require(EVIDENCE["relay"].get("completed") is True, "The relay proof did not complete.")
    except (AssertionError, RuntimeError, Refused) as error:
        raise ValueError(f"Fixed relay proof refused: {error}") from error
    finally:
        if engine is not None:
            engine.release()


class BootRefused(ValueError):
    def __init__(self, reason, message):
        self.reason = reason
        super().__init__(message)


class GuestBoot:
    """The sole guest clock, initialization, and admitted-engine lifecycle."""

    def __init__(self, pins, death=None):
        self.pins = pins
        self.death = death
        self.guest_id = str(uuid.uuid4())
        self.boot_id = None
        self.sample = None
        self.phase = "hello"
        self.failure = None
        self.lock = threading.RLock()
        self.relay = None
        self.thread = None
        self.native_boot_job_unsettled = False
        self.cleanup_due = False
        self.cleanup_thread = None
        self.cleanup_sequence = 0
        self.cleanup_result = "pending"
        self.retained_images = frozenset()
        self.deadline = time.monotonic() + 120

    def maintenance_tick(self):
        if not self.cleanup_due or self.phase != "ready":
            return
        if self.cleanup_thread is not None and self.cleanup_thread.is_alive():
            return
        self.cleanup_due = False
        self.cleanup_thread = threading.Thread(target=self.maintain)
        self.cleanup_thread.start()

    def maintain(self):
        result = "ok"
        for args in (
                ["systemd-tmpfiles", "--clean", SERVICE_TMPFILES],
                ["apt-get", "clean"]):
            try:
                execute(args, seconds=20)
            except (OSError, ValueError, subprocess.SubprocessError):
                result = "failed"
        try:
            if not prune_service_images(self.retained_images):
                if result == "ok":
                    result = "busy"
        except (OSError, ValueError, subprocess.SubprocessError):
            result = "failed"
        try:
            execute(["fstrim", "/"], seconds=20)
        except (OSError, ValueError, subprocess.SubprocessError):
            result = "failed"
        with self.lock:
            self.cleanup_sequence += 1
            self.cleanup_result = result

    def initializing(self):
        with self.lock:
            return self.phase == "initializing" and time.monotonic() < self.deadline

    def live(self, boot_id, guest_id):
        # Production media can still embed the previously pinned relay.
        with self.lock:
            return self.live_failure(boot_id, guest_id) is None

    def require_live_relay(self, boot_id, guest_id, relay, *, workspace_io_refusal=False):
        with self.lock:
            if self.relay is not relay:
                raise BootRefused("relay-replaced", "Guest relay custody was replaced.")
            reason = self.live_failure(boot_id, guest_id, workspace_io_refusal=workspace_io_refusal)
            if reason is not None:
                raise BootRefused(reason, "Guest relay custody is unavailable.")

    def live_failure(self, boot_id, guest_id, *, workspace_io_refusal=False):
        if self.boot_id != boot_id or self.guest_id != guest_id:
            return "generation-mismatch"
        if self.phase != "ready" or self.relay is None:
            return "relay-unavailable"
        if self.relay.stopping:
            return "relay-stopping"
        if not self.relay.engine.available and not (
                workspace_io_refusal and self.relay.engine.failure == "engine-workspace-io"):
            return self.relay.engine.failure or "engine-unavailable"
        if any(process.poll() is not None for process in DAEMONS):
            return "engine-daemon-exited"

    @staticmethod
    def require_boot(condition, reason, message):
        if not condition:
            raise BootRefused(reason, message)

    @staticmethod
    def boot_refusal_reason(error):
        return error.reason if isinstance(error, BootRefused) else None

    def report_send_transit(self, boot_id, exchange_id, elapsed_ns):
        try:
            write_console_line(f"GROGU_SEND_TRANSIT_GUEST:{boot_id}:{exchange_id}:{elapsed_ns}")
        except OSError:
            print("Guest Send transit observation did not reach the native console.", file=sys.stderr)

    def record_connection_failure(self, diagnostic):
        if self.death is not None:
            self.death.record_failure(diagnostic)

    @staticmethod
    def report_service_shutdown(reason):
        report_shutdown(f"reason:{reason}")

    def record_service_shutdown(self, reason):
        if self.death is not None:
            self.death.record_shutdown(reason)

    def reply(self, request):
        with self.lock:
            self.require_boot(os.geteuid() == 0, "guest-not-root", "Guest boot custody is unavailable.")
            self.require_boot(self.phase != "stopping", "guest-stopping", "Guest boot custody is unavailable.")
            self.require_boot(self.phase == "ready" or time.monotonic() < self.deadline,
                              "cold-start-deadline", "Guest initialization exceeded its cold-start deadline.")
            op = request["op"]
            if op == "hello":
                self.require_boot(self.phase == "hello" and self.boot_id is None,
                                  "hello-consumed", "Guest hello was already consumed.")
                self.boot_id = request["bootId"]
                return {**request, "guestBootId": self.guest_id, "memoryTelemetry": True,
                        **({"hostDiskPressure": True} if self.pins.get("ownerCopilot") is True else {})}
            self.require_boot(request["bootId"] == self.boot_id and request["guestBootId"] == self.guest_id,
                              "generation-mismatch", "Guest boot generation changed.")
            if self.phase == "failed":
                self.require_boot(op == "ready" and request["control"] is False and self.failure is not None,
                                  "bootstrap-failed", "Guest boot custody is unavailable.")
                return {**request, "ready": False, "failure": self.failure,
                        "sampledUnixTimeNs": self.sample, "readbackUnixTimeNs": time.time_ns()}
            if op == "clock":
                initial = self.phase == "hello"
                self.require_boot(initial or self.phase in ("initializing", "ready"),
                                  "clock-consumed", "Guest clock was already consumed.")
                self.require_boot(initial or request["sampledUnixTimeNs"] > self.sample,
                                  "clock-stale", "Guest clock sample is stale.")
                if not initial and self.phase == "ready":
                    reason = self.live_failure(self.boot_id, self.guest_id)
                    if reason is not None:
                        raise BootRefused(reason, "Guest engine custody is unavailable.")
                if request.get("idleOnly"):
                    self.require_boot(self.phase == "ready", "clock-not-admitted",
                                      "Idle clock correction requires an admitted guest.")
                    if not self.relay.lock.acquire(blocking=False):
                        return {**request, "deferred": True}
                    try:
                        # A prepared spare cannot run a turn until claim removes it from warm.
                        if self.relay.opening or any(
                            identity not in self.relay.warm
                            or (workspace.job is not None and not self.relay.warm[identity].sdk_ready)
                            or workspace.closing or workspace.file_busy
                            for identity, workspace in self.relay.workspaces.items()
                        ):
                            return {**request, "deferred": True}
                        return self.set_clock(request, initial=False)
                    finally:
                        self.relay.lock.release()
                return self.set_clock(request, initial=initial)
            self.require_boot(op == "ready" and self.phase in ("initializing", "ready"),
                              "clock-not-acknowledged", "Guest clock acknowledgement is incomplete.")
            if self.phase == "ready":
                reason = self.live_failure(self.boot_id, self.guest_id)
                if reason is not None:
                    raise BootRefused(reason, "Guest engine custody is unavailable.")
            readback = time.time_ns()
            self.require_boot(type(readback) is int and 0 < readback <= 2**63 - 1,
                              "clock-readback", "Guest clock readback is unavailable.")
            result = {**request, "ready": self.phase == "ready",
                      "sampledUnixTimeNs": self.sample, "readbackUnixTimeNs": readback}
            if result["ready"] and not request["control"]:
                if self.pins.get("ownerCopilot") is True and "hostDiskLow" in request:
                    self.relay.set_host_disk_low(request["hostDiskLow"])
                try:
                    # Previously admitted media can still carry the prior relay closure.
                    disk = (self.relay.disk_status() if hasattr(self.relay, "disk_status")
                            else {"freeBytes": shutil.disk_usage("/").free})
                    if disk is not None:
                        result["maintenance"] = {"sequence": self.cleanup_sequence,
                                                 "result": self.cleanup_result, **disk}
                except OSError:
                    print("Guest disk pressure sample unavailable.", file=sys.stderr)
                if request.get("sampleMemory") is True:
                    from member_worker_relay_engine import guest_memory, memory_stalled
                    try:
                        total, available = guest_memory()
                        policy = self.relay.memory_admission
                        result["memory"] = {"totalBytes": total, "availableBytes": available,
                                            "stalled": memory_stalled(),
                                            "admissionPressure": policy is not None
                                            and policy.growth_requested()}
                        try:
                            ready = self.relay.prepare_memory_budget(request.get("memoryBudgetBytes"), total, available)
                        except (OSError, ValueError):
                            print("Guest memory shrink could not be verified.", file=sys.stderr)
                            ready = False
                        if "memoryBudgetBytes" in request:
                            result["memory"]["budgetReady"] = ready
                    except (OSError, ValueError):
                        pass  # The host observes a missing sample without losing boot or disk custody.
                if request.get("sampleMemoryTelemetry") is True:
                    from member_worker_relay_engine import guest_memory_telemetry
                    try:
                        counts = self.relay.workspace_memory_counts()
                        if counts is not None:
                            result["memoryTelemetry"] = {**guest_memory_telemetry(), **counts}
                    except (OSError, ValueError):
                        pass  # Missing diagnostics do not affect readiness.
            return result

    def set_clock(self, request, *, initial):
        if initial:
            self.phase = "clock-consumed"
        sample = request["sampledUnixTimeNs"]
        try:
            time.clock_settime_ns(time.CLOCK_REALTIME, sample)
            self.sample = sample
            readback = time.time_ns()
            self.require_boot(type(readback) is int and 0 < readback <= 2**63 - 1,
                              "clock-readback", "Guest clock readback is unavailable.")
        except (OSError, OverflowError, ValueError):
            if not request.get("idleOnly"):
                self.phase = "failed"
            raise
        if initial:
            self.phase = "clock-ack"
        return {**request, "readbackUnixTimeNs": readback}

    def reply_sent(self, request):
        if request["op"] != "clock":
            return
        with self.lock:
            if self.phase in ("initializing", "ready"):
                return
            self.require_boot(self.phase == "clock-ack" and request["bootId"] == self.boot_id
                              and request["guestBootId"] == self.guest_id
                              and request["sampledUnixTimeNs"] == self.sample,
                              "clock-ack-changed", "Guest clock acknowledgement changed.")
            self.require_boot(time.monotonic() < self.deadline,
                              "cold-start-deadline", "Guest clock acknowledgement expired.")
            self.phase = "initializing"
            self.thread = threading.Thread(target=self.initialize, daemon=True)
            try:
                self.thread.start()
            except RuntimeError as error:
                self.thread = None
                self.phase = "failed"
                raise BootRefused("initializer-start", "Guest initialization could not start.") from error

    def initialize(self):
        global END
        from member_worker_relay import Relay
        from member_worker_relay_engine import Engine
        from member_worker_relay_protocol import Refused
        death = self.death
        relay_type = Relay
        if death is not None:
            class ObservedRelay(Relay):
                def dispatch(self, request):
                    death.stage = "workspace-open" if request["op"] == "workspace.open" else "dispatch"
                    result = super().dispatch(request)
                    death.stage = "reply"
                    return result

            relay_type = ObservedRelay
        engine = None
        phase = "root"

        def report_phase(value):
            nonlocal phase
            phase = value

        try:
            END = self.deadline
            execute(["systemctl", "restart", "systemd-journald.service"], seconds=10)
            execute(["systemd-tmpfiles", "--remove", SERVICE_TMPFILES], seconds=10)
            live_image = bootstrap(report_phase)
            phase = "media"
            require(IMAGE_DIGEST == self.pins["image"].split("@", 1)[1]
                    and EVIDENCE["seccompSHA256"] == self.pins["seccompSha256"],
                    "Guest media differs from production admission.")
            require(COPILOT_CONTROL_PROOF == (self.pins.get("copilotControlProof") is True),
                    "The production seed and control media disagree about the fixed Copilot fixture.")
            require(OWNER_COPILOT == (self.pins.get("ownerCopilot") is True),
                    "The production seed and control media disagree about owner Copilot.")
            require(self.initializing(), "Guest initialization lost its boot authority.")
            member_files = member_files_requested()
            if member_files:
                phase = "member-files"
                mount_member_files()
            phase = "image-import"
            archive = MEDIA / "inputs.tar"
            inspect_service_oci(archive, IMAGE_DIGEST)
            require(self.initializing(), "Guest initialization lost its boot authority.")
            image = self.pins["image"]
            retained_images = frozenset({image, live_image})

            def prepare_image():
                nonlocal phase
                phase = "image-import"
                require(self.initializing(), "Guest initialization lost its boot authority.")
                prune_service_images(retained_images)
                _, refs = execute(ctr("images", "list", "--quiet"))
                if image.encode("ascii") not in refs.splitlines():
                    # The local importer can stage identical blobs before deduplicating them.
                    require_service_space(archive.stat().st_size)
                    require(self.initializing(), "Guest initialization lost its boot authority.")
                    require(import_runtime(archive, IMAGE_DIGEST, inventory=False) == image,
                            "Imported image differs from production admission.")
                require_service_space()
                phase = "engine"

            phase = "engine"
            native_network = install_native_job_network() if native_network_requested() else None
            engine = Engine(image, ROOT / "seccomp.json", self.pins["seccompSha256"],
                            prepare_image=prepare_image,
                            member_files=member_files,
                            disk_reserve=SERVICE_FREE_BYTES if OWNER_COPILOT else None,
                            **({"native_network": native_network} if native_network else {}))
            if OWNER_COPILOT and native_network:
                self.native_boot_job_unsettled = True
                engine.warm_native_runtime(self.initializing, self.deadline)
                self.native_boot_job_unsettled = False
            with self.lock:
                require(self.initializing(), "Guest initialization lost its boot authority.")
                if OWNER_COPILOT:
                    self.relay = relay_type(engine, copilot_proof=True, workspace_open_receipt=report_workspace_open,
                                            sdk_idle=engine.sdk_idle if engine.native_network else None,
                                            memory_admission=engine.memory_admission)
                elif COPILOT_CONTROL_PROOF:
                    self.relay = relay_type(engine, copilot_proof=True, workspace_open_receipt=report_workspace_open)
                else:
                    self.relay = relay_type(engine, workspace_open_receipt=report_workspace_open)
                if death is not None:
                    death.stage = "ready"
                END = float("inf")
                self.retained_images = frozenset({image})
                self.cleanup_due = True
                self.phase = "ready"
                engine = None
        except (OSError, ValueError, RuntimeError, Refused, subprocess.SubprocessError,
                tarfile.TarError, KeyError, StopIteration) as error:
            no_space = (isinstance(error, OSError) and error.errno == errno.ENOSPC
                        or isinstance(error, ValueError) and "no space left on device" in str(error).lower())
            with self.lock:
                if self.phase != "stopping":
                    self.failure = {"phase": phase, "reason": "no-space" if no_space else "refused"}
                    self.phase = "failed"
            print(f"Private guest initialization refused: {error}", file=sys.stderr)
        finally:
            if engine is not None:
                engine.release()

    def shutdown(self):
        global END
        report_shutdown("admission")
        with self.lock:
            self.phase = "stopping"
            END = time.monotonic()
            STOP_EXECUTION.set()
        report_shutdown("commands")
        with COMMAND_LOCK:
            for process in COMMANDS:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                except OSError as error:
                    print(f"Private initialization command remains unsettled: {error}", file=sys.stderr)
                    return False
        if self.thread is not None:
            report_shutdown("initializer")
            self.thread.join(timeout=15)
            if self.thread.is_alive():
                print("Private guest initializer remains unsettled.", file=sys.stderr)
                return False
        if self.cleanup_thread is not None:
            report_shutdown("maintenance")
            self.cleanup_thread.join(timeout=10)
            if self.cleanup_thread.is_alive():
                print("Private guest maintenance remains unsettled.", file=sys.stderr)
                return False
        relay = self.relay
        if relay is not None:
            from member_worker_relay_protocol import Refused
            report_shutdown("relay")
            try:
                settled = relay.shutdown()
            except (OSError, ValueError, RuntimeError, Refused, subprocess.SubprocessError) as error:
                print(f"Private guest relay remains unsettled: {error}", file=sys.stderr)
                return False
            if settled is not True:
                return False
            report_shutdown("engine")
            try:
                relay.engine.release()
            except OSError as error:
                print(f"Private guest engine custody remains unsettled: {error}", file=sys.stderr)
                return False
            self.relay = None
        report_shutdown("daemons")
        try:
            stop_daemons()
        except (OSError, subprocess.SubprocessError) as error:
            print(f"Private guest engine remains unsettled: {error}", file=sys.stderr)
            return False
        if self.native_boot_job_unsettled:
            print("Private native boot job remained unsettled.", file=sys.stderr)
            return False
        report_shutdown("settled")
        return True


def stop_daemons():
    for process in reversed(DAEMONS):
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=2)
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    DAEMONS.clear()


def service():
    global BOOT
    require(len(sys.argv) == 1, "The production guest accepts no arguments.")
    try:
        death = DeathReceipt(DEATH_DIR)
        death.report_previous()
        death.write("running", 0, "boot", "-")
    except (OSError, ValueError):
        print("Guest death receipt is unavailable.", file=sys.stderr)
        death = None
    source_hashes = {}
    for name in RELAY_SOURCE_SHA256:
        path = Path(__file__).with_name(name)
        require_root_path(path, mode=0o600)
        source_hashes[name] = sha(path)
    require(source_hashes == RELAY_SOURCE_SHA256, "Production guest sources changed.")
    from member_worker_relay import PRODUCTION_PINS, Service
    require(isinstance(PRODUCTION_PINS, dict),
            "Production guest admission is absent. Member execution remains disabled.")
    pins = globals().get("SERVICE_PROOF_PINS", PRODUCTION_PINS)
    BOOT = GuestBoot(pins, death)
    listener = Service(None, bootstrap=BOOT)
    if death is not None:
        threading.Thread(target=death.record, args=(listener.stop,), daemon=True).start()
    def request_stop(number, _frame):
        listener.request_stop(signal.Signals(number).name)
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, request_stop)
    def request_maintenance(*_):
        BOOT.cleanup_due = True
    signal.signal(signal.SIGUSR1, request_maintenance)
    listener.run()


def main():
    global END
    END = time.monotonic() + 1200
    spec = importlib.util.spec_from_file_location("health", Path(__file__).with_name("member-worker-health.py"))
    health = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(health)
    health.validate_environment()
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.settimeout(120)
        listener.bind((socket.VMADDR_CID_ANY, health.PORT))
        listener.listen(1)
        connection, peer = listener.accept()
        with connection:
            require(peer[0] == socket.VMADDR_CID_HOST, "Control peer is not the host.")
            request = f"grogu-trusted-build-v1:{OPERATION}\n".encode()
            copilot = b"grogu-trusted-build-v1:relay-proof:copilot-control\n"
            count = struct.unpack("!I", health.receive_exact(connection, 4, END))[0]
            require(0 < count <= 256, "Unknown control request length.")
            received = health.receive_exact(connection, count, END)
            require(received == request or (OPERATION == "relay-proof" and received == copilot),
                    "Unknown control request or mode.")
            artifact = None
            try:
                bootstrap()
                require(COPILOT_CONTROL_PROOF == (received == copilot),
                        "The SDK proof media and host mode must match.")
                if OPERATION in ("apt-plan", "runtime"):
                    artifact = build()
                    if artifact:
                        import_runtime(artifact, EVIDENCE["imageDigest"])
                elif OPERATION in ("proof", "sandbox", "capacity", "relay-proof"):
                    layout = ROOT / "proof-layout"
                    extract(MEDIA / "inputs.tar", layout)
                    EVIDENCE["imageDigest"], _ = inspect_oci(layout, IMAGE_DIGEST)
                    EVIDENCE["inputArchiveSHA256"] = sha(MEDIA / "inputs.tar")
                    image_ref = import_runtime(MEDIA / "inputs.tar", IMAGE_DIGEST)
                    if OPERATION == "relay-proof":
                        prove_relay(image_ref, connection)
                    else:
                        prove_jobs(image_ref, sandbox_only=OPERATION != "proof")
                report = {"ok": True, "operation": OPERATION, "evidence": EVIDENCE}
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError,
                    tarfile.TarError, KeyError, StopIteration) as error:
                report = {"ok": False, "operation": OPERATION, "error": str(error), "evidence": EVIDENCE}
            finally:
                stop_daemons()
            send_result(connection, report, artifact if report["ok"] else None)


if __name__ == "__main__":
    if OPERATION == "service":
        service()
    else:
        main()
