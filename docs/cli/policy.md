---
summary: "CLI reference for `openclaw policy` conformance checks"
read_when:
  - You want to check OpenClaw settings against an authored policy.jsonc
  - You want policy findings in doctor lint
  - You need a policy attestation hash for audit evidence
title: "Policy"
---

# `openclaw policy`

`openclaw policy` is provided by the bundled Policy plugin. It is an enterprise
conformance layer over existing OpenClaw settings, not a second configuration
system. You author requirements in `policy.jsonc`; OpenClaw observes the active
workspace as evidence; policy reports drift through `doctor --lint`. Policy
does not enforce tool calls or rewrite runtime behavior at request time, and it
does not attest per-agent credential stores such as `openclaw-agent.sqlite`.

Policy checks configured channels, MCP servers, model providers, network SSRF
posture, ingress/channel access, Gateway exposure and node command posture,
authored message-routing checks,
agent workspace access, sandbox posture, data-handling posture, secret
provider/auth profile posture, and governed tool metadata (the `## Tools` section of `AGENTS.md`). Use it
when a workspace needs a durable, checkable statement such as "Telegram must
not be enabled" or "governed tools must declare risk and owner metadata." If
you only need local behavior with no attestation or drift detection, plain
config is enough.

Separately, [`openclaw agent exec`](/cli/agent#agent-exec) applies an isolated
implicit policy config for each run: the agent sandbox is off, Gateway-host
execution is fully allowed, and filesystem tools are restricted to `--cwd`.

## Detailed topics

<CardGroup cols={3}>
  <Card title="Author a policy file" href="https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/authoring.md" icon="pen">
    Enable the plugin and write `policy.jsonc`, with an example covering every section.
  </Card>
  <Card title="Policy rule reference" href="https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md" icon="table-list">
    Every rule namespace, the OpenClaw state it observes, and when to use it.
  </Card>
  <Card title="Scoped overlays" href="https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/scopes.md" icon="layer-group">
    Hold named agents or channels to stricter rules than the baseline.
  </Card>
  <Card title="Run checks" href="https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/running-checks.md" icon="play">
    `policy check`, `policy compare`, and the plugin config behind them.
  </Card>
  <Card title="Accept policy state" href="https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/attestation.md" icon="stamp">
    Evidence, attestation hashes, and `policy watch` drift detection.
  </Card>
  <Card title="Findings and repair" href="https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/findings.md" icon="list-check">
    Every check id, what `doctor --fix` repairs, and exit codes.
  </Card>
</CardGroup>

- <a id="quick-start"></a>[Quick start](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/authoring.md#quick-start)
  - <a id="policy-rule-reference"></a>[Policy rule reference](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#policy-rule-reference)
    - <a id="scoped-overlays"></a>[Scoped overlays](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/scopes.md#scoped-overlays)
    - <a id="channels"></a>[Channels](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#channels)
    - <a id="mcp-servers"></a>[MCP servers](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#mcp-servers)
    - <a id="model-providers"></a>[Model providers](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#model-providers)
    - <a id="network"></a>[Network](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#network)
    - <a id="message-routing"></a>[Message routing](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#message-routing)
    - <a id="ingress-and-channel-access"></a>[Ingress and channel access](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#ingress-and-channel-access)
    - <a id="gateway"></a>[Gateway](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#gateway)
    - <a id="agent-workspace"></a>[Agent workspace](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#agent-workspace)
    - <a id="sandbox-posture"></a>[Sandbox posture](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#sandbox-posture)
    - <a id="data-handling"></a>[Data Handling](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#data-handling)
    - <a id="secrets"></a>[Secrets](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#secrets)
    - <a id="exec-approvals"></a>[Exec approvals](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#exec-approvals)
    - <a id="auth-profiles"></a>[Auth profiles](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#auth-profiles)
    - <a id="tool-metadata"></a>[Tool metadata](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#tool-metadata)
    - <a id="tool-posture"></a>[Tool posture](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/rules.md#tool-posture)
- <a id="run-checks"></a>[Run checks](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/running-checks.md#run-checks)
- <a id="configure-policy"></a>[Configure policy](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/running-checks.md#configure-policy)
- <a id="accept-policy-state"></a>[Accept policy state](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/attestation.md#accept-policy-state)
- <a id="findings"></a>[Findings](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/findings.md#findings)
- <a id="repair"></a>[Repair](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/findings.md#repair)
- <a id="exit-codes"></a>[Exit codes](https://github.com/openclaw/openclaw/blob/main/docs/cli/policy/findings.md#exit-codes)

## Related

- [Doctor lint mode](/cli/doctor#lint-mode)
- [Path CLI](/cli/path)
- [Policy plugin reference](https://github.com/openclaw/openclaw/blob/main/docs/plugins/reference/policy.md) — the plugin that adds these policy-backed doctor checks
