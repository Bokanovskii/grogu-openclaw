"""Stage public build inputs on the trusted operator side, never in member jobs."""

import argparse
import hashlib
import json
import lzma
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request


SOURCE = Path(__file__).resolve().parent
SNAPSHOT = "https://snapshot.ubuntu.com/ubuntu/20261128T000000Z/"
BASE = "sha256:cd04f18ea6639206fcecf4c148bde909cd08098e1d0569117c2af59242059558"


def download(url, destination, digest, headers=None):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_file():
        with destination.open("rb") as existing:
            if hashlib.file_digest(existing, "sha256").hexdigest() == digest:
                return
    temporary = destination.with_name(destination.name + ".partial")
    try:
        hasher = hashlib.sha256()
        request = urllib.request.Request(url, headers=headers or {})
        with urllib.request.urlopen(request, timeout=60) as response, temporary.open("wb") as output:
            while chunk := response.read(1024 * 1024):
                hasher.update(chunk)
                output.write(chunk)
        if hasher.hexdigest() != digest:
            raise RuntimeError(f"SHA-256 mismatch: {destination.name}")
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def stage_base(root):
    token_url = "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/ubuntu:pull"
    with urllib.request.urlopen(token_url, timeout=60) as response:
        token = json.load(response)["token"]
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.oci.image.manifest.v1+json",
    }
    registry = "https://registry-1.docker.io/v2/library/ubuntu/"
    layout = root / "base-oci"
    manifest_path = layout / "blobs/sha256" / BASE.split(":")[1]
    download(registry + "manifests/" + BASE, manifest_path, BASE.split(":")[1], headers)
    manifest = json.loads(manifest_path.read_bytes())
    for descriptor in [manifest["config"], *manifest["layers"]]:
        digest = descriptor["digest"]
        if not digest.startswith("sha256:"):
            raise RuntimeError("Unsupported base blob digest.")
        download(registry + "blobs/" + digest,
                 layout / "blobs/sha256" / digest.split(":")[1], digest.split(":")[1], headers)
    config = json.loads((layout / "blobs/sha256" / manifest["config"]["digest"].split(":")[1]).read_bytes())
    if config["architecture"] != "arm64" or config["os"] != "linux":
        raise RuntimeError("Base image is not native Linux arm64.")
    (layout / "oci-layout").write_text(json.dumps({"imageLayoutVersion": "1.0.0"}) + "\n")
    (layout / "index.json").write_text(json.dumps({
        "schemaVersion": 2,
        "manifests": [{
            "mediaType": manifest["mediaType"], "digest": BASE,
            "size": manifest_path.stat().st_size,
            "platform": {"os": "linux", "architecture": "arm64"},
            "annotations": {"org.opencontainers.image.ref.name": "ubuntu-base"},
        }],
    }) + "\n")


def stage_indexes(root):
    for entry in (SOURCE / "apt-releases.sha256").read_text().splitlines():
        digest, relative = entry.split()
        suite = relative.split("/")[0]
        release = root / "apt-repo/dists" / relative
        download(SNAPSHOT + "dists/" + relative, release, digest)
        lines = release.read_text().split("SHA256:\n", 1)[1].splitlines()
        checksums = {}
        for line in lines:
            parts = line.split()
            if len(parts) != 3 or len(parts[0]) != 64:
                break
            checksums[parts[2]] = parts[0]
        for component in ["main", "universe"]:
            index = component + "/binary-arm64/Packages.xz"
            download(SNAPSHOT + f"dists/{suite}/" + index,
                     root / "apt-repo/dists" / suite / index, checksums[index])


def stage_debs(root, plan):
    packages = {}
    for index in (root / "apt-repo/dists").glob("*/*/binary-arm64/Packages.xz"):
        with lzma.open(index, "rt") as stream:
            record = {}
            for line in stream:
                if line == "\n":
                    if "Filename" in record and "SHA256" in record:
                        packages[record["Filename"]] = record["SHA256"]
                    record = {}
                elif not line[0].isspace() and ": " in line:
                    key, value = line.rstrip("\n").split(": ", 1)
                    record[key] = value
    count = 0
    for line in plan.read_text().splitlines():
        if not line.startswith("'"):
            continue
        uri = urllib.parse.unquote(shlex.split(line)[0])
        prefix = "file:/opt/artifacts/apt-repo/"
        if not uri.startswith(prefix):
            raise RuntimeError("APT plan refers outside the staged repository.")
        relative = uri[len(prefix):]
        if not relative.startswith("pool/") or ".." in Path(relative).parts:
            raise RuntimeError("Invalid APT package path.")
        download(SNAPSHOT + relative, root / "apt-repo" / relative, packages[relative])
        count += 1
    if count == 0:
        raise RuntimeError("APT plan contains no package downloads; inspect the resolver output.")
    print(f"Staged {count} signed-index-pinned APT package requests.")


def stage_npm_cache(root):
    with tempfile.TemporaryDirectory(prefix="member-npm-") as directory:
        for name in ["package.json", "package-lock.json"]:
            shutil.copyfile(SOURCE / name, Path(directory) / name)
        subprocess.run([
            "npm", "ci", "--cache", str(root / "npm-cache"),
            "--registry", "https://registry.npmjs.org", "--ignore-scripts",
            "--os=linux", "--cpu=arm64", "--libc=glibc",
            "--omit=dev", "--no-audit", "--no-fund",
        ], check=True, cwd=directory)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Task-owned artifacts directory outside git")
    parser.add_argument("--apt-plan", type=Path, help="Complete only the guest-resolved DEB closure")
    args = parser.parse_args()
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=True)
    if args.apt_plan:
        stage_debs(root, args.apt_plan)
        return
    stage_base(root)
    stage_indexes(root)
    urls = {
        "node-v26.13.1-linux-arm64.tar.xz":
            "https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-arm64.tar.xz",
        "chrome-linux-arm64.zip":
            "https://cdn.playwright.dev/builds/cft/159.0.8154.6/linux-arm64/chrome-linux-arm64.zip",
    }
    for entry in (SOURCE / "artifacts.sha256").read_text().splitlines():
        digest, filename = entry.split()
        download(urls[filename], root / "binaries" / filename, digest)
    subprocess.run([
        sys.executable, "-m", "pip", "download", "--require-hashes", "--only-binary=:all:",
        "--platform", "manylinux_2_28_aarch64", "--platform", "manylinux2014_aarch64",
        "--python-version", "3.12", "--implementation", "cp", "--abi", "cp312",
        "--dest", str(root / "wheels"), "-r", str(SOURCE / "requirements.txt"),
    ], check=True)
    stage_npm_cache(root)
    print("Initial inputs staged. Guest APT planning and DEB completion are still required.")


if __name__ == "__main__":
    main()
