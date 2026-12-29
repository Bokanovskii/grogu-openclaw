"""Verify the service predecessor before invoking the guest media composer."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tarfile
import tempfile


def predecessor_image(source, installer):
    pin = installer["production_pins"]()["control.iso"]
    limit = installer["LIMITS"]["control.iso"]
    size = 0
    hasher = hashlib.sha256()
    with tempfile.TemporaryFile() as sealed:
        while chunk := source.read(1024 * 1024):
            size += len(chunk)
            if size > limit:
                raise ValueError("The predecessor control medium exceeds the installer's limit.")
            hasher.update(chunk)
            sealed.write(chunk)
        if hasher.hexdigest() != pin:
            raise ValueError("The active control medium does not match the predecessor installer pin.")
        sealed.seek(0)
        manifest = json.loads(subprocess.check_output(
            ["/usr/bin/tar", "-xOf", "-", "manifest.json"], stdin=sealed, timeout=30))
    if (not isinstance(manifest, dict)
            or manifest.get("kind") != installer["CONTRACT"]
            or manifest.get("operation") != "service"
            or not isinstance(image := manifest.get("imageDigest"), str)
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", image)):
        raise ValueError("The pinned predecessor control medium has no service image digest.")
    return image


def main(argv, source):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("--inputs", type=Path, required=True)
    parser.add_argument("--inputs-sha256", required=True)
    parser.add_argument("--image-digest", help="Target OCI digest; required for a fresh install.")
    predecessor = parser.add_mutually_exclusive_group(required=True)
    predecessor.add_argument("--predecessor-control-stdin", action="store_true",
                             help="Verify the active control ISO from stdin.")
    predecessor.add_argument("--fresh-install", action="store_true",
                             help="Compose for a new worker with no installed predecessor.")
    proof = parser.add_mutually_exclusive_group()
    proof.add_argument("--owner-copilot", action="store_true")
    proof.add_argument("--copilot-control-proof", action="store_true")
    args = parser.parse_args(argv)
    if args.fresh_install and not args.image_digest:
        parser.error("--fresh-install requires --image-digest")
    if args.predecessor_control_stdin:
        installer = runpy.run_path(str(Path(__file__).with_name("member-worker-install.py")))
        try:
            live_image_digest = predecessor_image(source, installer)
        except installer["Refused"] as error:
            raise ValueError(str(error)) from error
    else:
        live_image_digest = args.image_digest
    composer = runpy.run_path(str(Path(__file__).with_name("member-worker-media.py")))
    composer["prepare"](
        args.stage, "service", args.inputs, args.inputs_sha256, image_digest=args.image_digest,
        copilot_control_proof=args.copilot_control_proof, owner_copilot=args.owner_copilot,
        live_image_digest=live_image_digest,
    )


if __name__ == "__main__":
    try:
        main(sys.argv[1:], sys.stdin.buffer)
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Service media preparation failed: {error}")
