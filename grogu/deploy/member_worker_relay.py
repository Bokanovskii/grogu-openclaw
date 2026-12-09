"""Private networkless guest service. Boot adoption remains source-pinned and disabled."""

import base64
from collections import OrderedDict
from dataclasses import dataclass
import logging
import os
from pathlib import Path
import socket
import sys
import threading
import time

if __name__ == "__main__":
    library = Path(__file__).resolve().parent
    if (os.geteuid() != 0 or library.stat().st_uid != 0 or library.stat().st_mode & 0o022):
        sys.exit("Private member relay unavailable. Source custody is not admitted.")
    sys.path.insert(0, str(library))

from member_worker_relay_engine import MAX_WORKSPACE_CUSTODY, Job, Workspace
from member_worker_relay_files import NativeJournalTransfer
from member_worker_relay_protocol import (
    BOOT_FRAME_BYTES, ERROR_CODES, FRAME_SECONDS, IDLE_SECONDS, PORT, Refused,
    handle, receive, response, send, validate_boot_request, validate_boot_response, validate_request,
)


# Legacy startup stays disabled. The trusted bootstrap adapter owns production admission.
PRODUCTION_PINS = {
    "image": "docker.io/library/grogu-runtime@sha256:8884fda9e7d483da2689fd95cf1553e43d9da2863cbb908e8b7869cc72386aba",
    "seccomp": "/var/lib/grogu-worker/seccomp.json",
    "seccompSha256": "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406",
}
LOG = logging.getLogger("member-relay")
FOREGROUND_RECLAIM_SECONDS = 0.5


@dataclass
class WarmWorkspace:
    member_key: str
    reserved_at: float
    preempted: bool = False
    opening_sdk: bool = False
    sdk_ready: bool = False
    preparing_account: bool = False
    account_prepared: bool = False


def independent_inference(request):
    return request["op"] in ("native.start", "owner.start") and not request.get("scriptTools")


def external_error(error):
    if error.code in ERROR_CODES:
        return error.code
    if error.code in ("transfer_busy", "invalid_offset"):
        return "conflict"
    if error.code in ("scratch_full",):
        return "capacity"
    return "invalid-request"


class Relay:
    def __init__(self, engine, *, copilot_proof=False, owner_turn=False, sdk_idle=None,
                 memory_admission=None):
        self.engine = engine
        self.copilot_proof = copilot_proof
        self.owner_turn = owner_turn
        self.sdk_idle = sdk_idle
        self.memory_admission = memory_admission
        self.next_memory_sample = 0
        self.memory_sample_failed = False
        self.workspaces = {}
        self.paired = {}
        self.closed = OrderedDict()
        self.opening = set()
        self.warm = {}
        self.lock = threading.RLock()
        self.capacity_changed = threading.Condition(self.lock)
        self.stopping = False
        self.maintaining_images = False

    def dispatch(self, request):
        validate_request(request)
        try:
            return response(request, **self.operation(request))
        except Refused as error:
            termination = ({"admissionTermination": error.admission_termination}
                           if error.admission_termination is not None else {})
            return response(request, error=external_error(error), **termination)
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
        if op == "owner.inference":
            return self.owner_inference(request)
        if op == "native.exchange":
            return self.native_exchange(request)
        with self.lock:
            if op in ("readiness.native", "readiness.nativeJournal", "native.start") and not self.engine.native_network:
                raise Refused("not-ready")
            orchestration = op in ("readiness.orchestration", "orchestration.start",
                                   "orchestration.exchange")
            if orchestration and not self.copilot_proof:
                raise Refused("not-ready")
            if op in ("readiness.owner", "readiness.ownerScripts", "readiness.ownerSkills",
                      "readiness.ownerScheduled", "readiness.ownerResearch", "readiness.ownerMemberContext",
                      "readiness.ownerDocuments", "readiness.ownerWeb", "readiness.ownerFetch",
                      "owner.start") and not self.owner_turn:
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
            if op in ("readiness", "readiness.networkless", "readiness.orchestration", "readiness.nativeJournal",
                      "readiness.owner", "readiness.ownerScripts", "readiness.ownerSkills",
                      "readiness.ownerScheduled", "readiness.ownerResearch", "readiness.ownerMemberContext",
                      "readiness.ownerDocuments", "readiness.ownerWeb", "readiness.ownerFetch"):
                return {
                    "ready": True,
                    **({"journalRouting": True} if request.get("journalRouting") else {}),
                    **({"accountPreparation": self.engine.account_preparation}
                       if request.get("accountPreparation") else {}),
                }
            execution = op in ("workspace.execute", "workspace.executeLocal", "orchestration.start",
                               "owner.start", "native.start")
            identity = request["workspaceId"]
            if op == "native.claim":
                return {"claimed": self.claim_native(identity, request["jobId"])}
            if identity in self.closed:
                if op == "workspace.close":
                    return {"closing": True, "settled": True}
                old_job, old_status = self.closed[identity]
                if request.get("jobId") == old_job:
                    if op == "workspace.status":
                        return old_status
                    if op == "workspace.cancel":
                        return {"cancelRequested": True, "settled": True}
                raise Refused("not-found")
            workspace = self.workspaces.get(identity)
            if workspace is None:
                raise Refused("not-found")
            warm = self.warm.get(identity)
            if warm is not None and op not in ("workspace.close", "workspace.cancel", "workspace.status"):
                starting = op == "native.start" and request.get("sdkCache") in (None, "seed")
                restoring = op in ("native.journal.bind", "native.journal.restore") and not warm.opening_sdk
                if (not (starting or restoring)
                        or time.monotonic() >= workspace.last_used + IDLE_SECONDS):
                    raise Refused("not-ready")
            parent = self.paired.get(identity)
            if parent is not None and op not in ("workspace.close", "workspace.cancel", "workspace.status"):
                if not self.live_parent(parent, workspace.member_key):
                    self.begin_close(workspace)
                    raise Refused("not-ready")
                if op not in ("workspace.write", "workspace.executeLocal", "workspace.output"):
                    raise Refused("not-ready")
            if op == "orchestration.exchange" and workspace.settled:
                raise Refused("not-found")
            if op == "workspace.close":
                self.begin_close(workspace)
                settled = workspace.settled
                return {"closing": True, "settled": settled}
            if workspace.closing and op not in ("workspace.status", "workspace.cancel"):
                raise Refused("conflict")
            job = workspace.job
            if not (op == "workspace.status" and warm is not None
                    or self.sdk_idle is not None and job is not None
                    and job.sdk_park_resident and job.sdk_parked):
                workspace.last_used = time.monotonic()
            if "jobId" in request and not execution:
                if job is None or job.identity != request["jobId"]:
                    raise Refused("not-found")
                if op == "native.journal.bind":
                    with job.lock:
                        job._require_current(workspace, request["jobId"])
                        if warm is None or not warm.account_prepared or job.journal is None:
                            raise Refused("not-ready")
                        job.journal.bind(request["leaseId"], request["sessionId"], request["restore"])
                        return {"bound": True}
                if op in ("native.journal.restore", "native.journal.read", "native.journal.manifest"):
                    with job.lock:
                        if job.journal is None or job.cancel.is_set():
                            raise Refused("not-ready")
                        if op != "native.journal.restore":
                            if job.first_journal_message is None:
                                if not job.settled or job.state != "exited" or job.exit_code != 0:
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
            single_use = ("orchestration.start", "owner.start", "native.start")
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
                if warm is None and self.job_conflicts(workspace, request, parent):
                    raise Refused("capacity")
                sdk_state = None
                sdk_cache = request.get("sdkCache")
                if sdk_cache is not None and self.sdk_idle is None:
                    raise Refused("not-ready")
                job = Job(self.engine, workspace, request, networkless=op != "workspace.execute")
                if "journal" in request:
                    if ("sessionId" not in request["journal"]
                            and (warm is None or not self.engine.account_preparation)):
                        raise Refused("not-ready")
                    job.journal = NativeJournalTransfer(workspace.mount / "stage" / "sdk", request["journal"])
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

    def job_conflicts(self, workspace, request, parent=None):
        op = request["op"]
        for other in self.workspaces.values():
            job = other.job
            if (other is not workspace and other.member_key == workspace.member_key
                    and job is not None and not job.status()["settled"]
                    and other.identity not in self.warm
                    and not (self.sdk_idle is not None and job.native_session
                             and job.sdk_park_resident and job.sdk_parked)
                    and not ((independent_inference(request) or op == "workspace.execute")
                             and independent_inference(job.request))
                    and not (op == "workspace.executeLocal" and other.identity == parent)):
                return True
        return False

    def claim_native(self, identity, job_id):
        workspace = self.workspaces.get(identity)
        job = workspace.job if workspace is not None else None
        warm = self.warm.get(identity)
        if job is None or not job.native_session:
            return False
        with job.lock:
            now = time.monotonic()
            resident = job.sdk_park_resident and job.sdk_parked
            if (now >= workspace.last_used + IDLE_SECONDS
                    or not (resident or (warm is not None and warm.sdk_ready))):
                return False
            try:
                job._require_current(workspace, job_id)
            except Refused:
                return False
            if job.native_channel is None or not job.native_channel.admitted:
                return False
            # A spare cannot send before claim, so apply the active job rules here.
            if self.job_conflicts(workspace, job.request):
                return False
            if resident:
                job.sdk_park_turn = None
                job.sdk_park_resident = False
                job.sdk_parked = False
            else:
                del self.warm[identity]
            workspace.last_used = now
            return True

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
                preparing_account = outbound is not None and outbound["type"] == "prepareAccount"
                unbound_journal = job.journal is not None and "sessionId" not in job.request["journal"]
                if preparing_account and (warm is None or not unbound_journal or warm.preparing_account
                                          or job.journal.phase != "unbound"):
                    raise Refused("not-ready")
                if warm is not None:
                    if time.monotonic() >= workspace.last_used + IDLE_SECONDS:
                        raise Refused("not-ready")
                    if outbound is not None and not preparing_account and (
                            outbound["type"] != "open" or outbound.get("prepareSdk") is not True
                            or warm.opening_sdk):
                        raise Refused("not-ready")
                if (job.journal is None and outbound is not None and
                        (outbound["type"] in ("historyImport", "historyImportChunk",
                                              "historyCompact", "historyTruncate", "historyFork",
                                              "firstMessageCommitted")
                         or "historyOnly" in outbound or "clientTurnId" in outbound)):
                    raise Refused("not-ready")
                if job.journal is not None and outbound is not None:
                    kind = outbound["type"]
                    if kind == "open":
                        if unbound_journal:
                            if (warm is None or not warm.account_prepared or not job.journal.ready()
                                    or outbound.get("journalRestore") is not (job.journal.phase == "restore")):
                                raise Refused("not-ready")
                        elif "journalRestore" in outbound:
                            raise Refused("not-ready")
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
                    if kind == "open" and unbound_journal:
                        job.journal.begin()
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
                    if preparing_account:
                        warm.preparing_account = True
                    else:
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
                if warm.preparing_account and not warm.account_prepared and not warm.opening_sdk:
                    if frame == {"type": "accountPrepared"}:
                        warm.account_prepared = True
                        workspace.last_used = received_at
                    elif frame != {"type": "prepareFailed", "phase": "model-catalog"}:
                        raise Refused("invalid-request")
                elif not warm.opening_sdk or warm.sdk_ready:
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

    def owner_inference(self, request):
        with self.lock:
            workspace = self.workspaces.get(request["workspaceId"])
            if not self.owner_turn or self.stopping or workspace is None or workspace.closing:
                raise Refused("not-ready")
            job = workspace.job
            if job is None or job.identity != request["jobId"]:
                raise Refused("not-found")
            with job.lock:
                job._require_current(workspace, job.identity)
                inference = job.inference
                if not job.owner_turn:
                    raise Refused("not-ready")
                if inference is None:
                    if request["action"]["phase"] == "poll":
                        return {"pending": True}
                    raise Refused("not-ready")
        result = inference.exchange(request["action"])
        with self.lock, job.lock:
            if (request["action"]["phase"] != "finish"
                    or not job.settled or job.cancel.is_set()
                    or workspace.job is not job or workspace.closing):
                job._require_current(workspace, job.identity)
        return result

    def network_exchange(self, request):
        with self.lock:
            workspace = self.workspaces.get(request["workspaceId"])
            if workspace is None or workspace.closing or self.stopping or workspace.identity in self.paired:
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

    def live_parent(self, identity, member_key):
        parent = self.workspaces.get(identity)
        return (self.owner_turn and parent is not None and not parent.closing
                and parent.member_key == member_key and parent.job is not None
                and parent.job.owner_turn and "scriptTools" in parent.job.request
                and not parent.job.cancel.is_set()
                and not parent.job.status()["settled"])

    def open_workspace(self, request):
        identity = request["workspaceId"]
        parent = request.get("parentWorkspaceId")
        warm = request.get("priority") == "warm"
        opened_at = time.monotonic()
        reclaim_deadline = opened_at + FOREGROUND_RECLAIM_SECONDS
        with self.capacity_changed:
            while True:
                try:
                    self._reserve_workspace(request, identity, parent, warm)
                    break
                except Refused as error:
                    remaining = reclaim_deadline - time.monotonic()
                    if (error.code != "capacity" or warm or parent is not None
                            or self.memory_admission is None or remaining <= 0
                            or not (any(item.preempted for item in self.warm.values())
                                    or any(item.closing for item in self.workspaces.values()))):
                        raise
                    # Recheck the real admission budget after cleanup; never spend capacity
                    # based on an eviction request or make the host poll for completion.
                    if not self.capacity_changed.wait(remaining):
                        raise
        try:
            try:
                workspace = Workspace(identity, request["memberKey"])
            except (OSError, ValueError, Refused):
                self.engine.available = False
                raise Refused("not-ready") from None
            with self.lock:
                self.workspaces[identity] = workspace
                if warm and self.warm[identity].preempted:
                    self.begin_close(workspace)
                    raise Refused("not-ready")
                if parent is not None:
                    self.paired[identity] = parent
                if self.stopping or (parent is not None and not self.live_parent(parent, workspace.member_key)):
                    self.begin_close(workspace)
                    raise Refused("not-ready")
            return {"opened": True}
        finally:
            with self.capacity_changed:
                self.opening.remove(identity)
                if warm and identity not in self.workspaces:
                    self.warm.pop(identity, None)
                self.capacity_changed.notify_all()

    def _reserve_workspace(self, request, identity, parent, warm):
        if self.stopping or not self.engine.available:
            raise Refused("not-ready")
        if self.maintaining_images:
            raise Refused("capacity")
        if identity in self.workspaces or identity in self.closed or identity in self.opening:
            raise Refused("conflict")
        if warm:
            if self.memory_admission is None or not self.engine.native_network:
                raise Refused("not-ready")
            if any(item.member_key == request["memberKey"] for item in self.warm.values()):
                raise Refused("capacity")
        held = self.workspaces.keys() | self.opening
        custody = MAX_WORKSPACE_CUSTODY if self.memory_admission is not None else 2
        if len(held) + int(warm) >= custody:
            if not warm and self.memory_admission is not None:
                self.reclaim_idle()
            raise Refused("capacity")
        if parent is not None and (parent in self.paired.values()
                                   or not self.live_parent(parent, request["memberKey"])):
            raise Refused("not-ready")
        if self.memory_admission is not None:
            try:
                admitted = self.memory_admission.admit(self.workspaces.values(), self.opening,
                                                        reserve_foreground_disk=warm)
            except (OSError, ValueError):
                LOG.warning("Workspace admission refused: guest memory measurements unavailable")
                raise Refused("not-ready") from None
            if not admitted:
                if not warm:
                    self.reclaim_idle()
                raise Refused("capacity")
        if warm:
            self.warm[identity] = WarmWorkspace(request["memberKey"], time.monotonic())
        self.opening.add(identity)

    def preempt_warm(self, identity, warm):
        warm.preempted = True
        workspace = self.workspaces.get(identity)
        if workspace is not None:
            self.begin_close(workspace)

    def reclaim_idle(self):
        residents = [
            workspace for workspace in self.workspaces.values()
            if self.sdk_idle is not None and workspace.job is not None
            and workspace.job.sdk_park_resident and workspace.job.sdk_parked
        ]
        if any(workspace.closing for workspace in residents):
            return
        if self.warm:
            evicting = any(
                item.preempted or (identity in self.workspaces and self.workspaces[identity].closing)
                for identity, item in self.warm.items()
            )
            if not evicting:
                identity, warm = min(self.warm.items(), key=lambda entry: entry[1].reserved_at)
                self.preempt_warm(identity, warm)
            return
        oldest = min((workspace for workspace in residents if not workspace.file_busy),
                     key=lambda workspace: workspace.last_used, default=None)
        if oldest is not None:
            self.begin_close(oldest)

    def begin_close(self, workspace):
        if not workspace.closing:
            workspace.closing = True
            if workspace.job is not None:
                workspace.job.request_cancel()
            for child, parent in self.paired.items():
                if parent == workspace.identity:
                    self.begin_close(self.workspaces[child])
            threading.Thread(target=self.close_workspace, args=(workspace,), daemon=True).start()

    def close_workspace(self, workspace):
        try:
            if workspace.job is not None and not workspace.job.wait_for_settlement():
                raise Refused("not-ready")
            workspace.close()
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
                self.paired.pop(workspace.identity, None)
                self.capacity_changed.notify_all()
        except (OSError, ValueError, Refused):
            LOG.error("Workspace cleanup did not settle")
            with self.capacity_changed:
                self.engine.available = False
                self.capacity_changed.notify_all()

    def prepare_memory_budget(self, budget, total):
        with self.lock:
            if self.stopping or not self.engine.available or self.memory_admission is None:
                return False
            return self.memory_admission.prepare_budget(
                budget, total, idle=not self.workspaces and not self.opening,
            )

    def expire(self, now):
        if self.sdk_idle is not None:
            self.sdk_idle.schedule_expiry(now)
        with self.lock:
            if (self.memory_admission is not None and self.engine.available
                    and not self.stopping and now >= self.next_memory_sample):
                self.next_memory_sample = now + 1
                try:
                    self.memory_admission.refresh_high(now, self.workspaces.values())
                except (OSError, ValueError, RuntimeError):
                    if not self.memory_sample_failed:
                        LOG.warning("Guest soft memory limit could not be refreshed")
                    self.memory_sample_failed = True
                else:
                    self.memory_sample_failed = False
                    if self.memory_admission.reclaiming:
                        self.reclaim_idle()
            for identity, workspace in list(self.workspaces.items()):
                parent = self.paired.get(identity)
                if parent is not None and not self.live_parent(parent, workspace.member_key):
                    self.begin_close(workspace)
                elif (not workspace.closing and workspace.job is not None
                        and workspace.job.cancel.is_set()):
                    self.begin_close(workspace)
                elif (not workspace.closing and now - workspace.last_used >= IDLE_SECONDS
                      and (identity in self.warm or workspace.job is None
                           or workspace.job.status()["settled"]
                           or workspace.job.sdk_park_resident and workspace.job.sdk_parked)):
                    self.begin_close(workspace)

    def prune_idle_images(self, prune):
        with self.lock:
            if self.stopping or self.maintaining_images or self.workspaces or self.opening:
                return False
            self.maintaining_images = True
        try:
            return prune()
        finally:
            with self.lock:
                self.maintaining_images = False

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
            self.close_workspace(workspace)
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

    def connection(self, connection, peer):
        try:
            with connection:
                if peer[0] != socket.VMADDR_CID_HOST:
                    self.report_close("invalid-peer")
                    return
                if self.bootstrap is None:
                    send(connection, self.relay.dispatch(receive(connection)))
                else:
                    self.bootstrap_connection(connection)
        except Refused as error:
            self.report_close({
                "truncated_frame": "eof",
                "transport_timeout": "timeout",
                "invalid_frame": "bad-framing",
                "invalid_json": "bad-json",
                "not-ready": "not-ready",
            }.get(error.code, "refused"))
        except TimeoutError:
            self.report_close("timeout")
        except OSError:
            self.report_close("io")
        except ValueError:
            self.report_close("value-error")
        finally:
            self.slots.release()

    @staticmethod
    def report_close(reason):
        LOG.warning("Private control connection closed: %s", reason)
        try:
            with open("/dev/console", "w", encoding="ascii") as console:
                print(f"GROGU_WORKER_CLOSE:{reason}", file=console)
        except OSError:
            LOG.warning("Private control close report did not reach the host console")

    def bootstrap_connection(self, connection):
        deadline = time.monotonic() + FRAME_SECONDS
        request = receive(connection, deadline=deadline, limit=BOOT_FRAME_BYTES,
                          validator=validate_boot_request)
        if time.monotonic() >= deadline:
            raise Refused("transport_timeout")
        result = validate_boot_response(request, self.bootstrap.reply(request))
        relay = None
        if request["op"] == "ready" and result["ready"]:
            relay = self.bootstrap.relay
            if (relay is None
                    or self.bootstrap.live(request["bootId"], request["guestBootId"]) is not True):
                raise Refused("not-ready")
        send(connection, result, deadline=deadline, limit=BOOT_FRAME_BYTES)
        if time.monotonic() >= deadline:
            raise Refused("transport_timeout")
        self.bootstrap.reply_sent(request)
        if request["op"] != "ready" or not request["control"] or not result["ready"]:
            return
        member_request = receive(connection, deadline=deadline)
        if (time.monotonic() >= deadline or self.bootstrap.relay is not relay
                or self.bootstrap.live(request["bootId"], request["guestBootId"]) is not True):
            raise Refused("not-ready")
        member_result = relay.dispatch(member_request)
        if (self.bootstrap.relay is not relay
                or self.bootstrap.live(request["bootId"], request["guestBootId"]) is not True):
            raise Refused("not-ready")
        send(connection, member_result, deadline=deadline)

    def run(self):
        try:
            with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
                listener.bind((socket.VMADDR_CID_ANY, PORT))
                listener.listen(self.connection_limit)
                listener.settimeout(1)
                while not self.stop.is_set():
                    relay = self.relay if self.bootstrap is None else self.bootstrap.relay
                    if relay is not None:
                        relay.expire(time.monotonic())
                    if self.bootstrap is not None:
                        self.bootstrap.maintenance_tick()
                    # A host can open its next request before the previous guest handler returns its slot.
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
                        try:
                            threading.Thread(target=self.connection, args=(connection, peer), daemon=True).start()
                        except RuntimeError:
                            connection.close()
                            raise
                        handed_off = True
                    finally:
                        if not handed_off:
                            self.slots.release()
        finally:
            if self.bootstrap is not None and self.bootstrap.shutdown() is not True:
                raise Refused("not-ready")
        if self.bootstrap is None:
            if not self.relay.shutdown():
                raise Refused("not-ready")
            self.relay.engine.release()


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
