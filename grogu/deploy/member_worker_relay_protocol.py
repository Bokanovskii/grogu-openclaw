"""Private host-to-guest framing and validation. No member-facing transport."""

import base64
import binascii
import json
import re
import struct
import time
import uuid
from member_worker_resources import MAX_NATIVE_JOURNAL_BYTES, SCRATCH_BYTES, TEXT_BYTES
from member_worker_relay_network import VERSION as NETWORK_VERSION, validate_host_packets


VERSION = "member-worker-private-v1"
BOOT_VERSION = "member-worker-boot-v1"
BOOT_FRAME_BYTES = 1024
BOOT_FIELDS = {
    "hello": set(),
    "clock": {"guestBootId", "sampledUnixTimeNs"},
    "ready": {"guestBootId", "control"},
}
BOOT_RESPONSE_FIELDS = {
    "hello": {"guestBootId"},
    "clock": {"readbackUnixTimeNs"},
    "ready": {"ready", "sampledUnixTimeNs", "readbackUnixTimeNs"},
}
PORT = 4051
FRAME_BYTES = 96 * 1024
NATIVE_TURN_FRAME_BYTES = 512 * 1024
CHUNK_BYTES = 48 * 1024
JOURNAL_RESTORE_CHUNK_BYTES = CHUNK_BYTES * 170
JOURNAL_RESTORE_FRAME_BYTES = JOURNAL_RESTORE_CHUNK_BYTES + FRAME_BYTES + 2
FRAME_SECONDS = 5
COPILOT_EVENT_LIMIT = 32
COPILOT_TEXT_BYTES = 512
IDLE_SECONDS = 600
HANDLE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SHA256 = re.compile(r"[0-9a-f]{64}")
COMPONENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
FIELDS = {
    "readiness": set(),
    "readiness.networkless": set(),
    "readiness.orchestration": set(),
    "readiness.native": set(),
    "readiness.nativeJournal": set(),
    "workspace.open": {"workspaceId", "memberKey"},
    "workspace.keepalive": {"workspaceId"},
    "workspace.write": {
        "workspaceId", "path", "transferId", "offset", "totalBytes", "sha256", "data",
    },
    "workspace.read": {"workspaceId", "path", "offset", "limit"},
    "workspace.edit": {"workspaceId", "path", "start", "end", "data"},
    "workspace.execute": {"workspaceId", "jobId", "language", "path"},
    "workspace.executeLocal": {"workspaceId", "jobId", "language", "path"},
    "orchestration.start": {"workspaceId", "jobId"},
    "orchestration.exchange": {"workspaceId", "jobId", "afterSequence"},
    "native.start": {"workspaceId", "jobId"},
    "native.claim": {"workspaceId", "jobId"},
    "native.exchange": {"workspaceId", "jobId", "frame"},
    "native.journal.restore": {"workspaceId", "jobId", "leaseId", "name", "offset", "chunk"},
    "native.journal.read": {"workspaceId", "jobId", "leaseId", "name", "offset", "limit"},
    "native.journal.manifest": {"workspaceId", "jobId", "leaseId"},
    "workspace.status": {"workspaceId", "jobId"},
    "workspace.cancel": {"workspaceId", "jobId"},
    "workspace.output": {"workspaceId", "jobId", "offset", "limit"},
    "workspace.close": {"workspaceId"},
    "network.exchange": {"workspaceId", "jobId", "channelId", "networkVersion", "messages", "maxMessages"},
}
ERROR_CODES = {
    "invalid-request", "capacity", "not-found", "conflict", "not-ready",
    "execution-failed", "internal-error", "workspace-missing", "workspace-open-failed",
    "workspace-scratch-retained", "storage-full",
}


class Refused(Exception):
    """A fixed, bounded error code safe to return across the private channel."""

    def __init__(self, code, *, admission_termination=None):
        self.code = code
        self.admission_termination = admission_termination
        super().__init__(code)


def relative_path(value):
    if not isinstance(value, str) or len(value) > 1024:
        raise Refused("invalid_path")
    parts = value.split("/")
    if not 1 <= len(parts) <= 16 or any(not COMPONENT.fullmatch(p) for p in parts):
        raise Refused("invalid_path")
    return parts


def handle(value):
    if not isinstance(value, str) or not HANDLE.fullmatch(value):
        raise Refused("invalid_handle")
    if str(uuid.UUID(value)) != value or uuid.UUID(value).int == 0:
        raise Refused("invalid_handle")
    return value


def integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise Refused("invalid_range")
    return value


def decode_chunk(value):
    if not isinstance(value, str) or len(value) > 4 * ((CHUNK_BYTES + 2) // 3):
        raise Refused("invalid_bytes")
    try:
        decoded = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        raise Refused("invalid_bytes") from None
    if len(decoded) > CHUNK_BYTES or base64.b64encode(decoded).decode("ascii") != value:
        raise Refused("invalid_bytes")
    return decoded


def journal_offset(value, chunk_bytes=CHUNK_BYTES):
    if integer(value, 0, MAX_NATIVE_JOURNAL_BYTES - 1) % chunk_bytes:
        raise Refused("invalid_range")
    return value


def validate_journal_chunk(value, offset):
    journal_offset(offset, JOURNAL_RESTORE_CHUNK_BYTES)
    if (not isinstance(value, dict) or set(value) != {"data", "totalBytes", "eof"}
            or type(value["eof"]) is not bool):
        raise Refused("invalid_fields")
    total = integer(value["totalBytes"], offset + 1, MAX_NATIVE_JOURNAL_BYTES)
    expected = min(JOURNAL_RESTORE_CHUNK_BYTES, total - offset)
    if value["eof"] != (offset + expected == total):
        raise Refused("invalid_range")
    data = value["data"]
    if not isinstance(data, (bytes, memoryview)) or len(data) != expected:
        raise Refused("invalid_bytes")
    return data


def validate_request(value):
    if not isinstance(value, dict):
        raise Refused("invalid_request")
    op = value.get("op")
    if not isinstance(op, str) or op not in FIELDS:
        raise Refused("unknown_operation")
    optional = set()
    if op == "readiness.nativeJournal" and value.get("journalRouting") is True:
        optional.add("journalRouting")
    if op == "native.start" and value.get("traceSdk") is True:
        optional.add("traceSdk")
    if op == "native.start" and "chatWorkspace" in value:
        workspace = value["chatWorkspace"]
        if (not isinstance(workspace, dict) or set(workspace) != {"profileDirectory", "chatId"}
                or not isinstance(workspace["profileDirectory"], str)
                or not SHA256.fullmatch(workspace["profileDirectory"])):
            raise Refused("invalid-request")
        handle(workspace["chatId"])
        optional.add("chatWorkspace")
    if op == "native.start" and "sdkCache" in value:
        if value.get("traceSdk"):
            raise Refused("invalid-request")
        if value["sdkCache"] != "seed":
            handle(value["sdkCache"])
        optional.add("sdkCache")
    if op == "native.start" and "journal" in value:
        journal = value["journal"]
        if ("sdkCache" in value or "traceSdk" in value or not isinstance(journal, dict)
                or set(journal) != {"sessionId", "leaseId", "restore"}):
            raise Refused("invalid-request")
        handle(journal["sessionId"])
        if type(journal["restore"]) is not bool:
            raise Refused("invalid-request")
        handle(journal["leaseId"])
        optional.add("journal")
    if op == "workspace.open" and "priority" in value:
        if value["priority"] not in ("warm", "chat-warm"):
            raise Refused("invalid-request")
        optional.add("priority")
    if op == "workspace.open" and "journalBytes" in value:
        integer(value["journalBytes"], 0, MAX_NATIVE_JOURNAL_BYTES)
        optional.add("journalBytes")
        if "journalFork" in value:
            if value["journalFork"] is not True or not value["journalBytes"]:
                raise Refused("invalid-request")
            optional.add("journalFork")
    if op == "native.journal.restore" and "expectedBootGeneration" in value:
        handle(value["expectedBootGeneration"])
        optional.add("expectedBootGeneration")
    if set(value) != {"version", "requestId", "op"} | FIELDS[op] | optional:
        raise Refused("invalid_fields")
    if value["version"] != VERSION:
        raise Refused("invalid_version")
    for name in ("requestId", "workspaceId", "memberKey", "jobId", "transferId", "channelId", "leaseId"):
        if name in value:
            handle(value[name])
    if "path" in value:
        relative_path(value["path"])
    for name in ("offset", "totalBytes", "start", "end"):
        if name in value:
            limit = MAX_NATIVE_JOURNAL_BYTES if op.startswith("native.journal.") else SCRATCH_BYTES
            integer(value[name], 0, limit)
    if "limit" in value:
        integer(value["limit"], 1, CHUNK_BYTES)
    if "data" in value:
        decode_chunk(value["data"])
    if op in ("native.journal.restore", "native.journal.read"):
        if value["name"] not in ("events.jsonl", "workspace.yaml"):
            raise Refused("invalid_path")
        if op == "native.journal.restore":
            validate_journal_chunk(value["chunk"], value["offset"])
        else:
            journal_offset(value["offset"])
    if op == "workspace.write":
        if not isinstance(value["sha256"], str) or not SHA256.fullmatch(value["sha256"]):
            raise Refused("invalid_digest")
        if value["offset"] + len(decode_chunk(value["data"])) > value["totalBytes"]:
            raise Refused("invalid_range")
    if op == "workspace.edit" and value["end"] < value["start"]:
        raise Refused("invalid_range")
    if op == "workspace.execute" and value["language"] not in ("bash", "python", "node", "browser"):
        raise Refused("invalid_language")
    if op == "workspace.executeLocal" and value["language"] not in ("bash", "python", "node"):
        raise Refused("invalid_language")
    if op == "orchestration.exchange":
        integer(value["afterSequence"], 0, COPILOT_EVENT_LIMIT)
    if op == "native.exchange":
        frame = value["frame"]
        if frame is not None:
            if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
                raise Refused("invalid-request")
            fields = {
                "open": {"sessionId", "model", "github", "sparky"},
                "turn": {"turnId", "model", "prompt", "tools"},
                "imageChunk": {"turnId", "mimeType", "data", "last"},
                "sparkyResponse": {"turnId", "requestId", "phase"},
                "seatsResponse": {"turnId", "requestId"},
                "toolResult": {"turnId", "callId", "text"},
                "steer": {"turnId", "steeringId", "prompt"},
                "withdrawSteer": {"turnId", "steeringId"},
                "stopSteeringTurn": {"turnId"},
                "workspaceFileRead": {"turnId", "callId", "offset"},
                "workspaceFileWrite": {"turnId", "callId", "path", "offset", "totalBytes", "data"},
                "historyImport": {"turnId", "text", "message"},
                "historyImportChunk": {"turnId", "data", "last"},
                "historyCompact": {"turnId"},
                "historyFork": {"turnId"},
                "historyTruncate": {"turnId", "eventId"},
                "firstMessageCommitted": {"turnId", "messageId"},
                "continueSettledTurn": {"turnId", "selection"},
                "park": {"turnId"},
                "close": set(),
            }.get(frame["type"])
            optional = ({"reasoningEffort", "reasoningSummary", "streamReasoning", "contextSize", "contextTier",
                         "imageCount", "traceWarmSdk", "recordModelCalls", "compactAutomation",
                         "finalAnswerOnly", "clientTurnId",
                         "promptContext", "preloadSkill",
                         "seatsAero", "loadedPlugins", "commitFirstMessage",
                         "resumeFirstMessage", "displayPrompt", "github"}
                        if frame["type"] == "turn" else set())
            if frame["type"] == "historyFork":
                optional.add("eventId")
            if frame["type"] == "steer":
                optional.add("displayPrompt")
            github = None
            if frame["type"] == "continueSettledTurn":
                selection = frame.get("selection")
                if selection is not None:
                    if (not isinstance(selection, dict) or not {"model", "github"} <= set(selection)
                            or not set(selection) <= {"model", "github", "reasoningEffort", "automationReply",
                                                      "resumeAutomation"}
                            or not isinstance(selection["model"], str)
                            or not re.fullmatch(r"[A-Za-z0-9_./-]{1,128}", selection["model"])):
                        raise Refused("invalid-request")
                    if "reasoningEffort" in selection and (
                            not isinstance(selection["reasoningEffort"], str)
                            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", selection["reasoningEffort"])):
                        raise Refused("invalid-request")
                    if "automationReply" in selection and selection["automationReply"] not in ("decide", "post"):
                        raise Refused("invalid-request")
                    if "resumeAutomation" in selection and (
                            selection["resumeAutomation"] is not True):
                        raise Refused("invalid-request")
                    github = selection["github"]
            if frame["type"] == "turn" and "github" in frame:
                github = frame["github"]
            if frame["type"] == "open" and "alternateGithub" in frame:
                github = frame["alternateGithub"]
                if frame.get("prepareSdk") is not True or frame.get("github") is None:
                    raise Refused("invalid-request")
            if ((frame["type"] == "open" and "alternateGithub" in frame)
                    or (frame["type"] == "continueSettledTurn" and frame.get("selection") is not None)
                    or (frame["type"] == "turn" and "github" in frame)):
                if not isinstance(github, dict) or set(github) != {"kind", "token"}:
                    raise Refused("invalid-request")
                kind, token = github["kind"], github["token"]
                if not isinstance(kind, str) or not isinstance(token, str) or len(token) > 512:
                    raise Refused("invalid-request")
                pattern = {"member-oauth": r"gh[ou]_[A-Za-z0-9]+",
                           "delegated-copilot": r"github_pat_[A-Za-z0-9_]+"}.get(kind)
                if not pattern or not re.fullmatch(pattern, token):
                    raise Refused("invalid-request")
            if frame["type"] == "open":
                optional = {"prepareSdk", "historyOnly", "historyCompaction", "githubSearchStartup",
                            "alternateGithub"}
                if "prepareSdk" in frame and frame["prepareSdk"] is not True:
                    raise Refused("invalid-request")
                if "githubSearchStartup" in frame and (
                        frame["githubSearchStartup"] not in ("bounded", "disabled")
                        or frame.get("github") is None
                        or "prepareSdk" in frame or "historyOnly" in frame):
                    raise Refused("invalid-request")
                compaction = "historyCompaction" in frame
                if compaction and (frame["historyCompaction"] is not True
                        or frame.get("historyOnly") is not True):
                    raise Refused("invalid-request")
                provider_count = sum(frame.get(name) is not None for name in ("github", "sparky"))
                if "historyOnly" in frame and (frame["historyOnly"] is not True or "prepareSdk" in frame
                        or provider_count != int(compaction)):
                    raise Refused("invalid-request")
            if frame["type"] == "park" and frame.get("resident") is True:
                optional.add("resident")
            if frame["type"] == "sparkyResponse":
                phase = frame.get("phase")
                if phase == "status":
                    fields |= {"status", "contentType"}
                    optional = {"retryAfter"}
                    integer(frame.get("status"), 200, 599)
                    if (frame.get("contentType") not in ("text/event-stream", "application/json")
                            or ("retryAfter" in frame and (not isinstance(frame["retryAfter"], str)
                                or len(frame["retryAfter"]) > 128))):
                        raise Refused("invalid-request")
                elif phase == "data":
                    fields |= {"data"}
                    if not decode_chunk(frame.get("data")):
                        raise Refused("invalid-request")
                elif phase not in ("end", "idle", "disconnect"):
                    raise Refused("invalid-request")
                handle(frame.get("requestId"))
            if frame["type"] == "seatsResponse":
                handle(frame.get("requestId"))
                legacy = "phase" not in frame
                phase = frame.get("phase")
                if not legacy:
                    fields.add("phase")
                if legacy or phase == "status":
                    fields.add("status")
                    optional = {"contentType", "sessionId", "protocolVersion"}
                    integer(frame.get("status"), 200, 599)
                    for key in optional:
                        if key in frame:
                            try:
                                if not isinstance(frame[key], str) or len(frame[key].encode()) > 256:
                                    raise Refused("invalid-request")
                            except UnicodeEncodeError:
                                raise Refused("invalid-request") from None
                    if legacy and "data" in frame:
                        optional.add("data")
                        if not decode_chunk(frame["data"]):
                            raise Refused("invalid-request")
                elif phase == "data":
                    fields.add("data")
                    if not decode_chunk(frame.get("data")):
                        raise Refused("invalid-request")
                elif phase not in ("end", "error"):
                    raise Refused("invalid-request")
            required = {"type"} | (fields or set())
            if fields is None or not required <= set(frame) <= required | optional:
                raise Refused("invalid-request")
            if frame["type"] in ("turn", "toolResult", "imageChunk", "sparkyResponse", "seatsResponse", "park",
                                 "historyImport", "historyImportChunk", "historyCompact",
                                 "historyTruncate", "historyFork", "workspaceFileRead", "workspaceFileWrite",
                                 "firstMessageCommitted", "continueSettledTurn"):
                handle(frame["turnId"])
            if frame["type"] == "firstMessageCommitted":
                handle(frame["messageId"])
            if frame["type"] in ("steer", "withdrawSteer"):
                handle(frame["turnId"])
                handle(frame["steeringId"])
            if frame["type"] == "stopSteeringTurn":
                handle(frame["turnId"])
            if frame["type"] == "steer":
                for key in ("prompt", "displayPrompt"):
                    if key in frame and (not isinstance(frame[key], str) or not frame[key]
                                         or len(frame[key]) > 32768):
                        raise Refused("invalid-request")
            if frame["type"] == "workspaceFileRead":
                if not isinstance(frame["callId"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", frame["callId"]):
                    raise Refused("invalid-request")
                integer(frame["offset"], 0, 8 * 1024 * 1024 - 1)
            if frame["type"] == "workspaceFileWrite":
                total = integer(frame["totalBytes"], 0, 8 * 1024 * 1024)
                offset = integer(frame["offset"], 0, total)
                if (not isinstance(frame["callId"], str)
                        or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", frame["callId"])
                        or not isinstance(frame["path"], str)
                        or not re.fullmatch(r"saved-[a-f0-9-]{36}-[A-Za-z0-9][A-Za-z0-9._-]{0,127}", frame["path"])
                        or len(decode_chunk(frame["data"])) != min(CHUNK_BYTES, total - offset)
                        or (offset == total and total != 0)):
                    raise Refused("invalid-request")
            if frame["type"] == "historyTruncate" or (frame["type"] == "historyFork" and "eventId" in frame):
                handle(frame["eventId"])
            if frame["type"] == "historyImportChunk" and (
                    type(frame["last"]) is not bool or not decode_chunk(frame["data"])):
                raise Refused("invalid-request")
            if frame["type"] == "historyImport":
                message = frame["message"]
                if not isinstance(frame["text"], str) or not isinstance(message, dict):
                    raise Refused("invalid-request")
                if message.get("role") == "user" and set(message) <= {"role", "imageCount"}:
                    if "imageCount" in message:
                        integer(message["imageCount"], 1, 10)
                elif (message.get("role") == "assistant"
                      and set(message) <= {"role", "messageId", "sourceTurnId", "toolRequests"}):
                    handle(message.get("messageId"))
                    if "sourceTurnId" in message:
                        handle(message["sourceTurnId"])
                    if "toolRequests" in message and (
                        "sourceTurnId" not in message or not isinstance(message["toolRequests"], list)
                    ):
                        raise Refused("invalid-request")
                elif message.get("role") == "tool":
                    handle(message.get("sourceTurnId"))
                    if (message.get("phase") == "start" and
                            set(message) == {"role", "phase", "sourceTurnId", "request"} and
                            isinstance(message["request"], dict) and not frame["text"]):
                        pass
                    elif (message.get("phase") == "complete" and set(message) ==
                            {"role", "phase", "sourceTurnId", "toolCallId", "success"} and
                            type(message["success"]) is bool):
                        if not isinstance(message["toolCallId"], str) or not re.fullmatch(
                                r"[A-Za-z0-9_-]{1,128}", message["toolCallId"]):
                            raise Refused("invalid-request")
                    else:
                        raise Refused("invalid-request")
                else:
                    raise Refused("invalid-request")
            if "clientTurnId" in frame:
                handle(frame["clientTurnId"])
            if "commitFirstMessage" in frame and (
                frame["commitFirstMessage"] is not True or "clientTurnId" not in frame
            ):
                raise Refused("invalid-request")
            if "resumeFirstMessage" in frame and (
                frame["resumeFirstMessage"] is not True or "clientTurnId" not in frame
                or "commitFirstMessage" in frame or "imageCount" in frame
            ):
                raise Refused("invalid-request")
            if "promptContext" in frame and (
                "clientTurnId" not in frame or not isinstance(frame["promptContext"], str)
                or not 0 < len(frame["promptContext"].encode()) <= 64 * 1024
            ):
                raise Refused("invalid-request")
            if "displayPrompt" in frame and (
                "clientTurnId" not in frame or not isinstance(frame["displayPrompt"], str)
                or len(frame["displayPrompt"].encode()) > 64 * 1024
            ):
                raise Refused("invalid-request")
            if "preloadSkill" in frame and frame["preloadSkill"] != "automations":
                raise Refused("invalid-request")
            if "contextTier" in frame and (
                frame["contextTier"] not in ("default", "long_context") or "contextSize" in frame
            ):
                raise Refused("invalid-request")
            if "imageCount" in frame:
                integer(frame["imageCount"], 1, 10)
            if "reasoningSummary" in frame and frame["reasoningSummary"] != "concise":
                raise Refused("invalid-request")
            if "streamReasoning" in frame and frame["streamReasoning"] is not True:
                raise Refused("invalid-request")
            if "traceWarmSdk" in frame and frame["traceWarmSdk"] is not True:
                raise Refused("invalid-request")
            if "recordModelCalls" in frame and frame["recordModelCalls"] is not True:
                raise Refused("invalid-request")
            if "finalAnswerOnly" in frame and frame["finalAnswerOnly"] is not True:
                raise Refused("invalid-request")
            if "compactAutomation" in frame and (
                frame["compactAutomation"] is not True or not isinstance(frame["model"], str)
                or not frame["model"].startswith("sparky/")
            ):
                raise Refused("invalid-request")
            if "seatsAero" in frame and frame["seatsAero"] is not True:
                raise Refused("invalid-request")
            if "loadedPlugins" in frame:
                entries = frame["loadedPlugins"]
                if not isinstance(entries, list) or len(entries) > 16 or any(
                        not isinstance(entry, dict) or set(entry) != {"plugin", "skill"} or
                        any(not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", value)
                            for value in entry.values()) for entry in entries):
                    raise Refused("invalid-request")
            if frame["type"] == "imageChunk" and (
                    frame["mimeType"] not in ("image/png", "image/jpeg", "image/webp", "image/gif")
                    or type(frame["last"]) is not bool or not decode_chunk(frame["data"])):
                raise Refused("invalid-request")
    if op == "network.exchange":
        if value["networkVersion"] != NETWORK_VERSION:
            raise Refused("invalid-request")
        integer(value["maxMessages"], 1, 8)
        validate_host_packets(value["messages"], handle, integer, Refused)
    return value


def validate_boot_request(value):
    if not isinstance(value, dict):
        raise Refused("invalid_request")
    op = value.get("op")
    if not isinstance(op, str) or op not in BOOT_FIELDS:
        raise Refused("unknown_operation")
    fields = {"version", "op", "bootId"} | BOOT_FIELDS[op]
    if op == "clock" and value.get("idleOnly") is True:
        fields = fields | {"idleOnly"}
    if op == "ready" and value.get("control") is False and value.get("sampleMemory") is True:
        fields = fields | {"sampleMemory"}
        if "memoryBudgetBytes" in value:
            integer(value["memoryBudgetBytes"], 1, 2**53 - 1)
            fields = fields | {"memoryBudgetBytes"}
    if op == "ready" and value.get("control") is False and "hostDiskLow" in value:
        if type(value["hostDiskLow"]) is not bool:
            raise Refused("invalid-fields")
        fields = fields | {"hostDiskLow"}
    if op == "ready" and value.get("control") is False and value.get("sampleMemoryTelemetry") is True:
        fields = fields | {"sampleMemoryTelemetry"}
    if set(value) != fields:
        raise Refused("invalid_fields")
    if value["version"] != BOOT_VERSION:
        raise Refused("invalid_version")
    handle(value["bootId"])
    if "guestBootId" in value:
        handle(value["guestBootId"])
    if op == "clock":
        integer(value["sampledUnixTimeNs"], 1, 9223372036854775807)
    if op == "ready" and type(value["control"]) is not bool:
        raise Refused("invalid_fields")
    return value


BOOT_FAILURE_PHASES = {
    "bootstrap", "root", "media", "layout", "containerd", "network", "dockerd",
    "member-files", "image-import", "engine",
}
BOOT_FAILURE_REASONS = {"refused", "no-space"}


def validate_boot_response(request, value):
    fields = BOOT_RESPONSE_FIELDS[request["op"]]
    if request["op"] == "hello" and isinstance(value, dict) and value.get("hostDiskPressure") is True:
        fields = fields | {"hostDiskPressure"}
    if request["op"] == "hello" and isinstance(value, dict) and value.get("memoryTelemetry") is True:
        fields = fields | {"memoryTelemetry"}
    if request.get("idleOnly") is True and isinstance(value, dict) and value.get("deferred") is True:
        fields = {"deferred"}
    if (request["op"] == "ready" and not request["control"]
            and isinstance(value, dict) and "failure" in value):
        failure = value["failure"]
        if (value.get("ready") is not False or not isinstance(failure, dict)
                or set(failure) != {"phase", "reason"}
                or not isinstance(failure["phase"], str)
                or failure["phase"] not in BOOT_FAILURE_PHASES
                or not isinstance(failure["reason"], str)
                or failure["reason"] not in BOOT_FAILURE_REASONS):
            raise Refused("invalid_fields")
        fields = fields | {"failure"}
    if (request["op"] == "ready" and not request["control"]
            and isinstance(value, dict) and "maintenance" in value):
        maintenance = value["maintenance"]
        disk_fields = {"sequence", "result", "freeBytes"}
        pressure_fields = {"reclaimableWarmBytes", "spaceBlocked"}
        if (value.get("ready") is not True or not isinstance(maintenance, dict)
                or set(maintenance) not in (disk_fields, disk_fields | pressure_fields)
                or maintenance["result"] not in ("pending", "ok", "busy", "failed")):
            raise Refused("invalid_fields")
        integer(maintenance["sequence"], 0, 9223372036854775807)
        free = integer(maintenance["freeBytes"], 0, 9223372036854775807)
        if "reclaimableWarmBytes" in maintenance:
            integer(maintenance["reclaimableWarmBytes"], 0, 9223372036854775807 - free)
            if type(maintenance["spaceBlocked"]) is not bool:
                raise Refused("invalid_fields")
        if (maintenance["sequence"] == 0) != (maintenance["result"] == "pending"):
            raise Refused("invalid_fields")
        fields = fields | {"maintenance"}
    if request.get("sampleMemory") is True and isinstance(value, dict) and "memory" in value:
        memory = value["memory"]
        memory_fields = {"totalBytes", "availableBytes", "stalled", "admissionPressure"}
        if "memoryBudgetBytes" in request:
            memory_fields.add("budgetReady")
        if (value.get("ready") is not True or not isinstance(memory, dict)
                or set(memory) != memory_fields
                or type(memory["stalled"]) is not bool or type(memory["admissionPressure"]) is not bool):
            raise Refused("invalid_fields")
        if "budgetReady" in memory_fields and type(memory["budgetReady"]) is not bool:
            raise Refused("invalid_fields")
        integer(memory["totalBytes"], 1, 2**53 - 1)
        integer(memory["availableBytes"], 0, memory["totalBytes"])
        fields = fields | {"memory"}
    if request.get("sampleMemoryTelemetry") is True and isinstance(value, dict) and "memoryTelemetry" in value:
        sample = value["memoryTelemetry"]
        keys = {"anonymousBytes", "kernelBytes", "pressureSomeBasisPoints",
                "pressureFullBasisPoints", "oomKills", "openWorkspaces", "idleWorkspaces"}
        if value.get("ready") is not True or not isinstance(sample, dict) or set(sample) != keys:
            raise Refused("invalid_fields")
        for key in keys:
            integer(sample[key], 0, 10000 if key.startswith("pressure") else 2**53 - 1)
        if sample["idleWorkspaces"] > sample["openWorkspaces"]:
            raise Refused("invalid_fields")
        fields = fields | {"memoryTelemetry"}
    if (not isinstance(value, dict)
            or set(value) != set(request) | fields
            or any(type(value[name]) is not type(expected) or value[name] != expected
                   for name, expected in request.items())):
        raise Refused("invalid_fields")
    handle(value["guestBootId"])
    if "sampledUnixTimeNs" in value:
        integer(value["sampledUnixTimeNs"], 1, 9223372036854775807)
    if "readbackUnixTimeNs" in value:
        integer(value["readbackUnixTimeNs"], 1, 9223372036854775807)
    if request["op"] == "ready" and type(value["ready"]) is not bool:
        raise Refused("invalid_fields")
    return value


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Refused("invalid_json")
        result[key] = value
    return result


def invalid_constant(_):
    raise Refused("invalid_json")


def receive_exact(connection, count, deadline):
    result = bytearray()
    while len(result) < count:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise Refused("transport_timeout")
        connection.settimeout(remaining)
        chunk = connection.recv(count - len(result))
        if not chunk:
            raise Refused("truncated_frame")
        result.extend(chunk)
    return bytes(result)


def receive(connection, *, deadline=None, limit=FRAME_BYTES, validator=validate_request,
            observed_payload=None, member_request=False):
    integer(limit, 1, FRAME_BYTES)
    if deadline is None:
        deadline = time.monotonic() + FRAME_SECONDS
    size = struct.unpack("!I", receive_exact(connection, 4, deadline))[0]
    if not 0 < size <= (JOURNAL_RESTORE_FRAME_BYTES if member_request else limit):
        raise Refused("invalid_frame")
    payload = receive_exact(connection, size, deadline)
    if observed_payload is not None:
        observed_payload()
    raw = None
    if member_request and payload[0] == 0:
        end = payload.find(b"\0", 1, FRAME_BYTES + 2)
        if end == -1:
            raise Refused("invalid_frame")
        raw = memoryview(payload)[end + 1:]
        payload = payload[1:end]
    try:
        value = json.loads(payload.decode("utf-8"), object_pairs_hook=unique_object,
                           parse_constant=invalid_constant)
    except (UnicodeError, ValueError, RecursionError):
        raise Refused("invalid_json") from None
    if raw is not None:
        if (not isinstance(value, dict) or value.get("op") != "native.journal.restore"
                or not isinstance(value.get("chunk"), dict)
                or set(value["chunk"]) != {"totalBytes", "eof"}):
            raise Refused("invalid_fields")
        value["chunk"]["data"] = raw
    validated = validator(value)
    if member_request and size > limit:
        op = validated["op"]
        if op != "native.journal.restore" and (
                size > NATIVE_TURN_FRAME_BYTES or op != "native.exchange"
                or not validated["frame"] or validated["frame"]["type"] != "turn"):
            raise Refused("invalid_frame")
    return validated


def send(connection, value, deadline=None, *, limit=FRAME_BYTES):
    integer(limit, 1, NATIVE_TURN_FRAME_BYTES)
    payload = json.dumps(value, separators=(",", ":"), ensure_ascii=True,
                         allow_nan=False).encode("ascii")
    if len(payload) > limit:
        raise Refused("invalid_frame")
    remaining = FRAME_SECONDS if deadline is None else deadline - time.monotonic()
    if remaining <= 0:
        raise Refused("transport_timeout")
    connection.settimeout(remaining)
    connection.sendall(struct.pack("!I", len(payload)) + payload)


def response(request, **fields):
    result = {name: request[name] for name in
              ("version", "requestId", "op", "workspaceId", "jobId", "channelId",
               "networkVersion") if name in request}
    return {**result, **fields}
