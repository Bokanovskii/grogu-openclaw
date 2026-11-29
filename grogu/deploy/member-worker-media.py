"""Prepare read-only inputs for fixed trusted guest operations, never member jobs."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import time
import urllib.request

PINS = {
    "docker.tgz": (
        "https://download.docker.com/linux/static/stable/aarch64/docker-29.10.1.tgz",
        "a38c8a9ef6d17bce07499bfd3a3688542274769dc3b4f75c06ea2705fe65053e",
    ),
    "buildkit.tgz": (
        "https://github.com/moby/buildkit/releases/download/v0.35.1/buildkit-v0.35.1.linux-arm64.tar.gz",
        "46c7d1799250bd8b31266ed718715ab9d3464bad0455d5bfbe48e2eeb92ca965",
    ),
    "seccomp.json": (
        "https://raw.githubusercontent.com/moby/profiles/a0fa70805f742f7da15b367770d802ea2a86c68b/seccomp/default.json",
        "3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406",
    ),
}
OPERATIONS = ("bootstrap", "apt-plan", "runtime", "proof", "sandbox", "capacity")
LIMIT = 2 * 1024**3


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024**2):
            hasher.update(chunk)
    return hasher.hexdigest()


def private(path, directory=False):
    info = path.lstat()
    if (path.resolve() != path or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != (0o700 if directory else 0o600)
            or not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
            or (not directory and info.st_nlink != 1)):
        raise ValueError("Inputs must be private operator-owned paths without links.")


def safe_entries(archive, limit=LIMIT):
    entries = []
    total = 0
    names = set()
    for entry in archive:
        path = Path(entry.name)
        if (path.is_absolute() or ".." in path.parts or entry.name in names
                or not (entry.isfile() or entry.isdir()) or not 0 <= entry.size <= limit
                or len(entry.name.encode()) > 1024 or len(entries) >= 20000):
            raise ValueError("Archive contains an unsafe, duplicate, or excessive entry.")
        names.add(entry.name)
        total += entry.size
        if total > limit:
            raise ValueError("Archive exceeds its expanded byte budget.")
        entries.append(entry)
    return entries


def prepare(stage, operation, inputs=None, inputs_sha=None, recipe=None, image_digest=None):
    if sys.platform != "darwin" or os.getuid() == 0:
        raise ValueError("Use the native operator Mac without sudo.")
    private(stage, directory=True)
    if operation not in OPERATIONS:
        raise ValueError("Unknown trusted operation.")
    if operation == "bootstrap" and (inputs or inputs_sha or recipe or image_digest):
        raise ValueError("Bootstrap does not accept image build inputs.")
    if (stage / "run").exists():
        raise ValueError("A live run owns this stage.")
    if operation in ("apt-plan", "runtime") and not (inputs and inputs_sha and recipe):
        raise ValueError("This operation requires exact-hash inputs and a reviewed recipe archive.")
    if operation in ("proof", "sandbox", "capacity"):
        if not (inputs and inputs_sha and image_digest) or recipe:
            raise ValueError("Proof requires only a verified OCI archive and its image digest.")
        if (not image_digest.startswith("sha256:") or len(image_digest) != 71
                or any(c not in "0123456789abcdef" for c in image_digest[7:])):
            raise ValueError("Proof requires a canonical SHA-256 image digest.")
    elif image_digest:
        raise ValueError("Only OCI proof modes accept an image digest.")
    if any((stage / name).exists() for name in
           ("control.iso", "control.sha256", "control-manifest.sha256")):
        raise ValueError("Inspect and remove the settled control medium before preparing a replacement.")
    directory = stage / "control-media"
    directory.mkdir(mode=0o700)
    files = {}
    for name, (url, expected) in PINS.items():
        path = directory / name
        request = urllib.request.Request(url, headers={"User-Agent": "grogu-offline-bootstrap"})
        deadline = time.monotonic() + 300
        with urllib.request.urlopen(request, timeout=60) as source, path.open("xb") as output:
            total = 0
            while chunk := source.read(1024 * 1024):
                total += len(chunk)
                if total > 256 * 1024**2 or time.monotonic() > deadline:
                    raise ValueError("Engine archive exceeds its byte or download deadline budget.")
                output.write(chunk)
        if digest(path) != expected:
            raise ValueError("Official engine artifact does not match its source pin.")
        files[name] = {"sha256": expected, "bytes": path.stat().st_size}
    for name, source, expected in (
        ("inputs.tar", inputs, inputs_sha), ("recipe.tar", recipe, None)
    ):
        if source is None:
            continue
        private(source)
        limit = 2 * 1024**2 if name == "recipe.tar" else LIMIT
        if source.stat().st_size > limit or (expected and digest(source) != expected):
            raise ValueError("Build input exceeds its budget or differs from the delivery hash.")
        with tarfile.open(source) as archive:
            safe_entries(archive, limit)
        with source.open("rb") as incoming, (directory / name).open("xb") as outgoing:
            while chunk := incoming.read(1024 * 1024):
                outgoing.write(chunk)
        files[name] = {"sha256": digest(directory / name), "bytes": source.stat().st_size}
    if sum(item["bytes"] for item in files.values()) > LIMIT:
        raise ValueError("Combined control media exceeds 2 GiB.")
    manifest = directory / "manifest.json"
    data = {"kind": "grogu-trusted-build-v1", "operation": operation, "files": files}
    if image_digest:
        data["imageDigest"] = image_digest
    manifest.write_text(json.dumps(data, sort_keys=True))
    subprocess.run([
        "/usr/bin/hdiutil", "makehybrid", "-iso", "-joliet", "-default-volume-name",
        "grogu-inputs", "-o", str(stage / "control.iso"), str(directory)
    ], check=True, stdout=subprocess.DEVNULL, timeout=300)
    (stage / "control.iso").chmod(0o600)
    (stage / "control.sha256").write_text(digest(stage / "control.iso"))
    (stage / "control.sha256").chmod(0o600)
    (stage / "control-manifest.sha256").write_text(digest(manifest))
    (stage / "control-manifest.sha256").chmod(0o600)
    spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("member-worker-prepare.py"))
    owner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(owner)
    owner.write_seed(stage, operation=operation, manifest_sha=digest(manifest))
    for path in directory.iterdir():
        path.unlink()
    directory.rmdir()
    print(f"Read-only media ready for {operation}; member execution remains disabled.")


def refresh_seed(stage, operation):
    private(stage, directory=True)
    for name in ("control.iso", "control.sha256", "control-manifest.sha256"):
        private(stage / name)
    if (stage / "run").exists() or digest(stage / "control.iso") != (stage / "control.sha256").read_text():
        raise ValueError("A live run or changed medium prevents seed refresh.")
    spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("member-worker-prepare.py"))
    owner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(owner)
    owner.write_seed(stage, operation, (stage / "control-manifest.sha256").read_text())


def export_plan(stage):
    private(stage, directory=True)
    report = stage / "control-report.json"
    private(report)
    if (stage / "run").exists() or report.stat().st_size > 65536:
        raise ValueError("Only a settled bounded APT report can be exported.")
    data = json.loads(report.read_bytes())
    if data.get("ok") is not True or data.get("operation") != "apt-plan":
        raise ValueError("The guest did not complete APT planning.")
    plan = data["evidence"]["aptPlan"]
    if not isinstance(plan, str) or not 0 < len(plan.encode()) <= 65536:
        raise ValueError("The APT plan has an invalid text/byte contract.")
    with (stage / "apt-plan.txt").open("x") as output:
        output.write(plan)
    (stage / "apt-plan.txt").chmod(0o600)
    print("Exported only the settled bounded apt-plan.txt for the image owner.")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("operation", choices=OPERATIONS)
    parser.add_argument("--inputs", type=Path)
    parser.add_argument("--inputs-sha256")
    parser.add_argument("--recipe", type=Path)
    parser.add_argument("--image-digest")
    parser.add_argument("--refresh-seed", action="store_true")
    parser.add_argument("--export-plan", action="store_true")
    args = parser.parse_args()
    try:
        if (args.refresh_seed or args.export_plan) and (args.inputs or args.inputs_sha256 or args.recipe or args.image_digest):
            raise ValueError("Seed refresh and plan export do not accept build inputs.")
        if args.export_plan:
            if args.operation != "apt-plan" or args.refresh_seed:
                raise ValueError("Plan export requires only apt-plan mode.")
            export_plan(args.stage)
        elif args.refresh_seed:
            refresh_seed(args.stage, args.operation)
        else:
            prepare(args.stage, args.operation, args.inputs, args.inputs_sha256, args.recipe, args.image_digest)
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Control media preparation failed: {error}")
