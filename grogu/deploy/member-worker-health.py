"""Trusted synthetic guest probe. This is not a job supervisor or shell RPC."""

import os
from pathlib import Path
import socket
import struct
import time

PORT = 4050
REQUEST = b"grogu-prototype-health-v1\n"
RESPONSE = b"noble-arm64-networkless-v1\n"
FRAME_LIMIT = 256


def receive_exact(connection, count, deadline):
    result = bytearray()
    while len(result) < count:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("The health connection expired.")
        connection.settimeout(remaining)
        chunk = connection.recv(count - len(result))
        if not chunk:
            raise ValueError("Truncated health frame.")
        result.extend(chunk)
    return bytes(result)


def handshake(connection):
    deadline = time.monotonic() + 5
    count = struct.unpack("!I", receive_exact(connection, 4, deadline))[0]
    if count > FRAME_LIMIT or count != len(REQUEST):
        raise ValueError("Invalid health frame length.")
    if receive_exact(connection, count, deadline) != REQUEST:
        raise ValueError("Unknown health request.")
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("The health connection expired.")
    connection.settimeout(remaining)
    connection.sendall(struct.pack("!I", len(RESPONSE)) + RESPONSE)


def validate_environment(*, native_proof=False):
    release = Path("/etc/os-release").read_text()
    if 'VERSION_ID="24.04"' not in release or "ID=ubuntu" not in release:
        raise RuntimeError("The probe requires Ubuntu Noble.")
    if os.uname().machine != "aarch64":
        raise RuntimeError("The probe requires arm64.")
    expected_devices = {"lo", "eth0"} if native_proof else {"lo"}
    if {entry.name for entry in Path("/sys/class/net").iterdir()} != expected_devices:
        raise RuntimeError("Guest network devices differ from the selected boot mode.")
    if any(" - virtiofs " in line or " - 9p " in line
           for line in Path("/proc/self/mountinfo").read_text().splitlines()):
        raise RuntimeError("A shared guest filesystem exists.")


def main():
    validate_environment()
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.settimeout(120)
        listener.bind((socket.VMADDR_CID_ANY, PORT))
        listener.listen(1)
        connection, peer = listener.accept()
        with connection:
            if peer[0] != socket.VMADDR_CID_HOST:
                raise RuntimeError("The health peer is not the host.")
            handshake(connection)


if __name__ == "__main__":
    main()
