#!/usr/bin/env python3
"""Build a disposable measurement seed from the pinned service source."""

import importlib.util
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


def sibling(name):
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).resolve().with_name(name + ".py"),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def compose(stage, manifest, image=None):
    if sys.platform != "darwin" or os.getuid() == 0 or os.getuid() != os.geteuid():
        raise ValueError("Compose the measurement seed as the unprivileged macOS operator.")
    if not re.fullmatch(r"[a-f0-9]{64}", manifest):
        raise ValueError("Use the exact matched control manifest SHA-256.")
    if image is not None and not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
        raise ValueError("Use the exact OCI image digest from the control manifest.")
    if not stage.is_absolute() or stage.parent.resolve(strict=True) != stage.parent:
        raise ValueError("Use a new absolute private measurement stage.")
    media = sibling("member-worker-media")
    prepare = sibling("member-worker-prepare")
    media.private(stage.parent, directory=True)
    stage.mkdir(mode=0o700)
    revision, pins = media.OWNER_SERVICE_RELAY_SOURCE
    sources = media.fetch_relay_sources(prepare, revision, pins, owner_copilot=True)
    name = "member_worker_relay.py"
    measurement = Path(__file__).resolve().with_name("member_worker_native_measurement.py")
    info = measurement.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o022 and 0 < info.st_size <= 16384):
        raise ValueError("The measurement source is not a trusted checkout file.")
    augmented = (
        sources[name] + "\n\n" + measurement.read_text()
        + "\n\nfrom member_worker_resources import CGROUP\n"
        + "install_native_measurement(Relay, CGROUP, LOG.warning)\n"
    )
    compile(augmented, name, "exec")
    sources[name] = augmented
    prepare.write_seed(
        stage, operation="service", manifest_sha=manifest,
        relay_sources=sources, relay_revision=revision,
        owner_image=media.OWNER_SERVICE_OCI[0] if image is None else image,
    )
    return media.digest(stage / "seed.iso")


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) not in (3, 4):
        sys.exit("Usage: member-worker-native-measurement-seed.py /new/private/stage CONTROL_MANIFEST_SHA [IMAGE_DIGEST]")
    try:
        print(compose(Path(sys.argv[1]), *sys.argv[2:]))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"Disposable measurement seed refused: {error}")
