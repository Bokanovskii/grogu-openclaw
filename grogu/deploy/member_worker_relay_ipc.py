"""Fixed guest-only Unix IPC. Each socket handler captures one actual owned Job."""

import json
import os
from pathlib import Path
import socket
import struct
import threading
import time

from member_worker_relay_protocol import (
    FRAME_BYTES, Refused, handle, integer, receive_exact, send, unique_object,
)
from member_worker_relay_network import validate_guest_packets
from member_worker_resources import GUEST_ROOT


VERSION = "member-network-job-v1"


class JobEndpoint:
    def __init__(self, network):
        self.network = network
        self.directory = GUEST_ROOT / "relay/channels" / handle(network.job.identity)
        self.directory.mkdir(mode=0o700)
        self.path = self.directory / "network.sock"
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(str(self.path))
        os.chmod(self.path, 0o600)
        os.chown(self.path, 10001, 10001)
        self.listener.listen(2)
        self.listener.settimeout(1)
        self.lock = threading.Lock()
        self.connections = set()
        self.handlers = set()
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        while not self.stopped.is_set():
            if self.network.channel_id is not None and not self.network.ready():
                self.network.revoke()
                return
            try:
                connection, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                if self.stopped.is_set():
                    return
                self.network.revoke()
                return
            with self.lock:
                if len(self.connections) >= 2:
                    connection.close()
                    continue
                self.connections.add(connection)
                thread = threading.Thread(target=self.connection, args=(connection,), daemon=True)
                self.handlers.add(thread)
                thread.start()

    def connection(self, connection):
        request = None
        try:
            with connection:
                _, uid, _ = struct.unpack("3i", connection.getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
                if uid != 10001:
                    raise Refused("invalid-request")
                deadline = time.monotonic() + 5
                size = int.from_bytes(receive_exact(connection, 4, deadline), "big")
                if not 0 < size <= FRAME_BYTES:
                    raise Refused("invalid-request")
                request = json.loads(receive_exact(connection, size, deadline), object_pairs_hook=unique_object)
                if not isinstance(request, dict):
                    raise Refused("invalid-request")
                handle(request.get("requestId"))
                try:
                    if set(request) != {"version", "requestId", "messages", "maxMessages"} or request["version"] != VERSION:
                        raise Refused("invalid-request")
                    integer(request["maxMessages"], 1, 8)
                    validate_guest_packets(request["messages"], handle, integer, Refused)
                    packets = self.network.local(request["messages"], request["maxMessages"],
                                                 Refused, deadline)
                    result = {"messages": packets}
                except Refused as error:
                    result = {"error": {"code": error.code if error.code in
                              ("pending", "not-ready", "revoked", "invalid-request") else "invalid-request"}}
                send(connection, {"version": VERSION, "requestId": request["requestId"], **result},
                     deadline)
        except (OSError, ValueError, Refused, RecursionError):
            # Invalid/unbound framing closes this connection; it never changes another Job.
            pass
        finally:
            with self.lock:
                self.connections.discard(connection)
                self.handlers.discard(threading.current_thread())

    def close(self):
        self.stopped.set()
        self.listener.close()
        with self.lock:
            for connection in self.connections:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def settle(self):
        self.close()
        self.thread.join(timeout=5)
        with self.lock:
            handlers = list(self.handlers)
        for thread in handlers:
            thread.join(timeout=5)
        if self.thread.is_alive() or any(thread.is_alive() for thread in handlers):
            raise Refused("not-ready")
        self.path.unlink()
        self.directory.rmdir()
