---
summary: "Find saved steps, source cards, and tool outcomes."
doc-schema-version: 1
read_when:
  - "Find saved steps, source cards, and tool outcomes."
title: "Turn activity and source evidence"
---

# Turn activity and source evidence

[Protected runtime index](README.md)

### Step order

Live clients place each tool at the end of the work text received when its row
first appears. Saved native turns rebuild both the work text and each position
from the SDK journal. Tools declared together share a position and keep their
live row order. A tool with no matching journal record stays visible without a text
position. This also applies to older native turns when clients read them again.

### Step durations

Activity items in
the turn stream and in saved chat reads can include `durationMs`, the whole
milliseconds between a tool call's start and its result. The runtime measures each
call with a monotonic clock within one run. Running, interrupted or unmeasured
steps, chats saved before this field existed, and failed turns have no
`durationMs`. Clients show nothing then and never estimate.

Main-run durations are saved in the run's existing `protectedRunUsage` transcript
receipt under `activityDurations`, keyed by activity id. Each record holds at most
256 durations. Existing history can still display durations saved by earlier versions.

### Step details

A model's explicit completion or a qualified terminal receipt also completes
earlier visible tool-call fragments in the same user turn. A child result or
a later user turn does not complete unfinished parent output. Saved errors
and interrupted replies keep their failure or interruption status.

Replies link web facts and recommended items where they appear. If a page
returns HTTP 404, the native fetch tool tells the model not to cite it. The
same turn excludes that page from its native source cards.
Completed native replies also use their inline Markdown links as source
cards when the provider sends no citation metadata for those links. A
source card shows the linked page. It is not proof that the page was fetched.

Native browser failures retain the operation stage, elapsed time, and a fixed
failure label in the saved turn warning and exact-run tool evidence. Browser
startup failures include the MCP RPC phase when the SDK reports it. The
records use a bounded SDK error class when available. They also retain up to
1 KiB of scrubbed error text from the SDK error or MCP error section, not the
page snapshot. The user-facing summary uses fixed labels. Deploy the host
reader before the worker that emits these fields.
Health groups generic browser exceptions by their recorded JavaScript class
when it is specific. A known network, timeout, or navigation reason still
takes precedence. This grouping uses no error text or page data.

Native replies replace an unfinished status for the latest script job with the
worker's terminal receipt after workspace close. The receipt keeps the exit
code and does not invent a result for an earlier job.

Main-run activity items in owned chats can include:

- `tool`: a reviewed display name such as "Web search" or "Memory search". It
  appears on running and finished steps. In owned chats, a native tool without
  a reviewed display name uses its safe tool identifier. A script refusal shows
  its specific reason when the broker returns a recognized error code.
- `finishedAt`: epoch milliseconds when the tool's result was recorded. Live
  events use the runtime clock at the result. Saved reads use the transcript's
  tool result timestamp. A placeholder result for a tool that never finished has
  no time.
- `detail`: reviewed facts about the call, from one rule per tool:

  | Tool                               | Fields                                                                                |
  | ---------------------------------- | ------------------------------------------------------------------------------------- |
  | `web_search`                       | `query` (up to 200 characters, redacted in the `tools` mode) and `count`              |
  | `sessions_search`, `memory_search` | `query` and `count`                                                                   |
  | `web_fetch`                        | `target` (the host only) and `httpStatus`                                             |
  | `browser_open`                     | `target`                                                                              |
  | `skills_read`                      | `skill`                                                                               |
  | `file`                             | `action`, and `file` (the base name) after a create, update, rename, attach or detach |

  Native `web_fetch` records the requested host and any HTTP status the SDK
  reports, including on a failed call. It does not keep the URL path, query,
  fragment, or raw error. A failed call without an observed status has no HTTP
  status, and successful browser navigation does not imply HTTP 200.

  Any tool that never finished gets `failure: "interrupted"`. `count` is the exact
  number of results the tool returned and is left out above 1,000. A saved step
  names its file only while the owner still has it: owner reads check each named
  file and drop `file` once it is deleted. The file's id never reaches clients.

Every field comes from the run's tool events or its existing transcript. Older
chats show only the facts they recorded.

Main connector reads show fixed labels in live activity and saved chats:
"Reading Messages", "Searching Gmail", and "Reading calendar events". In
step details, `tool` is `Messages`, `Gmail`, or `Calendar`. The connector
marks a read as `failed` when its structured outcome is `unavailable`. Owners
receive `detail.failure: "unavailable"` on that row. The connector does not distinguish
permission failures from timeouts. It never includes arguments, result content,
or error text. Shared recipients receive no failure detail.

The native runtime makes Playwright tools available in the first model request
without starting the private display or Playwright. The first browser action
starts both; it does not need a separate model request to load the tools.
When `web_fetch` fails, is refused (such as HTTP 403), or returns no readable
content, raw HTML, or only a JavaScript shell, the model should inspect the same
page in Playwright before answering from search snippets. It stops if the
browser also shows a block, human verification, or a sign-in page.
Native Playwright steps show the exact tool name in live and saved chats.
The owner also sees a short, redacted target, such as `browser_click · Log in`.
Navigation shows only the host. Form steps show only element references, not
selectors, descriptions, or values.
Playwright actions share the selected tab and run in the order they reach the
relay. Each navigation returns its own page result before the next action starts.
Saved native steps retain the redacted target, not the tool arguments.
Report telemetry includes a fixed reason for each failed step when one is
available, or `not-reported` when the tool does not supply one. It does not
copy targets or raw error text into the failure field. A failed tool row,
other than a browser or HTTP failure, saves its receipt's fixed reason as
`detail.reason`, such as `path_not_found`, so owner reads and reports name it.
A failed `web_fetch` row also saves its classified cause as `detail.fetchFailure`,
such as `connection` or `blocked_address`, because the SDK reports every fetch
failure as `exception`. Reports name that cause instead of the receipt reason.
Failed open, navigate, wait, and click steps show a fixed error category and any
known timeout limit in the owner's live and saved tool rows. Page evidence is
the requested or last successful navigation origin within the turn, not a
claim about the current URL. Long summaries remain available in owner activity
details. Raw errors and URL paths are not retained.
Update the protected runtime before the member worker image. Older workers omit
the target, so their rows still show the tool name.

The live turn stream reaches only the member who runs the turn. Saved reads keep
`finishedAt` and `detail` only for that chat's owner. Shared recipients see
`tool` and the restricted row, without native browser targets. Without the
capability all three fields are removed.

The projection never includes these:

- raw arguments, results or error text;
- paths, query strings or fragments;
- widget titles, memory text or attachment names. Their own owners filter those
  for deletion and retention.
