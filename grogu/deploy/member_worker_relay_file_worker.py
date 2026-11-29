"""Private staging subprocess. No member code, root-shell RPC, or external endpoint."""

import errno
import json
import os
from pathlib import Path
import socket
import sys
import time

# Isolated Python excludes the script directory. Admit only this root-owned source directory.
LIBRARY = Path(__file__).resolve().parent
if os.geteuid() != 0 or LIBRARY.stat().st_uid != 0 or LIBRARY.stat().st_mode & 0o022:
    sys.exit("Private staging source custody unavailable.")
sys.path.insert(0, str(LIBRARY))

from member_worker_relay_files import Files
from member_worker_relay_protocol import Refused, handle, receive_exact
from member_worker_resources import CGROUP, GUEST_ROOT


def main():
    if len(sys.argv) != 3:
        raise Refused("invalid-request")
    identity = handle(sys.argv[2])
    group = CGROUP / ("grogu-relay-" + identity) / "staging"
    (group / "cgroup.procs").write_text(str(os.getpid()))
    mount = GUEST_ROOT / "relay/mounts" / identity
    work_fd = os.open(mount / "work", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    stage_fd = os.open(mount / "stage", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    files = Files(work_fd, stage_fd)
    try:
        with socket.socket(fileno=int(sys.argv[1])) as connection:
            ready = b'{"ready":true}'
            connection.sendall(len(ready).to_bytes(4, "big") + ready)
            while True:
                header = receive_exact(connection, 4, time.monotonic() + 3600)
                size = int.from_bytes(header, "big")
                if not 0 < size <= 96 * 1024:
                    raise Refused("invalid_frame")
                request = json.loads(receive_exact(connection, size, time.monotonic() + 5))
                try:
                    op = request["op"]
                    if op == "workspace.write":
                        result = files.write(request)
                    elif op == "workspace.read":
                        result = files.read(request["path"], request["offset"], request["limit"])
                    elif op == "workspace.edit":
                        result = files.edit(request)
                    elif op == "script-check":
                        if files.transfer is not None:
                            raise Refused("conflict")
                        files.script(request["path"])
                        result = {}
                    else:
                        raise Refused("invalid-request")
                except Refused as error:
                    result = {"error": error.code}
                except OSError as error:
                    result = {"error": "scratch_full" if error.errno in
                              (errno.ENOSPC, errno.EDQUOT) else "invalid_file"}
                payload = json.dumps(result, separators=(",", ":")).encode()
                connection.settimeout(4)
                connection.sendall(len(payload).to_bytes(4, "big") + payload)
    finally:
        files.abort()
        os.close(work_fd)
        os.close(stage_fd)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, Refused):
        sys.exit("Private staging connection unavailable.")
