---
summary: "Index of the OpenClaw ACP agents documentation, one page per reader job"
read_when:
  - Running coding harnesses through ACP
  - Setting up conversation-bound ACP sessions on messaging channels
  - Binding a message-channel conversation to a persistent ACP session
  - Troubleshooting ACP backend, plugin wiring, or completion delivery
  - Operating /acp commands from chat
  - You are looking for the ACP agents page that matches your task
title: "ACP agents"
sidebarTitle: "ACP agents"
---

[Agent Client Protocol (ACP)](https://agentclientprotocol.com/) sessions let
OpenClaw run external coding harnesses (Claude Code, Cursor, Copilot, Droid,
OpenClaw ACP, OpenCode, Gemini CLI, and other supported acpx harnesses)
through an ACP backend plugin. The ACP runtime owns each session and its cancellation.

<Note>
**ACP is the external-harness path, not the default Codex path.** The native
Codex app-server plugin owns `/codex ...` controls and the default
`openai/gpt-*` embedded runtime for agent turns. ACP owns `/acp ...` controls
and `sessions_spawn({ runtime: "acp" })` sessions.

To let Codex or Claude Code connect as an external MCP client directly to
existing OpenClaw channel conversations, use
[`openclaw mcp serve`](/cli/mcp) instead of ACP.
</Note>

## Which page do I want?

| You want to...                                                                                  | Use this                              | Notes                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bind or control Codex in the current conversation                                               | `/codex bind`, `/codex threads`       | Native Codex app-server path when the `codex` plugin is enabled: bound chat replies, image forwarding, model/fast/permissions, stop, and steer. ACP is an explicit fallback |
| Run Claude Code, Gemini CLI, explicit Codex ACP, or another external harness _through_ OpenClaw | This page                             | Chat-bound sessions, `/acp spawn`, `sessions_spawn({ runtime: "acp" })`, background tasks, runtime controls                                                                 |
| Expose an OpenClaw Gateway session _as_ an ACP server for an editor or client                   | [`openclaw acp`](/cli/acp)            | Bridge mode: an IDE/client speaks ACP to OpenClaw over stdio/WebSocket                                                                                                      |
| Use a local AI CLI such as Claude Code as an agent's model runtime                              | [CLI Backends](/gateway/cli-backends) | Not ACP: Gateway tools only through the MCP bridge, no ACP controls, no harness runtime                                                                                     |

## ACP agents documentation pages

This page is an index. ACP agents is documented on seven pages, one per reader
job. Open the page that matches your task.

| Page                                                                                                                  | Read it when                                                               |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [ACP agents quickstart](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/quickstart.md)           | You are installing the ACP runtime plugin or choosing a harness target id. |
| [ACP agents operator runbook](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md)        | You run `/acp` from chat and need the flow, lifecycle, and routing rules.  |
| [ACP agents bindings](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md)               | You are binding a conversation, thread, or configured `bindings[]` entry.  |
| [ACP agents sessions](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md)               | You need `sessions_spawn` parameters or the `--bind` and `--thread` modes. |
| [ACP agents delivery model](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md)         | You are debugging completion delivery, resume, or the sandbox boundary.    |
| [ACP agents controls](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/controls.md)               | You need the `/acp` command reference and runtime option mapping.          |
| [ACP agents troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/troubleshooting.md) | You hit an ACP error message and need the likely cause and fix.            |

## ACP versus sub-agents

Use ACP when you want an external harness runtime. Use **native Codex
app-server** for Codex conversation binding/control when the `codex` plugin
is enabled. Use **sub-agents** when you want OpenClaw-native delegated runs.

| Area          | ACP session                           | Sub-agent run                      |
| ------------- | ------------------------------------- | ---------------------------------- |
| Runtime       | ACP backend plugin (for example acpx) | OpenClaw native sub-agent runtime  |
| Session key   | `agent:<agentId>:acp:<uuid>`          | `agent:<agentId>:subagent:<uuid>`  |
| Main commands | `/acp ...`                            | `/subagents ...`                   |
| Spawn tool    | `sessions_spawn` with `runtime:"acp"` | `sessions_spawn` (default runtime) |

See also [Sub-agents](https://github.com/openclaw/openclaw/blob/main/docs/tools/subagents.md).

## How ACP runs Claude Code

For Claude Code through ACP, the stack is:

1. OpenClaw ACP session control plane.
2. Official `@openclaw/acpx` runtime plugin.
3. Claude ACP adapter.
4. Claude-side runtime/session machinery.

ACP Claude is a **harness session** with ACP controls, session resume,
background-task tracking, and optional conversation/thread binding.

CLI backends are a separate path: the local CLI runs normal agent turns as the
model runtime, without ACP controls. See [CLI Backends](/gateway/cli-backends).

For operators, the practical rule is:

- **Want `/acp spawn`, bindable sessions, runtime controls, or persistent harness work?** Use ACP.
- **Want normal agent turns to run through a local CLI such as Claude Code?** Use CLI backends.

## acpx harness, plugin setup, and permissions

For acpx harness configuration (Claude Code / Codex / Gemini CLI aliases),
the plugin-tools and OpenClaw-tools MCP bridges, and ACP permission modes,
see [ACP agents - setup](/tools/acp-agents-setup).

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as `/tools/acp-agents#persistent-channel-bindings`
still resolves. Each entry points at the page that now holds the content.

- <a id="does-this-work-out-of-the-box%3F" /><a id="does-this-work-out-of-the-box" />[Does this work out of the box?](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/quickstart.md#does-this-work-out-of-the-box)
- <a id="first-run-gotchas" />[First-run gotchas](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/quickstart.md#first-run-gotchas)
- <a id="runtime-prerequisites" />[Runtime prerequisites](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/quickstart.md#runtime-prerequisites)
- <a id="supported-harness-targets" />[Supported harness targets](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/quickstart.md#supported-harness-targets)
- <a id="operator-runbook" />[Operator runbook](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#operator-runbook)
- <a id="spawn" />[Spawn](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#spawn)
- <a id="work" />[Work](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#work)
- <a id="check-state" />[Check state](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#check-state)
- <a id="tune" />[Tune](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#tune)
- <a id="steer" />[Steer](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#steer)
- <a id="stop" />[Stop](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#stop)
- <a id="lifecycle-details" />[Lifecycle details](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#lifecycle-details)
- <a id="native-codex-routing-rules" />[Native Codex routing rules](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#native-codex-routing-rules)
- <a id="model-provider-runtime-selection-cheat-sheet" />[Model / provider / runtime selection cheat sheet](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#model-provider-runtime-selection-cheat-sheet)
- <a id="acp-routing-natural-language-triggers" />[ACP-routing natural-language triggers](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/runbook.md#acp-routing-natural-language-triggers)
- <a id="bound-sessions" />[Bound sessions](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#bound-sessions)
- <a id="mental-model" />[Mental model](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#mental-model)
- <a id="current-conversation-binds" />[Current-conversation binds](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#current-conversation-binds)
- <a id="binding-rules-and-exclusivity" />[Binding rules and exclusivity](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#binding-rules-and-exclusivity)
- <a id="thread-bound-sessions" />[Thread-bound sessions](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#thread-bound-sessions)
- <a id="thread-supporting-channels" />[Thread-supporting channels](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#thread-supporting-channels)
- <a id="persistent-channel-bindings" />[Persistent channel bindings](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#persistent-channel-bindings)
- <a id="binding-model" />[Binding model](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#binding-model)
- <a id="param-bindings-type" />[`bindings[].type`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-type)
- <a id="param-bindings-match" />[`bindings[].match`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-match)
- <a id="param-bindings-agent-id" />[`bindings[].agentId`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-agent-id)
- <a id="param-bindings-acp-mode" />[`bindings[].acp.mode`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-acp-mode)
- <a id="param-bindings-acp-label" />[`bindings[].acp.label`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-acp-label)
- <a id="param-bindings-acp-cwd" />[`bindings[].acp.cwd`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-acp-cwd)
- <a id="param-bindings-acp-backend" />[`bindings[].acp.backend`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#param-bindings-acp-backend)
- <a id="runtime-defaults-per-agent" />[Runtime defaults per agent](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#runtime-defaults-per-agent)
- <a id="example" />[Example](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#example)
- <a id="behavior" />[Behavior](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/bindings.md#behavior)
- <a id="start-acp-sessions" />[Start ACP sessions](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#start-acp-sessions)
- <a id="from-sessions_spawn" />[From `sessions_spawn`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#from-sessions_spawn)
- <a id="from-%2Facp-command" />[From `/acp` command](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#from-%2Facp-command)
- <a id="sessions_spawn-parameters" />[`sessions_spawn` parameters](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#sessions_spawn-parameters)
- <a id="param-task" />[`task`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-task)
- <a id="param-runtime" />[`runtime`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-runtime)
- <a id="param-agent-id" />[`agentId`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-agent-id)
- <a id="param-thread" />[`thread`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-thread)
- <a id="param-mode" />[`mode`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-mode)
- <a id="param-cwd" />[`cwd`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-cwd)
- <a id="param-label" />[`label`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-label)
- <a id="param-resume-session-id" />[`resumeSessionId`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-resume-session-id)
- <a id="param-stream-to" />[`streamTo`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-stream-to)
- <a id="param-model" />[`model`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-model)
- <a id="param-thinking" />[`thinking`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#param-thinking)
- <a id="spawn-bind-and-thread-modes" />[Spawn bind and thread modes](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#spawn-bind-and-thread-modes)
- <a id="bind-here%7Coff" />[`--bind here|off`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#bind-here%7Coff)
- <a id="thread-auto%7Chere%7Coff" />[`--thread auto|here|off`](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/sessions.md#thread-auto%7Chere%7Coff)
- <a id="delivery-model" />[Delivery model](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#delivery-model)
- <a id="interactive-acp-sessions" />[Interactive ACP sessions](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#interactive-acp-sessions)
- <a id="parent-owned-one-shot-acp-sessions" />[Parent-owned one-shot ACP sessions](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#parent-owned-one-shot-acp-sessions)
- <a id="sessions-send-and-a2a-delivery" />[`sessions_send` and A2A delivery](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#sessions-send-and-a2a-delivery)
- <a id="resume-an-existing-session" />[Resume an existing session](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#resume-an-existing-session)
- <a id="post-deploy-smoke-test" />[Post-deploy smoke test](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#post-deploy-smoke-test)
- <a id="sandbox-compatibility" />[Sandbox compatibility](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/delivery.md#sandbox-compatibility)
- <a id="session-target-resolution" />[Session target resolution](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/controls.md#session-target-resolution)
- <a id="session-owner-and-harness" />[Session owner and harness](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/controls.md#session-owner-and-harness)
- <a id="acp-controls" />[ACP controls](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/controls.md#acp-controls)
- <a id="runtime-options-mapping" />[Runtime options mapping](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/controls.md#runtime-options-mapping)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/tools/acp-agents/troubleshooting.md#troubleshooting)

## Related

- [ACP agents - setup](/tools/acp-agents-setup)
- [Agent bindings](https://github.com/openclaw/openclaw/blob/main/docs/concepts/agent-bindings.md)
- [Agent send](https://github.com/openclaw/openclaw/blob/main/docs/tools/agent-send.md)
- [CLI Backends](/gateway/cli-backends)
- [Codex harness](/plugins/codex-harness)
- [Codex harness runtime](/plugins/codex-harness-runtime)
- [Multi-agent sandbox tools](https://github.com/openclaw/openclaw/blob/main/docs/tools/multi-agent-sandbox-tools.md)
- [`openclaw acp` (bridge mode)](/cli/acp)
- [Sub-agents](https://github.com/openclaw/openclaw/blob/main/docs/tools/subagents.md)
- [Steer](https://github.com/openclaw/openclaw/blob/main/docs/tools/steer.md) — active-run steering and queued ACP follow-ups
