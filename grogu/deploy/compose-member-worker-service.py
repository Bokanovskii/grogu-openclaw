"""Verify the service predecessor before invoking the guest media composer."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import subprocess
import sys
import tarfile
import tempfile


def predecessor_image(source, installer, pin):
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
            raise ValueError("The active control medium does not match the installed worker receipt.")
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


def reviewed_build(root, composer):
    for directory in (root, root / "image", root / "image-proof"):
        composer["private"](directory, directory=True)
        if (directory / "run").exists():
            raise ValueError("A guest build or proof still owns its stage.")

    def report(stage, operation):
        path = stage / "control-report.json"
        composer["private"](path)
        with path.open("rb") as source:
            data = source.read(65537)
        if len(data) > 65536:
            raise ValueError("Guest build report exceeds its byte limit.")
        value = json.loads(data)
        if (not isinstance(value, dict) or value.get("ok") is not True
                or value.get("operation") != operation or not isinstance(value.get("evidence"), dict)):
            raise ValueError(f"The guest {operation} did not pass.")
        return data, value["evidence"]

    _, runtime = report(root / "image", "runtime")
    proof_data, proof = report(root / "image-proof", "proof")
    oci = root / "image/runtime.oci.tar"
    recipe = root / "recipe.tar"
    inputs = root / "inputs.tar"
    for path in (oci, recipe, inputs):
        composer["private"](path)
    image = runtime["imageDigest"]
    archive = composer["digest"](oci)
    recipe_sha = composer["digest"](recipe)
    inputs_sha = composer["digest"](inputs)
    if (archive != runtime["artifactSHA256"] or archive != proof["inputArchiveSHA256"]
            or image != proof["imageDigest"] or recipe_sha != runtime["recipeArchiveSHA256"]
            or inputs_sha != runtime["inputArchiveSHA256"]):
        raise ValueError("Build and proof reports do not match the guest build inputs and OCI archive.")
    checkout = Path(__file__).resolve().parents[2]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip()
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=checkout):
        raise ValueError("Compose the guest from a clean reviewed source revision.")
    reviewed_recipe = subprocess.check_output([
        "git", "archive", "--format=tar", "--mtime=2020-01-01T00:00:00Z",
        f"{revision}:grogu/member-runtime", "--", ".",
        ":(exclude)copilot-native-prompt-parity.test.mjs",
        ":(exclude)copilot-native-sparky.test.mjs", ":(exclude)send-path-invariants.test.mjs",
    ], cwd=checkout, timeout=30)
    if hashlib.sha256(reviewed_recipe).hexdigest() != recipe_sha:
        raise ValueError("The guest recipe archive differs from the reviewed source revision.")
    swift = subprocess.check_output(["/usr/bin/swiftc", "--version"], text=True, timeout=30).strip()
    record = {
        "version": 1, "sourceCommit": revision, "recipeSha256": recipe_sha,
        "inputsSha256": inputs_sha, "archiveSha256": archive, "imageDigest": image,
        "proofSha256": hashlib.sha256(proof_data).hexdigest(), "tools": {**runtime["versions"], "swift": swift},
    }
    return oci, record


def write_build(root, record, installer):
    data = json.dumps(record, sort_keys=True).encode() + b"\n"
    installer["guest_build"](data)
    with tempfile.NamedTemporaryFile(dir=root) as pending:
        pending.write(data)
        pending.flush()
        os.fsync(pending.fileno())
        os.link(pending.name, root / installer["GUEST_BUILD"], follow_symlinks=False)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main(argv, source):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("--inputs", type=Path)
    parser.add_argument("--inputs-sha256")
    parser.add_argument("--build-stage", type=Path, help="Private directory with runtime and proof outputs.")
    parser.add_argument("--image-digest", help="Target OCI digest; required for a fresh install.")
    parser.add_argument("--predecessor-receipt", type=Path, help="Private capture of the installed worker receipt.")
    predecessor = parser.add_mutually_exclusive_group(required=True)
    predecessor.add_argument("--predecessor-control-stdin", action="store_true",
                             help="Verify the active control ISO from stdin.")
    predecessor.add_argument("--fresh-install", action="store_true",
                             help="Compose for a new worker with no installed predecessor.")
    proof = parser.add_mutually_exclusive_group()
    proof.add_argument("--owner-copilot", action="store_true")
    proof.add_argument("--copilot-control-proof", action="store_true")
    args = parser.parse_args(argv)
    installer = runpy.run_path(str(Path(__file__).with_name("member-worker-install.py")))
    composer = runpy.run_path(str(Path(__file__).with_name("member-worker-media.py")))
    record = None
    if args.build_stage is not None:
        if not args.owner_copilot or args.inputs or args.inputs_sha256 or args.image_digest:
            parser.error("--build-stage requires --owner-copilot and supplies the image and its digests")
        if os.path.lexists(args.build_stage / installer["GUEST_BUILD"]):
            raise ValueError("The guest build record already exists. Use a fresh private build directory.")
        args.inputs, record = reviewed_build(args.build_stage, composer)
        args.inputs_sha256 = record["archiveSha256"]
        args.image_digest = record["imageDigest"]
    elif args.owner_copilot:
        parser.error("--owner-copilot requires --build-stage")
    elif not (args.inputs and args.inputs_sha256):
        parser.error("Supply --inputs and --inputs-sha256")
    if args.fresh_install and not args.image_digest:
        parser.error("--fresh-install requires --image-digest")
    if args.predecessor_control_stdin != (args.predecessor_receipt is not None):
        parser.error("--predecessor-control-stdin and --predecessor-receipt must be used together")
    predecessor_control = None
    if args.predecessor_control_stdin:
        composer["private"](args.predecessor_receipt)
        with args.predecessor_receipt.open("rb") as receipt_file:
            receipt_bytes = receipt_file.read(16385)
        if len(receipt_bytes) > 16384:
            raise ValueError("Installed worker receipt exceeds its byte limit.")
        receipt = plistlib.loads(receipt_bytes)
        if not isinstance(receipt, dict) or receipt.get("contract") != installer["CONTRACT"]:
            raise ValueError("The predecessor receipt is not an installed worker receipt.")
        pins = installer["validate_guest_pins"](receipt.get("pins"))
        predecessor_control = pins["control.iso"]
        live_image_digest = predecessor_image(source, installer, predecessor_control)
    else:
        live_image_digest = args.image_digest
    payload = composer["prepare"](
        args.stage, "service", args.inputs, args.inputs_sha256, image_digest=args.image_digest,
        copilot_control_proof=args.copilot_control_proof, owner_copilot=args.owner_copilot,
        live_image_digest=live_image_digest, qualified_image=record,
    )
    if record is not None:
        record["pins"] = {name: entry["sha256"] for name, entry in payload.items()}
        if predecessor_control is not None:
            installer["guest_media_changes"](pins, record["pins"])
        record["predecessorControlSha256"] = predecessor_control
        write_build(args.build_stage, record, installer)


if __name__ == "__main__":
    try:
        main(sys.argv[1:], sys.stdin.buffer)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, tarfile.TarError,
            subprocess.SubprocessError) as error:
        sys.exit(f"Service media preparation failed: {error}")
