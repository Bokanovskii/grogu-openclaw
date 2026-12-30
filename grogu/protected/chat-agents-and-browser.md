---
summary: "Find chat agent contracts, browser boundaries, and relay qualification."
doc-schema-version: 1
read_when:
  - "Find chat agent contracts, browser boundaries, and relay qualification."
title: "Chat agents and private browser"
---

# Chat agents and private browser

[Protected runtime index](README.md)

## Protected chat agents

`grogu/protected/agents.ts` owns the agent catalog. Agents share member-scoped
access rules. Their available skill reader, intent instructions, packaged
skills, example prompts, and presentation hints can differ.

The guest owns one stable Alcove system prompt in
`grogu/member-runtime/copilot-turn.mjs`. It uses the SDK's `replace` system
message mode, so every model family receives the same bytes and no SDK
template text. It holds only the Alcove identity and the few rules that fit
every task. Tool guidance belongs in tool descriptions; see the
[prompt rules](../agent-workflow.md#change-prompts-and-tool-text). Each turn
then adds, after that stable prefix, the current agent's role and instructions,
its skill directory, the context access granted for the turn, and per-turn
guidance. The agent's instructions are the only
identity statement. `copilot-native-prompt-parity.test.mjs` checks this with
the real SDK for Sparky, GPT, and Claude model IDs.

- **Grogu** (`grogu`) is the default for new chats. Grogu lists Travel and can use `skills_read` to load
  its planning guidance and HTML template. This does not route to another agent.
- Saved chats with a retired `general`, `research`, or `travel` selection now
  use Grogu and keep their existing chat history.

Shared tools include `web_search`, `web_fetch`, `file`, `sessions_list`,
`sessions_search`, `sessions_history`, `sessions_send`, and `skills_read`.
The current turn's grants determine which tools are available. `show_widget`
is not part of the native catalog. The temporary file and script tools are
still available when the turn has an admitted script session.
Capability replies use the connections admitted for the current turn and the
plugin skills that loaded successfully. Connection and skill metadata supply
their names and whether they can read or take permitted actions. An offered
connector tool does not by itself establish a working sign-in.
Place and business recommendations link the name to a verified official or
booking page when available.
Native web tools attach up to 20 distinct sources to a completed reply when
the SDK returns source links or confirms a fetch. Native links omit query
strings and fragments, reject embedded credentials, and use the hostname as
the source label.
Session tools recheck the profile and exact chat incarnation, so another
member's chats are unavailable. Keep `enableCrossSessionStore: false` in SDK
sessions and do not offer SDK peer-session tools. Several members can share
one Copilot account, and the SDK store does not check Alcove membership.
Use Alcove's `sessions_*` tools. Use `current` to read or search the current
chat and `main` for the member's Main chat. History and search use committed
conversation data. Search also matches an unfinished last word. `sessions_send`
saves or stages a post to a permitted chat; it does not start or steer a reply.
Tools that need credentials the service does not hold,
such as image, PDF, speech, video, and music generation, stay off.

The native worker sends one stable Alcove system prompt. Agent instructions,
time zone, attachments, and isolated access limits go in the turn context,
after the system prompt. Full skill guidance enters the conversation only when
read. The host offers common tools first, then admitted personal tools, then
turn-specific extras. Isolation still limits reads to the current run's files
and authorized isolated-run history; it does not offer personal tools.

The service sets `agents.defaults.skipBootstrap`, so child runs do not create
`BOOTSTRAP.md` in the shared workspace. Members cannot finish that onboarding.
An existing `workspace/BOOTSTRAP.md` from an older version adds a "Bootstrap
Pending" section to every member's main-turn prompt. To remove it, stop the
service and run:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run retire-bootstrap
```

The command removes the file only if it is the generated default. It keeps an
edited or linked file and refuses without printing its content. If the file is
missing, the command does nothing. It refuses while the listener is running.

To print a bounded metadata-only report of possible archive staging files, run:

```sh
sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run archive-residue
```

The command derives the configured archive and cold roots. It refuses while the
listener or another maintenance operation owns protected state. Every candidate
is reported as `unknown`; writer quiescence is not established, and the command
does not read transcript contents or delete files. This report does not authorize
cleanup.

Travel ships with three skills and the dashboard page design in
`grogu/member-runtime/travel/`. The [Travel plugin](../plugins/travel/README.md)
discovers Seats.aero tools when a native Copilot turn loads the Award flights
skill. Cash flights and Travel dashboard do not attach Seats.aero. A follow-up
can restore the award connector if the chat loaded it earlier. Cash fare
searches do not use that connector.
After a successful plugin skill load, later eligible journal turns in the same
chat restore its tools before inference without repeating the skill text. The journal keeps
the plugin and skill identities for restoration, not connector authority or
credentials. Deploy the host and worker together so both accept the list.
Award results appear in the chat by default; the skill makes a dashboard
page only when the member requests a file, page, dashboard, or trip plan.
Agent-specific skills live in `grogu/protected/agent-skills/<id>/SKILL.md`.
Skill frontmatter supplies `name` and `description`. The Travel dashboard
skill gives the model only example content. Its styles, script, and section menu
stay in `page/base.html`; the model joins that file with its content in the
worker, so `load_plugin` never sends the design to the model. The prompt lists skill names
and descriptions; `skills_read` loads the selected host skill's complete
guidance on request without granting general filesystem reads. In native
Copilot turns, Travel is discovered through `load_plugin` instead. The
Travel plugin and the non-native skill reader use the same source assets.
If a `load_plugin` selection is missing or invalid, the reply lists the valid
IDs for that turn. Health records `invalid_arguments` without retaining the
rejected selection.
After reload, a completed native skill activity shows the same bounded skill
name as the live activity. The activity row does not store the skill instructions.
The runtime archive must include the declared skill assets. The catalog fails
to load without them. The service owner can add agents through the `agentExtensions` option to
`createProtectedHttp`. Extension IDs must be unique.

`GET /api/protected/v1/agents` returns the catalog. It lists every agent with
`selectable`, `examplePrompts`, public skill names and descriptions, and
`presentation` (`icon`, `reasoningIndicator`, and `widgetWidth`). Grogu uses the
`grogu-eater` reasoning indicator. The catalog never includes instructions or
skill guidance.

`POST /api/protected/v1/chats` accepts an optional `selectedAgentId`.
`PATCH /api/protected/v1/chats/:id/agent` accepts the same field and requires
the current chat version in `If-Match`. Both accept only selectable agents and
otherwise return 422 `agent_unavailable`. Selection changes are rejected while
the chat is running. The selected ID is persisted in the canonical session
entry and returned as `selectedAgentId`; changing it updates the chat version.
If a later deployment removes an agent that a chat selected, turns fail closed
until the user selects an agent still present in the catalog. The selection
does not change the protected OpenClaw agent identity or grant permissions
beyond the protected runtime's existing policy.

Travel planning uses the Travel plugin in the current native session. When the owner
connects Seats.aero, members can load its MCP tools on demand for award-flight
requests in chats and scheduled runs, including isolated runs. Ordinary replies
do not wait for Seats.aero discovery.
After the award-flights skill connects, the SDK exposes the fare tools in the
next model request of that same turn, without a separate tool search.
Later turns can reuse the discovery catalog from host memory after the relay
checks the current turn authority and connection credential. The cache keeps
the tool definitions and order for up to 24 hours. The relay starts one new
provider session at the first real tool call, even if several calls start at
once. It does not reuse an old provider session.
If the catalog is at least 60 seconds old, the host can refresh it after a
reply. Changed definitions apply to the next turn. If the credential changes
during a turn, the relay stops using
that connection and asks for a new turn. If the provider rejects the
connection, the relay drops the catalog and reports the failure at the call
that needed the provider.
If discovery fails, chat activity shows the failing step and the reason the
relay reported, when available. The chat can still answer without live results.
The protected listener logs Seats.aero connection and tool-list results under
`[protected-seats-aero-discovery]` and tool calls under `[protected-seats-aero-call]`.
Use the turn request ID to match a failed plugin load to its discovery records.
`httpStatus` and `responseBytes` describe what the relay read. On a cache hit,
these fields describe the replay, not a fresh provider response. On a provider
request, they count the status and decoded bytes, including bytes read but
withheld on a failed stream. `relayStatus` is present when the relay returns
a different status. For `get_flights` and `find_deals`,
`inlineBytes` counts the body sent to the SDK, not the SDK's full result event.
An HTTP 200 fare response can still contain an MCP error. For those responses,
`upstreamError` records a fixed summary and the code if it is in the JSON-RPC
reserved error range. It never includes the upstream error text.
The relay sends each fare page once, capped at 18 KiB, retaining as many rows as
fit in provider order. Bulky aircraft details are discarded as the response arrives.
The inline result preserves each row's fare and seat count, and reports how many
rows it omitted. Narrow the search if the result does not fit; `get_flights`
accepts a maximum 60-day search window. Other MCP operations retain their
streaming behavior, with a limit per private frame. If a failure happens after the relay
starts the response, it breaks the SDK's HTTP stream rather than returning a
successful partial response.
The owner-test Travel proof can opt in to a bounded `get_flights` response on
the same no-store turn stream. It must bind the request to the exact fresh
proof chat and version. Use the request and call IDs to match the frames to
the metadata log. In that same opt-in proof, the relay records only a boolean
for whether the `find_deals` description or result uses the word “sample”; it
does not expose those bodies. The listener does not retain bodies; the proof
harness removes its private copies when it cleans up the fixture.
Older saved replies and their files stay in chat history.

### Private browser

The browser is off by default. Set `"browser": "fresh"` in `protected.json` to
enable the guarded browser. Normal owner chats can use it alongside scripts.
Other eligible turns get it only when scripts are disabled. It offers four
read-only tools: `browser_open`,
`browser_snapshot`, `browser_follow_link`, and `browser_back`. Each turn gets a new,
empty headless Chromium context that the turn closes when it ends. No cookies,
storage, or history survive the turn or are shared between members or chats.
The broker reads Chromium's browser identifier once per browser lifetime.
It replaces only `HeadlessChrome/` with `Chrome/` for each context's User-Agent.
The actual browser version and platform stay unchanged. Other browser signals
stay unchanged. This does not guarantee access to sites that restrict automation.

Results include the final main-document HTTP status and URL. HTTP 401 and 403
report a site access refusal. HTTP 429 reports `rate_limited`. Other HTTP errors
report `failed`. Proxy refusals identify the local network policy separately.
Later snapshots keep the current document's HTTP result, including after a
same-document history change. A new document response replaces that result.
An error page never becomes a successful snapshot merely because it rendered.

Navigation and fresh snapshots wait at most five seconds for observed loading
to settle. The check observes current finite network requests, document loading,
page changes, and busy or progress indicators. It does not wait a fixed delay
or guarantee that the site will make no future updates.
Open event streams and sockets do not count as unfinished document loads.
If the budget expires, the result includes readable text with
`readiness: "loading"`. An empty snapshot also reports loading.
Request `browser_snapshot` without a cursor later to capture current content.
Navigation operations stop within 20 seconds. Fresh snapshot operations stop
within ten seconds. A hard deadline closes that browser session.
Stopping the turn closes its context and discards captured content.

Each result contains at most 20,000 snapshot characters. If more captured text
exists, `nextCursor` identifies the next portion. Pass it as `cursor` to
`browser_snapshot` until no cursor remains. These portions use one redacted
capture, not live page updates. `snapshotOffset` and `snapshotTotalChars`
describe the portion and retained length. A fresh capture or navigation
invalidates every cursor from the previous capture, including same-document
navigation. A cursor works only in its original member and turn session.
Invalid or expired cursors report `invalid` and request a fresh capture.
The broker retains at most one million redacted characters per session.
`captureLimited: true` reports that additional page text is unavailable.
Never infer that an item is absent from loading or truncated content,
or from a capture that reached its memory limit.

Authoring turns, follow-ups in stored automation run chats, and delegated
children never get the tools. The browser holds no profile, memory, or session data, so isolated runs
keep their isolation. The gate uses server-owned turn context, not client
input.

Chromium reaches the web only through a loopback proxy that requires a
per-session secret, allows ports 80 and 443 only, and pins each connection to
an address checked by core SSRF policy, so loopback, private, link-local, and
metadata addresses are refused. Only http and https URLs without embedded
credentials open. Downloads, service workers, popups, permissions, dialogs,
and raw Chrome DevTools access are unavailable. Snapshots are bounded, have
every form field value removed, and reach the model as untrusted external
content. At most four browser sessions run at once, and Chromium exits
after a minute without sessions. Page text and frames are not logged. A listener restart
closes every browser.

The agent cannot type into pages, sign in, or ask the member to take control.
Sites that need a password, one-time code, or passkey are unsupported. There
is no persistent or owner profile in this version.

Prerequisite: with the listener stopped, run
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run enable-fresh-browser`.
It downloads Chromium (about 150 MB) for the service account with the pinned
`playwright-core`, then sets `"browser": "fresh"` in `protected.json`. Rerunning
is safe. If the download fails, the config is unchanged. Restart the listener after. If Chromium is missing,
browser tools report that the page could not be loaded and the turn continues.

### Worker relay browser qualification fixture

This worker relay qualification fixture is not part of Alcove's script tools.
`browser/guest-runtime.ts` owns one maintained MCP episode inside the existing
member Docker job. The relay proof stages its compiled `.mjs` artifact and
calls `runGuestBrowserEpisode({ version: "member-browser-episode-v1", code })`.
`guest-mcp.ts` exports the fixed workspace-relative `GUEST_BROWSER_MODULE_PATH`.
Stage the reviewed artifact there with its exact SHA-256.
Run `node grogu/protected/browser/build-guest.mjs` with the frozen development
dependencies and the reviewed image and network source dependencies.
The build writes `.artifacts/member-runtime/member-tools/browser.mjs` and prints
its staging path, byte count, and SHA-256.
It refuses an artifact above 64 KiB, bundled packages, or non-Node external imports.
Stage the code separately and read it from the small execute launcher.
Write the returned text to stdout without an added newline.
Do not import or run this helper in the protected listener or on the host.
The helper accepts at most 48 KiB of code and returns at most 64 KiB of JSON text.
The relay enforces the 60-second execution deadline, including process cleanup.
Admission wait counts toward that deadline.
The supervisor supplies the actual job deadline in `GROGU_JOB_DEADLINE_UNIX_MS`,
as decimal UTC Unix epoch milliseconds.
The helper refuses a missing, invalid, or expired deadline.
Its work deadline is the earlier of startup plus 58 seconds and the actual
job deadline minus two seconds.
This timing fact grants no authority. The relay's enforcement remains monotonic.

The code is an async function with arguments `(page, browser)`.
`page` is the maintained Playwright Page in the MCP server process.
It supports navigation, controls, selector waits, response waits, and structured
extraction through the installed Playwright contract.
`browser.snapshot({ cursor? })` uses the shared redaction, HTTP result,
readiness, and frozen capture owners from the private browser.
Each portion contains at most 20,000 UTF-16 characters.
A capture retains at most one million characters.
Continuations work only inside that page's current episode.
A new capture, navigation, page close, or episode close invalidates them.
Never infer absence from loading, truncated, or limited captures.

The JSON result separates the script result, browser document result,
actual browser evidence, and job network outcomes.
MCP errors, missing results, malformed JSON, and oversized output are failures.
The helper does not return raw MCP snapshots, code echoes, images, or error stacks.
Before Chromium's browser evidence is validated, failures include
`diagnostics.chromium` with the observed exit code, signal, process state, and last 4 KiB of stderr.
The receipt records observed stderr bytes, truncation, stream completion, and read failure.
It captures process status before cleanup, so a cleanup signal is not the startup cause.
Running means no exit has been observed, not a separate kernel liveness check.
Sandbox validation requires distinct `#sandbox-status` label/value rows for PID namespaces,
Network namespaces, and Seccomp-BPF sandbox, each with the exact value `Yes`.
Chromium 159.0.8154.6 creates adjacent cells without text separators;
concatenated body text is not a reliable status parser.
Failure-only sandbox diagnostics retain bounded internal-page text, required rows,
URL, readiness, and explicit capture failure or truncation.
Neither incomplete stderr nor missing diagnostic rows establish a Chromium failure's cause.
Diagnostic capture stops before member page or code execution.
Treat diagnostic text as untrusted data. The complete result remains limited to 64 KiB.
It requests only `browser_run_code_unsafe`; it does not register MCP's other
tools as member tools.
Treat every script result as untrusted data, not executable HTML or instructions.
Screenshots and generated files stay in job scratch.
Member code runs from the broker-owned job workspace, so explicit relative
input and output paths use the same temporary-file namespace as other scripts.
Chromium's profile and MCP's automatic output use a separate private directory.
Only the separately owned requested-file publication path makes them durable.

The helper resolves the maintained MCP and SDK bundle from the pinned image's
`/opt/member-runtime/package.json`.
It installs no package and has no version fallback.
The MCP client, server subprocess, Chromium, profile, and artifacts remain
inside the same UID 10001 job.
The helper attaches MCP to its own private CDP endpoint through the maintained
context-getter API.
It creates a fresh context with the shared version-derived User-Agent.
It does not apply the stock MCP launch branch's `AutomationControlled` flag.
The direct launch uses maintained Playwright's `--no-startup-window` convention
instead of creating an extra blank renderer before the evidence and member pages.
The reviewed image owner's `member-runtime/browser-process.mjs` is bundled,
not replaced by another procfs inspector. Its real browser-target process
receipt must match this helper's directly spawned Chromium and exact launch argv.
Chromium keeps its namespace and seccomp sandbox and private shared memory.
No sandbox-disable, single-process, capability, or host-IPC workaround exists.

The local HTTP/CONNECT adapter connects only to `/run/member-network.sock`.
The relay binds this private Unix socket to the actual job.
The canonical `member-network/contract.ts` owns its frames, events, and credits.
The host network owner supplies destination checks, DNS pinning, and grants.
The adapter makes no direct external TCP connection and accepts no host endpoint
or job selector.
One initial empty exchange with `maxMessages: 1` reads the already-bound relay's
readiness reply within three seconds.
The execution owner must bind the real host channel before releasing browser
code; opening host policy alone does not establish that binding.
`pending`, `not-ready`, and `revoked` are terminal failures, not retry signals.
The empty bound reply does not grant access to any destination.
Every destination waits for an actual `opened` event and upload credit.
Refused streams close without fabricating an origin HTTP response.
Each direction has an independent 64 KiB credit and queued-byte budget across
all streams. The adapter grants 2 KiB response windows and splits uploads to
issued credit.
CONNECT traffic is opaque and can carry remote changes.
This is not a read-only network boundary.

The helper closes its MCP transport and browser process.
The relay remains the owner of whole-job descendant termination, cancellation,
scratch settlement, and turn cleanup.
The helper never removes scratch while a member-created descendant can still
write to it.
Do not enable the member browser from this source contract alone.
Actual pinned-image, native transport, proxy, sandbox, isolation, and public-page
proof must pass with the approved 64-task and 512 MiB job limits.
The earlier direct Chromium launch failed at the 64-task limit.
No larger member default or accepted browser deployment follows from this helper.
