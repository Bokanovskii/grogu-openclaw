import type { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";
import {
  ProtectedMessageSchema,
  type ProtectedMessage,
} from "../../packages/gateway-protocol/src/protected.js";
import {
  hasSqliteStorageValueEncryption,
  isSqliteStorageValueEncryptionStrict,
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStoragePlaintext,
} from "../storage/sqlite-encryption.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";

type ResultStorageContext = {
  table: string;
  column: string;
  identity: readonly (string | number)[];
};

export const mainPostLedgerKey = (postId: string) => `main-post:${postId}`;

export function mainPostStorageContext(profileId: string, chatId: string, ledgerKey: string) {
  return {
    table: "protected_automation_owner_inbox",
    column: "main_post_ciphertext",
    identity: [profileId, chatId, ledgerKey],
  } as const;
}

export function sealProtectedMainPost(
  { db }: OpenClawStateDatabase,
  input: { profileId: string; chatId: string; message: ProtectedMessage },
) {
  const { profileId, chatId, message } = input;
  if (
    !Value.Check(ProtectedMessageSchema, message) ||
    message.role !== "assistant" ||
    !message.automationAlert
  ) {
    throw new Error("Main post does not match its delivered message contract.");
  }
  return prepareProtectedAutomationResultText(
    db,
    JSON.stringify(message),
    mainPostStorageContext(profileId, chatId, mainPostLedgerKey(message.id)),
  ).value;
}

export function assertProtectedAutomationResultConnection(db: DatabaseSync): void {
  if (!isSqliteStorageValueEncryptionStrict(db) || !hasSqliteStorageValueEncryption(db)) {
    throw new Error("Protected automation results require an admitted encrypted state database.");
  }
}

export function prepareProtectedAutomationResultText(
  db: DatabaseSync,
  plaintext: string,
  context: ResultStorageContext,
): { value: string; storedBytes: number } {
  assertProtectedAutomationResultConnection(db);
  const aad = protectedStorageValueContext(context.table, context.column, context.identity);
  const value = JSON.stringify(sealSqliteStoragePlaintext(db, plaintext, aad));
  return { value, storedBytes: Buffer.byteLength(value, "utf8") };
}

export function openProtectedAutomationResultText(
  db: DatabaseSync,
  value: string,
  context: ResultStorageContext,
): string {
  assertProtectedAutomationResultConnection(db);
  const envelope: unknown = JSON.parse(value);
  if (typeof envelope !== "string") {
    throw new Error("Protected automation result envelope is invalid.");
  }
  const aad = protectedStorageValueContext(context.table, context.column, context.identity);
  return openSqliteStorageText(db, envelope, aad);
}
