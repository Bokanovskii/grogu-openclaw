#!/usr/bin/env python3
"""Own the fixed on-host ingress slots for an exact Alcove release."""

import argparse
import contextlib
import ctypes
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import stat
import subprocess
import sys
import urllib.request
from xml.parsers.expat import ExpatError


ROOT = Path("/private/var/db/ai.grogu.release")
SERVICE = Path("/Users/groguProtected")
WORKER = ROOT.with_name("ai.grogu.member-worker")
NATIVE_LOCK = Path("/private/var/run/ai.grogu.protected.release")
RECEIPT = "receipt.json"
NATIVE_PREPARATION = "paired-preparation"
INSTALLER = "member-worker-install.py"
ARCHIVE = "backend.tgz"
FRONTEND_ARCHIVE = "frontend.tar"
NATIVE_RELEASE = "/Library/PrivilegedHelperTools/ai.grogu.protected-release"
HOST_STORAGE = "/Library/PrivilegedHelperTools/ai.grogu.host-storage.py"
INSTALLED_WORKER = "/Library/PrivilegedHelperTools/ai.grogu.member-worker-install.py"
LAUNCH_DAEMONS = Path("/Library/LaunchDaemons")
HOST_SPACE_JOB = "ai.grogu.host-space"
MEDIA = {"control.iso", "initrd", "kernel", "root.img", "seed.iso", "worker"}
MAX_RECEIPT = 8192
GIB = 1024**3
SLOT_LIMIT = 16 * GIB
HOST_FLOOR = 32 * GIB
# R35 drew 6.42 GiB from the first sample through settlement.
RELEASE_HEADROOM = 8 * GIB
PYTHON = "/usr/bin/python3"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def no_acl(fd):
    if sys.platform != "darwin":
        return
    native = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    native.acl_get_fd_np.argtypes = [ctypes.c_int, ctypes.c_int]
    native.acl_get_fd_np.restype = ctypes.c_void_p
    native.acl_free.argtypes = [ctypes.c_void_p]
    acl = native.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED on Darwin.
    if acl:
        native.acl_free(acl)
        raise ValueError("Extended ACL permissions require administrator inspection.")
    require(ctypes.get_errno() == errno.ENOENT, "Cannot inspect release directory permissions.")


def directory_custody(path, private=False):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        mode = stat.S_IMODE(info.st_mode)
        require(info.st_uid == os.geteuid() and (mode == 0o700 if private else mode & 0o022 == 0),
                "Release directories must be controller-owned and protected from other writers.")
        no_acl(fd)
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextlib.contextmanager
def locked(root):
    if root == ROOT:
        for parent in reversed(root.parents):
            os.close(directory_custody(parent))
    root.mkdir(mode=0o700, exist_ok=True)
    fd = directory_custody(root, private=True)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Another process owns the fixed release slots.") from error
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                f"Expected a single regular release file: {path.name}.")
        yield source


def small(path):
    with regular(path) as source:
        payload = source.read(MAX_RECEIPT + 1)
    require(len(payload) <= MAX_RECEIPT, f"Release metadata is too large: {path.name}.")
    return payload


def validate(packet):
    require(isinstance(packet, dict) and packet.keys() == {"commit", "previous", "files"} and
            all(isinstance(packet[key], str) and re.fullmatch(r"[a-f0-9]{40}", packet[key])
                for key in ("commit", "previous")),
            "The packet must pin full commits for the predecessor and candidate.")
    files = packet["files"]
    require(isinstance(files, dict) and
            (files.keys() == {FRONTEND_ARCHIVE} or
             {ARCHIVE, INSTALLER} <= files.keys() <=
             {ARCHIVE, INSTALLER, *(f"payload/{name}" for name in MEDIA)}) and
            all(isinstance(pin, str) and re.fullmatch(r"[a-f0-9]{64}", pin)
                for pin in files.values()),
            "Pin the frontend archive alone, or the backend archive, installer and any changed guest media.")
    require(FRONTEND_ARCHIVE in files or packet["commit"] != packet["previous"],
            "A backend packet must pin distinct commits for the predecessor and candidate.")
    return packet


def transfer(source, packet, destination=None, limit=SLOT_LIMIT, *, staged=False):
    folders = [source]
    if any(name.startswith("payload/") for name in packet["files"]):
        folders.append(source / "payload")
    require(all(folder.resolve(strict=True) == folder for folder in folders),
            "Use canonical release input directories.")
    copied = 0
    if staged:
        for folder in folders:
            os.close(directory_custody(folder, private=True))
    for name, pin in sorted(packet["files"].items()):
        with regular(source / name) as incoming, contextlib.ExitStack() as stack:
            info = os.fstat(incoming.fileno())
            if staged:
                require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600,
                        f"Unexpected staged file custody: {name}.")
                no_acl(incoming.fileno())
            require(0 < info.st_size <= limit - copied,
                    "Release input is empty or exceeds the available ingress budget.")
            out = stack.enter_context((destination / name).open("xb")) if destination else None
            digest = hashlib.sha256()
            while chunk := incoming.read(1024**2):
                copied += len(chunk)
                require(copied <= limit, "Release inputs exceeded the available ingress budget.")
                digest.update(chunk)
                if out:
                    out.write(chunk)
            require(digest.hexdigest() == pin, f"Release input hash differs: {name}.")
            if out:
                out.flush()
                os.fsync(out.fileno())
    return copied


def read_receipt(root):
    try:
        receipt = json.loads(small(root / RECEIPT))
    except FileNotFoundError:
        return None
    require(isinstance(receipt, dict) and set(receipt) == {"packet", "phase"} and
            receipt["phase"] in ("prepared", "applying", "settled"),
            "Invalid release slot receipt. Inspect it before changing the slots.")
    validate(receipt["packet"])
    return receipt


def write_receipt(root, packet, phase):
    new = root / ".receipt.next"
    new.unlink(missing_ok=True)
    with new.open("x") as stream:
        json.dump({"packet": packet, "phase": phase}, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    new.replace(root / RECEIPT)
    sync_directory(root)


def clear(root):
    require(shutil.rmtree.avoids_symlink_attacks, "Safe fixed-slot deletion is unavailable.")
    for name in ("build", "staged"):
        slot = root / name
        if os.path.lexists(slot):
            shutil.rmtree(slot)
    (root / ".receipt.next").unlink(missing_ok=True)
    (root / RECEIPT).unlink(missing_ok=True)
    sync_directory(root)


def settle(root, packet):
    write_receipt(root, packet, "settled")
    clear(root)


def launchctl(*arguments, check=True, timeout=30):
    return subprocess.run(["/bin/launchctl", *arguments], stdin=subprocess.DEVNULL,
                          check=check, timeout=timeout, capture_output=not check)


def job_loaded(label):
    result = launchctl("print", f"system/{label}", check=False, timeout=10)
    require(result.returncode in (0, 113), f"Cannot determine whether {label} is loaded.")
    return result.returncode == 0


def install_launch_file(path, contents, mode):
    with contextlib.suppress(FileNotFoundError):
        with regular(path) as installed:
            info = os.fstat(installed.fileno())
            require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == mode,
                    f"Unexpected ownership or permissions for {path.name}.")
            if installed.read(len(contents) + 1) == contents:
                return
    pending = path.with_name(f".{path.name}.alcove-next")
    pending.unlink(missing_ok=True)
    with pending.open("xb") as file:
        file.write(contents)
        file.flush()
        os.fchmod(file.fileno(), mode)
        os.fsync(file.fileno())
    pending.replace(path)
    sync_directory(path.parent)


def validate_storage_operator(operator):
    validate = runpy.run_path(str(Path(__file__).with_name("host-storage-cleanup.py")))["operator_account"]
    try:
        validate(operator)
    except (KeyError, OSError, ValueError) as error:
        raise ValueError("The configured storage operator must own an existing local home under /Users.") from error


def host_space_definition():
    name = HOST_SPACE_JOB + ".plist"
    sampler = plistlib.loads(small(Path(__file__).with_name(name)))
    args = [PYTHON, "-I", "-S", HOST_STORAGE, "sample"]
    require(sampler.get("Label") == HOST_SPACE_JOB
            and sampler.get("ProgramArguments") == [*args, "OPERATOR"],
            "The reviewed host-space sampler definition is invalid.")
    os.close(directory_custody(LAUNCH_DAEMONS))
    current = LAUNCH_DAEMONS / name
    try:
        with regular(current) as file:
            info = os.fstat(file.fileno())
            require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o644,
                    "The installed host-space sampler must be controller-owned with mode 0644.")
            no_acl(file.fileno())
            payload = file.read(MAX_RECEIPT + 1)
    except FileNotFoundError as error:
        raise ValueError("Install the host-space sampler with the local operator account.") from error
    require(len(payload) <= MAX_RECEIPT, "Installed host-space sampler definition is too large.")
    try:
        installed = plistlib.loads(payload)
    except (plistlib.InvalidFileException, ExpatError) as error:
        raise ValueError("The installed host-space sampler is not a valid plist.") from error
    installed_args = installed.get("ProgramArguments") if isinstance(installed, dict) else None
    require(isinstance(installed_args, list) and len(installed_args) == 6,
            "The installed host-space sampler does not name a configured operator.")
    operator = installed_args[-1]
    require(isinstance(operator, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,30}", operator)
            and operator != "OPERATOR", "The installed host-space sampler does not name a configured operator.")
    sampler["ProgramArguments"] = [*args, operator]
    require(installed == sampler, "Installed host-space sampler differs from the reviewed definition.")
    validate_storage_operator(operator)
    return current, plistlib.dumps(sampler)


def settle_host_space():
    helper = Path(HOST_STORAGE)
    with regular(Path(__file__).with_name("host-storage-cleanup.py")) as file:
        updated_helper = file.read(256 * 1024 + 1)
    require(0 < len(updated_helper) <= 256 * 1024, "The reviewed storage helper is invalid.")
    current, replacement = host_space_definition()
    os.close(directory_custody(helper.parent))
    loaded = job_loaded(HOST_SPACE_JOB)
    if not loaded:
        result = subprocess.run(
            [PYTHON, "-B", "-I", "-S", INSTALLED_WORKER], stdin=subprocess.DEVNULL,
            env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}, capture_output=True,
            check=False, timeout=10)
        require(result.returncode == 1 and
                result.stderr.rstrip().endswith(b"|expire-quarantine FREE_BYTES"),
                "The installed worker does not own expire-quarantine. Install a supported paired worker first.")
    install_launch_file(helper, updated_helper, 0o555)
    install_launch_file(current, replacement, 0o644)
    if not loaded:
        launchctl("enable", f"system/{HOST_SPACE_JOB}")
        launchctl("bootstrap", "system", str(current))
        require(job_loaded(HOST_SPACE_JOB), "The host-space sampler did not load.")


def settle_published(root, packet):
    if INSTALLER in packet["files"]:
        try:
            settle_host_space()
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            raise ValueError(f"Backend is live but the storage sampler did not settle: {error}. "
                             "Correct the problem and use resume; do not republish.") from error
    settle(root, packet)


def reclaim_quarantine(floor):
    result = subprocess.run(
        [PYTHON, "-B", "-I", "-S", INSTALLED_WORKER, "expire-quarantine", str(floor)],
        env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}, stdin=subprocess.DEVNULL,
        check=False, timeout=60)
    if result.returncode:
        print("Installed worker could not reclaim its quarantine. The release floor still applies.",
              file=sys.stderr)


def prepare(root, source, expected, preview=False):
    require(source.resolve(strict=True) == source and not source.is_relative_to(root),
            "Supply the reviewed packet at a canonical path outside the fixed slots.")
    raw = small(source / "release.json")
    require(hashlib.sha256(raw).hexdigest() == expected, "The reviewed packet hash differs.")
    packet = validate(json.loads(raw))
    if preview:
        size = transfer(source, packet, limit=SLOT_LIMIT - RELEASE_HEADROOM)
        print(f"Verified release packet {packet['commit']}: {size} bytes. No slots changed.")
        return
    with locked(root):
        current = read_receipt(root)
        if current is not None:
            if current["phase"] == "prepared" and current["packet"] == packet:
                transfer(root / "staged", packet, staged=True)
                print(f"Release packet {packet['commit']} is already prepared.")
                return
            require(current["phase"] != "applying",
                    "Resume the applying release before preparing another.")
            settle(root, current["packet"])
        else:
            clear(root)
        if os.path.lexists(WORKER / ".quarantined-disk"):
            size = transfer(source, packet, limit=SLOT_LIMIT - RELEASE_HEADROOM)
            reclaim_quarantine(HOST_FLOOR + RELEASE_HEADROOM + size)
        build = root / "build"
        prepared = False
        try:
            build.mkdir(mode=0o700)
            if any(name.startswith("payload/") for name in packet["files"]):
                (build / "payload").mkdir(mode=0o700)
            limit = min(SLOT_LIMIT, shutil.disk_usage(root).free - HOST_FLOOR) - RELEASE_HEADROOM
            size = transfer(source, packet, build, limit)
            if (build / "payload").is_dir():
                sync_directory(build / "payload")
            sync_directory(build)
            build.rename(root / "staged")
            write_receipt(root, packet, "prepared")
            prepared = True
        finally:
            if not prepared:
                clear(root)
    print(f"Prepared release packet {packet['commit']}: {size} bytes.")


def native_owned(packet):
    files = packet["files"]
    if INSTALLER not in files:
        return False
    try:
        owner = small(NATIVE_LOCK / "paired-controller")
    except FileNotFoundError:
        return False
    return owner == f"{packet['commit']} {files[ARCHIVE]} {files[INSTALLER]}\n".encode()


def settled_commit():
    if os.path.lexists(NATIVE_LOCK):
        return None
    paths = [
        *(SERVICE / "releases" / name
          for name in ("generation.json", "candidate", "candidate.tar", "preflight-home",
                       "displaced", "forward-displaced", "failed-candidate.tar")),
        *(WORKER / name
          for name in (".paired-host", ".cold-paired-host", ".disk-recovery",
                       ".payload-media-next", ".guest-media-start")),
    ]
    if any(os.path.lexists(path) for path in paths):
        return None
    release = json.loads(small(SERVICE / "service/grogu-release.json"))
    with urllib.request.urlopen("http://127.0.0.1:19789/api/protected/v1/service-status",
                                timeout=5) as response:
        if response.status == 200 and json.loads(response.read(256)) == {"status": "ready"}:
            return release.get("sourceCommit")
    return None


def apply(root, expected=None, *, resume=False):
    with locked(root) as lease:
        receipt = read_receipt(root)
        require(receipt is not None, "Prepare an exact release packet first.")
        packet, phase = receipt["packet"], receipt["phase"]
        require(resume or packet["commit"] == expected,
                "The prepared packet does not match the requested commit.")
        files = packet["files"]
        backend = INSTALLER in files
        frontend = FRONTEND_ARCHIVE in files
        host_only = backend and not any(name.startswith("payload/") for name in files)
        if resume and phase == "settled":
            settle(root, packet)
            print(f"Settled release packet {packet['commit']}.")
            return
        require(phase == ("applying" if resume else "prepared"),
                "Use resume only for an interrupted apply; otherwise use apply.")
        staged = root / "staged"
        owned = native_owned(packet)
        recover = backend and resume and (owned or (
            not os.path.lexists(NATIVE_LOCK) and os.path.lexists(staged / NATIVE_PREPARATION)
        ))
        if not owned:
            current = settled_commit()
            if resume and not frontend and current == packet["commit"]:
                if not host_only:
                    worker = plistlib.loads(small(WORKER / "receipt.plist"))
                    require(worker.get("installerSHA256") == files[INSTALLER],
                            "The serving guest installer does not match the retained paired packet.")
                settle_published(root, packet)
                print(f"Settled release packet {packet['commit']}.")
                return
            if current is not None and current != packet["previous"]:
                settle(root, packet)
                if resume:
                    print(f"Released the staged packet {packet['commit']}; {current} is already serving.")
                    return
            if not recover and current != packet["previous"]:
                raise ValueError("The reviewed predecessor is not ready or another release owns native custody.")
        try:
            transfer(staged, packet, staged=True)
            if backend and not resume:
                host_space_definition()
            if not recover:
                if os.path.lexists(WORKER / ".quarantined-disk"):
                    reclaim_quarantine(HOST_FLOOR + RELEASE_HEADROOM)
                require(shutil.disk_usage(root).free >= HOST_FLOOR + RELEASE_HEADROOM,
                        f"A new release needs {HOST_FLOOR // GIB} GiB free plus "
                        f"{RELEASE_HEADROOM // GIB} GiB publication headroom.")
        except (ValueError, OSError, subprocess.SubprocessError):
            if not resume:
                settle(root, packet)
            raise
        write_receipt(root, packet, "applying")
        with contextlib.ExitStack() as stack:
            if backend:
                target = "host-only" if host_only else "paired"
                command = [PYTHON, "-B", "-I", "-S", str(staged / INSTALLER),
                           f"{'recover' if recover else 'release'}-{target}",
                           packet["commit"], files[ARCHIVE], files[INSTALLER], packet["previous"]]
                archive = subprocess.DEVNULL
            else:
                command = [NATIVE_RELEASE, "frontend", packet["commit"], files[FRONTEND_ARCHIVE],
                           packet["previous"]]
                archive = stack.enter_context(regular(staged / FRONTEND_ARCHIVE))
            # The inherited lease fences this slot if the caller exits during native publication.
            result = subprocess.run(command, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
                                    stdin=archive, pass_fds=(lease,), check=False)
        if result.returncode:
            frontend_interrupted = frontend and result.returncode in (130, 143)
            if result.returncode > 0 and not frontend_interrupted and not native_owned(packet):
                current = settled_commit()
                if current is not None and (frontend or current != packet["commit"]):
                    settle(root, packet)
                    raise ValueError(f"Native release refused (exit {result.returncode}); ingress removed.")
            raise ValueError("Native release did not settle. Retained exact slots; use resume.")
        settle_published(root, packet)
        print(f"Settled release packet {packet['commit']}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    stage = commands.add_parser("prepare")
    stage.add_argument("source", type=Path)
    stage.add_argument("sha256")
    stage.add_argument("--preview", action="store_true")
    commands.add_parser("apply").add_argument("commit")
    commands.add_parser("resume")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if not (args.command == "prepare" and args.preview):
            require(sys.platform == "darwin" and os.uname().machine == "arm64" and os.geteuid() == 0,
                    "Run release changes as root on the protected Apple Silicon host.")
        if args.command == "prepare":
            prepare(ROOT, args.source, args.sha256, args.preview)
        elif args.command == "apply":
            apply(ROOT, args.commit)
        else:
            apply(ROOT, resume=True)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Alcove release stopped: {error}\n")


if __name__ == "__main__":
    main()
