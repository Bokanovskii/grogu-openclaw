import type { DatabaseSync } from "node:sqlite";
import {
  CRON_JOB_SCRATCH_MAX_BYTES,
  CRON_JOB_SCRATCH_PROTECTED_MAX_STORED_BYTES,
} from "../cron/scratch-contract.js";
import {
  assertSqliteSchemaContains,
  createSqliteTableContractReader,
  getCanonicalSqliteNamedIndexContracts,
} from "../infra/sqlite-schema-contract.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { isSqliteStorageValueEncryptionStrict } from "../storage/sqlite-encryption.js";
import { CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_DEFINITIONS } from "./openclaw-state-db-additive-columns.js";
import { ensureFirstUseStateColumns, tableExists } from "./openclaw-state-db-schema-helpers.js";
import { getAdmittedStateSchemaVersion } from "./openclaw-state-db-schema-version.js";
import {
  PROTECTED_SHARED_STATE_ENCRYPTION_TABLE,
  PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION,
  PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION,
  PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION,
  PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION,
  PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION,
  PROTECTED_MODEL_GRANTS_SCHEMA_VERSION,
  PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION,
  PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION,
  PROTECTED_RUN_CHAT_SCHEMA_VERSION,
  PROTECTED_RUN_FAILURE_SCHEMA_VERSION,
  PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION,
  PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION,
  PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION,
  PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION,
} from "./openclaw-state-protected-marker.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import { PROTECTED_CONVERSATION_POSTS_SCHEMA } from "./protected-conversation-posts.js";

export const PROTECTED_AUTOMATION_METHOD_VERSIONS_TABLE = "protected_automation_method_versions";
export const PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA = extractSqliteTableSchema(
  OPENCLAW_STATE_SCHEMA_SQL,
  PROTECTED_AUTOMATION_METHOD_VERSIONS_TABLE,
);

const scratchSchema = extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "cron_job_scratch", {
  errorMessage: "Canonical Cron scratch schema is missing.",
});
const originalBound = `length(CAST(content AS BLOB)) <= ${CRON_JOB_SCRATCH_MAX_BYTES}`;
if (!scratchSchema.includes(originalBound)) {
  throw new Error("Canonical Cron scratch size constraint has changed.");
}
const protectedScratchSchema = scratchSchema.replace(
  originalBound,
  `length(CAST(content AS BLOB)) <= ${CRON_JOB_SCRATCH_PROTECTED_MAX_STORED_BYTES}`,
);

const runChatColumn = "  run_chat_id TEXT,\n";
const schemaWithoutMethodVersions = OPENCLAW_STATE_SCHEMA_SQL.replace(
  PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA,
  "",
);
const predecessorSchema = `${schemaWithoutMethodVersions.replace(
  scratchSchema,
  protectedScratchSchema,
)}
CREATE TABLE IF NOT EXISTS ${PROTECTED_SHARED_STATE_ENCRYPTION_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_check TEXT NOT NULL,
  cleanup_pending INTEGER NOT NULL CHECK (cleanup_pending IN (0, 1))
) STRICT;
`;
const lifecycleTable = "protected_automation_run_lifecycle";
const predecessorLifecycle = extractSqliteTableSchema(predecessorSchema, lifecycleTable);
const protectedLifecycle = predecessorLifecycle.replace(
  "'turn_failed', 'result_failed'\n  ))",
  "'turn_failed', 'result_failed'\n  ) OR (trigger = 'scheduled' AND status = 'failed' AND started_at_ms IS NOT NULL AND error_code IN (\n" +
    "    'personal_read_needs_review', 'personal_read_connection_unavailable',\n" +
    "    'personal_read_reauthorization_required'\n  )))",
);
const runFailureSchema = predecessorSchema.replace(predecessorLifecycle, protectedLifecycle);
export const PROTECTED_MAIN_MESSAGES_CONSENT_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS protected_main_messages_consent (
  owner_profile_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  admission_id TEXT NOT NULL,
  admission_revision INTEGER NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation TEXT NOT NULL,
  PRIMARY KEY (owner_profile_id, chat_id)
) STRICT;
`;
const mainMessagesConsentSchema = `${runFailureSchema}\n${PROTECTED_MAIN_MESSAGES_CONSENT_TABLE_SCHEMA}`;

const disclosureTables = [lifecycleTable, "protected_automation_runs"] as const;
const disclosureClassColumn =
  "disclosure_class TEXT NOT NULL DEFAULT 'normal' CHECK (disclosure_class IN ('normal', 'owner-private'))";
function disclosureColumns(table: (typeof disclosureTables)[number]) {
  return table === lifecycleTable
    ? [
        disclosureClassColumn,
        `private_target_json TEXT CHECK (
    (disclosure_class = 'normal' AND private_target_json IS NULL) OR
    (disclosure_class = 'owner-private' AND trigger = 'scheduled' AND started_at_ms IS NOT NULL
      AND private_target_json IS NOT NULL AND json_valid(private_target_json)
      AND json_type(private_target_json, '$.chatId') IS 'text'
      AND json_type(private_target_json, '$.sessionKey') IS 'text'
      AND json_type(private_target_json, '$.lifecycleRevision') IS 'text'
      AND (json_extract(private_target_json, '$.phase') IS 'pending'
        OR json_extract(private_target_json, '$.phase') IS 'confirmed'))
  )`,
      ]
    : [disclosureClassColumn];
}
const scheduledDisclosureSchema = disclosureTables.reduce<string>((schema, table) => {
  const definition = extractSqliteTableSchema(schema, table);
  const lastColumn = "  charged_bytes INTEGER NOT NULL CHECK (charged_bytes >= 0),";
  if (!definition.includes(lastColumn)) {
    throw new Error(`Canonical disclosure column position is missing for ${table}.`);
  }
  return schema.replace(
    definition,
    definition.replace(lastColumn, `${lastColumn}\n  ${disclosureColumns(table).join(",\n  ")},`),
  );
}, mainMessagesConsentSchema);
export const PROTECTED_CHAT_SHARE_PINS_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS protected_chat_share_pins (
  owner_profile_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  pin_json TEXT NOT NULL CHECK (
    length(CAST(pin_json AS BLOB)) BETWEEN 1 AND 2048 AND substr(pin_json, 1, 8) = 'OCSEAL1:'
  ),
  PRIMARY KEY (owner_profile_id, chat_id),
  FOREIGN KEY (owner_profile_id, chat_id)
    REFERENCES protected_chat_shares(owner_profile_id, chat_id) ON DELETE CASCADE
) STRICT;
`;
const chatSharePinsSchema = `${scheduledDisclosureSchema}\n${PROTECTED_CHAT_SHARE_PINS_TABLE_SCHEMA}`;
export const PROTECTED_SEATS_AERO_USAGE_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS protected_seats_aero_usage (
  day INTEGER NOT NULL,
  profile_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (day, profile_id, tool)
) STRICT;
`;
const seatsAeroUsageSchema = `${chatSharePinsSchema}\n${PROTECTED_SEATS_AERO_USAGE_TABLE_SCHEMA}`;
// The most urgent expiry alert already pushed for a member's current Copilot token.
export const PROTECTED_COPILOT_TOKEN_ALERTS_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS protected_copilot_token_alerts (
  profile_id TEXT NOT NULL PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  days_left INTEGER NOT NULL CHECK (days_left IN (14, 3, 1, 0)),
  sent_at INTEGER NOT NULL
) STRICT;
`;
const copilotTokenAlertsSchema = `${seatsAeroUsageSchema}\n${PROTECTED_COPILOT_TOKEN_ALERTS_TABLE_SCHEMA}`;
const modelGrantsTable = "user_model_account_grants";
const tokenBoundModelGrants = extractSqliteTableSchema(copilotTokenAlertsSchema, modelGrantsTable);
const modelOnlyGrants = tokenBoundModelGrants
  .replace(
    "  auth_profile_id TEXT NOT NULL,\n",
    "  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= 0),\n",
  )
  .replace(
    ",\n  UNIQUE (grantor_profile_id, recipient_profile_id, provider, model_id, auth_profile_id)",
    "",
  );
if (modelOnlyGrants.includes("auth_profile_id")) {
  throw new Error("Protected model grant schema cannot detach the credential.");
}
const toolReceiptsSchema = copilotTokenAlertsSchema.replace(tokenBoundModelGrants, modelOnlyGrants);
const toolReceiptsLifecycle = extractSqliteTableSchema(toolReceiptsSchema, lifecycleTable);
const prePostsSchema = toolReceiptsSchema.replace(
  toolReceiptsLifecycle,
  toolReceiptsLifecycle.replace(
    "  provider_http_status INTEGER,\n",
    `  provider_http_status INTEGER,\n${runChatColumn}`,
  ),
);
const conversationPostsSchema = `${prePostsSchema}\n${PROTECTED_CONVERSATION_POSTS_SCHEMA}`;
const admissionTable = "protected_admissions";
const admissionBeforeTelemetryAccess = extractSqliteTableSchema(
  conversationPostsSchema,
  admissionTable,
);
const telemetryAccessColumn =
  "telemetry_access INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_access IN (0, 1))";
const admissionWithTelemetryAccess = admissionBeforeTelemetryAccess.replace(
  "  UNIQUE (issuer, subject)",
  `  ${telemetryAccessColumn},\n  UNIQUE (issuer, subject)`,
);
export const PROTECTED_V38_SHARED_STATE_SCHEMA_SQL = conversationPostsSchema.replace(
  admissionBeforeTelemetryAccess,
  admissionWithTelemetryAccess,
);
export const PROTECTED_SHARED_STATE_SCHEMA_SQL = `${PROTECTED_V38_SHARED_STATE_SCHEMA_SQL}\n${PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA}\n`;
const modelGrantsSchema = toolReceiptsSchema.replace(",\n  tool_calls_json TEXT", "");

export function installProtectedTelemetryAccessInTransaction(db: DatabaseSync): void {
  if (!db.isTransaction || admissionWithTelemetryAccess === admissionBeforeTelemetryAccess) {
    throw new Error("Protected telemetry access requires canonical migration DDL.");
  }
  if (tableExists(db, admissionTable)) {
    db.exec(`ALTER TABLE ${admissionTable} ADD COLUMN ${telemetryAccessColumn}`);
    assertSqliteSchemaContains(db, "Protected telemetry access", admissionWithTelemetryAccess);
  }
}

export function detachProtectedModelGrantCredentialsInTransaction(
  db: DatabaseSync,
  now: number,
  isAvailable: (grantorId: string, recipientId: string, accountId: string) => boolean,
): void {
  if (!db.isTransaction) {
    throw new Error("Protected model grant migration requires a transaction.");
  }
  if (!tableExists(db, modelGrantsTable)) {
    return;
  }
  const indexes = getCanonicalSqliteNamedIndexContracts(copilotTokenAlertsSchema)
    .filter(({ tableName }) => tableName === modelGrantsTable)
    .map(({ name, definition }) => `CREATE INDEX ${name} ${definition};`)
    .join("\n");
  assertSqliteSchemaContains(db, "Protected model grants", `${tokenBoundModelGrants}\n${indexes}`, {
    allowedMissingColumns: [
      `${modelGrantsTable}.uncached_input_limit`,
      `${modelGrantsTable}.output_limit`,
    ],
  });
  ensureFirstUseStateColumns(db, [modelGrantsTable]);
  const columns =
    "id, grantor_profile_id, recipient_profile_id, provider, model_id, created_at, storage_bytes, uncached_input_limit, output_limit";
  db.exec(`
    ALTER TABLE ${modelGrantsTable} RENAME TO ${modelGrantsTable}_pre_v32;
    ${modelOnlyGrants}
  `);
  db.prepare(`INSERT INTO ${modelGrantsTable} (${columns}, revoked_at)
    SELECT ${columns}, ? FROM ${modelGrantsTable}_pre_v32`).run(now);
  const activate = db.prepare(`UPDATE ${modelGrantsTable} SET revoked_at = NULL WHERE id = ?`);
  for (const row of db
    .prepare(`
    SELECT id, grantor_profile_id, recipient_profile_id, auth_profile_id
    FROM ${modelGrantsTable}_pre_v32
  `)
    .iterate()) {
    const {
      id,
      grantor_profile_id: grantor,
      recipient_profile_id: recipient,
      auth_profile_id: account,
    } = row;
    if (
      typeof id !== "string" ||
      typeof grantor !== "string" ||
      typeof recipient !== "string" ||
      typeof account !== "string"
    ) {
      throw new Error("Protected model grant migration found an invalid predecessor row.");
    }
    if (isAvailable(grantor, recipient, account)) {
      activate.run(id);
    }
  }
  db.exec(`
    DROP TABLE ${modelGrantsTable}_pre_v32;
    ${indexes}
  `);
  assertSqliteSchemaContains(db, "Protected model grants", `${modelOnlyGrants}\n${indexes}`);
}

export function installProtectedScheduledDisclosureInTransaction(db: DatabaseSync): void {
  if (!db.isTransaction) {
    throw new Error("Protected scheduled disclosure migration requires a transaction.");
  }
  for (const table of disclosureTables) {
    if (tableExists(db, table)) {
      // sqlite-allow-raw -- Apply the same column definition used for canonical first-use DDL.
      for (const column of disclosureColumns(table)) {
        db.exec(`ALTER TABLE main.${table} ADD COLUMN ${column}`);
      }
    }
  }
}

export function getAdmittedSharedStateSchema(db: DatabaseSync): string {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    return schemaWithoutMethodVersions;
  }
  const version = getAdmittedStateSchemaVersion(db);
  if (version === PROTECTED_SHARED_STATE_SCHEMA_VERSION) {
    return PROTECTED_SHARED_STATE_SCHEMA_SQL;
  }
  if (
    version === PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION ||
    version === PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION
  ) {
    return PROTECTED_V38_SHARED_STATE_SCHEMA_SQL;
  }
  if (version === PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION) {
    return conversationPostsSchema;
  }
  if (
    version === PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION ||
    version === PROTECTED_RUN_CHAT_SCHEMA_VERSION
  ) {
    return prePostsSchema;
  }
  if (version === PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION) {
    return toolReceiptsSchema;
  }
  if (version === PROTECTED_MODEL_GRANTS_SCHEMA_VERSION) {
    return modelGrantsSchema;
  }
  if (version === PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION) {
    return copilotTokenAlertsSchema;
  }
  if (version === PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION) {
    return seatsAeroUsageSchema;
  }
  if (version === PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION) {
    return chatSharePinsSchema;
  }
  if (version === PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION) {
    return scheduledDisclosureSchema;
  }
  if (version === PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION) {
    return mainMessagesConsentSchema;
  }
  return version === PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION ||
    version === PROTECTED_RUN_FAILURE_SCHEMA_VERSION
    ? runFailureSchema
    : predecessorSchema;
}

export function hasProtectedScheduledDisclosure(db: DatabaseSync): boolean {
  const version = getAdmittedStateSchemaVersion(db);
  return (
    version === PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION ||
    version === PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION ||
    version === PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION ||
    version === PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION ||
    version === PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION ||
    version === PROTECTED_MODEL_GRANTS_SCHEMA_VERSION ||
    version === PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION ||
    version === PROTECTED_RUN_CHAT_SCHEMA_VERSION ||
    version === PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION ||
    version === PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION ||
    version === PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION ||
    version === PROTECTED_SHARED_STATE_SCHEMA_VERSION
  );
}

export function widenProtectedAutomationRunFailuresInDatabase(
  db: DatabaseSync,
  existing: boolean,
): void {
  if (!db.isTransaction || protectedLifecycle === predecessorLifecycle) {
    throw new Error("Protected automation run failures require canonical migration DDL.");
  }
  const previous = `${lifecycleTable}_pre_v23`;
  const contracts = getCanonicalSqliteNamedIndexContracts(predecessorSchema).filter(
    (index) => index.tableName === lifecycleTable,
  );
  const indexes = contracts
    .map(
      (index) => `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${index.name} ${index.definition};`,
    )
    .join("\n");
  if (existing) {
    const readTable = createSqliteTableContractReader(db);
    assertSqliteSchemaContains(
      db,
      "Protected run history",
      `${predecessorLifecycle}\n${indexes}`,
      {
        allowedMissingColumns: CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_DEFINITIONS.filter(
          ({ tableName }) => tableName === lifecycleTable,
        ).map(({ columnName }) => `${lifecycleTable}.${columnName}`),
      },
      readTable,
    );
    if (
      readTable(lifecycleTable)?.indexes.some(
        (index) =>
          index.origin === "c" && !contracts.some((contract) => contract.name === index.name),
      )
    ) {
      throw new Error("Protected run history has a noncanonical index; migration would drop it.");
    }
  }
  // sqlite-allow-raw: SQLite cannot alter an existing CHECK constraint in place.
  db.exec(`
    ${existing ? `ALTER TABLE ${lifecycleTable} RENAME TO ${previous};` : ""}
    ${protectedLifecycle}
    ${
      existing
        ? `INSERT INTO ${lifecycleTable} (
                    sequence, id, automation_id, profile_id, definition_revision, trigger,
                    scheduled_at_ms, queued_at_ms, status, started_at_ms, finished_at_ms,
                    error_code, result_id, delivered_at_ms, charged_bytes)
             SELECT sequence, id, automation_id, profile_id, definition_revision, trigger,
                    scheduled_at_ms, queued_at_ms, status, started_at_ms, finished_at_ms,
                    error_code, result_id, delivered_at_ms, charged_bytes FROM ${previous};
           INSERT INTO sqlite_sequence (name, seq)
             SELECT '${lifecycleTable}', seq FROM sqlite_sequence WHERE name = '${previous}'
               AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '${lifecycleTable}');
           UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
             (SELECT seq FROM sqlite_sequence WHERE name = '${previous}'), seq))
             WHERE name = '${lifecycleTable}';
           DROP TABLE ${previous};`
        : ""
    }
    ${indexes}
  `);
  assertSqliteSchemaContains(db, "Protected run history", `${protectedLifecycle}\n${indexes}`);
}

/** Rebuild the protected-only constraint without changing personal v20's canonical schema. */
export function widenProtectedCronScratchInDatabase(db: DatabaseSync): void {
  if (!db.isTransaction) {
    throw new Error("Protected Cron scratch schema migration requires a transaction.");
  }
  // sqlite-allow-raw: SQLite cannot alter an existing CHECK constraint in place.
  db.exec(`
    ALTER TABLE cron_job_scratch RENAME TO cron_job_scratch_v20;
    ${protectedScratchSchema}
    INSERT INTO cron_job_scratch
      SELECT store_key, job_id, content, revision, source_sha256, updated_at_ms
      FROM cron_job_scratch_v20;
    DROP TABLE cron_job_scratch_v20;
    CREATE INDEX idx_cron_job_scratch_store_updated
      ON cron_job_scratch(store_key, updated_at_ms DESC, job_id);
  `);
}
