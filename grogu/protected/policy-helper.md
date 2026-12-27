---
summary: "Install or reconcile the fixed policy helper."
doc-schema-version: 1
read_when:
  - "Install or reconcile the fixed policy helper."
title: "Cloudflare policy helper"
---

# Cloudflare policy helper

[Protected runtime index](README.md)

## Fixed policy helper

The policy helper is a separate, root-owned installation. In a private
operator-owned staging directory (mode 0700), place the reviewed
`protected-policy-helper.py` and `protected-policy-config.json` as regular,
operator-owned files with mode 0600. The JSON configuration contains exactly
`accountId`, `appId`, `policyId`, `policyName`, `ownerEmail`, and `token`.
Choose an allow policy dedicated to this app. A reusable policy must be attached
only to this app. The token needs Cloudflare's `Access: Policies Write`
permission. The token's Cloudflare
scope is not restricted to one application: the fixed helper supplies that
restriction. Never put the token in command arguments or logs.

On the protected Mac, with the reviewed system Python and Command Line Tools
installed, the administrator provisions the helper with:

```sh
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator USER --staging-dir /absolute/private/staging --install-policy-helper
```

The installer checks the helper's pinned digest, installs root-owned code and
root-only configuration, and removes the staged configuration after verifying
the copy. It makes no Cloudflare request. Existing helper paths require
inspection instead of being overwritten.

To update the previously installed helper, place the reviewed new
`protected-policy-helper.py` in the same private staging directory. Run:

```sh
sudo /bin/bash grogu/deploy/protected-bootstrap-macos.sh \
  --operator USER --staging-dir /absolute/private/staging --update-policy-helper
```

The update replaces only the Python helper when the installed and staged
digests match the installer's pins. It preserves the wrapper, configuration,
and sudoers file. It makes no Cloudflare request.

Before each policy write, the app
records a recovery barrier in its state database. A crash or an unknown outcome
blocks later policy writes until the owner requests reconciliation. The helper
reads the policy before it applies the current admission. Cloudflare does not
provide an atomic cross-system commit here. Its policy can temporarily disagree
with the app during repair. The app denies a removed person throughout.
The owner sees a pending policy state during an active write. The blocked status
means that the barrier needs reconciliation, not that a write is in progress.
