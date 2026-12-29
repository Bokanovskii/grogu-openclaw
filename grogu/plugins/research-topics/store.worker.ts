import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  enableNodeSqliteKyselyStatementCache,
  executeSqliteQuerySync,
  openNodeSqliteDatabase,
  requestSqliteWorkerOperationAdmission,
  runSqliteDeferredTransactionSync,
  runSqliteImmediateTransactionSync,
  type SqliteWorkerBackend,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { expireResearchTopic, handleCompletion } from "./completion.ts";
import { compactTopicLookup, compactTopicPage, lookupTopics } from "./lookup.ts";
import {
  bindPublications,
  confirmPublication,
  deferPublication,
  discardPublications,
  listPublications,
  stagePublication,
} from "./member-publication.ts";
import { MemberStorage } from "./member-storage.ts";
import { Records, summaryColumns, unionLinks } from "./records.ts";
import {
  parseRequest,
  parseLedgerRequest,
  researchReadActions,
  ResearchCheckRefusal,
  researchReadResult,
  researchUpdateReceipt,
  readTopicObservations,
  recordTopicObservations,
  requireMemberResearchWriteSize,
  requireTopicEnd,
  hasResearchCheckSchedule,
  readResearchAutomationEndId,
  researchDeadlineRule,
  researchInactivityMs,
  researchInactivityRule,
  researchTopicEnd,
  usesResearchInactivity,
  type LedgerOperations,
  type Request,
  type SessionRef,
  type Source,
  type Topic,
} from "./schema.ts";
import { initializeLedgerDatabase } from "./storage.ts";
import { topicPreview } from "./topic-preview.ts";

type Schedule = Pick<Topic, "workState" | "monitoringReason" | "nextDueAtMs">;

const routineRecheck = (now: number): Schedule => ({
  workState: "monitoring",
  nextDueAtMs: now + 86_400_000,
  monitoringReason: "Routine recheck",
});

function schedule(
  topic: Schedule,
  changes: Partial<Omit<Schedule, "monitoringReason">> & { monitoringReason?: string | null },
  defaultState = topic.workState,
  memberFallback?: Schedule,
): Schedule {
  const hasSchedule = changes.nextDueAtMs != null || Boolean(changes.monitoringReason?.trim());
  const state = changes.workState ?? (hasSchedule ? "monitoring" : defaultState);
  if (state !== "monitoring") {
    if (hasSchedule) {
      throw new ResearchCheckRefusal("monitoringState");
    }
    return { workState: state, monitoringReason: "", nextDueAtMs: null };
  }
  const reason =
    changes.monitoringReason ?? (topic.monitoringReason || memberFallback?.monitoringReason || "");
  const due =
    changes.nextDueAtMs === undefined
      ? (topic.nextDueAtMs ?? memberFallback?.nextDueAtMs ?? null)
      : changes.nextDueAtMs;
  if (!reason.trim()) {
    throw new ResearchCheckRefusal(due === null ? "monitoringFields" : "monitoringReason");
  }
  if (due === null) {
    throw new ResearchCheckRefusal("monitoringDue");
  }
  return { workState: state, monitoringReason: reason, nextDueAtMs: due };
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function authorizedSessions(
  existing: SessionRef[],
  requested: SessionRef[] | undefined,
  caller: LedgerOperations["request"]["input"]["caller"],
) {
  for (const ref of requested ?? []) {
    const retained = existing.some(
      (old) =>
        old.sessionKey === ref.sessionKey &&
        old.sessionId === ref.sessionId &&
        old.messageId === ref.messageId,
    );
    if (
      !retained &&
      (!caller || ref.sessionKey !== caller.sessionKey || ref.sessionId !== caller.sessionId)
    ) {
      throw new ResearchCheckRefusal("sessionReference");
    }
  }
  return unionLinks({ sessionRefs: existing }, { sessionRefs: requested }).sessionRefs;
}

class Ledger {
  private readonly records;
  readonly memberStorage: MemberStorage | undefined;

  constructor(
    databasePath: string,
    identity?: { memberId: string; laneId: string },
    existingOnly = false,
  ) {
    if (identity !== undefined) {
      this.memberStorage = new MemberStorage(databasePath, identity, existingOnly);
      this.records = this.memberStorage.records;
      return;
    }
    const directory = path.dirname(databasePath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const db = openNodeSqliteDatabase(databasePath);
    try {
      chmodSync(databasePath, 0o600);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      runSqliteImmediateTransactionSync(db, () => initializeLedgerDatabase(db, Date.now()));
      enableNodeSqliteKyselyStatementCache(db);
      this.records = new Records(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    if (this.memberStorage) {
      this.memberStorage.close();
    } else {
      this.records.db.close();
    }
  }

  publication(input: LedgerOperations["publication"]["input"]) {
    return runSqliteDeferredTransactionSync(this.records.db, () => {
      if (input.expectedRevision === undefined) {
        this.records.assertOpen(input.id);
        if (!this.records.findTopic(input.id)) {
          throw new ResearchCheckRefusal("publicationTopicSelection");
        }
      }
      const topic = this.records.get(input.id);
      if (input.expectedRevision !== undefined) {
        this.records.expectRevision(topic, input.expectedRevision);
      }
      return topic;
    });
  }

  private listing(input: { status?: Topic["status"]; purpose?: Topic["purpose"]; after?: string }) {
    let query = this.records.query.selectFrom("topics");
    if (input.status) {
      query = query.where("status", "=", input.status);
    } else {
      query = query.where("status", "!=", "expired");
    }
    if (input.after) {
      query = query.where("id", ">", input.after);
    }
    if (input.purpose) {
      query = query.where("purpose", "=", input.purpose);
    }
    return query.orderBy("id");
  }

  memberTopics(input: LedgerOperations["memberTopics"]["input"]) {
    const { automationEnd, activity, ...paging } = input;
    parseRequest({ action: "list", ...paging });
    let listing = this.listing(paging);
    if (activity) {
      listing = listing
        .clearOrderBy()
        .orderBy(
          (eb) =>
            eb.fn<number>("max", [
              eb.fn.coalesce("lastFindingAtMs", eb.val(-1)),
              eb.fn.coalesce("lastNotifiedAtMs", eb.val(-1)),
            ]),
          "desc",
        )
        .orderBy("lastCheckedAtMs", "desc")
        .orderBy("createdAtMs", "desc")
        .orderBy("id", "desc");
      if (activity.after) {
        const after = activity.after;
        listing = listing.where((eb) => {
          const finding = eb.fn<number>("max", [
            eb.fn.coalesce("lastFindingAtMs", eb.val(-1)),
            eb.fn.coalesce("lastNotifiedAtMs", eb.val(-1)),
          ]);
          const check = eb.fn.coalesce("lastCheckedAtMs", eb.val(-1));
          return eb.or([
            eb(finding, "<", after.lastFindingAtMs ?? -1),
            eb.and([
              eb(finding, "=", after.lastFindingAtMs ?? -1),
              eb.or([
                eb(check, "<", after.lastCheckedAtMs ?? -1),
                eb.and([
                  eb(check, "=", after.lastCheckedAtMs ?? -1),
                  eb.or([
                    eb("createdAtMs", "<", after.createdAtMs),
                    eb.and([
                      eb("createdAtMs", "=", after.createdAtMs),
                      eb("id", activity.includeEqual ? "<=" : "<", after.id),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]);
        });
      }
    }
    const query = listing.select([
      "id",
      "title",
      "shortTitle",
      "revision",
      "status",
      "workState",
      "updatedAtMs",
      "createdAtMs",
      "lastCheckedAtMs",
      "lastFindingAtMs",
      "lastNotifiedAtMs",
      "checkerId",
    ]);
    const rows = executeSqliteQuerySync(
      this.records.db,
      (automationEnd
        ? query
            .where("status", "=", "active")
            .where("completionRule", "like", "Close when automation % completes or is deleted.")
            .select("completionRule")
        : query.select((eb) => eb.val(null).as("completionRule"))
      ).limit(input.limit + 1),
    ).rows;
    return {
      topics: rows
        .slice(0, input.limit)
        .map(({ completionRule, lastNotifiedAtMs, lastFindingAtMs, ...topic }) => {
          const automationEndId = automationEnd
            ? readResearchAutomationEndId(completionRule)
            : undefined;
          const finding = Math.max(lastFindingAtMs ?? -1, lastNotifiedAtMs ?? -1);
          return Object.assign(topic, {
            lastFindingAtMs: finding < 0 ? null : finding,
            ...(automationEndId && { automationEndId }),
          });
        }),
      nextCursor: rows.length > input.limit ? rows[input.limit - 1]!.id : null,
    };
  }

  memberCheckTopics({
    checkerId,
    linkedOnly,
    includeInactive,
    dueAtMs,
    topicIds,
  }: LedgerOperations["memberCheckTopics"]["input"]) {
    if (topicIds?.length === 0) {
      return [];
    }
    const r = this.records;
    let topics = r.query
      .selectFrom("topics")
      .select(["id", "title", "revision", "checkerId", "createdAtMs"]);
    if (!includeInactive) {
      topics = topics.where("status", "=", "active");
    }
    if (linkedOnly) {
      topics = topics.where("checkerId", "is not", null);
    }
    if (topicIds) {
      topics = topics.where("id", "in", topicIds);
    }
    return checkerId === undefined
      ? executeSqliteQuerySync(r.db, topics.select((eb) => eb.val("").as("brief")).orderBy("id"))
          .rows
      : executeSqliteQuerySync(
          r.db,
          (dueAtMs === undefined
            ? topics
            : topics
                .select("nextDueAtMs")
                .select((eb) => eb("id", "in", r.eligible(dueAtMs).select("id")).as("due"))
                .orderBy((eb) =>
                  eb
                    .case()
                    .when("expiresAtMs", "<=", dueAtMs)
                    .then(eb.ref("expiresAtMs"))
                    .else(eb.fn.coalesce("nextDueAtMs", "waitingSinceMs"))
                    .end(),
                )
          )
            .select("brief")
            .where("checkerId", "=", checkerId)
            .orderBy("id"),
        ).rows;
  }

  setCheckTopics({
    checkerId,
    topics,
  }: LedgerOperations["hostSetCheckTopics"]["input"]): LedgerOperations["hostSetCheckTopics"]["output"] {
    const r = this.records;
    const wanted = new Set(topics.map(({ id }) => id));
    const current = executeSqliteQuerySync(
      r.db,
      r.query.selectFrom("topics").select(["id", "status", "checkerId", "createdAtMs"]),
    ).rows;
    const byId = new Map(current.map((topic) => [topic.id, topic]));
    for (const expected of topics) {
      const topic = byId.get(expected.id);
      if (
        !topic ||
        topic.status !== "active" ||
        topic.createdAtMs !== expected.createdAtMs ||
        (topic.checkerId !== checkerId && topic.checkerId !== expected.checkerId)
      ) {
        return { status: "conflict", id: expected.id };
      }
    }
    for (const topic of current) {
      const next = wanted.has(topic.id)
        ? checkerId
        : topic.checkerId === checkerId
          ? null
          : topic.checkerId;
      if (next !== topic.checkerId) {
        executeSqliteQuerySync(
          r.db,
          r.query.updateTable("topics").set({ checkerId: next }).where("id", "=", topic.id),
        );
      }
    }
    return { status: "updated" };
  }

  memberTopic(input: LedgerOperations["memberTopic"]["input"]) {
    parseRequest({ action: "lookup", id: input.id });
    const topic = this.records.findTopic(input.id);
    const closed = executeSqliteQuerySync(
      this.records.db,
      this.records.query
        .selectFrom("topic_tombstones")
        .select(["revision", "operationId"])
        .where("id", "=", input.id),
    ).rows[0];
    return {
      topic: topic
        ? {
            id: topic.id,
            title: topic.title,
            revision: topic.revision,
            status: topic.status,
            updatedAtMs: topic.updatedAtMs,
          }
        : null,
      closure: closed ?? null,
    };
  }

  execute(input: LedgerOperations["request"]["input"], prepared = false) {
    const { request, now, flatCheck } = parseLedgerRequest(input, Boolean(this.memberStorage));
    const dispatch = () => this.dispatch(request, now, input, flatCheck);
    if (researchReadActions.has(request.action)) {
      return runSqliteDeferredTransactionSync(this.records.db, dispatch);
    }
    if (this.memberStorage) {
      if (!prepared) {
        throw new Error("MEMBER ledger mutation requires projected-byte host admission.");
      }
      if (request.action === "forget") {
        throw new Error("MEMBER deletion requires the host-only confirmed Close operation.");
      }
      if (
        request.action === "finalize" ||
        request.action === "confirm_completion" ||
        request.action === "prepare_text"
      ) {
        throw new Error("MEMBER evidence completion does not use delivery receipts.");
      }
      if (request.action === "complete") {
        if (this.records.hasTombstone(request.id)) {
          if (this.records.findTopic(request.id)) {
            throw new ResearchCheckRefusal("publicationTopicClosed");
          }
          return { id: request.id, deleted: true, replayed: true };
        }
        return dispatch();
      }
      const topicIds =
        request.action === "merge"
          ? [request.sourceId, request.id]
          : request.action === "update" || request.action === "record_check"
            ? request.updates.map((update) => update.id)
            : "id" in request && !request.action.startsWith("source_")
              ? [request.id]
              : [];
      for (const id of topicIds) {
        this.records.assertOpen(id);
      }
      return dispatch();
    }
    return runSqliteImmediateTransactionSync(
      this.records.db,
      () => {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
        return dispatch();
      },
      {
        withCommit(commit) {
          requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
          commit();
        },
      },
    );
  }

  private closeState(input: LedgerOperations["hostClose"]["input"]) {
    if (!this.memberStorage || input.confirmed !== true) {
      throw new Error("Confirmed Close is available only to the MEMBER ledger host.");
    }
    parseRequest({ action: "forget", id: input.id, expectedRevision: input.expectedRevision });
    if (
      typeof input.operationId !== "string" ||
      !input.operationId.trim() ||
      input.operationId.length > 128
    ) {
      throw new Error("Confirmed Close requires a stable operationId.");
    }
    const r = this.records;
    const closed = executeSqliteQuerySync(
      r.db,
      r.query.selectFrom("topic_tombstones").selectAll().where("id", "=", input.id),
    ).rows[0];
    if (closed) {
      if (closed.operationId !== input.operationId || closed.revision !== input.expectedRevision) {
        throw new Error("Research goal is closed; its tombstone cannot be replaced.");
      }
    }
    const topic = r.findTopic(input.id);
    if (topic) {
      r.expectRevision(topic, input.expectedRevision);
    } else if (!closed) {
      throw new Error("Unknown research topic. Reload its current state before closing.");
    }
    return { topic, closed };
  }

  hostPrepareClose(
    input: LedgerOperations["hostPrepareClose"]["input"],
  ): LedgerOperations["hostPrepareClose"]["output"] {
    const { topic, closed } = this.closeState(input);
    if (closed) {
      return { id: input.id, state: topic ? "closing" : "closed" };
    }
    if (!topic) {
      throw new Error("Confirmed Close requires a current topic.");
    }
    const r = this.records;
    executeSqliteQuerySync(
      r.db,
      r.query.insertInto("topic_tombstones").values({
        id: topic.id,
        revision: topic.revision,
        operationId: input.operationId,
      }),
    );
    // Freeze the producer before cross-owner outcome retention can partially succeed.
    executeSqliteQuerySync(
      r.db,
      r.query
        .updateTable("topics")
        .set({ status: "completion_pending", updatedAtMs: Date.now() })
        .where("id", "=", topic.id),
    );
    return { id: topic.id, state: "closing" };
  }

  hostClose(input: LedgerOperations["hostClose"]["input"]) {
    const { topic, closed } = this.closeState(input);
    if (!closed) {
      throw new Error("Confirmed Close requires its retained closing operation.");
    }
    if (!topic) {
      return { id: input.id, closed: true, replayed: true };
    }
    this.records.delete(topic.id, input.operationId);
    return { id: topic.id, closed: true, replayed: false };
  }

  matchMessage(input: LedgerOperations["matchMessage"]["input"]) {
    const r = this.records;
    return runSqliteDeferredTransactionSync(r.db, () => {
      const topics = executeSqliteQuerySync(
        r.db,
        r.query
          .selectFrom("topics")
          .innerJoin("completion_destinations as d", "d.topicId", "topics.id")
          .select(["topics.id", "topics.revision", "topics.completionId"])
          .where("topics.status", "=", "completion_pending")
          .where("topics.ownerText", "=", input.ownerText)
          .where("d.kind", "=", "main")
          .where("d.sessionKey", "=", input.caller.sessionKey)
          .where("d.sessionId", "=", input.caller.sessionId)
          .limit(2),
      ).rows;
      const topic = topics[0];
      if (!topic?.completionId || topics.length !== 1) {
        return undefined;
      }
      return { id: topic.id, expectedRevision: topic.revision, completionId: topic.completionId };
    });
  }

  private changeTopic(
    request:
      | Extract<Request, { action: "update" }>["updates"][number]
      | Extract<Request, { action: "merge" }>,
    now: number,
    evidence: LedgerOperations["request"]["input"],
    source?: { id: string; expectedRevision: number },
  ) {
    const { caller } = evidence;
    const r = this.records;
    const topic = r.topic(request.id);
    r.expectRevision(topic, request.expectedRevision);
    r.active(topic);
    const { aliases, tags, sourceIds, sessionRefs, observation, newInformation, ...changes } =
      request.changes;
    if (r.member) {
      requireMemberResearchWriteSize({ brief: changes.brief, observation });
    }
    if (changes.shortTitle !== undefined) {
      changes.shortTitle = changes.shortTitle.trim();
    }
    if (newInformation && !observation) {
      throw new ResearchCheckRefusal("observation");
    }
    if (
      typeof changes.expiresAtMs === "number" &&
      changes.completionRule === undefined &&
      usesResearchInactivity(topic.completionRule)
    ) {
      changes.completionRule = researchDeadlineRule(topic.completionRule);
    }
    if (
      usesResearchInactivity(topic.completionRule) &&
      changes.completionRule !== undefined &&
      !usesResearchInactivity(changes.completionRule) &&
      changes.expiresAtMs === undefined
    ) {
      changes.expiresAtMs = null;
    }
    const ruleAfter =
      changes.completionRule === undefined ? topic.completionRule : changes.completionRule;
    const expiryAfter = changes.expiresAtMs === undefined ? topic.expiresAtMs : changes.expiresAtMs;
    if (usesResearchInactivity(ruleAfter) && changes.expiresAtMs === null) {
      throw new ResearchCheckRefusal("inactivityDeadline");
    }
    if (r.member && (changes.completionRule !== undefined || changes.expiresAtMs !== undefined)) {
      requireTopicEnd({ completionRule: ruleAfter, expiresAtMs: expiryAfter });
    }
    if (r.member || usesResearchInactivity(ruleAfter)) {
      const end = researchTopicEnd(
        { ...topic, completionRule: ruleAfter, expiresAtMs: expiryAfter },
        now,
        newInformation,
      );
      if (end.completionRule !== ruleAfter) {
        changes.completionRule = end.completionRule;
      }
      if (end.expiresAtMs !== expiryAfter) {
        changes.expiresAtMs = end.expiresAtMs;
      }
    }
    const existing = r.links(topic.id);
    let links = { aliases, tags, sourceIds, sessionRefs };
    let merged: Topic | undefined;
    if (source) {
      if (request.id === source.id) {
        throw new ResearchCheckRefusal("mergeSameTopic");
      }
      merged = r.topic(source.id);
      r.expectRevision(merged, source.expectedRevision);
      r.active(merged);
      const retained = unionLinks(existing, r.links(merged.id));
      links = unionLinks(retained, {
        ...links,
        sessionRefs: authorizedSessions(retained.sessionRefs, sessionRefs, caller),
      });
    } else {
      links.sessionRefs = authorizedSessions(existing.sessionRefs, sessionRefs, caller);
    }
    const memberMerge = r.member ? merged : undefined;
    if (memberMerge && changes.findingsRef === undefined) {
      changes.findingsRef = topic.findingsRef || memberMerge.findingsRef;
    }
    parseRequest({
      action: "update",
      updates: [
        {
          id: topic.id,
          expectedRevision: topic.revision,
          changes: { ...changes, ...unionLinks(links) },
        },
      ],
    });
    const scheduling = schedule(topic, changes);
    const mergedFinding = merged
      ? Math.max(
          topic.lastFindingAtMs ?? -1,
          merged.lastFindingAtMs ?? -1,
          merged.lastNotifiedAtMs ?? -1,
        )
      : -1;
    r.setLinks(topic.id, links);
    const result = r.bump(topic, now, {
      ...changes,
      ...(changes.title !== undefined &&
        changes.title !== topic.title &&
        changes.shortTitle === undefined && { shortTitle: null }),
      ...(memberMerge && !topic.checkerId && { checkerId: memberMerge.checkerId }),
      ...scheduling,
      ...(newInformation
        ? { lastFindingAtMs: now }
        : mergedFinding >= 0
          ? { lastFindingAtMs: mergedFinding }
          : {}),
      ...(observation || merged || evidence.observationSource
        ? {
            observationsJson: recordTopicObservations(
              now,
              evidence.observationSource,
              observation ??
                (memberMerge
                  ? undefined
                  : merged
                    ? "Merged this topic with a related goal."
                    : "Updated the topic."),
              readTopicObservations(topic.observationsJson),
              ...(merged ? [readTopicObservations(merged.observationsJson)] : []),
            ),
          }
        : {}),
      waitingSinceMs: scheduling.workState !== topic.workState ? now : topic.waitingSinceMs,
      ...(merged ? { serviceCount: Math.max(topic.serviceCount, merged.serviceCount) } : {}),
      ...(evidence.automationId !== undefined && { automationId: evidence.automationId }),
    });
    if (merged) {
      if (memberMerge) {
        // A bound offer can already be in Main even without a receipt.
        executeSqliteQuerySync(
          r.db,
          r.query
            .updateTable("research_publications")
            .set({ topicId: topic.id, topicCreatedAtMs: topic.createdAtMs })
            .where("topicId", "=", memberMerge.id)
            .where("topicCreatedAtMs", "=", memberMerge.createdAtMs)
            .where("scheduledCheckOffer", "=", 1)
            .where("resultId", "is not", null),
        );
      }
      r.delete(merged.id, undefined, r.member);
      return { ...result, mergedId: merged.id, affectedSessionRefs: result.sessionRefs };
    }
    return result;
  }

  private dispatch(
    request: ReturnType<typeof parseLedgerRequest>["request"],
    now: number,
    evidence: LedgerOperations["request"]["input"],
    flatCheck: boolean,
  ): unknown {
    const { caller } = evidence;
    const r = this.records;
    const { db, query } = r;
    switch (request.action) {
      case "lookup":
        return lookupTopics(r, request);
      case "list": {
        let listing = this.listing(request);
        if (r.member && evidence.overflowCheckerId && !request.status) {
          listing = listing
            .where("status", "=", "active")
            .where("checkerId", "=", evidence.overflowCheckerId);
        }
        if (r.member) {
          const limit = request.limit ?? 200;
          const rows = executeSqliteQuerySync(
            db,
            listing
              .select([
                "id",
                "title",
                "shortTitle",
                "status",
                "workState",
                "nextDueAtMs",
                "expiresAtMs",
              ])
              .limit(limit + 1),
          ).rows;
          const page = compactTopicPage(rows.slice(0, limit), (row) => ({
            id: row.id,
            title: topicPreview(row.shortTitle ?? row.title, 96),
            status: row.status,
            workState: row.workState,
            ...(row.expiresAtMs !== null &&
            (row.nextDueAtMs === null || row.expiresAtMs <= row.nextDueAtMs)
              ? { expiresAtMs: row.expiresAtMs }
              : row.nextDueAtMs !== null
                ? { nextDueAtMs: row.nextDueAtMs }
                : {}),
          }));
          return {
            topics: page.topics,
            nextCursor: rows.length > page.topics.length ? page.topics.at(-1)!.id : null,
          };
        }
        const limit = request.limit ?? 20;
        const rows = executeSqliteQuerySync(
          db,
          listing.select(summaryColumns).limit(limit + 1),
        ).rows;
        return researchReadResult(request, rows);
      }
      case "due": {
        let due = r.eligible(now);
        if (r.member && evidence.enabledCheckerIds?.length) {
          const checkers = evidence.enabledCheckerIds;
          due = due.where((eb) =>
            eb.or([
              eb("expiresAtMs", "<=", now),
              eb("checkerId", "is", null),
              eb("checkerId", "not in", checkers),
            ]),
          );
        }
        if (request.category) {
          due = due.where((eb) =>
            eb.exists(
              eb
                .selectFrom("topic_tags")
                .select("topicId")
                .whereRef("topicId", "=", "topics.id")
                .where("tag", "=", request.category!),
            ),
          );
        }
        const topics = executeSqliteQuerySync(
          db,
          due
            .select(summaryColumns)
            .$if(evidence.includeDueCount === true, (selection) =>
              selection.select((eb) =>
                eb.fn
                  .count<number>("id")
                  .filterWhere((count) =>
                    count.or([count("expiresAtMs", "is", null), count("expiresAtMs", ">", now)]),
                  )
                  .over()
                  .as("dueCount"),
              ),
            )
            .orderBy((eb) => eb.case().when("expiresAtMs", "<=", now).then(0).else(1).end())
            .$if(r.member, (selection) =>
              selection
                .orderBy(
                  (eb) => {
                    const checkedAt = eb.fn.coalesce("lastCheckedAtMs", eb.val(-1));
                    return eb
                      .case()
                      .when(
                        eb.and([
                          eb("expiresAtMs", ">", now),
                          eb("expiresAtMs", "<=", now + 86_400_000),
                          eb(checkedAt, "<", eb("expiresAtMs", "-", 86_400_000)),
                          eb(
                            eb.fn.coalesce("completionRule", eb.val("")),
                            "not like",
                            `%${researchInactivityRule}`,
                          ),
                        ]),
                      )
                      .then(eb.ref("expiresAtMs"))
                      .end();
                  },
                  (order) => order.asc().nullsLast(),
                )
                .orderBy((eb) =>
                  eb
                    .case()
                    .when("lastFindingAtMs", ">", eb.fn.coalesce("lastCheckedAtMs", eb.val(-1)))
                    .then(0)
                    .else(1)
                    .end(),
                ),
            )
            .$if(!r.member, (selection) => selection.orderBy("serviceCount"))
            .$if(r.member, (selection) =>
              selection.orderBy(
                (eb) =>
                  eb(
                    eb.parens(
                      eb(eb.val(now), "-", eb.fn.coalesce("lastCheckedAtMs", "createdAtMs")),
                    ),
                    "*",
                    eb
                      .case()
                      .when("priority", "=", "high")
                      .then(3)
                      .when("priority", "=", "normal")
                      .then(2)
                      .else(1)
                      .end(),
                  ),
                "desc",
              ),
            )
            .$if(r.member, (selection) =>
              selection.orderBy((eb) => eb.fn.coalesce("lastCheckedAtMs", "createdAtMs")),
            )
            .$if(!r.member, (selection) =>
              selection
                .orderBy((eb) =>
                  eb
                    .case()
                    .when("priority", "=", "high")
                    .then(0)
                    .when("priority", "=", "normal")
                    .then(1)
                    .else(2)
                    .end(),
                )
                .orderBy("waitingSinceMs"),
            )
            .orderBy("id")
            .limit(request.limit ?? 10),
        ).rows;
        if (evidence.includeDueCount) {
          return { topics, dueCount: topics[0]?.dueCount ?? 0 };
        }
        if (r.member) {
          return compactTopicPage(topics, ({ id, serviceCount }) => ({
            ...compactTopicLookup(r.get(id)),
            serviceCount,
          }));
        }
        return researchReadResult(
          request,
          topics.map((topic) =>
            Object.assign(topic, {
              score: {
                round: topic.serviceCount,
                priority: topic.priority,
                waitingSinceMs: topic.waitingSinceMs,
                tieBreak: topic.id,
              },
            }),
          ),
        );
      }
      case "add": {
        if (r.member) {
          requireMemberResearchWriteSize(request);
        }
        if (
          r.member &&
          executeSqliteQuerySync(
            db,
            query.selectFrom("topic_tombstones").select("id").where("id", "=", request.id),
          ).rows.length
        ) {
          throw new ResearchCheckRefusal("closedTopic");
        }
        if (r.findTopic(request.id)) {
          throw new ResearchCheckRefusal("duplicateTopic");
        }
        const end = {
          completionRule: request.completionRule ?? null,
          expiresAtMs: request.expiresAtMs ?? null,
        };
        const { completionRule, expiresAtMs } =
          r.member && evidence.observationSource
            ? researchTopicEnd(
                {
                  ...end,
                  origin: request.origin ?? "owner",
                  createdAtMs: now,
                  lastFindingAtMs: null,
                },
                now,
              )
            : end;
        const checkerId =
          r.member &&
          evidence.automationId &&
          executeSqliteQuerySync(
            db,
            query
              .selectFrom("topics")
              .select("id")
              .where("status", "=", "active")
              .where("checkerId", "=", evidence.automationId)
              .limit(1),
          ).rows.length
            ? evidence.automationId
            : null;
        const row: Omit<Topic, "checkerId"> = {
          id: request.id,
          title: request.title,
          shortTitle: request.shortTitle?.trim() ?? null,
          brief: request.brief ?? "",
          why: request.why ?? "",
          notes: request.notes ?? "",
          findingsRef: request.findingsRef ?? "",
          priority: request.priority ?? "normal",
          purpose: request.purpose ?? "decision",
          ...schedule(
            { workState: "ready", monitoringReason: "", nextDueAtMs: null },
            request,
            "ready",
            r.member ? routineRecheck(now) : undefined,
          ),
          status: "active",
          completionRule,
          expiresAtMs,
          observationsJson: recordTopicObservations(
            now,
            evidence.observationSource,
            request.observation ?? "Created the topic.",
          ),
          origin: request.origin ?? "owner",
          notifyBar: request.notifyBar ?? "",
          revision: 1,
          createdAtMs: now,
          updatedAtMs: now,
          lastCheckedAtMs: null,
          lastNotifiedAtMs: null,
          lastFindingAtMs: null,
          serviceCount: r.member ? 0 : r.newTopicRound(now),
          waitingSinceMs: now,
          lastCheckOperationId: null,
          lastCheckFingerprint: null,
          completionId: null,
          completionReason: null,
          ownerText: null,
          completedAtMs: null,
          automationId: evidence.automationId ?? null,
        };
        executeSqliteQuerySync(
          db,
          query.insertInto("topics").values(checkerId ? { ...row, checkerId } : row),
        );
        r.setLinks(row.id, {
          ...request,
          sessionRefs: authorizedSessions(
            [],
            request.sessionRefs ?? (request.origin !== "automation" && caller ? [caller] : []),
            caller,
          ),
        });
        r.index(row.id);
        return r.get(row.id);
      }
      case "update":
        return {
          topics: request.updates.map((update, index) => {
            try {
              return researchUpdateReceipt(this.changeTopic(update, now, evidence));
            } catch (error) {
              const failure = new Error(
                `updates.${index} (${update.id}): ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              );
              throw error instanceof ResearchCheckRefusal
                ? Object.assign(failure, { code: error.code })
                : failure;
            }
          }),
        };
      case "merge":
        return this.changeTopic(request, now, evidence, {
          id: request.sourceId,
          expectedRevision: request.sourceRevision,
        });
      case "reopen": {
        const topic = r.topic(request.id);
        r.expectRevision(topic, request.expectedRevision);
        const requestedRule =
          request.completionRule === undefined ? topic.completionRule : request.completionRule;
        const requested = {
          completionRule:
            request.expiresAtMs == null ? requestedRule : researchDeadlineRule(requestedRule),
          expiresAtMs:
            request.expiresAtMs === undefined
              ? topic.status === "expired"
                ? usesResearchInactivity(requestedRule)
                  ? now + researchInactivityMs
                  : null
                : topic.expiresAtMs
              : request.expiresAtMs,
        };
        // Reopening counts as fresh information, so a Grogu-started topic gets a new 14 days.
        const { completionRule, expiresAtMs: expiry } =
          r.member && topic.origin !== "owner"
            ? researchTopicEnd({ ...topic, ...requested }, now, true)
            : requested;
        if (r.member) {
          requireTopicEnd({ completionRule, expiresAtMs: expiry });
          if (expiry !== null && expiry <= now) {
            throw new Error("Set a future natural deadline before reopening this topic.");
          }
        }
        if (topic.status !== "completion_pending") {
          if (topic.status === "expired") {
            return r.bump(topic, now, {
              status: "active",
              workState: "ready",
              expiresAtMs: expiry,
              completionRule,
              completionReason: null,
              completedAtMs: null,
              waitingSinceMs: now,
            });
          }
          throw new Error("Research topic is not pending completion. Use update for active work.");
        }
        executeSqliteQuerySync(
          db,
          query.deleteFrom("completion_destinations").where("topicId", "=", topic.id),
        );
        return r.bump(topic, now, {
          status: "active",
          expiresAtMs: expiry,
          completionRule,
          workState: "ready",
          monitoringReason: "",
          nextDueAtMs: null,
          waitingSinceMs: now,
          completionId: null,
          completionReason: null,
          ownerText: null,
          completedAtMs: null,
        });
      }
      case "link_session": {
        const topic = r.topic(request.id);
        r.active(topic);
        if (!caller) {
          throw new Error("link_session needs a conversation session.");
        }
        if (r.member) {
          requireTopicEnd(topic);
        }
        const { sessionRefs } = r.links(topic.id);
        if (
          !sessionRefs.some(
            (ref) => ref.sessionKey === caller.sessionKey && ref.sessionId === caller.sessionId,
          )
        ) {
          const linked = unionLinks({ sessionRefs }, { sessionRefs: [caller] }).sessionRefs;
          parseRequest({
            action: "update",
            updates: [
              { id: topic.id, expectedRevision: topic.revision, changes: { sessionRefs: linked } },
            ],
          });
          r.setLinks(topic.id, { sessionRefs: linked });
        }
        return r.get(topic.id);
      }
      case "forget": {
        const topic = r.topic(request.id);
        r.expectRevision(topic, request.expectedRevision);
        return r.delete(topic.id);
      }
      case "record_check": {
        const applyCheck = (check: (typeof request.updates)[number]) => {
          const topic = r.topic(check.id);
          const changeSchedule = hasResearchCheckSchedule(check);
          if (r.member && check.expectedRevision === undefined && changeSchedule) {
            throw new ResearchCheckRefusal("checkScheduleRevision");
          }
          const signature = fingerprint([
            check.expectedRevision,
            check.workState ?? null,
            check.monitoringReason ?? null,
            check.nextDueAtMs === undefined ? "unset" : check.nextDueAtMs,
            ...(check.observation ? [check.observation] : []),
            ...(check.newInformation ? [true] : []),
          ]);
          if (
            topic.status !== "completion_pending" &&
            topic.lastCheckOperationId === request.operationId
          ) {
            if (topic.lastCheckFingerprint !== signature) {
              throw new ResearchCheckRefusal("operation");
            }
            return { ...r.get(topic.id), replayed: true as const };
          }
          r.active(topic);
          const assignedChecker =
            topic.checkerId !== null && evidence.enabledCheckerIds?.includes(topic.checkerId);
          if (
            assignedChecker &&
            !check.newInformation &&
            (topic.expiresAtMs === null || topic.expiresAtMs > now)
          ) {
            return { ...r.get(topic.id), skipped: "assigned_checker" as const };
          }
          if (!r.member || check.expectedRevision !== undefined) {
            r.expectRevision(topic, check.expectedRevision);
          }
          if (check.newInformation && !check.observation) {
            throw new ResearchCheckRefusal("observation");
          }
          const end =
            r.member || usesResearchInactivity(topic.completionRule)
              ? researchTopicEnd(topic, now, check.newInformation)
              : topic;
          if (end.expiresAtMs !== null && end.expiresAtMs <= now) {
            return expireResearchTopic(r, topic, now, end, {
              lastCheckOperationId: request.operationId,
              lastCheckFingerprint: signature,
            });
          }
          if (r.member) {
            requireMemberResearchWriteSize(check);
          }
          const fallback = routineRecheck(now);
          const checkSchedule =
            r.member &&
            check.workState === undefined &&
            check.monitoringReason == null &&
            check.nextDueAtMs == null
              ? check.expectedRevision === undefined && topic.workState === "waiting"
                ? { workState: "waiting" as const }
                : topic.nextDueAtMs !== null && topic.nextDueAtMs > now
                  ? { workState: "monitoring" as const }
                  : fallback
              : check;
          const scheduledCheck = assignedChecker
            ? undefined
            : schedule(topic, checkSchedule, "ready", r.member ? fallback : undefined);
          const checkProgress = scheduledCheck
            ? {
                ...(r.member &&
                scheduledCheck.nextDueAtMs !== null &&
                scheduledCheck.nextDueAtMs <= now
                  ? { ...scheduledCheck, nextDueAtMs: fallback.nextDueAtMs }
                  : scheduledCheck),
                lastCheckedAtMs: now,
                serviceCount: topic.serviceCount + 1,
                waitingSinceMs: now,
              }
            : {};
          executeSqliteQuerySync(
            db,
            query
              .updateTable("topics")
              .set({
                ...checkProgress,
                completionRule: end.completionRule,
                expiresAtMs: end.expiresAtMs,
                ...(check.observation || evidence.observationSource
                  ? {
                      observationsJson: recordTopicObservations(
                        now,
                        evidence.observationSource,
                        check.observation ?? "Recorded a check.",
                        readTopicObservations(topic.observationsJson),
                      ),
                    }
                  : {}),
                ...(check.newInformation && { lastFindingAtMs: now }),
                lastCheckOperationId: request.operationId,
                lastCheckFingerprint: signature,
              })
              .where("id", "=", topic.id),
          );
          if (r.member) {
            r.index(topic.id);
          }
          return r.get(topic.id);
        };
        const topics = request.updates.map((check, index) => {
          try {
            const topic = applyCheck(check);
            if (flatCheck) {
              return topic;
            }
            const { id, revision, status } = topic;
            return {
              id,
              revision,
              status,
              ...("replayed" in topic && { replayed: true }),
              ...("skipped" in topic && { skipped: topic.skipped }),
            };
          } catch (error) {
            if (!flatCheck && error instanceof ResearchCheckRefusal) {
              throw Object.assign(
                new Error(`Check ${r.member ? "checks" : "updates"}.${index}: ${error.message}`, {
                  cause: error,
                }),
                {
                  code: error.code,
                },
              );
            }
            throw error;
          }
        });
        return flatCheck ? topics[0] : { topics };
      }
      case "source_list": {
        let sources = query.selectFrom("sources").selectAll();
        if (request.after) {
          sources = sources.where("id", ">", request.after);
        }
        const limit = request.limit ?? 20;
        const rows = executeSqliteQuerySync(db, sources.orderBy("id").limit(limit + 1)).rows;
        return researchReadResult(request, rows);
      }
      case "source_set": {
        const source = executeSqliteQuerySync(
          db,
          query.selectFrom("sources").selectAll().where("id", "=", request.id),
        ).rows[0];
        if (source) {
          r.expectRevision(source, request.expectedRevision);
          executeSqliteQuerySync(
            db,
            query
              .updateTable("sources")
              .set({
                minimumIntervalMinutes: request.minimumIntervalMinutes,
                revision: source.revision + 1,
              })
              .where("id", "=", source.id),
          );
        } else {
          if (request.expectedRevision !== undefined) {
            throw new Error("Research source no longer exists. Read source_list before editing.");
          }
          const row: Source = {
            id: request.id,
            minimumIntervalMinutes: request.minimumIntervalMinutes,
            lastAttemptedAtMs: null,
            lastFetchedAtMs: null,
            lastStatus: null,
            backoffUntilMs: null,
            attemptId: null,
            lastResultFingerprint: null,
            revision: 1,
          };
          executeSqliteQuerySync(db, query.insertInto("sources").values(row));
        }
        return r.source(request.id);
      }
      case "source_attempt": {
        const source = r.source(request.id);
        const nextAllowedAtMs = Math.max(
          source.backoffUntilMs ?? 0,
          source.lastAttemptedAtMs === null
            ? 0
            : source.lastAttemptedAtMs + source.minimumIntervalMinutes * 60_000,
          source.lastFetchedAtMs === null
            ? 0
            : source.lastFetchedAtMs + source.minimumIntervalMinutes * 60_000,
        );
        if (nextAllowedAtMs > now) {
          return { allowed: false, id: source.id, nextAllowedAtMs, reason: "source-cooldown" };
        }
        executeSqliteQuerySync(
          db,
          query
            .updateTable("sources")
            .set({
              attemptId: randomUUID(),
              lastAttemptedAtMs: now,
              lastResultFingerprint: null,
              revision: source.revision + 1,
            })
            .where("id", "=", source.id),
        );
        return { allowed: true, ...r.source(source.id) };
      }
      case "source_result": {
        const source = r.source(request.id);
        if (source.attemptId !== request.attemptId) {
          throw new Error("Research source attempt changed. Do not overwrite its newer result.");
        }
        const signature = fingerprint([request.outcome, request.retryAfterMinutes ?? null]);
        if (source.lastResultFingerprint !== null) {
          if (source.lastResultFingerprint !== signature) {
            throw new Error("Research source attempt already has a different result.");
          }
          return { ...source, replayed: true };
        }
        const failure = request.outcome === "throttled" || request.outcome === "error";
        const backoffMinutes = Math.max(
          request.retryAfterMinutes ??
            (request.outcome === "throttled" ? 30 : request.outcome === "error" ? 5 : 0),
          failure ? source.minimumIntervalMinutes : 0,
        );
        executeSqliteQuerySync(
          db,
          query
            .updateTable("sources")
            .set({
              lastStatus: request.outcome,
              lastFetchedAtMs: request.outcome === "ok" ? now : source.lastFetchedAtMs,
              backoffUntilMs:
                backoffMinutes > 0
                  ? Math.max(source.backoffUntilMs ?? 0, now + backoffMinutes * 60_000)
                  : source.backoffUntilMs,
              lastResultFingerprint: signature,
              revision: source.revision + 1,
            })
            .where("id", "=", source.id),
        );
        return r.source(source.id);
      }
      case "complete":
      case "prepare_text":
      case "post_update":
      case "confirm_completion":
      case "finalize":
        return handleCompletion(r, request, now, evidence);
      case "notify_main":
        throw new Error("Main handoffs require the registered Research Topics tool.");
      default:
        throw new Error("Unsupported research request.");
    }
  }
}

export function createSqliteWorkerBackend(
  input: unknown,
  context: { databasePath: string },
): SqliteWorkerBackend<LedgerOperations> {
  return openBackend(input, context, false);
}

export function openExistingSqliteWorkerBackend(
  input: unknown,
  context: { databasePath: string },
): SqliteWorkerBackend<LedgerOperations> {
  return openBackend(input, context, true);
}

function openBackend(
  input: unknown,
  context: { databasePath: string },
  existingOnly: boolean,
): SqliteWorkerBackend<LedgerOperations> {
  let identity: { memberId: string; laneId: string } | undefined;
  if (input && typeof input === "object" && "mode" in input) {
    if (
      input.mode !== "member" ||
      !("memberId" in input) ||
      typeof input.memberId !== "string" ||
      !("laneId" in input) ||
      typeof input.laneId !== "string" ||
      "encryptionKey" in input
    ) {
      throw new Error("Unsupported MEMBER ledger identity admission; raw keys are not accepted.");
    }
    identity = { memberId: input.memberId, laneId: input.laneId };
  }
  if (existingOnly && !identity) {
    throw new Error("Existing ledger measurement requires MEMBER identity admission.");
  }
  const ledger = new Ledger(context.databasePath, identity, existingOnly);
  const member = ledger.memberStorage;
  return {
    execute: (command) => {
      if (
        existingOnly &&
        command.type !== "memberUsage" &&
        command.type !== "memberTopics" &&
        command.type !== "memberTopic" &&
        command.type !== "memberCheckTopics" &&
        command.type !== "memberPublications" &&
        command.type !== "publication" &&
        command.type !== "matchMessage" &&
        !(
          command.type === "request" &&
          researchReadActions.has(parseRequest(command.input.request).action)
        )
      ) {
        throw new Error("Read-only MEMBER scope cannot mutate Research state.");
      }
      if (command.type === "memberUsage") {
        if (!member) {
          throw new Error("MEMBER usage requires encrypted storage.");
        }
        return { storedBytes: member.storedBytes() };
      }
      if (command.type === "memberPrepare") {
        if (!member) {
          throw new Error("MEMBER preparation requires encrypted storage.");
        }
        const action = command.input.type === "request" ? command.input.input.request : undefined;
        const retiringIds =
          command.input.type === "hostRetireMember"
            ? ("all" as const)
            : command.input.type === "hostClose"
              ? [command.input.input.id]
              : action?.action === "complete"
                ? [action.id]
                : [];
        return member.prepare(
          () =>
            command.input.type === "hostRetireMember"
              ? member.clear()
              : command.input.type === "hostClose"
                ? ledger.hostClose(command.input.input)
                : command.input.type === "hostPrepareClose"
                  ? ledger.hostPrepareClose(command.input.input)
                  : command.input.type === "hostStagePublication"
                    ? stagePublication(member.records, command.input.input)
                    : command.input.type === "hostBindPublications"
                      ? bindPublications(member.records, command.input.input)
                      : command.input.type === "hostDiscardPublications"
                        ? discardPublications(member.records, command.input.input)
                        : command.input.type === "hostConfirmPublication"
                          ? confirmPublication(member.records, command.input.input)
                          : command.input.type === "hostDeferPublication"
                            ? deferPublication(member.records, command.input.input)
                            : command.input.type === "hostSetCheckTopics"
                              ? ledger.setCheckTopics(command.input.input)
                              : ledger.execute(command.input.input, true),
          retiringIds,
          command.input.type === "hostRetireMember",
        );
      }
      if (command.type === "memberCommit") {
        if (!member) {
          throw new Error("MEMBER commit requires encrypted storage.");
        }
        return member.commit(command.input.token);
      }
      if (
        command.type === "hostClose" ||
        command.type === "hostPrepareClose" ||
        command.type === "hostStagePublication" ||
        command.type === "hostBindPublications" ||
        command.type === "hostDiscardPublications" ||
        command.type === "hostConfirmPublication" ||
        command.type === "hostDeferPublication" ||
        command.type === "hostSetCheckTopics" ||
        command.type === "hostRetireMember"
      ) {
        throw new Error("Research host writes require projected-byte host admission.");
      }
      const read = () => {
        if (command.type === "memberCheckTopics") {
          if (!member) {
            throw new Error("Scheduled topic checks require encrypted MEMBER storage.");
          }
          return ledger.memberCheckTopics(command.input);
        }
        if (command.type === "memberPublications") {
          if (!member) {
            throw new Error("Research publication state requires encrypted MEMBER storage.");
          }
          return listPublications(member.records, command.input);
        }
        if (command.type === "memberTopic") {
          if (!member) {
            throw new Error("MEMBER topic state requires encrypted storage.");
          }
          return ledger.memberTopic(command.input);
        }
        if (command.type === "memberTopics") {
          if (!member) {
            throw new Error("MEMBER topic pages require encrypted storage.");
          }
          return ledger.memberTopics(command.input);
        }
        if (command.type === "publication") {
          return ledger.publication(command.input);
        }
        return command.type === "matchMessage"
          ? ledger.matchMessage(command.input)
          : ledger.execute(command.input);
      };
      return member ? member.read(read) : read();
    },
    close: () => ledger.close(),
  };
}
