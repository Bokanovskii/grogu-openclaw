"""Prepare pinned offline boot artifacts in a new private operator directory."""

import base64
import ast
import gzip
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import time
import urllib.request

BASE = "https://cloud-images.ubuntu.com/releases/noble/release-20261017/"
PINS = {
    "ubuntu-24.04-server-cloudimg-arm64.tar.gz":
        "8f9178835f6535cbc2e65eb7a8e7f705d4a145df2fa67d8da3896b40c1304097",
    "unpacked/ubuntu-24.04-server-cloudimg-arm64-vmlinuz-generic":
        "353bab8eeaad9caf931dd85fd7a7bf8800d2669d759c0369ffaba7abc03a7aff",
    "unpacked/ubuntu-24.04-server-cloudimg-arm64-initrd-generic":
        "86e1b682fc0655e7b6d455c44f8ea2d7f0d35a8ff097e292da6ee46a206041fd",
}
ROOT_CHECK_PACKAGE = (
    "https://ports.ubuntu.com/ubuntu-ports/pool/universe/e/e2fsprogs/"
    "e2fsck-static_1.47.0-2.4~exp1ubuntu4.1_arm64.deb"
)
ROOT_CHECK_PACKAGE_SHA256 = "0a3d402fd7c7c07f63b8104d84a47378f57022e7c816190e6cc99950492d8cae"
PREMOUNT_ORDER = "scripts/local-premount/ORDER"
ROOT_CHECK_HOOK = "scripts/local-premount/grogu-root-check"
PROTOTYPE_ROOT_ARCHIVE_LIMIT = 8 * 1024**3
WORKER_DISK_BYTES = 64 * 1024**3
RELAY_FILES = (
    "member_worker_relay.py", "member_worker_relay_protocol.py",
    "member_worker_relay_files.py", "member_worker_relay_file_worker.py",
    "member_worker_relay_engine.py", "member_worker_relay_network.py",
    "member_worker_relay_ipc.py", "member_worker_relay_proof.py",
)
RELAY_SOURCE_BUDGET = 512 * 1024


def source_owner(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def service_limits():
    installer = source_owner("member-worker-install")
    if installer.CONTRACT != "member-worker-service-v1":
        raise ValueError("The production installer contract is unavailable.")
    return installer.LIMITS


def production_relay_pins(sources, *, copilot_control_proof=False, owner_image=None):
    if not isinstance(sources, dict) or set(sources) != set(RELAY_FILES):
        raise ValueError("Production composition needs its exact admitted relay closure.")
    try:
        tree = ast.parse(sources["member_worker_relay.py"])
    except (SyntaxError, TypeError) as error:
        raise ValueError("The relay production source is invalid.") from error
    assignments = [node for node in tree.body if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == "PRODUCTION_PINS"
                           for target in node.targets)]
    if len(assignments) != 1:
        raise ValueError("The relay owner must supply one literal production admission.")
    try:
        pins = ast.literal_eval(assignments[0].value)
    except (ValueError, TypeError) as error:
        raise ValueError("The relay production admission must be literal data.") from error
    root = source_owner("member_worker_resources").GUEST_ROOT
    base = {"image", "seccomp", "seccompSha256"}
    if (not isinstance(pins, dict)
            or (set(pins) != base and (set(pins) != base | {"copilotControlProof"}
                                      or pins["copilotControlProof"] is not True))
            or not all(isinstance(pins[name], str) for name in base)
            or pins["seccomp"] != str(root / "seccomp.json")
            or not pins["image"].startswith("docker.io/library/grogu-runtime@sha256:")
            or len(pins["image"].removeprefix("docker.io/library/grogu-runtime@sha256:")) != 64
            or any(c not in "0123456789abcdef" for c in
                   pins["image"].removeprefix("docker.io/library/grogu-runtime@sha256:"))
            or len(pins["seccompSha256"]) != 64
            or any(c not in "0123456789abcdef" for c in pins["seccompSha256"])):
        raise ValueError("Production relay admission is absent or invalid. Composition remains disabled.")
    if owner_image is not None:
        if not isinstance(owner_image, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", owner_image):
            raise ValueError("Owner media needs its exact OCI manifest digest.")
        return {
            **pins,
            "image": "docker.io/library/grogu-runtime@" + owner_image,
            "copilotControlProof": True,
            "ownerCopilot": True,
        }
    if copilot_control_proof:
        return {
            **pins,
            "image": "docker.io/library/grogu-runtime@sha256:7c6ca598e119676c4dae849d9c2a8283200386e2cb5ba08f5a2c81c36b3d8355",
            "copilotControlProof": True,
        }
    return pins


def copy_bounded(source, destination, limit):
    total = 0
    while chunk := source.read(1024 * 1024):
        total += len(chunk)
        if total > limit:
            raise ValueError("The boot artifact exceeds its size limit.")
        destination.write(chunk)


def download(name, destination):
    digest = hashlib.sha256()
    with urllib.request.urlopen(BASE + name, timeout=60) as source:
        with destination.open("xb") as output:
            total = 0
            while chunk := source.read(1024 * 1024):
                total += len(chunk)
                if total > 1024**3:
                    raise ValueError("The download exceeds 1 GiB.")
                digest.update(chunk)
                output.write(chunk)
    if digest.hexdigest() != PINS[name]:
        raise ValueError("The official artifact does not match its source pin.")


def cpio_entries(data, start=0):
    offset = start
    while data[offset:offset + 6] == b"070701":
        size = int(data[offset + 54:offset + 62], 16)
        namesize = int(data[offset + 94:offset + 102], 16)
        offset += 110
        name = data[offset:offset + namesize - 1]
        offset = (offset + namesize + 3) & ~3
        end = (offset + size + 3) & ~3
        if end > len(data) or not namesize:
            break
        yield name, offset, size, end
        offset = end
        if name == b"TRAILER!!!":
            return
    raise ValueError("The pinned initrd has an unexpected cpio archive.")


def cpio_entry(name, data, mode, number):
    name = name.encode() + b"\0"
    values = (number, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(name), 0)
    header = b"070701" + "".join(f"{value:08x}" for value in values).encode() + name
    return header + b"\0" * (-len(header) % 4) + data + b"\0" * (-len(data) % 4)


def add_root_check(raw, package, output, limit):
    base = raw.read_bytes()
    if hashlib.sha256(base).hexdigest() != PINS["unpacked/ubuntu-24.04-server-cloudimg-arm64-initrd-generic"]:
        raise ValueError("The root check requires the exact pinned stock initrd.")
    if hashlib.sha256(package.read_bytes()).hexdigest() != ROOT_CHECK_PACKAGE_SHA256:
        raise ValueError("The static ext4 checker has an unexpected package digest.")
    _, _, _, end = list(cpio_entries(base))[-1]
    compressed = base[end:].lstrip(b"\0")
    if not compressed.startswith(b"\x28\xb5\x2f\xfd"):
        raise ValueError("The pinned stock initrd has an unexpected compression format.")
    main = subprocess.run(["zstd", "-dc"], input=compressed, check=True,
                          stdout=subprocess.PIPE, timeout=30).stdout
    order = [main[start:start + size] for name, start, size, _ in cpio_entries(main)
             if name == PREMOUNT_ORDER.encode()]
    if len(order) != 1 or not order[0].endswith(b"\n"):
        raise ValueError("The stock initrd is missing its fixed pre-mount order.")
    archive = subprocess.run(["/usr/bin/ar", "-p", package, "data.tar.zst"], check=True,
                             stdout=subprocess.PIPE, timeout=30).stdout
    archive = subprocess.run(["zstd", "-dc"], input=archive, check=True,
                             stdout=subprocess.PIPE, timeout=30).stdout
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as bundle:
        member = bundle.getmember("./usr/sbin/e2fsck.static")
        if not member.isfile() or not 0 < member.size <= 4 * 1024**2:
            raise ValueError("The fixed ext4 checker package payload is invalid.")
        checker = bundle.extractfile(member).read()
    hook = Path(__file__).with_name("member-worker-root-check.sh").read_bytes()
    overlay = b"".join(cpio_entry(name, data, mode, number) for number, (name, data, mode)
                       in enumerate((
                           ("usr/sbin", b"", 0o040755),
                           ("usr/sbin/grogu-e2fsck", checker, 0o100755),
                           (ROOT_CHECK_HOOK, hook, 0o100755),
                           (PREMOUNT_ORDER, order[0] + f'/{ROOT_CHECK_HOOK} "$@"\n'.encode(), 0o100644),
                           ("TRAILER!!!", b"", 0),
                       ), 1))
    padding = b"\0" * (-len(base) % 4)
    if len(base) + len(padding) + len(overlay) > limit:
        raise ValueError("The initrd with the ext4 checker exceeds its installer slot.")
    with output.open("xb") as destination:
        destination.write(base)
        destination.write(padding)
        destination.write(overlay)


def extract_root(archive_path, destination, limit=PROTOTYPE_ROOT_ARCHIVE_LIMIT):
    with tarfile.open(archive_path, "r:gz") as archive:
        entries = archive.getmembers()
        if len(entries) != 2 or {entry.name for entry in entries} != {
            "README", "noble-server-cloudimg-arm64.img"
        }:
            raise ValueError("The official archive has unexpected entries.")
        if any(not entry.isfile() for entry in entries):
            raise ValueError("The official archive contains a link or special file.")
        entry = archive.getmember("noble-server-cloudimg-arm64.img")
        if not 0 < entry.size <= limit:
            raise ValueError("The root filesystem exceeds the fixed disk.")
        with archive.extractfile(entry) as source, destination.open("xb") as output:
            copy_bounded(source, output, limit)


def relay_seed_files(sources, revision):
    expected = set(RELAY_FILES)
    if (not isinstance(sources, dict) or set(sources) != expected
            or not isinstance(revision, str) or len(revision) != 40
            or any(c not in "0123456789abcdef" for c in revision)):
        raise ValueError("The fixed relay proof requires its exact published source set and revision.")
    result = ""
    total = 0
    for name in sorted(expected):
        source = sources[name]
        if not isinstance(source, str) or not source:
            raise ValueError("Relay proof source must be nonempty text.")
        content_bytes = source.encode()
        total += len(content_bytes)
        if total > RELAY_SOURCE_BUDGET:
            raise ValueError("Relay proof source exceeds its combined code budget.")
        contents = base64.b64encode(content_bytes).decode("ascii")
        result += f"""  - path: /usr/local/lib/{name}
    owner: root:root
    permissions: '0600'
    encoding: b64
    content: {contents}
"""
    return result


def seed_user_data(probe, operation=None, manifest_sha=None, relay_sources=None, relay_revision=None,
                   *, copilot_control_proof=False, owner_image=None):
    # NoCloud reads this trusted material from a read-only block device, not a host mount.
    if operation not in ("relay-proof", "service") and (relay_sources is not None or relay_revision is not None):
        raise ValueError("Only the fixed relay proof accepts published relay source.")
    if owner_image is not None and operation != "service":
        raise ValueError("Owner orchestration media is service-only.")
    contents = "\n".join("      " + line for line in probe.splitlines())
    control = ""
    if operation:
        if operation not in ("bootstrap", "apt-plan", "runtime", "proof", "sandbox", "capacity", "relay-proof", "service"):
            raise ValueError("Unknown trusted control operation.")
        if len(manifest_sha or "") != 64 or any(c not in "0123456789abcdef" for c in manifest_sha):
            raise ValueError("The control manifest needs a SHA-256 pin.")
        resources = Path(__file__).with_name("member_worker_resources.py").read_bytes()
        if not 0 < len(resources) <= 65536:
            raise ValueError("The shared resource source exceeds its code budget.")
        source = Path(__file__).with_name("member-worker-guest.py").read_text()
        prefix = f"OPERATION = {operation!r}\nMANIFEST_SHA = {manifest_sha!r}\n"
        if operation != "service":
            prefix += f"OPERATOR_EPOCH = {int(time.time())!r}\n"
        source = prefix + source
        if operation in ("relay-proof", "service"):
            if operation == "service":
                pins = production_relay_pins(relay_sources, copilot_control_proof=copilot_control_proof,
                                             owner_image=owner_image)
                if copilot_control_proof or owner_image is not None:
                    source = f"SERVICE_PROOF_PINS = {pins!r}\n" + source
            control += relay_seed_files(relay_sources, relay_revision)
            pins = {name: hashlib.sha256(text.encode()).hexdigest()
                    for name, text in relay_sources.items()}
            pins["member_worker_resources.py"] = hashlib.sha256(resources).hexdigest()
            source = (f"RELAY_SOURCE_REVISION = {relay_revision!r}\n"
                      f"RELAY_SOURCE_SHA256 = {pins!r}\n") + source
        relay_control = control
        control = "\n".join("      " + line for line in source.splitlines())
        control = f"""  - path: /usr/local/lib/member-worker-guest.py
    owner: root:root
    permissions: '0600'
    content: |
{control}
"""
        resource_content = base64.b64encode(resources).decode("ascii")
        control += f"""  - path: /usr/local/lib/member_worker_resources.py
    owner: root:root
    permissions: '0600'
    encoding: b64
    content: {resource_content}
"""
        control += relay_control
        if operation == "capacity":
            probe_source = Path(__file__).with_name("member-worker-capacity.mjs").read_text()
            if len(probe_source.encode()) > 65536:
                raise ValueError("The fixed operator probe exceeds its code budget.")
            probe_source = "\n".join("      " + line for line in probe_source.splitlines())
            control += f"""  - path: /usr/local/lib/member-worker-capacity.mjs
    owner: root:root
    permissions: '0600'
    content: |
{probe_source}
"""
    command = "member-worker-guest.py" if operation else "member-worker-health.py"
    run = ("runcmd:\n"
           "  - [modprobe, vmw_vsock_virtio_transport]\n"
           f"  - [python3, -I, -S, /usr/local/lib/{command}]\n")
    if operation == "service":
        control += """  - path: /etc/systemd/journald.conf.d/50-grogu-worker.conf
    owner: root:root
    permissions: '0644'
    content: |
      [Journal]
      Storage=volatile
      RuntimeMaxUse=16M
      # Carry PID 1's stop-post timeout to the kernel console without synchronous tty forwarding.
      ForwardToKMsg=yes
      MaxLevelKMsg=warning
  - path: /etc/grogu-member-worker-tmpfiles.conf
    owner: root:root
    permissions: '0644'
    content: |
      e /tmp - - - 7d
      e /var/tmp - - - 30d
      x /tmp/systemd-private-*
      x /var/tmp/systemd-private-*
      R /var/log/journal - - - -
      R /var/lib/grogu-worker/service-layout - - - -
  - path: /etc/systemd/system/grogu-member-cleanup.service
    owner: root:root
    permissions: '0644'
    content: |
      [Unit]
      Description=Request Grogu worker disk maintenance
      Requisite=grogu-member-runtime-v2.service
      After=grogu-member-runtime-v2.service
      [Service]
      Type=oneshot
      ExecStart=/usr/bin/systemctl kill --kill-whom=main --signal=USR1 grogu-member-runtime-v2.service
  - path: /etc/systemd/system/grogu-member-cleanup.timer
    owner: root:root
    permissions: '0644'
    content: |
      [Unit]
      Description=Run Grogu worker disk maintenance hourly
      PartOf=grogu-member-runtime-v2.service
      [Timer]
      OnActiveSec=1h
      OnUnitActiveSec=1h
  - path: /etc/systemd/system/grogu-member-runtime-v2.service
    owner: root:root
    permissions: '0600'
    content: |
      [Unit]
      Description=Grogu private member worker
      Requires=cloud-final.service
      Wants=grogu-member-cleanup.timer
      After=cloud-final.service
      [Service]
      Type=simple
      StateDirectory=grogu-worker-death
      StateDirectoryMode=0700
      ExecStart=/usr/bin/python3 -B -I -S /usr/local/lib/member-worker-guest.py
      ExecStopPost=/usr/bin/python3 -B -I -S /usr/local/lib/member-worker-guest.py --record-service-exit
      # Let the relay remove containers before systemd kills the remaining engine processes.
      KillMode=mixed
      TimeoutStopSec=15
      Restart=no
  - path: /var/lib/cloud/scripts/per-boot/grogu-member-runtime
    owner: root:root
    permissions: '0700'
    content: |
      #!/bin/sh
      set -eu
      modprobe vmw_vsock_virtio_transport
      systemctl daemon-reload
      # This script runs inside the cloud-final job the service waits for.
      exec systemctl start --no-block grogu-member-runtime-v2.service
"""
        run = ""
    return f"""#cloud-config
users: []
disable_root: true
ssh_pwauth: false
growpart:
  mode: off
resize_rootfs: false
package_update: false
package_upgrade: false
write_files:
  - path: /usr/local/lib/member-worker-health.py
    owner: root:root
    permissions: '0600'
    content: |
{contents}
{control}{run}
"""


def write_seed(stage, operation=None, manifest_sha=None, relay_sources=None, relay_revision=None,
               *, copilot_control_proof=False, owner_image=None):
    seed = stage / "seed"
    seed.mkdir(mode=0o700)
    probe = Path(__file__).with_name("member-worker-health.py").read_text()
    user_data = seed_user_data(probe, operation, manifest_sha, relay_sources, relay_revision,
                              copilot_control_proof=copilot_control_proof, owner_image=owner_image)
    (seed / "user-data").write_text(user_data)
    network_config = ("version: 2\nethernets:\n  eth0:\n    dhcp4: true\n"
                      if operation == "service" else "version: 2\nethernets: {}\n")
    instance = ("member-worker-service-" +
                hashlib.sha256((user_data + "\0" + network_config).encode()).hexdigest()
                if operation == "service" else "grogu-native-prototype-v1")
    (seed / "meta-data").write_text(f"instance-id: {instance}\n")
    (seed / "network-config").write_text(network_config)
    # The operator can replace only the settled stage's named seed, never a live run.
    if (stage / "run").exists():
        raise ValueError("A live run owns this seed.")
    (stage / "seed.iso").unlink(missing_ok=True)
    subprocess.run([
        "/usr/bin/hdiutil", "makehybrid", "-iso", "-joliet",
        "-default-volume-name", "cidata", "-o", str(stage / "seed.iso"), str(seed)
    ], check=True, stdout=subprocess.DEVNULL, timeout=300)
    (stage / "seed.iso").chmod(0o600)
    for name in ("user-data", "meta-data", "network-config"):
        (seed / name).unlink()
    seed.rmdir()


def prepare(stage, production=False):
    if sys.platform != "darwin" or os.uname().machine != "arm64" or os.getuid() == 0:
        raise ValueError("Prepare as the operator on an arm64 Mac, without sudo.")
    if not stage.is_absolute() or stage.exists() or stage.is_symlink():
        raise ValueError("Supply a new absolute staging directory.")
    parent = stage.parent
    info = parent.stat()
    if parent.resolve() != parent or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise ValueError("The parent must be operator-owned and not writable by others.")
    stage.mkdir(mode=0o700)
    # Failed preparation retains its named private directory for inspection, never a backup.
    for index, name in enumerate(PINS):
        download(name, stage / f"download-{index}")
    limits = service_limits() if production else None
    extract_root(stage / "download-0", stage / "root.img",
                 limits["root.img"] if production else PROTOTYPE_ROOT_ARCHIVE_LIMIT)
    with gzip.open(stage / "download-1", "rb") as source:
        with (stage / "kernel").open("xb") as output:
            copy_bounded(source, output, limits["kernel"] if production else 128 * 1024**2)
    if production:
        package = stage / "checker.deb"
        with urllib.request.urlopen(ROOT_CHECK_PACKAGE, timeout=60) as source, package.open("xb") as output:
            copy_bounded(source, output, 2 * 1024**2)
        add_root_check(stage / "download-2", package, stage / "initrd", limits["initrd"])
        package.unlink()
        (stage / "download-2").unlink()
    else:
        (stage / "download-2").rename(stage / "initrd")
    if not production:
        write_seed(stage)
    for item in stage.iterdir():
        if item.is_file():
            item.chmod(0o600)
    for name in ("download-0", "download-1"):
        (stage / name).unlink()
    print("Prepared pinned Noble offline boot artifacts. No VM or service started.")


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 member-worker-prepare.py /absolute/new/private/stage")
    try:
        prepare(Path(sys.argv[1]))
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Offline preparation failed: {error}")
