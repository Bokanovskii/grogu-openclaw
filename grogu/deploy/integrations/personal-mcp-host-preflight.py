"""Read-only metadata check for reviewed Personal Connections host inputs."""

import argparse
import json
import os
import re
import stat
import sys


class Refused(ValueError):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, _message):
        self.exit(64, "Invalid preflight arguments. See --help.\n")


def permits_role(info, owner, bits):
    if info.st_uid == owner:
        return (info.st_mode >> 6) & bits == bits
    return (info.st_mode >> 3) & bits == bits or info.st_mode & bits == bits


def inspect_path(path, owner, kind):
    parts = path.split("/")[1:]
    if not path.startswith("/") or not parts or any(p in ("", ".", "..") for p in parts):
        raise Refused("supply a canonical absolute path")

    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for part in parts[:-1]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if info.st_uid not in (0, owner) or info.st_mode & 0o022:
                raise Refused("an ancestor has an unexpected owner or permits group or other writes")
            if not permits_role(info, owner, stat.S_IXOTH):
                raise Refused("an ancestor has no traversal mode bits for the role")

        if kind == "key":
            parent = os.fstat(fd)
            if parent.st_uid != owner or stat.S_IMODE(parent.st_mode) != 0o700:
                raise Refused("the key directory must belong to its role and use mode 0700")

        info = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
    finally:
        os.close(fd)

    mode = stat.S_IMODE(info.st_mode)
    if kind == "state":
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or mode != 0o700:
            raise Refused("state must be a directory owned by the service with mode 0700")
    elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size <= 0:
        raise Refused("expected a nonempty regular file with one link")
    elif kind == "key":
        if info.st_uid != owner or mode != 0o600:
            raise Refused("the key must belong to its role and use mode 0600")
    else:
        owners = (owner,) if kind == "agent" else (0, owner)
        bits = stat.S_IROTH | (stat.S_IXOTH if kind == "executable" else 0)
        if info.st_uid not in owners or mode & 0o7022 or not permits_role(info, owner, bits):
            raise Refused("unexpected owner or file permissions")
    return info.st_dev, info.st_ino


def inspect(args):
    if args.host != "127.0.0.1":
        raise Refused("use the literal loopback address 127.0.0.1")
    if not re.fullmatch(r"[1-9][0-9]{0,4}", args.port) or int(args.port) > 65535:
        raise Refused("supply a fixed decimal port from 1 through 65535")
    service, runtime = args.service_uid, args.runtime_uid
    if min(service, runtime) <= 0 or service == runtime:
        raise Refused("supply distinct non-root UIDs for the service and protected runtime")

    artifacts = (
        ("launch-agent", service, "agent"),
        ("service-executable", service, "executable"),
        ("provider-executable", service, "executable"),
        ("provider-state", service, "state"),
        ("service-ca", service, "certificate"),
        ("service-cert", service, "certificate"),
        ("runtime-ca", runtime, "certificate"),
        ("runtime-cert", runtime, "certificate"),
        ("service-key", service, "key"),
        ("runtime-key", runtime, "key"),
    )
    seen = set()
    for role, owner, kind in artifacts:
        try:
            identity = inspect_path(getattr(args, role.replace("-", "_")), owner, kind)
        except Refused as error:
            raise Refused(f"{role}: {error}") from None
        except (OSError, ValueError):
            raise Refused(f"{role}: cannot inspect the path without following links") from None
        if kind == "key" and identity in seen:
            raise Refused(f"{role}: the private key must not share a file with another artifact")
        seen.add(identity)


def main(argv=None):
    parser = Parser(description=__doc__, allow_abbrev=False)
    for name in (
        "host", "port", "launch-agent", "service-executable", "provider-executable",
        "provider-state", "service-ca", "service-cert", "service-key", "runtime-ca",
        "runtime-cert", "runtime-key",
    ):
        parser.add_argument(f"--{name}", required=True)
    for name in ("service-uid", "runtime-uid"):
        parser.add_argument(f"--{name}", type=int, required=True)

    try:
        inspect(parser.parse_args(argv))
    except Refused as error:
        print(f"Personal MCP host preflight refused: {error}.", file=sys.stderr)
        return 69
    print(json.dumps({"stage": "host-metadata-only", "featureReady": False}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
