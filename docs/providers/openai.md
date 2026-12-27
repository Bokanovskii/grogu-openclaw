---
summary: "Use OpenAI via API keys or Codex subscription in OpenClaw"
read_when:
  - You want to use OpenAI models in OpenClaw
  - You want Codex subscription auth instead of API keys
  - You want Astra async tools, mid-turn steering, or cached reasoning changes
  - You need stricter GPT-5 agent execution behavior
title: "OpenAI"
---

OpenClaw uses one provider id, `openai`, for both direct API-key auth and
ChatGPT/Codex subscription auth. `openai/*` is the canonical model route.
For embedded agent turns with runtime policy unset or `auto`, OpenAI's route
facts decide whether OpenClaw may select the bundled Codex app-server runtime
implicitly. The `openai/*` prefix alone does not select a runtime.

- **Agent models** - `openai/*` through the runtime selected by explicit
  `agentRuntime` config or OpenAI's implicit route policy. Sign in with Codex
  auth for ChatGPT/Codex subscription use, or configure an API-key auth
  profile when you want key-based billing.
- **Non-agent OpenAI APIs** - direct OpenAI Platform access, billed per use,
  through `OPENAI_API_KEY` or an `openai` API-key auth profile.
- **Legacy config** - `codex/*` and `openai-codex/*` refs are repaired to
  `openai/*` plus model-scoped `agentRuntime.id: "codex"` by
  `openclaw doctor --fix`.

OpenAI explicitly supports subscription OAuth usage in external tools and
workflows like OpenClaw.

This page is an index. OpenAI is documented on nine pages, one per reader
job. Open the page that matches your task.

| Page                                                                                                                  | Read it when                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| [OpenAI setup](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md)                         | You are connecting an account: the API-key and Codex subscription paths, route summaries, OAuth recovery, and the long-context opt-in. |
| [OpenAI authentication](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/authentication.md)       | Choose Codex login, an API key, or SIWC based on model access, plugins, usage tracking, and permissions.                               |
| [OpenAI models](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md)                       | You are choosing a model ref: the quick-choice table, GPT-6 Astra, Sol, Luna, and the GPT-5.6 tiers.                                   |
| [OpenAI runtimes and Codex auth](/providers/openai/runtimes)                                                          | You need to know which runtime runs an `openai/*` turn, and how native Codex resolves its account.                                     |
| [OpenAI coverage and cost](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/coverage-and-cost.md) | You want the capability matrix, memory embeddings, or how subscription quota and Platform billing are reported.                        |
| [OpenAI image generation](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/image-and-video.md)    | You are generating or editing images through the bundled `openai` plugin.                                                              |
| [OpenAI voice and speech](/providers/openai/voice-and-speech)                                                         | You are configuring text-to-speech, transcription, or realtime voice, including per-route auth order.                                  |
| [Azure OpenAI endpoints](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md)               | You are pointing the bundled `openai` provider at an Azure OpenAI resource.                                                            |
| [OpenAI advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md)     | You are tuning prompt contribution, transport, Fast mode, compaction, strict-agentic mode, or proxy compat.                            |

## Where each section moved

Every anchor the single-page version published still resolves here, so an
existing link such as `/providers/openai#implicit-agent-runtime` keeps
working. Each entry points at the page that now holds the content.

**[OpenAI setup](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md)**

- <a id="getting-started" />[Getting started](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#getting-started)
- <a id="route-summary" />[Route summary](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#route-summary)
- <a id="config-example" />[Config example](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#config-example)
- <a id="route-summary-1" /><a id="route-summary-2" />[Route summary](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#route-summary-2)
- <a id="config-example-1" /><a id="config-example-2" />[Config example](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#config-example-2)
- <a id="check-and-recover-codex-oauth-routing" />[Check and recover Codex OAuth routing](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#check-and-recover-codex-oauth-routing)
- <a id="status-indicator" />[Status indicator](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#status-indicator)
- <a id="doctor-warning" />[Doctor warning](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#doctor-warning)
- <a id="context-window-defaults-and-long-context-opt-in" />[Context window defaults and long-context opt-in](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#context-window-defaults-and-long-context-opt-in)
- <a id="embedded-openclaw-translation" />[Embedded OpenClaw translation](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#embedded-openclaw-translation)
- <a id="native-codex-translation" />[Native Codex translation](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#native-codex-translation)
- <a id="catalog-recovery" />[Catalog recovery](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#catalog-recovery)
- <a id="api-key-openai-platform" />[API key (OpenAI Platform)](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#api-key-openai-platform)
- <a id="get-your-api-key" />[Get your API key](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#get-your-api-key)
- <a id="run-onboarding" />[Run onboarding](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#run-onboarding)
- <a id="verify-the-model-is-available" />[Verify the model is available](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#verify-the-model-is-available)
- <a id="codex-subscription" />[Codex subscription](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#codex-subscription)
- <a id="run-codex-oauth" />[Run Codex OAuth](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#run-codex-oauth)
- <a id="use-the-canonical-openai-model-route" />[Use the canonical OpenAI model route](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#use-the-canonical-openai-model-route)
- <a id="verify-codex-auth-is-available" />[Verify Codex auth is available](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/setup.md#verify-codex-auth-is-available)

**[OpenAI models](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md)**

- <a id="quick-choice" />[Quick choice](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md#quick-choice)
- <a id="retired-subscription-model-references" />[Retired subscription model references](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md#retired-subscription-model-references)
- <a id="gpt-6-astra" />[GPT-6 Astra](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md#gpt-6-astra)
- <a id="async-tools%2C-steering%2C-and-reasoning-changes" /><a id="async-tools-steering-and-reasoning-changes" />[Async tools, steering, and reasoning changes](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md#async-tools-steering-and-reasoning-changes)
- <a id="gpt-5.6-limited-preview" /><a id="gpt-5-6-limited-preview" />[GPT-5.6 limited preview](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/models.md#gpt-5-6-limited-preview)

**[OpenAI runtimes and Codex auth](/providers/openai/runtimes)**

- <a id="naming-map" />[Naming map](/providers/openai/runtimes#naming-map)
- <a id="implicit-agent-runtime" />[Implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime)
- <a id="native-codex-app-server-auth" />[Native Codex app-server auth](/providers/openai/runtimes#native-codex-app-server-auth)

**[OpenAI coverage and cost](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/coverage-and-cost.md)**

- <a id="usage-and-cost-tracking" />[Usage and cost tracking](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/coverage-and-cost.md#usage-and-cost-tracking)
- <a id="openclaw-feature-coverage" />[OpenClaw feature coverage](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/coverage-and-cost.md#openclaw-feature-coverage)
- <a id="memory-embeddings" />[Memory embeddings](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/coverage-and-cost.md#memory-embeddings)

**[OpenAI image generation](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/image-and-video.md)**

- <a id="image-generation" />[Image generation](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/image-and-video.md#image-generation)
- <a id="video-generation" />[Supported video providers](https://github.com/openclaw/openclaw/blob/main/docs/tools/video-generation.md)

**[OpenAI voice and speech](/providers/openai/voice-and-speech)**

- <a id="voice-and-speech" />[Voice and speech](/providers/openai/voice-and-speech#voice-and-speech)
- <a id="gateway-controlled-realtime-call-cleanup" />[Gateway-controlled Realtime call cleanup](/providers/openai/voice-and-speech#gateway-controlled-realtime-call-cleanup)
- <a id="ga-realtime-browser-authentication" />[GA Realtime browser authentication](/providers/openai/voice-and-speech#ga-realtime-browser-authentication)
- <a id="released-gpt-live-browser-and-gateway-relay-authentication" />[Released GPT-Live browser and Gateway relay authentication](/providers/openai/voice-and-speech#released-gpt-live-browser-and-gateway-relay-authentication)
- <a id="unlisted-and-private-realtime-transport-paths" />[Unlisted and private realtime transport paths](/providers/openai/voice-and-speech#unlisted-and-private-realtime-transport-paths)
- <a id="speech-synthesis-tts" />[Speech synthesis (TTS)](/providers/openai/voice-and-speech#speech-synthesis-tts)
- <a id="speech-to-text" />[Speech-to-text](/providers/openai/voice-and-speech#speech-to-text)
- <a id="realtime-transcription" />[Realtime transcription](/providers/openai/voice-and-speech#realtime-transcription)
- <a id="realtime-voice" />[Realtime voice](/providers/openai/voice-and-speech#realtime-voice)

**[Azure OpenAI endpoints](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md)**

- <a id="azure-openai-endpoints" />[Azure OpenAI endpoints](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md#azure-openai-endpoints)
- <a id="configuration" />[Configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md#configuration)
- <a id="api-version" />[API version](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md#api-version)
- <a id="model-names-are-deployment-names" />[Model names are deployment names](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md#model-names-are-deployment-names)
- <a id="regional-availability" />[Regional availability](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md#regional-availability)
- <a id="parameter-differences" />[Parameter differences](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/azure.md#parameter-differences)

**[OpenAI advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md)**

- <a id="gpt-5-prompt-contribution" />[GPT-5 prompt contribution](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#gpt-5-prompt-contribution)
- <a id="advanced-configuration" />[Advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#advanced-configuration)
- <a id="config" />[Config](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#config)
- <a id="cli" />[CLI](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#cli)
- <a id="transport-websocket-vs-sse" />[Transport (WebSocket vs SSE)](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#transport-websocket-vs-sse)
- <a id="fast-mode" />[Fast mode](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#fast-mode)
- <a id="openai-api-fast-mode-with-service-tier" />[OpenAI API Fast mode with service_tier](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#openai-api-fast-mode-with-service-tier)
- <a id="server-side-compaction-responses-api" />[Server-side compaction (Responses API)](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#server-side-compaction-responses-api)
- <a id="enable-explicitly" />[Enable explicitly](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#enable-explicitly)
- <a id="custom-threshold" />[Custom threshold](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#custom-threshold)
- <a id="disable" />[Disable](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#disable)
- <a id="strict-agentic-gpt-mode" />[Strict-agentic GPT mode](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#strict-agentic-gpt-mode)
- <a id="native-vs-openai-compatible-routes" />[Native vs OpenAI-compatible routes](https://github.com/openclaw/openclaw/blob/main/docs/providers/openai/advanced.md#native-vs-openai-compatible-routes)

## Related

For hosted execution, file handling, and connected tools in chat, see the
[Agents API guide](https://github.com/openclaw/openclaw/blob/main/docs/plugins/agentsapi.md).

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Image generation" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/image-generation.md" icon="image">
    Shared image tool parameters and provider selection.
  </Card>
  <Card title="Video generation" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/video-generation.md" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="OAuth and auth" href="/gateway/authentication" icon="key">
    Auth details and credential reuse rules.
  </Card>
</CardGroup>
