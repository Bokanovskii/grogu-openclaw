import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { executeSqliteQuerySync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { recordConfirmation } from "./completion.ts";
import { validateHostResultPost, type HostResultPost } from "./member-publication.schema.ts";
import type { Records } from "./records.ts";
import {
  parseLedgerRequest,
  ResearchCheckRefusal,
  validatePublicationPage,
  type LedgerOperations,
  type ResearchPublication,
} from "./schema.ts";

function hostIdentity(...values: string[]) {
  if (values.some((value) => typeof value !== "string" || !value.trim() || value.length > 128)) {
    throw new Error("Research publication requires bounded host-owned identities.");
  }
}

function operation(r: Records, operationId: string, resultId: string) {
  hostIdentity(operationId, resultId);
  const found = executeSqliteQuerySync(
    r.db,
    r.query.selectFrom("research_publications").selectAll().where("operationId", "=", operationId),
  ).rows[0];
  if (!found || found.resultId !== resultId) {
    throw new Error("Research publication has no matching committed result association.");
  }
  return found;
}

export function assertPublicationTopic(r: Records, publication: ResearchPublication) {
  if (publication.topicId === null) {
    return undefined;
  }
  r.assertOpen(publication.topicId);
  const topic = r.topic(publication.topicId);
  if (
    topic.status === "expired" ||
    topic.createdAtMs !== publication.topicCreatedAtMs ||
    (publication.completionId !== null &&
      (topic.status !== "completion_pending" || topic.completionId !== publication.completionId))
  ) {
    throw new ResearchCheckRefusal("publicationTopicRetired");
  }
  return topic;
}

export function stagePublication(
  r: Records,
  input: LedgerOperations["hostStagePublication"]["input"],
) {
  const post = "source" in input ? input : legacyResultPost(r, input);
  validateHostResultPost(post);
  const { source, destination, now } = post;
  if (post.topic) {
    r.assertOpen(post.topic.id);
  }
  const topic = post.topic ? r.topic(post.topic.id) : undefined;
  if (topic) {
    if (
      topic.status === "expired" ||
      (topic.status === "active" && topic.expiresAtMs !== null && topic.expiresAtMs <= now)
    ) {
      throw new ResearchCheckRefusal("publicationTopicExpired");
    }
    if (topic.createdAtMs !== post.topic?.createdAtMs) {
      throw new ResearchCheckRefusal("publicationTopicRetired");
    }
  } else if (destination.kind !== "main") {
    throw new ResearchCheckRefusal("publicationLinkedTopicRequired");
  }
  if (
    destination.kind === "main"
      ? !post.mainSession ||
        post.mainSession.sessionKey !== destination.sessionKey ||
        post.mainSession.sessionId !== destination.sessionId
      : !topic ||
        !r
          .links(topic.id)
          .sessionRefs.some(
            (ref) =>
              ref.sessionKey === destination.sessionKey && ref.sessionId === destination.sessionId,
          )
  ) {
    throw new ResearchCheckRefusal("publicationTargetInvalid");
  }
  if (
    destination.kind === "session" &&
    topic &&
    r
      .destinations(topic.id)
      .some(
        (item) =>
          item.kind === "main" &&
          item.sessionKey === destination.sessionKey &&
          item.sessionId === destination.sessionId,
      )
  ) {
    throw new ResearchCheckRefusal("publicationMainReferenceRequired");
  }
  const sourceIdentity =
    source.kind === "automation"
      ? [source.automationId, source.runId]
      : ["chat", source.sessionKey, source.sessionId, source.lifecycleRevision, source.runId];
  const operationId = createHash("sha256")
    .update(
      JSON.stringify([
        ...sourceIdentity,
        topic?.id ?? null,
        topic?.createdAtMs ?? null,
        destination.kind,
        destination.sessionKey,
        destination.sessionId,
        post.operationId,
      ]),
    )
    .digest("hex");
  const existing = executeSqliteQuerySync(
    r.db,
    r.query.selectFrom("research_publications").selectAll().where("operationId", "=", operationId),
  ).rows[0];
  if (existing) {
    assertPublicationTopic(r, existing);
    if (existing.completionId !== (post.topic?.completionId ?? null)) {
      throw new ResearchCheckRefusal("publicationCompletionChanged");
    }
  }
  // Host-selected revisions can change between identical calls; compare with the staged revision.
  const fingerprintRevision =
    ("source" in input ? existing?.topicRevision : undefined) ?? post.topic?.expectedRevision;
  const requestFingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        destination.kind === "main" ? "notify_main" : "post_update",
        topic?.id ?? null,
        fingerprintRevision ?? null,
        post.operationId,
        post.message,
        destination.kind === "session" ? (post.topic?.completionId ?? null) : null,
        destination.lifecycleRevision,
      ]),
    )
    .digest("hex");
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) {
      throw new ResearchCheckRefusal("publicationOperationConflict");
    }
    return { status: "staged" as const, operationId, replayed: true };
  }
  if (topic && post.topic) {
    r.expectRevision(topic, post.topic.expectedRevision);
    if (topic.completionId !== post.topic.completionId) {
      throw new ResearchCheckRefusal("publicationCompletionChanged");
    }
    if (
      topic.completionId !== null &&
      r
        .destinations(topic.id)
        .some(
          (item) =>
            item.kind === destination.kind &&
            item.sessionKey === destination.sessionKey &&
            item.sessionId === destination.sessionId &&
            item.receiptJson !== null,
        )
    ) {
      throw new ResearchCheckRefusal("publicationAlreadyCompleted");
    }
    if (topic.completionId !== null || source.kind === "automation") {
      let staged = r.query
        .selectFrom("research_publications")
        .select("operationId")
        .where("topicId", "=", topic.id)
        .where("topicCreatedAtMs", "=", topic.createdAtMs)
        .where("completionId", topic.completionId === null ? "is" : "=", topic.completionId)
        .where("kind", "=", destination.kind)
        .where("sessionKey", "=", destination.sessionKey)
        .where("sessionId", "=", destination.sessionId);
      if (topic.completionId === null && source.kind === "automation") {
        staged = staged
          .where("runId", "=", source.runId)
          .where("automationId", "=", source.automationId);
      }
      if (executeSqliteQuerySync(r.db, staged.limit(1)).rows.length !== 0) {
        throw new ResearchCheckRefusal("publicationAlreadyStaged");
      }
    }
  }
  executeSqliteQuerySync(
    r.db,
    r.query.insertInto("research_publications").values({
      operationId,
      automationId: source.kind === "automation" ? source.automationId : null,
      runId: source.runId,
      sourceSessionKey: source.kind === "chat" ? source.sessionKey : null,
      sourceSessionId: source.kind === "chat" ? source.sessionId : null,
      sourceLifecycleRevision: source.kind === "chat" ? source.lifecycleRevision : null,
      topicId: topic?.id ?? null,
      topicCreatedAtMs: topic?.createdAtMs ?? null,
      topicRevision: topic?.revision ?? null,
      completionId: topic?.completionId ?? null,
      kind: destination.kind,
      sessionKey: destination.sessionKey,
      sessionId: destination.sessionId,
      message: post.message,
      requestFingerprint,
      createdAtMs: now,
      resultId: null,
      receiptJson: null,
      blockedCode: null,
      destinationLifecycleRevision: destination.lifecycleRevision,
    }),
  );
  return { status: "staged" as const, operationId, replayed: false };
}

function legacyResultPost(
  r: Records,
  input: Exclude<LedgerOperations["hostStagePublication"]["input"], HostResultPost>,
): HostResultPost {
  hostIdentity(input.automationId, input.runId);
  if (input.destinationLifecycleRevision !== null) {
    hostIdentity(input.destinationLifecycleRevision);
  }
  const { request, now } = parseLedgerRequest(input);
  if (request.action !== "post_update" && request.action !== "notify_main") {
    throw new Error("Only a recorded thread update or Main notice can be staged.");
  }
  r.assertOpen(request.id);
  const topic = r.topic(request.id);
  const destination =
    request.action === "notify_main"
      ? input.mainSession
      : r
          .links(topic.id)
          .sessionRefs.find(
            (ref) => ref.sessionKey === request.sessionKey && ref.sessionId === request.sessionId,
          );
  if (!destination) {
    throw new Error("Research publication requires its actual Main or a recorded conversation.");
  }
  return {
    source: { kind: "automation", automationId: input.automationId, runId: input.runId },
    topic: {
      id: topic.id,
      expectedRevision: request.expectedRevision,
      createdAtMs: topic.createdAtMs,
      completionId:
        request.action === "post_update" ? (request.completionId ?? null) : topic.completionId,
    },
    destination: {
      sessionKey: destination.sessionKey,
      sessionId: destination.sessionId,
      kind: request.action === "notify_main" ? "main" : "session",
      lifecycleRevision: input.destinationLifecycleRevision,
    },
    ...(input.mainSession
      ? {
          mainSession: {
            sessionKey: input.mainSession.sessionKey,
            sessionId: input.mainSession.sessionId,
          },
        }
      : {}),
    operationId: request.operationId,
    message: request.message,
    now,
  };
}

export function bindPublications(
  r: Records,
  input: LedgerOperations["hostBindPublications"]["input"],
) {
  hostIdentity(input.operationId, input.runId, input.resultId);
  if (input.automationId !== null) {
    hostIdentity(input.automationId);
  }
  const pending = executeSqliteQuerySync(
    r.db,
    r.query
      .selectFrom("research_publications")
      .selectAll()
      .where("operationId", "=", input.operationId)
      .where("automationId", input.automationId === null ? "is" : "=", input.automationId)
      .where("runId", "=", input.runId),
  ).rows;
  if (pending.length !== 1) {
    throw new Error("Research publication has no matching native run.");
  }
  for (const publication of pending) {
    assertPublicationTopic(r, publication);
    if (publication.resultId !== null && publication.resultId !== input.resultId) {
      throw new Error("Research publication already belongs to another committed result.");
    }
  }
  const result = executeSqliteQuerySync(
    r.db,
    r.query
      .updateTable("research_publications")
      .set({ resultId: input.resultId })
      .where("operationId", "=", input.operationId)
      .where("automationId", input.automationId === null ? "is" : "=", input.automationId)
      .where("runId", "=", input.runId)
      .where("resultId", "is", null)
      .returning("operationId"),
  );
  return { bound: result.rows.length };
}

export function listPublications(
  r: Records,
  input: LedgerOperations["memberPublications"]["input"],
) {
  validatePublicationPage(input);
  let query = r.query.selectFrom("research_publications").selectAll();
  if (!input.includeConfirmed) {
    query = query.where("receiptJson", "is", null);
  }
  if (input.automationId !== undefined) {
    query = query.where("automationId", "=", input.automationId);
  }
  if (input.runId !== undefined) {
    query = query.where("runId", "=", input.runId);
  }
  if (input.recoveryOnly) {
    query = query
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("topic_tombstones")
              .select("id")
              .whereRef("id", "=", "research_publications.topicId"),
          ),
        ),
      )
      .where((eb) =>
        eb.or([
          eb("receiptJson", "is", null),
          eb.and([
            eb("kind", "=", "main"),
            eb.exists(
              eb
                .selectFrom("topics")
                .select("id")
                .whereRef("id", "=", "research_publications.topicId")
                .whereRef("completionId", "=", "research_publications.completionId")
                .where("status", "=", "completion_pending"),
            ),
          ]),
        ]),
      );
  }
  const after = input.after;
  if (after) {
    query = query.where((eb) =>
      eb.or([
        eb("createdAtMs", ">", after.createdAtMs),
        eb.and([
          eb("createdAtMs", "=", after.createdAtMs),
          eb("operationId", ">", after.operationId),
        ]),
      ]),
    );
  }
  const operations = executeSqliteQuerySync(
    r.db,
    query
      .orderBy("createdAtMs")
      .orderBy("operationId")
      .limit(input.limit + 1),
  ).rows;
  return { operations: operations.slice(0, input.limit), hasMore: operations.length > input.limit };
}

export function discardPublications(
  r: Records,
  input: LedgerOperations["hostDiscardPublications"]["input"],
): LedgerOperations["hostDiscardPublications"]["output"] {
  hostIdentity(input.runId);
  if (input.automationId !== null) {
    hostIdentity(input.automationId);
  }
  const automationComparison = input.automationId === null ? "is" : "=";
  if (input.requireUnbound) {
    const bound = executeSqliteQuerySync(
      r.db,
      r.query
        .selectFrom("research_publications")
        .select("operationId")
        .where("automationId", automationComparison, input.automationId)
        .where("runId", "=", input.runId)
        .where("resultId", "is not", null)
        .limit(1),
    ).rows[0];
    if (bound) {
      return { status: "bound" };
    }
  }
  const result = executeSqliteQuerySync(
    r.db,
    r.query
      .deleteFrom("research_publications")
      .where("automationId", automationComparison, input.automationId)
      .where("runId", "=", input.runId)
      .where("resultId", "is", null)
      .returning("operationId"),
  );
  return { status: "discarded", discarded: result.rows.length };
}

export function confirmPublication(
  r: Records,
  input: LedgerOperations["hostConfirmPublication"]["input"],
) {
  const publication = operation(r, input.operationId, input.resultId);
  const topic = assertPublicationTopic(r, publication);
  const { receipt } = input;
  if (
    receipt.sessionKey !== publication.sessionKey ||
    receipt.sessionId !== publication.sessionId ||
    receipt.kind !== (publication.kind === "main" ? "owner_inbox" : "session_message") ||
    typeof receipt.messageId !== "string" ||
    !receipt.messageId.trim() ||
    !Number.isSafeInteger(receipt.completedAtMs) ||
    receipt.completedAtMs < publication.createdAtMs
  ) {
    throw new Error("Native receipt does not match this Research publication.");
  }
  if (publication.receiptJson !== null) {
    if (!isDeepStrictEqual(JSON.parse(publication.receiptJson), receipt)) {
      throw new Error("Research publication already has another native receipt.");
    }
    return { confirmed: true as const, replayed: true };
  }
  if (publication.completionId !== null) {
    if (!topic) {
      throw new Error("A completion receipt requires its recorded topic.");
    }
    const destination = r
      .destinations(topic.id)
      .find(
        (item) =>
          item.kind === publication.kind &&
          item.sessionKey === publication.sessionKey &&
          item.sessionId === publication.sessionId,
      );
    if (!destination) {
      throw new Error("Research completion destination changed before confirmation.");
    }
    recordConfirmation(r, destination, receipt);
  }
  executeSqliteQuerySync(
    r.db,
    r.query
      .updateTable("research_publications")
      .set({ receiptJson: JSON.stringify(receipt), blockedCode: null })
      .where("operationId", "=", publication.operationId),
  );
  return { confirmed: true as const, replayed: false };
}

export function deferPublication(
  r: Records,
  input: LedgerOperations["hostDeferPublication"]["input"],
) {
  const publication = operation(r, input.operationId, input.resultId);
  hostIdentity(input.code);
  if (publication.receiptJson !== null) {
    throw new Error("A confirmed Research publication cannot become deferred.");
  }
  executeSqliteQuerySync(
    r.db,
    r.query
      .updateTable("research_publications")
      .set({ blockedCode: input.code })
      .where("operationId", "=", publication.operationId),
  );
  return { deferred: true as const };
}
