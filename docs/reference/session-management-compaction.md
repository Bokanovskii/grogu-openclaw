---
summary: "Deep dive: session store + transcripts, lifecycle, and (auto)compaction internals"
read_when:
  - You need to debug session ids, transcript events, or session row fields
  - You are changing auto-compaction behavior or adding "pre-compaction" housekeeping
  - You want to implement memory flushes or silent system turns
title: "Session management deep dive"
---

A single **Gateway process** owns session state end-to-end. UIs (macOS app, web Control UI, TUI) query the Gateway for session lists and token counts. In remote mode, the per-agent SQLite database lives on the remote host, so checking your local Mac's state will not reflect what the Gateway is using.

Overview docs first: [Session management](/concepts/session), [Compaction](https://github.com/openclaw/openclaw/blob/main/docs/concepts/compaction.md), [Memory overview](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory.md), [Memory search](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-search.md), [Session pruning](/concepts/session-pruning), [Transcript hygiene](/reference/transcript-hygiene), full config reference at [Agent config](/gateway/config-agents).

This page is an index. The deep dive is documented on six pages, one per
reader job. Open the page that matches your task and stay there.

| Page                                                                                                                                               | Read it when                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [Session state on disk](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/store.md)                      | The two persistence layers and the per-agent paths on the Gateway host.                          |
| [Store maintenance and retention](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/maintenance.md)      | `session.maintenance` keys, disk-budget cleanup, cron retention, and the SQLite downgrade path.  |
| [Session keys, ids, and transcript events](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/schema.md)  | `sessionKey` patterns, `sessionId` lifecycle, `SessionEntry` fields, and transcript entry types. |
| [Compaction behavior and settings](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md)      | What compaction does, when it runs, its settings and providers, and where it surfaces.           |
| [Silent turns and the memory flush](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/housekeeping.md)   | The `NO_REPLY` contract and `agents.defaults.compaction.memoryFlush`.                            |
| [Session transcript working sets](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/resident-history.md) | Proposed worker-owned acquisition, resident budgets, and history-reader migrations.              |

## Where each section moved

Every section heading from the previous single-page version keeps its anchor
here, so an existing link such as
`/reference/session-management-compaction#when-auto-compaction-happens` still resolves. Each entry points at the
page that now holds the content.

- <a id="two-persistence-layers" />[Two persistence layers](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/store.md#two-persistence-layers)
- <a id="on-disk-locations" />[On-disk locations](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/store.md#on-disk-locations)
- <a id="store-maintenance-and-disk-controls" />[Store maintenance and disk controls](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/maintenance.md#store-maintenance-and-disk-controls)
- <a id="downgrading-after-the-sqlite-flip" />[Downgrading After The SQLite Flip](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/maintenance.md#downgrading-after-the-sqlite-flip)
- <a id="cron-sessions-and-run-logs" />[Cron sessions and run logs](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/maintenance.md#cron-sessions-and-run-logs)
- <a id="session-keys-(sessionkey)" /><a id="session-keys-sessionkey" />[Session keys (`sessionKey`)](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/schema.md#session-keys-sessionkey)
- <a id="session-ids-(sessionid)" /><a id="session-ids-sessionid" />[Session ids (`sessionId`)](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/schema.md#session-ids-sessionid)
- <a id="session-store-schema" />[Session store schema](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/schema.md#session-store-schema)
- <a id="transcript-event-structure" />[Transcript event structure](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/schema.md#transcript-event-structure)
- <a id="context-windows-vs-tracked-tokens" />[Context windows vs tracked tokens](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#context-windows-vs-tracked-tokens)
- <a id="compaction%3A-what-it-is" /><a id="compaction-what-it-is" />[Compaction: what it is](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#compaction-what-it-is)
- <a id="chunk-boundaries-and-tool-pairing" />[Summary input and tool pairing](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#summary-input-and-tool-pairing)
- <a id="when-auto-compaction-happens" />[When auto-compaction happens](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#when-auto-compaction-happens)
- <a id="compaction-settings" />[Compaction settings](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#compaction-settings)
- <a id="pluggable-compaction-providers" />[Pluggable compaction providers](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#pluggable-compaction-providers)
- <a id="user-visible-surfaces" />[User-visible surfaces](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/compaction.md#user-visible-surfaces)
- <a id="silent-housekeeping-(no_reply)" /><a id="silent-housekeeping-no_reply" />[Silent housekeeping (`NO_REPLY`)](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/housekeeping.md#silent-housekeeping-no_reply)
- <a id="pre-compaction-memory-flush" />[Pre-compaction memory flush](https://github.com/openclaw/openclaw/blob/main/docs/reference/session-management-compaction/housekeeping.md#pre-compaction-memory-flush)

## Troubleshooting checklist

- **Session key wrong?** Start with [/concepts/session](/concepts/session) and confirm the `sessionKey` in `/status`.
- **Store vs transcript mismatch?** Confirm the Gateway host and the store path from `openclaw status`.
- **Compaction spam?** Check the model's context window (too small forces frequent compaction) and tool-result bloat (tune session pruning).
- **Every prompt seems to overflow on a small local model?** Confirm the provider reports the correct model context window. OpenClaw can cap the effective reserve only when that window is known.
- **Silent turns leaking?** Confirm the reply starts with the exact silent token `NO_REPLY` (case-insensitive) and you are on a build that includes the streaming-suppression fix (`2026.1.10`+).

## Related

- [Session management](/concepts/session)
- [Session pruning](/concepts/session-pruning)
- [Context engine](/concepts/context-engine)
- [Agent config reference](/gateway/config-agents)
