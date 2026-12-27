---
summary: "Run OpenClaw with Ollama (cloud and local models)"
read_when:
  - You want to run OpenClaw with cloud or local models via Ollama
  - You need Ollama setup and configuration guidance
  - You want Ollama vision models for image understanding
title: "Ollama"
---

OpenClaw talks to Ollama's native API (`/api/chat`), not the OpenAI-compatible
`/v1` endpoint. Three setups are supported:

| Setup         | What it uses                                                                     |
| ------------- | -------------------------------------------------------------------------------- |
| Cloud + Local | A reachable Ollama host, serving local models and (if signed in) `:cloud` models |
| Local only    | A reachable Ollama host, local models only                                       |
| Ollama Cloud  | `https://ollama.com` directly through the `ollama-cloud` provider, no daemon     |

Hosted-only access is its own **Ollama Cloud** setup choice; see
[Ollama Cloud](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama-cloud.md). Its `ollama-cloud/<model>` refs keep
cloud routing separate from the local `ollama` provider.

<Warning>
Do not use the `/v1` OpenAI-compatible URL (`http://host:11434/v1`). It breaks tool calling and models can emit raw tool-call JSON as plain text. Use the native URL: `baseUrl: "http://host:11434"` (no `/v1`).
</Warning>

The canonical config key is `baseUrl`. `baseURL` is also accepted for
OpenAI-SDK-style examples, but new config should use `baseUrl`.

This page is an index. Ollama is documented on nine pages, one per reader
job. Open the page that matches your task.

| Page                                                                                                                        | Read it when                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [Ollama setup](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md)                               | You are connecting an account: auth rules per host type, onboarding and manual setup, and the hybrid cloud-plus-local flow. |
| [Ollama model discovery](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/model-discovery.md)           | You want to know how models are found: the implicit-discovery table, capability detection, and smoke-test checks.           |
| [Ollama node-local inference](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/node-local-inference.md) | You are running models on a paired node: setup steps, model filtering, and direct verification commands.                    |
| [Ollama vision and image description](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/vision.md)       | You are describing or understanding images through a local or hosted Ollama vision model.                                   |
| [Ollama configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/configuration.md)               | You are writing the provider entry: implicit discovery, an explicit model list, or a custom base URL.                       |
| [Ollama config recipes](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md)                    | You want a working config to copy: per-scenario recipes, model selection, and quick verification.                           |
| [Ollama Web Search](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/web-search.md)                     | You are using Ollama as the `web_search` provider: host, auth, and requirement rules.                                       |
| [Ollama advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md)           | You are tuning behavior: context windows, thinking control, reasoning, costs, embeddings, and streaming.                    |
| [Ollama troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md)           | Something is broken: detection, connection, tool-JSON, garbled output, timeouts, and WSL2 crash loops.                      |

## Where each section moved

Every anchor the single-page version published still resolves here, so an
existing link such as `/providers/ollama#node-local-inference` keeps working.
Each entry points at the page that now holds the content.

**[Ollama setup](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md)**

- <a id="auth-rules" />[Auth rules](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#auth-rules)
- <a id="getting-started" />[Getting started](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#getting-started)
- <a id="cloud-models-through-a-local-host" />[Cloud models through a local host](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#cloud-models-through-a-local-host)
- <a id="local-and-lan-hosts" />[Local and LAN hosts](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#local-and-lan-hosts)
- <a id="remote-and-ollama-cloud-hosts" />[Remote and Ollama Cloud hosts](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#remote-and-ollama-cloud-hosts)
- <a id="custom-provider-ids" />[Custom provider ids](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#custom-provider-ids)
- <a id="auth-profiles" />[Auth profiles](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#auth-profiles)
- <a id="memory-embedding-scope" />[Memory embedding scope](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#memory-embedding-scope)
- <a id="onboarding-recommended" />[Onboarding (recommended)](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#onboarding-recommended)
- <a id="run-onboarding" />[Run onboarding](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#run-onboarding)
- <a id="select-a-model" />[Select a model](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#select-a-model)
- <a id="verify" />[Verify](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#verify)
- <a id="manual-setup" />[Manual setup](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#manual-setup)
- <a id="install-and-start-ollama" />[Install and start Ollama](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#install-and-start-ollama)
- <a id="set-a-credential" />[Set a credential](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#set-a-credential)
- <a id="select-the-model" />[Select the model](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/setup.md#select-the-model)

**[Ollama model discovery](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/model-discovery.md)**

- <a id="model-discovery-(implicit-provider)" /><a id="model-discovery-implicit-provider" />[Model discovery (implicit provider)](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/model-discovery.md#model-discovery-implicit-provider)
- <a id="smoke-tests" />[Smoke tests](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/model-discovery.md#smoke-tests)

**[Ollama node-local inference](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/node-local-inference.md)**

- <a id="node-local-inference" />[Node-local inference](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/node-local-inference.md#node-local-inference)
- <a id="start-ollama-on-the-node" />[Start Ollama on the node](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/node-local-inference.md#start-ollama-on-the-node)
- <a id="connect-the-node-host" />[Connect the node host](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/node-local-inference.md#connect-the-node-host)
- <a id="use-it-from-an-agent" />[Use it from an agent](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/node-local-inference.md#use-it-from-an-agent)

**[Ollama vision and image description](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/vision.md)**

- <a id="vision-and-image-description" />[Vision and image description](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/vision.md#vision-and-image-description)

**[Ollama configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/configuration.md)**

- <a id="configuration" />[Configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/configuration.md#configuration)
- <a id="basic-implicit-discovery" />[Basic (implicit discovery)](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/configuration.md#basic-implicit-discovery)
- <a id="explicit-manual-models" />[Explicit (manual models)](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/configuration.md#explicit-manual-models)
- <a id="custom-base-url" />[Custom base URL](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/configuration.md#custom-base-url)

**[Ollama config recipes](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md)**

- <a id="common-recipes" />[Common recipes](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#common-recipes)
- <a id="model-selection" />[Model selection](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#model-selection)
- <a id="quick-verification" />[Quick verification](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#quick-verification)
- <a id="local-model-with-auto-discovery" />[Local model with auto-discovery](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#local-model-with-auto-discovery)
- <a id="lan-ollama-host-with-manual-models" />[LAN Ollama host with manual models](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#lan-ollama-host-with-manual-models)
- <a id="ollama-cloud-only" />[Ollama Cloud only](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#ollama-cloud-only)
- <a id="cloud-plus-local-through-a-signed-in-daemon" />[Cloud plus local through a signed-in daemon](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#cloud-plus-local-through-a-signed-in-daemon)
- <a id="multiple-ollama-hosts" />[Multiple Ollama hosts](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#multiple-ollama-hosts)
- <a id="small-local-model-profile" />[Small local model profile](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/recipes.md#small-local-model-profile)

**[Ollama Web Search](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/web-search.md)**

- <a id="ollama-web-search" />[Ollama Web Search](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/web-search.md#ollama-web-search)

**[Ollama advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md)**

- <a id="advanced-configuration" />[Advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#advanced-configuration)
- <a id="legacy-openai-compatible-mode" />[Legacy OpenAI-compatible mode](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#legacy-openai-compatible-mode)
- <a id="context-windows" />[Context windows](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#context-windows)
- <a id="thinking-control" />[Thinking control](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#thinking-control)
- <a id="reasoning-models" />[Reasoning models](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#reasoning-models)
- <a id="model-costs" />[Model costs](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#model-costs)
- <a id="memory-embeddings" />[Memory embeddings](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#memory-embeddings)
- <a id="streaming-configuration" />[Streaming configuration](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/advanced.md#streaming-configuration)

**[Ollama troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md)**

- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#troubleshooting)
- <a id="wsl2-crash-loop-repeated-reboots" />[WSL2 crash loop (repeated reboots)](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#wsl2-crash-loop-repeated-reboots)
- <a id="ollama-not-detected" />[Ollama not detected](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#ollama-not-detected)
- <a id="no-models-available" />[No models available](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#no-models-available)
- <a id="connection-refused" />[Connection refused](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#connection-refused)
- <a id="remote-host-works-with-curl-but-not-openclaw" />[Remote host works with curl but not OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#remote-host-works-with-curl-but-not-openclaw)
- <a id="model-outputs-tool-json-as-text" />[Model outputs tool JSON as text](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#model-outputs-tool-json-as-text)
- <a id="kimi-or-glm-returns-garbled-symbols" />[Kimi or GLM returns garbled symbols](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#kimi-or-glm-returns-garbled-symbols)
- <a id="cold-local-model-times-out" />[Cold local model times out](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#cold-local-model-times-out)
- <a id="large-context-model-is-too-slow-or-runs-out-of-memory" />[Large-context model is too slow or runs out of memory](https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama/troubleshooting.md#large-context-model-is-too-slow-or-runs-out-of-memory)

## Related

<CardGroup cols={2}>
  <Card title="Ollama Cloud" href="https://github.com/openclaw/openclaw/blob/main/docs/providers/ollama-cloud.md" icon="cloud">
    Cloud-only setup with the dedicated `ollama-cloud` provider.
  </Card>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Overview of all providers, model refs, and failover behavior.
  </Card>
  <Card title="Model selection" href="/concepts/models" icon="brain">
    How to choose and configure models.
  </Card>
  <Card title="Ollama Web Search" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/ollama-search.md" icon="magnifying-glass">
    Full setup and behavior details for Ollama-powered web search.
  </Card>
  <Card title="LM Studio" href="/providers/lmstudio" icon="desktop">
    Another local runner for GGUF or MLX models, as a GUI app or a headless server.
  </Card>
  <Card title="Memory LanceDB" href="https://github.com/openclaw/openclaw/blob/main/docs/plugins/memory-lancedb.md" icon="database">
    Long-term memory in LanceDB, with local Ollama-compatible embeddings.
  </Card>
  <Card title="Configuration" href="/gateway/configuration" icon="gear">
    Full config reference.
  </Card>
</CardGroup>
