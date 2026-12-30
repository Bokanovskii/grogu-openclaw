"""Boot admitted old and new guest media on one disposable disk. Never run as root."""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import importlib.util
import json
from math import ceil
import os
from pathlib import Path
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from urllib.parse import quote
import uuid


spec = importlib.util.spec_from_file_location(
    "qualification", Path(__file__).with_name("member-worker-qualification.py"))
qualification = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qualification)

VERSION = "member-worker-private-v1"
MEDIA = {
    "kernel": 128 * 1024**2, "initrd": 256 * 1024**2,
    "seed.iso": 16 * 1024**2, "control.iso": 1024**3,
}
ENDPOINT = "control.sock"
FIXTURE_MODEL = "owner-proof"
FIXTURE_PROMPT = "Use this exact disposable worker proof request."
FIXTURE_REPLY = "From the disposable worker."
SDK_TIMING_BOUNDARIES = {
    "sdkSendMs", "sdkSendStartMs", "modelSettingsMs", "toolBindingMs",
    "firstMessageSaveStartedMs", "firstMessageSavedMs", "firstMessageAcknowledgedMs",
    "firstMessageContinuationMs", "firstPublicDeltaMs", "firstPublicTextMs",
    "firstPublicReasoningMs", "imageCompactionStartedMs", "imageCompactionSettledMs",
}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def private(path, kind, mode, owner=None):
    info = path.lstat()
    require(info.st_uid == (os.getuid() if owner is None else owner)
            and stat.S_IFMT(info.st_mode) == kind
            and stat.S_IMODE(info.st_mode) == mode
            and (kind == stat.S_IFDIR or info.st_nlink == 1),
            "Proof stage inputs must be private, owned and unlinked.")
    return info


def digest(path, limit, mode=0o440):
    def identity(info):
        return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_uid,
                info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    info = private(path, stat.S_IFREG, mode, 0)
    require(0 < info.st_size <= limit, "Proof input is empty or outside its byte limit.")
    hasher = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        require(identity(os.fstat(fd)) == identity(info), "Proof input changed during open.")
        total = 0
        for chunk in iter(lambda: stream.read(1024**2), b""):
            total += len(chunk)
            require(total <= info.st_size, "Proof input grew during admission.")
            hasher.update(chunk)
        require(total == info.st_size and identity(os.fstat(fd)) == identity(info)
                and identity(path.lstat()) == identity(info), "Proof input changed during admission.")
    return hasher.hexdigest()


def admit_media_pair(pins, installer, sealed_worker_media, serve):
    initrd = (pins["old"]["initrd"], pins["next"]["initrd"])
    same_boot_media = all(pins["old"][name] == pins["next"][name] for name in MEDIA)
    if (sealed_worker_media and pins["old"] == installer.PRODUCTION_PINS
            and pins["next"] == installer.payload_pins(pins["old"])):
        # A host-only release tests the exact serving guest without a retired payload.
        return
    if (serve and same_boot_media and pins["old"] == installer.MEDIA_REPLACEMENT_FROM_PINS
            and pins["next"] == installer.payload_pins(pins["old"])):
        # Compare the serving predecessor against itself on a disposable disk.
        return
    if sealed_worker_media and installer.MEDIA_REPLACEMENT_REQUIRES_PAIRED_HOST and same_boot_media:
        previous, target, changed = installer.media_replacement_contract()
        require(changed == {"worker"} and previous == pins["old"]
                and installer.payload_pins(target) == pins["next"]
                and previous["worker"] == installer.MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256,
                "Native-only proof inputs must match the exact reviewed paired transition.")
        return
    require(pins["old"]["kernel"] == pins["next"]["kernel"]
            and (initrd[0] == initrd[1] or initrd == installer.ROOT_CHECK_INITRD_TRANSITION)
            and pins["old"]["seed.iso"] != pins["next"]["seed.iso"]
            and pins["old"]["control.iso"] != pins["next"]["control.iso"],
            "The proof must change both media and keep the admitted boot inputs or initrd transition.")


def admit(inputs, expected, sealed_worker_media=False, serve=False):
    require(inputs.is_absolute() and inputs.resolve() == inputs,
            "The reviewed inputs must use a canonical root-owned path.")
    spec = importlib.util.spec_from_file_location(
        "member_worker_install", Path(__file__).with_name("member-worker-install.py"))
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)

    def no_acl(path, directory=False):
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(path, flags | (os.O_DIRECTORY if directory else 0))
        try:
            installer.no_acl(fd)
        finally:
            os.close(fd)

    for parent in (inputs, *inputs.parents):
        info = parent.lstat()
        require(info.st_uid == 0 and stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022,
                "The reviewed inputs must not have operator-writable ancestors.")
        no_acl(parent, directory=True)
    private(inputs, stat.S_IFDIR, 0o750, 0)
    manifest = inputs / "pins.json"
    info = private(manifest, stat.S_IFREG, 0o440, 0)
    no_acl(manifest)
    with manifest.open("rb") as stream:
        encoded = stream.read(4097)
    require(re.fullmatch(r"[a-f0-9]{64}", expected) and 0 < len(encoded) == info.st_size <= 4096
            and hashlib.sha256(encoded).hexdigest() == expected, "The reviewed proof manifest differs.")
    pins = json.loads(encoded)
    require(set(pins) == {"old", "next", "worker"}, "Unknown proof manifest fields.")
    launcher = inputs / "member-worker-retained-proof"
    require(digest(launcher, 64 * 1024**2, 0o550) == pins["worker"],
            "The reviewed native proof binary differs.")
    no_acl(launcher)
    for phase in ("old", "next"):
        root = inputs / phase
        private(root, stat.S_IFDIR, 0o750, 0)
        no_acl(root, directory=True)
        limits = {**MEDIA}
        if phase == "old":
            limits["root.img"] = 6 * 1024**3
        if sealed_worker_media and "worker" in pins[phase]:
            limits["worker"] = 64 * 1024**2
        require(set(pins[phase]) == set(limits) == {path.name for path in root.iterdir()},
                "Unexpected disposable boot inputs.")
        for name, limit in limits.items():
            require(digest(root / name, limit) == pins[phase][name],
                    f"Reviewed {phase} artifact differs: {name}.")
            no_acl(root / name)
    admit_media_pair(pins, installer, sealed_worker_media, serve)
    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", str(launcher)], check=True,
                   timeout=15)
    return launcher, pins


def receive_exact(client, size):
    result = bytearray()
    while len(result) < size:
        chunk = client.recv(size - len(result))
        require(chunk, "The worker closed a proof frame.")
        result.extend(chunk)
    return result


def exchange(op, **fields):
    request = {"version": VERSION, "requestId": str(uuid.uuid4()), "op": op, **fields}
    encoded = json.dumps(request).encode()
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(6)
        client.connect(ENDPOINT)
        client.sendall(struct.pack("!I", len(encoded)) + encoded)
        size = struct.unpack("!I", receive_exact(client, 4))[0]
        limit = 96 * 1024 if op == "native.exchange" else 4096
        require(0 < size <= limit, "The proof reply exceeded its frame limit.")
        reply = json.loads(receive_exact(client, size))
    for key in ("version", "requestId", "op", "workspaceId", "jobId"):
        if key in request:
            require(reply.pop(key, None) == request[key], "The proof reply binding changed.")
    return reply


def close_workspace(workspace, *, deadline=None):
    attempts = 0
    while (attempts < 3 if deadline is None else time.monotonic() < deadline):
        attempts += 1
        close = exchange("workspace.close", **workspace)
        if close == {"closing": True, "settled": True}:
            return
        require(close == {"closing": True, "settled": False}, "Unexpected workspace close reply.")
        time.sleep(0.25)
    raise RuntimeError("The disposable workspace did not settle.")


def native_ready_timings(ready):
    require(isinstance(ready, dict), "The disposable native SDK session did not open.")
    flags = {"reasoningSummaries", "streamReasoning", "contextTiers"}
    sections = {
        "launchTiming": ("prepareMs", "containerCreateMs", "containerPidMs", "peerAdmissionMs"),
        "openTiming": ("runtimeStartMs", "runtimeWaitMs", "sessionMs", "guestOpenMs"),
    }
    require(ready.get("type") == "ready"
            and all(ready.get(key, True) is True for key in flags)
            and ("streamReasoning" not in ready or "reasoningSummaries" in ready),
            "The disposable native SDK session did not open.")
    timings = {}
    for section, fields in sections.items():
        value = ready.get(section, dict.fromkeys(fields))
        require(section not in ready or (
            isinstance(value, dict) and set(value) == set(fields)
            and all(type(ms) is int and 0 <= ms <= 120_000 for ms in value.values())),
            "The disposable native ready timing was invalid.")
        timings.update({f"{section}.{key}": value[key] for key in fields})
    return timings


def native_fixture(*, scenario="plain", timings=None, member_key=None, before_inference=None):
    require(scenario in ("plain", "host-tool", "browser", "member-files", "protected-process"),
            "Unknown native fixture scenario.")
    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    binding = {}
    chat_directory = None
    if scenario in ("member-files", "protected-process"):
        profile_directory, chat_id = uuid.uuid4().hex + uuid.uuid4().hex, str(uuid.uuid4())
        binding["chatWorkspace"] = {"profileDirectory": profile_directory, "chatId": chat_id}
        chat_directory = Path("member-files/members") / profile_directory / "chats" / chat_id
        chat_directory.mkdir(mode=0o700, parents=True)
        directory = chat_directory
        while directory != Path("member-files"):
            directory.chmod(0o750)
            directory = directory.parent
        sibling = chat_directory.with_name(str(uuid.uuid4()))
        sibling.mkdir(mode=0o700)
        sibling.chmod(0o750)
        (sibling / "private.txt").write_text("another chat")
        (sibling / "private.txt").chmod(0o640)
    turn_id = str(uuid.uuid4())
    model = f"sparky/{FIXTURE_MODEL}"
    expected_text = f"{FIXTURE_REPLY} {uuid.uuid4()}"
    started = time.monotonic_ns()
    require(exchange("workspace.open", **workspace, memberKey=member_key or str(uuid.uuid4()))
            .get("opened") is True,
            "The disposable native workspace was not admitted.")
    opened = time.monotonic_ns()
    deadline = time.monotonic() + 120

    def native(frame=None):
        require(time.monotonic() < deadline, "The disposable native exchange did not settle.")
        reply = exchange("native.exchange", **job, frame=frame)
        require(set(reply) == {"admitted", "frame"} and type(reply["admitted"]) is bool
                and (reply["admitted"] or (frame is None and reply["frame"] is None))
                and (reply["frame"] is None or isinstance(reply["frame"], dict)),
                "The disposable native exchange was refused or unbound.")
        return reply

    def event(frame=None):
        reply = native(frame)
        while reply["admitted"] and reply["frame"] is None:
            time.sleep(0.05)
            reply = native()
        require(reply["admitted"], "The disposable native exchange lost admission.")
        return reply["frame"]

    try:
        require(exchange("native.start", **job, **binding) == {"accepted": True},
                "The disposable native job was not admitted.")
        while not (reply := native())["admitted"]:
            time.sleep(0.05)
        require(reply["frame"] is None, "Native job sent a frame before session open.")
        ready = event({"type": "open", "sessionId": str(uuid.uuid4()), "model": model,
                       "github": None, "sparky": {"model": FIXTURE_MODEL}})
        ready_timings = native_ready_timings(ready)
        reasoning = {"streamReasoning": True} if ready.get("streamReasoning") is True else {}
        frames = []
        activities = {}
        answered_requests = set()

        def next_event():
            while True:
                frame = frames.pop(0) if frames else event()
                if frame.get("type") != "sparkyCancel":
                    return frame
                require(set(frame) == {"type", "turnId", "requestId"}
                        and frame["turnId"] == turn_id
                        and frame["requestId"] in answered_requests,
                        "The disposable native cancellation was not bound to a settled response.")
                print("Observed bound cancellation after a settled synthetic response.", flush=True)

        def request_body(part=None):
            if part is None:
                part = next_event()
            while scenario != "plain" and part.get("type") in ("activity", "usage"):
                require(part.get("turnId") == turn_id, "Native proof activity lost turn binding.")
                if part["type"] == "activity":
                    activities.setdefault(part.get("callId"), []).append(
                        (part.get("name"), part.get("status")),
                    )
                part = next_event()
            request = bytearray()
            request_id = part.get("requestId")
            require(isinstance(request_id, str)
                    and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", request_id),
                    "The disposable native SDK did not request inference.")
            while True:
                bound = (set(part) == {"type", "turnId", "requestId", "data", "last"}
                         and part["type"] == "sparkyRequest" and part["turnId"] == turn_id
                         and part["requestId"] == request_id and type(part["last"]) is bool)
                if not bound:
                    print(json.dumps({"frameType": part.get("type"), "keys": sorted(part),
                                      "sameTurn": part.get("turnId") == turn_id,
                                      "sameRequest": part.get("requestId") == request_id,
                                      "lastIsBoolean": type(part.get("last")) is bool,
                                      "bytesBeforeFrame": len(request)}), flush=True)
                require(bound, "The disposable native inference request changed binding.")
                data = base64.b64decode(part["data"], validate=True)
                require(0 < len(data) <= 48 * 1024 and len(request) + len(data) <= 4 * 1024**2,
                        "The disposable native inference request exceeded its byte budget.")
                request.extend(data)
                if part["last"]:
                    return request_id, json.loads(request)
                part = next_event()

        def answer(request_id, delta, finish):
            stream = "".join("data: " + json.dumps({
                "id": "retained-native-proof", "object": "chat.completion.chunk", "created": 1,
                "model": FIXTURE_MODEL, "choices": [{"index": 0, "delta": part, "finish_reason": reason}],
            }) + "\n\n" for part, reason in ((delta, None), ({}, finish))) + "data: [DONE]\n\n"
            binding = {"type": "sparkyResponse", "turnId": turn_id, "requestId": request_id}
            require(native({**binding, "phase": "status", "status": 200,
                            "contentType": "text/event-stream"})["frame"] is None,
                    "Native output arrived before the inference body.")
            for reply in (
                {"phase": "data", "data": base64.b64encode(stream.encode()).decode("ascii")},
                {"phase": "end"},
            ):
                frame = native({**binding, **reply})["frame"]
                if frame is not None:
                    frames.append(frame)
            answered_requests.add(request_id)

        def answer_tool(request_id, body, name, call_id, args, *, exact=False):
            tools = [tool["function"]["name"] for tool in body.get("tools", ())
                     if tool.get("type") == "function"
                     and (tool["function"]["name"] == name if exact
                          else tool["function"]["name"].endswith(name))]
            require(len(tools) == 1, "The SDK did not expose one exact proof tool.")
            answer(request_id, {"role": "assistant", "tool_calls": [
                {"index": 0, "id": call_id, "type": "function",
                 "function": {"name": tools[0], "arguments": json.dumps(args)}},
            ]}, "tool_calls")

        tools = [{"name": "host_fixture_tool", "description": "Read a synthetic host value.",
                  "parameters": {"type": "object", "additionalProperties": False}}]
        sent = time.monotonic_ns()
        request_id, body = request_body(event({
            "type": "turn", "turnId": turn_id, "model": model, "prompt": FIXTURE_PROMPT,
            "tools": tools if scenario == "host-tool" else [], **reasoning,
        }))
        require(body["model"] == FIXTURE_MODEL and body["stream"] is True
                and any(item["role"] == "user" and isinstance(item["content"], str)
                        and FIXTURE_PROMPT in item["content"] for item in body["messages"]),
                "The disposable native SDK changed the proof model or prompt.")

        if scenario == "host-tool":
            answer_tool(request_id, body, "host_fixture_tool", "host-proof-call", {})
            frame = next_event()
            while frame.get("type") in ("activity", "usage"):
                require(frame.get("turnId") == turn_id, "Native host-tool activity lost turn binding.")
                frame = next_event()
            require(frame.get("type") == "tool" and frame.get("turnId") == turn_id
                    and frame.get("name") == "host_fixture_tool" and frame.get("arguments") == {},
                    "The native host tool did not reach the bound proof transport.")
            value = str(uuid.uuid4())
            next_frame = native({"type": "toolResult", "turnId": turn_id,
                                 "callId": frame["callId"], "text": value})["frame"]
            request_id, body = request_body(next_frame)
            require(any(item.get("role") == "tool" and item.get("tool_call_id") == "host-proof-call"
                        and value in str(item.get("content"))
                        for item in body["messages"]),
                    "The SDK did not include the returned host value.")
        elif scenario == "browser":
            navigate = "alcove_browser-browser_navigate"
            require(any(tool.get("type") == "function" and tool["function"]["name"] == navigate
                        for tool in body.get("tools", ())),
                    "The first native inference request did not expose Playwright navigation.")
            value = str(uuid.uuid4())
            answer_tool(request_id, body, navigate, "browser-proof-call",
                        {"url": "data:text/html," + quote(f"<title>{value}</title><h1>{value}</h1>")})
            request_id, body = request_body()
            require(activities.get("browser-proof-call") ==
                    [("browser_navigate", "running"), ("browser_navigate", "done")],
                    "Playwright did not report a completed navigation.")
            require(any(item.get("role") == "tool" and item.get("tool_call_id") == "browser-proof-call"
                        and item.get("content") for item in body["messages"]),
                    "The next SDK request did not carry the browser result.")
        elif chat_directory is not None:
            original = "sdk-original"
            edited = "sdk-edited"
            path = "sdk-proof.txt"
            proc_check = (
                "&& python3 -c 'import os\n"
                "for name in (\"environ\", \"mem\"):\n"
                "    try:\n"
                "        fd = os.open(\"/proc/1/\" + name, os.O_RDONLY)\n"
                "    except PermissionError:\n"
                "        continue\n"
                "    os.close(fd)\n"
                "    raise SystemExit(\"Native SDK proc file is accessible\")' "
                if scenario == "protected-process" else ""
            )
            for name, values, content in (
                ("bash", {"command": "test \"$PWD\" = /work && test -d uploads "
                                     "&& test ! -e uploads/late.txt && test ! -e uploads/private.txt "
                                     + proc_check + "&& printf 'empty-uploads\\n'",
                          "description": "Check the new chat's empty upload mount", "mode": "sync"},
                 "empty-uploads"),
                ("view", {"path": "/work/uploads/late.txt"}, "host upload after ready"),
                ("create", {"path": path, "file_text": original}, None),
                ("edit", {"path": path, "old_str": original, "new_str": edited}, None),
                ("view", {"path": path}, edited),
                ("glob", {"pattern": "*.txt", "paths": "."}, path),
                ("grep", {"pattern": edited, "paths": ".", "output_mode": "files_with_matches"},
                 path),
                ("bash", {"command": "test \"$PWD\" = /work && mv sdk-proof.txt sdk-renamed.txt "
                                     "&& printf '\\nshell-edit\\n' >> sdk-renamed.txt "
                                     "&& printf 'printf \"sdk-script-ran\\\\n\"\\n' > sdk-proof.sh "
                                     "&& bash ./sdk-proof.sh "
                                     "&& test \"$(cat uploads/late.txt)\" = 'host upload after ready' "
                                     "&& ! (printf overwrite > uploads/late.txt) "
                                     "&& ! rm uploads/late.txt && ! touch uploads/new.txt "
                                     "&& printf 'protected-upload\\n'",
                          "description": "Run a synthetic workspace script", "mode": "sync"},
                 "protected-upload"),
            ):
                schema = next((tool["function"] for tool in body.get("tools", ())
                               if tool.get("type") == "function" and tool["function"]["name"] == name), None)
                require(schema is not None, f"The SDK did not expose {name}.")
                parameters = schema["parameters"]
                require(set(parameters.get("required", ())) <= values.keys()
                        and values.keys() <= parameters["properties"].keys(),
                        f"The SDK {name} tool requires different proof arguments.")
                call_id = "workspace-proof-" + str(uuid.uuid4())
                answer_tool(request_id, body, name, call_id, values, exact=True)
                request_id, body = request_body()
                require(activities.get(call_id) == [(name, "running"), (name, "done")]
                        and any(item.get("role") == "tool" and item.get("tool_call_id") == call_id
                                and (content is None or content in str(item.get("content")))
                                for item in body["messages"]),
                        f"The SDK did not confirm the {name} operation.")
                if content == "empty-uploads":
                    late_file = chat_directory / "late.txt"
                    late_file.write_text("host upload after ready")
                    late_file.chmod(0o640)
            require({item.name for item in chat_directory.iterdir()} == {"late.txt"}
                    and (chat_directory / "late.txt").read_text() == "host upload after ready",
                    "The guest changed the host's saved upload directory.")

        if before_inference is not None:
            before_inference()
        answer(request_id, {"role": "assistant", "content": expected_text}, "stop")

        text = ""
        count = 0
        first = None
        sdk_first_text = None
        timing_received = False
        answer_ready = False
        while True:
            frame = next_event()
            count += 1
            if frame.get("type") == "answerReady":
                require(set(frame) == {"type", "turnId"} and frame["turnId"] == turn_id
                        and first is not None and not answer_ready,
                        "The disposable native reply contained invalid answerReady.")
                answer_ready = True
                continue
            if frame.get("type") == "sdkTiming":
                report = frame.get("report")
                require(frame["turnId"] == turn_id and set(frame) == {"type", "turnId", "report"}
                        and not timing_received and isinstance(report, dict),
                        "The disposable SDK timing was duplicate or unbound.")
                spans = report.get("spans")
                status = report.get("status")
                # The turn window is Send-relative even when the SDK exports spans.
                matches = (status in ("boundaries", "recorded", "truncated")
                           and type(report.get("sendMs")) is int and report["sendMs"] == 0
                           and set(report) <= SDK_TIMING_BOUNDARIES | {"status", "sendMs", "spans"}
                           and all(type(report[key]) is int and 0 <= report[key] <= 120_000
                                   for key in SDK_TIMING_BOUNDARIES & set(report))
                           and isinstance(spans, list) and len(spans) <= 96
                           and (status == "boundaries") == (not spans)
                           and all(isinstance(span, dict) and set(span) == {"phase", "startMs", "durationMs"}
                                   and isinstance(span["phase"], str)
                                   and all(type(span[key]) is int and 0 <= span[key] <= 120_000
                                           for key in ("startMs", "durationMs")) for span in spans))
                if not matches:
                    print(json.dumps({"frameType": "sdkTiming", "keys": sorted(report),
                                      "status": status if status in (
                                          "boundaries", "recorded", "truncated", "unavailable") else None,
                                      "spanCount": len(spans) if isinstance(spans, list) else None}),
                          flush=True)
                require(matches, "The disposable SDK timing report did not match the non-traced turn.")
                timing_received = True
                continue
            bound_reply = (frame.get("turnId") == turn_id
                           and frame.get("type") in ("delta", "usage", "complete"))
            if not bound_reply:
                details = frame.get("diagnostic", {})
                print(json.dumps({"frameType": frame.get("type"), "keys": sorted(frame),
                                  "sameTurn": frame.get("turnId") == turn_id,
                                  "failurePhase": details.get("phase"),
                                  "failureReason": details.get("reason"),
                                  "eventsBeforeFrame": count - 1}), flush=True)
            require(bound_reply, "The disposable native reply was refused, unexpected or unbound.")
            if frame["type"] == "usage":
                keys = set(frame) - {"type", "turnId"}
                limits = dict.fromkeys(("inputTokens", "outputTokens", "cacheReadTokens",
                                        "cacheWriteTokens"), 2**53 - 1)
                limits.update(outputTtftMs=120_000, requestBodyBytes=32 * 1024**2,
                              websocketFallbackAfterMs=120_000)
                numeric_keys = keys - {"transport", "websocketFallbackStartedThisCall"}
                require(numeric_keys <= limits.keys()
                        and all(type(frame[key]) is int and 0 <= frame[key] <= limits[key]
                                for key in numeric_keys)
                        and ("transport" not in keys or frame["transport"] in ("http", "websocket"))
                        and ("websocketFallbackStartedThisCall" not in keys
                             or type(frame["websocketFallbackStartedThisCall"]) is bool)
                        and ("websocketFallbackAfterMs" not in keys
                             or frame.get("websocketFallbackStartedThisCall") is True),
                        "The disposable native reply contained invalid usage.")
                continue
            if frame["type"] == "complete" and "sdkToolExposure" in frame:
                exposure = frame["sdkToolExposure"]
                require(isinstance(exposure, list) and len(exposure) <= 8
                        and all(isinstance(entry, dict)
                                and {"phase", "tools"} <= set(entry) <= {"phase", "tools", "promptProfile"}
                                and entry["phase"] in ("dispatch", "first-response", "playwright")
                                and (entry["tools"] is None or isinstance(entry["tools"], list)
                                     and len(entry["tools"]) <= 96)
                                for entry in exposure),
                        "The disposable SDK tool exposure had an invalid shape.")
            text_keys = set(frame) - (
                {"sdkFirstTextMs"} if frame["type"] == "delta" else {"sdkTurnOrder", "sdkToolExposure"}
            )
            if "sdkTurnOrder" in frame:
                attempts = frame["sdkTurnOrder"]
                require(isinstance(attempts, list) and 1 <= len(attempts) <= 2,
                        "Invalid native SDK turn order.")
                remaining = 128
                for index, order in enumerate(attempts):
                    require(isinstance(order, dict) and set(order) == {"events", "truncated"}
                            and type(order["truncated"]) is bool
                            and isinstance(order["events"], list)
                            and 1 <= len(order["events"]) <= remaining,
                            "Invalid native SDK attempt order.")
                    remaining -= len(order["events"])
                    previous = 0
                    for offset, entry in enumerate(order["events"]):
                        require(isinstance(entry, dict) and type(entry.get("elapsedMs")) is int
                                and previous <= entry["elapsedMs"] <= 2**53 - 1,
                                "Invalid native SDK turn timing.")
                        previous = entry["elapsedMs"]
                        kind = entry.get("kind")
                        if offset == len(order["events"]) - 1:
                            require(set(entry) == {"kind", "elapsedMs"}
                                    and kind == ("final" if index == len(attempts) - 1 else "no-final"),
                                    "Invalid native SDK attempt verdict.")
                        elif kind in ("tool-start", "tool-settle"):
                            require(set(entry) == {"kind", "elapsedMs", "tool"}
                                    and type(entry["tool"]) is int and 1 <= entry["tool"] <= 128,
                                    "Invalid native SDK tool ordinal.")
                        else:
                            require(set(entry) == {"kind", "elapsedMs"} and kind == "narration",
                                    "Invalid native SDK reply order.")
            require(text_keys == {"type", "turnId", "text"} and isinstance(frame["text"], str)
                    and ("sdkFirstTextMs" not in frame
                         or type(frame["sdkFirstTextMs"]) is int and 0 <= frame["sdkFirstTextMs"] <= 120_000),
                    "The disposable native reply contained invalid text fields.")
            if frame["type"] == "delta":
                if first is None and frame["text"]:
                    first = time.monotonic_ns()
                    sdk_first_text = frame.get("sdkFirstTextMs")
                text += frame["text"]
                require(expected_text.startswith(text), "The disposable native stream changed text.")
            if frame["type"] == "complete":
                require(not frames and text == frame["text"] == expected_text,
                        "The disposable native SDK lost streamed text or completion.")
                if timings is not None:
                    require(first is not None, "The native fixture did not stream a first delta.")
                    timings.append({
                        "hostWorkspaceOpenMs": (opened - started) / 1_000_000,
                        "hostSendToFirstDeltaMs": (first - sent) / 1_000_000,
                        "guestSdkFirstTextMs": sdk_first_text,
                        **ready_timings,
                    })
                return count
    finally:
        # An active native job still owns its container and scratch when close begins.
        close_workspace(workspace, deadline=time.monotonic() + 120)


def native_measurement_fixture(evidence):
    count = 0
    for scenario in ("plain", "host-tool", "browser"):
        samples = []
        for _ in range(5):
            count += native_fixture(scenario=scenario, timings=samples)
        evidence[scenario] = {"turns": len(samples)}
        for metric in samples[0]:
            ordered = sorted(sample[metric] for sample in samples if sample[metric] is not None)
            if not ordered:
                continue
            evidence[scenario][metric] = {
                "samples": len(ordered),
                **{f"p{p}": round(ordered[ceil(len(ordered) * p / 100) - 1], 1)
                   for p in (50, 95)},
            }

    primary, other = str(uuid.uuid4()), str(uuid.uuid4())
    ready = threading.Barrier(3, timeout=35)
    release = threading.Event()

    def hold():
        ready.wait()
        require(release.wait(8), "The two running turns did not receive a release.")

    with ThreadPoolExecutor(max_workers=2) as pool:
        running = [pool.submit(native_fixture, member_key=key, before_inference=hold)
                   for key in (primary, other)]
        try:
            ready.wait()
            for _ in range(4):
                workspace = {"workspaceId": str(uuid.uuid4())}
                response = exchange("workspace.open", **workspace, memberKey=primary)
                if response.get("opened") is True:
                    close_workspace(workspace, deadline=time.monotonic() + 10)
                require(response == {"error": "capacity"},
                        "The fixed-slot baseline did not refuse the extra offered workspace.")
        finally:
            release.set()
        count += sum(turn.result() for turn in running)
    evidence["overload"] = {"offeredByMember": [5, 1], "completed": 2, "capacityRefusals": 4}
    return count


def read_native_measurements(console, *, instrumented=True):
    prefix = b"GROGU_DISPOSABLE_NATIVE_MEASUREMENT "
    phases = {"workspace-open": 17, "sdk-ready": 17, "turn-complete": 17,
              "host-tool-request": 5, "browser-complete": 5}
    group = {"currentBytes": None, "peakBytes": None,
             "memoryBytes": dict.fromkeys(("anon", "file", "kernel", "active_file")),
             "memoryEvents": dict.fromkeys(("high", "max", "oom", "oom_kill")),
             "memoryPressureUs": dict.fromkeys(("some", "full")),
             "cpu": dict.fromkeys(("usage_usec", "nr_throttled", "throttled_usec"))}
    schema = {"guestMonotonicNs": None, "guestAvailableBytes": None,
              "session": group, "aggregate": group}

    def matches(value, shape):
        if shape is None:
            return type(value) is int and 0 <= value < 2**63
        return (type(value) is dict and value.keys() == shape.keys()
                and all(matches(value[key], child) for key, child in shape.items()))

    rows = []
    counts = dict.fromkeys(phases, 0)
    private(console, stat.S_IFREG, 0o600)
    with console.open("rb") as stream:
        for line in stream:
            require(b"GROGU_DISPOSABLE_NATIVE_MEASUREMENT_REFUSED " not in line,
                    "The guest refused a required resource sample.")
            if prefix not in line:
                continue
            require(instrumented, "The baseline emitted instrumented samples.")
            encoded = line.split(prefix, 1)[1]
            require(len(encoded) <= 1024 and len(rows) < sum(phases.values()),
                    "The disposable resource evidence was unbounded.")
            row = json.loads(encoded)
            require(type(row) is dict, "The resource sample was not a record.")
            phase = row.pop("phase", None)
            require(isinstance(phase, str) and phase in phases and matches(row, schema),
                    "The disposable resource evidence did not match the measured counters.")
            counts[phase] += 1
            rows.append({"phase": phase, **row})
    require(not instrumented or counts == phases, "The disposable resource evidence was incomplete.")
    return rows


def stream_sha256(stream):
    hasher = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024**2), b""):
        hasher.update(chunk)
    return hasher.hexdigest()


@contextmanager
def released_host_inputs(checkout, revision, backend, backend_pin):
    require(backend.is_absolute() and backend.resolve() == backend
            and re.fullmatch(r"[a-f0-9]{64}", backend_pin),
            "Pass the reviewed backend archive and its SHA256.")
    protocol = checkout / "packages/gateway-protocol/dist"
    generated = {
        "dist/protected-runtime-source/manifest.json",
        "dist/protected-runtime-source/source.bin",
        *(p.relative_to(checkout).as_posix() for p in protocol.rglob("*.mjs")),
    }
    require("packages/gateway-protocol/dist/protected.mjs" in generated,
            "Build the protected gateway protocol before the host proof.")
    runtime = json.loads((checkout / "dist/protected-runtime-source/manifest.json").read_bytes())
    require(all(f"grogu/protected/{name}.ts" in runtime["files"] for name in (
        "http", "native-turn-runner", "automations-chat", "member-scripts", "native-protected-turn",
        "member-worker-contract", "member-worker-native-session",
    )), "The compiled runtime does not cover the native Send path.")
    source_pins = {name: entry[3] for name, entry in runtime["files"].items()}
    source_pins.update(runtime["inputs"])
    manifest_name = "grogu-release.json"
    expected = generated | source_pins.keys() | {manifest_name}
    verified = set()
    manifest = None
    fd = os.open(backend, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode) and stream_sha256(stream) == backend_pin,
                "The backend archive does not match its reviewed SHA256.")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r|gz") as archive:
            for entry in archive:
                name = entry.name
                if not (name in expected
                        or name.startswith("packages/gateway-protocol/dist/") and name.endswith(".mjs")):
                    continue
                require(entry.isfile() and name not in verified,
                        "A required release artifact is linked or duplicated.")
                verified.add(name)
                with archive.extractfile(entry) as content:
                    if name == manifest_name:
                        require(entry.size <= 4096, "The backend release manifest is too large.")
                        manifest = content.read()
                    elif name in source_pins:
                        require(stream_sha256(content) == source_pins[name],
                                f"Release source differs from the compiled runtime: {name}")
                    else:
                        require(name in generated, "The backend archive contains extra protocol modules.")
                        local = checkout / name
                        require(local.is_file() and local.resolve() == local,
                                f"Missing regular release build output: {name}")
                        with local.open("rb") as built:
                            require(stream_sha256(content) == stream_sha256(built),
                                    f"Release build bytes differ: {name}")
    metadata = json.loads(manifest) if manifest is not None else None
    require(verified == expected and isinstance(metadata, dict)
            and metadata.get("kind") == "backend" and metadata.get("sourceCommit") == revision,
            "The backend archive does not contain the exact host runtime and protocol build.")
    marker = checkout / manifest_name
    with marker.open("xb") as stream:
        stream.write(manifest)
    try:
        yield
    finally:
        marker.unlink()


def host_send_fixture(node, checkout, revision, backend, backend_pin):
    require(node.is_absolute() and node.is_file() and os.access(node, os.X_OK)
            and checkout.is_absolute() and checkout.resolve() == checkout
            and re.fullmatch(r"[a-f0-9]{40}", revision),
            "Pass the reviewed Node executable, protected host checkout, and full commit.")
    build = json.loads((checkout / "dist/build-info.json").read_text())
    require(build["commit"] == revision, "The proof host build does not match its reviewed commit.")
    require(subprocess.check_output(
        ["/usr/bin/git", "rev-parse", "HEAD"], cwd=checkout, text=True, timeout=10,
    ).strip() == revision, "The proof host checkout does not match the build.")
    require(not subprocess.check_output(
        ["/usr/bin/git", "status", "--porcelain"], cwd=checkout, text=True, timeout=10,
    ).strip(), "The proof host checkout has unreviewed changes.")
    socket_path = str(Path.cwd() / ENDPOINT)
    with released_host_inputs(checkout, revision, backend, backend_pin), \
            tempfile.TemporaryDirectory(prefix="host-send-", dir=Path.cwd()) as home:
        result = subprocess.run(
            [str(node), "--import", "./scripts/tsx.mjs", "--test", "--test-reporter=tap",
             "--test-concurrency=1", "--test-timeout=90000",
             "grogu/protected/member-worker-host-send.proof.ts"],
            cwd=checkout, timeout=120, check=False, text=True,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            env={"HOME": home, "PATH": f"{node.parent}:/usr/bin:/bin:/usr/sbin:/sbin",
                 "ALCOVE_DISPOSABLE_CONTROL_SOCKET": socket_path,
                 "ALCOVE_DISPOSABLE_HOST_STATE": str(Path.cwd() / "host-send-state")},
        )
    receipts = [
        json.loads(line[2:]) for line in result.stdout.splitlines()
        if line.startswith('# {"realHostSend":true,')
    ]
    if result.returncode != 0 or len(receipts) != 1 or "using tsx" in result.stdout:
        print(result.stdout[-16_384:], file=sys.stderr)
        raise RuntimeError("The reviewed host did not settle a chat and scheduled automation through the disposable worker.")
    receipt, = receipts
    require(type(receipt.get("toolCount")) is int and receipt["toolCount"] > 1,
            "The real Send did not carry the host tool catalog.")
    require(receipt.get("scheduledResultSaved") is True,
            "The real scheduled automation did not save its result.")
    require(receipt.get("steeringSaved") is True,
            "The real chat did not save its added message.")
    require(receipt.get("workspaceFileWritten") is True,
            "The real chat did not open a saved file into the workspace.")
    require(receipt.get("pdfAnswerSaved") is True,
            "The chat did not save the answer read from its attached PDF.")
    require(receipt.get("reopenedAnswerSaved") is True
            and type(receipt.get("restoredBytes")) is int
            and receipt["restoredBytes"] > 16 * 1024**2
            and type(receipt.get("restoredChunks")) is int
            and receipt["restoredChunks"] >= 3,
            "The reopened chat did not restore more than 16 MiB in at least three accepted chunks.")
    return {"host": revision, "backendArchiveSHA256": backend_pin, **receipt}


SERVE = "serve"


def serve_until_stopped(child):
    """Candidate proof lane: keep the admitted guest up for a separate host until SIGTERM."""
    stopping = []
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, lambda _number, _frame: stopping.append(True))
    print(json.dumps({"candidateWorker": "ready", "endpoint": str(Path.cwd() / ENDPOINT)}),
          flush=True)
    while not stopping:
        require(child.poll() is None, "The disposable worker exited while serving.")
        time.sleep(0.5)
    return {"served": True}


def probe(phase, child, native_mode=None, measurements=None, host_send=None):
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        require(child.poll() is None, "The disposable worker exited before admission.")
        reply = exchange("readiness")
        if reply == {"ready": True}:
            break
        require(reply == {"error": "not-ready"}, "Unexpected cold readiness reply.")
        time.sleep(0.25)
    else:
        raise RuntimeError("The disposable worker did not reach boot-authenticated readiness.")
    if phase == "old" and (host_send is not None or native_mode is not None):
        return 0
    expected = {"ready": True} if phase == "next" else {"error": "not-ready"}
    if phase == "next":
        native = exchange("readiness.native")
        require(all(native.pop(key, True) is True
                    for key in ("sdkCache", "memoryAdmission", "warmAdmission", "residentAdmission",
                                "contextTiers"))
                and native.get("ready") is True
                and native == expected,
                "The replacement boot did not admit native job networking.")
        if host_send == SERVE:
            return serve_until_stopped(child)
        if host_send is not None:
            return host_send_fixture(*host_send)
        if measurements is not None:
            return native_measurement_fixture(measurements)
        if native_mode == "native":
            return native_fixture()
        if native_mode in ("member-files", "protected-process"):
            return native_fixture(scenario=native_mode)
    require(exchange("readiness.orchestration") == expected,
            "The boot did not advertise the expected orchestration capability.")
    if phase == "old":
        return 0

    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    require(exchange("workspace.open", **workspace, memberKey=str(uuid.uuid4())).get("opened") is True,
            "The disposable workspace was not admitted.")
    sequence = 0
    try:
        require(exchange("orchestration.start", **job) == {"accepted": True},
                "The fixed Copilot job was not admitted.")
        deadline = time.monotonic() + 60
        text = ""
        while time.monotonic() < deadline:
            reply = exchange("orchestration.exchange", **job, afterSequence=sequence)
            if reply == {"complete": False}:
                time.sleep(0.05)
            elif reply == {"complete": True}:
                require(sequence > 0 and text == "Worker complete.", "Unexpected Copilot stream.")
                break
            elif set(reply) == {"error"}:
                raise RuntimeError(f"The fixed Copilot job was refused: {reply['error']}.")
            else:
                event = reply.get("event")
                require(set(reply) == {"event"} and isinstance(event, dict)
                        and set(event) == {"sequence", "text"}
                        and type(event["sequence"]) is int and event["sequence"] == sequence + 1
                        and isinstance(event["text"], str) and 0 < len(event["text"].encode()) <= 512,
                        "A Copilot event was unbound, unbounded, or out of order.")
                sequence += 1
                text += event["text"]
        else:
            raise RuntimeError("The fixed Copilot job did not settle.")
    finally:
        close_workspace(workspace)
    return sequence


def stop_boot(child):
    if child.poll() is None:
        child.terminate()
    try:
        exit_code = child.wait(timeout=35)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("Native shutdown was not confirmed; retain the proof disk.") from error
    marker = child.stdout.readline(128)
    clean = marker == b"Disposable guest shut down cleanly.\n"
    require(clean or marker == b"Disposable VM stopped.\n",
            "Native shutdown was not confirmed; retain the proof disk.")
    return exit_code, clean


def run_boot(stage, launcher, phase, native_mode=None, measurements=None, disk_identity=None,
             host_send=None, mount_member_files=False):
    qualification.require_isolated_operator()
    qualification.require_live_health()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(ENDPOINT)
        listener.listen(4)
        try:
            args = [str(launcher), str(stage), str(launcher.parent), phase, str(listener.fileno())]
            if phase == "old" and (host_send is not None or native_mode is not None):
                args.append("--previous-owner-media")
            if disk_identity is not None:
                args.extend(["--retained-disk", *map(str, disk_identity)])
            if mount_member_files and phase == "next":
                args.append("--host-send-member-files" if host_send not in (None, SERVE) else "--member-files")
            child = subprocess.Popen(
                args,
                pass_fds=(listener.fileno(), *qualification.inherited_lease(Path(stage))),
                stdout=subprocess.PIPE,
            )
            with child.stdout, qualification.watch_candidate(child) as failures:
                try:
                    try:
                        ready, _, _ = select.select([child.stdout], [], [], 90)
                        require(ready and child.stdout.readline(128) ==
                                b"Disposable native control listener started.\n",
                                "The disposable control listener did not start.")
                        result = probe(phase, child, native_mode, measurements, host_send)
                    except BaseException:
                        exit_code, _ = stop_boot(child)
                        if exit_code != 143:
                            print(f"The disposable VM stopped after a failure (exit {exit_code}).",
                                  file=sys.stderr)
                        raise
                    exit_code, clean = stop_boot(child)
                except (OSError, ValueError, RuntimeError) as error:
                    if failures:
                        raise RuntimeError(f"Qualification aborted: {failures[0]} {error}") from error
                    raise
            require(not failures, f"Qualification aborted: {''.join(failures)}")
            qualification.require_live_health()
            require(exit_code == 143,
                    f"The disposable VM stopped, but the native proof failed (exit {exit_code}).")
            require(clean, "The disposable VM stopped without a clean guest shutdown.")
            if measurements is not None:
                measurements["shutdownExitCode"] = exit_code
            return result
        finally:
            Path(ENDPOINT).unlink()


def admit_stage(stage):
    require(sys.platform == "darwin" and os.getuid() != 0 and os.getuid() == os.geteuid()
            and stage.is_absolute() and stage.resolve() == stage, "Use a private native proof stage.")
    private(stage, stat.S_IFDIR, 0o700)
    os.umask(0o077)
    os.chdir(stage)


def disk_identity(disk):
    info = private(disk, stat.S_IFREG, 0o600)
    return info.st_dev, info.st_ino, info.st_size


def native_measurement_image(control):
    manifest = subprocess.check_output(
        ["/usr/bin/tar", "-xOf", str(control), "manifest.json"], timeout=15,
    )
    require(len(manifest) <= 4096, "The measured control manifest exceeds its byte bound.")
    record = json.loads(manifest)
    image = record["imageDigest"]
    archive = record["files"]["inputs.tar"]["sha256"]
    require(record["kind"] == "member-worker-service-v1" and record["operation"] == "service"
            and re.fullmatch(r"sha256:[0-9a-f]{64}", image) and re.fullmatch(r"[0-9a-f]{64}", archive),
            "The measured control does not identify an exact service OCI.")
    return {"digest": image, "archiveSHA256": archive}


def native_measurement_pair(stage, baseline, baseline_pin, measured, measured_pin, reviewed_disk):
    admit_stage(stage)
    run = Path("run")
    disk = run / "disk.img"
    private(run, stat.S_IFDIR, 0o700)
    require(disk_identity(disk) == reviewed_disk,
            "The retained disk does not match its reviewed identity.")
    first, baseline_pins = admit(baseline, baseline_pin)
    second, measured_pins = admit(measured, measured_pin)
    require(baseline_pins["worker"] == measured_pins["worker"]
            and baseline_pins["old"] == measured_pins["old"]
            and baseline_pins["next"]["seed.iso"] != measured_pins["next"]["seed.iso"]
            and all(baseline_pins["next"][name] == measured_pins["next"][name]
                    for name in MEDIA if name != "seed.iso"),
            "The measured boot must differ only by its next seed.")
    console = Path("next-console.log")
    require(not os.path.lexists(console) and not os.path.lexists(ENDPOINT),
            "Keep custody until the prior proof console and socket are reconciled.")
    evidence = {
        "disk": dict(zip(("device", "inode", "size"), reviewed_disk)),
        "comparison": "sequential-retained-disk-observations",
        "image": native_measurement_image(measured / "next/control.iso"),
    }
    for phase, launcher, pin in (("baseline", first, baseline_pin), ("measure", second, measured_pin)):
        result = {"manifestSha256": pin}
        result["events"] = run_boot(
            stage, launcher, "next", measurements=result, disk_identity=reviewed_disk)
        require(disk_identity(disk) == reviewed_disk,
                "The native measurement changed its retained disk identity.")
        samples = read_native_measurements(console, instrumented=phase == "measure")
        if phase == "measure":
            result["resources"] = samples
            result["memory"] = {}
            for group in ("session", "aggregate"):
                readings = [row[group] for row in samples]
                result["memory"][group] = {
                    "peakBytes": max(row["peakBytes"] for row in readings),
                    "sampledAnonPeakBytes": max(row["memoryBytes"]["anon"] for row in readings),
                    "sampledWorkingSetPeakBytes": max(
                        sum(row["memoryBytes"][key] for key in ("anon", "kernel", "active_file"))
                        for row in readings
                    ),
                    "memoryEventsMax": {
                        key: max(row["memoryEvents"][key] for row in readings)
                        for key in ("high", "max", "oom", "oom_kill")
                    },
                    "memoryPressureMaxUs": {
                        key: max(row["memoryPressureUs"][key] for row in readings)
                        for key in ("some", "full")
                    },
                }
        console.unlink()
        evidence[phase] = result
    print(json.dumps({"nativeMeasurement": evidence}))


def main(stage, inputs, pin, native_mode=None, host_send=None, serve_member_files=False):
    admit_stage(stage)
    launcher, _ = admit(inputs, pin, sealed_worker_media=host_send is not None,
                        serve=host_send == SERVE)
    run = Path("run")
    disk = run / "disk.img"
    run.mkdir(mode=0o700)
    host_send_files = host_send not in (None, SERVE)
    mount_member_files = host_send_files or serve_member_files or native_mode in ("member-files", "protected-process")
    if mount_member_files:
        files_state = Path("host-send-state") if host_send_files else Path(".")
        if host_send_files:
            files_state.mkdir(mode=0o700)
        share = files_state / "member-files"
        share.mkdir(mode=0o700)
        share.chmod(0o750)
    run_boot(stage, launcher, "old", native_mode, host_send=host_send)
    old = private(disk, stat.S_IFREG, 0o600)
    result = run_boot(stage, launcher, "next", native_mode, host_send=host_send,
                      mount_member_files=mount_member_files)
    new = private(disk, stat.S_IFREG, 0o600)
    require((old.st_dev, old.st_ino, old.st_size) == (new.st_dev, new.st_ino, 8 * 1024**3)
            and new.st_size == 64 * 1024**3,
            "The replacement did not grow the original disposable disk.")
    receipt = {
        "oldBoot": True, "sameDisk": True, "diskRemoved": True,
        "diskBefore": {"logicalBytes": old.st_size, "hostAllocatedBytes": old.st_blocks * 512},
        "diskAfter": {"logicalBytes": new.st_size, "hostAllocatedBytes": new.st_blocks * 512},
    }
    if host_send == SERVE:
        receipt["candidateServe"] = {**result, "workerMediaSeal": pin}
        if serve_member_files:
            receipt["candidateServe"]["memberFiles"] = True
    else:
        receipt.update({"events": result} if host_send is None else {
            "nativeHostSend": {**result, "workerMediaSeal": pin},
        })
    disk.unlink()
    run.rmdir()
    for phase in ("old", "next"):
        Path(f"{phase}-console.log").unlink()
    if native_mode in ("member-files", "protected-process"):
        receipt["nativeMemberFiles"] = True
    if native_mode == "protected-process":
        receipt["nativeProtectedProcess"] = True
    if native_mode == "native":
        receipt["ownerCopilot"] = True
        receipt["nativeSparkyExchange"] = True
    print(json.dumps(receipt))


if __name__ == "__main__":
    def interrupt(_number, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    try:
        modes = {
            "--owner-copilot-native": "native",
            "--native-member-files": "member-files",
            "--native-protected-process": "protected-process",
        }
        if len(sys.argv) == 10 and sys.argv[4] == "--native-measurement-pair":
            require(all(re.fullmatch(r"[1-9][0-9]{0,19}", part) for part in sys.argv[7:]),
                    "Pass the reviewed device, inode and size of the retained disk.")
            native_measurement_pair(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                                    Path(sys.argv[5]), sys.argv[6], tuple(map(int, sys.argv[7:])))
        elif sys.argv[4:] in (["--serve"], ["--serve", "--member-files"]):
            main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], host_send=SERVE,
                 serve_member_files=len(sys.argv) == 6)
        elif len(sys.argv) == 10 and sys.argv[4] == "--native-host-send":
            main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                 host_send=(Path(sys.argv[5]), Path(sys.argv[6]), sys.argv[7],
                            Path(sys.argv[8]), sys.argv[9]))
        else:
            require(len(sys.argv) == 4 or (len(sys.argv) == 5 and sys.argv[4] in modes),
                    "Usage: member-worker-retained-proof.py /private/stage /reviewed/inputs PIN_SHA "
                    "[--owner-copilot-native|--native-member-files|--native-protected-process"
                    "|--serve [--member-files]|--native-host-send /path/to/node /reviewed/host HOST_SHA /reviewed/backend.tgz BACKEND_SHA"
                    "|--native-measurement-pair /reviewed/measured PIN_SHA "
                    "DEVICE INODE SIZE]")
            main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                 modes[sys.argv[4]] if len(sys.argv) == 5 else None)
    except KeyboardInterrupt:
        sys.exit("Disposable proof interrupted; retain the run directory for reconciliation.")
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Disposable retained-disk proof failed: {error}")
