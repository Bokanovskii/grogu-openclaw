import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Selectable } from "kysely";
import { Value } from "typebox/value";
import {
  ProtectedTopicOutcomeSchema,
  type ProtectedTopicOutcome,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { runSqlitePinnedReadSnapshotSync } from "../infra/sqlite-pinned-read-snapshot.js";
import { runSqliteReadOperationSync } from "../infra/sqlite-schema-facts.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import { ensureProtectedAdmissionSchema } from "./protected-admission.js";
import { isProtectedAutomationLifecycleMemberActive } from "./protected-automation-lifecycle-access.js";
import {
  assertProtectedAutomationResultConnection,
  openProtectedAutomationResultText,
  prepareProtectedAutomationResultText,
} from "./protected-automation-results-encryption.js";
import { captureTopicOutcomeInput } from "./protected-topic-outcomes-input.js";
import type {
  ProtectedTopicOutcomeDatabase,
  ProtectedTopicOutcomeInput,
  ProtectedTopicOutcomeReceipt,
  ProtectedTopicOutcomeWrite,
  ProtectedTopicOutcomeWriteResult,
} from "./protected-topic-outcomes.types.js";

type Row = Selectable<ProtectedTopicOutcomeDatabase["protected_topic_outcomes"]>;
export const topicOutcomeDatabase = (db: DatabaseSync) =>
  getNodeSqliteKysely<ProtectedTopicOutcomeDatabase>(db);
const ensureSchema = createOpenClawStateSchemaEnsurer({
  table: "protected_topic_outcomes",
  indexes: ["idx_protected_topic_outcomes_member"],
  endMarker: "  ON protected_topic_outcomes(profile_id, completed_at_ms DESC, id DESC);\n",
  operationLabel: "protected.topicOutcomes.schema",
});
const payloadContext = (profileId: string, id: string) => ({
  table: "protected_topic_outcomes",
  column: "payload_json",
  identity: [profileId, id],
});

export function admitTopicOutcomes(database: OpenClawStateDatabase): void {
  assertProtectedAutomationResultConnection(database.db);
  ensureProtectedAdmissionSchema(database);
  ensureSchema({ database, path: database.path });
}

export function assertTopicOutcomeMember(database: OpenClawStateDatabase, profileId: string): void {
  if (!isProtectedAutomationLifecycleMemberActive(database, profileId)) {
    throw new Error("Protected topic outcomes require a current approved member.");
  }
}

export function openTopicOutcome(
  db: DatabaseSync,
  row: Pick<Row, "id" | "profile_id" | "payload_json">,
): ProtectedTopicOutcome {
  const value: unknown = JSON.parse(
    openProtectedAutomationResultText(db, row.payload_json, payloadContext(row.profile_id, row.id)),
  );
  if (!Value.Check(ProtectedTopicOutcomeSchema, value) || value.id !== row.id) {
    throw new Error("Protected topic outcome payload is invalid.");
  }
  return value;
}

function existingOperation(db: DatabaseSync, input: { profileId: string; operationId: string }) {
  return executeSqliteQuerySync(
    db,
    topicOutcomeDatabase(db)
      .selectFrom("protected_topic_outcomes")
      .selectAll()
      .where("profile_id", "=", input.profileId)
      .where("operation_id", "=", input.operationId),
  ).rows[0];
}

function closureRow(
  db: DatabaseSync,
  input: { profileId: string; topicId: string; lane: Row["lane"] },
) {
  return executeSqliteQuerySync(
    db,
    topicOutcomeDatabase(db)
      .selectFrom("protected_topic_outcomes")
      .selectAll()
      .where("profile_id", "=", input.profileId)
      .where("topic_id", "=", input.topicId)
      .where("lane", "=", input.lane),
  ).rows[0];
}

/** The tombstone is the retained outcome itself, not a second topic ledger. */
export function readProtectedTopicClosure(
  database: OpenClawStateDatabase,
  input: { profileId: string; topicId: string; lane: Row["lane"] },
): ProtectedTopicOutcome | undefined {
  admitTopicOutcomes(database);
  return runSqliteReadOperationSync(database.db, () =>
    runSqlitePinnedReadSnapshotSync(database.db, () => {
      assertTopicOutcomeMember(database, input.profileId);
      const row = closureRow(database.db, input);
      return row && openTopicOutcome(database.db, row);
    }),
  );
}

export function prepareProtectedTopicOutcome(
  database: OpenClawStateDatabase,
  original: ProtectedTopicOutcomeInput,
  entryOverheadBytes: number,
): ProtectedTopicOutcomeWriteResult | { status: "prepared"; write: ProtectedTopicOutcomeWrite } {
  const input = captureTopicOutcomeInput(original);
  if (!Number.isSafeInteger(entryOverheadBytes) || entryOverheadBytes < 0) {
    throw new TypeError("Protected topic outcome storage overhead is invalid.");
  }
  admitTopicOutcomes(database);
  assertTopicOutcomeMember(database, input.profileId);
  const previous = existingOperation(database.db, input);
  if (previous) {
    return previous.lane === input.lane &&
      isDeepStrictEqual(openTopicOutcome(database.db, previous), input.outcome)
      ? { status: "duplicate", outcome: input.outcome }
      : { status: "conflict" };
  }
  if (
    closureRow(database.db, { ...input, topicId: input.outcome.topicId }) ||
    executeSqliteQuerySync(
      database.db,
      topicOutcomeDatabase(database.db)
        .selectFrom("protected_topic_outcomes")
        .select("id")
        .where("id", "=", input.outcome.id),
    ).rows.length
  ) {
    return { status: "conflict" };
  }
  const payload = prepareProtectedAutomationResultText(
    database.db,
    JSON.stringify(input.outcome),
    payloadContext(input.profileId, input.outcome.id),
  );
  return {
    status: "prepared",
    write: {
      kind: "protected-topic-outcome-write",
      profileId: input.profileId,
      operationId: input.operationId,
      lane: input.lane,
      id: input.outcome.id,
      topicId: input.outcome.topicId,
      outcome: input.outcome.outcome,
      completedAtMs: input.outcome.completedAtMs,
      payload,
      entries: [
        {
          id: `protected-topic-outcome:${input.outcome.id}`,
          profileId: input.profileId,
          bytes: payload.storedBytes + entryOverheadBytes,
        },
      ],
    },
  };
}

export function commitProtectedTopicOutcome(
  database: OpenClawStateDatabase,
  write: ProtectedTopicOutcomeWrite,
): Extract<ProtectedTopicOutcomeWriteResult, { status: "created" | "duplicate" }> {
  admitTopicOutcomes(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: write });
      assertTopicOutcomeMember(database, write.profileId);
      const outcome = openTopicOutcome(db, {
        id: write.id,
        profile_id: write.profileId,
        payload_json: write.payload.value,
      });
      const input = captureTopicOutcomeInput({
        profileId: write.profileId,
        operationId: write.operationId,
        lane: write.lane,
        outcome,
      });
      const [entry] = write.entries;
      if (
        write.kind !== "protected-topic-outcome-write" ||
        write.entries.length !== 1 ||
        entry?.id !== `protected-topic-outcome:${write.id}` ||
        entry.profileId !== write.profileId ||
        !Number.isSafeInteger(entry.bytes) ||
        entry.bytes < write.payload.storedBytes ||
        Buffer.byteLength(write.payload.value, "utf8") !== write.payload.storedBytes ||
        outcome.topicId !== write.topicId ||
        outcome.completedAtMs !== write.completedAtMs ||
        outcome.outcome !== write.outcome ||
        existingOperation(db, input) ||
        closureRow(db, { ...input, topicId: write.topicId })
      ) {
        throw new Error("Protected topic outcome write requires fresh exact storage admission.");
      }
      const k = topicOutcomeDatabase(db);
      executeSqliteQuerySync(
        db,
        k.insertInto("protected_topic_outcomes").values({
          id: write.id,
          profile_id: write.profileId,
          operation_id: write.operationId,
          topic_id: write.topicId,
          lane: write.lane,
          outcome: write.outcome,
          completed_at_ms: write.completedAtMs,
          payload_json: write.payload.value,
          charged_bytes: entry.bytes,
        }),
      );
      const stored = executeSqliteQuerySync(
        db,
        k
          .selectFrom("protected_topic_outcomes")
          .select(["payload_json", "charged_bytes"])
          .where("id", "=", write.id),
      ).rows[0];
      if (
        stored?.payload_json !== write.payload.value ||
        stored.charged_bytes !== entry.bytes ||
        Buffer.byteLength(stored.payload_json, "utf8") !== write.payload.storedBytes
      ) {
        throw new Error("Protected topic outcome did not retain its admitted encrypted bytes.");
      }
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: write });
      const receipt: ProtectedTopicOutcomeReceipt = {
        kind: "protected-topic-outcome-committed",
        write,
      };
      deferSqliteWorkerCommitReceipt(db, receipt);
      return { status: "created" as const, outcome };
    },
    { path: database.path },
    { operationLabel: "protected.topicOutcomes.commit" },
  );
}
