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
In that state, `service/` holds the new code, `releases/previous/` holds the
older code, and `releases/candidate.tar` is the exact transport archive. The
runtime is stopped and maintenance stays active. If recovery refuses the
predecessor, the ordinary `ready` command also refuses because the archive remains.

A backend `prepare` writes a generation record after all of its checks pass.
The generation record is the custody file for one prepared backend generation.
It is `releases/generation.json` with mode `0600`. It names the full source
commit, the SHA256 of the transport archive, and the predecessor. The
predecessor is the source commit of the installed release that promotion moves
to `releases/previous/`. It is `null` when that release has no manifest.
`prepare` refuses while a record exists, and it never replaces one. A failed
preparation and a frontend preparation write no record. The `ready` command
removes the record after the archive and the candidate directory. So a normal
release, or a rerun of `ready`, settles the record.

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
  resume-settle <full backend commit> <archive SHA256>
```

The actions accept only the record that preparation wrote, and they never
create one. A generation that an earlier owner prepared has no record, so the
actions refuse it. They do not take custody from `rollback-preparation.json` or
from an archive alone. Each action first makes sure that the layout still
matches the record:

- The record names the two values and a known phase.
- `releases/` contains only `previous`, `candidate.tar`, `rollback-preparation.json`, and `generation.json`.
- The `service/` manifest names the same backend commit.
- The `releases/previous/` manifest names the recorded predecessor.
- The archive digest matches. The archive can be absent only in the `retiring` phase.

`resume-check` runs while the runtime is stopped. It refuses unless the release
entry reports active maintenance and a runtime that is not ready. Then the
installed code must pass `release-check`. The action changes the phase
`prepared` to `checked`. A rerun keeps the phase.

The caller then starts the runtime with the native control helper. The native
start also runs `release-check`. `resume` refuses the phase `prepared` and
refuses when maintenance is not active. It waits up to 10 minutes for the
release entry to report a ready runtime while maintenance stays active. It
records the phase `retiring`, removes only `releases/candidate.tar`, and clears
maintenance. Then it removes the record. It never changes `releases/previous/`,
a candidate directory, or the rollback preparation receipt.

`resume-settle` runs while the runtime is ready. It accepts only the phase
`retiring` with the archive already removed. The release entry must report
cleared maintenance and a ready runtime. Then the action removes the record. It
does not stop the runtime or run `release-check`. This state occurs when
`resume` cleared maintenance and stopped before it removed the record.

A caller that holds the deployment lock selects the action from the state:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  resume <full backend commit> <archive SHA256>
```

The wrapper takes the existing deployment lock and refuses a pending entry
upgrade. If native control reports a loaded runtime, the wrapper runs only
`resume-settle`. It never stops a loaded runtime. If control returns `113`
for an unloaded runtime, the wrapper runs `resume-check` before native start.
Then it runs `resume`. Any other control status refuses without a start.
The prepared actions use the entry's `probe` to check maintenance and readiness.

A failure is not a general retry instruction:

- A refusal changes nothing. Examples are a wrong commit or digest, a missing or different record, a different predecessor, unrelated staging, changed archive bytes, and a failed `release-check`. Inspect the release. Do not create or edit a record.
- If `resume` times out before the runtime is ready, maintenance and the record stay. Read the runtime log. A start that fails each time is not a retry case. Run the stopped sequence again only after you find and remove a transient cause and stop the runtime.
- If the caller stops while the runtime is stopped and the phase is `checked` or `retiring`, run the stopped sequence again with the same values. The `retiring` phase lets a rerun continue after the archive is gone.
- If `resume` stops after it cleared maintenance, run only `resume-settle` with the same values.
- If an ordinary `ready` stops after removing its staging files, rerun
  `protected-release ready` to settle the remaining record. If staging remains
  after maintenance clears, do not remove it by hand. The deployment owner must
  inspect that generation.

If the promoted code itself fails `release-check` and its record is still
`prepared`, `forward` replaces it with a separately reviewed successor. It runs
from a standalone `release.mjs` built from the successor's source, as the
service account, while the deployment lock is held. The successor archive comes
on standard input:

```sh
"$HOME/runtime/node/bin/node" /absolute/path/release.mjs forward \
  <failed commit> <failed archive SHA256> <successor commit> <successor archive SHA256> \
  < successor.tar
```

`forward` refuses unless maintenance is active, the runtime is stopped and the
failed generation verifies in the phase `prepared`. It never runs the failed
code. It sets the failed archive aside in `releases/`, runs the normal backend
preparation for the successor, including the installed entry pin check, and
runs `release-check` on the successor's candidate. The successor's record
replaces the failed one only when preparation passes. Any failure before the
swap restores the failed archive and record, removes the candidate, and leaves
`service/` and `releases/previous/` unchanged, so the command can run again.
Then the failed code moves to `releases/previous/`, the successor becomes
`service/`, and the set-aside archive is removed. The record is the successor in
the phase `prepared` with the failed commit as predecessor. Finish with
`protected-release resume <successor commit> <successor archive SHA256>`.
`forward` does not start the runtime, clear maintenance, or move member state.

The release entry action `probe` reports maintenance and runtime readiness. It
does not clear maintenance. The release entry and the prepared release owner
must come from the same reviewed source.

Install the resume wrapper and both entry modules from one reviewed source.
Upgrade only when no backend candidate or generation record remains.
An earlier release owner does not write a generation record. A failed
deployment it prepared cannot use `resume`. The command does not create missing
records, certify a predecessor, or move saved state.
