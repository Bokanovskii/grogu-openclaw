import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ProtectedAutomationCreateRequest,
  ProtectedTopicCheckConflict,
  ProtectedTopicChecker,
} from "../../packages/gateway-protocol/src/protected-automation.js";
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
import { sanitizeModelSpecialTokens } from "../../src/security/external-content.js";
import type { KeyedFifoLease } from "../../src/shared/keyed-fifo-lease.js";
import { truncateUtf16WithEllipsis } from "../../src/shared/text-truncate.js";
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
  TopicActivityKey,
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

export function checkedTopicPrompt(
  assigned: readonly Pick<
    LedgerOperations["memberCheckTopics"]["output"][number],
    "id" | "title" | "brief" | "revision" | "due" | "nextDueAtMs"
  >[],
  wrap: (text: string) => string,
  dueAtMs?: number,
) {
  const topics = dueAtMs === undefined ? assigned : assigned.filter((topic) => topic.due);
  let earliest = Infinity;
  if (dueAtMs !== undefined) {
    for (const { due, nextDueAtMs } of assigned) {
      if (!due && nextDueAtMs != null && nextDueAtMs > dueAtMs) {
        earliest = Math.min(earliest, nextDueAtMs);
      }
    }
  }
  const next = Number.isFinite(earliest)
    ? ` Next assigned topic due at ${new Date(earliest).toISOString()}.`
    : "";
  if (!topics.length) {
    return { text: next ? `\n\n${next.trimStart()}` : "", overflow: false, revisions: [] };
  }
  // Leave room in the native turn for instructions, notes and tools, even after JSON escaping.
  const sectionChars = 20_000;
  const rows: string[] = [];
  let chars = 0;
  for (const { id, title, revision } of topics) {
    const row = sanitizeModelSpecialTokens(
      JSON.stringify({ id, title, expectedRevision: revision }),
    );
    chars += row.length + 1;
    if (chars > sectionChars) {
      chars -= row.length + 1;
      break;
    }
    rows.push(row);
  }
  const overflow = rows.length !== topics.length;
  let remainingBriefChars = Math.min(12_000, sectionChars - chars);
  let needsLookup = false;
  for (const [index, row] of rows.entries()) {
    const { id, title, brief, revision } = topics[index]!;
    if (!brief) {
      continue;
    }
    const preview = truncateUtf16WithEllipsis(brief, 600);
    const expanded = sanitizeModelSpecialTokens(
      JSON.stringify({ id, title, expectedRevision: revision, brief: preview }),
    );
    const addedChars = expanded.length - row.length;
    if (addedChars > remainingBriefChars) {
      needsLookup = true;
      continue;
    }
    rows[index] = expanded;
    remainingBriefChars -= addedChars;
    needsLookup ||= preview !== brief;
  }
  const lookup = overflow
    ? dueAtMs === undefined
      ? ` Showing ${rows.length} of ${topics.length}. Use research_topics list for all assigned topics.`
      : ` Showing the ${rows.length} oldest of ${topics.length} due topics.`
    : "";
  const fullLookup =
    overflow || needsLookup
      ? " If a needed detail is missing, use research_topics lookup by id; use full:true for older details."
      : "";
  return {
    text: `\n\n${dueAtMs === undefined ? "Assigned Research topics" : "Due assigned Research topics"}:${next}${lookup}${fullLookup}\n${wrap(rows.join("\n"))}`,
    overflow,
    revisions: topics.slice(0, rows.length).map(({ id, revision }) => [id, revision] as const),
  };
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
  checkers: ReadonlyMap<string, ProtectedTopicChecker>,
) {
  const { limit = 50, cursor } = input;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new ProtectedError(400, "invalid_request", "Topic pages contain 1 to 50 entries.");
  }
  await authority.revalidate();
  authority.assertCurrent();
  const cursorContext = JSON.stringify(["protected-research-topics-v2", authority.profileId]);
  let position: (TopicActivityKey & { lane: ProtectedTopicOutcomeLane }) | undefined;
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
        value.version !== 2 ||
        (value.lane !== "member" && value.lane !== "isolated") ||
        typeof value.id !== "string" ||
        (value.lastFindingAtMs !== null && !validActivityTime(value.lastFindingAtMs)) ||
        (value.lastCheckedAtMs !== null && !validActivityTime(value.lastCheckedAtMs)) ||
        !validActivityTime(value.createdAtMs)
      ) {
        throw new Error("Invalid cursor position.");
      }
      parseRequest({ action: "list", limit: 1, after: value.id });
      position = {
        lane: value.lane,
        id: value.id,
        lastFindingAtMs: value.lastFindingAtMs,
        lastCheckedAtMs: value.lastCheckedAtMs,
        createdAtMs: value.createdAtMs,
      };
    } catch {
      throw new ProtectedError(
        400,
        "invalid_cursor",
        "This topic cursor is not valid for this member.",
      );
    }
  }
  const context = captureProtectedStateWorkerContext(stateDir);
  const lanes = ["member", "isolated"] as const;
  const pages = await Promise.all(
    lanes.map(async (lane) => {
      authority.assertCurrent();
      const ledger = memberLedger(
        context,
        stateDir,
        authority.profileId,
        lane,
        authority.assertCurrent,
      );
      try {
        return await ledger.listTopics(
          {
            limit,
            activity: {
              after: position,
              ...(position?.lane === "member" && lane === "isolated" && { includeEqual: true }),
            },
          },
          authority.assertCurrent,
        );
      } finally {
        await ledger.close();
      }
    }),
  );
  await authority.revalidate();
  authority.assertCurrent();
  const candidates = pages
    .flatMap((page, index) =>
      page.topics.flatMap(({ status, shortTitle, checkerId, ...topic }) =>
        status === "expired"
          ? []
          : [
              {
                ...topic,
                ...(shortTitle && { shortTitle }),
                status,
                checkedBy: checkerId ? (checkers.get(checkerId) ?? null) : null,
                lane: lanes[index]!,
                revision: String(topic.revision),
              },
            ],
      ),
    )
    .toSorted(
      (a, b) =>
        (b.lastFindingAtMs ?? -1) - (a.lastFindingAtMs ?? -1) ||
        (b.lastCheckedAtMs ?? -1) - (a.lastCheckedAtMs ?? -1) ||
        b.createdAtMs - a.createdAtMs ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) ||
        (a.lane === b.lane ? 0 : a.lane === "member" ? -1 : 1),
    );
  const topics: ProtectedResearchTopic[] = candidates.slice(0, limit);
  const last = candidates[limit - 1];
  if (!last || (candidates.length <= limit && !pages.some((page) => page.nextCursor))) {
    return { topics };
  }
  const { lane, id, lastFindingAtMs, lastCheckedAtMs, createdAtMs } = last;
  const nextCursor = encryption
    .encryptText(
      JSON.stringify({ version: 2, lane, id, lastFindingAtMs, lastCheckedAtMs, createdAtMs }),
      cursorContext,
    )
    .toString("base64url");
  return { topics, nextCursor };
}

function validActivityTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Member-safe detail of one open topic; session keys and private delivery state stay native. */
export async function readProtectedResearchTopic(
  stateDir: string,
  input: {
    id: string;
    lane: ProtectedTopicOutcomeLane;
    expiry?: boolean;
    checkers: ReadonlyMap<string, ProtectedTopicChecker>;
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
  let history: Pick<ProtectedResearchTopicDetail, "history" | "learnedFetchFlow"> = {};
  if (input.history) {
    const { readChatName } = input.history;
    const names = new Map<string, string | undefined>();
    for (const { source } of record.observations) {
      if (source.kind === "chat" && !names.has(source.sessionId)) {
        await authority.revalidate();
        names.set(source.sessionId, (await readChatName(source.sessionId))?.trim().slice(0, 160));
      }
    }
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
      // Stored observations may exceed the member detail contract's 1,000-character history text.
      history: record.observations.map(({ source, atMs, text }) => ({
        atMs,
        text: truncateUtf16WithEllipsis(text, 1_000),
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
    checkedBy: record.checkerId ? (input.checkers.get(record.checkerId) ?? null) : null,
    title: record.title,
    ...(record.shortTitle && { shortTitle: record.shortTitle }),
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
  parseRequest({ action: "lookup", id: topicId });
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
    if (outcome?.outcome === "closed-by-member" && outcome.id !== operationId) {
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
        if (outcome?.outcome === "evidence-completed") {
          return;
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
    async readOfferTopic(
      authority: Authority,
      selection: { automationId: string; runId: string; postId: string },
    ) {
      await authority.revalidate();
      const ledger = slot(authority.profileId, "member").ledger;
      const {
        operations: [offer],
      } = await ledger.run(
        (scope) =>
          scope.execute({
            type: "memberPublications",
            input: {
              automationId: selection.automationId,
              runId: selection.runId,
              includeConfirmed: true,
              activeOfferAtMs: Date.now(),
              limit: 1,
            },
          }),
        authority.assertCurrent,
        false,
      );
      if (!offer?.topicId || !offer.receiptJson) {
        return undefined;
      }
      const receipt: unknown = JSON.parse(offer.receiptJson);
      if (!isRecord(receipt) || receipt.messageId !== selection.postId) {
        return undefined;
      }
      return offer.topicId;
    },
    checkTopics(authority: Authority, query: LedgerOperations["memberCheckTopics"]["input"]) {
      return slot(authority.profileId, "member").ledger.checkTopics(query, authority.assertCurrent);
    },
    async planCheckTopics(
      authority: Authority,
      selection: {
        checkerId?: string;
        topicIds: readonly string[];
        topicMoves?: ProtectedAutomationCreateRequest["topicMoves"];
        readCheckers: () => Promise<ReadonlyMap<string, ProtectedTopicChecker>>;
      },
    ) {
      const rows = new Map(
        (await owner.checkTopics(authority, {})).map((topic) => [topic.id, topic]),
      );
      const checkers = await selection.readCheckers();
      await authority.revalidate();
      authority.assertCurrent();
      const confirmed = new Map(
        selection.topicMoves?.map(({ topicId, fromId }) => [topicId, fromId]),
      );
      const conflicts: ProtectedTopicCheckConflict[] = [];
      const topics = selection.topicIds.map((id) => {
        const current = rows.get(id);
        if (!current) {
          throw new ProtectedError(422, "topic_unavailable", "Select an active member topic.");
        }
        const { checkerId, createdAtMs } = current;
        const checkedBy = checkerId ? checkers.get(checkerId) : undefined;
        if (checkedBy && checkerId !== selection.checkerId && confirmed.get(id) !== checkerId) {
          conflicts.push({ topicId: id, checkedBy });
        }
        return { id, checkerId, createdAtMs };
      });
      return { topics, conflicts };
    },
    setCheckTopics(
      authority: Authority,
      replacement: LedgerOperations["hostSetCheckTopics"]["input"],
    ) {
      return owner.mutate(authority, "member", (assertAdmission, admission) =>
        slot(authority.profileId, "member").ledger.setCheckTopics(
          replacement,
          assertAdmission,
          admission,
        ),
      );
    },
    async retainCompletion(
      authority: ProtectedTopicOutcomeAuthority,
      lane: ProtectedTopicOutcomeLane,
      topic: TopicRecord,
      reason: string,
    ) {
      const topicId = topic.id;
      // A previous attempt may have saved History before losing the ledger commit.
      const previous = await getProtectedTopicClosure(input.stateDir, { topicId, lane }, authority);
      if (
        previous?.outcome === "evidence-completed" &&
        previous.completedAtMs >= topic.createdAtMs
      ) {
        return;
      }
      const id = protectedConversationId(
        authority.profileId,
        JSON.stringify(["research-completion", lane, topicId, topic.createdAtMs]),
      );
      const outcome: ProtectedTopicOutcome = {
        id,
        topicId,
        title: topic.title,
        outcome: "evidence-completed",
        summary: reason,
        completedAtMs: Date.now(),
      };
      const retained = await writeProtectedTopicOutcome(
        input.stateDir,
        { profileId: authority.profileId, lane, operationId: id, outcome },
        authority,
      );
      if (retained.status !== "created" && retained.status !== "duplicate") {
        throw new ProtectedError(
          409,
          "request_conflict",
          "Research History changed before completion.",
        );
      }
    },
    async endAutomationTopics(
      authority: Authority,
      automation: { id: string; endingTopicIds: readonly string[] },
    ) {
      if (!automation.endingTopicIds.length) {
        return;
      }
      const ledger = owner.ledger(authority, "member");
      for (const id of automation.endingTopicIds) {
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
                input: { request: { action: "lookup", id }, now: Date.now() },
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
                    updates: [
                      { id, expectedRevision: topic.revision, changes: { expiresAtMs: now } },
                    ],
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
    async countDueMemberTopics(
      authority: Authority,
      enabledCheckerIds?: () => Promise<string[]>,
    ): Promise<number> {
      const ledger = owner.ledger(authority, "member");
      const linked = new Map<string, string[]>();
      let after: string | undefined;
      do {
        await authority.revalidate();
        const page = await ledger.listTopics(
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
        const current = await listOwnedProtectedAutomationStorageRecords(input.stateDir, authority);
        const byId = new Map(current.map((automation) => [automation.id, automation]));
        for (const [id, endingTopicIds] of linked) {
          const automation = byId.get(id);
          if (!automation || automation.completedAtMs !== undefined) {
            await owner.endAutomationTopics(authority, { id, endingTopicIds });
          }
        }
      }
      const now = Date.now();
      const checkers = await enabledCheckerIds?.();
      await authority.revalidate();
      authority.assertCurrent();
      const due = await ledger.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: {
              request: { action: "due", limit: 10 },
              now,
              enabledCheckerIds: checkers,
              includeDueCount: true,
            },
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
        await owner.mutate(authority, "member", (assertAdmission, admission) =>
          ledger.run(
            (scope) =>
              scope.execute({
                type: "request",
                input: {
                  request: {
                    action: "record_check",
                    operationId: `natural-expiry:${expiresAtMs}:${revision}`,
                    updates: [{ id, expectedRevision: revision }],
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
      if (!actionable) {
        return 0;
      }
      if (typeof due.dueCount !== "number" || due.dueCount < 1) {
        throw new Error("The native Research due queue returned an invalid count.");
      }
      return due.dueCount;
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
      result: { automationId: string | null; runId: string },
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
      const assertResultCurrent = () => {
        assertCurrent();
        authority.assertCurrent();
      };
      try {
        if (!(await hold.wait())) {
          throw new SqliteWorkerError(
            "Protected Research publication drain was interrupted",
            "closed",
          );
        }
        for (const lane of researchLanes) {
          for await (const publication of owner.publications(authority, lane, {
            runId: result.runId,
            ...(result.automationId !== null && { automationId: result.automationId }),
            recoveryOnly: true,
          })) {
            if (publication.automationId !== result.automationId || publication.resultId !== null) {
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
                      input: result,
                    }),
                  () => {
                    assertResultCurrent();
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
                "The pending Research publication could not be discarded.",
              );
            }
            break;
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
          topic?: Pick<TopicRecord, "title" | "shortTitle">,
          researchTopicRetired?: boolean,
        ): Promise<CompletionReceipt>;
      },
      bindUncommitted = true,
    ) {
      let pendingReason: string | undefined;
      let pendingMainReason: string | undefined;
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
                      if (
                        selected.closure?.operationId != null ||
                        (!selected.topic && !selected.closure)
                      ) {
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
                    let topic: Pick<TopicRecord, "title" | "shortTitle"> | undefined;
                    let researchTopicRetired = false;
                    if (current.topicId !== null) {
                      const selected = await scope.execute({
                        type: "memberTopic",
                        input: { id: current.topicId },
                      });
                      if (
                        selected.closure?.operationId != null ||
                        (!selected.topic && !selected.closure)
                      ) {
                        return;
                      }
                      const currentTopic = selected.topic
                        ? await scope.execute({
                            type: "publication",
                            input: {
                              id: current.topicId,
                              expectedRevision: selected.topic.revision,
                            },
                          })
                        : undefined;
                      if (
                        currentTopic?.status === "expired" ||
                        (currentTopic?.status === "active" &&
                          currentTopic.expiresAtMs !== null &&
                          currentTopic.expiresAtMs <= Date.now()) ||
                        (currentTopic && currentTopic.createdAtMs !== current.topicCreatedAtMs) ||
                        (currentTopic &&
                          current.kind === "session" &&
                          !currentTopic.sessionRefs.some(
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
                      topic = currentTopic;
                      if (!topic) {
                        researchTopicRetired = true;
                        const outcome = await getProtectedTopicClosure(
                          input.stateDir,
                          { topicId: current.topicId, lane },
                          { ...authority, assertCurrent: assertAdmission },
                        );
                        topic = outcome && { title: outcome.title, shortTitle: null };
                      }
                    }
                    await authority.revalidate();
                    assertAdmission();
                    const receipt = await publicationBoundary.deliver(
                      current,
                      assertAdmission,
                      topic,
                      researchTopicRetired,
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
            pendingReason ??= error.code;
            if (publication.kind === "main") {
              pendingMainReason ??= error.code;
            }
          }
        }
        const last = page.operations.at(-1);
        after =
          page.hasMore && last
            ? { createdAtMs: last.createdAtMs, operationId: last.operationId }
            : undefined;
      } while (after);
      return { pending: pendingReason !== undefined, pendingReason, pendingMainReason };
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
