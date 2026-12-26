import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import {
  ensureProtectedAutomationSchema,
  type ProtectedAutomationDatabase,
} from "./protected-automations.js";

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

const typedDatabase = getNodeSqliteKysely<ProtectedAutomationDatabase>;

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
  ensureProtectedAutomationSchema(database);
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
  ensureProtectedAutomationSchema(database);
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
