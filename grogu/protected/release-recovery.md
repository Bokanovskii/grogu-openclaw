---
summary: "Resume an already promoted backend after a failed release."
doc-schema-version: 1
read_when:
  - "Resume an already promoted backend after a failed release."
title: "Release recovery"
---

# Release recovery

[Protected runtime index](README.md)

### Resume an already promoted backend

A backend release can stop after promotion and before its runtime is ready.
In that state, `service/` holds the new code, `releases/displaced/` holds the
older code, and `releases/candidate.tar` is the exact transport archive. The
runtime is stopped and maintenance stays active. The ordinary `ready` command
refuses while the release still owns its displaced code.

A backend `prepare` writes a generation record after all of its checks pass.
The generation record is the custody file for one prepared backend generation.
It is `releases/generation.json` with mode `0600`. It names the full source
commit, the SHA256 of the transport archive, and the predecessor. The
predecessor is the source commit of the installed release that promotion moves
to `releases/displaced/`. It is `null` when that release has no manifest.
`prepare` refuses while a record exists, and it never replaces one. A failed
preparation and a frontend preparation write no record. The `ready` command
cannot bypass a promoted generation. Resume removes the record after retiring
the archive and displaced code.

The record has one of three phases:

- `prepared`: preparation admitted the generation.
- `checked`: `resume-check` bound the promoted generation while the runtime was stopped.
- `retiring`: `resume` saw a ready runtime and can remove the archive.

The prepared release owner has three actions that resume the same generation.
The generation is the full source commit and the SHA256 of the transport
archive. Each action takes only these two values. The release wrapper runs them
as the `groguProtected` service account, with `HOME` set to the service home:

```sh
"$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" \
  resume-check <full backend commit> <archive SHA256>
"$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" \
  resume <full backend commit> <archive SHA256>
"$HOME/runtime/node/bin/node" "$HOME/entry/release.mjs" \
  resume-loaded <full backend commit> <archive SHA256>
```

The actions accept only the record that preparation wrote, and they never
create one. A generation that an earlier owner prepared has no record, so the
actions refuse it. They do not take custody from an archive alone. Each action
first makes sure that the layout still matches the record:

- The record names the two values and a known phase.
- `releases/` contains only `displaced`, `candidate.tar`, and `generation.json`.
  A successor can also have `forward-displaced/` until it settles.
- The `service/` manifest names the same backend commit.
- The `releases/displaced/` manifest names the recorded predecessor until the phase is `retiring`.
- The archive digest matches. The archive can be absent only in the `retiring` phase.

`resume-check` runs while the runtime is stopped. It refuses unless the release
entry reports active maintenance and a runtime that is not ready. Then the
installed code must pass `release-check`. The action changes the phase
`prepared` to `checked`. A rerun keeps the phase.

The caller then starts the runtime with the native control helper. The native
start also runs `release-check`. `resume` refuses the phase `prepared` and
refuses when maintenance is not active. It waits up to 10 minutes for the
release entry to report a ready runtime while maintenance stays active. It
records the phase `retiring` and removes the displaced code and exact archive.
Then it clears maintenance and removes the record.

`resume-loaded` never stops the runtime or runs `release-check`. If maintenance
is active, it continues `resume`. If maintenance is clear, it only removes a
`retiring` record after the runtime is ready and the archive and displaced code
are gone.

A caller that holds the deployment lock selects the action from the state:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  resume <full backend commit> <archive SHA256>
```

The wrapper takes the existing deployment lock and refuses a pending entry
upgrade. If native control reports a loaded runtime, the wrapper runs
`resume-loaded`. It never stops a loaded runtime. If control returns `113`
for an unloaded runtime, the wrapper runs `resume-check` before native start.
Then it runs `resume`. Any other control status refuses without a start.
The prepared actions use the entry's `probe` to check maintenance and readiness.

A failure is not a general retry instruction:

- A refusal changes nothing. Examples are a wrong commit or digest, a missing or different record, a different predecessor, unrelated staging, changed archive bytes, and a failed `release-check`. Inspect the release. Do not create or edit a record.
- If `resume` times out before the runtime is ready, maintenance and the record stay. Read the runtime log. A start that fails each time is not a retry case. Run the stopped sequence again only after you find and remove a transient cause and stop the runtime.
- If the caller stops while the runtime is stopped and the phase is `checked` or `retiring`, run the stopped sequence again with the same values. The `retiring` phase lets a rerun continue after the archive is gone.
- If `resume` stops during cleanup, run the native `resume` command with the same values.
- If an ordinary `ready` stops after removing its staging files, rerun
  `protected-release ready` to settle the remaining record. If staging remains
  after maintenance clears, do not remove it by hand. The deployment owner must
  inspect that generation.

If the promoted code fails `release-check` or does not become ready after the
check, `forward` replaces it with a separately reviewed successor.
First make sure that the root-owned worker receipt matches the failed backend's
guest hashes and build record. If the guest switch is incomplete, resume the
paired release instead. The successor must keep the exact same guest record.
While you hold
the deployment lock, disable the runtime in launchd before stopping it:

```sh
sudo -n /bin/launchctl disable system/ai.grogu.protected.runtime
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime
```

If native control already reports the runtime is unloaded, do not stop it
again. Run the successor's standalone `release.mjs` as the service account.
Pass the successor archive on standard input:

```sh
"$HOME/runtime/node/bin/node" /absolute/path/release.mjs forward \
  <failed commit> <failed archive SHA256> <successor commit> <successor archive SHA256> \
  < successor.tar
```

`forward` requires active maintenance and a failed generation in phase
`prepared` or `checked`. It checks that launchd has disabled and unloaded the
runtime. `forward` does not run a check against the failed code. It sets the
failed archive aside in `releases/`.
It prepares the successor, checks the installed entry pins, and runs
`release-check` on the successor's candidate. If the check succeeds,
`forward` displaces the failed code and promotes the successor. It records the
successor in phase `prepared`, then removes the failed archive.
The earlier displaced service stays under `forward-displaced/` until the
successor is ready.

If `forward` stops before it finishes, run the same command with the same four
pins and archive. It restarts preparation while the failed code is still
installed. If the swap started, it checks the retained identities and finishes
the swap and receipt. After `forward` succeeds, finish with
`protected-release resume <successor commit> <successor archive SHA256>`.
`forward` does not start the runtime, clear maintenance, or move member state.
If the failed packet remains in the fixed controller slots, run
`alcove-release.py resume` after the successor is ready. This clears the old
packet and its media registration without applying it again.

The release entry action `probe` reports maintenance and runtime readiness. It
does not clear maintenance. The release entry and the prepared release owner
must come from the same reviewed source.

Install the resume wrapper and both entry modules from one reviewed source.
Upgrade only when no backend candidate or generation record remains.
An earlier release owner does not write a generation record. A failed
deployment it prepared cannot use `resume`. The command does not create missing
records, certify a predecessor, or move saved state.
