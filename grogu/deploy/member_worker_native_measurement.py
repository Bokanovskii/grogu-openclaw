"""Numeric measurements for a disposable native worker seed, not service RPC."""

import json
import time
from pathlib import Path


def _numbers(path, names):
    fields = dict(line.split(maxsplit=1) for line in path.read_text().splitlines())
    values = {name: int(fields[name]) for name in names}
    if any(value < 0 for value in values.values()):
        raise ValueError("Negative resource counter.")
    return values


def _counters(group):
    pressure = {}
    for line in (group / "memory.pressure").read_text().splitlines():
        name, *fields = line.split()
        pressure[name] = int(dict(field.split("=", 1) for field in fields)["total"])
    pressure = {name: pressure[name] for name in ("some", "full")}
    if any(value < 0 for value in pressure.values()):
        raise ValueError("Negative pressure counter.")
    return {
        "currentBytes": int((group / "memory.current").read_text()),
        "peakBytes": int((group / "memory.peak").read_text()),
        "memoryBytes": _numbers(group / "memory.stat", ("anon", "file", "kernel", "active_file")),
        "memoryEvents": _numbers(group / "memory.events", ("high", "max", "oom", "oom_kill")),
        "memoryPressureUs": pressure,
        "cpu": _numbers(group / "cpu.stat", ("usage_usec", "nr_throttled", "throttled_usec")),
    }


def _phase(request, result):
    if request["op"] == "workspace.open" and result.get("opened") is True:
        return "workspace-open"
    if request["op"] != "native.exchange" or result.get("admitted") is not True:
        return None
    frame = result.get("frame") or {}
    if frame.get("type") == "ready":
        return "sdk-ready"
    if frame.get("type") == "complete":
        return "turn-complete"
    if frame.get("type") == "activity" and frame.get("status") == "done":
        if frame.get("name") in ("browser_navigate", "browser_click"):
            return "browser-complete"
    if frame.get("type") == "tool" and frame.get("name") == "host_fixture_tool":
        return "host-tool-request"
    return None


def install_native_measurement(relay_type, cgroup, emit, *, meminfo=Path("/proc/meminfo")):
    """Attach only when the offline media composer adds this code to its seed."""
    dispatch = relay_type.dispatch

    def measured_dispatch(self, request):
        result = dispatch(self, request)
        phase = _phase(request, result)
        if phase is None:
            return result
        try:
            with self.lock:
                workspace = self.workspaces.get(request["workspaceId"])
                if workspace is None or workspace.closing or workspace.settled:
                    raise ValueError("Workspace custody no longer current.")
                group = workspace.group
                if group.parent != cgroup or group.resolve(strict=True) != group:
                    raise ValueError("Workspace resource group is not owned.")
                boot_ns = time.monotonic_ns()
                session = _counters(group)
                aggregate = _counters(cgroup)
                memory = dict(line.split(maxsplit=1) for line in meminfo.read_text().splitlines())
                available, unit = memory["MemAvailable:"].split()
                if unit != "kB":
                    raise ValueError("Unexpected guest memory unit.")
            emit("GROGU_DISPOSABLE_NATIVE_MEASUREMENT " + json.dumps({
                "phase": phase,
                "guestMonotonicNs": boot_ns,
                "guestAvailableBytes": int(available) * 1024,
                "session": session,
                "aggregate": aggregate,
            }, separators=(",", ":")))
        except (OSError, ValueError, KeyError):
            emit("GROGU_DISPOSABLE_NATIVE_MEASUREMENT_REFUSED " + phase)
        return result

    relay_type.dispatch = measured_dispatch
