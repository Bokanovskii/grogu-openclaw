---
summary: "Discord bot setup, config keys, components, voice, and troubleshooting"
read_when:
  - Working on Discord channel features
title: "Discord"
---

OpenClaw connects to Discord as a bot over the official Discord gateway. DMs and guild channels are supported.

<CardGroup cols={3}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Discord DMs default to pairing mode.
  </Card>
  <Card title="Slash commands" icon="terminal" href="/tools/slash-commands">
    Native command behavior and command catalog.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair flow.
  </Card>
</CardGroup>

## What each page covers

- [Discord setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md) — install the app, invite the bot, pair it, and prepare a guild workspace.
- [Discord access control](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md) — DM policy, guild allowlists, mention gating, role routing, and action gates.
- [Discord message behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md) — runtime model, reply tags, link previews, ack reactions, and mention aliases.
- [Discord threads and sessions](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/threads-and-sessions.md) — forum threads, history limits, subagent threads, and ACP bindings.
- [Discord components and approvals](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/rich-messages.md) — components v2 containers, interactions, and exec approvals.
- [Discord events and operations](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md) — reaction and presence wakes, bot presence, proxying, and PluralKit.
- [Discord voice channels](/channels/discord/voice-channels) — realtime voice conversations, auto-join, and voice message attachments.
- [Discord voice transcripts and meeting notes](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/voice-transcripts.md) — continuous capture, transcript storage, and automatic notes.
- [Follow users in Discord voice](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/voice-follow.md) — make the bot join, move, and leave voice channels with selected users.
- [Discord troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md) — blocked messages, intent errors, gateway timeouts, bot loops, and STT drops.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/discord#voice-channels` still resolves. Each entry points at the page that now holds the content.

- <a id="quick-setup" />[Quick setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#quick-setup)
- <a id="recommended%3A-set-up-a-guild-workspace" />[Recommended: Set up a guild workspace](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#recommended%3A-set-up-a-guild-workspace)
- <a id="runtime-model" />[Runtime model](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#runtime-model)
- <a id="forum-channels" />[Forum channels](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/threads-and-sessions.md#forum-channels)
- <a id="interactive-components" />[Interactive components](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/rich-messages.md#interactive-components)
- <a id="access-control-and-routing" />[Access control and routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#access-control-and-routing)
- <a id="guild-channel-maps-are-allowlists" />[Guild channel maps are allowlists](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#guild-channel-maps-are-allowlists)
- <a id="applying-access-policy-changes" />[Applying access-policy changes](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#applying-access-policy-changes)
- <a id="role-based-agent-routing" />[Role-based agent routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#role-based-agent-routing)
- <a id="native-commands-and-command-auth" />[Native commands and command auth](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#native-commands-and-command-auth)
- <a id="feature-details" />[Feature details](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#message-behavior)
- <a id="tools-and-action-gates" />[Tools and action gates](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#tools-and-action-gates)
- <a id="components-v2-ui" />[Components v2 UI](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/rich-messages.md#components-v2-ui)
- <a id="voice" />[Voice](/channels/discord/voice-channels#voice)
- <a id="voice-channels" />[Voice channels](/channels/discord/voice-channels#voice-channels)
- <a id="capture-voice-transcripts" />[Capture voice transcripts](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/voice-transcripts.md#capture-voice-transcripts)
- <a id="meeting-notes" />[Meeting notes](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/voice-transcripts.md#meeting-notes)
- <a id="follow-users-in-voice" />[Follow users in voice](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/voice-follow.md#follow-users-in-voice)
- <a id="voice-messages" />[Voice messages](/channels/discord/voice-channels#voice-messages)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#troubleshooting)
- <a id="recommended-set-up-a-guild-workspace" />[Recommended: Set up a guild workspace](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#recommended-set-up-a-guild-workspace)
- <a id="create-a-discord-application-and-bot" />[Create a Discord application and bot](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#create-a-discord-application-and-bot)
- <a id="enable-privileged-intents" />[Enable privileged intents](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#enable-privileged-intents)
- <a id="copy-your-bot-token" />[Copy your bot token](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#copy-your-bot-token)
- <a id="generate-an-invite-url-and-add-the-bot-to-your-server" />[Generate an invite URL and add the bot to your server](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#generate-an-invite-url-and-add-the-bot-to-your-server)
- <a id="enable-developer-mode-and-collect-your-ids" />[Enable Developer Mode and collect your IDs](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#enable-developer-mode-and-collect-your-ids)
- <a id="allow-dms-from-server-members" />[Allow DMs from server members](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#allow-dms-from-server-members)
- <a id="set-your-bot-token-securely-do-not-send-it-in-chat" />[Set your bot token securely (do not send it in chat)](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#set-your-bot-token-securely-do-not-send-it-in-chat)
- <a id="configure-openclaw-and-pair" />[Configure OpenClaw and pair](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#configure-openclaw-and-pair)
- <a id="ask-your-agent" />[Ask your agent](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#ask-your-agent)
- <a id="cli-%2F-config" />[CLI / config](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#cli-%2F-config)
- <a id="approve-first-dm-pairing" />[Approve first DM pairing](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#approve-first-dm-pairing)
- <a id="ask-your-agent-2" />[Ask your agent](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#ask-your-agent-2)
- <a id="cli" />[CLI](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#cli)
- <a id="add-your-server-to-the-guild-allowlist" />[Add your server to the guild allowlist](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#add-your-server-to-the-guild-allowlist)
- <a id="ask-your-agent-3" />[Ask your agent](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#ask-your-agent-3)
- <a id="config" />[Config](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#config)
- <a id="allow-responses-without-%40mention" />[Allow responses without @mention](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#allow-responses-without-%40mention)
- <a id="ask-your-agent-4" />[Ask your agent](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#ask-your-agent-4)
- <a id="config-2" />[Config](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#config-2)
- <a id="plan-for-memory-in-guild-channels" />[Plan for memory in guild channels](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#plan-for-memory-in-guild-channels)
- <a id="ask-your-agent-5" />[Ask your agent](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#ask-your-agent-5)
- <a id="manual" />[Manual](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/setup.md#manual)
- <a id="dm-policy" />[DM policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#dm-policy)
- <a id="access-groups" />[Access groups](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#access-groups)
- <a id="guild-policy" />[Guild policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#guild-policy)
- <a id="mentions-and-group-dms" />[Mentions and group DMs](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/access-control.md#mentions-and-group-dms)
- <a id="introductions-when-joining-a-server" />[Introductions when joining a server](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#introductions-when-joining-a-server)
- <a id="reply-tags-and-native-replies" />[Reply tags and native replies](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#reply-tags-and-native-replies)
- <a id="link-previews" />[Link previews](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#link-previews)
- <a id="live-stream-preview" />[Live stream preview](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#live-stream-preview)
- <a id="history-context-and-thread-behavior" />[History, context, and thread behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/threads-and-sessions.md#history-context-and-thread-behavior)
- <a id="thread-bound-sessions-for-subagents" />[Thread-bound sessions for subagents](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/threads-and-sessions.md#thread-bound-sessions-for-subagents)
- <a id="persistent-acp-channel-bindings" />[Persistent ACP channel bindings](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/threads-and-sessions.md#persistent-acp-channel-bindings)
- <a id="reaction-notifications" />[Reaction notifications](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md#reaction-notifications)
- <a id="online-presence-events" />[Online presence events](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md#online-presence-events)
- <a id="ack-reactions" />[Ack reactions](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#ack-reactions)
- <a id="config-writes" />[Config writes](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md#config-writes)
- <a id="gateway-proxy" />[Gateway proxy](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md#gateway-proxy)
- <a id="pluralkit-support" />[PluralKit support](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md#pluralkit-support)
- <a id="outbound-mention-aliases" />[Outbound mention aliases](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/messaging.md#outbound-mention-aliases)
- <a id="presence-configuration" />[Presence configuration](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/events.md#presence-configuration)
- <a id="approvals-in-discord" />[Approvals in Discord](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/rich-messages.md#approvals-in-discord)
- <a id="used-disallowed-intents-or-bot-sees-no-guild-messages" />[Used disallowed intents or bot sees no guild messages](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#used-disallowed-intents-or-bot-sees-no-guild-messages)
- <a id="guild-messages-blocked-unexpectedly" />[Guild messages blocked unexpectedly](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#guild-messages-blocked-unexpectedly)
- <a id="require-mention-false-but-still-blocked" />[Require mention false but still blocked](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#require-mention-false-but-still-blocked)
- <a id="long-running-discord-turns-or-duplicate-replies" />[Long-running Discord turns or duplicate replies](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#long-running-discord-turns-or-duplicate-replies)
- <a id="gateway-metadata-lookup-timeout-warnings" />[Gateway metadata lookup timeout warnings](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#gateway-metadata-lookup-timeout-warnings)
- <a id="gateway-ready-timeout-restarts" />[Gateway READY timeout restarts](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#gateway-ready-timeout-restarts)
- <a id="permissions-audit-mismatches" />[Permissions audit mismatches](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#permissions-audit-mismatches)
- <a id="dm-and-pairing-issues" />[DM and pairing issues](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#dm-and-pairing-issues)
- <a id="bot-to-bot-loops" />[Bot to bot loops](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#bot-to-bot-loops)
- <a id="voice-stt-drops-with-decryptionfailed" />[Voice STT drops with DecryptionFailed(...)](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord/troubleshooting.md#voice-stt-drops-with-decryptionfailed)

## Configuration reference

Primary reference: [Configuration reference - Discord](/gateway/config-channels#discord).

<Accordion title="High-signal Discord fields">

- startup/auth: `enabled`, `token`, `applicationId`, `accounts.*`, `allowBots`
- policy: `groupPolicy`, `dmPolicy`, `allowFrom`, `dm.*`, `guilds.*`, `guilds.*.channels.*`
- group introductions: `joinIntro`, `accounts.*.joinIntro` (default: `true`)
- command: `commands.native`, `commands.allowFrom` (global), `configWrites`, `slashCommand.ephemeral`
- gateway: `proxy`
- reply/history: `replyToMode`, `historyLimit`, `dmHistoryLimit`, `dms.*.historyLimit`
- delivery: `textChunkLimit` (default `2000`), `maxLinesPerMessage` (default `17`)
- streaming: `streaming.mode`, `streaming.chunkMode`, `streaming.preview.*`, `streaming.progress.*`, `streaming.block.*` (legacy flat `streamMode`, `draftChunk`, `blockStreaming`, `blockStreamingCoalesce`, `chunkMode` keys are migrated into `streaming.*` by `openclaw doctor --fix`)
- media: `mediaMaxMb` (caps outbound Discord uploads, default `100`)
- actions: `actions.*`
- presence: `activity`, `status`, `activityType`, `activityUrl`, `autoPresence.*`
- features: `threadBindings`, top-level `bindings[]` (`type: "acp"`), `pluralkit`, `execApprovals`, `intents`, `agentComponents.enabled`, `agentComponents.ttlMs`, `activities`, `heartbeatVisibility`, `responsePrefix`

</Accordion>

### Discord Activities

Set `channels.discord.activities` to let the core `show_widget` tool post self-contained HTML widgets that open inside Discord. The block is opt-in. Discord registers the Activity plumbing statically, but the current-channel presenter stays unavailable and `/discord/activity` remains externally hidden behind the normal 404 until an enabled account has an available bot token, resolved client secret, and application ID. See [Discord Activities](https://github.com/openclaw/openclaw/blob/main/docs/channels/discord-activities.md) for the Developer Portal, tunnel, security, and troubleshooting setup.

- `activities.clientSecret`: OAuth2 client secret for the Discord application; falls back to `DISCORD_CLIENT_SECRET`
- `activities.applicationId`: optional Activity application ID; defaults to the bot application ID learned at gateway startup

## Safety and operations

- Treat bot tokens as secrets (`DISCORD_BOT_TOKEN` preferred in supervised environments).
- `DISCORD_API_URL` overrides the process-wide, versioned Discord REST base (for example,
  `https://discord.example.com/api/v10`). OpenClaw also uses that origin for Gateway discovery,
  WebSocket connections, media, webhooks, OAuth, and command registration; requests do not fall
  back to public Discord while the override is set. Plain HTTP/WS is accepted only on loopback,
  and Discord voice transport is unavailable with the override. Set it in the Gateway process
  environment or global runtime dotenv, not a workspace `.env`.
- Grant least-privilege Discord permissions.
- If command deploy/state is stale, restart the gateway and re-check with `openclaw channels status --probe`.

Discord model-picker preferences and thread bindings use SQLite. Their old
`discord/model-picker-preferences.json` and `discord/thread-bindings.json` files
predate the July 2026 upgrade support window. Doctor preserves these files and
reports recovery guidance instead of importing them. Keep a pre-update backup,
[upgrade through OpenClaw 2026.9.5](https://github.com/Bokanovskii/grogu-openclaw/blob/0eb74144dc6f7e353bda65d9ce67a1def57ad851/docs/install/updating.md#upgrading-very-old-versions),
and run `openclaw doctor --fix` before installing the latest version.
July SQLite state and the July command-deployment cache remain supported.

## Related

<CardGroup cols={2}>
  <Card title="Discord Activities" icon="window" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/discord-activities.md">
    Launch interactive HTML widgets inside Discord.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Pair a Discord user to the gateway.
  </Card>
  <Card title="Reactions" icon="thumbs-up" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/reactions.md">
    Emoji reaction semantics for the `message` tool.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group chat and allowlist behavior.
  </Card>
  <Card title="Channel routing" icon="route" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/channel-routing.md">
    Route inbound messages to agents.
  </Card>
  <Card title="Security" icon="shield" href="/gateway/security">
    Threat model and hardening.
  </Card>
  <Card title="Multi-agent routing" icon="sitemap" href="https://github.com/openclaw/openclaw/blob/main/docs/concepts/multi-agent.md">
    Map guilds and channels to agents.
  </Card>
  <Card title="Slash commands" icon="terminal" href="/tools/slash-commands">
    Native command behavior.
  </Card>
</CardGroup>
