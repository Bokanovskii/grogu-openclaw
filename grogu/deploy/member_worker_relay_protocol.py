"""Private host-to-guest framing and validation. No member-facing transport."""

import base64
import binascii
import json
import re
import struct
import time
import uuid
from member_worker_resources import SCRATCH_BYTES, TEXT_BYTES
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
CHUNK_BYTES = 48 * 1024
FRAME_SECONDS = 5
COPILOT_EVENT_LIMIT = 32
COPILOT_TEXT_BYTES = 512
IDLE_SECONDS = 600
OWNER_RESEARCH_TOOL = "research_topics"
OWNER_MEMBER_CONTEXT_TOOL = "member_context"
OWNER_DOCUMENT_TOOL = "attachment_read"
OWNER_WEB_FETCH_TOOL = "web_fetch"
OWNER_PUBLIC_WEB_TOOLS = (OWNER_WEB_FETCH_TOOL, "browser_open", "browser_snapshot",
                          "browser_follow_link", "browser_back")
HANDLE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SHA256 = re.compile(r"[0-9a-f]{64}")
COMPONENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
FIELDS = {
    "readiness": set(),
    "readiness.networkless": set(),
    "readiness.orchestration": set(),
    "readiness.owner": set(),
    "readiness.native": set(),
    "readiness.nativeJournal": set(),
    "workspace.open": {"workspaceId", "memberKey"},
    "workspace.write": {
        "workspaceId", "path", "transferId", "offset", "totalBytes", "sha256", "data",
    },
    "workspace.read": {"workspaceId", "path", "offset", "limit"},
    "workspace.edit": {"workspaceId", "path", "start", "end", "data"},
    "workspace.execute": {"workspaceId", "jobId", "language", "path"},
    "workspace.executeLocal": {"workspaceId", "jobId", "language", "path"},
    "orchestration.start": {"workspaceId", "jobId"},
    "orchestration.exchange": {"workspaceId", "jobId", "afterSequence"},
    "readiness.ownerScripts": set(),
    "readiness.ownerSkills": set(),
    "readiness.ownerScheduled": set(),
    "readiness.ownerResearch": set(),
    "readiness.ownerMemberContext": set(),
    "readiness.ownerDocuments": set(),
    "readiness.ownerWeb": set(),
    "readiness.ownerFetch": set(),
    "owner.start": {"workspaceId", "jobId", "prompt", "model"},
    "owner.inference": {"workspaceId", "jobId", "action"},
    "native.start": {"workspaceId", "jobId"},
    "native.claim": {"workspaceId", "jobId"},
    "native.exchange": {"workspaceId", "jobId", "frame"},
    "native.journal.bind": {"workspaceId", "jobId", "leaseId", "sessionId", "restore"},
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
    "execution-failed", "internal-error",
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


def journal_offset(value):
    if integer(value, 0, SCRATCH_BYTES - 1) % CHUNK_BYTES:
        raise Refused("invalid_range")
    return value


def validate_journal_chunk(value, offset, limit=CHUNK_BYTES):
    journal_offset(offset)
    integer(limit, 1, CHUNK_BYTES)
    if (not isinstance(value, dict) or set(value) != {"data", "totalBytes", "eof"}
            or type(value["eof"]) is not bool):
        raise Refused("invalid_fields")
    total = integer(value["totalBytes"], offset + 1, SCRATCH_BYTES)
    expected = min(CHUNK_BYTES, total - offset)
    if expected > limit or value["eof"] != (offset + expected == total):
        raise Refused("invalid_range")
    decoded = decode_chunk(value["data"])
    if len(decoded) != expected:
        raise Refused("invalid_bytes")
    return decoded


def validate_request(value):
    if not isinstance(value, dict):
        raise Refused("invalid_request")
    op = value.get("op")
    if not isinstance(op, str) or op not in FIELDS:
        raise Refused("unknown_operation")
    optional = {key for key in ("webSearch", "skillsRead") if value.get(key) is True} if op == "owner.start" else set()
    if op == "readiness.nativeJournal" and value.get("journalRouting") is True:
        optional.add("journalRouting")
    if op == "native.start" and value.get("traceSdk") is True:
        optional.add("traceSdk")
    if op == "native.start" and "chatWorkspace" in value:
        workspace = value["chatWorkspace"]
        if not isinstance(workspace, dict) or set(workspace) != {"profileId", "chatId"}:
            raise Refused("invalid-request")
        handle(workspace["profileId"])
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
                or set(journal) not in ({"leaseId"}, {"sessionId", "leaseId", "restore"})):
            raise Refused("invalid-request")
        if "sessionId" in journal:
            handle(journal["sessionId"])
            if type(journal["restore"]) is not bool:
                raise Refused("invalid-request")
        handle(journal["leaseId"])
        optional.add("journal")
    if op == "owner.start" and "scriptTools" in value:
        optional.add("scriptTools")
        tools = value["scriptTools"]
        if (not isinstance(tools, list) or len(tools) != 2
                or not all(isinstance(tool, dict) and set(tool) == {"name", "description", "parameters"}
                           and isinstance(tool["description"], str) and isinstance(tool["parameters"], dict)
                           for tool in tools)
                or [tool["name"] for tool in tools] != ["temporary_file_write", "script_execute"]):
            raise Refused("invalid-request")
    if op == "owner.start" and "automationTools" in value:
        optional.add("automationTools")
        tools = value["automationTools"]
        if (not isinstance(tools, list) or not 1 <= len(tools) <= 18
                or not all(isinstance(tool, dict) and set(tool) == {"name", "description", "parameters"}
                           and tool["name"] in ("notification_decision", "next_check",
                                                "automation_complete", "automation_state", "sessions_send",
                                                OWNER_RESEARCH_TOOL, OWNER_MEMBER_CONTEXT_TOOL,
                                                OWNER_DOCUMENT_TOOL, *OWNER_PUBLIC_WEB_TOOLS,
                                                "gmail_search_threads", "gmail_read_thread", "recent_messages",
                                                "count_messages", "search_messages")
                           and isinstance(tool["description"], str) and isinstance(tool["parameters"], dict)
                           for tool in tools)
                or len({tool["name"] for tool in tools}) != len(tools)):
            raise Refused("invalid-request")
    if op == "workspace.open" and "priority" in value:
        if value["priority"] != "warm" or "parentWorkspaceId" in value:
            raise Refused("invalid-request")
        optional.add("priority")
    if op == "workspace.open" and "parentWorkspaceId" in value:
        optional.add("parentWorkspaceId")
        if value["parentWorkspaceId"] == value.get("workspaceId"):
            raise Refused("invalid-request")
    if set(value) != {"version", "requestId", "op"} | FIELDS[op] | optional:
        raise Refused("invalid_fields")
    if value["version"] != VERSION:
        raise Refused("invalid_version")
    for name in ("requestId", "workspaceId", "memberKey", "jobId", "transferId", "channelId", "leaseId",
                 "parentWorkspaceId"):
        if name in value:
            handle(value[name])
    if "path" in value:
        relative_path(value["path"])
    for name in ("offset", "totalBytes", "start", "end"):
        if name in value:
            integer(value[name], 0, SCRATCH_BYTES)
    if "limit" in value:
        integer(value["limit"], 1, CHUNK_BYTES)
    if "data" in value:
        decode_chunk(value["data"])
    if op == "native.journal.bind":
        handle(value["sessionId"])
        if type(value["restore"]) is not bool:
            raise Refused("invalid-request")
    if op in ("native.journal.restore", "native.journal.read"):
        if value["name"] not in ("events.jsonl", "workspace.yaml"):
            raise Refused("invalid_path")
        journal_offset(value["offset"])
        if op == "native.journal.restore":
            validate_journal_chunk(value["chunk"], value["offset"])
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
    if op == "owner.start":
        if (not isinstance(value["prompt"], str) or not value["prompt"].strip()
                or not isinstance(value["model"], str)
                or not re.fullmatch(r"[a-zA-Z0-9._/-]{1,128}", value["model"])):
            raise Refused("invalid-request")
        owner_input(value)
    if op == "owner.inference":
        action = value["action"]
        if not isinstance(action, dict):
            raise Refused("invalid-request")
        phase = action.get("phase")
        if phase in ("poll", "finish", "continue") and set(action) == {"phase"}:
            pass
        elif phase == "status" and set(action) == {"phase", "status"}:
            if type(action["status"]) is not int or action["status"] != 200:
                raise Refused("invalid-request")
        elif phase == "data" and set(action) == {"phase", "data"}:
            if not decode_chunk(action["data"]):
                raise Refused("invalid-request")
        else:
            raise Refused("invalid-request")
    if op == "native.exchange":
        frame = value["frame"]
        if frame is not None:
            if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
                raise Refused("invalid-request")
            fields = {
                "prepareAccount": {"github"},
                "open": {"sessionId", "model", "github", "sparky"},
                "turn": {"turnId", "model", "prompt", "tools"},
                "imageChunk": {"turnId", "mimeType", "data", "last"},
                "sparkyResponse": {"turnId", "requestId", "phase"},
                "seatsResponse": {"turnId", "requestId"},
                "toolResult": {"turnId", "callId", "text"},
                "workspaceFileRead": {"turnId", "callId", "offset"},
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
                         "imageCount", "traceWarmSdk", "clientTurnId", "promptContext", "preloadSkill",
                         "seatsAero", "loadedPlugins", "commitFirstMessage",
                         "resumeFirstMessage", "displayPrompt"}
                        if frame["type"] == "turn" else set())
            if frame["type"] == "historyFork":
                optional.add("eventId")
            github = None
            if frame["type"] == "continueSettledTurn":
                selection = frame.get("selection")
                if selection is not None:
                    if (not isinstance(selection, dict) or not {"model", "github"} <= set(selection)
                            or not set(selection) <= {"model", "github", "reasoningEffort"}
                            or selection["model"] != "gpt-6-luna"):
                        raise Refused("invalid-request")
                    if "reasoningEffort" in selection and (
                            not isinstance(selection["reasoningEffort"], str)
                            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", selection["reasoningEffort"])):
                        raise Refused("invalid-request")
                    github = selection["github"]
            if frame["type"] == "prepareAccount" or (
                    frame["type"] == "continueSettledTurn" and frame.get("selection") is not None):
                if frame["type"] == "prepareAccount":
                    github = frame.get("github")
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
                optional = {"prepareSdk", "historyOnly", "historyCompaction", "journalRestore"}
                if "journalRestore" in frame and type(frame["journalRestore"]) is not bool:
                    raise Refused("invalid-request")
                if "prepareSdk" in frame and frame["prepareSdk"] is not True:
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
                elif phase != "end":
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
                                 "historyTruncate", "historyFork", "workspaceFileRead",
                                 "firstMessageCommitted", "continueSettledTurn"):
                handle(frame["turnId"])
            if frame["type"] == "firstMessageCommitted":
                handle(frame["messageId"])
            if frame["type"] == "workspaceFileRead":
                if not isinstance(frame["callId"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", frame["callId"]):
                    raise Refused("invalid-request")
                integer(frame["offset"], 0, 8 * 1024 * 1024 - 1)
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


def owner_input(request):
    try:
        keys = ("model", "prompt", "webSearch", "skillsRead", "scriptTools", "automationTools")
        body = json.dumps({key: request[key] for key in keys if key in request},
                          ensure_ascii=False, separators=(",", ":")).encode()
    except UnicodeEncodeError:
        raise Refused("invalid-request") from None
    if len(body) > 32 * 1024:
        raise Refused("invalid-request")
    return body


def validate_boot_request(value):
    if not isinstance(value, dict):
        raise Refused("invalid_request")
    op = value.get("op")
    if not isinstance(op, str) or op not in BOOT_FIELDS:
        raise Refused("unknown_operation")
    fields = {"version", "op", "bootId"} | BOOT_FIELDS[op]
    if op == "ready" and value.get("control") is False and value.get("sampleMemory") is True:
        fields = fields | {"sampleMemory"}
        if "memoryBudgetBytes" in value:
            integer(value["memoryBudgetBytes"], 1, 10 * 1024**3)
            fields = fields | {"memoryBudgetBytes"}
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


BOOT_FAILURE_PHASES = {"bootstrap", "media", "member-files", "image-import", "engine"}
BOOT_FAILURE_REASONS = {"refused", "no-space"}


def validate_boot_response(request, value):
    fields = BOOT_RESPONSE_FIELDS[request["op"]]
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
        if (value.get("ready") is not True or not isinstance(maintenance, dict)
                or set(maintenance) != {"sequence", "result", "freeBytes"}
                or maintenance["result"] not in ("pending", "ok", "busy", "failed")):
            raise Refused("invalid_fields")
        integer(maintenance["sequence"], 0, 9223372036854775807)
        integer(maintenance["freeBytes"], 0, 9223372036854775807)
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
        integer(memory["totalBytes"], 1, 10 * 1024**3)
        integer(memory["availableBytes"], 0, memory["totalBytes"])
        fields = fields | {"memory"}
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


def receive(connection, *, deadline=None, limit=FRAME_BYTES, validator=validate_request):
    integer(limit, 1, FRAME_BYTES)
    if deadline is None:
        deadline = time.monotonic() + FRAME_SECONDS
    size = struct.unpack("!I", receive_exact(connection, 4, deadline))[0]
    if not 0 < size <= limit:
        raise Refused("invalid_frame")
    payload = receive_exact(connection, size, deadline)
    try:
        value = json.loads(payload.decode("utf-8"), object_pairs_hook=unique_object,
                           parse_constant=invalid_constant)
    except (UnicodeError, ValueError, RecursionError):
        raise Refused("invalid_json") from None
    return validator(value)


def send(connection, value, deadline=None, *, limit=FRAME_BYTES):
    integer(limit, 1, FRAME_BYTES)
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
