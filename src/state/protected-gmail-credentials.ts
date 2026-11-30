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
import { ensureSecretStoreSchema } from "./openclaw-state-db-schema-additive.js";
import type { DB } from "./openclaw-state-db.generated.js";
import type { ProtectedAdmissionDatabase } from "./protected-admission.js";

const namePrefix = "gmail-connection:";
type StoreDatabase = Pick<DB, "secret_store_entries"> &
  Pick<ProtectedAdmissionDatabase, "protected_admissions">;
const recordFields = {
  version: z.uuid(),
  googleAccountId: z.string().min(1),
};
const snapshotSchema = z.union([
  z.strictObject({
    ...recordFields,
    credential: z.strictObject({
      accessToken: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/u),
      expiresAt: z.int().positive(),
    }),
  }),
  z.strictObject({
    ...recordFields,
    credential: z.null(),
    retiredGrantVersion: z.uuid().nullable(),
  }),
]);

export type ProtectedGmailSnapshot = z.infer<typeof snapshotSchema>;
type WithoutVersion<T> = T extends { version: string } ? Omit<T, "version"> : never;
export type ProtectedGmailWrite = {
  slot: ProtectedGmailSlot;
  expectedVersion: string | null;
  version: string;
  state: WithoutVersion<ProtectedGmailSnapshot>;
};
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
): ProtectedGmailSnapshot {
  try {
    if (row.kind === "secret" && row.allowed_hosts === null && row.deleted_at_ms === null) {
      return snapshotSchema.parse(
        JSON.parse(openSecretStoreValue(db, identity(profileId, row.name), row.value)),
      );
    }
  } catch {
    // Neither invalid plaintext nor decoder diagnostics belong in the worker reply.
  }
  throw new Error("Protected Gmail credential record is invalid.");
}

export function readProtectedGmailSnapshot(db: DatabaseSync, slot: ProtectedGmailSlot) {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    throw new Error("Protected Gmail credentials require encrypted shared state.");
  }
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
  return row ? decode(db, slot.profileId, row) : undefined;
}

function persist(
  db: DatabaseSync,
  key: ReturnType<typeof identity>,
  snapshot: ProtectedGmailSnapshot,
  now: number,
) {
  const values = {
    kind: "secret",
    allowed_hosts: null,
    deleted_at_ms: null,
    updated_by: null,
    updated_at_ms: now,
    value: sealSecretStoreValue(db, key, JSON.stringify(snapshot), "secret"),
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
  db: DatabaseSync,
  write: ProtectedGmailWrite,
  assertCurrent: () => void,
): boolean {
  const previous = readProtectedGmailSnapshot(db, write.slot);
  if ((previous?.version ?? null) !== write.expectedVersion) {
    return false;
  }
  const next = snapshotSchema.safeParse({ ...write.state, version: write.version });
  if (
    !next.success ||
    next.data.version === previous?.version ||
    (previous && next.data.googleAccountId !== previous.googleAccountId)
  ) {
    throw new Error("Protected Gmail credential replacement is invalid.");
  }
  if (
    next.data.credential === null &&
    next.data.retiredGrantVersion !==
      (previous?.credential ? previous.version : (previous?.retiredGrantVersion ?? null))
  ) {
    throw new Error("Protected Gmail retired grant does not match the previous record.");
  }
  assertCurrent();
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("secret_store_entries")) {
    ensureSecretStoreSchema(db);
  }
  persist(db, slotIdentity(write.slot), next.data, Date.now());
  return true;
}

/** Called under the membership owner's transaction, before the removal receipt is published. */
export function retireProtectedGmailMember(
  db: DatabaseSync,
  profileId: string,
  now: number,
): boolean {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    return false;
  }
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("secret_store_entries")) {
    return true;
  }
  const rows = executeSqliteQuerySync(
    db,
    records(db, profileId).where("name", ">=", namePrefix).where("name", "<", "gmail-connection;"),
  ).rows;
  for (const row of rows) {
    const snapshot = decode(db, profileId, row);
    persist(
      db,
      identity(profileId, row.name),
      {
        version: randomUUID(),
        googleAccountId: snapshot.googleAccountId,
        credential: null,
        retiredGrantVersion: null,
      },
      now,
    );
  }
  return true;
}
