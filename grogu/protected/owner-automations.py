#!/usr/bin/env python3
"""Create the owner's reviewed personal automations through the supported maintenance helper.

Run on the host only while the protected listener is stopped in an approved maintenance window:

    python3 grogu/protected/owner-automations.py <member email> <private definitions JSON>

The definitions stay private. The file must match the reviewed SHA-256 below, so only the exact
reviewed definitions can run. Each automation is created paused; a repeat returns "exists".
"""

import hashlib
import json
import subprocess
import sys

REVIEWED_SHA256 = "0f6bc77eab0e9f2595bdb1f5b7826cbcff3b5784b83cb7bb5963844083772c4d"
HELPER = [
    "sudo", "-n", "-u", "groguProtected",
    "/Library/PrivilegedHelperTools/ai.grogu.protected-maintain", "run", "automations", "--json",
]


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    email, path = sys.argv[1], sys.argv[2]
    with open(path, "rb") as handle:
        data = handle.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != REVIEWED_SHA256:
        print(f"refused: {path} is not the reviewed definitions file ({digest})", file=sys.stderr)
        return 1
    failed = False
    for entry in json.loads(data):
        request = {
            "operation": "create",
            "email": email,
            "automationId": entry["automationId"],
            "definition": entry["definition"],
        }
        reply = subprocess.run(
            HELPER, input=json.dumps(request), capture_output=True, text=True, cwd="/tmp"
        )
        name = entry["definition"]["name"]
        if reply.returncode != 0:
            failed = True
            # Inspect before retrying: a failed reply can follow a committed write.
            print(f"{name}: failed {reply.stderr.strip()[:400]}")
            continue
        result = json.loads(reply.stdout)
        automation = result.get("automation", {})
        print(f"{name}: {result['status']} id={automation.get('id')} version={automation.get('version')}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
