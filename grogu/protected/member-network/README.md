# Private member network boundary

This module supplies host network policy for the protected script-job owner.
It does not enable member scripts, start a listener, or provision a worker.
The default endpoint recipe registry is empty.
There are no public model tools or HTTP routes in this slice.

## Internal API

Import `createMemberNetworkPolicy` from `policy.ts`.
The protected server constructs one policy per process.
Only reviewed source can supply the optional immutable endpoint recipe list.
Each recipe contains an exact `id` and absolute HTTP or HTTPS `url`.
Recipes accept no member-selected parameters, credentials, fragments, or headers.

`policy.openJob(authority, transport)` admits one owned Job.
With the native adapter, the broker calls `createMemberNetworkChannel` once;
that adapter owns the single `openJob` call. Do not admit the same Job twice.
The authority captures the current protected invocation and actual owned Job.
Its `isCurrent()` synchronously checks member admission, run, turn, and Job ownership.
Its `signal` aborts on removal, stop, completion, or turn close.
Its `expiresAt` is an absolute Unix time in milliseconds.
Wire IDs, arbitrary tokens, and model identities never establish this authority.

The transport carries only that Job's packets.
Its `signal` aborts on disconnect.
Its `pendingDataBytes()` reports the owned outbound queue's decoded data.
Its `send(event, signal, admitted)` calls `admitted()` once, synchronously with queue admission.
The promise resolves after bounded admission to the private transport.
The policy reserves data before admission and transfers that reservation to the queue in this callback.
It must reject on failed admission or cancellation.
It must not queue unbounded traffic or ignore cancellation.
Missing authority or transport refuses job admission.

Call `job.receive(packet)` for guest events and await its admission result.
Malformed traffic returns an explicit refusal and revokes the whole channel.
Call `job.grantBrowser()` only for the separate approved active-job browser grant.
Call and await `job.revoke(reason)` before the job owner settles resources.
Call `job.settled()` to observe outstanding operations and transport failures.
`job.signal` also cancels native exchanges that carry ordinary traffic.
Only the final revocation exchange uses the still-owned transport cancellation authority.
`policy.restart()` revokes every job and permanently closes that policy instance.
Construct a new empty instance after a broker restart.
No grants survive a restart.

## Host-initiated transport

`contract.ts` owns dependency-free TypeScript packet parsers and types.
The guest helper bundles these parsers without adding an image dependency.
The native and guest owners implement matching strict private JSON validation.
Their `network.exchange` operation extends `member-worker-private-v1`.
It uses the existing authenticated launchd AF_UNIX control and host-initiated
virtio port 4051, not another listener or guest-initiated connection.

The request has exactly these fields:

```ts
{
  version: "member-worker-private-v1",
  requestId: string, // UUID
  op: "network.exchange",
  workspaceId: string, // UUID
  jobId: string, // UUID
  channelId: string, // UUID
  networkVersion: "member-network-private-v1",
  messages: HostNetworkEvent[], // 0 through 8
  maxMessages: number // integer 1 through 8
}
```

The response echoes the binding fields and contains `messages: GuestNetworkEvent[]`.
It contains no `maxMessages`.
The native caller checks all echoed bindings and the requested message count.
These identifiers route traffic to an already-owned Job.
They are not authentication.
The guest refuses missing Jobs, channels, or network hooks with `not-ready`.
The protected caller revokes on transport or binding failure.

Frames use a four-byte big-endian length and at most 96 KiB of JSON.
Both peers reject the length before allocation.
Each exchange uses the existing five-second transport phases and four-control cap.
Packet queues contain at most 64 KiB of decoded data per direction and channel.
The two independent directions permit at most 128 KiB combined data reservation.
Full queues pause producers until acknowledged packets release capacity.
Active empty exchanges wait at most one second for guest events instead of spinning.
The guest's ten-second transport lease expires without authenticated exchanges.
Only the native owner carries packets.
It never resolves destinations, opens TCP connections, or interprets bytes as commands.

Guest events are `open.fetch`, `open.browser`, `credit`, `data`, `end`, and `cancel`.
Host events are `opened`, `credit`, `data`, `outcome`, and `revoked`.
Every stream event carries an opaque UUID `streamId`.
UUIDs are canonical lowercase and nonzero, matching the native and guest owners.
Strings use UTF-8 byte limits and reject NUL and unpaired Unicode surrogates.
Strict schemas reject unknown fields.
Fetch opens contain only `recipeId` and `method: "GET" | "HEAD"`.
Browser opens contain only `hostname` and `port: 80 | 443`.
The host returns only an optional bounded content type with fetch HTTP status.
It never forwards response cookies, credentials, redirects, or arbitrary headers.

Data uses nonempty canonical base64 with at most 32 KiB decoded per packet.
Each direction starts with zero credit.
Credit packets grant 1 through 65,536 bytes, with at most 64 KiB outstanding.
This is an aggregate per direction across all streams, including queued and admission-reserved data.
Senders deduct decoded bytes before sending.
Receivers replenish credit only after consuming those bytes.
The host grants 2 KiB of browser upload credit per stream after socket readiness.
All 32 connections fit within the same 64 KiB aggregate window.
Browser limits are 32 lifetime connection attempts, not a reusable active-stream pool.
Together with 20 fetch attempts, the channel retains at most 52 single-use stream IDs.
There may be at most 34 active streams (32 browser and two fetch).
Terminal IDs remain until Job settlement; no FIFO eviction or reopening.
Validated late credit/end/cancel packets are intentional no-ops.
A terminal browser ID retains only unused, actually issued upload credit.
Late in-flight data within that allowance decrements it and is discarded, never forwarded.
The allowance remains within the aggregate upload window; unknown or uncredited late data refuses.
No terminal packet creates credits or routes.
Exhausting the browser transfer budget cancels its grant and streams with explicit limit outcomes;
it does not turn valid, already credited traffic into a transport-protocol failure.
Fetch streams accept no guest data or `end`.
Guest `end` half-closes browser writes.
Host `outcome` ends a stream.
Duplicate IDs, unknown streams, excess credits, and data outside credit revoke the channel.
The guest must clear queues and cancel local adapters on `revoked`.
It must settle that cancellation before Job cleanup.

## Guest Job IPC

The guest relay owns `/run/member-network.sock` inside the Job.
It is a read-only mount of a guest-owned Unix socket, not a host share.
Its handler captures the actual Job and accepts no supplied identity or host selector.
The MCP owner uses this endpoint for its Job-local HTTP/CONNECT adapter.
No model-selected endpoint or engine socket is accepted.

The request is `{version: "member-network-job-v1", requestId, messages, maxMessages}`.
`requestId` is a UUID, `messages` contains zero through eight guest events,
and `maxMessages` is an integer from one through eight.
Success returns `{version, requestId, messages}` with at most the requested host events.
Failure returns `{version, requestId, error: {code}}`.
The only error codes are `not-ready`, `invalid-request`, `revoked`, and `pending`.
`contract.ts` exports `parseJobNetworkRequest` and `parseJobNetworkResponse`.

The same four-byte framing, 96 KiB frame, 32 KiB chunk, and 64 KiB decoded batch limits apply.
The guest permits two local IPC connections per Job and five-second transport phases.
An active empty local exchange waits at most one second.
Its disabled initial hook returns `not-ready`, without credits or streams.
An enabled initial empty exchange waits at most three seconds for authenticated host binding.
It returns empty messages only after binding, not as proof of a browser grant.
Unsettled admission returns terminal `pending` without a generic retry.
Job cancellation closes and settles the endpoint before cleanup.
This host module defines the shared contract but does not implement guest IPC.

## Network enforcement

Fetch allows 20 attempts, two active requests per job, and four across the policy.
The ten-second whole-request deadline includes DNS, connection, decoding, and backpressure.
Each response permits 2 MiB decoded and at most 2 MiB encoded input.
Decoded bytes across fetches cannot exceed 10 MiB per job.
Raw and serialized recipe URLs cannot exceed 2 KiB.
Every final or informational response has an 8 KiB header limit and 64 header fields.
At most four informational responses precede a final status from 200 through 599.
Only one supported content encoding is decoded.
Bounded streaming transforms apply limits before forwarding data.
No unbounded response collection occurs.

Browser grants allow 32 connection attempts and 32 MiB across both directions per job.
Every new connection resolves and checks all addresses through the existing core SSRF policy.
The operation-owned DNS resolver cancels both address-family queries on revocation or deadline.
Mixed public/private answers fail.
Sockets connect directly to one admitted pinned IP, without another DNS lookup.
The next redirect or subresource connection requires a new target check.
Only ports 80 and 443 are accepted.
The browser adapter in the guest translates HTTP proxy and CONNECT traffic into these streams.
It must use a fresh unsigned-in profile and route all egress through this Job channel.
No credentials, shared profiles, host loopback endpoints, or arbitrary native tunnels exist here.

Browser TCP payloads, including encrypted CONNECT methods and bodies, are opaque.
This grant cannot enforce read-only actions or browser-only use.
Generic MCP Node code inside the Job can also use its proxy.
The counter bounds bytes crossing the host policy in both directions.
Operating-system receive buffers can contain bytes before application admission.
Revocation destroys sockets and pending decoded streams instead of forwarding those bytes.

The host rechecks current authority after awaited work, before I/O, and before result delivery.
Policy refusals, limits, cancellation, network failure, and HTTP failure remain distinct outcomes.
No error path falls back to direct networking.

## Integration status

`createMemberNetworkChannel` in `channel.ts` supplies the bounded transport adapter.
Its inputs are the policy, authority, owned workspace/Job/channel UUIDs, and authenticated native control.
Only the protected owner supplies these inputs.
`channel.exchange()` performs one serialized bounded poll/reply exchange.
`channel.waitForOutgoing(signal)` supplies a cancellable queue wake for that scheduler.
The broker can open the channel before execute without I/O, then perform its first empty exchange
after execute acceptance for every script Job. The relay owns the prelaunch binding barrier.
For an explicitly authorized browser Job, call `channel.job.grantBrowser()` after execute
acceptance but before that first exchange. The relay can release the guest before its reply arrives.
The grant records host-local permission without I/O; ordinary Jobs skip it.
An empty admitted channel does not grant browser access or approved endpoints.
The eventual script broker schedules exchanges while the Job remains active.
`channel.close(reason)` revokes resources and exchanges the final revocation before transport shutdown.
Failed, mismatched, or uncertain exchanges abort the channel without replay.
Cancelled or failed streams discard queued data before their terminal outcome.
Cancellation during a native data phase closes the uncertain channel without replay.
Responses cannot change the admitted Job, channel, member, or run.
The adapter opens no listener and adds no scheduler.

The protected script broker must bind the authority and transport to its owned invocation and Job.
The native producer and guest relay must implement the agreed `network.exchange` carriage.
The guest must add the Job-local HTTP/CONNECT adapter and controlled fetch client.
This PR does not enable those callers, browser orchestration, Docker jobs, or production pins.
Native installation, same-image proof, and deployment remain with their existing owners.
