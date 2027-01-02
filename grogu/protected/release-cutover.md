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
copies, build and qualify a new image. Follow [Build the guest files](setup.md#build-the-guest-files)
for the paired build. Seal the private build record with the backend. Do not edit installer pins.
If the installed worker receipt has no `guestBuildSha256`, migrate with a paired release.
After that switch, reuse the exact installed guest build record for host-only seals.
For a host-only build, pass `--host-only-from FULL_INSTALLED_BACKEND_SHA` after the
candidate commit to `grogu/deploy/build-protected-backend.sh`.
The build refuses changes to shipped guest inputs. Host installer edits can ship
without a paired release only if the installer contract still matches.
Native activation verifies the guest hashes and build record against the installed receipt.

Before the first release with optional Sparky, create `secrets/sparky.json` if the
installation uses Sparky. Set `baseUrl` to its current HTTPS base URL and `apiKey`
to the existing credential from `secrets/sparky-key`. Use service ownership and
mode `0600`. Do not delete the old file while the installed launcher still reads it.

Build in a managed release stage. The stage retires abandoned scratch for its
account and refuses to start below the build floor. Keep the producer lease
until the controller takes custody of the packet. Select the full source commit
and exact archive digest.

The controller asks the installed worker to expire its quarantine before
checking space for `prepare` and `apply`. A settled quarantine can be retired
early if a verified packet needs the space. If the build itself is below the
40 GiB floor, run the installed worker owner before retrying the build:

```sh
sudo /usr/bin/python3 -B -I -S \
  /Library/PrivilegedHelperTools/ai.grogu.member-worker-install.py \
  expire-quarantine 42949672960
```

An installer from before this change does not support `expire-quarantine`.
Keep the old cleanup helper in service until a paired release installs the
new worker owner.

For a frontend release, place `frontend.tar` and `release.json` in a private
input directory. For a host-only release, include `backend.tgz`, the reviewed
`member-worker-install.py`, and `release.json`. Do not include a `payload/`
directory for a host-only release.
The receipt uses the same keys as a
[paired packet](member-worker-installation.md#guest-media-and-paired-releases).
Set `commit` to the artifact's full source commit. Set `previous` to the full
commit of the running backend, even for a frontend release. Set `files` to
each input name and its SHA-256 digest.

Run the reviewed `alcove-release.py` from a canonical checkout path.
`prepare --preview` verifies the packet without changing the slots.
`prepare` stages it in the same fixed slots as a paired release.
R35 drew 6.42 GiB from the first sample through settlement. The controller
reserves 8 GiB for publication inside the 16 GiB release budget, leaving up
to 8 GiB for the packet. Build and new publication require at least 40 GiB free
to preserve the 32 GiB host floor. The reviewed build checks its stage after
scratch cleanup, even if the installed helper predates the 40 GiB floor.
A native recovery already in progress can finish below that floor.
For a frontend release, the installed native wrapper must support the backend
predecessor argument. Synchronize it through the reviewed entry upgrade
before first use.

```sh
sudo -n /usr/bin/python3 -B -I -S "$CONTROLLER" \
  prepare "$PACKET_DIR" "$RECEIPT_SHA256"
sudo -n /usr/bin/python3 -B -I -S "$CONTROLLER" apply "$CANDIDATE_COMMIT"
```

`$CONTROLLER` is the absolute path to the reviewed `grogu/deploy/alcove-release.py`.
Before publishing a backend, `apply` checks the installed host-space sampler
and its operator. If it refuses, the predecessor keeps serving and the
fixed slots are cleared.
An interrupted frontend publication does not enter backend maintenance.
After a reboot, run controller `resume` to republish the retained archive.
The installed backend must still match `previous`.
For an interrupted host-only release, use controller `resume` with the same
staged packet. It uses the paired native recovery record and leaves the worker
and guest files unchanged.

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
  sudo -n /usr/bin/python3 -B -I -S "$CONTROLLER" apply "$BACKEND_COMMIT"
```

Prepare the exact packet before you run this command.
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
On the first forward-only release, preparation removes the legacy previous tree
after the candidate passes validation and while the installed runtime is ready.
An unsettled release blocks this deletion. The current `service/` stays intact.
The publisher then starts maintenance and the bounded user drain.
After native stop, both installed and candidate code must pass `release-check`.
The check inspects child recovery without loading the chat runtime.
If host-only activation refuses the candidate before promotion, the installer
starts the predecessor and clears the failed preparation.
For paired and host-only releases, the installer disables automatic runtime
start in launchd before promotion. It enables start only after `resume-check`.
If the Mac reboots before that check, run controller `resume` with the retained
packet. Do not enable or start the runtime by hand.
Each check uses its release's compiled runtime source when available. Without
a matching archive, the check runs from source.

For a read-only retry snapshot after the runtime has fully stopped, first
confirm neither `openclaw.sqlite-wal` nor `openclaw.sqlite-shm` exists. Open
`file:/Users/groguProtected/state/state/openclaw.sqlite?mode=ro&immutable=1`
with `sqlite3 -readonly`. Do not use `immutable=1` while a writer or WAL exists
or create sidecar files to make the snapshot work.

### Paired backend and guest releases

Run the backend preflight and synchronize the reviewed entry. Then use the
[fixed-slot controller](member-worker-installation.md#guest-media-and-paired-releases).
Include only changed guest media and pin the full predecessor and candidate
commits. If the release stops before it settles, resume the same packet.

During promotion, the publisher moves the predecessor from `service/` to
`releases/displaced/`. After the candidate is ready, it removes the displaced
code, transport archive, and release record. State, secrets, configuration, and
the independent client tree never move.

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

The storage scan took 7.0 s after the listener opened. A Send waits for
current usage and limits before it can write. Interrupted artifact recovery
still finishes before the listener opens.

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

If the promoted candidate cannot start, keep maintenance active.
Resume the exact release after a transient fault or
[prepare a reviewed successor](release-recovery.md#resume-an-already-promoted-backend).
Do not restart the displaced code or change member files to fit an older release.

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
