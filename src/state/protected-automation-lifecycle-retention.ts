import type { DatabaseSync } from "node:sqlite";
import type { Selectable } from "kysely";
import type { ProtectedAutomationDraft } from "../../packages/gateway-protocol/src/protected.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import { hasProtectedScheduledDisclosure } from "./openclaw-state-protected-schema.js";
import type {
  ProtectedAutomationLifecycleCommand,
  ProtectedAutomationLifecycleDatabase,
  ProtectedAutomationLifecycleWrite,
} from "./protected-automation-lifecycle.types.js";
import { listProtectedAutomationInboxRecipients } from "./protected-automation-sharing.js";
import {
  readProtectedAutomation,
  type ProtectedAutomationDatabase,
} from "./protected-automations.js";
import type { FeedbackDatabase } from "./protected-feedback.js";

export const PROTECTED_AUTOMATION_RESULT_RETENTION_LIMIT = 50;

export function prepareUnlinkedAutomationRunRetirements(
  { db }: OpenClawStateDatabase,
  write: ProtectedAutomationLifecycleWrite,
  command: Extract<ProtectedAutomationLifecycleCommand, { kind: "prune-unlinked-runs" }>,
  rows: Selectable<ProtectedAutomationLifecycleDatabase["protected_automation_run_lifecycle"]>[],
  marker:
    | Selectable<ProtectedAutomationLifecycleDatabase["protected_automation_run_chats"]>
    | undefined,
) {
  if (rows.some((row) => row.status === "queued" || row.status === "running")) {
    return "busy";
  }
  const exactChatIds = new Set(rows.map((row) => row.run_chat_id));
  // The retired shared-chat binding provides no per-run provenance.
  if (
    (marker?.chat_id != null && !exactChatIds.has(marker.chat_id)) ||
    command.liveRunChatIds.some((id) => !exactChatIds.has(id))
  ) {
    return "conflict";
  }
  // Keep the entire marker-time tie so deletion cannot expose another scheduled attempt.
  const candidates = rows.filter(
    (row) =>
      row.finished_at_ms !== null &&
      row.finished_at_ms < command.beforeMs &&
      row.run_chat_id === null &&
      row.result_id === null &&
      row.delivered_at_ms === null &&
      row.disclosure_class === "normal" &&
      row.private_target_json === null &&
      !(
        row.trigger === "scheduled" &&
        row.queued_at_ms >= (marker?.last_scheduled_at_ms ?? Infinity)
      ),
  );
  if (!candidates.length) {
    return "unchanged";
  }
  const tables = getAdmittedSqliteSchemaFacts(db)?.tables;
  if (!tables) {
    throw new Error("Protected automation pruning requires admitted schema facts.");
  }
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase & FeedbackDatabase>(db);
  const candidateIds = candidates.map(({ id }) => id);
  const result = k
    .selectFrom("protected_automation_runs")
    .select("native_run_id as id")
    .where("native_run_id", "in", candidateIds);
  const inbox = k
    .selectFrom("protected_automation_owner_inbox")
    .select("run_id as id")
    .where("run_id", "in", candidateIds);
  let referenced = result.unionAll(inbox);
  if (tables.has("protected_feedback_runs")) {
    referenced = referenced.unionAll(
      k.selectFrom("protected_feedback_runs").select("id").where("id", "in", candidateIds),
    );
  }
  if (tables.has("protected_feedback_reports")) {
    referenced = referenced.unionAll(
      k
        .selectFrom("protected_feedback_reports")
        .select("automation_run_id as id")
        .where("automation_run_id", "in", candidateIds)
        .$narrowType<{ id: string }>(),
    );
  }
  const references = executeSqliteQuerySync(db, referenced).rows;
  const retained = new Set(references.map(({ id }) => id));
  for (const row of candidates) {
    if (retained.has(row.id)) {
      continue;
    }
    write.pruneRunIds.push(row.id);
    if (row.charged_bytes > 0) {
      write.retired.push({
        id: `protected-automation-lifecycle:${row.id}`,
        profileId: row.profile_id,
        bytes: row.charged_bytes,
      });
    }
  }
  return write.pruneRunIds.length ? "prepared" : "unchanged";
}

export function automationHasActiveRun(db: DatabaseSync, automationId: string): boolean {
  const tables = getAdmittedSqliteSchemaFacts(db)?.tables;
  if (!tables) {
    throw new Error("Protected automation edits require admitted schema facts.");
  }
  if (!tables.has("protected_automation_run_lifecycle")) {
    return false;
  }
  const lifecycle = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(db);
  return Boolean(
    executeSqliteQuerySync(
      db,
      lifecycle
        .selectFrom("protected_automation_run_lifecycle")
        .select("id")
        .where("automation_id", "=", automationId)
        .where("status", "in", ["queued", "running"])
        .limit(1),
    ).rows[0],
  );
}

export function assertIsolatedAutomationCreation(
  db: DatabaseSync,
  automationId: string,
  definition: ProtectedAutomationDraft,
): void {
  if (definition.contextAccess !== "isolated") {
    return;
  }
  const tables = getAdmittedSqliteSchemaFacts(db)?.tables;
  if (!tables) {
    throw new Error("Protected automation creation requires admitted schema facts.");
  }
  const history = getNodeSqliteKysely<
    ProtectedAutomationDatabase & ProtectedAutomationLifecycleDatabase
  >(db);
  for (const table of [
    "protected_automation_run_chats",
    "protected_automation_run_lifecycle",
    "protected_automation_runs",
  ] as const) {
    if (
      tables.has(table) &&
      executeSqliteQuerySync(
        db,
        history
          .selectFrom(table)
          .select("automation_id")
          .where("automation_id", "=", automationId)
          .limit(1),
      ).rows.length
    ) {
      throw new Error("Cannot create an isolated automation over retained run history.");
    }
  }
}

/** A new queue slot also retires legacy result-only history before another result can publish. */
export function prepareProtectedAutomationLifecycleRetirements(
  database: OpenClawStateDatabase,
  write: ProtectedAutomationLifecycleWrite,
  rows: Selectable<ProtectedAutomationLifecycleDatabase["protected_automation_run_lifecycle"]>[],
  chat:
    | Selectable<ProtectedAutomationLifecycleDatabase["protected_automation_run_chats"]>
    | undefined,
) {
  const { command } = write;
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(database.db);
  const allResults = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_runs")
      .selectAll()
      .where("automation_id", "=", command.automationId)
      .orderBy("sequence", "desc"),
  ).rows;
  if (command.kind === "queue" || command.kind === "refuse" || command.kind === "provision") {
    const active = new Set(
      rows
        .filter((row) => row.status === "queued" || row.status === "running")
        .map((row) => row.id),
    );
    const lifecycleIds = new Set(rows.map((row) => row.id));
    const history = [
      ...rows
        .filter((row) => !active.has(row.id))
        .map((row) => ({
          id: row.id,
          at: row.queued_at_ms,
          sequence: row.sequence,
        })),
      ...allResults
        .filter((row) => !lifecycleIds.has(row.native_run_id))
        .map((row) => ({
          id: row.native_run_id,
          at: row.completed_at_ms,
          sequence: row.sequence,
        })),
    ].toSorted((a, b) => b.at - a.at || b.sequence - a.sequence || a.id.localeCompare(b.id));
    const retained = new Set(active);
    const limit =
      PROTECTED_AUTOMATION_RESULT_RETENTION_LIMIT - (command.kind === "provision" ? 0 : 1);
    for (const row of history) {
      if (retained.size >= limit) {
        break;
      }
      retained.add(row.id);
    }
    write.pruneRunIds = rows.filter((row) => !retained.has(row.id)).map((row) => row.id);
    write.pruneResultIds = allResults
      .filter((row) => !retained.has(row.native_run_id))
      .map((row) => row.id);
  }

  for (const row of rows.filter(
    (candidate) =>
      write.pruneRunIds.includes(candidate.id) &&
      candidate.charged_bytes > 0 &&
      !write.retired.some((entry) => entry.id === `protected-automation-lifecycle:${candidate.id}`),
  )) {
    write.retired.push({
      id: `protected-automation-lifecycle:${row.id}`,
      profileId: row.profile_id,
      bytes: row.charged_bytes,
    });
  }
  const results = allResults.filter(
    (row) =>
      command.kind === "delete" ||
      command.kind === "remove" ||
      write.pruneRunIds.includes(row.native_run_id) ||
      write.pruneResultIds.includes(row.id),
  );
  write.pruneResultIds = results.map((row) => row.id);
  for (const row of results) {
    if (row.central_owner_profile_id !== command.profileId) {
      throw new Error("Protected automation result has a different accounting owner.");
    }
    write.retired.push({
      id: `protected-automation-run:${row.id}`,
      profileId: row.central_owner_profile_id,
      bytes: row.charged_bytes,
    });
  }
  // An automation's retained history owns every recipient's receipt for it; each recipient also
  // owns the quota-eviction candidates in their own inbox.
  const evicted = new Set(write.pruneInbox.map((pruned) => pruned.profileId));
  const inbox = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_owner_inbox")
      .selectAll()
      .where("main_chat_id", "is", null)
      .where((eb) =>
        eb.or([
          eb("automation_id", "=", command.automationId),
          eb("profile_id", "in", [command.profileId, ...evicted]),
        ]),
      )
      .orderBy("sequence"),
  ).rows.filter(
    (row) =>
      ((command.kind === "delete" || command.kind === "remove") &&
        row.automation_id === command.automationId) ||
      write.pruneInbox.some(
        (pruned) => pruned.profileId === row.profile_id && pruned.runId === row.run_id,
      ) ||
      write.pruneResultIds.includes(row.result_id) ||
      (row.automation_id === command.automationId && write.pruneRunIds.includes(row.run_id)),
  );
  write.pruneInbox = inbox.map((row) => ({ profileId: row.profile_id, runId: row.run_id }));
  for (const row of inbox) {
    write.retired.push({
      id: `protected-automation-inbox:${row.run_id}`,
      profileId: row.profile_id,
      bytes: row.charged_bytes,
    });
  }
  if ((command.kind === "delete" || command.kind === "remove") && chat) {
    write.retired.push({
      id: `protected-automation-chat:${command.automationId}`,
      profileId: chat.profile_id,
      bytes: chat.charged_bytes,
    });
  }
}

/** Standalone result callers cannot bypass the lifecycle owner's combined history window. */
export function protectedAutomationResultHistoryFull(
  database: OpenClawStateDatabase,
  input: { automationId: string; runId: string },
) {
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(database.db);
  const results = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_runs")
      .select("native_run_id")
      .where("automation_id", "=", input.automationId)
      .limit(PROTECTED_AUTOMATION_RESULT_RETENTION_LIMIT),
  ).rows;
  if (results.length >= PROTECTED_AUTOMATION_RESULT_RETENTION_LIMIT) {
    return true;
  }
  const tables = getAdmittedSqliteSchemaFacts(database.db)?.tables;
  if (!tables) {
    throw new Error("Protected automation retention requires admitted schema facts.");
  }
  if (!tables.has("protected_automation_run_lifecycle")) {
    return false;
  }
  const runs = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_run_lifecycle")
      .select("id")
      .where("automation_id", "=", input.automationId)
      .limit(PROTECTED_AUTOMATION_RESULT_RETENTION_LIMIT + 1),
  ).rows;
  return (
    new Set([input.runId, ...runs.map((row) => row.id), ...results.map((row) => row.native_run_id)])
      .size > PROTECTED_AUTOMATION_RESULT_RETENTION_LIMIT
  );
}

export function protectedAutomationResultLifecycleCurrent(
  database: OpenClawStateDatabase,
  input: {
    automationId: string;
    centralOwnerProfileId: string;
    definitionRevision: number;
    runId: string;
    runAtMs: number;
    transcriptSessionId: string;
    isolated: boolean;
  },
) {
  const tables = getAdmittedSqliteSchemaFacts(database.db)?.tables;
  if (!tables) {
    throw new Error("Protected automation publication requires admitted schema facts.");
  }
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase & ProtectedAutomationDatabase>(
    database.db,
  );
  if (
    hasProtectedScheduledDisclosure(database.db) &&
    tables.has("protected_automation_run_lifecycle")
  ) {
    const occurrence = executeSqliteQuerySync(
      database.db,
      k
        .selectFrom("protected_automation_run_lifecycle")
        .select("disclosure_class")
        .where("id", "=", input.runId),
    ).rows[0];
    if (occurrence && occurrence.disclosure_class !== "normal") {
      return false;
    }
  }
  if (!tables.has("protected_automation_run_chats")) {
    return !input.isolated;
  }
  const pool = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_run_chats")
      .select("reserved_run_bytes")
      .where("automation_id", "=", input.automationId),
  ).rows[0];
  if (!pool?.reserved_run_bytes) {
    return !input.isolated;
  }
  const occurrence = k
    .selectFrom("protected_automation_run_lifecycle as run")
    .innerJoin("protected_automations as automation", "automation.id", "run.automation_id")
    .select("run.id")
    .where("run.id", "=", input.runId)
    .where("run.automation_id", "=", input.automationId)
    .where("run.profile_id", "=", input.centralOwnerProfileId)
    .where("run.status", "=", "running")
    .where("run.definition_revision", "=", input.definitionRevision)
    .where("run.scheduled_at_ms", "=", input.runAtMs)
    // Pausing refuses queue and start; a started scheduled run still saves its result.
    .whereRef("automation.definition_revision", "=", "run.definition_revision")
    .limit(1);
  return Boolean(
    executeSqliteQuerySync(
      database.db,
      input.isolated
        ? occurrence.where("run.run_chat_id", "=", input.transcriptSessionId)
        : occurrence,
    ).rows[0],
  );
}

/**
 * The owner's receipt first, then each opted-in follower's own, read under the write lock.
 * Followers are only told of runs proven isolated: the run executed under the automation's current
 * isolated revision, so a receipt never points at a legacy private result.
 */
export function prepareProtectedAutomationInboxReceipts(
  database: OpenClawStateDatabase,
  write: ProtectedAutomationLifecycleWrite,
  row: { id: string },
  currentRevision: boolean,
) {
  const { command } = write;
  if (command.kind !== "deliver") {
    return;
  }
  const followers =
    currentRevision &&
    readProtectedAutomation(database, command)?.definition.contextAccess === "isolated"
      ? listProtectedAutomationInboxRecipients(database.db, command.automationId)
      : [];
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(database.db);
  for (const profileId of [
    command.profileId,
    ...followers.filter((recipient) => !command.skipRecipients?.includes(recipient)),
  ]) {
    const inbox = executeSqliteQuerySync(
      database.db,
      k
        .selectFrom("protected_automation_owner_inbox")
        .selectAll()
        .where("profile_id", "=", profileId)
        .where("main_chat_id", "is", null)
        .orderBy("sequence", "desc"),
    ).rows;
    write.pruneInbox.push(
      ...inbox.slice(199).map((retained) => ({ profileId, runId: retained.run_id })),
    );
    write.entries.push({
      id: `protected-automation-inbox:${row.id}`,
      profileId,
      bytes: write.entryOverheadBytes + 640,
    });
  }
}
