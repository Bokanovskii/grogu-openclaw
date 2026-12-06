import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  hasSqliteStorageValueEncryption,
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStorageText,
} from "../storage/sqlite-encryption.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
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
import { readProtectedResponseFeedbackStoredData } from "./protected-feedback-telemetry.js";
import {
  ensureProtectedFeedbackSchema,
  protectedFeedbackRetentionMs,
  toRun,
  type FeedbackDatabase,
  type ProtectedFeedbackCategory,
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
  isNotProtectedOwnerPrivateChat,
  isProtectedChatOwnerPrivate,
} from "./protected-sharing.js";

type StoredReport = FeedbackDatabase["protected_feedback_reports"];
type Db = ReturnType<typeof getNodeSqliteKysely<FeedbackDatabase>>;
const isPrivate = (
  db: DatabaseSync,
  { profileId, chatId }: { profileId: string; chatId: string },
) => isProtectedChatOwnerPrivate(db, { ownerProfileId: profileId, chatId });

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
  const ownerPrivate = isPrivate(database.db, input);
  return rows.map((row) => ({
    responseId: row.response_id,
    rating: row.rating,
    reportId: ownerPrivate ? null : row.report_id,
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
  },
): { feedback: ProtectedFeedbackValue; created: boolean; entry?: ProtectedStoredDataEntry } {
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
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
          reportId: isPrivate(db, input) ? null : (prior?.report_id ?? null),
        },
        created: !prior,
        ...(!prior
          ? {
              entry: {
                id: `feedback:${input.chatId}:${input.responseId}`,
                profileId: input.profileId,
                bytes:
                  input.storageOverheadBytes +
                  Buffer.byteLength(input.profileId, "utf8") +
                  Buffer.byteLength(input.chatId, "utf8") +
                  Buffer.byteLength(input.responseId, "utf8") +
                  64,
              },
            }
          : {}),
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

export function findProtectedFeedbackForResponse(
  database: OpenClawStateDatabase,
  input: { profileId: string; chatId: string; responseId: string },
): string | undefined {
  ensureProtectedFeedbackSchema(database);
  const row = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<FeedbackDatabase>(database.db)
      .selectFrom("protected_feedback_reports")
      .select("id")
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "=", input.chatId)
      .where("response_id", "=", input.responseId),
  ).rows[0];
  return row?.id;
}

export function submitProtectedFeedbackReport(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    memberLabel: string;
    chatId: string;
    responseId: string;
    submissionId: string;
    category: ProtectedFeedbackCategory;
    description: string;
    now: number;
    storageOverheadBytes: number;
    automation?: ProtectedReportRecord["automation"];
    chatReference?: ProtectedReportChatReference;
  },
):
  | {
      kind: "created" | "replayed";
      report: { id: string; status: "open"; createdAt: number };
      feedback: ProtectedFeedbackValue;
      entries: ProtectedStoredDataEntry[];
    }
  | { kind: "already_reported" }
  | { kind: "owner_private_chat" }
  | { kind: "submission_conflict" } {
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (isPrivate(db, input)) {
        return { kind: "owner_private_chat" as const };
      }
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      const bySubmission = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_reports")
          .select(["id", "chat_id", "response_id", "created_at"])
          .where("profile_id", "=", input.profileId)
          .where("submission_id", "=", input.submissionId),
      ).rows[0];
      if (bySubmission) {
        if (
          bySubmission.chat_id !== input.chatId ||
          bySubmission.response_id !== input.responseId
        ) {
          return { kind: "submission_conflict" as const };
        }
        return {
          kind: "replayed" as const,
          report: {
            id: bySubmission.id,
            status: "open" as const,
            createdAt: bySubmission.created_at,
          },
          feedback: {
            responseId: input.responseId,
            rating: "down" as const,
            reportId: bySubmission.id,
          },
          entries: [],
        };
      }
      const byResponse = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_reports")
          .select("id")
          .where("profile_id", "=", input.profileId)
          .where("chat_id", "=", input.chatId)
          .where("response_id", "=", input.responseId),
      ).rows[0];
      if (byResponse) {
        return { kind: "already_reported" as const };
      }
      if (!hasSqliteStorageValueEncryption(db)) {
        throw new Error("Protected report descriptions require the protected storage key.");
      }
      const reportId = randomUUID();
      const context = reportDescriptionContext(reportId);
      const storedDescription = sealSqliteStorageText(db, input.description, context);
      const telemetry = queries
        .selectFrom("protected_feedback_runs")
        .select(["id", "provider", "model", "agent_id"])
        .where("profile_id", "=", input.profileId);
      const run = executeSqliteQuerySync(
        db,
        (input.automation
          ? telemetry.where("id", "=", input.automation.runId).where("origin", "=", "automation")
          : telemetry
              .where("chat_id", "=", input.chatId)
              .where("response_id", "=", input.responseId)
              .orderBy("created_at", "desc")
        ).limit(1),
      ).rows[0];
      executeSqliteQuerySync(
        db,
        queries.insertInto("protected_feedback_reports").values({
          id: reportId,
          submission_id: input.submissionId,
          profile_id: input.profileId,
          chat_id: input.chatId,
          response_id: input.responseId,
          run_id: run?.id ?? null,
          automation_id: input.automation?.automationId ?? null,
          automation_run_id: input.automation?.runId ?? null,
          provider: run?.provider ?? null,
          model: run?.model ?? null,
          agent_id: run?.agent_id ?? null,
          category: input.category,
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
      const priorFeedback = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_response_feedback")
          .select("response_id")
          .where("profile_id", "=", input.profileId)
          .where("chat_id", "=", input.chatId)
          .where("response_id", "=", input.responseId),
      ).rows[0];
      executeSqliteQuerySync(
        db,
        queries
          .insertInto("protected_response_feedback")
          .values({
            profile_id: input.profileId,
            chat_id: input.chatId,
            response_id: input.responseId,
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
      return {
        kind: "created" as const,
        report: { id: reportId, status: "open" as const, createdAt: input.now },
        feedback: { responseId: input.responseId, rating: "down" as const, reportId },
        entries: [
          {
            id: `report:${reportId}`,
            profileId: input.profileId,
            bytes:
              input.storageOverheadBytes +
              Buffer.byteLength(storedDescription, "utf8") +
              Buffer.byteLength(input.category, "utf8") +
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
          ...(!priorFeedback
            ? [
                {
                  id: `feedback:${input.chatId}:${input.responseId}`,
                  profileId: input.profileId,
                  bytes:
                    input.storageOverheadBytes +
                    Buffer.byteLength(input.profileId, "utf8") +
                    Buffer.byteLength(input.chatId, "utf8") +
                    Buffer.byteLength(input.responseId, "utf8") +
                    64,
                },
              ]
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
          .where("run.id", "=", row.run_id)
          .where(isNotProtectedOwnerPrivateChat(db, "run.profile_id", "run.chat_id")),
      ).rows[0]
    : undefined;
  const evidence =
    row.evidence_state === "available" && row.created_at <= now - protectedFeedbackRetentionMs
      ? "expired"
      : row.evidence_state;
  return {
    id: row.id,
    status: row.status,
    category: row.category,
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
    responseId: row.response_id,
    runId: row.run_id,
    ...(row.automation_id && row.automation_run_id
      ? { automation: { automationId: row.automation_id, runId: row.automation_run_id } }
      : {}),
    metrics: run ? toRun(run) : null,
    files: evidence === "available" && run ? parseProducedFiles(run.files_json) : [],
  };
}

const visibleReports = (db: DatabaseSync, queries: Db, ownerProfileId?: string) =>
  queries.selectFrom("protected_feedback_reports as r").where((eb) => {
    const visible = isNotProtectedOwnerPrivateChat(db, "r.profile_id", "r.chat_id");
    return ownerProfileId === undefined
      ? visible
      : eb.or([eb("r.profile_id", "=", ownerProfileId), visible]);
  });

const reportSelect = (db: DatabaseSync, queries: Db, ownerProfileId?: string) =>
  visibleReports(db, queries, ownerProfileId)
    .leftJoin("user_profiles as p", "p.id", "r.profile_id")
    .selectAll("r")
    .select("p.display_name");

export function listProtectedFeedbackReports(
  database: OpenClawStateDatabase,
  input: {
    status: "open" | "all";
    now: number;
    allTime?: { cursor?: { at: number; id: string } };
    ownerProfileId?: string;
  },
) {
  ensureProtectedFeedbackSchema(database);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(database.db);
  const cutoff = input.now - protectedFeedbackRetentionMs;
  const open = visibleReports(database.db, queries, input.ownerProfileId)
    .select(["r.profile_id", "r.chat_id", sql<number>`count(*)`.as("count")])
    .where("r.status", "=", "open")
    .groupBy(["r.profile_id", "r.chat_id"]);
  const openGroups = executeSqliteQuerySync(
    database.db,
    input.allTime ? open : open.where("r.created_at", ">", cutoff),
  ).rows;
  const list = reportSelect(database.db, queries, input.ownerProfileId)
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
    targets: [...openGroups, ...rows].map(({ profile_id: ownerProfileId, chat_id: chatId }) => ({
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
  ownerProfileId?: string,
): ProtectedReportRecord | undefined {
  ensureProtectedFeedbackSchema(database);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(database.db);
  const row = executeSqliteQuerySync(
    database.db,
    reportSelect(database.db, queries, ownerProfileId).where("r.id", "=", id),
  ).rows[0];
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
    ({ db }) =>
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<FeedbackDatabase>(db)
          .updateTable("protected_feedback_reports")
          .set({
            status: input.status,
            reviewed_at: input.status === "reviewed" ? input.now : null,
          })
          .where("id", "=", input.id)
          .where(
            isNotProtectedOwnerPrivateChat(
              db,
              "protected_feedback_reports.profile_id",
              "protected_feedback_reports.chat_id",
            ),
          ),
      ).numAffectedRows === 1n,
    { path: database.path },
    { operationLabel: "protected.feedback.report.status" },
  );
  return updated ? readProtectedFeedbackReport(database, input.id) : undefined;
}

export function removeProtectedChatFeedbackEvidence(
  database: OpenClawStateDatabase,
  input: { profileId: string; chatId: string },
): void {
  if (!tableExists(database.db, "protected_feedback_runs")) {
    return;
  }
  ensureProtectedFeedbackSchema(database);
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
      clearReportChatReferences(db, input);
      executeSqliteQuerySync(
        db,
        queries
          .deleteFrom("protected_response_feedback")
          .where("profile_id", "=", input.profileId)
          .where("chat_id", "=", input.chatId),
      );
      executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_feedback_reports")
          .set({ evidence_state: "deleted" })
          .where("profile_id", "=", input.profileId)
          .where("chat_id", "=", input.chatId)
          .where("evidence_state", "=", "available"),
      );
      executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_feedback_runs")
          .set({ chat_id: null, response_id: null, files_json: "[]", error_diagnostic: null })
          .where("profile_id", "=", input.profileId)
          .where("chat_id", "=", input.chatId),
      );
    },
    { path: database.path },
    { operationLabel: "protected.feedback.chat.deleted" },
  );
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
      .set({ evidence_state: "member_removed" })
      .where("profile_id", "=", profileId),
  );
  executeSqliteQuerySync(
    db,
    queries
      .updateTable("protected_feedback_runs")
      .set({
        chat_id: null,
        response_id: null,
        files_json: "[]",
        error_diagnostic: null,
        member_label: "Removed member",
      })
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
