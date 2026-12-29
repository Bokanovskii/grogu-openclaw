import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { parseProtectedTurnDiagnostics, type FeedbackDatabase } from "./protected-feedback.js";

export const protectedReportFailureSchema = z.strictObject({
  requestId: z.string().nullable(),
  outcome: z.enum(["failed", "refused", "stopped", "unknown"]),
  code: z.string().nullable(),
  summary: z.string().nullable(),
  at: z.int().nonnegative().nullable(),
  httpStatus: z.int().min(400).max(599).nullable(),
  traceId: z.string().nullable(),
});
export type ProtectedReportFailure = z.infer<typeof protectedReportFailureSchema>;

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
    | Pick<
        FeedbackDatabase["protected_feedback_runs"],
        "id" | "created_at" | "status" | "error_code" | "diagnostics_json"
      >
    | undefined,
  requestId: string | null,
): ProtectedReportFailure | undefined {
  if (!requestId && (!run || run.status === "complete")) {
    return;
  }
  const diagnostics = run && parseProtectedTurnDiagnostics(run.diagnostics_json);
  const issue = diagnostics && diagnostics.outcome !== "complete" ? diagnostics.issue : undefined;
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
      ? "No server record for this Send."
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
