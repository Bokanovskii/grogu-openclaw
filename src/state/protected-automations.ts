import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ProtectedAutomationDraft } from "../../packages/gateway-protocol/src/protected.js";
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
import { carryProtectedAutomationCheck } from "./protected-automation-pacing.js";
import { retireProtectedAutomationPersonalReadGrants } from "./protected-automation-personal-read-grants.js";
import {
  assertValidDraft,
  assertStoredDefinitionBytes,
  parseProtectedAutomationDefinition,
  planProtectedAutomationDefinitionEdit,
  storedDefinition,
  storedDefinitionBytes,
  storedDefinitionCharge,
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

export type ProtectedAutomationJobBinding = {
  jobId: string;
  automationId: string;
  centralOwnerProfileId: string;
  definitionRevision: number;
  createdAt: number;
  updatedAt: number;
};

export type BindProtectedAutomationJobResult =
  | { status: "bound"; binding: ProtectedAutomationJobBinding }
  | {
      status:
        | "member_inactive"
        | "automation_not_found"
        | "owner_mismatch"
        | "definition_revision_mismatch"
        | "binding_conflict";
    };

type AutomationRow = ProtectedAutomationDatabase["protected_automations"] & {
  member_role: "owner" | "follower" | null;
};

const typedDatabase = getNodeSqliteKysely<ProtectedAutomationDatabase>;

function ensureSchema(database: OpenClawStateDatabase): void {
  ensureProtectedAdmissionSchema(database);
  ensureAutomationSchema({ database, path: database.path });
}

function toStorageRecord(db: DatabaseSync, row: AutomationRow): ProtectedAutomationStorageRecord {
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
  };
}

export function readProtectedAutomationStorageUsage(
  database: OpenClawStateDatabase,
  profileId: string | null,
): ProtectedAutomationStorageUsage {
  ensureSchema(database);
  const entries = executeSqliteQuerySync(
    database.db,
    typedDatabase(database.db)
      .selectFrom("protected_automations")
      .select([
        "id",
        "central_owner_profile_id as profileId",
        storedDefinitionCharge.as("definitionBytes"),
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
    now: number;
    /** Caller-reserved id makes a retried create return the owned record instead of a duplicate. */
    automationId?: string;
  },
):
  | { status: "created" | "exists"; automation: ProtectedAutomationStorageRecord }
  | { status: "member_inactive" } {
  ensureSchema(database);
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
      const storage = {
        automationId,
        currentStoredBytes: 0,
        nextStoredBytes: definition.bytes,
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
      const automation = selectOwnedAutomations(db, input.profileId, automationId)[0];
      if (!automation) {
        throw new Error("Created protected automation was not visible to its owner.");
      }
      const committedStoredBytes = assertStoredDefinitionBytes(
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
  ensureSchema(database);
  return selectOwnedAutomations(database.db, profileId);
}

export function readProtectedAutomation(
  database: OpenClawStateDatabase,
  input: { profileId: string; automationId: string },
): ProtectedAutomationStorageRecord | undefined {
  ensureSchema(database);
  return selectOwnedAutomations(database.db, input.profileId, input.automationId)[0];
}

export function patchProtectedAutomation(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    automationId: string;
    expectedRevision: number;
    /** Omitted for a pause or resume, which leaves the stored definition unchanged. */
    definition?: ProtectedAutomationDraft;
    expectedResearchTopicIds?: readonly string[];
    topicsOnly?: boolean;
    enabled?: boolean;
    reviewedEnable?: {
      pausedUpdatedAt: number;
      member: ProtectedAdmissionIdentity;
    };
    now: number;
  },
) {
  ensureSchema(database);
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
      if (
        input.expectedResearchTopicIds &&
        !isDeepStrictEqual(
          input.expectedResearchTopicIds,
          current.definition.researchTopicIds ?? [],
        )
      ) {
        return { status: "version_mismatch" as const };
      }
      const activeRun = automationHasActiveRun(db, input.automationId);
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
      if (currentBinding) {
        return { status: "scheduler_required" as const };
      }
      const nextDefinition = edit?.definition;
      const definition = nextDefinition
        ? storedDefinition(db, input.automationId, nextDefinition)
        : undefined;
      const topicsOnly = input.topicsOnly === true;
      if (
        topicsOnly &&
        (!nextDefinition ||
          !input.expectedResearchTopicIds ||
          (input.enabled ?? current.enabled) !== current.enabled ||
          !isDeepStrictEqual(
            {
              ...current.definition,
              contextAccess: current.definition.contextAccess,
              researchTopicIds: undefined,
            },
            { ...nextDefinition, researchTopicIds: undefined },
          ))
      ) {
        return { status: "version_mismatch" as const };
      }
      const currentStoredBytes = storedDefinitionBytes(db, input.automationId);
      const storage = {
        automationId: input.automationId,
        currentStoredBytes,
        nextStoredBytes: definition?.bytes ?? currentStoredBytes,
      };
      // A queued or running run was admitted under this revision and rechecks it until delivery.
      // Pause or resume during that run keeps it, so the run finishes and repeats stay idempotent.
      // Revision 1 is never-activated: creation recovery reads it as an unsettled start intent,
      // so a member's pause there must still advance it and supersede that intent.
      // Follow changes are run state, not a new executable definition. Their separate
      // list comparison leaves the schedule cursor and connector grant on the live revision.
      const nextRevision =
        !topicsOnly && (definition || !activeRun || input.expectedRevision === 1)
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
      executeSqliteQuerySync(
        db,
        kysely
          .updateTable("protected_automations")
          .set({
            ...definition?.columns,
            definition_revision: nextRevision,
            enabled: (input.enabled ?? current.enabled) ? 1 : 0,
            updated_at: topicsOnly || edit?.preserveSchedule ? current.updatedAt : input.now,
          })
          .where("id", "=", input.automationId)
          .where("central_owner_profile_id", "=", input.profileId)
          .where("definition_revision", "=", input.expectedRevision),
      );
      if (edit?.preserveSchedule && current.definition.pacing) {
        carryProtectedAutomationCheck(db, input, nextRevision);
      }
      if (!topicsOnly) {
        retireProtectedAutomationPersonalReadGrants(db, input.automationId);
      }
      const automation = selectOwnedAutomations(db, input.profileId, input.automationId)[0];
      if (!automation || automation.definitionRevision !== nextRevision) {
        throw new Error("Updated protected automation was not visible at its new revision.");
      }
      const committedStoredBytes = assertStoredDefinitionBytes(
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

export function bindProtectedAutomationJob(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    automationId: string;
    jobId: string;
    definitionRevision: number;
    now: number;
  },
): BindProtectedAutomationJobResult {
  ensureSchema(database);
  const admissionFacts = {
    kind: "protected-automation",
    action: "bind-job",
    profileId: input.profileId,
    automationId: input.automationId,
    jobId: input.jobId,
    definitionRevision: input.definitionRevision,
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
      const automation = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("protected_automations")
          .select(["central_owner_profile_id", "definition_revision"])
          .where("id", "=", input.automationId),
      ).rows[0];
      if (!automation) {
        return { status: "automation_not_found" as const };
      }
      if (
        automation.central_owner_profile_id !== input.profileId ||
        !executeSqliteQuerySync(
          db,
          kysely
            .selectFrom("protected_automation_members")
            .select("automation_id")
            .where("automation_id", "=", input.automationId)
            .where("profile_id", "=", input.profileId)
            .where("role", "=", "owner"),
        ).rows[0]
      ) {
        return { status: "owner_mismatch" as const };
      }
      if (automation.definition_revision !== input.definitionRevision) {
        return { status: "definition_revision_mismatch" as const };
      }
      const bindingByAutomation = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("protected_automation_job_bindings")
          .selectAll()
          .where("automation_id", "=", input.automationId),
      ).rows[0];
      const bindingByJob = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("protected_automation_job_bindings")
          .select("automation_id")
          .where("job_id", "=", input.jobId),
      ).rows[0];
      if (
        (bindingByAutomation && bindingByAutomation.job_id !== input.jobId) ||
        (bindingByJob && bindingByJob.automation_id !== input.automationId)
      ) {
        return { status: "binding_conflict" as const };
      }
      if (bindingByAutomation) {
        executeSqliteQuerySync(
          db,
          kysely
            .updateTable("protected_automation_job_bindings")
            .set({
              central_owner_profile_id: input.profileId,
              definition_revision: input.definitionRevision,
              updated_at: input.now,
            })
            .where("automation_id", "=", input.automationId),
        );
        const result = {
          status: "bound" as const,
          binding: {
            jobId: bindingByAutomation.job_id,
            automationId: bindingByAutomation.automation_id,
            centralOwnerProfileId: input.profileId,
            definitionRevision: input.definitionRevision,
            createdAt: bindingByAutomation.created_at,
            updatedAt: input.now,
          },
        };
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: admissionFacts });
        deferSqliteWorkerCommitReceipt(db, admissionFacts);
        return result;
      }
      executeSqliteQuerySync(
        db,
        kysely.insertInto("protected_automation_job_bindings").values({
          job_id: input.jobId,
          automation_id: input.automationId,
          central_owner_profile_id: input.profileId,
          definition_revision: input.definitionRevision,
          created_at: input.now,
          updated_at: input.now,
        }),
      );
      const result = {
        status: "bound" as const,
        binding: {
          jobId: input.jobId,
          automationId: input.automationId,
          centralOwnerProfileId: input.profileId,
          definitionRevision: input.definitionRevision,
          createdAt: input.now,
          updatedAt: input.now,
        },
      };
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: admissionFacts });
      deferSqliteWorkerCommitReceipt(db, admissionFacts);
      return result;
    },
    { path: database.path },
    { operationLabel: "protected.automations.bind-job" },
  );
}

export function readProtectedAutomationJobBinding(
  database: OpenClawStateDatabase,
  jobId: string,
): ProtectedAutomationJobBinding | undefined {
  ensureSchema(database);
  const row = executeSqliteQuerySync(
    database.db,
    typedDatabase(database.db)
      .selectFrom("protected_automation_job_bindings")
      .selectAll()
      .where("job_id", "=", jobId),
  ).rows[0];
  if (!row) {
    return undefined;
  }
  return {
    jobId: row.job_id,
    automationId: row.automation_id,
    centralOwnerProfileId: row.central_owner_profile_id,
    definitionRevision: row.definition_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
