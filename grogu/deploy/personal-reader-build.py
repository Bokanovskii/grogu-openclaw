"""Build the signed personal-reader companion for a prepared backend release."""

import argparse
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
        isinstance(pins[key], str) and re.fullmatch("[0-9a-f]{64}", pins[key])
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


def compile_payload(output, generated, pins, requirement):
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
        + "]\n}\n",
        encoding="utf-8",
    )
    contents = output / APP / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    shutil.copyfile(CALENDAR / "Info.plist", contents / "Info.plist")
    compiler = [
        "/usr/bin/xcrun", "swiftc", "-warnings-as-errors",
        "-target", "arm64-apple-macosx14.0",
    ]
    subprocess.run(
        [*compiler, "-swift-version", "6", HERE / "personal-reader-launch.swift",
         HERE / "personal-reader-entry.swift", generated, "-o", output / LABEL],
        check=True,
    )
    subprocess.run(
        [*compiler, "-swift-version", "5", *(CALENDAR / file for file in (
            "CalendarReader.swift", "CalendarMCP.swift", "EventKitStore.swift",
            "CalendarPermission.swift", "main.swift",
        )), "-o", contents / "MacOS" / CALENDAR_ID],
        check=True,
    )
    (output / "launch.plist").write_bytes(plistlib.dumps({
        "Label": LABEL, "ProgramArguments": [f"/Library/PrivilegedHelperTools/{LABEL}"],
    }))


def package(stage, pins, identity, team):
    if sys.platform != "darwin" or os.uname().machine != "arm64" or os.getuid() == 0:
        raise ValueError("Build on arm64 macOS without sudo.")
    if not re.fullmatch("[a-fA-F0-9]{40}", identity):
        raise ValueError("A Developer ID Application certificate fingerprint is required.")
    requirement = calendar_requirement(team)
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
        compile_payload(output, work / "ReaderPins.swift", pins, requirement)
        for path, identifier, expected in (
            (output / APP, CALENDAR_ID, requirement),
            (output / LABEL, LABEL, requirement.replace(CALENDAR_ID, LABEL)),
        ):
            entitlements = (
                ["--entitlements", CALENDAR / "CalendarReader.entitlements"]
                if identifier == CALENDAR_ID else []
            )
            subprocess.run(
                ["/usr/bin/codesign", "--force", "--sign", identity, "--identifier", identifier,
                 "--options", "runtime", "--timestamp", *entitlements, path], check=True,
            )
            path.chmod(0o755)
            if path.is_dir():
                for item in path.rglob("*"):
                    item.chmod(0o755 if item.is_dir() or item.name == CALENDAR_ID else 0o644)
            subprocess.run(
                ["/usr/bin/codesign", "--verify", "--strict", "--all-architectures",
                 f"-R={expected}", path], check=True,
            )
        (output / "launch.plist").chmod(0o644)
        output.rename(destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", type=Path, required=True)
    parser.add_argument("--pins", type=Path, required=True)
    parser.add_argument("--identity", required=True, help="Developer ID Application SHA-1 fingerprint")
    parser.add_argument("--team", required=True)
    options = parser.parse_args()
    try:
        os.umask(0o077)
        print(package(options.stage, read_pins(options.pins), options.identity, options.team))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Personal reader packaging failed: {error}\n")


if __name__ == "__main__":
    main()
