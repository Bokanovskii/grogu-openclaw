# Private guest job relay

This source owns temporary Linux files, Docker executions, and guest cleanup.
It does not own member authorization, durable files, host networking, VM provisioning, or deployment.
The [fixed installation owner](member-worker-installation.md) remains disabled.

`PRODUCTION_PINS` in [the service](../deploy/member_worker_relay.py) selects the image and ordinary seccomp profile for production composition.
The image reference uses the OCI manifest digest, not the Docker configuration ID or archive hash.
The ordinary profile remains `/var/lib/grogu-worker/seccomp.json`.
Browser profile selection stays with the trusted execution owner.
The producer refuses conflicting image or ordinary profile identities before it creates output files.

These source pins do not enable the installer or accept its six final artifacts.
The no-argument entrypoint always refuses, including with production source pins.
Production adoption must use the trusted per-boot adapter below, not a clockless entrypoint.
Source tests do not accept the image, resource accounting, or installed lifecycle.

The operator relay proof requires a separate immutable source closure with `PRODUCTION_PINS = None`.
Do not use the production closure for that proof or change retained diagnostic source, media, or receipts.
The producer must pin a complete production source closure after its matching browser source receives acceptance.

## Private control contract

The guest announces `finalAnswerOnly` in its native `ready` event when it
can return only the final model iteration. The paired release installs the
matching Swift service before the guest media. The host sends the turn flag
only after the guest announces it. Both frame validators accept only `true`
for the flag. The host records the mode per saved reply, so reopening a
chat does not reinterpret replies from an older guest.

The [Python validator](../deploy/member_worker_relay_protocol.py) owns the guest schema.
The native producer mirrors this schema and authenticates the protected host service.
The host initiates virtio connections to port `4051`. The guest accepts only `CID_HOST`.
Member code cannot create AF_VSOCK sockets or access engine sockets.

The operator harness uses `Service(relay)` with one request and one response per connection.
Production uses `Service(None, bootstrap=adapter)` and requires a boot proof before any private request.
A four-byte big-endian length precedes each frame. Most frames carry UTF-8 JSON.
Each frame is at most 96 KiB with two exceptions for host-to-worker requests.
A `native.exchange` that carries a `turn` has a 512 KiB limit. This room keeps
the automation prompt and tool catalog together after JSON escaping.
Journal restore uses the [raw restore frame](member-worker-installation.md#private-client-and-guest-contract).
It sends up to 170 read chunks (just under 8 MiB) in each request.
Swift verifies the boot generation before it forwards the original frame.
The guest checks the exact byte count and offset before it writes the data.
The host waits for an exact acknowledgment after each batch.
It checks the file hash before it sends the last frame for older journals.
For newer journals, it verifies each stored chunk before it sends those bytes.
The host and guest use the same restore size. Journal export, other operations,
and replies keep their existing limits. Each receive has a five-second deadline.
The SDK checks escaped JSON size before sending `automation_state` writes.
If a write cannot fit the reply frame, the tool asks the run to condense the
text without saving a partial value.
The service accepts at most four concurrent controls and refuses excess connections.
Unknown fields, duplicate keys, malformed bytes, and unknown operations refuse the request.

Every request contains `version: "member-worker-private-v1"`, `requestId`, and `op`.
Handles use canonical lowercase, nonzero UUID strings.
Responses echo `version`, `requestId`, `op`, and the workspace/job handles present in the request.
They do not echo `memberKey`.
Errors contain one fixed `error` code instead of success fields:
`invalid-request`, `capacity`, `not-found`, `workspace-missing`, `conflict`,
`not-ready`, `execution-failed`, `internal-error`, or `workspace-open-failed`
(`workspace.open` only).
`workspace-open-failed` also carries `workspaceOpenDiagnostic`, a fixed setup
stage and a bounded reason such as `image-open:errno-5`. Release the host, Swift
service, and guest relay together when introducing this response field.
Malformed frames without an admitted envelope close the connection.

Native Sparky replies use `sparkyResponse` frames bound to the turn and request.
The `idle` phase closes the exchange when the upstream relay stops making progress.
It carries no payload and can arrive before `status`. The host and guest must
ship together before the Gateway sends this phase.

Native Seats.aero replies use `seatsResponse` frames bound to the turn and
request. A `status` frame carries the HTTP status and allowed headers, zero or
more `data` frames carry up to 48 KiB each, and `end` completes the response.
After `status`, `error` terminates the HTTP response without a clean EOF.
The Swift host, Python guest relay, and SDK runner must all recognize these
phases before the Gateway sends them. Those readers still accept the old
single-frame reply, so update the worker substrate and SDK runner first,
including retiring older retained SDK sessions. Roll back the Gateway before
rolling back those readers. The private protocol version does not change.

| Operation             | Additional request fields                                                        | Success fields                                                                                      |
| --------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `readiness`           | None                                                                             | `ready: true`                                                                                       |
| `workspace.open`      | `workspaceId`, `memberKey`                                                       | `opened: true`, optional `scratchKeepalive: true`                                                   |
| `workspace.keepalive` | `workspaceId`                                                                    | `retained: true`                                                                                    |
| `workspace.write`     | `workspaceId`, `path`, `transferId`, `offset`, `totalBytes`, `sha256`, `data`    | `nextOffset`, `complete`                                                                            |
| `workspace.read`      | `workspaceId`, `path`, `offset`, `limit`                                         | `data`, `eof`, `totalBytes`                                                                         |
| `workspace.edit`      | `workspaceId`, `path`, `start`, `end`, `data`                                    | `writtenBytes`                                                                                      |
| `workspace.execute`   | `workspaceId`, `jobId`, `language`, `path`                                       | `accepted: true`                                                                                    |
| `workspace.status`    | `workspaceId`, `jobId`                                                           | `state`, `settled`, `executionSettled`, `workspaceClosed`, `exitCode`, `textBytes`, `textTruncated` |
| `workspace.cancel`    | `workspaceId`, `jobId`                                                           | `cancelRequested: true`, `settled`                                                                  |
| `workspace.output`    | `workspaceId`, `jobId`, `offset`, `limit`                                        | `data`, `eof`, `totalBytes`                                                                         |
| `workspace.close`     | `workspaceId`                                                                    | `closing: true`, `settled`                                                                          |
| `network.exchange`    | `workspaceId`, `jobId`, `channelId`, `networkVersion`, `messages`, `maxMessages` | `messages`, or `error: "not-ready"` without a current channel                                       |

`memberKey` is an opaque scheduling key from the host broker.
It is not a member-selected identity or an authorization token.
The broker owns member/session/run authorization and rechecks live authority before side effects.
It renews active turn scratch while the model is quiet. An absent workspace
returns `workspace-missing`; a missing file in an existing workspace remains
`not-found`. The broker does not replay a failed write or silently recreate lost
scratch. Ship the host and guest together before sending `workspace.keepalive`.
The native service uses Linux memory pressure, available memory, and cgroup
usage to decide whether to open another workspace. It leaves space for the
guest supervisor and for existing work to grow. Image memory measurements
do not affect admission. Insufficient capacity yields a refusal, not a queue.
This does not change the host's limit, per-job containment, or same-member
execution rules for ordinary scripts.

When a native chat fails to start or close, the host keeps ownership of any
possibly open workspace until the worker confirms settlement. The next
workspace admission retries that close if needed; it never replays the failed
start or model turn. The relay returns `capacity` or `workspace-open-failed`
only when no workspace was published and any partial allocation is gone.
Workspace setup and rollback have a separate, bounded exchange deadline.
After a `capacity` refusal the host waits and retries with no time limit, until
capacity frees or Stop, access loss, release or shutdown ends the turn with its
own reason. A waiting automation or Research run never holds a member Send
behind it. A `workspace-open-failed` refusal is retried for 15 seconds, then
fails the turn with that setup failure. Other refusals fail at once. The host
logs the first refusal, any change of reason or diagnostic, and one summary
line with the `workspaceOpenDiagnostic`, refusal count and total wait, not one
line per retry. An uncertain cleanup or lost reply still blocks replay. Ship
the worker and guest relay together before enabling this receipt.
An `image-open:errno-5` failure means
the guest received an I/O error while opening the scratch image, before the
SDK or model started.
At startup the relay can remove a short scratch image left by an interrupted
allocation only if the file passes the existing custody checks and has neither
a mountpoint nor a loop attachment.
The guest permits one loop selection and attach at a time. A competing open
receives `capacity` after its own partial allocation is removed.
For setup errors, the guest records the setup stage, a numeric errno if
available, and whether scratch cleanup settled. The native worker retains only
these bounded fields from the console. It does not retain names, paths, or
subprocess output.

## Trusted per-boot adapter

The same port `4051` accepts `member-worker-boot-v1` only in bootstrap mode.
The existing framing owner limits each boot frame to 1,024 bytes.
Every boot request contains exactly `version`, `op`, `bootId`, and the additional fields below.
Success echoes every request field with the same value and type, plus the named success fields.
UUIDs remain canonical lowercase and nonzero. Nanosecond times are exact integers from 1 through
9,223,372,036,854,775,807, never booleans or floats. `control` and `ready` are actual booleans.

| Operation | Additional request fields          | Additional success fields                          |
| --------- | ---------------------------------- | -------------------------------------------------- |
| `hello`   | None                               | `guestBootId`                                      |
| `clock`   | `guestBootId`, `sampledUnixTimeNs` | `readbackUnixTimeNs`                               |
| `ready`   | `guestBootId`, `control`           | `ready`, `sampledUnixTimeNs`, `readbackUnixTimeNs` |

Boot failures close the connection and record a fixed bounded refusal; there is no error frame.
A legitimate warming response is `ready: false` only after the clock acknowledgment.
The initializer owns this decision, not the relay's schema validator.
Hello, clock, and warming/control-false ready connections end after their one response.
Only `ready: true` with `control: true` permits one subsequent unchanged private request and response
on the same connection. Boot receive, owner callback, proof write, private receive, dispatch, and
private write share one absolute five-second deadline. There is no per-frame budget reset or replay.
The listener retains the host-CID check and four-control limit.
It rechecks the identical admitted Relay and live generation after reading the private frame and
immediately before dispatch and response write.

The trusted initializer supplies this synchronous adapter interface:

| Member                      | Contract                                                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reply(request)`            | Return the exact boot success object, or raise the framing owner's `Refused`, `OSError`, or `ValueError`.                                                               |
| `reply_sent(request)`       | Observe a completely written, unexpired success response. Start asynchronous initialization only after the clock acknowledgment.                                        |
| `relay`                     | Publish the admitted `Relay`, or `None` while warming or invalidated.                                                                                                   |
| `live(bootId, guestBootId)` | Return exact `True` only for the current, ready host/guest generation.                                                                                                  |
| `shutdown()`                | Invalidate the scope and settle initializer plus admitted Relay/Engine custody. Return exact `True` only after settlement; otherwise retain custody and return `False`. |

The initializer alone owns the fresh root generation, host binding, one-time clock consumption,
`clock_settime_ns`, actual clock readback, asynchronous canonical bootstrap, Engine admission, and
cleanup. It consumes the clock before setting it and never resets a live generation in place.
The native owner alone verifies clock proof against measured round-trip bounds and its 120-second
startup budget. Positive nanoseconds and matching IDs are not live clock or authorization proof.
The Service runs normal idle expiration only once the initializer publishes a Relay and delegates
bootstrap shutdown solely to that initializer, including listener failures.
The operator harness remains compatible without an adapter; it is not a production fallback.

## Exact bytes and relative paths

Paths contain at most 1,024 ASCII characters and 16 components.
Each component matches `[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}`.
Absolute paths, dot components, empty components, links, hardlinks, and special files are excluded.
The file owner opens directory descriptors with `O_NOFOLLOW` and checks the scratch device.
No request selects a guest root path, engine argument, mount, privilege, or resource setting.

`data` contains canonical base64 with at most 48 KiB of decoded bytes.
`totalBytes`, file offsets, and edit positions are integers, not booleans.
Each file is at most 256 MiB, subject to available scratch capacity.
Writes accept one sequential transfer per workspace.
`offset` must match the previous `nextOffset`.
The complete bytes must match the lowercase SHA-256 digest before atomic promotion.
The old destination remains until promotion. A digest failure removes the partial transfer.
An empty chunk is valid only for a complete zero-byte file.

Reads return at most `limit` bytes, with `1 <= limit <= 49152`.
An offset after the current file size is invalid.
Edits replace the byte range `[start, end)` without decoding file contents.
Atomic edits accept source files up to 2 MiB.
Use sequential `workspace.write` to replace larger files.
The edit result is at most `2 MiB + 48 KiB`.
Staging and replacement copies consume the same scratch filesystem budget.

File operations require a settled execution.
Execution reads a previously staged, nonempty script of at most 64 KiB.
`language` is `bash`, `python`, `node`, or `browser`.
The relay chooses fixed interpreter paths. It does not execute code on the host.

`browser` is the existing broker's explicit private execution kind, not a
profile option inferred from Node code, paths, or network grants. The native
parser forwards it unchanged. Old producers and unknown kinds refuse; there
is no retry as Node and no public schema or capability change.

The broker stages the maintained module, job-specific UTF-8 code, and exact
launcher as its last three acknowledged writes. The file worker consumes those
current inode/generation/hash facts once. It verifies the 32,910-byte module
SHA-256 `5e9499b4c5b29ee7dcec82d433d060ef81c3abe6582919475b36df800c3da048`,
the canonical Job/code/launcher relationship, and nonempty code at most 48 KiB.
The 49,152-byte decoded limit applies separately to each staged file.
It is not a combined module, code, and launcher limit.
Each JSON request must still fit the unchanged 98,304-byte frame.
Edits, replacements, incomplete transfers, stale acknowledgments, and
cross-workspace or reused Jobs cannot supply browser admission.

The same file worker creates one root-private, bounded temporary input snapshot
inside the existing charged staging filesystem. Three read-only file mounts
overlay the canonical container input paths; mutable `work` cannot replace the
executed bytes. No stage directory enters the container. The actual Job binds
the fixed `browser-seccomp.json` policy before its first network exchange and
rechecks held input metadata/hashes and live workspace/Job authority at container
creation. Only then does browser dispatch use the fixed Node interpreter.
The inputs are removed after container/network settlement, before the Job is
reported settled. Cleanup failures retain custody; these inputs are neither
backups nor durable outputs.

Boot materializes or verifies only the existing generated browser policy,
SHA-256 `aad7d66c4d3bf181f4d659943e052a60cc3f103b2c9d211335bc1b8439ceb364`,
under root-owned `0700`/regular `0600` custody. Ordinary Bash, Python, and Node
retain policy `3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406`
and all existing resource, UID, namespace, capability, and network limits.

## Execution and temporary custody

The [resource module](../deploy/member_worker_resources.py) owns the fixed guest policy.
The trusted bootstrap and synthetic executor consume this same owner.
Only the fixed operator capacity diagnostic selects its 128-task, 32 MiB shared-memory profile.
Private member requests cannot select that profile. Member executions retain 64 tasks and 64 MiB shared memory.
The guest bootstrap owns engine package pins, private engine sockets, and aggregate admission.
The relay consumes admitted facts. It does not launch another engine or import member-selected images.
The production pin must name the exact image digest and reviewed seccomp bytes.

Each workspace has an allocated ext4 filesystem inside one shared 64 GiB guest disk.
If the Mac has less than 10 GiB free, the guest reclaims idle workspaces before it refuses a new Send with a retryable result.
Above that floor, admission uses guest free space only. The guest keeps the last known value if a Mac sample is missing.
Non-journal workspaces keep a fixed 256 MiB image.
For a native journal, the host sends the size of the admitted saved generation.
The guest reserves at least 256 MiB, or more if the journal needs it.
A side-chat fork reserves space for both the source and the new journal.

The guest allows 96 MiB for this turn's journal growth and 32 MiB for other temporary files.
A 24 MiB photo batch takes up to 32 MiB before journal metadata.
The image estimate adds one byte in 16 for filesystem metadata and rounds up to a whole MiB.
Journal images use 4 KiB blocks and one 256-byte inode per 16 KiB. No blocks are reserved for root.
The formatter keeps the space that the guest allocated to the image.
The guest checks the actual free space after it mounts the image.
Restore and seal use the same limit, with the work allowance and any source copy deducted.
The guest refuses a saved journal above 450 MiB before inference. This limit applies at Send.
An admitted reply can grow past the limit and still save. Readers can still open the saved history.
At 450 MiB, a normal Send needs 615 MiB of scratch. A fork needs 1,093 MiB for both copies.
The guest ran out of memory when the SDK opened a 768 MiB test journal. That can also stop another member's worker.
The signed guest saved concurrent replies for 1, 300, and 450 MiB journals.
That test did not establish that two 450 MiB journals can run at once.
The guest applies one free-space floor and one workspace count across all members.
If other workspaces hold the space, the host can wait and the guest can retire idle workspaces.
If the request cannot fit after those workspaces release space, the guest reports `storage_full`.
The space check still uses actual free blocks. The owner alert can also count allocated blocks in idle warm workspaces that the guest can retire.
The owner gets at most one alert until space recovers. A stretch of low free space or a foreground Send blocked by space can start an alert.
The guest keeps the previous runtime image through admission. After readiness, it removes obsolete image references without waiting for warm workspaces to close.
It protects the active image and images that existing containers still use.
If restore or seal runs out of space, the host reports `storage_full`.
A native SDK close that reports disk exhaustion exits with status 74.
The relay records that status as a failed journal write, not a sealed reply.
The last committed journal stays available.
Deploy the host, signed Swift worker, guest relay, and member runtime together.
Older workers do not accept the journal size fields.
The guest mounts it with `nosuid,nodev,noexec`. Only its derived `work` directory enters the container.
After mounting, the producer sets the actual filesystem root to mode `0700`.
The new ext4 root inode replaces the underlying mountpoint inode, so pre-mount permissions do not protect recovery custody.
Recovery still refuses a mounted root that is not root-owned mode `0700`.
The root-private staging directory does not enter the container.
This is guest scratch, not a macOS share, backup, snapshot, cache, or durable store.

Each workspace has a 1 CPU, zero-swap, 64-task cgroup.
A trusted staging subprocess runs in a `staging` child and owns file first-touch.
The resource-limited parent contains no processes, as cgroup v2 requires.
The guest counts its memory use and tasks in the workspace.
Resident leaves remain under the aggregate 1 CPU, zero-swap cgroup.
The aggregate backing device has 10 MiB/s read and write limits.
Admission checks the kernel's named I/O fields, not their display order.
Default `riops=max` and `wiops=max` are valid readback. Missing bandwidth caps, changed limits, duplicate fields, or extra device records refuse admission.
Loop writeback and idle page-cache charging require direct proof, not inference from these settings.

Executions use non-root, read-only containers with dropped capabilities and no new privileges.
PID, network, IPC, and mount namespaces remain private.
Private 64 MiB shared memory counts toward the memory limit.
The ordinary reviewed seccomp profile denies AF_VSOCK and privileged operations.
There is no disabled Chromium sandbox, larger task limit, host execution fallback, or direct network.

Each execution has a 60-second deadline independent of workspace lifetime.
An accepted execution waits for its first authenticated host channel before creating IPC or a container.
This wait consumes the existing 60-second deadline. Expired admission cannot start code.
The native reply can take 15 seconds, so execution does not race reply delivery or the helper's three-second barrier.
Cancellation wakes an unbound execution without launching member code.
At launch, `GROGU_JOB_DEADLINE_UNIX_MS` carries this Job's deadline as decimal UTC Unix epoch milliseconds.
The relay derives it from the remaining monotonic execution budget and the guest's trusted bootstrap clock.
The helper uses `min(Date.now() + 58000, deadline - 2000)` and refuses missing, invalid, or expired facts.
This environment fact reserves helper cleanup time. It is not authority and cannot change the supervisor's monotonic deadline.

A bound `not-ready` network reply can precede whole-Job cleanup. The broker
requires that exact Job/workspace response and a current, validated native
status before retiring its peer. It stops network writes and revokes host
grants immediately, then lets its existing bounded status watcher obtain
actual execution settlement. Peer closure alone never releases the execution
reservation or reports success. Missing transport/status, stale bindings,
observation timeout, and real host-network settlement failures remain errors.
Combined stdout/stderr retain at most 64 KiB. Excess output ends the execution with `textTruncated: true`.
`state` is `running`, `exited`, `cancelled`, or `failed`.
`exitCode` is an integer or null. `settled` stays false until container descendants are gone.
`executionSettled` records process-tree settlement.
`workspaceClosed` records scratch removal.
If execution stops but scratch removal fails, `workspace.close` returns
`workspace-scratch-retained`. The guest keeps the workspace reserved.
A failed job cleanup (container, channel, process, job cgroup, browser,
task budget, or SDK cache stage) is retained the same way. It does not stop the
guest from admitting other workspaces.
For cancellation or close, `settled` also waits for scratch removal.
Cancellation and close return promptly with pending settlement when necessary.
Cancellation also removes the cancelled workspace scratch and closes its network hook.
Its bounded tombstone retains status, not output bytes or files.
The broker polls status or repeats close. It never treats an acknowledgment as cleanup proof.

Only the latest execution result remains in each workspace.
Retrieve its text and selected files before the next execution.
Job IDs are single-use within the workspace lifetime, with at most 256 executions per turn.
The broker supplies turn-close and revocation cleanup.
The 600-second idle timeout is a disconnected-host backstop, not a replacement for turn cleanup.
A settled close frees the resident slot and keeps only a bounded acknowledgment tombstone.

Startup removes only validated relay containers, cgroups, fixed scratch files, and matching loop mounts.
Unknown ownership or unconfirmed settlement refuses readiness and retains custody.
The relay never deletes a native VM disk, changes a host service, or resets installer state.

## Job-local network transport

Only `network.exchange` exists. There are no competing poll/reply/revoke operations.
It uses `networkVersion: "member-network-private-v1"` and an opaque `channelId`.
The request carries zero through eight host packets and `maxMessages` from one through eight.
Network responses echo channel and network version, including error responses.

The [network hook](../deploy/member_worker_relay_network.py) validates host packet directions and shapes.
Host types are `opened`, `credit`, `data`, `outcome`, and `revoked`.
Network base64 chunks are at most 32 KiB. A batch contains at most 64 KiB of decoded data.
Each direction has a separate 64 KiB budget for outstanding credit plus queued data.
The two directions therefore reserve at most 128 KiB combined.
Control metadata is bounded by frame size and 128 queued packets per direction.
The guest admits at most 52 unique stream IDs per Job and 34 active streams.
These bounds match 32 lifetime browser attempts and 20 lifetime fetch attempts, with two fetches active.
The host policy owns the individual kind budgets and destination admission.
Terminal stream IDs remain used until Job settlement. They cannot reopen.
Validated late credit, end, and cancel packets for a terminal ID are intentional no-ops.
They do not create credit or routes.
Retirement drops queued uploads and retains only unused, previously issued upload credit as a discard allowance.
In-flight upload bytes consume that allowance without forwarding or a new grant.
The allowance still counts toward the aggregate 64 KiB upload budget until consumed or Job settlement.
Excess upload bytes, late host data, and unknown IDs refuse.
Credits are integers from one through 65,536.
The source defines the exact outcome and revocation enums.
Hostnames and content types use bounded, NUL-free UTF-8 text.
Packets cannot carry member identities, credentials, or grants.

The hook belongs to an actual admitted `Job`.
The broker uses `createMemberNetworkChannel` to admit policy metadata against current owner-held authority before execution.
That owner opens each Job once. Ordinary scripts receive no browser or destination grant.
Every host exchange must recheck that authority after awaited work and immediately before private writes.
IDs, tokens, expiry values, and packet fields do not replace that host authorization.
The first authenticated exchange binds one immutable channel to the owned guest Job.
This exchange returns immediately with its acknowledgment, without the active-channel longpoll.
An empty bind admits transport only. It does not grant egress.
A missing channel or expired ten-second transport lease returns explicit `not-ready`.
An empty active exchange waits at most one second for packets, below the five-second transport phase.
The helper first sends one empty local exchange as a readiness barrier.
It waits at most three seconds for the first authenticated host bind.
An admitted channel returns an empty success. A bind still pending returns `pending`.
The helper does not retry this failure. Revoked or expired channels do not wait for another bind.
Cancellation, execution settlement, and host revocation close the channel and its local endpoint.
Transport expiry and protocol revocation also cancel the execution and close its workspace.
Grant/transport integration and real adapter proof remain required before production adoption.

The relay mounts one guest-owned Unix socket read-only at `/run/member-network.sock`.
The root-private backing path derives only from the owned Job.
The socket accepts UID 10001 and at most two connections.
Its handler captures that Job. Member requests cannot select another identity, channel, or host endpoint.
The maintained helper owns HTTP/CONNECT adaptation inside the job, not another guest or host proxy.

Local requests use four-byte big-endian framing and the same 96 KiB/five-second bounds.
They contain exactly `version: "member-network-job-v1"`, `requestId`, `messages`, and `maxMessages`.
Messages contain zero through eight canonical guest packets. `maxMessages` is one through eight.
Success returns exactly `version`, `requestId`, and host `messages`.
Failure returns exactly `version`, `requestId`, and `error: {code}`.
Local codes are `pending`, `not-ready`, `invalid-request`, and `revoked`, without arbitrary text.
Receive, readiness wait, and response share one five-second absolute local deadline.
Malformed unbound frames close the connection.
Guest types are `open.fetch`, `open.browser`, `credit`, `data`, `end`, and `cancel`.
No local packet grants browser authority or bypasses host destination policy.

## Source and real-boundary proof

Run the focused source tests without an engine, VM, service, or native grant:

```sh
/usr/bin/python3 -B -I grogu/deploy/tests/member_worker_relay.test.py
/usr/bin/python3 -B -I grogu/deploy/tests/member_worker_bootstrap.test.py
/usr/bin/python3 -B -I grogu/deploy/tests/member_worker_relay_proof.test.py
/usr/bin/python3 -B -I grogu/deploy/tests/member-worker-test.py
git diff --check
```

These tests exercise real socket frames and descriptor-backed temporary files.
The delayed-reply regression exercises the service and execution owner with a controlled clock and unavailable Docker boundary.
It covers a 15-second reply delay, expired admission, and cancellation before binding.
They do not prove Docker execution, loop throttling, page-cache charging, or installed readiness.
The bootstrap transport suite uses the actual Service and framed socketpairs with a synthetic
initializer boundary. It covers ACK-before-initialization, expired phases, strict boot fields,
one private exchange, warming, peer refusal, stale scope/Relay refusal, and delegated shutdown.
It does not prove actual clock setting, native clock bounds, canonical initializer admission, or
elapsed production startup. Existing frozen operator proof compositions remain separate.
The [release-only proof](../deploy/member_worker_relay_proof.py) uses real containers and the same admitted image.
Its transport fixture uses framed socketpairs with synthetic host CID.
It maintains empty authenticated exchanges for each Job without granting routes.
The proof checks delayed launch, staging PID membership, two resident memory budgets, loop I/O, cancellation, and orphan cleanup.
These physical checks remain unrun until the candidate owner executes the pinned proof.
Actual virtio authentication and native producer integration remain separate proof.
Only the trusted bootstrap invokes this proof after an explicit candidate custody handoff.
Do not copy, rebuild, or reuse another operation's active inputs.

The trusted operator bootstrap must retain a fresh evidence object before calling the proof:

```python
EVIDENCE["relay"] = {}
run(engine, EVIDENCE["relay"])
```

`run(engine)` remains compatible but cannot preserve its local evidence when it raises.
The shared target retains the current fixed stage, the latest control operation/error,
the first campaign refusal, and any separate control or cleanup refusal.
Refusals retain their type, fixed code when present, stage, and elapsed monotonic seconds.
Command deadline refusals also retain only the executable basename, deadline reason,
effective budget, and elapsed seconds. They do not retain arguments, paths, stdout, or scripts.
The private error code remains `not-ready`; these diagnostics are not normal RPC response fields.
Records replace bounded slots rather than append a log.
`completed` stays false unless both the campaign and shutdown complete.
Known exceptions still propagate. Partial diagnostics are not execution, resource, or readiness acceptance.

## Finite maintained browser proof

The optional `run_mcp(engine, wrapper, evidence=None)` campaign uses the same actual relay and Job.
The default `run` campaign remains unchanged.
Only the [operator media owner](member-script-foundation.md) delivers the separately admitted fifth payload.
The wrapper must match its fixed 29905-byte SHA-256 contract before any workspace opens.
The proof stages `member-tools/browser.mjs` and the fixed `browser-code.txt` through `Client.write`.
It then runs the fixed Node launcher through `Client.execute`.
There is no wrapper rebuild, host execution, image change, new seed module, or resource override.

The optional fixture serves only `http://member-network-fixture.test/finite` from an owned guest loopback listener.
Its route scope captures the actual accepted Job and its existing monotonic deadline.
The proof grants this synthetic browser route after execution admission, before the first empty transport bind.
Later exchanges use the existing bounded packets, credits, and stream retirement.
The fixture refuses other destinations and fetch recipes.
It does not resolve member-selected names or supply production host authority.

The fixture records at most 32 terminal outcomes with stream identities, fixed-route classification, and actual transfer bytes.
It does not retain denied hostnames.
The proof matches every returned network outcome against these fixture-owned records, including repeated outcomes.
Only off-fixture `policy_denied/destination_blocked` outcomes with no transfer bytes can accompany successful fixture transfers.
Every admitted fixture route must complete with positive upload and download bytes.
Missing required transfers, mismatched outcomes, unsupported recipes, truncation, limits, errors, and unfinished routes refuse.
Normal Job completion and fixture shutdown retire authority.
Other revocation reasons refuse.

The proof requires successful structured wrapper output, an actual HTTP 200 document, its fixed title and text, and sandbox evidence.
The independently observed origin User-Agent must match the browser result and maintained identity evidence.
The fixed in-Job launcher also records its UID, private cgroup view, shared-memory size, and supervisor deadline.
These receipts are observed guest data, not authority.
The supervisor reads actual cgroup limits, task and memory peaks, memory events, and aggregate I/O limits before scratch removal.
It retrieves all returned text through offsets within the existing 64 KiB limit.
A zero exit with a wrapper failure, missing evidence, truncated text, or failed cleanup does not pass.

Before completion, the proof settles its packet pump, fixture sockets, container descendants, IPC, staging helper, and scratch.
The captured Job's closed network retires fixture authority before its process cleanup settles.
The proof still waits for actual execution settlement and rejects a failed or cancelled Job;
network retirement alone is not successful execution.
Unexpected refusals while the captured network remains live still fail the proof.

On failure, this fixed synthetic campaign retains the primary message and its control observation
before shutdown, separately from any cleanup refusal.
Cleanup is attempted for every owner and cannot replace an already-propagating primary exception.
Before workspace removal it also reads the actual Job status and at most an 8 KiB base64 output prefix
through the framed relay, including total bytes, prefix truncation, and the observed EOF.
Messages are capped at 1024 characters.
These private operator-only slots are not member diagnostics, a new log, or runtime authority.
If those diagnostic reads fail, `diagnosticRefusal` records that failure without hiding the primary one.
Missing output or a partial prefix does not establish the browser's failure cause.

Its retained evidence sets `fixtureBrowserAccepted: true` only after campaign and shutdown success.
`browserAccepted` and `networkAvailable` remain false because this is synthetic guest-contained evidence.
It does not prove production port 4051, native private routing, installed grants, host policy, or public egress.
Source tests do not execute Chromium or establish this physical acceptance.
Preparation and execution still require separate admission of the exact complete published source closure.
