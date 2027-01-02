# Fixed member-worker installation

The [installer source](../deploy/member-worker-install.py) owns only macOS worker custody and lifecycle.
It does not install or control the protected listener, tunnel, or personal Gateway.
It does not grant membership, execute member scripts, or provide a broker.

The [runtime update design](member-worker-runtime-updates.md) describes how
future backend releases can update orchestration without changing these artifacts.

Installer `PRODUCTION_PINS` binds the independently admitted replacement service artifacts.
The historical six pins do not qualify the new native worker's private host endpoint.
The native `productionDistribution` marker is frozen as
`member-worker-source-qualified-candidate-v1`, identifying reviewed candidate source only.
It is not a worker hash, accepted signer, final artifact pin, or installed-acceptance receipt.
`bootstrap`, `verify`, and `start` refuse absent or invalid source pins before locks or host mutations.
These operations still require a native administrator grant.
An operator digest, native approval, prototype binary, or installation receipt cannot replace the source pins.

An earlier timing release used worker OCI image
`sha256:dffffa0a702056f7822c75a4d7ea9684b6ec7dd75e9265da29220eed596daac7`.
Its archive SHA-256 is `557011736ef466aba5f8f997e8f4be6955134e3376fde62a34a21b7b0204948c`.
The image added SDK preparation timing phases. The seed and control kept
the cleanup before image import. The signed worker did not change.
That release used source `330b927f6f27edddf1609094f12ec2acd6347a9e`.
Its predecessor used the worker and media from
`eca173c622bb3068a885272ee41e7e2d2abd94db`. These are historical pins,
not instructions for the current cutover.
The pins bind the final worker bytes after maintained ad-hoc signing, not a
prototype or earlier compile output. The private installation trust model is
that signature, exact source-owned hashes, and administrator-owned custody;
no distribution certificate identity is claimed.
`MEDIA_REPLACEMENT_FROM_PINS` binds the prior installed payload. The earlier
timing media passed one traced and one untraced synthetic turn. Only the
selected turn returned timing spans. That proof did not cover low guest disk
space or qualify live provider traffic. That cutover called for a near-full
disposable disk test and separate activation approval. Its live checks
called for one native turn, then two overlapping turns for the same member.
The timing transition replaced only the seed and control. It required
backend `62b23bf47ed448ec6f3853f102b2b4084e9a8dde` or a compatible descendant to
accept the timing acknowledgment and report.
The current backend archive does not need the legacy browser script module.
The separate worker relay browser qualification fixture is unchanged.
Installed acceptance and member enablement remain separate gates.

Native Copilot is a separate media selection. Use `--owner-copilot` with
`compose-member-worker-service.py` and the pinned OCI archive.
Seed and control must agree on the `ownerCopilot` media bit, which
selects the native runtime warmup, disk reserve, and admission settings.
Composition does not install these files or switch any chat to the worker.
For a new runtime release, rebuild and qualify the OCI and refresh the
published relay revision and exact source hashes before composing service
media. Do not reuse the previous image or relay pins to qualify new code.

For forward `service` composition, stream the serving worker's control ISO
from `/private/var/db/ai.grogu.member-worker/payload/control.iso` into
`--predecessor-control-stdin`. Do not read from the separate
`ai.grogu.member-worker-payload` installer ingress. Compose before updating
`PRODUCTION_PINS`, from source whose production pins match the serving worker.
Set `ALCOVE_ADMIN_HOST` to the approved administrator SSH destination. The
host build entry point verifies the ISO against that pin before it reads
the image digest. It refuses stale media before it calls the composer.

```sh
set -o pipefail
ssh -T -o BatchMode=yes -- "$ALCOVE_ADMIN_HOST" \
  'cat /private/var/db/ai.grogu.member-worker/payload/control.iso' |
  python3 -B -I -S grogu/deploy/compose-member-worker-service.py "$STAGE" \
    --owner-copilot --inputs "$OCI_ARCHIVE" --inputs-sha256 "$OCI_SHA256" \
    --predecessor-control-stdin
```

For a worker with no predecessor, use `--fresh-install --image-digest "$OCI_DIGEST"`
instead. The composer verifies the target digest against the admitted image
and uses it for both fields. Compose the seed and control together:
the seed pins the control manifest, which carries both image digests.

## Required production cutover

`member-worker-service-v1` has a [native entrypoint](../deploy/member-worker-service.swift), not a prototype flag.
It reuses the configuration constructor and `VMOwner` stop owner in the [native foundation](../deploy/member-worker.swift).
The current prototype reserves and deletes `run/disk.img` for each bounded invocation.
The production producer borrows the installer-owned disk through an exclusive descriptor.
It checks ownership, exact capacity, host space backing the disk, and an exclusive advisory lock.
The VM attachment opens that descriptor through `/dev/fd`, not a guest-selected path.
Production never calls prototype reservation or deletion.
Production pins bind this borrowed-disk cutover, not the prototype.

The native worker must run without arguments at the fixed installed path.
Its binary must be a signed arm64 Mach-O with only the public virtualization entitlement.
The producer owns native admission and the private transport contract.
The guest relay owns workspace custody, constrained execution, resource enforcement, and guest readiness.
The later protected broker owns member, session, turn, input, output, and network authority.
The host can request `includeBootGeneration: true` on `readiness.native`.
Only a successful, authenticated guest readiness response returns `bootGeneration`,
using the native worker's boot UUID. This value identifies the worker VM, not
an account or workspace. A workspace request with a different
`expectedBootGeneration` receives `not-ready` without reaching the guest.
The protected broker binds native workspaces to the generation returned at
readiness. If a bound close is refused, the broker can release the old
workspace only after authenticated readiness confirms a replacement VM.
A missing workspace on the same boot does not confirm settlement.
These optional fields stay on the host control socket; older host requests
and guest media keep their existing wire shape.
Installed boot acceptance remains a separate gate.
The installer checks the source pin, native file format, signature validity, and entitlement.
Signature validity alone does not prove a distribution identity or member readiness.

The private host endpoint cutover uses a newly measured native binary/signature and
six artifacts. Guest source and accepted finite browser evidence stay unchanged. Historical
candidate/evidence identities do not change and do not qualify these new bytes.
Source composition with portable test custody and intercepted Docker is not
installed UID/root, VM, kernel, browser, or network attestation. It does not
authorize a production build, signing, installation, service start, member
enablement, or the still-unapproved synthetic acceptance caller.

The service must use only these resources:

| Resource               | Fixed contract                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| Native process         | `/private/var/db/ai.grogu.member-worker/payload/worker`, without arguments                       |
| Boot inputs            | Root-owned `kernel`, `initrd`, `seed.iso`, and `control.iso` in `payload`                        |
| Writable VM disk       | `/private/var/db/ai.grogu.member-worker/state/disk.img`, 64 GiB sparse, shared by all workspaces |
| Host control directory | Private `state/control`, without host mounts or a guest-selected host operation                  |
| VM hardware            | Two CPUs, elastic memory, one native NAT device, and up to one read-only upload share            |
| Shutdown               | SIGTERM and SIGINT request a guest power-off before any forced VM stop                           |

The native worker reclaims toward 2 GiB when the guest has spare memory.
It restores memory when guest pressure or workspace admission needs it and
the host has room. A balloon target is a request, not a measurement: the
worker waits for authenticated Linux memory counters before taking another step.
Before shrinking, the host checks that no workspaces are active and that the
guest can fit in the smaller allocation. The guest pauses new workspace
admissions until the host confirms or cancels the change.
When Linux includes balloon pages in `MemTotal`, the guest subtracts the pages
the balloon driver has taken and not yet returned.
The VM can use physical memory minus the 6 GiB reserved for host services,
up to the Apple Virtualization limit. The 6 GiB reserve applies to the whole host.
Deploy the matching worker, seed, and control together.
Workspaces and containers do not have fixed memory limits.

When systemd runs `ExecStopPost`, the guest reports the exit code or signal and
the last sampled stage as `GROGU_WORKER_EXIT`. This includes clean stops. It
saves the exit in the root-owned `/var/lib/grogu-worker-death/last-exit` before
reporting it. The console write is nonblocking so a busy console does not delay
shutdown or prevent saving the receipt. The launcher reports a previous
unexpected death at boot, but does not report a previous clean stop as a death.

Before reading or writing that receipt, the stop hook sends a best-effort
`GROGU_WORKER_STOP:post-start` marker, or `post-start-with-exit` if PID 1
supplied the main process's exit status. If the hook never runs, this marker
cannot distinguish a missing process exit from a delay starting the hook.
The launcher reports `post-deadline` only if it sees PID 1's warning that
StopPost timed out. The guest routes journal warnings to the kernel log after
journald loads the service seed configuration.

The guest record includes up to four memory samples, five seconds apart. Each
sample includes `MemAvailable` (KiB), memory PSI `some avg10` (hundredths of a
percent), and the aggregate cgroup's `oom` and `oom_kill` counters. An unclean
receipt without an exit status does not prove OOM. The launcher can also report
a kernel panic during the failed boot. Guest close labels distinguish bad framing,
bad JSON, and value errors. When the engine stops admitting work, the readiness
receipt preserves the first cause: browser task budget, workspace
creation, or workspace cleanup. Host reconnect logs name the failed handshake stage.
Neither log includes request data or exception text.

If job or scratch cleanup fails, look for
`GROGU_WORKSPACE_CLOSE:<stage>:<error>:retained` in the host unified log.
Close returns `workspace-scratch-retained`. The guest keeps that workspace
reserved, and other workspaces can continue within the remaining capacity.
On planned shutdown, the guest makes one bounded attempt to finish removing the
scratch. If it cannot, prior-boot recovery checks the remaining resources.

The producer cannot reserve another disk, grow the disk, snapshot it, or create saved VM state.
It must settle guest descendants and temporary resources before shutdown completes.
On SIGTERM or SIGINT the host stops admitting work first. It gives the guest up to 25 seconds to power
off, then allows up to five more seconds to confirm the forced VM stop. If the
guest cannot accept the request, the host falls back to a forced stop immediately.
The worker boots without Ubuntu's Snap daemon, which it does not use and which
can otherwise hold up guest power-off.
Failed or unconfirmed shutdown retains disk custody.
No ongoing root operation reads or recursively deletes the worker-owned control directory.
The broker, grants, guest isolation, and image qualification remain separate prerequisites.
Installed boot and shutdown acceptance follows stopped installation, before member enablement.

## Private host connection

The installer adds one launchd socket named `Control`.
Its fixed path is `/private/var/db/ai.grogu.member-worker-socket/control.sock`.
launchd creates the socket only when the job calls `launch_activate_socket`, and only
if the job's own account could create files in the socket's parent directory.
In root-only `/private/var/db` it refuses with `159: Sandbox restriction`. The parent is
therefore a dedicated directory owned by `root:groguMemberWorker` with mode `0731`.
The worker group can create entries in it, and the protected client can only traverse it.
The socket itself has mode `0600`. launchd binds it in a private temporary directory
and then renames it into place, so the worker does not compare the descriptor's bound
name with the fixed path. It checks the descriptor type and the fixed path's custody.
`replace-worker` creates this directory and rewrites a legacy definition that used
`/private/var/db/ai.grogu.member-worker.sock`. `stop` accepts either definition.
Only the existing `groguProtected` account owns socket access.
The installer reads that account's actual UID, GID, and DirectoryService UUID.
It refuses missing, root, worker, or duplicate-UID identities.
It creates no identity, group membership, sudo rule, or operator credential for the protected client.

DirectoryService represents native IDs as signed 32-bit decimal strings.
The installer accepts only ASCII decimal digits with an optional leading minus sign.
It converts negative IDs to the corresponding unsigned 32-bit UID/GID.
Malformed fields, out-of-range IDs, and duplicate record names refuse.
Different records with the same ID remain visible to the existing exclusivity checks.
This changes neither accounts nor the fixed UID/GID `498`.

The root-owned receipt and `protected-peer.plist` bind that identity at installation.
The peer metadata is mode `0440` for the exclusive worker group.
`verify` and `start` refuse identity drift.
`stop` checks the complete fixed daemon definition with its installed peer numbers.
Changed protected accounts or missing peer metadata do not prevent this fixed service shutdown.
The worker checks its activated socket and uses `getpeereid` before reading requests.
This binds the actual protected account, not a claimed request field or an operator token.
All processes under that account share this authority.
The later broker must not expose the connection to member code.

The worker never binds, unlinks, replaces, or changes socket permissions.
It receives the socket descriptor through `launch_activate_socket("Control")`.
Launchd owns socket creation and teardown.
No root operation traverses worker-owned `state/control` after bootstrap.
The installer refuses an existing socket during new installation.

## Trusted live boot and cold admission

Protected `/healthz` can report ready while the guest disk has recorded ext4
errors. If otherwise unexplained runs fail, check the guest disk before
attributing the failure to the model or tool.

On the worker host, read 1 KiB at byte offset 1024 of
`/private/var/db/ai.grogu.member-worker/state/disk.img` without writing to the
image. This is the primary [ext4 superblock](https://www.kernel.org/doc/html/latest/filesystems/ext4/super.html),
which holds filesystem metadata. Make sure that the little-endian 16-bit
signature at offset `0x38` is `0xEF53` before interpreting the fields. Offsets
are relative to the start of the superblock. The state is a little-endian
16-bit value at `0x3A` (58 decimal). The error count is a little-endian 32-bit
value at `0x194`. State `1` with count `0` means no recorded errors. This
read-only check does not prove filesystem integrity or authorize repair.

Keep `cachingMode: .cached` on the writable VM root disk. On macOS 27.2.1,
ext4 damage followed uncached reads from holes in the sparse disk under host
memory pressure. The likely cause is a macOS bug that zeroes nearby guest
memory. Do not disable caching to improve speed.

The fixed production kernel command line masks `dpkg-db-backup.service` and
`dpkg-db-backup.timer` before systemd starts. The timer can start before
cloud-final, so guest initialization is too late. Keep the `apt-daily`,
`apt-daily-upgrade`, `unattended-upgrades`, and `snapd` masks when changing the
boot command or base image. An automatic Ubuntu upgrade restarted the worker
and stopped member work for about 2.5 minutes in December 2026.
The prototype and finite operator command lines stay unchanged. This does not
delete backups, create another cleanup scheduler, or change installed state.

The service initrd includes the pinned ARM64 ext4 checker. Its pre-mount hook
runs `e2fsck -f -p` on the fixed `/dev/vda` disk without prompting. It checks
even a disk marked clean, but only applies safe automatic repairs. If preen
cannot repair the disk, the guest halts before mounting. In the host unified
log for `ai.grogu.member-worker`, look for the checker exit code and inode
numbers in `GROGU_FSCK_` events. An inode is a filesystem record. The list
contains numbers mentioned by the checker. It does not prove which records
changed. The hook reads both streams but does not log paths or raw output.
It reports when the inode list exceeds its limit. If diagnostic capture fails,
the checker still runs. Compose the initrd on the reviewed build host with
`zstd` and the system `ar`.

The native worker classifies kernel panic lines without logging guest console
text. For an `init-exit` panic, the unified log also records `Guest PID 1 wait
status` if the kernel supplies a valid status. This number distinguishes a
normal exit code from a terminating signal. It does not explain the trigger.

The disk attribute `com.grogu.member-worker.last-panic` keeps the most recent receipt
across worker and host restarts, including if recovery quarantines that inode.
Read it as an operator from the retained image with `xattr -p`. The receipt
contains the worker boot ID, host Unix seconds, and a fixed reason category.
An unclassified reason confirms a panic, not its trigger. Compare the receipt
with the authenticated guest memory-target events before attributing a panic
to a memory change.

The disk also keeps one receipt per storage fault kind. The native console
reader recognizes scratch image open and unlink `EIO`, block and buffer I/O
errors, ext4 errors, and journal aborts. It saves the first event of each kind per boot.
The host cleanup job submits the latest receipts to the existing telemetry
handoff. The codes record observations, not the cause of a disk failure.
Deploy the host collector and backend before the worker that writes these receipts.

A live kernel panic retires the worker through native stop settlement. The
next control request can start a new boot through the existing launchd socket;
interrupted requests are not replayed. A report from a previous boot, a job
exit, or a relay connection close does not retire the worker.

The protected service notifies the owner when worker readiness fails for
three minutes or when the worker is the terminal cause of three failed turns
within three minutes. The probe timer resets only after the worker stays ready
for one minute, so a worker that keeps recovering and failing again still
alerts. Only a completed native turn resets the turn-based alert. Retries within
a turn and interrupted turns do not count. A failed filesystem check still
notifies the owner immediately. The runtime logs
`protected-worker-readiness` when a sample first fails, when its reason changes,
when a successful sample expires, and when readiness returns. These entries do
not include chat or request content.

After the native worker admits a guest, it requests a clean stop if it sees a
guest generation mismatch followed by the guest cold-start deadline. It does the
same when the ready guest refuses work with
`GROGU_WORKER_CLOSE:ready:engine-*:refused`, because a stopped guest engine
stays stopped for the rest of that boot. The next control request can start a
new boot through launchd. If the stop request fails,
the worker keeps custody until Virtualization confirms that the VM stopped.
An unacknowledged or failed stop does not count as a clean release shutdown.
A confirmed kernel panic can still trigger the separate panic recovery path.

A workspace disk I/O error (guest `EIO`) during open or close fences the engine
and makes the next guest readiness probe refuse work with
`ready:engine-workspace-io:refused`. The existing clean stop and on-demand boot
run the pre-mount root check. A second workspace `EIO` on the same disk within
one hour fences it for operator recovery, even if the root check passed. An
error after that window starts a new window. Other settled opens and retained
closes keep their existing behavior. The open refusal carries only its bounded stage and reason; the
protected service drops cached readiness when it receives one and records
the safe diagnostic in failed-turn telemetry. These errors do not establish why
the guest filesystem failed.

A terminal pre-mount filesystem check stops the VM and fences that disk inode
before the worker exits. Launchd can still start the authenticated control
listener, but it does not boot a VM from the fenced disk. Members get a clear
chat outage message; the running protected service logs the failure and
notifies the owner through the existing push subscriptions. Stop the listener
and use the stopped-disk recovery procedure below. Do not retry the same disk
or clear its fence to resume chat. If the host cannot persist the fence, the
worker leaves its existing VM-owner interlock in place and logs the failed
settlement instead of allowing an automatic retry in the current host boot.

If the guest connection closes before the worker sends a member request, the
worker returns `not-ready` without stopping the guest. Look for
`GROGU_WORKER_CLOSE:<phase>:<reason>:<error>` in the host unified log. The
phase locates the failed step. The reason names the check or operation that
failed. The error is a fixed category or an OS error number. For example,
`ready:engine-daemon-exited:refused` means that readiness found a guest engine
process that had already exited. `member-write:engine-workspace-open:refused`
means the guest fenced its engine during workspace creation and withheld the
reply; it does not identify which scratch setup step failed. A replaced relay
or a stale boot generation has a different reason. The guest death receipt
retains the last observed relay failure separately from the exit status. It does not prove that
the relay failure caused the exit. Neither record includes request data or
exception text. If a member request starts to cross the connection, the worker
still treats an uncertain result as unsettled work and does not replay it. The
worker closes admission and requests a clean guest shutdown instead of forcing
the VM off. If shutdown stalls or cannot be requested, the worker keeps custody
until Virtualization confirms the VM stopped. A stalled VM can leave the worker
unavailable; inspect the shutdown witnesses and use the cold replacement
procedure if an operator-approved release cannot stop it. These diagnostics
require matching native worker and guest relay release media.

For replacement media, the production seed derives its NoCloud instance ID
from the guest configuration and network seed. The production launcher adds
one NAT interface, and the production seed configures IPv4 DHCP on `eth0`.
Native job readiness requires the guest's admitted job network. Ordinary
script containers stay networkless unless their existing policy admits a
separate network bridge. Pair the launcher with the matching seed and relay;
do not install it against older networkless media. The prototype and finite
operator boots still have no NIC.

A changed seed runs the guest setup again on the retained disk. The native boot
masks both legacy units,
`grogu-member-worker.service` and `grogu-member-runtime.service`, even if an
older seed enabled them. Cloud-init queues the new service on every boot.
The service waits for cloud-final to succeed, so it cannot start while
cloud-init is updating the guest files. The guest verifies OCI contents
directly on the pinned, read-only control medium rather than treating a
previously extracted layout as the current image. This does not remove
existing guest state.

The native service owns the live host clock; the sole guest initializer owns
setting and admitting guest time. Neither the broker nor member requests can
choose a clock, boot identity, command, or seed epoch. Production preparation
must not embed the prototype's build-time `OPERATOR_EPOCH`.

The 600-second host startup bound remains active until actual guest relay-ready
proof, not just completion of `VZ.start`. This does not extend the guest's
120-second initialization bound or individual exchanges. An expired host
startup logs only the last native boot phase. During startup, authenticated host
requests receive the existing bound `not-ready` error without guest dispatch.
Client requests are not held for boot, replayed, or forwarded to an unready guest.
Transient startup guest connection refusal retries within that original bound.
Malformed, missing, expired, or unconfirmed clock/readiness replies fail closed;
clock handoff is never replayed after an uncertain acknowledgement.
Expiry interrupts I/O and settles through the shared VM stop owner.

The guest journal stays in RAM, capped at 16 MiB. VM boot removes the old
persistent journal and the obsolete extracted OCI cache. Boot recovers owned
containers and scratch before retiring obsolete Grogu runtime images.
Containerd collects unreferenced layers when it removes those images.
The host holds the pinned rollback media, not a second guest image.
An hourly systemd timer cleans unused `/tmp` files after 7 days,
`/var/tmp` files after 30 days, and downloaded package caches. The relay
removes a Copilot container, its child processes, and its scratch disk as part
of handling exit, failure, or cancellation. It keeps bounded terminal output
in memory until the caller reads it and closes the workspace, or the idle
timeout expires. If cancellation arrives during container creation, the relay
waits within the existing deadline so it can remove the container. The timer
is a backstop for aged system files. Boot recovery cleans up owned work that a
guest crash interrupts.

The guest keeps both pinned images before release import. After the new runtime reaches readiness, regular maintenance keeps only the target image.
It leaves images used by stored containers and unrelated images alone. It does not wait for warm workspaces to close.

Bounded cleanup results and free-space samples cross the private boot control
channel. Two samples below 1 GiB start a space alert. The tier is critical below 768 MiB,
when space blocks a foreground Send, or when the Mac falls below its floor.
The sample counts blocks that idle warm workspaces can release. Send admission and image import use actual free blocks.
The import gate always uses the actual target archive size. The host does not collect raw guest
journal, console, or member content. Use `log show --predicate 'subsystem ==
"ai.grogu.member-worker" AND category == "guest-disk"'` on the host to inspect it.

The host storage cleanup job also sends one Alcove push per episode to enabled
owner devices. The native worker shares only the current pressure tier over
its private control socket. An unavailable sample does not clear a warning.
The worker reports recovery after ten minutes with at least 1.25 GiB of guest space and no disk block.
The host cleanup job re-arms its alert when it next reads a normal sample.
Install the protected runtime with `worker-storage-sample` before you update
the root host storage helper. An older worker does not supply a sample.

If the exact image is absent, import requires room for the verified OCI archive
plus 256 MiB. The local importer can stage layers before it deduplicates them.
If the exact image is already registered, boot reuses it after inspection.
Readiness requires 256 MiB free after cleanup and any import. If space is
insufficient, the native worker reports `disk_full` and refuses member work.
Never delete member files to make room.

Only native-generated traffic uses `member-worker-boot-v1` on the existing
private virtio port `4051`. Port `4050`, the protected host socket, and
`member-worker-private-v1` operations do not expose this namespace.
Boot frames use the same BE32/UTF-8 JSON framing, but have a positive 1024-byte
maximum before allocation and a combined five-second exchange deadline.
Duplicate keys, unknown fields, aliases, and unexpected phases refuse.
Both boot IDs are canonical lowercase nonzero UUIDs. The native ID is fresh for
each worker VM; the guest ID is fresh for each real root initializer generation,
never seeded or persisted. Times are actual integers, not booleans or floats,
from 1 through 9223372036854775807, in Unix nanoseconds.

Every boot packet contains `version`, `op`, and `bootId`.
Exact additional fields are:

| Operation | Request fields                     | Success response fields                                                       |
| --------- | ---------------------------------- | ----------------------------------------------------------------------------- |
| `hello`   | None                               | `guestBootId`                                                                 |
| `clock`   | `guestBootId`, `sampledUnixTimeNs` | Same fields plus `readbackUnixTimeNs`                                         |
| `ready`   | `guestBootId`, `control` (Boolean) | Same fields plus `ready` (Boolean), `sampledUnixTimeNs`, `readbackUnixTimeNs` |

The guest binds one native ID by `hello`. Native samples actual
`CLOCK_REALTIME` and then its monotonic clock immediately before each clock
write. The guest consumes the first clock before `clock_settime_ns`, reads back
actual guest wall time after that syscall, and completes the acknowledgement
write before asynchronous bootstrap starts. Duplicate clock requests, stale
bindings, missing custody, or a failed syscall close with a bounded recorded
reason. The guest does not send an error frame or a success response.

The VM owner repeats the clock exchange when the VM resumes or the host wakes.
The guest accepts only a newer sample for the same boot and guest IDs.
The host blocks new member requests until it accepts a new clock proof and a
fresh readiness proof. It does not retry a clock write with an uncertain result.
The memory scheduler adjusts the guest memory target. It does not pause the VM.

`ready: false` is valid only after acknowledged clock initialization, while
bootstrap continues. `ready: true` requires the admitted image, seccomp,
resource, Engine, and relay closure, not a listener or a placeholder flag.
Each reply echoes the latest accepted epoch and reads actual current guest
wall time. The native owner rejects stale generations, a delayed callback
outside its five-second proof interval, and replies at or beyond startup expiry.

Clock readback is checked against measured transport intervals, not a chosen
acceptable skew. Let `E` be the sent epoch, `S` the monotonic clock-send time,
and `A` the complete clock-acknowledgement receipt time. The first readback
must lie in `[E, E + A - S]`. For a later readiness exchange sent at `R` and
received at `T`, readback must lie in
`[E + max(0, R - A), E + T - S]`, and not exceed actual native wall time at
receipt. The initial offset is bounded by the measured round trip; this does
not claim zero skew or installed clock accuracy. Reboot or root reinitialization
invalidates the generation and requires a fresh native worker boot and clock.

Native wall time must also progress within the existing five-second exchange
bound. For readiness, let `W` be actual host wall time at request sampling and
`D` the measured wall-time span of the latest clock exchange. Guest readback
must be at least `W - D`. This rejects stale guest time when host wall time
advances independently of uptime (sleep or clock correction). Startup and
resume still require an in-bounds proof. On an already admitted boot, a valid
readiness proof outside the interval triggers a separate clock exchange.
The exchange does not revoke admission or block member requests on that boot.
The host marks this correction with `idleOnly: true`; the guest echoes it on
success. The guest can correct the clock with idle warm spares open. It defers
while active work holds a workspace, while a workspace opens, or when it cannot
take the relay lock immediately. This protects active wall-clock deadlines.
The host waits at least 60 seconds between unconfirmed attempts. It logs
drift detection, the first busy or failed result of each kind, and confirmed
correction.
A readiness reply can carry the newer epoch before the host receives the
correction acknowledgement. Both boot IDs and the readiness fields still
must match. Refusal and correction logs record the signed error in nanoseconds,
not the clock values.

The networkless guest clock free-runs, while the host wall clock is disciplined.
Every control request repeats the readiness proof, so exact bounds failed live
after about eight minutes and destroyed the VM. Each bound above therefore widens
by a drift allowance of 100 ppm of the elapsed host monotonic interval since the
clock anchor: about 60 ms after ten minutes and 8.6 seconds after one day. A sleep
or wall-clock step larger than that fails closed during startup or resume.

For startup polling, `control: false` ends the connection after the proof.
For admitted controls, `control: true` requires a fresh ready proof followed by
exactly one unchanged private-v1 request/reply on that same connection, under
one absolute five-second guest exchange deadline. No member frame is written
before the proof and current native custody are rechecked. The guest rechecks
its live initializer generation after awaiting the member frame and immediately
before effects and writes. A false readiness reply permits no member frame.
This preserves the normal 15-second client response and 60-second job bounds.

The guest initializer and optional relay bootstrap adapter remain separate
source prerequisites. Source checks do not satisfy production pins, real clock,
guest boot, credential, or installed acceptance.

The fixed Copilot fixture is off in the current production pins. A separately
reviewed guest closure can opt in by pinning an accepted SDK image and setting
the literal `copilotControlProof: true`. `readiness.orchestration` must then
return a bound success over the authenticated ready exchange before Swift
forwards start or exchange. Each such request still checks the current boot.
The capability runs only the baked, networkless fixture and cannot carry a
prompt, account, model, tools, or credentials. A normal ready reply does not
enable it. Installed media adoption and protected-service acceptance remain
separate gates.

## Private client and guest contract

This source implements `member-worker-private-v1`.
It is private to the protected service, native worker, and production guest relay.
It is not a public member API or a generic host command endpoint.
The host initiates guest connections only to virtio port `4051`.
The guest relay must accept only the host CID.
Prototype port `4050` remains a separate finite diagnostic contract.

Each protected host connection carries one request and one response.
The guest connection first carries the internal live-boot proof described above.
A frame starts with a four-byte big-endian length. Most frames carry UTF-8 JSON.
The host checks the frame length before it allocates the request body.
The limit is 96 KiB for normal requests and replies and 512 KiB for native turn
requests. A journal restore request starts with a zero byte, a JSON header of
at most 96 KiB, and a second zero byte. Up to 170 read chunks (just under 8 MiB)
of raw journal bytes follow.
Swift validates the header and exact chunk length, then forwards the frame unchanged.
The guest checks the same extent before it writes the bytes to the bound journal.
Journal restore requires a matched host and guest. Readiness alone does not test
the restore format. Qualify the paired candidate with a nonempty saved journal.
At most four host requests remain active.
The guest waits for a free handler before accepting the next socket, so a
brief overlap while the previous handler exits does not close an admitted request.
Each host read, guest connection, guest exchange, and host response has a five-second deadline.
The client allows 15 seconds for the response after it finishes writing the complete request:
five seconds for guest connection, five for the combined guest request/reply, and five for host response writing.
Client connection/custody and request writing keep their separate five-second bounds.
This phase sum is not an exact end-to-end wall-clock guarantee; scheduling latency is not bounded here.
These deadlines bound individual exchanges, not a Copilot turn.
After sending `workspace.open`, the worker gives the guest reply 12 seconds
on the same configured socket. The guest can close after writing its reply;
the worker still reads and validates the buffered frame.
The worker does not replay requests or keep a competing workspace or job ledger.
An invalid guest reply or revoked boot custody still stops the worker.
If a validated reply cannot reach its host client, the worker closes only
that exchange. The same guest can accept the next independent request.

Every request contains `version`, a canonical lowercase nonzero UUID `requestId`, and `op`.
Workspace operations also require a canonical `workspaceId`.
Job operations also require a canonical `jobId`.
These handles come from the protected broker, never a model-selected identity.
`workspace.open` also receives opaque `memberKey` for independent guest scheduling.
It is not an actor claim or a grant.
Responses echo version, request ID, operation, and the workspace/job handles present in the request.
They do not echo `memberKey`.
Unknown fields, duplicate keys, and operations refuse.

| Operation                | Additional request fields                                         | Success response fields                                                                             |
| ------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `readiness`              | None                                                              | `ready: true`                                                                                       |
| `readiness.networkless`  | None                                                              | `ready: true`                                                                                       |
| `workspace.open`         | `memberKey`                                                       | `opened: true`                                                                                      |
| `workspace.write`        | `path`, `transferId`, `offset`, `totalBytes`, `sha256`, `data`    | `nextOffset`, `complete`                                                                            |
| `workspace.read`         | `path`, `offset`, `limit`                                         | `data`, `eof`, `totalBytes`                                                                         |
| `workspace.edit`         | `path`, `start`, `end`, `data`                                    | `writtenBytes`                                                                                      |
| `workspace.execute`      | `jobId`, `language`, `path`                                       | `accepted: true`                                                                                    |
| `workspace.executeLocal` | `jobId`, `language` (`bash`, `python`, or `node`), `path`         | `accepted: true`                                                                                    |
| `workspace.status`       | `jobId`                                                           | `state`, `settled`, `executionSettled`, `workspaceClosed`, `exitCode`, `textBytes`, `textTruncated` |
| `workspace.cancel`       | `jobId`                                                           | `cancelRequested: true`, `settled`                                                                  |
| `workspace.output`       | `jobId`, `offset`, `limit`                                        | `data`, `eof`, `totalBytes`                                                                         |
| `workspace.close`        | None                                                              | `closing: true`, `settled`                                                                          |
| `network.exchange`       | `jobId`, `channelId`, `networkVersion`, `messages`, `maxMessages` | `messages`                                                                                          |

`data` is canonical base64 with at most 48 KiB decoded bytes per chunk.
Input images and CSV files use multiple chunks, not an execution-source field.
Write offsets and total bytes cannot exceed 256 MiB.
Writes use a canonical transfer UUID and lowercase SHA-256 for the complete exact file.
Only a zero-length complete file accepts an empty write chunk.
The guest must enforce sequential offsets, total storage including staging, and digest verification before atomic promotion.
Read limits range from 1 through 49152 bytes.
The response cannot exceed the requested limit or actual remaining file size.
`eof` must match the end of that file.

Paths are relative to the guest's server-owned workspace.
They contain at most 1024 ASCII bytes and 16 components.
Each component matches `[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}`.
There are no absolute paths, empty components, dot components, links, hard links, or special files.
The native validator checks syntax only.
The guest filesystem owner must enforce path resolution and file custody.
Edits replace an exact byte range atomically in a source file of at most 2 MiB.
`writtenBytes` is the resulting file size, bounded by 2 MiB plus one chunk.
Larger files use full chunked replacement.

Execution selects only `bash`, `python`, or `node`.
The guest reads a previously transferred nonempty script of at most 64 KiB.
Execution returns admission promptly.
Status reports `running`, `exited`, `cancelled`, or `failed`.
Running executions cannot report `settled: true`.
Terminal states can remain unsettled while their descendants or cancelled workspace scratch still exist.
`executionSettled` records that Docker descendants are gone.
`workspaceClosed` records that workspace scratch is gone.
Normal exit settles execution but leaves `workspaceClosed: false`.
Cancelled workspace settlement requires both facts before `settled: true`.
`exitCode` is an integer from 0 through 255 or null.
Returned execution text is at most 64 KiB, retrieved in output chunks.
Selected output files use the separate file-read operation.
Cancellation and close can acknowledge pending work with `settled: false`.
Cancellation closes the workspace and removes its scratch.
Normal execution completion retains turn scratch for output retrieval and later executions.
The client must poll status or repeat close until whole-job and workspace cleanup settles.
It must not infer cleanup from an acknowledgement or a closed connection.

The guest must independently enforce two resident workspaces without waiting admission.
Several resident workspaces can share a `memberKey`.
Only one execution per `memberKey` can be active.
Job IDs are single-use within a workspace.
File mutation and reads require settled execution.
Status, cancellation, and execution output remain available during execution.
The guest closes idle workspaces after ten minutes without an active execution.
Ordinary sandbox executions still have a 60-second limit. Copilot turns
instead use progress-based idle limits. Setup and cleanup retain finite bounds.
The protected broker must close each workspace at turn cleanup.
No browser resource option, grant credential, resource override, engine socket, or host path enters this contract.

The two additive private operations keep the existing version and permission
boundary. Only the authenticated host can request local execution; the broker
selects it from the durable private Main marker, not from model arguments.
The guest retains the ordinary scheduler, script-path check, container limits,
and cleanup. Local jobs use `--network=none` without a network endpoint, socket
mount, or browser profile. `network.exchange` refuses these jobs for their
entire lifetime without creating a channel.

The broker advertises local execution only after a request-bound capability
reply. Older host controls reject the new probe; a newer control translates
a clean, empty reply from an older guest into a request-bound `not-ready` only
for this read-only probe. Each native worker instance requires its own confirmed
probe before forwarding local execution. A confirmed refusal after replacement
closes the private workspace and withdraws local availability without disabling
ordinary scripts. An unsupported or uncertain local execute never retries as
ordinary execution. Existing operations and replies are unchanged.

`network.exchange` is the only network bridge operation.
It carries `networkVersion: "member-network-private-v1"` on an existing broker-owned job and channel.
`channelId` is a canonical opaque UUID, not authorization.
The request contains zero through eight host-policy events.
`maxMessages` ranges from one through eight and bounds returned guest events.
There is no separate host TCP listener, fallback transport, or native network operation.
Missing policy or guest adapter returns `not-ready`.

Each event has a `type`.
Stream events also have an opaque UUID `streamId`.
Guest events are `open.fetch`, `open.browser`, `credit`, `data`, `end`, or `cancel`.
Fetch opens contain bounded `recipeId` and method `GET` or `HEAD`.
Browser opens contain bounded `hostname` and port 80 or 443.
The protected policy owner must authorize, resolve, and pin each destination.
Host events are `opened`, `credit`, `data`, `outcome`, or `revoked`.
Host `opened` contains kind `fetch` or `browser`, optional bounded HTTP status, and only an optional content-type header.
Host terminal outcomes replace guest `end` events.

Network data uses canonical base64 with at most 32 KiB decoded bytes per event.
A batch cannot carry more than 64 KiB decoded data.
Channel queues and outstanding credit are each at most 64 KiB.
Both directions start with zero credit.
The guest and protected policy owners must debit data, replenish credit, reject fetch uploads, and settle revocation.
The native bridge checks typed direction and bounds, not a competing credit or grant ledger.
Revocation reasons are `stop`, `member_removed`, `job_complete`, `expired`, `turn_closed`, `broker_restart`, and `transport_lost`.
Packet details follow the network policy owner's `member-network-private-v1` contract.
This native source does not enable guest network adapters or prove live egress.

Errors echo the request envelope and contain only `error` instead of success fields.
The fixed codes are `invalid-request`, `capacity`, `not-found`, `conflict`, `not-ready`, `execution-failed`, and `internal-error`.
An invalid host envelope receives only version and `error: "invalid-request"` because its bindings are not trusted.
Unauthorized peers and excess connections close without parsing.
Invalid or uncertain guest exchange stops the VM through the shared stop owner.
The client must treat EOF, transport failure, and stop as an unknown outcome.
It must not replay a write or execution.

## Source build and remaining gates

Only after separate construction approval, use a new private source-output
directory for a source build:

```sh
bash grogu/deploy/member-worker-build.sh /absolute/private/source-output --service
```

This builds an arm64 native `worker` with no arguments and the public virtualization entitlement.
The service, tests, and proof launcher use Swift `-O`.
This keeps bounds and overflow checks and lowers the cost of scanning private JSON frames.
Use `precondition` or a thrown error for checks that must run in the built worker.
Its ad-hoc signature is local source evidence, not production distribution acceptance.
The native source-qualified candidate marker is fixed before final worker-byte measurement.
It does not authorize candidate construction, signing, installation, or member execution.
An operator-built candidate outside the fixed installed path and UID/GID 498
still refuses before opening custody, accepting sockets, or booting a VM.
Arguments also refuse; installed custody and protected-peer guards remain unchanged.
Source pins do not bypass the native administrator gate for `bootstrap`, `verify`, or `start`.

Production needs the reviewed guest relay, offline engine and image closure, workspace resource charging, expiry, and complete settlement proof.
Finite synthetic guest jobs do not prove persistent workspace custody or readiness.
The historical final signed six inputs and bounded finite browser fixture proof were admitted.
Replacement bytes for the new host endpoint received independent artifact admission and now have source-owned pins.
Unchanged guest/browser proof does not need another campaign for this host-only repair.
That proof is not installed native boot, production proxy, host load/admission,
or full-feature member acceptance. No source test supplies those remaining gates.
Do not treat the source marker as artifact acceptance or populate installer pins
from an operator digest, candidate image, prototype handshake, or passing parser test.
Native installation, account creation, socket activation, and service lifecycle still need separate administrator approval.

## First qualification and installed acceptance

On a native Copilot boot, the guest starts and removes one networkless
container before publishing readiness. It loads Node and starts the SDK
without opening a member session, loading credentials, or making a model
request. This moves first-use Docker and runtime loading off the first
chat. A failed SDK start is logged after the container settles; readiness
still requires the boot owner to confirm cleanup. Composer warming remains
limited to focus or typing.

### Send transit observations

Owner Send timing probes emit `GROGU_SEND_TRANSIT_HOST` and
`GROGU_SEND_TRANSIT_GUEST` in the native worker log. On the Mac that runs the
worker, export just those observations for the qualification window:

```bash
/usr/bin/log show --style ndjson --last 15m \
  --predicate 'subsystem == "ai.grogu.member-worker" AND (eventMessage BEGINSWITH "GROGU_SEND_TRANSIT_HOST:" OR eventMessage BEGINSWITH "Guest diagnostic: GROGU_SEND_TRANSIT_GUEST:")'
```

Match the boot ID and the private exchange ID in both observations. The host
observation also includes the Send request ID. The guest marks receipt after it
reads the last byte, before decoding the frame. The host marks the start of
the frame write. Both observations use elapsed time, not wall-clock time.
The Ready exchange bounds the difference between the two clocks. Its round
trip is not the Send transit time. A missing or ambiguous pair gives no
measurement.

### Disposable native resource baseline

Run this proof outside the installed service. Use a stopped disposable disk and
a reviewed proof launcher that checks its device, inode, and size on the open disk.
Do not reuse an installed disk or run this proof during live qualification.

1. Prepare the unmodified baseline inputs and their proof manifest.
2. Run `member-worker-native-measurement-seed.py` with a new private output directory and the exact control manifest SHA-256.
   If you composed an image other than the pinned service image, also pass the
   exact `imageDigest` from the same control manifest as the last argument.
3. Prepare a second proof manifest with that seed in `next`. Never install this seed.
4. Run the paired proof below with the reviewed manifest hashes and disk identity.

```bash
python3 -B member-worker-retained-proof.py /private/stage /reviewed/baseline BASELINE_SHA256 \
  --native-measurement-pair /reviewed/measured MEASURED_SHA256 DEVICE INODE SIZE
```

The proof checks both manifests before boot. Only the next seed can differ.
Before the launcher sets its clock reference, it waits for the guest's
initial time synchronization. The proof fails if the guest does not become
ready before the deadline. The installed worker does not use this wait.
The baseline must not emit measurement samples. The measured run adds numeric
cgroup counters without changing the worker protocol or resource limits.
This optional diagnostic records anonymous memory, kernel memory, active
file cache, memory events, and pressure stall times. The working set adds the
first three measurements. Samples can miss peaks between measurements.
The release does not require this diagnostic.
Require exit code `143` on both boot receipts before returning the retained disk.
If shutdown is uncertain, keep the disk fenced. A confirmed stop after a
failed proof still fails the diagnostic. A confirmed stop needs no restore.

The measured boot starts after the baseline on the same writable disk. It can
inherit caches and other guest writes. Treat the receipt as two sequential
observations, not a controlled estimate of measurement overhead.

The receipt separates elapsed time observed by the host control client from
first-text time reported by the guest SDK. It does not measure the graphical
client, guest-only workspace admission, or a live provider. The fixed-capacity
fixture offers five workspaces for one member and one for another. It requires
two overlapping completions and four explicit capacity refusals.

Installed proof is not a prerequisite for the first artifact pins. Use this order:

1. Review the native candidate source and freeze its fixed `productionDistribution` marker. The current `member-worker-source-qualified-candidate-v1` marker qualifies source only. Exact candidate construction still needs separate approval after source review and publication; no build or signing is authorized by this marker.
2. Under that separate construction authority, qualify the native/guest candidate and its image, resource, and private-wire contracts, then admit the final six artifacts in a separate reviewed source change. The frozen marker must already be part of the candidate Swift source used to produce the final worker; changing it afterward changes the worker hash. Record the final artifact hashes in installer `PRODUCTION_PINS`, which is not a native build input. Current pins bind the independently admitted replacement bytes. Candidate/source evidence is not installed acceptance.
3. Obtain separate administrator approval for the exact pinned source and artifacts. Run the fixed `bootstrap` below; it creates custody and the receipt but leaves launchd unloaded. Neither the receipt nor a source test enables member execution.
4. Under separate lifecycle and acceptance authority, use the fixed helper to verify and start the installed service. A protected-service-owned acceptance driver must exercise the actual installed producer and guest, not substitute the prototype or relax identity, socket, path, allocation, or pin guards.
5. Require complete bounded installed evidence before separately enabling member use. A loaded label, `verify`, or `status` is not acceptance. Failure retains evidence and disk custody; it does not start, install, reset, retry execution, or enable anything.

The native marker is an optional source constant checked for presence, now fixed
to the source-qualified candidate identity above.
It does not contain or calculate the worker's own hash.
The native build compiles only the Swift producer files, not the Python installer.
After the final worker is produced, the installer can pin its hash without
changing those worker bytes. Its receipt records installer/helper hashes at
bootstrap, rather than embedding an installer's hash into its own source.
Do not introduce a self-referential worker hash, caller-supplied pin, operator
qualification flag, or UID exception.

Installed evidence must include an ordinary owned `4051` Python job reporting
actual `time_ns`, monotonic time, and `/proc/sys/kernel/random/boot_id` with
a fresh probe nonce, compared with the host request/result window.
The kernel boot ID is not a boot-v1 native or guest-initializer generation ID.
Readiness alone does not supply these facts.

For the existing guest workspace expiry, retain the owned inactive workspace
after confirmed execution settlement without closing it. Measure at least
601 seconds of actual host monotonic time with no workspace or scope-refresh
traffic, then observe the standard expired, not-found, or closed result and
confirmed cleanup. A test with an injected clock is only source proof.
Closing the workspace before this interval invalidates the idle evidence.
There is no native VM-idle-stop policy; guest workspace expiry does not imply
VM shutdown or a new boot.

The driver retires only its own broker scope and uses the existing reviewed
broker/private-wire client and live authority. It owns no parallel transport,
VM, clock initializer, resource policy, or member-enablement decision.
Member limits remain 60 seconds and 64 tasks. The initial disabled
worker cold start and all administrator lifecycle transitions remain separate
operations outside the driver.

The maintained source owner is
[`createProtectedMemberWorkerAcceptance`](member-worker-acceptance.ts), wired to
the current protected service lease and the same `ProtectedScriptBroker`.
Its fixed private deployment-control operation admits one dedicated
operator-synthetic invocation, prepares internal readiness without publishing
member tools, and retires only that invocation through existing broker cleanup.
Member mode remains disabled. The invocation has no parent, inputs, member
records, or file-publication capability; the maintenance client cannot select
identities, code, or paths.

The owner calls [`runMemberWorkerAcceptance`](member-worker-acceptance.ts) through
the held admission, revalidates authority at awaited boundaries, and honors
cancellation. It retains one bounded current in-memory private result labeled
`operator-synthetic` / `ordinary-runtime-clock-idle-expiry`, not a member artifact or persistent
evidence sink. Failed cleanup retains custody and blocks another admission.
The existing service-account private socket carries the fixed empty request and
bounded response; it does not grant root lifecycle or member enablement.

These are source contracts, not installed acceptance evidence. Actual
composition still requires matching reviewed published artifacts, administrator
installation, and the disabled-member installed run. The candidate marker
supplies none of that authority. This ordinary-runtime/clock/idle operation does
not replace the separate full-feature browser, proxy, durable publication, and session-scope
campaign.

Before clock checks, the runner sequentially executes fixed Bash, Node, and
Python package programs in separate scratch workspaces. Bash and Node calculate
42 and write/read a temporary result. Python checks NumPy/pandas calculations,
an openpyxl workbook write/read, and a Pillow PNG image write/read.
The host reads each small deterministic result through the existing worker file
tool. Exact stdout and file bytes, confirmed cleanup, and retired file access
are required before the case enters `runtimeChecks`.
The maintenance client requires all three cases in order before reporting success.
No source fixture establishes installed package or runtime behavior.

The subsequent fixed Python probes validate bounded output,
the probe nonce, exact clock fields, positive Int64 nanoseconds, and guest wall
time within the host request/result window. The final host millisecond is
included because `Date.now()` is millisecond-granular, not as a clock-skew
allowance. After the traffic-free interval, a successful scratch read fails
acceptance. A bound `conflict` can be observed again during a bounded closing
window, but only `not-found` establishes expiry; it never establishes cleanup.
The existing broker must then acknowledge settled close. A second ordinary
probe must report the same kernel boot ID and at least 601 seconds of guest
monotonic progression, excluding a reboot that merely erased scratch.
Both owned scopes must close and refuse subsequent file reads.

Each program, including its result-file read, is bounded to 90 seconds,
expiry observation to 45 seconds, each
cleanup join to 180 seconds, and evidence retention to five seconds. The
three added runtime cases each reserve 90 seconds plus a 180-second cleanup join.
The active workflow has a 1,996-second cancellation bound, and the private
control operation has a 2,196-second response bound. A failed workflow can
then spend up to 180 additional seconds joining its remaining owned scope,
followed by the final retention observation and a five-second final authority
check before a passing receipt. These are driver observation bounds, not changes to
member execution or resource limits. A failed cleanup is not retried by the
runner, and its existing broker retains ownership of unsettled work.
Failure throws bounded stage/reason/cleanup evidence without raw output,
credentials, or another storage owner. Persisted observations carry
`retention: pending`; only the successful returned receipt confirms retention.
A late or failed retention callback is not a passing workflow receipt.
Neither stored observations nor a returned receipt grants member enablement.

## Native administrator operation

Do not run this operation now.
Pinned artifact admission grants no native administrator authority.
Do not stage files or change a service during the protected deployment owner's adoption window.
An approved source revision still needs a separate native administrator gate.

For a future installation, the administrator must adopt the exact reviewed source into root-owned custody.
The source file must be mode `0600`, without links or extended ACLs.
All ancestors must be root-owned and not writable by other users.
The proposed fixed command is:

```sh
sudo /usr/bin/python3 -B -I -S /private/var/db/ai.grogu.member-worker-install.py bootstrap
```

The administrator must separately stage the reviewed production artifacts in
`/private/var/db/ai.grogu.member-worker-payload`.
This directory must be root-owned, mode `0700`, without links or extended ACLs.
It must contain exactly `worker`, `kernel`, `initrd`, `seed.iso`, `control.iso`, and `root.img`.
Each file must be root-owned, mode `0600`, singly linked, and match its source-owned SHA-256 pin.
The source bounds each file before transfer and checks the copied bytes again.
There is no archive extraction, download, caller-selected program, or caller-selected service.

The host must supply arm64 macOS, Apple Virtualization, working system Python, DirectoryService, codesign, and launchd.
The administrator must make sure that native tooling and filesystem custody are available.
The installer refuses a conflicting account, group, numeric ID, output path, ACL, or existing custody directory.
It never adopts an unrelated identity or existing installation.
This owner serializes its operations with the root-owned, mode `0600` file
`/private/var/db/ai.grogu.member-worker.lock`.
The socket and lock share the existing trusted database parent, not a worker-owned directory.
Do not change shared OS directory permissions to admit either path.
Other native administrators must not modify these identities or paths during installation.

The account and group are both `groguMemberWorker`, with fixed UID and GID `498`.
The account is hidden, disabled for authentication, and uses `/usr/bin/false` and `/var/empty`.
The fixed ID must be unused.
Changing that reservation requires a source change, not a caller override.
The installer creates no sudoers entry and reuses no protected-service grant.

Fresh installation requires at least 65 GiB of free space before disk creation.
The installer creates a sparse file, which uses host space only for written blocks.
It streams the pinned root image directly into that file and refuses to replace an existing disk.
It retains no duplicate root image, backup, or snapshot in installed custody.
The administrator must remove the separate staging artifacts after the installation owner settles.
The installer does not delete its caller's inputs.

## Receipt and fixed lifecycle

Successful bootstrap installs custody but leaves launchd unloaded.
The fixed daemon has `RunAtLoad=false` and `KeepAlive=false`.
It executes only the pinned native worker as the new unprivileged account.
`env -i` clears inherited environment variables before execution.
No operator credentials, host directory shares, shell, or caller arguments enter the job.

The root-owned `receipt.plist` is an installation artifact, not a readiness or authority token.
It records the contract, payload pins, native account UUIDs, and installed source/helper digests.
The receipt is mode `0600` under a root-owned directory that the worker cannot modify.
The native administrator grant must bind the source revision and source SHA-256 separately.
The receipt cannot authorize new payloads or replace live authority.

Do not use `st_dev` as a durable file identifier. macOS can assign a new
device number to the same APFS volume after reboot. Use the volume UUID and
inode, or the inode and file creation time. Within one boot, use `st_dev`
with the inode to compare files.

The native worker records the macOS boot ID on the disk while it owns the
exclusive disk lock. It clears that record after Virtualization confirms
the VM has stopped. Virtualization's VM helper shares the worker's open disk
description, so it keeps the lock after the worker exits. On the next launch,
if every process holding the disk is that helper, the worker kills it. This is
the same forced power-off as a forced stop. The worker waits until no process
has the disk open, then takes the lock and boots. A same-boot record without a
confirmed stop is reclaimed only when no other process has the disk open.
Because there is no clean-stop receipt, the boot runs the root check. If any
other process holds the disk, the worker refuses and retains custody until a
host reboot.

Guest connection timeouts include the validated operation and opaque control request ID.
Match that request ID to the protected runtime's `protected-worker-refusal` log
for the warm or foreground owner and, when present, its ephemeral warm lease ID.
These records do not contain chat IDs, request contents, or credentials.

A missing `workspace.close` reply after dispatch leaves that workspace closed
to new commands and charged against capacity. The host retries the same
workspace's close; it releases capacity only after settlement or proof that
the owning boot retired. The native worker logs the reply failure reason, wait
time, control request ID, and boot without stopping unrelated work. An invalid
guest reply still invokes native containment.

After a future successful installation, these are the only lifecycle commands:

```sh
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control verify
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control start
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control status
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control stop
```

Each command still requires its native gate.
The helper is not setuid and receives no passwordless grant from this installer.
`verify` and `start` check immutable inputs, exact daemon bytes, identities, group membership, helper digests, and host free space.
Boot, release, and recovery keep a 1 GiB operating floor plus space for any files that they must copy.
They do not require free space equal to the disk's 64 GiB limit.
Before stopping the old worker for a guest media release, the installer also requires 3 GiB for image import.
Every five seconds, the worker tells the guest whether the Mac has less than 10 GiB free.
The guest keeps the last value if the worker cannot read free space. A failed read does not stop a Send.
Existing work keeps its workspace. New work can resume after the next sample above the floor.
Before attaching a retained 8 GiB disk, the worker extends the same locked file to 64 GiB and flushes it.
The guest checks ext4 before mounting it, then grows the filesystem to the device capacity.
A restart after a file-length change still checks and grows the filesystem. It does not treat the old clean-stop receipt as current.
Guest cleanup runs `fstrim` to return unused blocks to the host volume.
The writable disk must use host-cached reads. Discards leave holes in the disk file, and on
macOS 27.2.1 an uncached read of a hole can zero nearby guest memory when the host is short
of memory, which then damages the guest filesystem. See
[UTM #4840](https://github.com/utmapp/UTM/issues/4840). Keep full synchronization, so a guest
flush still reaches the drive.
The worker must not acquire supplemental group permissions.
launchd's `initgroups` still adds every local account to the computed macOS groups
`everyone` (12), `localaccounts` (61), `_lpoperator` (100), and File Sharing
`com.apple.sharepoint.group.*` groups that nest them. The native worker admits only
its primary group `498` and these implicit groups. It refuses any other group and any
sharing group that names the worker directly.
`start` loads only the fixed launchd label and does not claim guest or member readiness.
If the worker is loaded but member dispatch cannot start, the worker's unified
log records the handshake stage, failed field, safe reason, worker boot ID, and
clock generation. It does not record values supplied by the guest. Compare the
worker launch time with the runtime's `protected-worker-readiness` recovery
event to measure how long member readiness took.
`status` reports only whether that label is loaded.
`stop` remains available if payload admission fails, but requires the exact fixed daemon definition.
It waits for unload and retains all disk custody if settlement is unknown.

`replace-worker` replaces only the native worker in an existing installation.
Stage the pinned `worker` in the root-owned payload input directory and adopt the
reviewed installer source at its root-owned path first. Before stopping anything, it
checks the staged worker pin, signature, entitlement, receipt, identities, and peer.
It refuses when any other installed pin differs. It then stops the fixed service,
atomically replaces `payload/worker`, updates the installed installer helper and the
receipt, and runs the normal `start` admission. The disk, guest media, identities,
daemon definition, and socket ownership stay unchanged.

### Worker-only release

Use the normal release window even when the backend code does not change.
If you replace the worker while the backend is running, in-flight automations
can fail as ordinary stream errors and do not receive a release retry.
The release drain records the interruption so the restarted runtime can
retry each affected automation once from the start. Chat turns are not resent.

Hold exclusive protected release custody for the window. Confirm that no
backend candidate is pending, and stage the reviewed worker and installer
before entering maintenance.

1. Close admission and drain the runtime as the protected service account:

   ```sh
   sudo -n -u groguProtected /usr/bin/env -i \
     HOME=/Users/groguProtected PATH=/usr/bin:/bin:/usr/sbin:/sbin \
     /Users/groguProtected/runtime/node/bin/node \
     /Users/groguProtected/entry/release.mjs begin
   ```

2. Stop the backend with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime`.
3. Stop the worker with the reviewed installer's `stop-for-release` operation,
   then run its `replace-worker` operation. The replacement starts the worker.
   Confirm native guest readiness before starting the backend. A loaded
   launchd label does not establish readiness.
4. Start the unchanged backend with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime`.
5. Reopen admission with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready`.
   Confirm that Alcove is ready and check the interrupted runs in run history.

If a step fails, keep maintenance active and resolve the failure before
continuing. This path does not prepare or activate a backend candidate.

### Guest media and paired releases

`replace-guest-media` is a separate, stopped replacement. It is disabled until
the reviewed installer pins both the exact previous installation and its
replacement. The earlier shutdown diagnostics transition replaced the native
worker and guest media together with the host.
Before the forward swap, check the
installed `worker`, `seed.iso`, and `control.iso` against
`MEDIA_REPLACEMENT_FROM_PINS`. Keep the predecessor
media and installer as release evidence. The installer discards the displaced
payload after a successful swap.

For a paired host and guest release, run the
[backend preflight](release-cutover.md#release-through-one-command) from the exact host
candidate checkout on the protected Mac. Supply the reviewed entry archive and
pins, then pass the paired activation command after `--`. Failure to verify or
update the entry prevents paired activation:

```sh
bash grogu/deploy/protected-backend-preflight.sh "$BACKEND_COMMIT" \
  --sync-entry "$OPERATOR" "$ENTRY_ARCHIVE" "$ENTRY_ARCHIVE_SHA" \
  "$OLD_ENTRY_SHA" "$OLD_RELEASE_SHA" "$ENTRY_SHA" "$RELEASE_SHA" -- \
  bash "$PAIRED_ACTIVATION_SCRIPT"
```

Stage the reviewed installer in a dedicated root-owned directory under the
canonical `/private/var/db` path, with directory mode `0700` and installer
mode `0600`. Check this before entering maintenance and keep the same installer
through activation. A private directory under `/private/var/tmp` is not
sufficient: the installer rejects a writable ancestor.

The host clock slew release replaces only the signed native `worker`. It keeps
the guest OCI image, boot media, and member disk unchanged. Stage only `worker`
for the paired transition from the worker recovery release (`41dda263dce`).

The worker recovery and owner alert release changes only the native worker
and host code. It keeps the guest OCI, seed, and control media unchanged.
Its predecessor uses the pins from `929b58204af9647252ea0b1e233514ebdff5b567`.
Stage only the signed `worker` for this paired transition. The retained-disk
proof uses the exact installer pins for both boots. The installer refuses
standalone replacement for this release.

The paired activation command prepares the host generation and puts Alcove
in maintenance. It stops the protected runtime and keeps the release lock. Use
`stop-for-release` from the admitted installer to stop the worker. This command
asks the guest to shut down while launchd still owns the worker. If it times out,
it does not force the VM off. Keep maintenance and inspect the worker log.
The host records when Virtualization accepts the request. The guest emits
bounded `GROGU_WORKER_SHUTDOWN` milestones as it enters cleanup phases. If the
stop is still pending, the host logs the last cleanup phase, main process exit
and StopPost observations, whether it saw the exit report, the unmount stage,
and the Virtualization state. `GROGU_WORKER_STOP:unmount-start` and
`unmount-settled` reflect systemd-shutdown's actual filesystem pass, not
application cleanup. The guest root is still in use by PID 1: the pass
remounts it read-only rather than detaching it. These best-effort console
messages do not prove a disk flush or a clean VM stop, and a missing message
does not prove a stall. Virtualization's forced stop cannot provide a
clean-stop receipt. A disposable retained-disk proof rejects a forced VM stop
even if the earlier Send succeeded.

For other shutdowns, look for `GROGU_VM_STOP` in the worker's unified log.
The host records why it considered a forced stop, the phase, and whether the
disk is installed or disposable. `decision=requested` records an attempt,
not a completed stop. `decision=exit-worker` records an unconfirmed stop
at the watchdog deadline. Neither record grants permission to reuse a disk.
`phase=borrow decision=terminate` records the next launch killing an orphaned
VM helper. `phase=claim decision=reclaim` records reuse after every other
process has closed the disk.

After an unsettled member exchange, the worker gives the guest 30 seconds to
shut down before requesting a forced stop. Only a terminal Virtualization
state releases disk custody. The next launch checks the filesystem before
mounting; a forced stop never earns a clean-stop receipt. If Virtualization
cannot confirm the stop, `phase=recovery decision=exit-worker` identifies the
reason. The worker waits 30 more seconds for a terminal event, then exits. The
next socket activation reclaims the disk as described above.
Release shutdown does not use this escalation.

For a paired release that uses the installed entry, use
`grogu/deploy/alcove-release.py` with an installer that accepts the reviewed
predecessor as the last `release-paired` argument. The reviewed packet
contains `backend.tgz`, `member-worker-install.py`, the changed files under
`payload/`, and `release.json`. The `release.json` object names the full
`previous` and `commit` revisions and a `files` map from each artifact path to
its SHA-256. Review and pin the SHA-256 of `release.json` separately.

```sh
/usr/bin/python3 -B -I -S grogu/deploy/alcove-release.py prepare /absolute/input PACKET_SHA256 --preview
sudo /usr/bin/python3 -B -I -S grogu/deploy/alcove-release.py prepare /absolute/input PACKET_SHA256
sudo /usr/bin/python3 -B -I -S grogu/deploy/alcove-release.py apply FULL_CANDIDATE_COMMIT
```

The controller owns `/private/var/db/ai.grogu.release`. It holds one staged
packet and its receipt. The native installer checks the predecessor under
the release lock. The controller removes its ingress after publication
or a refusal that leaves a different commit ready. If native
publication has not settled, use `resume` with the same controller. Do not
replace the packet. Resume uses the retained preparation record even if a
reboot removed the release lock. If host preparation did not finish, the
installer checks the predecessor and retries from the exact staged archive.
The controller does not change installed entry modules,
stop a guest without native admission. For a host-only or frontend packet, see
[Release cutover](release-cutover.md#release-through-one-command).
The ingress cap is 16 GiB. Keep at least 32 GiB free after ingress and before
apply. This check does not reserve space for native expansion or disk growth.

For the standalone media operation, stage the reviewed guest inputs at the fixed input path. Use
`activate-paired-release` instead of calling host `activate` and
`replace-guest-media` separately. The installer holds an exclusive lock on
`disk.img` through both switches. It requires a clean shutdown record from the
current host boot. The record names that disk and its last write time. The
installer then runs read-only `e2fsck -fn` on that same open disk.
If either check fails, neither switch starts. The installer does not repair the
disk. Standalone `replace-guest-media` requires the same checks.

If the host switches but the guest switch fails, keep maintenance and the
retained stage. Use the same admitted installer to run `resume-paired-release-media`.
This command requires the exact promoted host and the exact retained guest media.
It completes the guest switch without starting the worker or the protected runtime.

For the first paired release with read-only chat uploads, run
`preflight-member-files` with the reviewed installer as root **while both
services are live**. It checks the fixed directories, their siblings, the
member-files tree, and the dedicated group without changing anything. Fix any
refusal before entering maintenance.

Stop both services using the paired release steps above. Install the new
worker and guest media with `activate-paired-release`, leaving both services
stopped. Run `prepare-member-files` with the same installer before starting
either service. It repeats preflight, makes the service's `Library` private,
and grants the worker group read access to `member-files` and search-only
access through its parents. On the host, `groguMemberFiles` owns the group
permissions: the home and `state` use `0710`, share directories use `0750`,
and uploads use `0640`. The root-owned `entry` code stays readable. Apple
virtiofs presents shared files as `0:0` in the guest without changing their
mode bits. The container runs as `10001:10001` without a supplemental group,
with only its chat directory mounted read-only at `/work/uploads`.

The worker refuses to start if the group exists but the folders are not prepared.
If preparation is interrupted, keep maintenance and rerun it before starting
the new pair. This first activation is fix-forward; an older worker does not
support the dedicated group.

The `0700` home check in
[`protected-bootstrap-macos.sh --adopt-release-check`](../deploy/protected-bootstrap-macos.sh)
is for one-time adoption of the old launcher, not a paired release step.
[`protected-release-bootstrap-macos.sh`](../deploy/protected-release-bootstrap-macos.sh)
requires `0700` for first installation; later entry updates and syncs also
accept the prepared `0710` home with the dedicated group.
[`personal-mcp-host-preflight.py`](../deploy/personal-mcp-host-preflight.py)
still requires `0700` for the separate Personal Connections provider state,
not the protected runtime's `state` directory.

For a predecessor with a known shutdown stall, stage the inputs **before**
entering maintenance using the helper from the exact reviewed release:

```bash
/usr/bin/python3 -B -I -S grogu/deploy/member-worker-stage-cold-inputs.py \
  "$reviewed_installer" "$installer_sha256" "$proof_media_dir" \
  "$recovery_root" "$new_private_input_dir"
```

The helper takes the changed media from the reviewed installer's replacement
contract and adds the pinned, [root-owned `root.img`](#recover-a-stopped-worker-disk).
For a worker-only release that means only `worker` and `root.img`, even if the
proof media contains seed and control images.
With the candidate prepared and Alcove in
maintenance, run `prepare-cold-paired-release` instead of `stop-for-release`.
If the worker stops cleanly, use `activate-paired-release`. If the stop
deadline expires while the predecessor still owns the VM, the installer
records the old host boot, volume UUID, disk inode, and candidate pins. It disables
launchd startup for both predecessor services without forcing the VM off.

Capture the stop log. Restart the host only after the installer reports
`Cold release held` and an operator approves the restart. After the restart,
reacquire the protected release lock in maintenance. Keep both services
unloaded and inhibited. Run `activate-cold-paired-release` with the same
admitted installer and staged inputs. Do not boot the predecessor. The
installer reacquires the exclusive disk lock and runs the pinned read-only
ext4 checker on the recorded inode. Only confirmed filesystem damage
(`e2fsck` exit 4) permits replacement with the pinned fresh disk. The
installer keeps the damaged disk and retires any settled previous quarantine. A
checker timeout or tool error leaves maintenance in place.

If host or guest promotion stops partway through, keep the same inputs and
use `resume-paired-release-media` only after confirming the host promotion.
If the disk swap stops partway through, keep the checkpoint and both disks
for administrator inspection. Do not remove a pending checkpoint or
inhibit to make the old worker start. Start and qualify only the exact
candidate host and guest after the installer commits both generations.

Before the first guarded release, admit a worker that supports `stop-for-release`.
Older workers cannot produce the clean shutdown record. Do not create a record
for an older worker or use the ordinary `stop` command as a substitute. Pin the
admitted shutdown-capable predecessor in `MEDIA_SAFE_STOP_PREDECESSOR_WORKER_SHA256`
and in the transition inputs. Without both pins, the installer refuses a forward
media switch. Install
the exact reviewed arm64 `e2fsck` binary at
`/Library/PrivilegedHelperTools/ai.grogu.member-worker-e2fsck` as root with mode
`0500`. The installer pins its SHA-256 in `FSCK_SHA256`. Do not use a binary
from `PATH` or from a directory that another account can write to.

For the forward recovery from the GitHub warm-up media, stage only the new
`worker`, `seed.iso`, and `control.iso` in the same root-owned input directory.
The kernel, initrd, and root image pins are unchanged. Prove the transition
from the installed media to the candidate on the same disposable disk before
releasing. A fresh-disk boot alone is not enough.

On boot, the guest checks the retained Docker and BuildKit cache against the
verified read-only archives. It restores changed bytes only in known root-owned
cache files before launching either engine. Unknown or incomplete cache trees,
links, and unsafe ownership still refuse startup. The repair does not modify
engine state directories.

For that pre-installation proof, use a fresh, private operator run stage and a
separate administrator-owned input directory. `old/` contains the admitted old
`kernel`, `initrd`, `seed.iso`, `control.iso`, and original root image, not the
installed disk. `next/` contains the same kernel and either the unchanged or
exact transition initrd, with reviewed replacement ISOs from a service-mode
candidate that admits the fixed synthetic Copilot fixture. The generic
production composition does not supply that fixture.

For the fixed SDK candidate, the media owner may compose `service` media with
`--copilot-control-proof` and the qualified OCI archive and SHA-256. It accepts
only the reviewed SDK image and relay closure, and the guest requires the
seed and control manifest to agree on the proof mode. This generates
candidate artifacts; it does not change installed payload pins or enable
member or owner chat routing.

In `pins.json`, record the SHA-256 of each file under `old` and `next`, and the
diagnostic launcher SHA-256 under `worker`. The release owner independently
admits the manifest digest and adopts the inputs and launcher into root custody.
Use non-writable, ACL-free ancestors, root-owned mode `0750` input directories,
mode `0440` input files, and a mode `0550` launcher. Grant read access only to
the approved proof group. Keep the inputs unchanged until both boots settle.

```sh
bash grogu/deploy/member-worker-build.sh "$stage" --retained-proof
/usr/bin/python3 -B -I grogu/deploy/member-worker-retained-proof.py "$stage" "$reviewed_inputs" "$pins_sha"
```

On the deployment host, the retained-disk driver checks live `/healthz` before each
disposable boot and once per second while that boot runs. An unhealthy response
stops that child, not the installed worker. Do not bypass the driver with a
direct diagnostic launch on the live host.

The diagnostic boots the old media on an 8 GiB disk without a NIC. The replacement
boot extends that same disk to 64 GiB and requires native network readiness.
The receipt reports logical and allocated bytes from both boots. It uses the real boot protocol with a private
operator peer, not the installed launchd socket or account. It requires the old guest to reach
readiness without orchestration, then boots the replacement against the same
disposable disk. It requires an ordered fixed Copilot stream, confirmed workspace
and VM settlement, and disk removal for a passing receipt. Do not retry or remove
the proof disk if shutdown or ownership is uncertain. This is not installed
acceptance.

For native session media, append `--owner-copilot-native`. Put the exact
installed native-capable seed and control in `old/`. The driver checks the old
guest's boot readiness without running an inference turn. On the same disk,
the replacement must open a native SDK session, send its request through the
native Sparky relay, and stream and complete the fixed reply. Require
`nativeSparkyExchange: true` and `diskRemoved: true` in the receipt. This
proof uses no provider credentials and does not qualify a live provider,
browser, or image.

Before a native release changes a tool declaration or the exchange protocol, run
the host Send proof with the exact host build and worker media. Rebuild
`@openclaw/gateway-protocol` from the reviewed host commit before the proof.

```sh
python3 -B member-worker-retained-proof.py /private/stage /reviewed/inputs INPUTS_SHA256 \
  --native-host-send /path/to/node /reviewed/host HOST_SHA /reviewed/backend.tgz BACKEND_SHA256
```

The protected host builds the full tool catalog for a synthetic automation setup
chat. It sends the chat, an added message, a workspace file write, and one
scheduled automation through the real worker service. The proof checks the
write receipt and reads the saved chat and scheduled result back from the host.
The model replies from a local fixture. The socket adapter removes only the
synthetic GitHub credential from SDK startup, so the worker does not contact
GitHub. It sends the host's turn frame unchanged. The proof loads the compiled
host code and verifies its bytes and the gateway protocol against the release archive.
Before installation, make sure that `nativeHostSend.realHostSend`,
`nativeHostSend.steeringSaved`, `nativeHostSend.workspaceFileWritten`,
`nativeHostSend.scheduledResultSaved`, and `diskRemoved` are `true`.
Match the receipt's host commit, backend archive hash, and worker media
seal to the planned release. A readiness receipt or a Python-built request is not enough.

For the candidate proof lane, append `--serve` instead. After the replacement
guest is ready, the proof prints `{"candidateWorker": "ready", "endpoint": ...}`
and keeps the guest up for a separate candidate host on that private socket.
Run it as the same user as that host: the host admits only a socket and stage
directory that its own user owns with no group or other access. Stop it with
SIGTERM. It then removes the disposable disk and prints a `candidateServe`
receipt with `diskRemoved: true`. Real-account
[release proof](release-verification.md#candidate-proof-lane) is separate and runs through
the public origin after cutover, not through this socket.

Use `member-worker-warm-lane.mjs` for each pre-cutover timing arm on the deployment host.
Pass `--member-files` only on arms that ship the read-only chat upload mount.
The lane boots the replacement VM with the host's disposable member-files share
and checks a warm first Send using Bash before exposing the lane token. The
receipt `warmUpload.passed` confirms the mount, Bash result, and warm claim.
Run it as `groguQualification` in a native `stage proof` lease. Put the exact
host inside the lease, and make `gate/` private. Pass the sealed guest inputs
from the separate root-owned directory required by the retained-disk driver.
Give the qualification account read access through its proof group.
For a backend-only Send comparison, use the same admitted media seal in both
arms. For a separate media-replacement proof, use the reviewed predecessor for
both baseline boots. Use that predecessor for the first candidate boot and the
replacement for the second.
Build and verify the backend artifacts before acquiring either proof media
lease. After media is sealed, let the native media producer run
`python3 -B -I -S grogu/deploy/proof-media-consumer.py`. The root comparison
controller touches `consumer.heartbeat` inside each exact media lease while it
still needs that media. Renew at least once a minute and touch `consumer.done`
after the last use, including aborts. The producer exits if it sees no fresh
renewal for five minutes so native cleanup can reclaim abandoned media.
Keep the baseline lease until the comparison is sealed; do not extend a lease
for an off-host build that has not yet produced both inputs.

The host owner supplies `owner-binding.json` with only the Access issuer,
audience, owner subject, and private repository sentinel. Supply only the owner's
authorized Copilot delegation credential as `home/secrets/copilot-requests-pat`
in the private lease, with mode `0400`. Never grant access to the live secret
directory, configuration, or control socket. The lane removes the handoff
file when it settles. If the lane is interrupted, the host owner must make
sure that the file is gone before retaining any evidence.

The lane starts a separate host on loopback port `19889` and owns its private
worker socket and guest disk. Wait for `laneReady` before starting the existing
six-cell Send driver. Signal completion with `gate/stop`. Capture the bounded
JSON that the lane prints to standard output in the private operator receipt.
Keep that receipt even on a nonzero exit. Failed lanes include the proof phase,
upload route/status/duration, and the last 64 structured host refusal and timing
records in `failureEvidence` before native cleanup removes the scratch lease.
First Send duration includes reading and checking the reply; the header time is
recorded separately. Evidence omits raw stderr, request bodies, credentials,
and model IDs.
Do not accept the arm unless the lane exits successfully and reports
`diskRemoved`. A failed live health check stops the disposable worker and
fails the arm. The warm host and native worker each hold the scratch lease
until they exit, even if their controller cannot confirm shutdown.

Native media can advertise `sdkCache: true` in `readiness.native`. Only a
checksum-pinned runtime image with the cache support label enables it. Older
images stay cold. The host then requests an idle cache for eligible text
turns. The guest keeps at most four private 16 MiB memory-backed caches. Each
idle receipt expires after two minutes and can be claimed once by its member.

The host publishes a receipt only after it saves the reply and the worker
disconnects and exits. The host matches the saved transcript and live model
authorization before it sends only the new user message. If the cache is
missing or unreadable before a send, the host builds a fresh turn from the
saved transcript. Turns with tool execution or images do not leave reusable
state. The cache is not durable history and does not survive a guest restart.

The disposable launcher retains up to 128 KiB of serial output per boot in its
private run stage on failure and names the boot handshake phase if it refused.
Inspect only the synthetic proof logs; the installed worker still discards its
console. A fixed synthetic job refusal reports its private error code; guest
serial logs can include the failed job stage and up to 512 bytes of synthetic
command output per refusal. The fixed job's first Docker create can unpack the
pinned image and spends that job's existing deadline, not the short metadata
command timeout. A passing run deletes both logs.

The installer validates the existing custody and stages the candidate before
stopping launchd. It checks disk headroom again after staging and persistently
disables the fixed launchd job so a host reboot cannot boot unverified media.
It exchanges the payload directory, updates the installer and receipt, and
verifies the result without booting the guest. The disk, identities, peer,
daemon definition, and socket directory stay in place. The separate `start`
action rechecks custody and removes the launchd inhibit. Installed acceptance
is a separate action.

If a host write fails before the new guest boots, the installer tries to
restore the prior payload, receipt, and installer. It resumes the old service
only if it was previously loaded and prior custody verifies. On success or
confirmed restoration, it removes the temporary payload. If interrupted or
restoration is unconfirmed, preserve the fixed `.payload-media-next` directory
and reconcile through the native owner; do not retry, remove it manually, or
start unknown custody. This does not roll back changes made by a later guest boot.

There is no update, restart, arbitrary command, reset, uninstall, or caller-selected target.
Use `stop` and a separately authorized `start` for a deliberate lifecycle transition.
A changed producer or installed payload requires a new reviewed native operation.
The protected release installer cannot supply this authority.

## Rollback and source evidence

Before any host action, report the reviewed revision, source digest, prerequisites, operation limits, and proposed command to the deployment coordinator.
Do not claim that source tests prove account creation, installed boot, member execution, or native administrator approval.
Those require separate native evidence and the producer's production payload.

If bootstrap fails, preserve its fixed custody directory and inspect the native identities and files.
The directory is the ownership claim and prevents an automatic retry from overwriting partial state.
An incomplete bootstrap does not produce a completion receipt.
Do not delete identities or reset the disk to force a retry.

### Recover a stopped worker disk

Use this after the native root check reports that it cannot safely repair
the disk, or when an operator explicitly authorizes replacing a disk that
still cannot serve member work after reboot. Keep the worker unloaded and
exclude concurrent releases. For an unconfirmed shutdown, disable the fixed
`system/ai.grogu.member-worker` launchd service before reboot so it cannot
reclaim the disk. Leave that inhibit in place: recovery requires the exact
disk identity from the new host boot and an ownership record from a previous
boot. Never remove the record by hand.

Confirm that the host holds the published chat files and journal checkpoints; in-flight
work not published to the host may remain accessible only on the damaged disk.

The installer retains one pristine vendor root under installed worker custody,
outside disposable proof media. It populates the slot during bootstrap or
paired activation with a staged root. This is not a copy of the running disk.
For an existing installation without a retained root, stage the approved
`root.img` in the fixed root-only input directory. Confirm that the destination
does not already exist. On macOS, `cp -c` can preserve the build user's ownership.

```sh
sudo /usr/bin/install -o root -g wheel -m 0600 "$APPROVED_ROOT_IMAGE" \
  /private/var/db/ai.grogu.member-worker-payload/root.img
```

Run the installed owner's `retain-recovery-root` before releasing the proof
lease. It verifies the staged image against the installed SHA-256 pin and
publishes the retained file. There is no need to download or stage it again for
recovery. If no retained root exists at recovery time, the installer tries the
fixed input and verifies it before it moves a quarantine or inhibits launchd.
Use the reviewed installer with the **currently installed** worker and media
pins. Run `recover-disk DEVICE:INODE` with the
identified stopped disk's decimal device and inode numbers. The installer
verifies installed custody and checks the source image before reserving a fresh
disk. For an inhibited worker it retires the previous boot's ownership record
under the exclusive disk lock just before exchange. It exchanges the two files
atomically without changing the original image bytes. The original inode
stays under `state`'s root-only sibling directory
`.quarantined-disk`, with read-only permissions. A later recovery retires the
settled quarantine before it puts another disk there.

The installer removes a settled quarantine after seven days at the next
worker start or paired release admission. A cold release can still need that
disk, so the installer does not expire its quarantine while the checkpoint
exists. An exact release can retire a settled quarantine early if it needs
the space. The host cleanup job can still retire historical archives.
The grace period starts at the image's inode change time, which the installer
sets when it changes the image owner and permissions after the exchange.
Renaming the parent directory or restarting the host does not reset that time.
A later change to the image extends the grace period.

The installer checks custody, the live disk identity, and whether a process
holds the image or its lease. Before removal, it saves the inode, size, and
any panic, storage fault, or root-check receipt to `retired-quarantine.plist`.
This file records only the most recently retired disk.
Hold a shared `flock` on `disk.img` for the duration of a manual inspection.
Do not treat a retired image as a backup of unpublished work.
If the installer finds an incomplete quarantine or a pending recovery, it
refuses. After an interruption, inspect which inode is live and which is
quarantined before you take any further action.

Recovery persists a launchd inhibit before reserving the disk. If recovery is
interrupted during the copy, leave the inhibit in place and rerun recovery
with the same stopped disk identity. The installer uses its recovery record
to recognize the inhibit and remove the incomplete copy. Only successful
recovery writes the start receipt that lets the installed owner clear the inhibit.
After recovery, run the installed owner's `verify` and `start`, then verify
native journal readiness on a new boot and confirm a saved member reply.
Installer admission alone does not establish readiness.
The administrator must reconcile partial writes under a new fixed, reviewed recovery operation.

### Forward recovery

Do not run `rollback-guest-media` on the live Alcove disk. Even exact older
media can refuse to boot after a newer worker writes to the disk. The
directional installer contract does not prove that reverse boot works.

If a release fails, preserve the disk and the bounded failure receipt. Fix the
source and build new media against the installed predecessor. Prove the forward
transition on a disposable disk before installing the new media. After the
worker starts, check native readiness and one authorized live turn.

If the worker does not start after a paired release, leave maintenance active.
Read the installed worker status and its bounded boot diagnostics first:

```sh
sudo -n /usr/bin/python3 -B -I -S \
  /Library/PrivilegedHelperTools/ai.grogu.member-worker-install.py status
/usr/bin/log show --last 15m --predicate 'subsystem == "ai.grogu.member-worker"'
```

The protected runtime probes again two seconds after a failed sample. When
the previous process exits, the next socket connection can start a fresh
boot. A filesystem fence still blocks VM startup.
The native log names the failed phase, such as `root`, `layout`, or `dockerd`.
Do not clear a disk fence or change retained media to force a boot.

If a transient fault is gone and the same packet still owns the release,
run `sudo -n /usr/bin/python3 -B -I -S "$CONTROLLER" resume`.
If the failure persists, use the [forward recovery procedure](release-recovery.md#resume-an-already-promoted-backend).

The warm admission repair changes the relay in the seed and control media.
It keeps the same qualified OCI archive. The OCI archive contains the guest
runtime image, not the relay. Prove the new media with the installed
predecessor on a disposable disk before live installation.

Run the synthetic source tests without sudo:

```sh
/usr/bin/python3 -B -I grogu/deploy/member-worker-install.test.py
```

These tests exercise refusal, descriptor custody, link rejection, digest races, native allocation, identity collisions, and fixed shutdown dispatch.
The native allocation test uses a temporary 1 MiB file, not a production VM disk.
No test creates accounts, controls a real service, starts a VM, or touches operator or member state.
