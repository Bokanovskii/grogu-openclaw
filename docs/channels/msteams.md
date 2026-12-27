---
summary: "Microsoft Teams bot support status, capabilities, and configuration"
read_when:
  - Working on Microsoft Teams channel features
title: "Microsoft Teams"
---

Status: text + DM attachments are supported; channel/group file sending requires `sharePointSiteId` + Graph permissions (see [Sending files in group chats](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#sending-files-in-group-chats)). Polls and approval prompts are sent via Adaptive Cards. Message actions expose explicit `upload-file` for file-first sends.

<CardGroup cols={3}>
  <Card title="Setup" icon="rocket" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md">
    Register the bot and install the Teams app.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Teams DMs default to pairing mode.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair playbooks.
  </Card>
</CardGroup>

## What each page covers

- [Microsoft Teams setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md) — install the plugin, register the bot and Teams app, and run against a dev tunnel.
- [Microsoft Teams access control](/channels/msteams/access-control) — DM and group policy, team and channel allowlists, and conversation IDs.
- [Microsoft Teams authentication](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md) — certificate and managed identity auth instead of a client secret.
- [Microsoft Teams manifest and permissions](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md) — the app manifest, RSC permissions, and the Graph permissions each capability needs.
- [Microsoft Teams configuration](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/configuration.md) — `channels.msteams` keys, environment variables, and history limits.
- [Microsoft Teams message behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md) — session routing, reply style, attachments, and file sending.
- [Microsoft Teams cards and actions](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md) — approvals, polls, presentation cards, member info, and target formats.
- [Microsoft Teams troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md) — known limitations, common failures, and reference links.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/msteams#reply-style-threads-vs-posts` still resolves. Each entry points at the page that now holds the content.

- <a id="bundled-plugin" />[Bundled plugin](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#bundled-plugin)
- <a id="quick-setup" />[Quick setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#quick-setup)
- <a id="goals" />[Goals](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#goals)
- <a id="config-writes" />[Config writes](/channels/msteams/access-control#config-writes)
- <a id="access-control-(dms-%2B-groups)" />[Access control (DMs + groups)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/access-control.md#access-control-(dms-%2B-groups)>)
- <a id="access-control-dms-+-groups" />[Access control (DMs + groups)](/channels/msteams/access-control#access-control-dms-+-groups)
- <a id="how-it-works" />[How it works](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#how-it-works)
- <a id="step-1%3A-create-azure-bot" />[Step 1: Create Azure Bot](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-1%3A-create-azure-bot)
- <a id="step-1-create-azure-bot" />[Step 1: Create Azure Bot](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-1-create-azure-bot)
- <a id="step-2%3A-get-credentials" />[Step 2: Get credentials](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-2%3A-get-credentials)
- <a id="step-2-get-credentials" />[Step 2: Get credentials](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-2-get-credentials)
- <a id="step-3%3A-configure-messaging-endpoint" />[Step 3: Configure messaging endpoint](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-3%3A-configure-messaging-endpoint)
- <a id="step-3-configure-messaging-endpoint" />[Step 3: Configure messaging endpoint](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-3-configure-messaging-endpoint)
- <a id="step-4%3A-enable-teams-channel" />[Step 4: Enable Teams channel](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-4%3A-enable-teams-channel)
- <a id="step-4-enable-teams-channel" />[Step 4: Enable Teams channel](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-4-enable-teams-channel)
- <a id="step-5%3A-build-teams-app-manifest" />[Step 5: Build Teams app manifest](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-5%3A-build-teams-app-manifest)
- <a id="step-5-build-teams-app-manifest" />[Step 5: Build Teams app manifest](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-5-build-teams-app-manifest)
- <a id="step-6%3A-configure-openclaw" />[Step 6: Configure OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-6%3A-configure-openclaw)
- <a id="step-6-configure-openclaw" />[Step 6: Configure OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-6-configure-openclaw)
- <a id="step-7%3A-run-the-gateway" />[Step 7: Run the gateway](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-7%3A-run-the-gateway)
- <a id="step-7-run-the-gateway" />[Step 7: Run the gateway](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#step-7-run-the-gateway)
- <a id="federated-authentication-(certificate-plus-managed-identity)" />[Federated authentication (certificate plus managed identity)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#federated-authentication-(certificate-plus-managed-identity)>)
- <a id="federated-authentication-certificate-plus-managed-identity" />[Federated authentication (certificate plus managed identity)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#federated-authentication-certificate-plus-managed-identity)
- <a id="option-a%3A-certificate-based-authentication" />[Option A: Certificate-based authentication](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#option-a%3A-certificate-based-authentication)
- <a id="option-a-certificate-based-authentication" />[Option A: Certificate-based authentication](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#option-a-certificate-based-authentication)
- <a id="option-b%3A-azure-managed-identity" />[Option B: Azure Managed Identity](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#option-b%3A-azure-managed-identity)
- <a id="option-b-azure-managed-identity" />[Option B: Azure Managed Identity](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#option-b-azure-managed-identity)
- <a id="aks-workload-identity-setup" />[AKS Workload Identity setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#aks-workload-identity-setup)
- <a id="auth-type-comparison" />[Auth type comparison](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/authentication.md#auth-type-comparison)
- <a id="local-development-(tunneling)" />[Local development (tunneling)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#local-development-(tunneling)>)
- <a id="local-development-tunneling" />[Local development (tunneling)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#local-development-tunneling)
- <a id="testing-the-bot" />[Testing the bot](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/setup.md#testing-the-bot)
- <a id="environment-variables" />[Environment variables](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/configuration.md#environment-variables)
- <a id="member-info-action" />[Member info action](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#member-info-action)
- <a id="history-context" />[History context](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/configuration.md#history-context)
- <a id="current-teams-rsc-permissions-(manifest)" />[Current Teams RSC permissions (manifest)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#current-teams-rsc-permissions-(manifest)>)
- <a id="current-teams-rsc-permissions-manifest" />[Current Teams RSC permissions (manifest)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#current-teams-rsc-permissions-manifest)
- <a id="example-teams-manifest-(redacted)" />[Example Teams manifest (redacted)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#example-teams-manifest-(redacted)>)
- <a id="example-teams-manifest-redacted" />[Example Teams manifest (redacted)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#example-teams-manifest-redacted)
- <a id="manifest-caveats-(must-have-fields)" />[Manifest caveats (must-have fields)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#manifest-caveats-(must-have-fields)>)
- <a id="manifest-caveats-must-have-fields" />[Manifest caveats (must-have fields)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#manifest-caveats-must-have-fields)
- <a id="updating-an-existing-app" />[Updating an existing app](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#updating-an-existing-app)
- <a id="capabilities%3A-rsc-only-vs-graph" />[Capabilities: RSC only vs Graph](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#capabilities%3A-rsc-only-vs-graph)
- <a id="capabilities-rsc-only-vs-graph" />[Capabilities: RSC only vs Graph](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#capabilities-rsc-only-vs-graph)
- <a id="with-teams-rsc-only-(app-installed%2C-no-graph-api-permissions)" />[With **Teams RSC only** (app installed, no Graph API permissions)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#with-teams-rsc-only-(app-installed%2C-no-graph-api-permissions)>)
- <a id="with-teams-rsc-only-app-installed-no-graph-api-permissions" />[With **Teams RSC only** (app installed, no Graph API permissions)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#with-teams-rsc-only-app-installed-no-graph-api-permissions)
- <a id="with-teams-rsc-%2B-microsoft-graph-application-permissions" />[With **Teams RSC + Microsoft Graph Application permissions**](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#with-teams-rsc-%2B-microsoft-graph-application-permissions)
- <a id="with-teams-rsc-+-microsoft-graph-application-permissions" />[With **Teams RSC + Microsoft Graph Application permissions**](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#with-teams-rsc-+-microsoft-graph-application-permissions)
- <a id="rsc-vs-graph-api" />[RSC vs Graph API](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#rsc-vs-graph-api)
- <a id="graph-enabled-media-%2B-history" />[Graph-enabled media + history](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#graph-enabled-media-%2B-history)
- <a id="graph-enabled-media-+-history" />[Graph-enabled media + history](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#graph-enabled-media-+-history)
- <a id="channel%2Fgroup-file-recovery-(graphmediafallback)" />[Channel/group file recovery (`graphMediaFallback`)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#channel%2Fgroup-file-recovery-(graphmediafallback)>)
- <a id="channel/group-file-recovery-graphmediafallback" />[Channel/group file recovery (`graphMediaFallback`)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/manifest-and-permissions.md#channel/group-file-recovery-graphmediafallback)
- <a id="known-limitations" />[Known limitations](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#known-limitations)
- <a id="webhook-timeouts" />[Webhook timeouts](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#webhook-timeouts)
- <a id="teams-cloud-and-service-url-support" />[Teams cloud and service URL support](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#teams-cloud-and-service-url-support)
- <a id="formatting" />[Formatting](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#formatting)
- <a id="configuration" />[Configuration](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/configuration.md#configuration)
- <a id="routing-and-sessions" />[Routing and sessions](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#routing-and-sessions)
- <a id="reply-style%3A-threads-vs-posts" />[Reply style: threads vs posts](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#reply-style%3A-threads-vs-posts)
- <a id="reply-style-threads-vs-posts" />[Reply style: threads vs posts](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#reply-style-threads-vs-posts)
- <a id="resolution-precedence" />[Resolution precedence](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#resolution-precedence)
- <a id="thread-context-preservation" />[Thread context preservation](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#thread-context-preservation)
- <a id="attachments-and-images" />[Attachments and images](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#attachments-and-images)
- <a id="sending-files-in-group-chats" />[Sending files in group chats](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#sending-files-in-group-chats)
- <a id="why-group-chats-need-sharepoint" />[Why group chats need SharePoint](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#why-group-chats-need-sharepoint)
- <a id="setup" />[Setup](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#setup)
- <a id="sharing-behavior" />[Sharing behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#sharing-behavior)
- <a id="fallback-behavior" />[Fallback behavior](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#fallback-behavior)
- <a id="files-stored-location" />[Files stored location](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/messaging.md#files-stored-location)
- <a id="native-approval-cards" />[Native approval cards](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#native-approval-cards)
- <a id="polls-(adaptive-cards)" />[Polls (Adaptive Cards)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#polls-(adaptive-cards)>)
- <a id="polls-adaptive-cards" />[Polls (Adaptive Cards)](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#polls-adaptive-cards)
- <a id="presentation-cards" />[Presentation cards](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#presentation-cards)
- <a id="target-formats" />[Target formats](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#target-formats)
- <a id="proactive-messaging" />[Proactive messaging](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/cards-and-actions.md#proactive-messaging)
- <a id="team-and-channel-ids-(common-gotcha)" />[Team and Channel IDs (Common Gotcha)](<https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/access-control.md#team-and-channel-ids-(common-gotcha)>)
- <a id="team-and-channel-ids-common-gotcha" />[Team and Channel IDs (Common Gotcha)](/channels/msteams/access-control#team-and-channel-ids-common-gotcha)
- <a id="private-channels" />[Private channels](/channels/msteams/access-control#private-channels)
- <a id="troubleshooting" />[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#troubleshooting)
- <a id="common-issues" />[Common issues](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#common-issues)
- <a id="manifest-upload-errors" />[Manifest upload errors](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#manifest-upload-errors)
- <a id="rsc-permissions-not-working" />[RSC permissions not working](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#rsc-permissions-not-working)
- <a id="references" />[References](https://github.com/openclaw/openclaw/blob/main/docs/channels/msteams/troubleshooting.md#references)

## Related

<CardGroup cols={2}>
  <Card title="Channels Overview" icon="list" href="/channels">
    All supported channels.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    DM authentication and pairing flow.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group chat behavior and mention gating.
  </Card>
  <Card title="Channel routing" icon="route" href="https://github.com/openclaw/openclaw/blob/main/docs/channels/channel-routing.md">
    Session routing for messages.
  </Card>
  <Card title="Configuration reference" icon="sliders" href="/gateway/config-channels/workplace-chat">
    Teams fields in the channel configuration reference.
  </Card>
  <Card title="Security" icon="shield" href="/gateway/security">
    Access model and hardening.
  </Card>
  <Card title="Microsoft Teams meetings plugin" icon="video" href="https://github.com/openclaw/openclaw/blob/main/docs/plugins/teams-meetings.md">
    Joining Teams meetings as a guest.
  </Card>
</CardGroup>
