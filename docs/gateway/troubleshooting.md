---
summary: "Index of the deep gateway troubleshooting runbook, grouped by symptom area"
read_when:
  - The troubleshooting hub pointed you here for deeper diagnosis
  - You need stable symptom based runbook sections with exact commands
title: "Troubleshooting"
sidebarTitle: "Troubleshooting"
---

This is the deep runbook. Start at [/help/troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/help/troubleshooting.md) for the fast triage flow first.

## Command ladder

Run in this order:

```bash
openclaw status
openclaw gateway status
openclaw logs --follow
openclaw doctor
openclaw channels status --probe
```

Healthy signals:

- `openclaw gateway status` shows `Runtime: running`, a successful connectivity check, and a `Capability: ...` line.
- `openclaw doctor` reports no blocking config/service issues.
- `openclaw channels status --probe` shows live per-account transport status and, where supported, `works` or `audit ok`.

## Symptom index

This page is an index. The runbook sections are documented on six pages,
grouped by symptom area. Open the page that matches what you are seeing.

| Page                                                                                                                                        | Read it when                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Updates and rollbacks](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md)               | An update, downgrade, or split-brain install left the Gateway down or mismatched.            |
| [Skills and model providers](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md)     | A skill root is skipped, or provider calls fail with 429, 403, or silent agent-run errors.   |
| [Agent replies and Control UI](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md) | A run fails with a storage error, no reply arrives, or the Control UI will not connect.      |
| [Gateway service and process](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/gateway-service-and-process.md)   | The service will not run or stay up, macOS supervision misbehaves, or memory forces an exit. |
| [Config validation and checks](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md) | The Gateway rejected a config, or check warnings appear in status and doctor output.         |
| [Channel delivery and tools](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md)     | A channel connects but does not deliver, or a node or browser tool call fails.               |

## Where each section moved

Every anchor this page used to publish is kept here, so an existing link such
as `/gateway/troubleshooting#gateway-rejected-invalid-config` still resolves. Each entry points at
the page that now holds the content.

- <a id="after-an-update" />[After an update](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#after-an-update)
- <a id="prepared-model-runtime-publication-timeout" />[Prepared model runtime publication timeout](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#prepared-model-runtime-publication-timeout)
- <a id="split-brain-installs-and-newer-config-guard" />[Split brain installs and newer config guard](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#split-brain-installs-and-newer-config-guard)
- <a id="fix-path" />[Fix PATH](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#fix-path)
- <a id="reinstall-the-gateway-service" />[Reinstall the gateway service](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#reinstall-the-gateway-service)
- <a id="remove-stale-wrappers" />[Remove stale wrappers](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#remove-stale-wrappers)
- <a id="protocol-mismatch-after-rollback" />[Protocol mismatch after rollback](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/updates-and-rollbacks.md#protocol-mismatch-after-rollback)
- <a id="skill-symlink-skipped-as-path-escape" />[Skill symlink skipped as path escape](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#skill-symlink-skipped-as-path-escape)
- <a id="anthropic-429-extra-usage-required-for-long-context" />[Anthropic 429 extra usage required for long context](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#anthropic-429-extra-usage-required-for-long-context)
- <a id="use-a-standard-context-window" />[Use a standard context window](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#use-a-standard-context-window)
- <a id="use-an-eligible-credential" />[Use an eligible credential](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#use-an-eligible-credential)
- <a id="configure-fallback-models" />[Configure fallback models](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#configure-fallback-models)
- <a id="upstream-403-blocked-responses" />[Upstream 403 blocked responses](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#upstream-403-blocked-responses)
- <a id="local-openai-compatible-backend-passes-direct-probes-but-agent-runs-fail" />[Local OpenAI-compatible backend passes direct checks but agent runs fail](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#local-openai-compatible-backend-passes-direct-probes-but-agent-runs-fail)
- <a id="common-signatures" />[Common signatures (local backend)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#common-signatures)
- <a id="fix-options" />[Fix options (local backend)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/skills-and-model-providers.md#fix-options)
- <a id="agent-run-failed-with-a-storage-error" />[Agent run failed with a storage error](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#agent-run-failed-with-a-storage-error)
- <a id="no-replies" />[No replies](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#no-replies)
- <a id="dashboard-control-ui-connectivity" />[Dashboard control UI connectivity](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#dashboard-control-ui-connectivity)
- <a id="connect-auth-signatures" />[Connect / auth signatures](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#connect-auth-signatures)
- <a id="auth-detail-codes-quick-map" />[Auth detail codes quick map](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#auth-detail-codes-quick-map)
- <a id="wait-for-connect-challenge" />[Wait for connect.challenge](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#wait-for-connect-challenge)
- <a id="sign-the-payload" />[Sign the payload](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#sign-the-payload)
- <a id="send-the-device-nonce" />[Send the device nonce](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/agent-replies-and-control-ui.md#send-the-device-nonce)
- <a id="gateway-service-not-running" />[Gateway service not running](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/gateway-service-and-process.md#gateway-service-not-running)
- <a id="common-signatures-1" />[Common signatures (gateway service)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/gateway-service-and-process.md#common-signatures)
- <a id="macos-gateway-silently-stops-responding%2C-then-resumes-when-you-touch-the-dashboard" /><a id="macos-gateway-silently-stops-responding-then-resumes-when-you-touch-the-dashboard" />[macOS gateway silently stops responding, then resumes when you touch the dashboard](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/gateway-service-and-process.md#macos-gateway-silently-stops-responding-then-resumes-when-you-touch-the-dashboard)
- <a id="macos-launchd-supervisor-loop-with-duplicate-gateway%2Fnode-launchagents" /><a id="macos-launchd-supervisor-loop-with-duplicate-gateway/node-launchagents" />[macOS launchd supervisor loop with duplicate gateway/node LaunchAgents](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/gateway-service-and-process.md#macos-launchd-supervisor-loop-with-duplicate-gateway%2Fnode-launchagents)
- <a id="gateway-exits-during-high-memory-use" />[Gateway exits during high memory use](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/gateway-service-and-process.md#gateway-exits-during-high-memory-use)
- <a id="gateway-rejected-invalid-config" />[Gateway rejected invalid config](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md#gateway-rejected-invalid-config)
- <a id="what-happened" />[What happened](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md#what-happened)
- <a id="inspect-and-repair" />[Inspect and repair](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md#inspect-and-repair)
- <a id="common-signatures-2" />[Common signatures (invalid config)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md#common-signatures)
- <a id="fix-options-1" />[Fix options (invalid config)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md#fix-options)
- <a id="gateway-probe-warnings" />[Gateway check warnings](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/config-validation-and-probes.md#gateway-probe-warnings)
- <a id="channel-connected%2C-messages-not-flowing" /><a id="channel-connected-messages-not-flowing" />[Channel connected, messages not flowing](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#channel-connected-messages-not-flowing)
- <a id="cron-and-heartbeat-delivery" />[Cron and heartbeat delivery](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#cron-and-heartbeat-delivery)
- <a id="common-signatures-3" />[Common signatures (cron and heartbeat)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#common-signatures)
- <a id="node-paired%2C-tool-fails" /><a id="node-paired-tool-fails" />[Node paired, tool fails](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#node-paired-tool-fails)
- <a id="browser-tool-fails" />[Browser tool fails](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#browser-tool-fails)
- <a id="plugin-executable-signatures" />[Plugin / executable signatures](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#plugin-executable-signatures)
- <a id="chrome-mcp-existing-session-signatures" />[Chrome MCP / existing-session signatures](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#chrome-mcp-existing-session-signatures)
- <a id="element-screenshot-upload-signatures" />[Element / screenshot / upload signatures](https://github.com/openclaw/openclaw/blob/main/docs/gateway/troubleshooting/channel-delivery-and-tools.md#element-screenshot-upload-signatures)

## If you upgraded and something suddenly broke

Most post-upgrade breakage is config drift or stricter defaults now being enforced.

<AccordionGroup>
  <Accordion title="1. Auth and URL override behavior changed">
    ```bash
    openclaw gateway status
    openclaw config get gateway.mode
    openclaw config get gateway.remote.url
    openclaw config get gateway.auth.mode
    ```

    What to check:

    - If `gateway.mode=remote`, CLI calls may be targeting remote while your local service is fine.
    - Explicit `--url` calls do not fall back to stored credentials.

    Common signatures:

    - `gateway connect failed:` → wrong URL target.
    - `unauthorized` → endpoint reachable but wrong auth.

  </Accordion>
  <Accordion title="2. Bind and auth guardrails are stricter">
    ```bash
    openclaw config get gateway.bind
    openclaw config get gateway.auth.mode
    openclaw config get gateway.auth.token
    openclaw gateway status
    openclaw logs --follow
    ```

    What to check:

    - Non-loopback binds (`lan`, `tailnet`, `custom`) need a valid gateway auth path: shared token/password auth, or a correctly configured non-loopback `trusted-proxy` deployment.
    - Old keys like `gateway.token` do not replace `gateway.auth.token`.

    Common signatures:

    - `refusing to bind gateway ... without auth` → non-loopback bind without a valid gateway auth path.
    - a failed connectivity check while runtime is running → gateway alive but inaccessible with current auth/url.

  </Accordion>
  <Accordion title="3. Pairing and device identity state changed">
    ```bash
    openclaw devices list
    openclaw pairing list --channel <channel> [--account <id>]
    openclaw logs --follow
    openclaw doctor
    ```

    What to check:

    - Pending device approvals for dashboard/nodes.
    - Pending DM pairing approvals after policy or identity changes.

    Common signatures:

    - `device identity required` → device auth not satisfied.
    - `pairing required` → sender/device must be approved.

  </Accordion>
</AccordionGroup>

If the service config and runtime still disagree after checks, reinstall service metadata from the same profile/state directory:

```bash
openclaw gateway install --force
openclaw gateway restart
```

Related:

- [Authentication](/gateway/authentication)
- [Background exec and process tool](/gateway/background-process)
- [Node pairing](https://github.com/openclaw/openclaw/blob/main/docs/gateway/pairing.md)

## Related

- [Diagnostics flags](https://github.com/openclaw/openclaw/blob/main/docs/diagnostics/flags.md)
- [Doctor](/gateway/doctor)
- [FAQ](https://github.com/openclaw/openclaw/blob/main/docs/help/faq.md)
- [Gateway runbook](/gateway)
