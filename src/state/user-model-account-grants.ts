import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { runSqliteDeferredTransactionSync } from "../infra/sqlite-transaction.js";
import { isSqliteStorageValueEncryptionStrict } from "../storage/sqlite-encryption.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "./openclaw-state-db-readonly.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabaseOptions,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import { removeProtectedDelegatedModelUsage } from "./protected-delegated-model-usage.js";
import type { ProtectedStoredDataEntry } from "./protected-feedback.js";
import { isActiveMember, readDisplayName } from "./protected-sharing.js";
import { readSelectedUserModelAccountInDatabase } from "./user-model-accounts.js";
import { publishUserModelAccountGrantChange } from "./user-profile-events.js";
import { selectResolvedUserProfileMetadataById } from "./user-profiles-internal.js";

type GrantRow = {
  id: string;
  grantor_profile_id: string;
  recipient_profile_id: string;
  provider: "github-copilot";
  model_id: string;
  auth_profile_id: string;
  created_at: number;
  storage_bytes: number;
  uncached_input_limit: number | null;
  output_limit: number | null;
};
export type UserModelAccountGrantLimits = {
  uncachedInput24h: number | null;
  output24h: number | null;
};
const grantLimits = (row: GrantRow): UserModelAccountGrantLimits => ({
  uncachedInput24h: row.uncached_input_limit ?? null,
  output24h: row.output_limit ?? null,
});
type GrantsDatabase = { user_model_account_grants: GrantRow };
export type UserModelAccountGrant = {
  id: string;
  grantor: { personId: string; displayName: string };
  recipient: { personId: string; displayName: string };
  provider: "github-copilot";
  modelId: string;
  status: "ready" | "unavailable";
};
type GrantInput = {
  profileId: string;
  recipientProfileId: string;
  modelId: string;
  authProfileId: string;
  grantId: string;
  now: number;
  storageOverheadBytes: number;
};
function grantFields(input: GrantInput) {
  return {
    id: input.grantId,
    grantor_profile_id: input.profileId,
    recipient_profile_id: input.recipientProfileId,
    provider: "github-copilot" as const,
    model_id: input.modelId,
    auth_profile_id: input.authProfileId,
    created_at: input.now,
  };
}
export function userModelAccountGrantStorageBytes(input: GrantInput) {
  return input.storageOverheadBytes + Buffer.byteLength(JSON.stringify(grantFields(input)), "utf8");
}
const queries = (db: DatabaseSync) => getNodeSqliteKysely<GrantsDatabase>(db);
const ensureSchema = createOpenClawStateSchemaEnsurer({
  table: "user_model_account_grants",
  migrateExistingTables: ["user_model_account_grants"],
  indexes: ["idx_user_model_account_grants_grantor", "idx_user_model_account_grants_recipient"],
  endMarker: "ON user_model_account_grants(recipient_profile_id, id);\n",
  operationLabel: "users.model-accounts.grants.schema",
});
function hasGrants(db: DatabaseSync) {
  const facts = getAdmittedSqliteSchemaFacts(db);
  if (!facts) {
    throw new Error("Model grants require admitted database schema facts.");
  }
  return facts.tables.has("user_model_account_grants");
}
function activeProfile(db: DatabaseSync, profileId: string) {
  const profile = selectResolvedUserProfileMetadataById(db, profileId);
  return profile?.id === profileId && !profile.merged_into && isActiveMember(db, profileId);
}
function requireMember(db: DatabaseSync, profileId: string) {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    throw new Error("Model grants require protected encrypted storage.");
  }
  if (!activeProfile(db, profileId)) {
    throw new Error("Model grant member is unavailable.");
  }
}
function eligibleAccount(db: DatabaseSync, profileId: string, provider: GrantRow["provider"]) {
  const account = readSelectedUserModelAccountInDatabase(db, profileId, provider, true);
  return account?.credential.type === "token" &&
    account.credential.token &&
    (account.credential.expires === undefined || account.credential.expires > Date.now())
    ? account
    : undefined;
}
function selectedAccount(db: DatabaseSync, row: GrantRow) {
  if (!activeProfile(db, row.grantor_profile_id) || !activeProfile(db, row.recipient_profile_id)) {
    return undefined;
  }
  const account = eligibleAccount(db, row.grantor_profile_id, row.provider);
  return account?.id === row.auth_profile_id ? account : undefined;
}
function project(
  db: DatabaseSync,
  row: GrantRow,
  ready = Boolean(selectedAccount(db, row)),
  displayName = (id: string) => readDisplayName(db, id),
): UserModelAccountGrant {
  return {
    id: row.id,
    grantor: {
      personId: row.grantor_profile_id,
      displayName: displayName(row.grantor_profile_id),
    },
    recipient: {
      personId: row.recipient_profile_id,
      displayName: displayName(row.recipient_profile_id),
    },
    provider: row.provider,
    modelId: row.model_id,
    status: ready ? "ready" : "unavailable",
  };
}
const storedEntry = (row: GrantRow): ProtectedStoredDataEntry => ({
  id: `model-account-grant:${row.id}`,
  profileId: row.grantor_profile_id,
  bytes: row.storage_bytes,
});

export function listUserModelAccountGrants(
  input: { profileId: string; cursor?: string },
  options: OpenClawStateDatabaseOptions = {},
) {
  return (
    withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
      requireMember(db, input.profileId);
      if (!hasGrants(db)) {
        return { grants: [], nextCursor: undefined };
      }
      return runSqliteDeferredTransactionSync(db, () => {
        let query = queries(db)
          .selectFrom("user_model_account_grants")
          .selectAll()
          .where((eb) =>
            eb.or([
              eb("grantor_profile_id", "=", input.profileId),
              eb("recipient_profile_id", "=", input.profileId),
            ]),
          )
          .orderBy("id")
          .limit(101);
        if (input.cursor) {
          query = query.where("id", ">", input.cursor);
        }
        const rows = executeSqliteQuerySync(db, query).rows;
        const page = rows.slice(0, 100);
        return {
          grants: page.map((row) => project(db, row)),
          nextCursor: rows.length > 100 ? page.at(-1)?.id : undefined,
        };
      });
    }, options) ?? { grants: [], nextCursor: undefined }
  );
}

export function listOutgoingUserModelAccountGrants(
  input: { profileId: string },
  options: OpenClawStateDatabaseOptions = {},
) {
  return (
    withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
      requireMember(db, input.profileId);
      if (!hasGrants(db)) {
        return [];
      }
      return runSqliteDeferredTransactionSync(db, () => {
        const rows = executeSqliteQuerySync(
          db,
          queries(db)
            .selectFrom("user_model_account_grants")
            .selectAll()
            .where("grantor_profile_id", "=", input.profileId)
            .orderBy(["recipient_profile_id", "model_id", "id"]),
        ).rows;
        const account = eligibleAccount(db, input.profileId, "github-copilot");
        const people = new Map<string, { name: string; active: boolean }>();
        const person = (id: string) => {
          let result = people.get(id);
          if (!result) {
            result = { name: readDisplayName(db, id), active: activeProfile(db, id) };
            people.set(id, result);
          }
          return result;
        };
        return rows.map((row) =>
          Object.assign(
            project(
              db,
              row,
              account?.id === row.auth_profile_id && person(row.recipient_profile_id).active,
              (id) => person(id).name,
            ),
            { limits: grantLimits(row) },
          ),
        );
      });
    }, options) ?? []
  );
}

export function setUserModelAccountGrantLimits(
  input: {
    profileId: string;
    grantId: string;
    limits: UserModelAccountGrantLimits;
    assertCurrent: (stage: "transaction" | "commit") => void;
  },
  options: OpenClawStateDatabaseOptions = {},
) {
  const { uncachedInput24h, output24h } = input.limits;
  if (
    [uncachedInput24h, output24h].some(
      (limit) => limit !== null && (!Number.isSafeInteger(limit) || limit < 1),
    )
  ) {
    throw new Error("Model grant limits are invalid.");
  }
  ensureSchema(options);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requireMember(db, input.profileId);
      input.assertCurrent("transaction");
      const row = executeSqliteQueryTakeFirstSync(
        db,
        queries(db)
          .updateTable("user_model_account_grants")
          .set({ uncached_input_limit: uncachedInput24h, output_limit: output24h })
          .where("id", "=", input.grantId)
          .where("grantor_profile_id", "=", input.profileId)
          .returningAll(),
      );
      if (!row) {
        return undefined;
      }
      const grant = { ...project(db, row), limits: grantLimits(row) };
      input.assertCurrent("commit");
      return grant;
    },
    options,
    { operationLabel: "users.model-accounts.grants.limits" },
  );
}

export function readSelectedUserModelAccountGrantInDatabase(
  db: DatabaseSync,
  input: { profileId: string; grantId: string; modelId: string },
) {
  requireMember(db, input.profileId);
  if (!hasGrants(db)) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    queries(db)
      .selectFrom("user_model_account_grants")
      .selectAll()
      .where("id", "=", input.grantId)
      .where("recipient_profile_id", "=", input.profileId)
      .where("model_id", "=", input.modelId),
  );
  const account = row && selectedAccount(db, row);
  return row && account
    ? { grant: project(db, row, true), account, limits: grantLimits(row) }
    : undefined;
}

export function readSelectedUserModelAccountGrant(
  input: Parameters<typeof readSelectedUserModelAccountGrantInDatabase>[1],
  options: OpenClawStateDatabaseOptions = {},
) {
  return withExistingOpenClawStateDatabaseReadOnly(
    ({ db }) =>
      runSqliteDeferredTransactionSync(db, () =>
        readSelectedUserModelAccountGrantInDatabase(db, input),
      ),
    options,
  );
}

export function createUserModelAccountGrant(
  input: GrantInput & {
    assertCurrent: (stage: "transaction" | "commit") => void;
  },
  options: OpenClawStateDatabaseOptions = {},
) {
  if (!Number.isSafeInteger(input.storageOverheadBytes) || input.storageOverheadBytes < 0) {
    throw new Error("Model grant storage overhead is invalid.");
  }
  if (!Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("Model grant creation time is invalid.");
  }
  ensureSchema(options);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requireMember(db, input.profileId);
      requireMember(db, input.recipientProfileId);
      if (input.profileId === input.recipientProfileId) {
        throw new Error("A model grant requires another member.");
      }
      const account = readSelectedUserModelAccountInDatabase(
        db,
        input.profileId,
        "github-copilot",
        true,
      );
      if (
        !account ||
        account.id !== input.authProfileId ||
        account.credential.type !== "token" ||
        !account.credential.token ||
        (account.credential.expires !== undefined && account.credential.expires <= Date.now())
      ) {
        throw new Error("Model grant account changed or requires reconnection.");
      }
      const existing = executeSqliteQueryTakeFirstSync(
        db,
        queries(db)
          .selectFrom("user_model_account_grants")
          .selectAll()
          .where("grantor_profile_id", "=", input.profileId)
          .where("recipient_profile_id", "=", input.recipientProfileId)
          .where("provider", "=", "github-copilot")
          .where("model_id", "=", input.modelId)
          .where("auth_profile_id", "=", input.authProfileId),
      );
      if (existing) {
        input.assertCurrent("transaction");
        return { created: false, grant: project(db, existing), entries: [] };
      }
      const row: GrantRow = {
        ...grantFields(input),
        storage_bytes: userModelAccountGrantStorageBytes(input),
        uncached_input_limit: null,
        output_limit: null,
      };
      input.assertCurrent("transaction");
      executeSqliteQuerySync(db, queries(db).insertInto("user_model_account_grants").values(row));
      publishUserModelAccountGrantChange(db, row.id);
      input.assertCurrent("commit");
      return { created: true, grant: project(db, row), entries: [storedEntry(row)] };
    },
    options,
    { operationLabel: "users.model-accounts.grants.create" },
  );
}

export function revokeUserModelAccountGrant(
  input: {
    profileId: string;
    grantId: string;
    assertCurrent: (stage: "transaction" | "commit") => void;
  },
  options: OpenClawStateDatabaseOptions = {},
) {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      requireMember(db, input.profileId);
      if (!hasGrants(db)) {
        return undefined;
      }
      input.assertCurrent("transaction");
      const row = executeSqliteQueryTakeFirstSync(
        db,
        queries(db)
          .deleteFrom("user_model_account_grants")
          .where("id", "=", input.grantId)
          .where("grantor_profile_id", "=", input.profileId)
          .returningAll(),
      );
      if (!row) {
        return undefined;
      }
      publishUserModelAccountGrantChange(db, row.id);
      input.assertCurrent("commit");
      return [storedEntry(row)];
    },
    options,
    { operationLabel: "users.model-accounts.grants.revoke" },
  );
}

export function removeUserModelAccountGrantsForProfile(
  db: DatabaseSync,
  profileId: string,
): ProtectedStoredDataEntry[] {
  removeProtectedDelegatedModelUsage(db, profileId);
  if (!hasGrants(db)) {
    return [];
  }
  const rows = executeSqliteQuerySync(
    db,
    queries(db)
      .deleteFrom("user_model_account_grants")
      .where((eb) =>
        eb.or([
          eb("grantor_profile_id", "=", profileId),
          eb("recipient_profile_id", "=", profileId),
        ]),
      )
      .returningAll(),
  ).rows;
  publishUserModelAccountGrantChange(db, ...rows.map((row) => row.id));
  return rows.map(storedEntry);
}

export function readUserModelAccountGrantStorage(
  options: OpenClawStateDatabaseOptions = {},
): ProtectedStoredDataEntry[] {
  return (
    withExistingOpenClawStateDatabaseReadOnly(
      ({ db }) =>
        hasGrants(db)
          ? executeSqliteQuerySync(
              db,
              queries(db).selectFrom("user_model_account_grants").selectAll(),
            ).rows.map(storedEntry)
          : [],
      options,
    ) ?? []
  );
}
