import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import {
  isProtectedAdmissionCurrent,
  type ProtectedAdmissionIdentity,
} from "./protected-admission-current.js";
import { parseProtectedAutomationDefinition } from "./protected-automation-storage-codec.js";
import type { ProtectedAutomationDatabase } from "./protected-automations.js";

type ConnectorKind = "gmail" | "calendar" | "messages";
type Binding = {
  connectionId: string;
  connectionGeneration: string;
  /** Opaque identity of an immutable, bounded policy reviewed by the owner. */
  policyId: string;
};
type Scope = { automationId: string; definitionRevision: number; kind: ConnectorKind };
export type ProtectedAutomationPersonalReadGrantCommand = Scope &
  (
    | { action: "prepare"; binding: Binding }
    | { action: "approve" | "revoke"; epoch: string }
    | { action: "check"; epoch: string; binding: Binding }
  );
export type ProtectedAutomationPersonalReadGrantInput = {
  command: ProtectedAutomationPersonalReadGrantCommand;
  member: ProtectedAdmissionIdentity;
};

const table = "protected_automation_personal_read_grants";
const ensureSchema = createSqliteSchemaEnsurer(
  () => extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, table),
  { tables: [table] },
);
type GrantDatabase = ProtectedAutomationDatabase & {
  [table]: {
    automation_id: string;
    kind: ConnectorKind;
    epoch: string;
    state: "review" | "approved" | "retired";
    admission_id: string | null;
    admission_revision: number | null;
    definition_revision: number | null;
    connection_id: string | null;
    connection_generation: string | null;
    policy_id: string | null;
  };
};
const queries = (db: DatabaseSync) => getNodeSqliteKysely<GrantDatabase>(db);
const retired = () => ({
  state: "retired" as const,
  epoch: randomUUID(),
  admission_id: null,
  admission_revision: null,
  definition_revision: null,
  connection_id: null,
  connection_generation: null,
  policy_id: null,
});

function admittedTables(db: DatabaseSync) {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Personal read grants require admitted automation storage.");
  }
  return schema.tables;
}

/** Only called inside a committed definition mutation's transaction. */
export function retireProtectedAutomationPersonalReadGrants(db: DatabaseSync, id: string) {
  if (!db.isTransaction) {
    throw new Error("Personal read grant retirement requires the definition transaction.");
  }
  if (admittedTables(db).has(table)) {
    executeSqliteQuerySync(
      db,
      queries(db).updateTable(table).set(retired()).where("automation_id", "=", id),
    );
  }
}

function applyGrantCommand(
  database: OpenClawStateDatabase,
  { member, command }: ProtectedAutomationPersonalReadGrantInput,
) {
  const { db } = database;
  const k = queries(db);
  const tables = admittedTables(db);
  if (!tables.has("protected_admissions") || !isProtectedAdmissionCurrent(database, member)) {
    return { status: "owner_required" as const };
  }
  if (!tables.has("protected_automations")) {
    return { status: "not_found" as const };
  }
  const automation = executeSqliteQuerySync(
    db,
    k
      .selectFrom("protected_automations as automation")
      .innerJoin("protected_automation_members as owner", (join) =>
        join
          .onRef("owner.automation_id", "=", "automation.id")
          .onRef("owner.profile_id", "=", "automation.central_owner_profile_id")
          .on("owner.role", "=", "owner"),
      )
      .leftJoin(
        "protected_automation_job_bindings as binding",
        "binding.automation_id",
        "automation.id",
      )
      .select([
        "automation.id",
        "automation.enabled",
        "automation.definition_revision",
        "automation.definition_json",
        "automation.pacing_min_ms",
        "automation.pacing_max_ms",
        "binding.job_id",
      ])
      .where("automation.id", "=", command.automationId)
      .where("owner.profile_id", "=", member.profileId),
  ).rows[0];
  if (!automation) {
    return { status: "not_found" as const };
  }
  if (automation.definition_revision !== command.definitionRevision) {
    return { status: "version_mismatch" as const };
  }
  if (command.action !== "revoke") {
    if (
      automation.job_id !== null ||
      parseProtectedAutomationDefinition(db, automation).contextAccess === "isolated"
    ) {
      return { status: "unsupported_automation" as const };
    }
    if (!automation.enabled) {
      return { status: "automation_paused" as const };
    }
  }

  const slot = { automation_id: command.automationId, kind: command.kind };
  if (command.action === "prepare") {
    ensureSchema(db);
    const epoch = randomUUID();
    const review = {
      epoch,
      state: "review" as const,
      admission_id: member.id,
      admission_revision: member.revision,
      definition_revision: command.definitionRevision,
      connection_id: command.binding.connectionId,
      connection_generation: command.binding.connectionGeneration,
      policy_id: command.binding.policyId,
    };
    executeSqliteQuerySync(
      db,
      k
        .insertInto(table)
        .values({ ...slot, ...review })
        .onConflict((conflict) => conflict.columns(["automation_id", "kind"]).doUpdateSet(review)),
    );
    return { status: "review_prepared" as const, epoch };
  }

  if (!tables.has(table)) {
    return { status: "needs_review" as const };
  }
  const current = executeSqliteQuerySync(
    db,
    k
      .selectFrom(table)
      .selectAll()
      .where("automation_id", "=", slot.automation_id)
      .where("kind", "=", slot.kind),
  ).rows[0];
  if (
    !current ||
    current.state === "retired" ||
    current.admission_id !== member.id ||
    current.admission_revision !== member.revision ||
    current.definition_revision !== command.definitionRevision
  ) {
    return { status: "needs_review" as const };
  }
  if (current.epoch !== command.epoch) {
    return { status: "binding_mismatch" as const };
  }
  if (command.action === "check") {
    if (current.state !== "approved") {
      return { status: "needs_review" as const };
    }
    const { connectionId, connectionGeneration, policyId } = command.binding;
    return current.connection_id === connectionId &&
      current.connection_generation === connectionGeneration &&
      current.policy_id === policyId
      ? { status: "grant_matches" as const }
      : { status: "binding_mismatch" as const };
  }
  if (command.action === "approve" && current.state !== "review") {
    return { status: "needs_review" as const };
  }
  const next =
    command.action === "approve" ? { state: "approved" as const, epoch: randomUUID() } : retired();
  executeSqliteQuerySync(
    db,
    k
      .updateTable(table)
      .set(next)
      .where("automation_id", "=", slot.automation_id)
      .where("kind", "=", slot.kind),
  );
  return command.action === "approve"
    ? { status: "grant_recorded" as const, epoch: next.epoch }
    : { status: "revoked" as const };
}

export function runProtectedAutomationPersonalReadGrant(
  database: OpenClawStateDatabase,
  input: ProtectedAutomationPersonalReadGrantInput,
) {
  const { command } = input;
  if (
    !["gmail", "calendar", "messages"].includes(command.kind) ||
    !["prepare", "approve", "revoke", "check"].includes(command.action) ||
    !Number.isSafeInteger(command.definitionRevision) ||
    command.definitionRevision < 1 ||
    ((command.action === "prepare" || command.action === "check") &&
      ![
        command.binding.connectionId,
        command.binding.connectionGeneration,
        command.binding.policyId,
      ].every((id) => typeof id === "string" && /^[A-Za-z0-9._:-]{1,256}$/u.test(id)))
  ) {
    throw new TypeError("Invalid scheduled personal read grant scope.");
  }
  return runOpenClawStateWriteTransaction(
    (current) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: input });
      const result = applyGrantCommand(current, input);
      if (
        result.status === "review_prepared" ||
        result.status === "grant_recorded" ||
        result.status === "revoked"
      ) {
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: input });
        deferSqliteWorkerCommitReceipt(current.db, result);
      }
      return result;
    },
    { database, path: database.path },
    { operationLabel: "protected.automations.personalReadGrant" },
  );
}
