import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  openSqliteStorageText,
  protectedStorageValueContext,
} from "../storage/sqlite-encryption.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import {
  clearedProtectedRunEvidence,
  ensureProtectedFeedbackSchema,
  protectedFeedbackRetentionMs,
  type FeedbackDatabase,
  type ProtectedProducedFile,
  type ProtectedReportChatReference,
  type ProtectedStoredDataEntry,
  type ProtectedStoredDataRetirement,
} from "./protected-feedback.js";

export const protectedFeedbackRunStorageColumns = [
  "id",
  "profile_id",
  sql<number>`length(CAST(files_json AS BLOB)) + length(CAST(member_label AS BLOB)) + coalesce(length(CAST(error_diagnostic AS BLOB)), 0) + coalesce(length(CAST(diagnostics_json AS BLOB)), 0) + 36`.as(
    "bytes",
  ),
] as const;

export function protectedFeedbackRunStorageEntry(
  row: { id: string; profile_id: string; bytes: number },
  overheadBytes: number,
): ProtectedStoredDataEntry {
  return { id: `run:${row.id}`, profileId: row.profile_id, bytes: overheadBytes + row.bytes };
}

export function readProtectedReportChatStoredData(
  db: DatabaseSync,
  overheadBytes: number,
  profileId?: string,
  chatId?: string,
): ProtectedStoredDataEntry[] {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected report storage requires an admitted database.");
  }
  if (!schema.tables.has("protected_report_chat_evidence")) {
    return [];
  }
  let query = getNodeSqliteKysely<FeedbackDatabase>(db)
    .selectFrom("protected_report_chat_evidence as c")
    .innerJoin("protected_feedback_reports as r", "r.id", "c.report_id")
    .select([
      "c.report_id",
      "r.profile_id",
      sql<number>`coalesce(length(CAST(c.reference AS BLOB)), 0) + 64`.as("bytes"),
    ]);
  if (profileId !== undefined) {
    query = query.where("r.profile_id", "=", profileId);
  }
  if (chatId !== undefined) {
    query = query.where("r.chat_id", "=", chatId);
  }
  return executeSqliteQuerySync(db, query).rows.map((row) => ({
    id: `report-chat:${row.report_id}`,
    profileId: row.profile_id,
    bytes: overheadBytes + row.bytes,
  }));
}

export function reportChatReferenceContext(id: string) {
  return protectedStorageValueContext("protected_report_chat_evidence", "reference", [id]);
}

export function openReportChatReference(
  db: DatabaseSync,
  id: string,
  stored: string,
): ProtectedReportChatReference {
  const value: unknown = JSON.parse(
    openSqliteStorageText(db, stored, reportChatReferenceContext(id)),
  );
  if (
    !isRecord(value) ||
    (value.source !== undefined && value.source !== "sdk-journal") ||
    typeof value.title !== "string" ||
    typeof value.eventCount !== "number" ||
    !Number.isSafeInteger(value.eventCount) ||
    value.eventCount < 0 ||
    typeof value.digest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.digest) ||
    typeof value.capturedAt !== "number" ||
    !Number.isSafeInteger(value.capturedAt) ||
    value.capturedAt < 0 ||
    !Array.isArray(value.files)
  ) {
    throw new Error("Protected report chat reference is invalid.");
  }
  const files: ProtectedProducedFile[] = [];
  for (const file of value.files) {
    if (
      !isRecord(file) ||
      typeof file.id !== "string" ||
      typeof file.name !== "string" ||
      typeof file.size !== "number" ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.origin !== "produced"
    ) {
      throw new Error("Protected report artifact reference is invalid.");
    }
    files.push({ id: file.id, name: file.name, size: file.size, origin: file.origin });
  }
  return {
    ...(value.source === "sdk-journal" && { source: value.source }),
    title: value.title,
    eventCount: value.eventCount,
    digest: value.digest,
    capturedAt: value.capturedAt,
    files,
  };
}

export function clearReportChatReferences(
  db: DatabaseSync,
  input: { profileId: string; chatId?: string },
) {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected report cleanup requires an admitted database.");
  }
  if (!schema.tables.has("protected_report_chat_evidence")) {
    return;
  }
  const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
  let reports = queries
    .selectFrom("protected_feedback_reports")
    .select("id")
    .where("profile_id", "=", input.profileId);
  if (input.chatId !== undefined) {
    reports = reports.where("chat_id", "=", input.chatId);
  }
  executeSqliteQuerySync(
    db,
    queries
      .updateTable("protected_report_chat_evidence")
      .set({ reference: null })
      .where("report_id", "in", reports),
  );
}

export function removeProtectedChatFeedbackEvidence(
  database: OpenClawStateDatabase,
  input: { profileId: string; chatId: string; overheadBytes: number },
): ProtectedStoredDataRetirement[] {
  const schema = getAdmittedSqliteSchemaFacts(database.db);
  if (!schema) {
    throw new Error("Protected chat feedback removal requires an admitted database.");
  }
  if (!schema.tables.has("protected_feedback_runs")) {
    return [];
  }
  ensureProtectedFeedbackSchema(database);
  const { profileId, chatId, overheadBytes } = input;
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const removedReports = readProtectedReportChatStoredData(
        db,
        overheadBytes,
        profileId,
        chatId,
      );
      const removedRuns = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_runs")
          .select(protectedFeedbackRunStorageColumns)
          .where("profile_id", "=", profileId)
          .where("chat_id", "=", chatId),
      ).rows.map((row) => protectedFeedbackRunStorageEntry(row, overheadBytes));
      clearReportChatReferences(db, input);
      executeSqliteQuerySync(
        db,
        queries
          .deleteFrom("protected_response_feedback")
          .where("profile_id", "=", profileId)
          .where("chat_id", "=", chatId),
      );
      executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_feedback_reports")
          .set({ evidence_state: "deleted" })
          .where("profile_id", "=", profileId)
          .where("chat_id", "=", chatId)
          .where("evidence_state", "=", "available"),
      );
      const retainedRuns = executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_feedback_runs")
          .set(clearedProtectedRunEvidence)
          .where("profile_id", "=", profileId)
          .where("chat_id", "=", chatId)
          .returning(protectedFeedbackRunStorageColumns),
      ).rows.map((row) => protectedFeedbackRunStorageEntry(row, overheadBytes));
      const retained = new Map(
        [
          ...readProtectedReportChatStoredData(db, overheadBytes, profileId, chatId),
          ...retainedRuns,
        ].map((entry) => [entry.id, entry]),
      );
      // A pending writer can recreate a rating slot; only credit retained evidence.
      const changes: ProtectedStoredDataRetirement[] = [];
      for (const removed of [...removedReports, ...removedRuns]) {
        const current = retained.get(removed.id);
        if (!current || current.bytes > removed.bytes) {
          throw new Error("Protected chat feedback cleanup disagrees with measured storage.");
        }
        if (current.bytes < removed.bytes) {
          changes.push({ removed, retained: current });
        }
      }
      return changes;
    },
    { path: database.path },
    { operationLabel: "protected.feedback.chat.deleted" },
  );
}

export function expireProtectedReportEvidence(database: OpenClawStateDatabase, now: number): void {
  const schema = getAdmittedSqliteSchemaFacts(database.db);
  if (!schema) {
    throw new Error("Protected report cleanup requires an admitted database.");
  }
  if (!schema.tables.has("protected_feedback_runs")) {
    return;
  }
  ensureProtectedFeedbackSchema(database);
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const cutoff = now - protectedFeedbackRetentionMs;
      executeSqliteQuerySync(
        db,
        queries
          .deleteFrom("protected_report_chat_evidence")
          .where(
            "report_id",
            "in",
            queries
              .selectFrom("protected_report_chat_evidence as evidence")
              .innerJoin("protected_feedback_reports as report", "report.id", "evidence.report_id")
              .select("evidence.report_id")
              .where("report.created_at", "<=", cutoff)
              .limit(128),
          ),
      );
      executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_feedback_runs")
          .set(clearedProtectedRunEvidence)
          .where(
            "id",
            "in",
            queries
              .selectFrom("protected_feedback_runs")
              .select("id")
              .where("created_at", "<=", cutoff)
              .where(
                sql<boolean>`(chat_id is not null or response_id is not null or files_json != '[]' or error_diagnostic is not null or diagnostics_json is not null)`,
              )
              .where(sql<boolean>`not exists (
                select 1 from protected_feedback_reports as report
                where report.run_id = protected_feedback_runs.id
                  and report.evidence_state = 'available'
                  and report.created_at > ${cutoff}
              )`)
              .limit(128),
          ),
      );
    },
    { path: database.path },
    { operationLabel: "protected.feedback.expireEvidence" },
  );
}
