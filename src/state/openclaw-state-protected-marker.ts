import type { DatabaseSync } from "node:sqlite";
import {
  hasSqliteStorageValueEncryption,
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStoragePlaintext,
} from "../storage/sqlite-encryption.js";

export const PROTECTED_SHARED_STATE_ENCRYPTION_TABLE = "grogu_protected_shared_state";
export const LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION = 21;
export const PROTECTED_USAGE_RETENTION_SCHEMA_VERSION = 22;
export const PROTECTED_RUN_FAILURE_SCHEMA_VERSION = 23;
export const LEGACY_PROTECTED_STATE_V24 = 24;
export const PROTECTED_INBOX_READ_SCHEMA_VERSION = 25;
export const PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION = 26;
export const PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION = 27;
export const PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION = 28;
export const PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION = 29;
export const PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION = 30;
export const PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION = 31;
export const PROTECTED_MODEL_GRANTS_SCHEMA_VERSION = 32;
export const PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION = 33;
export const PROTECTED_RUN_CHAT_SCHEMA_VERSION = 34;
export const PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION = 35;
export const PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION = 36;
export const PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION = 37;
export const PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION = 38;
export const PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA_VERSION = 39;
export const PROTECTED_SHARED_STATE_SCHEMA_VERSION =
  PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA_VERSION;
const KEY_CHECK = "grogu-protected-shared-state-v21";
const KEY_CHECK_CONTEXT = protectedStorageValueContext(
  PROTECTED_SHARED_STATE_ENCRYPTION_TABLE,
  "key_check",
  [1],
);

export function isProtectedSharedStateSchemaVersion(
  version: number,
): version is
  | typeof LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION
  | typeof PROTECTED_USAGE_RETENTION_SCHEMA_VERSION
  | typeof PROTECTED_RUN_FAILURE_SCHEMA_VERSION
  | typeof LEGACY_PROTECTED_STATE_V24
  | typeof PROTECTED_INBOX_READ_SCHEMA_VERSION
  | typeof PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION
  | typeof PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION
  | typeof PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION
  | typeof PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION
  | typeof PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION
  | typeof PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION
  | typeof PROTECTED_MODEL_GRANTS_SCHEMA_VERSION
  | typeof PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION
  | typeof PROTECTED_RUN_CHAT_SCHEMA_VERSION
  | typeof PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION
  | typeof PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION
  | typeof PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION
  | typeof PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION
  | typeof PROTECTED_SHARED_STATE_SCHEMA_VERSION {
  return (
    version === PROTECTED_SHARED_STATE_SCHEMA_VERSION ||
    version === PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION ||
    version === PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION ||
    version === PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION ||
    version === PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION ||
    version === PROTECTED_RUN_CHAT_SCHEMA_VERSION ||
    version === PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION ||
    version === PROTECTED_MODEL_GRANTS_SCHEMA_VERSION ||
    version === PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION ||
    version === PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION ||
    version === PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION ||
    version === PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION ||
    version === PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION ||
    version === PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION ||
    version === PROTECTED_INBOX_READ_SCHEMA_VERSION ||
    version === LEGACY_PROTECTED_STATE_V24 ||
    version === PROTECTED_RUN_FAILURE_SCHEMA_VERSION ||
    version === PROTECTED_USAGE_RETENTION_SCHEMA_VERSION ||
    version === LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION
  );
}

/** Authenticate the marker even before the connection enters strict mode. */
export function readProtectedSharedStateMarker(db: DatabaseSync): { cleanupPending: boolean } {
  const marker = db
    .prepare(
      `SELECT key_check, cleanup_pending FROM ${PROTECTED_SHARED_STATE_ENCRYPTION_TABLE} WHERE id = 1`,
    )
    .get();
  if (
    typeof marker?.key_check !== "string" ||
    !marker.key_check.startsWith("OCSEAL1:") ||
    (marker.cleanup_pending !== 0 && marker.cleanup_pending !== 1)
  ) {
    throw new Error("Protected shared-state encryption marker is invalid.");
  }
  if (!hasSqliteStorageValueEncryption(db)) {
    throw new Error(
      "Protected shared state is encrypted but its key is unavailable; restore the key before starting the service.",
    );
  }
  let keyCheck: string;
  try {
    keyCheck = openSqliteStorageText(db, marker.key_check, KEY_CHECK_CONTEXT);
  } catch (cause) {
    throw new Error(
      "Protected shared state could not be opened with the configured storage key; verify the key and retry.",
      { cause },
    );
  }
  if (keyCheck !== KEY_CHECK) {
    throw new Error("Protected shared-state encryption key check failed.");
  }
  return { cleanupPending: marker.cleanup_pending === 1 };
}

export function createProtectedSharedStateKeyCheck(db: DatabaseSync): string {
  return sealSqliteStoragePlaintext(db, KEY_CHECK, KEY_CHECK_CONTEXT);
}
