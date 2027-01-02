"""Root release operation for the isolated, disabled Seaglass dry lane."""

import ctypes
import errno
import hashlib
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import socket
import stat
import subprocess
import sys
import time


ROOT = Path("/private/var/db/ai.grogu.seaglass-dry")
HOST = Path("/private/var/db/ai.grogu.personal-reader")
HELPERS = Path("/Library/PrivilegedHelperTools")
LAUNCHER = HELPERS / "ai.grogu.personal-reader"
CONTROL = HELPERS / "ai.grogu.personal-reader-control"
TRANSPORT = HELPERS / "ai.grogu.seaglass-dry.mjs"
RUNTIME_PINS = Path("/private/etc/ai.grogu.personal-reader-runtime.json")
CLIENT_PINS = HELPERS / "ai.grogu.seaglass-dry-client.json"
LABEL = "ai.grogu.seaglass-dry"
DOMAIN = "gui/501"
TARGET = f"{DOMAIN}/{LABEL}"
ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
LOCAL_PEERPID = 2
NOFOLLOW = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
ACL_TYPE_EXTENDED = 0x100
ACL_FIRST_ENTRY = 0


def no_acl(path):
    lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    lib.acl_get_link_np.argtypes = (ctypes.c_char_p, ctypes.c_int)
    lib.acl_get_link_np.restype = ctypes.c_void_p
    lib.acl_get_entry.argtypes = (ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p))
    lib.acl_free.argtypes = (ctypes.c_void_p,)
    acl = lib.acl_get_link_np(os.fsencode(path), ACL_TYPE_EXTENDED)
    if not acl:
        if ctypes.get_errno() == errno.ENOENT:
            return
        raise ValueError("Could not check dry file ACL")
    try:
        entry = ctypes.c_void_p()
        if lib.acl_get_entry(acl, ACL_FIRST_ENTRY, ctypes.byref(entry)) != 0:
            raise ValueError("Dry file requires no extended ACL")
    finally:
        lib.acl_free(acl)


def trusted_parents(path):
    for parent in path.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("Unsafe dry configuration ancestry")
        # The existing controller directory deliberately grants the console user search.
        if parent != HOST:
            no_acl(parent)


def trusted_file(path, mode, *, group=None, limit=64 * 1024):
    trusted_parents(path)
    with os.fdopen(os.open(path, NOFOLLOW), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != mode or not 0 < info.st_size <= limit
            or (group is not None and info.st_gid != group)
        ):
            raise ValueError("Unsafe dry configuration file")
        no_acl(path)
        data = stream.read(limit + 1)
        if len(data) != info.st_size:
            raise ValueError("Dry configuration file changed")
        return data


def sync_root():
    fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create_file(name, data, mode):
    with os.fdopen(os.open(ROOT / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode), "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fchmod(stream.fileno(), mode)
        os.fsync(stream.fileno())
    sync_root()


def installed_controller():
    trusted_file(CONTROL, 0o755)
    loader = importlib.machinery.SourceFileLoader("installed_reader_control", str(CONTROL))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def canonical(path):
    return isinstance(path, str) and re.fullmatch(r"/[A-Za-z0-9._/-]+", path) and all(
        part not in ("", ".", "..") for part in path.split("/")[1:]
    )


def pinned_client(controller):
    pins = controller.exact(
        controller.decode(trusted_file(CLIENT_PINS, 0o600, limit=4096), 4096),
        "node", "nodeSha256", "transportSha256",
    )
    if not canonical(pins["node"]) or (
        hashlib.sha256(trusted_file(TRANSPORT, 0o644)).hexdigest() != pins["transportSha256"]
    ):
        raise ValueError("Dry client program is not pinned")
    node = Path(pins["node"])
    trusted_parents(node)
    no_acl(node)
    with os.fdopen(os.open(node, NOFOLLOW), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            info.st_uid != 0 or info.st_nlink != 1 or not stat.S_ISREG(info.st_mode)
            or info.st_mode & 0o7022 or not 0 < info.st_size <= 256 * 1024 * 1024
        ):
            raise ValueError("Dry Node program is not trusted")
        digest = hashlib.sha256()
        for data in iter(lambda: stream.read(128 * 1024), b""):
            digest.update(data)
        if digest.hexdigest() != pins["nodeSha256"]:
            raise ValueError("Dry Node digest does not match")
    return node


def disabled_tls(controller, runtime):
    host = HOST / "host.json"
    trusted_parents(host)
    if stat.S_IMODE(HOST.stat().st_mode) != 0o700:
        raise ValueError("Unsafe normal reader directory")
    no_acl(host)
    config = controller.load_config(HOST)
    pins = controller.exact(
        controller.decode(trusted_file(RUNTIME_PINS, 0o644, limit=4096), 4096),
        *controller.REGISTRATION, "tls",
    )
    binding = {key: pins[key] for key in controller.REGISTRATION}
    registration = controller.registered(config, binding)
    if (
        config["runtimeUid"] != runtime.pw_uid or not registration or registration["enabled"]
        or registration["provider"]["mode"] != controller.SEAGLASS_NATIVE_MODE
        or not controller.MacReader(HOST).current_login()
    ):
        raise ValueError("Exact disabled Seaglass registration or console login unavailable")
    client = controller.exact(pins["tls"], "ca", "cert", "key")
    server = config["readerTls"]
    for paths in (client, server):
        if not all(canonical(value) for value in paths.values()):
            raise ValueError("Invalid dry TLS path")
    if len(set(client.values())) != 3 or len(set(server.values())) != 3 or (
        {client["key"], client["cert"]} & {server["key"], server["cert"]}
    ):
        raise ValueError("Dry TLS roles are not separate")
    for key, path in client.items():
        trusted_file(Path(path), 0o640 if key == "key" else 0o644,
                     group=runtime.pw_gid if key == "key" else None)
    return pins, server, registration


def launchctl(*args):
    return subprocess.run(
        ["/bin/launchctl", *args], env=ENV, cwd="/", stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=False,
    )


def absent():
    return launchctl("print", TARGET).returncode == 113


def service_pid(*, allow_stopped=False):
    job = launchctl("print", TARGET)
    pids = re.findall(rb"^\s*pid = ([1-9][0-9]*)\s*$", job.stdout, re.MULTILINE)
    paths = re.findall(rb"^\s*path = ([^\n]+)$", job.stdout, re.MULTILINE)
    if job.returncode != 0 or paths != [os.fsencode(ROOT / "launch.plist")] or (
        len(pids) != 1 and not (allow_stopped and not pids)
    ):
        raise ValueError("Exact dry launchd process unavailable")
    return int(pids[0]) if pids else None


def executable(pid):
    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    lib.proc_pidpath.argtypes = (ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32)
    path = ctypes.create_string_buffer(4096)
    if lib.proc_pidpath(pid, path, len(path)) <= 0:
        raise ValueError("Exact dry executable path unavailable")
    return Path(os.fsdecode(path.value))


def retired(pid):
    if service_pid(allow_stopped=True) not in (pid, None) or launchctl("bootout", TARGET).returncode != 0:
        return False
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        state = launchctl("print", TARGET).returncode
        if state not in (0, 113):
            return False
        if state == 113:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
        time.sleep(0.05)
    return False


def qualify():
    controller = installed_controller()
    runtime = pwd.getpwnam("groguProtected")
    node = pinned_client(controller)
    expected = disabled_tls(controller, runtime)
    trusted_parents(ROOT)
    if ROOT.exists():
        if not stat.S_ISDIR(ROOT.lstat().st_mode) or (
            ROOT.stat().st_uid, stat.S_IMODE(ROOT.stat().st_mode)
        ) != (os.geteuid(), 0o711) or any(ROOT.iterdir()):
            raise ValueError("Dry state is not settled")
    else:
        ROOT.mkdir(mode=0o700)
        ROOT.chmod(0o711)
    no_acl(ROOT)
    if not absent():
        raise ValueError("Dry launchd service is not settled")

    # Any interruption after this record leaves the dry namespace fenced.
    create_file("intent", b"seaglass-dry-v1\n", 0o600)
    create_file("reader-tls.json", json.dumps(expected[1]).encode(), 0o644)
    create_file("launch.plist", plistlib.dumps({
        "Label": LABEL, "ProgramArguments": [str(LAUNCHER), "--seaglass-dry"],
    }), 0o600)
    endpoint = ROOT / "probe.sock"
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(endpoint))
        endpoint.chmod(0o622)
        listener.listen(1)
        listener.settimeout(10)
        if disabled_tls(controller, runtime) != expected:
            raise ValueError("Dry registration changed before launch")
        if launchctl("bootstrap", DOMAIN, str(ROOT / "launch.plist")).returncode != 0:
            raise ValueError("Dry launch was not confirmed")
        started = launchctl("kickstart", "-p", TARGET)
        output = started.stdout.strip()
        if started.returncode != 0 or not re.fullmatch(rb"[1-9][0-9]{0,8}", output) or int(output) <= 1:
            raise ValueError("Exact dry launch PID unavailable")
        pid = int(output)
        create_file("pid", f"{pid}\n".encode(), 0o600)
        with listener.accept()[0] as connection:
            if connection.getsockopt(0, LOCAL_PEERPID) != pid or service_pid() != pid or executable(pid) != node:
                raise ValueError("Dry socket peer is not the fixed launchd process")
            probe = subprocess.run(
                [node, str(TRANSPORT), "runtime"], stdin=connection,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                cwd="/", env=ENV, timeout=12, check=False, user=runtime.pw_uid,
                group=runtime.pw_gid, extra_groups=[],
            )
            if probe.returncode != 0:
                raise ValueError("Dry TLS and native witness unavailable")
    if not retired(pid):
        raise ValueError("Dry service retirement was not confirmed")
    if disabled_tls(controller, runtime) != expected:
        raise ValueError("Dry registration changed before settlement")
    for item in (endpoint, ROOT / "pid", ROOT / "launch.plist", ROOT / "reader-tls.json"):
        item.unlink()
    sync_root()
    (ROOT / "intent").unlink()
    sync_root()


if __name__ == "__main__":
    try:
        if sys.platform != "darwin" or os.geteuid() != 0 or len(sys.argv) != 1:
            raise ValueError("Fixed root dry entry required")
        os.umask(0o077)
        qualify()
    except (OSError, ValueError, ImportError, KeyError, subprocess.SubprocessError):
        print("Seaglass dry acceptance refused. Inspect dry state before retrying.", file=sys.stderr)
        sys.exit(1)
    print("Seaglass dry launch and retirement confirmed.")
