---
summary: "Find the bounded startup log and runtime warm-up behavior."
doc-schema-version: 1
read_when:
  - "Find the bounded startup log and runtime warm-up behavior."
title: "Runtime startup and recovery"
---

# Runtime startup and recovery

[Protected runtime index](README.md)

The runtime settings file must not be writable by group or others. Its
`stateDir` must match `OPENCLAW_STATE_DIR`. The runtime's
[`settings.ts`](settings.ts) owns the accepted fields. Native dispatch is
required; remove any old `nativeDispatcher: false` setting before startup.

Keep workers and source from the same build. An incomplete production `dist/`
blocks startup. Source-only development uses TypeScript workers. The
`protected.compiled-plugins` trace reports how many compiled plugins matched
their source, build inputs, runtime, and bytes. A mismatch uses the source loader.

When the runtime fails to start, it writes two lines to its stderr log. The first is
the fixed guidance. The second starts with `Startup failure:`. It names each error in
the `cause` chain (up to four causes) with its class, error code, message (up to 300
characters), and first two stack frames. Credentials are redacted, the input quoted by
JSON parse errors is withheld, and the line has at most 4,000 characters. The operator
cannot read the service account's log directly. To read the last 64 KiB of it, run
`sudo -n -u groguProtected /Library/PrivilegedHelperTools/ai.grogu.protected-maintain run startup-log`.
This command drops a partial first line, redacts credentials, and removes control
characters other than tabs and newlines. It prints nothing when the log is missing or
empty, and it refuses a symlinked or hard-linked log. Apart from that redaction, it
shows the raw log text. This also includes crashes that happen before the runtime can
write its own line, such as module load failures.

Before the listener opens, the runtime prepares one confined plugin generation for
the configured chat providers. Public turns borrow this generation when it covers
their selected provider. It does not grant Gateway subagent binding or share a
member's account credentials. Private turns keep their existing isolated path.
The build uses the static catalog and does not wait for provider endpoints.
If the shared generation is unavailable, turns prepare the selected model on demand.
Warm-up overlaps chat recovery, loading the native turn dependencies, and
opening the chat session projection reader. The runtime waits for these tasks
before it starts the scheduler or opens the listener.
`protected.model-warmup-and-recovery` measures their combined wall time.
Its breakdown reports overlapping durations, not a sum. Loading the native
turn dependencies does not admit a chat turn, construct tools, or resolve a
member's authority.

If GitHub search fails during a foreground worker open, the host checks
that the worker retired and that the member still has access. It tries once
more with search before it opens a worker without search. If the host cannot
confirm cleanup, it stops the turn without opening another worker. Each
search attempt can wait up to eight seconds. Healthy and warm opens do not retry.

The authenticated `/chat-warm` hint also opens the projection reader if it
retired. The reader uses its usual 30-minute idle timeout. Warming it neither
reads a member's chat nor extends the idle timeout of an already warm reader.
The private runtime stdout logs `protected-startup` timings for each stage and a final
`ready` mark. The totals start at process launch and include source loading. Model
runtime publication also logs build counts and timings. These records contain fixed
stage names and measurements, not member identities, credentials, or request content.
The `protected.runtime-import-breakdown` line shows which sequential import first
loads each dependency graph. The `protected.scheduler-breakdown` line separates
automation recovery, member and Research setup, and usage retention. Both report
elapsed milliseconds; the aggregate phase durations remain unchanged.
`protected.turn-module-loads` reports the ten slowest synchronous source loads,
along with wall time, process CPU time, synchronous resolution and loader time,
and event-loop delay. It does not measure JavaScript evaluation by module.
`protected.member-startup-breakdown`
sums each step across profiles, so steps that overlap can add up to more than
the wall time. Both lines include start and end timestamps and the host's
one-minute load average. Use the existing phase `eventLoopMax` fields for
event-loop delay. The sidecar, model warm-up, and member setup each finish in
sequence after the turn import.
`GET /healthz` answers only after the warm-up ends, so a restart takes that much longer to
become ready. Copilot account models share the provider's prepared plugins. Each turn still uses
the member's selected model, account credential, context window, and thinking level.
Startup also opens the profile alias reader for the approved owner if that owner
already has a profile. No model request or session write occurs. Turns still
read the current aliases and verify the profile before admitting a message.

Chat storage warm-up prepares the exact entry read and reads the session
inventory. This loads the inventory reader before a first message arrives.
First messages still read the current inventory to check for duplicate requests
and apply chat limits.

The runtime repairs interrupted artifact moves before it opens the listener.
After the listener opens, it measures storage use. A Send that arrives during
this scan waits for the result before it checks quota and writes. If the scan
fails, storage admission measures current use before it accepts the write.

The installed runtime keeps one model-context reader and one prompt-state worker
for up to 30 minutes between requests. Extra workers still retire after one minute. Each turn reads
its current transcript under the existing authority checks. There are no
background requests to keep the reader warm.
