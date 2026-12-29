import type { DatabaseSync } from "node:sqlite";
import type { ProtectedReportClientFailure } from "@openclaw/gateway-protocol/protected";
import { sql } from "kysely";
import { z } from "zod";
import type { ProtectedTurnDiagnostics } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  parseProtectedTurnDiagnostics,
  protectedReportRequestTarget,
} from "./protected-feedback-contract.js";
import type { FeedbackDatabase, ProtectedTurnTelemetryInput } from "./protected-feedback.js";

export const unrecordedReportOutcome = "No result was recorded when this report was sent.";

const protectedReportFailureSchema = z.strictObject({
  requestId: z.string().nullable(),
  outcome: z.enum(["failed", "refused", "stopped", "unknown"]),
  code: z.string().nullable(),
  summary: z.string().nullable(),
  at: z.int().nonnegative().nullable(),
  httpStatus: z.int().min(400).max(599).nullable(),
  traceId: z.string().nullable(),
});
export type ProtectedReportFailure = z.infer<typeof protectedReportFailureSchema>;

export function readStoredReportFailure(
  value: string,
  run: FeedbackDatabase["protected_feedback_runs"] | undefined,
) {
  const saved = protectedReportFailureSchema.parse(JSON.parse(value));
  if (saved.traceId || !saved.requestId) {
    return saved;
  }
  // Older late links stored only the run ID.
  return run?.request_id === saved.requestId
    ? (reportFailure(run, saved.requestId) ?? saved)
    : saved.outcome === "unknown"
      ? { ...saved, summary: unrecordedReportOutcome }
      : saved;
}

export function linkProtectedReportRun(
  db: DatabaseSync,
  input: ProtectedTurnTelemetryInput,
  attribution: { provider: string | null; model: string | null },
) {
  const requestId = input.origin === "chat" ? input.requestId : undefined;
  const target = requestId && protectedReportRequestTarget(requestId);
  const failure = target
    ? reportFailure(
        {
          id: input.id,
          created_at: input.createdAt,
          status: input.status,
          error_code: input.errorCode,
        },
        requestId ?? null,
        input.diagnostics ?? null,
      )
    : undefined;
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<FeedbackDatabase>(db)
      .updateTable("protected_feedback_reports")
      .set({
        run_id: input.id,
        provider: attribution.provider ?? input.refusedModel?.provider ?? null,
        model: attribution.model ?? input.refusedModel?.id ?? null,
        agent_id: input.agentId,
        ...(target &&
          failure && {
            failure_json: sql<
              string | null
            >`case when response_id = ${target} then ${JSON.stringify(failure)} else failure_json end`,
          }),
      })
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "in", ["", input.chatId ?? ""])
      .where("response_id", "in", [input.responseId ?? "", target ?? ""])
      .where("evidence_state", "!=", "member_removed")
      .where("run_id", "is", null),
  );
}

export function readReportAttempt(
  db: DatabaseSync,
  input: { profileId: string; requestId: string; chatId?: string },
) {
  const attempts = getNodeSqliteKysely<FeedbackDatabase>(db)
    .selectFrom("protected_feedback_runs")
    .where("profile_id", "=", input.profileId)
    .where("request_id", "=", input.requestId)
    .where("origin", "=", "chat");
  let chatId = input.chatId;
  if (chatId === undefined) {
    const chats = executeSqliteQuerySync(db, attempts.select("chat_id").distinct().limit(2)).rows;
    if (chats.length !== 1) {
      return undefined;
    }
    chatId = chats[0]?.chat_id ?? "";
  }
  return executeSqliteQuerySync(
    db,
    attempts
      .select([
        "id",
        "chat_id",
        "created_at",
        "status",
        "error_code",
        "diagnostics_json",
        "provider",
        "model",
        "agent_id",
      ])
      .where("chat_id", chatId ? "=" : "is", chatId || null)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1),
  ).rows[0];
}

export function reportFailure(
  run:
    | (Pick<
        FeedbackDatabase["protected_feedback_runs"],
        "id" | "created_at" | "status" | "error_code"
      > &
        Partial<Pick<FeedbackDatabase["protected_feedback_runs"], "diagnostics_json">>)
    | undefined,
  requestId: string | null,
  diagnostics?: ProtectedTurnDiagnostics | null,
  clientFailure?: ProtectedReportClientFailure,
): ProtectedReportFailure | undefined {
  if (!requestId && (!run || run.status === "complete")) {
    return;
  }
  if (!run && requestId && clientFailure) {
    return {
      requestId,
      outcome: "failed",
      code: clientFailure.code,
      summary: "The app reported that this Send failed.",
      at: null,
      httpStatus: clientFailure.code === "http_error" ? clientFailure.httpStatus : null,
      traceId: null,
    };
  }
  const details =
    diagnostics === undefined && run
      ? parseProtectedTurnDiagnostics(run.diagnostics_json ?? null)
      : diagnostics;
  const issue = details && details.outcome !== "complete" ? details.issue : undefined;
  const outcome =
    !run || run.status === "complete"
      ? "unknown"
      : run.status === "failed" && issue?.phase === "admission"
        ? "refused"
        : run.status;
  return {
    requestId,
    outcome,
    code: run?.error_code && /^[a-z][a-z0-9_]{0,99}$/u.test(run.error_code) ? run.error_code : null,
    summary: !run
      ? unrecordedReportOutcome
      : run.status === "complete"
        ? "The server completed this Send."
        : outcome === "refused"
          ? "The server refused this Send."
          : outcome === "stopped"
            ? "This Send stopped."
            : "This Send failed.",
    at: run?.created_at ?? null,
    httpStatus: issue?.httpStatus ?? null,
    traceId: run?.id ?? null,
  };
}
