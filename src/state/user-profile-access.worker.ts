import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { runSqliteDeferredTransactionSync } from "../infra/sqlite-transaction.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import {
  selectCurrentProtectedAdmission,
  type ProtectedAdmissionIdentity,
} from "./protected-admission-current.js";
import { readProtectedTelemetryAccess } from "./protected-admission-people.js";
import {
  bindProtectedProfileInTransaction,
  ensureProtectedAdmissionSchema,
} from "./protected-admission.js";
import { selectResolvedUserProfileMetadataById } from "./user-profiles-internal.js";
import type { WorkerOperationContext } from "./worker-operation-registry.js";

type Session = { sessionHash: string; profileId: string; expiresAt: number };
const sessionExpirySweepIntervalMs = 60_000;
const protectedActivityRefreshMs = 60_000;
const lastSessionExpirySweep = new WeakMap<DatabaseSync, number>();
const ensureSessions = createOpenClawStateSchemaEnsurer({
  table: "user_profile_access_sessions",
  operationLabel: "userProfiles.access.sessions.schema",
});
export const ensureUserProfileAccessDenialsSchema = createOpenClawStateSchemaEnsurer({
  table: "user_profile_access_denials",
  operationLabel: "userProfiles.access.denials.schema",
});

export function updateUserProfileAccess(
  input:
    | ({
        action: "admit";
        protectedIdentity?: { issuer: string; subject: string };
        includeTelemetryAccess?: true;
      } & Session)
    | ({ action: "validate" | "logout" } & Session)
    | ({ action: "protected-profile-current" } & ProtectedAdmissionIdentity)
    | { action: "revoke"; profileId: string },
  { open, stateOptions }: WorkerOperationContext,
): { accepted: boolean; telemetryAccess?: true } {
  const database = open();
  const options = { ...stateOptions(), database };
  ensureSessions(options);
  ensureUserProfileAccessDenialsSchema(options);
  if (input.action === "admit" && input.protectedIdentity) {
    ensureProtectedAdmissionSchema(database);
  }
  const queries = getNodeSqliteKysely<DB>(database.db);
  const currentProfile = () =>
    selectResolvedUserProfileMetadataById(database.db, input.profileId)?.id === input.profileId;
  const isDenied = () =>
    executeSqliteQuerySync(
      database.db,
      queries
        .selectFrom("user_profile_access_denials")
        .select("profile_id")
        .where("profile_id", "=", input.profileId),
    ).rows.length !== 0;
  if (input.action === "protected-profile-current") {
    const accepted = runSqliteDeferredTransactionSync(
      database.db,
      () =>
        currentProfile() &&
        !isDenied() &&
        executeSqliteQuerySync(database.db, selectCurrentProtectedAdmission(database, input)).rows
          .length > 0,
    );
    return { accepted };
  }
  const readSession = (sessionHash: string) =>
    executeSqliteQuerySync(
      database.db,
      queries
        .selectFrom("user_profile_access_sessions")
        .selectAll()
        .where("session_hash", "=", sessionHash),
    ).rows[0];
  const isCurrentSession = (session: Session, row: ReturnType<typeof readSession>) =>
    row?.profile_id === session.profileId &&
    row.expires_at === session.expiresAt &&
    row.revoked === 0;
  if (input.action === "validate") {
    const accepted = runSqliteDeferredTransactionSync(
      database.db,
      () =>
        currentProfile() &&
        !isDenied() &&
        input.expiresAt > Date.now() &&
        isCurrentSession(input, readSession(input.sessionHash)),
    );
    return { accepted };
  }
  let sweptAt: number | undefined;
  const result = runOpenClawStateWriteTransaction(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: input.action });
      let accepted = false;
      let telemetryAccess: true | undefined;
      if (currentProfile()) {
        if (input.action === "revoke") {
          executeSqliteQuerySync(
            db,
            queries
              .insertInto("user_profile_access_denials")
              .values({ profile_id: input.profileId })
              .onConflict((conflict) => conflict.doNothing()),
          );
          accepted = true;
        } else if (input.action === "logout") {
          executeSqliteQuerySync(
            db,
            queries
              .updateTable("user_profile_access_sessions")
              .set({ revoked: 1 })
              .where("session_hash", "=", input.sessionHash)
              .where("profile_id", "=", input.profileId),
          );
          accepted = true;
        } else if (!isDenied()) {
          const now = Date.now();
          if (input.expiresAt > now) {
            const lastSweep = lastSessionExpirySweep.get(db);
            const sweepTime = performance.now();
            if (lastSweep === undefined || sweepTime - lastSweep >= sessionExpirySweepIntervalMs) {
              executeSqliteQuerySync(
                db,
                queries.deleteFrom("user_profile_access_sessions").where("expires_at", "<=", now),
              );
              sweptAt = sweepTime;
            }
            const row = readSession(input.sessionHash);
            if (!row || row.expires_at <= now) {
              // Preserve renewal of an expired hash even between full sweeps.
              if (row) {
                executeSqliteQuerySync(
                  db,
                  queries
                    .deleteFrom("user_profile_access_sessions")
                    .where("session_hash", "=", input.sessionHash),
                );
              }
              executeSqliteQuerySync(
                db,
                queries.insertInto("user_profile_access_sessions").values({
                  session_hash: input.sessionHash,
                  profile_id: input.profileId,
                  expires_at: input.expiresAt,
                  revoked: 0,
                }),
              );
              accepted = true;
            } else {
              accepted = isCurrentSession(input, row);
            }
            if (accepted && input.action === "admit" && input.protectedIdentity) {
              bindProtectedProfileInTransaction(
                db,
                { ...input.protectedIdentity, profileId: input.profileId, now },
                protectedActivityRefreshMs,
              );
              if (
                input.includeTelemetryAccess &&
                readProtectedTelemetryAccess(db, {
                  ...input.protectedIdentity,
                  profileId: input.profileId,
                })
              ) {
                telemetryAccess = true;
              }
            }
          }
        }
      }
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: input.action });
      return { accepted, ...(telemetryAccess && { telemetryAccess }) };
    },
    options,
    { operationLabel: "userProfiles.access.update" },
  );
  if (sweptAt !== undefined) {
    lastSessionExpirySweep.set(database.db, sweptAt);
  }
  return result;
}
