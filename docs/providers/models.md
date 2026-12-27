---
summary: "Model providers (LLMs) supported by OpenClaw"
read_when:
  - You want to choose a model provider
  - You want quick setup examples for LLM auth + model selection
title: "Model provider quickstart"
---

Pick a provider, authenticate, then set the default model as `provider/model`.

## Quick start (two steps)

1. Authenticate with the provider (usually via `openclaw onboard`).
2. Set the default model:

```json5
{
  agents: { defaults: { model: { primary: "anthropic/claude-opus-4-6" } } },
}
```

## Supported providers (starter set)

- [Alibaba Model Studio](https://github.com/openclaw/openclaw/blob/main/docs/providers/alibaba.md)
- [Amazon Bedrock](https://github.com/openclaw/openclaw/blob/main/docs/providers/bedrock.md)
- [Anthropic (API + Claude CLI)](https://github.com/openclaw/openclaw/blob/main/docs/providers/anthropic.md)
- [Baseten (Inkling + Model APIs)](https://github.com/openclaw/openclaw/blob/main/docs/providers/baseten.md)
- [BytePlus (International)](/concepts/model-providers#byteplus-international)
- [Chutes](https://github.com/openclaw/openclaw/blob/main/docs/providers/chutes.md)
- [Cloudflare AI Gateway](https://github.com/openclaw/openclaw/blob/main/docs/providers/cloudflare-ai-gateway.md)
- [Cohere](https://github.com/openclaw/openclaw/blob/main/docs/providers/cohere.md)
- [ComfyUI](https://github.com/openclaw/openclaw/blob/main/docs/providers/comfy.md)
- [DeepInfra](https://github.com/openclaw/openclaw/blob/main/docs/providers/deepinfra.md)
- [fal](https://github.com/openclaw/openclaw/blob/main/docs/providers/fal.md)
- [Fireworks](https://github.com/openclaw/openclaw/blob/main/docs/providers/fireworks.md)
- [Kie AI](https://github.com/openclaw/openclaw/blob/main/docs/providers/kie.md)
- [MiniMax](https://github.com/openclaw/openclaw/blob/main/docs/providers/minimax.md)
- [Mistral](https://github.com/openclaw/openclaw/blob/main/docs/providers/mistral.md)
- [Moonshot AI (Kimi + Kimi Coding)](https://github.com/openclaw/openclaw/blob/main/docs/providers/moonshot.md)
- [NovitaAI](https://github.com/openclaw/openclaw/blob/main/docs/providers/novita.md)
- [OpenAI (API + Codex)](/providers/openai)
- [OpenCode (Zen + Go)](https://github.com/openclaw/openclaw/blob/main/docs/providers/opencode.md)
- [OpenRouter](https://github.com/openclaw/openclaw/blob/main/docs/providers/openrouter.md)
- [Qianfan](https://github.com/openclaw/openclaw/blob/main/docs/providers/qianfan.md)
- [Qwen](https://github.com/openclaw/openclaw/blob/main/docs/providers/qwen.md)
- [Runway](https://github.com/openclaw/openclaw/blob/main/docs/providers/runway.md)
- [StepFun](https://github.com/openclaw/openclaw/blob/main/docs/providers/stepfun.md)
- [Synthetic](https://github.com/openclaw/openclaw/blob/main/docs/providers/synthetic.md)
- [Telnyx (AI inference)](https://github.com/openclaw/openclaw/blob/main/docs/providers/telnyx.md)
- [Venice (Venice AI)](https://github.com/openclaw/openclaw/blob/main/docs/providers/venice.md)
- [Vercel AI Gateway](https://github.com/openclaw/openclaw/blob/main/docs/providers/vercel-ai-gateway.md)
- [xAI](https://github.com/openclaw/openclaw/blob/main/docs/providers/xai.md)
- [Z.AI (GLM)](https://github.com/openclaw/openclaw/blob/main/docs/providers/zai.md)

For the full provider catalog and advanced configuration, see
[Provider directory](https://github.com/openclaw/openclaw/blob/main/docs/providers/index.md) and [Model providers](/concepts/model-providers).

<a id="additional-bundled-provider-variants" />

## Additional provider variants

- `anthropic-vertex` - install `@openclaw/anthropic-vertex-provider` for implicit Anthropic on Google Vertex support. That support applies when Vertex credentials are available. There is no separate onboarding auth choice.
- `copilot-proxy` - local VS Code Copilot Proxy bridge. Use `openclaw onboard --auth-choice copilot-proxy`.
- `google-gemini-cli` - optional explicit runtime for canonical `google/*` models. It requires a local `gemini` install and a supported Google AI Studio API-key profile. New Gemini CLI or Antigravity OAuth setup is not offered.

## Related

- [Provider directory](https://github.com/openclaw/openclaw/blob/main/docs/providers/index.md)
- [Model selection](/concepts/model-providers)
- [Model failover](/concepts/model-failover)
- [Models CLI](/cli/models)
