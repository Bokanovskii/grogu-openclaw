"""Release-only synthetic Linux proof using the real relay, containers, and scratch.

The trusted guest bootstrap invokes run() after admitting the same pinned image.
This file does not provision, boot, import, or enable a worker.
"""

import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import threading
import time
import uuid

from member_worker_relay import Relay, Service
from member_worker_relay_engine import ROOT, CommandRefused, Engine, Workspace
from member_worker_relay_engine import command, docker
from member_worker_relay_network import VERSION as NETWORK_VERSION
from member_worker_resources import CGROUP
from member_worker_relay_protocol import VERSION, CHUNK_BYTES, Refused, send, receive_exact


def require(condition, message):
    if not condition:
        raise AssertionError(message)


class Client:
    def __init__(self, service, evidence):
        self.service = service
        self.evidence = evidence
        self.stage("workspace-admission")
        self.pumps = {}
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

    def stop_all(self):
        for job in list(self.pumps):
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

    def execute(self, workspace, language, code, delay_execute_reply=False):
        path = "script." + {"python": "py", "node": "js", "bash": "sh"}[language]
        self.write(workspace, path, code.encode())
        identity = str(uuid.uuid4())
        result = self.call("workspace.execute", workspaceId=workspace, jobId=identity,
                           language=language, path=path, delay_execute_reply=delay_execute_reply)
        require(result.get("accepted"), "Real execution was not admitted.")
        channel = str(uuid.uuid4())
        result = self.call("network.exchange", workspaceId=workspace, jobId=identity,
                           channelId=channel, networkVersion=NETWORK_VERSION,
                           messages=[], maxMessages=1)
        require("error" not in result, "Owned execution admission did not bind before launch.")
        stop = threading.Event()

        def pump():
            try:
                while not stop.is_set():
                    result = self.call("network.exchange", workspaceId=workspace, jobId=identity,
                                       channelId=channel, networkVersion=NETWORK_VERSION,
                                       messages=[], maxMessages=8)
                    if result.get("error") in ("not-ready", "not-found", "conflict"):
                        return
                    require("error" not in result and not result["messages"],
                            "Unexpected route request or failure in the guest-only admission proof.")
            except (OSError, ValueError, Refused, AssertionError) as error:
                self.errors.append(str(error))

        thread = threading.Thread(target=pump)
        self.pumps[identity] = (stop, thread)
        thread.start()
        return identity

    def status(self, workspace, job):
        return self.call("workspace.status", workspaceId=workspace, jobId=job)

    def wait(self, workspace, job, seconds=70):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            require(not self.errors, "Admission fixture failed: " + "; ".join(self.errors))
            result = self.status(workspace, job)
            require("error" not in result, "Execution status became unavailable.")
            if result["settled"]:
                self.stop_pump(job)
                require(not self.errors, "Admission fixture failed: " + "; ".join(self.errors))
                return result
            time.sleep(0.05)
        raise AssertionError("Execution did not settle before the proof deadline.")

    def text(self, workspace, job):
        result = self.call("workspace.output", workspaceId=workspace, jobId=job,
                           offset=0, limit=CHUNK_BYTES)
        return base64.b64decode(result["data"])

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
