---
summary: "CLI reference and security model for the inference-backed OpenClaw setup and repair helper"
read_when:
  - You finished inference setup and want OpenClaw to configure the rest
  - You need to inspect or repair OpenClaw with the local setup agent
  - You are designing or enabling message-channel rescue mode
title: "OpenClaw System Agent"
---

# OpenClaw System Agent

The System Agent handles repair and configuration in a configured Gateway. It
starts only after the effective default model completes a real turn.
It does not set up a new instance.

## What OpenClaw shows

Interactive OpenClaw opens the same TUI shell as `openclaw tui`, with an OpenClaw chat backend. The startup greeting covers:

- config validity and the default agent
- the verified model OpenClaw is using
- Gateway reachability from the first startup check
- the next recommended debug action

It does not dump secrets or load plugin CLI commands just to start.

Use `status` for the detailed inventory: config path, docs/source paths, local CLI checks, key/token presence, agents, model, and Gateway details.

OpenClaw uses the same reference discovery as regular agents: in a Git checkout it points at local `docs/` and the source tree; in an npm install it uses bundled docs and links to [https://github.com/openclaw/openclaw](https://github.com/openclaw/openclaw), with guidance to check source when docs are not enough.

## Examples

Inside the System Agent chat:

```text
status
health
doctor
validate config
config set gateway.port 19001
config unset agents.defaults.fastModeDefault
config set-ref gateway.auth.token env OPENCLAW_GATEWAY_TOKEN
gateway status
configure gateway
open gateway wizard
restart gateway
agents
create agent work workspace ~/path/to/work
models
configure model provider
set default model openai/gpt-5.6
channels
channel info slack
connect slack
open channel wizard for slack
configure skills
configure web search
open search wizard
import memory
plugins list
plugins search slack
plugin install clawhub:openclaw-codex-app-server
talk to work agent
talk to agent for ~/path/to/work
audit
quit
```

## Operations and approval

OpenClaw uses typed operations instead of editing config ad hoc.

For `config get`, quote record keys that contain dots or brackets, such as
`config get channels.modelByChannel.telegram["team.ops[west]"]`.
Config reads redact sensitive values before selecting the requested path.

Read-only operations run immediately: show overview, list agents, list installed plugins, search ClawHub plugins, show model/backend status, run status/health checks, check Gateway reachability, run doctor without interactive fixes, validate config, show the audit-log path.

Starting a guided setup flow also runs immediately: channel setup (`connect telegram`), workspace skills setup (`configure skills`), web-search provider setup (`configure web search`), and local Gateway setup (`configure gateway`). Each config-backed hosted wizard collects explicit answers and owns the resulting writes; completions append audit entries and re-validate config. A web-search provider that needs a plugin install writes config only after the install succeeds — a failed or timed-out install stops setup and reports it instead of claiming the provider is configured.

`configure gateway` guides you through the local Gateway's port, bind address, authentication, and Tailscale exposure. It saves configuration without applying it to the running Gateway. Say `restart gateway` after chat setup, or run `openclaw gateway restart` after a terminal wizard. To change remote mode, use `openclaw configure`.

`import memory` is copy-only rather than a config write. It detects supported local agent homes, lets you choose the available sources, and copies new memory files into the existing default agent workspace without importing config, credentials, or skills. It requires completed onboarding and reports confirmed imports, nothing-to-import results, provider failures, and failures where some files may already have been copied. No Gateway restart is needed. Use the Control UI's [Import Memory page](/web/control-ui/settings#import-assistant-memory) when you need to target another agent or replace an existing import.

In direct OpenClaw chat, persistent operations require conversational approval (or `--yes` for a one-shot command): write config, `config set`, `config unset`, `config set-ref`, setup/onboarding bootstrap, change the default model, start/stop/restart the Gateway, create agents, and install plugins.

Changes delegated by a regular agent, including requests from messaging channels,
follow the requesting run's effective [session permission policy](https://github.com/openclaw/openclaw/blob/main/docs/gateway/permission-modes.md).
Full Access applies the exact proposed operation automatically, including when
Full Access comes from the configured default rather than an explicit session
mode. Restricted runs from messaging channels ask for approval in the chat that
made the request: channels with native approval cards show **Allow once** and
**Deny** buttons, and other messaging chats receive the change summary with a
`/approve <id> allow-once|deny` reply. Webchat and terminal runs decide in the
Control UI or the OpenClaw apps, which can also decide any chat's approval.
Replying "yes" in the delegated chat cannot authorize a change; the button or
`/approve` command does.
Channels with their own approver settings decide who may approve; elsewhere only
a current owner (`commands.ownerAllowFrom`) can approve an OpenClaw change.
Independent filesystem and sandbox boundaries,
tool policy, and the operation restrictions below still apply. The host also checks
that the requesting run and verified inference route remain valid. Interactive
setup and agent handoffs still require a direct operator session; delegated chat
cannot start a wizard, even when a model proposes it.

While a human reviews the proposal, the requesting tool stays open. **Allow once**
applies the exact proposal and returns its application outcome; **Deny** or expiry
returns a non-applied outcome instead of leaving the agent reporting a pending
change. Approval requests expire after 10 minutes without a decision. An expired
request cannot be approved: if the change is still needed, submit a fresh request
and approve it through one of the controls above. Retrying the request alone does
not grant approval.

Stopping the requesting run cancels its approval. A late approval cannot restart
a closed run. If an approved change fails to complete, check the current settings
and OpenClaw status before retrying; approval alone does not confirm that the
change was applied.

Configured agents can ask OpenClaw to create another agent through their
`openclaw` tool. The request enters the same typed create-agent operation and
host authorization flow; any approval summary names the requesting agent.
OpenClaw remains the executor, and authorized creation records that requesting
agent as the new agent's creator.

Delegated creation remains tied to the requesting run. If that run ends or loses
authority during preparation, OpenClaw stops before starting the next persistent
write. A write already in progress may finish, and workspace files created earlier
are not automatically removed. Check `openclaw agents list` before retrying from
an active run; an agent whose creation already completed is not removed when its
requesting run ends.

Doctor repairs are unavailable inside OpenClaw because they can rewrite the provider, authentication, or default-agent inference route powering the session. Exit OpenClaw and run `openclaw doctor --fix` in a terminal. Read-only `doctor` remains available inside OpenClaw.

New agents inherit the live-verified default inference route. The agent ids `openclaw` and `crestodian` are reserved for the system agent and cannot be created as normal agents. The retired id remains blocked so an old config cannot claim it.

`config set`, `config unset`, and `config set-ref` propose config changes for approval.
Use `config unset <path>` to remove an authored setting and let its inherited or
runtime default apply. The setup agent uses `config_unset` with `path` for the same
operation; setting a value to `null` does not delete it. Approved
writes use the existing config validator and writer. Validation or write errors
return to the assistant for one corrective proposal, which needs fresh approval.
A failure after saving is reported as such. Config writes do not test whether a
model route or API key works. Masked setup flows keep keys out of the model's
context. If you paste an API key or token in chat anyway, OpenClaw saves it in the
[shared secret store](/gateway/secrets/secret-store-and-egress#shared-secret-store),
points the config key at it with a `store` SecretRef, and does not echo it back.
The pasted message itself already reached the model provider and the transcript;
OpenClaw masks the value in later logs and output from that point on. Each save
creates a new entry named after the config key plus a random suffix (for example
`GATEWAY_REMOTE_TOKEN_3F9A0C1B7D2E4A68`), so it can never take over a name that
another config key, an auth profile, or a stale reference to a removed entry
still uses. OpenClaw never overwrites or deletes an existing entry: replacing a
key leaves its previous entry in the store. If the config write fails after the
key was saved, the error names the saved entry and says whether the config key
points at it. The entry is kept either way, since another config key or auth
profile may already use it: fix the error and reuse that entry rather than
pasting the key again, and remove an entry with `openclaw secrets store rm <NAME>`
only once nothing uses it. For environment storage, use
`config set-ref <path> env <ENV_VAR>`.
`set default model <provider/model>` still live-tests the route before saving it.

Plugin installation keeps its source restrictions. Plugin uninstall refuses a
plugin that backs the active inference route; exit OpenClaw and run
`openclaw plugins uninstall <id>` from a terminal.

Approval is given in your own words: unambiguous replies ("yes", "sure", "go ahead", "not now") resolve from a closed deterministic list. When the configured route supports a separate completion call, other replies can be classified from only your message and the pending proposal — never by the conversation model itself, which cannot self-approve. Unclassified or ambiguous replies keep the proposal pending and the conversation asks again.

### Change history

The Ask OpenClaw page can show recent applied system-agent operations, Doctor
migrations, Settings and CLI config writes, and manual edits to
`openclaw.json`. The config journal detects external edits while the Gateway
is watching, during an OpenClaw-owned write, or at the next startup after an
offline edit.

History is stored in the `diagnostic_events` table of the shared
`~/.openclaw/state/openclaw.sqlite` database, under the `system-agent-audit`
and `config-audit` scopes. Each scope retains its latest 50,000 records.
Discovery and read-only operations are not included. Secrets never appear in
change history; config journal records contain changed paths rather than config
values, and value comparison uses protected fingerprints.

Config-write records retain the writer's origin label when supplied. Automatic
startup config repairs record `origin: "doctor"` even when console output and
runtime snapshot refresh are suppressed. Existing unlabeled records are not
backfilled.

Channel, web-search, and local Gateway setup can run as hosted conversations
until they reach a secret. The local OpenClaw TUI does not accept sensitive wizard answers
because terminal chat input is visible. It offers `open channel wizard`
(carrying the selected channel), `open search wizard`, or `open gateway wizard`
immediately, handing off to the masked terminal wizard; you can also run
`openclaw channels add --channel <channel>` or
`openclaw configure --section web` or `openclaw configure --section gateway`
later.

### Switching to a masked terminal wizard

The local chat can hand control to a masked terminal wizard:

```text
open channel wizard for slack
channel info slack
open search wizard
open gateway wizard
```

`open channel wizard for <channel>` opens masked channel setup after the chat
TUI closes. Use `channel info <channel>` first for the channel label, setup
state, prerequisites summary, and docs link. `open search wizard` works the
same way for web-search provider setup, opening the masked search wizard after
the chat TUI closes. `open gateway wizard` opens masked local Gateway setup;
when it finishes, run `openclaw gateway restart` to apply the saved settings.

`configure model provider` directs you to **Settings → Models → Connect provider**
without starting a wizard or changing config. Check the connected Gateway and
selected **System** or agent scope in Settings before signing in, and sign in with
the controls there. Connecting another provider
does not select it as the active model or require stopping the host. Model selection
is separate; replacing credentials for a provider already in use can affect work.

## AI conversation

The System Agent uses the same agent loop as regular agents, but it can only call the `openclaw` tool. Reads run without approval. The System Agent asks for approval of the exact change before each write. It records the write in the audit log and checks the configuration again. If the model stops responding, repair its connection in Models before continuing.

A failed or timed-out turn ends that setup conversation with a visible error.
Retrying starts a fresh conversation and live-checks the inference route again.

System-agent turns use `agents.defaults.timeoutSeconds`, including `0` to disable
the deadline, just like ordinary agent turns. The default is 48 hours; there is
no separate two-minute cap for setup and repair.

When a regular agent calls its `openclaw` tool, it delegates to this system agent
through the running Gateway rather than launching the CLI. That adds a separate
model turn, so routine session and workspace checks should use the agent's
available tools directly. The embedded system helper does not load workspace
skill catalogs because it can act only through its built-in system tool.

The host does not parse natural-language requests into operations. Free-form
messages — including command-looking text and questions such as "why did my
gateway stop?" — go to the AI, which can map the request to a typed operation
through the `openclaw` tool.

When a mutation is pending, only unambiguous approval or decline phrases from a
closed list are resolved without inference. Ambiguous consent goes to a
separate configured completion call and otherwise fails closed. Structured
wizard fields and exact host navigation are UI controls, not natural-language
operation parsing. One secret-hygiene exception is especially important: an
exact `config set` on a sensitive path (tokens, keys, passwords) never reaches
a model. The host creates a redacted proposal, and the value is masked in the
AI-visible history. Prefer `config set-ref <path> env <ENV_VAR>` for secrets.

Message-channel rescue mode never uses the model-assisted planner. Remote rescue stays deterministic so a broken or compromised normal agent path cannot be used as a config editor.

### CLI harness trust model

Embedded runtimes and the Codex app-server harness enforce the ring-zero
restriction directly: the run carries an OpenClaw tool allow-list with only
the `openclaw` tool. For Codex, OpenClaw also disables environments, native
execution, multi-agent, goal, app/plugin, skill/MCP, web-search,
`request_user_input`, and its native planning utility for that run. CLI
harnesses do not consume OpenClaw's allow-list,
so OpenClaw admits only backends whose own tool-selection contract can prove
the same restriction:

- Selectable backends, including Claude Code, launch with an empty native-tool
  selection and one MCP tool, `openclaw`. Claude's generated MCP config is
  applied with `--strict-mcp-config`, so no other MCP servers are loaded.
- Backends that declare no native tools receive the same dedicated OpenClaw
  MCP server.
- Always-on or unknown native-tool backends fail closed before inference; they
  cannot host an OpenClaw session.

Only OpenClaw sessions get the openclaw MCP server; normal agent runs
never see this tool. Selectable/no-native CLI backends and API-key models
therefore enforce the literal single-tool loop. Codex app-server models enforce
a single OpenClaw authority tool plus the inert native planning utility. In all
three cases, setup writes remain confined to OpenClaw's audited approval
contract.

Gemini CLI remains available as an explicitly configured runtime for normal
agents, but Gemini CLI and Antigravity are not inference-gate setup routes.
Use AI Studio API-key or Vertex AI for the inference gate. The optional Gemini
CLI runtime specifically requires an AI Studio API-key profile.

## Switching to an agent

Use a natural-language selector to leave OpenClaw and open the normal TUI:

```text
talk to agent
talk to work agent
switch to main agent
```

`openclaw tui`, `openclaw chat`, and `openclaw terminal` open the normal agent TUI directly; they do not start OpenClaw. After switching into the normal TUI, `/openclaw` returns to OpenClaw, optionally with a follow-up request:

```text
/openclaw
/openclaw restart gateway
```

## Message rescue mode

Message rescue mode is the message-channel entrypoint for OpenClaw: use it when your normal agent is dead but a trusted channel (for example WhatsApp) still receives commands.

This is a deterministic emergency command handler, not the conversational
OpenClaw agent. It does not bootstrap a fresh setup or relax the inference
gate for OpenClaw chat.

Supported command: `/openclaw <request>`. Rescue accepts the exact typed command grammar only — natural language is rejected with a hint, never guessed into an operation, and no model is ever consulted.

```text
You, in a trusted owner DM: /openclaw status
OpenClaw: OpenClaw rescue mode. Gateway reachable: no. Config valid: no.
You: /openclaw restart gateway
OpenClaw: Plan: restart the Gateway. Reply /openclaw yes to apply.
You: /openclaw yes
OpenClaw: Applied. Audit entry written.
```

Agent creation can also be queued locally or via rescue:

```text
create agent work workspace ~/path/to/work model openai/gpt-6-astra
/openclaw create agent work workspace ~/path/to/work
```

Agent creation may name only the current live-verified default model. Omit the
model to inherit that route.

Rescue approval preserves optional agent details such as
`create agent work purpose "Write release notes" workspace ~/path/to/work`.
For `set default model <provider/model> for agent work`, approval keeps the
selected agent rather than applying the change to the global default.

Remote rescue is an admin surface and must be treated like remote config repair, not normal chat.

Security contract for remote rescue:

- Disabled when sandboxing is active for the agent/session; OpenClaw refuses remote rescue and points to local CLI repair.
- Default effective state is `auto`: allow remote rescue only in trusted YOLO operation, where the runtime already has unsandboxed local authority (`tools.exec.security` resolves to `full` and `tools.exec.ask` resolves to `off`, with sandbox mode `off`).
- Requires an explicit owner identity; no wildcard sender rules, open group policy, unauthenticated webhooks, or anonymous channels.
- Rescue is limited to owner DMs.
- Plugin search and list are read-only. Plugin install is always local-only (blocked in rescue, even when otherwise enabled) because it downloads executable code. Plugin uninstall is refused in both local OpenClaw and rescue; run `openclaw plugins uninstall <id>` from a terminal.
- Remote rescue cannot open the local TUI or switch into an interactive agent session; use local `openclaw` for agent handoff.
- `config unset` is unavailable in remote rescue because that path cannot revalidate owner policy at the final write. Ask your regular agent to remove the setting through the setup helper, or run `openclaw config unset <path>` locally.
- Persistent writes still require approval, even in rescue mode.
- Pending approvals are one-use. Any newer rescue command for the same account, channel, and sender revokes the older plan; failed execution also consumes approval, so resend the command to retry.
- Every applied rescue operation is audited. Message-channel rescue records channel, account, sender, and source-address metadata; config-mutating operations also record config hashes before and after.
- Secrets are never echoed. SecretRef inspection reports availability, not values.
- If the Gateway is alive, rescue prefers Gateway typed operations; if it is dead, rescue uses only the minimal local repair surface that does not depend on the normal agent loop.

Rescue policy is built in: it is available only when the effective runtime is
YOLO, sandboxing is off, and the request is an owner DM. Pending write approvals
expire after 15 minutes. `openclaw doctor --fix` removes the retired
`systemAgent` and `crestodian` config blocks.

Remote rescue is covered by the Docker lane:

```bash
pnpm test:docker:system-agent-rescue
```

An opt-in live channel command-surface smoke checks `/openclaw status` plus a persistent approval roundtrip through the rescue handler:

```bash
pnpm test:live:system-agent-rescue-channel
```

Inference-gated packaged one-shot setup is covered by:

```bash
pnpm test:docker:system-agent-first-run
```

That packaged-CLI lane starts with an empty state dir and proves OpenClaw
fails closed without inference. It then tests and activates fake Claude through
the packaged activation module. Only afterward does a fuzzy request reach the
planner and resolve to typed setup, followed by one-shot commands that create an
additional agent, configure Discord through a plugin enablement plus token
SecretRef, validate config, and check the audit log. This lane is supporting
gate/operation evidence; it does not exercise interactive onboarding or the
OpenClaw agent/tool/approval conversation. The QA Lab scenario below redirects
to the same Docker lane:

```bash
pnpm openclaw qa suite --scenario system-agent-ring-zero-setup
```

## Related

- [CLI reference](/cli)
- [Doctor](/cli/doctor)
- [TUI](/cli/tui)
- [Sandbox](/cli/sandbox)
- [Security](/cli/security)
