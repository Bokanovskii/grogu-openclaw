import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Selectable } from "kysely";
import {
  isProtectedAutomationRunError,
  isProtectedProviderFailure,
  isProtectedScheduledPersonalReadFailure,
} from "../../packages/gateway-protocol/src/protected-automation-results.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import { hasProtectedScheduledDisclosure } from "./openclaw-state-protected-schema.js";
import {
  isProtectedAdmissionActive,
  selectCurrentProtectedAdmission,
} from "./protected-admission-current.js";
import {
  readProtectedAutomationLifecycleAuthority,
  isProtectedAutomationLifecycleMemberActive,
} from "./protected-automation-lifecycle-access.js";
import {
  prepareProtectedAutomationInboxReceipts,
  prepareProtectedAutomationLifecycleRetirements,
} from "./protected-automation-lifecycle-retention.js";
import type {
  ProtectedAutomationLifecycleCommand,
  ProtectedAutomationLifecycleAccess,
  ProtectedAutomationLifecycleDatabase,
  ProtectedAutomationLifecycleReceipt,
  ProtectedAutomationLifecycleWrite,
} from "./protected-automation-lifecycle.types.js";
import {
  protectedAutomationCheckColumns,
  resolveFinishedAutomationCheck,
} from "./protected-automation-pacing.js";
import { mainPostLedgerKey } from "./protected-automation-results-encryption.js";
import { admitResults, protectedAutomationResultNotifies } from "./protected-automation-results.js";
import type { ProtectedAutomationResultStorageEntry } from "./protected-automation-results.types.js";
import {
  readProtectedAutomationFollowerGrant,
  readProtectedAutomationSharingStorageUsage,
} from "./protected-automation-sharing.js";
import { storedDefinitionCharge } from "./protected-automation-storage-codec.js";
import { recordProtectedAutomationUsage } from "./protected-automation-usage.js";
import type { ProtectedAutomationDatabase } from "./protected-automations.js";
import { isProtectedChatOwnerPrivate } from "./protected-sharing.js";

type RunRow = Selectable<
  ProtectedAutomationLifecycleDatabase["protected_automation_run_lifecycle"]
>;

function encodePrivateScheduledTarget(
  target: { chatId: string; sessionKey: string; lifecycleRevision: string },
  phase: "pending" | "confirmed",
) {
  return JSON.stringify({
    chatId: target.chatId,
    sessionKey: target.sessionKey,
    lifecycleRevision: target.lifecycleRevision,
    phase,
  });
}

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

const ensureSchema = createOpenClawStateSchemaEnsurer({
  table: "protected_automation_run_chats",
  migrateExistingTables: [
    "protected_automation_run_chats",
    "protected_automation_run_lifecycle",
    "protected_automations",
    "protected_automation_owner_inbox",
  ],
  additionalTables: ["protected_automation_run_lifecycle", "protected_automation_owner_inbox"],
  indexes: [
    "idx_protected_automation_lifecycle_history",
    "idx_protected_automation_lifecycle_scheduled",
    "idx_protected_automation_lifecycle_active",
    "idx_protected_automation_owner_inbox_recipient",
  ],
  endMarker: "  ON protected_automation_owner_inbox(profile_id, sequence DESC);\n",
  operationLabel: "protected.automationLifecycle.schema",
});

export function typed(db: DatabaseSync) {
  return getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase & ProtectedAutomationDatabase>(
    db,
  );
}
export function admit(database: OpenClawStateDatabase) {
  admitResults(database);
  ensureSchema({ database, path: database.path });
}
function boundedId(value: string) {
  if (typeof value !== "string" || Buffer.byteLength(value) < 1 || Buffer.byteLength(value) > 128) {
    throw new Error("Protected automation reference must be between 1 and 128 bytes.");
  }
}
function timestamp(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Protected automation timestamp is invalid.");
  }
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

export type PrepareProtectedAutomationLifecycleOutcome =
  | {
      status:
        | "not-owner"
        | "conflict"
        | "busy"
        | "disabled"
        | "definition-changed"
        | "version-mismatch"
        | "result-missing";
    }
  | { status: "unchanged" }
  | { status: "not-provisioned" }
  | { status: "prepared"; write: ProtectedAutomationLifecycleWrite };

/** Exact allocation and retirement plan; the commit owner recomputes it under the write lock. */
export function prepareProtectedAutomationLifecycle(
  database: OpenClawStateDatabase,
  input: {
    command: ProtectedAutomationLifecycleCommand;
    entryOverheadBytes: number;
    access?: ProtectedAutomationLifecycleAccess;
  },
): PrepareProtectedAutomationLifecycleOutcome {
  const { command, entryOverheadBytes } = input;
  boundedId(command.profileId);
  boundedId(command.automationId);
  if (!Number.isSafeInteger(entryOverheadBytes) || entryOverheadBytes < 0) {
    throw new Error("Protected automation entry overhead is invalid.");
  }
  if (command.kind !== "delete" && command.kind !== "remove" && command.kind !== "provision") {
    boundedId(command.runId);
    timestamp(command.now);
  }
  admit(database);
  const access = input.access ?? { kind: "member" };
  const automation = readProtectedAutomationLifecycleAuthority(database, command, access);
  if (command.kind === "publish-main-post") {
    const follower = automation
      ? undefined
      : readProtectedAutomationFollowerGrant(database, {
          profileId: command.profileId,
          automationId: command.automationId,
        });
    if (!automation && !follower) {
      return { status: "not-owner" };
    }
    const k = typed(database.db);
    const ledgerKey = mainPostLedgerKey(command.postId);
    const post = executeSqliteQuerySync(
      database.db,
      k
        .selectFrom("protected_automation_owner_inbox")
        .select(["main_chat_id", "main_lifecycle_revision", "automation_id", "result_id"])
        .where("profile_id", "=", command.profileId)
        .where("run_id", "=", ledgerKey),
    ).rows[0];
    if (post) {
      return {
        status:
          post.main_chat_id === command.chatId &&
          post.main_lifecycle_revision === command.lifecycleRevision &&
          post.automation_id === command.automationId &&
          post.result_id === command.resultId
            ? "unchanged"
            : "conflict",
      };
    }
    // An owner's bound Research publication can outlive the source inbox row.
    // Followers can only publish from a current delivery addressed to them.
    if (
      follower &&
      !executeSqliteQuerySync(
        database.db,
        k
          .selectFrom("protected_automation_owner_inbox")
          .select("sequence")
          .where("profile_id", "=", command.profileId)
          .where("run_id", "=", command.runId)
          .where("automation_id", "=", command.automationId)
          .where("result_id", "=", command.resultId)
          .where("main_chat_id", "is", null),
      ).rows.length
    ) {
      return { status: "result-missing" };
    }
    const current = {
      id: `protected-automation-inbox:${ledgerKey}`,
      profileId: command.profileId,
      bytes: entryOverheadBytes + Buffer.byteLength(command.ciphertext),
    };
    return {
      status: "prepared",
      write: {
        kind: "protected-automation-lifecycle-write",
        command: structuredClone(command),
        access: structuredClone(access),
        entryOverheadBytes,
        entries: [current],
        retired: [],
        pruneRunIds: [],
        pruneResultIds: [],
        pruneInbox: [],
      },
    };
  }
  if (!automation) {
    return { status: "not-owner" };
  }
  const rows = runRows(database, command.automationId);
  if (rows.some((row) => row.profile_id !== command.profileId)) {
    throw new Error("Protected automation lifecycle has a different accounting owner.");
  }
  const chat = chatRow(database, command.automationId);
  if (chat && chat.profile_id !== command.profileId) {
    throw new Error("Protected automation chat binding has a different accounting owner.");
  }
  const write: ProtectedAutomationLifecycleWrite = {
    kind: "protected-automation-lifecycle-write",
    command: structuredClone(command),
    access: structuredClone(access),
    entryOverheadBytes,
    entries: [],
    retired: [],
    pruneRunIds: [],
    pruneResultIds: [],
    pruneInbox: [],
  };
  const entry = (id: string, bytes: number): ProtectedAutomationResultStorageEntry => ({
    id,
    profileId: command.profileId,
    bytes: entryOverheadBytes + bytes,
  });
  const capacityBytes = 50 * (entryOverheadBytes + 1024);
  if (!Number.isSafeInteger(capacityBytes)) {
    throw new Error("Protected automation metadata capacity is invalid.");
  }
  if (command.kind === "provision") {
    const charged = rows
      .filter((row) => row.charged_bytes > 0)
      .map((row) => ({
        id: `protected-automation-lifecycle:${row.id}`,
        profileId: row.profile_id,
        bytes: row.charged_bytes,
      }));
    if (chat?.reserved_run_bytes === capacityBytes && charged.length === 0) {
      return { status: "unchanged" };
    }
    if (chat?.reserved_run_bytes && chat.reserved_run_bytes !== capacityBytes) {
      throw new Error("Protected automation metadata capacity needs an explicit migration.");
    }
    const current = entry(`protected-automation-chat:${command.automationId}`, 512 + capacityBytes);
    write.entries.push(current);
    const previous = [
      ...(chat
        ? [
            {
              id: current.id,
              profileId: chat.profile_id,
              bytes: chat.charged_bytes,
            },
          ]
        : []),
      ...charged,
    ];
    if (previous.length) {
      write.replacement = { previous, current: [current] };
    }
    write.retired.push(...charged);
  } else if (command.kind === "queue" || command.kind === "refuse") {
    if (chat?.reserved_run_bytes !== capacityBytes) {
      return { status: "not-provisioned" };
    }
    if (
      command.kind === "refuse" &&
      command.errorCode === "member_inactive" &&
      (access.kind !== "owner" ||
        isProtectedAutomationLifecycleMemberActive(database, command.profileId, access.issuer))
    ) {
      return { status: "not-owner" };
    }
    timestamp(command.scheduledAtMs);
    if (!Number.isSafeInteger(command.definitionRevision) || command.definitionRevision < 1) {
      throw new Error("Protected automation revision is invalid.");
    }
    if (command.trigger !== "manual" && command.trigger !== "scheduled") {
      throw new Error("Protected automation trigger is invalid.");
    }
    if (
      command.kind === "queue" &&
      command.contextAccess !== (automation.definition?.contextAccess ?? "member")
    ) {
      return { status: "definition-changed" };
    }
    const existing = rows.find((row) => row.id === command.runId);
    if (existing) {
      return {
        status:
          existing.profile_id === command.profileId &&
          existing.definition_revision === command.definitionRevision &&
          existing.trigger === command.trigger &&
          existing.scheduled_at_ms === command.scheduledAtMs &&
          existing.queued_at_ms === command.now &&
          (command.kind === "queue" ||
            (existing.status === "skipped" && existing.error_code === command.errorCode))
            ? "unchanged"
            : "conflict",
      };
    }
    if (automation.definitionRevision !== command.definitionRevision) {
      return { status: "definition-changed" };
    }
    if (command.trigger === "scheduled" && !automation.enabled) {
      return { status: "disabled" };
    }
    if (
      command.kind === "queue" &&
      rows.some((row) => row.status === "queued" || row.status === "running")
    ) {
      return { status: "busy" };
    }
    if (command.kind === "queue") {
      write.admission = {
        definitionRevision: automation.definitionRevision,
        contextAccess: automation.definition?.contextAccess ?? "member",
      };
    }
  } else if (command.kind === "delete" || command.kind === "remove") {
    if (command.kind === "remove") {
      if (automation.definitionRevision !== command.expectedRevision) {
        return { status: "version-mismatch" };
      }
      const k = typed(database.db);
      const definition = executeSqliteQuerySync(
        database.db,
        k
          .selectFrom("protected_automations")
          .select([
            "id",
            "central_owner_profile_id as profileId",
            storedDefinitionCharge.as("definitionBytes"),
          ])
          .where("id", "=", command.automationId)
          .where("central_owner_profile_id", "=", command.profileId),
      ).rows[0];
      if (!definition) {
        return { status: "not-owner" };
      }
      const binding = executeSqliteQuerySync(
        database.db,
        k
          .selectFrom("protected_automation_job_bindings")
          .select("job_id")
          .where("automation_id", "=", command.automationId),
      ).rows[0];
      const otherOwner = executeSqliteQuerySync(
        database.db,
        k
          .selectFrom("protected_automation_members")
          .select("profile_id")
          .where("automation_id", "=", command.automationId)
          .where("role", "=", "owner")
          .where("profile_id", "!=", command.profileId),
      ).rows[0];
      if (binding || otherOwner) {
        return { status: "busy" };
      }
      write.retiredDefinition = {
        id: definition.id,
        profileId: definition.profileId,
        definitionBytes: definition.definitionBytes,
      };
      // Deleting a published automation unpublishes it: its publication, follows and
      // subscriptions cascade with the definition, so their ledger entries retire with it.
      write.retired.push(
        ...readProtectedAutomationSharingStorageUsage(
          database,
          entryOverheadBytes,
          command.automationId,
        ),
      );
    }
    if (rows.some((row) => row.status === "queued" || row.status === "running")) {
      return { status: "busy" };
    }
    write.pruneRunIds = rows.map((row) => row.id);
  } else {
    const row = rows.find((retained) => retained.id === command.runId);
    if (!row || row.profile_id !== command.profileId) {
      return { status: "conflict" };
    }
    if (
      command.kind === "reserve-private" ||
      command.kind === "claim-private" ||
      command.kind === "confirm-private-running"
    ) {
      boundedId(command.target.chatId);
      if (!command.target.sessionKey || Buffer.byteLength(command.target.sessionKey) > 512) {
        return { status: "conflict" };
      }
      boundedId(command.target.lifecycleRevision);
      const reserving = command.kind === "reserve-private";
      if (
        !hasProtectedScheduledDisclosure(database.db) ||
        (reserving
          ? row.disclosure_class !== "normal" || row.private_target_json !== null
          : row.disclosure_class !== "owner-private" ||
            row.private_target_json !== encodePrivateScheduledTarget(command.target, "pending")) ||
        row.trigger !== "scheduled" ||
        row.status !== "running" ||
        row.started_at_ms === null ||
        command.now < row.started_at_ms ||
        command.member.profileId !== row.profile_id ||
        row.definition_revision !== command.definitionRevision ||
        row.scheduled_at_ms !== command.scheduledAtMs ||
        automation.definitionRevision !== command.definitionRevision ||
        !automation.enabled ||
        (command.kind === "confirm-private-running" &&
          (!automation.definition || automation.definition.contextAccess === "isolated")) ||
        !chat?.chat_id ||
        chat.chat_id === command.target.chatId ||
        !isProtectedChatOwnerPrivate(database.db, {
          ownerProfileId: row.profile_id,
          chatId: command.target.chatId,
          requireUnshared: true,
        }) ||
        !(command.kind === "confirm-private-running"
          ? isProtectedAdmissionActive(database, command.member)
          : executeSqliteQuerySync(
              database.db,
              selectCurrentProtectedAdmission(database, command.member),
            ).rows[0])
      ) {
        return { status: "conflict" };
      }
      return { status: "prepared", write };
    }
    if (command.kind === "recover-private-interrupted") {
      if (
        !hasProtectedScheduledDisclosure(database.db) ||
        row.disclosure_class !== "owner-private" ||
        readPrivateScheduledTarget(row.private_target_json)?.phase !== "confirmed" ||
        row.trigger !== "scheduled" ||
        row.definition_revision !== command.definitionRevision ||
        row.scheduled_at_ms !== command.scheduledAtMs ||
        row.started_at_ms === null ||
        command.now < row.started_at_ms
      ) {
        return { status: "conflict" };
      }
      if (row.status === "failed" && row.error_code === "interrupted") {
        return { status: "unchanged" };
      }
      return row.status === "running" ? { status: "prepared", write } : { status: "conflict" };
    }
    if (hasProtectedScheduledDisclosure(database.db) && row.disclosure_class !== "normal") {
      return { status: "conflict" };
    }
    if (command.kind === "start") {
      boundedId(command.chatId);
      if (row.status === "running") {
        return {
          status:
            chat?.chat_id === command.chatId && row.started_at_ms === command.now
              ? "unchanged"
              : "conflict",
        };
      }
      if (row.status !== "queued" || command.now < row.queued_at_ms) {
        return { status: "conflict" };
      }
      if (row.trigger === "scheduled" && !automation.enabled) {
        return { status: "disabled" };
      }
      if (automation.definitionRevision !== row.definition_revision) {
        return { status: "definition-changed" };
      }
      if (command.replacesChatId !== undefined) {
        boundedId(command.replacesChatId);
      }
      if (
        !chat ||
        (chat.chat_id !== null &&
          chat.chat_id !== command.chatId &&
          chat.chat_id !== command.replacesChatId)
      ) {
        return { status: "conflict" };
      }
      if (row.trigger === "scheduled") {
        write.scheduledStart = {
          profileId: row.profile_id,
          automationId: row.automation_id,
          definitionRevision: row.definition_revision,
          runId: row.id,
          scheduledAtMs: row.scheduled_at_ms,
        };
      }
    } else if (command.kind === "finish") {
      if (
        command.outcome.status !== "succeeded" &&
        command.outcome.errorCode === "member_inactive" &&
        isProtectedAutomationLifecycleMemberActive(
          database,
          command.profileId,
          access.kind === "owner" ? access.issuer : undefined,
        )
      ) {
        return { status: "conflict" };
      }
      if (command.now < (row.started_at_ms ?? row.queued_at_ms)) {
        return { status: "conflict" };
      }
      const { outcome } = command;
      if (outcome.status === "succeeded") {
        boundedId(outcome.resultId);
        if (outcome.stateCiphertext !== undefined && !chat) {
          return { status: "conflict" };
        }
        if (!matchingResult(database, row, outcome.resultId)) {
          return { status: "result-missing" };
        }
      } else if (!isProtectedAutomationRunError(outcome.errorCode)) {
        throw new Error("Protected automation error code is invalid.");
      }
      const failure = outcome.status === "succeeded" ? undefined : outcome.providerFailure;
      if (
        failure !== undefined &&
        (outcome.status !== "failed" || !isProtectedProviderFailure(failure))
      ) {
        throw new Error("Protected automation provider failure is invalid.");
      }
      if (row.status !== "queued" && row.status !== "running") {
        return {
          status:
            row.status === outcome.status &&
            row.finished_at_ms === command.now &&
            row.result_id === (outcome.status === "succeeded" ? outcome.resultId : null) &&
            row.error_code === (outcome.status === "succeeded" ? null : outcome.errorCode) &&
            (row.provider_failure_reason ?? null) === (failure?.reason ?? null) &&
            (row.provider_http_status ?? null) === (failure?.httpStatus ?? null)
              ? "unchanged"
              : "conflict",
        };
      }
      if (outcome.status === "succeeded" && row.status !== "running") {
        return { status: "conflict" };
      }
      if (
        outcome.status !== "succeeded" &&
        isProtectedScheduledPersonalReadFailure(outcome.errorCode) &&
        (outcome.status !== "failed" ||
          row.trigger !== "scheduled" ||
          row.status !== "running" ||
          !automation.enabled ||
          row.definition_revision !== automation.definitionRevision)
      ) {
        return { status: "conflict" };
      }
      if (
        row.trigger === "scheduled" &&
        automation.enabled &&
        row.definition_revision === automation.definitionRevision &&
        (outcome.status === "succeeded" ||
          !["automation_disabled", "definition_changed", "member_inactive"].includes(
            outcome.errorCode,
          ))
      ) {
        const check = resolveFinishedAutomationCheck(
          automation.definition,
          row.definition_revision,
          command,
          chat,
        );
        if (check) {
          write.check = check;
        }
      }
    } else {
      const result = row.result_id ? matchingResult(database, row, row.result_id) : undefined;
      if (row.status !== "succeeded" || !result) {
        return { status: "result-missing" };
      }
      if (row.delivered_at_ms !== null) {
        return { status: "unchanged" };
      }
      if (command.now < (row.finished_at_ms ?? row.queued_at_ms)) {
        return { status: "conflict" };
      }
      if (protectedAutomationResultNotifies(database.db, result)) {
        prepareProtectedAutomationInboxReceipts(
          database,
          write,
          row,
          automation.definitionRevision === row.definition_revision,
        );
      }
    }
  }
  prepareProtectedAutomationLifecycleRetirements(database, write, rows, chat);
  if (
    command.kind !== "delete" &&
    command.kind !== "remove" &&
    write.pruneRunIds.some((id) =>
      rows.some((row) => row.id === id && (row.status === "queued" || row.status === "running")),
    )
  ) {
    return { status: "busy" };
  }
  return { status: "prepared", write };
}

function matchingResult(database: OpenClawStateDatabase, row: RunRow, id: string) {
  const result = executeSqliteQuerySync(
    database.db,
    typed(database.db).selectFrom("protected_automation_runs").selectAll().where("id", "=", id),
  ).rows[0];
  return result &&
    result.automation_id === row.automation_id &&
    result.central_owner_profile_id === row.profile_id &&
    result.native_run_id === row.id &&
    result.definition_revision === row.definition_revision &&
    result.run_at_ms === row.scheduled_at_ms &&
    (!hasProtectedScheduledDisclosure(database.db) || result.disclosure_class === "normal")
    ? result
    : undefined;
}

export function commitProtectedAutomationLifecycle(
  database: OpenClawStateDatabase,
  write: ProtectedAutomationLifecycleWrite,
) {
  admit(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: write });
      const current = prepareProtectedAutomationLifecycle(database, write);
      if (current.status !== "prepared" || !isDeepStrictEqual(current.write, write)) {
        if (write.command.kind === "queue" && current.status === "definition-changed") {
          return { status: "definition-changed" as const };
        }
        if (write.command.kind === "remove") {
          return {
            status: current.status === "prepared" ? ("busy" as const) : current.status,
          };
        }
        throw new Error(
          "Protected automation lifecycle plan changed; prepare again after settlement.",
        );
      }
      applyWrite(database, write);
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: write });
      const receipt: ProtectedAutomationLifecycleReceipt = {
        kind: "protected-automation-lifecycle-committed",
        write,
      };
      deferSqliteWorkerCommitReceipt(db, receipt);
      return {
        status: "committed" as const,
        ...(write.admission ? { admission: write.admission } : {}),
        ...(write.check ? { check: write.check } : {}),
      };
    },
    { path: database.path },
    { operationLabel: "protected.automationLifecycle.commit" },
  );
}

function applyWrite(database: OpenClawStateDatabase, write: ProtectedAutomationLifecycleWrite) {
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
          chat_id: null,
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
    if (command.trigger === "scheduled") {
      const previous = chatRow(database, command.automationId)?.last_scheduled_at_ms ?? 0;
      executeSqliteQuerySync(
        db,
        k
          .updateTable("protected_automation_run_chats")
          .set({ last_scheduled_at_ms: Math.max(previous, command.now) })
          .where("automation_id", "=", command.automationId),
      );
    }
  } else if (command.kind === "start") {
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_chats")
        .set({ chat_id: command.chatId })
        .where("automation_id", "=", command.automationId),
    );
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({ status: "running", started_at_ms: command.now })
        .where("id", "=", command.runId),
    );
  } else if (command.kind === "reserve-private" || command.kind === "confirm-private-running") {
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({
          disclosure_class: "owner-private",
          private_target_json: encodePrivateScheduledTarget(
            command.target,
            command.kind === "reserve-private" ? "pending" : "confirmed",
          ),
        })
        .where("id", "=", command.runId),
    );
  } else if (command.kind === "claim-private" || command.kind === "recover-private-interrupted") {
    executeSqliteQuerySync(
      db,
      k
        .updateTable("protected_automation_run_lifecycle")
        .set({
          status: "failed",
          finished_at_ms: command.now,
          error_code: "interrupted",
          ...(command.kind === "claim-private"
            ? {
                disclosure_class: "owner-private",
                private_target_json: encodePrivateScheduledTarget(command.target, "confirmed"),
              }
            : {}),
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
    const stateCiphertext =
      command.outcome.status === "succeeded" ? command.outcome.stateCiphertext : undefined;
    if (write.check || stateCiphertext !== undefined) {
      executeSqliteQuerySync(
        db,
        k
          .updateTable("protected_automation_run_chats")
          .set({
            ...(write.check && protectedAutomationCheckColumns(write.check)),
            ...(stateCiphertext !== undefined && { state_ciphertext: stateCiphertext }),
          })
          .where("automation_id", "=", command.automationId)
          .where("profile_id", "=", command.profileId),
      );
    }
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
