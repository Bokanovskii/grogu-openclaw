# Research Topics

Member topics keep up to eight recent observations. The worker records their
time and source from the admitted chat or automation. If a check supplies no
description, the history records that a check ran without claiming a finding.

## Host-admitted MEMBER storage

Personal mode keeps its existing SQLite schema, FTS, paths, and migrations.
Protected MEMBER hosts construct the existing owner with native captured context,
not key bytes. From the protected host, import `ResearchLedger` and its binding
types from `../plugins/research-topics/ledger.js`:

```ts
const ledger = new ResearchLedger(databasePath, runtimeSource, {
  mode: "member",
  memberId,
  laneId,
  workerContext: {
    version: 1,
    stateContext: captureProtectedStateWorkerContext(stateDir),
    assertCurrent: assertMemberStoreCurrent,
  },
});
```

`captureProtectedStateWorkerContext` is the existing protected host owner, not a
Research API. It supplies the native captured environment/key-provider context;
the worker's existing storage-encryption owner loads and validates the key.
`assertMemberStoreCurrent` is store-lifetime authority. Per-turn mutation-budget
authority belongs to the operation binding below, not the constructor.
There is no inherited-environment or personal-key fallback. The worker refuses an existing
plaintext ledger, incompatible schema, missing key, or unauthenticatable content.
Member schema version 100 is separate from personal version 6. A new empty member
database establishes its key on the first admitted content commit. Later opens
authenticate even an empty retained envelope. Do not rotate keys by simply
changing this option; key rotation/migration is not implemented.

Personal version 3 adds nullable `expiresAtMs`. The encrypted member codec
reads older topic rows with an empty deadline. A newer write can include the
deadline, so use the matching plugin for forward recovery. An expired topic
stays available by ID with its evidence, but no longer takes work or sends a
completion notice.

Version 4 adds bounded topic observations. For member writes, pass one nonblank
`observation` of at most 1,200 UTF-8 bytes, or omit it. In an `update`, put it inside
`updates[].changes`. For `record_check`, summarize the result and next step in
`observation`; use `update` for changes to the topic itself. The host stamps
the source identity and time. Each
topic keeps its eight most recent observations. Research reads the topic,
not the automation list, when deciding what to check next.

A member `brief` is the current state and how to check it, not a history log.
New or replaced briefs must fit in 3,072 UTF-8 bytes. The tool refuses
oversized writes without truncating them. Existing briefs and retained findings
remain readable; routine checks and edits that leave a legacy brief unchanged
can continue until its next explicit replacement.

Version 6 adds an optional `shortTitle` of up to 40 characters. Set it with
`add` or `update`. It does not replace the full `title`.

Member `lookup` uses SQLite FTS5 with Porter stemming and accent-insensitive
Unicode matching. Search drops common words unless they are the only words in
the query. BM25 gives titles and short titles more weight than aliases
and tags, and gives those more weight than goals, reasons, notes, the first
4,000 characters of the brief, and recent observations. An exact ID takes
precedence over text matches. Use `status: "active"` to search all active
topics without listing them. Exact automation, tag, and session filters can
also narrow the search.

Batch up to 20 queries. The combined reply stays within 6,000 UTF-8 bytes.
Each `results` entry corresponds to one query in input order. Its `matches`
are zero-based indexes into the deduplicated `topics` array, strongest first.
Each query gets its best hit if it has one; `omitted` counts hits within the
per-query limit that did not fit in the reply. A topic card includes its ID,
title, revision, status, a goal or deadline when set, and a short excerpt.
Member `list` uses a 22,000 UTF-8 byte page budget and returns only the ID, display title,
state, and next due date or deadline. Omit `limit` to fill the page, then pass
`nextCursor` as `after` to continue.
Look up one `id` or up to 24 exact `ids` for the same summary. Batches report
missing IDs in place; a missing single ID returns an error. Pass any
`remainingIds` to the next lookup.
Set `full: true` with one `id` for the brief, fields, and newest retained
findings. Pass `nextFinding` fields on the next full lookup for older findings;
`skipAtFinding` handles entries with the same timestamp. Unusually large legacy
records may report `omittedFields` or `briefTruncated`. Consult the topic record
in the app before replacing a truncated brief.
The member `due` queue includes those summaries in check order. If a batch
doesn't fit, check the returned topics and call `due` again for the rest.
Summaries must carry every field needed for a normal check or post, including linked chat IDs when present.

One native storage-encryption envelope in `member_ledger` contains all relational rows, including
source IDs, aliases, tags, session links, completion text, receipt data, and closed
goal tombstones. Nonces are fresh per changed envelope. SQLite/WAL only receives
ciphertext; its associated data binds both member and lane identity. No plaintext FTS, brief exports, backups, or persistent auxiliary
stores are created. The worker uses a transient `:memory:` relational working set
with FTS and restores it from each durable snapshot. The envelope is bounded
to 16 MiB. This is not whole-file encryption: SQLite structure, envelope size,
and write timing remain visible. Text lookup uses only the transient FTS index,
which the worker builds in one pass when it restores the encrypted envelope.
An existing-only reader reuses the admitted index while the envelope is
unchanged. Exact-ID lookup, list, due, and exact tag/session filtering remain
available.

### Admission and quota

Bind `ResearchMemberBinding` at
`toolRuntimeBindings["research-topics"]`. The native tool factory gives each
plugin only its own binding. Do not use the legacy unscoped `toolBindings`.

Member chats and member automation runs get the same `research_topics`
description and schema. The binding still controls which actions can run.
An enabled scheduled automation checks its linked topics. Managed Research
checks the rest and can close linked topics past their deadlines. If a topic
gains a checker after selection, Research skips its routine check and saves
the other checks in the batch.
Research can still save a new finding without changing the topic's check time
or schedule. Automations and chats look up matching topics before adding them.
They can record new evidence and merge duplicates. Forget is not offered to
members.

The host can set `conversation` to the originating native session key and ID.
Without an origin, intake adds no conversation links and `link_session` is
unavailable. Model arguments cannot select another origin.

The binding can omit `delivery`. Reads and admitted intake still work.
Without a host result scope, completion and delivery actions then fail before changing a topic.
A supplied delivery binding must implement the complete native contract.
An empty member read creates no persistent ledger. Existing ledgers open through
the native read-only scope, which closes after the read. Known-empty reads use
the same query result owner without opening a database. The next read checks
native existence again rather than caching an empty ledger.

Managed MEMBER runs can instead provide `resultScope`: server-owned `automationId`,
the actual lifecycle `runId`, and authority-checked `mainSession` and
`resolveSession` resolvers. Each operation binds the native destination lifecycle
revision. A reset or replacement cannot receive an old staged card.
MEMBER completion counts Main once when Main is also an originating conversation.
Use `notify_main` for that completion destination, not `post_update`.
This scope permits pending completion and quota-admitted `post_update` and
`notify_main` staging inside the current ledger operation. It returns staged
intent, never a delivery receipt, and refuses model receipt confirmation.
An automation run can stage one update per topic and destination for the
current completion state. Retrying the same operation is safe; a second
operation for the same update is refused.
The host uses `hostBindPublications` only after the native result commits.
`memberPublications` returns bounded pending cursor pages, including unassociated
operations. Hosts can include confirmed operations for result and receipt reads.
`hostConfirmPublication` accepts only a matching native destination
receipt; `hostDeferPublication` cannot downgrade a confirmed operation.
These MEMBER records remain in the encrypted envelope. Prior eight-table
envelopes open with an empty publication set; extended envelopes require this
plugin implementation. Personal delivery behavior does not change.

Reuse `ResearchMemberBinding.assertCurrent` and `withMutationAdmission`. The
existing callback now takes a second argument for MEMBER byte admission and a
third argument for retirement admission:

```ts
withMutationAdmission: (operation) =>
  host.withMutationAdmission((budget) =>
    operation(
      () => budget.assertCurrent(),
      {
        admit(projection) {
          budget.admitLedgerMutation(projection);
        },
        committed(facts) {
          budget.observeLedgerCommit(facts);
        },
        settled(commands) {
          budget.settleLedgerCommands(commands);
        },
      },
      async (topics) => {
        await host.resultOwner.retainBeforeDelete(topics);
      },
    ),
  );
```

The `budget` methods above are illustrative host operations, not new SDK APIs.
The exact exported types are:

```ts
type MemberMutationAdmission = {
  admit(projection: MemberMutationProjection): void;
  committed(facts: MemberCommittedBytes): void;
  settled(commands: readonly MemberNativeSettlement[]): void;
};
type MemberNativeSettlement = {
  admission: SqliteWorkerOperationAdmission;
  retained: RetainedWorkerTransactionAdmission;
  operation: SqliteWorkerOperationSettlement;
  native: SqliteWorkerNativeSettlement | undefined;
  writeRequested: boolean;
  committed?: MemberCommittedBytes;
};
type MemberRetirementAdmission = (topics: readonly TopicRecord[]) => Promise<void>;
```

The admission/settlement types live in `ledger.js`; projection, committed bytes,
and topic snapshots live in `schema.js`. Native settlement types are from
`openclaw/plugin-sdk/sqlite-runtime`. All three admission methods are synchronous
and must return `undefined` or throw. The host reserves projected growth in
`admit`, observes only actual committed facts in `committed`, and reconciles
retained native outcomes in `settled`. Legacy one-argument callbacks can
still read an encrypted ledger but cannot mutate it. The tool binding rejects
personal ledgers in MEMBER mode.

For direct host calls use
`ledger.run(operation, assertCurrent, mutation, admitLedgerMutation, admitLedgerRetirement)`. Keep the
operation inside the existing host mutation admission scope and include its live
budget assertion in `assertCurrent`. Each mutation is prepared on the worker,
admitted on the host, then committed on the worker. The encrypted prior envelope
must still match at commit; a foreign write refuses the stale projection rather
than consuming the wrong budget. Live authority is rechecked after preparation,
after quota admission, and at transaction/commit admission. Internal worker
prepare/commit commands are not a host capability or quota bypass; protected
callers must use `ResearchLedger`, not dispatch those commands themselves.

The retirement callback receives full pre-delete topic snapshots.
It may await the host's existing
result/retention owner; it must settle retention or throw before this ledger can
delete. It runs outside SQLite transactions. Missing retirement admission
refuses member evidence completion or confirmed Close. Retention
can succeed while the final ledger commit fails or conflicts; the result owner
must make evidence-completion retention retry-safe by the topic generation.
The ledger creates neither a result store nor a retention receipt.
The MEMBER tool can merge active duplicates in one ledger mutation using both
revisions. It keeps the eight newest distinct observations and combines their
links. The merged brief preserves any older facts that still matter. A supplied
findings reference takes precedence, then the kept topic's, then the duplicate's.
Staged posts retain their original topic IDs, and merge writes no finished outcome.
The callback must not reenter the same ledger operation; use the supplied
snapshots and the independent host/result owner.

Projection fields:

- `kind: "research-member-storage-v1"`
- `beforeBytes`, `afterBytes`: exact prior/projected logical encrypted payload
  bytes, including the native codec's actual envelope overhead. They are measured
  from the encrypted bytes prepared for commit, not estimated from plaintext.
- `growthBytes`, `retirementBytes`: positive growth or positive shrinkage of that
  logical payload. They are **net deltas**, not physical database/WAL size or
  cumulative replacement traffic.

The host must reserve positive growth before commit and settle or release its
reservation through its existing native mutation owner, not post-write file
measurement. Shrinkage must not release quota until the native operation commits.
Uncertain replies require reconciliation, never treating a projection as a
commit receipt. `MemberCommittedBytes` carries the projection's kind plus
`memberId`, `laneId`, `beforeBytes`, and `afterBytes`. The worker stages these facts
inside its actual persistent transaction; the native receipt owner publishes
them only after physical COMMIT, including replay commits with zero delta.
Rollback publishes no byte facts. Reply/observer failures do not erase retained
native receipts. `settled` runs after all native commands settle and includes
preparations and reads as well as commits: a completed preparation is not a
storage commit. `writeRequested` records whether the native owner requested a
transaction grant. A completed command with no write request needs no transaction
receipt; it never settles a quota projection. Use `committed` facts and native uncertainty, never inferred
Promise success, to settle quota. The host retains `admission` and `retained` with
its existing recovery owner if the native write remains uncertain. It must keep
the quota reservation and recipient lease until that owner settles the write.
Callback failures propagate; they cannot turn
an uncertain write into a success.
Unchanged replay retains identical ciphertext and projects zero growth/retirement.
Schema-only initialization holds no private content and has zero logical payload
bytes; its first envelope is charged by the first admitted mutation.

`ledger.storedBytes(assertCurrent, true)` measures only an existing MEMBER ledger.
The native existing-only factory opens SQLite without create-if-missing or schema
migration and accepts only byte measurement, compact topic pages, and topic/closure
point reads. These reads close their temporary client. Missing storage returns zero bytes or an empty page
without creating a ledger. `ledger.listTopics({limit, after?}, assertCurrent)`
returns at most 50 records ordered by topic ID, without briefs, evidence, source
configuration, session links, or delivery receipts. The protected host wraps its
internal ID continuation in an authenticated member-bound cursor.
`ledger.readTopic(id, assertCurrent)` reads the compact topic and its existing
revision/operation tombstone without creating missing storage.

For member topics, give a new or renamed topic a plain title of two to five
words, such as `Fed December decision`. Put the longer description in `brief`.
An edit that does not change the title can keep a saved title as it is.
The list and detail APIs both return the same title.

### Confirmed Close

The host-only owner operation is:

```ts
ledger.closeTopic(
  { id, expectedRevision, operationId, confirmed: true },
  assertCurrentIncludingMutationBudget,
  admitLedgerMutation,
  admitLedgerRetirement,
);
```

Only call it after the host obtains the user's confirmation. It checks the current
content revision and first commits the existing ID/revision/operation tombstone
with the topic still present in `completion_pending`. This freezes member topic
mutations while the host's required retirement callback retains the minimal
outcome. After that callback settles, Close removes private goal data and preserves
the encrypted tombstone. A matching live topic means closing; its absence means
closed. Retention or final-deletion failures resume the same operation and frozen
revision, without refreshing its timestamp or granting another producer write.
An identical retry returns `{ id, closed: true, replayed: true }`; a different
operation/revision refuses. Late writes and same-ID producer adds refuse. Close
does not mark a run successful or produce completion/delivery evidence. Ordinary
member `forget` refuses; it cannot bypass confirmed Close. Member evidence
completion retains a tombstone and lets staged posts finish independently. Merge
retains a tombstone for its retired source ID.

Outcome retention **before** evidence completion or confirmed Close remains the host/result
owner's duty through the required pre-delete retirement callback. Byte admission
alone cannot authorize deletion. Member removal/key destruction and quota
settlement also remain host lifecycle responsibilities.
The host chooses the canonical per-member/per-lane SQLite path. No removal file
deletion or key-rotation API is added.
For member removal, revoke admission, await `ledger.close()` to drain its native
owners, then have the admitted host cleanup owner remove SQLite/WAL/SHM and settle
quota. Never delete an active writer's files.

### Optional native SDK extensions

The existing local SQLite SDK entrypoints now expose the underlying native
owners without a second encryption/commit implementation:

- `sqlite-runtime`: optional `openSqliteWorkerStore(options, context)` where
  `context: SqliteWorkerStoreContextV1` has `version: 1`, `stateContext`, and
  `assertCurrent()`. Also exports `createSqliteWorkerWriteAdmission`,
  `createSqliteWorkerOperationAdmission`, `observeSqliteWorkerCommittedFacts`,
  and the retained admission/native settlement types.
- `sqlite-worker-runtime`: optional
  `openNodeSqliteDatabase(path, options, storage)` where
  `storage: SqliteStorageEncryptionV1` has `version: 1`,
  `encryption: "required"`, and the captured `environment`. Also exports
  `getSqliteWorkerStateContext`, `sealSqliteStorageBytes`,
  `openSqliteStorageBytes`, and `deferSqliteWorkerCommitReceipt`.

Omitted options preserve existing defaults. Required encryption refuses a
missing captured key before database creation. Research sends only member/lane
identity in worker input, never key bytes. Both SDK subpaths already exist; no
new export-map subpath or generated inventory is introduced.

### Focused verification

For Research tool changes, run `test/scripts/grogu-research-topics.test.ts` and at least one named managed Research case in `grogu/protected/sharing-http.test.ts` locally.

The colocated MEMBER suite uses the existing tooling harness through a scoped
config (the root project matrix otherwise excludes `grogu/**`). Run:

```sh
node scripts/run-vitest.mjs --config grogu/plugins/research-topics/vitest.config.ts grogu/plugins/research-topics/member-storage.test.ts grogu/plugins/research-topics/sqlite-runtime.test.ts --maxWorkers=1
node scripts/run-vitest.mjs test/scripts/grogu-research-topics.test.ts test/scripts/grogu-research-delivery.test.ts --maxWorkers=1
node scripts/run-vitest.mjs src/infra/sqlite-worker-operation-admission.test.ts src/storage/sqlite-encryption.test.ts --maxWorkers=1
```

The `research-topics` job in `.github/workflows/grogu-ci.yml` runs
`test/scripts/grogu-research-topics.test.ts` on every pull request.

Existing MEMBER binding fixtures must now construct encrypted ledgers and supply
the byte/retirement callbacks. Personal-mode fixtures should stay unchanged.

Research Topics is Grogu's deterministic SQLite owner for shared research briefs,
semantic reconciliation, fair work selection, and provider budgets. Models decide
whether topics are equivalent and whether evidence satisfies a completion rule.
Code owns revisions, links, scheduling facts, and deletion constraints.

The optional `research_topics` tool is internal. Do not narrate ordinary ledger
work to the user. Report actionable errors, respond when asked, and send completion
text through Main. The plugin uses existing native owners for thread updates
and Main handoffs. It does not fetch sources, create per-topic automations,
or send phone messages itself. See [Completion boundary](#completion-boundary).

## Install the private package

From a checkout with the repository's dependencies available:

```sh
cd grogu/plugins/research-topics
npm pack --pack-destination /path/to/artifacts
```

`prepack` compiles the entry and its worker modules into `dist/`. The package
contains JavaScript, the manifest, and this README. It needs no runtime TypeScript
compiler. This is a versioned, private local package, not a registry publication.
Install it through OpenClaw's managed npm project:

```sh
openclaw plugins install npm-pack:/path/to/artifacts/grogu-research-topics-2.1.2.tgz
openclaw plugins inspect research-topics --runtime --json
```

The installer owns the declared `typebox` runtime dependency. The minimum declared
Plugin SDK is OpenClaw 2026.10.7. Preserve existing permissions when merging:

```json5
{
  plugins: {
    allow: ["research-topics"],
    entries: {
      "research-topics": {
        enabled: true,
        hooks: { allowConversationAccess: true },
        subagent: {
          allowModelOverride: true,
          allowedModels: ["provider/automatic-model"],
        },
        config: {
          delivery: {
            agentId: "assistant",
            channel: "telegram",
            target: "telegram:OWNER_CHAT_ID",
          },
        },
      },
    },
  },
  tools: { alsoAllow: ["research_topics"] },
}
```

Include `research_topics` in each selected agent's effective permissions and in
scheduled payload `toolsAllow` when present. Retain the native research and
messaging permissions those roles need. Only trusted owner-facing agents should
access this shared private ledger.

Keep `delivery` private. Its agent owns the canonical Main selected by
`session.mainKey`, or `global` under global session scope. Its channel and target
identify the permitted owner route. Add `accountId` when the installation selects
a particular account. This must agree with the coordination plugin's Main agent,
which shows Main this route on every turn.
Handoffs use this agent's configured primary model, or the shared default,
not Main's saved chat override. Set `subagent.allowedModels` to that exact
model reference. The model applies only to the handoff run. Main keeps the
owner's saved model choice for later messages. Missing configuration or a
denied model fails the handoff visibly.
Without delivery configuration, ledger operations remain available, but handoffs
and completion fail explicitly. Incognito conversations do not receive the tool.

For a member-scoped host, set `ledgerMode` to `member`. The host must bind a
`ResearchMemberBinding` to each authorized turn. The binding supplies that
member's ledger, delivery, live authority, and storage admission. A turn without
a valid binding does not receive the tool. The host must revoke access and await
the ledger's `close()` before deleting that member's ledger. The default mode
continues to use the personal ledger and configured Main delivery.
Member tool instructions follow the host's delivery policy. For inbox-only
hosts, they do not direct the agent to send texts or conversation updates.
An exact member lookup names the enabled checker in `checkedBy`. An active
topic with no enabled checker shows `Research`. Other topics show `null`.
Observation sources name who supplied a finding, not who checks the topic.
Member completion saves the reason in History and closes the topic without
waiting for delivery. Stage any permitted posts before calling `complete`.

Trusted development load paths can load `index.ts` directly. The managed package
still ships and loads the compiled `dist/` entry. Write relative imports between
plugin source files with the `.ts` extension, such as `./delivery.ts`. A `.js`
specifier for a `.ts` file fails to load from a captured source build when Node
test module mocks are active, as in `grogu/protected/owner-copilot-chat.test.ts`.
The build rewrites these imports to `.mjs`. Remove the development load
path when switching to the managed package. Do not run schema-1 and schema-2 workers together.

### Replace an installed package

Install a newer package over the running one with
`openclaw plugins install --force /path/to/grogu-research-topics-<version>.tgz`.
The Gateway applies it only while no agent run is active. Otherwise it waits about
a minute and reports the install as saved but not applied.
This process applies to active OpenClaw Gateway installations only. For
protected Alcove, use the [backend release procedure](../../protected/release-cutover.md).

## Reconcile topics in the current turn

For `lookup`, send `id` for a topic summary or add `full: true` for its full
record. Batch search terms in `queries`. Send `status` and `limit` without a
search scope to browse, as with `list`.

The native model schema shows fields from all actions together. The host checks
the fields for each action. For an exact lookup, the host ignores `ids` when
it is empty or contains only the same `id`. The host also ignores empty
`queries` on an ID lookup, but rejects conflicting IDs or nonempty queries.

1. Call `lookup` using the subject's ordinary words, optionally narrowing by
   `sessionKey` or `category` (an exact tag). No raw FTS syntax is accepted.
2. Review the candidates. Use `full: true` before replacing a brief or when
   the summary leaves out evidence you need.
3. Add a new stable ID only when no existing topic fits. Otherwise patch with
   `update`, or supply a reconciled title and brief to `merge`.
4. If either revision changed, reread both records and reconcile again. Never
   blindly replay a stale patch or replace an entire topic from an old read.
5. After a merge, update its `affectedSessionRefs` with `post_update`.
   The native writer checks each recorded conversation's exact incarnation.

Intake automations use this same flow for bounded passes over new evidence.
Only the ongoing research worker advances old topics. No topic is claimed:
researchers may overlap and synthesize saved information independently.

New conversation references must match the current tool invocation's
`sessionKey` and `sessionId`, not a model-supplied identity. `add` automatically
links that conversation when `sessionRefs` is omitted. A conversation cannot see
its own `sessionId`, so it links itself to an existing topic with `link_session`,
which takes only the topic `id` and records the host-supplied caller. The link is
idempotent and leaves the revision unchanged, because a link is not a content
edit and must not invalidate a researcher's pending write. A topic pending
completion rejects it. Scheduled runs cannot link, and they and topics with
`origin: automation` do not automatically become originating conversations.
Explicit new references
may name messages only within that same conversation. Existing references survive
updates and merges; an empty patch array does not unlink them. Legacy topics
without links remain unlinked until a conversation adds its own reference.
No broad send, read, list, or sibling-session grant is installed.
`post_update` writes only to recorded source conversations of the configured
agent, under the current tool invocation and native session writer.

## Tool actions

In member chats and runs, `add` sets the topic ID from the goal and can use
`shortTitle` if `title` is omitted. Look up
the topic before editing or closing it. The tool can reuse a revision
returned in the same turn. If another writer changes the topic, read it again.
An assigned checker can also use the revision supplied in its run prompt.

The member tool accepts `update` with `updates: [{id, changes}]` and
`record_check` with `checks: [{id, observation}]`. For a check, use
`nextCheck: {atMs, reason}` to schedule monitoring or `"waiting"` to wait
for input. A routine check can omit `expectedRevision` without a prior lookup.
It keeps an existing future schedule or a wait for input. To set `nextCheck`,
use a revision from the current turn or pass it as `expectedRevision`.
The host sets the check operation ID. Merge with `merges: [{id, sourceId, changes}]`.
To close a topic, use `complete` with `completions: [{id, expectedRevision, reason}]`.
If you do not have the current revision, look it up. Do not edit `status`.
A merge's `changes` must
include the reconciled `title` and `brief`. Grouped member writes run in order
and return one receipt per item. A refused item does not block the rest.
If update details exceed the reply budget, the receipts still report the
outcomes; use lookup for details.
If authority is lost or a write's outcome is uncertain, the call stops;
earlier commits stand and later items are not attempted. Reread before retrying.
`list` and `lookup` can filter by `purpose`; queries on `list`
are treated as a lookup and preserve its search filters.

The table below describes the ledger and the personal tool contract.

All actions reject unknown fields. A rejection names the missing, unknown, and
invalid fields for that action so the caller can repair the call. IDs are 1–96
lowercase letters, digits, dots, underscores, or hyphens, beginning with a
letter or digit. Times are Unix milliseconds. The host supplies operation time;
callers do not set service time.

| Action               | Arguments besides `action`                                                                                              | Result                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `lookup`             | Exact `id` alone; or `queries` and/or `automationId` with optional filters; or `status`, `limit`, and `after` to browse | Full topic for exact `id`, `{topics, results}` for search, or `{topics, nextCursor}` for browsing                 |
| `list`               | Optional `status`, `after`, `limit` (default 20, max 50)                                                                | `{topics, nextCursor}`, ordered by ID                                                                             |
| `add`                | `id`, `title`, optional topic fields                                                                                    | Full topic; duplicate IDs fail                                                                                    |
| `update`             | `id`, `expectedRevision`, `changes`                                                                                     | Patched full topic; content revision increments                                                                   |
| `merge`              | Target `id`, `expectedRevision`, `sourceId`, `sourceRevision`, `changes` with required `title` and `brief`              | Target, `mergedId`, `affectedSessionRefs`; source row deleted atomically                                          |
| `link_session`       | `id`                                                                                                                    | Full topic with the current conversation linked; revision unchanged; rejected for scheduled runs                  |
| `due`                | Optional `category`, `limit` (default 10, max 50)                                                                       | `{topics}` with explainable `score`                                                                               |
| `record_check`       | `updates` with `id`, `expectedRevision`, and optional check fields per item; one `operationId` per call                 | `{topics}` with one receipt per topic; all checks apply together                                                  |
| `source_list`        | Optional `after`, `limit` (default 20, max 50)                                                                          | `{sources, nextCursor}`                                                                                           |
| `source_set`         | `id`, `minimumIntervalMinutes`; `expectedRevision` required when source exists                                          | Full source                                                                                                       |
| `source_attempt`     | `id`                                                                                                                    | `{allowed:true, ...source}` including `attemptId`, or `{allowed:false, id, reason, nextAllowedAtMs}`              |
| `source_result`      | `id`, `attemptId`, `outcome`; optional `retryAfterMinutes`                                                              | Full source; stale attempts fail                                                                                  |
| `post_update`        | `id`, `expectedRevision`, `sessionKey`, `sessionId`, `message`, `operationId`; `completionId` for pending topics        | Visible native thread message and its stored receipt                                                              |
| `notify_main`        | `id`, `expectedRevision`, `message`, `operationId`                                                                      | Accepted native Main run ID, not proof of a text                                                                  |
| `complete`           | `id`, `expectedRevision`, `reason`                                                                                      | Frozen topic and required destinations; requires a recorded completion rule                                       |
| `reopen`             | `id`, `expectedRevision`                                                                                                | Explicitly reopens a pending topic for an owner correction; clears completion obligations and returns it to ready |
| `prepare_text`       | `id`, `expectedRevision`, `completionId`, `ownerText`                                                                   | Main-only final wording and configured route; changing wording increments revision                                |
| `confirm_completion` | `id`, `expectedRevision`, `completionId`; optional `toolCallId`                                                         | Main-only recovery from its bounded recent native message history                                                 |
| `finalize`           | `id`, `expectedRevision`, `completionId`                                                                                | Deletes only after all required outcomes have native receipts                                                     |
| `forget`             | `id`, `expectedRevision`                                                                                                | `{id, deleted:true}`; immediate permanent deletion for an explicit owner request                                  |

Personal `lookup` uses SQLite FTS5 over title, aliases, and the short `why`/`notes`
summary. It tokenizes at most 16 Unicode word terms and quotes each term before
joining them with OR. Words are literal, not operators. A query matching an exact
ID uses the ID index first, still applying supplied filters. Session and tag
links are indexed. There are no embeddings, model calls, result caches, or
global generation tokens.

### Topic fields

| Field              | Meaning and limits                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `title`            | Nonblank, up to 240 characters; required for `add`                                                                         |
| `brief`            | Full working brief, at most 65,536 UTF-8 bytes; default empty                                                              |
| `why`              | Lookup summary of why the topic matters, at most 1,000 characters; default empty                                           |
| `notes`            | Short lookup summary, at most 2,000 characters; default empty. Each write replaces it; details and history go in `brief`   |
| `aliases`, `tags`  | Up to 32 each; nonblank aliases up to 160 characters, tags up to 80                                                        |
| `sessionRefs`      | Up to 64 `{sessionKey, sessionId, messageId?}` references; key/ID/message limits 512/128/256 characters                    |
| `sourceIds`        | Up to 20 previously defined provider-budget IDs, never conversation IDs                                                    |
| `priority`         | `high`, `normal` (default), `low`                                                                                          |
| `purpose`          | `answer`, `decision` (default), `watch`                                                                                    |
| `completionRule`   | Nonblank text up to 2,000 characters or `null` (default); unset means reconciliation needed, not permission to auto-delete |
| `workState`        | `ready` (default), `monitoring`, `waiting`                                                                                 |
| `monitoringReason` | At most 1,000 characters; must be nonblank for monitoring                                                                  |
| `nextDueAtMs`      | Required timestamp for monitoring/retry; otherwise `null`                                                                  |
| `origin`           | `owner` (default), `noticed`, `automation`                                                                                 |
| `notifyBar`        | What merits a notification, up to 1,000 characters; default empty                                                          |
| `findingsRef`      | Optional private artifact reference up to 1,000 characters; default empty                                                  |

Ordinary updates replace only explicitly supplied scalar fields, aliases, tags,
and provider links. In an update item's `changes`, `newInformation: false`
is equivalent to omitting it. Use `true` only with an observation describing
a new finding. Session links are append-only unions of retained and
caller-authorized references. Adds and merges deduplicate links. Merge unions
both topics' aliases, tags, session references, and provider IDs with the supplied
changes. Oversized unions fail without partial writes. The target ID remains
stable; no archived row or redirect preserves the source ID. Merge rejects
either topic while completion is pending.

`status` is owner-controlled: `active` or `completion_pending`, not a patchable
field. `revision` changes on content edits, merges, completion, and reopening. Provider
accounting and routine research service facts do not invalidate content edits.

## Research order and provider budgets

New general research is ready immediately. There is no implicit six-hour timer,
recurring cadence, exclusive claim, or queue file. `waiting` work is not selected.
Monitoring requires a real reason and timestamp. If you supply either field
without a work state, the tool selects monitoring and reuses any saved field.
An answer or decision can wait for evidence or retry without the `watch` purpose.
Changing back to ready/waiting clears the monitoring reason and due time.

In managed Research, `due` returns expired topics first so Research can close
them without fetching.
It then ranks eligible work by:

1. Earliest natural deadline within the next 24 hours, if Research has not
   checked the topic in that window. An inactivity limit does not count.
2. New evidence since the last recorded check, including evidence from chat.
3. Longest wait since the last check, or since creation for an unchecked topic.
   Multiply the wait by 3 for high, 2 for normal, and 1 for low priority.
   Break ties by the oldest check or creation time, then topic ID.

The order does not use `serviceCount`. Existing topics keep their counts.
Merge preserves the higher count.

If a source is down, managed Research saves the source and retry time in the
check observation. It uses another source until then. If no other source can
answer, it sets `nextCheck` for the retry. This does not change the topic deadline.

The standalone ledger still returns `score` and sorts by service round,
then priority, waiting time, and topic ID.

If a topic's title changes, the host drops its old short title unless the
same edit supplies a new one. New posts use the current topic title. Existing
posts do not change. If a topic was renamed before this fix, it keeps its
previous short title until the next rename.

`record_check` takes `updates: [{id, expectedRevision, observation, ...}]`. Put
check fields directly in each item, not inside `changes`. The batch applies
atomically and returns one receipt per topic. Each check validates the content
revision, increments service count once, and records `lastCheckedAtMs`. If a
member check omits the schedule, the ledger keeps a future time or sets one
for 24 hours later. A member check that specifies a past or current time also
defaults to 24 hours later. Personal checks without a schedule leave unfinished
topics ready. A check never replaces the brief.
Keep `observation` to a short summary of the outcome, evidence or blocker, and
next step. `newInformation: false` is equivalent to omitting it; use `true`
only with an observation describing a new finding.
For a topic already in monitoring, send `workState: "monitoring"` to keep
its saved reason and due time. To start monitoring, provide both fields.
The native member tool instead uses `nextCheck: {atMs, reason}` for a scheduled
check, or `"waiting"` to wait for input. An edit can also use `"ready"` to make
the topic due immediately.
For legacy member checks and adds, an incomplete monitoring schedule reuses
known values and otherwise defaults to a routine check in 24 hours. Conflicting
states or a deliberately cleared date still need correction.
Use one `operationId` per call; the member host supplies it when omitted.
Replaying a topic's **last** check with the same facts returns `replayed:true`
without another count; changed facts fail.
There is no operation history, so reread after uncertainty once later work has
been recorded. Overlapping independently completed units are not exclusive.

Topics with unavailable attached providers are omitted by `due`, without
resetting their service history. Attach only providers that the next research
unit needs. Saved-info synthesis can proceed without fetching while a provider
cools down.

Before a fetch, call `source_attempt` with the shared provider ID from
`source_list` as `id`, never a topic ID. The transaction
checks interval/backoff and records the attempt before network work. A denial
means do not fetch. There is no long-lived reservation. After the interval,
another attempt can begin even if the first researcher has not reported a result.
The first attempt's late result cannot overwrite the second.

`source_result.outcome` is `ok`, `throttled`, `error`, or `skipped`:

- `lastAttemptedAtMs` records attempts, including crashes and skipped fetches.
- `lastFetchedAtMs` changes only on a successful result.
- `lastStatus` records the last settled outcome; failures remain visible.
- Both attempt time and successful-fetch time enforce the minimum interval.
- Throttling defaults to 30 minutes; errors default to five minutes. Both
  backoffs are at least the configured source interval, measured from settlement.
- Supply provider `Retry-After`, rounded up, as `retryAfterMinutes`. It is
  respected even when longer than the normal interval.
- Repeating an identical result for the current attempt is idempotent.
  A different result for that attempt, or a superseded attempt, fails.

The tool cannot enforce budgets against unrelated clients or callers that bypass
`source_attempt`. Provider rules and current facts remain independent of topic
deletion and completion.

## Completion boundary

This receipt workflow applies to the personal Gateway ledger.

`complete` stores the model's completion reason (up to 2,000 characters),
completion identity/time, and immutable destinations. It resolves configured
Main through the public native session owner, not caller-supplied routing.
Main's owner-text obligation is always present, plus one obligation
per distinct linked session key/incarnation. Linked message references remain
available on the topic. Pending completion stops due selection and rejects
updates, merges, and checks, so notices cannot become detached from a later edit.

An explicit owner correction uses `reopen` with the current revision, followed by
`update` with the returned revision. Reopening atomically clears completion
identity, reason, owner text, time, and destinations, then returns the topic to
`active/ready` without a monitoring timer. It preserves the current brief, links,
and service history. Old confirmation/finalization requests fail; later completion
needs a new identity and new obligations. Ordinary producer updates never reopen
a pending topic automatically. Reopening cannot retract notices already sent.

`post_update` calls the public strict transcript writer with the stored session
identity. The write publishes a visible update and returns a native message ID.
The SDK's file lock serializes ledger mutations through this short publication.
A correction or deletion cannot commit between selection and the native write.
Reads remain independent, and SQLite transactions remain synchronous. The
temporary `ledger.sqlite.lock` holds lock-owner metadata, not topic data or
research reservations. Recovery only reclaims a definitely dead owner.
Reuse the same `operationId` only
when reconciling the same update. Native payload comparison rejects changed
content under the same identity. This operation does not send a phone message.

Main uses `prepare_text` to record its final wording, up to 8,000 characters.
Only its exact recorded incarnation can prepare that acknowledgment. Main then
uses the normal `message` tool with that wording and the returned route.
Before the send, the plugin binds that native call to the prepared revision and
completion identity. The `after_tool_call` hook consumes that binding. It records
success only for a send from Main with the prepared wording to the configured
target, with a settled, nonpartial result that carries a platform message ID.
The `channel` and `accountId` may be left out of the call because the message
tool resolves them itself. When the call names them, they must match the
configured route. A call that omits the channel counts only when the target is
qualified by the configured channel. A deployment with several accounts on one
channel must have Main name the account.

The result evidence is the host's delivery fact when the host attached one. The
host attaches that fact only to replies to the run's own source conversation. A
plugin-handled send from another run, such as Main's scheduled review, carries
only the channel's success envelope (`ok` and `messageId`), so the same
projection the host uses for plugin sends is accepted. Failed, simulated,
partial, and skipped sends never count.
Unrelated messages and ambiguous matches do not settle a topic. A send that
started before reopening cannot settle a new completion with the same wording.

The native hook is the normal confirmation path, including nested tool calls.
After an interruption, Main can use `confirm_completion`. The `toolCallId` is
optional, because the model does not see the IDs that the serving layer
generates. Without it, recovery finds the send by the prepared wording. Recovery
reads at most 200 recent native messages in Main. It matches the `prepare_text`
call by its recorded arguments (topic, completion identity, and wording) and
requires that call to have a successful result. It does not read the topic from
the stored result, because the host keeps no topic in a stored result over 8 KiB.
The matching send call must come after that preparation and finish after the
completion was recorded. The result must pass the same rules as the hook. A
supplied `toolCallId` limits the match to that call.
Missing, compacted, or otherwise unavailable evidence leaves completion pending.
Main sends the wording again only when recovery finds no matching send. No
model-provided receipt or success boolean is accepted.

Only native prepared facts cross into the worker. Its transaction rechecks the
topic revision, completion identity, and exact destination. Queued runs,
generated wording, partial sends, and intended messages are not confirmations.
No privileged Gateway request, direct SQL transcript write, or broad visibility
change is used.

`finalize` checks the revision, completion identity, mandatory Main destination,
and all destination confirmations before hard deletion. No archive, tombstone,
or historical topic record remains. `forget` is the separate explicit owner
operation for deletion before notices, not a successful completion.

## Schema-1 migration and recovery

The ledger remains `<stateDir>/research-topics/ledger.sqlite`. Private directory
and database modes remain `0700` and `0600`. All runtime access stays in the SDK
SQLite worker; no Gateway main-thread database reads are added. Kysely queries
run inside synchronous transactions, with current caller admission at transaction
and commit. WAL and FULL synchronous commits preserve the existing durability.

Schema 2 migrates schema 1 in one transaction at connection admission:

- Refuse while any live topic lease remains. Let schema-1 work settle and stop
  its workers before retrying; never invalidate active work to force migration.
- Preserve active topics' IDs, title, priority, origin, summaries, artifact
  references, notification bar, and checked/notified/created/updated facts.
- Preserve source intervals, attempt/success/status facts, and the later of
  source backoff and reservation expiry as a conservative cooldown.
- Active legacy topics become `decision/ready` with an unset completion rule,
  not watches inferred from cadence. Paused topics become `decision/waiting`.
  Briefs retain the old cadence and due time as reconciliation context, not
  live scheduling instructions. Content revisions increment.
- Remove old `done` and `archived` topics rather than creating a historical
  archive. Shared provider records remain.
- Build the lookup/link indexes and remove obsolete cadence, claim, and pending
  signal fields. Verify integrity and foreign keys before committing version 2.

No backup is generated. Failure before commit rolls back schema and data
mutations. Once committed, schema-1 code cannot reopen the ledger: this is a
forward-only migration, not a promise of restoring earlier state. A failed
integrity check requires stopping writes and arranging a compatible forward
repair. Newer schemas are refused. Disabling the plugin leaves its database
intact.

Version-1 `acquire`, `signal`, cadence, lease, archive/remove, and
`record_notification` actions are retired. Its `lastNotifiedAtMs` is retained only
as a current legacy fact, not a native completion receipt. This is an installed
private-plugin migration, not an external public API compatibility promise.
Role prompts must move to the v2 actions together with the package.
