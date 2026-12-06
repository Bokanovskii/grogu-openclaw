"""Boot admitted old and new guest media on one disposable disk. Never run as root."""

import base64
import hashlib
import importlib.util
import json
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
import time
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


def admit(inputs, expected):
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
        limits = {**MEDIA, "root.img": 6 * 1024**3} if phase == "old" else MEDIA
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
    return launcher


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


def native_fixture():
    workspace = {"workspaceId": str(uuid.uuid4())}
    job = {**workspace, "jobId": str(uuid.uuid4())}
    turn_id = str(uuid.uuid4())
    model = f"sparky/{OWNER_MODEL}"
    expected_text = f"{OWNER_REPLY} {uuid.uuid4()}"
    require(exchange("workspace.open", **workspace, memberKey=str(uuid.uuid4())) == {"opened": True},
            "The disposable native workspace was not admitted.")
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
        require(exchange("native.start", **job) == {"accepted": True},
                "The disposable native job was not admitted.")
        while not (reply := native())["admitted"]:
            time.sleep(0.05)
        require(reply["frame"] is None, "Native job sent a frame before session open.")
        ready = event({"type": "open", "sessionId": str(uuid.uuid4()), "model": model,
                       "github": None, "sparky": {"model": OWNER_MODEL}})
        require(ready in ({"type": "ready"}, {"type": "ready", "reasoningSummaries": True},
                    {"type": "ready", "reasoningSummaries": True, "streamReasoning": True}),
                "The disposable native SDK session did not open.")
        reasoning = {"streamReasoning": True} if ready.get("streamReasoning") is True else {}
        request = bytearray()
        part = event({"type": "turn", "turnId": turn_id, "model": model,
                      "prompt": OWNER_PROMPT, "tools": [], **reasoning})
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
                break
            part = event()
        body = json.loads(request)
        require(body["model"] == OWNER_MODEL and body["stream"] is True
                and any(item["role"] == "user" and isinstance(item["content"], str)
                        and OWNER_PROMPT in item["content"] for item in body["messages"]),
                "The disposable native SDK changed the proof model or prompt.")

        stream = "".join("data: " + json.dumps({
            "id": "retained-native-proof", "object": "chat.completion.chunk", "created": 1,
            "model": OWNER_MODEL, "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
        }) + "\n\n" for delta, reason in (
            ({"role": "assistant", "content": expected_text}, None), ({}, "stop"),
        )) + "data: [DONE]\n\n"
        binding = {"type": "sparkyResponse", "turnId": turn_id, "requestId": request_id}
        require(native({**binding, "phase": "status", "status": 200,
                        "contentType": "text/event-stream"})["frame"] is None,
                "Native output arrived before the inference body.")
        frames = []
        for response in (
            {"phase": "data", "data": base64.b64encode(stream.encode()).decode("ascii")},
            {"phase": "end"},
        ):
            frame = native({**binding, **response})["frame"]
            if frame is not None:
                frames.append(frame)

        text = ""
        count = 0
        while True:
            frame = frames.pop(0) if frames else event()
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
                text += frame["text"]
                require(expected_text.startswith(text), "The disposable native stream changed text.")
            if frame["type"] == "complete":
                require(not frames and text == frame["text"] == expected_text,
                        "The disposable native SDK lost streamed text or completion.")
                return count
    finally:
        # An active native job still owns its container and scratch when close begins.
        close_workspace(workspace, deadline=time.monotonic() + 120)


def probe(phase, child, owner_copilot=False):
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
    expected = {"ready": True} if phase == "next" else {"error": "not-ready"}
    if phase == "next":
        require(exchange("readiness.native") == expected,
                "The replacement boot did not admit native job networking.")
        if owner_copilot == "native":
            return native_fixture()
    if owner_copilot:
        owner_ready = {"ready": True} if owner_copilot in ("search", "research", "native") else expected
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


def run_boot(stage, launcher, phase, owner_copilot=False):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(ENDPOINT)
        listener.listen(4)
        try:
            args = [str(launcher), str(stage), str(launcher.parent), phase, str(listener.fileno())]
            if owner_copilot in ("search", "research", "native") and phase == "old":
                args.append("--previous-owner-media")
            child = subprocess.Popen(
                args,
                pass_fds=(listener.fileno(),), stdout=subprocess.PIPE,
            )
            try:
                ready, _, _ = select.select([child.stdout], [], [], 90)
                require(ready and child.stdout.readline(128) ==
                        b"Disposable native control listener started.\n",
                        "The disposable control listener did not start.")
                return probe(phase, child, owner_copilot)
            finally:
                child.stdout.close()
                if child.poll() is None:
                    child.terminate()
                require(child.wait(timeout=35) == 143,
                        "Native shutdown was not confirmed; retain the proof disk.")
        finally:
            Path(ENDPOINT).unlink()


def main(stage, inputs, pin, owner_copilot=False):
    require(sys.platform == "darwin" and os.getuid() != 0 and os.getuid() == os.geteuid()
            and stage.is_absolute() and stage.resolve() == stage, "Use a private native proof stage.")
    private(stage, stat.S_IFDIR, 0o700)
    os.umask(0o077)
    os.chdir(stage)
    launcher = admit(inputs, pin)
    run = Path("run")
    disk = run / "disk.img"
    run.mkdir(mode=0o700)
    old_count = run_boot(stage, launcher, "old", owner_copilot)
    require((old_count > 0) if owner_copilot in ("search", "research", "native") else (old_count == 0),
            "The previous guest did not prove its expected Copilot route.")
    old = private(disk, stat.S_IFREG, 0o600)
    count = run_boot(stage, launcher, "next", owner_copilot)
    new = private(disk, stat.S_IFREG, 0o600)
    require((old.st_dev, old.st_ino, old.st_size) == (new.st_dev, new.st_ino, new.st_size),
            "The replacement did not boot on the original disposable disk.")
    disk.unlink()
    run.rmdir()
    for phase in ("old", "next"):
        Path(f"{phase}-console.log").unlink()
    receipt = {"oldBoot": True, "sameDisk": True, "events": count, "diskRemoved": True}
    if owner_copilot:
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
        }
        require(len(sys.argv) == 4 or (len(sys.argv) == 5 and sys.argv[4] in modes),
                "Usage: member-worker-retained-proof.py /private/stage /reviewed/inputs PIN_SHA "
                "[--owner-copilot|--owner-copilot-search|--owner-copilot-research|--owner-copilot-native]")
        owner_mode = modes[sys.argv[4]] if len(sys.argv) == 5 else False
        main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], owner_mode)
    except KeyboardInterrupt:
        sys.exit("Disposable proof interrupted; retain the run directory for reconciliation.")
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Disposable retained-disk proof failed: {error}")
