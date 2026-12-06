import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import type { ProtectedAdmissionDatabase } from "./protected-admission.js";

export type ProtectedAdmissionIdentity = {
  id: string;
  profileId: string;
  issuer: string;
  subject: string;
  revision: number;
};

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
