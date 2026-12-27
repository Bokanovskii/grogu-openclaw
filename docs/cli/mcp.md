---
summary: "Expose OpenClaw channel conversations over MCP and manage saved MCP server definitions"
read_when:
  - Connecting Codex, Claude Code, or another MCP client to OpenClaw-backed channels
  - Running `openclaw mcp serve`
  - Managing OpenClaw-saved MCP server definitions
title: "MCP"
sidebarTitle: "MCP"
---

`openclaw mcp` has two jobs:

- run OpenClaw as an MCP server with `openclaw mcp serve`
- manage OpenClaw-managed outbound MCP server definitions with `list`, `show`, `status`, `doctor`, `probe`, `add`, `set`, `configure`, `tools`, `login`, `logout`, `reload`, and `unset`

`serve` is OpenClaw acting as an MCP server. The other subcommands are OpenClaw acting as an MCP client-side registry for servers its own runtimes may consume later.

<Note>
  `list`, `show`, `set`, and `unset` only read and write OpenClaw-managed `mcp.servers` entries in OpenClaw config. They do not include mcporter servers from `config/mcporter.json`; use `mcporter list` for that registry.
</Note>

Use [`openclaw acp`](/cli/acp) when OpenClaw should host a coding harness session itself and route that runtime through ACP.

## Choose the right MCP path

| Goal                                                                | Use                                                                  | Why                                                                                                             |
| ------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Let an external MCP client read/send OpenClaw channel conversations | `openclaw mcp serve`                                                 | OpenClaw is the MCP server and exposes Gateway-backed conversations over stdio.                                 |
| Save third-party MCP servers for OpenClaw-managed agent runs        | `openclaw mcp add`, `set`, `configure`, `tools`, `login`             | OpenClaw is the MCP client-side registry and later projects those servers into eligible runtimes.               |
| Check a saved server without running an agent turn                  | `openclaw mcp status`, `doctor`, `probe`                             | `status` and `doctor` inspect config; `probe` opens a live MCP connection and lists capabilities.               |
| Edit MCP config from a browser                                      | Control UI `/settings/mcp` (`/mcp` alias)                            | The page shows inventory, enablement, OAuth/filter summaries, command hints, and a scoped `mcp` editor.         |
| Give Codex app-server a scoped native MCP server                    | `mcp.servers.<name>.codex`                                           | The `codex` block only affects Codex app-server thread projection and is stripped before native config handoff. |
| Run ACP-hosted harness sessions                                     | [`openclaw acp`](/cli/acp) and [ACP Agents](/tools/acp-agents-setup) | ACP bridge mode does not accept per-session MCP server injection; configure gateway/plugin bridges instead.     |

<Tip>
If you are not sure which path you need, start with `openclaw mcp status --verbose`. It shows what OpenClaw has saved without starting any MCP servers.
</Tip>

## MCP pages

This page is an index. `openclaw mcp` has six pages, one per reader job. Open
the page that matches your task.

| Page                                                                                                  | Read it when                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Run OpenClaw as an MCP server](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md) | An MCP client should read or send OpenClaw channel conversations through `openclaw mcp serve`. |
| [Manage saved MCP servers](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md)   | You are saving, inspecting, or approving third-party MCP servers for OpenClaw-managed runs.    |
| [JSON output shapes](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/json-output.md)      | You are scripting against `status --json`, `doctor --json`, or `probe --json`.                 |
| [Transports and OAuth](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md)     | You need a transport config field, or you are running the MCP OAuth login flow.                |
| [MCP in the Control UI](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/control-ui.md)    | You want to edit or inspect MCP config from a browser.                                         |
| [MCP Apps](/cli/mcp/apps)                                                                             | You are enabling or securing the MCP Apps host bridge.                                         |

## Where each section moved

Every anchor from the previous single-page version still resolves here, so an
existing link such as `/cli/mcp#bridge-tools` keeps working. Each entry points at
the page that now holds the content.

- <a id="openclaw-as-an-mcp-server" />[OpenClaw as an MCP server](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#openclaw-as-an-mcp-server)
- <a id="when-to-use-serve" />[When to use serve](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#when-to-use-serve)
- <a id="how-it-works" />[How it works](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#how-it-works)
- <a id="client-spawns-the-bridge" />[Client spawns the bridge](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#client-spawns-the-bridge)
- <a id="bridge-connects-to-gateway" />[Bridge connects to Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#bridge-connects-to-gateway)
- <a id="sessions-become-mcp-conversations" />[Sessions become MCP conversations](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#sessions-become-mcp-conversations)
- <a id="live-events-queue" />[Live events queue](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#live-events-queue)
- <a id="optional-claude-push" />[Optional Claude push](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#optional-claude-push)
- <a id="important-behavior" />[Important behavior](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#important-behavior)
- <a id="choose-a-client-mode" />[Choose a client mode](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#choose-a-client-mode)
- <a id="generic-mcp-clients" />[Generic MCP clients](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#generic-mcp-clients)
- <a id="claude-code" />[Claude Code](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#claude-code)
- <a id="what-serve-exposes" />[What serve exposes](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#what-serve-exposes)
- <a id="usage" />[Usage](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#usage)
- <a id="local-gateway" />[Local Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#local-gateway)
- <a id="remote-gateway-token" />[Remote Gateway (token)](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#remote-gateway-token)
- <a id="remote-gateway-password" />[Remote Gateway (password)](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#remote-gateway-password)
- <a id="verbose-%2F-claude-off" />[Verbose / Claude off](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#verbose-%2F-claude-off)
- <a id="bridge-tools" />[Bridge tools](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#bridge-tools)
- <a id="conversations-list" />[conversations_list](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#conversations-list)
- <a id="conversation-get" />[conversation_get](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#conversation-get)
- <a id="messages-read" />[messages_read](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#messages-read)
- <a id="attachments-fetch" />[attachments_fetch](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#attachments-fetch)
- <a id="events-poll" />[events_poll](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#events-poll)
- <a id="events-wait" />[events_wait](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#events-wait)
- <a id="messages-send" />[messages_send](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#messages-send)
- <a id="permissions-list-open" />[permissions_list_open](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#permissions-list-open)
- <a id="permissions-respond" />[permissions_respond](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#permissions-respond)
- <a id="event-model" />[Event model](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#event-model)
- <a id="claude-channel-notifications" />[Claude channel notifications](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#claude-channel-notifications)
- <a id="off" />[off](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#off)
- <a id="on" />[on](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#on)
- <a id="auto-default" />[auto (default)](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#auto-default)
- <a id="mcp-client-config" />[MCP client config](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#mcp-client-config)
- <a id="options" />[Options](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#options)
- <a id="param-url" />[--url](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-url)
- <a id="param-token" />[--token](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-token)
- <a id="param-token-file" />[--token-file](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-token-file)
- <a id="param-password" />[--password](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-password)
- <a id="param-password-file" />[--password-file](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-password-file)
- <a id="param-claude-channel-mode" />[--claude-channel-mode](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-claude-channel-mode)
- <a id="param-v-verbose" />[-v, --verbose](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#param-v-verbose)
- <a id="security-and-trust-boundary" />[Security and trust boundary](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#security-and-trust-boundary)
- <a id="testing" />[Testing](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#testing)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#troubleshooting)
- <a id="no-conversations-returned" />[No conversations returned](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#no-conversations-returned)
- <a id="events-poll-or-events-wait-misses-older-messages" />[events_poll or events_wait misses older messages](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#events-poll-or-events-wait-misses-older-messages)
- <a id="claude-notifications-do-not-show-up" />[Claude notifications do not show up](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#claude-notifications-do-not-show-up)
- <a id="approvals-are-missing" />[Approvals are missing](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#approvals-are-missing)
- <a id="openclaw-as-an-mcp-client-registry" />[OpenClaw as an MCP client registry](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#openclaw-as-an-mcp-client-registry)
- <a id="important-behavior-1" />[Important behavior](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#important-behavior)
- <a id="codex-tool-approvals" />[Codex tool approvals](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#codex-tool-approvals)
- <a id="saved-mcp-server-definitions" />[Saved MCP server definitions](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#saved-mcp-server-definitions)
- <a id="common-server-recipes" />[Common server recipes](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#common-server-recipes)
- <a id="filesystem" />[Filesystem](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#filesystem)
- <a id="memory" />[Memory](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#memory)
- <a id="local-script" />[Local script](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#local-script)
- <a id="remote-http" />[Remote HTTP](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#remote-http)
- <a id="desktop%2Fcua" />[Desktop/CUA](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/registry.md#desktop%2Fcua)
- <a id="json-output-shapes" />[JSON output shapes](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/json-output.md#json-output-shapes)
- <a id="status-json" />[status --json](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/json-output.md#status-json)
- <a id="doctor-json" />[doctor --json](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/json-output.md#doctor-json)
- <a id="probe-json" />[probe --json](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/json-output.md#probe-json)
- <a id="stdio-transport" />[Stdio transport](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#stdio-transport)
- <a id="sse-%2F-http-transport" />[SSE / HTTP transport](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#sse-%2F-http-transport)
- <a id="sse-/-http-transport" />[SSE / HTTP transport](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#sse-/-http-transport)
- <a id="oauth-workflow" />[OAuth workflow](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#oauth-workflow)
- <a id="save-the-server" />[Save the server](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#save-the-server)
- <a id="start-login" />[Start login](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#start-login)
- <a id="use-the-manual-fallback-when-needed" />[Use the manual fallback when needed](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#use-the-manual-fallback-when-needed)
- <a id="check-authorization" />[Check authorization](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#check-authorization)
- <a id="clear-credentials" />[Clear credentials](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#clear-credentials)
- <a id="streamable-http-transport" />[Streamable HTTP transport](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md#streamable-http-transport)
- <a id="control-ui" />[Control UI](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/control-ui.md#control-ui)
- <a id="mcp-apps" />[MCP Apps](/cli/mcp/apps#mcp-apps)
- <a id="current-limits" />[Current limits](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/serve.md#current-limits)

## Related

- [Connect MCP servers](https://github.com/openclaw/openclaw/blob/main/docs/tools/mcp.md)
- [CLI reference](/cli)
- [Plugins](/cli/plugins)
- [`openclaw attach`](/cli/attach) — launch Claude Code with a temporary session-scoped Gateway MCP grant
