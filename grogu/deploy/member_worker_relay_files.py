"""Exact-byte temporary file operations on a supervisor-owned scratch filesystem."""

import base64
import hashlib
import os
import stat

from member_worker_relay_protocol import (
    CHUNK_BYTES, SCRATCH_BYTES, TEXT_BYTES, Refused, decode_chunk, relative_path,
)


UID = 10001
GID = 10001


class Files:
    def __init__(self, work_fd, stage_fd):
        self.work_fd = work_fd
        self.stage_fd = stage_fd
        self.device = os.fstat(work_fd).st_dev
        self.transfer = None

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
        finally:
            os.close(parent_fd)

    def write(self, request):
        identity = {name: request[name] for name in
                    ("path", "transferId", "totalBytes", "sha256")}
        data = decode_chunk(request["data"])
        if self.transfer is None:
            if request["offset"] != 0:
                raise Refused("invalid_offset")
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
                self.promote(transfer["fd"], transfer["path"])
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
