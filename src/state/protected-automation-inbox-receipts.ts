import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import type {
  ProtectedAutomationLifecycleDatabase,
  ProtectedAutomationLifecycleWrite,
} from "./protected-automation-lifecycle.types.js";
import { listProtectedAutomationInboxRecipients } from "./protected-automation-sharing.js";
import { readProtectedAutomation } from "./protected-automations.js";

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
