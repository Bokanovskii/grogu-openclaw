import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { ProtectedAdmissionIdentity } from "./protected-admission-current.js";

type ConsentDatabase = {
  protected_main_messages_consent: {
    owner_profile_id: string;
    chat_id: string;
    admission_id: string;
    admission_revision: number;
    lifecycle_revision: string;
    enabled: 0 | 1;
    generation: string;
  };
};
export type MainMessagesOwnerChat = {
  ownerProfileId: string;
  chatId: string;
  owner: ProtectedAdmissionIdentity;
};
export type MainMessagesNativeChat = MainMessagesOwnerChat & { lifecycleRevision: string };
const queries = (db: DatabaseSync) => getNodeSqliteKysely<ConsentDatabase>(db);

export function writeMainMessagesConsent(
  db: DatabaseSync,
  input: MainMessagesOwnerChat,
  enableForLifecycle?: string,
): void {
  if (!db.isTransaction) {
    throw new Error("Main Messages consent requires the sharing worker transaction.");
  }
  const generation = randomUUID();
  if (enableForLifecycle !== undefined) {
    const consent = {
      admission_id: input.owner.id,
      admission_revision: input.owner.revision,
      lifecycle_revision: enableForLifecycle,
      enabled: 1 as const,
      generation,
    };
    executeSqliteQuerySync(
      db,
      queries(db)
        .insertInto("protected_main_messages_consent")
        .values({ owner_profile_id: input.ownerProfileId, chat_id: input.chatId, ...consent })
        .onConflict((conflict) =>
          conflict.columns(["owner_profile_id", "chat_id"]).doUpdateSet(consent),
        ),
    );
    return;
  }
  executeSqliteQuerySync(
    db,
    queries(db)
      .updateTable("protected_main_messages_consent")
      .set({ enabled: 0, generation })
      .where("owner_profile_id", "=", input.ownerProfileId)
      .where("chat_id", "=", input.chatId),
  );
}

export function readMainMessagesConsentGeneration(
  db: DatabaseSync,
  input: MainMessagesOwnerChat & { lifecycleRevision?: string },
): string | undefined {
  if (input.lifecycleRevision === undefined) {
    return undefined;
  }
  return executeSqliteQuerySync(
    db,
    queries(db)
      .selectFrom("protected_main_messages_consent")
      .select("generation")
      .where("owner_profile_id", "=", input.ownerProfileId)
      .where("chat_id", "=", input.chatId)
      .where("admission_id", "=", input.owner.id)
      .where("admission_revision", "=", input.owner.revision)
      .where("lifecycle_revision", "=", input.lifecycleRevision)
      .where("enabled", "=", 1),
  ).rows[0]?.generation;
}
