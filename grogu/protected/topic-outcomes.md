# Protected topic outcomes

Use `topic-outcomes-store.ts` to retain a minimal member-private topic outcome
before the producer deletes its finalized topic. This is not an active-topic
ledger, transcript archive, or automation-run writer.

## Write and read contracts

`writeProtectedTopicOutcome(stateDir, input, authority)` accepts:

```ts
type ProtectedTopicOutcomeInput = {
  profileId: string;
  operationId: string; // 1–128 ASCII letters, digits, ".", "_", or "-"
  lane: "member" | "isolated";
  outcome: ProtectedTopicOutcome;
};
```

`ProtectedTopicOutcome` is the reviewed
[`protected-conversations.ts`](../../packages/gateway-protocol/src/protected-conversations.ts)
contract: `id`, `topicId`, `title` (1–240 characters), `outcome`
(`evidence-completed` or `closed-by-member`), `summary` (at most 2,000 characters),
nonnegative safe-integer `completedAtMs`, and optional `automationId`, `resultId`,
and `main: { chatId, messageId }`.

The caller supplies a stable ID, timestamp, and operation identity across retries.
Exact retries return `{ status: "duplicate", outcome }` without another quota
charge. A first write returns `{ status: "created", outcome }`. Changed operation
payloads, occupied IDs, and a previously closed member/topic/lane return
`{ status: "conflict" }`. Only `created` and `duplicate` authorize
the caller to proceed with finalized-topic deletion. Exceptions and uncertain
commits do not.

Reads require `ProtectedTopicOutcomeReadAuthority` (`profileId`, async
`revalidate`, synchronous `assertCurrent`):

| Function                     | Input after `stateDir`                            | Result                          |
| ---------------------------- | ------------------------------------------------- | ------------------------------- |
| `listProtectedTopicOutcomes` | `{ query?, filter?, limit?, cursor? }`, authority | `{ outcomes, nextCursor? }`     |
| `getProtectedTopicOutcome`   | outcome ID, authority                             | Outcome or `undefined`          |
| `getProtectedTopicClosure`   | `{ topicId, lane }`, authority                    | Retained outcome or `undefined` |

Lists default to 50 rows, accept limits 1–50, and sort by `completedAtMs DESC,
id DESC` with SQLite binary ID ordering. Filters are `all` (default),
`evidence-completed`, and `closed-by-member`. Search is a literal substring of
title plus summary, bounded to 200 characters and normalized with NFKC,
lowercase, trimmed and collapsed whitespace. It runs inside the SQLite worker
over matching retained rows, not over a host-loaded history. The response page,
not physical retention, is bounded to 50.

Cursors are authenticated encrypted positions scoped to the member, exact
normalized query, filter, and fixed order. Invalid encoding, tampering, a foreign
member, or a changed query/filter throws explicitly. Page size may change. There
is no total count, whole-history API, or snapshot guarantee across separate pages.
Point reads never disclose a foreign member's record. Removed members are
explicitly refused.

## Admission, quota, and retention

`ProtectedTopicOutcomeAuthority` extends the read authority with existing
protected storage operations:

- `enrollPublication()`
- `reserveStorage(bytes)`
- `retainUncertainCommit(ProtectedAutomationRetirementUncertainCommit)`

Each new outcome reserves its exact ciphertext bytes and entry overhead through
the existing storage reservation. Successful native commit settles those entries;
proven rollback releases the reservation. Adding an outcome never evicts another
outcome or refunds its charged bytes.

The exact uncertain-write handle is the existing
`ProtectedAutomationRetirementUncertainCommit` from
`src/state/protected-automation-lifecycle.types.ts`:

```ts
type ProtectedAutomationRetirementUncertainCommit = {
  admission: SqliteWorkerOperationAdmission;
  retained: RetainedWorkerTransactionAdmission;
  lease: KeyedFifoLease;
  verifyReceipt(facts: unknown): boolean;
  settleStorage(): void;
  releaseStorage(): void;
};

type UncertainCommitHook = {
  retainUncertainCommit(handle: ProtectedAutomationRetirementUncertainCommit): void;
};
```

Use the named native types, rather than reconstructing them or casting a
result/lifecycle handle. `RetainedWorkerTransactionAdmission` exposes
`readonly settled: Promise<SqliteWorkerOperationSettlement>`, whose union is
`{ kind: "completed" }`, `{ kind: "not-entered"; error: unknown }`, or
`{ kind: "unknown"; error: unknown; nativeStopped?: true }`.
`KeyedFifoLease` exposes `wait(signal?: AbortSignal): Promise<boolean>` and
`release(): void`. `admission` is the existing native admission object, including
its committed facts and settlement; the facade constructs and retains it.
The handle has no `expectedReceipt`, `reservation`, or settlement-acknowledgment
field. Its `verifyReceipt` callback matches the
`{ kind: "protected-topic-outcome-committed", write }` receipt.

Bind those operations to the current member's admission, quota, and shared
automation publication/recovery owner, not to a new ledger. The existing recovery
owner accepts the structural uncertain-write handle through
`retainUncertainRemovalCommit`; an integration may give that callback a
topic-specific local name. Bind `retainUncertainCommit` directly to
`recovery.retainUncertainRemovalCommit`, not `recovery.retainUncertainCommit`
(which accepts the different lifecycle handle). For example:

```ts
const authority: ProtectedTopicOutcomeAuthority = {
  ...memberStorageAuthority,
  enrollPublication: recovery.enrollPublication,
  retainUncertainCommit: recovery.retainUncertainRemovalCommit,
};
```

Here `memberStorageAuthority` supplies `profileId`, `revalidate`, `assertCurrent`,
`reserveStorage` with the signatures in
`protected-topic-outcomes.types.ts`. No cast or new recovery owner is needed.

Quota reserves ciphertext UTF-8 bytes plus the existing
storage-entry overhead. A full quota refuses a new outcome without discarding
existing history. Receipt delivery settles quota; uncertain delivery
keeps the reservation and recipient lease until native recovery establishes the
commit or rollback.

Writes use the same recipient FIFO fence as protected automation writers.
Member removal must drain these publications through the shared recovery owner
and its existing `assertWritersStopped` hook. Live host authority is checked after
awaited work and at native transaction and commit admission. The worker independently requires an approved
member and validates the exact admitted sealed payload and entry bytes
under its synchronous transaction.

Topic outcomes have **no automatic count or age eviction** in this owner.
Quota-permitted minimal outcomes remain searchable and pageable, including old
Close operation results. The separate 50-record automation-run retention policy
does not apply to topic outcomes. This is not a promise of permanent history:
fenced member removal deletes outcomes, and storage loss can destroy them.
The plugin's existing lifecycle tombstones prevent producers from reopening
closed goals. A missing outcome does not authorize recreation.

Confirmed Close first commits a member-scoped closing operation in that existing
ledger. The topic stays present but frozen while outcome retention is pending.
Only after retention succeeds does the ledger delete the topic, preserving its
operation/revision tombstone. Failed retention or final deletion resumes the same
operation; it cannot silently edit the pending goal or invent completion evidence.
Retained retries return the same minimal outcome. If the ledger proves closure
but its outcome is unavailable, the host explicitly returns
`topic_history_unavailable`, rather than recreating the topic or fabricating an
outcome. No independent live-topic archive is created.

`protectedAutomationResults.storageUsage` includes charged outcomes, so existing
listener and offline storage measurement see them. Existing fenced member removal
deletes outcomes and returns their exact retirement entries. Unfenced removal
refuses while outcomes remain.

## Storage and integration boundaries

The additive first-use `protected_topic_outcomes` table and its member/order index
are canonical shared-state schema objects. Existing protected databases acquire
them through first-use feature admission. `createOpenClawStateSchemaEnsurer`
retains successful admission in a worker-local `WeakSet<DatabaseSync>`: each
worker-held database handle admits the table/index once, and subsequent
read/request calls reuse that admission without schema SQL or another schema
transaction. A replacement handle starts its own admission lifetime. Live member
authority and read freshness still follow their existing per-operation contracts;
they are not schema checks. No schema-version bump, plaintext migration, or
new database is introduced. Payloads and cursor contents use the admitted
protected result encryption primitive. Title, summary, and searchable text never
have plaintext persisted columns or indexes. The table retains only routing and
closure metadata outside the sealed payload.

The host must provide current live authority and existing quota/recovery hooks.
The producer owns evidence validity and topic revision/lane authority. This store
does not prove research completion, mutate topic state, manufacture successful
runs, or deliver alerts. Manual Close records `closed-by-member`. Supply a Main
anchor only after actual native message delivery; anchors are immutable in this
minimal owner, so a later delivery does not retroactively alter an existing
operation payload. HTTP routing and producer cutover belong to their owners.

Focused validation is in `automation-results.test.ts`: encrypted
privacy/search/pagination and conflicts, history beyond the page bound, revoked
admission and uncertain receipt recovery, and fenced member removal. Native
Close and partial-retention fencing are exercised in `member-storage.test.ts`
and the protected HTTP fixture in `sharing-http.test.ts`.

Implementation files:

- `grogu/protected/topic-outcomes-store.ts` — worker-only public facade and native settlement.
- `src/state/protected-topic-outcomes.types.ts` — precise input, authority, receipt, and row contracts.
- `src/state/protected-topic-outcomes-input.ts` — captured, validated public payload.
- `src/state/protected-topic-outcomes.ts` — encrypted prepare/commit and retained closure lookup.
- `src/state/protected-topic-outcomes-read.ts` — bounded encrypted search and scoped cursors.
- `src/state/protected-automation-results.worker.ts` — operations in the existing result worker domain.
- `src/state/protected-automation-results-read.ts` — existing quota measurement includes outcomes.
- `src/state/protected-automation-lifecycle-cleanup.ts` — fenced member retirement includes outcomes.
- `src/state/openclaw-state-schema.sql` and `src/state/openclaw-state-db-contract.ts` — additive first-use schema.
- `grogu/protected/automation-results.test.ts` — focused owner-boundary candidate tests.
- `grogu/protected/topic-outcomes.md` — integration contract and limitations.
