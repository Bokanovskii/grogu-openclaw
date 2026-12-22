import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import type {
  ProtectedAutomationLifecycleDatabase,
  ProtectedAutomationLifecycleWrite,
} from "./protected-automation-lifecycle.types.js";
import {
  protectedAutomationCheckColumns,
  readProtectedAutomationCheck,
} from "./protected-automation-pacing.js";
import { mainPostLedgerKey } from "./protected-automation-results-encryption.js";
import { recordProtectedAutomationUsage } from "./protected-automation-usage.js";
import type { ProtectedAutomationDatabase } from "./protected-automations.js";

export function readPrivateScheduledTarget(value: string | null) {
  if (value === null) {
    return undefined;
  }
  const target: unknown = JSON.parse(value);
  if (
    !isRecord(target) ||
    typeof target.chatId !== "string" ||
    typeof target.sessionKey !== "string" ||
    typeof target.lifecycleRevision !== "string" ||
    (target.phase !== "pending" && target.phase !== "confirmed")
  ) {
    return undefined;
  }
  return {
    chatId: target.chatId,
    sessionKey: target.sessionKey,
    lifecycleRevision: target.lifecycleRevision,
    phase: target.phase,
  };
}

export function typed(db: DatabaseSync) {
  return getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase & ProtectedAutomationDatabase>(
    db,
  );
}

export function runRows(database: OpenClawStateDatabase, automationId: string, runId?: string) {
  const runs = typed(database.db)
    .selectFrom("protected_automation_run_lifecycle")
    .selectAll()
    .where("automation_id", "=", automationId)
    .orderBy("sequence", "desc");
  return executeSqliteQuerySync(database.db, runId ? runs.where("id", "=", runId) : runs).rows;
}
export function chatRow(database: OpenClawStateDatabase, automationId: string) {
  return executeSqliteQuerySync(
    database.db,
    typed(database.db)
      .selectFrom("protected_automation_run_chats")
      .selectAll()
      .where("automation_id", "=", automationId),
  ).rows[0];
}

/**
 * A paused automation has no scheduler entry, so a manual run that a release stopped keeps
 * its one rerun as this check until startup queues it. Any later run consumes it.
 */
export function hasPendingManualReleaseRetry(
  rows: ReturnType<typeof runRows>,
  chat: ReturnType<typeof chatRow>,
) {
  const latest = rows[0];
  const check = readProtectedAutomationCheck(chat);
  return Boolean(
    latest &&
    check &&
    latest.trigger === "manual" &&
    latest.status === "failed" &&
    latest.error_code === "interrupted" &&
    check.reason === "fallback" &&
    check.version === String(latest.definition_revision) &&
    check.atMs === latest.finished_at_ms &&
    check.atMs > (chat?.last_scheduled_at_ms ?? 0),
  );
}

function updateScheduledChat(
  db: DatabaseSync,
  { command, check }: ProtectedAutomationLifecycleWrite,
  stateCiphertext?: string,
) {
  if (!check && stateCiphertext === undefined) {
    return;
  }
  executeSqliteQuerySync(
    db,
    typed(db)
      .updateTable("protected_automation_run_chats")
      .set({
        ...(check && protectedAutomationCheckColumns(check)),
        ...(stateCiphertext !== undefined && { state_ciphertext: stateCiphertext }),
      })
      .where("automation_id", "=", command.automationId)
      .where("profile_id", "=", command.profileId),
  );
}

export function applyProtectedAutomationLifecycleWrite(
  database: OpenClawStateDatabase,
  write: ProtectedAutomationLifecycleWrite,
) {
  const { db } = database;
  const k = typed(db);
  const { command } = write;
  if (command.kind === "publish-main-post") {
    const ledgerKey = mainPostLedgerKey(command.postId);
    const changed = executeSqliteQuerySync(
      db,
      k
        .insertInto("protected_automation_owner_inbox")
        .values({
          run_id: ledgerKey,
          automation_id: command.automationId,
          profile_id: command.profileId,
          result_id: command.resultId,
          created_at_ms: command.now,
          main_chat_id: command.chatId,
          main_lifecycle_revision: command.lifecycleRevision,
          main_post_ciphertext: command.ciphertext,
          charged_bytes: write.entries[0]!.bytes,
        })
        .returning("run_id"),
    ).rows[0];
    if (changed?.run_id !== ledgerKey) {
      throw new Error("Main post ledger publication did not settle.");
    }
    return;
  }
  for (const { profileId, runId } of write.pruneInbox) {
    executeSqliteQuerySync(
      db,
      k
        .deleteFrom("protected_automation_owner_inbox")
        .where("profile_id", "=", profileId)
        .where("run_id", "=", runId)
        .where("main_chat_id", "is", null),
    );
  }
  for (const removed of write.retired.filter((row) =>
    row.id.startsWith("protected-automation-run:"),
  )) {
    executeSqliteQuerySync(
      db,
      k
        .deleteFrom("protected_automation_runs")
        .where("id", "=", removed.id.slice("protected-automation-run:".length)),
    );
  }
  if (write.pruneRunIds.length) {
    executeSqliteQuerySync(
      db,
      k
        .deleteFrom("protected_automation_run_lifecycle")
        .where("automation_id", "=", command.automationId)
        .where("id", "in", write.pruneRunIds),
    );
  }
  if (command.kind === "delete" || command.kind === "remove") {
    executeSqliteQuerySync(
      db,
      k
        .deleteFrom("protected_automation_run_chats")
        .where("automation_id", "=", command.automationId),
    );
    if (command.kind === "remove") {
      executeSqliteQuerySync(
        db,
        k
          .deleteFrom("protected_automations")
          .where("id", "=", command.automationId)
          .where("central_owner_profile_id", "=", command.profileId)
          .where("definition_revision", "=", command.expectedRevision),
      );
    }
  } else if (command.kind === "provision") {
    const [poolEntry] = write.entries;
    if (!poolEntry) {
      throw new Error("Protected automation has no reserved metadata pool.");
    }
    const capacity = 50 * (write.entryOverheadBytes + 1024);
    const chat = chatRow(database, command.automationId);
    if (!chat) {
      executeSqliteQuerySync(
        db,
        k.insertInto("protected_automation_run_chats").values({
          automation_id: command.automationId,
          profile_id: command.profileId,
          charged_bytes: poolEntry.bytes,
          reserved_run_bytes: capacity,
          last_scheduled_at_ms: null,
        }),
      );
    } else {
      executeSqliteQuerySync(
        db,
        k
          .updateTable("protected_automation_run_chats")
          .set({ charged_bytes: poolEntry.bytes, reserved_run_bytes: capacity })
          .where("automation_id", "=", command.automationId),
      );
    }
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({ charged_bytes: 0 })
        .where("automation_id", "=", command.automationId),
    );
  } else if (command.kind === "skip-empty-check") {
    if (!write.check) {
      throw new Error("Protected automation has no accepted next check.");
    }
    updateScheduledChat(db, write);
  } else if (command.kind === "queue" || command.kind === "refuse") {
    executeSqliteQuerySync(
      db,
      k.insertInto("protected_automation_run_lifecycle").values({
        id: command.runId,
        automation_id: command.automationId,
        profile_id: command.profileId,
        definition_revision: command.definitionRevision,
        trigger: command.trigger,
        scheduled_at_ms: command.scheduledAtMs,
        queued_at_ms: command.now,
        status: command.kind === "refuse" ? "skipped" : "queued",
        started_at_ms: null,
        finished_at_ms: command.kind === "refuse" ? command.now : null,
        error_code: command.kind === "refuse" ? command.errorCode : null,
        result_id: null,
        delivered_at_ms: null,
        charged_bytes: 0,
      }),
    );
    if (command.kind === "refuse") {
      recordProtectedAutomationUsage(db, { ...command, status: "skipped" });
    }
    if (command.trigger === "scheduled" || write.releaseRetry) {
      const previous = chatRow(database, command.automationId)?.last_scheduled_at_ms ?? 0;
      executeSqliteQuerySync(
        db,
        k
          .updateTable("protected_automation_run_chats")
          .set({
            last_scheduled_at_ms: Math.max(previous, command.now),
            // The rerun consumes the release check, so re-enabling cannot replay it.
            ...(write.releaseRetry && {
              pacing_revision: null,
              pacing_next_at_ms: null,
              pacing_reason: null,
              pacing_failures: null,
            }),
          })
          .where("automation_id", "=", command.automationId),
      );
    }
  } else if (command.kind === "start") {
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({ status: "running", started_at_ms: command.now, run_chat_id: command.chatId })
        .where("id", "=", command.runId),
    );
  } else if (command.kind === "recover-private-interrupted") {
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({
          status: "failed",
          finished_at_ms: command.now,
          error_code: "interrupted",
        })
        .where("id", "=", command.runId),
    );
    recordProtectedAutomationUsage(db, {
      profileId: command.profileId,
      trigger: "scheduled",
      status: "failed",
      now: command.now,
    });
  } else if (command.kind === "finish") {
    const row = runRows(database, command.automationId).find(
      (candidate) => candidate.id === command.runId,
    );
    if (!row) {
      throw new Error("Protected automation finish lost its admitted run.");
    }
    if (command.outcome.status === "succeeded" && command.outcome.automationCompleted) {
      executeSqliteQuerySync(
        db,
        k
          .updateTable("protected_automations")
          .set({ completed_at_ms: command.now })
          .where("id", "=", command.automationId)
          .where("central_owner_profile_id", "=", command.profileId)
          .where("definition_revision", "=", row.definition_revision)
          .where("enabled", "=", 0)
          .where("completed_at_ms", "is", null),
      );
    }
    updateScheduledChat(
      db,
      write,
      command.outcome.status === "succeeded" ? command.outcome.stateCiphertext : undefined,
    );
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({
          status: command.outcome.status,
          finished_at_ms: command.now,
          result_id: command.outcome.status === "succeeded" ? command.outcome.resultId : null,
          error_code: command.outcome.status === "succeeded" ? null : command.outcome.errorCode,
          ...(command.outcome.status === "failed" &&
            command.outcome.providerFailure && {
              provider_failure_reason: command.outcome.providerFailure.reason,
              provider_http_status: command.outcome.providerFailure.httpStatus,
            }),
        })
        .where("id", "=", command.runId),
    );
    recordProtectedAutomationUsage(db, {
      profileId: command.profileId,
      trigger: row.trigger,
      status: command.outcome.status,
      now: command.now,
    });
  } else {
    const row = runRows(database, command.automationId).find(
      (candidate) => candidate.id === command.runId,
    );
    if (!row?.result_id) {
      throw new Error("Protected automation delivery has no committed result or capacity.");
    }
    for (const inboxEntry of write.entries) {
      executeSqliteQuerySync(
        db,
        k.insertInto("protected_automation_owner_inbox").values({
          run_id: row.id,
          automation_id: row.automation_id,
          profile_id: inboxEntry.profileId,
          result_id: row.result_id,
          created_at_ms: command.now,
          charged_bytes: inboxEntry.bytes,
        }),
      );
    }
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({ delivered_at_ms: command.now })
        .where("id", "=", row.id),
    );
  }
}
