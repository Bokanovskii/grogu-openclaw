import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  type openNodeSqliteDatabase,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { LedgerDatabase, SessionRef, Topic } from "./schema.ts";
import { readTopicObservations, requireResearchTopic, ResearchCheckRefusal } from "./schema.ts";

type TopicLinks = {
  aliases: string[];
  tags: string[];
  sessionRefs: SessionRef[];
  sourceIds: string[];
};

export function unionLinks(...links: Partial<TopicLinks>[]): TopicLinks {
  const strings = (key: "aliases" | "tags" | "sourceIds") =>
    [...new Set(links.flatMap((item) => item[key] ?? []))].toSorted();
  const sessions = new Map<string, SessionRef>();
  for (const ref of links.flatMap((item) => item.sessionRefs ?? [])) {
    const key = JSON.stringify([ref.sessionKey, ref.sessionId, ref.messageId ?? ""]);
    sessions.set(key, ref);
  }
  return {
    aliases: strings("aliases"),
    tags: strings("tags"),
    sourceIds: strings("sourceIds"),
    sessionRefs: [...sessions.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([, ref]) => ref),
  };
}

export const summaryColumns = [
  "topics.id",
  "topics.title",
  "topics.why",
  "topics.notes",
  "topics.priority",
  "topics.purpose",
  "topics.workState",
  "topics.status",
  "topics.origin",
  "topics.notifyBar",
  "topics.nextDueAtMs",
  "topics.expiresAtMs",
  "topics.lastCheckedAtMs",
  "topics.revision",
  "topics.serviceCount",
  "topics.waitingSinceMs",
] as const;

export class Records {
  hasTombstone(id: string) {
    return (
      executeSqliteQuerySync(
        this.db,
        this.query.selectFrom("topic_tombstones").select("id").where("id", "=", id),
      ).rows.length > 0
    );
  }

  assertOpen(id: string) {
    if (this.hasTombstone(id)) {
      throw new ResearchCheckRefusal("publicationTopicClosed");
    }
  }
  readonly query;

  constructor(
    readonly db: ReturnType<typeof openNodeSqliteDatabase>,
    readonly member = false,
  ) {
    this.query = getNodeSqliteKysely<LedgerDatabase>(db);
  }

  findTopic(id: string) {
    return executeSqliteQuerySync(
      this.db,
      this.query.selectFrom("topics").selectAll().where("id", "=", id),
    ).rows[0];
  }

  topic(id: string) {
    return requireResearchTopic(this.findTopic(id));
  }

  source(id: string) {
    const row = executeSqliteQuerySync(
      this.db,
      this.query.selectFrom("sources").selectAll().where("id", "=", id),
    ).rows[0];
    if (!row) {
      throw new ResearchCheckRefusal("missingSource");
    }
    return row;
  }

  sources(id: string) {
    return executeSqliteQuerySync(
      this.db,
      this.query
        .selectFrom("sources")
        .innerJoin("topic_sources", "topic_sources.sourceId", "sources.id")
        .selectAll("sources")
        .where("topic_sources.topicId", "=", id)
        .orderBy("sources.id"),
    ).rows;
  }

  links(id: string): TopicLinks {
    return {
      aliases: executeSqliteQuerySync(
        this.db,
        this.query
          .selectFrom("topic_aliases")
          .select("alias")
          .where("topicId", "=", id)
          .orderBy("alias"),
      ).rows.map((row) => row.alias),
      tags: executeSqliteQuerySync(
        this.db,
        this.query.selectFrom("topic_tags").select("tag").where("topicId", "=", id).orderBy("tag"),
      ).rows.map((row) => row.tag),
      sourceIds: executeSqliteQuerySync(
        this.db,
        this.query
          .selectFrom("topic_sources")
          .select("sourceId")
          .where("topicId", "=", id)
          .orderBy("sourceId"),
      ).rows.map((row) => row.sourceId),
      sessionRefs: executeSqliteQuerySync(
        this.db,
        this.query
          .selectFrom("topic_sessions")
          .select(["sessionKey", "sessionId", "messageId"])
          .where("topicId", "=", id)
          .orderBy("sessionKey")
          .orderBy("sessionId")
          .orderBy("messageId"),
      ).rows.map((row) => {
        const ref: SessionRef = { sessionKey: row.sessionKey, sessionId: row.sessionId };
        if (row.messageId) {
          ref.messageId = row.messageId;
        }
        return ref;
      }),
    };
  }

  destinations(id: string) {
    return executeSqliteQuerySync(
      this.db,
      this.query
        .selectFrom("completion_destinations")
        .selectAll()
        .where("topicId", "=", id)
        .orderBy("destinationId"),
    ).rows;
  }

  get(id: string) {
    const { observationsJson, ...topic } = this.topic(id);
    return {
      ...topic,
      observations: readTopicObservations(observationsJson),
      ...this.links(id),
      sources: this.sources(id),
      destinations: this.destinations(id).map(({ receiptJson, ...destination }) => {
        const receipt: unknown = receiptJson === null ? null : JSON.parse(receiptJson);
        return Object.assign(destination, { receipt });
      }),
    };
  }

  expectRevision(topic: { revision: number }, expected: number | undefined) {
    if (topic.revision !== expected) {
      throw new ResearchCheckRefusal("revision");
    }
  }

  active(topic: Topic) {
    if (topic.status !== "active") {
      throw new ResearchCheckRefusal("inactive");
    }
  }

  setLinks(id: string, input: Partial<TopicLinks>) {
    const links = unionLinks(input);
    if (input.sourceIds !== undefined) {
      for (const sourceId of links.sourceIds) {
        this.source(sourceId);
      }
      executeSqliteQuerySync(
        this.db,
        this.query.deleteFrom("topic_sources").where("topicId", "=", id),
      );
      if (links.sourceIds.length) {
        executeSqliteQuerySync(
          this.db,
          this.query
            .insertInto("topic_sources")
            .values(links.sourceIds.map((sourceId) => ({ topicId: id, sourceId }))),
        );
      }
    }
    if (input.aliases !== undefined) {
      executeSqliteQuerySync(
        this.db,
        this.query.deleteFrom("topic_aliases").where("topicId", "=", id),
      );
      if (links.aliases.length) {
        executeSqliteQuerySync(
          this.db,
          this.query
            .insertInto("topic_aliases")
            .values(links.aliases.map((alias) => ({ topicId: id, alias }))),
        );
      }
    }
    if (input.tags !== undefined) {
      executeSqliteQuerySync(
        this.db,
        this.query.deleteFrom("topic_tags").where("topicId", "=", id),
      );
      if (links.tags.length) {
        executeSqliteQuerySync(
          this.db,
          this.query
            .insertInto("topic_tags")
            .values(links.tags.map((tag) => ({ topicId: id, tag }))),
        );
      }
    }
    if (input.sessionRefs !== undefined) {
      executeSqliteQuerySync(
        this.db,
        this.query.deleteFrom("topic_sessions").where("topicId", "=", id),
      );
      if (links.sessionRefs.length) {
        executeSqliteQuerySync(
          this.db,
          this.query.insertInto("topic_sessions").values(
            links.sessionRefs.map(({ sessionKey, sessionId, messageId }) => ({
              topicId: id,
              sessionKey,
              sessionId,
              messageId: messageId ?? "",
            })),
          ),
        );
      }
    }
  }

  index(id: string) {
    executeSqliteQuerySync(
      this.db,
      this.query.deleteFrom("topic_search").where("topicId", "=", id),
    );
    if (this.member) {
      this.indexMemberTopics(id);
      return;
    }
    const topic = this.topic(id);
    const { aliases } = this.links(id);
    executeSqliteQuerySync(
      this.db,
      this.query.insertInto("topic_search").values({
        topicId: id,
        title: topic.title,
        aliases: aliases.join("\n"),
        summary: `${topic.why}\n${topic.notes}`,
      }),
    );
  }

  indexMemberTopics(id?: string) {
    // Restore starts with an empty FTS table; one insert avoids per-topic queries and scans.
    const insert = `
      INSERT INTO topic_search(topicId, title, aliases, summary)
      SELECT t.id, t.title || coalesce(char(10) || nullif(t.shortTitle, t.title), ''),
        coalesce((SELECT group_concat(alias, char(10) ORDER BY alias) FROM topic_aliases
                  WHERE topicId = t.id), '') || char(10) ||
        coalesce((SELECT group_concat(tag, char(10) ORDER BY tag) FROM topic_tags
                  WHERE topicId = t.id), ''),
        t.why || char(10) || t.notes || char(10) || coalesce(t.completionRule, '') ||
        char(10) || substr(t.brief, 1, 4000) || char(10) ||
        coalesce((SELECT group_concat(value ->> '$.text', char(10))
                  FROM json_each(t.observationsJson)), '')
      FROM topics t`;
    if (id === undefined) {
      this.db.exec(insert);
    } else {
      this.db.prepare(`${insert} WHERE t.id = ?`).run(id);
    }
  }

  bump(topic: Topic, now: number, changes: Partial<Topic>) {
    executeSqliteQuerySync(
      this.db,
      this.query
        .updateTable("topics")
        .set({ ...changes, revision: topic.revision + 1, updatedAtMs: now })
        .where("id", "=", topic.id),
    );
    this.index(topic.id);
    return this.get(topic.id);
  }

  delete(id: string, operationId?: string, keepPublications = false) {
    if (this.member) {
      const topic = this.topic(id);
      const existing = executeSqliteQuerySync(
        this.db,
        this.query.selectFrom("topic_tombstones").selectAll().where("id", "=", id),
      ).rows[0];
      if (existing) {
        if (existing.operationId !== operationId || existing.revision !== topic.revision) {
          throw new Error("Research goal is closing or closed; its tombstone cannot be replaced.");
        }
      } else {
        executeSqliteQuerySync(
          this.db,
          this.query.insertInto("topic_tombstones").values({
            id,
            revision: topic.revision,
            operationId: operationId ?? null,
          }),
        );
      }
      const publications = this.query.deleteFrom("research_publications").where("topicId", "=", id);
      if (keepPublications) {
        executeSqliteQuerySync(
          this.db,
          this.query
            .updateTable("research_publications")
            .set({ scheduledCheckOffer: 0 })
            .where("topicId", "=", id)
            .where("scheduledCheckOffer", "=", 1)
            .where("resultId", "is", null),
        );
      }
      executeSqliteQuerySync(
        this.db,
        keepPublications
          ? publications.where("kind", "=", "session").where("receiptJson", "is not", null)
          : publications,
      );
    }
    executeSqliteQuerySync(this.db, this.query.deleteFrom("topics").where("id", "=", id));
    return { id, deleted: true };
  }

  eligible(now: number) {
    return this.query
      .selectFrom("topics")
      .where("status", "=", "active")
      .where((eb) =>
        eb.or([
          eb("expiresAtMs", "<=", now),
          eb("workState", "=", "ready"),
          eb.and([eb("workState", "=", "monitoring"), eb("nextDueAtMs", "<=", now)]),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb("expiresAtMs", "<=", now),
          eb.not(
            eb.exists(
              eb
                .selectFrom("topic_sources as ts")
                .innerJoin("sources as s", "s.id", "ts.sourceId")
                .select("s.id")
                .whereRef("ts.topicId", "=", "topics.id")
                .where((inner) =>
                  inner.or([
                    inner("s.backoffUntilMs", ">", now),
                    inner(
                      inner(
                        "s.lastAttemptedAtMs",
                        "+",
                        inner("s.minimumIntervalMinutes", "*", 60_000),
                      ),
                      ">",
                      now,
                    ),
                    inner(
                      inner(
                        "s.lastFetchedAtMs",
                        "+",
                        inner("s.minimumIntervalMinutes", "*", 60_000),
                      ),
                      ">",
                      now,
                    ),
                  ]),
                ),
            ),
          ),
        ]),
      );
  }

  newTopicRound(now: number) {
    const first = executeSqliteQuerySync(
      this.db,
      this.eligible(now).select("serviceCount").orderBy("serviceCount").limit(1),
    ).rows[0];
    return first ? first.serviceCount + 1 : 0;
  }
}
