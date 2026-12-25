import { isProtectedScheduledPersonalReadFailure } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import { hasProtectedScheduledDisclosure } from "./openclaw-state-protected-schema.js";
import {
  selectCurrentProtectedAdmission,
  type ProtectedAdmissionIdentity,
} from "./protected-admission-current.js";
import { readProtectedAutomationLifecycleForOwner } from "./protected-automation-lifecycle-access.js";
import {
  typed,
  runRows,
  chatRow,
  hasPendingManualReleaseRetry,
  readPrivateScheduledTarget,
} from "./protected-automation-lifecycle-storage.js";
import { admit } from "./protected-automation-lifecycle.js";
import type {
  ProtectedAutomationLifecycleAccess,
  ProtectedAutomationLifecycleRun,
  ProtectedAutomationLifecycleWrite,
  ProtectedAutomationOwnerInboxEntry,
} from "./protected-automation-lifecycle.types.js";
import { readProtectedAutomationCheck } from "./protected-automation-pacing.js";
import { isOwner, protectedAutomationResultNotification } from "./protected-automation-results.js";
import type { ProtectedAutomationResultStorageEntry } from "./protected-automation-results.types.js";
import { readProtectedAutomationFollowerGrant } from "./protected-automation-sharing.js";
import { parseProtectedAutomationDefinition } from "./protected-automation-storage-codec.js";
import {
  readProtectedAutomation,
  selectOwnedAutomationCounts,
  selectOwnedAutomationRows,
} from "./protected-automations.js";
import { conversationPostStorageId } from "./protected-conversation-posts.js";
import { parseProtectedTurnDiagnostics, type FeedbackDatabase } from "./protected-feedback.js";

const usagePageSize = 25;

export function isProtectedScheduledAutomationOccurrenceCurrent(
  database: OpenClawStateDatabase,
  input: {
    occurrence: NonNullable<ProtectedAutomationLifecycleWrite["scheduledStart"]>;
    member: ProtectedAdmissionIdentity;
  },
) {
  admit(database);
  const { occurrence, member } = input;
  if (occurrence.profileId !== member.profileId) {
    return false;
  }
  const { db } = database;
  return Boolean(
    executeSqliteQuerySync(
      db,
      typed(db)
        .selectFrom("protected_automation_run_lifecycle as run")
        .innerJoin("protected_automations as automation", "automation.id", "run.automation_id")
        .innerJoin("protected_automation_members as owner", "owner.automation_id", "automation.id")
        .select("run.id")
        .where("run.id", "=", occurrence.runId)
        .where("run.profile_id", "=", occurrence.profileId)
        .where("run.automation_id", "=", occurrence.automationId)
        .where("run.definition_revision", "=", occurrence.definitionRevision)
        .where("run.scheduled_at_ms", "=", occurrence.scheduledAtMs)
        .where("run.trigger", "=", "scheduled")
        .where("run.status", "=", "running")
        .where("automation.central_owner_profile_id", "=", occurrence.profileId)
        .where("automation.definition_revision", "=", occurrence.definitionRevision)
        .where("automation.enabled", "=", 1)
        .where("owner.profile_id", "=", occurrence.profileId)
        .where("owner.role", "=", "owner")
        .where(({ exists }) => exists(selectCurrentProtectedAdmission(database, member))),
    ).rows[0],
  );
}

export function readProtectedAutomationCountsByProfile({ db }: OpenClawStateDatabase) {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected automation usage requires an admitted database.");
  }
  if (!schema.tables.has("protected_automations")) {
    return [];
  }
  return executeSqliteQuerySync(
    db,
    selectOwnedAutomationCounts(db)
      .select("automation.central_owner_profile_id as profileId")
      .groupBy("automation.central_owner_profile_id"),
  ).rows;
}

/**
 * The HTTP admission owner authorizes this read; only metadata leaves the worker.
 * Omitting profileId pages every approved person's owned automations in one id order.
 */
export function readProtectedAutomationUsage(
  database: OpenClawStateDatabase,
  input: { profileId?: string; cursor?: string },
) {
  const { db } = database;
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected automation usage requires an admitted database.");
  }
  if (!schema.tables.has("protected_automations")) {
    return { total: 0, active: 0, paused: 0, items: [], nextCursor: null };
  }
  const owned = selectOwnedAutomationRows(db, input.profileId);
  const counts = executeSqliteQuerySync(db, selectOwnedAutomationCounts(db, input.profileId))
    .rows[0]!;
  const selection = owned
    .select([
      "automation.id",
      "automation.central_owner_profile_id",
      "automation.definition_json",
      "automation.pacing_min_ms",
      "automation.pacing_max_ms",
      "automation.definition_revision",
      "automation.enabled",
    ])
    .orderBy("automation.id")
    .limit(usagePageSize + 1);
  const rows = executeSqliteQuerySync(
    db,
    input.cursor ? selection.where("automation.id", ">", input.cursor) : selection,
  ).rows;
  const page = rows.slice(0, usagePageSize);
  const k = typed(db);
  const latest =
    page.length && schema.tables.has("protected_automation_run_lifecycle")
      ? executeSqliteQuerySync(
          db,
          k
            .selectFrom("protected_automation_run_lifecycle")
            .select([
              "automation_id as automationId",
              "trigger",
              "status",
              "scheduled_at_ms as scheduledAtMs",
              "queued_at_ms as queuedAtMs",
              "started_at_ms as startedAtMs",
              "finished_at_ms as finishedAtMs",
              "error_code as errorCode",
            ])
            .where(
              "sequence",
              "in",
              k
                .selectFrom("protected_automation_run_lifecycle as run")
                .innerJoin(
                  "protected_automations as automation",
                  "automation.id",
                  "run.automation_id",
                )
                .select(({ fn }) => fn.max("run.sequence").as("last"))
                .whereRef("run.profile_id", "=", "automation.central_owner_profile_id")
                .where(
                  "run.automation_id",
                  "in",
                  page.map((row) => row.id),
                )
                .groupBy("run.automation_id"),
            ),
        ).rows
      : [];
  const lastRuns = new Map(
    latest.map(({ automationId, ...run }) => [
      automationId,
      {
        ...run,
        errorCode: isProtectedScheduledPersonalReadFailure(run.errorCode)
          ? ("turn_failed" as const)
          : run.errorCode,
      },
    ]),
  );
  return {
    ...counts,
    paused: counts.total - counts.active,
    items: page.map((row) => {
      const { name, schedule, model } = parseProtectedAutomationDefinition(db, row);
      return {
        id: row.id,
        profileId: row.central_owner_profile_id,
        version: String(row.definition_revision),
        enabled: row.enabled === 1,
        name,
        schedule,
        model: { provider: model.provider, id: model.id },
        lastRun: lastRuns.get(row.id) ?? null,
      };
    }),
    nextCursor: rows.length > page.length ? page.at(-1)!.id : null,
  };
}

function dto(row: ReturnType<typeof runRows>[number]): ProtectedAutomationLifecycleRun {
  return {
    id: row.id,
    automationId: row.automation_id,
    profileId: row.profile_id,
    definitionRevision: row.definition_revision,
    trigger: row.trigger,
    scheduledAtMs: row.scheduled_at_ms,
    queuedAtMs: row.queued_at_ms,
    status: row.status,
    runChatId: row.run_chat_id,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    errorCode: row.error_code,
    ...(row.status === "failed" &&
      row.provider_failure_reason && {
        providerFailure: {
          reason: row.provider_failure_reason,
          httpStatus: row.provider_http_status,
        },
      }),
    resultId: row.result_id,
    delivery:
      row.status === "succeeded" && (row.disclosure_class ?? "normal") === "normal"
        ? row.delivered_at_ms === null
          ? "pending"
          : "delivered"
        : null,
  };
}

export function readProtectedAutomationLifecycle(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string; runId?: string },
): ProtectedAutomationLifecycleRun[] | undefined {
  admit(database);
  if (!isOwner(database, input.profileId, input.automationId)) {
    return undefined;
  }
  const rows = runRows(database, input.automationId, input.runId)
    .slice(0, 50)
    .filter((row) => row.profile_id === input.profileId);
  const completed = rows.filter(
    (row) =>
      ["failed", "succeeded"].includes(row.status) &&
      (row.disclosure_class ?? "normal") === "normal",
  );
  const { db } = database;
  const diagnostics = new Map(
    completed.length && getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_feedback_runs")
      ? executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<FeedbackDatabase>(db)
            .selectFrom("protected_feedback_runs")
            .select(["id", "diagnostics_json"])
            .where("profile_id", "=", input.profileId)
            .where("origin", "in", ["automation", "research"])
            .where(
              "id",
              "in",
              completed.map((row) => row.id),
            )
            .where("diagnostics_json", "is not", null),
        ).rows.map((row) => [row.id, parseProtectedTurnDiagnostics(row.diagnostics_json)] as const)
      : [],
  );
  return rows.map((row) => {
    const result = dto(row);
    const detail = diagnostics.get(row.id);
    if (detail?.issue || detail?.missingTools) {
      result.diagnostics = detail;
    }
    return result;
  });
}

export function readProtectedIsolatedAutomationRunChat(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string; chatId: string },
): boolean {
  admit(database);
  const origin = executeSqliteQuerySync(
    database.db,
    typed(database.db)
      .selectFrom("protected_automation_run_lifecycle")
      .select("id")
      .where("automation_id", "=", input.automationId)
      .where("profile_id", "=", input.profileId)
      .where("run_chat_id", "=", input.chatId)
      .limit(1),
  ).rows[0];
  if (!origin || !isOwner(database, input.profileId, input.automationId)) {
    return false;
  }
  const automation = readProtectedAutomation(database, {
    profileId: input.profileId,
    automationId: input.automationId,
  });
  return (
    automation?.relation === "owner" &&
    automation.centralOwnerProfileId === input.profileId &&
    automation.definition.contextAccess === "isolated"
  );
}

export function readProtectedAutomationOwnerInbox(
  database: OpenClawStateDatabase,
  input: { profileId: string },
): ProtectedAutomationOwnerInboxEntry[] {
  admit(database);
  const query = typed(database.db)
    .selectFrom("protected_automation_owner_inbox as inbox")
    .innerJoin("protected_automation_run_lifecycle as run", "run.id", "inbox.run_id")
    .innerJoin("protected_automation_runs as result", "result.id", "inbox.result_id")
    .select([
      "inbox.run_id as runId",
      "inbox.automation_id as automationId",
      "inbox.result_id as resultId",
      "inbox.created_at_ms as createdAtMs",
      "inbox.read_at_ms as readAtMs",
      "run.profile_id as ownerProfileId",
      "result.payload_json as payload_json",
    ])
    .where("inbox.profile_id", "=", input.profileId)
    .where("run.status", "=", "succeeded")
    .whereRef("result.central_owner_profile_id", "=", "run.profile_id")
    .whereRef("run.automation_id", "=", "inbox.automation_id")
    .whereRef("run.result_id", "=", "inbox.result_id")
    .whereRef("result.automation_id", "=", "inbox.automation_id")
    .orderBy("inbox.sequence", "desc")
    .limit(200);
  const rows = executeSqliteQuerySync(
    database.db,
    hasProtectedScheduledDisclosure(database.db)
      ? query
          .where("run.disclosure_class", "=", "normal")
          .where("result.disclosure_class", "=", "normal")
      : query,
  ).rows;
  // A member's own receipts are visible while they own the automation or follow it as a current
  // member of its published audience; leaving or revocation hides them at once.
  const authorized = new Map<string, string | undefined>();
  return rows.flatMap(({ ownerProfileId, payload_json, ...entry }) => {
    if (!authorized.has(entry.automationId)) {
      authorized.set(
        entry.automationId,
        isOwner(database, input.profileId, entry.automationId)
          ? input.profileId
          : readProtectedAutomationFollowerGrant(database, {
              profileId: input.profileId,
              automationId: entry.automationId,
            })?.ownerProfileId,
      );
    }
    if (authorized.get(entry.automationId) !== ownerProfileId) {
      return [];
    }
    const notice = protectedAutomationResultNotification(database.db, {
      id: entry.resultId,
      payload_json,
    });
    return notice ? [{ ...entry, ...notice }] : [];
  });
}

type AutomationPushSelection = { profileId: string; automationId: string; runId?: string };

export function readProtectedAutomationPushPending(
  database: OpenClawStateDatabase,
  input: Omit<AutomationPushSelection, "runId"> & { claim: string; runIds: string[] },
) {
  admit(database);
  if (!isOwner(database, input.profileId, input.automationId)) {
    return [];
  }
  const query = typed(database.db)
    .selectFrom("protected_automation_owner_inbox")
    .select(["profile_id as profileId", "run_id as runId", "push_delivery as delivery"])
    .where("automation_id", "=", input.automationId)
    .where("run_id", "in", input.runIds)
    .where(({ or, eb }) =>
      or([eb("push_delivery", "=", "pending"), eb("push_delivery", "like", "claim:%")]),
    )
    .where("push_delivery", "!=", input.claim)
    .orderBy("sequence");
  return executeSqliteQuerySync(database.db, query).rows;
}

export function updateProtectedAutomationPushDelivery(
  database: OpenClawStateDatabase,
  input: Required<AutomationPushSelection> & {
    ownerProfileId: string;
    previous: string;
    next: string;
  },
) {
  const { profileId, automationId, runId, ownerProfileId, previous, next } = input;
  if (!isOwner(database, ownerProfileId, automationId)) {
    return false;
  }
  const result = executeSqliteQuerySync(
    database.db,
    typed(database.db)
      .updateTable("protected_automation_owner_inbox")
      .set({ push_delivery: next })
      .where("profile_id", "=", profileId)
      .where("automation_id", "=", automationId)
      .where("run_id", "=", runId)
      .where("push_delivery", "=", previous),
  );
  return result.numAffectedRows === 1n;
}

export function markProtectedAutomationInboxRead(
  database: OpenClawStateDatabase,
  input: { profileId: string; runIds: string[]; now: number },
): { readAtMs: number } | undefined {
  const requested = new Set(input.runIds);
  if (!requested.size || requested.size > 100) {
    throw new Error("Automation inbox read requires between 1 and 100 run IDs.");
  }
  const rows = readProtectedAutomationOwnerInbox(database, input).filter(({ runId }) =>
    requested.has(runId),
  );
  if (rows.length !== requested.size) {
    return undefined;
  }
  const unread = rows.filter(({ readAtMs }) => readAtMs === null).map(({ runId }) => runId);
  if (unread.length) {
    executeSqliteQuerySync(
      database.db,
      typed(database.db)
        .updateTable("protected_automation_owner_inbox")
        .set({ read_at_ms: input.now })
        .where("profile_id", "=", input.profileId)
        .where("run_id", "in", unread)
        .where("read_at_ms", "is", null),
    );
    return { readAtMs: input.now };
  }
  return { readAtMs: Math.max(...rows.map(({ readAtMs }) => readAtMs ?? 0)) };
}

/** The cadence cursor is queue time, not the missed scheduled deadline or Run now. */
export function readProtectedAutomationLastScheduledAttempt(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string },
) {
  admit(database);
  if (!isOwner(database, input.profileId, input.automationId)) {
    return undefined;
  }
  const chat = chatRow(database, input.automationId);
  const row = executeSqliteQuerySync(
    database.db,
    typed(database.db)
      .selectFrom("protected_automation_run_lifecycle")
      .selectAll()
      .where("automation_id", "=", input.automationId)
      .where("profile_id", "=", input.profileId)
      .where("trigger", "=", "scheduled")
      .orderBy("queued_at_ms", "desc")
      .orderBy("sequence", "desc")
      .limit(1),
  ).rows[0];
  const check = readProtectedAutomationCheck(chat);
  return {
    ...(check ? { check } : {}),
    scheduledAtMs: chat?.last_scheduled_at_ms ?? null,
    run: row && chat && row.queued_at_ms === chat.last_scheduled_at_ms ? dto(row) : null,
    ...(hasPendingManualReleaseRetry(
      runRows(database, input.automationId).filter((run) => run.profile_id === input.profileId),
      chat,
    ) && { releaseRetry: true as const }),
  };
}

export function readProtectedAutomationInterruptedRun(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    automationId: string;
    access: Extract<ProtectedAutomationLifecycleAccess, { kind: "owner" }>;
  },
) {
  admit(database);
  if (!readProtectedAutomationLifecycleForOwner(database, input, input.access)) {
    return undefined;
  }
  const row = runRows(database, input.automationId).find(
    (run) =>
      run.profile_id === input.profileId && (run.status === "queued" || run.status === "running"),
  );
  if (row && hasProtectedScheduledDisclosure(database.db) && row.disclosure_class !== "normal") {
    const target = readPrivateScheduledTarget(row.private_target_json);
    if (
      row.disclosure_class !== "owner-private" ||
      row.status !== "running" ||
      row.trigger !== "scheduled" ||
      !target
    ) {
      throw new Error("Protected automation recovery found invalid private custody.");
    }
    return {
      kind: target.phase === "pending" ? ("private-pending" as const) : ("private" as const),
      runId: row.id,
      queuedAtMs: row.queued_at_ms,
      trigger: row.trigger,
      definitionRevision: row.definition_revision,
      scheduledAtMs: row.scheduled_at_ms,
    };
  }
  return row
    ? {
        runId: row.id,
        queuedAtMs: row.queued_at_ms,
        startedAtMs: row.started_at_ms,
        trigger: row.trigger,
        chatId: row.run_chat_id,
      }
    : null;
}

export function readProtectedAutomationRunState(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string },
): { stateCiphertext?: string } | undefined {
  admit(database);
  if (!isOwner(database, input.profileId, input.automationId)) {
    return undefined;
  }
  const row = chatRow(database, input.automationId);
  return {
    ...(row?.state_ciphertext !== null &&
      row?.state_ciphertext !== undefined && {
        stateCiphertext: row.state_ciphertext,
      }),
  };
}

/** Zero-charge pool rows are already funded by the retained chat/capacity entry. */
export function readProtectedAutomationLifecycleStorageUsage(
  database: OpenClawStateDatabase,
): ProtectedAutomationResultStorageEntry[] {
  admit(database);
  const k = typed(database.db);
  const runs = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_run_lifecycle")
      .select(["id", "profile_id as profileId", "charged_bytes as bytes"])
      .where("charged_bytes", ">", 0),
  ).rows;
  const chats = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_run_chats")
      .select(["automation_id as id", "profile_id as profileId", "charged_bytes as bytes"]),
  ).rows;
  const inbox = executeSqliteQuerySync(
    database.db,
    k
      .selectFrom("protected_automation_owner_inbox")
      .select(["run_id as id", "profile_id as profileId", "charged_bytes as bytes"]),
  ).rows;
  const posts = getAdmittedSqliteSchemaFacts(database.db)?.tables.has(
    "protected_conversation_posts",
  )
    ? executeSqliteQuerySync(
        database.db,
        k
          .selectFrom("protected_conversation_posts")
          .select(["post_id as id", "profile_id as profileId", "charged_bytes as bytes"]),
      ).rows
    : [];
  return [
    ...runs.map((entry) =>
      Object.assign(entry, { id: `protected-automation-lifecycle:${entry.id}` }),
    ),
    ...chats.map((entry) => Object.assign(entry, { id: `protected-automation-chat:${entry.id}` })),
    ...inbox.map((entry) => Object.assign(entry, { id: `protected-automation-inbox:${entry.id}` })),
    ...posts.map((entry) => Object.assign(entry, { id: conversationPostStorageId(entry.id) })),
  ];
}
