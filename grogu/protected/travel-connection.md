---
summary: "Connect Seats.aero on the protected Mac."
doc-schema-version: 1
read_when:
  - "Connect Seats.aero on the protected Mac."
title: "Seats.aero connection"
---

# Seats.aero connection

[Protected runtime index](README.md)

## Connect Seats.aero on the protected Mac

On the Mac running the protected service, open Terminal in the desktop
session (locally or through Screen Sharing). Run:

```sh
/bin/bash -o pipefail -c 'cd /tmp || exit 1; sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run seats-aero-login | while IFS= read -r url; do case "$url" in https://seats.aero/*) /usr/bin/open "$url" || exit 1 ;; *) echo "Unexpected Seats.aero sign-in response." >&2; exit 1 ;; esac; done'
```

Sign in to Seats.aero in the browser on that Mac. Keep Terminal open until it
confirms the connection. The callback listens only on `127.0.0.1:8989` and
expires after at most 10 minutes. Press Control-C to cancel. The command saves
the grant through the running Alcove service. It does not restart the service
or ask you to copy a code or token.
