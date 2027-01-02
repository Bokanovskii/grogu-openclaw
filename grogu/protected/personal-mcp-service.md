---
summary: "Find the source-only local service and its host preflight."
doc-schema-version: 1
read_when:
  - "Find the source-only local service and its host preflight."
title: "Standalone Personal MCP service"
---

# Standalone Personal MCP service

[Protected runtime index](README.md)

### Source-only Personal MCP service

The helper serves one admission for a preselected run. The file is not
a live protected-runtime grant. Both peers present a certificate on `127.0.0.1`.
The helper starts neither the Gateway nor the protected runtime. It registers
no provider or tools in those processes.

Use the reviewed absolute Node executable and the same reviewed source revision
for both paths. Run with a clean environment under the non-root service account.

```sh
"$PINNED_NODE" --import "$SOURCE/scripts/tsx.mjs" \
  "$SOURCE/grogu/protected/personal-mcp-service-main.ts" --config "$OPERATOR_FILE"
```

The operator file is a UTF-8 JSON object with exactly these fields:

| Field                      | Accepted value                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `serviceUid`, `runtimeUid` | Distinct non-root numeric user IDs. The process must run as `serviceUid`.                                              |
| `binding`                  | The approved `profileId`, `connectionId`, `generation`, and `runId` strings.                                           |
| `expiresAtMs`              | A future Unix time in milliseconds. One admission lasts at most `2147483647` ms.                                       |
| `admissionDir`             | The absolute path to the host's private admission directory. Use one fixed path for all pilot generations.             |
| `port`                     | A fixed operator-selected port on `127.0.0.1`.                                                                         |
| `tls`                      | Absolute paths `ca`, `cert`, and `key`. They hold the runtime peer trust bundle, service certificate, and service key. |
| `provider`                 | One of the exact provider shapes below. All require absolute `command` and `stateDir` paths and explicit `env`.        |

- **Synthetic:** `{command, stateDir, env, args, tools}`. Supply fixed `args` and
  a unique, nonempty list of read-only `tools`. Each tool accepts only `{}`.
  The operator must verify that the named tools are read-only.
- **Apple Calendar:** `{mode: "apple-calendar", command, stateDir, env, selectedCalendarIds}`.
  Point `command` at the reviewed [CalendarMCP executable](calendar-mcp/README.md).
  Supply a nonempty list of unique, exact native calendar identifiers. Do not
  supply `args` or `tools`. Each identifier goes to the executable as one
  positional argument, and those same identifiers bound the helper's read policy.
  The helper permits `calendar_status` and `calendar_list_calendars` with `{}`,
  and `calendar_list_events` for a selected ID with a positive RFC 3339 window
  of at most 31 days and an optional integer limit from 1 to 100. It rejects
  invalid calls before provider dispatch.
- **Legacy Seaglass MCP:** `{mode: "seaglass-messages-only", command, stateDir, env, chatDbSource}`.
  Point `command` at the reviewed Seaglass Messages-only artifact from
  [the pinned source](https://github.com/Bokanovskii/seaglass/tree/ce4d6c4ea972239744508a0c89d4a91f403109c2).
  Set `chatDbSource` to one operator-reviewed absolute path. The helper supplies no
  arguments and sets `SEAGLASS_MCP_MODE=messages-only` and `SEAGLASS_CHAT_DB_SOURCE`
  from the manifest. Do not set either variable in `env` or send a path in a request.
  Startup requires exactly `recent_messages`, `count_messages`, `get_conversation`,
  `search_messages`, and `index_status`. Only the first three can reach the provider.
  The helper reports search as unavailable and denies index status, sync, resources,
  and prompts. `recent_messages` and `count_messages` take one optional window
  (`day`, or `since` and `until`) and optional `chat_id` and `handle` filters.
  `recent_messages` also takes `limit` from 1 to 50, `cursor`, and `include_text`.
  `get_conversation` requires `chat_id` and accepts optional `around_ts` and `limit`.
  Timestamps are finite Unix seconds or `null`. IDs are safe integers.
  `include_text` is boolean. Extra arguments are rejected.
  The pinned provider limits each direct read reply to 24,576 bytes on stdio.
  If a reply exceeds that limit, Seaglass returns a tool error. A later read
  can use the same admission.
  Before a live pilot, review the artifact and prove access to the chosen source
  under the installed service identity. This pairing does not grant Messages or
  Contacts permission or install Seaglass.

The helper checks the provider's advertised tool names at startup but does not
take its read policy from provider metadata.

Root must own the operator file, provider executable, and their parent paths.
Do not use symbolic links or allow group or other users to write to these paths.
The service account must own its `0700` state and key directories and its
`0600` key. The helper never loads the protected runtime's key or its paths.
The provider runs as the service account. Review it as trusted by that account.
Do not store secrets in the operator JSON.

Use a private `0700` admission directory owned by the service account. Root
must own all its parent directories. Keep it separate from the provider state.
The host owner must supply the same directory on a local filesystem for every
invocation. Do not share write access, switch directories, or restore an older copy.

Before it starts the provider, the helper creates two empty files. The `active`
file blocks concurrent invocations, including a different generation. The
`used-<digest>` file marks the profile, connection, and generation as used.
The file name contains a hash, not the binding values or secrets. Changing the
run ID does not renew a generation. Keep the used files for this one-shot
pilot. Do not store them in protected member state.

The helper prints `personal-mcp-service ready` after it matches the provider's
complete tool list and binds the listener with its TLS credentials. This line
does not prove that the protected runtime can connect with its installed key.
`SIGTERM`, `SIGINT`, and admission expiry stop calls and close the provider and
listener. The helper removes `active` only if it never started the provider or
it received confirmation that the provider and listener stopped. Exit `0` means
normal stop. Exit `64` means bad arguments. Exit `78` means rejected configuration
or admission. Exit `69` means startup or service failure with cleanup complete.
Exit `74` means that the admission record or cleanup is uncertain.

Do not restart the helper automatically or reuse the operator file. If the
helper exits unexpectedly or reports uncertainty, stop the pilot. Do not clear
`active` based on a dead helper alone. Before recovery, the host lifecycle owner
must make sure that the old helper, child, and listener are gone. Retire the
old operator file and generation. Keep any used marker. Remove a stale `active`
file only after that proof, with other launches disabled. Use a newly reviewed
generation for the next attempt.

Before installation, the host lifecycle owner must fix the admission path in
the native launcher and review the immutable Node and source paths. That owner
must also prove actual access controls, native permissions for both accounts,
an authenticated call from the protected runtime, and cleanup under the installed
identities. This source does not install or start a LaunchAgent, provider, or pilot.

#### macOS handoff for one synthetic run

The LaunchAgent definition is a property list, or plist. Its only label is
`ai.openclaw.personal-mcp-pilot`. Use the reviewed `user/<SERVICE_UID>` domain,
the macOS job scope for the non-root service account. Do not use the system or
GUI domain. The plist does not select the account. Record the full domain and
the target `<DOMAIN>/ai.openclaw.personal-mcp-pilot` with the artifact.

Pin the Node binary and an immutable source snapshot of helper revision
`8c6fb411dbfa6282c6491209611b67e339027ff2`. This revision includes both
one-time admission and Apple Calendar mode. Include its reviewed loader and
dependencies. Record the source revision, exact argument array, operator file
digest, and fixed local `admissionDir`. Keep those records with the reviewed
artifact. Do not use a moving checkout, symlinks, or paths that either runtime
account can replace. Do not put credentials in the handoff.

Use the reviewed, root-owned operator file as input. Render the plist to a
review location outside any `LaunchAgents` directory:

```sh
python3 -B -I -S grogu/deploy/integrations/personal-mcp-launch-agent.py \
  --domain "$REVIEWED_DOMAIN" --node "$PINNED_NODE" --source "$SOURCE" \
  --config "$OPERATOR_FILE" --admission-dir "$REVIEWED_ADMISSION_DIR" > "$REVIEW_PLIST"
plutil -lint -- "$REVIEW_PLIST"
```

The renderer compares the operator file's `serviceUid` and `admissionDir` to
the handoff. It does not admit a run, inspect ownership, or pass calendar IDs
in the job arguments. In Calendar mode, the helper reads the exact
`provider.selectedCalendarIds` from the reviewed operator file. It uses that
same list for provider arguments and the read policy. Review the selection in
that file, not in the plist, and bind it to the handoff with the file digest.
The output uses no shell and has no automatic start or rerun triggers. Do not
use the output if rendering fails.

Before any separately approved activation:

1. Run the [host preflight](connections-and-readiness.md#personal-connections-pilot-host-preflight) under an approved observer.
2. Make sure that the fixed local admission directory and the role permissions match the [helper requirements](#source-only-personal-mcp-service).
3. Make sure that the operator file still matches the reviewed digest and that the Node and source paths remain immutable.
4. Inspect the actual target domain with `launchctl print "$REVIEWED_DOMAIN"`.
5. Make sure that neither the user nor GUI scope already contains the fixed label for that account.
6. Make sure that the job will inherit no Node, dynamic loader, or TLS overrides.
   Examples include `NODE_OPTIONS`, `NODE_PATH`, `NODE_V8_COVERAGE`, `DYLD_*`,
   `NODE_EXTRA_CA_CERTS`, and `NODE_TLS_REJECT_UNAUTHORIZED`. The plist alone
   does not prove a clean environment.

If the domain is unavailable or any check fails, leave the pilot stopped.
Keep the protected runtime and
service keys separate. Do not give the service account access to the runtime
key. Use only a synthetic provider, identity, and run for this proof.

The host lifecycle owner can load the reviewed plist once with
`launchctl bootstrap "$REVIEWED_DOMAIN" "$REVIEW_PLIST"`. With separate
authorization to run the pilot, start the exact target once:
`launchctl kickstart "$REVIEWED_TARGET"`. Do not use `kickstart -k`. It kills
and restarts a job. Do not run the helper by hand before or after this attempt.
If load or start has an uncertain result, inspect the target before any further action.

Make sure that the expected process owns the listener. Prove one authorized
synthetic operation with the protected runtime account's own credential. Make
sure that a peer without that credential cannot reach the operation. Plist
syntax, successful loading, and the helper's ready line do not prove this.

Let the admission expire, or request `SIGTERM` for the exact target. Observe
the job result and independently make sure that the child and listener stopped.
After settlement, remove the loaded definition with
`launchctl bootout "$REVIEWED_TARGET"`. If the result is exit `74`, `active`
remains, or settlement is uncertain, block further launches. Do not treat
unloading or a dead helper as proof of child or listener settlement. Follow
the helper recovery procedure above. Keep every `used-*` marker and the same
admission directory. Retire the operator file and generation even after a
clean exit. A new run ID does not renew either one.
