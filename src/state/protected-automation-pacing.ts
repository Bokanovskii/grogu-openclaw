import type { DatabaseSync } from "node:sqlite";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type {
  ProtectedAutomationDraft,
  ProtectedAutomationPacing,
  ProtectedAutomationRecord,
} from "../../packages/gateway-protocol/src/protected.js";
import { DEFAULT_ERROR_BACKOFF_SCHEDULE_MS, errorBackoffMs } from "../cron/error-backoff.js";
import { resolvePacedNextRunAtMs } from "../cron/pacing.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import type {
  ProtectedAutomationLifecycleCommand,
  ProtectedAutomationLifecycleDatabase,
} from "./protected-automation-lifecycle.types.js";

export type ProtectedAutomationCheckDecision = {
  version: string;
  atMs: number;
  reason: NonNullable<ProtectedAutomationRecord["nextCheckReason"]>;
  consecutiveFailures: number;
};

export type ProtectedAutomationCheckColumns = {
  pacing_revision: number | null;
  pacing_next_at_ms: number | null;
  pacing_reason: number | null;
  pacing_failures: number | null;
};

const reasonCodes = { model: 1, fallback: 2, backoff: 3 } as const;

export function carryProtectedAutomationCheck(
  db: DatabaseSync,
  input: { automationId: string; profileId: string; expectedRevision: number },
  nextRevision: number,
) {
  if (!db.isTransaction) {
    throw new Error("Carrying an automation check requires the definition transaction.");
  }
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_automation_run_chats")) {
    return;
  }
  const lifecycle = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(db);
  const current = executeSqliteQuerySync(
    db,
    lifecycle
      .selectFrom("protected_automation_run_chats")
      .select(["pacing_next_at_ms", "pacing_reason"])
      .where("automation_id", "=", input.automationId)
      .where("profile_id", "=", input.profileId)
      .where("pacing_revision", "=", input.expectedRevision),
  ).rows[0];
  if (current?.pacing_reason === reasonCodes.fallback && current.pacing_next_at_ms !== null) {
    const failures = executeSqliteQuerySync(
      db,
      lifecycle
        .selectFrom("protected_automation_run_lifecycle")
        .select(["finished_at_ms", "error_code"])
        .where("automation_id", "=", input.automationId)
        .where("profile_id", "=", input.profileId)
        .where("definition_revision", "=", input.expectedRevision)
        .where("status", "=", "failed"),
    ).rows;
    if (failures.some((run) => isAutomationImmediateRetry(run, current.pacing_next_at_ms))) {
      return; // An interrupted occurrence does not authorize the changed definition to run.
    }
  }
  executeSqliteQuerySync(
    db,
    lifecycle
      .updateTable("protected_automation_run_chats")
      .set({ pacing_revision: nextRevision })
      .where("automation_id", "=", input.automationId)
      .where("profile_id", "=", input.profileId)
      .where("pacing_revision", "=", input.expectedRevision),
  );
}

export function readProtectedAutomationCheck(
  row?: ProtectedAutomationCheckColumns,
): ProtectedAutomationCheckDecision | undefined {
  if (!row) {
    return undefined;
  }
  const {
    pacing_revision: revision,
    pacing_next_at_ms: time,
    pacing_reason: code,
    pacing_failures: failures,
  } = row;
  if (revision === null && time === null && code === null && failures === null) {
    return undefined;
  }
  const reason =
    code === reasonCodes.model
      ? "model"
      : code === reasonCodes.backoff
        ? "backoff"
        : code === reasonCodes.fallback
          ? "fallback"
          : undefined;
  if (
    !reason ||
    revision === null ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    time === null ||
    time < 0 ||
    asDateTimestampMs(time) === undefined ||
    failures === null ||
    !Number.isSafeInteger(failures) ||
    failures < 0 ||
    failures > DEFAULT_ERROR_BACKOFF_SCHEDULE_MS.length
  ) {
    throw new Error("Stored protected automation pacing cursor is invalid.");
  }
  return { version: String(revision), atMs: time, reason, consecutiveFailures: failures };
}

export function protectedAutomationCheckColumns(
  check: ProtectedAutomationCheckDecision,
): ProtectedAutomationCheckColumns {
  return {
    pacing_revision: Number(check.version),
    pacing_next_at_ms: check.atMs,
    pacing_reason: reasonCodes[check.reason],
    pacing_failures: check.consecutiveFailures,
  };
}

export function isAutomationImmediateRetry(
  run: { finished_at_ms: number | null; error_code: string | null },
  atMs: number | null,
) {
  const finishedAt = run.finished_at_ms;
  return (
    finishedAt !== null &&
    (finishedAt + 1 === atMs || (run.error_code === "interrupted" && finishedAt === atMs))
  );
}

export function resolveFinishedAutomationCheck(
  definition: ProtectedAutomationDraft | undefined,
  revision: number,
  command: Extract<ProtectedAutomationLifecycleCommand, { kind: "finish" }>,
  chat?: ProtectedAutomationCheckColumns,
  retryConsumed = false,
): ProtectedAutomationCheckDecision | undefined {
  const retry = command.outcome.status === "failed" && command.outcome.retry;
  const immediate = !retryConsumed && (retry === "before-work" || retry === "after-release");
  // Keep the fresh retry distinct from a failed attempt on the same clock tick.
  const soon = command.now + Number(retry === "before-work");
  if (!definition?.pacing || definition.schedule.kind !== "every") {
    return immediate
      ? { version: String(revision), atMs: soon, reason: "fallback", consecutiveFailures: 0 }
      : undefined;
  }
  const version = String(revision);
  const previous = readProtectedAutomationCheck(chat);
  const consecutiveFailures = previous?.version === version ? previous.consecutiveFailures : 0;
  if (immediate || retry === "minimum") {
    return {
      version,
      atMs: retry === "minimum" ? command.now + definition.pacing.minMs : soon,
      reason: "fallback",
      consecutiveFailures,
    };
  }
  return resolveProtectedAutomationCheck(
    { version, pacing: definition.pacing, schedule: definition.schedule },
    command.now,
    command.outcome.status === "succeeded" ? command.outcome : { status: "failed" },
    consecutiveFailures,
  );
}

export function resolveProtectedAutomationCheck(
  automation: { version: string; schedule: { everyMs: number }; pacing: ProtectedAutomationPacing },
  endedAtMs: number,
  outcome: { status: "succeeded"; proposedDelayMs?: number } | { status: "failed" },
  previousFailures: number,
): ProtectedAutomationCheckDecision {
  const consecutiveFailures =
    outcome.status === "failed"
      ? Math.min(previousFailures + 1, DEFAULT_ERROR_BACKOFF_SCHEDULE_MS.length)
      : 0;
  const proposal = outcome.status === "succeeded" ? outcome.proposedDelayMs : undefined;
  const usableProposal = proposal !== undefined && Number.isSafeInteger(proposal) && proposal > 0;
  const delayMs = consecutiveFailures
    ? Math.max(automation.schedule.everyMs, errorBackoffMs(consecutiveFailures))
    : usableProposal
      ? proposal
      : automation.schedule.everyMs;
  const atMs = resolvePacedNextRunAtMs({
    nowMs: endedAtMs,
    delayMs,
    pacing: { min: `${automation.pacing.minMs}ms`, max: `${automation.pacing.maxMs}ms` },
  });
  if (atMs === undefined) {
    throw new Error("Protected automation has no valid next check.");
  }
  return {
    version: automation.version,
    atMs,
    reason: consecutiveFailures ? "backoff" : usableProposal ? "model" : "fallback",
    consecutiveFailures,
  };
}
