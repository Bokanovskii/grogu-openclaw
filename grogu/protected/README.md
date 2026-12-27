---
summary: "Find the operating guide or API contract for the task at hand."
doc-schema-version: 1
read_when:
  - "Find the operating guide or API contract for the task at hand."
title: "Protected Alcove runtime"
---

# Protected Alcove runtime

Find the operating guide or API contract for the task at hand.

## Access, setup, and releases

- [Runtime access and policy](runtime-access.md): Find the loopback API, Cloudflare Access, public assets, and request limits.
- [Access invites and accounts](invites-and-accounts.md): Find invite admission and account management.
- [Cloudflare policy helper](policy-helper.md): Install or reconcile the fixed policy helper.
- [Connection RPC and worker readiness](connections-and-readiness.md): Find the native readiness contract and the Personal Connections host preflight.
- [Runtime startup and recovery](runtime-startup.md): Find the bounded startup log and runtime warm-up behavior.
- [Release entry and maintenance](release-entry.md): Understand maintenance, prepare artifacts, or adopt and upgrade the stable entry.
- [Release cutover](release-cutover.md): Release frontend or backend artifacts through the supported host helper.
- [Release recovery](release-recovery.md): Resume an already promoted backend after a failed release.
- [Release and production verification](release-verification.md): Find offline release gates, candidate proofs, and production smoke.
- [Isolated HTTP verification](isolated-verification.md): Run protected HTTP checks with synthetic identities, loopback networking, and task-owned state.
- [Candidate upload proof](../deploy/candidate-upload-proof.md): Prove uploads on an isolated candidate.
- [Alcove parity matrix](parity-matrix.md): Read recorded release and recovery evidence.
- [Personal Gateway shutdown readiness](shutdown-readiness-checklist.md): Review what must work before retiring the personal Gateway.

## Chats

- [First chat message](chat-lifecycle.md): Find the first-turn API contract and how to recover uncertain admission.
- [Chat reconnect and pagination](chat-reconnect.md): Find active run recovery and paging after a disconnect.
- [Member memory and sharing](member-memory-and-sharing.md): Find memory, chat sharing, side chats, and provider status.
- [Model accounts and delegation](model-accounts.md): Find chat fallback, server model accounts, and delegated access.
- [Turn activity and source evidence](turn-activity.md): Find saved steps, source cards, and tool outcomes.
- [Turn execution and timing](turn-execution.md): Find turn lifetime, concurrency, provider timing, and exact-run diagnostics.
- [Chat agents and private browser](chat-agents-and-browser.md): Find chat agent contracts, browser boundaries, and relay qualification.
- [Chat files and storage limits](chat-files.md): Find artifacts, attachments, and quota behavior.

## Automations

- [Automation discovery and alerts](automation-discovery.md): Find public automations, draft validation, alerts, and reply destinations.
- [Automation admission and Research delivery](automation-admission.md): Find create-and-start admission and accepted Research delivery.
- [Automation scheduling and run ownership](automation-scheduling.md): Find model-chosen pacing, saved methods, and connector arrival checks.
- [Automation state and notification delivery](automation-state.md): Find the state owner, run reads, and push delivery.
- [Automation authoring and schedules](automation-authoring.md): Find proposal, save, schedule, and run timing contracts.
- [Member automation maintenance](automation-maintenance.md): Use the offline helper for one member's automations.

## Storage, feedback, and telemetry

- [Storage encryption and upgrades](encrypted-storage.md): Find key custody and upgrades for existing installations.
- [Feedback reports and privacy](feedback-and-telemetry.md): Find owner-granted reports, reporting consent, and member telemetry access.
- [Telemetry storage and reporting](telemetry-storage.md): Find the telemetry store, retention, and reporting contracts.

## Personal connections

- [Personal reader registration and control](personal-reader-control.md): Find owner-only registration, readiness, and recovery of the host slot.
- [Personal reader release](personal-reader-release.md): Build, sign, qualify, and activate the reader companion.
- [Personal foreground reads](personal-foreground-reads.md): Find Calendar, Messages, and Gmail read contracts.
- [Personal scheduled reads](personal-scheduled-reads.md): Find scheduling, bindings, and permission for unattended reads.
- [Standalone Personal MCP service](personal-mcp-service.md): Find the source-only local service and its host preflight.
- [Gmail connection and credentials](personal-gmail-connection.md): Find owner sign-in, disconnect, custody, and connection status.
- [Seats.aero connection](travel-connection.md): Connect Seats.aero on the protected Mac.

## Member worker

- [Install and recover the member worker](member-worker-installation.md).
- [Update the installed member worker](member-worker-runtime-updates.md).
- [Understand the worker relay](member-worker-relay.md).
- [Read the worker prototype and proof limits](member-script-foundation.md).

## Older installations

These pages are not the current release path.

- [Earlier runtime installations](legacy-installation.md): Find the earlier archive layout and runtime configuration.
- [Legacy artifact restore](legacy-artifact-restore.md): Restore parked artifacts for a rollback.
- [Legacy imports and cleanup](legacy-imports.md): Import old Research and memory data or remove legacy fetch files.
