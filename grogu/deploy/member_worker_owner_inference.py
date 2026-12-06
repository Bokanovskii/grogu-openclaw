"""Job-bound HTTP adapter for host-admitted completion streams; no credentials."""

import base64
from http.server import BaseHTTPRequestHandler
import os
import socket
import socketserver
import struct
import threading
import time

from member_worker_relay_protocol import (
    CHUNK_BYTES, OWNER_DOCUMENT_TOOL, OWNER_MEMBER_CONTEXT_TOOL, OWNER_RESEARCH_TOOL,
    OWNER_PUBLIC_WEB_TOOLS,
    Refused, decode_chunk, integer,
)


REQUEST_BYTES = 96 * 1024
RESPONSE_BYTES = 4 * 1024 * 1024
MAX_CONTINUATIONS = 7
SOCKET_IO_SECONDS = 4


class OwnerInference:
    def __init__(self, path, *, automation_tools=()):
        self.path = path
        self.condition = threading.Condition()
        self.last_progress = None
        self.request = None
        self.offset = 0
        self.status = None
        self.chunk = None
        self.transferred = 0
        self.eof = False
        self.continuations = 0
        context_tools = any(tool["name"] in (OWNER_RESEARCH_TOOL, OWNER_MEMBER_CONTEXT_TOOL,
                                             OWNER_DOCUMENT_TOOL, *OWNER_PUBLIC_WEB_TOOLS)
                            for tool in automation_tools)
        self.max_continuations = 16 if context_tools else 8 if automation_tools else MAX_CONTINUATIONS
        self.rearm = False
        self.closed = False
        self.connection = None
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def setup(self):
                # This bounds socket I/O, not time spent waiting on the provider.
                self.request.settimeout(SOCKET_IO_SECONDS)
                super().setup()

            def log_message(self, *_):
                # The guest's HTTP errors can contain private turn inputs.
                pass

            def do_POST(self):
                self.close_connection = True
                if self.path != "/v1/chat/completions" or self.headers.get("Transfer-Encoding"):
                    self.send_error(400)
                    return
                length = self.headers.get_all("Content-Length")
                if (not length or len(length) != 1 or not length[0].isascii()
                        or not length[0].isdigit() or len(length[0]) > 6
                        or not 0 < int(length[0]) <= REQUEST_BYTES):
                    self.send_error(400)
                    return
                body = self.rfile.read(int(length[0]))
                if len(body) != int(length[0]):
                    return
                with owner.condition:
                    if owner.closed or owner.request is not None:
                        self.send_error(409)
                        return
                    owner.request = body
                    owner.note_progress()
                    owner.condition.notify_all()
                    if not owner.wait_for(lambda: owner.status is not None):
                        return
                    status = owner.status
                    owner.note_progress()
                self.send_response_only(status)
                self.send_header("Connection", "close")
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                while True:
                    with owner.condition:
                        if not owner.wait_for(lambda: owner.chunk is not None or owner.eof):
                            return
                        if owner.chunk is None:
                            if owner.rearm:
                                owner.request = None
                                owner.offset = 0
                                owner.status = None
                                owner.eof = False
                                owner.rearm = False
                                owner.condition.notify_all()
                            return
                        chunk = owner.chunk
                    self.wfile.write(chunk)
                    with owner.condition:
                        owner.note_progress()
                        owner.chunk = None
                        owner.condition.notify_all()

        class Server(socketserver.UnixStreamServer):
            def verify_request(self, connection, _address):
                _, uid, _ = struct.unpack("3i", connection.getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED,
                    struct.calcsize("3i")))
                with owner.condition:
                    if uid != 10001 or owner.closed or owner.request is not None:
                        return False
                    owner.connection = connection
                    return True

            def close_request(self, connection):
                with owner.condition:
                    if owner.connection is connection:
                        owner.connection = None
                super().close_request(connection)

            def handle_error(self, *_):
                owner.close()

        path.parent.mkdir(mode=0o700)
        try:
            self.server = Server(str(path), Handler)
        except OSError:
            path.unlink(missing_ok=True)
            path.parent.rmdir()
            raise
        try:
            os.chmod(path, 0o600)
            os.chown(path, 10001, 10001)
            self.thread = threading.Thread(target=self.server.serve_forever,
                                           kwargs={"poll_interval": 0.05}, daemon=True)
            self.thread.start()
        except (OSError, RuntimeError):
            self.server.server_close()
            path.unlink()
            path.parent.rmdir()
            raise

    def note_progress(self):
        with self.condition:
            self.last_progress = time.monotonic()

    def wait_for(self, condition, maximum=None):
        self.condition.wait_for(lambda: self.closed or condition(), timeout=maximum)
        return not self.closed and condition()

    def exchange(self, action):
        with self.condition:
            if self.closed:
                raise Refused("not-ready")
            phase = action["phase"]
            if phase == "poll":
                if self.rearm and not self.wait_for(lambda: not self.rearm, 0.25):
                    return {"pending": True}
                if self.status is not None:
                    raise Refused("conflict")
                if not self.wait_for(lambda: self.request is not None, 0.25):
                    return {"pending": True}
                if self.offset >= len(self.request):
                    raise Refused("conflict")
                data = self.request[self.offset:self.offset + CHUNK_BYTES]
                result = {"data": base64.b64encode(data).decode("ascii"),
                          "offset": self.offset, "totalBytes": len(self.request)}
                self.offset += len(data)
                return result
            if self.request is None or self.offset != len(self.request):
                raise Refused("conflict")
            if phase == "status":
                if self.status is not None:
                    raise Refused("conflict")
                self.status = action["status"]
            elif self.status != 200 or self.eof:
                raise Refused("conflict")
            elif phase == "data":
                data = decode_chunk(action["data"])
                generation = self.continuations
                if not self.wait_for(lambda: self.chunk is None, 1):
                    raise Refused("not-ready")
                if self.eof or generation != self.continuations:
                    raise Refused("conflict")
                self.transferred += len(data)
                integer(self.transferred, 1, RESPONSE_BYTES)
                self.chunk = data
            elif phase in ("finish", "continue"):
                if phase == "continue":
                    if self.continuations >= self.max_continuations:
                        raise Refused("conflict")
                    self.continuations += 1
                    self.rearm = True
                self.eof = True
            else:
                raise Refused("invalid-request")
            self.condition.notify_all()
            return {"accepted": True}

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()
            if self.connection is not None:
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    if self.connection.fileno() != -1:
                        self.connection.close()

    def settle(self):
        self.close()
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.path.unlink()
        self.path.parent.rmdir()
