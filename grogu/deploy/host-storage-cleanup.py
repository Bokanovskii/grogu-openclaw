"""Clean only producer-settled scratch. Run the scheduled driver as root."""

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
from contextlib import contextmanager
from pathlib import Path


GIB = 1024**3
DAY = 86400
CLEANUP_FLOOR = 34 * GIB
EARLY_SWEEP_INTERVAL = 3600
STATE = ".grogu-scratch-settled"
LEASE = ".grogu-scratch-lease"
MANAGED = ".grogu-release-scratch"
RELEASE_STAGE = re.compile(r"release-([a-f0-9]{40})-[A-Za-z0-9_]{8}")
RELEASE_GENERATIONS = 3
WORKER_BOOT_TEMPLATE_SHA256 = "798ed3718b55590241cd1fd609d028cf50d58df513d832e46733d941f87641b4"
WORKER_BOOT_TEMPLATE_BYTES = 2076180480
P0_KINDS = ("p0-builder", "p0-overlay", "p0-qualify")
PATTERN = re.compile(
    r"grogu-(?:stage|build|soak|proof)-[A-Za-z0-9_]{8}"
    r"|grogu-(?:(?:forward|resident|auth|warm|combined|entry-timing)-[0-9a-f]{8}"
    r"|(?:admission-soak|elastic-soak|parity865|warm864(?:-proof)?)\.[A-Za-z0-9]{8}"
    r"|(?:release-[0-9a-f]{8}|unmeasured-888)\.[A-Za-z0-9]{8})"
    r"|(?:" + "|".join(P0_KINDS) + r")-[A-Za-z0-9_]{8}"
)
ROOT_STATE = Path("/private/var/db/ai.grogu.host-storage")
HOST_DB = ROOT_STATE.parent
LIVE_IMAGE = "ai.grogu.member-worker/state/disk.img"
IMAGE_STAGE = re.compile(
    r"ai\.grogu\.(?:retained-proof|p0|member-worker-recovery|haiku-cutover)-[a-z0-9-]+"
)
RETIRED_PAYLOAD = re.compile(
    r"ai\.grogu\.member-worker-payload\.[a-z0-9-]+-"
    r"(?:prior|reverse(?:[.-]used)?|displaced|recovery-saved|rollback)"
)
RETIRED_BOOT_MEDIA = re.compile(
    r"ai\.grogu\.(?:aiare-timeout-[0-9a-f]{8}/predecessor-input"
    r"|member-worker-cap-[0-9a-f]{8}/(?:predecessor|displaced-input)"
    r"|matched-[0-9a-f]{8}-measurement/(?:baseline|measure)/(?:old|next))/(?:control|seed)\.iso"
)
IMAGE_FILE = re.compile(r"[A-Za-z0-9_-]+\.(?:img|iso|raw|qcow2|vmdk|dmg)")
IMAGE_RECEIPT = re.compile(r"[0-9a-f]{64}\.json")
IMAGE_BATCH = 4
PROTECTED = Path("/Users/groguProtected")
PINS = (PROTECTED / "service", PROTECTED / "releases/previous", PROTECTED / "releases/candidate")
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
def lease(path, flags, mode=0o600, *, shared=False, dir_fd=None):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, mode, dir_fd=dir_fd)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Invalid lease file.")
        fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def has_custody(name):
    name = name.lower()
    return (
        name.endswith((".lock", ".sock", ".img", ".dmg", ".qcow2", ".vmdk", ".raw",
                       ".sparseimage", ".sparsebundle"))
        or name.startswith(("recovery", "failed", "retained", "custody"))
    )


def disposable_boot_template(relative, fd, info, *, release):
    directory = relative.parent
    if directory.parts[:1] == ("work",):
        directory = Path(*directory.parts[1:])
    allowed = {"runtime", "qualified-runtime", "measurement-inputs/baseline"}
    if release:
        allowed.add("final-service")
    if (directory.as_posix() not in allowed or relative.name != "root.img"
            or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_size != WORKER_BOOT_TEMPLATE_BYTES):
        return False
    with os.fdopen(os.open("root.img", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                           dir_fd=fd), "rb") as stream:
        if image_version(os.fstat(stream.fileno())) != image_version(info):
            return False
        digest = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
        return (digest.hexdigest() == WORKER_BOOT_TEMPLATE_SHA256
                and image_version(os.fstat(stream.fileno())) == image_version(info))


def disposable_tree(path, device, *, managed=False, release=False):
    def fail(error):
        raise error

    for directory, dirs, files, fd in os.fwalk(path, onerror=fail, follow_symlinks=False):
        for name in dirs + files:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if (
                info.st_dev != device
                or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)
                        or stat.S_ISLNK(info.st_mode))
                or (has_custody(name) and not (
                    managed and name == "root.img" and disposable_boot_template(
                        (Path(directory) / name).relative_to(path), fd, info, release=release)
                ))
            ):
                return False
    return True


def remove_stage(path, original, *, managed=False, release=False):
    hold = Path(tempfile.mkdtemp(prefix=".grogu-scratch-quarantine-", dir=path.parent))
    moved = hold / "stage"
    try:
        path.rename(moved)
        if not os.path.samestat(original, moved.lstat()) or not disposable_tree(
            moved, original.st_dev, managed=managed, release=release
        ):
            raise ValueError("Scratch changed during handoff.")
        shutil.rmtree(moved)
    finally:
        if os.path.lexists(moved):
            print(f"Scratch requires manual recovery: {moved}", file=sys.stderr, flush=True)
        else:
            hold.rmdir()


def sweep_tree(home, uid, now, pins, apply, *, stale_releases=(), managed=False):
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("This Python does not support symlink-safe directory removal.")
    stale_releases = set(stale_releases)
    removed = 0
    for path in home.iterdir():
        if path not in stale_releases and not PATTERN.fullmatch(path.name):
            continue
        try:
            original = path.lstat()
            stale = path in stale_releases
            release = managed and RELEASE_STAGE.fullmatch(path.name) is not None
            if (not stat.S_ISDIR(original.st_mode) or original.st_uid != uid
                    or original.st_dev != home.stat().st_dev
                    or (not stale and now - original.st_mtime < DAY)):
                continue
            if any(pin == path or path in pin.parents or pin in path.parents for pin in pins):
                continue
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if not os.path.samestat(original, os.fstat(fd)):
                    continue
                with lease(LEASE, os.O_RDONLY, dir_fd=fd) as lock:
                    mark = os.stat(STATE, dir_fd=fd, follow_symlinks=False)
                    if (
                        os.fstat(lock).st_uid != uid
                        or mark.st_uid != uid or mark.st_nlink != 1
                        or not stat.S_ISREG(mark.st_mode) or mark.st_size != 0
                        or (not stale and now - mark.st_mtime < DAY)
                        or not disposable_tree(path, original.st_dev, managed=managed, release=release)
                        or not os.path.samestat(original, path.lstat())
                    ):
                        continue
                    if apply:
                        remove_stage(path, original, managed=managed, release=release)
                    removed += 1
            finally:
                os.close(fd)
        except (FileNotFoundError, NotADirectoryError, BlockingIOError):
            continue
        except (OSError, ValueError) as error:
            if isinstance(error, OSError) and error.errno not in (errno.ELOOP, errno.EACCES, errno.EPERM):
                raise
            print(f"Retained scratch with invalid lease or custody: {path.name}.",
                  file=sys.stderr, flush=True)
    return removed


def managed_root(home, uid, *, create=False):
    root = home / MANAGED
    if create:
        root.mkdir(mode=0o700, exist_ok=True)
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != uid
            or info.st_dev != home.stat().st_dev or stat.S_IMODE(info.st_mode) != 0o700):
        raise ValueError("Managed scratch must be a private directory owned by the operator.")
    return root


def stale_release_stages(root, uid):
    completed = []
    for path in root.iterdir():
        match = RELEASE_STAGE.fullmatch(path.name)
        if not match:
            continue
        try:
            folder = path.lstat()
            if not stat.S_ISDIR(folder.st_mode) or folder.st_uid != uid:
                continue
            receipt = (path / STATE).lstat()
            if (stat.S_ISREG(receipt.st_mode) and receipt.st_uid == uid
                    and receipt.st_nlink == 1 and receipt.st_size == 0):
                completed.append((receipt.st_mtime_ns, path.name, match[1], path))
        except FileNotFoundError:
            continue
    revisions = set()
    stale = []
    for _, _, revision, path in sorted(completed, reverse=True):
        if revision in revisions or len(revisions) >= RELEASE_GENERATIONS:
            stale.append(path)
        else:
            revisions.add(revision)
    return stale


@contextmanager
def managed_lease(root):
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def sweep_managed(root, uid, now, pins, apply, *, finish_release=False):
    stale = stale_release_stages(root, uid)
    removed = sweep_tree(root, uid, now, pins, apply, stale_releases=stale, managed=True)
    if finish_release and any(os.path.lexists(path) for path in stale):
        raise ValueError("Closed releases remain outside the scratch retention limit.")
    return removed


def sweep(home, uid, now, pins, apply):
    try:
        root = managed_root(home, uid)
    except FileNotFoundError:
        root = None
    removed = sweep_tree(home, uid, now, pins, apply)
    if root is not None:
        with managed_lease(root):
            removed += sweep_managed(root, uid, now, pins, apply)
    return removed


def tiers(free, sent):
    if free >= 30 * GIB:
        return set(), []
    due = [threshold for threshold in (30, 20) if free < threshold * GIB and threshold not in sent]
    return sent, due


def save(receipt):
    staging = ROOT_STATE / "state.next"
    with staging.open("w") as output:
        json.dump(receipt, output)
        output.flush()
        os.fsync(output.fileno())
    staging.replace(ROOT_STATE / "state.json")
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
            raise ValueError(f"Invalid GroguBot cache tool: {relative}.")
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise ValueError(f"GroguBot cache tool hash changed: {relative}.")
        yield str(path)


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


def custody_directory(path):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022
            or path.resolve(strict=True) != path):
        raise ValueError("Invalid image custody directory.")


def image_version(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
            info.st_mode, info.st_uid, info.st_nlink)


def image_receipt(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or info.st_mode & 0o077 or not 0 < info.st_size <= 16 * 1024):
            raise ValueError("Invalid private image receipt.")
        data = stream.read(16 * 1024 + 1)
        if len(data) != info.st_size or image_version(os.fstat(stream.fileno())) != image_version(info):
            raise ValueError("Image receipt changed while reading.")
    return json.loads(data)


def image_path(relative, *, protected=False):
    if not isinstance(relative, str):
        raise ValueError("Invalid image path.")
    parts = relative.split("/")
    retired_media = (len(parts) == 2 and RETIRED_PAYLOAD.fullmatch(parts[0])
                     and parts[1] in {"root.img", "control.iso", "seed.iso"})
    if (len(parts) < 2 or not all(re.fullmatch(r"[A-Za-z0-9_.-]+", p)
                                  and p not in {".", ".."} for p in parts)
            or not IMAGE_FILE.fullmatch(parts[-1])
            or not (retired_media or RETIRED_BOOT_MEDIA.fullmatch(relative)
                    or IMAGE_STAGE.fullmatch(parts[0]) or protected and relative == LIVE_IMAGE)):
        raise ValueError("Image is outside known worker proof or recovery custody.")
    parent = HOST_DB
    for part in parts[:-1]:
        parent /= part
        custody_directory(parent)
    return parent / parts[-1]


def image_pin(path, expected, *, mutable=False):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_dev != HOST_DB.stat().st_dev:
        raise ValueError("Invalid image file custody.")
    actual = [info.st_dev, info.st_ino, info.st_size]
    if not mutable:
        actual.append(info.st_mtime_ns)
    if not isinstance(expected, list) or any(type(value) is not int for value in expected) or actual != expected:
        raise ValueError("Image identity changed.")
    return info


def image_unheld(path):
    probe = subprocess.run(["/usr/sbin/lsof", "-F", "pc", "--", str(path)],
                           capture_output=True, timeout=30, check=False)
    if probe.returncode == 0 and probe.stdout and not probe.stderr:
        return False
    if probe.returncode != 1 or probe.stdout or probe.stderr:
        raise ValueError("Could not establish image holder status.")
    return True


def verify_image_bytes(path, expected, digest):
    before = image_version(image_pin(path, expected))
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        if image_version(os.fstat(stream.fileno())) != before:
            raise ValueError("Image changed before hashing.")
        checksum = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(block)
        if image_version(os.fstat(stream.fileno())) != before or checksum.hexdigest() != digest:
            raise ValueError("Image bytes changed or do not match the receipt.")


def protected_image_identities(policy):
    if not isinstance(policy, dict) or set(policy) != {"current", "predecessor", "recovery"}:
        raise ValueError("Current, predecessor and recovery image pins are required.")
    protected = set()
    for role, record in policy.items():
        if not isinstance(record, dict) or set(record) != {"path", "identity"}:
            raise ValueError("Invalid protected image pin.")
        if role == "current" and record["path"] != LIVE_IMAGE:
            raise ValueError("Protected policy does not pin the live worker disk.")
        path = image_path(record["path"], protected=True)
        pin = image_pin(path, record["identity"], mutable=True)
        protected.add((pin.st_dev, pin.st_ino))
    if len(protected) != 3:
        raise ValueError("Protected image pins must name three distinct files.")
    return protected


def settled_image(entry):
    if (not isinstance(entry, dict) or set(entry) != {"path", "identity", "sha256", "settlement"}
            or not isinstance(entry["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", entry["sha256"])
            or not isinstance(entry["settlement"], str) or not entry["settlement"].strip()):
        raise ValueError("Invalid image settlement.")
    path = image_path(entry["path"])
    return path, hashlib.sha256(entry["path"].encode()).hexdigest()


def image_queue(*, create=False):
    directory = ROOT_STATE / "images"
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    custody_directory(ROOT_STATE)
    custody_directory(directory)
    if directory.stat().st_mode & 0o077:
        raise ValueError("Image receipts must be private.")
    return directory


def retire_images(apply, limit=None):
    directory = ROOT_STATE / "images"
    if not os.path.lexists(directory):
        return 0
    directory = image_queue()
    protected = protected_image_identities(image_receipt(directory / "protected.json"))
    count = 0
    for receipt in sorted(directory.iterdir()):
        if not IMAGE_RECEIPT.fullmatch(receipt.name):
            continue
        try:
            entry = image_receipt(receipt)
            source, key = settled_image(entry)
            if receipt.stem != key:
                raise ValueError("Image receipt does not match its path.")
            held = directory / receipt.with_suffix(".held").name
            if os.path.lexists(held) and os.path.lexists(source):
                raise ValueError("Both original and quarantined image paths exist.")
            path = held if os.path.lexists(held) else source
            if not os.path.lexists(path):
                continue
            before = image_pin(path, entry["identity"])
            if (before.st_dev, before.st_ino) in protected:
                raise ValueError("Image is protected by the live worker lineage.")
            if not image_unheld(path):
                continue
            verify_image_bytes(path, entry["identity"], entry["sha256"])
            if apply:
                if path == source:
                    image_pin(source, entry["identity"])
                    source.rename(held)
                image_pin(held, entry["identity"])
                if not image_unheld(held):
                    continue
                image_pin(held, entry["identity"])
                held.unlink()
            count += 1
            if count == limit:
                break
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f"Image retirement skipped {receipt.name}: {error}", file=sys.stderr, flush=True)
    return count


def scan(user, now, apply):
    with release_lock(apply) as acquired:
        if not acquired:
            print("Host scratch scan deferred: protected release lock exists.", flush=True)
            return False
        pins = [str(path.resolve()) for path in PINS]
        count = as_user(user, [sys.executable, "-I", "-S", str(Path(__file__).resolve()),
                               "sweep", str(now), "apply" if apply else "preview", *pins],
                        timeout=900)
        print(f"Host scratch {'removed' if apply else 'eligible'}: {int(count)}.", flush=True)
        try:
            count = retire_images(apply, IMAGE_BATCH if apply else None)
            print(f"Settled images {'retired' if apply else 'eligible'}: {count}.", flush=True)
        except (OSError, ValueError) as error:
            print(f"Image retirement deferred: {error}", file=sys.stderr, flush=True)
        return True


def publish_image_record(directory, action):
    data = sys.stdin.buffer.read(16 * 1024 + 1)
    if not 0 < len(data) <= 16 * 1024:
        raise ValueError("Image record must be at most 16 KiB.")
    record = json.loads(data)
    if action == "protect":
        protected_image_identities(record)
        target = directory / "protected.json"
    elif action == "settle":
        path, key = settled_image(record)
        info = image_pin(path, record["identity"])
        if ((info.st_dev, info.st_ino) in protected_image_identities(
                image_receipt(directory / "protected.json")) or not image_unheld(path)):
            raise ValueError("Cannot settle an open or protected image.")
        target = directory / (key + ".json")
        if os.path.lexists(target) or os.path.lexists(target.with_suffix(".held")):
            raise ValueError("An image settlement already exists for this path.")
    else:
        if not isinstance(record, dict) or set(record) != {"path"}:
            raise ValueError("An image revocation requires one path.")
        image_path(record["path"])
        key = hashlib.sha256(record["path"].encode()).hexdigest()
        receipt = directory / (key + ".json")
        revoked = directory / (key + ".revoked")
        if os.path.lexists(receipt.with_suffix(".held")) or os.path.lexists(revoked):
            raise ValueError("Review quarantined or previously revoked custody before revoking.")
        receipt.rename(revoked)
        sync_directory(directory)
        print("Image settlement revoked.", flush=True)
        return
    fd, staging = tempfile.mkstemp(prefix=".image-record-", dir=directory)
    temporary = Path(staging)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(target)
        sync_directory(directory)
    finally:
        temporary.unlink(missing_ok=True)
    print("Image record published.", flush=True)


def image_driver(action):
    custody_directory(ROOT_STATE)
    if ROOT_STATE.stat().st_mode & 0o077:
        raise ValueError("Cleanup state must be private.")
    with lease(ROOT_STATE / "daemon.lock", os.O_RDWR, shared=action == "preview"):
        with release_lock(action != "preview") as acquired:
            if not acquired:
                raise RuntimeError("Image retirement deferred: protected release lock exists.")
            if action in {"protect", "settle", "revoke"}:
                publish_image_record(image_queue(create=action == "protect"), action)
            else:
                apply = action == "apply"
                print(f"Settled images {'retired' if apply else 'eligible'}: {retire_images(apply)}.",
                      flush=True)


def protected_release_pending():
    releases = PROTECTED / "releases"
    return any(os.path.lexists(releases / name)
               for name in ("generation.json", "candidate", "candidate.tar", "preflight-home"))


def protected_activation():
    try:
        manifest = (PROTECTED / "service/grogu-release.json").lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(manifest.st_mode):
        raise ValueError("Invalid installed release manifest.")
    return [manifest.st_dev, manifest.st_ino, manifest.st_mtime_ns]


def protected_entry_ready():
    connection = http.client.HTTPConnection("127.0.0.1", 19789, timeout=5)
    try:
        connection.request("GET", "/api/protected/v1/service-status")
        response = connection.getresponse()
        return response.status == 200 and response.read(64) == b'{"status":"ready"}'
    finally:
        connection.close()


def maintain_protected_store(receipt, day, daily):
    activation = protected_activation()
    if not daily and (activation is None or activation == receipt.get("protectedActivation")):
        return
    with release_lock(True) as acquired:
        if not acquired:
            print("Protected pnpm prune deferred: protected release lock exists.", flush=True)
            return
        if protected_release_pending():
            print("Protected pnpm prune deferred: protected release is unsettled.", flush=True)
            return
        activation = protected_activation()
        changed = activation is not None and activation != receipt.get("protectedActivation")
        if changed and not protected_entry_ready():
            print("Protected pnpm prune deferred: protected entry is not ready.", flush=True)
            return
        if not daily and not changed:
            return
        prune_protected_store()
        next_receipt = {**receipt, "protectedPruned": day}
        if changed:
            next_receipt["protectedActivation"] = activation
        save(next_receipt)
        receipt.update(next_receipt)


def prune_protected_store():
    service = pwd.getpwnam("groguProtected")
    if (Path(service.pw_dir) != PROTECTED or PROTECTED.resolve(strict=True) != PROTECTED
            or service.pw_uid == 0 or PROTECTED.stat().st_uid != service.pw_uid):
        raise ValueError("Invalid protected account home.")
    tools = PROTECTED / "runtime"
    store = PROTECTED / "Library/pnpm/store"
    if store.resolve() != store or (store.exists()
                                    and (not store.is_dir() or store.stat().st_uid != service.pw_uid)):
        raise ValueError("Invalid protected pnpm store.")
    if not store.exists():
        return
    command = [str(tools / "node/bin/node"), str(tools / "pnpm/lib/node_modules/pnpm/bin/pnpm.mjs"),
               "--store-dir", str(store), "store"]
    target = Path(os.fsdecode(as_user(service, [*command, "path"], timeout=20).strip()))
    if (target.parent != store or not re.fullmatch(r"v[0-9]+", target.name)
            or target.resolve() != target or not target.is_dir()
            or target.stat().st_uid != service.pw_uid):
        raise ValueError("Invalid protected pnpm versioned store.")
    if any(entry.is_symlink() for entry in target.iterdir()):
        raise ValueError("Protected pnpm store has an aliased entry.")
    as_user(service, [*command, "prune"], timeout=550)


def early_sweep_due(free, now, last_sweep):
    return free < CLEANUP_FLOOR and now - last_sweep >= EARLY_SWEEP_INTERVAL


def driver(operator, apply):
    user = pwd.getpwnam(operator)
    home = Path(user.pw_dir)
    if (user.pw_uid == 0 or home.parent != Path("/Users") or home == PROTECTED
            or home.resolve(strict=True) != home or home.stat().st_uid != user.pw_uid):
        raise ValueError("The operator must own a canonical home directory under /Users.")
    if not apply:
        as_user(user, [sys.executable, "-I", "-S", str(Path(__file__).resolve()), "cache-check"],
                timeout=60)
        print("GroguBot cache tool hashes match.", flush=True)
        scan(user, int(time.time()), False)
        return
    ROOT_STATE.mkdir(mode=0o700, exist_ok=True)
    if ROOT_STATE.is_symlink() or not ROOT_STATE.is_dir():
        raise ValueError("Invalid cleanup state directory.")
    info = ROOT_STATE.stat()
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Cleanup state must be root-owned and private.")
    script = str(Path(__file__).resolve())
    with lease(ROOT_STATE / "daemon.lock", os.O_RDWR | os.O_CREAT):
        record = ROOT_STATE / "state.json"
        receipt = json.loads(record.read_text()) if record.exists() else {"swept": "", "sent": []}
        free = shutil.disk_usage(home).free
        now = int(time.time())
        local = time.localtime(now)
        day = time.strftime("%Y-%m-%d", local)
        daily = (local.tm_hour, local.tm_min) >= (3, 15) and receipt["swept"] != day
        sent, due = tiers(free, set(receipt["sent"]))
        problems = False
        early = early_sweep_due(free, now, receipt.get("earlyAt", 0))
        if daily or early or due:
            try:
                if scan(user, now, True):
                    if daily:
                        receipt["swept"] = day
                    if free < CLEANUP_FLOOR:
                        receipt["early"] = day
                        receipt["earlyAt"] = now
                    save(receipt)
            except (subprocess.SubprocessError, OSError, ValueError):
                print("Host scratch cleanup did not finish.", file=sys.stderr, flush=True)
                problems = True
        try:
            problems |= not alert(receipt, sent, due)
        except OSError:
            print("Host storage alert state could not be saved; no unclaimed alert sent.",
                  file=sys.stderr, flush=True)
            problems = True
        try:
            problems |= not worker_alerts(receipt)
        except (subprocess.SubprocessError, OSError, ValueError, KeyError):
            print("Worker disk warning check did not finish.", file=sys.stderr, flush=True)
            problems = True
        if (receipt["swept"] == day or receipt.get("early") == day) and receipt.get("pruned") != day:
            try:
                as_user(user, [sys.executable, "-I", "-S", script, "prune"], timeout=1800)
                receipt["pruned"] = day
                save(receipt)
            except (subprocess.SubprocessError, OSError):
                print("Host package cache cleanup did not finish.", file=sys.stderr, flush=True)
                problems = True
        protected_daily = ((receipt["swept"] == day or receipt.get("early") == day)
                           and receipt.get("protectedPruned") != day)
        try:
            maintain_protected_store(receipt, day, protected_daily)
        except (subprocess.SubprocessError, OSError, ValueError, KeyError, http.client.HTTPException):
            print("Protected pnpm store cleanup did not finish.", file=sys.stderr, flush=True)
            problems = True
        if problems:
            raise SystemExit(1)


def worker_alerts(receipt):
    service = pwd.getpwnam("groguProtected")
    sample = as_user(service, ["/Library/PrivilegedHelperTools/ai.grogu.protected-maintain",
                               "run", "worker-storage-sample"], timeout=20).strip()
    if sample == b"unavailable":
        return True
    levels = {b"normal": [], b"warning": ["warning"], b"critical": ["warning", "critical"]}
    if sample not in levels:
        raise ValueError("Invalid worker disk pressure sample.")
    sent = set(receipt.get("workerSent", [])) if sample != b"normal" else set()
    return alert(receipt, sent, [level for level in levels[sample] if level not in sent], worker=True)


def alert(receipt, sent, due, *, worker=False):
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
                              "run", action, str(threshold)], timeout=45)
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


def run_stage(home, kind, command, *, keep_completed=False, revision=None):
    if kind == "release" and (revision is None or not re.fullmatch(r"[a-f0-9]{40}", revision)):
        raise ValueError("A release stage requires a full reviewed revision.")
    root = managed_root(home, os.getuid(), create=True)
    prefix = kind if kind in P0_KINDS else f"grogu-{kind}"
    if kind == "release":
        prefix = f"release-{revision}"
    stage = Path(tempfile.mkdtemp(prefix=f"{prefix}-", dir=root))
    print(f"Host scratch: {stage}", flush=True)
    with lease(stage / LEASE, os.O_RDWR | os.O_CREAT | os.O_EXCL) as lock:
        result = subprocess.call(
            command, env={**os.environ, "GROGU_STAGE": str(stage)}, pass_fds=(lock,),
        )
    if result != 0:
        print("Producer failed. Its stage remains unmarked and retained.", file=sys.stderr)
        return result
    try:
        with lease(stage / LEASE, os.O_RDONLY):
            if disposable_tree(stage, stage.lstat().st_dev, managed=True, release=kind == "release"):
                if kind == "release":
                    with managed_lease(root):
                        (stage / STATE).touch(exist_ok=False)
                        sweep_managed(root, os.getuid(), int(time.time()), (), True, finish_release=True)
                elif keep_completed:
                    (stage / STATE).touch(exist_ok=False)
                else:
                    remove_stage(stage, stage.lstat(), managed=True)
            else:
                print("Stage contains possible recovery custody. It was retained.", file=sys.stderr)
                if kind == "release":
                    return 1
    except BlockingIOError:
        print("A producer still holds the stage lease. The stage was retained.", file=sys.stderr)
        if kind == "release":
            return 1
    return 0


def main(args):
    if len(args) == 2 and args[0] in ("apply", "preview") and os.geteuid() == 0:
        signal.signal(signal.SIGTERM, terminate)
        driver(args[1], args[0] == "apply")
    elif (len(args) == 2 and args[0] == "images"
          and args[1] in ("preview", "apply", "protect", "settle", "revoke") and os.geteuid() == 0):
        signal.signal(signal.SIGTERM, terminate)
        image_driver(args[1])
    elif len(args) == 6 and args[0] == "sweep" and args[2] in ("apply", "preview") and os.geteuid() != 0:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        print(sweep(home, os.getuid(), int(args[1]), [Path(pin) for pin in args[3:]],
                    args[2] == "apply"))
    elif args in (["prune"], ["cache-check"]) and os.geteuid() != 0:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        node, npm, pnpm = cached_tools(home)
        if args == ["cache-check"]:
            return
        with cache_lease(home):
            for command in ([pnpm, "store", "prune"], [pnpm, "cache", "prune"],
                            [node, npm, "cache", "verify"]):
                subprocess.run(command, check=True, timeout=550, stdout=subprocess.DEVNULL)
    elif len(args) > 1 and args[0] == "cache-use" and os.geteuid() != 0:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        with cache_lease(home, shared=True) as lock:
            result = subprocess.call(args[1:], pass_fds=(lock,))
            raise SystemExit(result if result >= 0 else 128 - result)
    elif (len(args) > 2 and args[0] == "stage"
          and args[1] in ("stage", "build", "soak", "proof", "release", *P0_KINDS) and os.geteuid() != 0):
        release = args[1] == "release"
        keep_completed = not release and args[2] == "--keep-completed"
        command = args[3:] if release or keep_completed else args[2:]
        if not command:
            raise SystemExit("The stage command is required.")
        code = run_stage(Path(pwd.getpwuid(os.getuid()).pw_dir), args[1], command,
                         keep_completed=keep_completed, revision=args[2] if release else None)
        raise SystemExit(code if code >= 0 else 128 - code)
    else:
        raise SystemExit("Use apply|preview with the operator account as root.")


def terminate(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    main(sys.argv[1:])
