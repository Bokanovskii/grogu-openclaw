import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import {
  isProtectedTurnDiagnostics,
  type ProtectedTurnDiagnostics,
  type ProtectedTurnIssue,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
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
  protectedReportRequestFailureBytes,
  protectedReportRequestPrefix,
} from "./protected-feedback-contract.js";
import {
  clearedProtectedRunEvidence,
  ensureProtectedFeedbackSchema,
  protectedFeedbackRetentionMs,
  protectedRatingStorageEntry,
  type FeedbackDatabase,
  type ProtectedProducedFile,
  type ProtectedReportChatReference,
  type ProtectedStoredDataEntry,
  type ProtectedStoredDataRetirement,
} from "./protected-feedback.js";
import { projectProtectedRunDetails } from "./protected-run-details.js";
import {
  isGmailReadFailureCode,
  isGmailReadTool,
  isMessagesReadFailureCode,
  isProtectedToolEvidence,
  type ProtectedToolCall,
} from "./protected-tool-telemetry.js";

export const protectedFeedbackRunStorageColumns = [
  "id",
  "profile_id",
  sql<number>`length(CAST(files_json AS BLOB)) + length(CAST(member_label AS BLOB)) + coalesce(length(CAST(error_diagnostic AS BLOB)), 0) + coalesce(length(CAST(diagnostics_json AS BLOB)), 0) + coalesce(length(CAST(tool_calls_json AS BLOB)), 0) + coalesce(length(CAST(run_details_json AS BLOB)), 0) + coalesce(length(request_id), 0) + 36`.as(
    "bytes",
  ),
] as const;

export const deletedChatIssueSummary = "Details were removed with the deleted chat.";
// Stored diagnostics require a nonempty summary, and deletion must never grow the row.
const deletedChatSummaryMarker = "-";

function parseKept<T>(
  raw: string | null,
  project: (value: unknown) => T | undefined,
): T | undefined {
  if (raw === null) {
    return undefined;
  }
  try {
    return project(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function contentFreeBrowserFailure<T extends { browserFailure?: { errorMessage?: string } }>(
  value: T,
): T {
  if (!value.browserFailure) {
    return value;
  }
  const { errorMessage: _, ...browserFailure } = value.browserFailure;
  return { ...value, browserFailure };
}

function contentFreeIssue(issue: ProtectedTurnIssue): ProtectedTurnIssue {
  return contentFreeBrowserFailure({ ...issue, summary: deletedChatSummaryMarker });
}

function mapDiagnosticIssues(
  diagnostics: ProtectedTurnDiagnostics,
  map: (issue: ProtectedTurnIssue) => ProtectedTurnIssue,
  mapMessage: (message: string) => string,
): ProtectedTurnDiagnostics {
  const attempts = diagnostics.attempts.map((attempt) =>
    attempt.issue ? { ...attempt, issue: map(attempt.issue) } : attempt,
  );
  // Browser preparation failures carry the browser's own error text.
  const preparation = diagnostics.browserPreparationFailure;
  const browserPreparationFailure = preparation && {
    ...preparation,
    message: mapMessage(preparation.message),
  };
  if (diagnostics.outcome === "complete") {
    return browserPreparationFailure
      ? { ...diagnostics, attempts, browserPreparationFailure }
      : { ...diagnostics, attempts };
  }
  return {
    ...diagnostics,
    attempts,
    issue: map(diagnostics.issue),
    ...(browserPreparationFailure && { browserPreparationFailure }),
  };
}

export function describeDeletedChatDiagnostics(
  diagnostics: ProtectedTurnDiagnostics,
): ProtectedTurnDiagnostics {
  return mapDiagnosticIssues(
    diagnostics,
    (issue) =>
      issue.summary === deletedChatSummaryMarker
        ? { ...issue, summary: deletedChatIssueSummary }
        : issue,
    (message) => (message === deletedChatSummaryMarker ? deletedChatIssueSummary : message),
  );
}

function contentFreeToolCall({ hostFailureDetail, ...call }: ProtectedToolCall): ProtectedToolCall {
  // Only fixed connector failure codes survive chat deletion, never free host text.
  return contentFreeBrowserFailure(
    isMessagesReadFailureCode(hostFailureDetail) ||
      (isGmailReadTool(call.tool) && isGmailReadFailureCode(hostFailureDetail))
      ? { ...call, hostFailureDetail }
      : call,
  );
}

/**
 * A deleted chat keeps only schema-validated, content-free run telemetry so
 * Health can still explain the run. Free text that may quote errors, pages, or
 * arguments is removed; unreadable JSON is dropped rather than kept.
 */
export function deletedChatRunEvidence(row: {
  diagnostics_json: string | null;
  tool_calls_json: string | null;
  run_details_json: string | null;
}) {
  const diagnostics = parseKept(row.diagnostics_json, (value) =>
    isProtectedTurnDiagnostics(value) ? value : undefined,
  );
  const tools = parseKept(row.tool_calls_json, (value) =>
    isProtectedToolEvidence(value) ? value : undefined,
  );
  const details = parseKept(row.run_details_json, projectProtectedRunDetails);
  return {
    chat_id: null,
    response_id: null,
    files_json: "[]",
    error_diagnostic: null,
    diagnostics_json: diagnostics
      ? JSON.stringify(
          mapDiagnosticIssues(diagnostics, contentFreeIssue, () => deletedChatSummaryMarker),
        )
      : null,
    tool_calls_json: tools
      ? JSON.stringify({ ...tools, calls: tools.calls.map(contentFreeToolCall) })
      : null,
    run_details_json: details ? JSON.stringify(details) : null,
  };
}

export function protectedFeedbackRunStorageEntry(
  row: { id: string; profile_id: string; bytes: number },
  overheadBytes: number,
): ProtectedStoredDataEntry {
  return { id: `run:${row.id}`, profileId: row.profile_id, bytes: overheadBytes + row.bytes };
}

export const protectedReportStorageColumns = [
  "id",
  "profile_id",
  sql<number>`length(CAST(description AS BLOB)) + length(CAST(category AS BLOB)) + max(
    coalesce(length(CAST(failure_json AS BLOB)), 0),
    case when substr(response_id, 1, ${protectedReportRequestPrefix.length}) = ${protectedReportRequestPrefix}
      then ${protectedReportRequestFailureBytes} else 0 end
  ) + 160`.as("bytes"),
] as const;

export function protectedReportStorageEntry(
  row: { id: string; profile_id: string; bytes: number },
  overheadBytes: number,
): ProtectedStoredDataEntry {
  return { id: `report:${row.id}`, profileId: row.profile_id, bytes: overheadBytes + row.bytes };
}

function reportChatStorageQuery(db: DatabaseSync) {
  return getNodeSqliteKysely<FeedbackDatabase>(db)
    .selectFrom("protected_report_chat_evidence as c")
    .innerJoin("protected_feedback_reports as r", "r.id", "c.report_id")
    .select([
      "c.report_id",
      "r.profile_id",
      sql<number>`coalesce(length(CAST(c.reference AS BLOB)), 0) + 64`.as("bytes"),
    ]);
}

function reportChatStorageEntry(
  row: { report_id: string; profile_id: string; bytes: number },
  overheadBytes: number,
): ProtectedStoredDataEntry {
  return {
    id: `report-chat:${row.report_id}`,
    profileId: row.profile_id,
    bytes: overheadBytes + row.bytes,
  };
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
  let query = reportChatStorageQuery(db);
  if (profileId !== undefined) {
    query = query.where("r.profile_id", "=", profileId);
  }
  if (chatId !== undefined) {
    query = query.where("r.chat_id", "=", chatId);
  }
  return executeSqliteQuerySync(db, query).rows.map((row) =>
    reportChatStorageEntry(row, overheadBytes),
  );
}

export function retireProtectedReports(
  db: DatabaseSync,
  overheadBytes: number,
  target: { cutoff: number } | { profileId: string },
): ProtectedStoredDataRetirement[] {
  const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
  const ids = queries.selectFrom("protected_feedback_reports").select("id");
  const selected =
    "cutoff" in target
      ? ids.where("created_at", "<=", target.cutoff).orderBy("created_at").orderBy("id").limit(128)
      : ids.where("profile_id", "=", target.profileId);
  const chats = executeSqliteQuerySync(
    db,
    reportChatStorageQuery(db).where("r.id", "in", selected),
  ).rows;
  // A cleared rating can remain only while it links to a report.
  const emptyRatings = executeSqliteQuerySync(
    db,
    queries
      .deleteFrom("protected_response_feedback")
      .where("report_id", "in", selected)
      .where("rating", "is", null)
      .returning(["profile_id", "chat_id", "response_id"]),
  ).rows;
  const reports = executeSqliteQuerySync(
    db,
    queries
      .deleteFrom("protected_feedback_reports")
      .where("id", "in", selected)
      .returning(protectedReportStorageColumns),
  ).rows;
  return [
    ...reports.map((row) => ({ removed: protectedReportStorageEntry(row, overheadBytes) })),
    ...chats.map((row) => ({ removed: reportChatStorageEntry(row, overheadBytes) })),
    ...emptyRatings.map((row) => ({
      removed: protectedRatingStorageEntry({
        profileId: row.profile_id,
        chatId: row.chat_id,
        responseId: row.response_id,
        storageOverheadBytes: overheadBytes,
      }),
      reusable: true as const,
    })),
  ];
}

function shrunkEvidence(
  removed: readonly ProtectedStoredDataEntry[],
  retained: readonly ProtectedStoredDataEntry[],
): ProtectedStoredDataRetirement[] {
  const byId = new Map(retained.map((entry) => [entry.id, entry]));
  const changes: ProtectedStoredDataRetirement[] = [];
  for (const entry of removed) {
    const current = byId.get(entry.id);
    if (!current || current.bytes > entry.bytes) {
      throw new Error("Protected feedback cleanup disagrees with measured storage.");
    }
    if (current.bytes < entry.bytes) {
      changes.push({ removed: entry, retained: current });
    }
  }
  return changes;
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
    (value.source !== undefined &&
      value.source !== "sdk-journal" &&
      value.source !== "saved-chat") ||
    typeof value.title !== "string" ||
    typeof value.eventCount !== "number" ||
    !Number.isSafeInteger(value.eventCount) ||
    value.eventCount < 0 ||
    (value.source === "saved-chat" &&
      (typeof value.journalCount !== "number" ||
        !Number.isSafeInteger(value.journalCount) ||
        value.journalCount < 0 ||
        value.journalCount > value.eventCount)) ||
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
    ...(value.source !== undefined && { source: value.source }),
    ...(typeof value.journalCount === "number" && { journalCount: value.journalCount }),
    title: value.title,
    eventCount: value.eventCount,
    digest: value.digest,
    capturedAt: value.capturedAt,
    files,
  };
}

function clearReportChatReferences(db: DatabaseSync, input: { profileId: string; chatId: string }) {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected report cleanup requires an admitted database.");
  }
  if (!schema.tables.has("protected_report_chat_evidence")) {
    return;
  }
  const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
  const reports = queries
    .selectFrom("protected_feedback_reports")
    .select("id")
    .where("profile_id", "=", input.profileId)
    .where("chat_id", "=", input.chatId);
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
      const removedRatings = executeSqliteQuerySync(
        db,
        queries
          .deleteFrom("protected_response_feedback")
          .where("profile_id", "=", profileId)
          .where("chat_id", "=", chatId)
          .returning("response_id"),
      ).rows;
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
          .selectFrom("protected_feedback_runs")
          .select(["id", "diagnostics_json", "tool_calls_json", "run_details_json"])
          .where("profile_id", "=", profileId)
          .where("chat_id", "=", chatId),
      ).rows.flatMap(({ id, ...evidence }) =>
        executeSqliteQuerySync(
          db,
          queries
            .updateTable("protected_feedback_runs")
            .set(deletedChatRunEvidence(evidence))
            .where("id", "=", id)
            .returning(protectedFeedbackRunStorageColumns),
        ).rows.map((row) => protectedFeedbackRunStorageEntry(row, overheadBytes)),
      );
      return [
        ...removedRatings.map(({ response_id }) => ({
          removed: protectedRatingStorageEntry({
            profileId,
            chatId,
            responseId: response_id,
            storageOverheadBytes: overheadBytes,
          }),
          reusable: true as const,
        })),
        ...shrunkEvidence(
          [...removedReports, ...removedRuns],
          [
            ...readProtectedReportChatStoredData(db, overheadBytes, profileId, chatId),
            ...retainedRuns,
          ],
        ),
      ];
    },
    { path: database.path },
    { operationLabel: "protected.feedback.chat.deleted" },
  );
}

export function expireProtectedReportEvidence(
  database: OpenClawStateDatabase,
  { now, overheadBytes }: { now: number; overheadBytes: number },
): ProtectedStoredDataRetirement[] {
  const schema = getAdmittedSqliteSchemaFacts(database.db);
  if (!schema) {
    throw new Error("Protected report cleanup requires an admitted database.");
  }
  if (!schema.tables.has("protected_feedback_runs")) {
    return [];
  }
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const cutoff = now - protectedFeedbackRetentionMs;
      const changes = retireProtectedReports(db, overheadBytes, { cutoff });
      const runs = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_runs")
          .select(protectedFeedbackRunStorageColumns)
          .where("created_at", "<=", cutoff)
          .where(
            sql<boolean>`(chat_id is not null or response_id is not null or files_json != '[]' or error_diagnostic is not null or diagnostics_json is not null or tool_calls_json is not null or request_id is not null or run_details_json is not null)`,
          )
          .where(sql<boolean>`not exists (
                select 1 from protected_feedback_reports as report
                where report.run_id = protected_feedback_runs.id
                  and report.evidence_state = 'available'
                  and report.created_at > ${cutoff}
              )`)
          .limit(128),
      ).rows;
      if (runs.length > 0) {
        const retained = executeSqliteQuerySync(
          db,
          queries
            .updateTable("protected_feedback_runs")
            .set(clearedProtectedRunEvidence)
            .where(
              "id",
              "in",
              runs.map((run) => run.id),
            )
            .returning(protectedFeedbackRunStorageColumns),
        ).rows;
        changes.push(
          ...shrunkEvidence(
            runs.map((row) => protectedFeedbackRunStorageEntry(row, overheadBytes)),
            retained.map((row) => protectedFeedbackRunStorageEntry(row, overheadBytes)),
          ),
        );
      }
      return changes;
    },
    { path: database.path },
    { operationLabel: "protected.feedback.expireEvidence" },
  );
}
