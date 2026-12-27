---
summary: "Slack setup and runtime behavior (Socket Mode, HTTP Request URLs, and relay mode)"
read_when:
  - Setting up Slack or debugging Slack socket, HTTP, or relay mode
title: "Slack"
---

Slack support covers DMs and channels via Slack app integrations. Default transport is Socket Mode. HTTP Request URLs are also supported. Relay mode is for managed deployments where a trusted router owns Slack ingress.

<CardGroup cols={3}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Slack DMs default to pairing mode.
  </Card>
  <Card title="Slash commands" icon="terminal" href="/tools/slash-commands">
    Native command behavior and command catalog.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair playbooks.
  </Card>
</CardGroup>

## What each page covers

- [Slack setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md) — install the plugin, create the Slack app, and configure tokens.
- [Slack transports](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/transports.md) — Socket Mode, HTTP Request URLs, and relay mode compared.
- [Slack Enterprise Grid](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/enterprise-grid.md) — org-wide installs across a Grid organization.
- [Slack manifest and scopes](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md) — the base app manifest, OAuth scopes, and optional settings.
- [Slack access control](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md) — DM policy, channel allowlists, mention gating, and action gates.
- [Slack threads and sessions](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/threads-and-sessions.md) — session keys, reply threading, and Agent View DMs.
- [Slack message behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md) — ack reactions, streaming previews, and slash commands.
- [Slack media and attachments](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md) — audio clips, inbound files, chunking, and delivery targets.
- [Slack charts, tables, and approvals](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/rich-messages.md) — native charts, tables, modals, and approval buttons.
- [Slack events and operations](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/events.md) — system events, interactions, and presence polling.
- [Slack troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md) — silent channels, ignored DMs, and dead transports.

## Huddles

Use the separate [Slack huddles plugin](https://github.com/openclaw/openclaw/blob/main/docs/plugins/slack-huddles.md) to call an agent
into an active huddle. It drives Slack in the OpenClaw Chrome profile, signed in
as a dedicated Slack user account. Slack app and bot tokens cannot join huddles
or read their audio.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/slack#text-streaming` still resolves. Each entry points at the page that now holds the content.

- <a id="choosing-a-transport" />[Choosing a transport](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/transports.md#choosing-a-transport)
- <a id="relay-mode" />[Relay mode](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/transports.md#relay-mode)
- <a id="enterprise-grid-org-wide-installs" />[Enterprise Grid org-wide installs](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/enterprise-grid.md#enterprise-grid-org-wide-installs)
- <a id="socket-mode" />[Socket Mode](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/enterprise-grid.md#socket-mode)
- <a id="http-request-urls" />[HTTP Request URLs](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/enterprise-grid.md#http-request-urls)
- <a id="install" />[Install](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#install)
- <a id="quick-setup" />[Quick setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#quick-setup)
- <a id="user-identity-(post-as-a-real-person)" />[User identity (post as a real person)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#user-identity-(post-as-a-real-person)>)
- <a id="socket-mode-transport-tuning" />[Socket Mode transport tuning](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/transports.md#socket-mode-transport-tuning)
- <a id="manifest-and-scope-checklist" />[Manifest and scope checklist](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#manifest-and-scope-checklist)
- <a id="additional-manifest-settings" />[Additional manifest settings](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#additional-manifest-settings)
- <a id="token-model" />[Token model](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#token-model)
- <a id="actions-and-gates" />[Actions and gates](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#actions-and-gates)
- <a id="access-control-and-routing" />[Access control and routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#access-control-and-routing)
- <a id="group-dms-(mpdms)-and-bots" />[Group DMs (MPDMs) and bots](<https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#group-dms-(mpdms)-and-bots>)
- <a id="threading%2C-sessions%2C-and-reply-tags" />[Threading, sessions, and reply tags](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/threads-and-sessions.md#threading%2C-sessions%2C-and-reply-tags)
- <a id="agent-view-dms" />[Agent View DMs](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/threads-and-sessions.md#agent-view-dms)
- <a id="ack-reactions" />[Ack reactions](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#ack-reactions)
- <a id="emoji-(ackreaction)" />[Emoji (ackReaction)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#emoji-(ackreaction)>)
- <a id="scope-(messages.ackreactionscope)" />[Scope (messages.ackReactionScope)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#scope-(messages.ackreactionscope)>)
- <a id="text-streaming" />[Text streaming](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#text-streaming)
- <a id="typing-reaction-fallback" />[Typing reaction fallback](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#typing-reaction-fallback)
- <a id="voice-input" />[Voice input](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#voice-input)
- <a id="media%2C-chunking%2C-and-delivery" />[Media, chunking, and delivery](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#media%2C-chunking%2C-and-delivery)
- <a id="commands-and-slash-behavior" />[Commands and slash behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#commands-and-slash-behavior)
- <a id="native-charts" />[Native charts](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/rich-messages.md#native-charts)
- <a id="native-tables" />[Native tables](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/rich-messages.md#native-tables)
- <a id="plugin-owned-modal-submissions" />[Plugin-owned modal submissions](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/rich-messages.md#plugin-owned-modal-submissions)
- <a id="native-approvals-in-slack" />[Native approvals in Slack](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/rich-messages.md#native-approvals-in-slack)
- <a id="events-and-operational-behavior" />[Events and operational behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/events.md#events-and-operational-behavior)
- <a id="presence-events" />[Presence events](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/events.md#presence-events)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#troubleshooting)
- <a id="attachment-media-reference" />[Attachment media reference](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#attachment-media-reference)
- <a id="supported-media-types" />[Supported media types](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#supported-media-types)
- <a id="inbound-pipeline" />[Inbound pipeline](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#inbound-pipeline)
- <a id="thread-root-attachment-inheritance" />[Thread-root attachment inheritance](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#thread-root-attachment-inheritance)
- <a id="multi-attachment-handling" />[Multi-attachment handling](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#multi-attachment-handling)
- <a id="size%2C-download%2C-and-model-limits" />[Size, download, and model limits](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#size%2C-download%2C-and-model-limits)
- <a id="known-limits" />[Known limits](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#known-limits)
- <a id="related-documentation" />[Related documentation](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#related-documentation)
- <a id="user-identity-post-as-a-real-person" />[User identity (post as a real person)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#user-identity-post-as-a-real-person)
- <a id="group-dms-mpdms-and-bots" />[Group DMs (MPDMs) and bots](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#group-dms-mpdms-and-bots)
- <a id="threading-sessions-and-reply-tags" />[Threading, sessions, and reply tags](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/threads-and-sessions.md#threading-sessions-and-reply-tags)
- <a id="emoji-ackreaction" />[Emoji (ackReaction)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#emoji-ackreaction)
- <a id="scope-messages-ackreactionscope" />[Scope (messages.ackReactionScope)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/messaging.md#scope-messages-ackreactionscope)
- <a id="media-chunking-and-delivery" />[Media, chunking, and delivery](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#media-chunking-and-delivery)
- <a id="size-download-and-model-limits" />[Size, download, and model limits](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#size-download-and-model-limits)
- <a id="socket-mode-default" />[Socket Mode (default)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#socket-mode-default)
- <a id="create-a-new-slack-app" />[Create a new Slack app](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#create-a-new-slack-app)
- <a id="configure-openclaw" />[Configure OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#configure-openclaw)
- <a id="start-gateway" />[Start gateway](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#start-gateway)
- <a id="http-request-urls-1" />[HTTP Request URLs](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#http-request-urls)
- <a id="create-a-new-slack-app-1" />[Create a new Slack app](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#create-a-new-slack-app-1)
- <a id="configure-openclaw-1" />[Configure OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#configure-openclaw-1)
- <a id="start-gateway-1" />[Start gateway](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/setup.md#start-gateway-1)
- <a id="optional-native-slash-commands" />[Optional native slash commands](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#optional-native-slash-commands)
- <a id="socket-mode-default-2" />[Socket Mode (default)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#socket-mode-default)
- <a id="http-request-urls-2" />[HTTP Request URLs](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#http-request-urls)
- <a id="optional-authorship-scopes-write-operations" />[Optional authorship scopes (write operations)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#optional-authorship-scopes-write-operations)
- <a id="optional-user-token-scopes-read-operations" />[Optional user-token scopes (read operations)](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/manifest-and-scopes.md#optional-user-token-scopes-read-operations)
- <a id="dm-policy" />[DM policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#dm-policy)
- <a id="channel-policy" />[Channel policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#channel-policy)
- <a id="mentions-and-channel-users" />[Mentions and channel users](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/access-control.md#mentions-and-channel-users)
- <a id="inbound-attachments" />[Inbound attachments](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#inbound-attachments)
- <a id="outbound-text-and-files" />[Outbound text and files](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#outbound-text-and-files)
- <a id="delivery-targets" />[Delivery targets](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/media.md#delivery-targets)
- <a id="no-replies-in-channels" />[No replies in channels](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#no-replies-in-channels)
- <a id="dm-messages-ignored" />[DM messages ignored](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#dm-messages-ignored)
- <a id="agent-view-dms-share-one-session" />[Agent View DMs share one session](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#agent-view-dms-share-one-session)
- <a id="socket-mode-not-connecting" />[Socket mode not connecting](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#socket-mode-not-connecting)
- <a id="http-mode-not-receiving-events" />[HTTP mode not receiving events](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#http-mode-not-receiving-events)
- <a id="native-slash-commands-not-firing" />[Native/slash commands not firing](https://github.com/openclaw/openclaw/blob/main/docs/channels/slack/troubleshooting.md#native-slash-commands-not-firing)

## Configuration reference

Primary reference: [Configuration reference - Slack](/gateway/config-channels#slack).

<Accordion title="High-signal Slack fields">

- mode/auth: `postAs`, `mode`, `botToken`, `appToken`, `userToken`, `signingSecret`, `webhookPath`, `accounts.*`
- DM access: `dm.enabled`, `dmPolicy`, `allowFrom` (legacy: `dm.policy`, `dm.allowFrom`), `dm.groupEnabled`, `dm.groupChannels`
- compatibility toggle: `dangerouslyAllowNameMatching` (break-glass, keep off unless needed)
- channel access: `groupPolicy`, `channels.*`, `channels.*.users`, `channels.*.requireMention`, `requireMentionInBotThreads` (also per account/channel), `implicitMentions.*`
- group introductions: `joinIntro`, `accounts.*.joinIntro` (default: `true`)
- threading/history: `replyToMode`, `replyToModeByChatType`, `thread.*`, `historyLimit`, `dmHistoryLimit`, `dms.*.historyLimit`
- presence wakes: `presenceEvents.mode`, `presenceEvents.prompt`, `channels.*.presenceEvents.*` (`off|auto|on`, default `off`)
- delivery: `textChunkLimit`, `streaming.chunkMode`, `mediaMaxMb`, `streaming`, `streaming.nativeTransport`, `streaming.preview.toolProgress`
- unfurls: `unfurlLinks` (default: `false`), `unfurlMedia` for `chat.postMessage` link/media preview control. Set `unfurlLinks: true` to opt back into link previews
- ops/features: `configWrites`, `commands.native`, `slashCommand.*`, `actions.*`, `userToken`, `userTokenReadOnly`

</Accordion>

## Related

<CardGroup cols={2}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Pair a Slack user to the gateway.
  </Card>
  <Card title="Reactions" icon="thumbs-up" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/reactions.md">
    Emoji reaction semantics for the `message` tool.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Channel and group DM behavior.
  </Card>
  <Card title="Channel routing" icon="route" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/channel-routing.md">
    Route inbound messages to agents.
  </Card>
  <Card title="Security" icon="shield" href="/gateway/security">
    Threat model and hardening.
  </Card>
  <Card title="Configuration" icon="sliders" href="/gateway/configuration">
    Config layout and precedence.
  </Card>
  <Card title="Slash commands" icon="terminal" href="/tools/slash-commands">
    Command catalog and behavior.
  </Card>
</CardGroup>
