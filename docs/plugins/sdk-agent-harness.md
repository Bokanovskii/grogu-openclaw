---
summary: "Experimental SDK surface for plugins that replace the low level embedded agent executor"
title: "Agent harness plugins"
sidebarTitle: "Agent Harness"
read_when:
  - You are changing the embedded agent runtime or harness registry
  - You are registering an agent harness from a bundled or trusted plugin
  - You need to understand how the Codex plugin relates to model providers
---

An **agent harness** is the low level executor for one prepared OpenClaw agent
turn. It is not a model provider, not a channel, and not a tool registry. For
the user-facing mental model, see [Agent runtimes](/concepts/agent-runtimes).

Use this surface only for bundled or trusted native plugins. The contract is
still experimental because the parameter types intentionally mirror the
current embedded runner. Core-only auxiliary-run controls are excluded: Side
chat's direct-tool and selected-session read restrictions are internal behavior,
not supported plugin harness inputs.

## When to use a harness

Register an agent harness when a model family has its own native session
runtime and the normal OpenClaw provider transport is the wrong abstraction:

- a native coding-agent server that owns threads and compaction
- a local CLI or daemon that must stream native plan/reasoning/tool events
- a model runtime that needs its own resume id in addition to the OpenClaw
  session transcript

Do **not** register a harness just to add a new LLM API. For normal HTTP or
WebSocket model APIs, build a [provider plugin](/plugins/sdk-provider-plugins).

## Where each section moved

Every section of the single-page version now lives on this page or on one of the
eight child pages below. The anchors from the single-page version still resolve here.

### Core ownership contract

[Agent harness core ownership](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md) — What core prepares before `runAttempt`, and the tool-policy, auth-bootstrap, session-ownership, and request-transport contracts a harness can declare.

- <a id="what-core-still-owns"></a>[What core still owns](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#what-core-still-owns)
- <a id="native-tool-policy-enforcement"></a>[Native tool-policy enforcement](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#native-tool-policy-enforcement)
- <a id="harness-owned-auth-bootstrap"></a>[Harness-owned auth bootstrap](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#harness-owned-auth-bootstrap)
- <a id="bound-native-session-ownership"></a>[Bound native session ownership](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#bound-native-session-ownership)
- <a id="verified-setup-runtime-artifacts"></a>[Verified setup runtime artifacts](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#verified-setup-runtime-artifacts)
- <a id="request-transport-contract"></a>[Request-transport contract](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#request-transport-contract)
- <a id="per-turn-temporal-context"></a>[Per-turn temporal context](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/core-ownership.md#per-turn-temporal-context)

### Harness registration

[Register an agent harness](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/registration.md) — The `AgentHarnessV2` registration example, plus the optional isolated-completion and delegated-execution capabilities.

- <a id="register-a-harness"></a>[Register a harness](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/registration.md#register-a-harness)
- <a id="isolated-completion"></a>[Isolated completion](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/registration.md#isolated-completion)
- <a id="delegated-execution"></a>[Delegated execution](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/registration.md#delegated-execution)

### Harness selection and provider pairing

[Agent harness selection policy](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/selection-policy.md) — How OpenClaw picks a harness after provider and model resolution, and why a harness normally ships with a provider plugin.

- <a id="selection-policy"></a>[Selection policy](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/selection-policy.md#selection-policy)
- <a id="provider-plus-harness-pairing"></a>[Provider plus harness pairing](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/selection-policy.md#provider-plus-harness-pairing)

### Attempt runtime helpers

[Agent harness attempt runtime](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/attempt-runtime.md) — Guarded input injection, tool-result middleware, terminal outcome classification, live token usage, and agent-end side effects.

- <a id="guarded-active-run-injection"></a>[Guarded active-run injection](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/attempt-runtime.md#guarded-active-run-injection)
- <a id="tool-result-middleware"></a>[Tool-result middleware](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/attempt-runtime.md#tool-result-middleware)
- <a id="terminal-outcome-classification"></a>[Terminal outcome classification](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/attempt-runtime.md#terminal-outcome-classification)
- <a id="live-output-token-usage"></a>[Live output-token usage](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/attempt-runtime.md#live-output-token-usage)
- <a id="agent-end-side-effects"></a>[Agent-end side effects](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/attempt-runtime.md#agent-end-side-effects)

### User input and execution authority

[Agent harness user input and execution authority](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/user-input-and-execution.md) — Blocking user-input surfaces, host tool capabilities, exec reviewer outcomes, and paired-device command authority.

- <a id="user-input-and-tool-surfaces"></a>[User input and tool surfaces](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/user-input-and-execution.md#user-input-and-tool-surfaces)
- <a id="exec-reviewer-outcomes"></a>[Exec reviewer outcomes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/user-input-and-execution.md#exec-reviewer-outcomes)
- <a id="paired-device-execution"></a>[Paired-device execution](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/user-input-and-execution.md#paired-device-execution)

### Native inventories

[Agent harness native inventories](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/native-inventories.md) — Read-only native model rows and MCP tool catalogs reported from a harness's own runtime.

- <a id="native-model-inventory"></a>[Native model inventory](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/native-inventories.md#native-model-inventory)
- <a id="native-mcp-inventory"></a>[Native MCP inventory](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/native-inventories.md#native-mcp-inventory)

### Runtime configuration

[Agent harness runtime configuration](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/runtime-config.md) — Native Codex harness mode and strict provider, model, or per-agent runtime policy.

- <a id="native-codex-harness-mode"></a>[Native Codex harness mode](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/runtime-config.md#native-codex-harness-mode)
- <a id="runtime-strictness"></a>[Runtime strictness](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/runtime-config.md#runtime-strictness)

### Sessions and results

[Agent harness sessions and results](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/sessions-and-results.md) — Native session bindings and the transcript mirror, plus tool, media, terminal-outcome, and settled-turn results.

- <a id="native-sessions-and-transcript-mirror"></a>[Native sessions and transcript mirror](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/sessions-and-results.md#native-sessions-and-transcript-mirror)
- <a id="tool-and-media-results"></a>[Tool and media results](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/sessions-and-results.md#tool-and-media-results)
- <a id="terminal-tool-outcomes"></a>[Terminal tool outcomes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/sessions-and-results.md#terminal-tool-outcomes)
- <a id="settled-tool-finalization"></a>[Settled tool finalization](https://github.com/openclaw/openclaw/blob/main/docs/plugins/sdk-agent-harness/sessions-and-results.md#settled-tool-finalization)

## Current limitations

- The public import path is generic, but some attempt/result type aliases
  still carry legacy names for compatibility.
- Third-party harness installation is experimental. Prefer provider plugins
  until you need a native session runtime.
- Harness switching is supported across turns. Do not switch harnesses in the
  middle of a turn after native tools, approvals, assistant text, or message
  sends have started.

## Related

- [SDK Overview](/plugins/sdk-overview)
- [Runtime Helpers](/plugins/sdk-runtime)
- [Provider Plugins](/plugins/sdk-provider-plugins)
- [Codex Harness](/plugins/codex-harness)
- [Codex harness runtime](/plugins/codex-harness-runtime)
- [Copilot SDK harness](/plugins/copilot)
- [Model Providers](/concepts/model-providers)
