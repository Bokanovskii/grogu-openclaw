---
summary: "Nodes: pairing, capabilities, permissions, and CLI helpers for camera/screen/device/notifications/system and the macOS widget panel"
read_when:
  - Pairing iOS/watchOS/Android nodes to a gateway
  - Enabling isolated OpenClaw session hosting on a paired node
  - Using node camera or screen capture for agent context
  - Presenting a hosted widget on a Mac
  - Adding new node commands or CLI helpers
title: "Nodes"
doc-schema-version: 1
---

A **node** is a companion device (macOS/iOS/watchOS/Android/headless) that connects to the Gateway with `role: "node"` and exposes a command surface (e.g. `camera.*`, `device.*`, `notifications.*`, `system.*`) via `node.invoke`. Most nodes use the Gateway WebSocket on the operator port. The optional direct Apple Watch node uses signed HTTPS polling on that same port because watchOS blocks generic low-level networking for ordinary apps. Protocol details: [Gateway protocol](/gateway/protocol).

macOS can also run in **node mode**: the menu bar app connects to the Gateway's
WS server as one node (so `openclaw nodes …` works against this Mac). The app
adds native widget-panel, camera, screen, notification, and computer-control commands
to the same node-host command surface used by `openclaw node run`. Do not start a
second CLI node on that Mac; the app runs the matching CLI node-host runtime as
an internal worker and remains the sole Gateway connection and node identity.
The app's **Instances** UI shows each device under a friendly hardware name; see
[Device model database](https://github.com/openclaw/openclaw/blob/main/docs/reference/device-models.md) for how Apple model
identifiers are vendored and mapped.

Nodes are **peripherals**, not gateways: they don't run the gateway service, and channel messages (Telegram, WhatsApp, etc.) land on the gateway, not on nodes.

Troubleshooting runbook: [/nodes/troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/nodes/troubleshooting.md)

## Node pages

Set up a node:

- [Node pairing and status](https://github.com/openclaw/openclaw/blob/main/docs/nodes/pairing-and-status.md) - Approve a node, read its status and host stats, and upgrade a fleet in order.
- [Run a node host](/nodes/node-host) - Foreground, service, SSH-tunnel, and headless hosts, their identity state, and system commands.

Give a node work:

- [Run commands on a node](https://github.com/openclaw/openclaw/blob/main/docs/nodes/node-exec.md) - Allowlist commands, point exec at a node, invoke raw RPC, and bind a target.
- [Node-hosted MCP servers and skills](https://github.com/openclaw/openclaw/blob/main/docs/nodes/mcp-and-skills.md) - Publish MCP tools, skills, and local model inference from the node machine.
- [Host OpenClaw sessions on a node](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-hosting.md) - Worker session hosting, device placement, capacity, and container isolation.
- [Node session catalogs](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-catalogs.md) - Codex, Claude, OpenCode, and Pi sessions discovered on the Gateway and paired nodes.
- [Node file transfers](https://github.com/openclaw/openclaw/blob/main/docs/nodes/file-transfers.md) - Terminal uploads and the File Transfer plugin's directory listing, fetch, and write tools.

Govern and invoke device capabilities:

- [Node command policy](https://github.com/openclaw/openclaw/blob/main/docs/nodes/command-policy.md) - Platform default allowlists, dangerous-command opt-ins, and the `gateway.nodes` config.
- [Node device commands](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md) - Widget panel, camera, screen recording, location, SMS, and device data helpers.

Node capabilities in depth:

- [Active computer presence](https://github.com/openclaw/openclaw/blob/main/docs/nodes/presence.md) - Which Mac the Gateway treats as active, and where node alerts land.
- [Camera capture](https://github.com/openclaw/openclaw/blob/main/docs/nodes/camera.md) - Per-platform photo and clip limits and the capture pipeline.
- [Computer use](https://github.com/openclaw/openclaw/blob/main/docs/nodes/computer-use.md) - Desktop control on a paired node, and the gates around it.
- [Location command](https://github.com/openclaw/openclaw/blob/main/docs/nodes/location-command.md) - Full parameter and response shape for `location.get`.
- [Talk mode](/nodes/talk) - Live voice conversation on a node.
- [Voice wake](/nodes/voicewake) - Wake-word capture on a node.
- [Media understanding](/nodes/media-understanding) - How the agent reads node-captured media.
- [Media playback](https://github.com/openclaw/openclaw/blob/main/docs/nodes/media-playback.md) - Playing audio and video through a node.
- [Image and media support](https://github.com/openclaw/openclaw/blob/main/docs/nodes/images.md) - Image formats and attachment handling.
- [Audio and voice notes](/nodes/audio) - Audio capture and voice-note handling.
- [Node troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/nodes/troubleshooting.md) - Pairing, foreground, permission, and tool failures.
- [`openclaw nodes`](/cli/nodes) - CLI reference for listing, inspecting, and managing nodes.

## Where each section moved

Every anchor this page used to publish still resolves here. Each entry below carries the original anchor and links to its new home.

**[Node pairing and status](https://github.com/openclaw/openclaw/blob/main/docs/nodes/pairing-and-status.md)**

- <a id="pairing-%2B-status" /><a id="pairing-+-status" />[Pairing + status](https://github.com/openclaw/openclaw/blob/main/docs/nodes/pairing-and-status.md#pairing-+-status)
- <a id="version-skew-and-upgrade-order" />[Version skew and upgrade order](https://github.com/openclaw/openclaw/blob/main/docs/nodes/pairing-and-status.md#version-skew-and-upgrade-order)

**[Run a node host](/nodes/node-host)**

- <a id="remote-node-host-(system.run)" /><a id="remote-node-host-system-run" />[Remote node host (system.run)](/nodes/node-host#remote-node-host-system-run)
- <a id="gateway-deployments-that-cannot-host-nodes" />[Gateway deployments that cannot host nodes](/nodes/node-host#gateway-deployments-that-cannot-host-nodes)
- <a id="start-a-node-host-(foreground)" /><a id="start-a-node-host-foreground" />[Start a node host (foreground)](/nodes/node-host#start-a-node-host-foreground)
- <a id="remote-gateway-via-ssh-tunnel-(loopback-bind)" /><a id="remote-gateway-via-ssh-tunnel-loopback-bind" />[Remote gateway via SSH tunnel (loopback bind)](/nodes/node-host#remote-gateway-via-ssh-tunnel-loopback-bind)
- <a id="restrict-the-node-command-surface" />[Restrict the node command surface](/nodes/node-host#restrict-the-node-command-surface)
- <a id="start-a-node-host-(service)" /><a id="start-a-node-host-service" />[Start a node host (service)](/nodes/node-host#start-a-node-host-service)
- <a id="pair-%2B-name" /><a id="pair-+-name" />[Pair + name](/nodes/node-host#pair-+-name)
- <a id="headless-identity-state" />[Headless identity state](/nodes/node-host#headless-identity-state)
- <a id="system-commands-(node-host-%2F-mac-node)" /><a id="system-commands-node-host-/-mac-node" />[System commands (node host / mac node)](/nodes/node-host#system-commands-node-host-/-mac-node)
- <a id="headless-node-host-(cross-platform)" /><a id="headless-node-host-cross-platform" />[Headless node host (cross-platform)](/nodes/node-host#headless-node-host-cross-platform)
- <a id="mac-node-mode" />[Mac node mode](/nodes/node-host#mac-node-mode)

**[Node-hosted MCP servers and skills](https://github.com/openclaw/openclaw/blob/main/docs/nodes/mcp-and-skills.md)**

- <a id="node-hosted-mcp-servers" />[Node-hosted MCP servers](https://github.com/openclaw/openclaw/blob/main/docs/nodes/mcp-and-skills.md#node-hosted-mcp-servers)
- <a id="node-hosted-skills" />[Node-hosted skills](https://github.com/openclaw/openclaw/blob/main/docs/nodes/mcp-and-skills.md#node-hosted-skills)
- <a id="local-model-inference" />[Local model inference](https://github.com/openclaw/openclaw/blob/main/docs/nodes/mcp-and-skills.md#local-model-inference)

**[Run commands on a node](https://github.com/openclaw/openclaw/blob/main/docs/nodes/node-exec.md)**

- <a id="allowlist-the-commands" />[Allowlist the commands](https://github.com/openclaw/openclaw/blob/main/docs/nodes/node-exec.md#allowlist-the-commands)
- <a id="point-exec-at-the-node" />[Point exec at the node](https://github.com/openclaw/openclaw/blob/main/docs/nodes/node-exec.md#point-exec-at-the-node)
- <a id="invoking-commands" />[Invoking commands](https://github.com/openclaw/openclaw/blob/main/docs/nodes/node-exec.md#invoking-commands)
- <a id="exec-node-binding" />[Exec node binding](https://github.com/openclaw/openclaw/blob/main/docs/nodes/node-exec.md#exec-node-binding)

**[Node session catalogs](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-catalogs.md)**

- <a id="codex-sessions-and-transcripts" />[Codex sessions and transcripts](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-catalogs.md#codex-sessions-and-transcripts)
- <a id="claude-sessions-and-transcripts" />[Claude sessions and transcripts](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-catalogs.md#claude-sessions-and-transcripts)
- <a id="opencode-and-pi-sessions" />[OpenCode and Pi sessions](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-catalogs.md#opencode-and-pi-sessions)

- <a id="openclaw-sessions-and-transcripts" />[OpenClaw sessions and transcripts](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-catalogs.md#openclaw-sessions-and-transcripts)

**[Host OpenClaw sessions on a node](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-hosting.md)**

- <a id="host-openclaw-sessions" />[Host OpenClaw sessions](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-hosting.md#host-openclaw-sessions)
- <a id="isolate-hosted-worker-sessions-in-containers" />[Isolate hosted worker sessions in containers](https://github.com/openclaw/openclaw/blob/main/docs/nodes/session-hosting.md#isolate-hosted-worker-sessions-in-containers)

**[Node file transfers](https://github.com/openclaw/openclaw/blob/main/docs/nodes/file-transfers.md)**

- <a id="terminal-file-uploads" />[Terminal file uploads](https://github.com/openclaw/openclaw/blob/main/docs/nodes/file-transfers.md#terminal-file-uploads)
- <a id="agent-file-transfers" />[Agent file transfers](https://github.com/openclaw/openclaw/blob/main/docs/nodes/file-transfers.md#agent-file-transfers)

**[Node command policy](https://github.com/openclaw/openclaw/blob/main/docs/nodes/command-policy.md)**

- <a id="command-policy" />[Command policy](https://github.com/openclaw/openclaw/blob/main/docs/nodes/command-policy.md#command-policy)
- <a id="config-(openclaw.json)" /><a id="config-openclaw-json" />[Config (`openclaw.json`)](https://github.com/openclaw/openclaw/blob/main/docs/nodes/command-policy.md#config-openclaw-json)
- <a id="permissions-map" />[Permissions map](https://github.com/openclaw/openclaw/blob/main/docs/nodes/command-policy.md#permissions-map)

**[Node device commands](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md)**

- <a id="macos-widget-panel" />[macOS widget panel](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md#macos-widget-panel)
- <a id="photos-%2B-videos-(node-camera)" /><a id="photos-+-videos-node-camera" />[Photos + videos (node camera)](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md#photos-+-videos-node-camera)
- <a id="screen-recordings-(nodes)" /><a id="screen-recordings-nodes" />[Screen recordings (nodes)](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md#screen-recordings-nodes)
- <a id="location-(nodes)" /><a id="location-nodes" />[Location (nodes)](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md#location-nodes)
- <a id="sms-(android-nodes)" /><a id="sms-android-nodes" />[SMS (Android nodes)](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md#sms-android-nodes)
- <a id="device-and-personal-data-commands" />[Device and personal data commands](https://github.com/openclaw/openclaw/blob/main/docs/nodes/device-commands.md#device-and-personal-data-commands)
