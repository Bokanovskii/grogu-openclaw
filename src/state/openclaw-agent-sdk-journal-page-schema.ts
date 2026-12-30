import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";

export const SDK_JOURNAL_PAGE_INDEX_TABLE = "grogu_sdk_journal_page_indexes";

export const ensureSdkJournalPageIndexSchema = createSqliteSchemaEnsurer(
  () =>
    extractSqliteTableSchema(OPENCLAW_AGENT_SCHEMA_SQL, SDK_JOURNAL_PAGE_INDEX_TABLE, {
      endMarker: "CREATE TABLE IF NOT EXISTS session_entry_snapshots (",
      includeEndMarker: false,
      errorMessage: "OpenClaw SDK journal page index schema markers are missing.",
    }),
  { tables: [SDK_JOURNAL_PAGE_INDEX_TABLE] },
);
