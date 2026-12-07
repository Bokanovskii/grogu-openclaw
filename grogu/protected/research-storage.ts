import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isProtectedCloseTopicRequest,
  isProtectedResearchTopicDetail,
  type ProtectedCloseTopicRequest,
  type ProtectedResearchTopic,
  type ProtectedResearchTopicDetail,
  type ProtectedTopicOutcome,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import { authorizedUserFilesDirectory } from "../../src/infra/authorized-user-files.js";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import type { KeyedFifoLease } from "../../src/shared/keyed-fifo-lease.js";
import type { ProtectedAutomationRetirementUncertainCommit } from "../../src/state/protected-automation-lifecycle.types.js";
import type { ProtectedTopicOutcomeLane } from "../../src/state/protected-topic-outcomes.types.js";
import type { StorageValueEncryption } from "../../src/storage/encryption.js";
import {
  ResearchLedger,
  type MemberMutationAdmission,
  type MemberNativeSettlement,
  type MemberRetirementAdmission,
} from "../plugins/research-topics/ledger.js";
import type {
  CompletionReceipt,
  MemberCommittedBytes,
  MemberMutationProjection,
  LedgerOperations,
  ResearchPublication,
  TopicRecord,
} from "../plugins/research-topics/schema.js";
import { parseRequest, researchAutomationEndRule } from "../plugins/research-topics/schema.js";
import { listProtectedAdmissions } from "./admission-store.js";
import { protectedAutomationStorageLeases } from "./automation-storage-leases.js";
import { listOwnedProtectedAutomationStorageRecords } from "./automations-store.js";
import { storageEntryOverheadBytes, type StorageAdmission } from "./capacity.js";
import { protectedConversationId } from "./chats.js";
import { ProtectedError } from "./errors.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";
import type { StoredDataEntry } from "./storage-entry-quota.js";
import {
  getProtectedTopicClosure,
  writeProtectedTopicOutcome,
  type ProtectedTopicOutcomeAuthority,
} from "./topic-outcomes-store.js";

type Authority = { profileId: string; assertCurrent(): void; revalidate(): Promise<void> };
const privateScheduledDrains = new WeakMap<
  () => void,
  { stateDir: string; profileId: string; automationId: string; runId: string }
>();

export function requirePrivateScheduledResearchDrain(
  stateDir: string,
  occurrence: { profileId: string; automationId: string; runId: string },
  assertCurrent: () => void,
) {
  const drain = privateScheduledDrains.get(assertCurrent);
  if (
    !drain ||
    drain.stateDir !== stateDir ||
    drain.profileId !== occurrence.profileId ||
    drain.automationId !== occurrence.automationId ||
    drain.runId !== occurrence.runId
  ) {
    throw new Error("Private scheduled custody requires a live Research drain.");
  }
}

type ReplyTopicReference = {
  automationId: string;
  resultId: string;
  topicId: string;
  mainMessageId?: string;
};
type Slot = { ledger: ResearchLedger; retired: boolean };
type Projection = {
  facts: MemberCommittedBytes;
  settled: boolean;
  settle(): void;
  release(): void;
};
const pendingPublicationCodes = new Set([
  "quota_exceeded",
  "storage_full",
  "busy",
  "delivery_pending",
  "not_found",
  "forbidden",
  "member_inactive",
]);
const researchLanes = ["member", "isolated"] as const;

export function protectedResearchDatabasePath(
  stateDir: string,
  profileId: string,
  lane: ProtectedTopicOutcomeLane,
) {
  return path.join(
    stateDir,
    "research-topics",
    "members",
    authorizedUserFilesDirectory(profileId),
    `${lane}.sqlite`,
  );
}

const entry = (
  profileId: string,
  lane: ProtectedTopicOutcomeLane,
  bytes: number,
): StoredDataEntry => ({
  profileId,
  id: `protected-research-ledger:${lane}`,
  bytes: bytes + storageEntryOverheadBytes,
});

function memberLedger(
  context: ReturnType<typeof captureProtectedStateWorkerContext>,
  stateDir: string,
  profileId: string,
  lane: ProtectedTopicOutcomeLane,
  assertCurrent: () => void,
) {
  return new ResearchLedger(
    protectedResearchDatabasePath(stateDir, profileId, lane),
    fileURLToPath(new URL("../plugins/research-topics/index.ts", import.meta.url)),
    {
      mode: "member",
      memberId: profileId,
      laneId: lane,
      workerContext: { version: 1, stateContext: context, assertCurrent },
    },
  );
}

export async function readProtectedResearchTopics(
  stateDir: string,
  input: { limit?: number; cursor?: string },
  authority: Authority,
  encryption: Pick<StorageValueEncryption, "encryptText" | "decryptText">,
) {
  const { limit = 50, cursor } = input;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new ProtectedError(400, "invalid_request", "Topic pages contain 1 to 50 entries.");
  }
  await authority.revalidate();
  authority.assertCurrent();
  const cursorContext = JSON.stringify(["protected-research-topics-v1", authority.profileId]);
  let position: { lane: ProtectedTopicOutcomeLane; after?: string } = { lane: "member" };
  if (cursor !== undefined) {
    try {
      if (!/^[A-Za-z0-9_-]{1,2048}$/u.test(cursor)) {
        throw new Error("Invalid cursor encoding.");
      }
      const encoded = Buffer.from(cursor, "base64url");
      if (encoded.toString("base64url") !== cursor) {
        throw new Error("Invalid cursor encoding.");
      }
      const value: unknown = JSON.parse(encryption.decryptText(encoded, cursorContext));
      if (
        !isRecord(value) ||
        value.version !== 1 ||
        (value.lane !== "member" && value.lane !== "isolated") ||
        Object.keys(value).some((key) => !["version", "lane", "after"].includes(key))
      ) {
        throw new Error("Invalid cursor position.");
      }
      if (value.after !== undefined) {
        parseRequest({ action: "list", limit: 1, after: value.after });
        if (typeof value.after !== "string") {
          throw new Error("Invalid cursor position.");
        }
        position = { lane: value.lane, after: value.after };
      } else {
        position = { lane: value.lane };
      }
    } catch {
      throw new ProtectedError(
        400,
        "invalid_cursor",
        "This topic cursor is not valid for this member.",
      );
    }
  }
  const nextCursor = (lane: ProtectedTopicOutcomeLane, after?: string) =>
    encryption
      .encryptText(JSON.stringify({ version: 1, lane, ...(after ? { after } : {}) }), cursorContext)
      .toString("base64url");
  const context = captureProtectedStateWorkerContext(stateDir);
  const topics: ProtectedResearchTopic[] = [];
  const lanes =
    position.lane === "member" ? (["member", "isolated"] as const) : (["isolated"] as const);
  for (const lane of lanes) {
    authority.assertCurrent();
    const remaining = limit - topics.length;
    const after = lane === position.lane ? position.after : undefined;
    const ledger = memberLedger(
      context,
      stateDir,
      authority.profileId,
      lane,
      authority.assertCurrent,
    );
    let page;
    try {
      page = await ledger.listTopics(
        { limit: Math.max(1, remaining), ...(after ? { after } : {}) },
        authority.assertCurrent,
      );
    } finally {
      await ledger.close();
    }
    await authority.revalidate();
    authority.assertCurrent();
    if (remaining === 0) {
      if (page.topics.length) {
        return { topics, nextCursor: nextCursor(lane, after) };
      }
      continue;
    }
    for (const topic of page.topics) {
      const { status } = topic;
      if (status !== "expired") {
        topics.push({ ...topic, status, lane, revision: String(topic.revision) });
      }
    }
    if (page.nextCursor) {
      return { topics, nextCursor: nextCursor(lane, page.nextCursor) };
    }
  }
  return { topics };
}

/** Member-safe detail of one open topic; session keys and private delivery state stay native. */
export async function readProtectedResearchTopic(
  stateDir: string,
  input: {
    id: string;
    lane: ProtectedTopicOutcomeLane;
    expiry?: boolean;
    history?: { readChatName(id: string): Promise<string | undefined> };
  },
  authority: Authority,
): Promise<{ topic: ProtectedResearchTopicDetail }> {
  await authority.revalidate();
  authority.assertCurrent();
  const ledger = memberLedger(
    captureProtectedStateWorkerContext(stateDir),
    stateDir,
    authority.profileId,
    input.lane,
    authority.assertCurrent,
  );
  let record;
  try {
    record = await ledger.readTopicDetail(input.id, authority.assertCurrent);
  } finally {
    await ledger.close();
  }
  await authority.revalidate();
  authority.assertCurrent();
  if (!record || (record.status === "expired" && !input.expiry)) {
    throw new ProtectedError(404, "topic_unavailable", "This topic is unavailable.");
  }
  let history: Pick<
    ProtectedResearchTopicDetail,
    "history" | "relatedAutomations" | "learnedFetchFlow"
  > = {};
  if (input.history) {
    const { readChatName } = input.history;
    const names = new Map<string, string | undefined>();
    for (const { source } of record.observations) {
      if (source.kind === "chat" && !names.has(source.sessionId)) {
        await authority.revalidate();
        names.set(source.sessionId, (await readChatName(source.sessionId))?.trim().slice(0, 160));
      }
    }
    const related =
      input.lane === "member"
        ? await listOwnedProtectedAutomationStorageRecords(stateDir, authority)
        : [];
    await authority.revalidate();
    authority.assertCurrent();
    const learned = record.brief
      .match(
        /^#{1,6}[ \t]+Fetch and continue[ \t]*\r?\n([\s\S]*?)(?=^#{1,6}[ \t]|(?![\s\S]))/imu,
      )?.[1]
      ?.trim()
      .slice(0, 4_000);
    history = {
      ...(learned && { learnedFetchFlow: learned }),
      relatedAutomations: related
        .filter(({ definition }) => definition.researchTopicIds?.includes(record.id))
        .slice(0, 50)
        .map(({ id, definition }) => ({ id, name: definition.name })),
      history: record.observations.map(({ source, atMs, text }) => ({
        atMs,
        text,
        source:
          source.kind === "automation"
            ? {
                kind: source.kind,
                id: source.automationId,
                ...(source.automationName && { name: source.automationName }),
              }
            : {
                kind: source.kind,
                id: source.sessionId,
                ...(names.get(source.sessionId) && { name: names.get(source.sessionId) }),
              },
      })),
    };
  }
  const topic: ProtectedResearchTopicDetail = {
    id: record.id,
    title: record.title,
    lane: input.lane,
    revision: String(record.revision),
    status: record.status,
    workState: record.workState,
    brief: record.brief,
    why: record.why,
    notes: record.notes,
    priority: record.priority,
    purpose: record.purpose,
    completionRule: record.completionRule,
    monitoringReason: record.monitoringReason,
    notifyBar: record.notifyBar,
    aliases: record.aliases,
    tags: record.tags,
    origin: record.origin,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    lastCheckedAtMs: record.lastCheckedAtMs,
    nextDueAtMs: record.nextDueAtMs,
    ...(input.expiry ? { expiresAtMs: record.expiresAtMs } : {}),
    lastNotifiedAtMs: record.lastNotifiedAtMs,
    serviceCount: record.serviceCount,
    linkedConversationCount: new Set(record.sessionRefs.map((ref) => ref.sessionKey)).size,
    ...history,
  };
  if (!isProtectedResearchTopicDetail(topic)) {
    throw new Error("The native Research topic does not match the member detail contract.");
  }
  return { topic };
}

async function closeProtectedResearchTopic(input: {
  stateDir: string;
  storage: Pick<ReturnType<typeof createProtectedResearchStorage>, "ledger" | "mutate">;
  authority: ProtectedTopicOutcomeAuthority;
  topicId: string;
  request: ProtectedCloseTopicRequest;
}): Promise<{ outcome: ProtectedTopicOutcome }> {
  const { authority, request, topicId } = input;
  if (
    !isProtectedCloseTopicRequest(request) ||
    !Number.isSafeInteger(Number(request.expectedRevision))
  ) {
    throw new ProtectedError(
      400,
      "invalid_request",
      "Confirm Close with the current topic revision.",
    );
  }
  parseRequest({ action: "get", id: topicId });
  const operationId = protectedConversationId(
    authority.profileId,
    JSON.stringify([
      "topic-close",
      request.lane,
      topicId,
      request.requestId,
      request.expectedRevision,
    ]),
  );
  const ledger = input.storage.ledger(authority, request.lane);
  const read = async (assertCurrent: () => void) => {
    await authority.revalidate();
    assertCurrent();
    const state = await ledger.readTopic(topicId, assertCurrent);
    const outcome = await getProtectedTopicClosure(
      input.stateDir,
      { topicId, lane: request.lane },
      { ...authority, assertCurrent },
    );
    assertCurrent();
    if (
      state.closure &&
      (state.closure.operationId !== operationId ||
        state.closure.revision !== Number(request.expectedRevision))
    ) {
      throw new ProtectedError(409, "topic_closed", "This topic already has another closure.");
    }
    if (outcome && (outcome.id !== operationId || outcome.outcome !== "closed-by-member")) {
      throw new ProtectedError(409, "request_conflict", "Resume the original topic closure.");
    }
    if (!state.topic) {
      if (!state.closure) {
        throw new ProtectedError(404, "topic_unavailable", "This topic is unavailable.");
      }
      if (!outcome) {
        throw new ProtectedError(
          409,
          "topic_history_unavailable",
          "This topic is already closed, but its retained outcome is unavailable.",
        );
      }
      return { outcome, closed: true as const };
    }
    if (state.topic.revision !== Number(request.expectedRevision)) {
      throw new ProtectedError(412, "topic_changed", "Reload the topic before confirming Close.");
    }
    return { outcome, closed: false as const };
  };
  const previous = await read(authority.assertCurrent);
  if (previous.closed) {
    return { outcome: previous.outcome };
  }
  return input.storage.mutate(authority, request.lane, async (assertCurrent, admission) => {
    const current = await read(assertCurrent);
    if (current.closed) {
      return { outcome: current.outcome };
    }
    let outcome = current.outcome;
    await ledger.closeTopic(
      {
        id: topicId,
        expectedRevision: Number(request.expectedRevision),
        operationId,
        confirmed: true,
      },
      assertCurrent,
      admission,
      async (topics) => {
        const topic = topics[0];
        if (
          topics.length !== 1 ||
          topic?.id !== topicId ||
          topic.revision !== Number(request.expectedRevision)
        ) {
          throw new Error("Confirmed Close requires its exact native topic snapshot.");
        }
        const retained = await writeProtectedTopicOutcome(
          input.stateDir,
          {
            profileId: authority.profileId,
            operationId,
            lane: request.lane,
            outcome: outcome ?? {
              id: operationId,
              topicId,
              title: topic.title,
              outcome: "closed-by-member",
              summary: "Closed by member.",
              completedAtMs: topic.updatedAtMs,
            },
          },
          { ...authority, assertCurrent },
        );
        assertCurrent();
        if (retained.status !== "created" && retained.status !== "duplicate") {
          throw new ProtectedError(409, "request_conflict", "The topic outcome did not settle.");
        }
        outcome = retained.outcome;
      },
    );
    if (!outcome) {
      throw new Error("Confirmed Close has no retained outcome.");
    }
    await authority.revalidate();
    assertCurrent();
    return { outcome };
  });
}

/** Both the listener and offline maintenance read the same encrypted logical byte owner. */
export async function readProtectedResearchStorageUsage(
  stateDir: string,
  assertCurrent: () => void,
): Promise<StoredDataEntry[]> {
  const context = captureProtectedStateWorkerContext(stateDir);
  const entries: StoredDataEntry[] = [];
  const profiles = new Set(
    (await listProtectedAdmissions(stateDir)).flatMap((member) =>
      member.profileId ? [member.profileId] : [],
    ),
  );
  for (const profileId of profiles) {
    for (const lane of ["member", "isolated"] as const) {
      assertCurrent();
      const ledger = memberLedger(context, stateDir, profileId, lane, assertCurrent);
      try {
        const bytes = await ledger.storedBytes(assertCurrent, true);
        if (bytes > 0) {
          entries.push(entry(profileId, lane, bytes));
        }
      } finally {
        await ledger.close();
      }
    }
  }
  assertCurrent();
  return entries;
}

/** Owns member ledger lifetimes and quota. Topic policy remains in Research Topics. */
export function createProtectedResearchStorage(input: {
  stateDir: string;
  assertCurrent(): void;
  admit(authority: Authority, operation: "stored-data" | "delete"): Promise<StorageAdmission>;
  retireStoredData(entries: readonly StoredDataEntry[]): void;
  enrollPublication(): { finish(outcome: "settled" | "recovery-required"): void };
  retainUncertainCommit(handle: ProtectedAutomationRetirementUncertainCommit): void;
}) {
  const context = captureProtectedStateWorkerContext(input.stateDir);
  const laneKey = (profileId: string, lane: ProtectedTopicOutcomeLane) =>
    JSON.stringify([context.admission.databasePath, "research", profileId, lane]);
  const mutateWithLaneLease = Symbol("research mutation lease owner");
  const slots = new Map<string, Slot>();
  const retiredProfiles = new Set<string>();
  let closed = false;
  const assertCurrent = () => {
    input.assertCurrent();
    if (closed) {
      throw new SqliteWorkerError("Protected Research storage stopped", "closed");
    }
  };
  const slot = (profileId: string, lane: ProtectedTopicOutcomeLane) => {
    assertCurrent();
    if (retiredProfiles.has(profileId)) {
      throw new SqliteWorkerError("Protected Research member retired", "closed");
    }
    const key = JSON.stringify([profileId, lane]);
    let selected = slots.get(key);
    if (!selected) {
      const created: Slot = {
        retired: false,
        ledger: memberLedger(context, input.stateDir, profileId, lane, () => {
          assertCurrent();
          if (created.retired) {
            throw new SqliteWorkerError("Protected Research member retired", "closed");
          }
        }),
      };
      slots.set(key, created);
      selected = created;
    }
    if (selected.retired) {
      throw new SqliteWorkerError("Protected Research member retired", "closed");
    }
    return selected;
  };
  const owner = {
    async endAutomationTopics(
      authority: Authority,
      automation: { id: string; researchTopicIds?: readonly string[] },
    ) {
      if (!automation.researchTopicIds?.length) {
        return;
      }
      const ledger = owner.ledger(authority, "member");
      for (const id of automation.researchTopicIds) {
        await authority.revalidate();
        await owner.mutate(authority, "member", (assertAdmission, admission) =>
          ledger.run(
            async (scope) => {
              const { topic } = await scope.execute({ type: "memberTopic", input: { id } });
              if (topic?.status !== "active") {
                return;
              }
              const current = await scope.execute({
                type: "request",
                input: { request: { action: "get", id }, now: Date.now() },
              });
              if (
                !isRecord(current) ||
                current.completionRule !== researchAutomationEndRule(automation.id) ||
                (typeof current.expiresAtMs === "number" && current.expiresAtMs <= Date.now())
              ) {
                return;
              }
              const now = Date.now();
              await scope.execute({
                type: "request",
                input: {
                  request: {
                    action: "update",
                    id,
                    expectedRevision: topic.revision,
                    changes: { expiresAtMs: now },
                  },
                  now,
                },
              });
            },
            assertAdmission,
            true,
            admission,
          ),
        );
      }
    },
    ledger(authority: Authority, lane: ProtectedTopicOutcomeLane) {
      authority.assertCurrent();
      return slot(authority.profileId, lane).ledger;
    },
    async findReplyTopic(authority: Authority, reply: ReplyTopicReference) {
      for (const lane of ["member", "isolated"] as const) {
        const ledger = owner.ledger(authority, lane);
        let after: { createdAtMs: number; operationId: string } | undefined;
        do {
          await authority.revalidate();
          const page = await ledger.run(
            (scope) =>
              scope.execute({
                type: "memberPublications",
                input: { limit: 50, includeConfirmed: true, ...(after ? { after } : {}) },
              }),
            authority.assertCurrent,
            false,
          );
          const publication = page.operations.find((operation) => {
            if (
              operation.kind !== "main" ||
              operation.automationId !== reply.automationId ||
              operation.resultId !== reply.resultId ||
              operation.topicId !== reply.topicId ||
              !operation.receiptJson
            ) {
              return false;
            }
            const receipt: unknown = JSON.parse(operation.receiptJson);
            return (
              isRecord(receipt) &&
              (reply.mainMessageId === undefined || receipt.messageId === reply.mainMessageId)
            );
          });
          if (publication && publication.topicId !== null) {
            const topicId = publication.topicId;
            const topic = await ledger.run(
              async (scope) => {
                const selected = await scope.execute({
                  type: "memberTopic",
                  input: { id: topicId },
                });
                if (!selected.topic || selected.topic.status !== "active") {
                  return undefined;
                }
                const current = await scope.execute({
                  type: "publication",
                  input: {
                    id: selected.topic.id,
                    expectedRevision: selected.topic.revision,
                  },
                });
                return current.createdAtMs === publication.topicCreatedAtMs ? current : undefined;
              },
              authority.assertCurrent,
              false,
            );
            return topic ? { lane, topic } : undefined;
          }
          const last = page.operations.at(-1);
          after =
            page.hasMore && last
              ? { createdAtMs: last.createdAtMs, operationId: last.operationId }
              : undefined;
        } while (after);
      }
      return undefined;
    },
    async linkReplyTopic(
      authority: Authority,
      reply: ReplyTopicReference & {
        conversation: { sessionKey: string; sessionId: string };
      },
    ) {
      const selected = await owner.findReplyTopic(authority, reply);
      if (!selected) {
        return;
      }
      await owner.mutate(authority, selected.lane, (assertAdmission, admission) =>
        owner.ledger(authority, selected.lane).run(
          async (scope) => {
            const current = await scope.execute({
              type: "memberTopic",
              input: { id: selected.topic.id },
            });
            if (!current.topic || current.topic.status !== "active") {
              return;
            }
            const topic = await scope.execute({
              type: "publication",
              input: { id: current.topic.id, expectedRevision: current.topic.revision },
            });
            if (topic.createdAtMs !== selected.topic.createdAtMs) {
              return;
            }
            await scope.execute({
              type: "request",
              input: {
                request: { action: "link_session", id: topic.id },
                caller: reply.conversation,
                now: Date.now(),
              },
            });
          },
          assertAdmission,
          true,
          admission,
        ),
      );
    },
    async eligibleLanes(authority: Authority): Promise<ProtectedTopicOutcomeLane[]> {
      const eligible: ProtectedTopicOutcomeLane[] = [];
      const linkedLedger = owner.ledger(authority, "member");
      const linked = new Map<string, string[]>();
      let after: string | undefined;
      do {
        await authority.revalidate();
        const page = await linkedLedger.listTopics(
          { limit: 50, after, automationEnd: true },
          authority.assertCurrent,
        );
        for (const { id, automationEndId } of page.topics) {
          if (automationEndId) {
            const topicIds = linked.get(automationEndId) ?? [];
            topicIds.push(id);
            linked.set(automationEndId, topicIds);
          }
        }
        after = page.nextCursor ?? undefined;
      } while (after);
      if (linked.size) {
        const { listOwnedProtectedAutomationStorageRecords } =
          await import("./automations-store.js");
        const current = await listOwnedProtectedAutomationStorageRecords(input.stateDir, authority);
        const byId = new Map(current.map((automation) => [automation.id, automation]));
        for (const [id, researchTopicIds] of linked) {
          const automation = byId.get(id);
          if (!automation || automation.completedAtMs !== undefined) {
            await owner.endAutomationTopics(authority, { id, researchTopicIds });
          }
        }
      }
      for (const lane of ["member", "isolated"] as const) {
        const now = Date.now();
        const ledger = owner.ledger(authority, lane);
        await authority.revalidate();
        authority.assertCurrent();
        const due = await ledger.run(
          (scope) =>
            scope.execute({
              type: "request",
              input: { request: { action: "due", limit: 10 }, now },
            }),
          authority.assertCurrent,
          false,
        );
        await authority.revalidate();
        authority.assertCurrent();
        if (!isRecord(due) || !Array.isArray(due.topics)) {
          throw new Error("The native Research due queue returned an invalid result.");
        }
        let actionable = false;
        for (const topic of due.topics) {
          if (
            !isRecord(topic) ||
            typeof topic.id !== "string" ||
            typeof topic.revision !== "number"
          ) {
            throw new Error("The native Research due queue returned an invalid topic.");
          }
          if (typeof topic.expiresAtMs !== "number" || topic.expiresAtMs > now) {
            actionable = true;
            continue;
          }
          const { id, revision, expiresAtMs } = topic;
          await owner.mutate(authority, lane, (assertAdmission, admission) =>
            ledger.run(
              (scope) =>
                scope.execute({
                  type: "request",
                  input: {
                    request: {
                      action: "record_check",
                      id,
                      expectedRevision: revision,
                      operationId: `natural-expiry:${expiresAtMs}:${revision}`,
                    },
                    now,
                  },
                }),
              assertAdmission,
              true,
              admission,
            ),
          );
        }
        if (actionable) {
          eligible.push(lane);
        }
      }
      return eligible;
    },
    async *publications(
      authority: Authority,
      lane: ProtectedTopicOutcomeLane,
      selection: Pick<
        LedgerOperations["memberPublications"]["input"],
        "automationId" | "runId" | "recoveryOnly"
      > = {},
    ) {
      const ledger = owner.ledger(authority, lane);
      let after: { createdAtMs: number; operationId: string } | undefined;
      do {
        await authority.revalidate();
        authority.assertCurrent();
        const page = await ledger.run(
          (scope) =>
            scope.execute({
              type: "memberPublications",
              input: { ...selection, limit: 50, after, includeConfirmed: true },
            }),
          authority.assertCurrent,
          false,
        );
        await authority.revalidate();
        authority.assertCurrent();
        yield* page.operations;
        const last = page.operations.at(-1);
        after =
          page.hasMore && last
            ? { createdAtMs: last.createdAtMs, operationId: last.operationId }
            : undefined;
      } while (after);
    },
    async discardUncommittedResult(
      authority: Authority,
      result: { automationId: string; runId: string },
      custody?: {
        signal: AbortSignal;
        /** Transfer a hold to native settlement before returning an uncertain commit. */
        commit(assertCurrent: () => void, retainHold: () => KeyedFifoLease): Promise<void>;
      },
    ) {
      authority.assertCurrent();
      const hold = protectedAutomationStorageLeases.reserve(
        researchLanes.map((lane) => laneKey(authority.profileId, lane)),
      );
      if (!hold) {
        throw new SqliteWorkerError(
          "Protected Research publication lanes could not be reserved",
          "closed",
        );
      }
      // Uncertain native settlement must retain both lanes after this call throws.
      let remaining = 1;
      const release = () => {
        if (--remaining === 0) {
          hold.release();
        }
      };
      const retain = (): KeyedFifoLease => {
        remaining++;
        return { wait: (signal) => hold.wait(signal), release };
      };
      const assertCustodyCurrent = () => {
        custody?.signal.throwIfAborted();
        assertCurrent();
        authority.assertCurrent();
      };
      try {
        if (!(await hold.wait(custody?.signal))) {
          throw new SqliteWorkerError(
            "Protected Research publication drain was interrupted",
            "closed",
          );
        }
        if (custody) {
          for (const lane of researchLanes) {
            for await (const publication of owner.publications(authority, lane, result)) {
              assertCustodyCurrent();
              if (publication.resultId !== null) {
                throw new ProtectedError(
                  409,
                  "delivery_pending",
                  "A bound Research publication prevents private continuation.",
                );
              }
            }
          }
        }
        for (const lane of researchLanes) {
          for await (const publication of owner.publications(authority, lane, {
            ...result,
            ...(custody ? {} : { recoveryOnly: true }),
          })) {
            if (publication.resultId !== null) {
              continue;
            }
            const discarded = await owner[mutateWithLaneLease](
              authority,
              lane,
              (assertAdmission, admission) =>
                owner.ledger(authority, lane).run(
                  (scope) =>
                    scope.execute({
                      type: "hostDiscardPublications",
                      input: custody ? { ...result, requireUnbound: true } : result,
                    }),
                  () => {
                    assertCustodyCurrent();
                    assertAdmission();
                  },
                  true,
                  admission,
                ),
              undefined,
              undefined,
              retain,
            );
            if (!isRecord(discarded) || discarded.status !== "discarded") {
              throw new ProtectedError(
                409,
                "delivery_pending",
                "A bound Research publication prevents private continuation.",
              );
            }
            break;
          }
        }
        if (custody) {
          for (const lane of researchLanes) {
            for await (const _publication of owner.publications(authority, lane, result)) {
              throw new ProtectedError(
                409,
                "delivery_pending",
                "Research publication drain could not be confirmed.",
              );
            }
          }
          await authority.revalidate();
          assertCustodyCurrent();
          privateScheduledDrains.set(assertCustodyCurrent, {
            stateDir: input.stateDir,
            profileId: authority.profileId,
            automationId: result.automationId,
            runId: result.runId,
          });
          try {
            await custody.commit(assertCustodyCurrent, retain);
          } finally {
            privateScheduledDrains.delete(assertCustodyCurrent);
          }
        }
      } finally {
        release();
      }
    },
    async reconcileResult(
      authority: ProtectedTopicOutcomeAuthority,
      lane: ProtectedTopicOutcomeLane,
      result: { automationId: string | null; runId: string; resultId: string },
      publicationBoundary: {
        assertReady(
          publication: ResearchPublication,
          assertCurrent: () => void,
          expectedUnboundResultId?: string,
        ): Promise<void>;
        deliver(
          publication: ResearchPublication,
          assertCurrent: () => void,
          topicTitle?: string,
        ): Promise<CompletionReceipt>;
      },
      bindUncommitted = true,
    ) {
      let deliveryPending = false;
      const ledger = owner.ledger(authority, lane);
      let after: { createdAtMs: number; operationId: string } | undefined;
      do {
        await authority.revalidate();
        authority.assertCurrent();
        const page = await ledger.run(
          (scope) =>
            scope.execute({
              type: "memberPublications",
              input: { runId: result.runId, limit: 50, after, recoveryOnly: true },
            }),
          authority.assertCurrent,
          false,
        );
        for (const publication of page.operations) {
          if (publication.resultId === null && !bindUncommitted) {
            continue;
          }
          if (
            publication.automationId !== result.automationId ||
            (publication.resultId !== null && publication.resultId !== result.resultId)
          ) {
            throw new Error("Research publication does not match its committed native run.");
          }
          try {
            if (publication.resultId === null) {
              let bound = false;
              await owner.mutate(authority, lane, (assertAdmission, admission) =>
                ledger.run(
                  async (scope) => {
                    if (publication.topicId !== null) {
                      const selected = await scope.execute({
                        type: "memberTopic",
                        input: { id: publication.topicId },
                      });
                      if (!selected.topic || selected.closure) {
                        return;
                      }
                    }
                    if (publication.automationId === null) {
                      await publicationBoundary.assertReady(
                        publication,
                        assertAdmission,
                        result.resultId,
                      );
                      assertAdmission();
                    }
                    await scope.execute({
                      type: "hostBindPublications",
                      input: { ...result, operationId: publication.operationId },
                    });
                    bound = true;
                  },
                  assertAdmission,
                  true,
                  admission,
                ),
              );
              if (!bound) {
                continue;
              }
            }
            await owner.mutate(authority, lane, (assertAdmission, admission) =>
              ledger.run(
                async (scope) => {
                  const pending = await scope.execute({
                    type: "memberPublications",
                    input: { runId: result.runId, limit: 50, after, recoveryOnly: true },
                  });
                  const current = pending.operations.find(
                    (item) => item.operationId === publication.operationId,
                  );
                  if (!current) {
                    return;
                  }
                  if (
                    current.automationId !== result.automationId ||
                    current.resultId !== result.resultId
                  ) {
                    throw new Error("Research delivery has no matching committed native result.");
                  }
                  try {
                    let topicTitle: string | undefined;
                    if (current.topicId !== null) {
                      const selected = await scope.execute({
                        type: "memberTopic",
                        input: { id: current.topicId },
                      });
                      if (!selected.topic || selected.closure) {
                        return;
                      }
                      const topic = await scope.execute({
                        type: "publication",
                        input: { id: current.topicId, expectedRevision: selected.topic.revision },
                      });
                      if (
                        topic.status === "expired" ||
                        (topic.status === "active" &&
                          topic.expiresAtMs !== null &&
                          topic.expiresAtMs <= Date.now()) ||
                        topic.createdAtMs !== current.topicCreatedAtMs ||
                        (current.completionId !== null &&
                          (topic.status !== "completion_pending" ||
                            topic.completionId !== current.completionId)) ||
                        (current.kind === "session" &&
                          !topic.sessionRefs.some(
                            (ref) =>
                              ref.sessionKey === current.sessionKey &&
                              ref.sessionId === current.sessionId,
                          ))
                      ) {
                        throw new ProtectedError(
                          409,
                          "delivery_pending",
                          "Research delivery belongs to a retired topic or destination.",
                        );
                      }
                      topicTitle = topic.title;
                    }
                    await authority.revalidate();
                    assertAdmission();
                    const receipt = await publicationBoundary.deliver(
                      current,
                      assertAdmission,
                      topicTitle,
                    );
                    await authority.revalidate();
                    assertAdmission();
                    await scope.execute({
                      type: "hostConfirmPublication",
                      input: {
                        operationId: current.operationId,
                        resultId: result.resultId,
                        receipt,
                      },
                    });
                  } catch (error) {
                    if (
                      error instanceof ProtectedError &&
                      pendingPublicationCodes.has(error.code)
                    ) {
                      await scope.execute({
                        type: "hostDeferPublication",
                        input: {
                          operationId: current.operationId,
                          resultId: result.resultId,
                          code: error.code,
                        },
                      });
                    }
                    throw error;
                  }
                },
                assertAdmission,
                true,
                admission,
              ),
            );
          } catch (error) {
            if (!(error instanceof ProtectedError) || !pendingPublicationCodes.has(error.code)) {
              throw error;
            }
            process.stderr.write(
              `Protected Research result association or delivery remains pending for one destination (${error.code}).\n`,
            );
            deliveryPending = true;
          }
        }
        const last = page.operations.at(-1);
        after =
          page.hasMore && last
            ? { createdAtMs: last.createdAtMs, operationId: last.operationId }
            : undefined;
      } while (after);
      do {
        await authority.revalidate();
        authority.assertCurrent();
        const page = await ledger.run(
          (scope) =>
            scope.execute({
              type: "memberPublications",
              input: {
                runId: result.runId,
                limit: 50,
                after,
                includeConfirmed: true,
                recoveryOnly: true,
              },
            }),
          authority.assertCurrent,
          false,
        );
        for (const publication of page.operations) {
          const { completionId, receiptJson } = publication;
          if (
            publication.kind !== "main" ||
            publication.topicId === null ||
            completionId === null ||
            receiptJson === null
          ) {
            continue;
          }
          const topicId = publication.topicId;
          if (
            publication.automationId !== result.automationId ||
            publication.resultId !== result.resultId
          ) {
            throw new Error("Research completion has no matching committed native result.");
          }
          try {
            let retirement: { topic: TopicRecord; outcome: ProtectedTopicOutcome } | undefined;
            await owner.mutate(authority, lane, (assertAdmission, admission) =>
              ledger.run(
                async (scope) => {
                  const selected = await scope.execute({
                    type: "memberTopic",
                    input: { id: topicId },
                  });
                  if (!selected.topic || selected.closure) {
                    return;
                  }
                  const topic = await scope.execute({
                    type: "publication",
                    input: { id: topicId, expectedRevision: selected.topic.revision },
                  });
                  if (
                    topic.createdAtMs !== publication.topicCreatedAtMs ||
                    topic.status !== "completion_pending" ||
                    topic.completionId !== publication.completionId
                  ) {
                    throw new ProtectedError(
                      409,
                      "delivery_pending",
                      "Research completion belongs to a retired topic generation.",
                    );
                  }
                  if (topic.destinations.some((destination) => destination.receipt === null)) {
                    return;
                  }
                  const main = topic.destinations.find(
                    (destination) => destination.kind === "main",
                  );
                  const receipt: unknown = JSON.parse(receiptJson);
                  if (!main || !isDeepStrictEqual(main.receipt, receipt)) {
                    return;
                  }
                  await publicationBoundary.assertReady(publication, assertAdmission);
                  assertAdmission();
                  const operationId = protectedConversationId(
                    authority.profileId,
                    JSON.stringify([
                      "research-completion",
                      lane,
                      topic.id,
                      topic.createdAtMs,
                      topic.completionId,
                    ]),
                  );
                  let completedAtMs = 0;
                  for (const destination of topic.destinations) {
                    const acknowledged = destination.receipt;
                    if (
                      !isRecord(acknowledged) ||
                      acknowledged.sessionKey !== destination.sessionKey ||
                      acknowledged.sessionId !== destination.sessionId ||
                      typeof acknowledged.messageId !== "string" ||
                      !acknowledged.messageId ||
                      typeof acknowledged.completedAtMs !== "number" ||
                      !Number.isSafeInteger(acknowledged.completedAtMs) ||
                      acknowledged.completedAtMs < (topic.completedAtMs ?? 0)
                    ) {
                      throw new Error("Research completion has an invalid native receipt.");
                    }
                    completedAtMs = Math.max(completedAtMs, acknowledged.completedAtMs);
                  }
                  if (!isRecord(receipt) || typeof receipt.messageId !== "string") {
                    throw new Error("Research completion has no actual Main message.");
                  }
                  retirement = {
                    topic,
                    outcome: {
                      id: operationId,
                      topicId: topic.id,
                      title: topic.title,
                      outcome: "evidence-completed",
                      summary: publication.message.slice(0, 2000),
                      completedAtMs,
                      ...(publication.automationId !== null
                        ? { automationId: publication.automationId, resultId: result.resultId }
                        : {}),
                      main: { chatId: main.sessionId, messageId: receipt.messageId },
                    },
                  };
                  await scope.execute({
                    type: "request",
                    input: {
                      request: {
                        action: "finalize",
                        id: topic.id,
                        expectedRevision: topic.revision,
                        completionId,
                      },
                      now: Date.now(),
                    },
                  });
                },
                assertAdmission,
                true,
                admission,
                async (topics) => {
                  const topic = topics[0];
                  if (
                    topics.length !== 1 ||
                    !retirement ||
                    !isDeepStrictEqual(topic, retirement.topic)
                  ) {
                    throw new Error("Research retirement requires its exact completed topic.");
                  }
                  const retained = await writeProtectedTopicOutcome(
                    input.stateDir,
                    {
                      profileId: authority.profileId,
                      operationId: retirement.outcome.id,
                      lane,
                      outcome: retirement.outcome,
                    },
                    { ...authority, assertCurrent: assertAdmission },
                  );
                  if (retained.status !== "created" && retained.status !== "duplicate") {
                    throw new ProtectedError(
                      409,
                      "request_conflict",
                      "Research completion conflicts with its retained outcome.",
                    );
                  }
                },
              ),
            );
          } catch (error) {
            if (!(error instanceof ProtectedError) || !pendingPublicationCodes.has(error.code)) {
              throw error;
            }
            process.stderr.write(
              `Protected Research completion remains pending (${error.code}).\n`,
            );
            deliveryPending = true;
          }
        }
        const last = page.operations.at(-1);
        after =
          page.hasMore && last
            ? { createdAtMs: last.createdAtMs, operationId: last.operationId }
            : undefined;
      } while (after);
      return { pending: deliveryPending };
    },
    closeTopic(
      authority: ProtectedTopicOutcomeAuthority,
      topicId: string,
      request: ProtectedCloseTopicRequest,
    ): Promise<{ outcome: ProtectedTopicOutcome }> {
      return closeProtectedResearchTopic({
        stateDir: input.stateDir,
        storage: owner,
        authority,
        topicId,
        request,
      });
    },
    mutate<T>(
      authority: Authority,
      lane: ProtectedTopicOutcomeLane,
      operation: (
        assertAdmission: () => void,
        admission: MemberMutationAdmission,
        retirement?: MemberRetirementAdmission,
      ) => Promise<T>,
      retirement?: MemberRetirementAdmission,
      deletionLedger?: ResearchLedger,
    ): Promise<T> {
      return owner[mutateWithLaneLease](authority, lane, operation, retirement, deletionLedger);
    },
    async [mutateWithLaneLease]<T>(
      authority: Authority,
      lane: ProtectedTopicOutcomeLane,
      operation: (
        assertAdmission: () => void,
        admission: MemberMutationAdmission,
        retirement?: MemberRetirementAdmission,
      ) => Promise<T>,
      retirement?: MemberRetirementAdmission,
      deletionLedger?: ResearchLedger,
      retainHeldLease?: () => KeyedFifoLease,
    ): Promise<T> {
      authority.assertCurrent();
      const selected = deletionLedger
        ? { ledger: deletionLedger, retired: false }
        : slot(authority.profileId, lane);
      const enrollment = input.enrollPublication();
      // A distinct ledger FIFO lets retirement acquire the outcome owner's recipient FIFO.
      const lease =
        retainHeldLease?.() ??
        protectedAutomationStorageLeases.reserve([laneKey(authority.profileId, lane)]);
      if (!lease) {
        enrollment.finish("settled");
        throw new SqliteWorkerError("Protected Research member could not be reserved", "closed");
      }
      let storage: StorageAdmission | undefined;
      const projections: Projection[] = [];
      let handedOff = false;
      const assertAdmission = () => {
        assertCurrent();
        authority.assertCurrent();
        if (selected.retired) {
          throw new SqliteWorkerError("Protected Research member retired", "closed");
        }
        if (!deletionLedger) {
          storage?.charge(0);
        }
      };
      const settle = (facts: MemberCommittedBytes) => {
        const projected = projections.find(
          (candidate) => !candidate.settled && isDeepStrictEqual(candidate.facts, facts),
        );
        if (!projected) {
          if (
            projections.some(
              (candidate) => candidate.settled && isDeepStrictEqual(candidate.facts, facts),
            )
          ) {
            return;
          }
          throw new Error("Protected Research commit does not match its quota projection.");
        }
        projected.settle();
        projected.settled = true;
      };
      const admission: MemberMutationAdmission = {
        admit(projection: MemberMutationProjection) {
          assertAdmission();
          if (!storage) {
            throw new Error("Protected Research has no storage admission.");
          }
          if (
            projection.kind !== "research-member-storage-v1" ||
            !Number.isSafeInteger(projection.beforeBytes) ||
            !Number.isSafeInteger(projection.afterBytes) ||
            projection.beforeBytes < 0 ||
            projection.afterBytes < 0 ||
            projection.growthBytes !==
              Math.max(0, projection.afterBytes - projection.beforeBytes) ||
            projection.retirementBytes !==
              Math.max(0, projection.beforeBytes - projection.afterBytes)
          ) {
            throw new Error("Protected Research quota projection is invalid.");
          }
          const facts: MemberCommittedBytes = {
            kind: "research-member-storage-v1",
            memberId: authority.profileId,
            laneId: lane,
            beforeBytes: projection.beforeBytes,
            afterBytes: projection.afterBytes,
          };
          if (deletionLedger) {
            if (projection.afterBytes !== 0) {
              throw new Error("Protected Research removal cannot retain or grow an envelope.");
            }
            projections.push({
              facts,
              settled: false,
              settle: () => {
                if (projection.beforeBytes > 0) {
                  input.retireStoredData([
                    entry(authority.profileId, lane, projection.beforeBytes),
                  ]);
                }
              },
              // Shrinking erasure reserves no growth. Only the native receipt refunds bytes.
              release() {},
            });
            return;
          }
          if (projection.afterBytes === 0) {
            throw new Error("Native envelope erasure requires member removal admission.");
          }
          const current = entry(authority.profileId, lane, projection.afterBytes);
          const previous = entry(authority.profileId, lane, projection.beforeBytes);
          let reservation: { settle(): void; release(): void };
          if (projection.beforeBytes > 0) {
            const held = storage.reserveStoredDataReplacement({ previous, current });
            reservation = {
              settle: () => held.settle(current),
              release: () => held.release(previous),
            };
          } else {
            const held = storage.reserveStoredData(current.bytes);
            reservation = {
              settle: () => held.settle({ created: true, entries: [current] }),
              release: () => held.release(),
            };
          }
          projections.push({
            facts,
            settled: false,
            settle: reservation.settle,
            release: reservation.release,
          });
        },
        committed: settle,
        settled(commands: readonly MemberNativeSettlement[]) {
          const uncertain = commands.filter(
            ({ operation: settlement, native, committed, writeRequested }) =>
              (committed &&
                !projections.some(
                  (projected) => projected.settled && isDeepStrictEqual(projected.facts, committed),
                )) ||
              !(
                settlement.kind === "not-entered" ||
                (settlement.kind === "completed" && !writeRequested) ||
                (settlement.kind === "completed" && native?.kind === "completed") ||
                (committed &&
                  (settlement.kind !== "unknown" ||
                    settlement.nativeStopped ||
                    native?.kind === "completed"))
              ),
          );
          if (!uncertain.length) {
            return;
          }
          handedOff = true;
          let remaining = uncertain.length;
          for (const command of uncertain) {
            input.retainUncertainCommit({
              admission: command.admission,
              retained: command.retained,
              verifyReceipt: (facts) =>
                projections.some((projected) => isDeepStrictEqual(projected.facts, facts)),
              settleStorage: () => {
                const facts = command.admission.committed?.facts;
                const projected = projections.find((candidate) =>
                  isDeepStrictEqual(candidate.facts, facts),
                );
                if (!projected) {
                  throw new Error("Protected Research recovery has no matching projection.");
                }
                settle(projected.facts);
              },
              // Refund only after all native commands in this invocation prove settlement.
              releaseStorage() {},
              lease: {
                wait: (signal) => lease.wait(signal),
                release() {
                  remaining--;
                  if (remaining === 0) {
                    for (const projected of projections) {
                      if (!projected.settled) {
                        projected.release();
                      }
                    }
                    storage?.release();
                    lease.release();
                  }
                },
              },
            });
          }
          throw new SqliteWorkerError(
            "Protected Research requires native reconciliation",
            "outcome-unknown",
          );
        },
      };
      try {
        await lease.wait();
        await authority.revalidate();
        assertAdmission();
        storage = await input.admit(authority, deletionLedger ? "delete" : "stored-data");
        await authority.revalidate();
        assertAdmission();
        return await operation(assertAdmission, admission, retirement);
      } finally {
        if (!handedOff) {
          for (const projected of projections) {
            if (!projected.settled) {
              projected.release();
            }
          }
          storage?.release();
          lease.release();
        }
        enrollment.finish(handedOff ? "recovery-required" : "settled");
      }
    },
    async retire(profileId: string) {
      assertCurrent();
      retiredProfiles.add(profileId);
      const owned = (["member", "isolated"] as const).map((lane) =>
        slots.get(JSON.stringify([profileId, lane])),
      );
      for (const selected of owned) {
        if (selected) {
          selected.retired = true;
        }
      }
      await Promise.all(owned.map((selected) => selected?.ledger.close()));
    },
    async eraseMember(authority: Authority) {
      await authority.revalidate();
      authority.assertCurrent();
      const lease = protectedAutomationStorageLeases.reserve([
        JSON.stringify([
          context.admission.databasePath,
          "research-retirement",
          authority.profileId,
        ]),
      ]);
      if (!lease) {
        throw new SqliteWorkerError("Protected Research removal could not be reserved", "closed");
      }
      try {
        await lease.wait();
        await authority.revalidate();
        authority.assertCurrent();
        await owner.retire(authority.profileId);
        for (const lane of ["member", "isolated"] as const) {
          const ledger = memberLedger(
            context,
            input.stateDir,
            authority.profileId,
            lane,
            authority.assertCurrent,
          );
          try {
            await owner.mutate(
              authority,
              lane,
              async (assertAdmission, admission, retirement) => {
                if ((await ledger.storedBytes(assertAdmission, true)) === 0) {
                  return;
                }
                await ledger.run(
                  (scope) => scope.execute({ type: "hostRetireMember", input: undefined }),
                  assertAdmission,
                  true,
                  admission,
                  retirement,
                );
              },
              async () => {
                await authority.revalidate();
                authority.assertCurrent();
              },
              ledger,
            );
          } finally {
            await ledger.close();
          }
          await authority.revalidate();
          assertCurrent();
          authority.assertCurrent();
          const filename = protectedResearchDatabasePath(input.stateDir, authority.profileId, lane);
          for (const suffix of ["-wal", "-shm", ""]) {
            await authority.revalidate();
            assertCurrent();
            authority.assertCurrent();
            await rm(`${filename}${suffix}`, { force: true });
          }
        }
      } finally {
        lease.release();
      }
    },
    async close() {
      closed = true;
      await Promise.all([...slots.values()].map((selected) => selected.ledger.close()));
    },
  };
  return owner;
}
