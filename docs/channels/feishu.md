---
summary: "Feishu bot overview, features, and configuration"
read_when:
  - You want to connect a Feishu/Lark bot
  - You are configuring the Feishu channel
title: Feishu
---

OpenClaw connects to Feishu/Lark (the all-in-one collaboration platform) through the official `@openclaw/feishu` plugin: bot DMs, group chats, streaming card replies, and Feishu doc/wiki/drive/Bitable tools.

**Status:** production-ready for bot DMs + group chats. WebSocket is the default event transport (no public URL needed); webhook mode is optional.

Webhook mode shares the Gateway HTTP port (normally `18789`) at `/feishu/events`. Updates preserve an existing installation's previous endpoint with an explicit `legacyWebhook` pin; new installations open no separate port. See the [webhook migration guidance](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/configuration-reference.md#gateway-webhook-route) before moving an existing callback.

## What each page covers

- [Feishu setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/setup.md) — run the setup wizard and understand durable inbound events.
- [Feishu access control](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md) — DM policy, group policy, mention gating, and chat/user ID lookup.
- [Feishu troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/troubleshooting.md) — silent bots, missing events, QR setup, and leaked App Secrets.
- [Feishu advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md) — multiple accounts, limits, streaming, workspace tools, ACP sessions, and multi-agent routing.
- [Feishu dynamic agents](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md) — per-user agent isolation with its own workspace per DM sender.
- [Feishu configuration reference](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/configuration-reference.md) — every `channels.feishu` key with its default.
- [Feishu message types](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md) — received and sent message types, stickers, and thread replies.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/feishu#streaming` still resolves. Each entry points at the page that now holds the content.

- <a id="quick-start" />[Quick start](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/setup.md#quick-start)
- <a id="inbound-durability" />[Inbound durability](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/setup.md#inbound-durability)
- <a id="access-control" />[Access control](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#access-control)
- <a id="direct-messages" />[Direct messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#direct-messages)
- <a id="group-chats" />[Group chats](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#group-chats)
- <a id="group-configuration-examples" />[Group configuration examples](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#group-configuration-examples)
- <a id="allow-all-groups%2C-no-%40mention-required" />[Allow all groups, no @mention required](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#allow-all-groups%2C-no-%40mention-required)
- <a id="allow-all-groups%2C-still-require-%40mention" />[Allow all groups, still require @mention](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#allow-all-groups%2C-still-require-%40mention)
- <a id="allow-specific-groups-only" />[Allow specific groups only](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#allow-specific-groups-only)
- <a id="restrict-senders-within-a-group" />[Restrict senders within a group](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#restrict-senders-within-a-group)
- <a id="bot-authored-messages" />[Bot-authored messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#bot-authored-messages)
- <a id="get-groupuser-ids" />[Get group/user IDs](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#get-groupuser-ids)
- <a id="get-group%2Fuser-ids" />[Get group/user IDs](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#get-group%2Fuser-ids)
- <a id="group-ids-(chat_id%2C-format%3A-oc_xxx)" />[Group IDs (chat_id, format: oc_xxx)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#group-ids-(chat_id%2C-format%3A-oc_xxx)>)
- <a id="user-ids-(open_id%2C-format%3A-ou_xxx)" />[User IDs (open_id, format: ou_xxx)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#user-ids-(open_id%2C-format%3A-ou_xxx)>)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/troubleshooting.md#troubleshooting)
- <a id="bot-does-not-respond-in-group-chats" />[Bot does not respond in group chats](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/troubleshooting.md#bot-does-not-respond-in-group-chats)
- <a id="bot-does-not-receive-messages" />[Bot does not receive messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/troubleshooting.md#bot-does-not-receive-messages)
- <a id="qr-setup-does-not-react-in-the-feishu-mobile-app" />[QR setup does not react in the Feishu mobile app](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/troubleshooting.md#qr-setup-does-not-react-in-the-feishu-mobile-app)
- <a id="app-secret-leaked" />[App Secret leaked](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/troubleshooting.md#app-secret-leaked)
- <a id="advanced-configuration" />[Advanced configuration](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#advanced-configuration)
- <a id="multiple-accounts" />[Multiple accounts](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#multiple-accounts)
- <a id="message-limits" />[Message limits](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#message-limits)
- <a id="streaming" />[Streaming](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#streaming)
- <a id="quota-optimization" />[Quota optimization](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#quota-optimization)
- <a id="group-session-scope-and-topic-threads" />[Group session scope and topic threads](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#group-session-scope-and-topic-threads)
- <a id="feishu-workspace-tools" />[Feishu workspace tools](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#feishu-workspace-tools)
- <a id="acp-sessions" />[ACP sessions](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#acp-sessions)
- <a id="persistent-acp-binding" />[Persistent ACP binding](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#persistent-acp-binding)
- <a id="spawn-acp-from-chat" />[Spawn ACP from chat](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#spawn-acp-from-chat)
- <a id="multi-agent-routing" />[Multi-agent routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/advanced-configuration.md#multi-agent-routing)
- <a id="per-user-agent-isolation-(dynamic-agent-creation)" />[Per-user agent isolation (Dynamic Agent Creation)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#per-user-agent-isolation-(dynamic-agent-creation)>)
- <a id="quick-setup" />[Quick setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#quick-setup)
- <a id="how-it-works" />[How it works](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#how-it-works)
- <a id="configuration-options" />[Configuration options](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#configuration-options)
- <a id="session-scope" />[Session scope](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#session-scope)
- <a id="typical-multi-user-deployment" />[Typical multi-user deployment](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#typical-multi-user-deployment)
- <a id="verification" />[Verification](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#verification)
- <a id="notes" />[Notes](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#notes)
- <a id="configuration-reference" />[Configuration reference](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/configuration-reference.md#configuration-reference)
- <a id="supported-message-types" />[Supported message types](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md#supported-message-types)
- <a id="receive" />[Receive](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md#receive)
- <a id="send" />[Send](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md#send)
- <a id="sticker-replies" />[Sticker replies](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md#sticker-replies)
- <a id="sticker-keyword-search" />[Sticker keyword search](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md#sticker-keyword-search)
- <a id="threads-and-replies" />[Threads and replies](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/messaging.md#threads-and-replies)
- <a id="run-the-channel-setup-wizard" />[Run the channel setup wizard](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/setup.md#run-the-channel-setup-wizard)
- <a id="after-setup-completes%2C-restart-the-gateway-to-apply-the-changes" />[Verify the channel after setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/setup.md#after-setup-completes%2C-restart-the-gateway-to-apply-the-changes)
- <a id="allow-all-groups-no-@mention-required" />[Allow all groups, no @mention required](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#allow-all-groups-no-@mention-required)
- <a id="allow-all-groups-still-require-@mention" />[Allow all groups, still require @mention](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#allow-all-groups-still-require-@mention)
- <a id="get-group/user-ids" />[Get group/user IDs](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#get-group/user-ids)
- <a id="group-ids-chat_id-format-oc_xxx" />[Group IDs (chat_id, format: oc_xxx)](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#group-ids-chat_id-format-oc_xxx)
- <a id="user-ids-open_id-format-ou_xxx" />[User IDs (open_id, format: ou_xxx)](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/access-control.md#user-ids-open_id-format-ou_xxx)
- <a id="per-user-agent-isolation-dynamic-agent-creation" />[Per-user agent isolation (Dynamic Agent Creation)](https://github.com/openclaw/openclaw/blob/main/docs/channels/feishu/dynamic-agents.md#per-user-agent-isolation-dynamic-agent-creation)

## Common commands

| Command   | Description                 |
| --------- | --------------------------- |
| `/status` | Show bot status             |
| `/reset`  | Reset the current session   |
| `/model`  | Show or switch the AI model |

<Note>
Feishu/Lark does not support native slash-command menus, so send these as plain text messages.
</Note>

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/channel-routing.md) - session routing for messages
- [Reactions](https://github.com/openclaw/openclaw/blob/main/docs/tools/reactions.md) - emoji reaction semantics for the `message` tool
- [Security](/gateway/security) - access model and hardening
