---
summary: "Trust model, safe defaults, and hardening guidance for running OpenClaw"
read_when:
  - Adding features that widen access or automation
  - Reviewing OpenClaw security posture or hardening a deployment
title: "Security"
---

OpenClaw ships with conservative defaults. On a regular host install the Gateway binds to loopback; most chat channels answer an unknown DM sender with a pairing code instead of processing the message; and group access is allowlisted, usually behind a mention gate. The exceptions are deliberate and documented: container images default to an exposed bind (pair that with auth - see the [exposure runbook](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/exposure-runbook.md)), and a few workspace channels such as ClickClack trust workspace membership by default - each channel page states its exact defaults. Run on those defaults and you are in good shape, and one command tells you if you have drifted:

```bash
openclaw security audit
```

The pages below are the deep end: the trust model, what the audit checks, and how to harden further as you expose more surface.

<Note>
  **One trust boundary per gateway.** This guidance assumes one trusted
  boundary per gateway: a single operator, or a team whose members trust
  each other. Group chats and [multi-user](/concepts/multi-user) operation
  are supported deployments inside that boundary. OpenClaw is not a hostile
  multi-tenant security boundary for mutually adversarial users sharing one
  agent or gateway. For mixed-trust or adversarial-user operation, split
  trust boundaries: separate gateway + credentials, ideally separate OS
  users or hosts.
</Note>

Agents with message-tool access can send across conversations and channel providers by default. If your deployment needs messaging confined to the current provider or conversation, configure [cross-provider messaging restrictions](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#cross-provider-messaging).

## Security pages

Understand the model:

- [Security trust model](/gateway/security/trust-model) - One trust boundary per gateway, the boundary matrix, and the findings closed as no-action.
- [Running the security audit](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/running-the-audit.md) - What `openclaw security audit` checks and the order to fix findings in.
- [Security audit checks](/gateway/security/audit-checks) - Reference catalog of every `checkId`, its severity, and its auto-fix support.
- [Threat model](https://github.com/openclaw/openclaw/blob/main/docs/security/THREAT-MODEL-ATLAS.md) - Adversarial threats to the OpenClaw platform and ClawHub, mapped to MITRE ATLAS.

Harden a deployment:

- [Hardened baselines](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/hardened-baseline.md) - Copy/paste configs that keep the Gateway local, paired, and tool-restricted.
- [Access control and allowlists](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md) - DM policy, allowlists, DM session isolation, context visibility, command authorization.
- [Prompt injection](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/prompt-injection.md) - Untrusted content reaching the model, model choice, and the wrapping that bounds it.
- [Tool and agent permissions](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md) - Control-plane tools, node execution, plugins, sandboxing, per-agent profiles.
- [Browser control risks](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/browser-control.md) - What a real browser exposes, and the SSRF policy that bounds it.
- [Network exposure](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md) - Bind, firewall, discovery, Gateway auth, Tailscale, reverse proxy, dangerous flags.
- [Secrets, storage, and logs](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md) - What lands on disk, which files hold credentials, and what transcripts contain.
- [Secure file operations](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secure-file-operations.md) - Root-bounded file access, atomic writes, and archive extraction helpers.
- [Dependency locking](/gateway/security/dependency-locking) - How published packages pin and resolve their dependency graph.

Expose and operate:

- [Gateway exposure runbook](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/exposure-runbook.md) - Pre-flight and rollback checklist before exposing the Gateway beyond loopback.
- [Trusted proxy auth](/gateway/trusted-proxy-auth) - Running the Gateway behind a reverse proxy that supplies the operator identity.
- [Rate limiting](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/rate-limiting.md) - Every Gateway rate limit: lockouts, throttles, caps, and cooldowns.
- [Operator incident response](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md) - Contain, rotate, audit, and collect evidence after a suspected compromise.

Run it from the CLI:

- [`openclaw security`](/cli/security) - Run the audit, read findings, and apply the supported auto-fixes.
- [`openclaw policy`](/cli/policy) - Inspect and test the tool policy the guidance above configures.

## Where each section moved

Every anchor this page used to publish still resolves here. Each entry below carries the original anchor and links to its new home.

**[Security trust model](/gateway/security/trust-model)**

- <a id="scope%3A-one-trust-boundary-per-gateway" /><a id="scope-one-trust-boundary-per-gateway" />[Scope: one trust boundary per gateway](/gateway/security/trust-model#scope-one-trust-boundary-per-gateway)
- <a id="trust-boundary-matrix" />[Trust boundary matrix](/gateway/security/trust-model#trust-boundary-matrix)
- <a id="not-vulnerabilities-by-design" />[Not vulnerabilities by design](/gateway/security/trust-model#not-vulnerabilities-by-design)
- <a id="common-findings-closed-as-no-action" />[Common findings closed as no-action](/gateway/security/trust-model#common-findings-closed-as-no-action)
- <a id="gateway-and-node-trust" />[Gateway and node trust](/gateway/security/trust-model#gateway-and-node-trust)
- <a id="threat-model" />[Threat model](/gateway/security/trust-model#threat-model)
- <a id="reporting-security-issues" />[Reporting security issues](/gateway/security/trust-model#reporting-security-issues)

**[Running the security audit](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/running-the-audit.md)**

- <a id="openclaw-security-audit" />[`openclaw security audit`](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/running-the-audit.md#openclaw-security-audit)
- <a id="what-the-audit-checks-(high-level)" /><a id="what-the-audit-checks-high-level" />[What the audit checks (high level)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/running-the-audit.md#what-the-audit-checks-high-level)
- <a id="priority-order-when-triaging-findings" />[Priority order when triaging findings](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/running-the-audit.md#priority-order-when-triaging-findings)

**[Hardened baselines](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/hardened-baseline.md)**

- <a id="hardened-baseline-in-60-seconds" />[Hardened baseline in 60 seconds](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/hardened-baseline.md#hardened-baseline-in-60-seconds)
- <a id="requester-scoped-controls-and-prompt-context" />[Requester-scoped controls and prompt context](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/hardened-baseline.md#requester-scoped-controls-and-prompt-context)
- <a id="secure-baseline-(copy%2Fpaste)" /><a id="secure-baseline-copy/paste" />[Secure baseline (copy/paste)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/hardened-baseline.md#secure-baseline-copy/paste)
- <a id="separate-numbers-(whatsapp%2C-signal%2C-telegram)" /><a id="separate-numbers-whatsapp-signal-telegram" />[Separate numbers (WhatsApp, Signal, Telegram)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/hardened-baseline.md#separate-numbers-whatsapp-signal-telegram)

**[Access control and allowlists](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md)**

- <a id="dm-access%3A-pairing%2C-allowlist%2C-open%2C-disabled" /><a id="dm-access-pairing-allowlist-open-disabled" />[DM access: pairing, allowlist, open, disabled](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md#dm-access-pairing-allowlist-open-disabled)
- <a id="allowlists-(two-layers)" /><a id="allowlists-two-layers" />[Allowlists (two layers)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md#allowlists-two-layers)
- <a id="dm-session-isolation-(multi-user-mode)" /><a id="dm-session-isolation-multi-user-mode" />[DM session isolation (multi-user mode)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md#dm-session-isolation-multi-user-mode)
- <a id="context-visibility-vs-trigger-authorization" />[Context visibility vs trigger authorization](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md#context-visibility-vs-trigger-authorization)
- <a id="command-authorization" />[Command authorization](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/access-control.md#command-authorization)

**[Prompt injection](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/prompt-injection.md)**

- <a id="prompt-injection" />[Prompt injection](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/prompt-injection.md#prompt-injection)
- <a id="external-content-and-untrusted-input-wrapping" />[External content and untrusted-input wrapping](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/prompt-injection.md#external-content-and-untrusted-input-wrapping)
- <a id="bypass-flags-(keep-off-in-production)" /><a id="bypass-flags-keep-off-in-production" />[Bypass flags (keep off in production)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/prompt-injection.md#bypass-flags-keep-off-in-production)
- <a id="reasoning-and-verbose-output-in-groups" />[Reasoning and verbose output in groups](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/prompt-injection.md#reasoning-and-verbose-output-in-groups)

**[Tool and agent permissions](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md)**

- <a id="control-plane-tools" />[Control plane tools](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#control-plane-tools)
- <a id="node-execution-(system.run)" /><a id="node-execution-system-run" />[Node execution (`system.run`)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#node-execution-system-run)
- <a id="dynamic-skills-(watcher-%2F-remote-nodes)" /><a id="dynamic-skills-watcher-/-remote-nodes" />[Dynamic skills (watcher / remote nodes)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#dynamic-skills-watcher-/-remote-nodes)
- <a id="plugins" />[Plugins](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#plugins)
- <a id="sandboxing" />[Sandboxing](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#sandboxing)
- <a id="sub-agent-delegation-guardrail" />[Sub-agent delegation guardrail](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#sub-agent-delegation-guardrail)
- <a id="read-only-mode" />[Read-only mode](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#read-only-mode)
- <a id="per-agent-access-profiles-(multi-agent)" /><a id="per-agent-access-profiles-multi-agent" />[Per-agent access profiles (multi-agent)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#per-agent-access-profiles-multi-agent)
- <a id="full-access-(no-sandbox)" /><a id="full-access-no-sandbox" />[Full access (no sandbox)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#full-access-no-sandbox)
- <a id="read-only-tools-%2B-read-only-workspace" /><a id="read-only-tools-+-read-only-workspace" />[Read-only tools + read-only workspace](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#read-only-tools-+-read-only-workspace)
- <a id="no-filesystem%2Fshell-access-(provider-messaging-allowed)" /><a id="no-filesystem/shell-access-provider-messaging-allowed" />[No filesystem/shell access (provider messaging allowed)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/tool-permissions.md#no-filesystem/shell-access-provider-messaging-allowed)

**[Browser control risks](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/browser-control.md)**

- <a id="browser-control-risks" />[Browser control risks](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/browser-control.md#browser-control-risks)
- <a id="browser-ssrf-policy-(strict-by-default)" /><a id="browser-ssrf-policy-strict-by-default" />[Browser SSRF policy (strict by default)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/browser-control.md#browser-ssrf-policy-strict-by-default)

**[Network exposure](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md)**

- <a id="network-exposure" />[Network exposure](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#network-exposure)
- <a id="bind%2C-port%2C-firewall" /><a id="bind-port-firewall" />[Bind, port, firewall](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#bind-port-firewall)
- <a id="docker-port-publishing-with-ufw" />[Docker port publishing with UFW](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#docker-port-publishing-with-ufw)
- <a id="mdns%2Fbonjour-discovery" /><a id="mdns/bonjour-discovery" />[mDNS/Bonjour discovery](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#mdns/bonjour-discovery)
- <a id="gateway-websocket-auth" />[Gateway WebSocket auth](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#gateway-websocket-auth)
- <a id="tailscale-serve-identity-headers" />[Tailscale Serve identity headers](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#tailscale-serve-identity-headers)
- <a id="reverse-proxy-configuration" />[Reverse proxy configuration](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#reverse-proxy-configuration)
- <a id="hsts-and-origin-notes" />[HSTS and origin notes](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#hsts-and-origin-notes)
- <a id="control-ui-over-http" />[Control UI over HTTP](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#control-ui-over-http)
- <a id="insecure%2Fdangerous-flags" /><a id="insecure/dangerous-flags" />[Insecure/dangerous flags](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#insecure/dangerous-flags)
- <a id="flags-tracked-by-the-audit-today" />[Flags tracked by the audit today](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#flags-tracked-by-the-audit-today)
- <a id="all-dangerous-dangerously-keys-in-the-config-schema" />[All dangerous*/dangerously* keys in the config schema](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/network-exposure.md#all-dangerous-dangerously-keys-in-the-config-schema)

**[Secrets, storage, and logs](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md)**

- <a id="deployment-and-host-trust" />[Deployment and host trust](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#deployment-and-host-trust)
- <a id="secrets-on-disk" />[Secrets on disk](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#secrets-on-disk)
- <a id="credential-storage-map" />[Credential storage map](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#credential-storage-map)
- <a id="file-permissions" />[File permissions](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#file-permissions)
- <a id="workspace-.env-files" /><a id="workspace-env-files" />[Workspace `.env` files](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#workspace-env-files)
- <a id="logs-and-transcripts" />[Logs and transcripts](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#logs-and-transcripts)
- <a id="secret-scanning" />[Secret scanning](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/secrets-and-storage.md#secret-scanning)

**[Operator incident response](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md)**

- <a id="incident-response" />[Incident response](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md#incident-response)
- <a id="contain" />[Contain](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md#contain)
- <a id="rotate-(assume-compromise-if-secrets-leaked)" /><a id="rotate-assume-compromise-if-secrets-leaked" />[Rotate (assume compromise if secrets leaked)](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md#rotate-assume-compromise-if-secrets-leaked)
- <a id="audit" />[Audit](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md#audit)
- <a id="collect-for-a-report" />[Collect for a report](https://github.com/openclaw/openclaw/blob/main/docs/gateway/security/operator-incident-response.md#collect-for-a-report)
