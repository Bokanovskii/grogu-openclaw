"""Refuse a host-only build if any shipped guest input changed."""

import ast
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys


RUNTIME = "grogu/member-runtime/"
DEPLOY = "grogu/deploy/"
DOCKERIGNORE = RUNTIME + ".dockerignore"
INSTALLER = DEPLOY + "member-worker-install.py"
GUEST_READERS = {
    "validate_guest_pins", "guest_build", "read_guest_build", "sealed_guest", "guest_media_changes",
}
INSTALLER_CONTRACT = {
    "CONTRACT", "DISK_BYTES", "LEGACY_DISK_BYTES", "DISK_FREE_FLOOR", "LIMITS",
    "FSCK_SHA256", "ROOT_CHECK_INITRD_TRANSITION", "GUEST_BUILD", "GUEST_BUILD_LIMIT",
}
MEDIA_INPUTS = {
    "compose-member-worker-service.py",
    "member-worker-media.py", "member-worker-prepare.py", "member-worker-guest.py",
    "member-worker-health.py", "member-worker-root-check.sh",
    "member-worker-build.sh", "member-worker.entitlements.plist", "member-worker.swift",
    "member-worker-boot.swift", "member-worker-json.swift", "member-worker-network.swift",
    "member-worker-service.swift", "member_worker_resources.py",
}


def git(*args):
    return subprocess.check_output(["git", *args])


def paired_release(paths):
    sys.exit("Use a paired release; guest inputs changed:\n" + "\n".join(sorted(paths)))


def installer_contract(revision):
    source = ast.parse(git("show", f"{revision}:{INSTALLER}"))
    values = {}
    bindings = set()
    readers = {}
    for node in source.body:
        if isinstance(node, ast.FunctionDef) and node.name in GUEST_READERS:
            if node.name in readers:
                raise ValueError(f"{node.name} is defined more than once")
            readers[node.name] = ast.dump(node)
        if (not isinstance(node, ast.Assign) or len(node.targets) != 1
                or not isinstance(node.targets[0], ast.Name)):
            continue
        name = node.targets[0].id
        if name not in INSTALLER_CONTRACT:
            continue
        if name in values:
            raise ValueError(f"{name} is defined more than once")
        bindings.add(node.targets[0])
        # Size and media limits use literal arithmetic in the installer.
        if any(not isinstance(part, (ast.Constant, ast.Tuple, ast.Load, ast.Dict, ast.BinOp,
                                     ast.Mult, ast.Pow)) for part in ast.walk(node.value)):
            raise ValueError(f"{name} is not a static contract value")
        values[name] = ast.dump(node.value)
    if set(values) != INSTALLER_CONTRACT:
        raise ValueError("the installer contract is incomplete")
    if set(readers) != GUEST_READERS:
        raise ValueError("the guest build readers are incomplete")
    for node in ast.walk(source):
        if not isinstance(node, ast.Name) or node in bindings:
            continue
        if isinstance(node.ctx, (ast.Store, ast.Del)) and node.id in INSTALLER_CONTRACT | GUEST_READERS:
            raise ValueError(f"{node.id} has an unsupported assignment")
    return values, readers


def main(previous, candidate):
    git("merge-base", "--is-ancestor", previous, candidate)
    diff = git("diff", "--no-renames", "--name-only", "-z", previous, candidate)
    changed = set(os.fsdecode(diff).split("\0"))
    blocked = changed & {DOCKERIGNORE, RUNTIME + "Dockerfile", ".gitattributes", "grogu/.gitattributes"}
    blocked.update(changed & {DEPLOY + name for name in MEDIA_INPUTS})
    if blocked:
        paired_release(blocked)
    if INSTALLER in changed:
        try:
            previous_contract = installer_contract(previous)
            candidate_contract = installer_contract(candidate)
        except (SyntaxError, ValueError, subprocess.CalledProcessError) as error:
            paired_release({f"{INSTALLER} (cannot verify the shipped contract: {error})"})
        if previous_contract != candidate_contract:
            paired_release({INSTALLER})

    rules = [
        line for line in git("show", f"{candidate}:{DOCKERIGNORE}").decode().splitlines()
        if line and not line.startswith("#")
    ]
    # The guest uses a default deny followed only by literal and subtree inclusions.
    if not rules or rules[0] != "*" or any(
        not re.fullmatch(r"!([\w.-]+/)*[\w.-]+(/(\*\*)?)?", rule, re.ASCII)
        or {".", ".."}.intersection(rule[1:].split("/"))
        for rule in rules[1:]
    ):
        sys.exit("Unknown guest .dockerignore syntax. Review shipped inputs before a host-only build.")
    inputs = [rule[1:].removesuffix("/**").rstrip("/") for rule in rules[1:]]
    media = runpy.run_path(str(Path(__file__).with_name("member-worker-media.py")))
    blocked = changed & {DEPLOY + name for name in media["OWNER_SERVICE_RELAY_SOURCE"][1]}
    for path in changed:
        if path.startswith(RUNTIME):
            name = path.removeprefix(RUNTIME)
            if any(name == item or name.startswith(item + "/") for item in inputs):
                blocked.add(path)
    if blocked:
        paired_release(blocked)


if __name__ == "__main__":
    if len(sys.argv) != 3 or not all(re.fullmatch(r"[a-f0-9]{40}", sha) for sha in sys.argv[1:]):
        sys.exit("Usage: check-host-only-guest.py PREVIOUS_SHA CANDIDATE_SHA")
    main(*sys.argv[1:])
