import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ProtectedAutomationDraft } from "../../packages/gateway-protocol/src/protected.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { runSqlitePinnedReadSnapshotSync } from "../infra/sqlite-pinned-read-snapshot.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import { getAdmittedStateSchemaVersion } from "./openclaw-state-db-schema-version.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import { PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA_VERSION } from "./openclaw-state-protected-marker.js";
import { PROTECTED_AUTOMATION_METHOD_VERSIONS_TABLE } from "./openclaw-state-protected-schema.js";
import {
  isProtectedAdmissionCurrent,
  type ProtectedAdmissionIdentity,
} from "./protected-admission-current.js";
import {
  ensureProtectedAdmissionSchema,
  type ProtectedAdmissionDatabase,
} from "./protected-admission.js";
import {
  assertIsolatedAutomationCreation,
  automationHasActiveRun,
} from "./protected-automation-lifecycle-retention.js";
import {
  commitProtectedAutomationMethodVersion,
  planProtectedAutomationMethodVersion,
  readProtectedAutomationMethodVersion,
  readProtectedAutomationMethodVersions,
  type ProtectedAutomationHowToCheckUpdated,
} from "./protected-automation-method-versions.js";
import { carryProtectedAutomationCheck } from "./protected-automation-pacing.js";
import { retireProtectedAutomationPersonalReadGrants } from "./protected-automation-personal-read-grants.js";
import {
  assertValidDraft,
  assertStoredAutomationBytes,
  parseProtectedAutomationDefinition,
  planProtectedAutomationDefinitionEdit,
  readStoredAutomationBytes,
  storedDefinition,
  storedAutomationCharge,
} from "./protected-automation-storage-codec.js";

type AutomationVisibility = "private" | "shared";
type AutomationRelation = "owner" | "follower" | "published";

export type ProtectedAutomationDatabase = ProtectedAdmissionDatabase & {
  protected_automations: {
    id: string;
    creator_profile_id: string;
    central_owner_profile_id: string;
    provider: "sparky";
    definition_json: string;
    pacing_min_ms: number | null;
    pacing_max_ms: number | null;
    completed_at_ms?: number | null;
    definition_revision: number;
    visibility: AutomationVisibility;
    publication_revision: number;
    enabled: number;
    created_at: number;
    updated_at: number;
  };
  protected_automation_members: {
    automation_id: string;
    profile_id: string;
    role: "owner" | "follower";
    added_at: number;
  };
  protected_automation_job_bindings: {
    job_id: string;
    automation_id: string;
    central_owner_profile_id: string;
    definition_revision: number;
    created_at: number;
    updated_at: number;
  };
};

const ensureAutomationSchema = createOpenClawStateSchemaEnsurer({
  table: "protected_automations",
  migrateExistingTables: ["protected_automations"],
  additionalTables: ["protected_automation_members", "protected_automation_job_bindings"],
  indexes: [
    "idx_protected_automations_owner",
    "idx_protected_automation_members_profile_role",
    "idx_protected_automation_job_bindings_owner",
  ],
  endMarker: "  ON protected_automation_job_bindings(central_owner_profile_id, automation_id);\n",
  operationLabel: "protected.automations.schema",
});
const ensureAutomationMethodSchema = createOpenClawStateSchemaEnsurer({
  table: PROTECTED_AUTOMATION_METHOD_VERSIONS_TABLE,
  operationLabel: "protected.automations.methods.schema",
});

export type ProtectedAutomationStorageRecord = {
  id: string;
  creatorProfileId: string;
  centralOwnerProfileId: string;
  provider: "sparky";
  definition: ProtectedAutomationDraft;
  definitionRevision: number;
  visibility: AutomationVisibility;
  publicationRevision: number;
  enabled: boolean;
  relation: AutomationRelation;
  createdAt: number;
  updatedAt: number;
  completedAtMs?: number;
  howToCheck?: string;
  howToCheckUpdated?: ProtectedAutomationHowToCheckUpdated;
  howToCheckRevision: number;
};

export type ProtectedAutomationStorageUsage = {
  totalDefinitionBytes: number;
  totalRecords: number;
  profileDefinitionBytes: number;
  profileRecords: number;
  profiles: Array<{ profileId: string; definitionBytes: number; records: number }>;
  entries: Array<{ id: string; profileId: string; definitionBytes: number }>;
};

export type ProtectedAutomationStoredBytes = {
  automationId: string;
  currentStoredBytes: number;
  nextStoredBytes: number;
};

export type ProtectedAutomationCommittedBytes = ProtectedAutomationStoredBytes & {
  committedStoredBytes: number;
};

type AutomationRow = ProtectedAutomationDatabase["protected_automations"] & {
  member_role: "owner" | "follower" | null;
};

const typedDatabase = getNodeSqliteKysely<ProtectedAutomationDatabase>;

export function ensureProtectedAutomationSchema(database: OpenClawStateDatabase): void {
  ensureProtectedAdmissionSchema(database);
  ensureAutomationSchema({ database, path: database.path });
  if (
    getAdmittedStateSchemaVersion(database.db) >=
    PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA_VERSION
  ) {
    ensureAutomationMethodSchema({ database, path: database.path });
  }
}

function toStorageRecord(db: DatabaseSync, row: AutomationRow): ProtectedAutomationStorageRecord {
  const method =
    row.member_role === "owner" ? readProtectedAutomationMethodVersion(db, row.id) : undefined;
  return {
    id: row.id,
    creatorProfileId: row.creator_profile_id,
    centralOwnerProfileId: row.central_owner_profile_id,
    provider: row.provider,
    definition: parseProtectedAutomationDefinition(db, row),
    definitionRevision: row.definition_revision,
    visibility: row.visibility,
    publicationRevision: row.publication_revision,
    enabled: row.enabled === 1,
    relation: row.member_role ?? "published",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at_ms != null && { completedAtMs: row.completed_at_ms }),
    howToCheckRevision: method?.revision ?? 0,
    ...(typeof method?.howToCheck === "string" && { howToCheck: method.howToCheck }),
    ...(method && {
      howToCheckUpdated: {
        atMs: method.atMs,
        by: method.by,
        ...(method.runId !== undefined && { runId: method.runId }),
      },
    }),
  };
}

export function readProtectedAutomationStorageUsage(
  database: OpenClawStateDatabase,
  profileId: string | null,
): ProtectedAutomationStorageUsage {
  ensureProtectedAutomationSchema(database);
  const entries = executeSqliteQuerySync(
    database.db,
    typedDatabase(database.db)
      .selectFrom("protected_automations")
      .select([
        "id",
        "central_owner_profile_id as profileId",
        storedAutomationCharge(database.db).as("definitionBytes"),
      ])
      .orderBy("central_owner_profile_id")
      .orderBy("id"),
  ).rows;
  const profiles = new Map<string, { definitionBytes: number; records: number }>();
  for (const entry of entries) {
    const profile = profiles.get(entry.profileId) ?? { definitionBytes: 0, records: 0 };
    profile.definitionBytes += entry.definitionBytes;
    profile.records++;
    profiles.set(entry.profileId, profile);
  }
  const profileUsage = Array.from(profiles, ([ownerProfileId, usage]) => ({
    profileId: ownerProfileId,
    ...usage,
  }));
  const personal = profileUsage.find((entry) => entry.profileId === profileId);
  return {
    totalDefinitionBytes: entries.reduce((sum, entry) => sum + entry.definitionBytes, 0),
    totalRecords: entries.length,
    profileDefinitionBytes: personal?.definitionBytes ?? 0,
    profileRecords: personal?.records ?? 0,
    profiles: profileUsage,
    entries,
  };
}

export function selectOwnedAutomationRows(db: DatabaseSync, profileId?: string) {
  const owned = typedDatabase(db)
    .selectFrom("protected_automations as automation")
    // Definitions are private even when legacy publication and follow rows still exist.
    .innerJoin("protected_automation_members as member", (join) =>
      join
        .onRef("member.automation_id", "=", "automation.id")
        .onRef("member.profile_id", "=", "automation.central_owner_profile_id")
        .on("member.role", "=", "owner"),
    )
    .where((expression) =>
      expression.exists(
        expression
          .selectFrom("protected_admissions as admission")
          .select("admission.id")
          .whereRef("admission.profile_id", "=", "automation.central_owner_profile_id")
          .where("admission.status", "=", "approved"),
      ),
    );
  return profileId === undefined
    ? owned
    : owned.where("automation.central_owner_profile_id", "=", profileId);
}

export function selectOwnedAutomationCounts(db: DatabaseSync, profileId?: string) {
  return selectOwnedAutomationRows(db, profileId).select(({ fn }) => [
    fn.countAll<number>().as("total"),
    fn.countAll<number>().filterWhere("automation.enabled", "=", 1).as("active"),
  ]);
}

function selectOwnedAutomations(
  db: DatabaseSync,
  profileId: string,
  automationId?: string,
): ProtectedAutomationStorageRecord[] {
  const query = selectOwnedAutomationRows(db, profileId)
    .selectAll("automation")
    .select("member.role as member_role")
    .orderBy("automation.updated_at", "desc")
    .orderBy("automation.id", "asc");
  const rows = executeSqliteQuerySync(
    db,
    automationId ? query.where("automation.id", "=", automationId) : query,
  ).rows;
  return rows.map((row) => toStorageRecord(db, row));
}

export function createProtectedAutomation(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    definition: ProtectedAutomationDraft;
    howToCheck?: string;
    now: number;
    /** Caller-reserved id makes a retried create return the owned record instead of a duplicate. */
    automationId?: string;
  },
):
  | { status: "created" | "exists"; automation: ProtectedAutomationStorageRecord }
  | { status: "member_inactive" } {
  ensureProtectedAutomationSchema(database);
  assertValidDraft(input.definition);
  const automationId = input.automationId ?? randomUUID();
  const admissionFacts = {
    kind: "protected-automation",
    action: "create",
    profileId: input.profileId,
  };
  const result = runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: admissionFacts });
      const kysely = typedDatabase(db);
      const activeAdmission = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("protected_admissions")
          .select("id")
          .where("profile_id", "=", input.profileId)
          .where("status", "=", "approved")
          .limit(1),
      ).rows[0];
      if (!activeAdmission) {
        return { status: "member_inactive" as const };
      }
      if (input.automationId) {
        const reserved = executeSqliteQuerySync(
          db,
          kysely
            .selectFrom("protected_automations")
            .select("id")
            .where("id", "=", automationId)
            .limit(1),
        ).rows[0];
        if (reserved) {
          const owned = selectOwnedAutomations(db, input.profileId, automationId)[0];
          if (!owned || owned.relation !== "owner") {
            throw new Error("Reserved protected automation id belongs to another record.");
          }
          return { status: "exists" as const, automation: owned };
        }
      }
      assertIsolatedAutomationCreation(db, automationId, input.definition);
      const definition = storedDefinition(db, automationId, input.definition);
      const method =
        input.howToCheck === undefined
          ? undefined
          : planProtectedAutomationMethodVersion(db, automationId, input.howToCheck, {
              atMs: input.now,
              by: "member",
            });
      const storage = {
        automationId,
        currentStoredBytes: 0,
        nextStoredBytes: definition.bytes + (method?.deltaBytes ?? 0),
      };
      requestSqliteWorkerOperationAdmission({
        stage: "transaction",
        facts: { ...admissionFacts, storage },
      });
      executeSqliteQuerySync(
        db,
        kysely.insertInto("protected_automations").values({
          id: automationId,
          creator_profile_id: input.profileId,
          central_owner_profile_id: input.profileId,
          provider: "sparky",
          ...definition.columns,
          definition_revision: 1,
          visibility: "private",
          publication_revision: 0,
          enabled: 0,
          created_at: input.now,
          updated_at: input.now,
        }),
      );
      executeSqliteQuerySync(
        db,
        kysely.insertInto("protected_automation_members").values({
          automation_id: automationId,
          profile_id: input.profileId,
          role: "owner",
          added_at: input.now,
        }),
      );
      if (method) {
        commitProtectedAutomationMethodVersion(db, method);
      }
      const automation = selectOwnedAutomations(db, input.profileId, automationId)[0];
      if (!automation) {
        throw new Error("Created protected automation was not visible to its owner.");
      }
      const committedStoredBytes = assertStoredAutomationBytes(
        db,
        automationId,
        storage.nextStoredBytes,
      );
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: admissionFacts });
      deferSqliteWorkerCommitReceipt(db, {
        ...admissionFacts,
        storage: { ...storage, committedStoredBytes },
      });
      return { status: "created" as const, automation };
    },
    { path: database.path },
    { operationLabel: "protected.automations.create" },
  );
  return result;
}

export function listProtectedAutomations(
  database: OpenClawStateDatabase,
  profileId: string,
): ProtectedAutomationStorageRecord[] {
  ensureProtectedAutomationSchema(database);
  return selectOwnedAutomations(database.db, profileId);
}

export function readProtectedAutomation(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string },
): ProtectedAutomationStorageRecord | undefined {
  ensureProtectedAutomationSchema(database);
  return selectOwnedAutomations(database.db, input.profileId, input.automationId)[0];
}

export function readProtectedAutomationHowToCheckHistory(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string },
) {
  ensureProtectedAutomationSchema(database);
  return runSqlitePinnedReadSnapshotSync(database.db, () => {
    const owner = executeSqliteQuerySync(
      database.db,
      selectOwnedAutomationRows(database.db, input.profileId)
        .select("automation.id")
        .where("automation.id", "=", input.automationId),
    ).rows[0];
    return owner
      ? readProtectedAutomationMethodVersions(database.db, input.automationId)
      : undefined;
  });
}

export function patchProtectedAutomation(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    automationId: string;
    expectedRevision: number;
    /** Omitted for a pause or resume, which leaves the stored definition unchanged. */
    definition?: ProtectedAutomationDraft;
    howToCheck?: string | null;
    restoreHowToCheckRevision?: number;
    enabled?: boolean;
    reviewedEnable?: {
      pausedUpdatedAt: number;
      member: ProtectedAdmissionIdentity;
    };
    now: number;
  },
) {
  ensureProtectedAutomationSchema(database);
  if (input.definition) {
    assertValidDraft(input.definition);
  }
  const admissionFacts = {
    kind: "protected-automation",
    action: "patch",
    profileId: input.profileId,
    automationId: input.automationId,
    expectedRevision: input.expectedRevision,
    enabled: input.enabled,
    reviewedEnable: input.reviewedEnable,
    ...(input.restoreHowToCheckRevision !== undefined && {
      restoreHowToCheckRevision: input.restoreHowToCheckRevision,
    }),
  };
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: admissionFacts });
      const kysely = typedDatabase(db);
      const activeAdmission = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("protected_admissions")
          .select("id")
          .where("profile_id", "=", input.profileId)
          .where("status", "=", "approved")
          .limit(1),
      ).rows[0];
      if (!activeAdmission) {
        return { status: "member_inactive" as const };
      }
      const current = selectOwnedAutomations(db, input.profileId, input.automationId)[0];
      if (!current) {
        return { status: "automation_not_found" as const };
      }
      if (current.centralOwnerProfileId !== input.profileId || current.relation !== "owner") {
        return { status: "owner_mismatch" as const };
      }
      if (current.definitionRevision !== input.expectedRevision) {
        return { status: "version_mismatch" as const };
      }
      let methodText = input.howToCheck;
      if (input.restoreHowToCheckRevision !== undefined) {
        if (
          input.definition ||
          input.enabled !== undefined ||
          methodText !== undefined ||
          !Number.isSafeInteger(input.restoreHowToCheckRevision) ||
          input.restoreHowToCheckRevision < 1
        ) {
          throw new Error("Invalid How to check restore.");
        }
        const version = readProtectedAutomationMethodVersion(
          db,
          input.automationId,
          input.restoreHowToCheckRevision,
        );
        if (!version) {
          return { status: "how_to_check_version_not_found" as const };
        }
        methodText = version.howToCheck;
      }
      const methodOnly =
        methodText !== undefined && input.definition === undefined && input.enabled === undefined;
      const activeRun = !methodOnly && automationHasActiveRun(db, input.automationId);
      if (input.definition && activeRun && current.definition.contextAccess === "isolated") {
        return { status: "automation_busy" as const };
      }
      const edit =
        input.definition &&
        planProtectedAutomationDefinitionEdit(current, { ...input, definition: input.definition });
      if (input.definition && !edit) {
        return { status: "context_change_unavailable" as const };
      }
      const currentBinding = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("protected_automation_job_bindings")
          .select("job_id")
          .where("automation_id", "=", input.automationId),
      ).rows[0];
      if (currentBinding && !methodOnly) {
        return { status: "scheduler_required" as const };
      }
      const nextDefinition = edit?.definition;
      const definition = nextDefinition
        ? storedDefinition(db, input.automationId, nextDefinition)
        : undefined;
      const method =
        methodText === undefined
          ? undefined
          : planProtectedAutomationMethodVersion(db, input.automationId, methodText, {
              atMs: input.now,
              by: "member",
            });
      const currentBytes = readStoredAutomationBytes(db, input.automationId);
      const storage = {
        automationId: input.automationId,
        currentStoredBytes: currentBytes.totalBytes,
        nextStoredBytes:
          (definition?.bytes ?? currentBytes.definitionBytes) +
          currentBytes.methodBytes +
          (method?.deltaBytes ?? 0),
      };
      // A queued or running run was admitted under this revision and rechecks it until delivery.
      // Pause or resume during that run keeps it, so the run finishes and repeats stay idempotent.
      // Revision 1 is never-activated: creation recovery reads it as an unsettled start intent,
      // so a member's pause there must still advance it and supersede that intent.
      const nextRevision =
        !methodOnly && (definition || !activeRun || input.expectedRevision === 1)
          ? input.expectedRevision + 1
          : input.expectedRevision;
      const review = input.reviewedEnable;
      const enabledFromReview =
        review !== undefined &&
        !definition &&
        input.enabled === true &&
        !current.enabled &&
        current.updatedAt === review.pausedUpdatedAt &&
        review.member.profileId === input.profileId &&
        isProtectedAdmissionCurrent(database, review.member);
      requestSqliteWorkerOperationAdmission({
        stage: "transaction",
        facts: { ...admissionFacts, storage },
      });
      if (!methodOnly) {
        executeSqliteQuerySync(
          db,
          kysely
            .updateTable("protected_automations")
            .set({
              ...definition?.columns,
              definition_revision: nextRevision,
              enabled: (input.enabled ?? current.enabled) ? 1 : 0,
              updated_at: edit?.preserveSchedule ? current.updatedAt : input.now,
            })
            .where("id", "=", input.automationId)
            .where("central_owner_profile_id", "=", input.profileId)
            .where("definition_revision", "=", input.expectedRevision),
        );
        if (edit?.preserveSchedule && current.definition.pacing) {
          carryProtectedAutomationCheck(db, input, nextRevision);
        }
        retireProtectedAutomationPersonalReadGrants(db, input.automationId);
      }
      if (method) {
        commitProtectedAutomationMethodVersion(db, method);
      }
      const automation = selectOwnedAutomations(db, input.profileId, input.automationId)[0];
      if (!automation || automation.definitionRevision !== nextRevision) {
        throw new Error("Updated protected automation was not visible at its new revision.");
      }
      const committedStoredBytes = assertStoredAutomationBytes(
        db,
        input.automationId,
        storage.nextStoredBytes,
      );
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: admissionFacts });
      deferSqliteWorkerCommitReceipt(db, {
        ...admissionFacts,
        definitionRevision: nextRevision,
        storage: { ...storage, committedStoredBytes },
      });
      return {
        status: "updated" as const,
        automation,
        ...(enabledFromReview ? { enabledFromReview: true as const } : {}),
      };
    },
    { path: database.path },
    { operationLabel: "protected.automations.patch" },
  );
}
