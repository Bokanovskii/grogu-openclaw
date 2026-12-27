---
summary: "Place outbound and accept inbound voice calls via Twilio, Telnyx, or Plivo, with optional realtime voice and streaming transcription"
read_when:
  - You want to place an outbound voice call from OpenClaw
  - You are configuring or developing the voice-call plugin
  - You need realtime voice or streaming transcription on telephony
title: "Voice call plugin"
sidebarTitle: "Voice call"
---

Voice calls for OpenClaw via a plugin: outbound notifications, multi-turn
conversations, full-duplex realtime voice, streaming transcription, and
inbound calls with allowlist policies.

**Providers:** `mock` (dev, no network), `plivo` (Voice API + XML transfer +
GetInput speech), `telnyx` (Call Control v2), `twilio` (Programmable Voice +
Media Streams).

<Note>
The Voice Call plugin runs **inside the Gateway process**. If you use a
remote Gateway, install and configure the plugin on the machine running the
Gateway. Installation applies to a running Gateway automatically; if it is
offline, start it after configuration.
</Note>

## Quick start

<Steps>
  <Step title="Install the plugin">
    <Tabs>
      <Tab title="From npm">
        ```bash
        openclaw plugins install @openclaw/voice-call
        ```
      </Tab>
      <Tab title="From a local folder (dev)">
        ```bash
        PLUGIN_SRC=./path/to/local/voice-call-plugin
        openclaw plugins install "$PLUGIN_SRC"
        cd "$PLUGIN_SRC" && pnpm install
        ```
      </Tab>
    </Tabs>

    Use the bare package to follow the current release tag. Pin an exact
    version only when you need a reproducible install. Check the installation's
    application result; see [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Configure provider and webhook">
    Set config under `plugins.entries.voice-call.config` (see
    [Configuration](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md)). At minimum: `provider`, provider
    credentials, `fromNumber`, and a publicly reachable webhook URL. With
    multiple agents, also set `agentId` to the agent that should own calls.

    For an inbound Twilio number, set its **Voice webhook** to the public Voice
    Call webhook URL with method `POST`. Set the number-level **Status
    Callback** to the same URL with `?type=status`, also using `POST`, so
    terminal inbound call statuses reach the plugin.

  </Step>
  <Step title="Verify setup">
    ```bash
    openclaw voicecall setup
    openclaw voicecall setup --json
    ```

    Checks plugin enablement, provider credentials, webhook exposure, agent
    ownership, and that only one audio mode (`streaming` or `realtime`) is active.

  </Step>
  <Step title="Smoke test">
    ```bash
    openclaw voicecall smoke
    openclaw voicecall smoke --to "+15555550123"
    ```

    Both are dry runs by default. Add `--yes` to place a short outbound
    notify call:

    ```bash
    openclaw voicecall smoke --to "+15555550123" --yes
    ```

  </Step>
</Steps>

<Warning>
For Twilio, Telnyx, and Plivo, setup must resolve to a **public webhook URL**.
If `publicUrl`, the tunnel URL, the Tailscale URL, or the serve fallback
resolves to loopback or private network space, setup fails instead of
starting a provider that cannot receive carrier webhooks.
</Warning>

## Where each section moved

Every section of the single-page version now lives on this page or on one of
the five child pages below. The anchors from the single-page version still
resolve here.

### Voice call configuration

[Voice call configuration](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md) — plugin config keys, the call owner, the full config reference table, and session scope.

- <a id="configuration"></a>[Configuration](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#configuration)
- <a id="choose-the-call-owner"></a>[Choose the call owner](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#choose-the-call-owner)
- <a id="config-reference"></a>[Config reference](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#config-reference)
- <a id="provider-exposure-and-security-notes"></a>[Provider exposure and security notes](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#provider-exposure-and-security-notes)
- <a id="streaming-connection-caps"></a>[Streaming connection caps](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#streaming-connection-caps)
- <a id="legacy-config-migrations"></a>[Legacy config migrations](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#legacy-config-migrations)
- <a id="session-scope"></a>[Session scope](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/configuration.md#session-scope)

### Voice call realtime and streaming

[Voice call realtime and streaming](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md) — full-duplex realtime voice, hangup detection, tool and consult policy, agent voice context, and Twilio Media Streams transcription.

- <a id="realtime-voice-conversations"></a>[Realtime voice conversations](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#realtime-voice-conversations)
- <a id="hangup-detection"></a>[Hangup detection](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#hangup-detection)
- <a id="tool-policy"></a>[Tool policy](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#tool-policy)
- <a id="agent-voice-context"></a>[Agent voice context](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#agent-voice-context)
- <a id="realtime-provider-examples"></a>[Realtime provider examples](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#realtime-provider-examples)
- <a id="google-gemini-live"></a>[Google Gemini Live](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#google-gemini-live)
- <a id="openai"></a>[OpenAI realtime example](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#openai)
- <a id="streaming-transcription"></a>[Streaming transcription](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#streaming-transcription)
- <a id="streaming-provider-examples"></a>[Streaming provider examples](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#streaming-provider-examples)
- <a id="openai-2"></a>[OpenAI streaming example](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#openai-2)
- <a id="xai"></a>[xAI](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/realtime-and-streaming.md#xai)

### Voice call TTS and inbound calls

[Voice call TTS and inbound calls](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md) — telephony text-to-speech, inbound policy and per-number routing, the spoken output contract, conversation startup, and the stale call reaper.

- <a id="tts-for-calls"></a>[TTS for calls](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#tts-for-calls)
- <a id="tts-examples"></a>[TTS examples](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#tts-examples)
- <a id="core-tts-only"></a>[Core TTS only](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#core-tts-only)
- <a id="override-to-elevenlabs-calls-only"></a>[Override to ElevenLabs (calls only)](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#override-to-elevenlabs-calls-only)
- <a id="openai-model-override-deep-merge"></a>[OpenAI model override (deep-merge)](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#openai-model-override-deep-merge)
- <a id="inbound-calls"></a>[Inbound calls](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#inbound-calls)
- <a id="per-number-routing"></a>[Per-number routing](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#per-number-routing)
- <a id="spoken-output-contract"></a>[Spoken output contract](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#spoken-output-contract)
- <a id="conversation-startup-behavior"></a>[Conversation startup behavior](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#conversation-startup-behavior)
- <a id="twilio-stream-disconnect-grace"></a>[Twilio stream disconnect grace](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#twilio-stream-disconnect-grace)
- <a id="stale-call-reaper"></a>[Stale call reaper](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/tts-and-inbound-calls.md#stale-call-reaper)

### Voice call security and interfaces

[Voice call security and interfaces](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md) — webhook signature and forwarding-header security, plus the CLI, agent tool, and Gateway RPC surfaces.

- <a id="webhook-security"></a>[Webhook security](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#webhook-security)
- <a id="param-webhook-security-allowed-hosts"></a>[webhookSecurity.allowedHosts](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#param-webhook-security-allowed-hosts)
- <a id="param-webhook-security-trust-forwarding-headers"></a>[webhookSecurity.trustForwardingHeaders](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#param-webhook-security-trust-forwarding-headers)
- <a id="param-webhook-security-trusted-proxy-ips"></a>[webhookSecurity.trustedProxyIPs](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#param-webhook-security-trusted-proxy-ips)
- <a id="cli"></a>[CLI](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#cli)
- <a id="agent-tool"></a>[Agent tool](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#agent-tool)
- <a id="gateway-rpc"></a>[Gateway RPC](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/security-and-interfaces.md#gateway-rpc)

### Voice call troubleshooting

[Voice call troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md) — fixes for setup, webhook exposure, credentials, signature verification, Google Meet dial-in, and silent realtime calls.

- <a id="troubleshooting"></a>[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#troubleshooting)
- <a id="call-placement-fails-to-save-its-initial-record"></a>[Call placement fails to save its initial record](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#call-placement-fails-to-save-its-initial-record)
- <a id="setup-fails-webhook-exposure"></a>[Setup fails webhook exposure](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#setup-fails-webhook-exposure)
- <a id="provider-credentials-fail"></a>[Provider credentials fail](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#provider-credentials-fail)
- <a id="calls-start-but-provider-webhooks-do-not-arrive"></a>[Calls start but provider webhooks do not arrive](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#calls-start-but-provider-webhooks-do-not-arrive)
- <a id="signature-verification-fails"></a>[Signature verification fails](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#signature-verification-fails)
- <a id="google-meet-twilio-joins-fail"></a>[Google Meet Twilio joins fail](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#google-meet-twilio-joins-fail)
- <a id="realtime-call-has-no-speech"></a>[Realtime call has no speech](https://github.com/openclaw/openclaw/blob/main/docs/plugins/voice-call/troubleshooting.md#realtime-call-has-no-speech)

## Related

- [Talk mode](/nodes/talk)
- [Text-to-speech](https://github.com/openclaw/openclaw/blob/main/docs/tools/tts.md)
- [Voice wake](/nodes/voicewake)
- [Google Meet plugin](/plugins/google-meet) - Meet calls, including Twilio sessions delegated through Voice Call
- [`openclaw voicecall`](/cli/voicecall) - the plugin-provided CLI command, which appears only when this plugin is installed
