"""Prepare read-only inputs for fixed trusted guest operations, never member jobs."""

import argparse
import ast
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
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
OPERATIONS = ("bootstrap", "apt-plan", "runtime", "proof", "sandbox", "capacity", "relay-proof")
LIMIT = 2 * 1024**3
BROWSER_PROOF_BYTES = 32910
BROWSER_PROOF_SHA256 = "5e9499b4c5b29ee7dcec82d433d060ef81c3abe6582919475b36df800c3da048"
RELAY_SOURCE_REVISION = "7e5be083fae124fabd0c41922b9fa8a8bd8b1722"
RELAY_SOURCE_PINS = {
    "member_worker_resources.py": "85afacf119c9f753c952ce6178f40948ec83b753edfcec06c316c0a5ecd325c2",
    "member_worker_relay.py": "f2c3dc449503f219d1117b0462d92806d0baee71219a589566208af8bf17f530",
    "member_worker_relay_engine.py": "dd12ff307dae7b988bcd3b462457433acbf475d5bd2f429bfabb0a11409c0493",
    "member_worker_relay_files.py": "e9d0e2be6e30fc4bf53706d951d8257006d0818b1e3d13de8385248d5b5910ae",
    "member_worker_relay_file_worker.py": "921d2ce310744a351918cce6664005ab5df7f043a3ee9d4379021c6348aec480",
    "member_worker_relay_protocol.py": "ff57c3161db2eba33e8b90eefa64c13654bb675c6ed528e9bad4c8c882a4c197",
    "member_worker_relay_network.py": "8cbf6e8d550ef91f08d2563356b7730809442b192946f531bb6226408177774f",
    "member_worker_relay_ipc.py": "448b8e00f67e15eed2c1c90b9b467a73f7c1a3e9c3963590ddde49d355caaf01",
    "member_worker_relay_proof.py": "9473f76e23ec4104910401284f188dd75f568ea8de6cbda283ec68d951b2ed4a",
}
COPILOT_RELAY_SOURCE = (
    "f1f7f40f4ede56561710aacb4d0536375cf98dda",
    {
        **RELAY_SOURCE_PINS,
        "member_worker_relay.py": "bb8fd3691555afda1bceee92f0c6cbc2a4e5fe3c0ae25c0e9bbd5dded3f5d8b4",
        "member_worker_relay_engine.py": "5dfeaf2d88199ca86481e65f587a921332edb1d8be06a2edbaaf4bad11ce9f86",
        "member_worker_relay_protocol.py": "d59f2822a53fad7768479fbff240b18fcd5cf1cacc44dbadb4e47b1874d5253e",
    },
)
SERVICE_RELAY_SOURCE = (
    "d8dc4a23bf5b90dea2249953f4e6ee8e65a6faf0",
    {
        **RELAY_SOURCE_PINS,
        "member_worker_resources.py": "732d31973ef37a7b8e13d287d827921dae095222a27b30ad96a064174845de69",
        "member_worker_relay.py": "cb1531e56f20f5733e8929a69f4529b94b8868ad9a6e7734bf249b994efbf032",
        "member_worker_relay_engine.py": "46ef6f54c61b5a5a813104b11eec2c89427497b0fc547a2c993dd52ab7d5c9d1",
        "member_worker_relay_protocol.py": "9b8960686b49dd082b7edb5cc25e7f7f59ad3c1a332012d0805f0d4a191e201f",
        "member_worker_relay_ipc.py": "00941e26e12df8e19f26be6e58c395f70e5efde9b42852baecf090489c11f5a6",
    },
)
COPILOT_SERVICE_ARCHIVE = "71e5ba797d5dfdacef415ff05d261cb70aef1bab3aedc515fe5eff680a5fc0cd"
OWNER_SERVICE_RELAY_SOURCE = (
    "e6b3bb8bbf276d62003a275ca9483de42dfde816",
    {
        **SERVICE_RELAY_SOURCE[1],
        "member_worker_resources.py": "43e5b2d341945c5031c32d732dadee576c3cf61fdbf6857c1968b97acb3ddce9",
        "member_worker_relay.py": "f164e22d6828d1b02ec31b5f6bb6afb9274a4a63a10a07ccded5820d87fb0d1f",
        "member_worker_relay_engine.py": "08bf3c573bdc911e18fe33ada8a4edb93e4fb4c1f914eb67c10ded4be1e42ee2",
        "member_worker_relay_files.py": "918b2980880ba490b2692c657b92ec4b7523babf1e59cc8181a3fc47d25f6770",
        "member_worker_relay_protocol.py": "e55c838e08fab30de5bc27b39d7d879fe2ae7582d6b88992c7872a7098a83d2b",
        "member_worker_relay_ipc.py": "cb615f4eb1c05c9a25b878353a0d69f66ac09377644e9abfd8a4f45a8703706b",
        "member_worker_relay_proof.py": "f47b265648a52e7910e16f7f2d13c25f6a5b28c04269eae34e623414ba7f6d7b",
    },
)
OWNER_SERVICE_OCI = (
    "sha256:7aaf62283c21cccbd0661a8d93d41dec50e7c66f3dc6906e74552d8f7edd26d4",
    "01b764dadb17ed9af62db5aa0b22084b99c178f0ea4994cd66e5e00c9ccd4e95",
)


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


def read_browser_artifact(path):
    private(path)
    with path.open("rb") as stream:
        content = stream.read(BROWSER_PROOF_BYTES + 1)
    if (len(content) != BROWSER_PROOF_BYTES
            or hashlib.sha256(content).hexdigest() != BROWSER_PROOF_SHA256):
        raise ValueError("The browser proof artifact differs from its fixed size/hash admission.")
    return content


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


def fetch_relay_sources(owner, revision, pins):
    files = owner.RELAY_FILES
    if (not isinstance(pins, dict)
            or set(pins) != set(files) | {"member_worker_resources.py"}
            or not isinstance(revision, str) or len(revision) != 40
            or any(c not in "0123456789abcdef" for c in revision)
            or any(not isinstance(value, str) or len(value) != 64
                   or any(c not in "0123456789abcdef" for c in value)
                   for value in pins.values())):
        raise ValueError("The fixed relay source pin set is invalid.")
    resource = Path(__file__).with_name("member_worker_resources.py")
    if (not resource.is_file() or resource.is_symlink() or resource.stat().st_size > 65536
            or digest(resource) != pins[resource.name]):
        raise ValueError("The shared resource owner differs from the proof source pin.")
    sources = {}
    deadline = time.monotonic() + 300
    remaining = owner.RELAY_SOURCE_BUDGET
    for name in sorted(files):
        if time.monotonic() >= deadline:
            raise ValueError("Relay source download exceeded its total deadline.")
        url = f"https://raw.githubusercontent.com/Bokanovskii/grogu-openclaw/{revision}/grogu/deploy/{name}"
        request = urllib.request.Request(url, headers={"User-Agent": "grogu-offline-proof"})
        with urllib.request.urlopen(request, timeout=30) as source:
            content = source.read(remaining + 1)
        if len(content) > remaining:
            raise ValueError("Published relay source exceeds its combined code budget.")
        remaining -= len(content)
        if (not content or time.monotonic() >= deadline
                or hashlib.sha256(content).hexdigest() != pins[name]):
            raise ValueError("Published relay source differs from its byte/digest contract.")
        sources[name] = content.decode("utf-8")
    return sources


def verify_owner_service_oci(archive, image_digest):
    directory = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location(
        "member_worker_guest_inspector", directory / "member-worker-guest.py",
    )
    guest = importlib.util.module_from_spec(spec)
    # Isolated operator Python omits the trusted source directory.
    sys.path.insert(0, str(directory))
    try:
        spec.loader.exec_module(guest)
    finally:
        sys.path.pop(0)
    guest.inspect_service_oci(archive, image_digest)


def predecessor_image(source, installer):
    pin = installer.production_pins()["control.iso"]
    limit = installer.LIMITS["control.iso"]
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
            or manifest.get("kind") != installer.CONTRACT
            or manifest.get("operation") != "service"
            or not isinstance(image := manifest.get("imageDigest"), str)
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", image)):
        raise ValueError("The pinned predecessor control medium has no service image digest.")
    return image


def prepare(stage, operation, inputs=None, inputs_sha=None, recipe=None, image_digest=None,
            browser_proof_artifact=None, *, copilot_control_proof=False, owner_copilot=False,
            predecessor_control=None, fresh_install=False):
    if sys.platform != "darwin" or os.getuid() == 0:
        raise ValueError("Use the native operator Mac without sudo.")
    if operation == "service":
        if (predecessor_control is not None) == fresh_install:
            raise ValueError("Service media requires either the active predecessor control medium or a fresh install.")
    elif predecessor_control is not None or fresh_install:
        raise ValueError("Only service media accepts predecessor or fresh-install inputs.")
    if browser_proof_artifact is not None:
        if operation != "relay-proof":
            raise ValueError("The fixed browser artifact is only for operator relay-proof.")
        read_browser_artifact(browser_proof_artifact)
    if copilot_control_proof and (operation not in ("relay-proof", "service")
                                  or browser_proof_artifact is not None):
        raise ValueError("The fixed Copilot control proof requires a separate admitted relay closure.")
    production = operation == "service"
    owner_image = None
    if owner_copilot:
        if not production or copilot_control_proof:
            raise ValueError("Select owner orchestration only for service media.")
        if inputs_sha != OWNER_SERVICE_OCI[1]:
            raise ValueError("Owner orchestration requires its exact qualified OCI archive.")
        owner_image = OWNER_SERVICE_OCI[0]
    if production:
        if not stage.is_absolute() or stage.exists() or stage.is_symlink():
            raise ValueError("Production composition requires a new private stage, never a prototype.")
        if copilot_control_proof and inputs_sha != COPILOT_SERVICE_ARCHIVE:
            raise ValueError("The fixed Copilot fixture requires its exact qualified OCI archive.")
    else:
        private(stage, directory=True)
    if operation not in OPERATIONS and not production:
        raise ValueError("Unknown trusted operation.")
    if operation == "bootstrap" and (inputs or inputs_sha or recipe or image_digest):
        raise ValueError("Bootstrap does not accept image build inputs.")
    if (stage / "run").exists():
        raise ValueError("A live run owns this stage.")
    if operation in ("apt-plan", "runtime") and not (inputs and inputs_sha and recipe):
        raise ValueError("This operation requires exact-hash inputs and a reviewed recipe archive.")
    if operation in ("proof", "sandbox", "capacity", "relay-proof") or production:
        if not (inputs and inputs_sha and (image_digest or production)) or recipe:
            raise ValueError("Proof requires only a verified OCI archive and its image digest.")
        if image_digest and (not image_digest.startswith("sha256:") or len(image_digest) != 71
                or any(c not in "0123456789abcdef" for c in image_digest[7:])):
            raise ValueError("Proof requires a canonical SHA-256 image digest.")
    elif image_digest:
        raise ValueError("Only OCI proof modes accept an image digest.")
    if any((stage / name).exists() for name in
           ("control.iso", "control.sha256", "control-manifest.sha256")):
        raise ValueError("Inspect and remove the settled control medium before preparing a replacement.")
    spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("member-worker-prepare.py"))
    owner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(owner)
    if predecessor_control is not None:
        live_image_digest = predecessor_image(
            predecessor_control, owner.source_owner("member-worker-install"))
    if owner_copilot:
        revision, pins = OWNER_SERVICE_RELAY_SOURCE
    elif production:
        revision, pins = SERVICE_RELAY_SOURCE
    elif copilot_control_proof:
        revision, pins = COPILOT_RELAY_SOURCE
    else:
        revision, pins = RELAY_SOURCE_REVISION, RELAY_SOURCE_PINS
    if production:
        engine = Path(__file__).with_name("member_worker_relay_engine.py")
        if digest(engine) != pins[engine.name]:
            raise ValueError("Production guest and pinned relay engine must use matching source.")
    relay_sources = (fetch_relay_sources(owner, revision, pins)
                     if operation in ("relay-proof", "service") else None)
    if browser_proof_artifact is not None:
        try:
            definitions = ast.parse(relay_sources["member_worker_relay_proof.py"]).body
        except SyntaxError as error:
            raise ValueError("The pinned browser proof source is invalid.") from error
        if sum(isinstance(node, ast.FunctionDef) and node.name == "run_mcp"
               for node in definitions) != 1:
            raise ValueError("The pinned relay closure lacks its finite run_mcp entrypoint.")
    limits = owner.service_limits() if production else None
    media_limit = limits["control.iso"] if production else LIMIT
    if production:
        pins = owner.production_relay_pins(relay_sources, copilot_control_proof=copilot_control_proof,
                                          owner_image=owner_image)
        if (pins.get("copilotControlProof") is True) != (copilot_control_proof or owner_copilot):
            raise ValueError("Service relay pins differ from the selected Copilot proof mode.")
        admitted_digest = pins["image"].removeprefix("docker.io/library/grogu-runtime@")
        if image_digest and image_digest != admitted_digest:
            raise ValueError("A candidate cannot replace the relay owner's admitted image.")
        if pins["seccompSha256"] != PINS["seccomp.json"][1]:
            raise ValueError("Production composition differs from the admitted ordinary seccomp profile.")
        image_digest = admitted_digest
        if fresh_install:
            live_image_digest = image_digest
        private(inputs)
        if inputs.stat().st_size > media_limit or digest(inputs) != inputs_sha:
            raise ValueError("Production image differs from its bounded delivery hash.")
        with tarfile.open(inputs) as archive:
            safe_entries(archive, media_limit)
        if owner_copilot:
            verify_owner_service_oci(inputs, image_digest)
        owner.prepare(stage, production=True)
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
        ("inputs.tar", inputs, inputs_sha), ("recipe.tar", recipe, None),
        ("browser.mjs", browser_proof_artifact, BROWSER_PROOF_SHA256),
    ):
        if source is None:
            continue
        if name == "browser.mjs":
            content = read_browser_artifact(source)
            copied = directory / name
            with copied.open("xb") as outgoing:
                outgoing.write(content)
            copied.chmod(0o600)
            content = read_browser_artifact(copied)
            files[name] = {"sha256": hashlib.sha256(content).hexdigest(), "bytes": len(content)}
            continue
        private(source)
        limit = 2 * 1024**2 if name == "recipe.tar" else media_limit
        if source.stat().st_size > limit or (expected and digest(source) != expected):
            raise ValueError("Build input exceeds its budget or differs from the delivery hash.")
        with tarfile.open(source) as archive:
            safe_entries(archive, limit)
        with source.open("rb") as incoming, (directory / name).open("xb") as outgoing:
            while chunk := incoming.read(1024 * 1024):
                outgoing.write(chunk)
        copied = directory / name
        files[name] = {"sha256": digest(copied), "bytes": copied.stat().st_size}
    if sum(item["bytes"] for item in files.values()) > media_limit:
        raise ValueError("Combined control media exceeds its fixed composition limit.")
    manifest = directory / "manifest.json"
    data = {"kind": "member-worker-service-v1" if production else "grogu-trusted-build-v1",
            "operation": operation, "files": files}
    if image_digest:
        data["imageDigest"] = image_digest
    if production:
        data["liveImageDigest"] = live_image_digest
    if copilot_control_proof or owner_copilot:
        data["copilotControlProof"] = True
    if owner_copilot:
        data["ownerCopilot"] = True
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
    owner.write_seed(stage, operation=operation, manifest_sha=digest(manifest),
                     relay_sources=relay_sources,
                     relay_revision=revision if relay_sources is not None else None,
                     copilot_control_proof=production and copilot_control_proof,
                     owner_image=owner_image)
    for path in directory.iterdir():
        path.unlink()
    directory.rmdir()
    if production:
        subprocess.run(["bash", str(Path(__file__).with_name("member-worker-build.sh")),
                        str(stage), "--service"], check=True, timeout=300)
        (stage / "worker").chmod(0o600)
        for name in ("control.sha256", "control-manifest.sha256"):
            (stage / name).unlink()
        print(json.dumps({"contract": "member-worker-service-v1", "featureReady": False,
                          "inputs": service_payload(stage, limits)}, sort_keys=True))
        return
    print(f"Read-only media ready for {operation}; member execution remains disabled.")


def service_payload(stage, limits):
    private(stage, directory=True)
    if {path.name for path in stage.iterdir()} != set(limits):
        raise ValueError("Production composition must contain exactly the installer's six inputs.")
    receipt = {}
    for name, limit in limits.items():
        path = stage / name
        private(path)
        size = path.stat().st_size
        if not 0 < size <= limit:
            raise ValueError("Production input exceeds its installer slot: " + name)
        receipt[name] = {"bytes": size, "sha256": digest(path)}
    return receipt


def refresh_seed(stage, operation):
    if operation == "service":
        raise ValueError("Production boot time comes from the native owner, never a refreshed seed.")
    private(stage, directory=True)
    for name in ("control.iso", "control.sha256", "control-manifest.sha256"):
        private(stage / name)
    if (stage / "run").exists() or digest(stage / "control.iso") != (stage / "control.sha256").read_text():
        raise ValueError("A live run or changed medium prevents seed refresh.")
    spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("member-worker-prepare.py"))
    owner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(owner)
    relay_sources = (fetch_relay_sources(owner, RELAY_SOURCE_REVISION, RELAY_SOURCE_PINS)
                     if operation == "relay-proof" else None)
    owner.write_seed(stage, operation, (stage / "control-manifest.sha256").read_text(),
                     relay_sources, RELAY_SOURCE_REVISION if relay_sources is not None else None)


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
    parser.add_argument("operation", choices=OPERATIONS + ("service",))
    parser.add_argument("--inputs", type=Path)
    parser.add_argument("--inputs-sha256")
    parser.add_argument("--recipe", type=Path)
    parser.add_argument("--image-digest")
    predecessor = parser.add_mutually_exclusive_group()
    predecessor.add_argument("--predecessor-control-stdin", action="store_true",
                             help="Read the active control ISO and verify the predecessor installer pin.")
    predecessor.add_argument("--fresh-install", action="store_true",
                             help="Compose for a new worker with no installed predecessor.")
    parser.add_argument("--browser-proof-artifact", type=Path,
                        help="Exact admitted per-job browser artifact; operator relay-proof only.")
    parser.add_argument("--copilot-control-proof", action="store_true",
                        help="Select the fixed SDK control proof for relay-proof or service media.")
    parser.add_argument("--owner-copilot", action="store_true",
                        help="Select the exact qualified OCI and relay closure for native Copilot.")
    parser.add_argument("--refresh-seed", action="store_true")
    parser.add_argument("--export-plan", action="store_true")
    args = parser.parse_args()
    try:
        if (args.refresh_seed or args.export_plan) and (args.inputs or args.inputs_sha256 or args.recipe
                                                      or args.image_digest or args.predecessor_control_stdin
                                                      or args.fresh_install
                                                      or args.browser_proof_artifact
                                                      or args.copilot_control_proof or args.owner_copilot):
            raise ValueError("Seed refresh and plan export do not accept build inputs.")
        if args.export_plan:
            if args.operation != "apt-plan" or args.refresh_seed:
                raise ValueError("Plan export requires only apt-plan mode.")
            export_plan(args.stage)
        elif args.refresh_seed:
            refresh_seed(args.stage, args.operation)
        else:
            prepare(args.stage, args.operation, args.inputs, args.inputs_sha256, args.recipe,
                    args.image_digest, args.browser_proof_artifact,
                    copilot_control_proof=args.copilot_control_proof, owner_copilot=args.owner_copilot,
                    predecessor_control=sys.stdin.buffer if args.predecessor_control_stdin else None,
                    fresh_install=args.fresh_install)
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Control media preparation failed: {error}")
