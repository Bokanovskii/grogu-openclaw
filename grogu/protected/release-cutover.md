---
summary: "Release frontend or backend artifacts through the supported host helper."
doc-schema-version: 1
read_when:
  - "Release frontend or backend artifacts through the supported host helper."
title: "Release cutover"
---

# Release cutover

[Protected runtime index](README.md)

### Release through one command

If the change touches anything the [worker image](../member-runtime/Dockerfile)
copies, build and qualify a new image. Update the
[installer pins](../deploy/member-worker-install.py) for the changed media.
A host-only change needs none of these guest steps.
For a host-only build, pass `--host-only-from FULL_INSTALLED_BACKEND_SHA` after the
candidate commit to `grogu/deploy/build-protected-backend.sh`.
The build refuses changes to shipped guest inputs. Native activation still verifies the installed guest pins.

Before building any candidate media, run the host helper's
`register-candidate-media RELEASE_ID FULL_COMMIT ...` command with the exact source commits
whose media the release needs (sealed candidate, readiness witness). Renew
before the six-hour expiration if still in flight, or clear after settlement
([retire proof and release media](../README.md#retire-proof-and-release-media)).
Then run the host cleanup step, and select the full source commit
and exact archive digest. Stop if the cleanup step fails; it means free space
is below the build floor after cleanup
([release cleanup step](../README.md#release-cleanup-step)).

```sh
sudo /usr/bin/python3 -I -S /Library/PrivilegedHelperTools/ai.grogu.host-storage.py \
  release charlieward
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  frontend <full frontend commit> <archive SHA256> < frontend.tar
```

For every backend release, run backend preflight on the protected Mac from a
clean checkout of the exact archive commit. It runs the prepared chat Send guards and a hermetic
automation orchestration smoke: GitHub MCP `web_search` in the catalog, base
tools loaded eagerly and identically for every model family (including the configured Research plugin's actual schema),
and a scheduled run that searches, fetches, updates a topic and saves its result.
It also verifies the SDK's retry guidance for invalid Research arguments and
that deferred Main posts issue one push across a restart.
Use the pinned Node version and install
the checkout's frozen dependencies. Run
`node --import ./scripts/tsx.mjs scripts/build-all.mts alcoveHost` to prepare the
isolated HTTP fixture's runtime artifacts. Install the guest test
dependencies with `npm ci --prefix grogu/member-runtime --ignore-scripts --include=optional`;
the Research retry test uses the platform-specific Copilot SDK runtime.
Supply the reviewed entry archive and its pins. The entry check uses native
authentication, so run from an approved maintenance session. A failed check
or upgrade stops before backend activation.

```sh
bash grogu/deploy/protected-backend-preflight.sh "$BACKEND_COMMIT" \
  --sync-entry "$OPERATOR" "$ENTRY_ARCHIVE" "$ENTRY_ARCHIVE_SHA" \
  "$OLD_ENTRY_SHA" "$OLD_RELEASE_SHA" "$ENTRY_SHA" "$RELEASE_SHA" -- \
  sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release \
  backend "$BACKEND_COMMIT" "$ARCHIVE_SHA256" < backend.tar
```

The guard refuses a different or dirty checkout, failed tests, or an empty test
selection. In test-only mode it does not touch any service. The CI job that runs the same tests is
limited to private repositories, so its absence does not waive this step.

One deployment lock protects preparation, activation, and recovery.
Backend archives do not replace LaunchDaemon definitions. Apply reviewed
definition changes through the native maintenance owner. The protected runtime
and entry use `Interactive`, the member worker uses `Standard`, and the tunnel
uses `Background`.

Protected native maintenance installs dependencies with the pinned
`bin/pnpm.mjs` through Node. The install skips lifecycle scripts. Do not rely
on a package-installed native launcher.

The backend command extracts and checks the exact archive, installs frozen
dependencies, and runs synthetic candidate tests while the installed runtime runs.
For a host-only release, the publisher compares the candidate's worker and
media digests with the installed guest receipt before it runs release checks.
If the digests differ, use a paired release. The publisher leaves the
installed runtime running.
The candidate also runs its own `release-check` in a disposable home that copies
the modes and group of the real service home, `state/` and `state/member-files/`
(the worker installer shares them). A candidate that refuses that layout fails
here, before any service stops. A failed `release-check` prints one bounded,
redacted `Release-check failure:` line with the reason.
For a host-only release, preparation deletes the older `previous/` code after
the candidate passes validation and while the installed runtime is still ready.
An unsettled release blocks this deletion. The current `service/` stays intact.
The publisher then starts maintenance and the bounded user drain.
After native stop, both installed and candidate code must pass `release-check`.
The check inspects child recovery without loading the chat runtime.
Each check uses its release's compiled runtime source when available. Without
a matching archive, the check runs from source.

For a read-only retry snapshot after the runtime has fully stopped, first
confirm neither `openclaw.sqlite-wal` nor `openclaw.sqlite-shm` exists. Open
`file:/Users/groguProtected/state/state/openclaw.sqlite?mode=ro&immutable=1`
with `sqlite3 -readonly`. Do not use `immutable=1` while a writer or WAL exists
or create sidecar files to make the snapshot work.

### Paired backend and guest releases

Use the reviewed installer from the paired candidate source. Keep the same backend
preflight and entry synchronization steps. Replace the final backend command with:

```sh
sudo -n /usr/bin/python3 -B -I -S "$HOLD/member-worker-install.py" \
  release-paired "$BACKEND_COMMIT" "$ARCHIVE_SHA256" "$INSTALLER_SHA256"
```

Create a new hold directory under a root-owned path. Set `HOLD` to its absolute
path. Stage the reviewed files with explicit modes. Use `install -d -o root -g
wheel -m 700` for the hold and its `payload/` directory. Use `install -o root
-g wheel -m 600` for `member-worker-install.py`, `backend.tgz`, and every media
file. Do not copy the mode from a Git checkout or tar archive.

Put only the files whose installer pins change in `payload/`. If only seed and
control change, supply only `seed.iso` and `control.iso`. The installer copies
the unchanged signed worker from its installed location. It rejects bad modes,
links, extra files, or incorrect digests before it calls the entry.
Backend preparation verifies the archive again before maintenance.

The controller does not exchange the fixed input directory. It records the
guest generation before it copies the media into the worker stage.
If the controller stops after backend preparation, keep the same hold and pins.
Make sure no process from the first command still runs a deployment phase.
Run the same command with `recover-paired` in place of `release-paired`.
The controller can rebuild an incomplete media stage while the predecessor still owns the payload.
It does not restart a candidate worker or runtime that already runs.
If the records disagree or preparation did not finish, leave the lock in place.
Ask the deployment owner to inspect the recorded phase. After the release
reports ready, remove only the staging files for that release.

Only code moves between `service/` and `releases/previous/`.
State, secrets, configuration, and the independent client tree never move.
Retain one previous code release for recovery, not a copy of member data.

The publisher writes `protected.release-timing <phase> <start|end> <ns>` to
standard error. The markers separate old-code deletion, promotion renames,
drain, the native stop and start requests, and release checks. `runtime-stop`
ends after the pinned helper returns from bootout and confirms that the old
job unloaded. It does not separate the native call from the unload wait.
After successful activation,
`activate-installed-body` and `activate-candidate-body` report the inner
timestamps from each check that emits a valid pair. `release-check-body`
reports the inner timestamps for the check run by native control. Each body
interval is part of its enclosing phase, not additional time, and excludes
Node startup and module loading before the command starts. Compare timestamps only within
the same macOS boot. An end marker records settlement, not success. The markers
contain no member data. The publisher, entry bundle, and backend must each
contain the instrumentation for a complete receipt.

The runtime logs `artifact-recovery` before it opens the listener. It starts
`storage-measurement` after the listener opens. `listener-ready` marks the internal socket bind,
not the end of public maintenance. `first-send` marks the first foreground
chat turn admitted by that process. It does not mean that the reply is saved.

The measured time from the old runtime stopping to verified readiness fell
from 48.2 s to 37.4 s. The stop helper took 2.0 s and ended at the start of
that interval. The installed and candidate checks took 4.6 s and 3.7 s.
Promotion renames took less than 1 ms. The start helper took 3.7 s, and the
new process reached the listener in 22.5 s. These timings are not additive.

The publisher removes the older `previous/` tree before maintenance. It keeps
the running `service/` intact as the next rollback target. The storage scan
took 7.0 s after the listener opened. A Send waits for current usage and limits
before it can write. Interrupted artifact recovery still finishes before the
listener opens.

The installed and candidate checks certify the same stopped state before
promotion. Promotion waits for confirmed unload, so the two runtimes cannot
write to the same state. The new runtime finishes required recovery and access
checks before it can admit a Send. Its largest remaining startup costs were
member file verification (4.3 s), model runtime setup (4.2 s), and overlapping
warm-up and recovery (3.8 s, of which required recovery took 3.7 s).

Preparing models before the stop does not help: the new process must build
its own model runtime. Reusing an earlier member file check is unsafe because
the active runtime can change those files before it stops. Neither change
offers a safe four-second saving, so the measured 37.4 s interruption stands.

Failed candidate startup triggers automatic recovery only when the exact
predecessor certification and storage metadata agree. The previous code must
also pass `release-check` against the current stopped state.
Recovered runtime readiness clears maintenance, but the release command still
fails and reports that the candidate did not deploy.
Without certified compatibility, leave maintenance active and repair forward.
After confirmed native stop, the promoted candidate stays installed and stopped.
If native stop is unconfirmed, report runtime state as uncertain.
An explicit recovery uses the same checks:

```sh
sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release recover
```

Failed preparation leaves the installed runtime running and removes only its
own settled candidate files. Existing or interrupted custody requires inspection.
Do not remove a deployment lock or staging files owned by active work.
Resolve the reported failure before another release.

During postflight checks, the tunnel's `/ready` `readyConnections` count is a
live metric, not a byte-stable service identity. Normal reconnection can change
it, for example from `4` to `3`. Readiness must still pass with HTTP `200`.
When inspecting the JSON body, require `status: 200` and a positive integer
`readyConnections`, not a boolean. Keep the connector identity, unrelated
service/process expectations, and every other explicitly stable field unchanged.
Never edit saved observations or recapture just to recover the earlier count.

For current process observations, select the configured unaffected service
identities and their service roles, not historical numeric PIDs alone.
Compare PID, UID, PPID, process start time, and executable path against the
expected service identity. Require a direct service process with the expected
parent relationship. Reject unknown, foreign, or non-direct service processes.
A numeric PID identifies a process only during that process's lifetime.

After a temporary probe is positively observed absent, preserve that result
with its observation time and original process identity. Keep it separate from
current service observations. Do not require the same numeric PID to stay absent
forever. An unrelated later process can reuse that number without invalidating
the earlier cleanup result or blocking deployment. Reuse does not establish
service ownership or authorize an action against the later process.

Keep the existing readiness, exact launch argv, clock, and source guards.
Keep default-off capabilities disabled unless separately authorized.
This observation rule does not authorize another probe, process control,
or a service change.
