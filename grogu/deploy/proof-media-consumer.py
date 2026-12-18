#!/usr/bin/env python3
"""Hold a native proof media producer while its consumer renews custody."""

import os
from pathlib import Path
import re
import stat
import sys
import time


RENEWAL_WINDOW = 300


class ProofConsumer:
    def __init__(self, path, now):
        self.path = path
        self.expires = now + RENEWAL_WINDOW
        self.renewed = None

    def marker(self, name):
        try:
            info = (self.path / name).lstat()
        except FileNotFoundError:
            return None
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_nlink != 1 or info.st_size != 0 or info.st_mode & 0o022):
            raise ValueError(f"Invalid proof custody marker: {name}.")
        return info

    def pending(self, now):
        if self.marker("consumer.done"):
            return False
        if now >= self.expires:
            raise TimeoutError("Proof media consumer stopped renewing custody.")
        if heartbeat := self.marker("consumer.heartbeat"):
            current = (heartbeat.st_ino, heartbeat.st_mtime_ns)
            if current != self.renewed:
                self.renewed = current
                self.expires = now + RENEWAL_WINDOW
        return True


def main():
    path = Path(os.environ.get("GROGU_MEDIA", ""))
    if (os.geteuid() != 0 or path.parent != Path("/private/var/db")
            or not re.fullmatch(r"ai\.grogu\.media-[a-f0-9]{40}-[a-zA-Z0-9_]+", path.name)
            or path.resolve(strict=True) != path or path.stat().st_uid != 0
            or path.stat().st_mode & 0o022):
        raise ValueError("Run under the native root-owned proof media lease.")
    consumer = ProofConsumer(path, time.monotonic())
    if not consumer.marker(".grogu-media-lease"):
        raise ValueError("Native proof media lease marker is missing.")
    while consumer.pending(time.monotonic()):
        time.sleep(5)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(f"Proof media custody: {error}")
