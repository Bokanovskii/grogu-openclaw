---
summary: "Native iMessage support via imsg (JSON-RPC over stdio), with private API actions for replies, tapbacks, effects, polls, attachments, and group management. Preferred for new OpenClaw iMessage setups when host requirements fit."
read_when:
  - Setting up iMessage support
  - Debugging iMessage send/receive
title: "iMessage"
---

<Note>
For the usual OpenClaw iMessage deployment, run the Gateway and `imsg` on the same signed-in macOS Messages host. If your Gateway runs elsewhere, point `channels.imessage.cliPath` at a transparent SSH wrapper that runs `imsg` on the Mac.

**Inbound recovery is automatic.** After a bridge or gateway restart, iMessage replays the messages missed while it was down and suppresses the stale "backlog bomb" Apple can flush after a Push recovery, deduping so nothing is dispatched twice. There is no config to enable — see [Inbound recovery after a bridge or gateway restart](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#inbound-recovery-after-a-bridge-or-gateway-restart).
</Note>

<Warning>
BlueBubbles support was removed. Migrate `channels.bluebubbles` configs to `channels.imessage`. OpenClaw supports iMessage through `imsg` only. Start with [BlueBubbles removal and the imsg iMessage path](https://github.com/openclaw/openclaw/blob/main/docs/announcements/bluebubbles-imessage.md) for the short announcement, or [Coming from BlueBubbles](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage-from-bluebubbles.md) for the full migration table.
</Warning>

Status: native external CLI integration. The Gateway spawns `imsg rpc` and speaks JSON-RPC over stdio — no separate daemon or port. Private API mode is strongly encouraged for a complete iMessage channel. Replies, tapbacks, effects, polls, attachment replies, and group actions require `imsg launch` and a successful private API check.

For the common local setup, OpenClaw setup can offer a user-confirmed Homebrew install or update for `imsg` on the signed-in Messages Mac. Manual setup and SSH-wrapper topologies remain operator-managed: install or update `imsg` in the same user context that will run the Gateway or wrapper.

<CardGroup cols={3}>
  <Card title="Setup" icon="rocket" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md">
    Install the plugin, set up `imsg`, and grant the macOS permissions.
  </Card>
  <Card title="Private API" icon="wand-sparkles" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/private-api.md">
    Disable SIP, inject the helper, and unlock the native actions.
  </Card>
  <Card title="Troubleshooting" icon="wrench" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md">
    Fixes for silent inbound, ignored chats, and failed attachments.
  </Card>
</CardGroup>

## What each page covers

- [iMessage setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md) — install the plugin, set up `imsg` on the Messages Mac, and grant Full Disk Access and Automation.
- [Enabling the imsg private API](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/private-api.md) — the SIP and library-validation procedure, helper injection, and what stays available when SIP stays on.
- [iMessage access control and routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md) — DM and group policy, mention gating, per-group prompts, ACP bindings, and config writes.
- [iMessage deployment patterns](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/deployment.md) — dedicated bot macOS user, remote Mac over Tailscale, multi-account, and DM history.
- [iMessage media and attachments](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/media.md) — attachment ingestion and staging, outbound chunking, and delivery target formats.
- [iMessage private API actions](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md) — tapbacks, threaded replies, effects, native polls, approval controls, and question reactions.
- [iMessage message behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md) — split-send DM coalescing and automatic inbound recovery after a restart.
- [iMessage troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md) — symptom-first fixes and the configuration reference links.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/imessage#troubleshooting` still resolves. Each entry points at the page that now holds the content.

- <a id="install-the-plugin" />[Install the plugin](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#install-the-plugin)
- <a id="quick-setup" />[Quick setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#quick-setup)
- <a id="requirements-and-permissions-(macos)" />[Requirements and permissions (macOS)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#requirements-and-permissions-(macos)>)
- <a id="enabling-the-imsg-private-api" />[Enabling the imsg private API](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/private-api.md#enabling-the-imsg-private-api)
- <a id="setup" />[Setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/private-api.md#setup)
- <a id="when-sip-stays-enabled" />[When SIP stays enabled](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/private-api.md#when-sip-stays-enabled)
- <a id="access-control-and-routing" />[Access control and routing](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md#access-control-and-routing)
- <a id="acp-conversation-bindings" />[ACP conversation bindings](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md#acp-conversation-bindings)
- <a id="deployment-patterns" />[Deployment patterns](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/deployment.md#deployment-patterns)
- <a id="media%2C-chunking%2C-and-delivery-targets" />[Media, chunking, and delivery targets](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/media.md#media%2C-chunking%2C-and-delivery-targets)
- <a id="private-api-actions" />[Private API actions](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#private-api-actions)
- <a id="config-writes" />[Config writes](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md#config-writes)
- <a id="coalescing-split-send-dms-command--url-in-one-composition" />[Coalescing split-send DMs (command + URL in one composition)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#coalescing-split-send-dms-command--url-in-one-composition)
- <a id="coalescing-split-send-dms-(command-%2B-url-in-one-composition)" />[Coalescing split-send DMs (command + URL in one composition)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#coalescing-split-send-dms-(command-%2B-url-in-one-composition)>)
- <a id="inbound-recovery-after-a-bridge-or-gateway-restart" />[Inbound recovery after a bridge or gateway restart](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#inbound-recovery-after-a-bridge-or-gateway-restart)
- <a id="operator-visible-signal" />[Operator-visible signal](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#operator-visible-signal)
- <a id="migration" />[Migration](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#migration)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#troubleshooting)
- <a id="configuration-reference-pointers" />[Configuration reference pointers](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#configuration-reference-pointers)
- <a id="requirements-and-permissions-macos" />[Requirements and permissions (macOS)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#requirements-and-permissions-macos)
- <a id="media-chunking-and-delivery-targets" />[Media, chunking, and delivery targets](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/media.md#media-chunking-and-delivery-targets)
- <a id="coalescing-split-send-dms-command-+-url-in-one-composition" />[Coalescing split-send DMs (command + URL in one composition)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/messaging.md#coalescing-split-send-dms-command-+-url-in-one-composition)
- <a id="local-mac-fast-path" />[Local Mac (fast path)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#local-mac-fast-path)
- <a id="install-and-verify-imsg" />[Install and verify imsg](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#install-and-verify-imsg)
- <a id="configure-openclaw" />[Configure OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#configure-openclaw)
- <a id="start-gateway" />[Start gateway](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#start-gateway)
- <a id="approve-first-dm-pairing-default-dmpolicy" />[Approve first DM pairing (default dmPolicy)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#approve-first-dm-pairing-default-dmpolicy)
- <a id="remote-mac-over-ssh" />[Remote Mac over SSH](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#remote-mac-over-ssh)
- <a id="ssh-wrapper-sends-fail-with-appleevents-1743" />[SSH wrapper sends fail with AppleEvents -1743](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/setup.md#ssh-wrapper-sends-fail-with-appleevents-1743)
- <a id="dm-policy" />[DM policy](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md#dm-policy)
- <a id="group-policy-%2B-mentions" />[Group policy + mentions](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md#group-policy-%2B-mentions)
- <a id="sessions-and-deterministic-replies" />[Sessions and deterministic replies](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/access-control.md#sessions-and-deterministic-replies)
- <a id="dedicated-bot-macos-user-separate-imessage-identity" />[Dedicated bot macOS user (separate iMessage identity)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/deployment.md#dedicated-bot-macos-user-separate-imessage-identity)
- <a id="remote-mac-over-tailscale-example" />[Remote Mac over Tailscale (example)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/deployment.md#remote-mac-over-tailscale-example)
- <a id="multi-account-pattern" />[Multi-account pattern](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/deployment.md#multi-account-pattern)
- <a id="direct-message-history" />[Direct-message history](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/deployment.md#direct-message-history)
- <a id="attachments-and-media" />[Attachments and media](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/media.md#attachments-and-media)
- <a id="outbound-text-and-chunking" />[Outbound text and chunking](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/media.md#outbound-text-and-chunking)
- <a id="addressing-formats" />[Addressing formats](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/media.md#addressing-formats)
- <a id="available-actions" />[Available actions](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#available-actions)
- <a id="message-ids" />[Message IDs](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#message-ids)
- <a id="capability-detection" />[Capability detection](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#capability-detection)
- <a id="read-receipts-and-typing" />[Read receipts and typing](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#read-receipts-and-typing)
- <a id="inbound-tapbacks" />[Inbound tapbacks](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#inbound-tapbacks)
- <a id="approval-polls-and-reactions" />[Approval polls and reactions](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#approval-polls-and-reactions)
- <a id="question-reactions-1-2-3-4" />[Question reactions (1️⃣ / 2️⃣ / 3️⃣ / 4️⃣)](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/rich-messages.md#question-reactions-1-2-3-4)
- <a id="imsg-not-found-or-rpc-unsupported" />[imsg not found or RPC unsupported](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#imsg-not-found-or-rpc-unsupported)
- <a id="messages-send-but-inbound-imessages-do-not-arrive" />[Messages send but inbound iMessages do not arrive](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#messages-send-but-inbound-imessages-do-not-arrive)
- <a id="gateway-is-not-running-on-macos" />[Gateway is not running on macOS](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#gateway-is-not-running-on-macos)
- <a id="dms-are-ignored" />[DMs are ignored](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#dms-are-ignored)
- <a id="group-messages-are-ignored" />[Group messages are ignored](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#group-messages-are-ignored)
- <a id="remote-attachments-fail" />[Remote attachments fail](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#remote-attachments-fail)
- <a id="macos-permission-prompts-were-missed" />[macOS permission prompts were missed](https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage/troubleshooting.md#macos-permission-prompts-were-missed)

## Related

<CardGroup cols={2}>
  <Card title="Channels Overview" icon="list" href="/channels">
    All supported channels.
  </Card>
  <Card title="Coming from BlueBubbles" icon="right-left" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/imessage-from-bluebubbles.md">
    Config translation table and step-by-step cutover.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    DM authentication and pairing flow.
  </Card>
  <Card title="Reactions" icon="thumbs-up" href="https://github.com/openclaw/openclaw/blob/main/docs/tools/reactions.md">
    Emoji reaction semantics for the `message` tool.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group chat behavior and mention gating.
  </Card>
  <Card title="Channel routing" icon="route" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/channel-routing.md">
    Session routing for messages.
  </Card>
  <Card title="Configuration reference" icon="sliders" href="/gateway/config-channels#imessage">
    Full iMessage field reference.
  </Card>
  <Card title="RPC adapters" icon="plug" href="https://github.com/openclaw/openclaw/blob/main/docs/reference/rpc.md">
    The line-delimited JSON-RPC stdio protocol OpenClaw speaks to `imsg rpc`.
  </Card>
  <Card title="macOS VMs" icon="display" href="https://github.com/openclaw/openclaw/blob/main/docs/install/macos-vm.md">
    Run OpenClaw in a sandboxed macOS VM, local or hosted, when you want iMessage isolated from your main Mac.
  </Card>
</CardGroup>
