import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import {
  openSqliteWorkerStore,
  runSqliteWorkerStoreWrite,
  type SqliteWorkerStore,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDelivery } from "../../grogu/plugins/research-topics/delivery.js";
import plugin from "../../grogu/plugins/research-topics/index.js";
import {
  ResearchLedger,
  type ResearchMemberBinding,
} from "../../grogu/plugins/research-topics/ledger.js";
import {
  describeInvalidRequest,
  parseRequest,
  toolSchema,
  type LedgerOperations,
  type TopicObservationSource,
} from "../../grogu/plugins/research-topics/schema.js";
import { convertResponsesToolPayload } from "../../packages/ai/src/providers/openai-responses-tools.js";
import { validateToolArguments } from "../../packages/llm-core/src/validation.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const stores: SqliteWorkerStore<LedgerOperations>[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
});
const START = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const firstSession = { sessionKey: "agent:grogu:chat:first", sessionId: "first-incarnation" };
const secondSession = { sessionKey: "agent:grogu:chat:second", sessionId: "second-incarnation" };
const mainSession = { sessionKey: "agent:grogu:main", sessionId: "main-incarnation" };
const workerModule = new URL(
  "../../grogu/plugins/research-topics/store.worker.ts",
  import.meta.url,
);
const directory = () => directories.make("research-ledger-", process.cwd());

async function open(databasePath = path.join(directory(), "ledger.sqlite"), caller = firstSession) {
  const store = await openSqliteWorkerStore<LedgerOperations>({
    databasePath,
    moduleUrl: workerModule,
    input: {},
  });
  stores.push(store);
  let now = START;
  return {
    databasePath,
    at: (time: number) => {
      now = time;
    },
    run: async (value: unknown, observationSource?: TopicObservationSource) => {
      const request = parseRequest(value);
      return runSqliteWorkerStoreWrite(
        store,
        (scope) =>
          scope.execute({
            type: "request",
            input: { request, now, caller, mainSession, observationSource },
          }),
        () => {},
        [databasePath],
      );
    },
  };
}

function stringField(value: unknown, key: string): string {
  if (!value || typeof value !== "object" || !(key in value)) {
    throw new Error(`Expected result field: ${key}`);
  }
  const field: unknown = Reflect.get(value, key);
  if (typeof field !== "string") {
    throw new Error(`Expected string result field: ${key}`);
  }
  return field;
}

function createV1(databasePath: string, now: number, activeLease = false) {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE topics (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, why TEXT NOT NULL,
        priority TEXT NOT NULL, status TEXT NOT NULL, cadenceMinutes INTEGER,
        origin TEXT NOT NULL, notifyBar TEXT NOT NULL, notes TEXT NOT NULL,
        findingsRef TEXT NOT NULL, revision INTEGER NOT NULL,
        createdAtMs INTEGER NOT NULL, updatedAtMs INTEGER NOT NULL,
        lastCheckedAtMs INTEGER, nextDueAtMs INTEGER, lastNotifiedAtMs INTEGER,
        leaseId TEXT, leaseUntilMs INTEGER, pendingDue INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX topics_due ON topics(status, nextDueAtMs);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY, minimumIntervalMinutes INTEGER NOT NULL,
        lastAttemptedAtMs INTEGER, lastFetchedAtMs INTEGER, lastStatus TEXT,
        backoffUntilMs INTEGER, leaseId TEXT, leaseUntilMs INTEGER, revision INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE topic_sources (
        topicId TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        sourceId TEXT NOT NULL REFERENCES sources(id), PRIMARY KEY(topicId, sourceId)
      ) STRICT;
      CREATE INDEX topic_sources_source ON topic_sources(sourceId);
      PRAGMA user_version=1;
    `);
    db.prepare("INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "provider",
      30,
      now,
      now - MINUTE,
      "throttled",
      now + 10 * MINUTE,
      "source-reservation",
      now + 60 * MINUTE,
      4,
    );
    for (const [id, status, cadence] of [
      ["active", "active", 360],
      ["paused", "paused", null],
      ["done", "done", 360],
      ["archive", "archived", 360],
    ] as const) {
      db.prepare(
        "INSERT INTO topics VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        id,
        `${id} topic`,
        "Existing why",
        "low",
        status,
        cadence,
        "noticed",
        "Only useful news",
        "Known current fact",
        "private:artifact",
        7,
        now - 10 * MINUTE,
        now - MINUTE,
        now - MINUTE,
        now + 360 * MINUTE,
        now - 2 * MINUTE,
        activeLease ? "active-reservation" : null,
        activeLease ? now + 30 * MINUTE : null,
        0,
      );
      db.prepare("INSERT INTO topic_sources VALUES (?, ?)").run(id, "provider");
    }
  } finally {
    db.close();
  }
}

function memberToolFixture() {
  const root = directory();
  const registered = vi.fn<OpenClawPluginApi["registerTool"]>();
  const services = vi.fn<OpenClawPluginApi["registerService"]>();
  const runtimeSource = fileURLToPath(
    new URL("../../grogu/plugins/research-topics/index.ts", import.meta.url),
  );
  const api = createTestPluginApi({
    id: "research-topics",
    runtimeSource,
    pluginConfig: {
      ledgerMode: "member",
      delivery: { agentId: "grogu", channel: "telegram", target: "telegram:synthetic-owner" },
    },
    registerTool: registered,
    registerService: services,
  });
  plugin.register?.(api);
  const factory = registered.mock.calls[0]?.[0];
  if (
    !factory ||
    typeof factory !== "object" ||
    !("contextVersion" in factory) ||
    factory.contextVersion !== 2
  ) {
    throw new Error("Expected an authority-bound tool factory");
  }
  const delivery = createDelivery(api);
  const cleanup = services.mock.calls[0]?.[0].stop;
  if (!delivery || !cleanup) {
    throw new Error("Expected delivery and plugin cleanup");
  }
  let active = true;
  let quotaAvailable = true;
  const stateDir = path.join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const keyPath = path.join(root, "storage-key");
  writeFileSync(keyPath, Buffer.alloc(32, 61), { mode: 0o600 });
  const memberLedger = (memberId: string) =>
    new ResearchLedger(path.join(stateDir, memberId, "ledger.sqlite"), runtimeSource, {
      mode: "member",
      memberId,
      laneId: "member",
      workerContext: {
        version: 1,
        stateContext: {
          environment: {
            OPENCLAW_STATE_DIR: stateDir,
            OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
          },
        },
        assertCurrent: () => {},
      },
    });
  const first = memberLedger("first");
  const second = memberLedger("second");
  const withMutationAdmission: ResearchMemberBinding["withMutationAdmission"] = async (run) => {
    const assertAdmission = () => {
      if (!quotaAvailable) {
        throw new Error("Member storage full");
      }
    };
    return await run(
      assertAdmission,
      { admit: assertAdmission, committed() {}, settled() {} },
      async () => {},
    );
  };
  const make = (
    ledger: ResearchLedger,
    options: {
      delivery?: ResearchMemberBinding["delivery"];
      conversation?: typeof firstSession;
      execution?: typeof firstSession;
      producer?: true;
      observationSource?: TopicObservationSource;
      retainCompletion?: ResearchMemberBinding["retainCompletion"];
    } = { delivery, conversation: firstSession },
  ) =>
    factory.create({
      ...(options.execution ?? firstSession),
      assertInvocationCurrent: () => {},
      toolRuntimeBindings: {
        "research-topics": {
          ledger,
          ...(options.delivery ? { delivery: options.delivery } : {}),
          ...(options.conversation ? { conversation: options.conversation } : {}),
          ...(options.producer ? { producer: true, changeTopicFollow: () => false } : {}),
          ...(options.observationSource ? { observationSource: options.observationSource } : {}),
          ...(options.retainCompletion ? { retainCompletion: options.retainCompletion } : {}),
          assertCurrent: () => {
            if (!active) {
              throw new Error("Member revoked");
            }
          },
          withMutationAdmission,
        },
      },
    });
  return {
    first,
    second,
    factory,
    stateDir,
    make,
    delivery,
    revoke: () => {
      active = false;
    },
    renew: () => {
      active = true;
    },
    exhaustQuota: () => {
      quotaAvailable = false;
    },
    close: async () => {
      await first.close();
      await second.close();
      await cleanup({
        config: {},
        stateDir: root,
        logger: api.logger,
        scheduler: createTestPluginServiceScheduler(),
      });
    },
  };
}

describe("research_topics v2", () => {
  it("isolates bound member ledgers and refuses missing, revoked, or quota-denied access", async () => {
    const { first, second, factory, stateDir, make, delivery, revoke, renew, exhaustQuota, close } =
      memberToolFixture();
    const one = make(first, { conversation: firstSession, execution: secondSession });
    const two = make(second);
    if (!one || Array.isArray(one) || !two || Array.isArray(two)) {
      throw new Error("Expected member research tools");
    }
    try {
      const producer = make(first, { producer: true });
      if (!producer || Array.isArray(producer)) {
        throw new Error("Expected producer research tool");
      }
      await expect(producer.execute("due", { action: "due", limit: 50 })).rejects.toThrow(
        "Leave Research delivery, retirement, and due-queue selection to managed Research.",
      );
      expect(one.description).toMatch(/sessions_send[^.]*exactly one topic ID/);
      const update = { action: "update", updates: [{ id: "private", expectedRevision: 1 }] };
      expect(
        Check(one.parameters, {
          ...update,
          updates: [{ ...update.updates[0], changes: { expiresAtMs: START + MINUTE } }],
        }),
      ).toBe(true);
      expect(
        Check(one.parameters, {
          ...update,
          updates: [{ ...update.updates[0], changes: {}, expiresAtMs: START + MINUTE }],
        }),
      ).toBe(false);
      expect(one.description).not.toContain("deliveryContextId");
      expect(one.description).not.toContain("contextId");
      expect(one.description).toMatch(/stage permitted posts before complete/u);
      expect(one.description).not.toContain("message tool");
      expect(one.description).not.toContain("then the normal message tool");
      expect(one.description).not.toContain("notify_main sends a text candidate");
      expect(factory.create({ ...firstSession, assertInvocationCurrent: () => {} })).toBeNull();
      expect(
        (await one.execute("add", { action: "add", id: "private", title: "Private topic" }))
          .details,
      ).toMatchObject({ sessionRefs: [firstSession] });
      await expect(
        one.execute("foreign-link", {
          action: "add",
          id: "foreign",
          title: "Foreign conversation",
          sessionRefs: [secondSession],
        }),
      ).rejects.toThrow("New session references must match the current conversation.");
      await expect(
        one.execute("unsupported-completion", {
          action: "complete",
          id: "private",
          expectedRevision: 1,
          reason: "Answered",
        }),
      ).rejects.toThrow("Research delivery is not available");
      expect(
        (await one.execute("unchanged", { action: "lookup", id: "private" })).details,
      ).toMatchObject({ status: "active", revision: 1 });
      const detached = make(first, { execution: secondSession });
      if (!detached || Array.isArray(detached)) {
        throw new Error("Expected a research tool with no conversation destination");
      }
      expect(
        (
          await detached.execute("detached", {
            action: "add",
            id: "detached",
            title: "No originating conversation",
          })
        ).details,
      ).toMatchObject({ sessionRefs: [] });
      await expect(
        detached.execute("no-link", { action: "link_session", id: "private" }),
      ).rejects.toThrow("link_session needs a conversation session");
      expect((await two.execute("list", { action: "list" })).details).toMatchObject({ topics: [] });
      expect(
        (await two.execute("lookup-empty", { action: "lookup", queries: ["Nothing"] })).details,
      ).toEqual({ topics: [], results: [{ matches: [] }] });
      expect((await two.execute("due-empty", { action: "due" })).details).toEqual({ topics: [] });
      expect((await two.execute("sources-empty", { action: "source_list" })).details).toEqual({
        sources: [],
        nextCursor: null,
      });
      await expect(
        two.execute("get-empty", { action: "lookup", id: "private" }),
      ).rejects.toMatchObject({
        code: "research-check:missingTopic",
        message: "Unknown research topic. Use lookup to find its id.",
      });
      expect(existsSync(path.join(stateDir, "second", "ledger.sqlite"))).toBe(false);
      const retainCompletion = vi.fn(async () => {});
      const inboxTool = make(second, {
        conversation: firstSession,
        retainCompletion,
        delivery: {
          ...delivery,
          authorize: () => {},
          isMain: () => true,
          mainSession: async () => firstSession,
          recoverReceipt: async () => ({
            ...firstSession,
            kind: "owner_inbox",
            messageId: "synthetic-inbox-entry",
            completedAtMs: Date.now(),
          }),
        },
      });
      if (!inboxTool || Array.isArray(inboxTool)) {
        throw new Error("Expected an inbox-bound research tool");
      }
      await inboxTool.execute("add", {
        action: "add",
        id: "inbox-topic",
        title: "Inbox topic",
        completionRule: "Find an answer",
        origin: "automation",
        sessionRefs: [],
      });
      expect(
        (await two.execute("read-after-create", { action: "lookup", id: "inbox-topic" })).details,
      ).toMatchObject({ id: "inbox-topic", status: "active" });
      expect(
        (
          await inboxTool.execute("complete", {
            action: "complete",
            id: "inbox-topic",
            expectedRevision: 1,
            reason: "Answered",
          })
        ).details,
      ).toEqual({ id: "inbox-topic", deleted: true });
      expect(retainCompletion).toHaveBeenCalledOnce();
      const hostOwned = {
        id: "inbox-topic",
        expectedRevision: 2,
        completionId: "synthetic-completion",
      };
      for (const request of [
        { action: "prepare_text", ...hostOwned, ownerText: "Answered" },
        { action: "confirm_completion", ...hostOwned },
        { action: "finalize", ...hostOwned },
      ]) {
        await expect(inboxTool.execute(request.action, request)).rejects.toThrow(
          "Member receipts and topic retirement are owned by the host.",
        );
      }
      exhaustQuota();
      await expect(
        one.execute("denied", { action: "add", id: "extra", title: "Over quota" }),
      ).rejects.toThrow("Member storage full");
      revoke();
      await expect(one.execute("revoked", { action: "list" })).rejects.toThrow("Member revoked");
      await first.close();
      renew();
      await expect(one.execute("closed", { action: "list" })).rejects.toThrow("ledger stopped");
    } finally {
      await close();
    }
  });

  it("finds member topics from ordinary word forms and recent findings, in relevance order", async () => {
    const { first, make, close } = memberToolFixture();
    const tool = make(first);
    if (!tool || Array.isArray(tool)) {
      throw new Error("Expected a member research tool");
    }
    try {
      for (const topic of [
        { id: "flight", title: "Flight options", completionRule: "Pick a route" },
        { id: "museum", title: "Book a museum", completionRule: "Confirm the reservation" },
        { id: "title-match", title: "Lantern inventory" },
        { id: "alias-match", title: "Equipment check", aliases: ["lantern"] },
        { id: "body-match", title: "Workshop plan", notes: "lantern ".repeat(12) },
      ]) {
        await tool.execute(topic.id, {
          action: "add",
          completionRule: "Finish the inventory",
          ...topic,
        });
      }
      await tool.execute("finding", {
        action: "record_check",
        id: "museum",
        expectedRevision: 1,
        operationId: "finding",
        observation: "The planetarium reopened admissions.",
      });
      const queries = ["flights", "booking", "lantern", "planetarium", "flight"];
      const { details } = await tool.execute("paraphrases", { action: "lookup", queries });
      expect(details).toMatchObject({
        topics: [
          { id: "flight", status: "active", revision: 1, goal: "Pick a route" },
          { id: "museum", status: "active", revision: 1 },
          { id: "title-match" },
          { id: "body-match" },
          { id: "alias-match" },
        ],
        results: [
          { matches: [0] },
          { matches: [1] },
          { matches: [2, 3, 4] },
          { matches: [1] },
          { exact: true, matches: [0] },
        ],
      });
      expect(
        (await tool.execute("observation", { action: "lookup", queries: ["planetarium"] })).details,
      ).toMatchObject({ topics: [{ excerpt: expect.stringContaining("planetarium") }] });
      expect(
        (await tool.execute("exact", { action: "lookup", id: "museum" })).details,
      ).toMatchObject({
        observations: expect.arrayContaining([
          expect.objectContaining({ text: "The planetarium reopened admissions." }),
        ]),
      });
      for (const topic of [
        { id: "ski", title: "Learn to ski" },
        { id: "itinerary", title: "Spring itinerary", brief: "Compare flights to Japan." },
        { id: "bike", title: "Bike price" },
        { id: "turntable", title: "Audio setup", brief: "Compare Vellum turntable price." },
      ]) {
        await tool.execute(topic.id, { action: "add", tags: ["comparison"], ...topic });
      }
      const { details: comparisons } = await tool.execute("comparisons", {
        action: "lookup",
        queries: ["flights to Japan", "Vellum turntable price"],
        category: "comparison",
      });
      expect(comparisons).toMatchObject({
        topics: [{ id: "itinerary" }, { id: "turntable" }, { id: "bike" }],
        results: [{ matches: [0] }, { matches: [1, 2] }],
      });
    } finally {
      await close();
    }
  });

  it("fits a full page of member searches without losing each query's best hit", async () => {
    const { first, make, close } = memberToolFixture();
    const automationId = "synthetic-intake";
    const tool = make(first, {
      producer: true,
      observationSource: { kind: "automation", automationId, runId: "synthetic-run" },
    });
    if (!tool || Array.isArray(tool)) {
      throw new Error("Expected a member research tool");
    }
    try {
      const ids = Array.from({ length: 20 }, (_, i) => `entry-${i}-${"x".repeat(87)}`);
      const queries = ids.map((_, i) => `object${i} common ${"🪴".repeat(200)}`);
      const request = { action: "lookup", status: "active", queries, limit: 50 };
      for (let i = 0; i < 40; i++) {
        const id = ids[i] ?? `other-${i}`;
        await tool.execute(id, {
          action: "add",
          id,
          title: `Object${i} fixtures${'🪴"'.repeat(70)}`,
          notes: `common ${"A shared synthetic detail. ".repeat(55)}`,
          brief: "A synthetic project background. ".repeat(20),
          completionRule: `Confirm the outcome ${'🪴"'.repeat(50)}`,
        });
      }
      const { content } = await tool.execute("page", request);
      const text = content[0]?.type === "text" ? content[0].text : "";
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(6_000);
      const page: {
        topics: { id: string }[];
        results: { matches: number[]; omitted?: number }[];
      } = JSON.parse(text);
      expect(page.results.map(({ matches }) => page.topics[matches[0]!]?.id)).toEqual(ids);
      expect(page.results.some(({ omitted }) => (omitted ?? 0) > 0)).toBe(true);
      expect(page.results.map(({ matches, omitted }) => matches.length + (omitted ?? 0))).toEqual(
        ids.map(() => 40),
      );
      expect(page.results.flatMap(({ matches }) => matches).every((i) => page.topics[i])).toBe(
        true,
      );
      expect(new Set(page.topics.map(({ id }) => id)).size).toBe(page.topics.length);
      const { details } = await tool.execute("scope", {
        action: "lookup",
        automationId,
        status: "active",
        limit: 50,
      });
      expect(details).toMatchObject({
        topics: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))),
      });
    } finally {
      await close();
    }
  });

  it("uses the registered tool, binds links to its caller, shares provider budgets, and rejects revoked callers", async () => {
    const root = directory();
    const registered = vi.fn<OpenClawPluginApi["registerTool"]>();
    const service = vi.fn<OpenClawPluginApi["registerService"]>();
    const api = createTestPluginApi({
      id: "research-topics",
      runtimeSource: fileURLToPath(
        new URL("../../grogu/plugins/research-topics/index.ts", import.meta.url),
      ),
      registerTool: registered,
      registerService: service,
    });
    api.runtime.state = {
      resolveStateDir: () => root,
      openBlobStore: () => {
        throw new Error("Unused");
      },
      openKeyedStore: () => {
        throw new Error("Unused");
      },
      openSyncKeyedStore: () => {
        throw new Error("Unused");
      },
      openChannelIngressQueue: () => {
        throw new Error("Unused");
      },
      openChannelIngressDrain: () => {
        throw new Error("Unused");
      },
    };
    plugin.register?.(api);
    const factory = registered.mock.calls[0]?.[0];
    if (
      !factory ||
      typeof factory !== "object" ||
      !("contextVersion" in factory) ||
      factory.contextVersion !== 2
    ) {
      throw new Error("Expected an authority-bound tool factory");
    }
    let active = true;
    expect(
      factory.create({
        ...firstSession,
        sessionKey: "agent:grogu:dashboard:incognito-private",
        assertInvocationCurrent: () => {},
      }),
    ).toBeNull();
    const tool = factory.create({
      ...firstSession,
      assertInvocationCurrent: () => {
        if (!active) {
          throw new Error("Caller revoked");
        }
      },
    });
    const cleanup = service.mock.calls[0]?.[0].stop;
    if (!tool || Array.isArray(tool) || !cleanup) {
      throw new Error("Expected a research tool and shutdown owner");
    }
    try {
      expect(tool.description).toContain("then the normal message tool");
      await tool.execute("source", {
        action: "source_set",
        id: "shared",
        minimumIntervalMinutes: 30,
      });
      expect(
        (
          await tool.execute("add", {
            action: "add",
            id: "topic",
            title: "Synthetic topic",
            sourceIds: ["shared"],
          })
        ).details,
      ).toMatchObject({ id: "topic", revision: 1, sessionRefs: [firstSession] });
      await expect(
        tool.execute("forge", {
          action: "update",
          updates: [
            { id: "topic", expectedRevision: 1, changes: { sessionRefs: [secondSession] } },
          ],
        }),
      ).rejects.toThrow("New session references must match the current conversation.");
      const link = { action: "link_session", id: "topic" };
      const second = factory.create({ ...secondSession, assertInvocationCurrent: () => {} });
      const scheduled = factory.create({
        sessionKey: "agent:grogu:cron:job-1:run:run-1",
        sessionId: "scheduled-incarnation",
        assertInvocationCurrent: () => {},
      });
      if (!second || Array.isArray(second) || !scheduled || Array.isArray(scheduled)) {
        throw new Error("Expected conversation and scheduled research tools");
      }
      // A conversation cannot name its own incarnation, so the host-supplied caller is the only link it can make.
      for (const callId of ["link", "relink"]) {
        expect((await second.execute(callId, link)).details).toMatchObject({
          revision: 1,
          sessionRefs: [firstSession, secondSession],
        });
      }
      await expect(scheduled.execute("scheduled", link)).rejects.toThrow("cannot link");
      const attempts = await Promise.all([
        tool.execute("first", { action: "source_attempt", id: "shared" }),
        tool.execute("second", { action: "source_attempt", id: "shared" }),
      ]);
      expect(attempts.map((result) => result.details)).toEqual([
        expect.objectContaining({ allowed: true }),
        expect.objectContaining({ allowed: false, reason: "source-cooldown" }),
      ]);
      await tool.execute("settle", {
        action: "source_result",
        id: "shared",
        attemptId: stringField(attempts[0]?.details, "attemptId"),
        outcome: "skipped",
      });
      const check = {
        action: "record_check",
        id: "topic",
        expectedRevision: 1,
        operationId: "unit-1",
      };
      await expect(
        tool.execute("overlong-check", { ...check, observation: "x".repeat(2_001) }),
      ).rejects.toThrow(
        /Summarize only the outcome, the strongest supporting evidence or blocker/u,
      );
      const routine = { ...check, observation: "No change." };
      await tool.execute("check", { ...routine, newInformation: false });
      expect((await tool.execute("check-replay", routine)).details).toMatchObject({
        serviceCount: 1,
        replayed: true,
      });
      active = false;
      await expect(
        tool.execute("forget", {
          action: "forget",
          id: "topic",
          expectedRevision: 1,
        }),
      ).rejects.toThrow("Caller revoked");
      active = true;
      expect((await tool.execute("get", { action: "lookup", id: "topic" })).details).toMatchObject({
        revision: 1,
        serviceCount: 1,
      });
    } finally {
      await cleanup({
        config: {},
        stateDir: root,
        logger: api.logger,
        scheduler: createTestPluginServiceScheduler(),
      });
    }
    await expect(tool.execute("late", { action: "list" })).rejects.toThrow("plugin stopped");
  });

  it("rolls back a caller revoked while waiting on SQLite's writer lock", async () => {
    const databasePath = path.join(directory(), "ledger.sqlite");
    const store = await openSqliteWorkerStore<LedgerOperations>({
      databasePath,
      moduleUrl: workerModule,
      input: {},
    });
    const lock = new DatabaseSync(databasePath);
    lock.exec("BEGIN IMMEDIATE");
    let lockHeld = true;
    let active = true;
    try {
      let notifyDispatched = () => {};
      const dispatched = new Promise<void>((resolve) => {
        notifyDispatched = resolve;
      });
      const write = runSqliteWorkerStoreWrite(
        store,
        (scope) => {
          const dispatchedWrite = scope.execute({
            type: "request",
            input: {
              request: parseRequest({ action: "add", id: "revoked", title: "Revoked" }),
              now: START,
            },
          });
          notifyDispatched();
          return dispatchedWrite;
        },
        () => {
          if (!active) {
            throw new Error("Caller revoked");
          }
        },
        [databasePath],
      );
      await dispatched;
      active = false;
      lock.exec("ROLLBACK");
      lockHeld = false;
      await expect(write).rejects.toThrow();
      await expect(
        store.execute({
          type: "request",
          input: { request: parseRequest({ action: "lookup", id: "revoked" }), now: START },
        }),
      ).rejects.toThrow("Unknown research topic");
    } finally {
      if (lockHeld) {
        lock.exec("ROLLBACK");
      }
      lock.close();
      await store.close();
    }
  });

  it("keeps action-specific arguments in the provider schema instead of inviting padded calls", () => {
    const [tool] = convertResponsesToolPayload(
      [{ name: "research_topics", description: "Research topics", parameters: toolSchema }],
      { strict: false },
    );
    if (!tool?.parameters) {
      throw new Error("Missing emitted Research Topics schema");
    }
    for (const request of [
      { action: "lookup", queries: ["train fares"], limit: 8 },
      { action: "add", id: "train-fares", title: "Train fares" },
      {
        action: "update",
        updates: [{ id: "train-fares", expectedRevision: 1, changes: { priority: "high" } }],
      },
    ]) {
      expect(Check(tool.parameters, request)).toBe(true);
      expect(parseRequest(request)).toEqual(request);
    }
    expect(Check(tool.parameters, { action: "lookup", id: "train-fares" })).toBe(true);
    for (const request of [
      {
        action: "lookup",
        queries: ["train fares"],
        id: "noop",
        sessionId: "current",
        reason: "unused",
      },
      { action: "lookup", query: "train fares" },
      { action: "update", id: "train-fares", expectedRevision: 1, changes: { priority: "high" } },
      {
        action: "update",
        updates: [{ id: "train-fares", expectedRevision: 1, priority: "high" }],
      },
    ]) {
      expect(Check(tool.parameters, request)).toBe(false);
      expect(() => parseRequest(request)).toThrow();
    }
  });

  it("accepts redundant native lookup fields without relaxing write validation", async () => {
    const { first, make, close } = memberToolFixture();
    const tool = make(first, { producer: true });
    if (!tool || Array.isArray(tool) || !tool.prepareArguments) {
      throw new Error("Expected a native Research tool");
    }
    const prepare = tool.prepareArguments;
    try {
      const id = "train-fares";
      await tool.execute("add", { action: "add", id, title: "Train fares", brief: "Fare history" });
      for (const input of [
        { action: "lookup", id, full: true, ids: [] },
        { action: "lookup", id, full: true, ids: [id] },
        { action: "lookup", ids: [id], full: true, queries: [] },
      ]) {
        const prepared = prepare(input);
        expect(Check(tool.parameters, prepared)).toBe(true);
        expect((await tool.execute("lookup", prepared)).details).toMatchObject({
          id,
          brief: "Fare history",
        });
      }
      for (const input of [
        { action: "lookup", id, full: true, ids: ["other-topic"] },
        { action: "lookup", ids: [id], full: true, queries: ["train fares"] },
      ]) {
        const prepared = prepare(input);
        expect(Check(tool.parameters, prepared)).toBe(false);
        expect(describeInvalidRequest(prepared, "member-reply")).toBe(
          "Invalid research_topics lookup arguments. Send id with optional full, ids alone for summaries, or queries for search.",
        );
      }
      for (const input of [
        { action: "update", updates: [{ id, changes: { full: true } }] },
        { action: "update", id, updates: [{ id, changes: { priority: "high" } }] },
      ]) {
        const prepared = prepare(input);
        expect(Check(tool.parameters, prepared)).toBe(false);
        expect(describeInvalidRequest(prepared, "member-reply")).toBe(
          'Invalid research_topics update arguments. Send {action:"update", updates:[{id, expectedRevision, changes:{...}}]} with only edited topic fields in changes.',
        );
      }
    } finally {
      await close();
    }
  });

  it("tells a rejected caller which fields to repair instead of one generic refusal", () => {
    expect(() => parseRequest({ action: "add", title: "Socks", category: "shopping" })).toThrow(
      /^Invalid research_topics add arguments\. Missing: id\. Unknown: category \(.*label a topic with tags\)\. Allowed: id, title, .*\btags\b/,
    );
    expect(() => parseRequest({ action: "forget", id: "socks", reason: "bought" })).toThrow(
      new Error(
        "Invalid research_topics forget arguments. Missing: expectedRevision. Unknown: reason. Allowed: id, expectedRevision.",
      ),
    );
    expect(() =>
      parseRequest({
        action: "update",
        updates: [
          {
            id: "socks",
            expectedRevision: 1,
            changes: { category: "shopping", priority: "urgent" },
          },
        ],
      }),
    ).toThrow(
      /Unknown: updates\.0\.changes\.category .*Invalid: updates\.0\.changes\.priority must be one of "high", "normal", "low"\./,
    );
    expect(() => parseRequest({ action: "lookup", queries: ["socks"], limit: 51 })).toThrow(
      new Error("Invalid research_topics lookup arguments. Invalid: limit must be <= 50."),
    );
    expect(() => parseRequest({ action: "lookup", query: "socks" })).toThrow(
      new Error(
        "Invalid research_topics lookup arguments. Unknown: query. Allowed: queries, automationId, status, purpose, sessionKey, category, limit.",
      ),
    );
    expect(() => parseRequest({ action: "lookup", id: "socks", queries: ["socks"] })).toThrow(
      /Unknown: queries/,
    );
    expect(() =>
      parseRequest({ action: "source_attempt", id: "socks", sourceId: "web-search.duckduckgo" }),
    ).toThrow(
      new Error(
        "Invalid research_topics source_attempt arguments. Unknown: sourceId. Allowed: id.",
      ),
    );
    expect(() => parseRequest({ id: "socks" })).toThrow(
      /^Invalid research_topics arguments: action must be one of list, lookup, add,/,
    );
  });

  it("lets oversized notes pass core validation so the plugin names the repair", () => {
    const tool = {
      name: "research_topics",
      description: "Research topics",
      parameters: toolSchema,
    };
    const notes = "Quiet inbox pass. ".repeat(126).slice(0, 2_263);
    const changesCases = [
      { notes, workState: "ready" },
      JSON.stringify({ notes, workState: "ready" }),
    ];
    for (const changes of changesCases) {
      const args = validateToolArguments(tool, {
        type: "toolCall",
        id: "call",
        name: "research_topics",
        arguments: {
          action: "update",
          updates: [{ id: "inbox", expectedRevision: 3, changes }],
        },
      });
      expect(() => parseRequest(args)).toThrow(
        expect.objectContaining({
          code: "research-check:notesTooLong",
          message:
            "Invalid research_topics update arguments. updates.0.changes.notes is 2,263 characters; limit 2,000. " +
            "notes is a short summary that replaces the old one; move details and history to brief.",
        }),
      );
    }
    const atLimit = "🎿".repeat(2_000);
    expect(parseRequest({ action: "add", id: "ski", title: "Ski", notes: atLimit })).toMatchObject({
      notes: atLimit,
    });
    expect(() =>
      parseRequest({ action: "add", id: "ski", title: "Ski", notes: `${atLimit}!` }),
    ).toThrow("add arguments. notes is 2,001 characters; limit 2,000.");
  });

  it("reports every wrong field when a flattened call has more mistakes than the validator reports", () => {
    const flattened = {
      title: "Socks",
      brief: "Merino, size 10",
      why: "Hiking",
      notes: "Wool only",
      priority: "high",
      purpose: "answer",
      origin: "owner",
      tags: ["shopping"],
    };
    const unknownFields = "title, brief, why, notes, priority, purpose, origin, tags";
    const cases: [unknown, string][] = [
      [
        { action: "update", id: "socks", ...flattened },
        `Invalid research_topics update arguments. Missing: updates. Unknown: id, title, brief, why, notes, priority, purpose, origin, and 1 more. Allowed: updates. Send {updates: [{id, expectedRevision, changes: {...}}]}. Put each topic's changed fields inside changes.`,
      ],
      [
        {
          action: "update",
          updates: [{ id: "socks", expectedRevision: 1, changes: { title: "Socks" } }],
          ...flattened,
        },
        `Invalid research_topics update arguments. Unknown: ${unknownFields}. Allowed: updates.`,
      ],
      [
        { action: "forget", id: "socks", expectedRevision: 1, ...flattened, reason: "bought" },
        `Invalid research_topics forget arguments. Unknown: ${unknownFields}, and 1 more. Allowed: id, expectedRevision.`,
      ],
    ];
    for (const [request, message] of cases) {
      expect(() => parseRequest(request)).toThrow(new Error(message));
    }
    expect(() =>
      parseRequest({
        action: "add",
        id: "socks",
        title: "Socks",
        priority: "urgent",
        origin: "me",
        category: "shopping",
        ...Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((key) => [`extra${key}`, 1])),
      }),
    ).toThrow(
      /Unknown: category \(.*\), extraa, extrab, extrac, extrad, extrae, extraf\. Allowed: id, title, .*\btags\b.*\. Invalid: priority must be one of "high", "normal", "low"; origin must be one of "owner", "noticed", "automation"\.$/,
    );
  });

  it("persists full briefs and indexed bounded lookup without exposing briefs or accepting FTS syntax", async () => {
    const ledger = await open();
    await ledger.run({
      action: "add",
      id: "rail",
      title: "Intercity travel",
      brief: "Private working brief ".repeat(1_000),
      aliases: ["train journey", "rail fares"],
      tags: ["travel"],
      why: "Compare tickets",
      notes: "Known constraints",
      origin: "noticed",
    });
    const other = await open(ledger.databasePath);
    const detail = await other.run({ action: "lookup", id: "rail" });
    expect(detail).toMatchObject({
      brief: "Private working brief ".repeat(1_000),
      workState: "ready",
      nextDueAtMs: null,
      purpose: "decision",
      completionRule: null,
      sessionRefs: [firstSession],
    });
    await expect(other.run({ action: "get", id: "rail" })).rejects.toThrow(
      /action must be one of list, lookup, add,/,
    );
    await other.run({ action: "add", id: "zebra", title: "Zebra watch" });
    const browse = { action: "lookup", status: "active", limit: 1 } as const;
    const first = await other.run(browse);
    expect(first).toMatchObject({ topics: [{ id: "rail" }], nextCursor: "rail" });
    const after = stringField(first, "nextCursor");
    expect(await other.run({ ...browse, after })).toMatchObject({
      topics: [{ id: "zebra" }],
      nextCursor: null,
    });
    await expect(other.run({ ...browse, after, queries: ["rail"] })).rejects.toThrow(
      /Invalid research_topics lookup/,
    );
    expect(
      await other.run({
        action: "lookup",
        queries: ["train journey"],
        category: "travel",
        sessionKey: firstSession.sessionKey,
      }),
    ).toMatchObject({ topics: [{ id: "rail", why: "Compare tickets" }] });
    const candidates = await other.run({ action: "lookup", queries: ["rail"] });
    expect(candidates).toMatchObject({
      topics: [{ id: "rail" }],
      results: [{ query: "rail", match: "id", ids: ["rail"] }],
    });
    expect(JSON.stringify(candidates)).not.toContain("Private working brief");
    expect(
      await other.run({
        action: "lookup",
        queries: ["train"],
        sessionKey: secondSession.sessionKey,
      }),
    ).toMatchObject({ topics: [] });
    expect(await other.run({ action: "lookup", queries: ['" OR NOT * : ()'] })).toMatchObject({
      topics: [],
    });
    await expect(other.run({ action: "lookup", queries: ["train"], limit: 51 })).rejects.toThrow(
      "Invalid research_topics",
    );
    await expect(other.run({ action: "add", id: "rail", title: "Overwrite" })).rejects.toThrow(
      "already exists",
    );
    expect(statSync(ledger.databasePath).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(ledger.databasePath)).mode & 0o777).toBe(0o700);
  });

  it("keeps content revisions independent of service facts while refusing stale edits and replaying one unit once", async () => {
    const ledger = await open();
    await ledger.run({ action: "add", id: "topic", title: "Topic" });
    const check = {
      action: "record_check",
      id: "topic",
      expectedRevision: 1,
      operationId: "one-unit",
    };
    await ledger.run(check);
    ledger.at(START + MINUTE);
    expect(await ledger.run(check)).toMatchObject({
      revision: 1,
      serviceCount: 1,
      lastCheckedAtMs: START,
      replayed: true,
    });
    await ledger.run({
      action: "update",
      updates: [
        {
          id: "topic",
          expectedRevision: 1,
          changes: { brief: "Owner correction", priority: "high" },
        },
      ],
    });
    await expect(
      ledger.run({
        action: "record_check",
        id: "topic",
        expectedRevision: 1,
        operationId: "stale-unit",
      }),
    ).rejects.toThrow("revision changed");
    await expect(
      ledger.run({
        action: "update",
        updates: [{ id: "topic", expectedRevision: 1, changes: { brief: "Lost edit" } }],
      }),
    ).rejects.toThrow("revision changed");
    await expect(
      ledger.run({
        action: "record_check",
        id: "topic",
        expectedRevision: 2,
        operationId: "one-unit",
      }),
    ).rejects.toThrow("different check facts");
    expect(await ledger.run({ action: "lookup", id: "topic" })).toMatchObject({
      brief: "Owner correction",
      serviceCount: 1,
      revision: 2,
    });
    await ledger.run({ action: "forget", id: "topic", expectedRevision: 2 });
    await expect(ledger.run({ action: "lookup", id: "topic" })).rejects.toThrow(
      "Unknown research topic",
    );
    expect(await ledger.run({ action: "lookup", queries: ["Topic"] })).toMatchObject({
      topics: [],
    });
  });

  it("records multiple checks atomically, preserving each finding and replaying without extra service", async () => {
    const ledger = await open();
    await ledger.run({ action: "add", id: "first", title: "First Topic" });
    await ledger.run({ action: "add", id: "second", title: "Second Topic" });
    await ledger.run({ action: "add", id: "ended", title: "Ended Topic", expiresAtMs: START });
    const first = { id: "first", expectedRevision: 1, observation: "A new first finding." };
    const second = { id: "second", expectedRevision: 1, observation: "A new second finding." };
    const source = { kind: "chat", sessionId: firstSession.sessionId } as const;
    const batch = { action: "record_check", operationId: "batch-check" };
    await expect(
      ledger.run({ ...batch, updates: [first, { ...second, expectedRevision: 2 }] }, source),
    ).rejects.toThrow(/updates\.1.*revision changed/iu);
    const nextDueAtMs = START + 2 * MINUTE;
    await expect(
      ledger.run({ ...batch, updates: [first, { ...second, nextDueAtMs }] }, source),
    ).rejects.toThrow(/updates\.1.*requires monitoringReason\./u);
    expect(await ledger.run({ action: "lookup", id: first.id })).toMatchObject({ serviceCount: 0 });
    await expect(
      ledger.run({ ...batch, updates: [first, { ...second, changes: { observation: "Nested" } }] }),
    ).rejects.toThrow(/updates\.1\.changes/);
    await expect(
      ledger.run({ ...batch, updates: [{ ...first, outcome: "ok" }, second] }),
    ).rejects.toThrow(/updates\.0\.outcome/);
    await expect(ledger.run({ ...batch, updates: [first, first] })).rejects.toThrow(
      /each topic id may appear once/iu,
    );
    const monitoringReason = "Wait for the next published update.";
    const request = {
      ...batch,
      updates: [
        first,
        { ...second, monitoringReason, nextDueAtMs },
        { id: "ended", expectedRevision: 1 },
      ],
    };
    expect(await ledger.run(request, source)).toMatchObject({
      topics: [
        { id: first.id, revision: 1 },
        { id: second.id, revision: 1 },
        { id: "ended", status: "expired" },
      ],
    });
    expect(await ledger.run({ action: "lookup", id: second.id })).toMatchObject({
      workState: "monitoring",
      monitoringReason,
      nextDueAtMs,
    });
    ledger.at(START + MINUTE);
    expect(await ledger.run(request, source)).toMatchObject({
      topics: [
        { id: first.id, replayed: true },
        { id: second.id, replayed: true },
        { id: "ended", replayed: true },
      ],
    });
    for (const { id, observation, serviceCount } of [
      { ...first, serviceCount: 1 },
      { ...second, serviceCount: 2 },
    ]) {
      const detail = await ledger.run({ action: "lookup", id });
      expect(detail).toMatchObject({
        serviceCount,
        lastCheckedAtMs: START,
        observations: [{ text: observation }],
      });
    }
  });

  it("atomically merges reconciled content and all links, detects both revisions, and retains no source alias record", async () => {
    const ledger = await open();
    await ledger.run({ action: "source_set", id: "rail-provider", minimumIntervalMinutes: 30 });
    await ledger.run({ action: "source_set", id: "weather-provider", minimumIntervalMinutes: 60 });
    await ledger.run({
      action: "add",
      id: "trip",
      title: "Trip",
      aliases: ["vacation"],
      tags: ["travel"],
      sourceIds: ["rail-provider"],
      sessionRefs: [{ ...firstSession, messageId: "question" }],
    });
    const peer = await open(ledger.databasePath, secondSession);
    await peer.run({
      action: "add",
      id: "transport",
      title: "Train",
      aliases: ["rail fares"],
      tags: ["travel", "budget"],
      sourceIds: ["weather-provider"],
    });
    await peer.run({
      action: "update",
      updates: [{ id: "transport", expectedRevision: 1, changes: { notes: "New evidence" } }],
    });
    const merge = {
      action: "merge",
      id: "trip",
      expectedRevision: 1,
      sourceId: "transport",
      sourceRevision: 1,
      changes: { title: "Trip plan", brief: "Reconciled evidence", tags: ["planning"] },
    };
    await expect(ledger.run(merge)).rejects.toThrow("revision changed");
    expect(await ledger.run({ action: "lookup", id: "trip" })).toMatchObject({
      title: "Trip",
      revision: 1,
    });
    const merged = await ledger.run({ ...merge, sourceRevision: 2 });
    expect(merged).toMatchObject({
      title: "Trip plan",
      brief: "Reconciled evidence",
      revision: 2,
      aliases: ["rail fares", "vacation"],
      tags: ["budget", "planning", "travel"],
      sourceIds: ["rail-provider", "weather-provider"],
      mergedId: "transport",
      affectedSessionRefs: [{ ...firstSession, messageId: "question" }, secondSession],
    });
    await expect(peer.run({ action: "lookup", id: "transport" })).rejects.toThrow(
      "Unknown research topic",
    );
    await expect(
      peer.run({
        action: "update",
        updates: [{ id: "transport", expectedRevision: 2, changes: { notes: "Late write" } }],
      }),
    ).rejects.toThrow("Unknown research topic");
    expect(await ledger.run({ action: "lookup", queries: ["rail fares"] })).toMatchObject({
      topics: [{ id: "trip" }],
    });
    expect(await ledger.run({ action: "lookup", queries: ["transport"] })).toMatchObject({
      topics: [],
    });
    await ledger.run({
      action: "update",
      updates: [{ id: "trip", expectedRevision: 2, changes: { sessionRefs: [] } }],
    });
    expect(await ledger.run({ action: "lookup", id: "trip" })).toMatchObject({
      sessionRefs: [{ ...firstSession, messageId: "question" }, secondSession],
    });
  });

  it("serves recurring high, high, normal, and low topics in two complete rounds before repeats", async () => {
    const ledger = await open();
    for (const [id, priority] of [
      ["high-a", "high"],
      ["high-b", "high"],
      ["normal", "normal"],
      ["low", "low"],
    ]) {
      await ledger.run({
        action: "add",
        id,
        title: id,
        priority,
        tags: ["science"],
        workState: "waiting",
      });
    }
    for (const id of ["high-a", "high-b", "normal", "low"]) {
      await ledger.run({
        action: "update",
        updates: [{ id, expectedRevision: 1, changes: { workState: "ready" } }],
      });
    }
    let unit = 0;
    for (let round = 0; round < 2; round++) {
      for (const id of ["high-a", "high-b", "normal", "low"]) {
        ledger.at(START + unit++);
        expect(await ledger.run({ action: "due", limit: 1, category: "science" })).toMatchObject({
          topics: [{ id, score: { round }, serviceCount: round }],
        });
        await ledger.run({
          action: "record_check",
          id,
          expectedRevision: 2,
          operationId: `round-${round}-${id}`,
        });
      }
    }
    ledger.at(START + unit);
    expect(await ledger.run({ action: "add", id: "new", title: "New" })).toMatchObject({
      serviceCount: 3,
      nextDueAtMs: null,
      workState: "ready",
    });
    expect(await ledger.run({ action: "due", category: "unrelated" })).toEqual({ topics: [] });
  });

  it("serves a waiting low topic despite a new high-priority arrival before every completed unit", async () => {
    const ledger = await open();
    await ledger.run({
      action: "add",
      id: "high-existing",
      title: "Existing research",
      priority: "high",
    });
    await ledger.run({ action: "add", id: "low", title: "Waiting research", priority: "low" });
    const served: string[] = [];
    for (let unit = 0; unit < 4; unit++) {
      ledger.at(START + unit + 1);
      await ledger.run({
        action: "add",
        id: `arrival-${unit}`,
        title: `New research ${unit}`,
        priority: "high",
      });
      const due = await ledger.run({ action: "due", limit: 1 });
      if (!due || typeof due !== "object" || !("topics" in due) || !Array.isArray(due.topics)) {
        throw new Error("Expected a due-topic selection");
      }
      const id = stringField(due.topics[0], "id");
      served.push(id);
      await ledger.run({
        action: "record_check",
        id,
        expectedRevision: 1,
        operationId: `churn-${unit}`,
      });
    }
    expect(served).toContain("low");
    expect(await ledger.run({ action: "lookup", id: "low" })).toMatchObject({
      serviceCount: 2,
      lastCheckedAtMs: START + 4,
    });
  });

  it("requires explicit monitoring reasons and times, with no general research timer or partial invalid writes", async () => {
    const ledger = await open();
    for (const request of [
      { action: "add", id: "bad", title: "Bad", workState: "monitoring" },
      { action: "add", id: "bad", title: "Bad", nextDueAtMs: START + MINUTE },
      { action: "add", id: "bad", title: "Bad", sourceIds: ["unknown"] },
      { action: "add", id: "bad", title: "Bad", brief: "🦞".repeat(17_000) },
      { action: "add", id: "bad", title: "Bad", sessionRefs: [secondSession] },
    ]) {
      await expect(ledger.run(request)).rejects.toThrow();
    }
    expect(await ledger.run({ action: "list" })).toMatchObject({ topics: [] });
    await ledger.run({
      action: "add",
      id: "watch",
      title: "Release watch",
      purpose: "watch",
      workState: "monitoring",
      monitoringReason: "Wait for publication",
      nextDueAtMs: START + MINUTE,
    });
    expect(await ledger.run({ action: "due" })).toEqual({ topics: [] });
    ledger.at(START + MINUTE);
    expect(await ledger.run({ action: "due" })).toMatchObject({ topics: [{ id: "watch" }] });
    await ledger.run({
      action: "record_check",
      id: "watch",
      expectedRevision: 1,
      operationId: "publication",
    });
    expect(await ledger.run({ action: "lookup", id: "watch" })).toMatchObject({
      workState: "ready",
      nextDueAtMs: null,
      monitoringReason: "",
      serviceCount: 1,
    });
    await ledger.run({
      action: "update",
      updates: [{ id: "watch", expectedRevision: 1, changes: { workState: "waiting" } }],
    });
    expect(await ledger.run({ action: "due" })).toEqual({ topics: [] });
    await expect(ledger.run({ action: "acquire", id: "watch" })).rejects.toThrow(
      "Invalid research_topics",
    );
  });

  it("infers monitoring from check and update schedules without inventing missing fields", async () => {
    const ledger = await open();
    await ledger.run({ action: "add", id: "topic", title: "Topic" });
    const recheck = {
      action: "record_check",
      id: "topic",
      expectedRevision: 1,
    } as const;
    await expect(
      ledger.run({ ...recheck, operationId: "missing-both", workState: "monitoring" }),
    ).rejects.toThrow(/monitoringReason and nextDueAtMs/);
    await expect(
      ledger.run({ ...recheck, operationId: "missing-reason", nextDueAtMs: START + MINUTE }),
    ).rejects.toThrow(/requires monitoringReason\./);
    await expect(
      ledger.run({
        ...recheck,
        operationId: "missing-due",
        monitoringReason: "Recheck the listing",
      }),
    ).rejects.toThrow(/requires nextDueAtMs\./);
    const schedule = { monitoringReason: "Recheck the listing", nextDueAtMs: START + MINUTE };
    await expect(
      ledger.run({ ...recheck, ...schedule, operationId: "conflict", workState: "waiting" }),
    ).rejects.toThrow(/conflict/);
    expect(
      await ledger.run({ ...recheck, ...schedule, operationId: "without-state" }),
    ).toMatchObject({ workState: "monitoring", ...schedule, serviceCount: 1 });
    await ledger.run({
      action: "update",
      updates: [{ id: "topic", expectedRevision: 1, changes: { workState: "ready" } }],
    });
    await ledger.run({
      action: "update",
      updates: [{ id: "topic", expectedRevision: 2, changes: schedule }],
    });
    expect(
      await ledger.run({
        ...recheck,
        expectedRevision: 3,
        operationId: "reuse-reason",
        nextDueAtMs: START + 2 * MINUTE,
      }),
    ).toMatchObject({
      workState: "monitoring",
      monitoringReason: schedule.monitoringReason,
      nextDueAtMs: START + 2 * MINUTE,
      serviceCount: 2,
    });
  });

  it("retains pending completion obligations and freezes edits rather than trusting arbitrary delivery claims", async () => {
    const ledger = await open();
    await ledger.run({
      action: "add",
      id: "topic",
      title: "Question",
      purpose: "answer",
      completionRule: "The question has a supported answer",
    });
    await ledger.run({ action: "add", id: "other", title: "Other" });
    const pending = await ledger.run({
      action: "complete",
      id: "topic",
      expectedRevision: 1,
      reason: "The question is answered",
    });
    const completionId = stringField(pending, "completionId");
    expect(pending).toMatchObject({
      status: "completion_pending",
      revision: 2,
      ownerText: null,
      destinations: [
        { destinationId: "main", kind: "main", ...mainSession, receipt: null },
        { kind: "session", ...firstSession, receipt: null },
      ],
    });
    expect(await ledger.run({ action: "due" })).toMatchObject({ topics: [{ id: "other" }] });
    for (const request of [
      {
        action: "update",
        updates: [{ id: "topic", expectedRevision: 2, changes: { brief: "Changed after notice" } }],
      },
      { action: "record_check", id: "topic", expectedRevision: 2, operationId: "too-late" },
      {
        action: "merge",
        id: "other",
        expectedRevision: 1,
        sourceId: "topic",
        sourceRevision: 2,
        changes: { title: "Merged", brief: "Changed after notice" },
      },
    ]) {
      await expect(ledger.run(request)).rejects.toThrow("completion is pending");
    }
    await expect(
      ledger.run({
        action: "confirm_completion",
        id: "topic",
        expectedRevision: 2,
        completionId,
        toolCallId: "unverified",
      }),
    ).rejects.toThrow("native receipt");
    await expect(
      ledger.run({
        action: "finalize",
        id: "topic",
        expectedRevision: 2,
        completionId,
      }),
    ).rejects.toThrow("unconfirmed");
    expect(await ledger.run({ action: "lookup", id: "topic" })).toEqual(pending);
    await ledger.run({ action: "forget", id: "topic", expectedRevision: 2 });
    await expect(ledger.run({ action: "lookup", id: "topic" })).rejects.toThrow(
      "Unknown research topic",
    );
  });

  it("reopens for an owner correction without losing research history or accepting stale completion", async () => {
    const ledger = await open();
    await ledger.run({
      action: "add",
      id: "topic",
      title: "Question",
      brief: "Current evidence",
      aliases: ["Research question"],
      tags: ["science"],
      completionRule: "Independent evidence answers it",
    });
    await ledger.run({
      action: "record_check",
      id: "topic",
      expectedRevision: 1,
      operationId: "completed-unit",
      workState: "monitoring",
      monitoringReason: "Await independent evidence",
      nextDueAtMs: START + MINUTE,
    });
    const pending = await ledger.run({
      action: "complete",
      id: "topic",
      expectedRevision: 1,
      reason: "The answer is established",
    });
    const completionId = stringField(pending, "completionId");
    await expect(
      ledger.run({ action: "reopen", id: "topic", expectedRevision: 1 }),
    ).rejects.toThrow("revision changed");
    expect(await ledger.run({ action: "lookup", id: "topic" })).toEqual(pending);
    ledger.at(START + 1);
    expect(await ledger.run({ action: "reopen", id: "topic", expectedRevision: 2 })).toMatchObject({
      status: "active",
      workState: "ready",
      revision: 3,
      brief: "Current evidence",
      aliases: ["Research question"],
      tags: ["science"],
      sessionRefs: [firstSession],
      serviceCount: 1,
      lastCheckedAtMs: START,
      monitoringReason: "",
      nextDueAtMs: null,
      completionId: null,
      completionReason: null,
      ownerText: null,
      completedAtMs: null,
      destinations: [],
    });
    expect(await ledger.run({ action: "due" })).toMatchObject({ topics: [{ id: "topic" }] });
    await ledger.run({
      action: "update",
      updates: [{ id: "topic", expectedRevision: 3, changes: { brief: "Corrected evidence" } }],
    });
    await expect(
      ledger.run({
        action: "finalize",
        id: "topic",
        expectedRevision: 2,
        completionId,
      }),
    ).rejects.toThrow("revision changed");
    await expect(
      ledger.run({
        action: "finalize",
        id: "topic",
        expectedRevision: 4,
        completionId,
      }),
    ).rejects.toThrow("completion identity changed");
    expect(await ledger.run({ action: "lookup", id: "topic" })).toMatchObject({
      brief: "Corrected evidence",
      revision: 4,
      serviceCount: 1,
      destinations: [],
    });
  });

  it("preserves shared source intervals, successful-fetch time, Retry-After and stale-result fencing independently of topics", async () => {
    const ledger = await open();
    await ledger.run({ action: "source_set", id: "provider", minimumIntervalMinutes: 30 });
    for (const id of ["first", "second"]) {
      await ledger.run({ action: "add", id, title: id, sourceIds: ["provider"] });
    }
    const attempt = await ledger.run({ action: "source_attempt", id: "provider" });
    expect(await ledger.run({ action: "due" })).toEqual({ topics: [] });
    ledger.at(START + MINUTE);
    const ok = {
      action: "source_result",
      id: "provider",
      attemptId: stringField(attempt, "attemptId"),
      outcome: "ok",
    };
    await ledger.run(ok);
    ledger.at(START + 30 * MINUTE);
    expect(await ledger.run({ action: "source_attempt", id: "provider" })).toMatchObject({
      allowed: false,
      nextAllowedAtMs: START + 31 * MINUTE,
    });
    expect(await ledger.run(ok)).toMatchObject({ lastFetchedAtMs: START + MINUTE, replayed: true });
    ledger.at(START + 31 * MINUTE);
    const throttle = await ledger.run({ action: "source_attempt", id: "provider" });
    await expect(ledger.run(ok)).rejects.toThrow("attempt changed");
    await ledger.run({
      action: "source_result",
      id: "provider",
      attemptId: stringField(throttle, "attemptId"),
      outcome: "throttled",
      retryAfterMinutes: 120,
    });
    expect(await ledger.run({ action: "source_list" })).toMatchObject({
      sources: [
        {
          lastFetchedAtMs: START + MINUTE,
          lastStatus: "throttled",
          backoffUntilMs: START + 151 * MINUTE,
        },
      ],
    });
    await ledger.run({
      action: "record_check",
      id: "first",
      expectedRevision: 1,
      operationId: "saved-info",
    });
    ledger.at(START + 151 * MINUTE);
    expect(await ledger.run({ action: "due" })).toMatchObject({
      topics: [{ id: "second" }, { id: "first" }],
    });
    const failure = await ledger.run({ action: "source_attempt", id: "provider" });
    await ledger.run({
      action: "source_result",
      id: "provider",
      attemptId: stringField(failure, "attemptId"),
      outcome: "error",
    });
    expect(await ledger.run({ action: "source_list" })).toMatchObject({
      sources: [
        {
          lastStatus: "error",
          lastFetchedAtMs: START + MINUTE,
          backoffUntilMs: START + 181 * MINUTE,
        },
      ],
    });
    await expect(
      ledger.run({ action: "source_set", id: "provider", minimumIntervalMinutes: 1 }),
    ).rejects.toThrow("revision changed");
    expect(await ledger.run({ action: "lookup", id: "first" })).toMatchObject({
      revision: 1,
      serviceCount: 1,
    });
  });

  it("migrates v1 current facts and conservative provider cooldowns without inferring watches or retaining archives", async () => {
    const root = directory();
    const databasePath = path.join(root, "ledger.sqlite");
    const now = Date.now();
    createV1(databasePath, now);
    const ledger = await open(databasePath);
    ledger.at(now);
    expect(await ledger.run({ action: "lookup", id: "active" })).toMatchObject({
      priority: "low",
      purpose: "decision",
      workState: "ready",
      completionRule: null,
      nextDueAtMs: null,
      origin: "noticed",
      notes: "Known current fact",
      findingsRef: "private:artifact",
      lastCheckedAtMs: now - MINUTE,
      lastNotifiedAtMs: now - 2 * MINUTE,
      revision: 8,
      brief: expect.stringContaining("cadenceMinutes=360"),
      sources: [
        {
          minimumIntervalMinutes: 30,
          lastAttemptedAtMs: now,
          lastFetchedAtMs: now - MINUTE,
          backoffUntilMs: now + 60 * MINUTE,
          lastStatus: "throttled",
        },
      ],
    });
    expect(await ledger.run({ action: "lookup", id: "paused" })).toMatchObject({
      workState: "waiting",
    });
    for (const id of ["done", "archive"]) {
      await expect(ledger.run({ action: "lookup", id })).rejects.toThrow("Unknown research topic");
    }
    expect(await ledger.run({ action: "source_attempt", id: "provider" })).toMatchObject({
      allowed: false,
      nextAllowedAtMs: now + 60 * MINUTE,
    });
    ledger.at(now + 60 * MINUTE);
    expect(await ledger.run({ action: "due" })).toMatchObject({ topics: [{ id: "active" }] });
    expect(await ledger.run({ action: "lookup", queries: ["Known current fact"] })).toMatchObject({
      topics: [{ id: "active" }, { id: "paused" }],
    });
    expect(
      readdirSync(root).every((name) =>
        ["ledger.sqlite", "ledger.sqlite-wal", "ledger.sqlite-shm"].includes(name),
      ),
    ).toBe(true);
  });

  it("refuses v1 live work and newer schemas without committing a migration", async () => {
    const databasePath = path.join(directory(), "ledger.sqlite");
    createV1(databasePath, Date.now(), true);
    await expect(open(databasePath)).rejects.toThrow("live topic lease");
    const db = new DatabaseSync(databasePath);
    try {
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
      expect(db.prepare("SELECT COUNT(*) AS count FROM topics").get()?.count).toBe(4);
      db.exec("PRAGMA user_version=8");
    } finally {
      db.close();
    }
    await expect(open(databasePath)).rejects.toThrow("newer than this plugin");
  });
});
