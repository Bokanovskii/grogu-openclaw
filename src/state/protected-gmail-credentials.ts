import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  openSecretStoreValue,
  sealSecretStoreValue,
} from "../secrets/store/secret-store-encryption.js";
import { isSqliteStorageValueEncryptionStrict } from "../storage/sqlite-encryption.js";
import type { StateDatabaseHandle } from "./openclaw-state-db-contract.js";
import { ensureSecretStoreSchema } from "./openclaw-state-db-schema-additive.js";
import type { DB } from "./openclaw-state-db.generated.js";
import type { ProtectedAdmissionDatabase } from "./protected-admission.js";
import {
  ProtectedGmailAuthorityError,
  protectedGmailAuthorityPath,
  publishProtectedGmailAuthority,
  readProtectedGmailAuthority,
  requireSettledProtectedGmailAuthority,
} from "./protected-gmail-recovery-authority.js";

const namePrefix = "gmail-connection:";
const namePrefixEnd = "gmail-connection;";
const ownerConnectionId = "owner-gmail";
type StoreDatabase = Pick<DB, "secret_store_entries"> &
  Pick<ProtectedAdmissionDatabase, "protected_admissions">;
const recordFields = {
  version: z.uuid(),
  googleAccountId: z.string().min(1),
  generation: z.uuid().optional(),
};
const credentialSchema = z.strictObject({
  accessToken: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/u),
  expiresAt: z.int().positive(),
});
const offlineSchema = z.strictObject({
  ...recordFields,
  credential: credentialSchema,
  offline: z.strictObject({
    clientId: z.string().regex(/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u),
    refreshToken: z.string().regex(/^[\x21-\x7e]{1,4096}$/u),
  }),
});
const onlineSchema = z.union([
  z.strictObject({ ...recordFields, credential: credentialSchema }),
  z.strictObject({
    ...recordFields,
    credential: z.null(),
    retiredGrantVersion: z.uuid().nullable(),
  }),
]);
const snapshotSchema = z.union([onlineSchema, offlineSchema]);

type StoredOnlineSnapshot = z.infer<typeof onlineSchema> & { offline?: never };
type StoredOfflineSnapshot = z.infer<typeof offlineSchema>;
type StoredSnapshot = StoredOnlineSnapshot | StoredOfflineSnapshot;
type WithoutGeneration<T> = T extends { version: string } ? Omit<T, "generation"> : never;
type ProtectedGmailSnapshot = WithoutGeneration<StoredOnlineSnapshot>;
type WithoutVersion<T> = T extends { version: string } ? Omit<T, "version"> : never;
export type ProtectedGmailOfflineState = WithoutVersion<
  WithoutGeneration<StoredOfflineSnapshot> | ProtectedGmailSnapshot
>;
export type ProtectedGmailOfflineOwner = Readonly<{
  profileId: string;
  googleAccountId: string;
  clientId: string;
}>;
export type ProtectedGmailWrite = {
  slot: ProtectedGmailSlot;
  expectedVersion: string | null;
  version: string;
} & (
  | { state: WithoutVersion<ProtectedGmailSnapshot>; offlineOwner?: never }
  | {
      state: ProtectedGmailOfflineState;
      offlineOwner: ProtectedGmailOfflineOwner;
    }
);
export type ProtectedGmailSlot = Readonly<{ profileId: string; connectionId: string }>;

const identity = (profileId: string, name: string) => ({
  scope_kind: "identity" as const,
  scope_id: profileId,
  name,
});

function slotIdentity({ profileId, connectionId }: ProtectedGmailSlot) {
  if (!profileId || !connectionId) {
    throw new Error("Protected Gmail slot identity is invalid.");
  }
  return identity(profileId, namePrefix + createHash("sha256").update(connectionId).digest("hex"));
}

function records(db: DatabaseSync, profileId: string) {
  return getNodeSqliteKysely<StoreDatabase>(db)
    .selectFrom("secret_store_entries")
    .select(["name", "value", "kind", "allowed_hosts", "deleted_at_ms"])
    .where("scope_kind", "=", "identity")
    .where("scope_id", "=", profileId);
}

function decode(
  db: DatabaseSync,
  profileId: string,
  row: {
    name: string;
    value: string;
    kind: string;
    allowed_hosts: string | null;
    deleted_at_ms: number | null;
  },
  { allowOffline = false } = {},
): StoredSnapshot {
  try {
    if (row.kind === "secret" && row.allowed_hosts === null && row.deleted_at_ms === null) {
      return (allowOffline ? snapshotSchema : onlineSchema).parse(
        JSON.parse(openSecretStoreValue(db, identity(profileId, row.name), row.value)),
      );
    }
  } catch {
    // Neither invalid plaintext nor decoder diagnostics belong in the worker reply.
  }
  throw new Error("Protected Gmail credential record is invalid.");
}

function readProtectedGmailHead(db: DatabaseSync): string {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    throw new Error("Protected Gmail credentials require encrypted shared state.");
  }
  const digest = createHash("sha256");
  if (getAdmittedSqliteSchemaFacts(db)?.tables.has("secret_store_entries")) {
    // Authenticate the rows SQLite actually sees, including any overlay from the WAL.
    const rows = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<StoreDatabase>(db)
        .selectFrom("secret_store_entries")
        .select(["scope_id", "name", "value", "kind", "allowed_hosts", "deleted_at_ms"])
        .where("scope_kind", "=", "identity")
        .where("name", ">=", namePrefix)
        .where("name", "<", namePrefixEnd)
        .orderBy("scope_id")
        .orderBy("name"),
    ).rows;
    for (const { scope_id, name, value, kind, allowed_hosts, deleted_at_ms } of rows) {
      digest.update(JSON.stringify([scope_id, name, value, kind, allowed_hosts, deleted_at_ms]));
    }
  }
  return digest.digest("hex");
}

function requireCurrentAuthority(database: StateDatabaseHandle, filename: string) {
  const authority = requireSettledProtectedGmailAuthority(filename, database.path);
  if (readProtectedGmailHead(database.db) !== authority.head) {
    throw new ProtectedGmailAuthorityError(
      "Protected Gmail shared-state write witness does not match recovery authority.",
    );
  }
  return authority;
}

function readSnapshot(
  db: DatabaseSync,
  slot: ProtectedGmailSlot,
  generation: string,
  { allowOffline = false } = {},
) {
  const tables = getAdmittedSqliteSchemaFacts(db)?.tables;
  if (!tables?.has("protected_admissions")) {
    throw new Error("Protected Gmail shared state has not been admitted.");
  }
  const key = slotIdentity(slot);
  const member = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<StoreDatabase>(db)
      .selectFrom("protected_admissions")
      .select("id")
      .where("profile_id", "=", slot.profileId)
      .where("status", "=", "approved")
      .limit(1),
  ).rows[0];
  if (!member) {
    throw new Error("Protected Gmail member is no longer admitted.");
  }
  if (!tables.has("secret_store_entries")) {
    return undefined;
  }
  const row = executeSqliteQuerySync(db, records(db, slot.profileId).where("name", "=", key.name))
    .rows[0];
  if (row) {
    const { generation: storedGeneration, ...snapshot } = decode(db, slot.profileId, row, {
      allowOffline,
    });
    if (storedGeneration === generation) {
      return snapshot;
    }
  }
  return undefined;
}

export function readProtectedGmailSnapshot(
  database: StateDatabaseHandle,
  env: NodeJS.ProcessEnv,
  slot: ProtectedGmailSlot,
) {
  const authority = requireCurrentAuthority(database, protectedGmailAuthorityPath(env));
  const snapshot = readSnapshot(database.db, slot, authority.generation);
  if (snapshot?.offline) {
    throw new Error("Protected Gmail offline credentials are not available to online readers.");
  }
  return snapshot;
}

/** Only the bound owner writer reads its refresh material, under the same witnessed generation. */
export function readProtectedGmailOwnerSnapshot(
  database: StateDatabaseHandle,
  env: NodeJS.ProcessEnv,
  {
    slot,
    owner,
  }: { slot: ProtectedGmailSlot; owner: Omit<ProtectedGmailOfflineOwner, "googleAccountId"> },
) {
  if (slot.connectionId !== ownerConnectionId || slot.profileId !== owner.profileId) {
    throw new Error("Protected owner Gmail offline authority does not match the slot.");
  }
  const authority = requireCurrentAuthority(database, protectedGmailAuthorityPath(env));
  const snapshot = readSnapshot(database.db, slot, authority.generation, { allowOffline: true });
  if (snapshot?.offline && snapshot.offline.clientId !== owner.clientId) {
    throw new Error("Protected owner Gmail offline continuity is unavailable.");
  }
  return snapshot;
}

function persist(db: DatabaseSync, key: ReturnType<typeof identity>, value: string, now: number) {
  const values = {
    kind: "secret",
    allowed_hosts: null,
    deleted_at_ms: null,
    updated_by: null,
    updated_at_ms: now,
    value: sealSecretStoreValue(db, key, value, "secret"),
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<StoreDatabase>(db)
      .insertInto("secret_store_entries")
      .values({ ...key, ...values, created_at_ms: now })
      .onConflict((conflict) =>
        conflict.columns(["scope_kind", "scope_id", "name"]).doUpdateSet(values),
      ),
  );
}

export function replaceProtectedGmailSnapshot(
  database: StateDatabaseHandle,
  env: NodeJS.ProcessEnv,
  write: ProtectedGmailWrite,
  assertCurrent: () => void,
  assertCommit: () => void,
): string | null {
  const { db } = database;
  const filename = protectedGmailAuthorityPath(env);
  const authority = requireCurrentAuthority(database, filename);
  const owner = write.offlineOwner;
  if (
    owner &&
    (write.slot.connectionId !== ownerConnectionId ||
      write.slot.profileId !== owner.profileId ||
      write.state.googleAccountId !== owner.googleAccountId)
  ) {
    throw new Error("Protected owner Gmail offline authority does not match the slot.");
  }
  const previous = readSnapshot(db, write.slot, authority.generation, {
    allowOffline: Boolean(owner),
  });
  const previousOffline = previous?.offline;
  if ((previous?.version ?? null) !== write.expectedVersion) {
    return null;
  }
  if (owner && previousOffline && previousOffline.clientId !== owner.clientId) {
    throw new Error("Protected owner Gmail offline continuity is unavailable.");
  }
  const schema: z.ZodType<StoredSnapshot> = owner ? snapshotSchema : onlineSchema;
  const next = schema.safeParse({
    ...write.state,
    version: write.version,
    generation: authority.generation,
  });
  if (
    !next.success ||
    next.data.version === previous?.version ||
    (previous && next.data.googleAccountId !== previous.googleAccountId)
  ) {
    throw new Error("Protected Gmail credential replacement is invalid.");
  }
  const nextState = next.data;
  if (
    nextState.offline &&
    (!owner ||
      nextState.offline.clientId !== owner.clientId ||
      nextState.credential.expiresAt <= Date.now())
  ) {
    throw new Error("Protected owner Gmail offline replacement is invalid.");
  }
  if (
    nextState.credential === null &&
    nextState.retiredGrantVersion !==
      (previous?.credential ? previous.version : (previous?.retiredGrantVersion ?? null))
  ) {
    throw new Error("Protected Gmail retired grant does not match the previous record.");
  }
  assertCurrent();
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("secret_store_entries")) {
    ensureSecretStoreSchema(db);
  }
  const now = Date.now();
  persist(db, slotIdentity(write.slot), JSON.stringify(nextState), now);
  const head = readProtectedGmailHead(db);
  assertCommit();
  if (owner) {
    const current = requireSettledProtectedGmailAuthority(filename, database.path);
    if (current.generation !== authority.generation || current.head !== authority.head) {
      throw new ProtectedGmailAuthorityError(
        "Protected Gmail write witness changed before publication.",
      );
    }
  }
  publishProtectedGmailAuthority(filename, { ...authority, head });
  return head;
}

/** Called under the membership owner's transaction, before the removal receipt is published. */
export function retireProtectedGmailMember(
  database: StateDatabaseHandle,
  env: NodeJS.ProcessEnv,
  profileId: string,
  now: number,
): { publish?: () => string | null } | undefined {
  const { db } = database;
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    return undefined;
  }
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("secret_store_entries")) {
    return {};
  }
  const rows = executeSqliteQuerySync(
    db,
    records(db, profileId).where("name", ">=", namePrefix).where("name", "<", namePrefixEnd),
  ).rows;
  if (rows.length === 0) {
    return {};
  }
  const previousHead = readProtectedGmailHead(db);
  for (const row of rows) {
    const snapshot = decode(db, profileId, row, { allowOffline: true });
    persist(
      db,
      identity(profileId, row.name),
      JSON.stringify({
        version: randomUUID(),
        googleAccountId: snapshot.googleAccountId,
        generation: snapshot.generation,
        credential: null,
        retiredGrantVersion: null,
      }),
      now,
    );
  }
  const head = readProtectedGmailHead(db);
  return {
    publish: () => {
      try {
        const filename = protectedGmailAuthorityPath(env);
        const authority = requireSettledProtectedGmailAuthority(filename, database.path);
        if (authority.head === previousHead) {
          publishProtectedGmailAuthority(filename, { ...authority, head });
          return head;
        }
      } catch {
        // The native removal still commits; the listener invalidates Gmail's proof.
      }
      return null;
    },
  };
}

export function inspectProtectedGmailRecovery(
  database: StateDatabaseHandle,
  env: NodeJS.ProcessEnv,
  generation: string,
) {
  const authority = readProtectedGmailAuthority(protectedGmailAuthorityPath(env));
  if (authority.state !== "recovering" || authority.generation !== generation) {
    throw new Error("Protected Gmail recovery authority changed before settlement.");
  }
  return readProtectedGmailHead(database.db);
}

export function inspectInitialProtectedGmailState(
  db: DatabaseSync,
  owner: { issuer: string; subject: string },
) {
  const tables = getAdmittedSqliteSchemaFacts(db)?.tables;
  if (!tables?.has("protected_admissions")) {
    return {
      ok: false as const,
      reason: "Protected Gmail provisioning requires admitted owner state.",
    };
  }
  const query = getNodeSqliteKysely<StoreDatabase>(db);
  const admissions = executeSqliteQuerySync(
    db,
    query
      .selectFrom("protected_admissions")
      .select(["status", "profile_id"])
      .where("issuer", "=", owner.issuer)
      .where("subject", "=", owner.subject)
      .limit(2),
  ).rows;
  if (
    admissions.length !== 1 ||
    admissions[0]?.status !== "approved" ||
    !admissions[0].profile_id
  ) {
    return {
      ok: false as const,
      reason: "Protected Gmail provisioning requires exactly one approved owner profile.",
    };
  }
  if (tables.has("secret_store_entries")) {
    const prior = executeSqliteQuerySync(
      db,
      query
        .selectFrom("secret_store_entries")
        .select("name")
        .where("name", ">=", namePrefix)
        .where("name", "<", namePrefixEnd)
        .limit(1),
    ).rows;
    if (prior.length !== 0) {
      return {
        ok: false as const,
        reason: "Protected Gmail provisioning refused: prior credential records exist.",
      };
    }
  } else if (
    db
      .prepare(
        "SELECT 1 FROM main.sqlite_schema WHERE name = 'secret_store_entries' COLLATE NOCASE",
      )
      .get()
  ) {
    return {
      ok: false as const,
      reason: "Protected Gmail credential storage could not be verified.",
    };
  }
  return { ok: true as const, head: readProtectedGmailHead(db) };
}
