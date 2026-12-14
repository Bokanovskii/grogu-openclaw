"""Build the signed personal-reader companion for a prepared backend release."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
CALENDAR = HERE.parent / "protected" / "calendar-mcp"
LABEL = "ai.grogu.personal-reader"
CALENDAR_ID = "ai.grogu.calendar-reader"
APP = "Grogu Calendar Reader.app"
ARTIFACT = "personal-reader"
SEAGLASS_REVISION = "138d346514598a2293e273fe1468cdb38e0a5b75"
SEAGLASS_ENTRY = "bin/ai.grogu.seaglass-reader"
SEAGLASS_NATIVE = {
    SEAGLASS_ENTRY, "lib/libpython3.13.dylib", "lib/python3.13/lib-dynload/_sqlite3.so",
}
SEAGLASS_HOST = {"deps/grogu_seaglass_reader.py", "deps/reader_host.py"}
SEAGLASS_DRY_TEAM = "32NXR5CK7C"
SEAGLASS_DRY_REVISION = "ce4d6c4ea972239744508a0c89d4a91f403109c2"
# Seaglass #8's tools/reader/host.py, copied byte for byte into the inventory.
SEAGLASS_DRY_HOST_SHA256 = "ea86c129d20687d68d325a38e3f765d0b22b0879add3f876e4059bdbbaac5dc9"
MACHO_MAGIC = {
    bytes.fromhex(value) for value in (
        "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca",
    )
}
SHA256 = re.compile("[0-9a-f]{64}")
CALENDAR_FILES = ("Contents/Info.plist", f"Contents/MacOS/{CALENDAR_ID}", "Contents/_CodeSignature/CodeResources")
COMPILER = [
    "/usr/bin/xcrun", "swiftc", "-warnings-as-errors",
    "-target", "arm64-apple-macosx14.0",
]


def canonical(value):
    return (
        isinstance(value, str)
        and re.fullmatch(r"/[A-Za-z0-9._/-]+", value)
        and all(part not in ("", ".", "..") for part in value.split("/")[1:])
    )


def read_pins(path):
    with path.open("rb") as stream:
        data = stream.read(16 * 1024 + 1)
    if len(data) > 16 * 1024:
        raise ValueError("Reader release pins exceed 16 KiB.")
    pins = json.loads(data, object_pairs_hook=unique_fields)
    if not isinstance(pins, dict) or set(pins) != {
        "node", "source", "nodeSha256", "loaderSha256", "entrySha256", "tls",
    }:
        raise ValueError("Unrecognized reader release pins.")
    if not all(canonical(pins[key]) for key in ("node", "source")):
        raise ValueError("Node and source pins require canonical absolute paths.")
    tls = pins["tls"]
    if (
        not isinstance(tls, dict) or set(tls) != {"ca", "cert", "key"}
        or not all(canonical(value) for value in tls.values())
        or len(set(tls.values())) != 3
    ):
        raise ValueError("Use three distinct canonical reader TLS paths.")
    if not all(
        isinstance(pins[key], str) and SHA256.fullmatch(pins[key])
        for key in ("nodeSha256", "loaderSha256", "entrySha256")
    ):
        raise ValueError("Node, loader, and service entry require SHA-256 pins.")
    return pins


def unique_fields(pairs):
    value = {}
    for key, entry in pairs:
        if key in value:
            raise ValueError("Duplicate reader release pin.")
        value[key] = entry
    return value


def calendar_requirement(team):
    if not re.fullmatch("[A-Z0-9]{10}", team):
        raise ValueError("An Apple Developer Team ID is required.")
    return (
        f'identifier "{CALENDAR_ID}" and anchor apple generic'
        f' and certificate leaf[subject.OU] = "{team}"'
        " and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
    )


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(128 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check_seaglass_payload(payload, manifest, expected, *, signed=False, source_revision=SEAGLASS_REVISION):
    """Check a prepared candidate without executing or signing any of its files."""
    with manifest.open("rb") as stream:
        data = stream.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024 or not SHA256.fullmatch(expected) or (
        hashlib.sha256(data).hexdigest() != expected
    ):
        raise ValueError("Seaglass requires the independently reviewed manifest SHA-256.")
    pins = json.loads(data, object_pairs_hook=unique_fields)
    if not isinstance(pins, dict) or set(pins) != {"sourceRevision", "pythonVersion", "files"}:
        raise ValueError("Unrecognized Seaglass payload manifest.")
    version = pins["pythonVersion"]
    files = pins["files"]
    if pins["sourceRevision"] != source_revision or not isinstance(version, str) or (
        not re.fullmatch(r"3\.(11|12|13|14)", version)
    ) or not isinstance(files, dict):
        raise ValueError("Seaglass requires the pinned source and a supported CPython layout.")
    stdlib = f"lib/python{version}"
    extensions = f"{stdlib}/lib-dynload"
    deps = "deps"
    required = {
        SEAGLASS_ENTRY, f"lib/libpython{version}.dylib", f"{stdlib}/encodings/__init__.py",
        f"{stdlib}/sqlite3/__init__.py",
        f"{deps}/seaglass/mcp_server.py", f"{deps}/seaglass/imessage/source.py",
        f"{deps}/seaglass/imessage/window.py",
        f"{deps}/mcp/server/__init__.py", f"{deps}/pydantic/__init__.py", f"{deps}/typedstream/stream.py",
    }
    sqlite_extensions = {
        f"{extensions}/_sqlite3.so", f"{extensions}/_sqlite3.cpython-{version.replace('.', '')}-darwin.so",
    }
    if not required <= files.keys() or len(sqlite_extensions & files.keys()) != 1:
        raise ValueError("Seaglass payload is missing the native entry or required Python components.")
    if signed and (version != "3.13" or not (SEAGLASS_NATIVE | SEAGLASS_HOST) <= files.keys()):
        raise ValueError("Signed Seaglass requires the dedicated CPython 3.13 payload.")
    directories = set()
    for name, digest in files.items():
        parts = name.split("/")
        if not (
            name == SEAGLASS_ENTRY or name == f"lib/libpython{version}.dylib"
            or name.startswith((f"{stdlib}/", f"{deps}/"))
        ) or not all(
            re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*", part)
            and not part.lower().endswith((".pth", ".pyc", ".pyo"))
            and part.lower().split(".", 1)[0] not in ("sitecustomize", "usercustomize", "__pycache__")
            for part in parts
        ) or not isinstance(digest, str) or not SHA256.fullmatch(digest):
            raise ValueError(f"Invalid Seaglass payload pin: {name!r}.")
        directories.update("/".join(parts[:end]) for end in range(1, len(parts)))
    names = [*files, *directories]
    if len({name.lower() for name in names}) != len(names):
        raise ValueError("Seaglass payload paths collide on a case-insensitive volume.")
    if not payload.is_absolute() or payload.resolve(strict=True) != payload:
        raise ValueError("Seaglass payload must be a canonical absolute directory.")

    def trusted(path, kind):
        info = path.lstat()
        if stat.S_IFMT(info.st_mode) != kind or info.st_uid != os.getuid() or info.st_mode & 0o7022:
            raise ValueError(f"Unsafe Seaglass payload path: {path.name!r}.")
        return info

    if stat.S_IMODE(trusted(payload, stat.S_IFDIR).st_mode) != 0o700:
        raise ValueError("Seaglass payload must be in a private 0700 directory.")
    for relative in directories:
        trusted(payload / relative, stat.S_IFDIR)
    seen = set()
    for relative in directories | {""}:
        for item in (payload / relative).iterdir():
            name = item.relative_to(payload).as_posix()
            if name in directories:
                continue
            if name not in files:
                raise ValueError(f"Unpinned Seaglass payload path: {name!r}.")
            info = trusted(item, stat.S_IFREG)
            if info.st_nlink != 1 or (name == SEAGLASS_ENTRY and not info.st_mode & stat.S_IXUSR):
                raise ValueError(f"Unsafe Seaglass payload file: {name!r}.")
            if sha256(item) != files[name]:
                raise ValueError(f"Seaglass payload digest mismatch: {name!r}.")
            if signed and name not in SEAGLASS_NATIVE:
                with item.open("rb") as stream:
                    if stream.read(4) in MACHO_MAGIC or item.suffix.lower() in (".dylib", ".so"):
                        raise ValueError("Unexpected native component in the signed Seaglass payload.")
            seen.add(name)
    if missing := files.keys() - seen:
        raise ValueError(f"Missing Seaglass payload file: {min(missing)!r}.")
    return files


def check_signed_seaglass(payload, manifest, release_pins, *, dry=None):
    if payload.name != "payload":
        raise ValueError("Check the signed Seaglass archive's top-level payload directory.")
    with release_pins.open("rb") as stream:
        data = stream.read(16 * 1024 + 1)
    if len(data) > 16 * 1024:
        raise ValueError("Seaglass release pins exceed 16 KiB.")
    pins = json.loads(data, object_pairs_hook=unique_fields)
    patterns = {
        "manifestSha256": SHA256,
        "team": re.compile("[A-Z0-9]{10}"),
        "leafSha1": re.compile("[0-9a-f]{40}"),
        "intermediateSha1": re.compile("[0-9a-f]{40}"),
        "leafCommonName": re.compile(r'Apple Development: [^"\\\x00-\x1f\x7f]+'),
    }
    if not isinstance(pins, dict) or set(pins) != {*patterns, "identifiers"} or not all(
        isinstance(pins[key], str) and pattern.fullmatch(pins[key])
        for key, pattern in patterns.items()
    ):
        raise ValueError("Seaglass requires reviewed Apple Development release pins.")
    if dry is not None:
        if pins["manifestSha256"] != dry:
            raise ValueError("Dry launch requires the separately reviewed signed EOF witness inventory.")
        if pins["team"] != SEAGLASS_DRY_TEAM:
            raise ValueError("Dry launch requires the approved Apple Development team.")
    identifiers = pins["identifiers"]
    if (
        not isinstance(identifiers, dict) or identifiers.keys() != SEAGLASS_NATIVE
        or identifiers[SEAGLASS_ENTRY] != "ai.grogu.seaglass-reader"
        or not all(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]+", value)
                   for value in identifiers.values())
        or len(set(identifiers.values())) != len(SEAGLASS_NATIVE)
    ):
        raise ValueError("Seaglass requires exact identifiers for all three native components.")
    files = check_seaglass_payload(
        payload, manifest, pins["manifestSha256"], signed=True,
        source_revision=SEAGLASS_DRY_REVISION if dry is not None else SEAGLASS_REVISION,
    )
    if dry is not None and files["deps/reader_host.py"] != SEAGLASS_DRY_HOST_SHA256:
        raise ValueError("Dry launch requires the approved EOF witness host, not the stock payload.")
    # Match the reviewed Apple Development leaf and WWDR chain, not Calendar's Developer ID rule.
    requirements = {
        name: (
            f'identifier "{identifier}" and anchor apple generic'
            f' and certificate leaf = H"{pins["leafSha1"]}"'
            f' and certificate leaf[subject.OU] = "{pins["team"]}"'
            f' and certificate leaf[subject.CN] = "{pins["leafCommonName"]}"'
            f' and certificate 1 = H"{pins["intermediateSha1"]}"'
            " and certificate 1[field.1.2.840.113635.100.6.2.1] exists"
        )
        for name, identifier in identifiers.items()
    }
    for name, requirement in requirements.items():
        result = subprocess.run(
            ["/usr/bin/codesign", "--verify", "--strict", "--all-architectures",
             f"-R={requirement}", payload / name],
            capture_output=True,
        )
        if result.returncode:
            raise ValueError("Seaglass native signature did not match the reviewed Apple Development pins.")
    result = subprocess.run(
        ["/usr/bin/codesign", "--display", "--verbose=4", "--entitlements", "-", payload / SEAGLASS_ENTRY],
        capture_output=True,
    )
    flags = re.search(rb"^CodeDirectory .* flags=0x([0-9a-f]+)\(", result.stderr, re.MULTILINE)
    if result.returncode or not flags or not int(flags[1], 16) & 0x10000 or result.stdout:
        raise ValueError("Seaglass requires hardened runtime without entitlements.")
    return {"files": files, "requirements": requirements}


def compile_launcher(output, generated, pins, requirement, calendar_digests, *, seaglass=None, dry=None):
    generated.write_text(
        "enum ReaderPins {\n"
        + "".join(
            f"  static let {name} = {json.dumps(value)}\n"
            for name, value in {
                "node": pins["node"], "source": pins["source"],
                "nodeDigest": pins["nodeSha256"], "loaderDigest": pins["loaderSha256"],
                "entryDigest": pins["entrySha256"], "calendarRequirement": requirement,
            }.items()
        )
        + "  static let tls = ["
        + ", ".join(f"{json.dumps(key)}: {json.dumps(value)}" for key, value in pins["tls"].items())
        + "]\n  static let calendarDigests: [String: String]? = "
        + (
            "[" + ", ".join(f"{json.dumps(key)}: {json.dumps(value)}"
                            for key, value in calendar_digests.items()) + "]"
            if calendar_digests else "nil"
        )
        + "\n  static let seaglassSeal: String? = "
        + (json.dumps(base64.b64encode(json.dumps(seaglass).encode()).decode()) if seaglass else "nil")
        + "\n  static let seaglassDryDigest: String? = " + (json.dumps(dry) if dry else "nil")
        + "\n}\n",
        encoding="utf-8",
    )
    command = [*COMPILER, "-swift-version", "6", HERE / "personal-reader-launch.swift",
               HERE / "personal-reader-entry.swift", generated, "-o", output / LABEL]
    if seaglass is None:
        subprocess.run(command, check=True)
    elif subprocess.run(command, capture_output=True).returncode:
        # Swift diagnostics can quote the generated line containing private release pins.
        raise ValueError("Could not compile the sealed personal reader launcher.")


def compile_calendar(app):
    contents = app / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    shutil.copyfile(CALENDAR / "Info.plist", contents / "Info.plist")
    subprocess.run(
        [*COMPILER, "-swift-version", "5", *(CALENDAR / file for file in (
            "CalendarReader.swift", "CalendarMCP.swift", "EventKitStore.swift",
            "CalendarPermission.swift", "main.swift",
        )), "-o", contents / "MacOS" / CALENDAR_ID],
        check=True,
    )


def sign(path, identifier, identity, timestamp, requirement, *, designated=False):
    entitlements = (
        ["--entitlements", CALENDAR / "CalendarReader.entitlements"]
        if identifier == CALENDAR_ID else []
    )
    stable = [f"-r=designated => {requirement}"] if designated else []
    subprocess.run(
        ["/usr/bin/codesign", "--force", "--sign", identity, "--identifier", identifier,
         "--options", "runtime", timestamp, *entitlements, *stable, path], check=True,
    )
    path.chmod(0o755)
    if path.is_dir():
        for item in path.rglob("*"):
            item.chmod(0o755 if item.is_dir() or item.name == CALENDAR_ID else 0o644)
    subprocess.run(
        ["/usr/bin/codesign", "--verify", "--strict", "--all-architectures",
         f"-R={requirement}", path], check=True,
    )


def package(stage, pins, identity=None, team=None, *, signing="developer-id", seaglass=None, dry=False):
    if sys.platform != "darwin" or os.uname().machine != "arm64" or os.getuid() == 0:
        raise ValueError("Build on arm64 macOS without sudo.")
    if dry and (signing != "local" or not seaglass):
        raise ValueError("Dry launch requires --signing local and the separately reviewed signed EOF witness inventory.")
    if signing == "local":
        if team is not None or (dry and identity is not None):
            raise ValueError("Local signing does not accept a team ID or a signing identity for a dry witness.")
        if not dry and not re.fullmatch("[a-fA-F0-9]{40}", identity or ""):
            raise ValueError("A persistent local code-signing certificate fingerprint is required.")
        identity, timestamp = identity or "-", "--timestamp=none"
        requirement = f'identifier "{CALENDAR_ID}"'
        if not dry:
            requirement += f' and certificate leaf = H"{identity.lower()}"'
    elif signing == "developer-id":
        if not re.fullmatch("[a-fA-F0-9]{40}", identity or ""):
            raise ValueError("A Developer ID Application certificate fingerprint is required.")
        requirement = calendar_requirement(team or "")
        timestamp = "--timestamp"
    else:
        raise ValueError("Unsupported reader signing mode.")
    info = stage.lstat()
    if not stage.is_absolute() or stage.resolve() != stage or not stat.S_ISDIR(info.st_mode) or (
        info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700
    ):
        raise ValueError("Stage must be an absolute private 0700 directory.")
    destination = stage / ARTIFACT
    if os.path.lexists(destination):
        raise ValueError("Reader output already exists.")
    with tempfile.TemporaryDirectory(prefix=".reader-", dir=stage) as temporary:
        work = Path(temporary)
        output = work / ARTIFACT
        app = output / APP
        compile_calendar(app)
        stable_local = signing == "local" and not dry
        sign(app, CALENDAR_ID, identity, timestamp, requirement, designated=stable_local)
        calendar_digests = (
            {name: sha256(app / name) for name in CALENDAR_FILES} if signing == "local" else {}
        )
        transport = output / "ai.grogu.seaglass-dry.mjs"
        if dry:
            shutil.copyfile(HERE / "personal-reader-dry.mjs", transport)
            shutil.copyfile(HERE / "personal-reader-dry.py", output / "ai.grogu.seaglass-dry.py")
            (output / "ai.grogu.seaglass-dry-client.json").write_text(json.dumps({
                "node": pins["node"], "nodeSha256": pins["nodeSha256"],
                "transportSha256": sha256(transport),
            }), encoding="utf-8")
        compile_launcher(output, work / "ReaderPins.swift", pins, requirement, calendar_digests,
                         seaglass=seaglass, dry=sha256(transport) if dry else None)
        sign(output / LABEL, LABEL, identity, timestamp, requirement.replace(CALENDAR_ID, LABEL),
             designated=stable_local)
        (output / "launch.plist").write_bytes(plistlib.dumps({
            "Label": LABEL, "ProgramArguments": [f"/Library/PrivilegedHelperTools/{LABEL}"],
        }))
        (output / "launch.plist").chmod(0o644)
        if calendar_digests:
            (output / "SHA256SUMS").write_text(
                "".join(f"{digest}  {APP}/{name}\n" for name, digest in calendar_digests.items())
                + "".join(f"{sha256(output / name)}  {name}\n" for name in (LABEL, "launch.plist")),
                encoding="utf-8",
            )
        output.rename(destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    if sys.argv[1:2] == ["check-seaglass-payload"]:
        parser = argparse.ArgumentParser(description=check_seaglass_payload.__doc__)
        parser.add_argument("--payload", type=Path, required=True)
        parser.add_argument("--manifest", type=Path, required=True)
        mode = parser.add_mutually_exclusive_group(required=True)
        mode.add_argument("--manifest-sha256")
        mode.add_argument("--release-pins", type=Path)
        options = parser.parse_args(sys.argv[2:])
        try:
            if options.release_pins:
                check_signed_seaglass(options.payload, options.manifest, options.release_pins)
            else:
                check_seaglass_payload(options.payload, options.manifest, options.manifest_sha256)
        except (OSError, ValueError, RecursionError) as error:
            parser.exit(1, f"Seaglass payload check failed: {error}\n")
        proof = "byte inventory and Apple Development signatures" if options.release_pins else "byte inventory"
        print(f"Seaglass payload matches the reviewed {proof}. It was not executed or signed.")
        return
    parser.add_argument("--stage", type=Path, required=True)
    parser.add_argument("--pins", type=Path, required=True)
    parser.add_argument("--signing", choices=("developer-id", "local"), default="developer-id")
    parser.add_argument("--identity", help="Persistent code-signing certificate SHA-1 fingerprint")
    parser.add_argument("--team", help="Developer ID team ID")
    parser.add_argument("--seaglass-payload", type=Path)
    parser.add_argument("--seaglass-manifest", type=Path)
    parser.add_argument("--seaglass-release-pins", type=Path)
    parser.add_argument("--calendar-only", action="store_true",
                        help="Omit the Seaglass seal; the launcher then refuses every Messages launch")
    parser.add_argument("--seaglass-dry-manifest-sha256",
                        help="Separately reviewed post-sign EOF witness inventory; requires --signing local")
    options = parser.parse_args()
    try:
        os.umask(0o077)
        seaglass_inputs = (options.seaglass_payload, options.seaglass_manifest, options.seaglass_release_pins)
        # One launcher serves Calendar and Messages; rebuilding it without the seal
        # silently breaks an installed Messages registration.
        if options.calendar_only and any(seaglass_inputs):
            raise ValueError("--calendar-only does not accept Seaglass inputs.")
        if not options.calendar_only and not all(seaglass_inputs):
            raise ValueError(
                "Sealing Seaglass requires the payload, manifest, and reviewed release pins. "
                "Without them the launcher refuses every Messages launch; "
                "pass --calendar-only only for a host without Messages."
            )
        dry = options.seaglass_dry_manifest_sha256
        if dry is not None and (
            not all(seaglass_inputs) or options.signing != "local" or not SHA256.fullmatch(dry)
        ):
            raise ValueError("Dry launch requires --signing local and the separately reviewed signed EOF witness inventory.")
        seaglass = check_signed_seaglass(*seaglass_inputs, dry=dry) if all(seaglass_inputs) else None
        print(package(options.stage, read_pins(options.pins), options.identity, options.team,
                      signing=options.signing, seaglass=seaglass, dry=dry is not None))
    except (OSError, ValueError, RecursionError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Personal reader packaging failed: {error}\n")


if __name__ == "__main__":
    main()
