import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import {
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStoragePlaintext,
} from "../storage/sqlite-encryption.js";
import { safeParseJsonWithSchema } from "../utils/zod-parse.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { getAdmittedStateSchemaVersion } from "./openclaw-state-db-schema-version.js";
import { PROTECTED_SHARED_STATE_SCHEMA_VERSION } from "./openclaw-state-protected-marker.js";

export type ProtectedChatRef = { ownerProfileId: string; chatId: string };

const chatSharePinSchema = z.strictObject({
  source: z.literal("sdk-journal").optional(),
  epoch: z.uuid(),
  generation: z.string().regex(/^[a-f0-9]{32}$/u),
  eventCount: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  title: z.string().max(200),
  updatedAt: z.int().nonnegative(),
});
export type ProtectedChatSharePin = z.infer<typeof chatSharePinSchema>;
export type ProtectedChatShareView =
  | { kind: "live" }
  | { kind: "pinned"; pin: ProtectedChatSharePin }
  | { kind: "invalid" };
export type ProtectedChatShareExpectation = ProtectedChatRef & { view: ProtectedChatShareView };
export type ProtectedChatShareTarget = ProtectedChatShareExpectation & {
  ownerDisplayName: string;
  access: "owner" | "recipient";
  granted: boolean;
};

type ShareReadTables = {
  protected_chat_share_pins: { owner_profile_id: string; chat_id: string; pin_json: string };
  protected_chat_share_grants: {
    owner_profile_id: string;
    chat_id: string;
    recipient_profile_id: string;
    granted_at: number;
  };
};

const pinContext = (ref: ProtectedChatRef) =>
  protectedStorageValueContext("protected_chat_share_pins", "pin_json", [
    ref.ownerProfileId,
    ref.chatId,
  ]);

export function writeProtectedChatSharePin(
  db: DatabaseSync,
  ref: ProtectedChatRef,
  pin: ProtectedChatSharePin,
): void {
  const pinJson = sealSqliteStoragePlaintext(
    db,
    JSON.stringify(chatSharePinSchema.parse(pin)),
    pinContext(ref),
  );
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<ShareReadTables>(db)
      .insertInto("protected_chat_share_pins")
      .values({ owner_profile_id: ref.ownerProfileId, chat_id: ref.chatId, pin_json: pinJson })
      .onConflict((conflict) =>
        conflict.columns(["owner_profile_id", "chat_id"]).doUpdateSet({ pin_json: pinJson }),
      ),
  );
}

export function hasProtectedChatShareGrant(
  db: DatabaseSync,
  ref: ProtectedChatRef,
  recipientProfileId: string,
): boolean {
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<ShareReadTables>(db)
        .selectFrom("protected_chat_share_grants")
        .select("granted_at")
        .where("owner_profile_id", "=", ref.ownerProfileId)
        .where("chat_id", "=", ref.chatId)
        .where("recipient_profile_id", "=", recipientProfileId),
    ),
  );
}

export function matchesProtectedChatShare(
  target: ProtectedChatShareExpectation,
  expected: ProtectedChatShareExpectation,
): boolean {
  return (
    target.view.kind !== "invalid" &&
    target.ownerProfileId === expected.ownerProfileId &&
    target.chatId === expected.chatId &&
    isDeepStrictEqual(target.view, expected.view)
  );
}

export function readProtectedChatShareView(
  db: DatabaseSync,
  ref: ProtectedChatRef,
): ProtectedChatShareView {
  if (!tableExists(db, "protected_chat_share_pins")) {
    return {
      kind:
        getAdmittedStateSchemaVersion(db) === PROTECTED_SHARED_STATE_SCHEMA_VERSION
          ? "invalid"
          : "live",
    };
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<ShareReadTables>(db)
      .selectFrom("protected_chat_share_pins")
      .select("pin_json")
      .where("owner_profile_id", "=", ref.ownerProfileId)
      .where("chat_id", "=", ref.chatId),
  );
  if (!row) {
    return { kind: "live" };
  }
  let json: string;
  try {
    json = openSqliteStorageText(db, row.pin_json, pinContext(ref));
  } catch {
    return { kind: "invalid" };
  }
  const pin = safeParseJsonWithSchema(chatSharePinSchema, json);
  return pin ? { kind: "pinned", pin } : { kind: "invalid" };
}
