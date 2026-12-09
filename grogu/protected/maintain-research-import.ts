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
  hasTopicEnd,
  researchInactivityRule,
  researchInactivityMs,
  requireShortResearchTitle,
  requireTopicEnd,
  type LedgerDatabase,
  type Request,
  type Topic,
  type TopicDetailRecord,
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
const backfillSchema = Type.Object(
  {
    email: Type.String({ minLength: 1, maxLength: 254 }),
    endStates: Type.Array(
      Type.Object(
        {
          id: Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,95}$" }),
          lane: Type.Union([Type.Literal("member"), Type.Literal("isolated")]),
          expectedRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          completionRule: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
          expiresAtMs: Type.Optional(
            Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 50 },
    ),
    dryRun: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
const titleBackfillSchema = Type.Object(
  {
    email: Type.String({ minLength: 1, maxLength: 254 }),
    titles: Type.Array(
      Type.Object(
        {
          id: Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,95}$" }),
          lane: Type.Union([Type.Literal("member"), Type.Literal("isolated")]),
          expectedRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          title: Type.String({ minLength: 1, maxLength: 240 }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 50 },
    ),
    dryRun: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

type TopicPatch = {
  id: string;
  lane: "member" | "isolated";
  expectedRevision: number;
};

export async function backfillProtectedResearchTopicEnds(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(backfillSchema, input)) {
    refuse("invalid_input", "Supply { email, endStates, dryRun? } with exact topic revisions.");
  }
  const email = maintenanceEmail(input.email);
  const dryRun = input.dryRun === true;
  const repairedAt = Date.now();
  const entries = input.endStates.map(({ id, lane, expectedRevision, ...supplied }) => {
    const changes =
      supplied.completionRule === researchInactivityRule
        ? { ...supplied, expiresAtMs: repairedAt + researchInactivityMs }
        : supplied;
    requireTopicEnd(changes);
    return {
      lane,
      id,
      expectedRevision,
      changes,
    };
  });
  return backfillResearchTopics(
    settings,
    email,
    dryRun,
    "Research end states",
    entries,
    (entry, current) => {
      if (hasTopicEnd(current)) {
        refuse("end_state_exists", "This topic already has an end state.");
      }
      return parseRequest({
        action: "update",
        updates: [
          { id: entry.id, expectedRevision: entry.expectedRevision, changes: entry.changes },
        ],
      });
    },
  );
}

export async function backfillProtectedResearchTopicTitles(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(titleBackfillSchema, input)) {
    refuse("invalid_input", "Supply { email, titles, dryRun? } with exact topic revisions.");
  }
  return backfillResearchTopics(
    settings,
    maintenanceEmail(input.email),
    input.dryRun === true,
    "Research topic titles",
    input.titles,
    ({ id, expectedRevision, title }, current) => {
      const original = current.title;
      if (title === original) {
        refuse("title_unchanged", "This topic already has the requested title.");
      }
      const brief = current.brief.includes(original)
        ? current.brief
        : `${current.brief}${current.brief ? "\n\n" : ""}## Original topic title\n\n${original}`;
      const request = parseRequest({
        action: "update",
        updates: [{ id, expectedRevision, changes: { title, brief } }],
      });
      requireShortResearchTitle(request);
      return request;
    },
  );
}

function backfillResearchTopics<T extends TopicPatch>(
  settings: ReturnType<typeof parseRuntimeSettings>,
  email: string,
  dryRun: boolean,
  label: string,
  entries: readonly T[],
  requestFor: (entry: T, current: TopicDetailRecord) => Request,
) {
  if (new Set(entries.map(({ lane, id }) => `${lane}:${id}`)).size !== entries.length) {
    refuse("invalid_input", "Supply one change per topic and lane.");
  }
  return withOfflineProtectedMember(
    settings,
    email,
    label,
    async ({ authority, assertCurrent, revalidate, recovery, openStorage }) => {
      let opened: ReturnType<typeof openStorage> | undefined;
      const research = createProtectedResearchStorage({
        stateDir: settings.stateDir,
        assertCurrent,
        admit: async (grant, operation) => {
          if (dryRun || operation !== "stored-data") {
            refuse("unexpected_write", "Research repair only updates admitted topics.");
          }
          opened ??= openStorage(createProtectedAgentCatalog([protectedResearchAgent]));
          const { storage, limit } = await opened;
          return storage(grant.profileId, grant.assertCurrent, "stored-data", await limit());
        },
        retireStoredData: (retired) => {
          if (retired.length) {
            refuse("unexpected_write", "Research repair cannot retire stored data.");
          }
        },
        enrollPublication: recovery.enrollPublication,
        retainUncertainCommit: recovery.retainUncertainRemovalCommit,
      });
      try {
        const requests: { lane: TopicPatch["lane"]; request: Request }[] = [];
        for (const entry of entries) {
          const { lane, id, expectedRevision } = entry;
          await revalidate();
          const current = await research.ledger(authority, lane).readTopicDetail(id, assertCurrent);
          if (current?.status !== "active" || current.revision !== expectedRevision) {
            refuse("version_mismatch", "Reload the active topic before applying the repair.");
          }
          requests.push({ lane, request: requestFor(entry, current) });
        }
        if (!dryRun) {
          for (const { lane, request } of requests) {
            await revalidate();
            await research.mutate(authority, lane, (assertAdmission, admission) =>
              research
                .ledger(authority, lane)
                .run(
                  (scope) =>
                    scope.execute({ type: "request", input: { request, now: Date.now() } }),
                  assertAdmission,
                  true,
                  admission,
                ),
            );
          }
        }
        assertCurrent();
        return {
          dryRun,
          topics: entries.map(({ lane, id, expectedRevision }) => ({ lane, id, expectedRevision })),
        };
      } finally {
        await research.close();
      }
    },
  );
}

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
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version < 2 || version > 7) {
      refuse(
        "source_unsupported",
        "Use a personal Research ledger snapshot at schema version 2 through 7.",
      );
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
    ...(topic.shortTitle ? { shortTitle: topic.shortTitle } : {}),
    brief: topic.brief,
    why: topic.why,
    notes: topic.notes,
    priority: topic.priority,
    purpose: topic.purpose,
    workState: topic.workState,
    completionRule: topic.completionRule,
    ...(topic.expiresAtMs == null ? {} : { expiresAtMs: topic.expiresAtMs }),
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
