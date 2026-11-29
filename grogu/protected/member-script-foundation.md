# Member script worker foundation

The native host supports an isolated, networkless Ubuntu Noble prototype.
The complete member worker is not ready.
This foundation supplies a read-only preflight and a synthetic native boot probe.
The probe reserves a temporary disk and exchanges one fixed health message.
It does not install Docker, accept member jobs, or change a service.
Container isolation and Chromium capacity remain unproven.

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
The ext4 filesystem keeps its original size in this prototype.
The next trusted guest owner must resize it within the same fixed disk before larger image imports.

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

## Prepare the next trusted guest layer

Use this same networkless arm64 guest, not a second VM or a temporary NIC.
Prepare a source-pinned offline package set for Docker Engine, containerd, and their Noble arm64 dependencies.
The guest supervisor owner must review dependency closure against the pinned root image.
It must also prepare the custom image owner's exact OCI/Docker archive and its digest.
Transfer those trusted inputs through a new private read-only boot medium.
Verify their manifest and digests inside the guest before package installation or image import.
Use maintained package tools and the guest's Docker image loader.
Do not add a host filesystem mount, Docker socket, member-controlled installer, or network package fallback.
This prototype does not yet implement that package medium, supervisor, or image-import operation.

The production installer must add a fixed, reviewed worker bootstrap and lifecycle operation
alongside the existing protected macOS deployment owner.
That operation must create separate service ownership, reserve storage, and control the worker process.
Its installation needs an administrator platform gate.
Prepared releases can carry reviewed source and binaries, but do not supply this separate worker ownership.
Do not broaden operator sudo or reuse the protected service-account helper.
The separate [fixed worker installation owner](member-worker-installation.md)
defines source-only custody and lifecycle. Its production pin is unset, so installation and start remain disabled.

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

The fixed protected [deployment helpers](README.md#entrypoint) do not provision a VM.
Do not repurpose their service-account authority or add broad sudo rules.
A reviewed worker installation and lifecycle operation must precede service integration.
The worker remains separate from the protected HTTP listener and model provider.
Existing core [Docker sandbox code](../../src/agents/sandbox/docker.ts) assumes a host container engine and workspace mounts.
Do not route member commands through that host execution path.
Reuse compatible container policy contracts inside the guest in the later execution layer.

## Preserve the approved resource envelope

These are requirements for the next layer, not controls implemented by the preflight.
A cgroup is a Linux group with shared resource limits.
Both aggregate and per-job controls must exist before the guest accepts a job.

| Boundary               | Required limit                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------- |
| VM                     | Two vCPUs, 2 GiB guest memory, fixed 8 GiB disk with host reservation, no snapshots |
| Aggregate job cgroup   | One CPU, 1 GiB memory                                                               |
| Each job               | One CPU, 512 MiB memory, 64 processes, 256 MiB private scratch                      |
| Execution and output   | 60 seconds, 64 KiB returned text                                                    |
| Admission              | One active job per member, two across the worker, at most one browser job           |
| Guest block device I/O | Aggregate job reads and writes each capped at 10 MiB/sec                            |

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
This foundation supplies no custom job-image pin because no tool-image build or compatibility run completed.
Never use a mutable image tag as a release pin.

Chromium must retain its own sandbox.
Prove user, PID, and network namespace support under the actual rootless job and reviewed seccomp profile.
Do not use `--no-sandbox`, `SYS_ADMIN`, or privileged containers.
Reduce concurrency before proposing a larger budget.
Missing isolation must refuse execution with a visible reason.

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
The custom job image, container engine, package pins, complete Chromium sandbox, and load capacity remain unverified.
The prototype requires no installed VM command or Docker command.
The remaining container setup gap is not a sudo refusal.
No denied helper was bypassed.
The complete feature needs security review and integration proof before member enablement or protected-service deployment.
