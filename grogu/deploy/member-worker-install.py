"""Fixed macOS member-worker custody. Native administrator approval is external."""

import contextlib
from contextvars import ContextVar
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import plistlib
import re
import stat
import struct
import subprocess
import sys
import time
import uuid


LABEL = "ai.grogu.member-worker"
ROOT = 0
ACCOUNT = "groguMemberWorker"
IDENTITY = 498
GROUP_ID = 498
BASE = "/private/var/db/" + LABEL
INPUT = "/private/var/db/" + LABEL + "-payload"
HELPER = "/Library/PrivilegedHelperTools/" + LABEL + "-control"
PLIST = "/Library/LaunchDaemons/" + LABEL + ".plist"
# launchd creates the socket only where the job account may create files.
SOCKET_DIR = "/private/var/db/" + LABEL + "-socket"
SOCKET = SOCKET_DIR + "/control.sock"
LEGACY_SOCKET = "/private/var/db/" + LABEL + ".sock"
PROTECTED_ACCOUNT = "groguProtected"
PROTECTED_HOME = "/Users/groguProtected"
MEMBER_FILES_GROUP = "groguMemberFiles"
MEMBER_FILES_DIRECTORY_MODE = 0o750
MEMBER_FILES_FILE_MODE = 0o640
PROTECTED_RUNTIME = "ai.grogu.protected.runtime"
PROTECTED_CONTROL = "/Library/PrivilegedHelperTools/ai.grogu.protected-control"
RELEASE_LOCK = "ai.grogu.protected.release"
RELEASE_OWNER = "paired-controller"
PAIRED_PREPARATION = "paired-preparation"
paired_archive = ContextVar("paired_archive", default=None)
RELEASE_GROUP = 1
OWNER_XATTR = b"com.grogu.member-worker.vm-owner"
CLEAN_STOP_XATTR = b"com.grogu.member-worker.clean-stop"
FSCK_PATH = "/Library/PrivilegedHelperTools/" + LABEL + "-e2fsck"
FSCK_SHA256 = "054a43f3bf750ea15863c0c844fbd97ab251f126ce9ee5b104f6249c731e4211"
PAIRED_STAGE = ".paired-host"
COLD_PAIR = ".cold-paired-host"
DISK_QUARANTINE = ".quarantined-disk"
DISK_RECOVERY = ".disk-recovery"
DISK_QUARANTINE_GRACE_NS = 7 * 24 * 3600 * 10**9
DISK_QUARANTINE_RECEIPT = "retired-quarantine.plist"
DISK_FAULT_RECEIPTS = (
    "last-panic", "root-check-failed", "last-storage-image-open-io", "last-storage-image-unlink-io",
    "last-storage-block-io", "last-storage-buffer-io", "last-storage-ext4-error",
    "last-storage-journal-abort",
)
RECOVERY_ROOT = "recovery-root.img"
RENAME_SWAP = 0x00000002
RENAME_EXCL = 0x00000004
# A reviewed media transition must pin a predecessor that issues clean-stop receipts.
MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256 = "bb9becb0f9e1cb78c766fc3d0d7a3a80605761cb24f7e85ca30f47277bc1274a"
LEGACY_DISK_BYTES = 8 * 1024**3
DISK_BYTES = 64 * 1024**3
DISK_FREE_FLOOR = 1024**3
CONTRACT = "member-worker-service-v1"
# Final service bytes after maintained signing and independent artifact admission.
# A caller digest, prototype, receipt, or native approval cannot supply this contract.
PRODUCTION_PINS = {
    "control.iso": "a74eca3ca84e02cef6437337c2ecc4fb63f19b11ecaed778da97161439dc4023",
    "initrd": "1a9a2ae3e7dbd3c56e72146c52e041b033ddea204227d8e3651d7c56c064b8c6",
    "kernel": "ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f",
    "root.img": "798ed3718b55590241cd1fd609d028cf50d58df513d832e46733d941f87641b4",
    "seed.iso": "b7b1f09684b94939974d91f8c9f2ed70a18be027642fd01b758527a0c23b4ffa",
    "worker": "8a579fb883a043c54126989a24b190c92c3e44a14946fad7ec3c0d2bbe67e24d",
}
# The guest media and native worker activate with the protected host.
MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST = True
MEDIA_REPLACEMENT_FROM_PINS = {
    "control.iso": "9433b1395783932ab8e4a9ea91ba55c26c0c09d06fd628799cea2b752c939c5b",
    "initrd": "1a9a2ae3e7dbd3c56e72146c52e041b033ddea204227d8e3651d7c56c064b8c6",
    "kernel": "ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f",
    "root.img": "798ed3718b55590241cd1fd609d028cf50d58df513d832e46733d941f87641b4",
    "seed.iso": "f91c1eb35429e69a28cc01108ab196fd456df4b73df556a52ef6c26a09b6f52f",
    "worker": "bb9becb0f9e1cb78c766fc3d0d7a3a80605761cb24f7e85ca30f47277bc1274a",
}
MEDIA_ROLLBACK_INSTALLER = "member-worker-install.py"
MEDIA_ROLLBACK_INSTALLER_SHA256 = None
MEDIA_STAGE = ".payload-media-next"
MEDIA_START = ".guest-media-start"
MEDIA_METADATA_HEADROOM = 1024**2
MEDIA_IMPORT_HEADROOM = 3 * 1024**3
ROOT_CHECK_INITRD_TRANSITION = (
    "86e1b682fc0655e7b6d455c44f8ea2d7f0d35a8ff097e292da6ee46a206041fd",
    "5c2a284947bfe5bd358e5e6286656ab55fd932ce5745558569a25e3e09335abc",
)
LIMITS = {
    "worker": 64 * 1024**2,
    "kernel": 128 * 1024**2,
    "initrd": 256 * 1024**2,
    "seed.iso": 16 * 1024**2,
    "control.iso": 1024**3,
    "root.img": 6 * 1024**3,
}


class Refused(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def production_pins():
    require(
        isinstance(PRODUCTION_PINS, dict) and set(PRODUCTION_PINS) == set(LIMITS),
        "Production payload is absent. Install and start are disabled until its owner "
        "implements and pins member-worker-service-v1.",
    )
    require(
        all(isinstance(pin, str) and len(pin) == 64
            and set(pin) <= set("0123456789abcdef") for pin in PRODUCTION_PINS.values()),
        "Production payload pins are invalid.",
    )
    return PRODUCTION_PINS


def media_replacement_contract(reverse=False):
    pins = production_pins()
    previous = MEDIA_REPLACEMENT_FROM_PINS
    require(isinstance(previous, dict) and set(previous) == set(pins)
            and all(isinstance(pin, str) and re.fullmatch(r"[a-f0-9]{64}", pin)
                    for pin in previous.values()),
            "Guest-media replacement requires a reviewed prior installation.")
    changed = {name for name in pins if previous[name] != pins[name]}
    allowed = {"worker", "seed.iso", "control.iso"}
    if (previous["initrd"], pins["initrd"]) == ROOT_CHECK_INITRD_TRANSITION:
        allowed.add("initrd")
    paired_native_only = MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST and changed == {"worker"}
    require(paired_native_only or (changed & {"seed.iso", "control.iso"} and changed <= allowed),
            "Guest-media replacement can change only the seed, control, native worker, "
            "and the exact admitted root-check initrd transition.")
    if reverse:
        require(changed <= {"worker", "seed.iso", "control.iso"},
                "Guest-media rollback cannot change the initrd.")
        require(not paired_native_only and MEDIA_ROLLBACK_INSTALLER_SHA256 is not None,
                "This guest-media transition is forward-only.")
        return pins, previous, changed
    return previous, pins, changed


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
        raise Refused("Extended ACL permissions require administrator inspection.")
    require(ctypes.get_errno() == errno.ENOENT, "Cannot inspect native file permissions.")


def inspect(fd, owner, mode, directory=False):
    info = os.fstat(fd)
    require(
        info.st_uid == owner and stat.S_IMODE(info.st_mode) == mode
        and (stat.S_ISDIR(info.st_mode) if directory
             else stat.S_ISREG(info.st_mode) and info.st_nlink == 1),
        "Unexpected file custody, type, permissions, or links.",
    )
    if mode in (0o750, 0o550, 0o440) or owner == IDENTITY:
        require(info.st_gid == GROUP_ID, "Worker resources require the exclusive worker group.")
    no_acl(fd)
    return info


@contextlib.contextmanager
def directory(path):
    require(path.startswith("/") and "//" not in path
            and all(part not in (".", "..") for part in path.split("/")),
            "Custody requires a canonical fixed absolute path.")
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in path.split("/")[1:]:
            if not name:
                continue
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                            dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            require(info.st_uid == ROOT and not stat.S_IMODE(info.st_mode) & 0o022,
                    "Custody ancestors must be root-owned and not writable by others.")
            no_acl(fd)
        yield fd
    finally:
        os.close(fd)


def child_name(name):
    require("/" not in name and name not in ("", ".", ".."),
            "Only a fixed direct child is accepted.")


def open_file(parent, name, owner, mode):
    child_name(name)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    try:
        inspect(fd, owner, mode)
        return fd
    except BaseException:
        os.close(fd)
        raise


def digest(fd, limit):
    before = os.fstat(fd)
    require(0 < before.st_size <= limit, "Payload is empty or exceeds its fixed limit.")
    os.lseek(fd, 0, os.SEEK_SET)
    value = hashlib.sha256()
    total = 0
    while chunk := os.read(fd, 1024 * 1024):
        total += len(chunk)
        require(total <= limit, "Payload grew beyond its fixed limit.")
        value.update(chunk)
    after = os.fstat(fd)
    require(
        (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns,
         before.st_ctime_ns, before.st_nlink)
        == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns,
            after.st_ctime_ns, after.st_nlink) and total == before.st_size,
        "Payload changed during admission.",
    )
    return value.hexdigest()


def write_new(parent, name, contents, mode=0o600):
    child_name(name)
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 mode, dir_fd=parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(os.dup(fd), "wb") as output:
            output.write(contents)
            output.flush()
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(parent)


def discard(parent, name):
    child_name(name)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(name, dir_fd=parent)


def write_replacement(parent, name, contents, mode):
    # Readers see either the previous or the complete new file, never a partial write.
    temporary = "." + name + ".next"
    discard(parent, temporary)
    write_new(parent, temporary, contents, mode)
    os.rename(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
    os.fsync(parent)


def copy_payload(source, destination, name, pin, mode, target=None, *, source_mode=0o600):
    source_fd = open_file(source, name, ROOT, source_mode)
    output = None
    try:
        require(digest(source_fd, LIMITS[name]) == pin, "Payload does not match its source pin.")
        os.lseek(source_fd, 0, os.SEEK_SET)
        output = os.open(target or name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=destination)
        total = 0
        while chunk := os.read(source_fd, 1024 * 1024):
            total += len(chunk)
            require(total <= LIMITS[name], "Payload grew during custody transfer.")
            view = memoryview(chunk)
            while view:
                written = os.write(output, view)
                require(written > 0, "Cannot transfer payload into private custody.")
                view = view[written:]
        require(digest(output, LIMITS[name]) == pin,
                "Payload changed during custody transfer.")
        os.fchmod(output, mode)
        os.fchown(output, ROOT, GROUP_ID)
        os.fsync(output)
        os.fsync(destination)
    finally:
        os.close(source_fd)
        if output is not None:
            os.close(output)


def retain_recovery_root(base, source, pin):
    try:
        retained = open_file(base, RECOVERY_ROOT, ROOT, 0o400)
    except FileNotFoundError:
        pass
    else:
        try:
            if digest(retained, LIMITS["root.img"]) == pin:
                return
        finally:
            os.close(retained)
    temporary = "." + RECOVERY_ROOT + ".next"
    discard(base, temporary)
    try:
        copy_payload(source, base, "root.img", pin, 0o400, target=temporary)
        os.rename(temporary, RECOVERY_ROOT, src_dir_fd=base, dst_dir_fd=base)
        os.fsync(base)
    finally:
        discard(base, temporary)


def command(arguments, timeout=15):
    return subprocess.run(
        arguments, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": "/var/empty"},
        stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, check=False,
    )


def checked(arguments, timeout=15):
    result = command(arguments, timeout)
    require(result.returncode == 0, "Fixed native operation failed. Inspect worker custody before recovery.")
    return result.stdout


def native_id(text):
    require(re.fullmatch(r"-?[0-9]+", text) is not None,
            "DirectoryService IDs require ASCII signed decimal integers.")
    value = int(text)
    require(-2**31 <= value < 2**31, "DirectoryService ID exceeds its signed 32-bit range.")
    # DirectoryService stores signed 32-bit strings; Darwin uid_t/gid_t use unsigned bits.
    return value & 0xffffffff


def identity_inventory(kind, attribute, *, allow_missing=None):
    rows = checked(["/usr/bin/dscl", ".", "-list", "/" + kind, attribute]).decode().splitlines()
    inventory = {}
    for row in rows:
        fields = row.split()
        if allow_missing is not None and fields == [allow_missing]:
            continue
        require(len(fields) == 2 and fields[0] not in inventory,
                "Cannot admit the native identity inventory.")
        inventory[fields[0]] = native_id(fields[1])
    return inventory


def refuse_existing_identities():
    for kind, attribute in (("Users", "UniqueID"), ("Groups", "PrimaryGroupID")):
        inventory = identity_inventory(kind, attribute)
        require(ACCOUNT not in inventory
                and (IDENTITY if kind == "Users" else GROUP_ID) not in inventory.values(),
                "The fixed worker name or ID already exists. No identity was adopted.")
    # Records without numeric IDs must not be overwritten by dscl -create either.
    for kind in ("Users", "Groups"):
        names = checked(["/usr/bin/dscl", ".", "-list", "/" + kind]).decode().splitlines()
        require(ACCOUNT not in names, "An unrelated native record uses the worker name.")


def create_identities(user_uuid, group_uuid):
    refuse_existing_identities()
    for kind, fields in (
        ("Groups", {"GeneratedUID": group_uuid, "PrimaryGroupID": str(GROUP_ID)}),
        ("Users", {"GeneratedUID": user_uuid, "UniqueID": str(IDENTITY),
                   "PrimaryGroupID": str(GROUP_ID), "NFSHomeDirectory": "/var/empty",
                   "UserShell": "/usr/bin/false", "IsHidden": "1",
                   "AuthenticationAuthority": ";DisabledUser;"}),
    ):
        record = "/" + kind + "/" + ACCOUNT
        for field, value in fields.items():
            checked(["/usr/bin/dscl", ".", "-create", record, field, value])


def verify_identities(receipt):
    for kind, expected in (
        ("Groups", {"GeneratedUID": receipt["groupUUID"], "PrimaryGroupID": str(GROUP_ID)}),
        ("Users", {"GeneratedUID": receipt["userUUID"], "UniqueID": str(IDENTITY),
                   "PrimaryGroupID": str(GROUP_ID), "NFSHomeDirectory": "/var/empty",
                   "UserShell": "/usr/bin/false", "IsHidden": "1",
                   "AuthenticationAuthority": ";DisabledUser;"}),
    ):
        raw = checked(["/usr/bin/dscl", "-plist", ".", "-read", "/" + kind + "/" + ACCOUNT])
        actual = plistlib.loads(raw)
        require(all(actual.get(("dsAttrTypeNative:" if key == "IsHidden"
                                else "dsAttrTypeStandard:") + key) == [value]
                    for key, value in expected.items()),
                "Worker identity differs from its installation receipt.")
        if kind == "Groups":
            require(not actual.get("dsAttrTypeStandard:GroupMembership")
                    and not actual.get("dsAttrTypeStandard:GroupMembers"),
                    "The worker group cannot contain additional members.")
    for kind, attribute in (("Users", "UniqueID"), ("Groups", "PrimaryGroupID")):
        inventory = identity_inventory(kind, attribute)
        require([name for name, value in inventory.items()
                 if value == (IDENTITY if kind == "Users" else GROUP_ID)] == [ACCOUNT],
                "Worker identity ID is not exclusive.")
    named_groups = checked(["/usr/bin/dscl", ".", "-search", "/Groups", "GroupMembership", ACCOUNT])
    uuid_groups = checked(["/usr/bin/dscl", ".", "-search", "/Groups", "GroupMembers", receipt["userUUID"]])
    require(not uuid_groups.strip(), "The worker cannot reuse another account's supplemental permissions.")
    if named_groups.strip():
        groups = re.findall(r"^(\S+)[ \t]+GroupMembership[ \t]*=", named_groups.decode(), re.MULTILINE)
        require(groups == [MEMBER_FILES_GROUP],
                "The worker cannot reuse another account's supplemental permissions.")
        member_files_group(require_complete=True)


def protected_identity():
    # Protected bootstrap chooses a free UID. Never guess it or create/change that account.
    raw = checked(["/usr/bin/dscl", "-plist", ".", "-read", "/Users/" + PROTECTED_ACCOUNT])
    record = plistlib.loads(raw)
    values = {}
    for field in ("GeneratedUID", "UniqueID", "PrimaryGroupID"):
        value = record.get("dsAttrTypeStandard:" + field)
        require(isinstance(value, list) and len(value) == 1 and isinstance(value[0], str),
                "The existing protected service identity is incomplete.")
        values[field] = value[0]
    uid, gid = native_id(values["UniqueID"]), native_id(values["PrimaryGroupID"])
    require(uid not in (0, IDENTITY),
            "The protected service must retain its separate unprivileged identity.")
    require([name for name, value in identity_inventory("Users", "UniqueID").items()
             if value == uid] == [PROTECTED_ACCOUNT],
            "The protected service UID must remain exclusive.")
    return {"uid": uid, "gid": gid, "uuid": values["GeneratedUID"]}


def member_files_group(*, create=False, require_complete=False):
    record = "/Groups/" + MEMBER_FILES_GROUP
    names = checked(["/usr/bin/dscl", ".", "-list", "/Groups"]).decode().splitlines()
    existing = identity_inventory("Groups", "PrimaryGroupID", allow_missing=MEMBER_FILES_GROUP)
    users = set(identity_inventory("Users", "PrimaryGroupID").values())
    group = (plistlib.loads(checked(["/usr/bin/dscl", "-plist", ".", "-read", record]))
             if MEMBER_FILES_GROUP in names else {})
    ids = group.get("dsAttrTypeStandard:PrimaryGroupID", [])
    identifiers = group.get("dsAttrTypeStandard:GeneratedUID", [])
    require(len(ids) <= 1 and len(identifiers) <= 1, "The member files group has ambiguous IDs.")
    require(not identifiers or re.fullmatch(
        r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", identifiers[0], re.IGNORECASE),
        "The member files group has an invalid UUID.")
    members = set(group.get("dsAttrTypeStandard:GroupMembership", []))
    expected_members = {PROTECTED_ACCOUNT, ACCOUNT}
    require(members <= expected_members
            and not group.get("dsAttrTypeStandard:GroupMembers")
            and not group.get("dsAttrTypeStandard:NestedGroups"),
            "The member files group must contain only the two installed service identities.")
    if require_complete:
        require(ids and identifiers and members == expected_members, "The member files group is incomplete.")
    if ids:
        gid = native_id(ids[0])
        require(400 <= gid <= 499 and gid not in users
                and [name for name, value in existing.items() if value == gid] == [MEMBER_FILES_GROUP],
                "The member files group must have an exclusive, non-primary service ID.")
    else:
        gid = next((candidate for candidate in range(499, 399, -1)
                    if candidate not in existing.values() and candidate not in users), None)
        require(gid is not None, "No free fixed-service group ID for member files.")
    if create:
        for field, values in (
                ("GeneratedUID", [] if identifiers else [str(uuid.uuid4())]),
                ("PrimaryGroupID", [] if ids else [str(gid)]),
                ("GroupMembership", [] if members == expected_members else [PROTECTED_ACCOUNT, ACCOUNT])):
            if values:
                checked(["/usr/bin/dscl", ".", "-create", record, field, *values])
    return gid


def inspect_member_files(*, prepare):
    owner = protected_identity()["uid"]
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with directory("/Users") as users, contextlib.ExitStack() as stack:
        parent = users
        ancestors = []
        gid = member_files_group()
        for name in (PROTECTED_ACCOUNT, "state", "member-files"):
            try:
                fd = os.open(name, flags, dir_fd=parent)
            except FileNotFoundError:
                if name != "member-files":
                    raise
                parent = None
                break
            stack.callback(os.close, fd)
            info = os.fstat(fd)
            no_acl(fd)
            require(info.st_uid == owner
                    and (stat.S_IMODE(info.st_mode) == 0o700
                         or (info.st_gid == gid and stat.S_IMODE(info.st_mode)
                             == (MEMBER_FILES_DIRECTORY_MODE if name == "member-files" else 0o710))),
                    "Member files require private, owner-held directory ancestors.")
            if name != "member-files":
                ancestors.append(fd)
            parent = fd
        prepared = (parent is not None
                    and stat.S_IMODE(os.fstat(parent).st_mode) == MEMBER_FILES_DIRECTORY_MODE)
        if prepared:
            require(all(os.fstat(fd).st_gid == gid and stat.S_IMODE(os.fstat(fd).st_mode) == 0o710
                        for fd in ancestors), "The prepared member files ancestors changed.")
        library = None
        for level, (fd, share_child) in enumerate(zip(ancestors, ("state", "member-files"))):
            for name in os.listdir(fd):
                if name == share_child:
                    continue
                entry = os.stat(name, dir_fd=fd, follow_symlinks=False)
                is_library = level == 0 and name == "Library"
                is_entry = level == 0 and name == "entry"
                is_dir = stat.S_ISDIR(entry.st_mode)
                require(is_dir or stat.S_ISREG(entry.st_mode),
                        "A protected sibling is not a regular file or directory.")
                require((is_library and is_dir and entry.st_uid == owner
                         and stat.S_IMODE(entry.st_mode) in (0o700, 0o755)
                         and (not prepared or stat.S_IMODE(entry.st_mode) == 0o700))
                        or (is_entry and is_dir and entry.st_uid == ROOT and entry.st_gid == 0
                            and not entry.st_mode & 0o022)
                        or (not is_library and not is_entry and not entry.st_mode & 0o077),
                        "A protected sibling is not private; opening parent traversal would expose it.")
                sibling = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                                  | (os.O_DIRECTORY if is_dir else 0), dir_fd=fd)
                try:
                    opened = os.fstat(sibling)
                    require((entry.st_dev, entry.st_ino, entry.st_mode, entry.st_uid, entry.st_gid)
                            == (opened.st_dev, opened.st_ino, opened.st_mode, opened.st_uid, opened.st_gid),
                            "A protected sibling changed during share admission.")
                    no_acl(sibling)
                    if is_library and stat.S_IMODE(opened.st_mode) != 0o700:
                        library = os.dup(sibling)
                        stack.callback(os.close, library)
                finally:
                    os.close(sibling)

        def walk_children(fd, device, depth, apply):
            nonlocal remaining
            require(depth < 12, "Unexpected depth in the member files tree.")
            for name in os.listdir(fd):
                remaining -= 1
                require(remaining >= 0, "Member files exceed the one-time preparation budget.")
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                is_dir = stat.S_ISDIR(info.st_mode)
                require(depth != 0 or name != "members" or is_dir,
                        "Member files require a members directory.")
                require(is_dir or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1),
                        "Member files may not contain links or special files.")
                child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                                | (os.O_DIRECTORY if is_dir else 0), dir_fd=fd)
                try:
                    opened = os.fstat(child)
                    require(opened.st_dev == device == info.st_dev and opened.st_ino == info.st_ino
                            and opened.st_uid == owner and (is_dir or opened.st_nlink == 1),
                            "Member files custody changed during preparation.")
                    no_acl(child)
                    if is_dir:
                        walk_children(child, device, depth + 1, apply)
                    if apply:
                        os.fchown(child, owner, gid)
                        os.fchmod(child, MEMBER_FILES_DIRECTORY_MODE if is_dir else MEMBER_FILES_FILE_MODE)
                finally:
                    os.close(child)

        remaining = 250_000
        if parent is not None:
            walk_children(parent, os.fstat(parent).st_dev, 0, False)
        if not prepare:
            return
        require(member_files_group(create=True) == gid, "The member files group changed after preflight.")
        if prepared:
            return
        if library is not None:
            os.fchmod(library, 0o700)
        if parent is None:
            os.mkdir("member-files", 0o700, dir_fd=ancestors[-1])
            parent = os.open("member-files", flags, dir_fd=ancestors[-1])
            stack.callback(os.close, parent)
            os.fchown(parent, owner, gid)
        if "members" not in os.listdir(parent):
            os.mkdir("members", 0o700, dir_fd=parent)
            os.chown("members", owner, gid, dir_fd=parent, follow_symlinks=False)
        remaining = 250_000
        walk_children(parent, os.fstat(parent).st_dev, 0, True)
        for fd in ancestors:
            os.fchown(fd, owner, gid)
            os.fchmod(fd, 0o710)
        os.fchown(parent, owner, gid)
        os.fchmod(parent, MEMBER_FILES_DIRECTORY_MODE)


def prepare_member_files():
    require_paired_maintenance()
    require(not loaded(), "Member files preparation requires both services to be stopped.")
    inspect_member_files(prepare=True)
    print("Member files prepared; only the share is readable by the worker.")


def daemon(peer=None, socket=SOCKET, *, process_type="Standard"):
    if peer is None:
        peer = protected_identity()
    return plistlib.dumps({
        "Label": LABEL, "UserName": ACCOUNT, "GroupName": ACCOUNT,
        "ProgramArguments": ["/usr/bin/env", "-i", "HOME=/var/empty",
                             "PATH=/usr/bin:/bin", BASE + "/payload/worker"],
        "WorkingDirectory": BASE,
        "EnvironmentVariables": {"HOME": "/var/empty", "PATH": "/usr/bin:/bin"},
        "RunAtLoad": False, "KeepAlive": False, "ProcessType": process_type,
        "ExitTimeOut": 120, "Umask": 0o077,
        "Sockets": {"Control": {
            "SockFamily": "Unix", "SockType": "stream", "SockPassive": True,
            "SockPathName": socket, "SockPathMode": 0o600,
            "SockPathOwner": peer["uid"], "SockPathGroup": peer["gid"],
        }},
    }, sort_keys=True)


def verify_native_worker(parent, mode, *, input_path=None):
    fd = open_file(parent, "worker", ROOT, mode)
    try:
        require(os.read(fd, 8) == struct.pack("<II", 0xFEEDFACF, 0x0100000C),
                "The production worker must be a native arm64 Mach-O, not a host script.")
    finally:
        os.close(fd)
    path = ((input_path or INPUT) if mode == 0o600 else BASE + "/payload") + "/worker"
    checked(["/usr/bin/codesign", "--verify", "--strict", path])
    entitlements = checked([
        "/usr/bin/codesign", "--display", "--entitlements", ":-",
        path,
    ])
    require(plistlib.loads(entitlements) == {"com.apple.security.virtualization": True},
            "The native worker requires only the public virtualization entitlement.")


def socket_directory(create=False):
    # Root-owned, worker-group writable for launchd's bind, traversable by the protected client.
    name = os.path.basename(SOCKET_DIR)
    with directory("/private/var/db") as db:
        if create and name not in os.listdir(db):
            os.mkdir(name, 0o700, dir_fd=db)
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=db)
        try:
            if create:
                os.fchown(fd, ROOT, GROUP_ID)
                os.fchmod(fd, 0o731)
                os.fsync(db)
            info = inspect(fd, ROOT, 0o731, True)
            require(info.st_gid == GROUP_ID, "The worker socket directory requires the worker group.")
        finally:
            os.close(fd)


def installer_source():
    own_path = os.path.abspath(__file__)
    with directory(os.path.dirname(own_path)) as parent:
        own = open_file(parent, os.path.basename(own_path), ROOT, 0o600)
        try:
            require(0 < os.fstat(own).st_size <= 128 * 1024,
                    "Approved installer source is empty or exceeds its limit.")
            code = os.read(own, 128 * 1024 + 1)
            require(len(code) == os.fstat(own).st_size, "Cannot read approved installer source.")
            return code
        finally:
            os.close(own)


def available_disk_bytes(fd):
    volume = os.fstatvfs(fd)
    return volume.f_bavail * volume.f_frsize


def require_disk_reservation_space(fd, *, extra=0):
    available = available_disk_bytes(fd)
    required = DISK_FREE_FLOOR + extra
    require(available >= required,
            f"Not enough free host space for the worker disk operation. "
            f"The worker volume needs {required:,} free bytes but has {available:,}.")


def recovery_root_size(source, pin):
    root = open_file(source, "root.img", ROOT, 0o600)
    try:
        size = os.fstat(root).st_size
        require(0 < size <= min(LIMITS["root.img"], DISK_BYTES),
                "Root image is empty or exceeds its fixed limit.")
        require(digest(root, LIMITS["root.img"]) == pin, "Root image failed its source pin.")
        return size
    finally:
        os.close(root)


def reserve_disk(state, source, pin, *, retained=False):
    root = open_file(source, RECOVERY_ROOT if retained else "root.img",
                     ROOT, 0o400 if retained else 0o600)
    disk = None
    try:
        require(digest(root, LIMITS["root.img"]) == pin, "Root image failed its source pin.")
        os.lseek(root, 0, os.SEEK_SET)
        require_disk_reservation_space(state, extra=os.fstat(root).st_size)
        disk = os.open("disk.img", os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                       0o600, dir_fd=state)
        total = 0
        copied = hashlib.sha256()
        while chunk := os.read(root, 1024 * 1024):
            total += len(chunk)
            require(total <= min(LIMITS["root.img"], DISK_BYTES), "Root image exceeds its fixed limit.")
            copied.update(chunk)
            view = memoryview(chunk)
            while view:
                written = os.write(disk, view)
                require(written > 0, "Cannot initialize the reserved disk.")
                view = view[written:]
        require(copied.hexdigest() == pin, "Root image changed during disk initialization.")
        os.ftruncate(disk, DISK_BYTES)
        os.fchown(disk, IDENTITY, GROUP_ID)
        os.fsync(disk)
        verify_disk(disk)
        os.fsync(state)
    finally:
        os.close(root)
        if disk is not None:
            os.close(disk)


def verify_disk(fd, headroom=0):
    info = inspect(fd, IDENTITY, 0o600)
    require(info.st_size in (LEGACY_DISK_BYTES, DISK_BYTES)
            and (headroom is None or available_disk_bytes(fd) >= DISK_FREE_FLOOR + headroom),
            "The worker disk has an unexpected size or lacks host space for the operating floor.")


def disk_xattr(fd, name):
    native = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    get = native.fgetxattr
    get.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t,
                    ctypes.c_uint32, ctypes.c_int]
    get.restype = ctypes.c_ssize_t
    value = ctypes.create_string_buffer(160)
    length = get(fd, name, value, len(value), 0, 0)
    if length == -1:
        error = ctypes.get_errno()
        if error == errno.ENOATTR:
            return None
        raise OSError(error, "Cannot read the disk shutdown record.")
    return value.raw[:length]


def current_host_boot():
    value = checked(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"]).strip()
    return str(uuid.UUID(value.decode("ascii"))).upper().encode("ascii")


def disk_identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns


def disk_volume_uuid(fd):
    # Darwin's ATTR_VOL_INFO | ATTR_VOL_UUID returns a byte count and a uuid_t.
    attributes = struct.pack("=HHIIIII", 5, 0, 0, 0x80040000, 0, 0, 0)
    buffer = ctypes.create_string_buffer(20)
    read = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).fgetattrlist
    read.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_ulong]
    read.restype = ctypes.c_int
    if read(fd, attributes, buffer, len(buffer), 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot read the worker disk's volume UUID.")
    length, raw = struct.unpack("=I16s", buffer.raw)
    volume = uuid.UUID(bytes=raw)
    require(length == len(buffer) and volume.int != 0, "The worker disk volume UUID is unavailable.")
    return volume


def confirm_clean_shutdown(fd, boot, *, allow_prior_boot=False):
    info = os.fstat(fd)
    sec, ns = divmod(info.st_mtime_ns, 10**9)
    device = str(info.st_dev).encode("ascii")
    receipt = disk_xattr(fd, CLEAN_STOP_XATTR)
    if allow_prior_boot and receipt is not None:
        recorded_boot, _, tail = receipt.partition(b":")
        require(re.fullmatch(rb"[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}", recorded_boot),
                "The retained clean guest shutdown receipt has an invalid boot identifier.")
        if recorded_boot != boot:
            recorded_device, _, _ = tail.partition(b":")
            if re.fullmatch(rb"-?[0-9]+", recorded_device):
                # Darwin can renumber the device at boot; the mounted inode must still match.
                boot, device = recorded_boot, recorded_device
    fingerprint = b":" + device + f":{info.st_ino}:{info.st_size}:{sec}:{ns}".encode("ascii")
    require(disk_xattr(fd, OWNER_XATTR) is None
            and receipt == boot + fingerprint,
            "No clean guest shutdown receipt for this disk and host boot. Retain maintenance. "
            "If the VM stopped uncleanly, boot the current worker for its root check and retry a clean stop.")


class StoppedFilesystemDamaged(Refused):
    """The pinned checker found uncorrected ext4 errors, not an operational error."""


def check_stopped_filesystem(fd):
    parent, name = os.path.split(FSCK_PATH)
    with directory(parent) as directory_fd:
        checker = open_file(directory_fd, name, ROOT, 0o500)
        try:
            require(digest(checker, 16 * 1024**2) == FSCK_SHA256,
                    "The root-owned ext4 checker failed its source pin.")
            # The executable path is inside ACL-free root custody. Only the disk
            # descriptor is passed to the checker; it never reopens the disk path.
            result = subprocess.run(
                [FSCK_PATH, "-fn", f"/dev/fd/{fd}"], pass_fds=(fd,), timeout=180,
                env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": "/var/empty",
                     "LC_ALL": "C", "E2FSCK_CONFIG": "/dev/null"},
                stdin=subprocess.DEVNULL, capture_output=True, check=False,
            )
            if result.returncode == 4:
                raise StoppedFilesystemDamaged("Read-only ext4 check failed (exit 4: uncorrected errors).")
            require(result.returncode == 0,
                    f"Read-only ext4 check failed (exit {result.returncode}). Retain maintenance.")
        finally:
            os.close(checker)


@contextlib.contextmanager
def stopped_release_disk(*, allow_prior_boot=False):
    require(not loaded(), "Stop the worker safely before switching generations.")
    with directory(BASE + "/state") as state:
        inspect(state, ROOT, 0o750, True)
        fd = open_file(state, "disk.img", IDENTITY, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            verify_disk(fd, MEDIA_METADATA_HEADROOM)
            expected = disk_identity(os.fstat(fd))
            boot = current_host_boot()
            confirm_clean_shutdown(fd, boot, allow_prior_boot=allow_prior_boot)
            check_stopped_filesystem(fd)
            require(not loaded() and disk_identity(os.fstat(fd)) == expected
                    and disk_identity(os.stat("disk.img", dir_fd=state, follow_symlinks=False))
                    == expected, "The stopped worker or disk changed during the read-only check.")
            confirm_clean_shutdown(fd, boot, allow_prior_boot=allow_prior_boot)
            yield
        finally:
            os.close(fd)


def protected_release_phase(*args, archive=None, timeout=180):
    if archive is None:
        archive = paired_archive.get()
    subprocess.run(["/usr/bin/sudo", "-n", "-u", PROTECTED_ACCOUNT, "/usr/bin/env", "-i",
                    "HOME=" + PROTECTED_HOME, "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
                    PROTECTED_HOME + "/runtime/node/bin/node", PROTECTED_HOME + "/entry/release.mjs",
                    *args], stdin=subprocess.DEVNULL if archive is None else archive,
                   timeout=timeout, check=True)


@contextlib.contextmanager
def paired_archive_lease(archive):
    # Keep the archive flock in the entry child's stdin if this process dies mid-phase.
    fcntl.flock(archive.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    token = paired_archive.set(archive)
    try:
        yield
    finally:
        paired_archive.reset(token)


@contextlib.contextmanager
def release_run_directory(var):
    run = os.open("run", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=var)
    try:
        info = os.fstat(run)
        # macOS can grant the system daemon group write access to this fixed runtime directory.
        require(info.st_uid == ROOT and
                (info.st_gid, stat.S_IMODE(info.st_mode)) in ((0, 0o755), (RELEASE_GROUP, 0o775)),
                "Unexpected system runtime directory custody.")
        no_acl(run)
        yield run
    finally:
        os.close(run)


def require_release_lock_at(var):
    with release_run_directory(var) as run:
        release_lock = os.open(RELEASE_LOCK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                               dir_fd=run)
        try:
            release_lock_info(release_lock, require_daemon=True)
        finally:
            os.close(release_lock)


def release_lock_info(fd, *, require_daemon):
    info = os.fstat(fd)
    require(info.st_uid == ROOT and stat.S_IMODE(info.st_mode) == 0o700
            and (not require_daemon or info.st_gid == RELEASE_GROUP),
            "Paired release requires the protected release lock.")
    no_acl(fd)
    return info


def protected_runtime_loaded():
    control = command([PROTECTED_CONTROL, "status", "runtime"])
    require(control.returncode in (0, 113), "Cannot determine protected runtime custody.")
    if control.returncode == 0:
        return True
    require(not os.path.lexists(PROTECTED_HOME + "/config/runtime-control.sock"),
            "Paired release requires the protected runtime to be stopped.")
    return False


def transition_protected_runtime(action):
    print(f"protected.release-timing runtime-{action} start {time.monotonic_ns()}",
          file=sys.stderr, flush=True)
    try:
        checked([PROTECTED_CONTROL, action, "runtime"], timeout=180)
    finally:
        print(f"protected.release-timing runtime-{action} end {time.monotonic_ns()}",
              file=sys.stderr, flush=True)


def protected_entry_in_maintenance():
    entry = checked(["/usr/bin/curl", "-fsS", "--max-time", "10",
                     "http://127.0.0.1:19789/api/protected/v1/service-status"])
    status = json.loads(entry)
    require(status in ({"status": "maintenance"}, {"status": "ready"}),
            "Cannot determine protected entry custody.")
    return status == {"status": "maintenance"}


def require_paired_maintenance():
    with directory("/private/var") as var:
        require_release_lock_at(var)
    require(not protected_runtime_loaded(),
            "Paired release requires the protected runtime to be stopped.")
    require(protected_entry_in_maintenance(), "Paired release requires entry maintenance.")


def inhibit_protected_runtime_start():
    require_paired_maintenance()
    if not service_disabled(PROTECTED_RUNTIME):
        set_service_disabled(PROTECTED_RUNTIME, True)


def read_prepared_pair():
    generation = json.loads(checked(["/usr/bin/sudo", "-n", "-u", PROTECTED_ACCOUNT,
                                     "/bin/cat", PROTECTED_HOME + "/releases/generation.json"]))
    host, transport = generation["sourceCommit"], generation["transportSha256"]
    require(generation["phase"] == "prepared" and re.fullmatch("[a-f0-9]{40}", host)
            and re.fullmatch("[a-f0-9]{64}", transport),
            "Paired release needs an exact prepared host generation.")
    return host, transport


def prepared_pair():
    require_paired_maintenance()
    return read_prepared_pair()


def activate_paired_release(*, input_path=None, expected_pair=None, allow_prior_boot=False):
    def activate_host():
        if expected_pair is None:
            protected_release_phase("activate")
        else:
            protected_release_phase("activate-paired", *expected_pair)

    with stopped_release_disk(allow_prior_boot=allow_prior_boot):
        pair = prepared_pair()
        require(expected_pair is None or pair == expected_pair,
                "The prepared host generation does not belong to this release.")
        replace_guest_media(activate_host=activate_host, pair=pair, input_path=input_path)


def checkpoint_cold_pair(fd, boot, pair):
    # The still-running worker keeps its own disk lock. The durable inhibits
    # prevent either predecessor service from reopening custody after restart.
    require(prepared_pair() == pair and not worker_disabled()
            and not service_disabled(PROTECTED_RUNTIME),
            "The cold release cannot take over an existing launchd inhibit.")
    info = os.fstat(fd)
    with directory(BASE) as base, directory(BASE + "/state") as state:
        require(not {COLD_PAIR, MEDIA_STAGE, PAIRED_STAGE, MEDIA_START} & set(os.listdir(base))
                and disk_identity(info)[:3]
                == disk_identity(os.stat("disk.img", dir_fd=state, follow_symlinks=False))[:3]
                and disk_xattr(fd, OWNER_XATTR) == b"v2:" + boot,
                "The timed-out predecessor no longer owns the admitted disk.")
        host, archive = pair
        line = f"{boot.decode('ascii')} {disk_volume_uuid(fd)} {info.st_ino} {info.st_size} {host} {archive} "
        write_replacement(
            base, COLD_PAIR, (line + hashlib.sha256(installer_source()).hexdigest() + "\n").encode("ascii"), 0o600)
        set_worker_disabled(True)
        set_service_disabled(PROTECTED_RUNTIME, True)
        require_paired_maintenance()
    print("Cold release held. Capture the stop log and perform an approved host restart; do not boot the predecessor.")


def prepare_cold_paired_release():
    previous, pins, changed = media_replacement_contract()
    require(MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST, "Cold cutover requires a paired release.")
    admission(previous, disk_headroom=MEDIA_IMPORT_HEADROOM)
    pair = prepared_pair()
    with directory(INPUT) as source, directory(BASE) as base:
        inspect(source, ROOT, 0o700, True)
        require(set(os.listdir(source)) == changed | {"root.img"}, "Stage the exact cold release inputs.")
        if "worker" in changed:
            verify_native_worker(source, 0o600)
        for name in changed | {"root.img"}:
            fd = open_file(source, name, ROOT, 0o600)
            try:
                require(digest(fd, LIMITS[name]) == pins[name], "Cold release input failed its source pin.")
            finally:
                os.close(fd)
        retain_recovery_root(base, source, pins["root.img"])
    stop_for_release(on_timeout=lambda fd, boot: checkpoint_cold_pair(fd, boot, pair))


def read_cold_pair(base):
    value = read_small(base, COLD_PAIR, 0o600, limit=512).decode("ascii").split()
    require(len(value) in (7, 8), "Invalid cold release checkpoint.")
    boot, volume_text, inode, size, host, archive, installer = value[:7]
    volume = uuid.UUID(volume_text)
    require(str(uuid.UUID(boot)).upper() == boot and str(volume) == volume_text and volume.int != 0
            and re.fullmatch(r"[1-9][0-9]*", inode)
            and size in (str(LEGACY_DISK_BYTES), str(DISK_BYTES))
            and re.fullmatch(r"[a-f0-9]{40}", host) and re.fullmatch(r"[a-f0-9]{64}", archive)
            and installer == hashlib.sha256(installer_source()).hexdigest(),
            "Cold release checkpoint differs from the reviewed transition.")
    require(current_host_boot() != boot.encode("ascii") and worker_disabled() and not loaded(),
            "Cold release needs a new host boot and an unloaded, inhibited predecessor.")
    if len(value) == 8:
        require(re.fullmatch(r"[1-9][0-9]*", value[7]) and value[7] != inode,
                "The cold replacement disk has no valid identity.")
    replacement = (volume, int(value[7]), DISK_BYTES) if len(value) == 8 else None
    return boot.encode("ascii"), (volume, int(inode), int(size)), (host, archive), replacement


def clear_rebooted_owner(fd, old_boot):
    owner = disk_xattr(fd, OWNER_XATTR)
    if owner is None:
        return
    require(owner == b"v2:" + old_boot, "The stopped disk has a different VM owner.")
    remove = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).fremovexattr
    remove.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
    remove.restype = ctypes.c_int
    if remove(fd, OWNER_XATTR, 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot retire the previous boot's disk owner.")
    os.fsync(fd)


def verify_cold_disk(state, fd, identity):
    info = os.fstat(fd)
    require(not loaded() and worker_disabled()
            and (disk_volume_uuid(fd), info.st_ino, info.st_size) == identity
            and disk_identity(info)
            == disk_identity(os.stat("disk.img", dir_fd=state, follow_symlinks=False)),
            "The cold release disk or worker changed while held.")
    return info


@contextlib.contextmanager
def cold_release_disk(base, pins, old_boot, old_identity, replacement, *, recover):
    with directory(BASE + "/state") as state, contextlib.ExitStack() as held:
        fd = open_file(state, "disk.img", IDENTITY, 0o600)
        held.callback(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        verify_disk(fd, None)
        if replacement is not None:
            identity = replacement
            with directory(BASE + "/" + DISK_QUARANTINE) as quarantine:
                retained = open_file(quarantine, "disk.img", ROOT, 0o400)
                try:
                    info = os.fstat(retained)
                    require((disk_volume_uuid(retained), info.st_ino, info.st_size) == old_identity
                            and info.st_dev == os.fstat(fd).st_dev
                            and disk_xattr(retained, OWNER_XATTR) is None,
                            "Cold release does not hold the exact quarantined disk.")
                finally:
                    os.close(retained)
        else:
            identity = old_identity
        before = verify_cold_disk(state, fd, identity)
        require(disk_xattr(fd, OWNER_XATTR) in (None, b"v2:" + old_boot),
                "The cold release disk names a different VM owner.")
        try:
            check_stopped_filesystem(fd)
        except StoppedFilesystemDamaged:
            require(recover and replacement is None,
                    "The replacement disk failed its cold filesystem check. Keep maintenance.")
            require(disk_identity(verify_cold_disk(state, fd, identity)) == disk_identity(before),
                    "The old disk changed during the filesystem check.")
            with directory(INPUT) as source:
                inspect(source, ROOT, 0o700, True)
                size = recovery_root_size(source, pins["root.img"])
                retire_disk_quarantine(base, before, replacing=True)
                require_disk_reservation_space(state, extra=size)
                clear_rebooted_owner(fd, old_boot)
                cleared = verify_cold_disk(state, fd, old_identity)
                os.mkdir(DISK_QUARANTINE, 0o700, dir_fd=base)
                os.fsync(base)
                quarantine = held.enter_context(directory(BASE + "/" + DISK_QUARANTINE))
                reserve_disk(quarantine, source, pins["root.img"])
                fresh = open_file(quarantine, "disk.img", IDENTITY, 0o600)
                held.callback(os.close, fresh)
                fcntl.flock(fresh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                verify_disk(fresh, MEDIA_METADATA_HEADROOM)
                initial = os.fstat(fresh)
                fresh_identity = (disk_volume_uuid(fresh), initial.st_ino, initial.st_size)
                require(fresh_identity[0] == old_identity[0] and initial.st_dev == cleared.st_dev,
                        "The cold replacement disk is not on the original volume.")
                check_stopped_filesystem(fresh)
                require(disk_identity(os.fstat(fresh)) == disk_identity(initial),
                        "The replacement disk changed during the filesystem check.")
                require(disk_identity(verify_cold_disk(state, fd, old_identity)) == disk_identity(cleared)
                        and disk_xattr(fd, OWNER_XATTR) is None,
                        "The old disk changed while the replacement was staged.")
                checkpoint = read_small(base, COLD_PAIR, 0o600, limit=512).rstrip(b"\n")
                write_replacement(base, COLD_PAIR,
                                  checkpoint + f" {initial.st_ino}\n".encode("ascii"), 0o600)
                quarantine_replaced_disk(state, quarantine, fd)
                verify_cold_disk(state, fresh, fresh_identity)
        else:
            require(disk_identity(verify_cold_disk(state, fd, identity)) == disk_identity(before),
                    "The disk changed during the filesystem check.")
            verify_disk(fd, MEDIA_METADATA_HEADROOM)
            clear_rebooted_owner(fd, old_boot)
        yield


def quarantine_replaced_disk(state, quarantine, fd):
    rename_entries(state, "disk.img", quarantine, "disk.img", RENAME_SWAP)
    os.fsync(state)
    os.fsync(quarantine)
    os.fchown(fd, ROOT, -1)
    os.fchmod(fd, 0o400)
    os.fsync(fd)


def finish_cold_pair(base):
    require_paired_maintenance()
    require(read_small(base, MEDIA_START, 0o600) == b"start\n" and worker_disabled(),
            "The new guest must be committed and inhibited before completing the cold release.")
    if service_disabled(PROTECTED_RUNTIME):
        set_service_disabled(PROTECTED_RUNTIME, False)
    discard(base, COLD_PAIR)
    os.fsync(base)


def activate_cold_paired_release():
    previous, pins, _ = media_replacement_contract()
    with directory(BASE) as base:
        old_boot, identity, pair, replacement = read_cold_pair(base)
        require(prepared_pair() == pair and service_disabled(PROTECTED_RUNTIME),
                "The prepared host or its cold release inhibit changed.")
        admission(previous)
        with cold_release_disk(base, pins, old_boot, identity, replacement, recover=True):
            def activate_host():
                require(prepared_pair() == pair and service_disabled(PROTECTED_RUNTIME),
                        "The prepared host or its cold release inhibit changed.")
                protected_release_phase("activate")

            replace_guest_media(activate_host=activate_host, pair=pair, cold=True)
            protected_release_phase("resume-check", *pair)
            finish_cold_pair(base)


def resume_paired_media(*, expected_pair=None, input_path=None, allow_prior_boot=False):
    previous, pins, changed = media_replacement_contract()
    code = installer_source()
    pin = hashlib.sha256(code).hexdigest()
    installer = LABEL + "-install.py"
    with directory(BASE) as base, directory(BASE + "/payload") as payload, \
            directory("/Library/PrivilegedHelperTools") as helpers, contextlib.ExitStack() as disk:
        require_paired_maintenance()
        if input_path is None:
            require(worker_disabled(), "Paired recovery requires a stopped, disabled worker.")
        cold = COLD_PAIR in os.listdir(base)
        if cold:
            old_boot, identity, pair, replacement = read_cold_pair(base)
            disk.enter_context(cold_release_disk(base, pins, old_boot, identity, replacement, recover=False))
            if PAIRED_STAGE not in os.listdir(base):
                require(MEDIA_STAGE not in os.listdir(base), "An incomplete guest stage needs inspection.")
                admission(pins)
                protected_release_phase("resume-check", *pair)
                finish_cold_pair(base)
                return
            require(service_disabled(PROTECTED_RUNTIME),
                    "The pending cold host switch lost its runtime inhibit.")
        else:
            disk.enter_context(stopped_release_disk(allow_prior_boot=allow_prior_boot))
        host, archive, staged_installer = read_small(base, PAIRED_STAGE, 0o600).decode("ascii").split()
        require(re.fullmatch("[a-f0-9]{40}", host) and re.fullmatch("[a-f0-9]{64}", archive)
                and staged_installer == pin and (not cold or (host, archive) == pair),
                "Retained paired release pins differ.")
        require(expected_pair is None or (not cold and (host, archive) == expected_pair),
                "The retained worker stage does not belong to this release.")
        installed = plistlib.loads(read_small(base, "receipt.plist", 0o600))
        require(installed["contract"] == CONTRACT and installed["pins"] in (previous, pins),
                "Installed receipt is neither reviewed guest generation.")
        verify_identities(installed)
        require(installed["protectedPeer"] == protected_identity(),
                "Protected peer differs from the retained guest receipt.")
        actual_installer = hashlib.sha256(read_small(helpers, installer, 0o644)).hexdigest()
        require(actual_installer in (installed["installerSHA256"], pin),
                "Installed installer is neither reviewed guest generation.")
        active_media = payload_hashes(payload)
        entries = set(os.listdir(base))
        staged = MEDIA_STAGE in entries
        if MEDIA_START in entries:
            require(read_small(base, MEDIA_START, 0o600) == b"start\n" and admission(pins),
                    "Committed guest media must still match the exact release.")
        else:
            if input_path is not None and active_media == payload_pins(previous):
                if staged:
                    with directory(BASE + "/" + MEDIA_STAGE) as stage:
                        incomplete = stat.S_IMODE(os.fstat(stage).st_mode) == 0o700
                        if incomplete:
                            inspect(stage, ROOT, 0o700, True)
                            require(set(os.listdir(stage)) <= payload_pins(pins).keys(),
                                    "Unrelated files exist in the incomplete worker stage.")
                    if incomplete:
                        discard_media_stage(base, pins)
                        staged = False
                if not staged:
                    admission(previous, disk_headroom=MEDIA_METADATA_HEADROOM)
                    with directory(input_path) as source:
                        require(set(os.listdir(source)) == changed,
                                "Unexpected staged guest-media inputs.")
                        stage_media_payload(base, source, payload, pins, changed)
                    staged = True
            require(staged, "Uncommitted guest media requires its retained stage.")
            with directory(BASE + "/" + MEDIA_STAGE) as stage:
                staged_media = payload_hashes(stage)
            require((active_media, staged_media) in ((payload_pins(previous), payload_pins(pins)),
                                                    (payload_pins(pins), payload_pins(previous))),
                    "Retained media is not the exact reviewed pair.")
        if input_path is not None and not worker_disabled():
            set_worker_disabled(True)
        if expected_pair is not None:
            protected_release_phase("activate-paired", host, archive)
        protected_release_phase("resume-check", host, archive)
        if active_media == payload_pins(previous):
            swap_media_payload(base)
            os.fsync(base)
        write_replacement(helpers, installer, code, 0o644)
        installed.update(pins=pins, installerSHA256=pin)
        write_replacement(base, "receipt.plist", plistlib.dumps(installed, sort_keys=True), 0o600)
        admission(pins)
        if MEDIA_START not in entries:
            write_replacement(base, MEDIA_START, b"start\n", 0o600)
        require(read_small(base, MEDIA_START, 0o600) == b"start\n",
                "Pending guest-media start marker is invalid.")
        if staged:
            discard_media_stage(base, pins)
        discard(base, PAIRED_STAGE)
        os.fsync(base)
        if cold:
            finish_cold_pair(base)
    print("Completed the pinned guest switch. Start and qualify separately.")


@contextlib.contextmanager
def locked():
    with directory("/private/var/db") as parent:
        fd = os.open(LABEL + ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=parent)
        try:
            inspect(fd, ROOT, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


def bootstrap():
    pins = production_pins()
    code = installer_source()
    peer = protected_identity()
    with directory("/private/var/db") as db:
        require(os.path.basename(LEGACY_SOCKET) not in os.listdir(db)
                and os.path.basename(SOCKET_DIR) not in os.listdir(db),
                "Existing worker socket custody requires its owner.")
    with directory(INPUT) as source:
        inspect(source, ROOT, 0o700, True)
        require(set(os.listdir(source)) == set(LIMITS), "Unexpected production payload contents.")
        install_bytes = MEDIA_METADATA_HEADROOM
        for name, pin in pins.items():
            fd = open_file(source, name, ROOT, 0o600)
            try:
                require(digest(fd, LIMITS[name]) == pin, "Production input failed its source pin.")
                install_bytes += os.fstat(fd).st_size
            finally:
                os.close(fd)
        verify_native_worker(source, 0o600)
        refuse_existing_identities()
        with directory("/private/var/db") as db, \
                directory("/Library/PrivilegedHelperTools") as helpers, \
                directory("/Library/LaunchDaemons") as daemons:
            for parent, name in ((db, LABEL), (helpers, LABEL + "-control"),
                                 (helpers, LABEL + "-install.py"), (daemons, LABEL + ".plist")):
                require(name not in os.listdir(parent), "Existing worker custody requires its owner.")
            require_disk_reservation_space(db, extra=install_bytes)
            # This directory is the one-time ownership claim. Failures retain it for inspection.
            os.mkdir(LABEL, 0o700, dir_fd=db)
            with directory(BASE) as base:
                user_uuid, group_uuid = str(uuid.uuid4()), str(uuid.uuid4())
                create_identities(user_uuid, group_uuid)
                receipt = {"contract": CONTRACT, "pins": pins,
                           "userUUID": user_uuid, "groupUUID": group_uuid,
                           "protectedPeer": peer}
                verify_identities(receipt)
                os.mkdir("payload", 0o700, dir_fd=base)
                os.mkdir("state", 0o700, dir_fd=base)
                with directory(BASE + "/payload") as payload, directory(BASE + "/state") as state:
                    for name, pin in pins.items():
                        if name == "root.img":
                            continue
                        copy_payload(source, payload, name, pin, 0o550 if name == "worker" else 0o440)
                    retain_recovery_root(base, source, pins["root.img"])
                    reserve_disk(state, base, pins["root.img"], retained=True)
                    os.mkdir("control", 0o700, dir_fd=state)
                    os.chown("control", IDENTITY, GROUP_ID, dir_fd=state, follow_symlinks=False)
                    for fd in (payload, state):
                        os.fchown(fd, ROOT, GROUP_ID)
                        os.fchmod(fd, 0o750)
                write_new(helpers, LABEL + "-install.py", code, 0o644)
                wrapper = (
                    "#!/bin/sh\nexec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin "
                    "HOME=/var/empty /usr/bin/python3 -B -I -S "
                    "/Library/PrivilegedHelperTools/" + LABEL + '-install.py "$@"\n'
                ).encode()
                write_new(helpers, LABEL + "-control", wrapper, 0o755)
                require(protected_identity() == peer,
                        "Protected identity changed during installation. Retain partial custody.")
                socket_directory(create=True)
                write_new(daemons, LABEL + ".plist", daemon(peer), 0o644)
                write_new(base, "protected-peer.plist", plistlib.dumps(peer, sort_keys=True), 0o440)
                os.chown("protected-peer.plist", ROOT, GROUP_ID, dir_fd=base,
                         follow_symlinks=False)
                receipt["installerSHA256"] = hashlib.sha256(code).hexdigest()
                receipt["helperSHA256"] = hashlib.sha256(wrapper).hexdigest()
                with directory(BASE + "/state") as state:
                    disk = open_file(state, "disk.img", IDENTITY, 0o600)
                    try:
                        verify_disk(disk)
                    finally:
                        os.close(disk)
                write_new(base, "receipt.plist", plistlib.dumps(receipt, sort_keys=True))
                os.fchown(base, ROOT, GROUP_ID)
                os.fchmod(base, 0o750)
    print("Installed fixed worker custody. Service is stopped. Member execution remains disabled.")


def read_small(parent, name, mode, limit=128 * 1024):
    fd = open_file(parent, name, ROOT, mode)
    try:
        require(os.fstat(fd).st_size <= limit, "Installed metadata exceeds its fixed limit.")
        return os.read(fd, limit + 1)
    finally:
        os.close(fd)


def verify_stop_definition(contents):
    # Only immutable daemon bytes are needed for stop, not damaged payload/peer metadata.
    definition = plistlib.loads(contents)
    sockets = definition.get("Sockets") if isinstance(definition, dict) else None
    control = sockets.get("Control") if isinstance(sockets, dict) else None
    require(isinstance(control, dict), "Cannot stop a service with an unrelated definition.")
    uid, gid = control.get("SockPathOwner"), control.get("SockPathGroup")
    require(type(uid) is int and type(gid) is int and 0 < uid < 2**32
            and uid != IDENTITY and 0 <= gid < 2**32,
            "Cannot stop a service with an unrelated peer definition.")
    peer = {"uid": uid, "gid": gid}
    require(contents in (daemon(peer),
                         daemon(peer, process_type="Background"),
                         daemon(peer, LEGACY_SOCKET, process_type="Background")),
            "Cannot stop a service with an unrelated definition.")


def payload_pins(pins):
    return {name: pin for name, pin in pins.items() if name != "root.img"}


def payload_hashes(payload):
    inspect(payload, ROOT, 0o750, True)
    names = LIMITS.keys() - {"root.img"}
    require(set(os.listdir(payload)) == names, "Installed payload contents differ.")
    result = {}
    for name in names:
        fd = open_file(payload, name, ROOT, 0o550 if name == "worker" else 0o440)
        try:
            result[name] = digest(fd, LIMITS[name])
        finally:
            os.close(fd)
    return result


def admission(pins=None, *, disk_headroom=0, expire_quarantine=False, quarantine_floor=0):
    if pins is None:
        pins = production_pins()
    with directory(BASE) as base:
        inspect(base, ROOT, 0o750, True)
        receipt = plistlib.loads(read_small(base, "receipt.plist", 0o600))
        require(receipt["contract"] == CONTRACT and receipt["pins"] == pins,
                "Installed worker does not match the reviewed production contract.")
        verify_identities(receipt)
        peer = protected_identity()
        require(receipt["protectedPeer"] == peer
                and plistlib.loads(read_small(base, "protected-peer.plist", 0o440)) == peer,
                "Protected peer identity differs from installed custody.")
        with directory(BASE + "/payload") as payload:
            require(payload_hashes(payload) == payload_pins(pins),
                    "Installed payload failed its source pin.")
            verify_native_worker(payload, 0o550)
        socket_directory()
        with directory("/Library/LaunchDaemons") as daemons, \
                directory("/Library/PrivilegedHelperTools") as helpers:
            require(read_small(daemons, LABEL + ".plist", 0o644) == daemon(peer),
                    "Installed launchd definition differs from its fixed contract.")
            for name, key, mode in ((LABEL + "-install.py", "installerSHA256", 0o644),
                                    (LABEL + "-control", "helperSHA256", 0o755)):
                require(hashlib.sha256(read_small(helpers, name, mode)).hexdigest() == receipt[key],
                        "Installed helper differs from its custody receipt.")
        with directory(BASE + "/state") as state:
            inspect(state, ROOT, 0o750, True)
            fd = open_file(state, "disk.img", IDENTITY, 0o600)
            try:
                # The expired image may be the reason the volume is below the admission floor.
                if expire_quarantine:
                    expire_disk_quarantine(
                        base, os.fstat(fd),
                        early=quarantine_floor > 0 and available_disk_bytes(fd) < quarantine_floor)
                verify_disk(fd, disk_headroom)
            finally:
                os.close(fd)
    return receipt


def rename_entries(left, left_name, right, right_name, flags):
    rename = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).renameatx_np
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(left, left_name.encode(), right, right_name.encode(), flags) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def swap_media_payload(base):
    rename_entries(base, "payload", base, MEDIA_STAGE, RENAME_SWAP)


def retire_disk_quarantine(base, live_disk, *, replacing=False, early=False):
    # Age-based retirement cannot take the disk that an unfinished pair witnesses.
    # Replacement callers have already admitted the exact stopped disk and checkpoint.
    if not replacing and {COLD_PAIR, DISK_RECOVERY, MEDIA_STAGE, PAIRED_STAGE} & set(os.listdir(base)):
        return
    try:
        quarantine = os.open(DISK_QUARANTINE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                             dir_fd=base)
    except FileNotFoundError:
        return
    try:
        inspect(quarantine, ROOT, 0o700, True)
        entries = os.listdir(quarantine)
        require(entries in ([], ["disk.img"]),
                "Incomplete disk quarantine needs administrator inspection.")
        original = os.fstat(quarantine)
        if entries:
            observed = os.stat("disk.img", dir_fd=quarantine, follow_symlinks=False)
            partial = (replacing and observed.st_uid in (ROOT, IDENTITY)
                       and stat.S_IMODE(observed.st_mode) == 0o600)
            retained = open_file(quarantine, "disk.img",
                                 observed.st_uid if partial else ROOT, 0o600 if partial else 0o400)
            try:
                previous = os.fstat(retained)
                if not (replacing or early) and time.time_ns() - previous.st_ctime_ns < DISK_QUARANTINE_GRACE_NS:
                    return
                fcntl.flock(retained, fcntl.LOCK_EX | fcntl.LOCK_NB)
                require(previous.st_dev == live_disk.st_dev == original.st_dev
                        and previous.st_ino != live_disk.st_ino
                        and (partial or previous.st_size in (LEGACY_DISK_BYTES, DISK_BYTES))
                        and live_disk.st_size in (LEGACY_DISK_BYTES, DISK_BYTES)
                        and disk_xattr(retained, OWNER_XATTR) is None,
                        "Unsettled disk quarantine needs administrator inspection.")
                probe = command(["/usr/sbin/lsof", "-Fp", "--",
                                 BASE + "/" + DISK_QUARANTINE + "/disk.img"])
                holders = {line[1:] for line in probe.stdout.splitlines() if line.startswith(b"p")}
                require(probe.returncode in (0, 1) and not probe.stderr
                        and not holders - {str(os.getpid()).encode("ascii")},
                        "A process holds the quarantined disk or its custody is unknown.")
                if not partial:
                    receipt = {"device": previous.st_dev, "inode": previous.st_ino,
                               "logicalSize": previous.st_size, "diskChangedAtNs": previous.st_ctime_ns}
                    for key in DISK_FAULT_RECEIPTS:
                        value = disk_xattr(retained, b"com.grogu.member-worker." + key.encode("ascii"))
                        if value is not None:
                            receipt[key] = value
                    write_replacement(base, DISK_QUARANTINE_RECEIPT, plistlib.dumps(receipt), 0o600)
                require(disk_identity(previous) == disk_identity(os.stat(
                    "disk.img", dir_fd=quarantine, follow_symlinks=False))
                    and os.path.samestat(original, os.stat(
                        DISK_QUARANTINE, dir_fd=base, follow_symlinks=False)),
                    "Quarantine custody changed during retirement.")
                os.unlink("disk.img", dir_fd=quarantine)
                os.fsync(quarantine)
                print(f"Retired quarantined worker disk inode {previous.st_ino}.")
            finally:
                os.close(retained)
        require(os.path.samestat(original, os.stat(
            DISK_QUARANTINE, dir_fd=base, follow_symlinks=False)),
                "Quarantine directory changed during retirement.")
        os.rmdir(DISK_QUARANTINE, dir_fd=base)
        os.fsync(base)
    finally:
        os.close(quarantine)


def expire_disk_quarantine(base, live_disk, *, early=False):
    try:
        retire_disk_quarantine(base, live_disk, early=early)
    except (Refused, OSError, subprocess.SubprocessError) as error:
        print(f"Quarantined disk retained: {error}", file=sys.stderr)


def recover_disk(expected, pins):
    require(not loaded(), "Recovery requires an unloaded worker.")
    inhibited = worker_disabled()
    admission(pins, disk_headroom=None)
    with directory(BASE) as base, directory(BASE + "/state") as state:
        require(not {COLD_PAIR, MEDIA_STAGE, PAIRED_STAGE, MEDIA_START} & set(os.listdir(base)),
                "Existing disk or release recovery needs administrator inspection.")
        fd = open_file(state, "disk.img", IDENTITY, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            before = os.fstat(fd)
            owner = disk_xattr(fd, OWNER_XATTR)
            require(f"{before.st_dev}:{before.st_ino}" == expected
                    and before.st_size in (LEGACY_DISK_BYTES, DISK_BYTES),
                    "The named disk is not the stopped, settled worker disk.")
            witness = expected.encode("ascii") + b"\n"
            continuing = DISK_RECOVERY in os.listdir(base)
            if continuing:
                require(read_small(base, DISK_RECOVERY, 0o600) == witness,
                        "A different stopped disk owns recovery.")
            if inhibited:
                require((continuing and owner is None) or (owner is not None
                        and re.fullmatch(rb"v2:[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}", owner)
                        and owner != b"v2:" + current_host_boot()),
                        "Inhibited recovery requires its own record or the previous host boot's disk owner.")
            else:
                require(owner is None, "The named disk still has a VM owner.")
            with contextlib.ExitStack() as held:
                source = None
                try:
                    root = open_file(base, RECOVERY_ROOT, ROOT, 0o400)
                except FileNotFoundError:
                    source = held.enter_context(directory(INPUT))
                    inspect(source, ROOT, 0o700, True)
                    root = open_file(source, "root.img", ROOT, 0o600)
                held.callback(os.close, root)
                require(digest(root, LIMITS["root.img"]) == pins["root.img"],
                        "Retained recovery root failed its installed pin." if source is None
                        else "Payload does not match its source pin.")
                require(not loaded() and worker_disabled() == inhibited
                        and disk_xattr(fd, OWNER_XATTR) == owner,
                        "Worker startup state changed during recovery.")
                retire_disk_quarantine(base, before, replacing=True)
                require_disk_reservation_space(state, extra=os.fstat(root).st_size * (1 if source is None else 2))
                if source is not None:
                    retain_recovery_root(base, source, pins["root.img"])
            require(not loaded() and worker_disabled() == inhibited
                    and disk_xattr(fd, OWNER_XATTR) == owner,
                    "Worker startup state changed during recovery.")
            if not continuing:
                write_new(base, DISK_RECOVERY, witness, 0o600)
            if not inhibited:
                set_worker_disabled(True)
            require(not loaded(), "Worker was loaded during recovery. Retain the launchd inhibit.")
            os.mkdir(DISK_QUARANTINE, 0o700, dir_fd=base)
            os.fsync(base)
            with directory(BASE + "/" + DISK_QUARANTINE) as quarantine:
                reserve_disk(quarantine, base, pins["root.img"], retained=True)
                require(not loaded() and worker_disabled()
                        and disk_identity(before) == disk_identity(os.fstat(fd))
                        and disk_identity(before)
                        == disk_identity(os.stat("disk.img", dir_fd=state, follow_symlinks=False))
                        and disk_xattr(fd, OWNER_XATTR) == owner,
                        "Worker custody changed during disk recovery. Retain the staged disk.")
                if owner is not None:
                    clear_rebooted_owner(fd, owner[3:])
                quarantine_replaced_disk(state, quarantine, fd)
        finally:
            os.close(fd)
        admission(pins)
        write_new(base, MEDIA_START, b"start\n")
        discard(base, DISK_RECOVERY)
        os.fsync(base)
    print("Old disk quarantined. Fresh disk admitted; start and qualify separately.")


def service_disabled(label):
    output = checked(["/bin/launchctl", "print-disabled", "system"])
    require(output.strip().startswith(b"disabled services = {") and output.strip().endswith(b"}"),
            "Cannot read launchd's persistent service state.")
    matches = re.findall(rb'^[ \t]*"' + re.escape(label.encode()) + rb'"[ \t]*=>[ \t]*(.*)$',
                         output, re.MULTILINE)
    require(matches in ([], [b"enabled"], [b"disabled"]),
            "Cannot determine the worker's persistent launchd state.")
    return matches == [b"disabled"]


def set_service_disabled(label, disabled):
    checked(["/bin/launchctl", "disable" if disabled else "enable", "system/" + label])
    require(service_disabled(label) == disabled, "Launchd state change is unconfirmed.")


def worker_disabled():
    return service_disabled(LABEL)


def set_worker_disabled(disabled):
    set_service_disabled(LABEL, disabled)


def discard_media_stage(base, pins, *, keep_marker=False):
    with directory(BASE + "/" + MEDIA_STAGE) as stage:
        for name in pins.keys() - {"root.img"}:
            discard(stage, name)
        os.fsync(stage)
    if not keep_marker:
        os.rmdir(MEDIA_STAGE, dir_fd=base)
        os.fsync(base)


def stage_media_payload(base, source, installed, pins, changed):
    inspect(source, ROOT, 0o700, True)
    os.mkdir(MEDIA_STAGE, 0o700, dir_fd=base)
    with directory(BASE + "/" + MEDIA_STAGE) as stage:
        for name in pins.keys() - {"root.img"}:
            mode = 0o550 if name == "worker" else 0o440
            if name in changed:
                copy_payload(source, stage, name, pins[name], mode)
            else:
                copy_payload(installed, stage, name, pins[name], mode, source_mode=mode)
        os.fchown(stage, ROOT, GROUP_ID)
        os.fchmod(stage, 0o750)
        os.fsync(stage)
    os.fsync(base)


def replace_guest_media(reverse=False, *, activate_host=None, pair=None, cold=False, input_path=None):
    previous, pins, changed = media_replacement_contract(reverse)
    receipt = admission(previous)
    with directory(input_path or INPUT) as source, directory(BASE) as base, \
            directory(BASE + "/payload") as installed, \
            directory("/Library/PrivilegedHelperTools") as helpers:
        inspect(source, ROOT, 0o700, True)
        has_root = "root.img" in os.listdir(source)
        if cold or (activate_host is not None and has_root):
            root = open_file(source, "root.img", ROOT, 0o600)
            try:
                require(digest(root, LIMITS["root.img"]) == pins["root.img"],
                        "Staged replacement disk failed its source pin.")
            finally:
                os.close(root)
        expected = changed | ({MEDIA_ROLLBACK_INSTALLER} if reverse else
                              {"root.img"} if activate_host is not None and has_root else set())
        require(set(os.listdir(source)) == expected, "Unexpected guest-media input contents.")
        if has_root and "root.img" in expected:
            retain_recovery_root(base, source, pins["root.img"])
        if reverse:
            code = read_small(source, MEDIA_ROLLBACK_INSTALLER, 0o600)
            require(hashlib.sha256(code).hexdigest() == MEDIA_ROLLBACK_INSTALLER_SHA256,
                    "Guest-media rollback installer failed its source pin.")
        else:
            code = installer_source()
        if "worker" in changed:
            verify_native_worker(source, 0o600, input_path=input_path)
        installer_name = LABEL + "-install.py"
        old_installer = read_small(helpers, installer_name, 0o644)
        old_receipt = read_small(base, "receipt.plist", 0o600)
        receipt["pins"] = pins
        receipt["installerSHA256"] = hashlib.sha256(code).hexdigest()
        new_receipt = plistlib.dumps(receipt, sort_keys=True)

        entries = set(os.listdir(base))
        pending_start = MEDIA_START in entries
        require(MEDIA_STAGE not in entries and PAIRED_STAGE not in entries and (reverse or not pending_start),
                "Previous media replacement needs recovery or start.")
        require((COLD_PAIR in entries) == cold, "Guest media is reserved by a cold release.")
        if pending_start:
            require(read_small(base, MEDIA_START, 0o600) == b"start\n",
                    "Pending guest-media start marker is invalid.")
        was_disabled = worker_disabled()
        require(was_disabled if cold else not was_disabled or pending_start,
                "Worker is already disabled by another operation.")
        controller_stage = activate_host is not None and input_path is not None
        if activate_host is not None:
            host, archive = pair
            pair_record = f"{host} {archive} {hashlib.sha256(code).hexdigest()}\n".encode("ascii")
            if controller_stage:
                # The record owns even an empty or partially copied media stage.
                write_replacement(base, PAIRED_STAGE, pair_record, 0o600)
        retain = controller_stage
        try:
            stage_media_payload(base, source, installed, pins, changed)
            admission(previous, disk_headroom=MEDIA_IMPORT_HEADROOM)
            was_loaded = loaded()
            if activate_host is not None:
                require(not was_loaded, "The paired worker must remain unloaded.")
            retain = True
            if cold:
                require(worker_disabled() and not loaded(),
                        "A cold release may not stop or start the predecessor.")
            else:
                set_worker_disabled(True)
                lifecycle("stop")
            if activate_host is not None:
                if not controller_stage:
                    write_new(base, PAIRED_STAGE, pair_record)
                activate_host()
            swapped = False
            try:
                swap_media_payload(base)
                swapped = True
                os.fsync(base)
                write_replacement(helpers, installer_name, code, 0o644)
                write_replacement(base, "receipt.plist", new_receipt, 0o600)
                admission(pins)
                if not pending_start:
                    write_replacement(base, MEDIA_START, b"start\n", 0o600)
            except (Refused, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
                if activate_host is not None:
                    raise Refused("Paired guest switch did not settle. Keep maintenance and "
                                  "inspect the retained host generation and worker stage.") from error
                try:
                    if swapped:
                        swap_media_payload(base)
                        os.fsync(base)
                        write_replacement(helpers, installer_name, old_installer, 0o644)
                        write_replacement(base, "receipt.plist", old_receipt, 0o600)
                    if not pending_start:
                        discard(base, MEDIA_START)
                    discard_media_stage(base, pins, keep_marker=True)
                    admission(previous)
                    set_worker_disabled(was_disabled)
                    if was_loaded:
                        start_worker()
                except (Refused, OSError, ValueError, KeyError, subprocess.SubprocessError) as rollback:
                    raise Refused("Guest-media replacement and recovery failed; retain custody: "
                                  + str(rollback)) from error
                retain = False
                raise Refused("Guest-media replacement failed; previous custody restored: "
                              + str(error)) from error
            retain = False
        finally:
            if not retain:
                if MEDIA_STAGE in os.listdir(base):
                    discard_media_stage(base, pins)
                if pair is not None:
                    discard(base, PAIRED_STAGE)
                    os.fsync(base)
    print("Replaced pinned guest media. Service is stopped; start and qualify separately.")


def replace_worker():
    # Replace only the reviewed native worker in existing custody and move a legacy
    # socket definition into the worker-writable socket directory. Identities, disk,
    # guest media, and socket ownership stay unchanged.
    pins = production_pins()
    code = installer_source()

    def installed_receipt(base):
        inspect(base, ROOT, 0o750, True)
        receipt = plistlib.loads(read_small(base, "receipt.plist", 0o600))
        require(receipt["contract"] == CONTRACT
                and set(receipt["pins"]) == set(pins)
                and all(receipt["pins"][name] == pin
                        for name, pin in pins.items() if name != "worker"),
                "Only the reviewed worker may change in installed custody.")
        verify_identities(receipt)
        peer = protected_identity()
        require(receipt["protectedPeer"] == peer
                and plistlib.loads(read_small(base, "protected-peer.plist", 0o440)) == peer,
                "Protected peer identity differs from installed custody.")
        return receipt

    # Refuse before stopping the running service.
    with directory(INPUT) as source, directory(BASE) as base:
        inspect(source, ROOT, 0o700, True)
        fd = open_file(source, "worker", ROOT, 0o600)
        try:
            require(digest(fd, LIMITS["worker"]) == pins["worker"],
                    "Payload does not match its source pin.")
        finally:
            os.close(fd)
        verify_native_worker(source, 0o600)
        installed_receipt(base)
    with directory("/Library/LaunchDaemons") as daemons:
        verify_stop_definition(read_small(daemons, LABEL + ".plist", 0o644))
    lifecycle("stop")
    with directory(INPUT) as source, directory(BASE) as base:
        receipt = installed_receipt(base)
        with directory(BASE + "/payload") as payload:
            inspect(payload, ROOT, 0o750, True)
            discard(payload, ".worker.next")
            copy_payload(source, payload, "worker", pins["worker"], 0o550, ".worker.next")
            os.rename(".worker.next", "worker", src_dir_fd=payload, dst_dir_fd=payload)
            os.fsync(payload)
            verify_native_worker(payload, 0o550)
        with directory("/Library/PrivilegedHelperTools") as helpers:
            write_replacement(helpers, LABEL + "-install.py", code, 0o644)
        socket_directory(create=True)
        with directory("/Library/LaunchDaemons") as daemons:
            write_replacement(daemons, LABEL + ".plist", daemon(receipt["protectedPeer"]), 0o644)
        receipt["pins"] = pins
        receipt["installerSHA256"] = hashlib.sha256(code).hexdigest()
        write_replacement(base, "receipt.plist", plistlib.dumps(receipt, sort_keys=True), 0o600)
    lifecycle("start")


def loaded():
    result = command(["/bin/launchctl", "print", "system/" + LABEL])
    if result.returncode == 0:
        return True
    require(b"Could not find service" in result.stderr,
            "Cannot determine the fixed worker service state.")
    return False


def start_worker():
    require(not loaded(), "Worker service is already loaded. Stop through its lifecycle owner.")
    checked(["/bin/launchctl", "bootstrap", "system", PLIST])
    require(loaded(), "Worker did not enter launchd. Inspect startup before retrying.")
    print("Worker loaded. Guest and member readiness require their separate owners.")


def lifecycle(action):
    if action in ("start", "verify"):
        admission(expire_quarantine=action == "start")
        if action == "verify":
            print("Worker custody verified. This is not member readiness.")
            return
        with directory(BASE) as base:
            if MEDIA_START not in os.listdir(base):
                start_worker()
            else:
                require(read_small(base, MEDIA_START, 0o600) == b"start\n",
                        "Pending guest-media start marker is invalid.")
                if not loaded():
                    if worker_disabled():
                        set_worker_disabled(False)
                    start_worker()
                discard(base, DISK_RECOVERY)
                discard(base, MEDIA_START)
                os.fsync(base)
    elif action == "stop":
        # Stop remains available for damaged payloads, but never controls another service.
        with directory("/Library/LaunchDaemons") as daemons:
            verify_stop_definition(read_small(daemons, LABEL + ".plist", 0o644))
        if loaded():
            checked(["/bin/launchctl", "bootout", "system/" + LABEL], timeout=150)
        deadline = time.monotonic() + 120
        while loaded():
            require(time.monotonic() < deadline, "Worker stop is unconfirmed. Retain all disk custody.")
            time.sleep(0.25)
        print("Worker unloaded. Disk custody is retained, not deleted or replaced.")
    elif action == "status":
        print("Worker service is loaded." if loaded() else "Worker service is unloaded.")
    else:
        raise Refused("Unknown fixed worker lifecycle operation.")


def stop_for_release(*, on_timeout=None, allow_prior_boot=False):
    with directory("/Library/LaunchDaemons") as daemons:
        verify_stop_definition(read_small(daemons, LABEL + ".plist", 0o644))
    with directory(BASE + "/state") as state:
        inspect(state, ROOT, 0o750, True)
        require_disk_reservation_space(state, extra=MEDIA_IMPORT_HEADROOM)
        fd = open_file(state, "disk.img", IDENTITY, 0o600)
        try:
            boot = current_host_boot()
            deadline = time.monotonic() + 120
            requested = False
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        require(requested and on_timeout is not None,
                                "Worker disk custody did not settle in time. Retain maintenance.")
                        on_timeout(fd, boot)
                        return
                    if not requested:
                        require(disk_xattr(fd, OWNER_XATTR) == b"v2:" + boot,
                                "Running worker does not advertise safe release shutdown.")
                        checked(["/bin/launchctl", "kill", "SIGUSR2", "system/" + LABEL])
                        requested = True
                    time.sleep(0.25)
                else:
                    confirm_clean_shutdown(fd, boot, allow_prior_boot=allow_prior_boot)
                    lifecycle("stop")
                    return
        finally:
            os.close(fd)


@contextlib.contextmanager
def paired_release_lock(owner, recover, durable=False):
    with directory("/private/var") as var, release_run_directory(var) as run:
        deadline = time.monotonic() + 60
        created = False
        while True:
            if recover:
                try:
                    fd = os.open(RELEASE_LOCK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                 dir_fd=run)
                    break
                except FileNotFoundError:
                    require(durable, "No durable paired preparation permits rebuilding the release lock.")
            # Publish the directory with its owner already present. An ownerless lock can
            # belong to storage maintenance, which does not take this flock.
            temporary = f".{RELEASE_LOCK}-{uuid.uuid4().hex}"
            os.mkdir(temporary, 0o700, dir_fd=run)
            fd = os.open(temporary, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=run)
            published = False
            try:
                release_lock_info(fd, require_daemon=False)
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                os.fchown(fd, ROOT, RELEASE_GROUP)
                write_new(fd, RELEASE_OWNER, owner)
                try:
                    rename_entries(run, temporary, run, RELEASE_LOCK, RENAME_EXCL)
                    published = created = True
                    break
                except FileExistsError:
                    require(time.monotonic() < deadline,
                            "The native deployment lock is still held. Inspect its owner.")
            finally:
                if not published:
                    discard(fd, RELEASE_OWNER)
                    os.close(fd)
                    os.rmdir(temporary, dir_fd=run)
            if not recover:
                time.sleep(2)
        try:
            info = release_lock_info(fd, require_daemon=True)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(os.path.samestat(info, os.stat(RELEASE_LOCK, dir_fd=run, follow_symlinks=False))
                    and RELEASE_OWNER in os.listdir(fd)
                    and read_small(fd, RELEASE_OWNER, 0o600) == owner,
                    "The native deployment lock belongs to a different release.")
            hold = [recover and not created]
            try:
                yield hold
            finally:
                if not hold[0]:
                    current = os.stat(RELEASE_LOCK, dir_fd=run, follow_symlinks=False)
                    require(os.path.samestat(info, current)
                            and read_small(fd, RELEASE_OWNER, 0o600) == owner,
                            "The release lock changed; its owner must settle it.")
                    retired = f".{RELEASE_LOCK}-{uuid.uuid4().hex}"
                    rename_entries(run, RELEASE_LOCK, run, retired, RENAME_EXCL)
                    discard(fd, RELEASE_OWNER)
                    os.rmdir(retired, dir_fd=run)
                else:
                    print("Paired deployment remains locked. Keep maintenance and inspect recovery.",
                          file=sys.stderr)
        finally:
            os.close(fd)


def preflight_paired_stage(hold, archive, archive_sha, installer_sha, pins, changed):
    code = installer_source()
    require(hashlib.sha256(code).hexdigest() == installer_sha,
            "The staged installer does not match the reviewed SHA256.")
    require(digest(archive.fileno(), os.fstat(archive.fileno()).st_size) == archive_sha,
            "The staged backend archive does not match the reviewed SHA256.")
    archive.seek(0)
    source_path = hold + "/payload"
    if not changed:
        require(not os.path.lexists(source_path), "A host-only release cannot supply guest media.")
        return
    with directory(source_path) as source:
        inspect(source, ROOT, 0o700, True)
        require(set(os.listdir(source)) == changed, "Unexpected staged guest-media inputs.")
        for name in sorted(changed):
            fd = open_file(source, name, ROOT, 0o600)
            try:
                require(digest(fd, LIMITS[name]) == pins[name],
                        f"Staged {name} does not match its source pin.")
            finally:
                os.close(fd)
        if "worker" in changed:
            verify_native_worker(source, 0o600, input_path=source_path)


def paired_host_record(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as record:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 16 * 1024,
                "Invalid retained host release record.")
        data = record.read(16 * 1024 + 1)
    require(len(data) <= 16 * 1024, "Invalid retained host release record.")
    value = json.loads(data)
    require(isinstance(value, dict), "Invalid retained host release record.")
    return value


def paired_release(host, archive_sha, installer_sha, expected_predecessor, *,
                   recover=False, host_only=False):
    pair = host, archive_sha
    require(re.fullmatch(r"[a-f0-9]{40}", host) and
            all(re.fullmatch(r"[a-f0-9]{64}", pin) for pin in (archive_sha, installer_sha)),
            "Select the full reviewed source commit, archive SHA256 and installer SHA256.")
    require(re.fullmatch(r"[a-f0-9]{40}", expected_predecessor) and host != expected_predecessor,
            "Select a distinct full reviewed predecessor commit.")
    if host_only:
        previous = pins = production_pins()
        changed = set()
    else:
        previous, pins, changed = media_replacement_contract()
        require(previous["worker"] == MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256,
                "No reviewed clean-shutdown predecessor is pinned for this transition.")
    hold = os.path.dirname(os.path.abspath(__file__))
    release_id = f"{host} {archive_sha} {installer_sha}\n".encode("ascii")
    preparation_id = release_id + f"{expected_predecessor}\n".encode("ascii")
    if host_only:
        preparation_id += b"host-only\n"
    releases = PROTECTED_HOME + "/releases"
    with directory(hold) as stage:
        inspect(stage, ROOT, 0o700, True)
        with os.fdopen(open_file(stage, "backend.tgz", ROOT, 0o600), "rb") as archive, \
                paired_archive_lease(archive):
            durable = PAIRED_PREPARATION in os.listdir(stage)
            if durable:
                require(read_small(stage, PAIRED_PREPARATION, 0o600) == preparation_id,
                        "The retained preparation belongs to a different paired release.")
            with paired_release_lock(release_id, recover, durable) as retain, locked(), directory(BASE) as base:
                preflight_paired_stage(hold, archive, archive_sha, installer_sha, pins, changed)
                entries = set(os.listdir(base))
                require(not entries.intersection({COLD_PAIR, DISK_RECOVERY}),
                        "A cold release or stopped-disk recovery already owns the worker.")
                if host_only:
                    require(not entries.intersection({PAIRED_STAGE, MEDIA_STAGE, MEDIA_START}),
                            "A guest release needs recovery before host-only publication.")
                generation = paired_host_record(releases + "/generation.json")
                if generation is not None:
                    require(recover and durable and
                            (generation["sourceCommit"], generation["transportSha256"],
                             generation["predecessor"]) == (*pair, expected_predecessor),
                            "The prepared host generation does not belong to this paired release.")
                service = PROTECTED_HOME + "/service"
                installed = paired_host_record(service + "/grogu-release.json")
                installed_host = installed["sourceCommit"] if installed is not None else None
                prepare = generation is None and (not recover or installed_host != host)
                if prepare:
                    require(installed_host == expected_predecessor,
                            "The reviewed host predecessor changed before native admission.")
                    require(not entries.intersection({PAIRED_STAGE, MEDIA_STAGE, MEDIA_START}),
                            "Another worker release needs recovery.")
                else:
                    require(installed_host in (expected_predecessor, host) or (
                        installed_host is None and (host_only or PAIRED_STAGE in entries)
                        and not os.path.lexists(service)),
                        "The reviewed host generation changed before native admission.")
                if recover:
                    retain[0] = True
                temporary = ()
                if os.path.isdir(releases):
                    temporary = tuple(name for name in os.listdir(releases) if re.fullmatch(
                        r"generation\.json\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", name))
                if generation is not None and temporary:
                    # A stop between link and unlink can leave a second name for the record.
                    checked(["/usr/bin/sudo", "-n", "-u", PROTECTED_ACCOUNT, "/bin/rm", "-f",
                             *(releases + "/" + name for name in temporary)], timeout=30)
                if prepare:
                    admission(previous, disk_headroom=MEDIA_IMPORT_HEADROOM, expire_quarantine=True)
                    protected_release_phase("entry-pin-check", "paired-release-v1")
                    names = ("candidate", "candidate.tar", "preflight-home")
                    if not durable:
                        require(not service_disabled(PROTECTED_RUNTIME),
                                "The release cannot take over an existing runtime inhibit.")
                        require(not temporary and not any(os.path.lexists(releases + "/" + name)
                                                          for name in names),
                                "An unrelated release has unfinished preparation.")
                        write_replacement(stage, PAIRED_PREPARATION, preparation_id, 0o600)
                    else:
                        require(recover, "Use recover-paired for a retained preparation.")
                        checked(["/usr/bin/sudo", "-n", "-u", PROTECTED_ACCOUNT, "/bin/rm", "-rf",
                                 *(releases + "/" + name for name in (*names, *temporary))],
                                timeout=300)
                        if host_only and protected_runtime_loaded() and protected_entry_in_maintenance():
                            protected_release_phase("paired-preparation-clean", timeout=650)
                    retain[0] = True
                    try:
                        prepare_args = (("prepare-host-only", "backend", *pair, json.dumps(pins))
                                        if host_only else ("prepare-checked", "backend", *pair))
                        protected_release_phase(*prepare_args,
                                                archive=archive, timeout=3600)
                    except subprocess.CalledProcessError as error:
                        if error.returncode == 1 and protected_runtime_loaded():
                            protected_release_phase("paired-preparation-clean", timeout=650)
                            discard(stage, PAIRED_PREPARATION)
                            os.fsync(stage)
                            retain[0] = False
                        raise

                source_path = hold + "/payload"
                runtime_loaded = protected_runtime_loaded()
                promoted_unchecked = (installed_host == host and generation is not None
                                      and generation["phase"] == "prepared")
                resume_checked = False
                if host_only:
                    if not prepare:
                        admission(pins)
                    needs_activation = installed_host != host
                    needs_check = needs_activation or (generation is not None
                                                       and generation["phase"] == "prepared")
                    if runtime_loaded and needs_check:
                        if installed_host is not None and not promoted_unchecked:
                            protected_release_phase(
                                "drain" if protected_entry_in_maintenance() else "begin")
                        else:
                            require(protected_entry_in_maintenance(),
                                    "An interrupted host promotion requires entry maintenance.")
                        transition_protected_runtime("stop")
                        runtime_loaded = False
                    if needs_activation:
                        inhibit_protected_runtime_start()
                        try:
                            protected_release_phase("activate-paired", *pair, timeout=1250)
                        except subprocess.CalledProcessError as error:
                            current = paired_host_record(service + "/grogu-release.json")
                            if (error.returncode == 1 and current is not None
                                    and current["sourceCommit"] == expected_predecessor):
                                set_service_disabled(PROTECTED_RUNTIME, False)
                                transition_protected_runtime("start")
                                protected_release_phase("ready", timeout=650)
                                discard(stage, PAIRED_PREPARATION)
                                os.fsync(stage)
                                retain[0] = False
                            raise
                    if not runtime_loaded and (needs_check or generation is not None):
                        try:
                            protected_release_phase("resume-check", *pair)
                        except subprocess.CalledProcessError as error:
                            current = paired_host_record(service + "/grogu-release.json")
                            if (error.returncode == 1 and current is not None
                                    and current["sourceCommit"] == host
                                    and service_disabled(PROTECTED_RUNTIME)
                                    and not protected_runtime_loaded()
                                    and protected_entry_in_maintenance()):
                                # Forward recovery needs to take custody of this stopped release.
                                retain[0] = False
                            raise
                    resume_checked = True
                elif runtime_loaded and entries.intersection({PAIRED_STAGE, MEDIA_START}):
                    require(protected_entry_in_maintenance(),
                            "The pending paired release requires entry maintenance.")
                    # The predecessor may have moved before the candidate took its name.
                    if installed_host is not None and not promoted_unchecked:
                        protected_release_phase("drain")
                    transition_protected_runtime("stop")
                    runtime_loaded = False
                if PAIRED_STAGE in entries:
                    if loaded():
                        stop_for_release(allow_prior_boot=recover and durable)
                    inhibit_protected_runtime_start()
                    resume_paired_media(expected_pair=pair, input_path=source_path,
                                        allow_prior_boot=recover and durable)
                    resume_checked = True
                elif not host_only:
                    require(MEDIA_STAGE not in entries,
                            "An unrecorded worker stage requires inspection before recovery.")
                    installed = plistlib.loads(read_small(base, "receipt.plist", 0o600))["pins"]
                    if installed == previous and MEDIA_START not in entries:
                        admission(previous, disk_headroom=MEDIA_IMPORT_HEADROOM)
                        require(read_prepared_pair() == pair,
                                "The prepared host generation does not belong to this release.")
                        if runtime_loaded:
                            protected_release_phase("drain" if protected_entry_in_maintenance() else "begin")
                            transition_protected_runtime("stop")
                            runtime_loaded = False
                        require_paired_maintenance()
                        if loaded():
                            stop_for_release(allow_prior_boot=recover and durable)
                        inhibit_protected_runtime_start()
                        activate_paired_release(input_path=source_path, expected_pair=pair,
                                                allow_prior_boot=recover and durable)
                    else:
                        admission(pins)

                if not runtime_loaded and not resume_checked:
                    protected_release_phase("resume-check", *pair)
                if not host_only:
                    if runtime_loaded:
                        require(loaded(), "The promoted runtime has no candidate worker.")
                    if not loaded() or MEDIA_START in os.listdir(base):
                        lifecycle("start")
                if not runtime_loaded:
                    if service_disabled(PROTECTED_RUNTIME):
                        set_service_disabled(PROTECTED_RUNTIME, False)
                    transition_protected_runtime("start")
                try:
                    protected_release_phase("resume-paired", *pair, timeout=1250)
                except subprocess.CalledProcessError as error:
                    if host_only and error.returncode == 1:
                        retained = paired_host_record(releases + "/generation.json")
                        if (retained is not None and retained.get("phase") == "checked"
                                and retained.get("sourceCommit") == host
                                and retained.get("transportSha256") == archive_sha
                                and protected_entry_in_maintenance()):
                            retain[0] = False
                    raise
                retain[0] = False


def main(arguments):
    if arguments and arguments[0] in (
            "release-paired", "recover-paired", "release-host-only", "recover-host-only"):
        require(len(arguments) == 5,
                "Paired release commands require HOST ARCHIVE_SHA256 INSTALLER_SHA256 PREDECESSOR.")
        require(sys.platform == "darwin" and os.uname().machine == "arm64" and os.geteuid() == 0,
                "This fixed owner requires a native administrator grant on arm64 macOS.")
        os.umask(0o077)
        paired_release(*arguments[1:], recover=arguments[0].startswith("recover-"),
                       host_only=arguments[0].endswith("-host-only"))
        return
    recovering_disk = (len(arguments) == 2 and arguments[0] == "recover-disk"
                       and re.fullmatch(r"[0-9]+:[1-9][0-9]*", arguments[1]))
    reclaiming = (len(arguments) == 2 and arguments[0] == "expire-quarantine"
                  and re.fullmatch(r"[0-9]{1,11}", arguments[1]) and int(arguments[1]) <= DISK_BYTES)
    require(recovering_disk or reclaiming or len(arguments) == 1 and arguments[0] in (
        "bootstrap", "verify", "start", "stop", "stop-for-release", "status", "replace-worker",
        "activate-paired-release", "prepare-cold-paired-release", "activate-cold-paired-release",
        "resume-paired-release-media", "replace-guest-media", "rollback-guest-media",
        "retain-recovery-root", "preflight-member-files", "prepare-member-files"),
            "Usage: member-worker-install.py "
            "bootstrap|verify|start|stop|stop-for-release|status|replace-worker|"
            "activate-paired-release|prepare-cold-paired-release|activate-cold-paired-release|"
            "resume-paired-release-media|replace-guest-media|rollback-guest-media|"
            "retain-recovery-root|preflight-member-files|prepare-member-files|"
            "recover-disk DEVICE:INODE|expire-quarantine FREE_BYTES")
    # Refuse absent production before any lock, account, directory, disk, or launchd mutation.
    if recovering_disk or reclaiming or arguments[0] in (
            "bootstrap", "verify", "start", "replace-worker", "retain-recovery-root",
            "preflight-member-files", "prepare-member-files"):
        production_pins()
        if arguments[0] == "replace-worker":
            require(not MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST,
                    "This worker transition requires paired host activation.")
    elif arguments[0] in ("activate-paired-release", "prepare-cold-paired-release",
                          "activate-cold-paired-release", "resume-paired-release-media",
                          "replace-guest-media", "rollback-guest-media"):
        previous, _, _ = media_replacement_contract(arguments[0] == "rollback-guest-media")
        if arguments[0] != "rollback-guest-media":
            require(previous["worker"] == MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256,
                    "No reviewed clean-shutdown predecessor is pinned for this transition.")
        if arguments[0] == "replace-guest-media":
            require(not MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST,
                    "This guest-media transition requires paired host activation.")
    require(sys.platform == "darwin" and os.uname().machine == "arm64" and os.geteuid() == 0,
            "This fixed owner requires a native administrator grant on arm64 macOS.")
    if arguments[0] == "preflight-member-files":
        inspect_member_files(prepare=False)
        print("Member files preflight passed. No custody changes made.")
        return
    os.umask(0o077)
    with locked():
        if arguments[0] in ("verify", "start", "replace-worker"):
            with directory(BASE) as base:
                entries = set(os.listdir(base))
                require(MEDIA_STAGE not in entries and PAIRED_STAGE not in entries and COLD_PAIR not in entries
                        and (arguments[0] != "replace-worker" or MEDIA_START not in entries),
                        "Previous media replacement needs recovery.")
                require(DISK_RECOVERY not in entries or arguments[0] == "start" and MEDIA_START in entries,
                        "Resume the stopped-disk recovery before starting or changing the worker.")
        if recovering_disk:
            recover_disk(arguments[1], production_pins())
        elif reclaiming:
            admission(disk_headroom=None, expire_quarantine=True, quarantine_floor=int(arguments[1]))
        elif arguments[0] == "retain-recovery-root":
            pins = production_pins()
            admission(pins)
            with directory(BASE) as base, directory(INPUT) as source:
                inspect(source, ROOT, 0o700, True)
                retain_recovery_root(base, source, pins["root.img"])
            print("Verified pristine recovery root retained under installed worker custody.")
        elif arguments[0] == "bootstrap":
            bootstrap()
        elif arguments[0] == "prepare-member-files":
            prepare_member_files()
        elif arguments[0] == "replace-worker":
            replace_worker()
        elif arguments[0] == "activate-paired-release":
            activate_paired_release()
        elif arguments[0] == "prepare-cold-paired-release":
            prepare_cold_paired_release()
        elif arguments[0] == "activate-cold-paired-release":
            activate_cold_paired_release()
        elif arguments[0] == "resume-paired-release-media":
            resume_paired_media()
        elif arguments[0] == "stop-for-release":
            stop_for_release()
        elif arguments[0] == "replace-guest-media":
            with stopped_release_disk():
                replace_guest_media()
        elif arguments[0] == "rollback-guest-media":
            replace_guest_media(reverse=True)
        else:
            lifecycle(arguments[0])


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (Refused, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit("Worker operation refused: " + str(error))
