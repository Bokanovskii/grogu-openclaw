---
summary: "Find the native readiness contract and the Personal Connections host preflight."
doc-schema-version: 1
read_when:
  - "Find the native readiness contract and the Personal Connections host preflight."
title: "Connection RPC and worker readiness"
---

# Connection RPC and worker readiness

[Protected runtime index](README.md)

## Local connection RPC (source only)

`local-connection-rpc.ts` supplies a client and a listener for a future local
connection service. Nothing in the protected runtime starts or calls either
one. This transport does not authorize members, connections, or operations;
the private broker must validate the payload and own those decisions.

Both entry points take operator-provided `{ port, ca, cert, key }` with a fixed
nonzero port and explicit PEM credentials. They dial and bind only
`127.0.0.1`. TLS 1.3 validates the configured trust root and requires a single,
exact DNS SAN: `protected-runtime.localhost` for the client and
`connection-service.localhost` for the service. Neither hostname is resolved.
The client uses a new direct connection per call; it does not follow redirects
or use the system proxy.

The only request is HTTP/1.1 `POST /rpc/v1` with
`{ requestId, deadlineMs, payload }`.
`deadlineMs` is absolute Unix time in milliseconds, at most 30 seconds ahead.
The client generates a fresh UUIDv4 per call. HTTP 200 contains
`{ requestId, result }` with the matching ID. Header and body limits are 8 KiB
and 64 KiB in each direction. The listener accepts at most 32 concurrent
connections and one request per connection. Bodies are length-delimited UTF-8
JSON with `Content-Type: application/json`; compressed and chunked bodies
are rejected.
Invalid peers or envelopes are not dispatched or returned as success. The
client aborts on timeout or caller cancellation. The handler receives an abort
signal on deadline or disconnect and must cooperate; neither event proves an
operation was rolled back or makes a retry safe.

Before any activation, deployment must review port ownership and provision a
dedicated trust root and role-separated credentials, with private keys readable
only by their respective runtime accounts. Separate acceptance must prove
credential custody and rotation, correct listener ownership, and broker
authorization. This slice adds no bootstrap, configuration loader, listener
installation, or privilege changes.

### Personal Connections pilot host preflight

The pilot proposes a LaunchAgent under `charlieward`, separate from
`groguProtected`. The preflight does not select a launch label, domain, or port.
Record the reviewed label, domain, account-to-UID mappings, and artifact paths
in the deployment owner's handoff. Supply values from that handoff, not from
member requests. The command-line flags are for inspection, not a service
configuration format.

Run this command from the reviewed checkout. Use an approved observer
that can already inspect both sets of paths. Do not loosen permissions to run it.

```sh
python3 -B -I -S grogu/deploy/integrations/personal-mcp-host-preflight.py \
  --host 127.0.0.1 --port "$REVIEWED_PORT" \
  --service-uid "$SERVICE_UID" --runtime-uid "$RUNTIME_UID" \
  --launch-agent "$LAUNCH_AGENT" --service-executable "$SERVICE_EXECUTABLE" \
  --provider-executable "$PROVIDER_EXECUTABLE" --provider-state "$PROVIDER_STATE" \
  --service-ca "$SERVICE_CA" --service-cert "$SERVICE_CERT" --service-key "$SERVICE_KEY" \
  --runtime-ca "$RUNTIME_CA" --runtime-cert "$RUNTIME_CERT" --runtime-key "$RUNTIME_KEY"
```

Use absolute paths with no symbolic links. Each ancestor must belong to root
or the artifact's account. Groups and other users cannot have write access
under the mode bits. The service account must own the LaunchAgent file
and the provider state directory. The state directory must use mode `0700`.
Executables and public trust files can belong to root or their runtime account.
Mode bits must permit traversal, reads, and execution where required.
For root-owned paths, the observer must still confirm group access under the role.
Each key must be a separate file with mode `0600` in a `0700` directory.
The same role account must own the key and its directory.

Exit `0` reports `stage: "host-metadata-only"` and `featureReady: false`.
Exit `64` means the arguments are invalid. Exit `69` names the first failed
check without printing the path or file contents. The command reads file
metadata only. It does not open a network connection or reserve a port.
It does not inspect the [standalone helper admission directory](personal-mcp-service.md#source-only-personal-mcp-service).
The deployment owner must make sure that the native launcher uses the reviewed directory.

Before activation, the deployment owner must complete these checks:

1. Match the launch definition to the reviewed label, domain, account, and service artifact.
2. Match the provider executable, arguments, environment, state, and tool names to the reviewed process manifest.
3. Make sure that macOS access control lists do not grant extra access, and each role can read only its own key.
4. Prove that the two keys differ and that each matches its certificate and the exact role DNS name above.
5. Prove trust, credential rotation, native permissions, and ownership of the chosen listener under the actual accounts.
6. Prove that only the admitted broker can use the listener for an authorized member operation.

If any check fails, keep the pilot unavailable. Do not start a fallback listener
or reuse the other role's key. Correct the reviewed inputs and run the preflight
again. If a provider generation already exists, confirm that it stopped before
admitting a replacement.

## Native worker readiness

The native member worker is enabled by `"memberScripts": true` in
`protected.json`. Omission and `false` keep member worker mode disabled.
Other values reject runtime startup. Environment variables and member requests
cannot enable it. The runtime reads this setting once at startup.
There is no host execution fallback or public switch that enables the worker.
The deployment owner must accept the native worker and its isolation evidence before activation.

For an explicitly approved instance test, the existing deployment owner controls
the configuration change. This procedure does not grant live maintenance authority:

The owner runs a separate configuration window after the reviewed backend release
finishes its restart. Do not interleave these steps with an active release.
The owner must hold exclusive deployment custody for the complete window.
The command for step 1 uses the same service-account launcher as the release helper:

```sh
sudo -n -u groguProtected /usr/bin/env -i \
  HOME=/Users/groguProtected PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  /Users/groguProtected/runtime/node/bin/node \
  /Users/groguProtected/entry/release.mjs begin
```

1. Run the command above. It closes entry admission and drains accepted runtime requests.
2. Stop the runtime with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control stop runtime`.
3. Run `sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run member-scripts status`. Record its single value: `none`, `false`, or `true`.
4. Run `sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run member-scripts true`.
5. Start the runtime with `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-control start runtime`.
6. Run `sudo -n /Library/PrivilegedHelperTools/ai.grogu.protected-release ready` to confirm runtime health and reopen admission.
7. Through real member authentication, request `/me` and require `capabilities.scripts.reason` to equal `ready`.
8. After testing, repeat steps 1 and 2. Run the same `member-scripts` command with the recorded value instead of `true`.
9. Repeat steps 5 through 7. Require `disabled` for prior `none` or `false`, and `ready` for prior `true`.

The fixed maintenance helper runs this existing configuration owner under the
isolated service account. All four operations require a stopped listener.
`status` prints only the setting, never private configuration or secrets.
`none` removes the field. Setters validate configuration and write atomically
with mode `0600`, the existing file lock, and no backup.

Do not continue the test when startup fails or the capability reports `unavailable`.
If the setter or startup fails, keep the entry in maintenance.
Confirm that runtime stopped through the existing control helper.
Run `member-scripts status` to reconcile a write with an unknown outcome.
Restore the recorded enum through the same setter, then start runtime and run `release ready`.
Record the explicit failure. Keep maintenance active if restoration or readiness fails.
Do not add test identities, call the restricted empty acceptance operation,
or change worker installation, Access policy, grants, isolation, limits, egress,
cleanup, or Stop to enable this test. The setting applies to the instance's
existing admitted members, not a new audience or a per-member permission.
Configuration remains outside the release tree, so code updates do not reset
the setting. Before rollback, restore it with the candidate's configuration
owner procedure. Older code that predates this setting keeps scripts disabled.

The `/me` response includes `capabilities.scripts` with `available` and `reason`.
The reason is `disabled`, `unavailable`, or `ready`.
The capability reports worker readiness for existing clients. Main, chats, and
automations execute programs with native Bash. Current uploads are mounted
read-only; tools save requested deliverables through `publish_workspace_file`.
Isolated automations still have no member-library or saved-memory access.

Cold preparation waits at most 120 seconds for native boot admission. It repeats
only an authenticated, request-matched `readiness` response with `error: "not-ready"`,
with 250 ms between requests. Cancellation or lost current authority stops the wait.
Malformed responses, transport failures, and other native errors remain latched.
No Job is retried, and each Job keeps its 60-second deadline.
Disabled member mode still requires the existing private test admission.
