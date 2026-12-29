"""Refuse a host-only build if any shipped guest input changed."""

import os
from pathlib import Path
import re
import runpy
import subprocess
import sys


RUNTIME = "grogu/member-runtime/"
DEPLOY = "grogu/deploy/"
DOCKERIGNORE = RUNTIME + ".dockerignore"
MEDIA_INPUTS = {
    "member-worker-media.py", "member-worker-prepare.py", "member-worker-guest.py",
    "member-worker-install.py", "member-worker-health.py", "member-worker-root-check.sh",
    "member-worker-build.sh", "member-worker.entitlements.plist", "member-worker.swift",
    "member-worker-boot.swift", "member-worker-json.swift", "member-worker-network.swift",
    "member-worker-service.swift",
}


def git(*args):
    return subprocess.check_output(["git", *args])


def paired_release(paths):
    sys.exit("Use a paired release; guest inputs changed:\n" + "\n".join(sorted(paths)))


def main(previous, candidate):
    git("merge-base", "--is-ancestor", previous, candidate)
    diff = git("diff", "--no-renames", "--name-only", "-z", previous, candidate)
    changed = set(os.fsdecode(diff).split("\0"))
    blocked = changed & {DOCKERIGNORE, RUNTIME + "Dockerfile", ".gitattributes", "grogu/.gitattributes"}
    blocked.update(changed & {DEPLOY + name for name in MEDIA_INPUTS})
    if blocked:
        paired_release(blocked)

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
