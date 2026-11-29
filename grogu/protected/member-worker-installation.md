# Fixed member-worker installation

The [installer source](../deploy/member-worker-install.py) owns only macOS worker custody and lifecycle.
It does not install or control the protected listener, tunnel, or personal Gateway.
It does not grant membership, execute member scripts, or provide a broker.

Installation and start are currently disabled.
The production producer does not exist, and `PRODUCTION_PINS` is unset in the source.
`bootstrap`, `verify`, and `start` refuse before locks, account creation, storage reservation, or launchd operations.
An operator digest, native approval, prototype binary, or installation receipt cannot satisfy the missing source pin.

## Required production cutover

`member-worker-service-v1` is a proposed producer contract, not an existing executable or prototype flag.
The producer must extend the [sole native VM owner](../deploy/member-worker.swift), not add another launcher.
The current prototype reserves and deletes `run/disk.img` for each bounded invocation.
The production producer must deliberately replace that ownership with the installer-owned disk lifecycle.
The coordinator must approve this cutover before a later reviewed change sets the production pins.

The native worker must run without arguments at the fixed installed path.
Its binary must be a signed arm64 Mach-O with only the public virtualization entitlement.
The producer owns distribution identity, production boot admission, job protocol, and guest readiness.
The installer checks the source pin, native file format, signature validity, and entitlement.
Signature validity alone does not prove a distribution identity or member readiness.

The service must use only these resources:

| Resource               | Fixed contract                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| Native process         | `/private/var/db/ai.grogu.member-worker/payload/worker`, without arguments                           |
| Boot inputs            | Root-owned `kernel`, `initrd`, `seed.iso`, and `control.iso` in `payload`                            |
| Writable VM disk       | `/private/var/db/ai.grogu.member-worker/state/disk.img`, exactly 8 GiB with complete host allocation |
| Host control directory | Private `state/control`, without host mounts or a guest-selected host operation                      |
| VM hardware            | Two CPUs, 2 GiB memory, zero NICs, zero shared directories                                           |
| Shutdown               | Existing single VM stop owner handles SIGTERM and SIGINT, with bounded settlement                    |

The producer cannot reserve another disk, grow the disk, snapshot it, or create saved VM state.
It must settle guest descendants and temporary resources before shutdown completes.
Failed or unconfirmed shutdown retains disk custody.
No ongoing root operation reads or recursively deletes the worker-owned control directory.
The broker, grants, guest isolation, image proof, and production shutdown proof remain separate prerequisites.

## Native administrator operation

Do not run this operation now.
The source pin is absent, and this assignment grants no native administrator authority.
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
This owner serializes its operations with a root-owned `flock` file.
Other native administrators must not modify these identities or paths during installation.

The account and group are both `groguMemberWorker`, with fixed UID and GID `498`.
The account is hidden, disabled for authentication, and uses `/usr/bin/false` and `/var/empty`.
The fixed ID must be unused.
Changing that reservation requires a source change, not a caller override.
The installer creates no sudoers entry and reuses no protected-service grant.

The installer reserves the whole 8 GiB disk with Darwin `F_PREALLOCATE` and `F_ALLOCATEALL`.
It refuses a sparse fallback, partial allocation, or existing disk.
It streams the pinned root image directly into that disk.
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

After a future successful installation, these are the only lifecycle commands:

```sh
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control verify
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control start
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control status
sudo /Library/PrivilegedHelperTools/ai.grogu.member-worker-control stop
```

Each command still requires its native gate.
The helper is not setuid and receives no passwordless grant from this installer.
`verify` and `start` check immutable inputs, exact daemon bytes, identities, group membership, helper digests, and full disk allocation.
The worker must not acquire supplemental group permissions.
`start` loads only the fixed launchd label and does not claim guest or member readiness.
`status` reports only whether that label is loaded.
`stop` remains available if payload admission fails, but requires the exact fixed daemon definition.
It waits for unload and retains all disk custody if settlement is unknown.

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
The administrator must reconcile partial writes under a new fixed, reviewed recovery operation.

For a completed installation, rollback first uses the fixed `stop` owner.
Do not remove the disk, control directory, identities, or helper while stop is unconfirmed.
Removal and account deletion require a separate native approval and verified resource ownership.
This version deliberately provides no destructive rollback command or backup.

Run the synthetic source tests without sudo:

```sh
/usr/bin/python3 -B -I grogu/deploy/member-worker-install.test.py
```

These tests exercise refusal, descriptor custody, link rejection, digest races, native allocation, identity collisions, and fixed shutdown dispatch.
The native allocation test uses a temporary 1 MiB file, not a production VM disk.
No test creates accounts, controls a real service, starts a VM, or touches operator or member state.
