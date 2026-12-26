import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import {
  ensureProtectedAdmissionSchema,
  type ProtectedAdmission,
  type ProtectedAdmissionDatabase,
} from "./protected-admission.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

type TelemetryAuthority = { issuer: string; ownerSubject: string };
type TelemetryTarget = { issuer: string; subject: string; profileId: string };
type TelemetryUpdate = TelemetryAuthority & { id: string; enabled: boolean };

function isTelemetryMember(
  person: { issuer: string; status: ProtectedAdmission["status"]; subject: string | null },
  authority: TelemetryAuthority,
): boolean {
  return (
    person.issuer === authority.issuer &&
    person.status === "approved" &&
    person.subject !== authority.ownerSubject &&
    !person.subject?.startsWith("service-token:")
  );
}

function listProtectedAdmissions(
  database: OpenClawStateDatabase,
  telemetryAuthority?: TelemetryAuthority,
): ProtectedAdmission[] {
  ensureProtectedAdmissionSchema(database);
  const rows = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<ProtectedAdmissionDatabase>(database.db)
      .selectFrom("protected_admissions as admission")
      .leftJoin("protected_policy_sync as sync", "sync.admission_id", "admission.id")
      .select([
        "admission.id",
        "admission.email",
        "admission.issuer",
        "admission.subject",
        "admission.profile_id",
        "admission.last_active_at",
        "admission.status",
        "admission.revision",
        "sync.state as policy_state",
      ])
      .$if(telemetryAuthority !== undefined, (query) => query.select("admission.telemetry_access"))
      .orderBy("admission.updated_at", "desc"),
  ).rows;
  return rows.map((row) => {
    const person: ProtectedAdmission = {
      id: row.id,
      email: row.email,
      issuer: row.issuer,
      subject: row.subject ?? undefined,
      profileId: row.profile_id ?? undefined,
      lastActiveAt: row.last_active_at ?? undefined,
      status: row.status,
      revision: row.revision,
      policyState: row.policy_state ?? undefined,
    };
    if (telemetryAuthority && isTelemetryMember(row, telemetryAuthority)) {
      person.telemetryAccess = row.telemetry_access === 1;
    }
    return person;
  });
}

export function readProtectedTelemetryAccess(db: DatabaseSync, input: TelemetryTarget): boolean {
  return Boolean(
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<ProtectedAdmissionDatabase>(db)
        .selectFrom("protected_admissions")
        .select("id")
        .where("issuer", "=", input.issuer)
        .where("subject", "=", input.subject)
        .where("profile_id", "=", input.profileId)
        .where("status", "=", "approved")
        .where("telemetry_access", "=", 1),
    ).rows[0],
  );
}

function setProtectedTelemetryAccess(
  database: OpenClawStateDatabase,
  input: TelemetryUpdate,
): boolean | undefined {
  ensureProtectedAdmissionSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: input });
      const queries = getNodeSqliteKysely<ProtectedAdmissionDatabase>(db);
      const row = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_admissions")
          .select(["id", "issuer", "subject", "status"])
          .where("id", "=", input.id),
      ).rows[0];
      if (!row || !isTelemetryMember(row, input)) {
        return undefined;
      }
      executeSqliteQuerySync(
        db,
        queries
          .updateTable("protected_admissions")
          .set({ telemetry_access: input.enabled ? 1 : 0 })
          .where("id", "=", row.id),
      );
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: input });
      return input.enabled;
    },
    { path: database.path },
    { operationLabel: "protected.admission.telemetry-access" },
  );
}

export const protectedAdmissionPeopleOperations = {
  "protectedAccess.listAdmissions": (input: TelemetryAuthority | undefined, { open }) =>
    listProtectedAdmissions(open(), input),
  "protectedAccess.telemetryAccess.read": (input: TelemetryTarget, { open }) =>
    readProtectedTelemetryAccess(open().db, input),
  "protectedAccess.telemetryAccess.set": (input: TelemetryUpdate, { open }) =>
    setProtectedTelemetryAccess(open(), input),
} satisfies WorkerOperationHandlers;
