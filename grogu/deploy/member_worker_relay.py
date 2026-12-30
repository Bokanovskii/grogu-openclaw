"""Private networkless guest service. Boot adoption remains source-pinned and disabled."""

import base64
from collections import OrderedDict
from dataclasses import dataclass
import errno
import logging
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import time
from time import monotonic_ns

if __name__ == "__main__":
    library = Path(__file__).resolve().parent
    if (os.geteuid() != 0 or library.stat().st_uid != 0 or library.stat().st_mode & 0o022):
        sys.exit("Private member relay unavailable. Source custody is not admitted.")
    sys.path.insert(0, str(library))

from member_worker_relay_engine import (
    MAX_WORKSPACE_CUSTODY, Job, ScratchRetirementRefused, Workspace, WorkspaceOpenRefused,
    WorkspaceOpenUnsettled, workspace_diagnostic, workspace_disk_io,
)
from member_worker_relay_files import NativeJournalTransfer
from member_worker_relay_protocol import (
    BOOT_FRAME_BYTES, ERROR_CODES, FRAME_SECONDS, IDLE_SECONDS, PORT, Refused,
    handle, integer, receive, response, send, validate_boot_request, validate_boot_response,
    validate_request,
)
from member_worker_resources import (
    GUEST_ROOT, MAX_ADMITTED_JOURNAL_BYTES, SCRATCH_BYTES, native_journal_scratch_bytes,
)


# Legacy startup stays disabled. The trusted bootstrap adapter owns production admission.
PRODUCTION_PINS = {
    "image": "docker.io/library/grogu-runtime@sha256:8884fda9e7d483da2689fd95cf1553e43d9da2863cbb908e8b7869cc72386aba",
    "seccomp": "/var/lib/grogu-worker/seccomp.json",
    "seccompSha256": "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406",
}
LOG = logging.getLogger("member-relay")
FOREGROUND_RECLAIM_SECONDS = 0.5
WARM_CLOSE_WAIT_SECONDS = 0.25
FRAME_REFUSALS = {
    "invalid_bytes", "invalid_digest", "invalid_fields", "invalid_frame", "invalid_handle",
    "invalid_json", "invalid_language", "invalid_path", "invalid_range", "invalid_request",
    "invalid_version", "invalid-request", "unknown_operation", "transport_timeout",
    "truncated_frame",
}


@dataclass
class WarmWorkspace:
    reopened: bool
    reserved_at: float
    preempted: bool = False
    opening_sdk: bool = False
    sdk_ready: bool = False


def independent_inference(request):
    return request["op"] == "native.start"


def external_error(error):
    if error.code in ERROR_CODES:
        return error.code
    if error.code in ("transfer_busy", "invalid_offset"):
        return "conflict"
    if error.code in ("scratch_full",):
        return "capacity"
    return "invalid-request"


class Relay:
    def __init__(self, engine, *, copilot_proof=False, sdk_idle=None,
                 memory_admission=None, workspace_open_receipt=None):
        self.engine = engine
        self.copilot_proof = copilot_proof
        self.sdk_idle = sdk_idle
        self.memory_admission = memory_admission
        self.workspace_receipt = workspace_open_receipt
        self.next_memory_sample = 0
        self.disk_blocked_until = 0
        self.host_disk_low = False
        self.disk_pressure_lock = threading.Lock()
        self.memory_sample_failed = False
        self.workspaces = {}
        self.closed = OrderedDict()
        self.opening = {}
        self.retained_scratch = set()
        self.warm = {}
        self.lock = threading.RLock()
        self.capacity_changed = threading.Condition(self.lock)
        self.stopping = False

    def dispatch(self, request):
        validate_request(request)
        try:
            return response(request, **self.operation(request))
        except Refused as error:
            termination = ({"admissionTermination": error.admission_termination}
                           if error.admission_termination is not None else {})
            workspace_open = ({"workspaceOpenDiagnostic": error.diagnostic}
                              if isinstance(error, WorkspaceOpenRefused)
                              and error.diagnostic is not None else {})
            if request["op"] == "workspace.open" and "journalBytes" in request and error.code == "storage-full":
                workspace_open["scratchBytes"] = native_journal_scratch_bytes(
                    request["journalBytes"], request.get("journalFork", False))
            if (request["op"] == "workspace.open" and "journalBytes" in request
                    and "priority" not in request and isinstance(error, WorkspaceOpenRefused)):
                self.note_disk_block(error.diagnostic)
            return response(request, error=external_error(error), **termination, **workspace_open)
        except FileNotFoundError:
            return response(request, error="not-found")
        except (OSError, ValueError):
            LOG.error("Private relay operation failed: %s", request["op"])
            return response(request, error="internal-error")

    def operation(self, request):
        op = request["op"]
        if op == "workspace.open":
            return self.open_workspace(request)
        if op == "network.exchange":
            return self.network_exchange(request)
        if op == "native.exchange":
            return self.native_exchange(request)
        if op == "native.journal.manifest":
            self.wait_for_final_journal(request)
        with self.lock:
            if op in ("readiness.native", "readiness.nativeJournal", "native.start") and not self.engine.native_network:
                raise Refused("not-ready")
            orchestration = op in ("readiness.orchestration", "orchestration.start",
                                   "orchestration.exchange")
            if orchestration and not self.copilot_proof:
                raise Refused("not-ready")
            cleanup_op = op in ("workspace.close", "workspace.cancel", "workspace.status",
                                "workspace.output", "network.exchange")
            if (self.stopping or not self.engine.available) and not cleanup_op:
                raise Refused("not-ready")
            if op == "readiness.native":
                return {"ready": True, "contextTiers": True,
                        **({"memoryAdmission": True, "warmAdmission": True}
                           if self.memory_admission is not None else {}),
                        **({"residentAdmission": True}
                           if self.memory_admission is not None and self.sdk_idle is not None else {}),
                        **({"sdkCache": True} if self.sdk_idle is not None else {})}
            if op in ("readiness", "readiness.networkless", "readiness.orchestration", "readiness.nativeJournal"):
                return {"ready": True, **({"journalRouting": True} if request.get("journalRouting") else {})}
            execution = op in ("workspace.execute", "workspace.executeLocal", "orchestration.start",
                               "native.start")
            identity = request["workspaceId"]
            if op == "native.claim":
                refusal = self.claim_native(identity, request["jobId"])
                return {"claimed": False, "refusal": refusal} if refusal else {"claimed": True}
            absent = ("workspace-missing" if op in (
                "workspace.keepalive", "workspace.read", "workspace.write", "workspace.edit",
                "workspace.execute", "workspace.executeLocal") else "not-found")
            if identity in self.closed:
                if op == "workspace.close":
                    return {"closing": True, "settled": True}
                old_job, old_status = self.closed[identity]
                if request.get("jobId") == old_job:
                    if op == "workspace.status":
                        return old_status
                    if op == "workspace.cancel":
                        return {"cancelRequested": True, "settled": True}
                raise Refused(absent)
            workspace = self.workspaces.get(identity)
            if workspace is None:
                raise Refused(absent)
            warm = self.warm.get(identity)
            if warm is not None and op == "workspace.keepalive":
                job = workspace.job
                if not warm.sdk_ready or warm.preempted or job is None or not job.native_session:
                    raise Refused("not-ready")
                with job.lock:
                    if (job.current_refusal(workspace, job.identity) is not None
                            or job.native_channel is None or not job.native_channel.admitted):
                        raise Refused("not-ready")
                    workspace.last_used = time.monotonic()
                return {"retained": True}
            if warm is not None and op not in ("workspace.close", "workspace.cancel", "workspace.status"):
                starting = op == "native.start" and request.get("sdkCache") in (None, "seed")
                restoring = op == "native.journal.restore" and not warm.opening_sdk
                if (not (starting or restoring)
                        or time.monotonic() >= workspace.last_used + IDLE_SECONDS):
                    raise Refused("not-ready")
            if op == "orchestration.exchange" and workspace.settled:
                raise Refused("not-found")
            if op == "workspace.close":
                self.begin_close(workspace)
                if warm is not None:
                    # The host cannot replace this warm slot until guest cleanup releases it.
                    self.capacity_changed.wait_for(
                        lambda: self.workspaces.get(identity) is not workspace
                        or identity in self.retained_scratch
                        or self.stopping or not self.engine.available,
                        timeout=WARM_CLOSE_WAIT_SECONDS,
                    )
                if identity in self.retained_scratch:
                    raise Refused("workspace-scratch-retained")
                settled = (self.workspaces.get(identity) is not workspace if warm is not None
                           else workspace.settled)
                return {"closing": True, "settled": settled}
            if workspace.closing and op not in ("workspace.status", "workspace.cancel"):
                raise Refused("conflict")
            job = workspace.job
            if op == "workspace.keepalive":
                if job is not None and job.request["op"] not in ("workspace.execute", "workspace.executeLocal"):
                    raise Refused("invalid-request")
                workspace.last_used = time.monotonic()
                return {"retained": True}
            if not (op == "workspace.status" and warm is not None
                    or self.sdk_idle is not None and job is not None
                    and job.sdk_park_resident and job.sdk_parked):
                workspace.last_used = time.monotonic()
            if "jobId" in request and not execution:
                if job is None or job.identity != request["jobId"]:
                    raise Refused("not-found")
                if op in ("native.journal.restore", "native.journal.read", "native.journal.manifest"):
                    with job.lock:
                        if job.journal is None or job.cancel.is_set():
                            raise Refused("not-ready")
                        if (op == "native.journal.manifest" and request["leaseId"] == job.journal.lease_id
                                and job.journal.storage_full):
                            raise Refused("storage-full")
                        if op != "native.journal.restore":
                            if job.first_journal_message is None:
                                if (not job.journal_writer_sealed
                                        and (not job.settled or job.state != "exited" or job.exit_code != 0)):
                                    raise Refused("not-ready")
                            else:
                                job._require_current(workspace, request["jobId"])
                            return (job.journal.read(request) if op == "native.journal.read"
                                    else job.journal.manifest(request))
                        job._require_current(workspace, request["jobId"])
                        result = job.journal.restore(request)
                        if job.journal.ready():
                            job.journal_ready.set()
                        return result
                if op == "orchestration.exchange":
                    if not job.copilot_proof or workspace.closing:
                        raise Refused("not-ready")
                    with job.lock:
                        if job.settled:
                            if job.cancel.is_set() or job.state != "exited" or job.exit_code != 0:
                                raise Refused("execution-failed")
                        else:
                            job._require_current(workspace, job.identity)
                        after = request["afterSequence"]
                        if after > len(job.copilot_events):
                            raise Refused("conflict")
                        if after < len(job.copilot_events):
                            return {"event": {"sequence": after + 1, "text": job.copilot_events[after]}}
                        if not job.settled:
                            job.activate.set()
                        return {"complete": job.settled}
                if op == "workspace.status":
                    if job.journal_close_requested:
                        # Older hosts wait for full cleanup before reading the manifest.
                        job.journal_cleanup_requested.set()
                    result = job.status()
                    result["executionSettled"] = result["settled"]
                    result["workspaceClosed"] = workspace.settled
                    if workspace.closing:
                        result["settled"] = workspace.settled
                    return result
                if op == "workspace.cancel":
                    self.begin_close(workspace)
                    return {"cancelRequested": True, "settled": workspace.settled}
                if op == "workspace.output":
                    if job.copilot_proof:
                        raise Refused("not-ready")
                    with job.lock:
                        if request["offset"] > len(job.text):
                            raise Refused("invalid_offset")
                        end = request["offset"] + request["limit"]
                        data = bytes(job.text[request["offset"]:end])
                        return {"data": base64.b64encode(data).decode("ascii"),
                                "totalBytes": len(job.text),
                                "eof": job.settled and request["offset"] + len(data) == len(job.text)}
            if job is not None and not job.status()["settled"]:
                raise Refused("conflict")
            single_use = ("orchestration.start", "native.start")
            if ((job is not None and job.request["op"] in single_use)
                    or (op in single_use and workspace.used_jobs)):
                raise Refused("conflict")
            if workspace.file_busy:
                raise Refused("conflict")
            if execution:
                if request["jobId"] in workspace.used_jobs:
                    raise Refused("conflict")
                if len(workspace.used_jobs) >= 256:
                    raise Refused("capacity")
                if warm is None and self.job_conflicts(workspace, request):
                    raise Refused("capacity")
                sdk_state = None
                sdk_cache = request.get("sdkCache")
                if sdk_cache is not None and self.sdk_idle is None:
                    raise Refused("not-ready")
                job = Job(self.engine, workspace, request, networkless=op != "workspace.execute")
                if "journal" in request:
                    if "sessionId" not in request["journal"] and warm is None:
                        raise Refused("not-ready")
                    job.journal = NativeJournalTransfer(
                        workspace.mount / "stage" / "sdk", request["journal"], workspace.journal_limit,
                        on_disk_exhausted=self.mark_disk_blocked if warm is None else None)
                    if job.journal.ready():
                        job.journal_ready.set()
                job.warm_sdk_timing = warm is not None and request.get("traceSdk") is True
                if sdk_cache is not None and sdk_cache != "seed":
                    path = self.sdk_idle.take(workspace.member_key, sdk_cache, time.monotonic())
                    if path is None:
                        raise Refused("not-found")
                    sdk_state = (sdk_cache, path)
                workspace.used_jobs.add(request["jobId"])
                job.sdk_state = sdk_state
                workspace.job = job
                if request.get("language") == "browser":
                    try:
                        workspace.job._admit_browser()
                    except (OSError, ValueError, Refused):
                        # No launch is possible; the normal Job finally block settles its inputs.
                        workspace.job.thread.start()
                        raise
                workspace.job.thread.start()
                return {"accepted": True}
            # File helper and execution admission are serialized per workspace.
            workspace.file_busy = True
        try:
            result = workspace.worker.call(request)
            with self.lock:
                if workspace.closing:
                    raise Refused("conflict")
                return result
        finally:
            with self.lock:
                workspace.file_busy = False

    def wait_for_final_journal(self, request):
        with self.lock:
            workspace = self.workspaces.get(request["workspaceId"])
            job = workspace.job if workspace is not None else None
            if (job is None or job.identity != request["jobId"] or workspace.closing):
                return
            with job.lock:
                if (job.journal is None or request["leaseId"] != job.journal.lease_id
                        or not job.journal_close_requested or job.cancel.is_set()):
                    return
                ready = job.journal_final_ready
        # A manifest waits for the writer fence, not for resource retirement.
        # Revalidate workspace ownership in the normal result admission below.
        ready.wait(timeout=FRAME_SECONDS / 2)

    def job_conflicts(self, workspace, request):
        op = request["op"]
        for other in self.workspaces.values():
            job = other.job
            if (other is not workspace and other.member_key == workspace.member_key
                    and job is not None and not job.status()["settled"]
                    and job.cleanup_failure is None
                    and other.identity not in self.warm
                    and not (self.sdk_idle is not None and job.native_session
                             and job.sdk_park_resident and job.sdk_parked)
                    and not ((independent_inference(request) or op == "workspace.execute")
                             and independent_inference(job.request))):
                return True
        return False

    def claim_native(self, identity, job_id):
        workspace = self.workspaces.get(identity)
        if workspace is None:
            return "workspace-missing"
        job = workspace.job
        warm = self.warm.get(identity)
        if job is None or not job.native_session:
            return "native-job-missing"
        with job.lock:
            now = time.monotonic()
            resident = job.sdk_park_resident and job.sdk_parked
            if warm is not None and warm.preempted:
                return "preempted"
            if now >= workspace.last_used + IDLE_SECONDS:
                return "idle-expired"
            if not resident:
                if warm is None:
                    return "not-warm"
                if not warm.sdk_ready:
                    return "not-prepared"
            if refusal := job.current_refusal(workspace, job_id):
                return refusal
            if job.native_channel is None or not job.native_channel.admitted:
                return "channel-unavailable"
            # A spare cannot send before claim, so apply the active job rules here.
            if self.job_conflicts(workspace, job.request):
                return "conflicting-job"
            if resident:
                job.sdk_park_turn = None
                job.sdk_park_resident = False
                job.sdk_parked = False
            else:
                del self.warm[identity]
                if job.journal is not None:
                    job.journal.on_disk_exhausted = self.mark_disk_blocked
            workspace.last_used = now
            return None

    def native_exchange(self, request):
        with self.lock:
            workspace = self.workspaces.get(request["workspaceId"])
            job = workspace.job if workspace is not None else None
            if self.stopping or not self.engine.native_network or job is None or not job.native_session:
                raise Refused("not-ready")
            with job.lock:
                if (request["jobId"] == job.identity and not workspace.closing
                        and not job.cancel.is_set() and job.native_failed):
                    raise Refused("execution-failed",
                                  admission_termination=(job.native_admission_termination
                                                         if request["frame"] is None else None))
                job._require_current(workspace, request["jobId"])
                channel = job.native_channel
                if channel is None or not channel.admitted:
                    if request["frame"] is not None:
                        raise Refused("not-ready")
                    return {"admitted": False, "frame": None}
                outbound = request["frame"]
                warm = self.warm.get(workspace.identity)
                if outbound is not None and "alternateGithub" in outbound and warm is None:
                    raise Refused("not-ready")
                if warm is not None:
                    if time.monotonic() >= workspace.last_used + IDLE_SECONDS:
                        raise Refused("not-ready")
                    if outbound is not None and (
                            outbound["type"] != "open" or outbound.get("prepareSdk") is not True
                            or warm.opening_sdk):
                        raise Refused("not-ready")
                if (job.journal is None and outbound is not None and
                        (outbound["type"] in ("historyImport", "historyImportChunk",
                                              "historyCompact", "historyTruncate", "historyFork",
                                              "firstMessageCommitted", "continueSettledTurn",
                                              "steer", "withdrawSteer", "stopSteeringTurn")
                         or "historyOnly" in outbound or "clientTurnId" in outbound)):
                    raise Refused("not-ready")
                if job.journal is not None and outbound is not None:
                    kind = outbound["type"]
                    if job.journal_fork_turn is not None and (
                            not job.journal_forked or kind != "close"):
                        raise Refused("not-ready")
                    if kind == "historyFork":
                        if not job.journal.restored or job.journal.phase != "running":
                            raise Refused("not-ready")
                        job.journal_fork_turn = outbound["turnId"]
                    if (kind == "park" or kind == "open" and
                            (outbound["sessionId"] != job.journal.session_id
                             or (outbound.get("prepareSdk") is True) != (warm is not None))):
                        raise Refused("not-ready")
                    if kind == "firstMessageCommitted":
                        if (outbound["turnId"] != job.first_journal_turn
                                or outbound["messageId"] != job.first_journal_message):
                            raise Refused("not-ready")
                        job.journal.resume_after_admission()
                        job.first_journal_message = None
                    elif job.first_journal_message is not None:
                        raise Refused("not-ready")
                    if kind == "turn" and outbound.get("commitFirstMessage") is True:
                        if job.first_journal_turn is not None or job.journal.restored:
                            raise Refused("not-ready")
                        job.first_journal_turn = outbound["turnId"]
                    if kind == "turn" and outbound.get("resumeFirstMessage") is True:
                        if not job.journal.restored or job.journal.phase != "running":
                            raise Refused("not-ready")
                    if kind == "close":
                        job.journal_close_requested = True
                if job.sdk_park_resident and job.sdk_parked:
                    raise Refused("not-ready")
                if job.sdk_park_turn is not None and not job.sdk_parked and outbound is not None:
                    raise Refused("not-ready")
                if warm is not None and outbound is not None:
                    warm.opening_sdk = True
                if outbound is not None and outbound["type"] == "park":
                    resident = outbound.get("resident") is True
                    if (job.sdk_park_turn is not None
                            or (not resident and "sdkCache" not in job.request)):
                        raise Refused("not-ready")
                    if resident and (warm is not None or self.memory_admission is None
                                     or self.sdk_idle is None):
                        raise Refused("not-ready")
                    job.sdk_park_turn = outbound["turnId"]
                    job.sdk_park_resident = resident
                elif outbound is not None and outbound["type"] == "close" and job.sdk_parked:
                    job.sdk_close_requested = True
                workspace.last_used = time.monotonic()
        try:
            frame = channel.exchange(request["frame"], time.monotonic() + FRAME_SECONDS)
        except Refused as error:
            with self.lock, job.lock:
                if (error.code != "execution-failed" or request["frame"] is not None
                        or job.native_admission_reported or workspace.closing or job.cancel.is_set()
                        or self.workspaces.get(workspace.identity) is not workspace
                        or workspace.job is not job):
                    raise
            # The socket can close before Docker reports the exit. Do not hold custody locks.
            job.native_admission_settled.wait(timeout=0.25)
            with self.lock, job.lock:
                if (workspace.closing or job.cancel.is_set() or job.native_admission_reported
                        or self.workspaces.get(workspace.identity) is not workspace
                        or workspace.job is not job):
                    raise
                raise Refused("execution-failed", admission_termination=(
                    job.native_admission_termination or {"stage": "early-exit"})) from error
        if isinstance(frame, dict) and frame.get("type") == "activity" and "shellExitCode" in frame:
            if frame.get("name") != "bash" or frame.get("status") not in ("done", "failed"):
                raise Refused("invalid-request")
            integer(frame["shellExitCode"], 0, 255)
        with self.lock, job.lock:
            if outbound is not None and outbound["type"] == "close":
                # Normal exit can settle the job immediately after the close write.
                if self.workspaces.get(workspace.identity) is not workspace or workspace.closing:
                    raise Refused("not-ready")
            else:
                job._require_current(workspace, request["jobId"])
            job.native_admission_reported = True
            if warm is not None and frame is not None:
                received_at = time.monotonic()
                if not isinstance(frame, dict) or received_at >= workspace.last_used + IDLE_SECONDS:
                    raise Refused("invalid-request")
                if not warm.opening_sdk or warm.sdk_ready:
                    raise Refused("invalid-request")
                elif frame.get("type") == "ready" and frame.get("prepareSdk") is True:
                    warm.sdk_ready = True
                    # Spend the idle budget on prepared custody, not the SDK open exchange.
                    workspace.last_used = received_at
                elif (frame.get("type") != "prepareFailed" or set(frame) != {"type", "phase"}
                      or frame["phase"] not in ("session", "model-catalog", "github-catalog",
                                                "github-auth", "github-tools")):
                    raise Refused("invalid-request")
            if (isinstance(frame, dict) and frame.get("type") == "ready"
                    and job.native_launch is not None and channel.connected_at is not None):
                create, launch, pid = job.native_launch
                frame = {**frame, "launchTiming": {
                    "prepareMs": round((create - job.started) * 1000),
                    "containerCreateMs": round((launch - create) * 1000),
                    "containerPidMs": round((pid - launch) * 1000),
                    "peerAdmissionMs": round((channel.connected_at - pid) * 1000),
                }}
            if isinstance(frame, dict) and frame.get("type") == "firstMessageSaved":
                if (job.journal is None or job.first_journal_turn is None
                        or job.first_journal_message is not None
                        or set(frame) != {"type", "turnId", "messageId"}
                        or frame["turnId"] != job.first_journal_turn):
                    raise Refused("invalid-request")
                message_id = handle(frame["messageId"])
                job.journal.seal()
                job.first_journal_message = message_id
            if isinstance(frame, dict) and frame.get("type") == "historyForked":
                if (job.journal is None or job.journal_fork_turn is None or job.journal_forked
                        or set(frame) != {"type", "turnId", "sdkSessionId"}
                        or frame["turnId"] != job.journal_fork_turn):
                    raise Refused("invalid-request")
                job.journal.select_fork(frame["sdkSessionId"])
                job.journal_forked = True
            if isinstance(frame, dict) and frame.get("type") in ("parked", "parkSkipped"):
                if (job.sdk_park_turn is None or job.sdk_parked
                        or set(frame) != {"type", "turnId"} or frame["turnId"] != job.sdk_park_turn):
                    raise Refused("invalid-request")
                job.sdk_parked = frame["type"] == "parked"
                if not job.sdk_parked:
                    job.sdk_park_turn = None
                    job.sdk_park_resident = False
        return {"admitted": True, "frame": frame}

    def network_exchange(self, request):
        with self.lock:
            workspace = self.workspaces.get(request["workspaceId"])
            if workspace is None or workspace.closing or self.stopping:
                raise Refused("not-ready")
            job = workspace.job
            if job is None or job.identity != request["jobId"]:
                raise Refused("not-found")
            if job.network is None:
                raise Refused("not-ready")
        packets = job.network.exchange(request["channelId"], request["messages"],
                                       request["maxMessages"], Refused)
        with self.lock:
            if job.cancel.is_set():
                self.begin_close(workspace)
            if workspace.job is not job:
                raise Refused("not-ready")
        return {"messages": packets}

    def open_workspace(self, request):
        identity = request["workspaceId"]
        priority = request.get("priority")
        warm = priority is not None
        journal_bytes = request.get("journalBytes")
        journal_fork = request.get("journalFork", False)
        if journal_bytes is not None and journal_bytes > MAX_ADMITTED_JOURNAL_BYTES:
            raise WorkspaceOpenRefused("storage-full", "admission:journal-limit")
        scratch_bytes = (SCRATCH_BYTES if journal_bytes is None
                         else native_journal_scratch_bytes(journal_bytes, journal_fork))
        opened_at = time.monotonic()
        reclaim_deadline = opened_at + FOREGROUND_RECLAIM_SECONDS
        warm_recheck = False
        with self.capacity_changed:
            while True:
                try:
                    self._reserve_workspace(identity, priority, scratch_bytes, journal_bytes is not None)
                    break
                except Refused as error:
                    remaining = reclaim_deadline - time.monotonic()
                    if (error.code != "capacity" or self.memory_admission is None
                            or remaining <= 0):
                        raise
                    if warm:
                        if (not isinstance(error, WorkspaceOpenRefused)
                                or error.diagnostic not in ("admission:workspace-custody",
                                                           "admission:startup-memory",
                                                           "admission:memory-pressure",
                                                           "admission:scratch-reserve")):
                            raise
                        if not (any(item.closing for item in self.workspaces.values())
                                or not warm_recheck and self.reclaim_reopened()):
                            raise
                        warm_recheck = True
                    elif not (any(item.preempted for item in self.warm.values())
                              or any(item.closing for item in self.workspaces.values())):
                        raise
                    # Recheck the real admission budget after cleanup; never spend capacity
                    # based on an eviction request or make the host poll for completion.
                    if not self.capacity_changed.wait(remaining):
                        raise
        try:
            try:
                workspace = Workspace(identity, request["memberKey"], **(
                    {} if journal_bytes is None else {
                        "scratch_bytes": scratch_bytes, "journal_bytes": journal_bytes,
                        "journal_fork": journal_fork,
                    }))
            except WorkspaceOpenRefused as refusal:
                if workspace_disk_io(refusal.diagnostic):
                    self.engine.fence("engine-workspace-io")
                self.report_workspace_open_failure(refusal, "settled")
                raise
            except (OSError, ValueError, Refused, subprocess.SubprocessError) as failure:
                disk_io = workspace_disk_io(workspace_diagnostic("open", failure))
                if isinstance(failure, WorkspaceOpenUnsettled):
                    disk_io = failure.disk_io or workspace_disk_io(failure.diagnostic)
                    self.report_workspace_open_failure(failure, "unsettled")
                self.engine.fence("engine-workspace-io" if disk_io else "engine-workspace-open")
                raise Refused("not-ready") from None
            with self.lock:
                self.workspaces[identity] = workspace
                if warm and self.warm[identity].preempted:
                    self.begin_close(workspace)
                    raise Refused("not-ready")
                if self.stopping:
                    self.begin_close(workspace)
                    raise Refused("not-ready")
            return {"opened": True, **({"scratchKeepalive": True} if not warm else {}),
                    **({"scratchBytes": scratch_bytes, "journalLimitBytes": workspace.journal_limit}
                       if journal_bytes is not None else {})}
        finally:
            with self.capacity_changed:
                del self.opening[identity]
                if warm and identity not in self.workspaces:
                    self.warm.pop(identity, None)
                self.capacity_changed.notify_all()

    def report_workspace_open_failure(self, failure, settlement):
        if failure.diagnostic is not None:
            receipt = f"GROGU_WORKSPACE_OPEN:{failure.diagnostic}:{settlement}"
            LOG.warning("%s", receipt)
            if self.workspace_receipt is not None:
                self.workspace_receipt(receipt)

    def note_disk_block(self, diagnostic):
        if diagnostic and (diagnostic == "admission:scratch-reserve"
                           or diagnostic.endswith((f":errno-{errno.ENOSPC}", f":errno-{errno.EDQUOT}"))):
            self.mark_disk_blocked()

    def mark_disk_blocked(self):
        with self.disk_pressure_lock:
            # Keep short stalls visible to the existing five-minute host sweep.
            self.disk_blocked_until = time.monotonic() + 600

    def disk_status(self):
        if not self.lock.acquire(blocking=False):
            return None
        try:
            reclaimable = 0
            for identity, warm in self.warm.items():
                workspace = self.workspaces.get(identity)
                if (workspace is None or identity in self.opening or warm.preempted
                        or warm.opening_sdk or workspace.closing or workspace.file_busy
                        or workspace.scratch_released or workspace.scratch_retirement_failure is not None
                        or workspace.job is not None
                        and (not warm.sdk_ready or workspace.job.cleanup_failure is not None)):
                    continue
                try:
                    reclaimable += workspace.image_path.stat().st_blocks * 512
                except FileNotFoundError:
                    continue
            free = shutil.disk_usage(GUEST_ROOT).free
            with self.disk_pressure_lock:
                blocked = time.monotonic() < self.disk_blocked_until
            return {"freeBytes": free, "reclaimableWarmBytes": reclaimable,
                    "spaceBlocked": blocked}
        finally:
            self.lock.release()

    def workspace_memory_counts(self):
        if not self.lock.acquire(blocking=False):
            return None
        try:
            idle = 0
            for identity, workspace in self.workspaces.items():
                if identity in self.opening or workspace.closing or workspace.file_busy:
                    continue
                job = workspace.job
                spare = self.warm.get(identity)
                if job is None or (spare is not None and spare.sdk_ready and not spare.preempted):
                    idle += 1
                elif not job.lock.acquire(blocking=False):
                    return None
                else:
                    try:
                        idle += job.sdk_parked or job.settled
                    finally:
                        job.lock.release()
            return {"openWorkspaces": len(self.workspaces), "idleWorkspaces": idle}
        finally:
            self.lock.release()

    def set_host_disk_low(self, low):
        with self.capacity_changed:
            if self.host_disk_low != low:
                self.host_disk_low = low
                self.capacity_changed.notify_all()

    def _reserve_workspace(self, identity, priority, scratch_bytes=SCRATCH_BYTES, journal=False):
        warm = priority is not None
        if self.stopping or not self.engine.available:
            raise Refused("not-ready")
        if identity in self.workspaces or identity in self.closed or identity in self.opening:
            raise Refused("conflict")
        if warm:
            if self.memory_admission is None or not self.engine.native_network:
                raise Refused("not-ready")
        if self.host_disk_low:
            if not warm:
                self.reclaim_idle()
            raise WorkspaceOpenRefused("capacity", "admission:scratch-reserve")
        held = self.workspaces.keys() | self.opening.keys()
        custody = MAX_WORKSPACE_CUSTODY if self.memory_admission is not None else 2
        custody_full = len(held) + int(warm) >= custody
        if custody_full and not warm:
            if self.memory_admission is not None:
                self.reclaim_idle()
            raise WorkspaceOpenRefused("capacity", "admission:workspace-custody")
        if self.memory_admission is not None:
            try:
                refusal = self.memory_admission.capacity_refusal(
                    self.workspaces.values(), self.opening, warm=warm, scratch_bytes=scratch_bytes,
                    journal=journal)
            except (OSError, ValueError):
                LOG.warning("Workspace admission refused: guest memory measurements unavailable")
                raise Refused("not-ready") from None
            if refusal is not None:
                if refusal == "storage-full":
                    raise WorkspaceOpenRefused("storage-full", "admission:scratch-reserve")
                if not warm:
                    self.reclaim_idle()
                raise WorkspaceOpenRefused("capacity", f"admission:{refusal}")
        if custody_full:
            raise WorkspaceOpenRefused("capacity", "admission:workspace-custody")
        if warm:
            self.warm[identity] = WarmWorkspace(priority == "chat-warm", time.monotonic())
        self.opening[identity] = scratch_bytes

    def preempt_warm(self, identity, warm):
        warm.preempted = True
        workspace = self.workspaces.get(identity)
        if workspace is not None:
            self.begin_close(workspace)

    def reclaim_reopened(self):
        oldest = min((entry for entry in self.warm.items()
                      if entry[1].reopened and entry[0] in self.workspaces),
                     key=lambda entry: self.workspaces[entry[0]].last_used, default=None)
        if oldest is None:
            return False
        self.preempt_warm(*oldest)
        return True

    def reclaim_idle(self):
        residents = [
            workspace for workspace in self.workspaces.values()
            if self.sdk_idle is not None and workspace.job is not None
            and workspace.job.sdk_park_resident and workspace.job.sdk_parked
            and not workspace.job.status()["settled"]
            and workspace.job.cleanup_failure is None
        ]
        if any(workspace.closing for workspace in residents) or any(
            identity in self.workspaces and self.workspaces[identity].closing
            for identity in self.warm
        ):
            return
        opened = [entry for entry in self.warm.items() if entry[0] in self.workspaces]
        reopened = min((entry for entry in opened if entry[1].reopened),
                       key=lambda entry: self.workspaces[entry[0]].last_used, default=None)
        if reopened is not None:
            self.preempt_warm(*reopened)
            return
        oldest = min((workspace for workspace in residents if not workspace.file_busy),
                     key=lambda workspace: workspace.last_used, default=None)
        if oldest is not None:
            self.begin_close(oldest)
        elif opened:
            self.preempt_warm(*min(opened, key=lambda entry: entry[1].reserved_at))
        elif self.warm and not any(item.preempted for item in self.warm.values()):
            # A reservation cannot release capacity until construction returns.
            self.preempt_warm(*min(self.warm.items(),
                                   key=lambda entry: (not entry[1].reopened, entry[1].reserved_at)))

    def begin_close(self, workspace):
        if not workspace.closing:
            workspace.closing = True
            if workspace.job is not None:
                workspace.job.request_cancel()
            threading.Thread(target=self.close_workspace, args=(workspace,), daemon=True).start()

    def close_workspace(self, workspace, *, retry_retirement=False):
        try:
            if workspace.job is not None and not workspace.job.wait_for_settlement():
                if workspace.job.cleanup_failure is not None:
                    raise ScratchRetirementRefused(workspace.job.cleanup_failure)
                raise Refused("not-ready")
            try:
                workspace.close()
            except ScratchRetirementRefused:
                if not retry_retirement:
                    raise
                workspace.close(retry_retirement=True)
            with self.capacity_changed:
                job = workspace.job
                status = job.status() if job is not None else None
                if status is not None:
                    status["executionSettled"] = status["settled"]
                    status["workspaceClosed"] = True
                self.closed[workspace.identity] = (job.identity if job is not None else None, status)
                if len(self.closed) > 256:
                    self.closed.popitem(last=False)
                self.workspaces.pop(workspace.identity, None)
                self.warm.pop(workspace.identity, None)
                self.retained_scratch.discard(workspace.identity)
                self.capacity_changed.notify_all()
        except ScratchRetirementRefused as refusal:
            receipt = f"GROGU_WORKSPACE_CLOSE:{refusal.diagnostic}:retained"
            LOG.error("%s", receipt)
            if self.workspace_receipt is not None:
                self.workspace_receipt(receipt)
            with self.capacity_changed:
                if workspace_disk_io(refusal.diagnostic):
                    self.engine.fence("engine-workspace-io")
                # The workspace still consumes a custody slot. Do not select it for eviction again.
                if self.workspaces.get(workspace.identity) is workspace and not workspace.settled:
                    self.warm.pop(workspace.identity, None)
                    self.retained_scratch.add(workspace.identity)
                self.capacity_changed.notify_all()
        except (OSError, ValueError, Refused, subprocess.SubprocessError) as failure:
            LOG.error("Workspace cleanup did not settle")
            with self.capacity_changed:
                disk_io = workspace_disk_io(workspace_diagnostic("close", failure))
                self.engine.fence("engine-workspace-io" if disk_io else "engine-workspace-cleanup")
                self.capacity_changed.notify_all()

    def prepare_memory_budget(self, budget, total, available):
        with self.lock:
            if self.stopping or not self.engine.available or self.memory_admission is None:
                return False
            return self.memory_admission.prepare_budget(
                budget, total, available, idle=not self.workspaces and not self.opening,
            )

    def expire(self, now):
        if self.sdk_idle is not None:
            self.sdk_idle.schedule_expiry(now)
        with self.lock:
            if (self.memory_admission is not None and self.engine.available
                    and not self.stopping and now >= self.next_memory_sample):
                self.next_memory_sample = now + 1
                try:
                    self.memory_admission.sample()
                except (OSError, ValueError, RuntimeError):
                    if not self.memory_sample_failed:
                        LOG.warning("Guest memory pressure could not be sampled")
                    self.memory_sample_failed = True
                else:
                    self.memory_sample_failed = False
                    if self.memory_admission.reclaiming:
                        self.reclaim_idle()
            for identity, workspace in list(self.workspaces.items()):
                if (not workspace.closing and workspace.job is not None
                        and workspace.job.cancel.is_set()):
                    self.begin_close(workspace)
                elif (not workspace.closing and now - workspace.last_used >= IDLE_SECONDS
                      and (identity in self.warm or workspace.job is None
                           or workspace.job.status()["settled"]
                           or workspace.job.sdk_park_resident and workspace.job.sdk_parked)):
                    self.begin_close(workspace)

    def shutdown(self):
        with self.capacity_changed:
            self.stopping = True
            self.capacity_changed.notify_all()
            workspaces = list(self.workspaces.values())
            for workspace in workspaces:
                workspace.closing = True
                if workspace.job is not None:
                    workspace.job.request_cancel()
        for workspace in workspaces:
            self.close_workspace(workspace, retry_retirement=True)
        settled = not self.opening and all(workspace.settled for workspace in workspaces)
        if settled and self.sdk_idle is not None:
            self.sdk_idle.shutdown()
        return settled


class Service:
    def __init__(self, relay, bootstrap=None):
        if (relay is None) == (bootstrap is None):
            raise Refused("not-ready")
        self.relay = relay
        self.bootstrap = bootstrap
        # The native host admits four member requests and one disk probe.
        self.connection_limit = 5 if bootstrap is not None else 4
        self.slots = threading.BoundedSemaphore(self.connection_limit)
        self.stop = threading.Event()
        self.stop_signal = None

    def request_stop(self, signal_name):
        if self.stop_signal is None:
            self.stop_signal = signal_name
        self.stop.set()

    def connection(self, connection, peer):
        phase = "peer"
        try:
            with connection:
                if peer[0] != socket.VMADDR_CID_HOST:
                    self.report_close(phase, "invalid-peer", "refused")
                    return
                if self.bootstrap is None:
                    phase = "member"
                    send(connection, self.relay.dispatch(receive(connection, member_request=True)))
                    return
                phase = "boot-read"
                deadline = time.monotonic() + FRAME_SECONDS
                request = receive(connection, deadline=deadline, limit=BOOT_FRAME_BYTES,
                                  validator=validate_boot_request)
                if time.monotonic() >= deadline:
                    raise Refused("transport_timeout")
                phase = request["op"]
                result = validate_boot_response(request, self.bootstrap.reply(request))
                relay = None
                if phase == "ready" and result["ready"]:
                    relay = self.bootstrap.relay
                    self.bootstrap.require_live_relay(request["bootId"], request["guestBootId"], relay)
                phase = "boot-write"
                ready_send_ns = monotonic_ns() if relay is not None and request["control"] else None
                send(connection, result, deadline=deadline, limit=BOOT_FRAME_BYTES)
                if time.monotonic() >= deadline:
                    raise Refused("transport_timeout")
                phase = "boot-ack"
                self.bootstrap.reply_sent(request)
                if request["op"] != "ready" or not request["control"] or not result["ready"]:
                    return
                phase = "member-read"
                payload_received_ns = None

                def observe_payload():
                    nonlocal payload_received_ns
                    payload_received_ns = monotonic_ns()

                member_request = receive(connection, deadline=deadline,
                                         observed_payload=observe_payload, member_request=True)
                if time.monotonic() >= deadline:
                    raise Refused("transport_timeout")
                phase = "member-dispatch"
                self.bootstrap.require_live_relay(request["bootId"], request["guestBootId"], relay)
                if member_request["op"] == "workspace.open":
                    # Workspace setup reserves a separate, bounded rollback window.
                    deadline = time.monotonic() + 11
                member_result = relay.dispatch(member_request)
                phase = "member-write"
                # A settled open refusal creates no workspace; report it even though EIO fences admission.
                if (member_request["op"] == "workspace.open"
                        and member_result.get("error") == "workspace-open-failed"
                        and workspace_disk_io(member_result.get("workspaceOpenDiagnostic"))):
                    self.bootstrap.require_live_relay(
                        request["bootId"], request["guestBootId"], relay, workspace_io_refusal=True)
                else:
                    self.bootstrap.require_live_relay(request["bootId"], request["guestBootId"], relay)
                send(connection, member_result, deadline=deadline)
                frame = member_request.get("frame") if member_request["op"] == "native.exchange" else None
                if (frame and frame["type"] == "turn" and frame.get("traceWarmSdk") is True
                        and ready_send_ns is not None and payload_received_ns is not None):
                    self.bootstrap.report_send_transit(
                        request["bootId"], member_request["requestId"], payload_received_ns - ready_send_ns)
        except Refused as error:
            reason = error.code.replace("_", "-") if error.code in FRAME_REFUSALS else "protocol-refused"
            self.report_close(phase, reason, "refused")
        except TimeoutError:
            self.report_close(phase, "deadline", "timeout")
        except OSError as error:
            code = f"errno-{error.errno}" if type(error.errno) is int and 0 < error.errno < 256 else "io"
            self.report_close(phase, "os-error", code)
        except ValueError as error:
            reason = self.bootstrap.boot_refusal_reason(error) if self.bootstrap is not None else None
            self.report_close(phase, reason or "unexpected-value", "refused" if reason else "value-error")
        except OverflowError:
            self.report_close(phase, "unexpected-overflow", "overflow")
        finally:
            self.slots.release()

    def report_close(self, phase, reason, error):
        diagnostic = f"{phase}:{reason}:{error}"
        LOG.warning("Private control connection closed: phase=%s reason=%s error=%s", phase, reason, error)
        if self.bootstrap is not None and phase != "peer":
            self.bootstrap.record_connection_failure(diagnostic)
        try:
            with open("/dev/console", "w", encoding="ascii") as console:
                print(f"GROGU_WORKER_CLOSE:{diagnostic}", file=console)
        except OSError:
            LOG.warning("Private control close report did not reach the host console")

    def run(self):
        phase = "listen"
        stop_reason = None
        try:
            with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
                listener.bind((socket.VMADDR_CID_ANY, PORT))
                listener.listen(self.connection_limit)
                listener.settimeout(1)
                while not self.stop.is_set():
                    relay = self.relay if self.bootstrap is None else self.bootstrap.relay
                    phase = "expire"
                    if relay is not None:
                        relay.expire(time.monotonic())
                    phase = "maintenance"
                    if self.bootstrap is not None:
                        self.bootstrap.maintenance_tick()
                    # A host can open its next request before the previous guest handler returns its slot.
                    phase = "accept"
                    if not self.slots.acquire(timeout=1):
                        continue
                    handed_off = False
                    try:
                        if self.stop.is_set():
                            break
                        try:
                            connection, peer = listener.accept()
                        except socket.timeout:
                            continue
                        phase = "handoff"
                        try:
                            threading.Thread(target=self.connection, args=(connection, peer), daemon=True).start()
                        except RuntimeError:
                            connection.close()
                            raise
                        handed_off = True
                    finally:
                        if not handed_off:
                            self.slots.release()
        except Exception as error:
            stop_reason = self.exception_reason(phase, error)
            raise
        finally:
            if self.bootstrap is not None:
                if stop_reason is None and self.stop_signal is not None:
                    stop_reason = f"signal:{self.stop_signal}"
                if stop_reason is not None:
                    self.bootstrap.report_service_shutdown(stop_reason)
                try:
                    if self.bootstrap.shutdown() is not True:
                        raise Refused("not-ready")
                except Exception as error:
                    if stop_reason is None:
                        stop_reason = self.exception_reason("shutdown", error)
                        self.bootstrap.report_service_shutdown(stop_reason)
                    raise
                finally:
                    if stop_reason is not None:
                        self.bootstrap.record_service_shutdown(stop_reason)
        if self.bootstrap is None:
            if not self.relay.shutdown():
                raise Refused("not-ready")
            self.relay.engine.release()

    @staticmethod
    def exception_reason(phase, error):
        classes = (Refused, TimeoutError, PermissionError, OSError, RuntimeError,
                   ValueError, OverflowError, MemoryError)
        name = next((kind.__name__ for kind in classes if isinstance(error, kind)), "Exception")
        return f"exception:{phase}:{name}"


def main():
    # Only the trusted per-boot initializer can admit a production listener.
    raise Refused("not-ready")


if __name__ == "__main__":
    os.umask(0o077)
    logging.basicConfig(level=logging.WARNING)
    try:
        main()
    except (OSError, ValueError, Refused):
        sys.exit("Private member relay unavailable. Retain unsettled guest custody.")
