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
import pwd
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


VERSION = "member-worker-private-v1"
MEDIA = {
    "kernel": 128 * 1024**2, "initrd": 256 * 1024**2,
    "seed.iso": 16 * 1024**2, "control.iso": 1024**3,
}
ENDPOINT = "control.sock"
OWNER_MODEL = "owner-proof"
OWNER_PROMPT = "Use this exact disposable worker proof request."
OWNER_REPLY = "From the disposable worker."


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


def admit(inputs, expected, sealed_worker_media=False):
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
    initrd = (pins["old"]["initrd"], pins["next"]["initrd"])
    require(pins["old"]["kernel"] == pins["next"]["kernel"]
            and (initrd[0] == initrd[1] or initrd == installer.ROOT_CHECK_INITRD_TRANSITION)
            and pins["old"]["seed.iso"] != pins["next"]["seed.iso"]
            and pins["old"]["control.iso"] != pins["next"]["control.iso"],
            "The proof must change both media and keep the admitted boot inputs or initrd transition.")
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
        if op == "native.exchange":
            limit = 96 * 1024
        elif op == "owner.inference" and fields["action"]["phase"] == "poll":
            limit = 66 * 1024
        else:
            limit = 4096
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


def owner_fixture(web_search=False, member_research=False):
    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    require(exchange("workspace.open", **workspace, memberKey=str(uuid.uuid4())) == {"opened": True},
            "The disposable owner workspace was not admitted.")

    def inference(phase, **fields):
        return exchange("owner.inference", **job, action={"phase": phase, **fields})

    deadline = time.monotonic() + 60

    def read_request():
        request = bytearray()
        total = None
        while time.monotonic() < deadline:
            reply = inference("poll")
            if reply == {"pending": True} and not request:
                time.sleep(0.05)
                continue
            require(set(reply) == {"offset", "totalBytes", "data"}
                    and reply["offset"] == len(request)
                    and type(reply["totalBytes"]) is int and 0 < reply["totalBytes"] <= 96 * 1024
                    and (total is None or total == reply["totalBytes"]),
                    "The disposable SDK request was refused or unbound.")
            total = reply["totalBytes"]
            data = base64.b64decode(reply["data"], validate=True)
            require(0 < len(data) <= min(48 * 1024, total - len(request)),
                    "The disposable SDK request chunk was unbounded.")
            request.extend(data)
            if len(request) == total:
                break
        else:
            raise RuntimeError("The disposable SDK did not request inference.")
        return json.loads(request)

    def respond(stream, disposition):
        require(inference("status", status=200) == {"accepted": True}
                and inference("data", data=base64.b64encode(stream.encode()).decode("ascii"))
                == {"accepted": True} and inference(disposition) == {"accepted": True},
                "The disposable SDK refused the fixed inference response.")

    def completion(frames):
        return "".join(
            "data: " + json.dumps({"id": OWNER_MODEL, "object": "chat.completion.chunk",
                                  "created": 1, "model": OWNER_MODEL, **frame}) + "\n\n"
            for frame in frames
        ) + "data: [DONE]\n\n"

    fetch_url = "https://example.test/"
    research_tools = [
        {"name": name, "description": f"Disposable {name}",
         "parameters": {"type": "object", "properties": properties}}
        for name, properties in (
            ("notification_decision", {"notify": {"type": "boolean"}}),
            ("next_check", {"delayMs": {"type": "integer"}}),
            ("research_topics", {"action": {"type": "string"}}),
            ("sessions_send", {"message": {"type": "string"}}),
            ("member_context", {"action": {"type": "string"}}),
            ("web_fetch", {"url": {"type": "string"}}),
        )
    ] if member_research else []
    try:
        require(exchange("owner.start", **job, model=OWNER_MODEL, prompt=OWNER_PROMPT,
                         **({"webSearch": True} if web_search else {}),
                         **({"automationTools": research_tools} if member_research else {}))
                == {"accepted": True}, "The disposable owner job was not admitted.")
        body = read_request()
        users = [item["content"] for item in body["messages"] if item["role"] == "user"]
        require(body["model"] == OWNER_MODEL and body["stream"] is True
                and users and isinstance(users[-1], str) and OWNER_PROMPT in users[-1],
                "The disposable SDK changed the proof model or prompt.")
        require(exchange("workspace.output", **job, offset=0, limit=1024)
                == {"data": "", "totalBytes": 0, "eof": False},
                "The pending owner job lost its live output boundary.")
        expected_tools = ["web_search"] if web_search else [tool["name"] for tool in research_tools]
        require([item["function"]["name"] for item in body.get("tools", [])] == expected_tools,
                "The disposable SDK did not negotiate the expected tools.")

        expected_usage = [(17, 4)]
        if web_search or member_research:
            call_id = "call_retained_weather"
            tool_name = "web_fetch" if member_research else "web_search"
            arguments = {"url": fetch_url} if member_research else {"query": "synthetic weather"}
            search_result = "Fixed result from the disposable host."
            respond(completion((
                {"choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [
                    {"index": 0, "id": call_id, "type": "function", "function": {
                        "name": tool_name, "arguments": json.dumps(arguments),
                    }},
                ]}, "finish_reason": None}]},
                {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
                {"choices": [], "usage": {"prompt_tokens": 11, "completion_tokens": 3,
                                           "total_tokens": 14}},
            )), "continue")
            expected_usage.insert(0, (11, 3))
            require(read_request() == {
                "type": "alcove.tool", "id": call_id, "name": tool_name,
                "arguments": arguments,
            }, "The disposable SDK did not send the exact web call through the job socket.")
            respond("data: " + json.dumps({
                "resultType": "success", "textResultForLlm": search_result,
            }) + "\n\n", "continue")
            follow_up = read_request()
            last = follow_up["messages"][-1]
            require(follow_up["model"] == OWNER_MODEL and follow_up["stream"] is True
                    and last["role"] == "tool" and last["tool_call_id"] == call_id
                    and search_result in json.dumps(last["content"]),
                    "The disposable SDK did not feed the fixed host result into its next request.")

        respond(completion((
            {"choices": [{"index": 0, "delta": {"role": "assistant", "content": OWNER_REPLY},
                          "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 17, "completion_tokens": 4,
                                       "total_tokens": 21}},
        )), "finish")

        output = bytearray()
        while time.monotonic() < deadline:
            reply = exchange("workspace.output", **job, offset=len(output), limit=1024)
            require(set(reply) == {"data", "totalBytes", "eof"}
                    and type(reply["totalBytes"]) is int and type(reply["eof"]) is bool,
                    "The disposable SDK output was refused or unbound.")
            data = base64.b64decode(reply["data"], validate=True)
            output.extend(data)
            require(len(data) <= 1024 and len(output) <= reply["totalBytes"] <= 64 * 1024,
                    "The disposable SDK output was unbounded.")
            if reply["eof"]:
                require(len(output) == reply["totalBytes"] and output.endswith(b"\n"),
                        "The disposable SDK output was incomplete.")
                break
            if not data:
                time.sleep(0.05)
        else:
            raise RuntimeError("The disposable owner job did not settle.")
        events = [json.loads(line) for line in output.splitlines()]
        require(events and events[-1] == {"type": "complete", "text": OWNER_REPLY}
                and all(event["type"] in ("delta", "usage") for event in events[:-1])
                and "".join(event["text"] for event in events if event["type"] == "delta")
                == OWNER_REPLY
                and [(event.get("inputTokens"), event.get("outputTokens"))
                     for event in events if event["type"] == "usage"] == expected_usage,
                "The disposable SDK lost ordered text, usage, or completion.")
        status = exchange("workspace.status", **job)
        require(status.get("state") == "exited" and status.get("executionSettled") is True
                and status.get("exitCode") == 0 and status.get("textBytes") == len(output)
                and status.get("textTruncated") is False,
                "The disposable owner job did not exit cleanly.")
        return len(events)
    finally:
        close_workspace(workspace)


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
    require(scenario in ("plain", "host-tool", "browser", "member-files"),
            "Unknown native fixture scenario.")
    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    binding = {}
    chat_directory = None
    if scenario == "member-files":
        profile_id, chat_id = str(uuid.uuid4()), str(uuid.uuid4())
        binding["chatWorkspace"] = {"profileId": profile_id, "chatId": chat_id}
        chat_directory = Path("member-files/members") / profile_id / "chats" / chat_id
        chat_directory.mkdir(mode=0o700, parents=True)
    turn_id = str(uuid.uuid4())
    model = f"sparky/{OWNER_MODEL}"
    expected_text = f"{OWNER_REPLY} {uuid.uuid4()}"
    started = time.monotonic_ns()
    require(exchange("workspace.open", **workspace, memberKey=member_key or str(uuid.uuid4()))
            == {"opened": True},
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
                       "github": None, "sparky": {"model": OWNER_MODEL}})
        ready_timings = native_ready_timings(ready)
        reasoning = {"streamReasoning": True} if ready.get("streamReasoning") is True else {}
        frames = []
        activities = {}

        def next_event():
            return frames.pop(0) if frames else event()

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
                require(set(part) == {"type", "turnId", "requestId", "data", "last"}
                        and part["type"] == "sparkyRequest" and part["turnId"] == turn_id
                        and part["requestId"] == request_id and type(part["last"]) is bool,
                        "The disposable native inference request changed binding.")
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
                "model": OWNER_MODEL, "choices": [{"index": 0, "delta": part, "finish_reason": reason}],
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

        def answer_tool(request_id, body, name, call_id, args):
            tools = [tool["function"]["name"] for tool in body.get("tools", ())
                     if tool.get("type") == "function" and tool["function"]["name"].endswith(name)]
            require(len(tools) == 1, "The SDK did not expose one exact proof tool.")
            answer(request_id, {"role": "assistant", "tool_calls": [
                {"index": 0, "id": call_id, "type": "function",
                 "function": {"name": tools[0], "arguments": json.dumps(args)}},
            ]}, "tool_calls")

        tools = [{"name": "host_fixture_tool", "description": "Read a synthetic host value.",
                  "parameters": {"type": "object", "additionalProperties": False}}]
        sent = time.monotonic_ns()
        request_id, body = request_body(event({
            "type": "turn", "turnId": turn_id, "model": model, "prompt": OWNER_PROMPT,
            "tools": tools if scenario == "host-tool" else [], **reasoning,
        }))
        require(body["model"] == OWNER_MODEL and body["stream"] is True
                and any(item["role"] == "user" and isinstance(item["content"], str)
                        and OWNER_PROMPT in item["content"] for item in body["messages"]),
                "The disposable native SDK changed the proof model or prompt.")

        if scenario == "host-tool":
            answer_tool(request_id, body, "tool_search_tool", "host-search",
                        {"query": "host_fixture_tool", "limit": 1})
            request_id, body = request_body()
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
            if any(tool.get("type") == "function"
                   and tool["function"]["name"] == "open_alcove_browser"
                   for tool in body.get("tools", ())):
                answer_tool(request_id, body, "open_alcove_browser", "browser-start-call", {})
                request_id, body = request_body()
            value = str(uuid.uuid4())
            answer_tool(request_id, body, "browser_navigate", "browser-proof-call",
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
            for name, values, content in (
                ("create", {"path": path, "file_text": original}, None),
                ("edit", {"path": path, "old_str": original, "new_str": edited}, None),
                ("view", {"path": path}, edited),
                ("glob", {"pattern": "*.txt", "paths": "."}, path),
                ("grep", {"pattern": edited, "paths": ".", "output_mode": "files_with_matches"},
                 path),
                ("bash", {"command": "test \"$PWD\" = /work && mv sdk-proof.txt sdk-renamed.txt "
                                     "&& printf '\\nshell-edit\\n' >> sdk-renamed.txt "
                                     "&& printf 'printf \"sdk-script-ran\\\\n\"\\n' > sdk-proof.sh "
                                     "&& bash ./sdk-proof.sh",
                          "description": "Run a synthetic workspace script", "mode": "sync"},
                 "sdk-script-ran"),
            ):
                schema = next((tool["function"] for tool in body.get("tools", ())
                               if tool.get("type") == "function" and tool["function"]["name"] == name), None)
                require(schema is not None, f"The SDK did not expose {name}.")
                parameters = schema["parameters"]
                require(set(parameters.get("required", ())) <= values.keys()
                        and values.keys() <= parameters["properties"].keys(),
                        f"The SDK {name} tool requires different proof arguments.")
                call_id = "workspace-proof-" + name
                answer_tool(request_id, body, name, call_id, values)
                request_id, body = request_body()
                require(activities.get(call_id) == [(name, "running"), (name, "done")]
                        and any(item.get("role") == "tool" and item.get("tool_call_id") == call_id
                                and (content is None or content in str(item.get("content")))
                                for item in body["messages"]),
                        f"The SDK did not confirm the {name} operation.")
            require({item.name for item in chat_directory.iterdir()}
                    == {"sdk-renamed.txt", "sdk-proof.sh"}
                    and (chat_directory / "sdk-renamed.txt").read_text().splitlines()
                    == [edited, "shell-edit"]
                    and "sdk-script-ran" in (chat_directory / "sdk-proof.sh").read_text(),
                    "The host share did not contain only the exact SDK edits and script.")

        if before_inference is not None:
            before_inference()
        answer(request_id, {"role": "assistant", "content": expected_text}, "stop")

        text = ""
        count = 0
        first = None
        sdk_first_text = None
        while True:
            frame = next_event()
            count += 1
            require(frame.get("turnId") == turn_id and frame.get("type") in ("delta", "usage", "complete"),
                    "The disposable native reply was refused, unexpected or unbound.")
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
            text_keys = set(frame) - ({"sdkFirstTextMs"} if frame["type"] == "delta" else set())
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
                if response == {"opened": True}:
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
             "memoryBytes": dict.fromkeys(("anon", "file", "kernel")),
             "memoryEvents": dict.fromkeys(("high", "max", "oom", "oom_kill")),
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
def released_host_inputs(checkout, revision, backend, backend_pin, compaction=False):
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
    native_send_modules = (
        "http", "native-turn-runner", "automations-chat", "member-scripts", "native-protected-turn",
        "member-worker-contract", "member-worker-native-session",
    )
    compaction_modules = ("maintain-chat-journal", "maintain-member", "sdk-journal-storage")
    require(all(f"grogu/protected/{name}.ts" in runtime["files"] for name in (
        *native_send_modules, *(compaction_modules if compaction else ()),
    )), "The compiled runtime does not cover the requested native proof.")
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


def host_send_fixture(node, checkout, revision, backend, backend_pin, compaction_settings=None):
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
    compaction = compaction_settings is not None
    proof = ("member-worker-journal-compaction.proof.ts" if compaction
             else "member-worker-host-send.proof.ts")
    marker = 'realLunaCompaction' if compaction else 'realHostSend'
    limit = 240 if compaction else 90
    with released_host_inputs(checkout, revision, backend, backend_pin, compaction), \
            tempfile.TemporaryDirectory(prefix="host-send-", dir=Path.cwd()) as home:
        result = subprocess.run(
            [str(node), *(["--experimental-test-module-mocks"] if compaction else []),
             "--import", "./scripts/tsx.mjs", "--test", "--test-reporter=tap",
             "--test-concurrency=1", f"--test-timeout={limit * 1000}", f"grogu/protected/{proof}"],
            cwd=checkout, timeout=limit + 30, check=False, text=True,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            env={"HOME": home, "PATH": f"{node.parent}:/usr/bin:/bin:/usr/sbin:/sbin",
                 "ALCOVE_DISPOSABLE_CONTROL_SOCKET": socket_path,
                 **({"ALCOVE_PROOF_RUNTIME_SETTINGS": str(compaction_settings)} if compaction else {})},
        )
    receipts = [
        json.loads(line[2:]) for line in result.stdout.splitlines()
        if line.startswith(f'# {{"{marker}":true,')
    ]
    if result.returncode != 0 or len(receipts) != 1 or "using tsx" in result.stdout:
        if not compaction:
            print(result.stdout[-16_384:], file=sys.stderr)
        raise RuntimeError(f"The reviewed disposable proof failed ({marker}).")
    receipt, = receipts
    if compaction:
        require(receipt == {"realLunaCompaction": True, "sparkyFixtureStatus": 503,
                            "primaryWorkerSettled": True, "encryptedReadback": True,
                            "generations": 1, "messages": 48},
                "The compaction receipt did not prove fallback and exact encrypted readback.")
        return {"host": revision, "backendArchiveSHA256": backend_pin, **receipt}
    require(type(receipt.get("toolCount")) is int and receipt["toolCount"] > 1,
            "The real Send did not carry the host tool catalog.")
    return {"host": revision, "backendArchiveSHA256": backend_pin, **receipt}


def probe(phase, child, owner_copilot=False, measurements=None, host_send=None):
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
    if phase == "old" and host_send is not None:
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
        if host_send is not None:
            return host_send_fixture(*host_send)
        if measurements is not None:
            return native_measurement_fixture(measurements)
        if owner_copilot == "native":
            return native_fixture()
        if owner_copilot == "member-files":
            return native_fixture(scenario="member-files")
    if owner_copilot:
        owner_ready = {"ready": True} if owner_copilot in (
            "search", "research", "native", "native-baseline", "native-measure",
        ) else expected
        require(exchange("readiness.owner") == owner_ready,
                "The boot did not advertise the expected owner capability.")
        if owner_copilot == "research":
            require(exchange("readiness.ownerFetch") == expected,
                    "The boot did not advertise the expected host fetch capability.")
        if owner_ready == {"ready": True}:
            return owner_fixture(web_search=owner_copilot == "search" and phase == "next",
                                 member_research=owner_copilot == "research" and phase == "next")
        require(exchange("owner.start", workspaceId=str(uuid.uuid4()), jobId=str(uuid.uuid4()),
                         model=OWNER_MODEL, prompt=OWNER_PROMPT) == expected,
                "The legacy worker did not refuse owner execution.")
        return 0
    require(exchange("readiness.orchestration") == expected,
            "The boot did not advertise the expected orchestration capability.")
    if phase == "old":
        return 0

    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    require(exchange("workspace.open", **workspace, memberKey=str(uuid.uuid4())) == {"opened": True},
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


class NativeShutdownUnconfirmed(RuntimeError):
    pass


def stop_boot(child):
    try:
        if child.poll() is None:
            child.terminate()
        exit_code = child.wait(timeout=35)
        confirmed = child.stdout.readline(128) == b"Disposable VM stopped.\n"
    except (OSError, subprocess.TimeoutExpired, KeyboardInterrupt) as error:
        raise NativeShutdownUnconfirmed(
            "Native shutdown was not confirmed; retain the proof disk.") from error
    if not confirmed:
        raise NativeShutdownUnconfirmed("Native shutdown was not confirmed; retain the proof disk.")
    return exit_code


def run_boot(stage, launcher, phase, owner_copilot=False, measurements=None, disk_identity=None,
             host_send=None):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(ENDPOINT)
        listener.listen(4)
        try:
            args = [str(launcher), str(stage), str(launcher.parent), phase, str(listener.fileno())]
            if phase == "old" and (host_send is not None or owner_copilot in (
                "search", "research", "native", "native-baseline", "native-measure",
            )):
                args.append("--previous-owner-media")
            if disk_identity is not None:
                args.extend(["--retained-disk", *map(str, disk_identity)])
            if owner_copilot == "member-files" and phase == "next":
                args.append("--member-files")
            child = subprocess.Popen(
                args,
                pass_fds=(listener.fileno(),), stdout=subprocess.PIPE,
            )
            with child.stdout:
                try:
                    ready, _, _ = select.select([child.stdout], [], [], 90)
                    require(ready and child.stdout.readline(128) ==
                            b"Disposable native control listener started.\n",
                            "The disposable control listener did not start.")
                    result = probe(phase, child, owner_copilot, measurements, host_send)
                except (NativeShutdownUnconfirmed, KeyboardInterrupt):
                    raise
                except Exception:
                    exit_code = stop_boot(child)
                    if exit_code != 143:
                        print(f"The disposable VM stopped after a failure (exit {exit_code}).",
                              file=sys.stderr)
                    raise
                exit_code = stop_boot(child)
                require(exit_code == 143,
                        f"The disposable VM stopped, but the native proof failed (exit {exit_code}).")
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
            stage, launcher, "next", f"native-{phase}", result, reviewed_disk)
        require(disk_identity(disk) == reviewed_disk,
                "The native measurement changed its retained disk identity.")
        samples = read_native_measurements(console, instrumented=phase == "measure")
        if phase == "measure":
            result["resources"] = samples
        console.unlink()
        evidence[phase] = result
    print(json.dumps({"nativeMeasurement": evidence}))


def main(stage, inputs, pin, owner_copilot=False, host_send=None):
    admit_stage(stage)
    compaction_settings = host_send[5] if host_send is not None and len(host_send) == 6 else None
    if compaction_settings is not None:
        require(pwd.getpwuid(os.getuid()).pw_name == "groguProtected",
                "Run the credentialed proof as groguProtected.")
        require(compaction_settings.is_absolute() and compaction_settings.resolve() == compaction_settings
                and compaction_settings.is_file(), "Pass the canonical installed runtime settings.")
        require(not any(Path(f"{phase}-console.log").exists() for phase in ("old", "next")),
                "Use a fresh private stage for compaction.")
    launcher, _ = admit(inputs, pin, sealed_worker_media=host_send is not None)
    run = Path("run")
    disk = run / "disk.img"
    run.mkdir(mode=0o700)
    if owner_copilot == "member-files":
        Path("member-files").mkdir(mode=0o700)
    try:
        old_count = run_boot(stage, launcher, "old", owner_copilot, host_send=host_send)
        require((old_count > 0) if owner_copilot in ("search", "research", "native")
                else (old_count == 0), "The previous guest did not prove its expected Copilot route.")
        old = disk_identity(disk)
        result = run_boot(stage, launcher, "next", owner_copilot, host_send=host_send)
        require(disk_identity(disk) == old,
                "The replacement did not boot on the original disposable disk.")
    except BaseException:
        if compaction_settings is not None:
            disk.unlink(missing_ok=True)
            run.rmdir()
            for phase in ("old", "next"):
                Path(f"{phase}-console.log").unlink(missing_ok=True)
        raise
    receipt = {"oldBoot": True, "sameDisk": True, "diskRemoved": True}
    if host_send is None:
        receipt["events"] = result
    else:
        key = "nativeJournalCompaction" if result.get("realLunaCompaction") else "nativeHostSend"
        receipt[key] = {**result, "workerMediaSeal": pin}
    disk.unlink()
    run.rmdir()
    for phase in ("old", "next"):
        Path(f"{phase}-console.log").unlink()
    if owner_copilot == "member-files":
        receipt["nativeMemberFiles"] = True
    elif owner_copilot:
        receipt["ownerCopilot"] = True
    if owner_copilot == "search":
        receipt["oldOwnerEvents"] = old_count
        receipt["ownerWebSearch"] = True
    if owner_copilot == "research":
        receipt["oldOwnerEvents"] = old_count
        receipt["ownerMemberResearchTools"] = True
    if owner_copilot == "native":
        receipt["oldOwnerEvents"] = old_count
        receipt["nativeSparkyExchange"] = True
    print(json.dumps(receipt))


if __name__ == "__main__":
    def interrupt(_number, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    try:
        modes = {
            "--owner-copilot": True,
            "--owner-copilot-search": "search",
            "--owner-copilot-research": "research",
            "--owner-copilot-native": "native",
            "--native-member-files": "member-files",
        }
        if len(sys.argv) == 10 and sys.argv[4] == "--native-measurement-pair":
            require(all(re.fullmatch(r"[1-9][0-9]{0,19}", part) for part in sys.argv[7:]),
                    "Pass the reviewed device, inode and size of the retained disk.")
            native_measurement_pair(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                                    Path(sys.argv[5]), sys.argv[6], tuple(map(int, sys.argv[7:])))
        elif len(sys.argv) == 10 and sys.argv[4] == "--native-host-send":
            main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                 host_send=(Path(sys.argv[5]), Path(sys.argv[6]), sys.argv[7],
                            Path(sys.argv[8]), sys.argv[9]))
        elif len(sys.argv) == 11 and sys.argv[4] == "--native-journal-compaction":
            main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                 host_send=(Path(sys.argv[5]), Path(sys.argv[6]), sys.argv[7],
                            Path(sys.argv[8]), sys.argv[9], Path(sys.argv[10])))
        else:
            require(len(sys.argv) == 4 or (len(sys.argv) == 5 and sys.argv[4] in modes),
                    "Usage: member-worker-retained-proof.py /private/stage /reviewed/inputs PIN_SHA "
                    "[--owner-copilot|--owner-copilot-search|--owner-copilot-research"
                    "|--owner-copilot-native|--native-member-files"
                    "|--native-host-send /path/to/node /reviewed/host HOST_SHA /reviewed/backend.tgz BACKEND_SHA"
                    "|--native-journal-compaction /path/to/node /reviewed/host HOST_SHA "
                    "/reviewed/backend.tgz BACKEND_SHA /installed/protected.json"
                    "|--native-measurement-pair /reviewed/measured PIN_SHA "
                    "DEVICE INODE SIZE]")
            main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3],
                 modes[sys.argv[4]] if len(sys.argv) == 5 else False)
    except KeyboardInterrupt:
        sys.exit("Disposable proof interrupted; retain the run directory for reconciliation.")
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Disposable retained-disk proof failed: {error}")
