import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import {
  hasSqliteStorageValueEncryption,
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStorageText,
} from "../storage/sqlite-encryption.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import {
  clearReportChatReferences,
  openReportChatReference,
  readProtectedReportChatStoredData,
  reportChatReferenceContext,
} from "./protected-feedback-chat.js";
import {
  protectedReportRequestPrefix,
  protectedReportRequestTarget,
} from "./protected-feedback-contract.js";
import { readProtectedResponseFeedbackStoredData } from "./protected-feedback-telemetry.js";
import {
  clearedProtectedRunEvidence,
  ensureProtectedFeedbackSchema,
  protectedRatingStorageEntry,
  protectedFeedbackRetentionMs,
  toRun,
  type FeedbackDatabase,
  type ProtectedFeedbackRating,
  type ProtectedFeedbackStatus,
  type ProtectedFeedbackValue,
  type ProtectedProducedFile,
  type ProtectedReportRecord,
  type ProtectedReportChatReference,
  type ProtectedStoredDataEntry,
  type ProtectedStoredDataRetirement,
} from "./protected-feedback.js";
import {
  readReportAttempt,
  reportFailure,
  protectedReportFailureSchema,
  type ProtectedReportFailure,
} from "./protected-report-failure.js";
import { isActiveMember } from "./protected-sharing.js";

type StoredReport = FeedbackDatabase["protected_feedback_reports"];
type Db = ReturnType<typeof getNodeSqliteKysely<FeedbackDatabase>>;
type ReportTarget =
  | { responseId: string; requestId?: never }
  | { requestId: string; responseId?: never };

export function protectedFeedbackTargetKey(target: ReportTarget) {
  return target.responseId ?? protectedReportRequestTarget(target.requestId);
}

export function findProtectedFeedbackRequestChat(
  database: OpenClawStateDatabase,
  input: { profileId: string; requestId: string },
): string | null {
  ensureProtectedFeedbackSchema(database);
  return readReportAttempt(database.db, input)?.chat_id ?? null;
}

export function protectedFeedbackRows(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    chatId: string;
  },
): ProtectedFeedbackValue[] {
  ensureProtectedFeedbackSchema(database);
  const rows = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<FeedbackDatabase>(database.db)
      .selectFrom("protected_response_feedback")
      .select(["response_id", "rating", "report_id"])
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "=", input.chatId)
      .orderBy("updated_at", "asc"),
  ).rows;
  return rows.map((row) => ({
    responseId: row.response_id,
    rating: row.rating,
    reportId: row.report_id,
  }));
}

export function setProtectedResponseRating(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    chatId: string;
    responseId: string;
    rating: ProtectedFeedbackRating | null;
    now: number;
    storageOverheadBytes: number;
    requireActiveMember?: boolean;
  },
): {
  feedback: ProtectedFeedbackValue;
  created: boolean;
  entry?: ProtectedStoredDataEntry;
  removed?: ProtectedStoredDataRetirement;
} {
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (input.requireActiveMember && !isActiveMember(db, input.profileId)) {
        throw new Error("Protected member is no longer active.");
      }
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const prior = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_response_feedback")
          .select(["report_id"])
          .where("profile_id", "=", input.profileId)
          .where("chat_id", "=", input.chatId)
          .where("response_id", "=", input.responseId),
      ).rows[0];
      if (!input.rating && !prior?.report_id) {
        executeSqliteQuerySync(
          db,
          queries
            .deleteFrom("protected_response_feedback")
            .where("profile_id", "=", input.profileId)
            .where("chat_id", "=", input.chatId)
            .where("response_id", "=", input.responseId),
        );
        return {
          feedback: { responseId: input.responseId, rating: null, reportId: null },
          created: false,
          ...(prior
            ? { removed: { removed: protectedRatingStorageEntry(input), reusable: true as const } }
            : {}),
        };
      }
      executeSqliteQuerySync(
        db,
        queries
          .insertInto("protected_response_feedback")
          .values({
            profile_id: input.profileId,
            chat_id: input.chatId,
            response_id: input.responseId,
            rating: input.rating,
            report_id: prior?.report_id ?? null,
            updated_at: input.now,
          })
          .onConflict((conflict) =>
            conflict
              .columns(["profile_id", "chat_id", "response_id"])
              .doUpdateSet({ rating: input.rating, updated_at: input.now }),
          ),
      );
      return {
        feedback: {
          responseId: input.responseId,
          rating: input.rating,
          reportId: prior?.report_id ?? null,
        },
        created: !prior,
        ...(!prior ? { entry: protectedRatingStorageEntry(input) } : {}),
      };
    },
    { path: database.path },
    { operationLabel: "protected.feedback.rating.set" },
  );
}

function reportDescriptionContext(id: string) {
  return protectedStorageValueContext("protected_feedback_reports", "description", [id]);
}

function openReportDescription(db: DatabaseSync, row: Pick<StoredReport, "id" | "description">) {
  if (!hasSqliteStorageValueEncryption(db)) {
    throw new Error("Protected report descriptions require the protected storage key.");
  }
  return openSqliteStorageText(db, row.description, reportDescriptionContext(row.id));
}

function parseProducedFiles(value: string): ProtectedProducedFile[] {
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (file) =>
        typeof file === "object" &&
        file !== null &&
        !Array.isArray(file) &&
        typeof file.id === "string" &&
        typeof file.name === "string" &&
        Number.isSafeInteger(file.size) &&
        file.size >= 0 &&
        file.origin === "produced",
    )
  ) {
    throw new Error("Protected turn file references are invalid.");
  }
  // SAFETY: every element was checked above against the ProtectedProducedFile fields.
  return parsed as ProtectedProducedFile[];
}

export function findProtectedFeedbackSubmission(
  database: OpenClawStateDatabase,
  input: { profileId: string; submissionId: string },
):
  | {
      id: string;
      chatId: string;
      responseId: string;
      status: ProtectedFeedbackStatus;
      createdAt: number;
    }
  | undefined {
  ensureProtectedFeedbackSchema(database);
  const row = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<FeedbackDatabase>(database.db)
      .selectFrom("protected_feedback_reports")
      .select(["id", "chat_id", "response_id", "status", "created_at"])
      .where("profile_id", "=", input.profileId)
      .where("submission_id", "=", input.submissionId),
  ).rows[0];
  return row
    ? {
        id: row.id,
        chatId: row.chat_id,
        responseId: row.response_id,
        status: row.status,
        createdAt: row.created_at,
      }
    : undefined;
}

export function submitProtectedFeedbackReport(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    memberLabel: string;
    chatId: string;
    submissionId: string;
    description: string;
    now: number;
    storageOverheadBytes: number;
    requireActiveMember?: boolean;
    automation?: ProtectedReportRecord["automation"];
    chatReference?: ProtectedReportChatReference;
    savedFailure?: { outcome: "failed" | "stopped"; at: number | null };
  } & ReportTarget,
):
  | {
      kind: "created" | "replayed";
      report: { id: string; status: ProtectedFeedbackStatus; createdAt: number };
      feedback: ProtectedFeedbackValue | null;
      entries: ProtectedStoredDataEntry[];
      failure?: ProtectedReportFailure;
      model?: string | null;
    }
  | { kind: "already_reported" }
  | { kind: "rate_limit" }
  | { kind: "submission_conflict" } {
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: input.submissionId });
      if (input.requireActiveMember && !isActiveMember(db, input.profileId)) {
        throw new Error("Protected member is no longer active.");
      }
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const target = protectedFeedbackTargetKey(input);
      const bySubmission = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_reports")
          .select(["id", "chat_id", "response_id", "status", "created_at"])
          .where("profile_id", "=", input.profileId)
          .where("submission_id", "=", input.submissionId),
      ).rows[0];
      if (bySubmission) {
        if (
          bySubmission.response_id !== target ||
          (!input.requestId && bySubmission.chat_id !== input.chatId)
        ) {
          return { kind: "submission_conflict" as const };
        }
        return {
          kind: "replayed" as const,
          report: {
            id: bySubmission.id,
            status: bySubmission.status,
            createdAt: bySubmission.created_at,
          },
          feedback: input.responseId
            ? {
                responseId: input.responseId,
                rating: "down" as const,
                reportId: bySubmission.id,
              }
            : null,
          entries: [],
        };
      }
      const byResponse = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_reports")
          .select("id")
          .where("profile_id", "=", input.profileId)
          .where("response_id", "=", target)
          .$if(!input.requestId, (query) => query.where("chat_id", "=", input.chatId)),
      ).rows[0];
      if (byResponse) {
        return { kind: "already_reported" as const };
      }
      if (
        input.requestId &&
        executeSqliteQuerySync(
          db,
          queries
            .selectFrom("protected_feedback_reports")
            .select("id")
            .where("profile_id", "=", input.profileId)
            .where("created_at", ">", input.now - 60 * 60_000)
            .limit(30),
        ).rows.length === 30
      ) {
        return { kind: "rate_limit" as const };
      }
      if (!hasSqliteStorageValueEncryption(db)) {
        throw new Error("Protected report descriptions require the protected storage key.");
      }
      const reportId = randomUUID();
      const context = reportDescriptionContext(reportId);
      const storedDescription = sealSqliteStorageText(db, input.description, context);
      const telemetry = queries
        .selectFrom("protected_feedback_runs")
        .select([
          "id",
          "provider",
          "model",
          "agent_id",
          "created_at",
          "status",
          "error_code",
          "diagnostics_json",
        ])
        .where("profile_id", "=", input.profileId);
      const run = input.requestId
        ? readReportAttempt(db, {
            profileId: input.profileId,
            requestId: input.requestId,
            chatId: input.chatId || undefined,
          })
        : executeSqliteQuerySync(
            db,
            (input.automation
              ? telemetry
                  .where("id", "=", input.automation.runId)
                  .where("origin", "in", ["automation", "research"])
              : telemetry
                  .where("chat_id", "=", input.chatId)
                  .where("response_id", "=", target)
                  .orderBy("created_at", "desc")
            ).limit(1),
          ).rows[0];
      const failure =
        reportFailure(run, input.requestId ?? null) ??
        (input.savedFailure && {
          ...input.savedFailure,
          requestId: null,
          code: null,
          summary:
            input.savedFailure.outcome === "stopped" ? "This Send stopped." : "This Send failed.",
          httpStatus: null,
          traceId: null,
        });
      const storedFailure = failure ? JSON.stringify(failure) : null;
      executeSqliteQuerySync(
        db,
        queries.insertInto("protected_feedback_reports").values({
          id: reportId,
          submission_id: input.submissionId,
          profile_id: input.profileId,
          chat_id: input.chatId,
          response_id: target,
          run_id: run?.id ?? null,
          automation_id: input.automation?.automationId ?? null,
          automation_run_id: input.automation?.runId ?? null,
          provider: run?.provider ?? null,
          model: run?.model ?? null,
          agent_id: run?.agent_id ?? null,
          // This legacy NOT NULL column remains in place to preserve old rows.
          category: "other",
          failure_json: storedFailure,
          description: storedDescription,
          status: "open",
          evidence_state: "available",
          created_at: input.now,
          reviewed_at: null,
        }),
      );
      const storedReference = input.chatReference
        ? sealSqliteStorageText(
            db,
            JSON.stringify(input.chatReference),
            reportChatReferenceContext(reportId),
          )
        : undefined;
      if (storedReference !== undefined) {
        executeSqliteQuerySync(
          db,
          queries
            .insertInto("protected_report_chat_evidence")
            .values({ report_id: reportId, reference: storedReference }),
        );
      }
      const responseId = input.responseId;
      const priorFeedback =
        responseId &&
        executeSqliteQuerySync(
          db,
          queries
            .selectFrom("protected_response_feedback")
            .select("response_id")
            .where("profile_id", "=", input.profileId)
            .where("chat_id", "=", input.chatId)
            .where("response_id", "=", responseId),
        ).rows[0];
      if (responseId) {
        executeSqliteQuerySync(
          db,
          queries
            .insertInto("protected_response_feedback")
            .values({
              profile_id: input.profileId,
              chat_id: input.chatId,
              response_id: responseId,
              rating: "down",
              report_id: reportId,
              updated_at: input.now,
            })
            .onConflict((conflict) =>
              conflict
                .columns(["profile_id", "chat_id", "response_id"])
                .doUpdateSet({ rating: "down", report_id: reportId, updated_at: input.now }),
            ),
        );
      }
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: input.submissionId });
      return {
        kind: "created" as const,
        report: { id: reportId, status: "open" as const, createdAt: input.now },
        feedback: responseId ? { responseId, rating: "down" as const, reportId } : null,
        ...(failure && { failure, model: run?.model ?? null }),
        entries: [
          {
            id: `report:${reportId}`,
            profileId: input.profileId,
            bytes:
              input.storageOverheadBytes +
              Buffer.byteLength(storedDescription, "utf8") +
              Buffer.byteLength("other") +
              Buffer.byteLength(storedFailure ?? "") +
              160,
          },
          ...(storedReference !== undefined
            ? [
                {
                  id: `report-chat:${reportId}`,
                  profileId: input.profileId,
                  bytes: input.storageOverheadBytes + Buffer.byteLength(storedReference) + 64,
                },
              ]
            : []),
          ...(responseId && !priorFeedback
            ? [protectedRatingStorageEntry({ ...input, responseId })]
            : []),
        ],
      };
    },
    { path: database.path },
    { operationLabel: "protected.feedback.report.submit" },
  );
}

function reportRecord(
  db: DatabaseSync,
  row: StoredReport & {
    display_name: string | null;
  },
  now: number,
): ProtectedReportRecord {
  const run = row.run_id
    ? executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<FeedbackDatabase>(db)
          .selectFrom("protected_feedback_runs as run")
          .selectAll()
          .where("run.id", "=", row.run_id),
      ).rows[0]
    : undefined;
  const evidence =
    row.evidence_state === "available" && row.created_at <= now - protectedFeedbackRetentionMs
      ? "expired"
      : row.evidence_state;
  return {
    id: row.id,
    status: row.status,
    excerpt: "",
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
    member: {
      personId: row.profile_id,
      displayName:
        row.evidence_state === "member_removed"
          ? "Removed member"
          : (row.display_name ?? "Removed member"),
    },
    provider: row.provider,
    model: row.model,
    agentId: row.agent_id,
    evidence,
    description: openReportDescription(db, row),
    chatId: row.chat_id,
    responseId: row.response_id.startsWith(protectedReportRequestPrefix) ? null : row.response_id,
    ...(row.failure_json &&
      row.evidence_state !== "member_removed" && {
        failure: readStoredReportFailure(row.failure_json, run),
      }),
    runId: row.run_id,
    ...(row.automation_id && row.automation_run_id
      ? { automation: { automationId: row.automation_id, runId: row.automation_run_id } }
      : {}),
    metrics: run ? toRun(run) : null,
    files: evidence === "available" && run ? parseProducedFiles(run.files_json) : [],
  };
}

function readStoredReportFailure(
  value: string,
  run: FeedbackDatabase["protected_feedback_runs"] | undefined,
) {
  const saved = protectedReportFailureSchema.parse(JSON.parse(value));
  // Keep submitted facts if the run evidence has since been removed.
  return run?.request_id && saved.requestId === run.request_id && !saved.traceId
    ? (reportFailure(run, saved.requestId) ?? saved)
    : saved;
}

const reportSelect = (queries: Db) =>
  queries
    .selectFrom("protected_feedback_reports as r")
    .leftJoin("user_profiles as p", "p.id", "r.profile_id")
    .selectAll("r")
    .select("p.display_name");

export function listProtectedFeedbackReports(
  database: OpenClawStateDatabase,
  input: {
    status: "open" | "all";
    now: number;
    allTime?: { cursor?: { at: number; id: string } };
  },
) {
  ensureProtectedFeedbackSchema(database);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(database.db);
  const cutoff = input.now - protectedFeedbackRetentionMs;
  const open = queries
    .selectFrom("protected_feedback_reports as r")
    .select(["r.profile_id", "r.chat_id", sql<number>`count(*)`.as("count")])
    .where("r.status", "=", "open")
    .groupBy(["r.profile_id", "r.chat_id"]);
  const openGroups = executeSqliteQuerySync(
    database.db,
    input.allTime ? open : open.where("r.created_at", ">", cutoff),
  ).rows;
  const list = reportSelect(queries)
    .$if(input.status === "open", (query) => query.where("r.status", "=", "open"))
    .orderBy("r.created_at", "desc")
    .orderBy("r.id", "desc");
  const cursor = input.allTime?.cursor;
  const pageSize = 50;
  const pageQuery = cursor
    ? list.where(sql<boolean>`(r.created_at, r.id) < (${cursor.at}, ${cursor.id})`)
    : list;
  const rows = executeSqliteQuerySync(
    database.db,
    input.allTime ? pageQuery.limit(pageSize + 1) : pageQuery.where("r.created_at", ">", cutoff),
  ).rows;
  const page = input.allTime ? rows.slice(0, pageSize) : rows;
  const last = page.at(-1);
  return {
    reports: page.map((row) => reportRecord(database.db, row, input.now)),
    openCount: openGroups.reduce((count, row) => count + row.count, 0),
    targets: [...openGroups, ...rows]
      .filter(({ chat_id }) => chat_id)
      .map(({ profile_id: ownerProfileId, chat_id: chatId }) => ({
        ownerProfileId,
        chatId,
      })),
    nextCursor:
      last && rows.length > page.length
        ? Buffer.from(`${last.created_at}:${last.id}`, "utf8").toString("base64url")
        : null,
  };
}

export function readProtectedFeedbackReport(
  database: OpenClawStateDatabase,
  id: string,
): ProtectedReportRecord | undefined {
  ensureProtectedFeedbackSchema(database);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(database.db);
  const row = executeSqliteQuerySync(database.db, reportSelect(queries).where("r.id", "=", id))
    .rows[0];
  if (!row) {
    return undefined;
  }
  const reference = executeSqliteQuerySync(
    database.db,
    queries
      .selectFrom("protected_report_chat_evidence")
      .select("reference")
      .where("report_id", "=", id),
  ).rows[0];
  const report = reportRecord(database.db, row, Date.now());
  return {
    ...report,
    chatIncluded: report.evidence === "available" && reference !== undefined,
    chatReference:
      report.evidence === "available" && reference?.reference
        ? openReportChatReference(database.db, id, reference.reference)
        : null,
  };
}

export function setProtectedFeedbackReportStatus(
  database: OpenClawStateDatabase,
  input: { id: string; status: ProtectedFeedbackStatus; now: number },
): ProtectedReportRecord | undefined {
  ensureProtectedFeedbackSchema(database);
  const updated = runOpenClawStateWriteTransaction(
    ({ db }) => {
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const result = executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_feedback_reports")
          .set({
            status: input.status,
            reviewed_at: input.status === "reviewed" ? input.now : null,
          })
          .where("id", "=", input.id),
      );
      return result.numAffectedRows === 1n;
    },
    { path: database.path },
    { operationLabel: "protected.feedback.report.status" },
  );
  return updated ? readProtectedFeedbackReport(database, input.id) : undefined;
}

export function removeProtectedMemberFeedbackRows(
  db: DatabaseSync,
  profileId: string,
  overheadBytes: number,
): ProtectedStoredDataRetirement[] {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected member feedback removal requires an admitted database.");
  }
  if (!schema.tables.has("protected_feedback_runs")) {
    return [];
  }
  const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
  const removed = readProtectedReportChatStoredData(db, overheadBytes, profileId);
  const removedRatings = readProtectedResponseFeedbackStoredData(db, overheadBytes, profileId);
  clearReportChatReferences(db, { profileId });
  executeSqliteQuerySync(
    db,
    queries.deleteFrom("protected_response_feedback").where("profile_id", "=", profileId),
  );
  executeSqliteQuerySync(
    db,
    queries
      .updateTable("protected_feedback_reports")
      .set({ evidence_state: "member_removed", failure_json: null })
      .where("profile_id", "=", profileId),
  );
  executeSqliteQuerySync(
    db,
    queries
      .updateTable("protected_feedback_runs")
      .set({ ...clearedProtectedRunEvidence, member_label: "Removed member" })
      .where("profile_id", "=", profileId),
  );
  const retained = new Map<string, ProtectedStoredDataEntry>();
  for (const entry of readProtectedReportChatStoredData(db, overheadBytes, profileId)) {
    retained.set(entry.id, entry);
  }
  return [
    ...removedRatings.map((entry) => ({ removed: entry })),
    ...removed.map((entry) => {
      const remaining = retained.get(entry.id);
      if (!remaining) {
        throw new Error("Protected member removal lost a retained report evidence row.");
      }
      return { removed: entry, retained: remaining };
    }),
  ];
}
