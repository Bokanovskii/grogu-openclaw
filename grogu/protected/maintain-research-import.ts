import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { formatErrorMessage } from "../../src/infra/errors.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../src/infra/kysely-sync.js";
import {
  openNodeSqliteDatabase,
  resolveImmutableSqliteFileUri,
} from "../../src/infra/node-sqlite.js";
import {
  parseRequest,
  type LedgerDatabase,
  type Request,
  type Topic,
} from "../plugins/research-topics/schema.js";
import { createProtectedAgentCatalog, protectedResearchAgent } from "./agents.js";
import {
  maintenanceEmail,
  refuseMaintenance as refuse,
  withOfflineProtectedMember,
} from "./maintain-member.js";
import { createProtectedResearchStorage } from "./research-storage.js";
import type { parseRuntimeSettings } from "./settings.js";

const inputSchema = Type.Object(
  {
    email: Type.String({ minLength: 1, maxLength: 254 }),
    sourceLedger: Type.String({ minLength: 1, maxLength: 4096 }),
    dryRun: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

type PersonalTopic = Topic & { aliases: string[]; tags: string[] };

/**
 * Reads a personal-mode ledger snapshot without replaying journals or creating sidecars.
 * Personal mode migrates and enables WAL on open, so this one-shot export cannot use its worker.
 */
function readPersonalTopics(sourceLedger: string): PersonalTopic[] {
  if (!path.isAbsolute(sourceLedger)) {
    refuse("invalid_input", "sourceLedger must be an absolute path.");
  }
  let source: string;
  try {
    source = realpathSync.native(sourceLedger);
    if (!statSync(source).isFile()) {
      throw new Error("Not a file.");
    }
  } catch {
    refuse("source_unavailable", "The personal Research ledger snapshot is not a readable file.");
  }
  // An immutable read ignores journals, so uncheckpointed writes there would be silently lost.
  for (const suffix of ["-wal", "-journal"]) {
    if ((statSync(`${source}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0) {
      refuse(
        "source_not_snapshot",
        'Pass a consistent snapshot made with sqlite3 SOURCE ".backup DEST", not a live ledger.',
      );
    }
  }
  const db = openNodeSqliteDatabase(resolveImmutableSqliteFileUri(source), { readOnly: true });
  try {
    if (Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 2) {
      refuse("source_unsupported", "The personal Research ledger schema is not version 2.");
    }
    const query = getNodeSqliteKysely<LedgerDatabase>(db);
    const topics = executeSqliteQuerySync(
      db,
      query
        .selectFrom("topics")
        .selectAll()
        .where("status", "in", ["active", "completion_pending"])
        .orderBy("id"),
    ).rows;
    const personal: PersonalTopic[] = topics.map((topic) =>
      Object.assign(topic, { aliases: [], tags: [] }),
    );
    const links = new Map(personal.map((topic) => [topic.id, topic]));
    for (const row of executeSqliteQuerySync(
      db,
      query.selectFrom("topic_aliases").selectAll().orderBy("alias"),
    ).rows) {
      links.get(row.topicId)?.aliases.push(row.alias);
    }
    for (const row of executeSqliteQuerySync(
      db,
      query.selectFrom("topic_tags").selectAll().orderBy("tag"),
    ).rows) {
      links.get(row.topicId)?.tags.push(row.tag);
    }
    return personal;
  } finally {
    db.close();
  }
}

/** Personal session links, sources, destinations, and receipts have no Alcove counterpart. */
function addRequest(topic: PersonalTopic): Request {
  return parseRequest({
    action: "add",
    id: topic.id,
    title: topic.title,
    brief: topic.brief,
    why: topic.why,
    notes: topic.notes,
    priority: topic.priority,
    purpose: topic.purpose,
    workState: topic.workState,
    completionRule: topic.completionRule,
    origin: topic.origin,
    notifyBar: topic.notifyBar,
    aliases: topic.aliases,
    tags: topic.tags,
    ...(topic.workState === "monitoring"
      ? { monitoringReason: topic.monitoringReason, nextDueAtMs: topic.nextDueAtMs }
      : {}),
  });
}

/**
 * One-time offline import of the owner's personal Research topics into that member's own
 * encrypted MEMBER lane. Writes go through the native `add` request under storage admission.
 */
export async function importProtectedResearchTopics(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(inputSchema, input)) {
    refuse("invalid_input", "Supply one { email, sourceLedger, dryRun? } JSON object.");
  }
  const email = maintenanceEmail(input.email);
  const topics = readPersonalTopics(input.sourceLedger);
  const dryRun = input.dryRun === true;
  return withOfflineProtectedMember(
    settings,
    email,
    "Research import",
    async ({ authority, assertCurrent, revalidate, recovery, openStorage }) => {
      let opened: ReturnType<typeof openStorage> | undefined;
      const research = createProtectedResearchStorage({
        stateDir: settings.stateDir,
        assertCurrent,
        admit: async (grant, operation) => {
          if (dryRun || operation !== "stored-data") {
            refuse("unexpected_write", "Research import only adds this member's topics.");
          }
          opened ??= openStorage(createProtectedAgentCatalog([protectedResearchAgent]));
          const { storage, limit } = await opened;
          return storage(grant.profileId, grant.assertCurrent, "stored-data", await limit());
        },
        retireStoredData: (entries) => {
          if (entries.length) {
            refuse("unexpected_write", "Research import cannot retire stored data.");
          }
        },
        enrollPublication: recovery.enrollPublication,
        retainUncertainCommit: recovery.retainUncertainRemovalCommit,
      });
      const imported: string[] = [];
      const exists: string[] = [];
      const skipped: { id: string; reason: string }[] = [];
      try {
        const ledger = research.ledger(authority, "member");
        for (const topic of topics) {
          let request: Request;
          try {
            request = addRequest(topic);
          } catch (error) {
            skipped.push({ id: topic.id, reason: formatErrorMessage(error) });
            continue;
          }
          await revalidate();
          const current = await ledger.readTopic(topic.id, assertCurrent);
          if (current.topic) {
            exists.push(topic.id);
            continue;
          }
          if (current.closure) {
            skipped.push({ id: topic.id, reason: "This goal was closed in Alcove." });
            continue;
          }
          if (!dryRun) {
            await research.mutate(authority, "member", (assertAdmission, admission) =>
              ledger.run(
                (scope) => scope.execute({ type: "request", input: { request, now: Date.now() } }),
                assertAdmission,
                true,
                admission,
              ),
            );
          }
          imported.push(topic.id);
        }
      } finally {
        await research.close();
      }
      assertCurrent();
      return { dryRun, imported, exists, skipped };
    },
  );
}
