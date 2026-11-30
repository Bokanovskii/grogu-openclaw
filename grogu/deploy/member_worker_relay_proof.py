"""Release-only synthetic Linux proof using the real relay, containers, and scratch.

The trusted guest bootstrap invokes run() after admitting the same pinned image.
This file does not provision, boot, import, or enable a worker.
"""

import base64
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import threading
import time
import uuid

from member_worker_relay import Relay, Service
from member_worker_relay_engine import ROOT, CommandRefused, Engine, Workspace
from member_worker_relay_engine import command, docker
from member_worker_relay_network import VERSION as NETWORK_VERSION
from member_worker_resources import (
    CGROUP, EXECUTION_SECONDS, LEAF_LIMITS, TEXT_BYTES, verify_aggregate,
    BROWSER_TASKS,
)
from member_worker_relay_protocol import VERSION, CHUNK_BYTES, Refused, send, receive_exact


def require(condition, message):
    if not condition:
        raise AssertionError(message)


MCP_WRAPPER_BYTES = 32910
MCP_WRAPPER_SHA256 = "5e9499b4c5b29ee7dcec82d433d060ef81c3abe6582919475b36df800c3da048"
MCP_CODE = """async (page, browser) => {
  await page.goto('http://member-network-fixture.test/finite');
  return {
    title: await page.title(),
    value: await page.getByText('finite-member-fixture-v1', {exact: true}).textContent(),
    userAgent: await page.evaluate(() => navigator.userAgent)
  };
}"""
MCP_LAUNCHER = """const fs = require('node:fs');
(async () => {
  const shm = fs.statfsSync('/dev/shm');
  const job = {
    uid: process.getuid(),
    cgroup: fs.readFileSync('/proc/self/cgroup', 'utf8'),
    shmBytes: shm.bsize * shm.blocks,
    deadlineUnixMs: Number(process.env.GROGU_JOB_DEADLINE_UNIX_MS),
    recordedAtUnixMs: Date.now()
  };
  const code = fs.readFileSync('browser-code.txt', 'utf8');
  const {runGuestBrowserEpisode} = await import('./member-tools/browser.mjs');
  const result = JSON.parse(await runGuestBrowserEpisode({
    version: 'member-browser-episode-v1', code
  }));
  const text = JSON.stringify({...result, job});
  if (Buffer.byteLength(text, 'utf8') > 65536) throw new Error('Returned-text limit.');
  process.stdout.write(text);
})().catch(() => {
  process.stderr.write('Maintained MCP episode failed.');
  process.exitCode = 1;
});
"""

_PROC = Path("/proc")


class _PidsCensus:
    """Fixed-proof parent sampling, not a first-fork or first-EAGAIN witness."""

    def __init__(self, workspace, job, identity, evidence):
        self.workspace, self.job, self.identity, self.evidence = workspace, job, identity, evidence
        self.workspace_id = workspace.identity
        self.group_path, self.staging_path = workspace.group, workspace.staging_group
        self.group_identities = {}
        self.root = CGROUP.parent
        self.deadline = job.started + EXECUTION_SECONDS
        with job.lock:
            job._require_current(workspace, identity)
        require(workspace.group.parent == CGROUP and workspace.group.name == workspace.name
                and workspace.group.resolve() == workspace.group, "Census lacks its owned cgroup.")
        self.paths = [workspace.group]
        while self.paths[-1] != self.root:
            self.paths.append(self.paths[-1].parent)
        baseline_started = time.monotonic()
        self.result = {"state": "armed", "jobId": identity, "workspaceId": workspace.identity,
                       "baseline": [self.group(path, "pre-release") for path in self.paths],
                       "firstDiscoveredChildren": [], "processes": [], "truncated": False,
                       "claim": "first observed controller-counter increase; not first EAGAIN"}
        self.previous = time.monotonic()
        self.previous_started = baseline_started
        self.result["baselineStartedAt"] = baseline_started
        self.result["baselineObservedAt"] = self.previous
        self.baselines = {row["path"]: row for row in self.result["baseline"]}
        evidence["pidsCensus"] = self.result
        self.task_rows = {}
        self.tasks = {"state": "observing", "groups": [], "samples": 0, "truncated": False,
                      "omittedGroups": 0,
                      "claim": "sampled current peaks; kernel peaks cover cgroup lifetime, not just this Job"}
        evidence["pidsTasks"] = self.tasks
        self.record_tasks(self.result["baseline"], baseline_started, self.previous)

    def scope(self):
        workspace, job = self.workspace, self.job
        if (workspace.job is not job or job.workspace is not workspace
                or workspace.identity != self.workspace_id
                or workspace.group != self.group_path or workspace.staging_group != self.staging_path
                or job.identity != self.identity or job.request["jobId"] != self.identity):
            return "replaced"
        if workspace.closing:
            return "closing"
        if workspace.settled:
            return "settled"
        if job.cancel.is_set():
            return "cancelled"
        if not job.engine.available:
            return "engine-unavailable"
        if time.monotonic() >= self.deadline:
            return "deadline"
        return None

    def read(self, path, limit=4096):
        scope = self.scope()
        if scope is not None:
            return {"state": scope}
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as stream:
                data = stream.read(limit + 1)
            if len(data) > limit:
                return {"state": "truncated"}
            return {"state": "ok", "value": data.decode("utf8").strip()}
        except FileNotFoundError:
            return {"state": "unsupported" if path.parent.exists() else "removed"}
        except (OSError, UnicodeError) as error:
            return {"state": "unavailable", "error": type(error).__name__}

    def counter(self, path, kind):
        value = self.read(path)
        if value["state"] != "ok":
            return value
        text = value["value"]
        if kind == "events":
            match = re.fullmatch(r"max ([0-9]+)", text)
            text = match[1] if match else ""
        if kind == "maximum" and text == "max":
            return value
        return ({"state": "ok", "value": int(text)} if re.fullmatch(r"[0-9]{1,20}", text)
                and int(text) <= 2**64 - 1
                else {"state": "malformed"})

    def group(self, path, baseline_kind):
        if path.resolve() != path:
            raise ValueError("Census encountered a redirected cgroup.")
        try:
            info = path.stat()
            identity = (info.st_dev, info.st_ino)
            previous = self.group_identities.get(str(path))
            if previous is None and len(self.group_identities) >= len(self.paths) + 8:
                state = "truncated"
            else:
                self.group_identities[str(path)] = previous or identity
                state = "ok" if previous is None or identity == previous else "reused"
        except FileNotFoundError:
            state = "removed"
        return {"path": str(path), "baselineKind": baseline_kind,
                "role": "staging" if path == self.workspace.staging_group else
                        "workspace" if path == self.workspace.group else
                        "container" if self.workspace.group in path.parents else "ancestor",
                "events": self.counter(path / "pids.events", "events") if state == "ok" else {"state": state},
                "current": self.counter(path / "pids.current", "current") if state == "ok" else {"state": state},
                "maximum": self.counter(path / "pids.max", "maximum") if state == "ok" else {"state": state},
                "peak": self.counter(path / "pids.peak", "peak") if state == "ok" else {"state": state}}

    def record_tasks(self, groups, started, ended):
        for group in groups:
            row = self.task_rows.get(group["path"])
            if row is None:
                if len(self.task_rows) >= len(self.paths) + 8:
                    self.tasks["truncated"] = True
                    continue
                row = {"path": group["path"], "role": group["role"],
                       "baselineKind": "pre-release" if group["path"] in
                       {str(path) for path in self.paths} else "first-discovered",
                       "baselineCurrent": group["current"], "baselineKernelPeak": group["peak"],
                       "sampledPeak": None, "sampledPeakObservedAt": None,
                       "largestObservedMaximum": None, "largestObservedKernelPeak": None,
                       "kernelPeakObservedAt": None}
                self.task_rows[group["path"]] = row
            current, peak, maximum = group["current"], group["peak"], group["maximum"]
            if current["state"] == "ok" and (
                    row["sampledPeak"] is None or current["value"] > row["sampledPeak"]):
                row["sampledPeak"], row["sampledPeakObservedAt"] = current["value"], ended
            if maximum["state"] == "ok" and type(maximum["value"]) is int:
                previous = row["largestObservedMaximum"]
                row["largestObservedMaximum"] = (maximum["value"] if previous is None
                                                 else max(previous, maximum["value"]))
            previous = row.get("kernelPeak")
            if peak["state"] == "ok" and (
                    row["largestObservedKernelPeak"] is None
                    or peak["value"] > row["largestObservedKernelPeak"]):
                row["largestObservedKernelPeak"], row["kernelPeakObservedAt"] = peak["value"], ended
            if (peak["state"] == "ok" and previous is not None and previous["state"] == "ok"
                    and peak["value"] < previous["value"]):
                peak = {**peak, "state": "inconsistent"}
                row["kernelPeakDecreased"] = True
            row.update(current=current, maximum=maximum, kernelPeak=peak)
        self.tasks.update(groups=list(self.task_rows.values()), samples=self.tasks["samples"] + 1,
                          omittedGroups=0,
                          lastSampleStartedAt=started, lastSampleEndedAt=ended)
        while len(json.dumps(self.tasks).encode()) > 4 * 1024 and self.tasks["groups"]:
            self.tasks["groups"].pop()
            self.tasks["truncated"] = True
            self.tasks["omittedGroups"] = len(self.task_rows) - len(self.tasks["groups"])
        require(len(json.dumps(self.tasks).encode()) <= 4 * 1024, "Task peaks exceed their report budget.")

    def descendants(self):
        from itertools import islice
        pending, found = [(self.workspace.group, 0)], []
        bounds = self.result if self.result["state"] == "armed" else self.tasks
        while pending and len(found) < 8 and self.scope() is None:
            path, depth = pending.pop(0)
            found.append(path)
            if depth == 4:
                bounds["truncated"] = True
                continue
            try:
                with os.scandir(path) as entries:
                    entries = list(islice(entries, 129))
                if len(entries) > 128:
                    bounds["truncated"] = True
                children = []
                for entry in entries[:128]:
                    if entry.is_symlink():
                        raise ValueError("Census encountered a redirected child.")
                    if entry.is_dir(follow_symlinks=False):
                        children.append(entry)
                if len(children) > 8:
                    bounds["truncated"] = True
                pending.extend((Path(entry.path), depth + 1) for entry in
                               sorted(children[:8], key=lambda item: item.name))
            except FileNotFoundError:
                bounds["subtreeState"] = "removed"
        if pending:
            bounds["truncated"] = True
        return found

    def process(self, pid, group):
        row = {"tgid": pid, "group": str(group), "role": "staging" if
               group == self.workspace.staging_group else "container"}
        path = _PROC / str(pid)
        if path.resolve() != path:
            return {**row, "state": "unsupported"}

        def start():
            value = self.read(path / "stat")
            if value["state"] != "ok":
                return value
            text = value["value"]
            if not text.startswith(str(pid) + " (") or ") " not in text:
                return {"state": "malformed"}
            fields = text.rsplit(") ", 1)[1].split()
            return ({"state": "ok", "value": fields[19]} if len(fields) > 19 and fields[19].isdigit()
                    else {"state": "malformed"})

        before = start()
        status, command = self.read(path / "status"), self.read(path / "comm", 64)
        membership = "0::/" + str(group.relative_to(self.root))
        actual = self.read(path / "cgroup")
        if not path.exists():
            row["state"] = "vanished"
        elif before["state"] != "ok" or status["state"] != "ok" or command["state"] != "ok":
            row["state"] = next(value["state"] for value in (before, status, command) if value["state"] != "ok")
        elif actual["state"] != "ok":
            row["state"] = actual["state"]
        elif actual != {"state": "ok", "value": membership}:
            row["state"] = "inconsistent"
        else:
            tgid = re.search(r"^Tgid:[ \t]*([0-9]+)$", status["value"], re.M)
            threads = re.search(r"^Threads:[ \t]*([0-9]+)$", status["value"], re.M)
            after = start()
            if after != before:
                row["state"] = "reused" if after["state"] == "ok" else after["state"]
            elif not tgid or int(tgid[1]) != pid or not threads or int(threads[1]) <= 0:
                row["state"] = "malformed"
            elif self.read(path / "cgroup") != actual:
                row["state"] = "inconsistent"
            else:
                row.update(state="ok", command=command["value"], threads=int(threads[1]),
                           startTime=before["value"])
        return row

    def bounded(self):
        for section in ("processes", "firstDiscoveredChildren", "latest"):
            while len(json.dumps(self.result).encode()) > 12 * 1024 and self.result.get(section):
                self.result[section].pop()
                self.result["truncated"] = True
        require(len(json.dumps(self.result).encode()) <= 12 * 1024, "Census exceeds its report budget.")

    def observe(self):
        armed = self.result["state"] == "armed"
        if not armed and self.tasks["state"] != "observing":
            return
        try:
            workspace, job = self.workspace, self.job
            scope = self.scope()
            if scope is not None:
                if armed:
                    self.result.update(state="unavailable" if scope == "replaced" else "no-event",
                                       scopeState=scope)
                self.tasks.update(state=scope)
                return
            started = time.monotonic()
            if self.group(workspace.group, "current")["events"]["state"] == "reused":
                if armed:
                    self.result.update(state="unavailable", scopeState="reused")
                self.tasks.update(state="reused")
                return
            children = self.descendants()
            paths = list(dict.fromkeys([*self.paths, *children,
                                        *(Path(path) for path in self.task_rows)]))
            groups = [self.group(path, "current") for path in paths]
            detected = time.monotonic()
            self.record_tasks(groups, started, detected)
            if not armed:
                return
            if any(row["events"]["state"] == "truncated" for row in groups):
                self.result["truncated"] = True
            changes = []
            for row in groups:
                old = self.baselines.get(row["path"])
                if old is None:
                    if len(self.baselines) == len(self.paths) + 8:
                        self.result["truncated"] = True
                        continue
                    first = {**row, "baselineKind": "first-discovered"}
                    self.result["firstDiscoveredChildren"].append(first)
                    self.baselines[row["path"]] = first
                    continue
                if row["events"]["state"] == old["events"]["state"] == "ok":
                    delta = row["events"]["value"] - old["events"]["value"]
                    if delta < 0:
                        row["events"] = {"state": "inconsistent"}
                    elif delta > 0:
                        changes.append({"path": row["path"], "role": row["role"], "delta": delta})
            self.result.update(latest=groups, lastSampleStartedAt=started, lastSampleEndedAt=detected)
            if changes:
                self.result.update(state="captured", changes=changes, lastUnchangedObservedAt=self.previous,
                                   lastUnchangedStartedAt=self.previous_started,
                                   detectedAt=detected, settledBeforeCensus=job.settled,
                                   coalesced=any(item["delta"] > 1 for item in changes),
                                   ancestorOnly=all(item["role"] == "ancestor" for item in changes),
                                   rejectedForkTGID=None)
                seen = set()
                for group in children:
                    if self.group(group, "census")["events"]["state"] in ("removed", "reused"):
                        self.result["subtreeState"] = "removed-or-reused"
                        continue
                    value = self.read(group / "cgroup.procs")
                    if value["state"] != "ok":
                        self.result["subtreeState"] = value["state"]
                        continue
                    for text in value["value"].split():
                        if not text.isdigit() or int(text) <= 0:
                            self.result["subtreeState"] = "malformed"
                            continue
                        pid = int(text)
                        if pid in seen:
                            continue
                        if len(seen) == 64 or time.monotonic() >= self.deadline:
                            self.result["truncated"] = True
                            break
                        seen.add(pid)
                        self.result["processes"].append(self.process(pid, group))
                self.result["processes"].sort(key=lambda item: (item.get("command", ""), item["tgid"]))
                self.result["censusEndedAt"] = time.monotonic()
                if self.scope() is not None:
                    self.result["scopeState"] = self.scope()
            else:
                self.previous = detected
                self.previous_started = started
            self.bounded()
        except (OSError, ValueError, Refused, AssertionError) as error:
            self.evidence.setdefault("censusRefusal", {"type": type(error).__name__,
                                                     "message": str(error)[:256]})
            if armed:
                self.result.update(state="unavailable")
            self.tasks.update(state="unavailable")

    def finish(self):
        if self.result["state"] == "armed":
            self.result["state"] = "no-event"
        if self.tasks["state"] == "observing":
            self.tasks["state"] = "finished"


class Client:
    def __init__(self, service, evidence):
        self.service = service
        self.evidence = evidence
        self.stage("workspace-admission")
        self.pumps = {}
        self.channels = {}
        self.errors = []

    def stage(self, name):
        self.stage_started = time.monotonic()
        self.evidence["stage"] = {"name": name}

    def failure(self, error, *, cleanup=False):
        failure = {"type": type(error).__name__,
                   "stage": self.evidence["stage"]["name"],
                   "elapsedSeconds": round(time.monotonic() - self.stage_started, 3)}
        if isinstance(error, Refused):
            failure["code"] = error.code
        if isinstance(error, CommandRefused):
            failure["command"] = error.diagnostic
        self.evidence.setdefault("cleanupRefusal" if cleanup else "refusal", failure)

    def stop_pump(self, job):
        pump = self.pumps.pop(job, None)
        if pump is not None:
            stop, thread = pump
            stop.set()
            thread.join(timeout=6)
            require(not thread.is_alive(), "Synthetic admission transport did not settle.")
        channel = self.channels.pop(job, None)
        if channel is not None:
            channel.revoke("job_complete")

    def stop_all(self):
        for job in list(self.pumps):
            self.stop_pump(job)
        for job in list(self.channels):
            self.stop_pump(job)

    def call(self, op, delay_execute_reply=False, **fields):
        request = {"version": VERSION, "requestId": str(uuid.uuid4()), "op": op, **fields}
        guest, host = socket.socketpair()
        self.service.slots.acquire()
        thread = threading.Thread(target=self.service.connection,
                                  args=(guest, (socket.VMADDR_CID_HOST, 0)))
        thread.start()
        started = time.monotonic()
        stage = self.evidence["stage"]["name"]
        phase = "send"
        try:
            with host:
                send(host, request)
                if delay_execute_reply:
                    phase = "delayed-container-absence"
                    require(op == "workspace.execute", "Only the fixed execute reply can be delayed.")
                    time.sleep(15)
                    names = command(docker("ps", "--all", "--filter",
                                           "name=^/grogu-relay-" + fields["jobId"] + "$",
                                           "--format={{.Names}}"))
                    require(not names.strip(), "Member container started before delayed acceptance/binding.")
                phase = "receive"
                deadline = time.monotonic() + 5
                size = int.from_bytes(receive_exact(host, 4, deadline), "big")
                result = json.loads(receive_exact(host, size, deadline))
            phase = "settlement"
            thread.join(timeout=5)
            require(not thread.is_alive(), "Private framed request did not settle.")
            phase = "response-binding"
            require(all(result.get(key) == request[key] for key in
                        ("version", "requestId", "op", "workspaceId", "jobId") if key in request),
                    "Response binding differs from its request.")
        except (OSError, ValueError, Refused, AssertionError) as error:
            failure = {"operation": op, "phase": phase, "type": type(error).__name__,
                       "stage": stage,
                       "elapsedSeconds": round(time.monotonic() - started, 3)}
            if isinstance(error, Refused):
                failure["code"] = error.code
            if isinstance(error, CommandRefused):
                failure["command"] = error.diagnostic
            self.evidence.setdefault("controlRefusal", failure)
            raise
        self.evidence["control"] = {"operation": op, "error": result.get("error")}
        self.service.relay.expire(time.monotonic())
        return result

    def write(self, workspace, path, data):
        transfer = str(uuid.uuid4())
        for offset in range(0, max(1, len(data)), CHUNK_BYTES):
            result = self.call(
                "workspace.write", workspaceId=workspace, path=path, transferId=transfer,
                offset=offset, totalBytes=len(data), sha256=hashlib.sha256(data).hexdigest(),
                data=base64.b64encode(data[offset:offset + CHUNK_BYTES]).decode(),
            )
            require("error" not in result, "Exact-byte staging failed.")
        require(result["complete"], "Staging never promoted the complete input.")

    def execute(self, workspace, language, code, delay_execute_reply=False, network=None,
                *, _bind_job=None):
        path = "script." + {"python": "py", "node": "js", "bash": "sh"}[language]
        self.write(workspace, path, code.encode())
        identity = str(uuid.uuid4())
        result = self.call("workspace.execute", workspaceId=workspace, jobId=identity,
                           language=language, path=path, delay_execute_reply=delay_execute_reply)
        require(result.get("accepted"), "Real execution was not admitted.")
        channel = str(uuid.uuid4())
        fixture_channel = None
        if network is not None or _bind_job is not None:
            relay = self.service.relay
            with relay.lock:
                owned_workspace = relay.workspaces[workspace]
                owned_job = owned_workspace.job
                require(owned_job.identity == identity, "Fixture lacks its actual accepted Job.")
                require(not relay.stopping and not owned_workspace.closing
                        and not owned_workspace.settled, "The accepted Job owner is closing.")
                if _bind_job is not None:
                    _bind_job(owned_workspace, owned_job, identity)

        if network is not None:
            def current():
                with relay.lock:
                    return (relay.workspaces.get(workspace) is owned_workspace
                            and owned_workspace.job is owned_job and not owned_workspace.closing
                            and not relay.stopping and not owned_job.cancel.is_set()
                            and not owned_job.network.closed
                            and not owned_job.status()["settled"])

            fixture_channel = network.open_channel(current, owned_job.started + EXECUTION_SECONDS)
            self.channels[identity] = fixture_channel
            fixture_channel.grant_browser()
        result = self.call("network.exchange", workspaceId=workspace, jobId=identity,
                           channelId=channel, networkVersion=NETWORK_VERSION,
                           messages=[], maxMessages=1)
        require("error" not in result, "Owned execution admission did not bind before launch.")
        if fixture_channel is not None:
            require(not result["messages"], "The first fixture bind must be empty.")
        stop = threading.Event()

        def pump():
            try:
                while not stop.is_set():
                    if fixture_channel is not None and not current():
                        return
                    messages = fixture_channel.prepare(8) if fixture_channel is not None else []
                    result = self.call("network.exchange", workspaceId=workspace, jobId=identity,
                                       channelId=channel, networkVersion=NETWORK_VERSION,
                                       messages=messages, maxMessages=8)
                    if result.get("error") in ("not-ready", "not-found", "conflict"):
                        if fixture_channel is not None:
                            require(not current(), "Fixture transport lost its live accepted Job.")
                        return
                    if fixture_channel is None:
                        require("error" not in result and not result["messages"],
                                "Unexpected route request or failure in the guest-only admission proof.")
                    else:
                        require("error" not in result, "Fixture transport refused its owned Job.")
                        fixture_channel.accept(result["messages"])
            except (OSError, ValueError, RuntimeError, Refused, AssertionError) as error:
                if (fixture_channel is None
                        or not (owned_job.network.closed or owned_job.status()["settled"])
                        or not isinstance(error, Refused) or error.code not in ("not-ready", "revoked")):
                    self.errors.append(str(error))

        thread = threading.Thread(target=pump)
        self.pumps[identity] = (stop, thread)
        thread.start()
        return identity

    def status(self, workspace, job):
        return self.call("workspace.status", workspaceId=workspace, jobId=job)

    def wait(self, workspace, job, seconds=70, *, _observe=None):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            require(not self.errors, "Admission fixture failed: " + "; ".join(self.errors))
            if _observe is not None:
                _observe()
            result = self.status(workspace, job)
            require("error" not in result, "Execution status became unavailable.")
            if result["settled"]:
                if _observe is not None:
                    _observe()
                self.stop_pump(job)
                require(not self.errors, "Admission fixture failed: " + "; ".join(self.errors))
                return result
            time.sleep(0.05)
        raise AssertionError("Execution did not settle before the proof deadline.")

    def text(self, workspace, job, complete=False):
        result = self.call("workspace.output", workspaceId=workspace, jobId=job,
                           offset=0, limit=CHUNK_BYTES)
        if not complete:
            return base64.b64decode(result["data"])
        data = base64.b64decode(result["data"], validate=True)
        total = result["totalBytes"]
        require(type(total) is int and 0 < total <= TEXT_BYTES, "Invalid complete returned-text size.")
        require(len(data) == min(total, CHUNK_BYTES), "Returned text lost its first chunk.")
        while len(data) < total:
            result = self.call("workspace.output", workspaceId=workspace, jobId=job,
                               offset=len(data), limit=CHUNK_BYTES)
            chunk = base64.b64decode(result["data"], validate=True)
            require(result["totalBytes"] == total and len(chunk) == min(CHUNK_BYTES, total - len(data)),
                    "Returned text changed or lost a chunk.")
            data += chunk
        require(result["eof"], "Returned text did not reach settled EOF.")
        return data

    def close(self, workspace):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            result = self.call("workspace.close", workspaceId=workspace)
            if result.get("settled"):
                return
            time.sleep(0.05)
        raise AssertionError("Turn scratch did not settle.")


def run(engine, evidence=None):
    require(os.geteuid() == 0 and os.uname().machine == "aarch64", "Use the owned arm64 guest.")
    require(evidence is None or type(evidence) is dict and not evidence,
            "Operator progress requires a fresh owned evidence object.")
    if evidence is None:
        evidence = {}
    evidence.update({"image": engine.image, "transport": "real framed socketpair, synthetic host CID",
                     "browserAccepted": False, "networkAvailable": False, "completed": False})
    relay = Relay(engine)
    client = Client(Service(relay), evidence)
    parent, child, key = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    try:
        for workspace in (parent, child):
            require(client.call("workspace.open", workspaceId=workspace, memberKey=key).get("opened"),
                    "Idle parent blocked same-member specialist workspace.")
        for language, code, expected in (
            ("bash", "printf 'bash-real\\n'\n", b"bash-real\n"),
            ("python", "from pathlib import Path\nPath('selected.bin').write_bytes(b'\\x00\\xffREAL')\nprint('python-real')\n",
             b"python-real\n"),
            ("node", "console.log('node-real');\n", b"node-real\n"),
        ):
            client.stage("interpreter-" + language)
            job = client.execute(parent, language, code, delay_execute_reply=language == "bash")
            status = client.wait(parent, job)
            require(status["exitCode"] == 0 and status["state"] == "exited", "Interpreter failed.")
            require(status["executionSettled"] and not status["workspaceClosed"],
                    "Normal execution confused process settlement with turn cleanup.")
            require(client.text(parent, job) == expected, "Interpreter text was not relayed exactly.")
        client.stage("selected-output")
        result = client.call("workspace.read", workspaceId=parent, path="selected.bin", offset=0,
                             limit=CHUNK_BYTES)
        require(base64.b64decode(result["data"]) == b"\x00\xffREAL", "Selected output retrieval failed.")
        ipc_code = (
            "const net=require('node:net');\n"
            "const body=Buffer.from(JSON.stringify({version:'member-network-job-v1',"
            "requestId:'11111111-1111-4111-8111-111111111111',messages:[],maxMessages:8}));\n"
            "const header=Buffer.alloc(4);header.writeUInt32BE(body.length);\n"
            "const socket=net.createConnection('/run/member-network.sock');let data=Buffer.alloc(0);\n"
            "socket.on('connect',()=>socket.write(Buffer.concat([header,body])));\n"
            "socket.on('error',e=>{console.error(e.code);process.exitCode=1});\n"
            "socket.on('data',chunk=>{data=Buffer.concat([data,chunk]);"
            "if(data.length>=4&&data.length>=4+data.readUInt32BE(0)){"
            "const reply=JSON.parse(data.subarray(4).toString());"
            "if(reply.error||!Array.isArray(reply.messages)||reply.messages.length)process.exitCode=1;"
            "console.log('bound');socket.end()}});\n"
        )
        client.stage("job-ipc")
        job = client.execute(parent, "node", ipc_code)
        require(client.wait(parent, job)["exitCode"] == 0
                and client.text(parent, job) == b"bound\n",
                "Job IPC/mount/UID binding did not acknowledge its owned transport.")
        require(not list((ROOT / "channels").iterdir()), "Settled execution retained its IPC endpoint.")
        client.stage("staging-charge")
        binary = bytes(range(256)) * 8192
        group = CGROUP / ("grogu-relay-" + child)
        before = int(dict(line.split() for line in (group / "memory.stat").read_text().splitlines())["file"])
        client.write(child, "input.bin", binary)
        after = int(dict(line.split() for line in (group / "memory.stat").read_text().splitlines())["file"])
        require(after - before >= len(binary), "Staged page-cache bytes escaped the workspace leaf.")
        require(int((group / "memory.current").read_text()) <= 512 * 1024**2,
                "Idle staged workspace exceeded its memory budget.")
        evidence["stagingChargedBytes"] = after - before
        client.stage("resident-accounting")
        residency = {}
        for identity in (parent, child):
            workspace = relay.workspaces[identity]
            pid = workspace.worker.process.pid
            staging = workspace.staging_group
            require(str(pid) in (staging / "cgroup.procs").read_text().split(),
                    "Staging worker did not enter its owned child.")
            membership = Path(f"/proc/{pid}/cgroup").read_text()
            require(f"0::/grogu-jobs/{workspace.name}/staging" in membership.splitlines(),
                    "Actual staging PID cgroup membership differs from its child.")
            require(not (workspace.group / "cgroup.procs").read_text().strip(),
                    "Controller-enabled workspace parent contains a process.")
            current = int((workspace.group / "memory.current").read_text())
            require(current <= 512 * 1024**2, "A resident workspace exceeded its memory budget.")
            residency[identity] = {"stagingPID": pid, "membership": membership,
                                  "memoryCurrent": current}
        aggregate = int((CGROUP / "memory.current").read_text())
        require(aggregate <= 1024**3, "Both resident workspaces exceeded aggregate memory.")
        evidence["residentWorkspaces"] = residency
        evidence["aggregateMemoryCurrent"] = aggregate
        client.stage("byte-edit")
        result = client.call("workspace.edit", workspaceId=child, path="input.bin", start=0, end=2,
                             data=base64.b64encode(b"EDIT").decode())
        require(result.get("writtenBytes") == len(binary) + 2, "Atomic byte edit failed.")
        # Detached process groups must not escape Docker/cgroup cancellation.
        code = (
            "import subprocess,sys,time\n"
            "subprocess.Popen([sys.executable,'-c','import time; time.sleep(120)'],"
            "start_new_session=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\n"
            "print('READY',flush=True)\ntime.sleep(120)\n"
        )
        client.stage("detached-cancellation")
        job = client.execute(parent, "python", code)
        ready_deadline = time.monotonic() + 10
        while b"READY" not in client.text(parent, job):
            require(time.monotonic() < ready_deadline, "Detached descendant never started.")
            time.sleep(0.05)
        blocked = client.call(
            "workspace.execute", workspaceId=child, jobId=str(uuid.uuid4()),
            language="python", path="input.bin",
        )
        require(blocked.get("error") == "capacity", "Concurrent same-member execution was admitted.")
        require(client.call("workspace.cancel", workspaceId=parent, jobId=job)["cancelRequested"],
                "Cancellation was not recorded.")
        cancelled = client.wait(parent, job, 10)
        require(cancelled["state"] == "cancelled" and cancelled["executionSettled"]
                and cancelled["workspaceClosed"], "Cancellation did not settle processes and scratch.")
        require(not (CGROUP / ("grogu-relay-" + parent)).exists(),
                "Cancelled execution retained descendants or scratch custody.")
        # The idle parent no longer blocks its specialist.
        client.stage("specialist-handoff")
        job = client.execute(child, "python", "print('specialist-return')\n")
        require(client.wait(child, job)["exitCode"] == 0, "Specialist handoff failed.")
        require(client.text(child, job) == b"specialist-return\n", "Specialist result was lost.")
        client.stage("output-bound")
        parent = str(uuid.uuid4())
        require(client.call("workspace.open", workspaceId=parent, memberKey=key).get("opened"),
                "Cancelled workspace did not free its slot.")
        job = client.execute(parent, "python", "print('x'*200000)\n")
        status = client.wait(parent, job)
        require(status["settled"] and status["textBytes"] == 65536 and status["textTruncated"],
                "Combined returned text escaped its limit.")
        io_code = (
            "import json,mmap,os,time\nb=mmap.mmap(-1,1048576)\n"
            "fd=os.open('io.bin',os.O_CREAT|os.O_WRONLY|os.O_DIRECT,0o600)\nt=time.monotonic()\n"
            "for i in range(32): os.write(fd,b)\nos.close(fd)\nw=time.monotonic()-t\n"
            "fd=os.open('io.bin',os.O_RDONLY|os.O_DIRECT)\nt=time.monotonic()\n"
            "for i in range(32): os.readv(fd,[b])\nos.close(fd)\nr=time.monotonic()-t\n"
            "print(json.dumps({'writeSeconds':w,'readSeconds':r}))\n"
        )
        client.stage("loop-io")
        job = client.execute(parent, "python", io_code)
        require(client.wait(parent, job)["exitCode"] == 0, "Actual loop-backed direct I/O failed.")
        io = json.loads(client.text(parent, job))
        require(io["writeSeconds"] >= 3 and io["readSeconds"] >= 3,
                "Loop-backed I/O bypassed aggregate backing-device throttling.")
        evidence["loopIO"] = io
        quota_code = (
            "import errno,json\nn=0\n"
            "try:\n"
            " with open('fill.bin','wb',buffering=0) as f:\n"
            "  while True:\n   n+=f.write(b'x'*1048576)\n"
            "except OSError as e: print(json.dumps({'bytes':n,'errno':e.errno}))\n"
        )
        client.stage("scratch-quota")
        job = client.execute(child, "python", quota_code)
        require(client.wait(child, job)["exitCode"] == 0, "Scratch quota did not return a controlled error.")
        quota = json.loads(client.text(child, job))
        require(quota["errno"] == 28 and 0 < quota["bytes"] <= 256 * 1024**2,
                "Scratch escaped its fixed filesystem limit.")
        evidence["scratchQuota"] = quota
        client.close(child)
        client.stage("execution-deadline")
        job = client.execute(parent, "python", "import time\ntime.sleep(120)\n")
        started = time.monotonic()
        status = client.wait(parent, job)
        require(status["state"] == "failed" and 58 <= time.monotonic() - started < 70,
                "Per-execution 60-second deadline did not settle.")
        client.stage("turn-close")
        client.close(parent)
        require(not list((ROOT / "images").iterdir()) and not list((ROOT / "mounts").iterdir()),
                "Closed turn retained scratch.")
        client.stage("idle-cleanup")
        idle = str(uuid.uuid4())
        require(client.call("workspace.open", workspaceId=idle, memberKey=key).get("opened"),
                "Settled close did not free residency.")
        relay.expire(time.monotonic() + 601)
        client.close(idle)
        # Leave a real helper/mount behind, then let the startup owner settle it.
        client.stage("orphan-workspace")
        orphan = Workspace(str(uuid.uuid4()), key)
        engine.release()
        client.stage("replacement-admission")
        replacement = Engine(engine.image, engine.seccomp,
                             hashlib.sha256(engine.seccomp.read_bytes()).hexdigest())
        require(replacement.available and not orphan.mount.exists()
                and not orphan.image_path.exists() and not orphan.group.exists(),
                "Restart owner retained a known orphan workspace.")
        client.stage("orphan-settlement")
        orphan.worker.connection.close()
        orphan.worker.process.wait(timeout=5)
        replacement.release()
    except (OSError, ValueError, RuntimeError, Refused, AssertionError,
            subprocess.SubprocessError) as error:
        client.failure(error)
        raise
    finally:
        client.stage("proof-shutdown")
        try:
            client.stop_all()
            require(relay.shutdown(), "Proof retained unsettled custody. Do not remove its disk.")
            require(not client.errors, "Admission fixture failed: " + "; ".join(client.errors))
        except (OSError, ValueError, RuntimeError, Refused, AssertionError,
                subprocess.SubprocessError) as error:
            client.failure(error, cleanup=True)
            raise
    evidence["completed"] = True
    return evidence


def _require_fixture_network(fixture, records, user_agent):
    require(type(records) is list and len(records) <= 32
            and all(type(item) is dict and set(item) == {"status", "reason"}
                    and type(item["status"]) is str and type(item["reason"]) is str
                    for item in records),
            "The maintained browser reported a failed fixture network outcome.")
    network = fixture.snapshot()
    outcomes = network["outcomes"]
    require(not network["outcomesTruncated"] and not network["unfinishedRoutes"]
            and set(network["revocations"]) <= {"job_complete", "stop"}
            and Counter((item["status"], item["reason"]) for item in records)
            == Counter((item["status"], item["reason"]) for item in outcomes),
            "The maintained browser outcomes do not match the settled fixture authority.")
    required = [item for item in outcomes if item["destination"] == "fixture"]
    require(required and all(
        item["status"] == "complete" and item["reason"] == "complete"
        and item["uploadBytes"] > 0 and item["downloadBytes"] > 0 for item in required)
        and all(item["destination"] == "fixture" or
                (item["destination"] == "off-fixture"
                 and item["status"] == "policy_denied" and item["reason"] == "destination_blocked"
                 and item["uploadBytes"] == 0 and item["downloadBytes"] == 0)
                for item in outcomes),
        "The fixed fixture route failed or reported an unexpected network outcome.")
    require(network["closed"] is True and network["openSockets"] == 0
            and 0 < network["attempts"] <= 32
            and network["uploadBytes"] > 0 and network["downloadBytes"] > 0,
            "The actual fixture routes did not transfer and settle.")
    require(any(item["path"] == "/finite" and item["status"] == 200
                and item["userAgent"] == user_agent for item in network["origin"]),
            "The actual HTTP origin did not observe the maintained browser identity.")
    return network


def run_mcp(engine, wrapper, evidence=None):
    """Finite guest-contained fixture proof, not production network acceptance."""
    require(os.geteuid() == 0 and os.uname().machine == "aarch64", "Use the owned arm64 guest.")
    require(type(wrapper) is bytes and len(wrapper) == MCP_WRAPPER_BYTES
            and hashlib.sha256(wrapper).hexdigest() == MCP_WRAPPER_SHA256,
            "The maintained MCP wrapper failed its exact byte/digest contract.")
    require(evidence is None or type(evidence) is dict and not evidence,
            "Operator progress requires a fresh owned evidence object.")
    from member_worker_relay_network import create_fixed_network_fixture

    if evidence is None:
        evidence = {}
    evidence.update({"image": engine.image, "transport": "real framed socketpair, synthetic host CID",
                     "authority": "synthetic guest-contained fixture-only job scope",
                     "browserAccepted": False, "networkAvailable": False,
                     "fixtureBrowserAccepted": False, "completed": False,
                     "wrapper": {"bytes": len(wrapper), "sha256": MCP_WRAPPER_SHA256}})
    relay = Relay(engine)
    client = Client(Service(relay), evidence)
    identity, key = str(uuid.uuid4()), str(uuid.uuid4())
    fixture = None
    workspace = None
    primary_error = None
    census = None

    def bind(workspace, job, job_id):
        nonlocal census
        job._bind_browser_profile(workspace, job_id)
        try:
            census = _PidsCensus(workspace, job, job_id, evidence)
        except (OSError, ValueError, Refused, AssertionError) as error:
            evidence["censusRefusal"] = {"type": type(error).__name__, "message": str(error)[:256]}

    try:
        client.stage("mcp-fixture")
        fixture = create_fixed_network_fixture()
        with fixture:
            client.stage("mcp-workspace")
            require(client.call("workspace.open", workspaceId=identity, memberKey=key).get("opened"),
                    "The finite MCP workspace was not admitted.")
            workspace = relay.workspaces[identity]
            client.stage("mcp-staging")
            client.write(identity, "member-tools/browser.mjs", wrapper)
            client.write(identity, "browser-code.txt", MCP_CODE.encode())
            client.stage("mcp-execution")
            job_id = client.execute(
                identity, "node", MCP_LAUNCHER, network=fixture,
                _bind_job=bind,
            )
            job = workspace.job
            status = client.wait(identity, job_id, _observe=census.observe if census is not None else None)
            if census is not None:
                census.finish()
            require(status["state"] == "exited" and status["exitCode"] == 0
                    and status["executionSettled"] and not status["workspaceClosed"]
                    and not status["textTruncated"],
                    "The maintained MCP Job did not exit successfully.")
            client.stage("mcp-result")
            text = client.text(identity, job_id, complete=True)
            require(len(text) == status["textBytes"] and not text.endswith(b"\n"),
                    "The maintained MCP result was not returned exactly.")
            result = json.loads(text)
            require(type(result) is dict and set(result) == {"result", "browser", "evidence", "network", "job"},
                    "The maintained MCP returned no successful structured result.")
            returned, browser, observed, receipt = (
                result["result"], result["browser"], result["evidence"], result["job"])
            require(type(returned) is dict and returned.get("title") == fixture.title
                    and returned.get("value") == fixture.value,
                    "The maintained browser did not read the actual fixture.")
            require(type(browser) is dict and browser.get("status") == "ok"
                    and browser.get("httpStatus") == 200 and browser.get("url") == fixture.url
                    and browser.get("title") == fixture.title and browser.get("readiness") == "settled"
                    and browser.get("truncated") is False and browser.get("captureLimited") is False
                    and browser.get("snapshotOffset") == 0
                    and type(browser.get("snapshot")) is str and fixture.value in browser["snapshot"]
                    and browser.get("snapshotTotalChars") == len(browser["snapshot"]),
                    "The maintained browser capture did not prove the fixture HTTP document.")
            require(type(observed) is dict and type(observed.get("sandbox")) is dict
                    and set(observed["sandbox"]) == {"pidNamespaces", "networkNamespaces", "seccompBpf"}
                    and all(value is True for value in observed["sandbox"].values())
                    and type(observed.get("product")) is str and observed["product"].startswith("Chrome/")
                    and type(observed.get("rawUserAgent")) is str
                    and type(observed.get("userAgent")) is str and observed["userAgent"]
                    and "HeadlessChrome/" not in observed["userAgent"]
                    and returned.get("userAgent") == observed["userAgent"],
                    "The maintained browser sandbox or identity evidence is unavailable.")
            argv = observed.get("argv")
            require(type(argv) is list and all(type(arg) is str for arg in argv)
                    and argv and argv[0] == "/opt/chromium/chrome-linux-arm64/chrome"
                    and all(flag in argv for flag in (
                        "--headless=new", "--proxy-bypass-list=<-loopback>", "--disable-quic"))
                    and any(arg.startswith("--proxy-server=http://127.0.0.1:") for arg in argv)
                    and not any(arg.split("=")[0] in (
                        "--no-sandbox", "--disable-setuid-sandbox", "--single-process",
                        "--disable-dev-shm-usage") or "AutomationControlled" in arg for arg in argv),
                    "The actual browser argv violates the maintained launch contract.")
            require(type(receipt) is dict and receipt.get("uid") == 10001
                    and receipt.get("shmBytes") == 64 * 1024**2
                    and type(receipt.get("cgroup")) is str and receipt["cgroup"].strip() == "0::/"
                    and type(receipt.get("deadlineUnixMs")) is int
                    and type(receipt.get("recordedAtUnixMs")) is int
                    and 0 < receipt["deadlineUnixMs"] - receipt["recordedAtUnixMs"] <= EXECUTION_SECONDS * 1000,
                    "The actual Node Job receipt violates its private resource contract.")
            client.stage("mcp-resources")
            limits = {name: (workspace.group / name).read_text().strip() for name in LEAF_LIMITS}
            require(limits == LEAF_LIMITS, "The actual MCP leaf violates the fixed policy.")
            peak_tasks = int((workspace.group / "pids.peak").read_text())
            peak_memory = int((workspace.group / "memory.peak").read_text())
            memory_events = dict(line.split() for line in
                                 (workspace.group / "memory.events").read_text().splitlines())
            require(1 < peak_tasks <= BROWSER_TASKS
                    and 0 < peak_memory <= int(LEAF_LIMITS["memory.max"])
                    and memory_events.get("oom") == "0" and memory_events.get("oom_kill") == "0",
                    "The actual MCP processes escaped their quota or exhausted memory.")
            verify_aggregate()
            evidence["resources"] = {
                "leaf": limits, "pidsPeak": peak_tasks, "memoryPeak": peak_memory,
                "browserTaskBudget": BROWSER_TASKS, "restoredTaskBudget": int(limits["pids.max"]),
                "memoryEvents": memory_events,
                "pidsEvents": (workspace.group / "pids.events").read_text().strip(),
                "ioMax": (CGROUP / "io.max").read_text().strip(),
                "executionElapsedSeconds": round(time.monotonic() - job.started, 3),
            }
            evidence["result"] = result
        client.stage("mcp-network-close")
        evidence["fixture"] = _require_fixture_network(
            fixture, result["network"], observed["userAgent"])
        client.stage("mcp-workspace-close")
        client.close(identity)
        require(not any(path.exists() for path in
                        (workspace.group, workspace.mount, workspace.image_path))
                and not job.thread.is_alive() and job.network.closed
                and not (ROOT / "channels" / job_id).exists()
                and workspace.worker.process.poll() is not None,
                "The MCP Job retained descendants, IPC, or scratch custody.")
        require(not command(docker("ps", "--all", "--filter",
                                   "name=^/" + job.name + "$", "--format={{.Names}}")).strip(),
                "The MCP container remains after workspace settlement.")
    except (OSError, ValueError, RuntimeError, Refused, AssertionError,
            subprocess.SubprocessError) as error:
        primary_error = error
        client.failure(error)
        if fixture is not None:
            evidence["fixture"] = fixture.snapshot()
        evidence["refusal"]["message"] = str(error)[:1024]
        if "control" in evidence:
            evidence["refusal"]["control"] = dict(evidence["control"])
        if workspace is not None and workspace.job is not None:
            try:
                failed_job = workspace.job.identity
                evidence["jobStatus"] = client.status(identity, failed_job)
                output = client.call("workspace.output", workspaceId=identity, jobId=failed_job,
                                     offset=0, limit=8192)
                require("error" not in output, "Failed Job output became unavailable.")
                data = base64.b64decode(output["data"], validate=True)
                total = output["totalBytes"]
                require(type(total) is int and 0 <= total <= TEXT_BYTES
                        and len(data) == min(total, 8192),
                        "Failed Job output violates its bounded prefix.")
                evidence["jobOutput"] = {
                    "base64": base64.b64encode(data).decode("ascii"),
                    "totalBytes": total, "prefixBytes": len(data),
                    "prefixTruncated": len(data) < total, "eof": output["eof"],
                }
            except (OSError, ValueError, RuntimeError, Refused, AssertionError,
                    subprocess.SubprocessError) as diagnostic_error:
                evidence["diagnosticRefusal"] = {
                    "type": type(diagnostic_error).__name__,
                    "message": str(diagnostic_error)[:1024],
                }
        raise
    finally:
        if census is not None:
            census.finish()
        client.stage("mcp-shutdown")
        cleanup_error = None
        for cleanup in (client.stop_all, fixture.close if fixture is not None else None, relay.shutdown):
            if cleanup is None:
                continue
            try:
                require(cleanup() is not False, "MCP proof retained unsettled custody. Do not remove its disk.")
            except (OSError, ValueError, RuntimeError, Refused, AssertionError,
                    subprocess.SubprocessError) as error:
                client.failure(error, cleanup=True)
                evidence["cleanupRefusal"].setdefault("message", str(error)[:1024])
                if cleanup_error is None:
                    cleanup_error = error
        if client.errors:
            error = AssertionError("Admission fixture failed: " + "; ".join(client.errors))
            client.failure(error, cleanup=True)
            evidence["cleanupRefusal"].setdefault("message", str(error)[:1024])
            if cleanup_error is None:
                cleanup_error = error
        if primary_error is None and cleanup_error is not None:
            raise cleanup_error
    evidence["fixtureBrowserAccepted"] = True
    evidence["completed"] = True
    return evidence
