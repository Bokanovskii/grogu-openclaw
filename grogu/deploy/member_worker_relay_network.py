"""Bounded job-local channel routing. Host policy owns grants and destinations."""

import base64
import binascii
from collections import deque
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
