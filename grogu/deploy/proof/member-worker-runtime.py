"""Run one admitted operator runtime build, never a member job or host image import."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import resource
import signal
import stat
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location("media", Path(__file__).resolve().parents[1] / "member-worker-media.py")
media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media)

spec = importlib.util.spec_from_file_location(
    "qualification", Path(__file__).with_name("member-worker-qualification.py"))
qualification = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qualification)

NATIVE_SECONDS = 1200
# The established operator margin covers reservation/dispatch and the native five-second stop.
OUTER_SECONDS = NATIVE_SECONDS + 20
STOP_SECONDS = 15
REPORT_LIMIT = 65536
STDOUT_LIMIT = 2048
STDERR_LIMIT = 20 * 1024
RESULT = "runtime-build-report.json"
INPUTS = {"member-worker", "root.img", "kernel", "initrd", "seed.iso",
          "control.iso", "control.sha256", "control-manifest.sha256"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def preflight(stage, native_sha):
    require(sys.platform == "darwin", "Run qualification on the macOS worker host.")
    require(stage.is_absolute() and stage.resolve() == stage, "Use a canonical absolute stage.")
    media.private(stage, directory=True)
    require({path.name for path in stage.iterdir()} == INPUTS,
            "Stage must contain only eight prepared inputs, without prior outputs or a run.")
    for name in INPUTS - {"member-worker"}:
        media.private(stage / name)
    native = stage / "member-worker"
    info = native.lstat()
    require(native.resolve() == native and stat.S_ISREG(info.st_mode)
            and info.st_uid == os.getuid() and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o700, "Native custody differs.")
    require(isinstance(native_sha, str) and len(native_sha) == 64
            and all(char in "0123456789abcdef" for char in native_sha)
            and media.digest(native) == native_sha, "Native differs from its admitted hash.")
    control = stage / "control.iso"
    require(0 < control.stat().st_size <= media.LIMIT + 16 * 1024**2,
            "Control medium exceeds the native bound.")
    require((stage / "control.sha256").stat().st_size == 64
            and (stage / "control.sha256").read_text() == media.digest(control),
            "Control medium differs from its canonical sidecar.")
    manifest = stage / "control-manifest.sha256"
    require(manifest.stat().st_size == 64
            and all(char in "0123456789abcdef" for char in manifest.read_text()),
            "Control manifest pin is invalid.")
    require(os.statvfs(stage).f_bavail * os.statvfs(stage).f_frsize >= 65 * 1024**3 + media.LIMIT,
            "Available capacity cannot back the worker disk and bounded runtime export.")


def guest_report(stage):
    path = stage / "control-report.json"
    media.private(path)
    require(0 < path.stat().st_size <= REPORT_LIMIT, "Guest report exceeds its byte bound.")
    report = json.loads(path.read_bytes())
    require(isinstance(report, dict) and type(report.get("ok")) is bool
            and report.get("operation") == "runtime" and isinstance(report.get("evidence"), dict),
            "Guest report has an invalid runtime shape.")
    return report


def run(stage, native_sha):
    qualification.require_isolated_operator()
    qualification.require_live_health()
    preflight(stage, native_sha)
    lease = qualification.inherited_lease(stage)
    qualification.require_live_health()
    started = time.monotonic()
    before_usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    result = {"scope": "one operator runtime build; no production adoption",
              "ok": False, "nativeSHA256": native_sha,
              "nativeSeconds": NATIVE_SECONDS, "outerSeconds": OUTER_SECONDS,
              "stopSeconds": STOP_SECONDS, "nativeExit": None, "guestReport": None}
    process = None
    output, errors = b"", b""
    interrupted = []
    previous = {}
    failures = []
    try:
        process = subprocess.Popen(
            [str(stage / "member-worker"), str(stage), str(NATIVE_SECONDS), "--control", "runtime"],
            pass_fds=lease,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        result["nativePID"] = process.pid

        def forward(number, _frame):
            interrupted.append(number)
            process.send_signal(number)

        for number in (signal.SIGINT, signal.SIGTERM):
            previous[number] = signal.signal(number, forward)
        deadline = time.monotonic() + OUTER_SECONDS
        with qualification.watch_candidate(process) as failures:
            while True:
                try:
                    output, errors = process.communicate(
                        timeout=max(0, min(qualification.INTERVAL_SECONDS, deadline - time.monotonic())))
                    break
                except subprocess.TimeoutExpired:
                    if not failures and time.monotonic() < deadline:
                        continue
                    if not failures:
                        result["outerExpired"] = True
                        process.send_signal(signal.SIGTERM)
                    try:
                        output, errors = process.communicate(timeout=STOP_SECONDS)
                    except subprocess.TimeoutExpired as error:
                        output, errors = error.output or b"", error.stderr or b""
                        raise ValueError(
                            "Native stop is unconfirmed. Retain run custody; do not retry.") from error
                    break
        if failures:
            raise ValueError(f"Qualification aborted: {failures[0]}")
        result["nativeExit"] = process.returncode
        require(not interrupted and not result.get("outerExpired"),
                "Operator build was interrupted or exceeded its outer deadline.")
        require(len(output) <= STDOUT_LIMIT and len(errors) <= STDERR_LIMIT,
                "Native diagnostics exceed their byte bounds.")
        require(not os.path.lexists(stage / "run"),
                "Native run custody remains. Do not remove it or retry.")
        report = guest_report(stage)
        result["guestReport"] = report
        require(process.returncode == 0 and report["ok"],
                "Native or guest runtime build failed; inspect its bounded report and diagnostics.")
        artifact = stage / "runtime.oci.tar"
        media.private(artifact)
        size = artifact.stat().st_size
        require(0 < size <= media.LIMIT, "Runtime export exceeds its byte bound.")
        digest = media.digest(artifact)
        require(report["evidence"].get("artifactSHA256") == digest,
                "Runtime export differs from the guest digest.")
        qualification.require_live_health()
        result["artifact"] = {"bytes": size, "sha256": digest}
        result["ok"] = True
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        result["error"] = str(error)
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)
        if interrupted:
            result["interruptedSignals"] = interrupted
        if failures:
            result["liveHealthFailure"] = failures[0]
        if process is not None:
            result["nativeExit"] = process.poll()
            result["nativeStillRunning"] = process.returncode is None
        result["runRemoved"] = not os.path.lexists(stage / "run")
        result["stdout"] = output[:STDOUT_LIMIT].decode(errors="replace")
        result["stderr"] = errors[:STDERR_LIMIT].decode(errors="replace")
        result["seconds"] = time.monotonic() - started
        usage = resource.getrusage(resource.RUSAGE_CHILDREN)
        result["hostChildMaxRSSBytes"] = usage.ru_maxrss
        result["hostChildUserCPUSeconds"] = usage.ru_utime - before_usage.ru_utime
        result["hostChildSystemCPUSeconds"] = usage.ru_stime - before_usage.ru_stime
        result["hostAttribution"] = "Child measurements are not complete guest CPU accounting."
        body = (json.dumps(result, sort_keys=True) + "\n").encode()
        require(len(body) <= 128 * 1024, "Operator result exceeds its byte bound.")
        fd = os.open(stage / RESULT, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(body)
    return result


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("--native-sha256", required=True,
                        help="Native hash from independent operator admission, not an unreviewed binary.")
    args = parser.parse_args()
    try:
        result = run(args.stage, args.native_sha256)
    except (OSError, ValueError) as error:
        sys.exit(f"Runtime driver refused: {error}")
    print(json.dumps({"ok": result["ok"], "report": str(args.stage / RESULT),
                      "error": result.get("error")}, sort_keys=True))
    raise SystemExit(0 if result["ok"] else 1)
