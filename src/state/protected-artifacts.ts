import type { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedMemberArtifactSchema } from "../../packages/gateway-protocol/src/protected-files.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStorageText,
} from "../storage/sqlite-encryption.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import { isProtectedChatOwnerPrivate } from "./protected-sharing.js";

const location = Type.String({
  pattern:
    "^(artifacts/artifact-[a-f0-9-]{36}/([a-f0-9-]{36}|content|workspace|cv_[a-f0-9]{32})|chats/[a-f0-9-]{36}/(widgets/[A-Za-z0-9._-]+|web-fetch/[A-Za-z0-9._-]+|artifacts/[A-Za-z0-9._-]+))$",
});
const recordSchema = Type.Object(
  {
    artifact: ProtectedMemberArtifactSchema,
    location,
    layout: Type.Union([Type.Literal("chunks"), Type.Literal("legacy"), Type.Literal("widget")]),
    aliases: Type.Array(Type.String({ maxLength: 512 })),
    payloadBytes: Type.Integer({ minimum: 0 }),
    runId: Type.Optional(Type.String({ maxLength: 128 })),
  },
  { additionalProperties: false },
);
const pendingSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("create"),
      Type.Literal("replace"),
      Type.Literal("move"),
      Type.Literal("delete"),
      Type.Literal("cleanup"),
    ]),
    next: Type.Optional(recordSchema),
    removeLocation: Type.Optional(location),
    stagingBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    // A rollback restore parked the bytes back at removeLocation for an older release.
    restored: Type.Optional(Type.Literal(true)),
    // Content hash of the parked file. A rename keeps the bytes but not a content-hash version.
    restoredSha256: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
  },
  { additionalProperties: false },
);
export type ProtectedArtifactRecord = Static<typeof recordSchema>;
export type ProtectedArtifactPending = Static<typeof pendingSchema>;
export type ProtectedArtifactRow = {
  id: string;
  generation: string;
  current: ProtectedArtifactRecord | null;
  pending: ProtectedArtifactPending | null;
  storedBytes: number;
};
export type ProtectedArtifactWritePolicy =
  | { action: "content" | "link"; chatId?: string }
  | { action: "forget-source" };
type ArtifactDatabase = {
  protected_artifact_migrations: { profile_id: string };
  protected_artifacts: {
    profile_id: string;
    id: string;
    generation: string;
    current_json: string | null;
    pending_json: string | null;
  };
};
const queries = (db: DatabaseSync) => getNodeSqliteKysely<ArtifactDatabase>(db);
const ensure = createOpenClawStateSchemaEnsurer({
  table: "protected_artifacts",
  indexes: ["idx_protected_artifacts_profile"],
  endMarker: "  ON protected_artifacts(profile_id, id);\n",
  operationLabel: "protected.artifacts.schema",
});
const ensureMigration = createOpenClawStateSchemaEnsurer({
  table: "protected_artifact_migrations",
  indexes: ["idx_protected_artifact_migrations_profile"],
  endMarker: "  ON protected_artifact_migrations(profile_id);\n",
  operationLabel: "protected.artifacts.migration-schema",
});
const context = (profileId: string, id: string, column: string) =>
  protectedStorageValueContext("protected_artifacts", column, [profileId, id]);

function decode(
  db: DatabaseSync,
  row: ArtifactDatabase["protected_artifacts"],
): ProtectedArtifactRow {
  const read = (column: "current_json" | "pending_json"): unknown => {
    const value = row[column];
    return value === null
      ? null
      : JSON.parse(openSqliteStorageText(db, value, context(row.profile_id, row.id, column)));
  };
  const current = read("current_json");
  const pending = read("pending_json");
  if (
    (current !== null && !Value.Check(recordSchema, current)) ||
    (pending !== null && !Value.Check(pendingSchema, pending))
  ) {
    throw new Error("Stored artifact metadata is invalid.");
  }
  return {
    id: row.id,
    generation: row.generation,
    current,
    pending,
    storedBytes:
      Buffer.byteLength(row.current_json ?? "") + Buffer.byteLength(row.pending_json ?? "") + 4096,
  };
}
export function listProtectedArtifactRows(
  database: OpenClawStateDatabase,
  profileId: string,
): ProtectedArtifactRow[] {
  ensure({ database, path: database.path });
  return readArtifactRows(database, profileId);
}

export function readExistingProtectedArtifactRows(
  database: OpenClawStateDatabase,
  profileId: string,
): ProtectedArtifactRow[] {
  const schema = getAdmittedSqliteSchemaFacts(database.db);
  if (!schema) {
    throw new Error("Artifact custody requires an admitted artifact schema.");
  }
  if (
    !schema.tables.has("protected_artifacts") &&
    schema.tables.has("protected_artifact_migrations")
  ) {
    throw new Error("Artifact custody requires a complete artifact schema.");
  }
  return schema.tables.has("protected_artifacts") ? readArtifactRows(database, profileId) : [];
}

function readArtifactRows(database: OpenClawStateDatabase, profileId: string) {
  return executeSqliteQuerySync(
    database.db,
    queries(database.db)
      .selectFrom("protected_artifacts")
      .selectAll()
      .where("profile_id", "=", profileId)
      .orderBy("id"),
  ).rows.map((row) => decode(database.db, row));
}
export function readProtectedArtifactUsage(database: OpenClawStateDatabase) {
  ensure({ database, path: database.path });
  ensureMigration({ database, path: database.path });
  const artifacts = executeSqliteQuerySync(
    database.db,
    queries(database.db).selectFrom("protected_artifacts").selectAll(),
  ).rows.map((row) => {
    const record = decode(database.db, row);
    return {
      id: `artifact:${row.id}`,
      profileId: row.profile_id,
      // A restored row's bytes are counted in its chat tree. The margin covers reopening it later.
      bytes:
        record.storedBytes +
        (record.current
          ? record.current.payloadBytes + (record.pending?.stagingBytes ?? 0)
          : record.pending?.restored
            ? 8192
            : (record.pending?.next?.payloadBytes ?? 0)),
    };
  });
  const migrations = executeSqliteQuerySync(
    database.db,
    queries(database.db).selectFrom("protected_artifact_migrations").selectAll(),
  ).rows.map((row) => ({ id: "artifact-migration", profileId: row.profile_id, bytes: 4096 }));
  return [...artifacts, ...migrations];
}
export function listProtectedArtifactProfiles(
  database: OpenClawStateDatabase,
  pendingOnly = false,
) {
  ensure({ database, path: database.path });
  if (pendingOnly) {
    return executeSqliteQuerySync(
      database.db,
      queries(database.db)
        .selectFrom("protected_artifacts")
        .select("profile_id")
        .where("pending_json", "is not", null)
        .distinct()
        .orderBy("profile_id"),
    ).rows.map(({ profile_id }) => profile_id);
  }
  ensureMigration({ database, path: database.path });
  const profiles = new Set<string>();
  for (const table of ["protected_artifacts", "protected_artifact_migrations"] as const) {
    for (const row of executeSqliteQuerySync(
      database.db,
      queries(database.db).selectFrom(table).select("profile_id").distinct(),
    ).rows) {
      profiles.add(row.profile_id);
    }
  }
  return [...profiles].toSorted();
}
export function protectedArtifactMigration(
  database: OpenClawStateDatabase,
  input: { profileId: string; action: "read" | "complete" | "reset" },
) {
  ensureMigration({ database, path: database.path });
  const read = (db: DatabaseSync) =>
    executeSqliteQuerySync(
      db,
      queries(db)
        .selectFrom("protected_artifact_migrations")
        .selectAll()
        .where("profile_id", "=", input.profileId),
    ).rows.length > 0;
  if (input.action === "read") {
    return read(database.db);
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (input.action === "reset") {
        executeSqliteQuerySync(
          db,
          queries(db)
            .deleteFrom("protected_artifact_migrations")
            .where("profile_id", "=", input.profileId),
        );
      } else {
        executeSqliteQuerySync(
          db,
          queries(db)
            .insertInto("protected_artifact_migrations")
            .values({ profile_id: input.profileId })
            .onConflict((conflict) => conflict.doNothing()),
        );
      }
      return read(db);
    },
    { path: database.path },
    { operationLabel: "protected.artifacts.migration" },
  );
}
export function measureProtectedArtifactMetadata(
  database: OpenClawStateDatabase,
  input: { profileId: string; record: ProtectedArtifactRecord },
) {
  if (!Value.Check(recordSchema, input.record)) {
    throw new Error("Invalid artifact metadata.");
  }
  return (
    Buffer.byteLength(
      sealSqliteStorageText(
        database.db,
        JSON.stringify(input.record),
        context(input.profileId, input.record.artifact.id, "current_json"),
      ),
    ) + 4096
  );
}
export function readProtectedArtifactPrivateChats(
  { db }: OpenClawStateDatabase,
  input: { profileId: string; chatIds: string[] },
) {
  return input.chatIds.filter((chatId) =>
    isProtectedChatOwnerPrivate(db, { ownerProfileId: input.profileId, chatId }),
  );
}

function permitsArtifactWrite(
  db: DatabaseSync,
  profileId: string,
  current: ProtectedArtifactRecord | null,
  policy: ProtectedArtifactWritePolicy,
) {
  if (!current) {
    return true;
  }
  const isPrivate = (chatId: string | undefined) =>
    chatId !== undefined && isProtectedChatOwnerPrivate(db, { ownerProfileId: profileId, chatId });
  const source = current.artifact.source?.chatId;
  const privateSource = isPrivate(source);
  if (policy.action === "forget-source") {
    return !privateSource;
  }
  const { chatId } = policy;
  const privateTarget = chatId !== undefined && isPrivate(chatId);
  if (policy.action === "link") {
    return !privateSource || privateTarget;
  }
  // Replacement and rename keep the original provenance. Do not write private
  // content behind an unmarked source or through any unmarked link.
  return privateTarget
    ? privateSource &&
        (chatId === source || current.artifact.chatIds.includes(chatId)) &&
        current.artifact.chatIds.every(isPrivate)
    : !privateSource;
}

export function compareAndSwapProtectedArtifact(
  database: OpenClawStateDatabase,
  input: {
    profileId: string;
    id: string;
    expectedGeneration: string | null;
    generation: string;
    current: ProtectedArtifactRecord | null;
    pending: ProtectedArtifactPending | null;
    policy?: ProtectedArtifactWritePolicy;
  },
): ProtectedArtifactRow | null | "private" {
  ensure({ database, path: database.path });
  if (
    (input.current !== null && !Value.Check(recordSchema, input.current)) ||
    (input.pending !== null && !Value.Check(pendingSchema, input.pending))
  ) {
    throw new Error("Invalid artifact storage transition.");
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const existing = executeSqliteQuerySync(
        db,
        queries(db)
          .selectFrom("protected_artifacts")
          .selectAll()
          .where("profile_id", "=", input.profileId)
          .where("id", "=", input.id),
      ).rows[0];
      if ((existing?.generation ?? null) !== input.expectedGeneration) {
        throw new Error("Artifact changed before its storage commit.");
      }
      if (
        input.policy &&
        existing &&
        !permitsArtifactWrite(db, input.profileId, decode(db, existing).current, input.policy)
      ) {
        return "private";
      }
      if (!input.current && !input.pending) {
        executeSqliteQuerySync(
          db,
          queries(db)
            .deleteFrom("protected_artifacts")
            .where("profile_id", "=", input.profileId)
            .where("id", "=", input.id),
        );
        return null;
      }
      const encode = (value: unknown, column: string) =>
        value === null
          ? null
          : sealSqliteStorageText(
              db,
              JSON.stringify(value),
              context(input.profileId, input.id, column),
            );
      const row = {
        profile_id: input.profileId,
        id: input.id,
        generation: input.generation,
        current_json: encode(input.current, "current_json"),
        pending_json: encode(input.pending, "pending_json"),
      };
      executeSqliteQuerySync(
        db,
        queries(db)
          .insertInto("protected_artifacts")
          .values(row)
          .onConflict((conflict) => conflict.columns(["profile_id", "id"]).doUpdateSet(row)),
      );
      return decode(db, row);
    },
    { path: database.path },
    { operationLabel: "protected.artifacts.commit" },
  );
}
