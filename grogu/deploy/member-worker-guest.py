"""Fixed operator bootstrap/build/proof. No member input or root-shell RPC."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import selectors
import signal
import socket
import struct
import subprocess
import sys
import tarfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

if __name__ == "__main__":
    library = Path(__file__).resolve().parent
    if os.geteuid() != 0 or library.stat().st_uid != 0 or library.stat().st_mode & 0o022:
        sys.exit("Trusted guest source custody is unavailable.")
    sys.path.insert(0, str(library))

from member_worker_resources import (
    CGROUP, GUEST_ROOT as ROOT, TEXT_BYTES as TEXT_LIMIT, EXECUTION_SECONDS,
    install_aggregate, create_leaf, container_args, job_policy, docker,
)

BASE_DIGEST = "sha256:cd04f18ea6639206fcecf4c148bde909cd08098e1d0569117c2af59242059558"
BASE_REF = "docker.io/library/ubuntu@" + BASE_DIGEST
MEDIA = Path("/mnt/grogu-inputs")
ARTIFACT_LIMIT = 2 * 1024**3
CHUNK_LIMIT = 1024**2
END = 0
DAEMONS = []
EVIDENCE = {}
IMAGE_DIGEST = None
ACTIVE = set()
ACTIVE_BROWSER = False
JOB_SEQUENCE = 0
JOB_LOCK = threading.Lock()


def sha(path):
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK_LIMIT):
            hasher.update(chunk)
    return hasher.hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def execute(args, seconds=120, limit=256 * 1024, check=True):
    """Drain both streams with one total byte/deadline bound and own descendants."""
    process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               start_new_session=True, env=os.environ)
    output = bytearray()
    reason = None
    deadline = min(END, time.monotonic() + seconds)
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while selector.get_map():
                remaining = deadline - time.monotonic()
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


def extract(archive_path, destination, limit=ARTIFACT_LIMIT):
    destination.mkdir(mode=0o755)
    with tarfile.open(archive_path) as archive:
        names = set()
        total = 0
        entries = []
        for entry in archive:
            path = Path(entry.name)
            require(not path.is_absolute() and ".." not in path.parts
                    and (entry.isfile() or entry.isdir()) and entry.name not in names
                    and 0 <= entry.size <= limit
                    and len(entry.name.encode()) <= 1024
                    and len(entries) < 20000, "Unsafe or excessive archive entry.")
            names.add(entry.name)
            total += entry.size
            require(total <= limit, "Expanded archive exceeds its budget.")
            entries.append(entry)
        for entry in entries:
            path = destination / entry.name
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
    global IMAGE_DIGEST
    MEDIA.mkdir(mode=0o700)
    execute(["mount", "-t", "iso9660", "-o", "ro,nosuid,nodev,noexec", "/dev/vdc", str(MEDIA)])
    manifest = MEDIA / "manifest.json"
    require(manifest.stat().st_size <= TEXT_LIMIT and sha(manifest) == MANIFEST_SHA,
            "Read-only manifest differs from the trusted seed pin.")
    data = json.loads(manifest.read_bytes())
    keys = {"kind", "operation", "files"} | ({"imageDigest"} if OPERATION in ("proof", "sandbox", "capacity", "relay-proof") else set())
    require(set(data) == keys
            and data["kind"] == "grogu-trusted-build-v1" and data["operation"] == OPERATION,
            "Unknown control media kind or operation.")
    expected = {"docker.tgz", "buildkit.tgz", "seccomp.json"}
    if OPERATION in ("apt-plan", "runtime"):
        expected |= {"inputs.tar", "recipe.tar"}
    elif OPERATION in ("proof", "sandbox", "capacity", "relay-proof"):
        expected.add("inputs.tar")
        IMAGE_DIGEST = data["imageDigest"]
        require(isinstance(IMAGE_DIGEST, str) and len(IMAGE_DIGEST) == 71
                and IMAGE_DIGEST.startswith("sha256:")
                and all(c in "0123456789abcdef" for c in IMAGE_DIGEST[7:]),
                "Proof media lacks its exact image digest.")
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


def launch(args, ready):
    process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, start_new_session=True)
    DAEMONS.append(process)
    deadline = min(END, time.monotonic() + 30)
    while time.monotonic() < deadline:
        require(process.poll() is None, f"Trusted daemon exited: {args[0]}.")
        code, _ = execute(ready, seconds=2, check=False)
        if code == 0:
            return
        time.sleep(0.2)
    raise ValueError(f"Trusted daemon did not become ready: {args[0]}.")


def ctr(*args):
    return ["ctr", "--address", "/run/grogu/containerd.sock", "--namespace", "grogu", *args]


def bootstrap():
    require(os.geteuid() == 0, "Only the trusted guest bootstrap runs as root.")
    # This no-RTC VM cannot use NTP. The trusted seed carries the operator clock,
    # so APT retains its real signature and release-date validation.
    require(type(OPERATOR_EPOCH) is int and 1767225600 <= OPERATOR_EPOCH <= 4102444800,
            "The trusted seed has an invalid operator clock.")
    execute(["date", "--set", f"@{OPERATOR_EPOCH}"])
    EVIDENCE["operatorEpoch"] = OPERATOR_EPOCH
    require(execute(["findmnt", "-n", "-o", "SOURCE", "/"])[1].strip() == b"/dev/vda",
            "The fixed raw ext4 device is not the root.")
    require(execute(["blockdev", "--getsize64", "/dev/vda"])[1].strip() == b"8589934592",
            "The root device is not fixed at 8 GiB.")
    execute(["resize2fs", "/dev/vda"])
    EVIDENCE["filesystemBytes"] = os.statvfs("/").f_blocks * os.statvfs("/").f_frsize
    require(EVIDENCE["filesystemBytes"] > 7 * 1024**3, "ext4 did not fill the fixed device.")
    require(Path("/sys/fs/cgroup/cgroup.controllers").is_file(), "Unified cgroup v2 is required.")
    verify_media()
    EVIDENCE["mediaManifestSHA256"] = MANIFEST_SHA
    ROOT.mkdir(mode=0o700)
    with (ROOT / "seccomp.json").open("xb") as profile:
        os.fchmod(profile.fileno(), 0o600)
        profile.write((MEDIA / "seccomp.json").read_bytes())
    EVIDENCE["seccompSHA256"] = sha(ROOT / "seccomp.json")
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
    browser_seccomp.write_text(json.dumps(browser_profile, sort_keys=True))
    browser_seccomp.chmod(0o600)
    EVIDENCE["browserSeccompSHA256"] = sha(browser_seccomp)
    os.environ["PATH"] = str(ROOT / "docker/docker") + ":" + str(ROOT / "buildkit/bin") + ":" + os.environ["PATH"]
    extract(MEDIA / "docker.tgz", ROOT / "docker", limit=512 * 1024**2)
    extract(MEDIA / "buildkit.tgz", ROOT / "buildkit", limit=512 * 1024**2)
    Path("/run/grogu").mkdir(mode=0o700)
    launch(["containerd", "--root", str(ROOT / "containerd"), "--state", "/run/grogu/containerd",
            "--address", "/run/grogu/containerd.sock"], ctr("version"))
    launch(["dockerd", "--host=unix:///run/grogu/docker.sock",
            "--data-root=" + str(ROOT / "docker-state"), "--exec-root=/run/grogu/docker",
            "--pidfile=/run/grogu/docker.pid", "--containerd=/run/grogu/containerd.sock",
            "--containerd-namespace=grogu", "--containerd-plugins-namespace=grogu-plugins",
            "--feature=containerd-snapshotter=true", "--exec-opt=native.cgroupdriver=cgroupfs",
            "--bridge=none", "--iptables=false", "--ip6tables=false",
            "--ip-forward=false", "--ip-masq=false", "--log-driver=none"], docker("info"))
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
    device = install_aggregate()
    EVIDENCE["aggregate"] = {name: (CGROUP / name).read_text().strip()
                             for name in ("cpu.max", "memory.max", "memory.swap.max", "io.max")}
    EVIDENCE["device"] = device


def inspect_oci(layout, expected=None):
    def document(path, limit):
        require(path.stat().st_size <= limit, "OCI metadata exceeds its byte budget.")
        return json.loads(path.read_bytes())

    def blob(descriptor):
        digest = descriptor["digest"]
        require(isinstance(digest, str) and len(digest) == 71 and digest.startswith("sha256:")
                and all(c in "0123456789abcdef" for c in digest[7:]),
                "OCI descriptor has an unsafe digest.")
        path = layout / "blobs/sha256" / digest[7:]
        require(type(descriptor["size"]) is int and descriptor["size"] >= 0
                and path.stat().st_size == descriptor["size"], "OCI descriptor byte count differs.")
        return path

    require(document(layout / "oci-layout", 256) == {"imageLayoutVersion": "1.0.0"},
            "Unknown OCI layout version.")
    index = document(layout / "index.json", TEXT_LIMIT)
    descriptors = index["manifests"]
    if expected:
        require(len(descriptors) == 1 and descriptors[0]["digest"] == expected, "The base digest changed.")
    for path in (layout / "blobs/sha256").iterdir():
        require(path.is_file() and not path.is_symlink() and sha(path) == path.name, "OCI content digest mismatch.")
    descriptor = next(d for d in descriptors if d.get("platform", {}).get("os", "linux") == "linux"
                      and d.get("platform", {}).get("architecture", "arm64") == "arm64")
    digest = descriptor["digest"]
    manifest = document(blob(descriptor), CHUNK_LIMIT)
    config = document(blob(manifest["config"]), CHUNK_LIMIT)
    require(config["architecture"] == "arm64" and config["os"] == "linux", "OCI architecture differs from the guest.")
    for item in manifest["layers"]:
        blob(item)
    return digest


def import_oci(archive, name):
    execute(ctr("images", "import", "--local", "--digests", "--no-unpack",
                "--base-name", name, str(archive)), seconds=120)


def build():
    context = ROOT / "context"
    extract(MEDIA / "recipe.tar", context, limit=2 * 1024**2)
    require({p.name for p in context.iterdir()} == {
        ".dockerignore", "Dockerfile", "README.md", "apt-releases.sha256", "artifacts.sha256",
        "browser-process.mjs", "browser-process.test.mjs",
        "package-lock.json", "package.json", "prepare-artifacts.py", "requirements.in",
        "requirements.txt", "smoke.mjs", "smoke.py", "ubuntu.sources"
    }, "The reviewed recipe has unknown or missing files.")
    EVIDENCE["recipeArchiveSHA256"] = sha(MEDIA / "recipe.tar")
    EVIDENCE["inputArchiveSHA256"] = sha(MEDIA / "inputs.tar")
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
    if target == "apt-plan":
        plan = output / "apt-plan.txt"
        require(0 < plan.stat().st_size <= TEXT_LIMIT, "APT plan exceeds its bounded text contract.")
        EVIDENCE["aptPlan"] = plan.read_text()
        return None
    require(output.stat().st_size <= ARTIFACT_LIMIT, "Runtime export exceeds 2 GiB.")
    layout = ROOT / "runtime-layout"
    extract(output, layout)
    image_digest = inspect_oci(layout)
    EVIDENCE["imageDigest"] = image_digest
    EVIDENCE["artifactSHA256"] = sha(output)
    return output


def import_runtime(archive, image_digest):
    import_oci(archive, "docker.io/library/grogu-runtime")
    image_ref = "docker.io/library/grogu-runtime@" + image_digest
    execute(docker("image", "inspect", image_ref))
    EVIDENCE["imageRef"] = image_ref
    EVIDENCE["systemPackages"] = job(image_ref, ["cat", "/opt/system-packages.tsv"])
    require(EVIDENCE["systemPackages"]["exit"] == 0, "Installed image package inventory failed.")
    return image_ref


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
    limits, shm_mib = job_policy(name, capacity_trial)
    task_limit = int(limits["pids.max"])
    group = create_leaf(name, capacity_trial)
    args = container_args(name, name, image, ROOT / "browser-seccomp.json" if browser
                          else ROOT / "seccomp.json", capacity_trial=capacity_trial)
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
        return {"exit": state["ExitCode"], "oom": state["OOMKilled"], "reason": reason,
                "output": output.decode(errors="replace"),
                "operatorCapacityTrial": capacity_trial, "taskLimit": task_limit,
                "privateShmBytes": shm_mib * 1024**2,
                "sampledTaskPeak": sample_peak[0] if capacity_trial else None,
                "taskSampleIntervalMilliseconds": 50 if capacity_trial else None,
                "seconds": round(time.monotonic() - started, 3),
                "cgroup": {key: (group / key).read_text().strip() for key in
                           ("cpu.max", "cpu.stat", "memory.max", "memory.swap.max", "memory.peak",
                            "memory.events", "pids.max", "pids.events", "io.stat")}}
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
    results["oom"] = job(image, ["python3", "-c", "x=bytearray(700*1024*1024)"])
    require(results["oom"]["oom"] and "oom_kill 1" in results["oom"]["cgroup"]["memory.events"],
            "Memory OOM enforcement was not observed.")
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


def prove_relay(image):
    source_hashes = {name: sha(Path(__file__).with_name(name)) for name in RELAY_SOURCE_SHA256}
    require(source_hashes == RELAY_SOURCE_SHA256, "The guest relay sources differ from the seed pins.")
    EVIDENCE["relaySourceSHA256"] = source_hashes
    from member_worker_relay import PRODUCTION_PINS
    from member_worker_relay_engine import Engine
    from member_worker_relay_protocol import Refused
    from member_worker_relay_proof import run

    require(PRODUCTION_PINS is None, "The operator proof must not enable production pins.")
    engine = None
    try:
        engine = Engine(image, ROOT / "seccomp.json", sha(MEDIA / "seccomp.json"))
        EVIDENCE["relaySourceRevision"] = RELAY_SOURCE_REVISION
        EVIDENCE["relay"] = {}
        run(engine, EVIDENCE["relay"])
        require(EVIDENCE["relay"].get("completed") is True, "The relay proof did not complete.")
    except (AssertionError, RuntimeError, Refused) as error:
        raise ValueError(f"Fixed relay proof refused: {error}") from error
    finally:
        if engine is not None:
            engine.release()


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
            count = struct.unpack("!I", health.receive_exact(connection, 4, END))[0]
            require(count == len(request) and count <= 256, "Unknown control request length.")
            require(health.receive_exact(connection, count, END) == request, "Unknown control request or mode.")
            artifact = None
            try:
                bootstrap()
                if OPERATION in ("apt-plan", "runtime"):
                    artifact = build()
                    if artifact:
                        import_runtime(artifact, EVIDENCE["imageDigest"])
                elif OPERATION in ("proof", "sandbox", "capacity", "relay-proof"):
                    layout = ROOT / "proof-layout"
                    extract(MEDIA / "inputs.tar", layout)
                    EVIDENCE["imageDigest"] = inspect_oci(layout, IMAGE_DIGEST)
                    EVIDENCE["inputArchiveSHA256"] = sha(MEDIA / "inputs.tar")
                    image_ref = import_runtime(MEDIA / "inputs.tar", IMAGE_DIGEST)
                    if OPERATION == "relay-proof":
                        prove_relay(image_ref)
                    else:
                        prove_jobs(image_ref, sandbox_only=OPERATION != "proof")
                report = {"ok": True, "operation": OPERATION, "evidence": EVIDENCE}
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError,
                    tarfile.TarError, KeyError, StopIteration) as error:
                report = {"ok": False, "operation": OPERATION, "error": str(error), "evidence": EVIDENCE}
            finally:
                for process in reversed(DAEMONS):
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                        process.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=2)
                    except ProcessLookupError:
                        pass
            send_result(connection, report, artifact if report["ok"] else None)


if __name__ == "__main__":
    main()
