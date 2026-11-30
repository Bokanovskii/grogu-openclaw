"""Bounded job-local channel routing. Host policy owns grants and destinations."""

import base64
import binascii
from collections import deque
from contextlib import nullcontext
import re
import threading
import time


VERSION = "member-network-private-v1"
DATA_BYTES = 32 * 1024
QUEUE_BYTES = 64 * 1024
REVOCATIONS = {
    "stop", "member_removed", "job_complete", "expired", "turn_closed",
    "broker_restart", "transport_lost",
}
OUTCOMES = {
    "complete", "policy_denied", "network_error", "http_error", "limit", "cancelled", "revoked",
}
REASONS = {
    "complete", "recipe_unknown", "invalid_request", "destination_blocked", "redirect_blocked",
    "grant_inactive", "budget_exceeded", "deadline", "upstream_failed", "stream_protocol",
    "transport_failed", "status_error",
}


def validate_host_packets(messages, handle, integer, refused):
    if not isinstance(messages, list) or len(messages) > 8:
        raise refused("invalid-request")
    total = 0
    for packet in messages:
        if not isinstance(packet, dict) or not isinstance(packet.get("type"), str):
            raise refused("invalid-request")
        kind = packet["type"]
        if kind == "revoked":
            if (set(packet) != {"type", "reason"} or not isinstance(packet["reason"], str)
                    or packet["reason"] not in REVOCATIONS):
                raise refused("invalid-request")
            continue
        handle(packet.get("streamId"))
        if kind == "opened":
            if (not {"type", "streamId", "kind"} <= set(packet)
                    or set(packet) - {"type", "streamId", "kind", "httpStatus", "headers"}
                    or packet["kind"] not in ("fetch", "browser")):
                raise refused("invalid-request")
            if "httpStatus" in packet:
                integer(packet["httpStatus"], 100, 599)
            if "headers" in packet:
                headers = packet["headers"]
                if (not isinstance(headers, dict) or set(headers) - {"contentType"}
                        or ("contentType" in headers and (
                            not isinstance(headers["contentType"], str)
                            or "\x00" in headers["contentType"]
                            or len(headers["contentType"].encode("utf-8")) > 1024))):
                    raise refused("invalid-request")
        elif kind == "credit":
            if set(packet) != {"type", "streamId", "bytes"}:
                raise refused("invalid-request")
            integer(packet["bytes"], 1, QUEUE_BYTES)
        elif kind == "data":
            if set(packet) != {"type", "streamId", "base64"}:
                raise refused("invalid-request")
            value = packet["base64"]
            if not isinstance(value, str) or len(value) > 4 * ((DATA_BYTES + 2) // 3):
                raise refused("invalid-request")
            try:
                data = base64.b64decode(value, validate=True)
            except (ValueError, binascii.Error):
                raise refused("invalid-request") from None
            if not data or len(data) > DATA_BYTES or base64.b64encode(data).decode("ascii") != value:
                raise refused("invalid-request")
            total += len(data)
        elif kind == "outcome":
            if (set(packet) != {"type", "streamId", "status", "reason"}
                    or not isinstance(packet["status"], str) or packet["status"] not in OUTCOMES
                    or not isinstance(packet["reason"], str) or packet["reason"] not in REASONS):
                raise refused("invalid-request")
        else:
            raise refused("invalid-request")
    if total > QUEUE_BYTES:
        raise refused("invalid-request")


def validate_guest_packets(messages, handle, integer, refused):
    if not isinstance(messages, list) or len(messages) > 8:
        raise refused("invalid-request")
    common = []
    for packet in messages:
        if not isinstance(packet, dict):
            raise refused("invalid-request")
        handle(packet.get("streamId"))
        kind = packet.get("type")
        if kind == "open.fetch":
            if (set(packet) != {"type", "streamId", "recipeId", "method"}
                    or not isinstance(packet["recipeId"], str)
                    or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", packet["recipeId"])
                    or packet["method"] not in ("GET", "HEAD")):
                raise refused("invalid-request")
        elif kind == "open.browser":
            if (set(packet) != {"type", "streamId", "hostname", "port"}
                    or not isinstance(packet["hostname"], str)
                    or "\x00" in packet["hostname"]
                    or not 1 <= len(packet["hostname"].encode()) <= 253
                    or type(packet["port"]) is not int or packet["port"] not in (80, 443)):
                raise refused("invalid-request")
        elif kind in ("end", "cancel"):
            if set(packet) != {"type", "streamId"}:
                raise refused("invalid-request")
        else:
            common.append(packet)
    validate_host_packets(common, handle, integer, refused)
    if any(p["type"] not in ("credit", "data") for p in common):
        raise refused("invalid-request")


class JobNetwork:
    """A host-authenticated exchange binds one channel to this actual owned Job."""

    def __init__(self, job):
        self.job = job
        self.closed = False
        self.channel_id = None
        self.last_exchange = 0
        self.lock = threading.RLock()
        self.condition = threading.Condition(self.lock)
        self.streams = {}
        self.retired = {}
        self.to_host = deque()
        self.to_guest = deque()
        self.endpoint = None

    def ready(self):
        return (not self.closed and not self.job.cancel.is_set() and not self.job.settled
                and self.channel_id is not None and time.monotonic() - self.last_exchange <= 10)

    def start(self):
        from member_worker_relay_ipc import JobEndpoint
        self.endpoint = JobEndpoint(self)

    def wait_for_binding(self, deadline, refused):
        with self.lock:
            self.condition.wait_for(
                lambda: self.ready() or self.closed or self.job.cancel.is_set(),
                timeout=max(0, deadline - time.monotonic()),
            )
            if not self.ready() or time.monotonic() >= deadline:
                raise refused("not-ready")

    def close(self):
        with self.lock:
            self.closed = True
            self.streams.clear()
            self.retired.clear()
            self.to_host.clear()
            self.to_guest.clear()
            self.condition.notify_all()
        if self.endpoint is not None:
            self.endpoint.close()

    def revoke(self):
        with self.lock:
            if not self.closed:
                self.job.cancel.set()
                self.close()

    @staticmethod
    def weight(packet):
        if packet["type"] == "data":
            return len(base64.b64decode(packet["base64"]))
        return 0

    def queue(self, destination, packet, refused):
        if len(destination) >= 128 or sum(self.weight(p) for p in destination) + self.weight(packet) > QUEUE_BYTES:
            raise refused("capacity")
        destination.append(packet)
        self.condition.notify_all()

    def packet(self, packet, host, refused):
        identity = packet["streamId"]
        kind = packet["type"]
        if not host and kind in ("open.fetch", "open.browser"):
            # Host budgets allow 32 browser and 20 fetch attempts, with 34 active routes.
            if (identity in self.streams or identity in self.retired
                    or len(self.streams) + len(self.retired) >= 52 or len(self.streams) >= 34):
                raise refused("invalid-request")
            self.streams[identity] = {"kind": kind[5:], "host": 0, "guest": 0,
                                      "opened": False, "ended": False}
        else:
            stream = self.streams.get(identity)
            if stream is None:
                if identity in self.retired:
                    if kind in ("credit", "end", "cancel"):
                        return
                    if not host and kind == "data":
                        size = self.weight(packet)
                        if size <= self.retired[identity]:
                            self.retired[identity] -= size
                            return
                raise refused("invalid-request")
            if kind == "opened":
                if stream["opened"] or packet["kind"] != stream["kind"]:
                    raise refused("invalid-request")
                stream["opened"] = True
            elif kind == "credit":
                side = "guest" if host else "host"
                destination = self.to_host if host else self.to_guest
                reserved = sum(s[side] for s in self.streams.values())
                if host:
                    reserved += sum(self.retired.values())
                queued = sum(self.weight(p) for p in destination)
                if (host and not stream["opened"]) or reserved + queued + packet["bytes"] > QUEUE_BYTES:
                    raise refused("invalid-request")
                stream[side] += packet["bytes"]
            elif kind == "data":
                side = "host" if host else "guest"
                size = len(base64.b64decode(packet["base64"]))
                if (not stream["opened"] or stream[side] < size
                        or (not host and (stream["kind"] != "browser" or stream["ended"]))):
                    raise refused("invalid-request")
                stream[side] -= size
            elif kind == "end":
                if stream["kind"] != "browser" or stream["ended"]:
                    raise refused("invalid-request")
                stream["ended"] = True
            elif kind == "cancel":
                stream["ended"] = True
            elif kind == "outcome":
                # Already-authorized uploads can cross the terminal response in flight.
                self.retired[identity] = stream["guest"]
                del self.streams[identity]
                self.to_host = deque(p for p in self.to_host if p["streamId"] != identity)
        self.queue(self.to_guest if host else self.to_host, packet, refused)

    def local(self, messages, max_messages, refused, deadline=None):
        with self.lock:
            if self.channel_id is None and not self.closed and not self.job.cancel.is_set():
                if messages:
                    raise refused("not-ready")
                remaining = min(3, (deadline or time.monotonic() + 3) - time.monotonic())
                self.condition.wait_for(
                    lambda: self.channel_id is not None or self.closed or self.job.cancel.is_set(),
                    timeout=max(0, remaining),
                )
                if self.ready():
                    return []
                if not self.closed and not self.job.cancel.is_set() and self.channel_id is None:
                    raise refused("pending")
            if not self.ready():
                raise refused("revoked" if self.closed else "not-ready")
            try:
                for packet in messages:
                    self.packet(packet, False, refused)
                if not messages and not self.to_guest:
                    remaining = min(1, (deadline or time.monotonic() + 1) - time.monotonic())
                    self.condition.wait(timeout=max(0, remaining))
                    if not self.ready():
                        raise refused("revoked" if self.closed else "not-ready")
                return [self.to_guest.popleft() for _ in range(min(max_messages, len(self.to_guest)))]
            except refused:
                self.revoke()
                raise

    def exchange(self, channel_id, messages, max_messages, refused):
        with self.lock:
            if self.closed or self.job.cancel.is_set() or self.job.settled:
                raise refused("not-ready")
            if self.channel_id is not None and self.channel_id != channel_id:
                raise refused("conflict")
            if self.channel_id is not None and not self.ready():
                self.revoke()
                raise refused("not-ready")
            first_bind = self.channel_id is None
            self.channel_id = channel_id
            self.last_exchange = time.monotonic()
            self.condition.notify_all()
            if any(packet["type"] == "revoked" for packet in messages):
                self.revoke()
                return []
            try:
                for packet in messages:
                    self.packet(packet, True, refused)
                if not first_bind and not messages and not self.to_host:
                    self.condition.wait(timeout=1)
                    if not self.ready():
                        raise refused("not-ready")
                return [self.to_host.popleft() for _ in range(min(max_messages, len(self.to_host)))]
            except refused:
                self.revoke()
                raise

    def settle(self):
        if self.endpoint is not None:
            self.endpoint.settle()


class FixedNetworkFixture:
    """Optional guest-only HTTP proof, never host authority or public egress."""

    hostname = "member-network-fixture.test"
    url = "http://member-network-fixture.test/finite"
    title = "Member network fixture"
    value = "finite-member-fixture-v1"

    def __init__(self):
        import socket
        self.socket = socket
        self.listener = None
        self.peers = {}
        self.origin = []
        self.channel = None
        self.closed = False

    def __enter__(self):
        from member_worker_relay_protocol import Refused
        if self.closed or self.listener is not None:
            raise Refused("conflict")
        listener = self.socket.socket()
        try:
            listener.bind(("127.0.0.1", 0))
            listener.listen(32)
            listener.setblocking(False)
        except OSError:
            listener.close()
            raise
        self.listener = listener
        return self

    def __exit__(self, *_):
        self.close()

    def open_channel(self, is_current, deadline):
        import math
        from member_worker_relay_protocol import Refused
        if (self.closed or self.listener is None or self.channel is not None
                or not callable(is_current) or type(deadline) not in (int, float)
                or not math.isfinite(deadline) or deadline <= time.monotonic()):
            raise Refused("not-ready")
        self.channel = FixtureChannel(self, is_current, deadline)
        return self.channel

    def _response(self, request):
        path, user_agent, status = "", "", 400
        try:
            lines = request.decode("ascii").split("\r\n")
            method, path, version = lines[0].split(" ")
            headers = {}
            if len(lines) > 65 or len(path) > 128 or "\x00" in request.decode("ascii"):
                raise ValueError("headers")
            for line in lines[1:]:
                name, value = line.split(":", 1)
                if not re.fullmatch(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+", name):
                    raise ValueError("header name")
                name = name.lower()
                if name in headers:
                    raise ValueError("duplicate header")
                headers[name] = value.strip()
            user_agent = headers.get("user-agent", "")
            if (version != "HTTP/1.1" or len(user_agent) > 512
                    or headers.get("host") not in (self.hostname, self.hostname + ":80")
                    or "transfer-encoding" in headers or headers.get("content-length", "0") != "0"):
                raise ValueError("request")
            status = (405 if method not in ("GET", "HEAD") else
                      200 if path == "/finite" else 204 if path == "/favicon.ico" else 404)
        except (UnicodeError, ValueError):
            path, user_agent, status = "", "", 400
        body = (f"<html><head><title>{self.title}</title></head>"
                f'<body><div id="value">{self.value}</div></body></html>').encode()
        if status != 200:
            body = b""
        self.origin.append({"path": path, "status": status, "userAgent": user_agent})
        head = (f"HTTP/1.1 {status} Fixture\r\nContent-Type: text/html; charset=utf-8\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode()
        return memoryview(head + (b"" if request.startswith(b"HEAD ") else body))

    def _drop_peer(self, connection):
        connection.close()
        del self.peers[connection]

    def _tick(self, current):
        # Both ends use actual loopback TCP; the caller drives bounded nonblocking I/O.
        while len(self.peers) + len(self.origin) < 32:
            current()
            try:
                connection, _ = self.listener.accept()
            except BlockingIOError:
                break
            connection.setblocking(False)
            self.peers[connection] = {"request": bytearray(), "response": None}
        for connection, peer in list(self.peers.items()):
            current()
            try:
                if peer["response"] is None:
                    data = connection.recv(8193 - len(peer["request"]))
                    if not data:
                        self._drop_peer(connection)
                        continue
                    peer["request"].extend(data)
                    if len(peer["request"]) > 8192:
                        peer["response"] = self._response(b"")
                    elif b"\r\n\r\n" in peer["request"]:
                        head, _ = peer["request"].split(b"\r\n\r\n", 1)
                        peer["response"] = self._response(head)
                if peer["response"] is not None:
                    current()
                    sent = connection.send(peer["response"])
                    if sent == 0:
                        raise ConnectionError("origin write closed")
                    peer["response"] = peer["response"][sent:]
                    if not peer["response"]:
                        self._drop_peer(connection)
            except BlockingIOError:
                continue
            except OSError:
                self._drop_peer(connection)
                raise

    def snapshot(self):
        channel = self.channel
        with channel.ledger.lock if channel else nullcontext():
            return {
                "attempts": channel.attempts if channel else 0,
                "uploadBytes": channel.upload_bytes if channel else 0,
                "downloadBytes": channel.download_bytes if channel else 0,
                "openSockets": len(self.peers) + (len(channel.routes) if channel else 0),
                "closed": self.closed,
                "origin": [dict(item) for item in self.origin],
                "outcomes": [dict(item) for item in channel.outcomes] if channel else [],
                "outcomesTruncated": channel.outcomes_truncated if channel else False,
                "unfinishedRoutes": channel.unfinished_routes if channel else False,
                "revocations": sorted(channel.revocations) if channel else [],
            }

    def close(self):
        if not self.closed:
            self.closed = True
            if self.channel is not None:
                self.channel.revoke("stop")
            for connection in list(self.peers):
                self._drop_peer(connection)
            if self.listener is not None:
                self.listener.close()
        return self.snapshot()


class FixtureChannel:
    """Synthetic fixed-route authority; JobNetwork remains the packet/credit owner."""

    def __init__(self, fixture, is_current, deadline):
        from member_worker_relay_protocol import Refused, handle, integer
        self.fixture, self.is_current, self.deadline = fixture, is_current, deadline
        self.refused, self.handle, self.integer = Refused, handle, integer
        # Ledger only: no Job, IPC endpoint, binding, executor, or production grant.
        self.ledger = JobNetwork(None)
        self.routes = {}
        self.pending = None
        self.granted = False
        self.attempts = self.upload_bytes = self.download_bytes = self.admitted_bytes = 0
        self.outcomes = []
        self.outcomes_truncated = self.unfinished_routes = False
        self.revocations = set()

    def _current(self):
        if self.ledger.closed or not self.is_current() or time.monotonic() >= self.deadline:
            self.revoke("expired" if time.monotonic() >= self.deadline else "job_complete")
            raise self.refused("not-ready")

    def grant_browser(self):
        self._current()
        self.granted = True

    def _emit(self, packet):
        validate_host_packets([packet], self.handle, self.integer, self.refused)
        self.ledger.packet(packet, True, self.refused)

    def _finish(self, identity, status, reason, destination="fixture"):
        route = self.routes.pop(identity, None)
        if route is not None:
            route["socket"].close()
        self._emit({"type": "outcome", "streamId": identity, "status": status, "reason": reason})
        # Classification comes from the fixed route authority, never the member result.
        if len(self.outcomes) < 32:
            self.outcomes.append({
                "streamId": identity, "destination": destination,
                "status": status, "reason": reason,
                "uploadBytes": route["uploadBytes"] if route else 0,
                "downloadBytes": route["downloadBytes"] if route else 0,
            })
        else:
            self.outcomes_truncated = True

    def _receive(self, packet):
        identity, kind = packet["streamId"], packet["type"]
        if identity in self.ledger.retired:
            return
        if kind != "data":
            self.ledger.to_host.remove(packet)
        if kind == "open.fetch":
            self._finish(identity, "policy_denied", "recipe_unknown", "unsupported")
        elif kind == "open.browser":
            reason = ("grant_inactive" if not self.granted else
                      "budget_exceeded" if self.attempts >= 32 else
                      "destination_blocked" if packet["hostname"] != self.fixture.hostname
                      or packet["port"] != 80 else None)
            if self.granted and self.attempts < 32:
                self.attempts += 1
            if reason is not None:
                destination = ("fixture" if packet["hostname"] == self.fixture.hostname
                               and packet["port"] == 80 else "off-fixture")
                self._finish(identity, "limit" if reason == "budget_exceeded" else "policy_denied",
                             reason, destination)
                return
            self._current()
            try:
                connection = self.fixture.socket.create_connection(
                    self.fixture.listener.getsockname(), timeout=min(1, self.deadline - time.monotonic()))
            except OSError:
                self._finish(identity, "network_error", "upstream_failed")
                return
            self.routes[identity] = {"socket": connection, "writes": deque(),
                                     "end": False, "halfClosed": False,
                                     "uploadBytes": 0, "downloadBytes": 0}
            self._current()
            connection.setblocking(False)
            self._emit({"type": "opened", "streamId": identity, "kind": "browser"})
            self._emit({"type": "credit", "streamId": identity, "bytes": 2048})
        elif kind == "data":
            size = self.ledger.weight(packet)
            if size > 32 * 1024 * 1024 - self.admitted_bytes:
                self._finish(identity, "limit", "budget_exceeded")
            else:
                self.admitted_bytes += size
                self.routes[identity]["writes"].append(
                    [packet, memoryview(base64.b64decode(packet["base64"]))])
        elif kind == "end":
            self.routes[identity]["end"] = True
        elif kind == "cancel":
            self._finish(identity, "cancelled", "complete")

    def _tick(self):
        for identity, route in list(self.routes.items()):
            self._current()
            try:
                while route["writes"]:
                    self._current()
                    packet, data = route["writes"][0]
                    sent = route["socket"].send(data)
                    if sent == 0:
                        raise ConnectionError("route write closed")
                    self.upload_bytes += sent
                    route["uploadBytes"] += sent
                    route["writes"][0][1] = data[sent:]
                    if not route["writes"][0][1]:
                        route["writes"].popleft()
                        self.ledger.to_host.remove(packet)
                        self._emit({"type": "credit", "streamId": identity,
                                    "bytes": self.ledger.weight(packet)})
                if route["end"] and not route["halfClosed"]:
                    self._current()
                    route["socket"].shutdown(self.fixture.socket.SHUT_WR)
                    route["halfClosed"] = True
            except BlockingIOError:
                continue
            except OSError:
                self._finish(identity, "network_error", "upstream_failed")
        self._current()
        self.fixture._tick(self._current)
        for identity, route in list(self.routes.items()):
            self._current()
            credit = self.ledger.streams[identity]["host"]
            if not credit:
                continue
            remaining = 32 * 1024 * 1024 - self.admitted_bytes
            if not remaining:
                self._finish(identity, "limit", "budget_exceeded")
                continue
            try:
                data = route["socket"].recv(min(DATA_BYTES, credit, remaining))
            except BlockingIOError:
                continue
            except OSError:
                self._finish(identity, "network_error", "upstream_failed")
                continue
            if not data:
                self._finish(identity, "complete", "complete")
                continue
            self.download_bytes += len(data)
            route["downloadBytes"] += len(data)
            self.admitted_bytes += len(data)
            self._emit({"type": "data", "streamId": identity,
                        "base64": base64.b64encode(data).decode("ascii")})

    def prepare(self, max_messages=8):
        with self.ledger.lock:
            self._current()
            self.integer(max_messages, 1, 8)
            if self.pending is not None:
                raise self.refused("conflict")
            try:
                self._tick()
                self._current()
                packets = list(self.ledger.to_guest)[:max_messages]
                validate_host_packets(packets, self.handle, self.integer, self.refused)
                self.pending = packets
                return [dict(packet) for packet in packets]
            except (self.refused, OSError):
                self.revoke("transport_lost")
                raise

    def accept(self, guest_packets):
        with self.ledger.lock:
            self._current()
            if self.pending is None:
                raise self.refused("conflict")
            try:
                validate_guest_packets(guest_packets, self.handle, self.integer, self.refused)
                for _ in self.pending:
                    self.ledger.to_guest.popleft()
                self.pending = None
                # No routing I/O until the unchanged ledger admits the entire batch.
                staged = []
                for packet in guest_packets:
                    self._current()
                    retired = packet["streamId"] in self.ledger.retired
                    self.ledger.packet(packet, False, self.refused)
                    if not retired:
                        staged.append(packet)
                for packet in staged:
                    self._current()
                    self._receive(packet)
                self._tick()
                self._current()
            except (self.refused, OSError):
                self.revoke("transport_lost")
                raise

    def revoke(self, reason):
        if reason not in REVOCATIONS:
            raise self.refused("invalid-request")
        with self.ledger.lock:
            self.revocations.add(reason)
            self.unfinished_routes |= bool(self.routes)
            for route in self.routes.values():
                route["socket"].close()
            self.routes.clear()
            self.pending = None
            self.granted = False
            self.ledger.close()
            for connection in list(self.fixture.peers):
                self.fixture._drop_peer(connection)
        return [{"type": "revoked", "reason": reason}]

    def snapshot(self):
        return {**self.fixture.snapshot(), "closed": self.ledger.closed}


def create_fixed_network_fixture():
    return FixedNetworkFixture()
