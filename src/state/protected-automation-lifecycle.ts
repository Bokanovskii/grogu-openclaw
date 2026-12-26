import { isDeepStrictEqual } from "node:util";
import type { Selectable } from "kysely";
import {
  isProtectedAutomationRunError,
  isProtectedProviderFailure,
  isProtectedScheduledPersonalReadFailure,
} from "../../packages/gateway-protocol/src/protected-automation-results.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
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
import { prepareProtectedAutomationInboxReceipts } from "./protected-automation-inbox-receipts.js";
import {
  readProtectedAutomationLifecycleAuthority,
  isProtectedAutomationLifecycleMemberActive,
} from "./protected-automation-lifecycle-access.js";
import { prepareProtectedAutomationLifecycleRetirements } from "./protected-automation-lifecycle-retention.js";
import {
  applyProtectedAutomationLifecycleWrite,
  chatRow,
  hasPendingManualReleaseRetry,
  readPrivateScheduledTarget,
  runRows,
  typed,
} from "./protected-automation-lifecycle-storage.js";
import type {
  ProtectedAutomationLifecycleCommand,
  ProtectedAutomationLifecycleAccess,
  ProtectedAutomationLifecycleDatabase,
  ProtectedAutomationLifecycleReceipt,
  ProtectedAutomationLifecycleWrite,
} from "./protected-automation-lifecycle.types.js";
import {
  commitProtectedAutomationMethodVersion,
  planProtectedAutomationRunMethod,
} from "./protected-automation-method-versions.js";
import {
  readProtectedAutomationCheck,
  resolveFinishedAutomationCheck,
  resolveProtectedAutomationCheck,
} from "./protected-automation-pacing.js";
import { admitResults, protectedAutomationResultNotifies } from "./protected-automation-results.js";
import type { ProtectedAutomationResultStorageEntry } from "./protected-automation-results.types.js";
import {
  readProtectedAutomationFollowerGrant,
  readProtectedAutomationSharingStorageUsage,
} from "./protected-automation-sharing.js";
import {
  assertStoredAutomationBytes,
  readStoredAutomationBytes,
  storedAutomationCharge,
} from "./protected-automation-storage-codec.js";
import { conversationPostStorageId } from "./protected-conversation-posts.js";

type RunRow = Selectable<
  ProtectedAutomationLifecycleDatabase["protected_automation_run_lifecycle"]
>;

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
  if (command.kind === "skip-empty-check") {
    timestamp(command.now);
    timestamp(command.scheduledAtMs);
    if (command.now < command.scheduledAtMs) {
      throw new Error("Protected automation cannot skip a check before it is due.");
    }
  } else if (
    command.kind !== "delete" &&
    command.kind !== "remove" &&
    command.kind !== "provision"
  ) {
    boundedId(command.runId);
    timestamp(command.now);
  }
  admit(database);
  const access = input.access ?? { kind: "member" };
  const automation = readProtectedAutomationLifecycleAuthority(database, command, access);
  if (command.kind === "publish-automation-post") {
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
    const post = executeSqliteQuerySync(
      database.db,
      k
        .selectFrom("protected_conversation_posts")
        .select(["chat_id", "lifecycle_revision", "result_id"])
        .where("profile_id", "=", command.profileId)
        .where("post_id", "=", command.postId),
    ).rows[0];
    if (post) {
      return {
        status:
          post.chat_id === command.chatId &&
          post.lifecycle_revision === command.lifecycleRevision &&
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
          .where("result_id", "=", command.resultId),
      ).rows.length
    ) {
      return { status: "result-missing" };
    }
    const current = {
      id: conversationPostStorageId(command.postId),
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
  } else if (command.kind === "skip-empty-check") {
    if (chat?.reserved_run_bytes !== capacityBytes) {
      return { status: "not-provisioned" };
    }
    if (
      automation.definitionRevision !== command.definitionRevision ||
      automation.definition?.schedule.kind !== "every" ||
      !automation.definition.pacing
    ) {
      return { status: "definition-changed" };
    }
    if (!automation.enabled) {
      return { status: "disabled" };
    }
    const version = String(automation.definitionRevision);
    const previous = readProtectedAutomationCheck(chat);
    write.check =
      previous?.version === version && previous.atMs > command.scheduledAtMs
        ? previous
        : resolveProtectedAutomationCheck(
            {
              version,
              schedule: automation.definition.schedule,
              pacing: automation.definition.pacing,
            },
            command.now,
            { status: "succeeded" },
            0,
          );
    return { status: "prepared", write };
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
          (existing.queued_at_ms === command.now ||
            (command.kind === "refuse" &&
              command.trigger === "scheduled" &&
              command.errorCode === "member_inactive")) &&
          (command.kind === "queue" ||
            (existing.status === "skipped" && existing.error_code === command.errorCode))
            ? "unchanged"
            : "conflict",
      };
    }
    if (automation.definitionRevision !== command.definitionRevision) {
      return { status: "definition-changed" };
    }
    if (
      (command.trigger === "scheduled" || (command.kind === "queue" && command.requireEnabled)) &&
      !automation.enabled
    ) {
      return { status: "disabled" };
    }
    if (
      command.kind === "queue" &&
      rows.some((row) => row.status === "queued" || row.status === "running")
    ) {
      return { status: "busy" };
    }
    if (command.kind === "queue") {
      if (
        command.trigger === "manual" &&
        !automation.enabled &&
        hasPendingManualReleaseRetry(rows, chat)
      ) {
        write.releaseRetry = true;
      }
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
            storedAutomationCharge(database.db).as("definitionBytes"),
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
            row.run_chat_id === command.chatId && row.started_at_ms === command.now
              ? "unchanged"
              : "conflict",
        };
      }
      if (row.status !== "queued" || command.now < row.queued_at_ms) {
        return { status: "conflict" };
      }
      if ((row.trigger === "scheduled" || command.requireEnabled) && !automation.enabled) {
        return { status: "disabled" };
      }
      if (automation.definitionRevision !== row.definition_revision) {
        return { status: "definition-changed" };
      }
      if (!chat || rows.some((other) => other.run_chat_id === command.chatId)) {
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
        outcome.status === "succeeded" &&
        outcome.howToCheck &&
        row.definition_revision === automation.definitionRevision
      ) {
        const method = planProtectedAutomationRunMethod(database.db, command, outcome.howToCheck);
        if (method) {
          const currentStoredBytes = readStoredAutomationBytes(
            database.db,
            command.automationId,
          ).totalBytes;
          write.howToCheckStorage = {
            automationId: command.automationId,
            currentStoredBytes,
            nextStoredBytes: currentStoredBytes + method.deltaBytes,
          };
        }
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
      // A run that a release stopped reruns once, whatever started it.
      if (
        (row.trigger === "scheduled" ||
          (outcome.status === "failed" && outcome.retry === "after-release")) &&
        // A paused automation keeps a stopped manual run's rerun for startup to queue.
        (automation.enabled || row.trigger === "manual") &&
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
        if (write.howToCheckStorage && current.status === "prepared") {
          const { howToCheckStorage: previous, ...admittedLifecycle } = write;
          const { howToCheckStorage: next, ...currentLifecycle } = current.write;
          if (
            !isDeepStrictEqual(previous, next) &&
            isDeepStrictEqual(admittedLifecycle, currentLifecycle)
          ) {
            return {
              status: "how-to-check-reprepare" as const,
              reason: next
                ? ("how_to_check_storage_changed" as const)
                : ("how_to_check_revision_changed" as const),
            };
          }
        }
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
      const { command, howToCheckStorage } = write;
      if (
        howToCheckStorage &&
        command.kind === "finish" &&
        command.outcome.status === "succeeded" &&
        command.outcome.howToCheck
      ) {
        const method = planProtectedAutomationRunMethod(db, command, command.outcome.howToCheck);
        if (!method) {
          throw new Error("Protected automation method update lost its admitted revision.");
        }
        commitProtectedAutomationMethodVersion(db, method);
        assertStoredAutomationBytes(db, command.automationId, howToCheckStorage.nextStoredBytes);
      }
      applyProtectedAutomationLifecycleWrite(database, write);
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
