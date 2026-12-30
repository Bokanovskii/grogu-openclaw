import type { DatabaseSync } from "node:sqlite";
import type { Expression } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import type { ProtectedAdmissionDatabase } from "./protected-admission.js";

export type ProtectedAdmissionIdentity = {
  id: string;
  profileId: string;
  issuer: string;
  subject: string;
  revision: number;
};

export function selectActiveProtectedMember(
  db: DatabaseSync,
  profileId: string | Expression<string>,
) {
  const membership = getNodeSqliteKysely<
    Pick<ProtectedAdmissionDatabase, "protected_admissions"> & {
      user_profile_access_denials: { profile_id: string };
    }
  >(db)
    .selectFrom("protected_admissions as admission")
    .select("admission.profile_id")
    .where("admission.profile_id", "=", profileId)
    .where("admission.status", "=", "approved");
  return tableExists(db, "user_profile_access_denials")
    ? membership.where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("user_profile_access_denials as denial")
              .select("denial.profile_id")
              .whereRef("denial.profile_id", "=", "admission.profile_id"),
          ),
        ),
      )
    : membership;
}

export function selectCurrentProtectedAdmission(
  database: OpenClawStateDatabase,
  input: ProtectedAdmissionIdentity,
) {
  return getNodeSqliteKysely<ProtectedAdmissionDatabase>(database.db)
    .selectFrom("protected_admissions")
    .select("id")
    .where("id", "=", input.id)
    .where("profile_id", "=", input.profileId)
    .where("issuer", "=", input.issuer)
    .where("subject", "=", input.subject)
    .where("revision", "=", input.revision)
    .where("status", "=", "approved");
}

export function isProtectedAdmissionCurrent(
  database: OpenClawStateDatabase,
  input: ProtectedAdmissionIdentity,
): boolean {
  return Boolean(
    executeSqliteQuerySync(database.db, selectCurrentProtectedAdmission(database, input)).rows[0],
  );
}

export function isProtectedAdmissionActive(
  database: OpenClawStateDatabase,
  input: ProtectedAdmissionIdentity,
): boolean {
  const { db } = database;
  return (
    isProtectedAdmissionCurrent(database, input) &&
    !executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<{ user_profile_access_denials: { profile_id: string } }>(db)
        .selectFrom("user_profile_access_denials")
        .select("profile_id")
        .where("profile_id", "=", input.profileId),
    ).rows[0]
  );
}
