"""Exact-byte temporary file operations on a supervisor-owned scratch filesystem."""

import base64
import errno
import hashlib
import os
import stat

from member_worker_relay_protocol import (
    CHUNK_BYTES, JOURNAL_RESTORE_CHUNK_BYTES, SCRATCH_BYTES, TEXT_BYTES, Refused, decode_chunk,
    handle, journal_offset,
    relative_path, validate_journal_chunk,
)


UID = 10001
GID = 10001
BROWSER_MODULE_BYTES = 32910
BROWSER_MODULE_SHA256 = "5e9499b4c5b29ee7dcec82d433d060ef81c3abe6582919475b36df800c3da048"


def file_identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


class NativeJournalTransfer:
    """Custody for one allocated job's two fixed SDK journal files."""

    names = frozenset(("events.jsonl", "workspace.yaml"))

    def __init__(self, root, journal, limit=SCRATCH_BYTES, *, on_disk_exhausted=None):
        self.root = root
        self.limit = limit
        self.storage_full = False
        self.on_disk_exhausted = on_disk_exhausted
        self.lease_id = handle(journal["leaseId"])
        state = root / "session-state"
        for path in (root, state):
            path.mkdir(mode=0o700)
            os.chown(path, UID, GID)
        self.restored = {}
        self.sealed = {}
        self.admitted_sizes = {}
        self.prefixes = {}
        self.session_id = handle(journal["sessionId"])
        path = state / self.session_id
        path.mkdir(mode=0o700)
        os.chown(path, UID, GID)
        self.phase = "restore" if journal["restore"] else "waiting"

    def _admit(self, request, phase):
        if self.phase != phase or request["leaseId"] != self.lease_id:
            raise Refused("not-ready")
        name = request["name"]
        if name not in self.names:
            raise Refused("invalid_path")
        return name, journal_offset(request["offset"],
                                    JOURNAL_RESTORE_CHUNK_BYTES if phase == "restore" else CHUNK_BYTES)

    def _file(self, name, flags):
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        parent = os.open(self.root, directory_flags)
        try:
            for part in ("session-state", self.session_id):
                child = os.open(part, directory_flags, dir_fd=parent)
                os.close(parent)
                parent = child
            fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=parent)
        finally:
            os.close(parent)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            os.close(fd)
            raise Refused("invalid_path")
        return fd, info

    def restore(self, request):
        name, offset = self._admit(request, "restore")
        chunk = request["chunk"]
        data = validate_journal_chunk(chunk, offset)
        total = chunk["totalBytes"]
        previous = self.restored.get(name)
        if (previous is None and offset != 0
                or previous is not None and (previous != (offset, total) or offset >= total)
                or total + sum(size for other, (_, size) in self.restored.items() if other != name)
                   > self.limit):
            raise Refused("invalid_range")
        flags = os.O_WRONLY if offset else os.O_WRONLY | os.O_CREAT | os.O_EXCL
        try:
            fd, info = self._file(name, flags)
            try:
                if info.st_size != offset:
                    raise Refused("invalid_range")
                if offset == 0:
                    os.fchown(fd, UID, GID)
                os.lseek(fd, offset, os.SEEK_SET)
                written = 0
                while written < len(data):
                    count = os.write(fd, data[written:])
                    if not count:
                        raise Refused("file_write_failed")
                    written += count
            finally:
                os.close(fd)
        except OSError as error:
            self._raise_storage_error(error)
        end = offset + len(data)
        self.restored[name] = (end, total)
        return {"nextOffset": end, "complete": end == total}

    def begin(self):
        if self.ready():
            self.admitted_sizes = {name: total for name, (_, total) in self.restored.items()}
            self.phase = "running"
            return
        raise Refused("not-ready")

    def ready(self):
        return (self.phase == "waiting" or self.phase == "restore"
                and self.restored.keys() == self.names
                and all(offset == total for offset, total in self.restored.values()))

    def seal(self):
        # The native job calls this only after its SDK writer settles or waits for admission.
        if self.phase != "running":
            raise Refused("not-ready")
        try:
            self._seal()
        except OSError as error:
            self._raise_storage_error(error)

    def _raise_storage_error(self, error):
        if error.errno in (errno.ENOSPC, errno.EDQUOT):
            self.report_disk_exhaustion()
            raise Refused("storage-full") from error
        raise error

    def report_disk_exhaustion(self):
        self.storage_full = True
        if self.on_disk_exhausted is not None:
            self.on_disk_exhausted()

    def _seal(self):
        sealed = {}
        prefixes = {}
        for name in self.names:
            fd, info = self._file(name, os.O_RDONLY)
            try:
                if not 0 < info.st_size:
                    raise Refused("invalid_range")
                if info.st_size + sum(size for _, size, _ in sealed.values()) > self.limit:
                    self.storage_full = True
                    raise Refused("storage-full")
                digest = hashlib.sha256()
                prior = self.admitted_sizes.get(name, 0)
                split = prior if 0 < prior < info.st_size else 0
                tail = hashlib.sha256() if split else None
                prefix = None
                remaining = info.st_size
                while remaining:
                    offset = info.st_size - remaining
                    count = min(remaining, CHUNK_BYTES)
                    if offset < split:
                        count = min(count, split - offset)
                    data = os.read(fd, count)
                    if not data:
                        raise Refused("conflict")
                    digest.update(data)
                    remaining -= len(data)
                    if tail is not None:
                        if offset >= split:
                            tail.update(data)
                        elif offset + len(data) == split:
                            prefix = {"bytes": split, "sha256": digest.hexdigest(),
                                      "recordBoundary": data[-1] == 10}
                identity = file_identity(info)
                if identity != file_identity(os.fstat(fd)):
                    raise Refused("conflict")
                sealed[name] = identity, info.st_size, digest.hexdigest()
                if prefix is not None:
                    prefixes[name] = {**prefix, "tailSha256": tail.hexdigest()}
            finally:
                os.close(fd)
        self.sealed = sealed
        self.prefixes = prefixes
        self.phase = "sealed"

    def resume_after_admission(self):
        if self.phase != "sealed":
            raise Refused("not-ready")
        self.admitted_sizes = {name: size for name, (_, size, _) in self.sealed.items()}
        self.sealed = {}
        self.phase = "running"

    def select_fork(self, session_id):
        session_id = handle(session_id)
        if self.phase != "running" or session_id == self.session_id:
            raise Refused("not-ready")
        self.admitted_sizes = {}
        self.session_id = session_id

    def manifest(self, request):
        if self.phase != "sealed" or request["leaseId"] != self.lease_id:
            raise Refused("not-ready")
        return {"leaseId": self.lease_id, "sdkSessionId": self.session_id,
                "files": [{"name": name, "bytes": size, "sha256": sha,
                           **({"prefix": self.prefixes[name]} if name in self.prefixes else {})}
                          for name, (_, size, sha) in sorted(self.sealed.items())]}

    def read(self, request):
        name, offset = self._admit(request, "sealed")
        identity, total, _ = self.sealed[name]
        count = min(CHUNK_BYTES, total - offset)
        if not 0 < count <= request["limit"] <= CHUNK_BYTES:
            raise Refused("invalid_range")
        fd, info = self._file(name, os.O_RDONLY)
        try:
            if file_identity(info) != identity:
                raise Refused("conflict")
            data = os.pread(fd, count, offset)
            if len(data) != count or file_identity(os.fstat(fd)) != identity:
                raise Refused("conflict")
        finally:
            os.close(fd)
        return {"data": base64.b64encode(data).decode("ascii"), "totalBytes": total,
                "eof": offset + count == total}


def browser_paths(identity):
    identity = handle(identity)
    return ("member-tools/browser.mjs", f"member-tools/{identity}-code.js",
            f"member-tools/{identity}-launch.mjs")


def browser_launcher(identity):
    code = browser_paths(identity)[1]
    return ('import { readFile } from "node:fs/promises";\n'
            'import { runGuestBrowserEpisode } from "../member-tools/browser.mjs";\n'
            f'const code = await readFile("/work/{code}", "utf8");\n'
            'process.stdout.write(await runGuestBrowserEpisode({version:"member-browser-episode-v1",code}));').encode()


class Files:
    def __init__(self, work_fd, stage_fd):
        self.work_fd = work_fd
        self.stage_fd = stage_fd
        self.device = os.fstat(work_fd).st_dev
        self.transfer = None
        self.staged = []
        self.browser = None

    def parent(self, path, create=False):
        parts = relative_path(path)
        fd = os.dup(self.work_fd)
        try:
            for part in parts[:-1]:
                if create:
                    try:
                        os.mkdir(part, 0o700, dir_fd=fd)
                        os.chown(part, UID, GID, dir_fd=fd, follow_symlinks=False)
                    except FileExistsError:
                        pass
                next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                  dir_fd=fd)
                info = os.fstat(next_fd)
                if info.st_dev != self.device:
                    os.close(next_fd)
                    raise Refused("invalid_file")
                os.close(fd)
                fd = next_fd
            return fd, parts[-1]
        except BaseException:
            os.close(fd)
            raise

    def regular(self, parent_fd, name):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_dev != self.device or info.st_size > SCRATCH_BYTES):
            os.close(fd)
            raise Refused("invalid_file")
        return fd

    def target(self, parent_fd, name):
        try:
            fd = self.regular(parent_fd, name)
        except FileNotFoundError:
            return
        os.close(fd)

    def abort(self):
        if self.transfer is not None:
            os.close(self.transfer["fd"])
            try:
                os.unlink("pending", dir_fd=self.stage_fd)
            except FileNotFoundError:
                pass
            self.transfer = None

    def stage(self):
        return os.open("pending", os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                       0o600, dir_fd=self.stage_fd)

    def promote(self, fd, path):
        parent_fd, name = self.parent(path, create=True)
        try:
            self.target(parent_fd, name)
            os.fchmod(fd, 0o600)
            os.fchown(fd, UID, GID)
            os.fsync(fd)
            os.rename("pending", name, src_dir_fd=self.stage_fd, dst_dir_fd=parent_fd)
            os.fsync(parent_fd)
            return file_identity(os.fstat(fd)), file_identity(os.fstat(parent_fd))
        finally:
            os.close(parent_fd)

    def write(self, request):
        identity = {name: request[name] for name in
                    ("path", "transferId", "totalBytes", "sha256")}
        data = decode_chunk(request["data"])
        if self.transfer is None:
            if request["offset"] != 0:
                raise Refused("invalid_offset")
            self.staged = [entry for entry in self.staged if entry[0] != request["path"]]
            # Refuse an unsafe destination before retaining any incoming bytes.
            parent_fd, name = self.parent(request["path"], create=True)
            try:
                self.target(parent_fd, name)
            finally:
                os.close(parent_fd)
            self.transfer = {**identity, "fd": self.stage(), "offset": 0,
                             "digest": hashlib.sha256()}
        transfer = self.transfer
        if any(transfer[name] != value for name, value in identity.items()):
            raise Refused("transfer_busy")
        if request["offset"] != transfer["offset"]:
            raise Refused("invalid_offset")
        if not data and transfer["offset"] < transfer["totalBytes"]:
            raise Refused("invalid_bytes")
        try:
            self.write_all(transfer["fd"], data)
            transfer["digest"].update(data)
            transfer["offset"] += len(data)
            complete = transfer["offset"] == transfer["totalBytes"]
            if complete:
                if transfer["digest"].hexdigest() != transfer["sha256"]:
                    raise Refused("digest_mismatch")
                metadata, parent = self.promote(transfer["fd"], transfer["path"])
                self.staged = (self.staged + [
                    (transfer["path"], transfer["sha256"], metadata, parent)
                ])[-3:]
                os.close(transfer["fd"])
                self.transfer = None
            return {"nextOffset": transfer["offset"], "complete": complete}
        except (OSError, Refused):
            self.abort()
            raise

    @staticmethod
    def write_all(fd, data):
        offset = 0
        while offset < len(data):
            written = os.write(fd, data[offset:])
            if not written:
                raise Refused("file_write_failed")
            offset += written

    def read(self, path, offset, limit):
        parent_fd, name = self.parent(path)
        try:
            fd = self.regular(parent_fd, name)
        finally:
            os.close(parent_fd)
        try:
            size = os.fstat(fd).st_size
            if offset > size:
                raise Refused("invalid_offset")
            data = os.pread(fd, limit, offset)
            return {"data": base64.b64encode(data).decode("ascii"),
                    "eof": offset + len(data) == size, "totalBytes": size}
        finally:
            os.close(fd)

    def script(self, path):
        parent_fd, name = self.parent(path)
        try:
            fd = self.regular(parent_fd, name)
        finally:
            os.close(parent_fd)
        try:
            if not 0 < os.fstat(fd).st_size <= TEXT_BYTES:
                raise Refused("script_size")
        finally:
            os.close(fd)

    def edit(self, request):
        if self.transfer is not None:
            raise Refused("transfer_busy")
        self.staged = []
        parent_fd, name = self.parent(request["path"])
        try:
            source = self.regular(parent_fd, name)
        finally:
            os.close(parent_fd)
        pending = None
        try:
            size = os.fstat(source).st_size
            if size > 2 * 1024**2:
                raise Refused("edit_size")
            start, end = request["start"], request["end"]
            if end > size:
                raise Refused("invalid_range")
            data = decode_chunk(request["data"])
            new_size = size - (end - start) + len(data)
            if new_size > SCRATCH_BYTES:
                raise Refused("scratch_full")
            pending = self.stage()
            self.copy_range(source, pending, 0, start)
            self.write_all(pending, data)
            self.copy_range(source, pending, end, size)
            self.promote(pending, request["path"])
            return {"writtenBytes": new_size}
        finally:
            os.close(source)
            if pending is not None:
                os.close(pending)
                try:
                    os.unlink("pending", dir_fd=self.stage_fd)
                except FileNotFoundError:
                    pass

    def copy_range(self, source, destination, start, end):
        while start < end:
            data = os.pread(source, min(CHUNK_BYTES, end - start), start)
            if not data:
                raise Refused("file_changed")
            self.write_all(destination, data)
            start += len(data)

    def browser_admit(self, identity, path):
        paths = browser_paths(identity)
        staged, self.staged = self.staged, []
        if (self.browser is not None or self.transfer is not None or path != paths[2]
                or tuple(entry[0] for entry in staged) != paths):
            raise Refused("conflict")
        stage = os.fstat(self.stage_fd)
        if (stage.st_dev != self.device or stage.st_uid != 0
                or not stat.S_ISDIR(stage.st_mode) or stat.S_IMODE(stage.st_mode) != 0o700):
            raise Refused("invalid_file")
        os.mkdir("browser", 0o700, dir_fd=self.stage_fd)
        directory = os.open("browser", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                            dir_fd=self.stage_fd)
        self.browser = {"job": identity, "fd": directory, "files": [],
                        "directory": None, "ready": False}
        # These are active Job inputs, not retained outputs. The container never mounts stage.
        for index, (source_path, digest, expected, parent_identity) in enumerate(staged):
            parent, name = self.parent(source_path)
            try:
                if (parent_identity[:2] != staged[-1][3][:2]
                        or file_identity(os.fstat(parent)) != staged[-1][3]):
                    raise Refused("invalid_file")
                source = self.regular(parent, name)
                try:
                    before = file_identity(os.fstat(source))
                    if before != expected or not 0 < before[6] <= CHUNK_BYTES:
                        raise Refused("invalid_file")
                    payload = os.pread(source, CHUNK_BYTES + 1, 0)
                    if (len(payload) != before[6] or file_identity(os.fstat(source)) != before
                            or file_identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) != before
                            or file_identity(os.fstat(parent)) != staged[-1][3]
                            or hashlib.sha256(payload).hexdigest() != digest):
                        raise Refused("invalid_file")
                finally:
                    os.close(source)
            finally:
                os.close(parent)
            if index == 0:
                if (len(payload) != BROWSER_MODULE_BYTES
                        or digest != BROWSER_MODULE_SHA256):
                    raise Refused("invalid_file")
            elif index == 1:
                try:
                    code = payload.decode("utf-8", errors="strict")
                except UnicodeDecodeError:
                    raise Refused("invalid_file") from None
                if not any(not character.isspace() and character != "\ufeff" for character in code):
                    raise Refused("invalid_file")
            elif payload != browser_launcher(identity):
                raise Refused("invalid_file")
            destination = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                  0o600, dir_fd=directory)
            self.browser["files"].append((name, None, digest))
            try:
                self.write_all(destination, payload)
                os.fchmod(destination, 0o444)
                os.fsync(destination)
                self.browser["files"][-1] = (name, file_identity(os.fstat(destination)), digest)
            finally:
                os.close(destination)
        os.fsync(directory)
        self.browser["directory"] = file_identity(os.fstat(directory))
        self.browser["ready"] = True
        return {"ready": True}

    def browser_check(self, identity):
        snapshot = self.browser
        if snapshot is None or snapshot["job"] != identity or not snapshot["ready"]:
            raise Refused("conflict")
        directory = snapshot["fd"]
        info = os.fstat(directory)
        if (info.st_dev != self.device or info.st_uid != 0
                or stat.S_IMODE(info.st_mode) != 0o700
                or file_identity(info) != snapshot["directory"]
                or file_identity(os.stat("browser", dir_fd=self.stage_fd, follow_symlinks=False))
                != snapshot["directory"]):
            raise Refused("invalid_file")
        for name, expected, digest in snapshot["files"]:
            fd = self.regular(directory, name)
            try:
                before = file_identity(os.fstat(fd))
                if (before != expected or before[3] != os.fstat(self.stage_fd).st_uid
                        or stat.S_IMODE(before[2]) != 0o444):
                    raise Refused("invalid_file")
                payload = os.pread(fd, CHUNK_BYTES + 1, 0)
                if (len(payload) != before[6] or hashlib.sha256(payload).hexdigest() != digest
                        or file_identity(os.fstat(fd)) != before
                        or file_identity(os.stat(name, dir_fd=directory, follow_symlinks=False)) != before):
                    raise Refused("invalid_file")
            finally:
                os.close(fd)
        return {"ready": True}

    def browser_release(self, identity):
        snapshot = self.browser
        if snapshot is None:
            return {"settled": True}
        if snapshot["job"] != identity:
            raise Refused("conflict")
        directory = snapshot["fd"]
        info = os.stat("browser", dir_fd=self.stage_fd, follow_symlinks=False)
        held = os.fstat(directory)
        if (info.st_dev, info.st_ino) != (held.st_dev, held.st_ino):
            raise Refused("invalid_file")
        for name, _, _ in snapshot["files"]:
            os.unlink(name, dir_fd=directory)
        os.rmdir("browser", dir_fd=self.stage_fd)
        os.close(directory)
        self.browser = None
        return {"settled": True}

    def operation(self, request):
        op = request["op"]
        if op == "workspace.write":
            return self.write(request)
        if op == "workspace.read":
            return self.read(request["path"], request["offset"], request["limit"])
        if op == "workspace.edit":
            return self.edit(request)
        if op == "script-check":
            if self.transfer is not None:
                raise Refused("conflict")
            self.script(request["path"])
            return {}
        if op == "browser-admit":
            return self.browser_admit(request["jobId"], request["path"])
        if op == "browser-check":
            return self.browser_check(request["jobId"])
        if op == "browser-release":
            return self.browser_release(request["jobId"])
        raise Refused("invalid-request")
