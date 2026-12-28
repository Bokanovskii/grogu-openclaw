import { prepareMemberFtsTerms } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import { executeSqliteQuerySync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { type Records, summaryColumns } from "./records.ts";
import {
  missingResearchTopic,
  ResearchCheckRefusal,
  researchTopicPageBytes,
  type Request,
  type Topic,
} from "./schema.ts";
import { topicPreview as preview } from "./topic-preview.ts";

const memberLookupBytes = 6_000;
const candidateColumns = [
  "topics.id",
  "topics.title",
  "topics.revision",
  "topics.status",
  "topics.completionRule",
  "topics.expiresAtMs",
  "topics.notes",
] as const;

type Candidate = Pick<
  Topic,
  "id" | "title" | "revision" | "status" | "completionRule" | "expiresAtMs" | "notes"
> & { excerpt?: string };

function card(row: Candidate, compact: boolean) {
  return {
    id: row.id,
    title: preview(row.title, compact ? 22 : 120),
    revision: row.revision,
    status: row.status,
    ...(row.completionRule
      ? { goal: preview(row.completionRule, compact ? 18 : 100) }
      : row.expiresAtMs != null
        ? { expiresAtMs: row.expiresAtMs }
        : {}),
    excerpt: preview(row.excerpt ?? (row.notes || row.title), compact ? 22 : 130),
  };
}

export function compactTopicLookup(topic: ReturnType<Records["get"]>) {
  const {
    id,
    title,
    revision,
    status,
    workState,
    checkerId,
    createdAtMs,
    updatedAtMs,
    lastCheckedAtMs,
    nextDueAtMs,
    expiresAtMs,
    lastFindingAtMs,
    sessionRefs,
  } = topic;
  return {
    id,
    title,
    revision,
    status,
    workState,
    checkerId,
    createdAtMs,
    updatedAtMs,
    lastCheckedAtMs,
    nextDueAtMs,
    expiresAtMs,
    lastFindingAtMs,
    ...(sessionRefs.length && { sessionRefs: sessionRefs.map(({ sessionId }) => ({ sessionId })) }),
    notes: preview(topic.notes, 240),
    briefExcerpt: preview(topic.brief, 1_000, true),
    completionRule: topic.completionRule && preview(topic.completionRule, 110),
    notifyBar: preview(topic.notifyBar, 160),
    monitoringReason: preview(topic.monitoringReason, 80),
    tags: topic.tags.slice(0, 3).map((tag) => preview(tag, 30)),
    observations: topic.observations.slice(0, 3).map(({ atMs, source, text }) => ({
      atMs,
      source:
        source.kind === "automation" && source.automationName
          ? preview(source.automationName, 36)
          : source.kind,
      text: preview(text, 300),
    })),
    sources: topic.sources.slice(0, 2).map(({ id: sourceId, lastStatus, lastFetchedAtMs }) => ({
      id: sourceId,
      lastStatus,
      lastFetchedAtMs,
    })),
  };
}

export function compactTopicPage<T, Row extends object>(
  items: readonly T[],
  project: (item: T) => Row,
) {
  const topics = [];
  let bytes = 128;
  for (const item of items) {
    const topic = project(item);
    bytes += Buffer.byteLength(JSON.stringify(topic)) + 1;
    if (bytes > researchTopicPageBytes) {
      break;
    }
    topics.push(topic);
  }
  const omitted = items.length - topics.length;
  return { topics, ...(omitted > 0 && { omitted }) };
}

function memberMatches(groups: { rows: Candidate[]; exact?: true }[], limit: number) {
  const positions = new Map<string, number>();
  const rows: Candidate[] = [];
  const results = groups.map(({ rows: hits, exact }) => ({
    matches: [] as number[],
    ...(exact && { exact }),
    omitted: hits.length || undefined,
  }));
  const reply = { topics: [] as ReturnType<typeof card>[], results };
  const fits = () => Buffer.byteLength(JSON.stringify(reply)) <= memberLookupBytes;
  const keep = (row: Candidate, result: (typeof results)[number]) => {
    let position = positions.get(row.id);
    if (position === undefined) {
      position = rows.length;
      positions.set(row.id, position);
      rows.push(row);
    }
    result.matches.push(position);
    result.omitted = (result.omitted ?? 0) - 1 || undefined;
  };
  // Reserve every query's first hit, then share the remaining space by rank.
  for (const [index, group] of groups.entries()) {
    if (group.rows[0]) {
      keep(group.rows[0], results[index]!);
    }
  }
  reply.topics = rows.map((row) => card(row, false));
  if (!fits()) {
    // At most 20 primary hits, even if all IDs and JSON-escaped excerpts are long.
    reply.topics = rows.map((row) => card(row, true));
  }
  for (let rank = 1; rank < limit; rank++) {
    for (const [index, group] of groups.entries()) {
      const row = group.rows[rank];
      if (!row) {
        continue;
      }
      const result = results[index]!;
      const added = !positions.has(row.id);
      if (added) {
        reply.topics.push(card(row, false));
      }
      keep(row, result);
      if (!fits()) {
        result.matches.pop();
        result.omitted = (result.omitted ?? 0) + 1;
        if (added) {
          reply.topics.pop();
          rows.pop();
          positions.delete(row.id);
        }
      }
    }
  }
  return reply;
}

export function lookupTopics(records: Records, request: Extract<Request, { action: "lookup" }>) {
  if ("id" in request) {
    const topic = records.get(request.id);
    return records.member && !request.full ? compactTopicLookup(topic) : topic;
  }
  if ("ids" in request) {
    const { topics } = compactTopicPage(request.ids, (id) => {
      try {
        return compactTopicLookup(records.get(id));
      } catch (error) {
        if (
          !(error instanceof ResearchCheckRefusal) ||
          error.code !== "research-check:missingTopic"
        ) {
          throw error;
        }
        return missingResearchTopic(id);
      }
    });
    return { topics };
  }
  const { db, query, member } = records;
  let candidates = query.selectFrom("topics");
  if (request.automationId !== undefined) {
    candidates = candidates.where("topics.automationId", "=", request.automationId);
  }
  if (request.status) {
    candidates = candidates.where("topics.status", "=", request.status);
  }
  if (request.purpose) {
    candidates = candidates.where("topics.purpose", "=", request.purpose);
  }
  const { sessionKey, category, queries } = request;
  if (sessionKey) {
    candidates = candidates.where((eb) =>
      eb.exists(
        eb
          .selectFrom("topic_sessions")
          .select("topicId")
          .whereRef("topicId", "=", "topics.id")
          .where("sessionKey", "=", sessionKey),
      ),
    );
  }
  if (category) {
    candidates = candidates.where((eb) =>
      eb.exists(
        eb
          .selectFrom("topic_tags")
          .select("topicId")
          .whereRef("topicId", "=", "topics.id")
          .where("tag", "=", category),
      ),
    );
  }
  const limit = request.limit ?? (queries ? 8 : 20);
  if (!queries) {
    const recent = candidates.orderBy("topics.updatedAtMs", "desc").limit(limit);
    if (!member) {
      return {
        topics: executeSqliteQuerySync(db, recent.select(summaryColumns)).rows,
        results: [],
      };
    }
    return {
      topics: executeSqliteQuerySync(db, recent.select(candidateColumns)).rows.map((row) =>
        card(row, true),
      ),
      results: [],
    };
  }
  const search = (text: string) => {
    const terms = (
      member
        ? prepareMemberFtsTerms(text, true)
        : [...new Set(text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [])]
            .slice(0, 16)
            .map((word) => `"${word}"`)
    ).join(" OR ");
    return terms
      ? candidates
          .innerJoin("topic_search", "topic_search.topicId", "topics.id")
          .where("topic_search.topic_search", "match", terms)
      : undefined;
  };
  if (member) {
    const groups = queries.map((text): { rows: Candidate[]; exact?: true } => {
      const exact = executeSqliteQuerySync(
        db,
        candidates.select(candidateColumns).where("topics.id", "=", text),
      ).rows;
      if (exact.length) {
        return { rows: exact, exact: true };
      }
      const fts = search(text);
      const rows = fts
        ? executeSqliteQuerySync(
            db,
            fts
              .select(candidateColumns)
              .select((eb) =>
                eb
                  .fn<string>("snippet", [
                    eb.ref("topic_search.topic_search"),
                    eb.val(-1),
                    eb.val(""),
                    eb.val(""),
                    eb.val("…"),
                    eb.val(10),
                  ])
                  .as("excerpt"),
              )
              .orderBy((eb) =>
                eb.fn<number>("bm25", [
                  eb.ref("topic_search.topic_search"),
                  eb.val(0),
                  eb.val(16),
                  eb.val(6),
                  eb.val(1),
                ]),
              )
              .orderBy("topics.id")
              .limit(limit),
          ).rows
        : [];
      return { rows };
    });
    return memberMatches(groups, limit);
  }
  const topics = new Map<string, { id: string }>();
  const results = queries.map((text) => {
    const exact = executeSqliteQuerySync(
      db,
      candidates.select(summaryColumns).where("topics.id", "=", text),
    ).rows;
    const fts = exact.length ? undefined : search(text);
    const rows = fts
      ? executeSqliteQuerySync(
          db,
          fts.select(summaryColumns).orderBy("topic_search.rank").orderBy("topics.id").limit(limit),
        ).rows
      : exact;
    return {
      query: text,
      match: exact.length ? "id" : "terms",
      ids: rows.map((row) => {
        topics.set(row.id, row);
        return row.id;
      }),
    };
  });
  return { topics: [...topics.values()], results };
}
