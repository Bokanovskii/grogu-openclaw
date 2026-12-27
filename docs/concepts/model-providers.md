---
summary: "Index of the model provider reference: quick rules, Control UI and keys, bundled provider plugins, and custom providers"
read_when:
  - You need a provider-by-provider model setup reference
  - You want example configs or CLI onboarding commands for model providers
title: "Model providers"
sidebarTitle: "Model providers"
---

Reference for **LLM/model providers** (not chat channels like WhatsApp/Telegram). For model selection rules, see [Models](/concepts/models).

This page is an index. The provider reference is documented on four pages, one
per reader job. Open the page that matches your task.

| Page                                                                                                                                    | Read it when                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [Quick rules](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/quick-rules.md)                              | You need model refs, CLI helpers, or the rules that decide your primary model and OpenAI runtime.                   |
| [Control UI and API keys](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/control-ui-and-keys.md)          | You are configuring providers from Settings -> Models, or setting up multiple API keys and rotation.                |
| [Official provider plugins](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md)  | You are setting up a bundled provider, or need its id, auth env, example model, and quirks.                         |
| [Custom providers and local runtimes](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md) | You are configuring a provider through `models.providers`, a custom base URL, a proxy, or a local inference server. |

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as `/concepts/model-providers#byteplus-international` still resolves.
Each entry points at the page that now holds the content.

- <a id="quick-rules" />[Quick rules](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/quick-rules.md#quick-rules)
- <a id="model-refs-and-cli-helpers" />[Model refs and CLI helpers](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/quick-rules.md#model-refs-and-cli-helpers)
- <a id="adding-provider-auth-does-not-change-your-primary-model" />[Adding provider auth does not change your primary model](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/quick-rules.md#adding-provider-auth-does-not-change-your-primary-model)
- <a id="openai-provider-runtime-split" />[OpenAI provider/runtime split](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/quick-rules.md#openai-provider-runtime-split)
- <a id="cli-runtimes" />[CLI runtimes](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/quick-rules.md#cli-runtimes)
- <a id="configure-providers-in-the-control-ui" />[Configure providers in the Control UI](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/control-ui-and-keys.md#configure-providers-in-the-control-ui)
- <a id="plugin-owned-provider-behavior" />[Plugin-owned provider behavior](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/control-ui-and-keys.md#plugin-owned-provider-behavior)
- <a id="api-key-rotation" />[API key rotation](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/control-ui-and-keys.md#api-key-rotation)
- <a id="key-sources-and-priority" />[Key sources and priority](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/control-ui-and-keys.md#key-sources-and-priority)
- <a id="when-rotation-kicks-in" />[When rotation kicks in](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/control-ui-and-keys.md#when-rotation-kicks-in)
- <a id="official-provider-plugins" />[Official provider plugins](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#official-provider-plugins)
- <a id="openai" />[OpenAI](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#openai)
- <a id="anthropic" />[Anthropic](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#anthropic)
- <a id="openai-chatgpt%2Fcodex-oauth" /><a id="openai-chatgpt/codex-oauth" />[OpenAI ChatGPT/Codex OAuth](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#openai-chatgpt/codex-oauth)
- <a id="other-subscription-style-hosted-options" />[Other subscription-style hosted options](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#other-subscription-style-hosted-options)
- <a id="opencode" />[OpenCode](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#opencode)
- <a id="google-gemini-(api-key)" /><a id="google-gemini-api-key" />[Google Gemini (API key)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#google-gemini-api-key)
- <a id="google-vertex-and-gemini-cli-runtime" />[Google Vertex and Gemini CLI runtime](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#google-vertex-and-gemini-cli-runtime)
- <a id="z.ai-(glm)" /><a id="z-ai-glm" />[Z.AI (GLM)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#z-ai-glm)
- <a id="vercel-ai-gateway" />[Vercel AI Gateway](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#vercel-ai-gateway)
- <a id="other-bundled-provider-plugins" />[Other bundled provider plugins](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#other-bundled-provider-plugins)
- <a id="quirks-worth-knowing" />[Quirks worth knowing](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#quirks-worth-knowing)
- <a id="openrouter" />[OpenRouter](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#openrouter)
- <a id="kilo-gateway" />[Kilo Gateway](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#kilo-gateway)
- <a id="minimax-1" />[MiniMax (quirks)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#minimax)
- <a id="nvidia" />[NVIDIA](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#nvidia)
- <a id="xai" />[xAI](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/official-provider-plugins.md#xai)
- <a id="providers-via-models.providers-(custom%2Fbase-url)" /><a id="providers-via-models-providers-custom/base-url" />[Providers via `models.providers` (custom/base URL)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#providers-via-models-providers-custom/base-url)
- <a id="moonshot-ai-(kimi)" /><a id="moonshot-ai-kimi" />[Moonshot AI (Kimi)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#moonshot-ai-kimi)
- <a id="kimi-coding" />[Kimi Coding](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#kimi-coding)
- <a id="volcano-engine-(doubao)" /><a id="volcano-engine-doubao" />[Volcano Engine (Doubao)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#volcano-engine-doubao)
- <a id="standard-models" />[Standard models (Volcano Engine)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#standard-models)
- <a id="coding-models-volcengine-plan" />[Coding models (volcengine-plan)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#coding-models-volcengine-plan)
- <a id="byteplus-(international)" /><a id="byteplus-international" />[BytePlus (International)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#byteplus-international)
- <a id="standard-models-2" />[Standard models (BytePlus)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#standard-models-2)
- <a id="coding-models-byteplus-plan" />[Coding models (byteplus-plan)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#coding-models-byteplus-plan)
- <a id="synthetic" />[Synthetic](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#synthetic)
- <a id="minimax" />[MiniMax](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#minimax)
- <a id="llama.cpp" /><a id="llama-cpp" />[llama.cpp](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#llama-cpp)
- <a id="llmman" />[llmman](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#llmman)
- <a id="lm-studio" />[LM Studio](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#lm-studio)
- <a id="ollama" />[Ollama](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#ollama)
- <a id="vllm" />[vLLM](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#vllm)
- <a id="sglang" />[SGLang](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#sglang)
- <a id="local-proxies-(lm-studio%2C-vllm%2C-litellm%2C-etc.)" /><a id="local-proxies-lm-studio-vllm-litellm-etc" />[Local proxies (LM Studio, vLLM, LiteLLM, etc.)](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#local-proxies-lm-studio-vllm-litellm-etc)
- <a id="default-optional-fields" />[Default optional fields](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#default-optional-fields)
- <a id="proxy-route-shaping-rules" />[Proxy-route shaping rules](https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md#proxy-route-shaping-rules)

## CLI examples

```bash
openclaw onboard --auth-choice opencode-zen
openclaw models set opencode/claude-opus-4-6
openclaw models list
```

See also: [Configuration](/gateway/configuration) for full configuration examples.

## Related

- [Configuration reference](/gateway/config-agents#agent-defaults) - model config keys
- [Model failover](/concepts/model-failover) - fallback chains and retry behavior
- [Models](/concepts/models) - model configuration and aliases
- [Providers](https://github.com/openclaw/openclaw/blob/main/docs/providers/index.md) - per-provider setup guides
- [Agent harness plugins](/plugins/sdk-agent-harness) - SDK surface for plugins that replace the embedded agent executor
- [`openclaw models`](/cli/models) - list, select, and authenticate providers from the CLI
