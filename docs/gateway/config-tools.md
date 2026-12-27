---
summary: "Tools config (policy, experimental toggles, provider-backed tools) and custom provider/base-URL setup"
read_when:
  - Configuring `tools.*` policy, allowlists, or experimental features
  - Registering custom providers or overriding base URLs
  - Setting up OpenAI-compatible self-hosted endpoints
title: "Configuration — tools and custom providers"
sidebarTitle: "Tools and custom providers"
---

`tools.*` config keys and custom provider / base-URL setup. For agents, channels, and other top-level config keys, see [Configuration reference](/gateway/configuration-reference).

## What each page covers

- [Configuration — tool policy](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md) — tool profiles, tool groups, the sandbox tool gate, `tools.codeMode`, and the `allow`/`deny`, `byProvider`, `toolsBySender`, and `elevated` layers.
- [Configuration — GitHub identity for agent tools](/gateway/config-tools/github-identity) — `tools.github`: the shared managed `gh` identity, token refresh, and the execution boundaries that receive it.
- [Configuration — built-in tool settings](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md) — `tools.exec`, `tools.loopDetection`, `tools.web`, `tools.media`, and `tools.updatePlan`.
- [Configuration — cross-agent, session, and subagent tools](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md) — `tools.agentToAgent`, `tools.sessions` visibility, `tools.sessions_spawn` attachments, and `agents.defaults.subagents`.
- [Configuration — custom providers and base URLs](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md) — `models.providers` registration, base-URL trust, and the provider field reference.
- [Configuration — provider examples](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md) — worked configurations for Cerebras, Kimi, llama.cpp, LM Studio, MiniMax, Moonshot, OpenCode, Synthetic, and Z.AI.

## Where each section moved

Every heading this page used to publish keeps its anchor here, so an existing
link such as `/gateway/config-tools#tools-agenttoagent` still resolves. Each
entry points at the page that now holds the content.

- <a id="tools" />[Tools](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md)
- <a id="tool-profiles" />[Tool profiles](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tool-profiles)
- <a id="tool-groups" />[Tool groups](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tool-groups)
- <a id="mcp-and-plugin-tools-inside-sandbox-tool-policy" />[MCP and plugin tools inside sandbox tool policy](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#mcp-and-plugin-tools-inside-sandbox-tool-policy)
- <a id="tools.codemode" /><a id="tools-codemode" />[`tools.codeMode`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tools.codemode)
- <a id="tools.allow-%2F-tools.deny" /><a id="tools-allow-/-tools-deny" />[`tools.allow` / `tools.deny`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tools.allow-%2F-tools.deny)
- <a id="tools.byprovider" /><a id="tools-byprovider" />[`tools.byProvider`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tools.byprovider)
- <a id="tools.toolsbysender" /><a id="tools-toolsbysender" />[`tools.toolsBySender`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tools.toolsbysender)
- <a id="tools.elevated" /><a id="tools-elevated" />[`tools.elevated`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/tool-policy.md#tools.elevated)
- <a id="tools.github" /><a id="tools-github" />[`tools.github`](/gateway/config-tools/github-identity#tools.github)
- <a id="tools.exec" /><a id="tools-exec" />[`tools.exec`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md#tools.exec)
- <a id="tools.loopdetection" /><a id="tools-loopdetection" />[`tools.loopDetection`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md#tools.loopdetection)
- <a id="tools.web" /><a id="tools-web" />[`tools.web`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md#tools.web)
- <a id="tools.media" /><a id="tools-media" />[`tools.media`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md#tools.media)
- <a id="media-model-entry-fields" />[Media model entry fields](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md#media-model-entry-fields)
- <a id="toolsupdateplan" /><a id="tools.updateplan" /><a id="tools-updateplan" />[`tools.updatePlan`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/built-in-tools.md#tools.updateplan)
- <a id="tools.agenttoagent" /><a id="tools-agenttoagent" />[`tools.agentToAgent`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md#tools.agenttoagent)
- <a id="tools.sessions" /><a id="tools-sessions" />[`tools.sessions`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md#tools.sessions)
- <a id="visibility-scopes" />[Visibility scopes](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md#visibility-scopes)
- <a id="tools.sessions_spawn" /><a id="tools-sessions_spawn" />[`tools.sessions_spawn`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md#tools.sessions_spawn)
- <a id="attachment-notes" />[Attachment notes](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md#attachment-notes)
- <a id="agents.defaults.subagents" /><a id="agents-defaults-subagents" />[`agents.defaults.subagents`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/sessions-and-subagents.md#agents.defaults.subagents)
- <a id="custom-providers-and-base-urls" />[Custom providers and base URLs](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#custom-providers-and-base-urls)
- <a id="auth-and-merge-precedence" />[Auth and merge precedence](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#auth-and-merge-precedence)
- <a id="provider-field-details" />[Provider field details](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#provider-field-details)
- <a id="top-level-catalog" />[Top-level catalog](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#top-level-catalog)
- <a id="provider-connection-and-auth" />[Provider connection and auth](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#provider-connection-and-auth)
- <a id="request-transport-overrides" />[Request transport overrides](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#request-transport-overrides)
- <a id="model-catalog-entries" />[Model catalog entries](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#model-catalog-entries)
- <a id="custom-provider-capability-declarations" />[Custom provider capability declarations](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#custom-provider-capability-declarations)
- <a id="amazon-bedrock-discovery" />[Amazon Bedrock discovery](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/custom-providers.md#amazon-bedrock-discovery)
- <a id="provider-examples" />[Provider examples](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#provider-examples)
- <a id="cerebras-glm-4-7-gpt-oss" />[Cerebras (GLM 4.7 / GPT OSS)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#cerebras-glm-4-7-gpt-oss)
- <a id="kimi-coding" />[Kimi Coding](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#kimi-coding)
- <a id="local-models-llama-cpp-llama-server" />[Local models (llama.cpp / llama-server)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#local-models-llama-cpp-llama-server)
- <a id="local-models-lm-studio" />[Local models (LM Studio)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#local-models-lm-studio)
- <a id="minimax-m3-direct" />[MiniMax M3 (direct)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#minimax-m3-direct)
- <a id="moonshot-ai-kimi" />[Moonshot AI (Kimi)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#moonshot-ai-kimi)
- <a id="opencode" />[OpenCode](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#opencode)
- <a id="synthetic-anthropic-compatible" />[Synthetic (Anthropic-compatible)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#synthetic-anthropic-compatible)
- <a id="z-ai-glm-4-7" />[Z.AI (GLM-4.7)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/config-tools/provider-examples.md#z-ai-glm-4-7)

## Related

- [Configuration — agents](/gateway/config-agents)
- [Configuration — channels](/gateway/config-channels)
- [Configuration reference](/gateway/configuration-reference) — other top-level keys
- [Tools and plugins](https://github.com/openclaw/openclaw/blob/main/docs/tools/index.md)
