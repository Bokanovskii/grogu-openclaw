#!/usr/bin/env python3
"""Compose an offline diagnostic seed. Never install it as a service."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import threading


RENDERER_IMAGE = "sha256:64105b4551ff27870658a0d9cf5207545ba2837dbf5e2da6b9b453240e96fa5a"
# Hash of manifest.json inside control.iso, not the host's pins.json.
RENDERER_CONTROL_MANIFEST = "beb0fc065545f468a13f90b8fbfed052060d7c228d83d50e1914b1ddee0f03ad"
RENDERER_WORKSPACE = "14200000-0000-4000-8000-000000000001"
RENDERER_JOB = "14200000-0000-4000-8000-000000000002"
RENDERER_FILES = {
    "member-worker-renderer-matrix.mjs": "04395e5274f24fca1b55e0ea7cdd0db34523d01632d8e848e99cda1cdcd9468c",
    "member-worker-renderer-x11.py": "137df241de5c7fa6727470cbb488ebc780a7966f4e335fd7b6d994c19e0eea85",
}
RENDERER_FLAGS = {
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling", "--no-startup-window",
    "--disable-gpu-vsync", "--disable-frame-rate-limit",
}


def renderer_receipt(value, arm):
    return (isinstance(value, dict)
            and set(value) == {"arm", "nativeCgroup", "launched", "window", "sample",
                               "selectorPassed", "actionabilityWait"}
            and value["arm"] == arm and value["nativeCgroup"] is True
            and isinstance(value["launched"], dict) and set(value["launched"]) == RENDERER_FLAGS
            and all(type(flag) is bool for flag in value["launched"].values())
            and (arm != "headed-clock" or all(value["launched"][flag] for flag in
                 ("--disable-gpu-vsync", "--disable-frame-rate-limit")))
            and isinstance(value["window"], str)
            and (value["window"] == "not-applicable" if arm == "headless"
                 else re.fullmatch(r"[012]:\d{1,5}:\d{1,5}", value["window"]))
            and isinstance(value["sample"], str)
            and re.fullmatch(r"\d{1,4}:(?:visible|hidden):[01](?::\d{1,5}){6}", value["sample"])
            and type(value["selectorPassed"]) is bool and type(value["actionabilityWait"]) is bool)


def install_renderer_proof(relay_type, job_type, payloads, run_root, docker, command, refused,
                           validate, reply, log):
    if (set(payloads) != set(RENDERER_FILES)
            or any(hashlib.sha256(data).hexdigest() != RENDERER_FILES[name]
                   for name, data in payloads.items())):
        raise ValueError("Renderer payload pin mismatch.")
    mount = run_root / "renderer-proof"
    destination = "/run/grogu-renderer-proof"
    original_container_args = job_type._container_args
    original_dispatch = relay_type.dispatch
    entered = threading.Lock()

    def selected(job):
        return (job.native_session and job.identity == RENDERER_JOB
                and job.workspace.identity == RENDERER_WORKSPACE
                and "sdkCache" not in job.request and "traceSdk" not in job.request)

    def container_args(job):
        args = original_container_args(job)
        if selected(job):
            if job.engine.image != "docker.io/library/grogu-runtime@" + RENDERER_IMAGE:
                raise ValueError("Renderer proof requires exact guest OCI.")
            mount.mkdir(mode=0o755)
            mount.chmod(0o755)
            for name, data in payloads.items():
                with (mount / name).open("xb") as stream:
                    stream.write(data)
                    os.fchmod(stream.fileno(), 0o444)
            args += ["--mount", f"type=bind,source={mount},target={destination},readonly"]
        return args

    def matrix(job):
        for arm in ("headless", "headed", "headed-clock", "headed-wm"):
            try:
                with job.lock:
                    job._require_current(job.workspace, RENDERER_JOB)
                args = ["/usr/local/bin/node", destination + "/member-worker-renderer-matrix.mjs", arm]
                if arm != "headless":
                    args = ["/usr/bin/xvfb-run", "--auto-servernum",
                            "--server-args=-screen 0 1280x800x24 -nolisten tcp", *args]
                result = json.loads(command(docker("exec", "--user=10001:10001", job.name, *args),
                                            seconds=25, limit=2048))
                with job.lock:
                    job._require_current(job.workspace, RENDERER_JOB)
                if not renderer_receipt(result, arm):
                    raise ValueError("Unexpected renderer receipt.")
                log.warning("GROGU_DISPOSABLE_RENDERER %s", json.dumps(result, separators=(",", ":")))
            except (OSError, ValueError, RuntimeError, refused):
                log.warning("GROGU_DISPOSABLE_RENDERER_FAILED %s", arm)
                return
        log.warning("GROGU_DISPOSABLE_RENDERER_COMPLETE")

    def dispatch(relay, request):
        renderer_exchange = (request.get("op") == "native.exchange"
                             and request.get("workspaceId") == RENDERER_WORKSPACE
                             and request.get("jobId") == RENDERER_JOB)
        if renderer_exchange and request.get("frame") is not None:
            validate(request)
            return reply(request, error="invalid-request")
        result = original_dispatch(relay, request)
        if renderer_exchange and result.get("admitted") is True:
            with relay.lock:
                workspace = relay.workspaces.get(RENDERER_WORKSPACE)
                job = workspace.job if workspace else None
                if job is not None and selected(job) and entered.acquire(blocking=False):
                    threading.Thread(target=matrix, args=(job,), daemon=True).start()
        return result

    job_type._container_args = container_args
    relay_type.dispatch = dispatch


def renderer_sibling(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def compose_renderer_seed(stage, control_manifest):
    if control_manifest != RENDERER_CONTROL_MANIFEST:
        raise ValueError("Use the hash of manifest.json inside control.iso, not the host seal.")
    if (sys.platform != "darwin" or os.getuid() == 0 or os.getuid() != os.geteuid()
            or not stage.is_absolute() or stage.parent.resolve(strict=True) != stage.parent):
        raise ValueError("Use the unprivileged macOS operator and a fresh private stage.")
    media = renderer_sibling("member-worker-media")
    prepare = renderer_sibling("member-worker-prepare")
    media.private(stage.parent, directory=True)
    if media.OWNER_SERVICE_OCI[0] != RENDERER_IMAGE:
        raise ValueError("The current OCI differs from the renderer proof pin.")
    payloads = {}
    for name, digest in RENDERER_FILES.items():
        path = Path(__file__).with_name(name)
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o022 or not 0 < info.st_size <= 16384):
            raise ValueError("Renderer proof payload is not a trusted regular file.")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Renderer proof payload pin mismatch.")
        payloads[name] = data
    revision, pins = media.OWNER_SERVICE_RELAY_SOURCE
    sources = media.fetch_relay_sources(prepare, revision, pins, owner_copilot=True)
    name = "member_worker_relay.py"
    overlay = Path(__file__).read_text().partition('\nif __name__ == "__main__":')[0]
    sources[name] += ("\n\n" + overlay + "\n\n"
                      "from member_worker_relay_engine import ROOT, command, docker\n"
                      f"install_renderer_proof(Relay, Job, {payloads!r}, ROOT, docker, command, Refused,"
                      " validate_request, response, LOG)\n")
    compile(sources[name], name, "exec")
    stage.mkdir(mode=0o700)
    prepare.write_seed(stage, operation="service", manifest_sha=control_manifest,
                       relay_sources=sources, relay_revision=revision, owner_image=RENDERER_IMAGE)
    return media.digest(stage / "seed.iso")


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 3:
        sys.exit("Usage: member-worker-renderer-proof-seed.py /new/private/stage CONTROL_MANIFEST_SHA")
    try:
        print(compose_renderer_seed(Path(sys.argv[1]), sys.argv[2]))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"Disposable renderer proof seed refused: {error}")
