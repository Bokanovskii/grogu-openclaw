# Member script worker foundation

The native host supports an isolated, networkless Ubuntu Noble prototype.
The complete member worker is not ready.
This foundation supplies a read-only preflight and a synthetic native boot probe.
The health probe reserves a temporary disk and exchanges one fixed message.
A separate trusted operator mode installs offline engines and runs fixed image-build operations.
Neither mode accepts member jobs or changes a service.
Chromium capacity and final sandbox acceptance still need successful guest proof.

## Inspect the native host

Run the preflight on the Mac that will host the worker, not a client MacBook.
It needs arm64 macOS, Apple Virtualization, and installed Swift Command Line Tools.
From a reviewed source checkout on that host, run:

```sh
swift grogu/deploy/member-worker-preflight.swift
```

The command takes no arguments and reads no service configuration or member state.
Exit zero means only that Apple Virtualization accepts the proposed CPU and memory
ranges and the host reports at least 8 GiB of available disk.
Its JSON always reports `stage: "host-prerequisites-only"` and `featureReady: false`.
Exit 64 rejects arguments. Exit 69 reports an unavailable prerequisite or diagnostic.
Reported free disk is not reserved space or an admission decision.

The deployment owner must reserve the full fixed disk before boot.
It must also measure host overhead under bounded synthetic load.
Do not derive a production memory threshold from free pages or the VM memory setting.
macOS also needs memory for the launcher, virtualization, filesystem cache, and existing services.

## Boot the offline prototype

Run this procedure as the operator on an arm64 Mac with Swift Command Line Tools.
Use a reviewed source checkout and a new absolute directory under an operator-owned parent.
The parent cannot be writable by other users or contain symbolic links.
Do not use service configuration, member files, or secrets as staging inputs.

```sh
python3 -B -I -S grogu/deploy/member-worker-prepare.py /absolute/private/member-prototype
bash grogu/deploy/member-worker-build.sh /absolute/private/member-prototype
/absolute/private/member-prototype/member-worker /absolute/private/member-prototype 120
```

The preparation owner downloads official Ubuntu release `20261017` over HTTPS.
[`member-worker-prepare.py`](../deploy/member-worker-prepare.py) pins SHA-256 digests
for the arm64 raw-root archive, compressed kernel, and initial ramdisk.
It refuses unexpected archive entries, links, oversized artifacts, or digest mismatches.
The archive supplies raw ext4, so preparation needs no QCOW2 converter.
The prepared kernel and initial ramdisk come from the same official release.
The guest uses packages already present in that image, including Python standard library.

Preparation creates a private `root.img`, `kernel`, `initrd`, and `seed.iso`.
The seed is read-only NoCloud media with the trusted synthetic probe.
NoCloud reads local boot instructions without a network service.
The guest never has a NIC, including its first boot.
The boot command masks `systemd-networkd-wait-online.service` because an online interface cannot exist.
It does not remove kernel cgroup, namespace, or seccomp support.
Those capabilities still need direct enforcement proof in the next layer.

The build uses the public `com.apple.security.virtualization` entitlement and ad-hoc signing.
It requires no sudo, private entitlement, or installed daemon.
Ad-hoc signing is prototype evidence, not a production distribution identity.
The launcher rejects arguments outside an absolute stage and a deadline from 1 through 120 seconds.

Each invocation exclusively creates `run/disk.img`.
It reserves all 8 GiB with `F_PREALLOCATE` and `F_ALLOCATEALL`, then copies the raw root without cloning.
It refuses boot unless the disk has exactly 8 GiB capacity and at least 8 GiB allocated host blocks.
There is no sparse fallback, snapshot, saved VM state, or disk growth operation.
The health probe keeps the original ext4 size.
The trusted bootstrap resizes ext4 inside the same fixed device before image imports.

The native configuration requires two CPUs, 2 GiB memory, zero NICs, and zero shared directories.
Its only devices are two block devices, one virtio socket, entropy, and a write-only console.
The seed block device is read-only.
There are no graphics, USB controllers, audio, input devices, or memory balloons.
The launcher validates this configuration before `VZVirtualMachine.start`.

The host connects only to virtio port `4050`.
Both peers accept one fixed health request and response with a four-byte big-endian length.
They reject lengths above 256 bytes before body allocation.
The connection has a five-second total lifetime.
The guest refuses a non-host peer, a non-Noble system, a non-arm64 system, a network interface, or a shared filesystem.
The protocol carries no command, path, identity, credentials, grants, or arbitrary host operation.

Success reports `Bounded Noble virtio handshake passed` and `featureReady=false`.
The VM must stop before the launcher removes its reserved disk and exclusive run directory.
SIGINT, SIGTERM, startup failure, bad frames, and the boot deadline use the same stop owner.
A stop has five seconds to complete.
An unconfirmed stop exits with an inspection instruction and retains disk custody.
No command deletes another invocation's run directory.
Guest diagnostics retain only the last 16 KiB in memory and print them on failure.
If a trusted guest daemon exits before readiness, the guest reports its exit
status and at most the last 1 KiB of printable startup stderr.

Exit 64 rejects arguments, 65 rejects a handshake, 69 reports preparation or VM failure,
70 reports unconfirmed stop, 74 reports cleanup failure, and 124 reports a deadline.
Signals use exit 130 or 143.
Make sure that the process exited and no VM owns the disk before removing retained prototype files.
Delete only the named files in the owned stage, then remove its empty directory.
Do not keep prototype disks, downloads, console logs, or backups after their owner settles the run.

Run these focused source tests on the native host after preparation:

```sh
python3 -B -I grogu/deploy/member-worker-test.py
bash grogu/deploy/member-worker-build.sh /absolute/private/member-prototype --tests
```

For the Swift suite, use a private stage with the prepared `root.img`, `kernel`,
`initrd`, and `seed.iso`. Create `control.iso` with the bootstrap media command
below. Do not use the installed disk.

The Python tests cover guest framing, total deadlines, archive refusal, and digest refusal.
The native tests cover device refusals and fragmented, invalid, and truncated host frames.
They do not boot a VM.
The real boot probe remains separate from source tests and always ends its VM.
Run the explicit lifecycle campaign only in an owned prepared stage with its built launcher:

```sh
python3 -B -I grogu/deploy/member-worker-test.py --boot-probe /absolute/private/member-prototype
```

This campaign boots once for health and exercises deadline, SIGTERM, SIGINT during reservation, and invalid boot inputs.
It checks disk reservation during startup and run-directory removal after each child exits.
It retains unsettled run custody instead of deleting an active disk.

## Build with the trusted guest controller

Use this same networkless arm64 guest, not a second VM or a temporary NIC.
[`member-worker-media.py`](../deploy/member-worker-media.py) owns the official arm64 engine pins.
It supplies Docker 29.10.1, containerd 2.4.2, runc 1.5.3, and BuildKit 0.35.1.
These are maintained static archives, not a replacement APT repository.
The source pins their archive hashes and the maintained Docker seccomp profile.
The browser-only profile adds the user/PID/network `clone` flags, exactly `unshare(CLONE_NEWUSER)`, and `chroot` needed by Chromium 159's sandbox.
These operations follow the pinned browser's [namespace owner](https://chromium.googlesource.com/chromium/src/+/159.0.8154.6/sandbox/linux/services/namespace_sandbox.cc) and [credential checks](https://chromium.googlesource.com/chromium/src/+/159.0.8154.6/sandbox/linux/services/credentials.cc).
It does not allow mount/cgroup/UTS/IPC namespace creation, `setns`, or `clone3`.
The maintained AF_VSOCK socket restriction stays intact.
Both ordinary and browser profiles have direct non-root transport and isolation probes.
Neither profile grants capabilities, disables no-new-privileges, or turns off Chromium's own sandbox.
The ordinary job identity still cannot call `chroot`; Chromium uses it inside its nested user namespace to discard filesystem access.
Preparation runs on the operator Mac and creates one additional read-only block medium.
The guest checks every manifest entry, byte count, and hash before extraction or execution.
The bootstrap copies admitted ordinary seccomp bytes into its private guest directory.
The copy is root-owned, singly linked, and mode `0600`.
Ordinary containers and the relay use this copy, not the operator-owned metadata inside the ISO.
The profile bytes and reviewed relay ownership checks stay unchanged.
The seed pins the manifest itself.
The host checks the medium hash before boot.
The seed also supplies the trusted operator clock because this VM has no RTC or network time.
APT keeps signature and release-date checks enabled.
Guest build-context files are readable by APT's `_apt` user inside read-only mounts.
Operator staging stays private on the host.

First prepare a new stage with the native commands above.
Run a fixed bootstrap operation:

```sh
python3 -B -I -S grogu/deploy/member-worker-media.py /absolute/private/member-prototype bootstrap
/absolute/private/member-prototype/member-worker /absolute/private/member-prototype 180 --control bootstrap
```

Exit zero reports completed bootstrap, not an enabled worker.
`control-report.json` records engine versions and actual cgroup/device settings.
The controller runs as root only inside the private guest.
The controller and private relay use [one resource owner](../deploy/member_worker_resources.py) for aggregate and container limits.
The seed packages this root-owned module beside the controller.
Only the fixed operator browser capacity diagnostic uses 128 tasks and 32 MiB shared memory.
Default synthetic and member executions keep 64 tasks and 64 MiB shared memory.
Docker, containerd, and BuildKit expose private guest Unix sockets only.
The guest has no bridge, iptables mutation, forwarding, or external interface.
The launcher's device check still requires two CPUs, 2 GiB, zero NICs, and zero shares.
Only trusted control mode permits the third read-only block device.

The [image recipe owner](https://github.com/Bokanovskii/grogu-openclaw/blob/302195736d600a1ac41327b00a49ee19f72e76df/grogu/member-runtime/README.md) supplies a reviewed recipe archive and exact-hash input archive.
The input archive contains `apt-repo`, `base-oci`, `binaries`, `npm-cache`, and `wheels` at its root.
Do not add an `artifacts/` wrapper.
Extracting the archive under the build context's `artifacts/` directory preserves recipe ownership.
The controller imports digest references into containerd namespace `grogu`.
BuildKit and Docker consume that same namespace.
The exact `docker.io/library/ubuntu@sha256:cd04f18ea6639206fcecf4c148bde909cd08098e1d0569117c2af59242059558` reference must exist.
No failed import or resolution falls back to a pull.
BuildKit 0.35.1 checks `ubuntu:latest` internally even when `FROM` specifies a digest.
The adapter registers that private alias against the verified descriptor.
BuildKit must still match the canonical digest.
The alias is not a release pin or a replacement image.

After a completed operation, inspect its report and remove only its named control media and output files.
Do not replace media while `run/` exists.
For a reviewed recipe archive and operator handoff, run:

```sh
python3 -B -I -S grogu/deploy/member-worker-media.py /absolute/private/member-prototype apt-plan \
  --inputs /absolute/private/image-inputs.tar --inputs-sha256 <verified-input-sha256> \
  --recipe /absolute/private/reviewed-recipe.tar
/absolute/private/member-prototype/member-worker /absolute/private/member-prototype 600 --control apt-plan
```

The builtin `dockerfile.v0` frontend uses `image-resolve-mode=local` and `force-network-mode=none`.
Its local exporter returns only the bounded `apt-plan.txt` in the report's `evidence.aptPlan` field.
Use `member-worker-media.py /absolute/private/member-prototype apt-plan --export-plan` to write that text to the fixed handoff path.
Return that text to the image owner.
That owner supplies the missing DEBs from its pinned signed indexes.
APT signature verification stays enabled inside the real guest build.
After verified DEB completion, prepare `runtime` media with the completed handoff.
That operation uses the OCI exporter and returns `runtime.oci.tar` plus its SHA-256 transport hash and image manifest digest.
Use the maintained [runtime driver](../deploy/member-worker-runtime.py) only after separate operator admission of the prepared candidate.
Use a fresh stage with exactly its eight prepared inputs and no previous output or `run/`.
The native hash must come from independent admission of the signed launcher.
Do not derive approval from a hash of an unreviewed binary.
On Grogubot, run the disposable drivers as the dedicated `groguQualification`
account, not the deployment operator or either installed service account.
Provision it with a private home, no login credentials, no sudo rules, and no
admin, wheel, or production group membership. Before launch, the native host owner
must run `sudo -l -U groguQualification` and confirm that it lists no privileges. From the
qualification account, confirm it cannot traverse the protected service home,
write the production worker socket directory, or connect to its control socket.
Use the native `stage build` or `stage proof` lease as this account, with a
clean environment. Hand off only the reviewed source, admitted launcher, and
qualification inputs into the account-owned stage. Never stage production
writable disks or service configuration.
Confirm tunnel readiness before qualification. The runtime driver checks live
`/healthz` before launch, once per second while its child runs, and before
accepting the build. A failed probe stops only the disposable child and records
the reason. Reconcile any unconfirmed child exit before trying again.
Available host capacity must hold the fixed 8 GiB disk and the bounded 2 GiB export.

```sh
python3 -B -I -S grogu/deploy/member-worker-media.py /absolute/private/runtime-candidate runtime \
  --inputs /absolute/private/completed-image-inputs.tar --inputs-sha256 <verified-input-sha256> \
  --recipe /absolute/private/reviewed-recipe.tar
python3 -B -I grogu/deploy/member-worker-runtime.py /absolute/private/runtime-candidate \
  --native-sha256 <admitted-native-sha256>
```

The unchanged media producer fetches only its three pinned engine and seccomp inputs.
The recipe and completed input archive remain separate media inputs.
Preparation does not admit or launch the build.
The driver invokes only the native `runtime` operation with its existing 1200-second maximum.
The guest BuildKit command retains its 900-second limit.
The outer wait is 1220 seconds, using the established 20-second operator margin.
The native stop owner has five seconds within that margin.
The remaining margin covers host reservation and dispatch before the native timer starts.
If the outer wait expires, the driver sends SIGTERM to its own child and waits 15 seconds.
It never kills another process, retries, or deletes unsettled custody.
The 60-second member deadline and 600-second relay campaign do not change.

The guest imports the newly built OCI and checks its non-root package inventory before export.
The driver never imports or executes an image on the host.
Success requires native exit zero, a successful bounded runtime report, and a matching exported archive hash.
`runtime-build-report.json` records bounded diagnostics, timing, child resources,
and any health refusal.
Child resource measurements are not complete guest CPU accounting.
An unconfirmed stop records its native PID and preserves `run/` for inspection.
Inspect a failed result instead of replaying it.
Keep only files needed by active review or handoff.

The build does not require a memory measurement or embed a peak label.

The separate `proof` operation imports that exact archive without rebuilding it.
It runs fixed synthetic container jobs and the image owner's content/sandbox smoke.
It does not add a member-facing execution API.

```sh
python3 -B -I -S grogu/deploy/member-worker-media.py /absolute/private/member-prototype proof \
  --inputs /absolute/private/verified-runtime.oci.tar --inputs-sha256 <verified-archive-sha256> \
  --image-digest sha256:<verified-image-manifest-digest>
/absolute/private/member-prototype/member-worker /absolute/private/member-prototype 180 --control proof
```

`proof` accepts no recipe or package-install request.
It returns a bounded report, not another image archive.
An input archive hash and image manifest digest are separate required pins.
The guest checks both before import.
Only `runtime` mode can return image bytes to the host.
The fixed `sandbox` operation accepts the same OCI-only inputs as `proof`.
It repeats only transport/isolation and image-content/Chromium checks after a browser-policy correction.
Its report records `operation: "sandbox"` and does not claim a new resource campaign.
Use it to reuse valid resource evidence rather than repeat OOM, fork, I/O, and timeout jobs.
Both operations run the fixed Chromium content smoke under the existing trusted
1024-task browser budget. Ordinary proof jobs stay at 64 tasks; the separate
`capacity` diagnostic keeps its fixed 128-task policy.

Trusted control operations have an explicit maximum of 1200 seconds.
Reports have a 64 KiB limit.
OCI returns use at most 1 MiB per frame and 2 GiB in total.
The host chooses all output paths.
It checks the streamed archive digest before reporting success.
The VM must stop before any final output moves out of `run/`.
Timeouts, signals, and failed operations retain the native stop and disk-custody rules.
Remove settled `control.iso`, `control.sha256`, `control-manifest.sha256`, `control-report.json`, `apt-plan.txt`, and `runtime.oci.tar` when no active handoff needs them.
Failed media preparation retains only its named private files for inspection.
For a source-only controller correction, `--refresh-seed` rebuilds the seed against the unchanged verified medium.
It refuses a live run or changed medium.
Do not keep backups, completed caches, or guest disks.

The default `relay-proof` operation accepts the same OCI-only inputs as `proof`.
It packages nine exact-hash relay and resource modules from a published source revision.
The read-only seed installs these files as root-owned mode `0600` without changing their bytes.
The guest checks their hashes before relay admission.
The canonical resource module owns the aggregate, workspace, and container limits.
Its I/O verifier accepts the kernel's field order and optional unlimited IOPS fields.
It still requires exactly one fixed-device record and both 10 MiB/sec byte limits.
The immutable publication uses three backward-pinned source revisions: D, P, and F.
Diagnostic `relay-proof` uses P's producer with D's nine-module closure, where the relay production pin is `None`.
F's producer targets P's closure with the restored production literal for `service`.
Do not use F's producer for diagnostics or change previously consumed metadata.

For the fixed SDK control proof, prepare fresh `relay-proof` media with
`--copilot-control-proof` and the candidate OCI. This selects a separate pinned
relay closure and does not change `service` media. Run the signed prototype with
`--control relay-proof --copilot-control-proof`. The launcher and media must
both select the SDK proof mode. The guest verifies that a
framed start and exchange launch only the baked SDK fixture. Its text deltas
travel through a dedicated job pipe, not stdout, as bounded, numbered exchange
events. Terminal success still comes from supervised job settlement.

The guest drives start and exchange from a synthetic peer, then sends the SDK
events over native virtio to the Swift launcher. The launcher validates and
forwards each event to a local receiver before acknowledging it. The proof
also checks cancellation before launch and rejection after cleanup. It does
not exercise the installed service listener or boot-authenticated request
forwarding. Those operations still refuse in production. No member tools or
live credentials are used.

For the separately admitted finite MCP browser proof, `relay-proof` also accepts `--browser-proof-artifact /absolute/private/browser.mjs`.
That artifact must be a private single-link regular file of exactly 32910 bytes.
Its SHA-256 must be `5e9499b4c5b29ee7dcec82d433d060ef81c3abe6582919475b36df800c3da048`.
The producer checks it before downloads and checks the copied bytes before it creates the manifest.
It refuses a published relay closure without the fixed `run_mcp` entrypoint before it stages engine media.
The guest independently enforces the same size and hash.
Only this variant adds `browser.mjs` as a fifth read-only control payload.
The artifact stays outside the OCI image and the Python seed closure.
Its presence selects the pinned `run_mcp` harness, which stages the wrapper and fixed proof code through the existing actual Job workspace.
After wrapper admission, only this fixed harness binds the boot owner's browser seccomp profile to its exact accepted Job, before the first network bind can release container creation.
The private one-shot binding admits only `browser-seccomp.json` with SHA-256 `aad7d66c4d3bf181f4d659943e052a60cc3f103b2c9d211335bc1b8439ceb364`.
It holds and rechecks root-owned mode `0600`, single-link file identity and exact bytes at launch, and refuses stale, cancelled, closing, settled, reused, or already launched Jobs.
The selected profile freezes with container argument assembly; a failed browser admission cannot fall back to the ordinary profile.
Ordinary Jobs retain the Engine's ordinary seccomp profile.
No request field, Node/path inference, network grant, or Engine-wide policy swap selects the browser profile.
This wiring preserves both existing policy byte sets and does not prove Chromium startup or kernel/AppArmor admission.
Without this artifact, the existing relay campaign runs unchanged.
Other operations, including `service`, reject the option.

Trusted browser Jobs use a bounded 1024-task budget, including the charged staging helper and Docker child.
Ordinary Bash, Python, and Node jobs keep 64 tasks. All jobs keep zero swap, private 64 MiB shared memory, and the 60-second deadline.
Only the existing trusted browser binding selects the higher budget, for both staged member-browser admission and the fixed MCP proof.
The workspace starts at 64 tasks, borrows 1024 only at browser launch, and restores 64 after complete child and input settlement, before another Job can be admitted.
Controller writes require the creation owner's root-owned directory/file custody and current Job authority; failed writes or restoration disable admission and retain unsettled custody when necessary.
No aggregate PID ceiling is changed: this bootstrap configures no finite ancestor PID ceiling, while CPU, memory, swap, I/O, workspace count, and concurrency controls remain unchanged.
The initial 128-task browser proof recorded a same-Job PID-controller rejection at its task ceiling, but did not prove Chromium's namespace and seccomp sandbox.
That rejection does not establish a particular EAGAIN or the entire sandbox-failure cause.
The earlier 256-task budget crashed or hung real script-heavy pages in member chats.
Measured locally, Chromium alone used 315 threads on stevenspass.com and 623 on snow-forecast.com, before the Copilot runtime, MCP server, and Xvfb.
The 1024-task value covers those pages with headroom while still bounding runaway forks; sandbox and MCP success checks remain strict.
Native chat sessions also mount a 1 GiB `/tmp` tmpfs because Playwright's `--disable-dev-shm-usage` places Chromium shared memory under `TMPDIR`; the old 8 MiB mount fit about two software-composited frames.
This proof uses that browser Job with its private proxy and a guest-contained controlled HTTP fixture.
Fixture policy and host identity are synthetic.
This result cannot establish production host policy, private native routing, or public egress.
Preparation and execution require exact-source and artifact custody checks for the complete published proof and network closure.
Bounded operator testing keeps members disabled and requires its task authority; source changes alone do not authorize production installation, enablement, image rebuilds, or sandbox weakening.

The fixed MCP proof also arms a parent-side PID census through its held accepted Job before the first network bind.
Only its existing status-wait loop observes the owned workspace subtree and ancestor PID counters; ordinary proofs do not observe them.
The first observed positive counter delta freezes one census of at most 64 TGIDs and 12 KiB in the existing bounded control report, including on semantic browser failure.
The same wait loop continues a separate bounded 4 KiB task summary, including when no controller refusal occurs.
It retains sampled current peaks, latest counts and limits, and available kernel `pids.peak` values; sampled peaks are not kernel peaks, and kernel peaks include earlier cgroup lifetime activity.
First-discovered children have no invented pre-launch baseline, removed or reused groups remain explicit, and later samples never overwrite the frozen refusal census.
It records actual sampling intervals, per-cgroup counts and limits, staging demand, and guarded process command names and thread counts.
Child counters first discovered after launch are not pre-launch baselines.
Unsupported, missing, malformed, replaced, truncated, and no-event observations remain explicit; diagnostics never replace primary or cleanup failures.
This is not a first-kernel-refusal or first-EAGAIN witness: status RPC latency and container removal can race the census.
An ancestor-only or coalesced event does not identify the process whose fork was rejected.
No watcher, member output field, policy change, or execution-deadline extension is introduced.

The first single same-image relay run failed before workspace admission.
It reported `Fixed relay proof refused: not-ready` and native exit 65 after 20.134 seconds.
All nine source hashes, image import, engine bootstrap, and package inventory passed.
The ISO stored ordinary seccomp metadata as operator UID 501, which violated relay root ownership.
The source repair above preserves that ownership check.
The run also exposed the kernel's extra `riops=max wiops=max` fields.
The source-owned verifier repair handles these fields without changing the limits.
Both protected health endpoints returned 200 before and after the failed run.
The native process stopped its VM and removed its reserved disk and run directory.

The next single same-image run completed Engine admission with both repairs.
Its report recorded the admitted relay revision and the full kernel I/O record.
The harness then returned `Fixed relay proof refused: not-ready`.
Native exit 65 followed after 134.107 seconds.
The report contains no completed or partial relay results, so the failing stage remains unknown.
Both protected endpoints returned 200 before and after this run.
The VM stopped, and the native process removed its reserved disk and run directory.
This result does not establish successful workspace, cancellation, I/O, quota, or recovery behavior.

The next source revision selects the reviewed relay closure `6343bb216334a0754a98fb493473f323821ae956`.
The producer stores a fresh evidence object before the harness call.
Failed calls retain the current stage, first refusal, and separate control or cleanup failures in the bounded report.
Trusted command deadlines retain only the program basename, effective budget, and elapsed time.
They retain no arguments, paths, scripts, or output.
The relay owner also repairs mounted scratch-root permissions before creating workspace directories.
That independent repair does not identify the first failure of the 134.107-second run.
No new VM run or media preparation follows from this source update.
Both historical evidence files and the frozen `11f`/`c28` media remain unchanged.

The remaining relay campaign must prove charged staging, loop I/O, quota enforcement, and two resident workspaces.
It must also prove normal retention, cancellation, execution deadlines, close, and orphan recovery.
The harness injects a clock value over the 600-second idle threshold to test actual cleanup.
That result cannot prove 600 seconds of elapsed idle or the installed native listener.
Separate source tests cover the threshold and the timeout-driven cleanup scheduler.

The production installer must add a fixed, reviewed worker bootstrap and lifecycle operation
alongside the existing protected macOS deployment owner.
That operation must create separate service ownership, reserve storage, and control the worker process.
Its installation needs an administrator platform gate.
Prepared releases can carry reviewed source and binaries, but do not supply this separate worker ownership.
Do not broaden operator sudo or reuse the protected service-account helper.
The separate [fixed worker installation owner](member-worker-installation.md)
defines the authoritative artifact pins, custody, lifecycle, and separate administrator gates.

## Prepare the disabled production closure

The `service` preparation route requires literal production admission from the relay owner.
The [relay owner](member-worker-relay.md) defines the current production admission.
Preparation does not supply installation authority, distribution acceptance, or a ready member worker.

The route requires a new private operator stage, never a renamed prototype.
It consumes the [installer's six input slots](member-worker-installation.md#native-administrator-operation) and their source-owned size limits.
The canonical native builder provides the explicit `--service` build that emits `worker`.
The prototype builder does not supply this entrypoint.
Production closure also requires the native owner's fixed pre-start masks for `dpkg-db-backup.service` and `dpkg-db-backup.timer`.
The captured Noble timer starts before cloud-final, and its service finishes during final initialization.
Disposable operator disks do not establish the no-backups policy for a persistent guest.
Artifact and signature admission do not establish installed readiness; see the installation owner above.
Do not stage, boot, or install production artifacts from source tests.

The guest initializer consumes the [reviewed boot contract](member-worker-relay.md) on the same private listener.
The native owner supplies one live clock sample for each boot.
The guest consumes that sample before `clock_settime_ns` and returns an actual clock readback.
Only a successful acknowledgement write can start asynchronous engine initialization.
Failed or unknown acknowledgements cannot replay the clock or start initialization.
Production seeds contain no build-time `OPERATOR_EPOCH`.
Seed refresh cannot replace the native clock owner.

Cold startup keeps its separate 120-second readiness budget.
Each readiness proof and its one private control exchange share the same five-second connection deadline.
The normal client and execution budgets remain unchanged.
Warm readiness is false only after an acknowledged clock, while initialization still runs.
Failed initialization, stale generations, or lost engine custody close the connection without a success-shaped response.
Shutdown invalidates readiness before it settles initialization, relay workspaces, and engine custody.
Unsettled work returns failure and retains its custody.

The same bootstrap admits immutable media and materializes root-owned seccomp.
On a persistent boot, it compares installed engine paths, ownership, modes, and bytes against the admitted archives.
Unknown or changed files stop startup instead of silently skipping installation or overwriting them.
The relay owner still handles known orphan workspaces.
Source tests do not establish real clock initialization, native listener readiness, elapsed idle cleanup, or production adoption.

## Keep one native VM owner

Use a small Swift launcher built on Apple Virtualization.
The host supports `VZVirtualMachine` and `VZVirtioSocketDeviceConfiguration`.
The launcher must use the virtualization entitlement and validate its complete configuration before boot.
Compiler availability alone does not prove that an entitled launcher can boot.

The launcher's configuration must contain zero network devices and zero directory-sharing devices.
Do not add NAT, bridges, Tailscale, host sockets, or shared directories.
Use one virtio socket device for bounded typed host-guest requests.
Keep Docker Engine and its socket inside the Linux guest.
No request from the guest can select a host command, member identity, or grant.

The fixed protected [deployment helpers](release-entry.md#entrypoint) do not provision a VM.
Do not repurpose their service-account authority or add broad sudo rules.
A reviewed worker installation and lifecycle operation must precede service integration.
The worker remains separate from the protected HTTP listener and model provider.
Existing core [Docker sandbox code](../../src/agents/sandbox/docker.ts) assumes a host container engine and workspace mounts.
Do not route member commands through that host execution path.
Reuse compatible container policy contracts inside the guest in the later execution layer.

## Preserve the approved resource envelope

The preflight does not implement these controls.
The trusted guest controller creates aggregate and per-job cgroup v2 limits for synthetic proof.
Its job path is not available to members.
Docker runs rootfully inside the guest, but every synthetic job uses UID/GID 10001.
The trusted supervisor alone controls the engine.
Synthetic proof admits at most two jobs and one browser.
Member identity and one-job-per-member admission belong to the later broker.
A cgroup is a Linux group with shared resource limits.
Both aggregate and per-job controls must exist before the guest accepts a job.

| Boundary               | Required limit                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------- |
| VM                     | Two vCPUs, elastic service memory, fixed 8 GiB disk with host reservation, no snapshots |
| Aggregate job cgroup   | One CPU, zero swap                                                                      |
| Ordinary script job    | One CPU, 64 tasks (processes and threads), 256 MiB private scratch                      |
| Trusted browser job    | Same CPU and scratch limits, 1024 tasks through the trusted browser binding             |
| Execution and output   | 60 seconds, 64 KiB returned text                                                        |
| Admission              | One active job per member, two across the worker, at most one browser job               |
| Guest block device I/O | Aggregate job reads and writes each capped at 10 MiB/sec                                |

Private `/dev/shm` counts toward memory.
Jobs must run as non-root with a read-only tool image, no new privileges, dropped capabilities, and reviewed seccomp.
They cannot use host IPC or a container-engine socket.
The guest must prove delegated cgroup v2 CPU, memory, process, and block I/O limits for the selected Docker mode.
Do not assume that rootless Docker applies these limits without delegation.
Whole-job cancellation and recovery must remove descendants and orphan scratch.

The Ubuntu 24.04 LTS/Noble arm64 image must include only the approved tool set:
Bash, Python standard library, pandas, NumPy, openpyxl, Pillow, Node.js,
maintained `@playwright/mcp`, and Chromium.
Record exact compatible versions, the arm64 base digest, and the final image digest after an isolated build.
The image owner records candidate build and digest evidence.
The controller accepts an explicit verified OCI digest, not a production image selection.
Never use a mutable image tag as a release pin.

The separate [member image recipe](../member-runtime/README.md) owns pinned
source inputs, offline artifact staging and synthetic image-content acceptance.
It is not a built image or an enabled worker; its guest build and runtime gates
must complete before those pins become a verified release.

Chromium must retain its own sandbox.
Prove user, PID, and network namespace support under the actual non-root job and reviewed seccomp profile.
Do not use `--no-sandbox`, `SYS_ADMIN`, or privileged containers.
Reduce concurrency before proposing a larger budget.
Missing isolation must refuse execution with a visible reason.
The pinned stock browser smoke currently reaches the 64-task ceiling during thread creation.
Do not raise the task ceiling without revised approval.
A browser-only budget trial or a supported reduction of browser tasks must precede acceptance.
The exact minimum above 64 remains unmeasured.
The fixed `capacity` operation is a separate trusted predeployment measurement.
It accepts the same verified OCI-only inputs, never member scripts or resource overrides.
Only its browser probe uses 128 task slots and 32 MiB private shared memory.
The member/default policy remains 64 tasks.
Its report labels the operator trial and the task peak sampled every 50 milliseconds.
It does not approve deployment, claim an exact peak, or supply a model-selectable limit.
Run it only for an approved bounded capacity investigation.
If 128 fails, stop and report without another increase.

The single approved 128-task trial also failed during maintained MCP navigation with `Target crashed`.
The 50-millisecond sampler observed 128 tasks, and the kernel recorded a PID-controller fork refusal in that container's leaf.
The collected parent `pids.events` counter stayed zero, so it does not establish the leaf counter value.
The job used 282,464,256 bytes at its memory peak and recorded no memory OOM.
The job ended after 1.012 seconds, and the complete native operation ended after 24.631 seconds.
The native process reached 2,289,811,456 bytes of maximum resident memory.
Both protected health endpoints returned 200 before and after the trial.
The VM stopped and removed its run directory and reserved disk.
These observations do not establish a usable browser, successful page evaluation, or final sandbox-page acceptance.
No further task increase or browser relaunch belongs to this investigation.

The operator probe uses the SDK bundled in the pinned `playwright-core`, not an added SDK dependency.
Stock MCP retains `--disable-dev-shm-usage` and adds `--disable-blink-features=AutomationControlled`.
The direct browser smoke uses different launch arguments.
The probe does not normalize the page or HTTP user agent.
Its planned process inspection reads only bounded, job-owned procfs data after a successful browser connection.
That inspection did not run because navigation failed.
The baked smoke also contains an unexecuted `Browser.getBrowserCommandLine` assertion that requires the absent `--enable-automation` flag.
The image owner must repair that assertion before claiming complete smoke acceptance.
Do not add the flag, disable a sandbox layer, or treat the operator probe as production browser-policy integration.

## Bound transport and keep grants on the host

The next layer owns a framed virtio socket protocol with typed operations.
It must bound frame length before allocation, connections, total bytes, deadlines, and host parsing.
The host binds jobs to the authenticated member, chat, active run, and live grant.
It must recheck that authority after awaited work and before each external side effect.
Guest input cannot mint or replace those bindings.

Ordinary scripts use host fetch recipes with GET/HEAD only.
Recipes do not accept arbitrary URLs, bodies, or headers.
The host pins public addresses, validates TLS hostnames, disables redirects, and enforces job budgets.
Browser jobs instead receive an explicit public-web grant through a job-local proxy adapter.
Reuse the existing [egress proxy](browser/egress-proxy.ts) and its core SSRF owner for actual destinations on ports 80/443.
HTTPS CONNECT cannot enforce read-only encrypted methods.
MCP JavaScript can use the job proxy, so the grant is not enforceably browser-only.
Do not enable either network path in this foundation.
The source-only [private host network boundary](member-network/README.md)
owns recipe fetches, pinned public streams, grants, and the job-bound exchange contract.
It requires the protected broker, native producer, and guest adapter before egress can work.

Scripts, profiles, downloads, screenshots, and intermediate files remain temporary.
Use fresh unsigned-in browser profiles only.
Logins, purchases, website submissions, uploads, account changes, stealth, and credential injection remain excluded.
Requested durable deliverables belong to the separate file-saving owner.
Current-run input grants belong to the attachment owner.
This foundation adds no upload ingestion, member library, or competing artifact store.

## Complete the feasibility gates

The next stage must repeat the entitled networkless boot under the installed worker lifecycle owner.
It must preserve fixed disk reservation and bounded transport.
It must prove guest namespaces and aggregate and per-job resource enforcement.
Measure idle VM overhead and bounded synthetic script and Chromium/MCP load on the host.
Derive admission thresholds from those measurements without changing the approved budgets.

The official Noble boot artifacts are pinned and the synthetic boot path is available.
Offline engine bootstrap, candidate image build/import, and synthetic resource/transport enforcement have prototype proof.
Complete Chromium sandbox acceptance, browser capacity, production installation, and full feature load remain unverified.
The prototype requires no installed VM command or Docker command.
The remaining container setup gap is not a sudo refusal.
No denied helper was bypassed.
The complete feature needs security review and integration proof before member enablement or protected-service deployment.
