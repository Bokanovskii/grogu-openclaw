"""Report deployment host storage health and manage producer-owned scratch.

Leases are the custody record. Scratch and run media are removed as soon as
no process holds their lease. Historical closeouts preserve live and
predecessor pins and running proofs.
"""

import ast
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
import http.client
import json
import os
import pwd
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path


GIB = 1024**3
CLEANUP_FLOOR = 34 * GIB
BUILD_FLOOR = 33_564_160 * 1024
# The installed helper and the fixed-slot controller run from separate paths.
RELEASE_BUILD_FLOOR = (32 + 8) * GIB
WARNING_DELAY = 2 * 3600
WARNING_RECOVERY = 36 * GIB
STATE = ".grogu-scratch-settled"
LEASE = ".grogu-scratch-lease"
MEDIA_LEASE = ".grogu-media-lease"
MANAGED = ".grogu-release-scratch"
QUALIFICATION_USER = "groguQualification"
QUARANTINE = ".grogu-scratch-quarantine-"
LEGACY_QUARANTINE = ".grogu-legacy-sdk-quarantine-"
P0_KINDS = ("p0-builder", "p0-overlay", "p0-qualify")
ROOT_STATE = Path("/private/var/db/ai.grogu.host-storage")
HOST_DB = ROOT_STATE.parent
TMP_ROOT = Path("/private/tmp")
TMP_KEEPS = "tmp-keeps.json"
TMP_RETIRING = "tmp-retiring"
TELEMETRY = Path("/private/var/log/ai.grogu.host-storage.jsonl")
TELEMETRY_LIMIT = 4 * 1024 * 1024
DATA_VOLUME = Path("/System/Volumes/Data")
SPOTLIGHT_INDEX = DATA_VOLUME / ".Spotlight-V100"
LIVE_MEDIA = ("ai.grogu.member-worker", "ai.grogu.member-worker-payload")
LEGACY_WORKER_DISK_BYTES = 8 * GIB
WORKER_DISK_BYTES = 64 * GIB
WORKER_ATTR_PREFIX = "com.grogu.member-worker."
LEGACY_WORKER_PAYLOAD = re.compile(
    r"ai\.grogu\.member-worker-payload\.[a-z0-9-]+-(?:prior|reverse(?:[.-]used)?|displaced|recovery-saved|rollback)"
)
LEGACY_WORKER_INSTALLER = re.compile(
    r"ai\.grogu\.member-worker-install\.py\.(?:candidate-[a-f0-9]{8}|[a-z0-9-]+-recovery-saved)"
)
LEGACY_WORKER_FILES = {"worker", "member-worker-install.py", "kernel", "initrd"}
# The December 8 cleanup migration retired the old wrapper's alias namespace.
LEGACY_WORKER_CUTOFF = datetime(2026, 12, 8, tzinfo=timezone.utc).timestamp()
RUN_MEDIA = re.compile(r"ai\.grogu\.media-([0-9a-f]{40})-[A-Za-z0-9_]{8}")
# Commit-keyed release media written before run media existed.
COLD_PAIR = re.compile(r"grogu-cold-([0-9a-f]{40})")
COLD_INPUTS = {"control.iso", "root.img", "seed.iso", "worker"}
BOOT_ID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
PAIRED_DISK = r"[1-9][0-9]{0,19} [1-9][0-9]{0,19}"
PAIRED_LIVE_RECEIPT = re.compile(
    rf"(?P<installer>[0-9a-f]{{64}}) LIVE_UTC=(?P<at>[0-9T:Z-]{{20}})"
    rf" HOST=(?P<host>[0-9a-f]{{40}}) GUEST=sha256:[0-9a-f]{{64}}"
    rf" WORKER_BOOT=(?P<boot>{BOOT_ID}) DISK=(?P<disk>{PAIRED_DISK})"
)
PROTECTED = Path("/Users/groguProtected")
RELEASE_ROLES = (
    ("live", PROTECTED / "service"),
    ("predecessor", PROTECTED / "releases/previous"),
)
RELEASE_COMMIT = re.compile(r"(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])")
MEDIA_PINS = "grogu/deploy/member-worker-media.py"
RELEASE_LOCK = Path("/private/var/run/ai.grogu.protected.release")
CACHE_TOOLS = (
    ("node-v26.12.1/bin/node",
     "06eb3f5762c2b6890e99d03f931bf01d9b20fd341dec1a8c1ef5c1809e66102b"),
    ("node-v26.12.1/lib/node_modules/npm/bin/npm-cli.js",
     "8e5f6f3429f8cdbe693cdc29904e9d5a7b127a494bd15c804bd54c7403bfcbe7"),
    ("pnpm-12.15.0/node_modules/@pnpm/exe.darwin-arm64/pnpm",
     "d9c23be5ad12e3e31faf6bdbe8c1566f642eddd03d915bfc0b9ab46120c8a521"),
)


@contextmanager
def lease(path, flags, mode=0o600, *, shared=False, dir_fd=None, wait=False):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, mode, dir_fd=dir_fd)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Invalid lease file.")
        fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | (0 if wait else fcntl.LOCK_NB))
        yield fd
    finally:
        os.close(fd)


class RecentScratch(ValueError):
    pass


def require_idle(info, cutoff, *, renamed=False):
    if info.st_mtime > cutoff or (not renamed and info.st_ctime > cutoff):
        raise RecentScratch("tree changed within the last 24 hours")


def tree_bytes(path, device, *, idle_before=None):
    """Measure a tree without following links; refuse trees that cross a mount."""
    def fail(error):
        raise error

    total = 0
    seen = set()
    for _, dirs, files, fd in os.fwalk(path, onerror=fail, follow_symlinks=False):
        for name in dirs + files:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if info.st_dev != device:
                raise ValueError("Tree contains a mounted volume.")
            if idle_before is not None:
                require_idle(info, idle_before)
            if (info.st_dev, info.st_ino) not in seen:
                seen.add((info.st_dev, info.st_ino))
                total += info.st_blocks * 512
    return total


def remove_tree(path, original, hold_parent, *, legacy=False, idle_before=None, hold_prefix=None):
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("This Python does not support symlink-safe directory removal.")
    size = tree_bytes(path, original.st_dev, idle_before=idle_before)
    hold = Path(tempfile.mkdtemp(prefix=hold_prefix or (LEGACY_QUARANTINE if legacy else QUARANTINE),
                                dir=hold_parent))
    moved = hold / "tree"
    if idle_before is not None:
        try:
            current = path.lstat()
        except OSError:
            hold.rmdir()
            raise
        if not os.path.samestat(original, current) or original.st_ctime_ns != current.st_ctime_ns:
            hold.rmdir()
            raise RecentScratch("directory changed during inspection")
    path.rename(moved)
    if not os.path.samestat(original, moved.lstat()):
        if idle_before is not None:
            raise ValueError(f"Directory changed during handoff; kept at {moved}.")
        moved.rename(path)
        hold.rmdir()
        raise ValueError("Tree changed during handoff.")
    if idle_before is not None:
        try:
            if media_held(moved):
                raise ValueError("scratch became open")
            require_idle(moved.lstat(), idle_before, renamed=True)
            tree_bytes(moved, original.st_dev, idle_before=idle_before)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise ValueError(f"Scratch custody changed during handoff; kept at {moved}: {error}") from error
    elif legacy and media_held(moved):
        raise ValueError("Legacy scratch became open; kept in private quarantine.")
    shutil.rmtree(hold)
    return size


def entry(name, reason, size=None):
    record = {"path": name, "reason": reason}
    if size is not None:
        record["bytes"] = size
    return record


def managed_root(home, uid, *, create=False):
    root = home / MANAGED
    if create:
        root.mkdir(mode=0o700, exist_ok=True)
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != uid
            or info.st_dev != home.stat().st_dev or stat.S_IMODE(info.st_mode) != 0o700):
        raise ValueError("Managed scratch must be a private directory owned by the operator.")
    return root


@contextmanager
def managed_lease(root):
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


@contextmanager
def free_lease(fd, name):
    """Yield True while holding an idle lease, False if the lease file is missing."""
    try:
        lock = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        yield False
        return
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Invalid lease file.")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield True
    finally:
        os.close(lock)


def sweep_scratch(root, uid, apply):
    """Remove every stage whose lease no process holds. Callers hold the managed lease."""
    result = {"removed": [], "kept": [], "failures": []}
    device = root.stat().st_dev
    for path in sorted(root.iterdir()):
        try:
            original = path.lstat()
            if (not stat.S_ISDIR(original.st_mode) or original.st_uid != uid
                    or original.st_dev != device):
                result["kept"].append(entry(path.name, "not an operator-owned scratch directory"))
                continue
            if path.name.startswith(QUARANTINE):
                size = remove_tree(path, original, root) if apply else tree_bytes(path, device)
                result["removed"].append(entry(path.name, "interrupted removal", size))
                continue
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if not os.path.samestat(original, os.fstat(fd)):
                    continue
                with free_lease(fd, LEASE) as leased:
                    # Stages get their lease under the managed lease, so a missing one is abandoned.
                    reason = ("abandoned: no lease" if not leased
                              else "settled" if os.path.lexists(path / STATE)
                              else "abandoned: lease released without settlement")
                    size = remove_tree(path, original, root) if apply else tree_bytes(path, device)
                result["removed"].append(entry(path.name, reason, size))
            finally:
                os.close(fd)
        except BlockingIOError:
            result["kept"].append(entry(path.name, "lease held by a running producer"))
        except FileNotFoundError:
            continue
        except (OSError, ValueError) as error:
            result["failures"].append(entry(path.name, str(error)))
    return result


def sweep(home, uid, apply):
    try:
        root = managed_root(home, uid)
    except FileNotFoundError:
        return {"removed": [], "kept": [], "failures": []}
    with managed_lease(root):
        return sweep_scratch(root, uid, apply)


@contextmanager
def release_lock(apply):
    if apply:
        try:
            RELEASE_LOCK.mkdir(mode=0o700)
        except FileExistsError:
            yield False
            return
    elif os.path.lexists(RELEASE_LOCK):
        yield False
        return
    try:
        yield True
    finally:
        if apply:
            RELEASE_LOCK.rmdir()


def release_manifest(role, directory):
    try:
        raw = (directory / "grogu-release.json").read_text()
    except FileNotFoundError:
        if role == "live":
            raise ValueError("The installed release manifest is missing.")
        return None
    manifest = json.loads(raw)
    commit = manifest.get("sourceCommit") if isinstance(manifest, dict) else None
    if not isinstance(commit, str) or not RELEASE_COMMIT.fullmatch(commit):
        raise ValueError(f"The {role} release manifest has no full source commit.")
    return commit, raw


def release_commits():
    """Read the keep set: every full commit each installed release names.

    A release names its host commit in its manifest and its guest commit in the
    sealed build record. Retained releases can still use legacy worker media pins.
    """
    commits = {}
    for role, directory in RELEASE_ROLES:
        release = release_manifest(role, directory)
        if release is None:
            continue
        _, raw = release
        named = set(RELEASE_COMMIT.findall(raw))
        manifest = json.loads(raw)
        build_sha = manifest.get("guestBuildSha256")
        if build_sha is not None:
            with (directory / "guest-build.json").open("rb") as source:
                build = source.read(16 * 1024 + 1)
            if len(build) > 16 * 1024 or hashlib.sha256(build).hexdigest() != build_sha:
                raise ValueError(f"The {role} guest build differs from its release manifest.")
            revision = json.loads(build).get("sourceCommit")
            if not isinstance(revision, str) or not RELEASE_COMMIT.fullmatch(revision):
                raise ValueError(f"The {role} guest build has no full source commit.")
            named.add(revision)
        try:
            named |= set(RELEASE_COMMIT.findall((directory / MEDIA_PINS).read_text()))
        except FileNotFoundError:
            pass
        commits[role] = sorted(named)
    return commits


def media_held(path, *, directory=True):
    target = ["+D", str(path)] if directory else ["--", str(path)]
    probe = subprocess.run(["/usr/sbin/lsof", "-F", "p", *target],
                           capture_output=True, timeout=120, check=False)
    # macOS lsof can exit 1 even when it lists holders, so trust the listing, not the status.
    holders = {line[1:] for line in probe.stdout.decode().splitlines() if line.startswith("p")}
    holders.discard(str(os.getpid()))
    if holders:
        return True
    if probe.returncode in (0, 1) and not probe.stderr:
        return False
    raise ValueError("Could not establish whether a process holds the media open.")


def retire_run_media(retiring):
    failures = []
    device = HOST_DB.stat().st_dev
    for path in sorted(HOST_DB.iterdir()):
        name = path.name
        if not RUN_MEDIA.fullmatch(name):
            continue
        try:
            original = path.lstat()
            if (not stat.S_ISDIR(original.st_mode) or original.st_uid != os.geteuid()
                    or original.st_dev != device):
                raise ValueError("Media must be a root-owned directory on the host volume.")
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if not os.path.samestat(original, os.fstat(fd)):
                    continue
                with free_lease(fd, MEDIA_LEASE):
                    if not media_held(path):
                        remove_tree(path, original, retiring)
            finally:
                os.close(fd)
        except (BlockingIOError, FileNotFoundError):
            continue
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            failures.append(entry(name, str(error)))
    return failures


def resume_run_media_retirement(retiring):
    failures = []
    device = ROOT_STATE.stat().st_dev
    for path in retiring.iterdir():
        try:
            original = path.lstat()
            if (not path.name.startswith(QUARANTINE) or not stat.S_ISDIR(original.st_mode)
                    or original.st_uid != os.geteuid() or original.st_dev != device):
                raise ValueError("Unrecognized run-media retirement entry.")
            if media_held(path):
                raise ValueError("Interrupted run media is still open.")
            remove_tree(path, original, retiring)
        except FileNotFoundError:
            continue
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            failures.append(entry(path.name, str(error)))
    return failures


def read_paired_history(source):
    history = {}
    if not source or len(source) > 16_384:
        raise ValueError("Expected bounded paired completion receipts on stdin.")
    for line in source.splitlines():
        receipt = PAIRED_LIVE_RECEIPT.fullmatch(line)
        if receipt is None or receipt["host"] in history:
            raise ValueError("Incomplete or duplicate paired completion receipt.")
        datetime.strptime(receipt["at"], "%Y-%m-%dT%H:%M:%SZ")
        history[receipt["host"]] = receipt
    return history


@contextmanager
def paired_file(path, *, modes=(0o600,)):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) not in modes or info.st_nlink != 1):
            raise ValueError(f"Untrusted paired transaction file: {path.name}.")
        yield stream


def current_paired_disk():
    disk = (HOST_DB / "ai.grogu.member-worker/state/disk.img").lstat()
    if not stat.S_ISREG(disk.st_mode) or disk.st_nlink != 1 or not disk.st_ino or not disk.st_size:
        raise ValueError("The live member disk has no valid identity.")
    return disk


def paired_disk_witness(disk):
    return f"{disk.st_ino} {disk.st_size}\n".encode("ascii")


def normalized_paired_disk(witness, live_disk):
    # Growth changes length on the same inode, not the disk's custody.
    if (live_disk.st_size == WORKER_DISK_BYTES
            and witness == f"{live_disk.st_ino} {LEGACY_WORKER_DISK_BYTES}\n".encode("ascii")):
        return paired_disk_witness(live_disk)
    return witness


def read_paired_disk_witness(path, live_disk):
    with paired_file(path) as stream:
        witness = stream.read(65)
    if re.fullmatch(PAIRED_DISK.encode("ascii") + b"\n", witness):
        return normalized_paired_disk(witness, live_disk)
    # A previous release wrapper wrote a diagnostic stat line as the witness.
    prefix = f"{live_disk.st_dev}:{live_disk.st_ino}:".encode("ascii")
    if witness.startswith(prefix) and witness[len(prefix):] in (
            f"{LEGACY_WORKER_DISK_BYTES}\n".encode("ascii"), f"{live_disk.st_size}\n".encode("ascii")):
        return normalized_paired_disk(f"{live_disk.st_ino} ".encode("ascii") + witness[len(prefix):],
                                      live_disk)
    raise ValueError("Invalid paired transaction disk witness.")


def paired_installer_pins(transaction, expected=None):
    with paired_file(transaction / "install.py") as stream:
        installer = stream.read(256 * 1024 + 1)
    if len(installer) > 256 * 1024 or expected and hashlib.sha256(installer).hexdigest() != expected:
        raise ValueError("Historical installer does not match the reviewed pin.")
    names = {"MEDIA_REPLACEMENT_FROM_PINS", "PRODUCTION_PINS"}
    pins = {}
    for node in ast.parse(installer).body:
        if (isinstance(node, ast.Assign) and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Name)
                and node.targets[0].id in names):
            name = node.targets[0].id
            value = ast.literal_eval(node.value)
            if (name in pins or not isinstance(value, dict) or set(value) != COLD_INPUTS | {"kernel", "initrd"}
                    or not all(isinstance(pin, str) and re.fullmatch(r"[0-9a-f]{64}", pin)
                               for pin in value.values())):
                raise ValueError("Historical installer pin inventory is invalid.")
            pins[name] = value
    if set(pins) != names:
        raise ValueError("Historical installer pins are incomplete.")
    return pins["MEDIA_REPLACEMENT_FROM_PINS"], pins["PRODUCTION_PINS"]


def settled_paired_transaction(path):
    info = path.lstat()
    return (stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o700
            and not os.path.lexists(path / "next-input"))


def verify_historical_ingress(transaction, inputs, receipt, disk, live_disk, transactions, history):
    with paired_file(transaction / "worker-boot") as stream:
        previous_boot = stream.read(64).decode("ascii").rstrip("\n")
    if (normalized_paired_disk(receipt["disk"].encode("ascii") + b"\n", live_disk) != disk
            or not re.fullmatch(BOOT_ID, previous_boot) or previous_boot == receipt["boot"]):
        raise ValueError("Historical completion receipt does not match the disk and worker transition.")
    pins, promoted = paired_installer_pins(transaction, receipt["installer"])
    # A later operator captured the promoted boot and media as its predecessor.
    # Confirm that independent witness before trusting a legacy completion line.
    for successor in transactions.values():
        if successor == transaction or not settled_paired_transaction(successor):
            continue
        try:
            with paired_file(successor / "worker-boot") as stream:
                if stream.read(64) != receipt["boot"].encode("ascii") + b"\n":
                    continue
            if read_paired_disk_witness(successor / "disk", live_disk) != disk:
                continue
        except FileNotFoundError:
            continue
        successor_pins, _ = paired_installer_pins(successor)
        if successor_pins == promoted:
            break
    else:
        raise ValueError("No matching native successor recorded the promoted worker and media.")
    names = {path.name for path in inputs}
    expected = COLD_INPUTS
    if names != expected:
        # Native staging retains the preceding cut's changed media plus the recovery root.
        predecessors = [prior for prior in history.values()
                        if prior["boot"] == previous_boot
                        and normalized_paired_disk(prior["disk"].encode("ascii") + b"\n", live_disk) == disk
                        and prior["at"] < receipt["at"]]
        if len(predecessors) != 1:
            raise ValueError("Sparse historical ingress has no unique predecessor receipt.")
        prior = predecessors[0]
        predecessor = transactions.get(prior["host"])
        if predecessor is None or not settled_paired_transaction(predecessor):
            raise ValueError("Sparse historical ingress predecessor is not settled.")
        if read_paired_disk_witness(predecessor / "disk", live_disk) != disk:
            raise ValueError("Sparse historical ingress predecessor disk differs.")
        before, after = paired_installer_pins(predecessor, prior["installer"])
        if after != pins:
            raise ValueError("Sparse historical ingress predecessor pins differ.")
        expected = {"root.img"} | {name for name in after if before[name] != after[name]}
    if names != expected:
        raise ValueError("Historical previous-input inventory is incomplete.")
    for path in inputs:
        digest = hashlib.sha256()
        with paired_file(path) as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != pins[path.name]:
            raise ValueError(f"Historical previous input does not match its pin: {path.name}.")


def retire_paired_previous_inputs(apply, retiring, record, history):
    """Run inside release and worker custody, after protected entry is ready."""
    transactions = {match[1]: path for path in sorted(HOST_DB.iterdir())
                    if (match := COLD_PAIR.fullmatch(path.name))}
    if not transactions:
        return
    try:
        installed = {commit for commits in release_commits().values() for commit in commits}
        disk = current_paired_disk()
        expected_disk = paired_disk_witness(disk)
        device = HOST_DB.stat().st_dev
    except (OSError, ValueError) as error:
        record["failures"].append(entry("paired previous inputs", str(error)))
        return
    for commit, transaction in transactions.items():
        previous = transaction / "previous-input"
        label = f"{transaction.name}/{previous.name}"
        try:
            if not os.path.lexists(previous):
                continue
            original = previous.lstat()
            for path, info in ((transaction, transaction.lstat()), (previous, original)):
                if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                        or stat.S_IMODE(info.st_mode) != 0o700 or info.st_dev != device):
                    raise ValueError(f"Untrusted paired release directory: {path.name}.")
            if commit in installed:
                record["kept"].append(entry(label, "referenced by an installed release"))
                continue
            receipt = history.get(commit)
            if receipt is None or os.path.lexists(transaction / "next-input"):
                record["kept"].append(entry(label, "paired release settlement is not established"))
                continue
            original_disk = read_paired_disk_witness(transaction / "disk", disk)
            if original_disk != expected_disk:
                # Cold recovery can legitimately publish a replacement disk.
                record["kept"].append(entry(label, "paired transaction disk differs from live"))
                continue
            inputs = list(previous.iterdir())
            if not inputs or not {path.name for path in inputs} <= COLD_INPUTS:
                raise ValueError("Unexpected paired previous input inventory.")
            for path in inputs:
                media = path.lstat()
                if (not stat.S_ISREG(media.st_mode) or media.st_uid != os.geteuid()
                        or stat.S_IMODE(media.st_mode) != 0o600 or media.st_nlink != 1
                        or media.st_dev != device or not media.st_size):
                    raise ValueError(f"Untrusted paired previous input: {path.name}.")
            if media_held(transaction):
                record["kept"].append(entry(label, "open in a running process"))
                continue
            verify_historical_ingress(transaction, inputs, receipt, original_disk, disk, transactions, history)
            size = (remove_tree(previous, original, retiring, legacy=True)
                    if apply else tree_bytes(previous, device))
            record["removed"].append(entry(label, "settled paired previous input", size))
        except (OSError, SyntaxError, ValueError, subprocess.SubprocessError) as error:
            record["failures"].append(entry(label, str(error)))


def read_legacy_worker_aliases(source):
    if not source or len(source) > 24_576:
        raise ValueError("Expected bounded legacy worker inventory on stdin.")
    rows = json.loads(source)
    if not isinstance(rows, dict) or not 1 <= len(rows) <= 64:
        raise ValueError("Expected between 1 and 64 reviewed legacy worker aliases.")
    for name, row in rows.items():
        if not isinstance(row, list) or len(row) != 2 or type(row[0]) is not int or row[0] <= 0:
            raise ValueError(f"Invalid reviewed legacy worker inode: {name}.")
        pins = row[1]
        if LEGACY_WORKER_PAYLOAD.fullmatch(name) and isinstance(pins, dict) and pins.keys() <= LEGACY_WORKER_FILES:
            digests = pins.values()
        elif LEGACY_WORKER_INSTALLER.fullmatch(name) and isinstance(pins, str):
            digests = (pins,)
        else:
            raise ValueError(f"Invalid legacy worker alias or inventory: {name}.")
        if not all(isinstance(pin, str) and re.fullmatch(r"[a-f0-9]{64}", pin) for pin in digests):
            raise ValueError(f"Invalid legacy worker file pin: {name}.")
    return rows


def retire_legacy_worker_aliases(apply, record, aliases):
    try:
        record["releases"] = release_commits()
        disk = current_paired_disk()
    except (OSError, ValueError) as error:
        record["failures"].append(entry("legacy worker aliases", str(error)))
        return
    ready = []
    for name, (inode, pins) in sorted(aliases.items()):
        path = HOST_DB / name
        directory = isinstance(pins, dict)
        try:
            original = path.lstat()
            if (original.st_ino != inode or original.st_dev != disk.st_dev
                    or original.st_uid != os.geteuid() or original.st_mtime >= LEGACY_WORKER_CUTOFF
                    or (directory and (not stat.S_ISDIR(original.st_mode)
                                       or stat.S_IMODE(original.st_mode) != 0o700))):
                raise ValueError("Legacy worker alias differs from the reviewed historical identity.")
            if directory and {file.name for file in path.iterdir()} != pins.keys():
                raise ValueError("Legacy worker payload inventory changed.")
            files = [(path / child, pin) for child, pin in pins.items()] if directory else [(path, pins)]
            for file, pin in files:
                digest = hashlib.sha256()
                with paired_file(file, modes=(0o400, 0o600)) as stream:
                    info = os.fstat(stream.fileno())
                    if info.st_dev != disk.st_dev or not 0 < info.st_size <= 64 * 1024**2:
                        raise ValueError(f"Unexpected legacy worker file volume or size: {file.name}.")
                    for block in iter(lambda: stream.read(1024 * 1024), b""):
                        digest.update(block)
                if digest.hexdigest() != pin:
                    raise ValueError(f"Legacy worker file differs from its reviewed pin: {file.name}.")
            if media_held(path, directory=directory):
                raise ValueError("Legacy worker alias is open in a running process.")
            ready.append((path, original, directory))
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            record["failures"].append(entry(name, str(error)))
    if record["failures"]:
        return
    retiring = ROOT_STATE / "retiring"
    if apply:
        retiring.mkdir(mode=0o700, exist_ok=True)
    for path, original, directory in ready:
        try:
            current = path.lstat()
            if (not os.path.samestat(current, original)
                    or current.st_ctime_ns != original.st_ctime_ns):
                raise ValueError("Legacy worker alias changed after verification.")
            if directory:
                size = (remove_tree(path, original, retiring, legacy=True)
                        if apply else tree_bytes(path, original.st_dev))
            else:
                size = original.st_blocks * 512
                if apply:
                    if media_held(path, directory=False):
                        raise ValueError("Legacy worker installer became open.")
                    path.unlink()
            record["removed"].append(entry(path.name, "reviewed legacy worker alias", size))
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            record["failures"].append(entry(path.name, str(error)))
            break


def valid_tmp_name(name):
    return (isinstance(name, str) and name.startswith("grogu-") and len(name) > len("grogu-")
            and "/" not in name and name.isprintable())


def tmp_keeps():
    fd = os.open(ROOT_STATE / TMP_KEEPS, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o022):
            raise ValueError("Temporary scratch keep file has invalid ownership or permissions.")
        raw = source.read(65_537)
    if len(raw) > 65_536:
        raise ValueError("Temporary scratch keep list exceeds 64 KiB.")
    names = json.loads(raw)
    if not isinstance(names, list) or not all(valid_tmp_name(name) for name in names):
        raise ValueError("Invalid temporary scratch keep list.")
    return set(names)


def update_tmp_scratch(operator, action, names):
    if not all(valid_tmp_name(name) for name in names):
        raise ValueError("Use exact Grogu scratch basenames in /private/tmp.")
    operator_account(operator)
    ensure_root_state()
    with lease(ROOT_STATE / "daemon.lock", os.O_RDWR | os.O_CREAT, wait=True):
        try:
            kept = tmp_keeps()
        except FileNotFoundError:
            if action != "keep":
                raise
            kept = set()
        updated = sorted(kept.union(names) if action == "keep" else kept.difference(names))
        if len(json.dumps(updated)) > 65_536:
            raise ValueError("Temporary scratch keep list exceeds 64 KiB.")
        save(updated, TMP_KEEPS)
    print(f"Temporary scratch keep list now contains {len(updated)} names.", flush=True)


def retire_tmp_scratch(user, apply, record, *, settled):
    label = str(TMP_ROOT)
    try:
        kept = tmp_keeps()
    except FileNotFoundError:
        record["kept"].append(entry(label, "temporary scratch keep file is missing"))
        return
    except (OSError, ValueError, RecursionError) as error:
        record["failures"].append(entry(label, str(error)))
        return
    try:
        if not record.get("releases") or protected_release_pending():
            raise ValueError("Installed release custody is not established.")
        owners = {0, user.pw_uid}
        for account in ("groguProtected", QUALIFICATION_USER):
            try:
                owners.add(pwd.getpwnam(account).pw_uid)
            except KeyError:
                continue  # Paths with an unrecognized UID stay in place.
        device = ROOT_STATE.stat().st_dev
        paths = [path for path in TMP_ROOT.iterdir() if path.name == settled]
        if not paths:
            target = TMP_ROOT / settled
            if os.path.lexists(target):
                raise ValueError("The controller basename does not match the directory entry.")
            record["kept"].append(entry(str(target), "controller is already absent"))
            return
        retiring = ROOT_STATE / TMP_RETIRING
        if apply:
            if not shutil.rmtree.avoids_symlink_attacks:
                raise ValueError("This Python does not support symlink-safe directory removal.")
            retiring.mkdir(mode=0o700, exist_ok=True)
    except (OSError, ValueError) as error:
        record["failures"].append(entry(label, str(error)))
        return
    cutoff = time.time()
    for path in paths:
        if not valid_tmp_name(path.name):
            continue
        label = str(path)
        if path.name in kept:
            record["kept"].append(entry(label, "explicit release keep"))
            continue
        try:
            original = path.lstat()
            if (not stat.S_ISDIR(original.st_mode) or original.st_uid not in owners
                    or original.st_mode & 0o022 or original.st_dev != device):
                record["kept"].append(entry(label, "not a trusted Grogu scratch directory on the host volume"))
                continue
            require_idle(original, cutoff)
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if not os.path.samestat(original, os.fstat(fd)):
                    raise RecentScratch("directory changed during inspection")
                with free_lease(fd, LEASE), free_lease(fd, MEDIA_LEASE):
                    if media_held(path):
                        record["kept"].append(entry(label, "open in a running process"))
                        continue
                    size = (remove_tree(path, original, retiring, legacy=True, idle_before=cutoff)
                            if apply else tree_bytes(path, device, idle_before=cutoff))
            finally:
                os.close(fd)
            record["removed"].append(entry(label, "settled release controller", size))
        except RecentScratch as error:
            record["kept"].append(entry(label, str(error)))
        except BlockingIOError:
            record["kept"].append(entry(label, "lease held by a running producer"))
        except FileNotFoundError:
            if os.path.lexists(path):
                record["failures"].append(entry(label, "directory changed during inspection"))
            else:
                record["kept"].append(entry(label, "controller is already absent"))
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            record["failures"].append(entry(label, str(error)))


def cleanup(user, apply, *, history=None, worker_aliases=None, settled_controller=None):
    """Run an explicitly named historical closeout. Return one telemetry record."""
    if sum(scope is not None for scope in (history, worker_aliases, settled_controller)) != 1:
        raise ValueError("Closeout requires one exact historical scope.")
    home = Path(user.pw_dir)
    record = {"at": int(time.time()), "apply": apply, "freeBefore": shutil.disk_usage(home).free,
              "removed": [], "kept": [], "failures": [], "unmanaged": []}
    with release_lock(apply) as acquired, cleanup_admission(apply and acquired) as reason:
        if not acquired:
            record["deferred"] = "protected release lock is held"
        elif reason:
            record["deferred"] = reason
        elif history is not None:
            retiring = ROOT_STATE / "retiring"
            retiring.mkdir(mode=0o700, exist_ok=True)
            retire_paired_previous_inputs(apply, retiring, record, history)
        elif worker_aliases is not None:
            retire_legacy_worker_aliases(apply, record, worker_aliases)
        else:
            record["releases"] = release_commits()
            retire_tmp_scratch(user, apply, record, settled=settled_controller)
    record["logicalBytes"] = sum(item.get("bytes", 0) for item in record["removed"])
    record["freeAfter"] = shutil.disk_usage(home).free
    # APFS clones share blocks, so removed sizes can far exceed the space actually returned.
    record["freedBytes"] = record["freeAfter"] - record["freeBefore"]
    record["buildFloor"] = BUILD_FLOOR
    return record


@contextmanager
def cleanup_admission(apply):
    if not apply:
        yield None
        return
    if protected_release_pending():
        yield "protected release is unsettled"
        return
    with ExitStack() as held:
        worker = HOST_DB / "ai.grogu.member-worker"
        try:
            fd = held.enter_context(lease(worker.with_name(worker.name + ".lock"), os.O_RDONLY))
        except BlockingIOError:
            yield "worker installer or recovery holds custody"
            return
        except (OSError, ValueError):
            yield "worker recovery custody is unavailable"
            return
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
            yield "worker recovery custody is invalid"
            return
        try:
            inhibited = worker_restart_inhibited(worker.name)
        except (OSError, ValueError, subprocess.SubprocessError):
            yield "worker launchd state is unavailable"
            return
        if inhibited:
            yield "worker restart is inhibited"
            return
        if any(os.path.lexists(worker / name) for name in
               (".cold-paired-host", ".paired-host", ".disk-recovery",
                ".payload-media-next", ".guest-media-start")):
            yield "worker recovery is unsettled"
            return
        try:
            ready = protected_entry_ready()
        except (OSError, http.client.HTTPException):
            ready = False
        if not ready:
            yield "protected entry is not ready"
            return
        # The installer verifies the pin before publishing this root-only file.
        try:
            root = (worker / "recovery-root.img").lstat()
        except OSError:
            yield "verified worker recovery image is unavailable"
            return
        if (not stat.S_ISREG(root.st_mode) or root.st_uid != os.geteuid()
                or stat.S_IMODE(root.st_mode) != 0o400 or root.st_nlink != 1 or not root.st_size):
            yield "worker recovery image custody is invalid"
            return
        yield None


def worker_restart_inhibited(label):
    output = subprocess.check_output(
        ["/bin/launchctl", "print-disabled", "system"], timeout=5).strip()
    if not output.startswith(b"disabled services = {") or not output.endswith(b"}"):
        raise ValueError("Invalid launchd persistent service state.")
    matches = re.findall(rb'^[ \t]*"' + re.escape(label.encode()) + rb'"[ \t]*=>[ \t]*(.*)$',
                         output, re.MULTILINE)
    if matches not in ([], [b"enabled"], [b"disabled"]):
        raise ValueError("Invalid worker launchd state.")
    return matches == [b"disabled"]


def measure_spotlight_index(record):
    try:
        if not stat.S_ISDIR(SPOTLIGHT_INDEX.lstat().st_mode):
            raise ValueError("Spotlight index is not a directory")
        result = subprocess.run(
            ["/usr/bin/du", "-skx", str(SPOTLIGHT_INDEX)],
            capture_output=True, text=True, check=True, timeout=60,
        )
        blocks = int(result.stdout.partition("\t")[0])
        if blocks < 0:
            raise ValueError("invalid Spotlight index size")
        record["spotlightIndexEstimateBytes"] = blocks * 1024
    except FileNotFoundError as error:
        if error.filename == str(SPOTLIGHT_INDEX):
            record["spotlightIndexEstimateBytes"] = 0
        else:
            record["spotlightIndexEstimateError"] = str(error)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        record["spotlightIndexEstimateError"] = str(error)


def publish(record):
    if record["freeAfter"] < CLEANUP_FLOOR:
        measure_spotlight_index(record)
    line = json.dumps(record, sort_keys=True) + "\n"
    fd = os.open(TELEMETRY, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "r+") as stream:
        if os.fstat(fd).st_size > TELEMETRY_LIMIT:
            kept = stream.read().splitlines(keepends=True)
            stream.truncate(0)
            stream.write("".join(kept[len(kept) // 2:]))
        stream.write(line)
    print(f"Host storage: freed {record['freedBytes']} bytes (removed {record['logicalBytes']} "
          f"logical bytes), removed {len(record['removed'])}, "
          f"kept {len(record['kept'])}, failures {len(record['failures'])}, "
          f"free {record['freeBefore']} -> {record['freeAfter']}.", flush=True)
    if "spotlightIndexEstimateBytes" in record:
        estimate = f"{record['spotlightIndexEstimateBytes']} bytes"
    elif "spotlightIndexEstimateError" in record:
        estimate = f"unavailable ({record['spotlightIndexEstimateError']})"
    else:
        estimate = "not sampled above the cleanup floor"
    print(f"Host disk: {record['freeAfter']} bytes free; Spotlight index estimate: {estimate}.",
          flush=True)
    for failure in record["failures"]:
        print(f"Host storage cleanup failure: {failure['path']}: {failure['reason']}",
              file=sys.stderr, flush=True)
    if "deferred" in record:
        print(f"Host storage cleanup deferred: {record['deferred']}.", flush=True)


def save(receipt, filename="state.json"):
    staging = ROOT_STATE / Path(filename).with_suffix(".next")
    with staging.open("w") as output:
        json.dump(receipt, output)
        output.flush()
        os.fsync(output.fileno())
    staging.replace(ROOT_STATE / filename)
    sync_directory(ROOT_STATE)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def as_user(user, args, *, timeout):
    return subprocess.run(
        args, user=user.pw_uid, group=user.pw_gid, extra_groups=[], cwd=user.pw_dir,
        env={"HOME": user.pw_dir, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, check=True, timeout=timeout,
    ).stdout


def cached_tools(home):
    tools = home / ".local/share/grogu-runtime/tools"
    for relative, expected in CACHE_TOOLS:
        path = tools / relative
        if (not path.is_file() or path.resolve() != path
                or path.stat().st_uid != os.getuid() or not os.access(path, os.X_OK)):
            raise ValueError(f"Invalid host cache tool: {relative}.")
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise ValueError(f"Host cache tool hash changed: {relative}.")
        yield str(path)


def protected_release_pending():
    releases = PROTECTED / "releases"
    return os.path.lexists(HOST_DB / "ai.grogu.release/receipt.json") or any(os.path.lexists(releases / name)
               for name in ("generation.json", "candidate", "candidate.tar", "preflight-home",
                            "displaced", "forward-displaced", "failed-candidate.tar"))


def protected_entry_ready():
    connection = http.client.HTTPConnection("127.0.0.1", 19789, timeout=5)
    try:
        connection.request("GET", "/api/protected/v1/service-status")
        response = connection.getresponse()
        return response.status == 200 and response.read(64) == b'{"status":"ready"}'
    finally:
        connection.close()


def operator_account(operator):
    user = pwd.getpwnam(operator)
    home = Path(user.pw_dir)
    if (user.pw_uid == 0 or home.parent != Path("/Users") or home == PROTECTED
            or home.resolve(strict=True) != home or home.stat().st_uid != user.pw_uid):
        raise ValueError("The operator must own a canonical home directory under /Users.")
    return user


def ensure_root_state():
    ROOT_STATE.mkdir(mode=0o700, exist_ok=True)
    if ROOT_STATE.is_symlink() or not ROOT_STATE.is_dir():
        raise ValueError("Invalid cleanup state directory.")
    info = ROOT_STATE.stat()
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Cleanup state must be root-owned and private.")


def closeout_paired(operator, history):
    user = operator_account(operator)
    ensure_root_state()
    with lease(ROOT_STATE / "daemon.lock", os.O_RDWR | os.O_CREAT, wait=True):
        record = cleanup(user, True, history=history)
        record["mode"] = "closeout-paired"
        if "deferred" in record:
            record["failures"].append(entry("historical paired closeout", record["deferred"]))
        if record["freeAfter"] < BUILD_FLOOR:
            record["failures"].append(entry("release build floor", (
                f"free space {record['freeAfter'] // 1024:,} KiB is below "
                f"{BUILD_FLOOR // 1024:,} KiB after closeout")))
        for commit in history:
            label = f"grogu-cold-{commit}/previous-input"
            if not any(item["path"] == label for item in record["removed"]):
                kept = next((item["reason"] for item in record["kept"] if item["path"] == label), None)
                if kept is not None:
                    record["failures"].append(entry(label, f"not retired: {kept}"))
                elif not any(item["path"] == label for item in record["failures"]):
                    print(f"{label}: no retained ingress found.")
        publish(record)
        if record["failures"]:
            raise SystemExit(1)


def closeout_controller(operator, name):
    if not valid_tmp_name(name):
        raise ValueError("Use an exact Grogu scratch basename in /private/tmp.")
    user = operator_account(operator)
    ensure_root_state()
    with lease(ROOT_STATE / "daemon.lock", os.O_RDWR | os.O_CREAT, wait=True):
        record = cleanup(user, True, settled_controller=name)
        record["mode"] = "closeout-controller"
        publish(record)
    retained = [item for item in record["kept"] if item["reason"] != "controller is already absent"]
    if "deferred" in record or record["failures"] or retained:
        for item in retained:
            print(f"Release controller retained: {item['path']}: {item['reason']}", file=sys.stderr)
        raise SystemExit(1)


def closeout_legacy_worker(operator, aliases, *, apply):
    user = operator_account(operator)
    if not apply:
        record = cleanup(user, False, worker_aliases=aliases)
        print(json.dumps(record, sort_keys=True))
        if record["failures"] or "deferred" in record:
            raise SystemExit(1)
        return
    ensure_root_state()
    with lease(ROOT_STATE / "daemon.lock", os.O_RDWR | os.O_CREAT, wait=True):
        record = cleanup(user, True, worker_aliases=aliases)
        record["mode"] = "closeout-legacy-worker"
        if "deferred" in record:
            record["failures"].append(entry("legacy worker aliases", record["deferred"]))
        publish(record)
        if record["failures"]:
            raise SystemExit(1)


def sample_host_space(operator):
    user = operator_account(operator)
    ensure_root_state()
    with lease(ROOT_STATE / "host-health.lock", os.O_RDWR | os.O_CREAT):
        state = ROOT_STATE / "state.json"
        receipt = json.loads(state.read_text()) if state.exists() else {}
        receipt.setdefault("sent", [])
        free = shutil.disk_usage(Path(user.pw_dir)).free
        quarantined = os.path.lexists(HOST_DB / LIVE_MEDIA[0] / ".quarantined-disk" / "disk.img")
        try:
            failed = not host_alerts(receipt, free, quarantined=quarantined)
        except OSError as error:
            print(f"Host storage alert state was not saved: {error}", file=sys.stderr, flush=True)
            failed = True
        try:
            collect_worker_faults(receipt)
        except (subprocess.SubprocessError, OSError, ValueError, KeyError) as error:
            print(f"Worker fault telemetry handoff failed: {error}", file=sys.stderr, flush=True)
            failed = True
        try:
            if not worker_alerts(receipt):
                failed = True
        except (subprocess.SubprocessError, OSError, ValueError, KeyError) as error:
            print(f"Worker disk pressure check failed: {error}", file=sys.stderr, flush=True)
            failed = True
        if failed:
            raise SystemExit(1)


def host_alerts(receipt, free, *, quarantined=False):
    sent = set(receipt["sent"])
    due = [20] if free < 20 * GIB and 20 not in sent else []
    now = int(time.time())
    legacy = "warningSince" not in receipt
    if legacy:
        sent.discard(30)
    since = receipt.get("warningSince")
    if free >= 30 * GIB:
        sent.discard(20)
        pending = None
    elif 30 in sent:
        pending = None
    else:
        pending = since if type(since) is int and 0 < since <= now else now
    if free >= WARNING_RECOVERY:
        sent.discard(30)
    if pending is not None and now - pending >= WARNING_DELAY:
        due.append(30)
    if legacy:
        save({**receipt, "sent": sorted(sent), "warningSince": pending})
        receipt.update(sent=sorted(sent), warningSince=pending)
    elif pending != since:
        save({**receipt, "warningSince": pending})
        receipt["warningSince"] = pending
    return alert(receipt, sent, due, quarantined=quarantined)


WORKER_STORAGE_FAULTS = (
    "image-open-io", "image-unlink-io", "block-io", "buffer-io", "ext4-error", "journal-abort",
)


def collect_worker_faults(receipt):
    disk = HOST_DB / LIVE_MEDIA[0] / "state" / "disk.img"
    try:
        current_paired_disk()
    except FileNotFoundError:
        return
    attrs = subprocess.check_output(["/usr/bin/xattr", "-s", str(disk)], timeout=5).splitlines()
    for category in (None, *WORKER_STORAGE_FAULTS):
        name = WORKER_ATTR_PREFIX + ("last-panic" if category is None else "last-storage-" + category)
        if name.encode("ascii") not in attrs:
            continue
        raw = bytes.fromhex(subprocess.check_output(
            ["/usr/bin/xattr", "-spx", name, str(disk)], timeout=5).decode("ascii"))
        publish_worker_fault(receipt, raw, category)


def publish_worker_fault(receipt, raw, category):
    match = re.fullmatch(rb"v1:[0-9a-fA-F-]{36}:([1-9][0-9]{0,12}):([a-z0-9-]{1,32})", raw)
    if not match or (category is not None and match[2].decode("ascii") != category):
        raise ValueError("Invalid worker fault receipt.")
    seconds = int(match[1])
    now = int(time.time())
    if seconds > now or seconds < now - 90 * 86_400:
        return
    identity = str(uuid.uuid5(uuid.NAMESPACE_OID, raw.decode("ascii")))
    previous = (receipt.get("workerPanicReceipt") if category is None
                else receipt.get("workerStorageReceipts", {}).get(category))
    if previous == identity:
        return
    service = pwd.getpwnam("groguProtected")
    action = "record-worker-panic" if category is None else "record-worker-storage-fault"
    as_user(service, ["/Library/PrivilegedHelperTools/ai.grogu.protected-maintain",
                      "run", action, identity, str(seconds * 1000),
                      match[2].decode("ascii")], timeout=20)
    if category is None:
        next_receipt = {**receipt, "workerPanicReceipt": identity}
    else:
        recorded = {**receipt.get("workerStorageReceipts", {}), category: identity}
        next_receipt = {**receipt, "workerStorageReceipts": recorded}
    save(next_receipt)
    receipt.update(next_receipt)


def worker_alerts(receipt):
    service = pwd.getpwnam("groguProtected")
    sample = as_user(service, ["/Library/PrivilegedHelperTools/ai.grogu.protected-maintain",
                               "run", "worker-storage-sample"], timeout=20).strip()
    if sample == b"unavailable":
        return True
    levels = {b"normal": [], b"warning": ["warning"], b"critical": ["critical"]}
    if sample not in levels:
        raise ValueError("Invalid worker disk pressure sample.")
    sent = set(receipt.get("workerSent", [])) if sample != b"normal" else set()
    return alert(receipt, sent, [] if sent else levels[sample], worker=True)


def alert(receipt, sent, due, *, worker=False, quarantined=False):
    key = "workerSent" if worker else "sent"
    action = "worker-storage-alert" if worker else "host-storage-alert"
    ok = True
    if receipt.get(key, []) != sorted(sent):
        save({**receipt, key: sorted(sent)})
        receipt[key] = sorted(sent)
    for threshold in due:
        # Claim the threshold durably before dispatch. The transport result may be uncertain.
        sent.add(threshold)
        save({**receipt, key: sorted(sent)})
        receipt[key] = sorted(sent)
        try:
            service = pwd.getpwnam("groguProtected")
            as_user(service, ["/Library/PrivilegedHelperTools/ai.grogu.protected-maintain",
                              "run", action, str(threshold),
                              *(["quarantined"] if quarantined and not worker else [])], timeout=45)
        except (subprocess.SubprocessError, OSError, KeyError) as error:
            label = f"Worker disk {threshold}" if worker else f"Host storage {threshold} GiB"
            reason = ("timeout" if isinstance(error, subprocess.TimeoutExpired)
                      else "maintenance-exit" if isinstance(error, subprocess.CalledProcessError)
                      else "maintenance-unavailable")
            print(json.dumps({"event": "storage-alert-push", "phase": "maintenance-dispatch",
                              "action": action, "threshold": threshold, "reason": reason,
                              "httpStatus": None}), file=sys.stderr, flush=True)
            print(f"{label} push failed; not retried.",
                  file=sys.stderr, flush=True)
            ok = False
    return ok


def cache_lease(home, *, shared=False):
    return lease(home / ".grogu-package-cache-lease", os.O_RDWR | os.O_CREAT, shared=shared)


def prune_operator_caches(home):
    with cache_lease(home):
        node, npm, pnpm = cached_tools(home)
        for command in ([pnpm, "store", "prune"], [pnpm, "cache", "prune"],
                        [node, npm, "cache", "verify"]):
            subprocess.run(command, check=True, timeout=550, stdout=subprocess.DEVNULL)


def supervise(command, env, lock):
    """Run a producer and stop it before returning, even when this helper is signalled."""
    child = subprocess.Popen(command, env=env, pass_fds=(lock,))
    try:
        return child.wait()
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=60)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def require_floor(path, label, *, floor=BUILD_FLOOR):
    free = shutil.disk_usage(path).free
    if free < floor:
        print(f"{label} refused: free space {free // 1024:,} KiB is below the build floor "
              f"{floor // 1024:,} KiB after cleanup. Finish any open builds or proofs, "
              "or free space owned by this operation before retrying.",
              file=sys.stderr, flush=True)
        return False
    return True


def run_stage(home, kind, command, *, revision=None):
    if kind == "release" and (revision is None or not re.fullmatch(r"[a-f0-9]{40}", revision)):
        raise ValueError("A release stage requires a full reviewed revision.")
    uid = os.getuid()
    root = managed_root(home, uid, create=True)
    prefix = f"release-{revision}" if kind == "release" else kind if kind in P0_KINDS else f"grogu-{kind}"
    with managed_lease(root):
        for item in sweep_scratch(root, uid, True)["failures"]:
            print(f"Scratch not removed: {item['path']}: {item['reason']}", file=sys.stderr)
        # Match the release controller's 8 GiB allowance above its 32 GiB floor.
        if not require_floor(home, "Stage", floor=RELEASE_BUILD_FLOOR if kind == "release" else BUILD_FLOOR):
            return 75
        stage = Path(tempfile.mkdtemp(prefix=f"{prefix}-", dir=root))
        lock_context = lease(stage / LEASE, os.O_RDWR | os.O_CREAT | os.O_EXCL)
        lock = lock_context.__enter__()
    print(f"Host scratch: {stage}", flush=True)
    try:
        return supervise(command, {**os.environ, "GROGU_STAGE": str(stage)}, lock)
    finally:
        # Settle on every outcome; the lease records custody until the producer exits.
        (stage / STATE).touch()
        lock_context.__exit__(None, None, None)
        with managed_lease(root):
            removed = sweep_scratch(root, uid, True)
        if any(item["path"] == stage.name for item in removed["removed"]):
            print("Host scratch removed.", flush=True)
        else:
            print("Host scratch settled; the next stage for this account retries removal.",
                  file=sys.stderr, flush=True)


def run_media(revision, command):
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Run media requires a full reviewed revision.")
    ROOT_STATE.mkdir(mode=0o700, exist_ok=True)
    state = ROOT_STATE.lstat()
    if (not stat.S_ISDIR(state.st_mode) or state.st_uid != os.geteuid()
            or stat.S_IMODE(state.st_mode) != 0o700):
        raise ValueError("Invalid cleanup state directory.")
    # Publish the directory and its held lease under the same lock as retirement.
    retiring = ROOT_STATE / "run-media-retiring"
    guard = ROOT_STATE / "daemon.lock"
    with ExitStack() as custody:
        with lease(guard, os.O_RDWR | os.O_CREAT, wait=True):
            retiring.mkdir(mode=0o700, exist_ok=True)
            with release_lock(True) as acquired, cleanup_admission(acquired) as reason:
                reason = "protected release lock is held" if not acquired else reason
                if reason:
                    print(f"Abandoned run media retained: {reason}.", file=sys.stderr, flush=True)
                else:
                    for failure in resume_run_media_retirement(retiring) + retire_run_media(retiring):
                        print(f"Run media not removed: {failure['path']}: {failure['reason']}",
                              file=sys.stderr, flush=True)
            if not require_floor(HOST_DB, "Media run"):
                return 75
            media = Path(tempfile.mkdtemp(prefix=f"ai.grogu.media-{revision}-", dir=HOST_DB))
            lock = custody.enter_context(lease(media / MEDIA_LEASE,
                                               os.O_RDWR | os.O_CREAT | os.O_EXCL))
        print(f"Host media: {media}", flush=True)
        try:
            return supervise(command, {**os.environ, "GROGU_MEDIA": str(media)}, lock)
        finally:
            try:
                with lease(guard, os.O_RDWR, wait=True):
                    if media_held(media):
                        raise ValueError("a process still holds the media open")
                    remove_tree(media, media.lstat(), retiring)
                print("Host media removed.", flush=True)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f"Host media retained until the next media run: {error}",
                      file=sys.stderr, flush=True)


def main(args):
    root = os.geteuid() == 0
    if len(args) == 2 and args[0] == "check-release-space":
        if not require_floor(Path(args[1]), "Backend build", floor=RELEASE_BUILD_FLOOR):
            raise SystemExit(75)
    elif args == ["paired-disk-witness"]:
        try:
            print(paired_disk_witness(current_paired_disk()).decode("ascii"), end="")
        except (OSError, ValueError) as error:
            raise SystemExit(f"Cannot read the paired disk witness: {error}") from None
    elif len(args) == 2 and args[0] == "sample" and root:
        sample_host_space(args[1])
    elif len(args) == 2 and args[0] == "setup" and root:
        operator_account(args[1])
        subprocess.run(["/usr/bin/mdutil", "-i", "off", str(DATA_VOLUME)], check=True, timeout=30)
        # A store left from before indexing was disabled keeps its disk space until erased.
        if SPOTLIGHT_INDEX.is_dir() and not SPOTLIGHT_INDEX.is_symlink():
            subprocess.run(["/usr/bin/mdutil", "-X", str(DATA_VOLUME)], check=True, timeout=300)
    elif len(args) == 2 and args[0] == "closeout-paired" and root:
        signal.signal(signal.SIGTERM, terminate)
        try:
            history = read_paired_history(sys.stdin.read(16_385))
        except ValueError as error:
            raise SystemExit(f"Historical paired closeout refused: {error}") from None
        closeout_paired(args[1], history)
    elif len(args) == 3 and args[0] == "closeout-controller" and root:
        signal.signal(signal.SIGTERM, terminate)
        try:
            closeout_controller(args[1], args[2])
        except (OSError, ValueError) as error:
            raise SystemExit(f"Release controller closeout refused: {error}") from None
    elif len(args) == 3 and args[0] == "closeout-legacy-worker" and args[2] in ("preview", "apply") and root:
        signal.signal(signal.SIGTERM, terminate)
        try:
            aliases = read_legacy_worker_aliases(sys.stdin.read(24_577))
        except (ValueError, RecursionError) as error:
            raise SystemExit(f"Legacy worker closeout refused: {error}") from None
        closeout_legacy_worker(args[1], aliases, apply=args[2] == "apply")
    elif (len(args) >= 3 and args[0] == "tmp-scratch" and root
          and (args[2] == "keep" or args[2] == "unkeep" and len(args) >= 4)):
        try:
            update_tmp_scratch(args[1], args[2], args[3:])
        except (OSError, ValueError, RecursionError) as error:
            raise SystemExit(f"Temporary scratch update refused: {error}") from None
    elif len(args) > 2 and args[0] == "media" and root:
        for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(signum, terminate)
        code = run_media(args[1], args[2:])
        raise SystemExit(code if code >= 0 else 128 - code)
    elif len(args) == 2 and args[0] == "sweep" and args[1] in ("apply", "preview") and not root:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        print(json.dumps(sweep(home, os.getuid(), args[1] == "apply")))
    elif args in (["prune"], ["cache-check"]) and not root:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        if args == ["cache-check"]:
            tuple(cached_tools(home))
        else:
            prune_operator_caches(home)
    elif len(args) > 1 and args[0] == "cache-use" and not root:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        if shutil.disk_usage(home).free < RELEASE_BUILD_FLOOR:
            try:
                prune_operator_caches(home)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f"Operator cache prune deferred: {error}. The build floor still applies.",
                      file=sys.stderr, flush=True)
        with cache_lease(home, shared=True) as lock:
            result = subprocess.call(args[1:], pass_fds=(lock,))
            raise SystemExit(result if result >= 0 else 128 - result)
    elif (len(args) > 2 and args[0] == "stage"
          and args[1] in ("stage", "build", "soak", "proof", "release", *P0_KINDS) and not root):
        for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(signum, terminate)
        release = args[1] == "release"
        command = args[3:] if release else args[2:]
        if not command:
            raise SystemExit("The stage command is required.")
        code = run_stage(Path(pwd.getpwuid(os.getuid()).pw_dir), args[1], command,
                         revision=args[2] if release else None)
        raise SystemExit(code if code >= 0 else 128 - code)
    else:
        raise SystemExit("Use setup|sample|closeout-paired with the operator account as root, "
                         "closeout-legacy-worker OPERATOR preview|apply, "
                         "closeout-controller OPERATOR BASENAME, "
                         "tmp-scratch OPERATOR keep [BASENAME ...] | unkeep BASENAME ..., "
                         "paired-disk-witness, or check-release-space STAGE.")


def terminate(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    main(sys.argv[1:])
