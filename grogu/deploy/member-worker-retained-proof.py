"""Boot admitted old and new guest media on one disposable disk. Never run as root."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
import uuid


VERSION = "member-worker-private-v1"
MEDIA = {
    "kernel": 128 * 1024**2, "initrd": 256 * 1024**2,
    "seed.iso": 16 * 1024**2, "control.iso": 1024**3,
}
ENDPOINT = "control.sock"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def private(path, kind, mode, owner=None):
    info = path.lstat()
    require(info.st_uid == (os.getuid() if owner is None else owner)
            and stat.S_IFMT(info.st_mode) == kind
            and stat.S_IMODE(info.st_mode) == mode
            and (kind == stat.S_IFDIR or info.st_nlink == 1),
            "Proof stage inputs must be private, owned and unlinked.")
    return info


def digest(path, limit, mode=0o440):
    def identity(info):
        return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_uid,
                info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    info = private(path, stat.S_IFREG, mode, 0)
    require(0 < info.st_size <= limit, "Proof input is empty or outside its byte limit.")
    hasher = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        require(identity(os.fstat(fd)) == identity(info), "Proof input changed during open.")
        total = 0
        for chunk in iter(lambda: stream.read(1024**2), b""):
            total += len(chunk)
            require(total <= info.st_size, "Proof input grew during admission.")
            hasher.update(chunk)
        require(total == info.st_size and identity(os.fstat(fd)) == identity(info)
                and identity(path.lstat()) == identity(info), "Proof input changed during admission.")
    return hasher.hexdigest()


def admit(inputs, expected):
    require(inputs.is_absolute() and inputs.resolve() == inputs,
            "The reviewed inputs must use a canonical root-owned path.")
    spec = importlib.util.spec_from_file_location(
        "member_worker_install", Path(__file__).with_name("member-worker-install.py"))
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)

    def no_acl(path, directory=False):
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(path, flags | (os.O_DIRECTORY if directory else 0))
        try:
            installer.no_acl(fd)
        finally:
            os.close(fd)

    for parent in (inputs, *inputs.parents):
        info = parent.lstat()
        require(info.st_uid == 0 and stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022,
                "The reviewed inputs must not have operator-writable ancestors.")
        no_acl(parent, directory=True)
    private(inputs, stat.S_IFDIR, 0o750, 0)
    manifest = inputs / "pins.json"
    info = private(manifest, stat.S_IFREG, 0o440, 0)
    no_acl(manifest)
    with manifest.open("rb") as stream:
        encoded = stream.read(4097)
    require(re.fullmatch(r"[a-f0-9]{64}", expected) and 0 < len(encoded) == info.st_size <= 4096
            and hashlib.sha256(encoded).hexdigest() == expected, "The reviewed proof manifest differs.")
    pins = json.loads(encoded)
    require(set(pins) == {"old", "next", "worker"}, "Unknown proof manifest fields.")
    launcher = inputs / "member-worker-retained-proof"
    require(digest(launcher, 64 * 1024**2, 0o550) == pins["worker"],
            "The reviewed native proof binary differs.")
    no_acl(launcher)
    for phase in ("old", "next"):
        root = inputs / phase
        private(root, stat.S_IFDIR, 0o750, 0)
        no_acl(root, directory=True)
        limits = {**MEDIA, "root.img": 6 * 1024**3} if phase == "old" else MEDIA
        require(set(pins[phase]) == set(limits) == {path.name for path in root.iterdir()},
                "Unexpected disposable boot inputs.")
        for name, limit in limits.items():
            require(digest(root / name, limit) == pins[phase][name],
                    f"Reviewed {phase} artifact differs: {name}.")
            no_acl(root / name)
    require(all(pins["old"][name] == pins["next"][name] for name in ("kernel", "initrd"))
            and pins["old"]["seed.iso"] != pins["next"]["seed.iso"]
            and pins["old"]["control.iso"] != pins["next"]["control.iso"],
            "The proof must change both media and keep the admitted kernel and initrd.")
    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", str(launcher)], check=True,
                   timeout=15)
    return launcher


def receive_exact(client, size):
    result = bytearray()
    while len(result) < size:
        chunk = client.recv(size - len(result))
        require(chunk, "The worker closed a proof frame.")
        result.extend(chunk)
    return result


def exchange(op, **fields):
    request = {"version": VERSION, "requestId": str(uuid.uuid4()), "op": op, **fields}
    encoded = json.dumps(request).encode()
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(6)
        client.connect(ENDPOINT)
        client.sendall(struct.pack("!I", len(encoded)) + encoded)
        size = struct.unpack("!I", receive_exact(client, 4))[0]
        require(0 < size <= 4096, "The proof reply exceeded its frame limit.")
        reply = json.loads(receive_exact(client, size))
    for key in ("version", "requestId", "op", "workspaceId", "jobId"):
        if key in request:
            require(reply.pop(key, None) == request[key], "The proof reply binding changed.")
    return reply


def probe(phase, child):
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        require(child.poll() is None, "The disposable worker exited before admission.")
        reply = exchange("readiness")
        if reply == {"ready": True}:
            break
        require(reply == {"error": "not-ready"}, "Unexpected cold readiness reply.")
        time.sleep(0.25)
    else:
        raise RuntimeError("The disposable worker did not reach boot-authenticated readiness.")
    expected = {"ready": True} if phase == "next" else {"error": "not-ready"}
    require(exchange("readiness.orchestration") == expected,
            "The boot did not advertise the expected orchestration capability.")
    if phase == "old":
        return 0

    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    require(exchange("workspace.open", **workspace, memberKey=str(uuid.uuid4())) == {"opened": True},
            "The disposable workspace was not admitted.")
    sequence = 0
    try:
        require(exchange("orchestration.start", **job) == {"accepted": True},
                "The fixed Copilot job was not admitted.")
        deadline = time.monotonic() + 60
        text = ""
        while time.monotonic() < deadline:
            reply = exchange("orchestration.exchange", **job, afterSequence=sequence)
            if reply == {"complete": False}:
                time.sleep(0.05)
            elif reply == {"complete": True}:
                require(sequence > 0 and text == "Worker complete.", "Unexpected Copilot stream.")
                break
            elif set(reply) == {"error"}:
                raise RuntimeError(f"The fixed Copilot job was refused: {reply['error']}.")
            else:
                event = reply.get("event")
                require(set(reply) == {"event"} and isinstance(event, dict)
                        and set(event) == {"sequence", "text"}
                        and type(event["sequence"]) is int and event["sequence"] == sequence + 1
                        and isinstance(event["text"], str) and 0 < len(event["text"].encode()) <= 512,
                        "A Copilot event was unbound, unbounded, or out of order.")
                sequence += 1
                text += event["text"]
        else:
            raise RuntimeError("The fixed Copilot job did not settle.")
    finally:
        for _ in range(3):
            close = exchange("workspace.close", **workspace)
            if close == {"closing": True, "settled": True}:
                break
            require(close == {"closing": True, "settled": False}, "Unexpected workspace close reply.")
            time.sleep(0.25)
        else:
            raise RuntimeError("The disposable workspace did not settle.")
    return sequence


def run_boot(stage, launcher, phase):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(ENDPOINT)
        listener.listen(4)
        try:
            child = subprocess.Popen(
                [str(launcher), str(stage), str(launcher.parent), phase, str(listener.fileno())],
                pass_fds=(listener.fileno(),), stdout=subprocess.PIPE,
            )
            try:
                ready, _, _ = select.select([child.stdout], [], [], 90)
                require(ready and child.stdout.readline(128) ==
                        b"Disposable native control listener started.\n",
                        "The disposable control listener did not start.")
                return probe(phase, child)
            finally:
                child.stdout.close()
                if child.poll() is None:
                    child.terminate()
                require(child.wait(timeout=15) == 143,
                        "Native shutdown was not confirmed; retain the proof disk.")
        finally:
            Path(ENDPOINT).unlink()


def main(stage, inputs, pin):
    require(sys.platform == "darwin" and os.getuid() != 0 and os.getuid() == os.geteuid()
            and stage.is_absolute() and stage.resolve() == stage, "Use a private native proof stage.")
    private(stage, stat.S_IFDIR, 0o700)
    os.umask(0o077)
    os.chdir(stage)
    launcher = admit(inputs, pin)
    run = Path("run")
    disk = run / "disk.img"
    run.mkdir(mode=0o700)
    require(run_boot(stage, launcher, "old") == 0,
            "The legacy guest unexpectedly ran the fixed Copilot job.")
    old = private(disk, stat.S_IFREG, 0o600)
    count = run_boot(stage, launcher, "next")
    new = private(disk, stat.S_IFREG, 0o600)
    require((old.st_dev, old.st_ino, old.st_size) == (new.st_dev, new.st_ino, new.st_size),
            "The replacement did not boot on the original disposable disk.")
    disk.unlink()
    run.rmdir()
    for phase in ("old", "next"):
        Path(f"{phase}-console.log").unlink()
    print(json.dumps({"oldBoot": True, "sameDisk": True, "events": count, "diskRemoved": True}))


if __name__ == "__main__":
    def interrupt(_number, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    try:
        require(len(sys.argv) == 4,
                "Usage: member-worker-retained-proof.py /private/stage /reviewed/inputs PIN_SHA")
        main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
    except KeyboardInterrupt:
        sys.exit("Disposable proof interrupted; retain the run directory for reconciliation.")
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Disposable retained-disk proof failed: {error}")
