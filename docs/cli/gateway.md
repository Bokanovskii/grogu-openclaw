---
summary: "OpenClaw Gateway CLI (`openclaw gateway`) — run, query, and discover gateways"
read_when:
  - Running the Gateway from the CLI (dev or servers)
  - Debugging Gateway auth, bind modes, and connectivity
  - Discovering gateways via Bonjour (local + wide-area DNS-SD)
  - Integrating an external Gateway process supervisor
title: "Gateway"
sidebarTitle: "Gateway"
---

The Gateway is OpenClaw's WebSocket server (channels, nodes, sessions, hooks). All subcommands on the pages listed here live under `openclaw gateway ...`.

`openclaw daemon ...` is a legacy alias for the service-control subcommands; see [`openclaw daemon`](/cli/daemon).

<CardGroup cols={3}>
  <Card title="Bonjour discovery" href="https://github.com/openclaw/openclaw/blob/main/docs/gateway/bonjour.md">
    Local mDNS + wide-area DNS-SD setup.
  </Card>
  <Card title="Discovery overview" href="https://github.com/openclaw/openclaw/blob/main/docs/gateway/discovery.md">
    How OpenClaw advertises and finds gateways.
  </Card>
  <Card title="Configuration" href="/gateway/configuration">
    Top-level gateway config keys.
  </Card>
</CardGroup>

## Gateway CLI pages

This page is an index. Five pages document `openclaw gateway`, one per reader
job. Open the page that matches your task.

| Page                                                                                                                  | Read it when                                                                       |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Run the Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md)                         | You are starting the Gateway, tuning its run options, or reading its shared token. |
| [Restart and supervision](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/restart-and-supervision.md) | You are restarting the Gateway, or an external supervisor owns its lifecycle.      |
| [Query a running Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md)                   | You want health, status, stability, diagnostics, or a direct RPC call.             |
| [Manage the Gateway service](/cli/gateway/service)                                                                    | You are installing, starting, stopping, or repairing the native service.           |
| [Discover gateways (Bonjour)](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/discovery.md)           | You are looking for gateways over mDNS or wide-area DNS-SD.                        |

`openclaw gateway install` installs and starts the service. `--force` reinstalls an existing install and may restart a running Gateway. Finish offline configuration and runtime repairs before installation.

## Where each section moved

Every anchor from the previous single-page version still resolves here, so an
existing link such as `/cli/gateway#manage-the-gateway-service` keeps working.
Each entry points at the page that now holds the content.

- <a id="run-the-gateway" />[Run the Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#run-the-gateway)
- <a id="options" />[Options](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#options)
- <a id="reveal-the-configured-token" />[Reveal the configured token](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#reveal-the-configured-token)
- <a id="restart-the-gateway" />[Restart the Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/restart-and-supervision.md#restart-the-gateway)
- <a id="install-identity" />[Install identity](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/restart-and-supervision.md#install-identity)
- <a id="external-supervisors" />[External supervisors](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/restart-and-supervision.md#external-supervisors)
- <a id="gateway-profiling" />[Gateway profiling](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/restart-and-supervision.md#gateway-profiling)
- <a id="query-a-running-gateway" />[Query a running Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#query-a-running-gateway)
- <a id="gateway-health" />[`gateway health`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-health)
- <a id="gateway-usage-cost" />[`gateway usage-cost`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-usage-cost)
- <a id="gateway-stability" />[`gateway stability`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-stability)
- <a id="gateway-diagnostics-export" />[`gateway diagnostics export`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-diagnostics-export)
- <a id="gateway-status" />[`gateway status`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-status)
- <a id="gateway-probe" />[`gateway probe`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-probe)
- <a id="remote-over-ssh-(mac-app-parity)" />[Remote over SSH (Mac app parity)](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#remote-over-ssh-%28mac-app-parity%29)
- <a id="gateway-call-%3Cmethod%3E" />[`gateway call <method>`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-call-%3Cmethod%3E)
- <a id="gateway-suspend" />[`gateway suspend`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-suspend)
- <a id="gateway-resume-%3Csuspensionid%3E" />[`gateway resume <suspensionId>`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-resume-%3Csuspensionid%3E)
- <a id="manage-the-gateway-service" />[Manage the Gateway service](/cli/gateway/service#manage-the-gateway-service)
- <a id="recover-an-unreadable-native-service-definition" />[Recover an unreadable native service definition](/cli/gateway/service#recover-an-unreadable-native-service-definition)
- <a id="lifecycle-requests-from-gateway-chat" />[Lifecycle requests from Gateway chat](/cli/gateway/service#lifecycle-requests-from-gateway-chat)
- <a id="install-with-a-wrapper" />[Install with a wrapper](/cli/gateway/service#install-with-a-wrapper)
- <a id="discover-gateways-(bonjour)" />[Discover gateways (Bonjour)](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/discovery.md#discover-gateways-%28bonjour%29)
- <a id="gateway-discover" />[`gateway discover`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/discovery.md#gateway-discover)
- <a id="remote-over-ssh-mac-app-parity" />[Remote over SSH (Mac app parity)](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#remote-over-ssh-mac-app-parity)
- <a id="gateway-call-&lt;method&gt;" />[`gateway call <method>`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-call-%3Cmethod%3E)
- <a id="gateway-resume-&lt;suspensionid&gt;" />[`gateway resume <suspensionId>`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#gateway-resume-%3Csuspensionid%3E)
- <a id="discover-gateways-bonjour" />[Discover gateways (Bonjour)](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/discovery.md#discover-gateways-bonjour)

Option, tab, and panel anchors:

- <a id="startup-behavior" />[Startup behavior](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#startup-behavior)
- <a id="param-port" />[`--port`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-port)
- <a id="param-bind" />[`--bind`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-bind)
- <a id="param-token" />[`--token`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-token)
- <a id="param-auth" />[`--auth`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-auth)
- <a id="param-password" />[`--password`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-password)
- <a id="param-tailscale" />[`--tailscale`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-tailscale)
- <a id="param-allow-unconfigured" />[`--allow-unconfigured`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-allow-unconfigured)
- <a id="param-dev" />[`--dev`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-dev)
- <a id="param-ambient-channels" />[`--ambient-channels`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-ambient-channels)
- <a id="param-dev-ambient-channels" />[`--dev-ambient-channels`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-dev-ambient-channels)
- <a id="param-reset" />[`--reset`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-reset)
- <a id="param-force" />[`--force`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-force)
- <a id="param-verbose" />[`--verbose`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-verbose)
- <a id="param-cli-backend-logs" />[`--cli-backend-logs`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-cli-backend-logs)
- <a id="param-ws-log" />[`--ws-log`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-ws-log)
- <a id="param-compact" />[`--compact`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-compact)
- <a id="param-raw-stream" />[`--raw-stream`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/running.md#param-raw-stream)
- <a id="output-modes" />[Output modes](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#output-modes)
- <a id="shared-options" />[Shared options](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#shared-options)
- <a id="param-port-1" />[`--port`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-port)
- <a id="param-days" />[`--days`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-days)
- <a id="param-agent" />[`--agent`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-agent)
- <a id="param-all-agents" />[`--all-agents`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-all-agents)
- <a id="param-limit" />[`--limit`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-limit)
- <a id="param-type" />[`--type`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-type)
- <a id="param-since-seq" />[`--since-seq`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-since-seq)
- <a id="param-bundle-path" />[`--bundle`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-bundle-path)
- <a id="param-export" />[`--export`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-export)
- <a id="privacy-and-bundle-behavior" />[Privacy and bundle behavior](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#privacy-and-bundle-behavior)
- <a id="param-log-lines" />[`--log-lines`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-log-lines)
- <a id="param-log-bytes" />[`--log-bytes`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-log-bytes)
- <a id="param-url" />[`--url`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-url)
- <a id="param-token-1" />[`--token`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-token)
- <a id="param-password-1" />[`--password`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-password)
- <a id="param-timeout" />[`--timeout`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-timeout)
- <a id="param-no-stability-bundle" />[`--no-stability-bundle`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-no-stability-bundle)
- <a id="param-json" />[`--json`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-json)
- <a id="param-url-1" />[`--url`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-url-1)
- <a id="param-port-2" />[`--port`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-port-1)
- <a id="param-token-2" />[`--token`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-token-1)
- <a id="param-password-2" />[`--password`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-password-1)
- <a id="param-timeout-1" />[`--timeout`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-timeout-1)
- <a id="param-no-probe" />[`--no-probe`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-no-probe)
- <a id="param-deep" />[`--deep`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-deep)
- <a id="param-require-rpc" />[`--require-rpc`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-require-rpc)
- <a id="status-semantics" />[Status semantics](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#status-semantics)
- <a id="linux-systemd-auth-drift-checks" />[Linux systemd auth-drift checks](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#linux-systemd-auth-drift-checks)
- <a id="param-port-3" />[`--port`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-port-2)
- <a id="interpretation" />[Interpretation](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#interpretation)
- <a id="json-output" />[JSON output](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#json-output)
- <a id="common-warning-codes" />[Common warning codes](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#common-warning-codes)
- <a id="param-ssh" />[`--ssh`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-ssh)
- <a id="param-ssh-auto" />[`--ssh-auto`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-ssh-auto)
- <a id="param-params" />[`--params`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-params)
- <a id="param-url-2" />[`--url`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-url-2)
- <a id="param-port-4" />[`--port`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-port-3)
- <a id="param-token-3" />[`--token`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-token-2)
- <a id="param-password-3" />[`--password`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-password-2)
- <a id="param-timeout-2" />[`--timeout`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-timeout-2)
- <a id="param-expect-final" />[`--expect-final`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-expect-final)
- <a id="param-json-1" />[`--json`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/query.md#param-json-1)
- <a id="command-options" />[Command options](/cli/gateway/service#command-options)
- <a id="service-runtime" />[Service runtime](/cli/gateway/service#service-runtime)
- <a id="lifecycle-behavior" />[Lifecycle behavior](/cli/gateway/service#lifecycle-behavior)
- <a id="managed-gateway-heap-sizing" />[Managed Gateway heap sizing](/cli/gateway/service#managed-gateway-heap-sizing)
- <a id="auth-and-secretrefs-at-install-time" />[Auth and SecretRefs at install time](/cli/gateway/service#auth-and-secretrefs-at-install-time)
- <a id="param-timeout-3" />[`--timeout`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/discovery.md#param-timeout)
- <a id="param-json-2" />[`--json`](https://github.com/openclaw/openclaw/blob/main/docs/cli/gateway/discovery.md#param-json)

## Related

- [CLI reference](/cli)
- [Gateway runbook](/gateway)
