import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { executeSqliteQuerySync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { recordConfirmation } from "./completion.js";
import type { Records } from "./records.js";
import {
  parseLedgerRequest,
  validatePublicationPage,
  type LedgerOperations,
  type ResearchPublication,
} from "./schema.js";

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
  r.assertOpen(publication.topicId);
  const topic = r.topic(publication.topicId);
  if (
    topic.createdAtMs !== publication.topicCreatedAtMs ||
    (publication.completionId !== null &&
      (topic.status !== "completion_pending" || topic.completionId !== publication.completionId))
  ) {
    throw new Error("Research publication belongs to a retired topic or completion.");
  }
  return topic;
}

export function stagePublication(
  r: Records,
  input: LedgerOperations["hostStagePublication"]["input"],
) {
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
  const kind = request.action === "notify_main" ? "main" : "session";
  if (
    kind === "session" &&
    r
      .destinations(topic.id)
      .some(
        (item) =>
          item.kind === "main" &&
          item.sessionKey === destination.sessionKey &&
          item.sessionId === destination.sessionId,
      )
  ) {
    throw new Error("Use notify_main for the recorded Main completion destination.");
  }
  const operationId = createHash("sha256")
    .update(
      JSON.stringify([
        input.automationId,
        input.runId,
        topic.id,
        topic.createdAtMs,
        kind,
        destination.sessionKey,
        destination.sessionId,
        request.operationId,
      ]),
    )
    .digest("hex");
  const requestFingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        request.action,
        request.id,
        request.expectedRevision,
        request.operationId,
        request.message,
        request.action === "post_update" ? (request.completionId ?? null) : null,
        input.destinationLifecycleRevision,
      ]),
    )
    .digest("hex");
  const existing = executeSqliteQuerySync(
    r.db,
    r.query.selectFrom("research_publications").selectAll().where("operationId", "=", operationId),
  ).rows[0];
  if (existing) {
    assertPublicationTopic(r, existing);
    if (existing.requestFingerprint !== requestFingerprint) {
      throw new Error("Research publication operation already describes a different request.");
    }
    return { status: "staged" as const, operationId, replayed: true };
  }
  r.expectRevision(topic, request.expectedRevision);
  if (
    request.action === "post_update" &&
    (topic.status === "completion_pending"
      ? request.completionId !== topic.completionId
      : request.completionId !== undefined)
  ) {
    throw new Error("Research publication requires the current completion identity.");
  }
  executeSqliteQuerySync(
    r.db,
    r.query.insertInto("research_publications").values({
      operationId,
      automationId: input.automationId,
      runId: input.runId,
      topicId: topic.id,
      topicCreatedAtMs: topic.createdAtMs,
      topicRevision: topic.revision,
      completionId: topic.completionId,
      kind,
      sessionKey: destination.sessionKey,
      sessionId: destination.sessionId,
      message: request.message,
      requestFingerprint,
      createdAtMs: now,
      resultId: null,
      receiptJson: null,
      blockedCode: null,
      destinationLifecycleRevision: input.destinationLifecycleRevision,
    }),
  );
  return { status: "staged" as const, operationId, replayed: false };
}

export function bindPublications(
  r: Records,
  input: LedgerOperations["hostBindPublications"]["input"],
) {
  hostIdentity(input.operationId, input.automationId, input.runId, input.resultId);
  const pending = executeSqliteQuerySync(
    r.db,
    r.query
      .selectFrom("research_publications")
      .selectAll()
      .where("operationId", "=", input.operationId)
      .where("automationId", "=", input.automationId)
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
      .where("automationId", "=", input.automationId)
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
) {
  hostIdentity(input.automationId, input.runId);
  const result = executeSqliteQuerySync(
    r.db,
    r.query
      .deleteFrom("research_publications")
      .where("automationId", "=", input.automationId)
      .where("runId", "=", input.runId)
      .where("resultId", "is", null)
      .returning("operationId"),
  );
  return { discarded: result.rows.length };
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
