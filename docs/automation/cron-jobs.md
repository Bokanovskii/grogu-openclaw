---
doc-schema-version: 1
summary: "Automations: scheduled jobs, webhooks, and Gmail PubSub triggers for the Gateway scheduler"
read_when:
  - Scheduling background jobs or wakeups
  - Wiring external triggers (webhooks, Gmail) into OpenClaw
  - Deciding between heartbeat and automations for scheduled work
title: "Automations"
sidebarTitle: "Automations"
---

Automations are OpenClaw's built-in scheduler. The scheduler persists jobs, wakes the agent at the right time, and can deliver output to a chat channel, a webhook, or nowhere.

Manage automations with the `openclaw automations` CLI; `openclaw cron` remains an alias for the same commands.

## Quick start

<Steps>
  <Step title="Add a one-shot reminder">
    ```bash
    openclaw automations create "2027-02-01T16:00:00Z" \
      --name "Reminder" \
      --session main \
      --system-event "Reminder: check the automations docs draft" \
      --wake now \
      --delete-after-run
    ```
  </Step>
  <Step title="Check your jobs">
    ```bash
    openclaw automations list
    openclaw automations get <job-id>
    openclaw automations show <job-id>
    ```
  </Step>
  <Step title="See run history">
    ```bash
    openclaw automations runs <job-id>
    ```
  </Step>
</Steps>

## Where each section moved

This page is an index. Each section below moved to a child page, and every anchor from the single-page version still resolves here.

### Runtime model and promotion

[How automations work](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/how-it-works.md) — Runtime model, run lifecycle, and job promotion.

- <a id="how-automations-work"></a>[How automations work](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/how-it-works.md#how-automations-work)
- <a id="isolated-run-hardening"></a>[Isolated run hardening](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/how-it-works.md#isolated-run-hardening)
- <a id="task-reconciliation"></a>[Run reconciliation](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/how-it-works.md#task-reconciliation)
- <a id="promoting-a-repeated-job-into-an-automation"></a>[Promoting a repeated job into an automation](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/how-it-works.md#promoting-a-repeated-job-into-an-automation)

### Schedule and trigger sections

[Automation schedules](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md) — Schedule kinds, cron rules, pacing, and condition watchers.

- <a id="schedule-types"></a>[Schedule types](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#schedule-types)
- <a id="heartbeat-task-migration"></a>[Heartbeat task migration](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#heartbeat-task-migration)
- <a id="stream-sources"></a>[Stream sources](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#stream-sources)
- <a id="dynamic-cadence-pacing"></a><a id="dynamic-cadence-(pacing)"></a>[Dynamic cadence (pacing)](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#dynamic-cadence-pacing)
- <a id="%2Floop-chat-shortcut"></a><a id="/loop-chat-shortcut"></a>[`/loop` chat shortcut](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#%2Floop-chat-shortcut)
- <a id="day-of-month-and-day-of-week-use-or-logic"></a>[Day-of-month and day-of-week use OR logic](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#day-of-month-and-day-of-week-use-or-logic)
- <a id="event-triggers-condition-watchers"></a><a id="event-triggers-(condition-watchers)"></a>[Event triggers (condition watchers)](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/schedules.md#event-triggers-condition-watchers)

### Payload and execution sections

[Automation payloads](/automation/cron-jobs/payloads) — Payload kinds, agent-turn flags, and session execution styles.

- <a id="payloads"></a>[Payloads](/automation/cron-jobs/payloads#payloads)
- <a id="agent-turn-options"></a>[Agent-turn options](/automation/cron-jobs/payloads#agent-turn-options)
- <a id="param-message"></a>[`--message`](/automation/cron-jobs/payloads#param-message)
- <a id="param-model"></a>[`--model`](/automation/cron-jobs/payloads#param-model)
- <a id="param-fallbacks"></a>[`--fallbacks`](/automation/cron-jobs/payloads#param-fallbacks)
- <a id="param-clear-fallbacks"></a>[`--clear-fallbacks`](/automation/cron-jobs/payloads#param-clear-fallbacks)
- <a id="param-clear-model"></a>[`--clear-model`](/automation/cron-jobs/payloads#param-clear-model)
- <a id="param-thinking"></a>[`--thinking`](/automation/cron-jobs/payloads#param-thinking)
- <a id="param-clear-thinking"></a>[`--clear-thinking`](/automation/cron-jobs/payloads#param-clear-thinking)
- <a id="param-light-context"></a>[`--light-context`](/automation/cron-jobs/payloads#param-light-context)
- <a id="param-tools"></a>[`--tools`](/automation/cron-jobs/payloads#param-tools)
- <a id="command-payloads"></a>[Command payloads](/automation/cron-jobs/payloads#command-payloads)
- <a id="script-payloads"></a>[Script payloads](/automation/cron-jobs/payloads#script-payloads)
- <a id="execution-styles"></a>[Execution styles](/automation/cron-jobs/payloads#execution-styles)
- <a id="codex-apps-in-scheduled-automations"></a>[Codex apps in scheduled automations](/automation/cron-jobs/payloads#codex-apps-in-scheduled-automations)
- <a id="main-session-vs-current-vs-isolated-vs-custom"></a>[Main session vs current vs isolated vs custom](/automation/cron-jobs/payloads#main-session-vs-current-vs-isolated-vs-custom)
- <a id="what-fresh-session-means-for-isolated-jobs"></a>[What 'fresh session' means for isolated jobs](/automation/cron-jobs/payloads#what-fresh-session-means-for-isolated-jobs)
- <a id="unattended-run-contract"></a>[Unattended run contract](/automation/cron-jobs/payloads#unattended-run-contract)
- <a id="subagent-and-discord-delivery"></a>[Subagent and Discord delivery](/automation/cron-jobs/payloads#subagent-and-discord-delivery)

### Delivery sections

[Automation delivery](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/delivery.md) — Delivery modes, failure notifications, and output language.

- <a id="delivery-and-output"></a>[Delivery and output](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/delivery.md#delivery-and-output)
- <a id="failure-notifications"></a>[Failure notifications](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/delivery.md#failure-notifications)
- <a id="output-language"></a>[Output language](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/delivery.md#output-language)

### Management and configuration sections

[Manage automations](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md) — CLI examples, management commands, run history, and config keys.

- <a id="cli-examples"></a>[CLI examples](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#cli-examples)
- <a id="one-shot-reminder"></a>[One-shot reminder](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#one-shot-reminder)
- <a id="recurring-isolated-job"></a>[Recurring isolated job](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#recurring-isolated-job)
- <a id="model-and-thinking-override"></a>[Model and thinking override](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#model-and-thinking-override)
- <a id="webhook-output"></a>[Webhook output](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#webhook-output)
- <a id="command-output"></a>[Command output](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#command-output)
- <a id="managing-jobs"></a>[Managing jobs](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#managing-jobs)
- <a id="conversational-management"></a>[Conversational management](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#conversational-management)
- <a id="cli-management"></a>[CLI management](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#cli-management)
- <a id="configuration"></a>[Configuration](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#configuration)
- <a id="retry-behavior"></a>[Retry behavior](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#retry-behavior)
- <a id="maintenance"></a>[Maintenance](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#maintenance)
- <a id="legacy-store-migration"></a>[Legacy store migration](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/managing-jobs.md#legacy-store-migration)

### Inbound webhook sections

[Inbound webhooks](/automation/cron-jobs/webhooks) — Gateway HTTP hooks for external callers.

- <a id="webhooks"></a>[Webhooks](/automation/cron-jobs/webhooks#webhooks)
- <a id="enable-and-test-an-agent-hook"></a>[Enable and test an agent hook](/automation/cron-jobs/webhooks#enable-and-test-an-agent-hook)
- <a id="authentication"></a>[Authentication](/automation/cron-jobs/webhooks#authentication)
- <a id="post-hooks-wake"></a>[POST /hooks/wake](/automation/cron-jobs/webhooks#post-hooks-wake)
- <a id="post-hooks-agent"></a>[POST /hooks/agent](/automation/cron-jobs/webhooks#post-hooks-agent)
- <a id="mapped"></a>[Mapped hooks (`POST /hooks/<name>`)](/automation/cron-jobs/webhooks#mapped-hooks-post-hooks-name)
- <a id="verify-and-troubleshoot-hook-requests"></a>[Verify and troubleshoot hook requests](/automation/cron-jobs/webhooks#verify-and-troubleshoot-hook-requests)

### Gmail sections

[Gmail PubSub triggers](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md) — Gmail inbox triggers through Google Pub/Sub.

- <a id="gmail-pubsub-integration"></a>[Gmail PubSub integration](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#gmail-pubsub-integration)
- <a id="configure-a-restricted-gmail-reader-recommended"></a><a id="configure-a-restricted-gmail-reader-(recommended)"></a>[Configure a restricted Gmail reader (recommended)](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#configure-a-restricted-gmail-reader-recommended)
- <a id="authenticate-the-reader-model"></a>[Authenticate the reader model](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#authenticate-the-reader-model)
- <a id="connect-gmail-transport"></a>[Connect Gmail transport](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#connect-gmail-transport)
- <a id="verify-the-reader-boundary"></a>[Verify the reader boundary](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#verify-the-reader-boundary)
- <a id="gateway-auto-start"></a>[Gateway auto-start](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#gateway-auto-start)
- <a id="manual-one-time-setup"></a>[Manual one-time setup](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#manual-one-time-setup)
- <a id="select-the-gcp-project"></a>[Select the GCP project](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#select-the-gcp-project)
- <a id="create-topic-and-grant-gmail-push-access"></a>[Create topic and grant Gmail push access](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#create-topic-and-grant-gmail-push-access)
- <a id="start-the-watch"></a>[Start the watch](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#start-the-watch)
- <a id="gmail-model-override"></a>[Gmail model override](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/gmail.md#gmail-model-override)

### Troubleshooting sections

[Automation troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md) — Command ladder and common automation failure shapes.

- <a id="troubleshooting"></a>[Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md#troubleshooting)
- <a id="command-ladder"></a>[Command ladder](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md#command-ladder)
- <a id="automations-not-firing"></a>[Automations not firing](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md#automations-not-firing)
- <a id="job-fired-but-no-delivery"></a>[Job fired but no delivery](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md#job-fired-but-no-delivery)
- <a id="automations-or-heartbeat-appear-to-prevent-new-style-rollover"></a>[Automations or heartbeat appear to prevent /new-style rollover](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md#automations-or-heartbeat-appear-to-prevent-new-style-rollover)
- <a id="timezone-gotchas"></a>[Timezone gotchas](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/troubleshooting.md#timezone-gotchas)

## Related

- [Automation](/automation) — all automation mechanisms at a glance
- [Heartbeat](/gateway/heartbeat) — periodic main-session turns
- [Standing intents](https://github.com/openclaw/openclaw/blob/main/docs/concepts/standing-intents.md) — event-triggered work instead of a schedule
- [Standing orders](/automation/standing-orders) — the operating authority a scheduled run acts under
- [Timezone](https://github.com/openclaw/openclaw/blob/main/docs/concepts/timezone.md) — timezone configuration
