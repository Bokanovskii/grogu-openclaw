# Member script worker foundation

The native host can support the proposed VM. The complete worker is not ready.
This foundation supplies a read-only host preflight, not a launcher or member tool.
It does not install Docker, start a VM, reserve storage, or change a service.
Guest isolation and Chromium capacity remain unproven.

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
This foundation supplies no image pins because no guest build or compatibility run completed.
Never use a mutable image tag as a release pin.

The separate [member image recipe](../member-runtime/README.md) owns pinned
source inputs, offline artifact staging and synthetic image-content acceptance.
It is not a built image or an enabled worker; its guest build and runtime gates
must complete before those pins become a verified release.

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

Scripts, profiles, downloads, screenshots, and intermediate files remain temporary.
Use fresh unsigned-in browser profiles only.
Logins, purchases, website submissions, uploads, account changes, stealth, and credential injection remain excluded.
Requested durable deliverables belong to the separate file-saving owner.
Current-run input grants belong to the attachment owner.
This foundation adds no upload ingestion, member library, or competing artifact store.

## Complete the feasibility gates

The next stage must boot an entitled networkless VM and inspect its actual device configuration.
It must prove fixed disk reservation, bounded transport, guest namespaces, and aggregate and per-job resource enforcement.
Measure idle VM overhead and bounded synthetic script and Chromium/MCP load on the host.
Derive admission thresholds from those measurements without changing the approved budgets.

The guest image, container engine, package pins, complete Chromium sandbox, and load capacity remain unverified.
No supported installed VM launcher or Docker command was available in the foundation host inspection.
This absence is a setup gap, not a sudo refusal or proof that the architecture is impossible.
No denied helper was bypassed.
The complete feature needs security review and integration proof before member enablement or protected-service deployment.
