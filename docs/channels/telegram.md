---
summary: "Telegram bot support status, capabilities, and configuration"
read_when:
  - Working on Telegram features or webhooks
title: "Telegram"
---

This page connects a Telegram bot to OpenClaw and sets who is allowed to message it.

Telegram is production-ready for bot DMs and groups via grammY. Long polling is the default transport. Webhook mode is optional.

<CardGroup cols={3}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Default DM policy for Telegram is pairing.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair playbooks.
  </Card>
  <Card title="Gateway configuration" icon="settings" href="/gateway/configuration">
    Full channel config patterns and examples.
  </Card>
</CardGroup>

## What each page covers

- [Telegram setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md) — install the bot, set the token, approve the first DM, and add the bot to a group.
- [Telegram access control](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md) — DM policy, group allowlists, mention gating, and per-chat tool policy.
- [Telegram message behavior](/channels/telegram/messaging) — runtime model, stream previews, native commands, reply tags, and send limits.
- [Telegram threads and sessions](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/threads-and-sessions.md) — forum topic session keys, per-topic agents, and ACP bindings.
- [Telegram rich messages and approvals](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/rich-messages.md) — Bot API 10.3 rich messages, inline buttons, message actions, and exec approvals.
- [Telegram media and attachments](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md) — photo albums, voice and video notes, locations, venues, and stickers.
- [Telegram events and operations](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/events.md) — reaction notifications, config writes, and error reply policy.
- [Telegram transports](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/transports.md) — long polling and webhook mode compared.
- [Telegram Control UI Mini App](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/mini-app.md) — open the Control UI inside Telegram with `/controlui`.
- [Telegram troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md) — silent groups, missing commands, rejected tokens, and unstable polling.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/telegram#troubleshooting` still resolves. Each entry points at the page that now holds the content.

- <a id="quick-setup" />[Quick setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#quick-setup)
- <a id="telegram-side-settings" />[Telegram side settings](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#telegram-side-settings)
- <a id="dashboard-mini-app" />[Control UI Mini App](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/mini-app.md#dashboard-mini-app)
- <a id="access-control-and-activation" />[Access control and activation](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md#access-control-and-activation)
- <a id="group-bot-identity" />[Group bot identity](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md#group-bot-identity)
- <a id="finding-your-telegram-user-id" />[Finding your Telegram user ID](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md#finding-your-telegram-user-id)
- <a id="runtime-behavior" />[Runtime behavior](/channels/telegram/messaging#runtime-behavior)
- <a id="feature-reference" />[Feature reference](/channels/telegram#what-each-page-covers)
- <a id="device-pairing-commands-(device-pair-plugin)" />[Device pairing commands (`device-pair` plugin)](</channels/telegram/messaging#device-pairing-commands-(device-pair-plugin)>)
- <a id="photo-albums" />[Photo albums](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md#photo-albums)
- <a id="audio-messages" />[Audio messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md#audio-messages)
- <a id="video-messages" />[Video messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md#video-messages)
- <a id="locations-and-venues" />[Locations and venues](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md#locations-and-venues)
- <a id="stickers" />[Stickers](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md#stickers)
- <a id="error-reply-controls" />[Error reply controls](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/events.md#error-reply-controls)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md#troubleshooting)
- <a id="device-pairing-commands-device-pair-plugin" />[Device pairing commands (`device-pair` plugin)](/channels/telegram/messaging#device-pairing-commands-device-pair-plugin)
- <a id="create-the-bot-token-in-botfather" />[Create the bot token in BotFather](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#create-the-bot-token-in-botfather)
- <a id="configure-token-and-dm-policy" />[Configure token and DM policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#configure-token-and-dm-policy)
- <a id="restart-the-gateway" />[Verify the channel](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#restart-the-gateway)
- <a id="approve-your-first-dm" />[Approve your first DM](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#approve-your-first-dm)
- <a id="add-the-bot-to-a-group" />[Add the bot to a group](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#add-the-bot-to-a-group)
- <a id="privacy-mode-and-group-visibility" />[Privacy mode and group visibility](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#privacy-mode-and-group-visibility)
- <a id="group-permissions" />[Group permissions](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#group-permissions)
- <a id="helpful-botfather-toggles" />[Helpful BotFather toggles](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/setup.md#helpful-botfather-toggles)
- <a id="dm-policy" />[DM policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md#dm-policy)
- <a id="group-policy-and-allowlists" />[Group policy and allowlists](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md#group-policy-and-allowlists)
- <a id="mention-behavior" />[Mention behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/access-control.md#mention-behavior)
- <a id="live-stream-preview-message-edits" />[Live stream preview (message edits)](/channels/telegram/messaging#live-stream-preview-message-edits)
- <a id="rich-message-formatting" />[Rich message formatting](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/rich-messages.md#rich-message-formatting)
- <a id="native-commands-and-custom-commands" />[Native commands and custom commands](/channels/telegram/messaging#native-commands-and-custom-commands)
- <a id="inline-buttons" />[Inline buttons](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/rich-messages.md#inline-buttons)
- <a id="telegram-message-actions-for-agents-and-automation" />[Telegram message actions for agents and automation](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/rich-messages.md#telegram-message-actions-for-agents-and-automation)
- <a id="reply-threading-tags" />[Reply threading tags](/channels/telegram/messaging#reply-threading-tags)
- <a id="forum-topics-and-thread-behavior" />[Forum topics and thread behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/threads-and-sessions.md#forum-topics-and-thread-behavior)
- <a id="photo-albums-audio-video-and-stickers" />[Photo albums, audio, video, and stickers](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/media.md#photo-albums-audio-video-and-stickers)
- <a id="reaction-notifications" />[Reaction notifications](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/events.md#reaction-notifications)
- <a id="ack-reactions" />[Ack reactions](/channels/telegram/messaging#ack-reactions)
- <a id="config-writes-from-telegram-events-and-commands" />[Config writes from Telegram events and commands](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/events.md#config-writes-from-telegram-events-and-commands)
- <a id="long-polling-vs-webhook" />[Long polling vs webhook](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/transports.md#long-polling-vs-webhook)
- <a id="limits-and-cli-targets" />[Limits and CLI targets](/channels/telegram/messaging#limits-and-cli-targets)
- <a id="exec-approvals-in-telegram" />[Exec approvals in Telegram](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/rich-messages.md#exec-approvals-in-telegram)
- <a id="bot-does-not-respond-to-non-mention-group-messages" />[Bot does not respond to non mention group messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md#bot-does-not-respond-to-non-mention-group-messages)
- <a id="bot-not-seeing-group-messages-at-all" />[Bot not seeing group messages at all](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md#bot-not-seeing-group-messages-at-all)
- <a id="commands-work-partially-or-not-at-all" />[Commands work partially or not at all](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md#commands-work-partially-or-not-at-all)
- <a id="startup-reports-unauthorized-token" />[Startup reports unauthorized token](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md#startup-reports-unauthorized-token)
- <a id="polling-or-network-instability" />[Polling or network instability](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/troubleshooting.md#polling-or-network-instability)

## Configuration reference

Primary reference: [Configuration reference - Telegram](/gateway/config-channels#telegram).

`openclaw doctor --fix` removes retired tuning settings (`timeoutSeconds`, `mediaGroupFlushMs`, `pollingStallThresholdMs`, `retry`, and `errorCooldownMs`) from their former configuration scopes. Account names and sender-specific tool-policy keys are preserved, even when they match a retired setting name.

<Accordion title="High-signal Telegram fields">

- startup/auth: `enabled`, `botToken`, `tokenFile` (must be a regular file; symlinks are rejected), `accounts.*`
- access control: `dmPolicy`, `allowFrom`, `direct.*.tools`, `direct.*.toolsBySender`, `groupPolicy`, `groupAllowFrom`, `groups`, `groups.*.topics.*`, top-level `bindings[]` (`type: "acp"`)
- group introductions: `joinIntro`, `accounts.*.joinIntro` (default: `true`)
- topic defaults: `groups.<chatId>.topics."*"` applies to unmatched forum topics; exact topic IDs override it
- exec approvals: `execApprovals`, `accounts.*.execApprovals`
- command/menu: `commands.native`, `commands.nativeSkills`, `customCommands`
- threading/replies: `replyToMode`, `threadBindings`
- streaming: `streaming` (modes `off | partial | block | progress`), `streaming.preview.toolProgress`
- formatting/delivery: `textChunkLimit`, `streaming.chunkMode`, `richMessages`, `markdown.tables` (`off | bullets | code | block`), `linkPreview`, `responsePrefix`
- media/network: `mediaMaxMb`, `network.autoSelectFamily`, `network.dangerouslyAllowPrivateNetwork`, `proxy`
- custom API root: `apiRoot` (Bot API root only; do not include `/bot<TOKEN>`), `trustedLocalFileRoots` (self-hosted Bot API absolute `file_path` roots)
- webhook: `webhookUrl`, `webhookSecret`, `webhookPath`, `webhookCertPath`, `legacyWebhook` (optional explicit forwarding endpoint; omitted or `false` uses only the Gateway port)
- actions/capabilities: `capabilities.inlineButtons`, `actions.sendMessage|editMessage|deleteMessage|reactions|sticker|createForumTopic|editForumTopic`
- reactions: `reactionNotifications`, `reactionLevel`
- errors: `errorPolicy`, `silentErrorReplies`
- writes/history: `configWrites`, `historyLimit`, `dmHistoryLimit`, `dms.*.historyLimit`

</Accordion>

<Note>
Multi-account precedence: with two or more account IDs configured, set `channels.telegram.defaultAccount` (or include `channels.telegram.accounts.default`) to make default routing explicit. Otherwise OpenClaw falls back to the first normalized account ID and `openclaw doctor` warns. Omitted account `dmPolicy`, `groupPolicy`, `allowFrom`, and `groupAllowFrom` inherit the channel root, not `accounts.default.*`. Explicit account policies win; if neither scope sets them, DMs use `pairing` and groups use `allowlist`.
</Note>

## Multi-agent account ownership

Each Telegram account needs a resolvable agent owner. To bind the default account
to `main`, add this entry to the top-level `bindings` array:

```json5 validate=false
{ agentId: "main", match: { channel: "telegram", accountId: "default" } }
```

Use the configured agent and account IDs for your Gateway. A missing owner leaves
that account blocked with the exact binding remediation in channel status;
other accounts keep running. Add the binding and restart the Gateway.

When upgrading a legacy `agents.list` config, Doctor preserves the previous
implicit account owner in a binding before saving explicit ownership. Doctor
requires the original roster and never promotes a narrower conversation route
to account-wide ownership. Missing historical ownership requires an operator
choice; Doctor reports the exact binding to add without changing existing routes.
See [migration repairs](/gateway/doctor/config-migrations#channel-ownership-during-an-update).

## Related

<CardGroup cols={2}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Pair a Telegram user to the gateway.
  </Card>
  <Card title="Reactions" icon="thumbs-up" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/reactions.md">
    Emoji reaction semantics for the `message` tool.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group and topic allowlist behavior.
  </Card>
  <Card title="Channel routing" icon="route" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/channel-routing.md">
    Route inbound messages to agents.
  </Card>
  <Card title="Security" icon="shield" href="/gateway/security">
    Threat model and hardening.
  </Card>
  <Card title="Multi-agent routing" icon="sitemap" href="https://github.com/openclaw/openclaw/blob/main/docs/concepts/multi-agent.md">
    Map groups and topics to agents.
  </Card>
  <Card title="Troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics.
  </Card>
</CardGroup>
