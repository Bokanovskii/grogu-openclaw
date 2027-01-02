"""Render the reviewed Personal MCP pilot LaunchAgent to stdout. Never load it."""

import argparse
import json
import os
import plistlib
import re
import stat
import sys


LABEL = "ai.openclaw.personal-mcp-pilot"
MAX_CONFIG_BYTES = 64 * 1024


class Parser(argparse.ArgumentParser):
    def error(self, _message):
        self.exit(64, "Invalid LaunchAgent arguments. See --help.\n")


def canonical_path(value):
    return value.startswith("/") and value.isprintable() and all(
        part not in ("", ".", "..") for part in value.split("/")[1:]
    )


def read_binding(path):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with open(path, "rb", opener=lambda name, _: os.open(name, flags)) as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError("Expected a regular operator file.")
        data = file.read(MAX_CONFIG_BYTES + 1)
    if len(data) > MAX_CONFIG_BYTES:
        raise ValueError("Operator file is too large.")
    return json.loads(data.decode("utf-8"))


def main(argv=None):
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--domain", required=True, help="reviewed user/<service UID>")
    parser.add_argument("--node", required=True, help="reviewed absolute Node executable")
    parser.add_argument("--source", required=True, help="reviewed immutable source root")
    parser.add_argument("--config", required=True, help="reviewed absolute operator file")
    parser.add_argument("--admission-dir", required=True, help="fixed reviewed admission directory")
    args = parser.parse_args(argv)
    domain = re.fullmatch(r"user/([1-9][0-9]{0,9})", args.domain)
    if not domain or int(domain[1]) > 0xFFFF_FFFF:
        parser.error("Use a non-root user domain.")
    if not all(map(canonical_path, (args.node, args.source, args.config, args.admission_dir))):
        parser.error("Use canonical absolute paths.")

    try:
        config = read_binding(args.config)
    except (OSError, ValueError, RecursionError):
        print("Cannot read the reviewed operator file.", file=sys.stderr)
        return 78
    if (
        not isinstance(config, dict)
        or type(config.get("serviceUid")) is not int
        or config["serviceUid"] != int(domain[1])
        or config.get("admissionDir") != args.admission_dir
    ):
        print(
            "Operator file does not match the reviewed service domain and admission path.",
            file=sys.stderr,
        )
        return 78

    # The launch domain is a launchctl target, not a plist property.
    sys.stdout.buffer.write(plistlib.dumps({
        "Label": LABEL,
        "ProgramArguments": [
            args.node,
            "--import",
            f"{args.source}/scripts/tsx.mjs",
            f"{args.source}/grogu/protected/personal-mcp-service-main.ts",
            "--config",
            args.config,
        ],
        "RunAtLoad": False,
        "KeepAlive": False,
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
