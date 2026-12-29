import "openclaw/plugin-sdk/compiled-subprocess-testing";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import type { SqliteWorkerStoreContextV1 } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  openNodeSqliteDatabase,
  openSqliteStorageBytes,
  sealSqliteStorageBytes,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import researchPlugin, { createResearchTopicsTool } from "./index.js";
import {
  ResearchLedger,
  type MemberMutationAdmission,
  type MemberNativeSettlement,
  type MemberRetirementAdmission,
  type ResearchMemberBinding,
} from "./ledger.js";
import type { HostResultPost } from "./member-publication.schema.js";
import {
  parseRequest,
  readResearchCheckRefusal,
  researchTopicPageBytes,
  type MemberMutationProjection,
  type MemberCommittedBytes,
  type TopicObservation,
  type TopicObservationSource,
} from "./schema.js";

const runtimeSource = fileURLToPath(new URL("./index.ts", import.meta.url));
const ledgers: ResearchLedger[] = [];
const directories = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await Promise.all(ledgers.map((ledger) => ledger.close()));
    cleanup();
  }),
);
const caller = { sessionKey: "private-session-key", sessionId: "private-session-id" };
const mainSession = { sessionKey: "private-main-key", sessionId: "private-main-id" };
const now = 1_800_000_000_000;
let databasePath: string;
let ledger: ResearchLedger;
let workerContext: SqliteWorkerStoreContextV1;
let active = true;
const assertCurrent = () => {
  if (!active) {
    throw new Error("Member revoked");
  }
};
const projections: MemberMutationProjection[] = [];
const commits: MemberCommittedBytes[] = [];
const settlements: MemberNativeSettlement[][] = [];
const admit: MemberMutationAdmission = {
  admit(projection) {
    projections.push(projection);
  },
  committed(facts) {
    commits.push(facts);
  },
  settled(commands) {
    settlements.push([...commands]);
  },
};
const retain = async () => {};
const open = (
  filename: string,
  selectedContext = workerContext,
  memberId = "synthetic-member",
  laneId = "research",
) => {
  const owner = new ResearchLedger(filename, runtimeSource, {
    mode: "member",
    memberId,
    laneId,
    workerContext: selectedContext,
  });
  ledgers.push(owner);
  return owner;
};
const run = (
  value: unknown,
  admission: MemberMutationAdmission = admit,
  owner = ledger,
  selectedCaller = caller,
  observationSource?: TopicObservationSource,
  atMs = now,
) => {
  const request = parseRequest(value);
  const mutation = !["lookup", "list", "due", "source_list"].includes(request.action);
  return owner.run(
    (scope) =>
      scope.execute({
        type: "request",
        input: { request, now: atMs, caller: selectedCaller, mainSession, observationSource },
      }),
    assertCurrent,
    mutation,
    admission,
    retain,
  );
};

beforeAll(() => {
  const root = directories.make("research-member-", process.cwd());
  const stateDir = path.join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const keyPath = path.join(root, "storage-key");
  writeFileSync(keyPath, Buffer.alloc(32, 71), { mode: 0o600 });
  workerContext = {
    version: 1,
    stateContext: {
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
      },
    },
    assertCurrent: () => {},
  };
  databasePath = path.join(stateDir, "ledger.sqlite");
  ledger = open(databasePath);
});

describe("encrypted MEMBER research owner", () => {
  it("keeps automation topic operations separate from host retirement authority", async () => {
    let factory: OpenClawPluginToolFactory<2> | undefined;
    researchPlugin.register(
      createTestPluginApi({
        id: "research-topics",
        pluginConfig: { ledgerMode: "member" },
        runtimeSource,
        registerTool: (registration) => {
          if (
            typeof registration === "object" &&
            "contextVersion" in registration &&
            registration.contextVersion === 2
          ) {
            factory = registration;
          }
        },
      }),
    );
    let admissions = 0;
    const binding: ResearchMemberBinding = {
      ledger: open(path.join(path.dirname(databasePath), "member-tool-merge.sqlite")),
      conversation: caller,
      assertCurrent,
      withMutationAdmission: (operation) => {
        admissions++;
        return operation(assertCurrent, admit);
      },
    };
    const tool = factory?.create({
      ...caller,
      assertInvocationCurrent: assertCurrent,
      toolRuntimeBindings: { "research-topics": binding },
    });
    if (!tool || Array.isArray(tool)) {
      throw new Error("Expected the registered Research tool");
    }

    const target = {
      action: "add",
      id: "registration",
      title: "Course registration",
      completionRule: "A provider lists an open place in the course.",
    };
    await tool.execute("add-target", target);
    const retained: string[] = [];
    let failRetention = false;
    const producer = factory?.create({
      ...caller,
      assertInvocationCurrent: assertCurrent,
      toolRuntimeBindings: {
        "research-topics": {
          ledger: binding.ledger,
          producer: true,
          assertCurrent,
          withMutationAdmission: binding.withMutationAdmission,
          retainCompletion: async (topic) => {
            if (failRetention) {
              throw new Error("History not available.");
            }
            retained.push(topic.id);
          },
        } satisfies ResearchMemberBinding,
      },
    });
    if (!producer || Array.isArray(producer)) {
      throw new Error("Expected the registered automation Research tool");
    }
    expect(producer.description).toBe(tool.description);
    expect(producer.description).not.toMatch(/\bdue\b/u);
    expect(Check(tool.parameters, { action: "due" })).toBe(true);
    expect(Check(producer.parameters, { action: "due" })).toBe(false);
    for (const action of ["follow", "unfollow"]) {
      expect(Check(producer.parameters, { action, id: target.id })).toBe(false);
    }
    await expect(producer.execute("automation-due", { action: "due" })).rejects.toThrow(
      /due-queue selection to managed Research/u,
    );
    await expect(
      producer.execute("read-unlinked", { action: "lookup", id: target.id }),
    ).resolves.toMatchObject({ details: { id: target.id, revision: 1 } });
    await expect(
      producer.execute("clear-end", {
        action: "update",
        updates: [{ id: target.id, expectedRevision: 1, changes: { completionRule: null } }],
      }),
    ).rejects.toThrow(/concrete completionRule/u);
    await producer.execute("add-goal", {
      action: "add",
      id: "open-registration",
      title: "Find an open course",
      completionRule: "An open course is available.",
    });
    await expect(tool.execute("queue", { action: "due", limit: 20 })).resolves.toMatchObject({
      details: {
        topics: expect.arrayContaining([expect.objectContaining({ id: "open-registration" })]),
      },
    });
    const check = {
      action: "record_check",
      id: target.id,
      expectedRevision: 1,
      operationId: "ran-course-check",
      observation: "Confirmed the application deadline.",
    };
    expect(Check(producer.parameters, check)).toBe(true);
    const nextDueAtMs = Date.now() + 60_000;
    await producer.execute("monitor", {
      action: "update",
      updates: [
        {
          id: target.id,
          expectedRevision: 1,
          changes: {
            workState: "monitoring",
            monitoringReason: "Check the schedule.",
            nextDueAtMs,
          },
        },
      ],
    });
    await expect(
      producer.execute("check", { ...check, expectedRevision: 2, workState: "monitoring" }),
    ).resolves.toMatchObject({
      details: { id: target.id, serviceCount: 1, nextDueAtMs, workState: "monitoring" },
    });
    const oversizedId = "oversized-registration";
    await producer.execute("add-oversized-target", { ...target, id: oversizedId });
    const updateBatch = {
      action: "update",
      updates: [
        { id: oversizedId, expectedRevision: 1, changes: { brief: "値".repeat(23_000) } },
        { id: target.id, expectedRevision: 1, changes: { notes: "Stale edit." } },
        {
          id: "open-registration",
          expectedRevision: 1,
          changes: { notes: "Registration opened." },
        },
      ],
    };
    const beforeBatch = admissions;
    await expect(producer.execute("batch-update", updateBatch)).resolves.toMatchObject({
      details: {
        topics: [
          { id: oversizedId, status: "refused", code: "research-check:memberBriefTooLarge" },
          { id: target.id, status: "refused", code: "research-check:revision" },
          { id: "open-registration", revision: 2 },
        ],
      },
    });
    expect(admissions - beforeBatch).toBe(1);
    await producer.execute("add-duplicate", { ...target, id: "duplicate-registration" });
    const merge = {
      id: target.id,
      expectedRevision: 2,
      sourceId: "duplicate-registration",
      sourceRevision: 1,
      changes: { title: target.title, brief: "One place is available." },
    };
    const mergeBatch = { action: "merge", merges: [{ ...merge, expectedRevision: 1 }, merge] };
    expect(Check(producer.parameters, mergeBatch)).toBe(true);
    await expect(producer.execute("batch-merge", mergeBatch)).resolves.toMatchObject({
      details: {
        topics: [
          { id: target.id, status: "refused", code: "research-check:revision" },
          { id: target.id, mergedId: merge.sourceId, revision: 3 },
        ],
      },
    });
    const completionBatch = {
      action: "complete",
      completions: [
        { id: target.id, expectedRevision: 2, reason: "Stale completion." },
        { id: target.id, expectedRevision: 3, reason: "The registration dates are confirmed." },
        { id: "open-registration", expectedRevision: 2, reason: "Registration opened." },
      ],
    };
    expect(Check(producer.parameters, completionBatch)).toBe(true);
    failRetention = true;
    await expect(producer.execute("batch-history-unavailable", completionBatch)).rejects.toThrow(
      "History not available.",
    );
    await expect(
      producer.execute("read-untouched-completion", {
        action: "lookup",
        ids: [target.id, "open-registration"],
      }),
    ).resolves.toMatchObject({
      details: {
        topics: [
          { id: target.id, revision: 3, status: "active" },
          { id: "open-registration", revision: 2, status: "active" },
        ],
      },
    });
    failRetention = false;
    await expect(producer.execute("batch-complete", completionBatch)).resolves.toMatchObject({
      details: {
        topics: [
          { id: target.id, status: "refused", code: "research-check:revision" },
          { id: target.id, deleted: true },
          { id: "open-registration", deleted: true },
        ],
      },
    });
    expect(retained).toEqual([target.id, "open-registration"]);
    await expect(
      producer.execute("read-closed-batch", {
        action: "lookup",
        ids: [target.id, merge.sourceId, "open-registration"],
      }),
    ).resolves.toMatchObject({
      details: {
        topics: [
          { id: target.id, status: "missing" },
          { id: merge.sourceId, status: "missing" },
          { id: "open-registration", status: "missing" },
        ],
      },
    });
  });

  it("keys host check ids on the check facts so a second check is not an operation reuse", async () => {
    const owner = open(path.join(path.dirname(databasePath), "host-check-id.sqlite"));
    const tool = createResearchTopicsTool(
      { ...caller, assertInvocationCurrent: assertCurrent },
      assertCurrent,
      {
        member: {
          ledger: owner,
          checkRunId: "synthetic-run",
          producer: true,
          assertCurrent,
          withMutationAdmission: (operation) => operation(assertCurrent, admit),
        },
      },
    );
    const call = (value: object) =>
      tool.execute("check", tool.prepareArguments ? tool.prepareArguments(value) : value);
    await call({ action: "add", id: "fares", title: "Watch fares", completionRule: "Fare drops." });
    const routine = {
      action: "record_check",
      id: "fares",
      expectedRevision: 1,
      observation: "No change.",
    };
    await expect(call(routine)).resolves.toMatchObject({ details: { serviceCount: 1 } });
    await expect(
      call({ observation: "No change.", expectedRevision: 1, id: "fares", action: "record_check" }),
    ).resolves.toMatchObject({
      details: { serviceCount: 1, replayed: true },
    });
    await expect(call({ ...routine, observation: "Fare dropped." })).resolves.toMatchObject({
      details: { serviceCount: 2 },
    });
    await expect(call({ action: "record_check", id: "not-seen" })).rejects.toThrow(
      /Unknown research topic/u,
    );
  });

  it("uses observed topic revisions without overwriting a newer edit", async () => {
    const owner = open(path.join(path.dirname(databasePath), "observed-revision.sqlite"));
    const observedRevisions = new Map<string, number>();
    const createTool = () =>
      createResearchTopicsTool(
        { ...caller, assertInvocationCurrent: assertCurrent },
        assertCurrent,
        {
          member: {
            ledger: owner,
            checkRunId: "synthetic-run",
            observedRevisions,
            retainCompletion: retain,
            assertCurrent,
            withMutationAdmission: (operation) => operation(assertCurrent, admit),
          },
        },
      );
    const tool = createTool();
    const call = (value: object) => tool.execute("synthetic-call", tool.prepareArguments?.(value));
    const atMs = Date.now() - 60_000;
    const { details } = await call({
      action: "add",
      title: "Museum Hours",
      category: "travel",
      newInformation: true,
      completionRule: "The museum publishes its new hours.",
      nextCheck: { atMs, reason: "Await the bulletin." },
    });
    assert.ok(
      details && typeof details === "object" && "id" in details && typeof details.id === "string",
    );
    const { id } = details;
    observedRevisions.set(id, 1);
    await expect(call({ action: "due" })).resolves.toMatchObject({ details: { topics: [{ id }] } });
    await expect(
      call({
        action: "record_check",
        checks: [{ id, observation: "No news." }],
      }),
    ).resolves.toMatchObject({ details: { topics: [{ id, revision: 1 }] } });
    await expect(call({ action: "due" })).resolves.toMatchObject({ details: { topics: [] } });
    await expect(call({ action: "lookup", id })).resolves.toMatchObject({
      details: { id, revision: 1, tags: ["travel"] },
    });
    await createTool().execute("independent-edit", {
      action: "update",
      updates: [{ id, expectedRevision: 1, changes: { notes: "A newer edit." } }],
    });
    await expect(call({ action: "update", id, notes: "A stale edit." })).rejects.toThrow(
      /revision changed/u,
    );
    await expect(call({ action: "lookup", id })).resolves.toMatchObject({
      details: { id, revision: 2, notes: "A newer edit." },
    });
    observedRevisions.set(id, 2);
    await expect(
      call({
        action: "record_check",
        checks: [
          { id, observation: "No news.", nextCheck: { atMs, reason: "Await the bulletin." } },
        ],
      }),
    ).resolves.toMatchObject({ details: { topics: [{ id, revision: 2 }] } });
    await expect(call({ action: "due" })).resolves.toMatchObject({ details: { topics: [] } });
    await expect(call({ action: "lookup", id })).resolves.toMatchObject({
      details: {
        id,
        workState: "monitoring",
        monitoringReason: "Await the bulletin.",
      },
    });
    await expect(
      call({
        action: "update",
        id,
        revision: 2,
        notes: "Revised.",
        nextCheck: { atMs: atMs + 120_000, reason: "The bulletin moved." },
      }),
    ).resolves.toMatchObject({ details: { topics: [{ id, revision: 3 }] } });
    await expect(call({ action: "lookup", id })).resolves.toMatchObject({
      details: { notes: "Revised.", nextDueAtMs: atMs + 120_000 },
    });
    await expect(
      call({ action: "update", id, title: "Competing edit", changes: { notes: "Unclear." } }),
    ).rejects.toThrow(/Invalid research_topics update arguments/u);
    await expect(
      call({ action: "complete", id, reason: "The museum published its new hours." }),
    ).rejects.toThrow(/revision changed/u);
    observedRevisions.set(id, 3);
    await expect(
      call({ action: "complete", id, reason: "The museum published its new hours." }),
    ).resolves.toMatchObject({ details: { deleted: true } });
  });

  it("records an unseen topic check without overwriting its schedule", async () => {
    const owner = open(path.join(path.dirname(databasePath), "unseen-check.sqlite"));
    const observedRevisions = new Map<string, number>();
    const tool = createResearchTopicsTool(
      { ...caller, assertInvocationCurrent: assertCurrent },
      assertCurrent,
      {
        member: {
          ledger: owner,
          checkRunId: "unseen-check",
          observedRevisions,
          observationSource: { kind: "chat", sessionId: caller.sessionId },
          assertCurrent,
          withMutationAdmission: (operation) => operation(assertCurrent, admit),
        },
      },
    );
    const call = (input: object) => {
      const prepared = tool.prepareArguments?.(input);
      assert.ok(Check(tool.parameters, prepared));
      return tool.execute("unseen-check", prepared);
    };
    const nextCheck = { atMs: Date.now() + 60_000, reason: "Keep the current schedule." };
    const id = "unseen-topic";
    await call({
      action: "add",
      id,
      title: "Watch fares",
      completionRule: "Fare drops.",
      nextCheck,
    });
    const input = {
      action: "record_check",
      checks: [{ id, observation: "No change." }],
    };
    await expect(call(input)).resolves.toMatchObject({
      details: { topics: [{ id, revision: 1 }] },
    });
    await expect(
      call({ action: "record_check", checks: [{ id, nextCheck: "waiting" }] }),
    ).rejects.toSatisfy((error: unknown) =>
      /^Check checks\.0: .*checks.*expectedRevision/u.test(
        readResearchCheckRefusal(error)?.message ?? "",
      ),
    );
    observedRevisions.set(id, 1);
    await expect(call(input)).resolves.toMatchObject({
      details: { topics: [{ id, replayed: true }] },
    });
    await expect(call({ action: "lookup", id, full: true })).resolves.toMatchObject({
      details: {
        serviceCount: 1,
        nextDueAtMs: nextCheck.atMs,
        monitoringReason: nextCheck.reason,
        observations: expect.arrayContaining([expect.objectContaining({ text: "No change." })]),
      },
    });
    const atMs = nextCheck.atMs + 60_000;
    await expect(
      call({
        action: "record_check",
        updates: [{ id, nextCheck: { atMs, reason: "Rescheduled." } }],
      }),
    ).resolves.toMatchObject({ details: { topics: [{ id }] } });
    await expect(call({ action: "lookup", id })).resolves.toMatchObject({
      details: { nextDueAtMs: atMs, monitoringReason: "Rescheduled." },
    });
  });

  it("accepts clear member Research calls without relaxing write safety", async () => {
    const owner = open(path.join(path.dirname(databasePath), "member-argument-matrix.sqlite"));
    const revisions = new Map([
      ["matrix-observed", 1],
      ["matrix-close", 1],
    ]);
    let retained = 0;
    const tool = createResearchTopicsTool(
      { ...caller, assertInvocationCurrent: assertCurrent },
      assertCurrent,
      {
        member: {
          ledger: owner,
          checkRunId: "synthetic-argument-matrix",
          observedRevisions: revisions,
          observationSource: {
            kind: "automation",
            automationId: "matrix-runner",
            runId: "fixture",
          },
          retainCompletion: async () => {
            retained++;
          },
          assertCurrent,
          withMutationAdmission: (operation) => operation(assertCurrent, admit),
        },
      },
    );
    const call = async (input: object) => {
      const value = tool.prepareArguments?.(input) ?? input;
      if (!Check(tool.parameters, value)) {
        throw new Error("invalid arguments");
      }
      return tool.execute("synthetic-call", value);
    };
    const add = {
      action: "add",
      title: "Watch catalog",
      completionRule: "The catalog goes online.",
    };
    const check = {
      action: "record_check",
      id: "matrix-observed",
      observation: "No listing yet.",
    };
    const complete = { action: "complete", reason: "The catalog is online." };
    for (const id of [
      "matrix-observed",
      "matrix-unseen",
      "matrix-close",
      "matrix-inactive",
      "matrix-monitoring-reason",
      "matrix-monitoring-empty",
    ]) {
      await call({ ...add, id });
    }
    const overdue = Date.now() - 1;
    await call({
      ...add,
      id: "matrix-monitoring-time",
      nextCheck: { atMs: overdue, reason: "Previous schedule." },
    });
    await call({ ...add, id: "matrix-expiring", expiresAtMs: Date.now() - 1 });
    await call({ ...check, id: "matrix-expiring", expectedRevision: 1 });

    const future = Date.now() + 60_000;
    const cases: [string, object, RegExp?][] = [
      ["add: category", { ...add, id: "matrix-category", category: "catalogs", purpose: "watch" }],
      ["add: word count", { ...add, id: "matrix-title", title: "Catalog" }],
      ["add: missing id", add],
      [
        "add: missing title with short title",
        { ...add, title: undefined, shortTitle: "New catalog" },
      ],
      [
        "add: missing title with no alternative",
        { action: "add", completionRule: add.completionRule },
        /invalid arguments/u,
      ],
      ["add: monitoring fields", { ...add, id: "matrix-empty-time", workState: "monitoring" }],
      [
        "add: monitoring due",
        { ...add, id: "matrix-missing-time", monitoringReason: "Await catalog." },
      ],
      [
        "add: current automation id",
        { ...add, id: "matrix-own-id", automationId: "matrix-runner" },
      ],
      [
        "add: other automation id",
        { ...add, id: "matrix-other-id", automationId: "different-automation" },
        /invalid arguments/u,
      ],
      ["add: new information", { ...add, id: "matrix-finding", newInformation: true }],
      ["complete: observed revision", { ...complete, id: "matrix-close" }],
      ["complete: unseen revision", { ...complete, id: "matrix-unseen" }, /revision changed/u],
      [
        "complete: inactive",
        { ...complete, id: "matrix-expiring", expectedRevision: 2 },
        /pending/u,
      ],
      [
        "complete: revision conflict",
        { ...complete, id: "matrix-inactive", expectedRevision: 2 },
        /revision changed/u,
      ],
      ["check: unknown field", { ...check, invented: true }, /invalid arguments/u],
      [
        "check: wrapped fields",
        { action: "record_check", id: check.id, changes: { observation: check.observation } },
      ],
      ...(["expiresAtMs", "notes", "why"] as const).map<[string, object, RegExp]>((field) => [
        `check: edit ${field}`,
        { ...check, [field]: field === "expiresAtMs" ? future : "Edit the brief." },
        /invalid arguments/u,
      ]),
      [
        "check: monitoring/state conflict",
        { ...check, workState: "waiting", nextDueAtMs: future },
        /conflict with workState/u,
      ],
      [
        "check: missing monitoring reason",
        { ...check, id: "matrix-monitoring-reason", expectedRevision: 1, nextDueAtMs: future },
      ],
      [
        "check: missing monitoring due",
        {
          ...check,
          id: "matrix-monitoring-time",
          expectedRevision: 1,
          monitoringReason: "Await catalog.",
        },
      ],
      [
        "check: missing monitoring fields",
        { ...check, id: "matrix-monitoring-empty", expectedRevision: 1, workState: "monitoring" },
      ],
      ["check: inactive", { ...check, id: "matrix-expiring", expectedRevision: 2 }, /pending/u],
      ["check: revision conflict", { ...check, expectedRevision: 2 }, /revision changed/u],
      ["check: unseen revision", { ...check, id: "matrix-unseen" }],
      [
        "check: missing id",
        { action: "record_check", observation: check.observation },
        /invalid arguments/u,
      ],
      [
        "update: notes too long",
        { action: "update", id: check.id, notes: "z".repeat(2001) },
        /2,000/u,
      ],
      [
        "update: revision conflict",
        { action: "update", id: check.id, expectedRevision: 2, notes: "New note." },
        /revision changed/u,
      ],
      ["follow: retired action", { action: "follow", id: check.id }, /invalid arguments/u],
    ];
    for (const [reason, input, refusal] of cases) {
      if (refusal) {
        await expect(call(input), reason).rejects.toThrow(refusal);
      } else {
        await expect(call(input), reason).resolves.toHaveProperty("details");
      }
    }
    await expect(call({ action: "lookup", id: "matrix-monitoring-time" })).resolves.toMatchObject({
      details: {
        monitoringReason: "Await catalog.",
        nextDueAtMs: expect.toSatisfy((value: number) => value > Date.now()),
      },
    });
    revisions.delete("matrix-close");
    await expect(call({ ...complete, id: "matrix-close" })).resolves.toMatchObject({
      details: { id: "matrix-close", deleted: true, replayed: true },
    });
    expect(retained).toBe(1);
    for (const action of ["list", "lookup"]) {
      await expect(call({ action, purpose: "watch" })).resolves.toMatchObject({
        details: { topics: [{ id: "matrix-category" }] },
      });
      await expect(call({ action, purpose: "watch", queries: ["catalog"] })).resolves.toMatchObject(
        {
          details: { topics: [{ id: "matrix-category" }], results: [{ matches: [0] }] },
        },
      );
    }
    await expect(
      call({ action: "list", queries: ["catalog"], category: "catalogs" }),
    ).resolves.toMatchObject({ details: { topics: [{ id: "matrix-category" }] } });
    await expect(
      call({ action: "lookup", aliases: ["catalog"], category: "catalogs" }),
    ).resolves.toMatchObject({
      details: { topics: [{ id: "matrix-category" }], results: [{ matches: [0] }] },
    });
  });

  it("closes an open-ended member goal on inactivity, not after routine checks", async () => {
    const owner = open(path.join(path.dirname(databasePath), "topic-inactivity.sqlite"));
    const id = "watch-availability";
    const span = 14 * 24 * 60 * 60 * 1000;
    const source = { kind: "chat", sessionId: "synthetic-owner-session" } as const;
    const write = (request: unknown, at: number) =>
      owner.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: { request: parseRequest(request), now: at, observationSource: source },
          }),
        () => {},
        true,
        admit,
      );
    const check = { action: "record_check", id, expectedRevision: 1 };
    await expect(
      write(
        {
          action: "add",
          id,
          title: "Watch availability",
          completionRule: "Waiting for an update.",
        },
        now,
      ),
    ).resolves.toMatchObject({
      completionRule: "Close after 14 days without new information.",
      expiresAtMs: now + span,
    });
    await expect(
      write({ ...check, operationId: "routine", observation: "No change." }, now + 1),
    ).resolves.toMatchObject({ expiresAtMs: now + span });
    await expect(
      write(
        {
          ...check,
          operationId: "finding",
          observation: "Provider announced a new location.",
          newInformation: true,
        },
        now + 2,
      ),
    ).resolves.toMatchObject({ expiresAtMs: now + 2 + span });
    await expect(write({ ...check, operationId: "later" }, now + 2 + span)).resolves.toMatchObject({
      status: "expired",
      completionReason: "Closed after 14 days without new information.",
    });
  });

  it("closes Grogu-started goals at the earlier of their deadline and 14 days without news", async () => {
    const owner = open(path.join(path.dirname(databasePath), "started-topic-end.sqlite"));
    const day = 24 * 60 * 60 * 1000;
    const source = { kind: "automation", automationId: "pc", runId: "run" } as const;
    const write = (request: unknown, at: number, observationSource?: typeof source) =>
      owner.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: { request: parseRequest(request), now: at, observationSource },
          }),
        () => {},
        true,
        admit,
      );
    const add = (id: string, fields: object, observationSource?: typeof source) =>
      write(
        { action: "add", id, title: "Watch news story", origin: "automation", ...fields },
        now,
        observationSource,
      );
    const check = (id: string, operationId: string, at: number, revision = 1, news = false) =>
      write(
        {
          action: "record_check",
          id,
          expectedRevision: revision,
          operationId,
          observation: news ? "A new report appeared." : "No change.",
          ...(news && { newInformation: true }),
        },
        at,
      );
    const rule = "Keep open while material facts emerge.";
    const inactive = `${rule} Close after 14 days without new information.`;
    await expect(
      add("news", { completionRule: rule, expiresAtMs: now + 55 * day }, source),
    ).resolves.toMatchObject({ completionRule: inactive, expiresAtMs: now + 14 * day });
    await expect(check("news", "a", now + 13 * day, 1, true)).resolves.toMatchObject({
      expiresAtMs: now + 27 * day,
    });
    await expect(check("news", "b", now + 27 * day)).resolves.toMatchObject({
      status: "expired",
      completionReason: "Closed after 14 days without new information.",
    });
    await expect(
      write({ action: "reopen", id: "news", expectedRevision: 2 }, now + 31 * day),
    ).resolves.toMatchObject({
      status: "active",
      completionRule: inactive,
      expiresAtMs: now + 45 * day,
    });

    await expect(add("imported", { completionRule: rule })).resolves.toMatchObject({
      expiresAtMs: null,
    });
    await expect(check("imported", "a", now + 15 * day)).resolves.toMatchObject({
      status: "expired",
      completionRule: inactive,
    });

    await expect(add("event", { expiresAtMs: now + 10 * day }, source)).resolves.toMatchObject({
      completionRule: null,
      expiresAtMs: now + 10 * day,
    });
    await expect(check("event", "a", now + 9 * day, 1, true)).resolves.toMatchObject({
      status: "active",
      expiresAtMs: now + 10 * day,
    });

    const linked =
      "Close when automation 77056fd5-b3d8-4803-85c5-dc4caac71110 completes or is deleted.";
    await expect(add("linked", { completionRule: linked }, source)).resolves.toMatchObject({
      completionRule: linked,
      expiresAtMs: null,
    });

    await add("dated", {}, source);
    await expect(
      write(
        {
          action: "update",
          updates: [{ id: "dated", expectedRevision: 1, changes: { expiresAtMs: null } }],
        },
        now + day,
      ),
    ).rejects.toMatchObject({ code: "research-check:inactivityDeadline" });
    await expect(
      write(
        {
          action: "update",
          updates: [{ id: "dated", expectedRevision: 1, changes: { expiresAtMs: now + 5 * day } }],
        },
        now + day,
      ),
    ).resolves.toMatchObject({
      topics: [{ id: "dated", completionRule: null, expiresAtMs: now + 5 * day }],
    });
  });

  it("retains topic-local observations stamped by chat and automation authority", async () => {
    const filename = path.join(path.dirname(databasePath), "topic-observations.sqlite");
    const writer = open(filename);
    const input = {
      action: "add",
      id: "shared-watch",
      title: "Course registration watch",
      brief: "Track a verified enrollment confirmation for the winter avalanche course.",
      completionRule: "The provider issues a registration permit.",
      tags: ["snowsport"],
      observation: "The club has not posted dates.",
    };
    const chat = { kind: "chat", sessionId: caller.sessionId } as const;
    await run(input, admit, writer, caller, chat);
    const automation = {
      kind: "automation",
      automationId: "course-watch",
      runId: "watch-run",
      automationName: "Course watch",
    } as const;
    await run(
      {
        action: "update",
        updates: [
          {
            id: "shared-watch",
            expectedRevision: 1,
            changes: {
              shortTitle: "Winter training",
              notes: "Use the provider forecast page.",
              observation: "Checked the club again; no dates. Recheck next week.",
            },
          },
        ],
      },
      admit,
      writer,
      caller,
      automation,
    );
    await writer.close();
    const reader = open(filename);
    for (const query of ["avalanche", "training", "forecast", "permit", "snowsport"]) {
      await expect(
        run({ action: "lookup", queries: [query], status: "active" }, admit, reader),
      ).resolves.toMatchObject({
        topics: [{ id: "shared-watch" }],
        results: [{ matches: [0] }],
      });
    }
    await expect(
      run({ action: "lookup", id: "shared-watch", full: true }, admit, reader),
    ).resolves.toMatchObject({
      observations: [
        {
          atMs: now,
          source: automation,
          text: "Checked the club again; no dates. Recheck next week.",
        },
        { atMs: now, source: chat, text: input.observation },
      ],
    });
    expect(() => parseRequest({ ...input, observationSource: automation })).toThrow();
  });

  it("lists 173 active topics within two pages without dropping or repeating IDs", async () => {
    const owner = open(path.join(path.dirname(databasePath), "topic-list-pages.sqlite"));
    const tool = createResearchTopicsTool(
      { ...caller, assertInvocationCurrent: assertCurrent },
      assertCurrent,
      {
        member: {
          ledger: owner,
          assertCurrent,
          withMutationAdmission: (operation) => operation(assertCurrent, admit),
        },
      },
    );
    const ids = Array.from(
      { length: 173 },
      (_, index) => `topic-${index.toString(16).padStart(24, "0")}`,
    );
    for (const [index, id] of ids.entries()) {
      await run(
        {
          action: "add",
          id,
          title: `Fixtureproject${index} enrollment dates and published application details`,
          ...(index % 2 === 0 && { shortTitle: `Fixtureproject${index} enrollment` }),
          notes: "Compare the next registration window with the official schedule.",
          expiresAtMs: now + 86_400_000,
        },
        admit,
        owner,
      );
    }

    const queryPage = await tool.execute("connector-page", {
      action: "lookup",
      status: "active",
      queries: Array.from({ length: 20 }, (_, index) => `Fixtureproject${index}`),
    });
    expect(queryPage.details).toMatchObject({
      topics: ids.slice(0, 20).map((id) => ({ id, excerpt: expect.any(String) })),
      results: ids.slice(0, 20).map((_, index) => ({ matches: [index] })),
    });
    expect(Buffer.byteLength(JSON.stringify(queryPage.details))).toBeLessThanOrEqual(6_000);

    const seen: string[] = [];
    let after: string | null = null;
    for (let call = 0; call < 2; call++) {
      const { details } = await tool.execute(`list-${call}`, {
        action: "list",
        status: "active",
        ...(after && { after }),
      });
      expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(
        researchTopicPageBytes,
      );
      const page = details as {
        topics: Array<{ id: string }>;
        nextCursor: string | null;
      };
      if (call === 0) {
        expect(page.topics[0]).toEqual({
          id: ids[0],
          title: "Fixtureproject0 enrollment",
          status: "active",
          workState: "ready",
          expiresAtMs: now + 86_400_000,
        });
      }
      for (const topic of page.topics) {
        seen.push(topic.id);
      }
      after = page.nextCursor;
      if (!after) {
        break;
      }
    }
    expect(seen).toEqual(ids);
    expect(after).toBeNull();
  });

  it("batches lookups and updates and finds the topics a producer automation owns", async () => {
    let factory: OpenClawPluginToolFactory<2> | undefined;
    researchPlugin.register(
      createTestPluginApi({
        id: "research-topics",
        pluginConfig: { ledgerMode: "member" },
        runtimeSource,
        registerTool: (registration) => {
          if (
            typeof registration === "object" &&
            "contextVersion" in registration &&
            registration.contextVersion === 2
          ) {
            factory = registration;
          }
        },
      }),
    );
    const filename = path.join(path.dirname(databasePath), "topic-batches.sqlite");
    const source = (automationId: string) =>
      ({ kind: "automation", automationId, runId: `${automationId}-run` }) as const;
    const tool = (
      owner: ResearchLedger,
      binding: Omit<ResearchMemberBinding, "ledger" | "assertCurrent" | "withMutationAdmission">,
    ) => {
      const created = factory?.create({
        ...caller,
        assertInvocationCurrent: assertCurrent,
        toolRuntimeBindings: {
          "research-topics": {
            ledger: owner,
            assertCurrent,
            withMutationAdmission: (operation) => operation(assertCurrent, admit),
            ...binding,
          } satisfies ResearchMemberBinding,
        },
      });
      if (!created || Array.isArray(created)) {
        throw new Error("Expected the registered Research tool");
      }
      return created;
    };
    const empty = open(path.join(path.dirname(databasePath), "topic-batches-empty.sqlite"));
    await expect(run({ action: "lookup", queries: ["avalanche"] }, admit, empty)).resolves.toEqual({
      topics: [],
      results: [{ matches: [] }],
    });
    await empty.close();
    const writer = open(filename);
    const producer = tool(writer, {
      producer: true,
      observationSource: source("personal-connections"),
      retainCompletion: retain,
    });
    for (const [id, title] of [
      ["ski-course", "Avalanche course booking"],
      ["rail-fares", "Rail fare watch"],
    ]) {
      await producer.execute(`add-${id}`, {
        action: "add",
        id,
        title,
        completionRule: `${title} is confirmed.`,
      });
    }
    await run(
      { action: "add", id: "chat-topic", title: "Avalanche gear list", completionRule: "Done." },
      admit,
      writer,
    );
    // A managed research pass also runs as an automation, but does not take ownership.
    await tool(writer, { observationSource: source("managed-research") }).execute("pass", {
      action: "update",
      updates: [{ id: "rail-fares", expectedRevision: 1, changes: { priority: "high" } }],
    });
    await writer.close();

    const reader = open(filename);
    const checkerId = "synthetic-check";
    await reader.setCheckTopics(
      {
        checkerId,
        topics: (await reader.checkTopics({}, assertCurrent)).filter(
          ({ id }) => id !== "chat-topic",
        ),
      },
      assertCurrent,
      admit,
    );
    const overflowTool = tool(reader, { overflowCheckerId: checkerId });
    const research = tool(reader, {
      observationSource: source("managed-research"),
      enabledCheckerIds: async () => [checkerId],
    });
    const check = {
      action: "record_check",
      operationId: "scheduled-fare-check",
      id: "rail-fares",
      expectedRevision: 2,
      observation: "Confirmed the current fare.",
      newInformation: true,
    };
    await expect(
      research.execute("mixed-due-check", {
        action: "record_check",
        operationId: "mixed-due-check",
        updates: [
          {
            id: check.id,
            expectedRevision: check.expectedRevision,
            observation: "No fare change.",
          },
          { id: "chat-topic", expectedRevision: 1, observation: "No gear changes." },
        ],
      }),
    ).resolves.toMatchObject({
      details: {
        topics: [
          { id: check.id, skipped: "assigned_checker" },
          { id: "chat-topic", status: "active" },
        ],
      },
    });
    await expect(
      research.execute("verify-due-check", { action: "lookup", id: "chat-topic" }),
    ).resolves.toMatchObject({ details: { lastCheckedAtMs: expect.any(Number) } });
    await expect(
      research.execute("new-fare-evidence", {
        ...check,
        operationId: "managed-fare-evidence",
        monitoringReason: "Check the next fare release.",
        nextDueAtMs: Date.now() + 60_000,
      }),
    ).resolves.toMatchObject({
      details: {
        workState: "ready",
        lastCheckedAtMs: null,
        nextDueAtMs: null,
        observations: expect.arrayContaining([
          expect.objectContaining({ source: source("managed-research"), text: check.observation }),
        ]),
      },
    });
    await expect(overflowTool.execute("assigned-check", check)).resolves.toMatchObject({
      details: { lastCheckedAtMs: expect.any(Number) },
    });
    await expect(
      overflowTool.execute("first-assigned", { action: "list", limit: 1 }),
    ).resolves.toMatchObject({ details: { topics: [{ id: "rail-fares" }] } });
    await expect(
      overflowTool.execute("next-assigned", { action: "list", after: "rail-fares" }),
    ).resolves.toMatchObject({ details: { topics: [{ id: "ski-course" }] } });
    await expect(
      tool(reader, {}).execute("normal-list", { action: "list", limit: 1 }),
    ).resolves.toMatchObject({ details: { topics: [{ id: "chat-topic" }] } });
    await expect(
      run({ action: "lookup", queries: ["avalanche", "ski-course", "zzz"] }, admit, reader),
    ).resolves.toMatchObject({
      topics: [{ id: "chat-topic" }, { id: "ski-course" }],
      results: [{ matches: [0, 1] }, { exact: true, matches: [1] }, { matches: [] }],
    });
    const owned = await run(
      { action: "lookup", automationId: "personal-connections", status: "active" },
      admit,
      reader,
    );
    expect(owned).toMatchObject({ results: [] });
    expect((owned as { topics: { id: string }[] }).topics.map(({ id }) => id).toSorted()).toEqual([
      "rail-fares",
      "ski-course",
    ]);

    await expect(
      run(
        {
          action: "update",
          updates: [
            { id: "ski-course", expectedRevision: 1, changes: { priority: "high" } },
            { id: "rail-fares", expectedRevision: 1, changes: { priority: "low" } },
          ],
        },
        admit,
        reader,
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/^updates\.1 \(rail-fares\): /u),
      code: "research-check:revision",
    });
    await expect(run({ action: "lookup", id: "ski-course" }, admit, reader)).resolves.toMatchObject(
      {
        revision: 1,
      },
    );
    await expect(
      run(
        {
          action: "update",
          updates: [
            { id: "ski-course", expectedRevision: 1, changes: { priority: "high" } },
            { id: "rail-fares", expectedRevision: 2, changes: { priority: "low" } },
          ],
        },
        admit,
        reader,
      ),
    ).resolves.toMatchObject({
      topics: [
        { id: "ski-course", revision: 2 },
        { id: "rail-fares", revision: 3 },
      ],
    });
    const news = tool(reader, { producer: true, observationSource: source("news") });
    await news.execute("add-workshop", {
      action: "add",
      id: "workshop-booking",
      title: "Ceramics workshop booking",
      completionRule: "The member has booked the workshop.",
    });
    const selected = (await reader.checkTopics({}, assertCurrent)).filter(
      ({ id, checkerId: owner }) => id === "workshop-booking" || owner === checkerId,
    );
    await reader.setCheckTopics({ checkerId, topics: selected }, assertCurrent, admit);
    const connections = tool(reader, {
      producer: true,
      observationSource: source("personal-connections"),
      retainCompletion: retain,
    });
    await expect(
      connections.execute("match-confirmation", {
        action: "lookup",
        queries: ["ceramics workshop"],
        status: "active",
      }),
    ).resolves.toMatchObject({ details: { topics: [{ id: "workshop-booking", revision: 1 }] } });
    const confirmation = "The provider emailed a confirmation for the member's workshop booking.";
    await connections.execute("save-confirmation", {
      action: "update",
      updates: [
        {
          id: "workshop-booking",
          expectedRevision: 1,
          changes: { observation: confirmation, newInformation: true },
        },
      ],
    });
    await expect(
      connections.execute("verify-finding", {
        action: "lookup",
        id: "workshop-booking",
        full: true,
      }),
    ).resolves.toMatchObject({
      details: {
        revision: 2,
        observations: [
          { source: { automationId: "personal-connections" }, text: confirmation },
          { source: { automationId: "news" }, text: "Created the topic." },
        ],
      },
    });
    await expect(
      connections.execute("close-booking", {
        action: "complete",
        id: "workshop-booking",
        expectedRevision: 2,
        reason: confirmation,
      }),
    ).resolves.toMatchObject({ details: { id: "workshop-booking", deleted: true } });
    await news.execute("add-fares-duplicate", {
      action: "add",
      id: "rail-fares-duplicate",
      title: "Rail fare watch",
      completionRule: "The rail fare drops.",
      findingsRef: "private-fare-comparison",
      observation: "News recorded the latest fare.",
    });
    const findings: TopicObservation[] = [];
    const firstFindingAt = Date.now() + 1_000;
    for (let round = 0; round < 7; round += 1) {
      for (const [id, revision, producerId] of [
        ["rail-fares", 3 + round, "personal-connections"],
        ["rail-fares-duplicate", 1 + round, "news"],
      ] as const) {
        const finding = {
          atMs: firstFindingAt + findings.length,
          source: source(producerId),
          text: `Verified fare ${round + 1} for ${id}.`,
        };
        await run(
          {
            action: "update",
            updates: [{ id, expectedRevision: revision, changes: { observation: finding.text } }],
          },
          admit,
          reader,
          caller,
          finding.source,
          finding.atMs,
        );
        findings.push(finding);
      }
    }
    const merge = {
      action: "merge",
      id: "rail-fares",
      expectedRevision: 10,
      sourceId: "rail-fares-duplicate",
      sourceRevision: 8,
      changes: { title: "Rail fare watch", brief: "Keep the latest verified fare." },
    };
    const lookup = (id: string) =>
      connections.execute(`read-${id}`, { action: "lookup", id, full: true });
    const before = await Promise.all([lookup(merge.id), lookup(merge.sourceId)]);
    for (const topic of before) {
      expect(topic.details).toHaveProperty("observations.length", 8);
    }
    const summary = await connections.execute("read-summary", { action: "lookup", id: merge.id });
    const detail = before[0]!;
    expect(summary.details).toMatchObject({
      id: merge.id,
      revision: 10,
      checkedBy: "Research",
    });
    expect(summary.details).toHaveProperty("observations.length", 3);
    expect(summary.details).not.toHaveProperty("brief");
    const bytes = (result: typeof detail) => Buffer.byteLength(JSON.stringify(result.details));
    expect(bytes(summary)).toBeLessThan(2_000);
    expect(bytes(summary)).toBeLessThan(bytes(detail));
    await expect(
      connections.execute("stale-merge", { ...merge, sourceRevision: 7 }),
    ).rejects.toThrow(/revision changed/u);
    expect(await Promise.all([lookup(merge.id), lookup(merge.sourceId)])).toEqual(before);
    expect(Check(connections.parameters, merge)).toBe(true);
    await expect(connections.execute("merge-duplicates", merge)).resolves.toMatchObject({
      details: { id: merge.id, revision: 11, mergedId: merge.sourceId },
    });
    const kept = await lookup(merge.id);
    expect(kept).toMatchObject({
      details: {
        findingsRef: "private-fare-comparison",
        observations: findings.slice(-8).toReversed(),
      },
    });
    await expect(lookup(merge.sourceId)).rejects.toThrow(/Unknown research topic/u);

    const checkOwner = open(path.join(path.dirname(databasePath), "due-summaries.sqlite"));
    const checker = tool(checkOwner, { observationSource: source("managed-research") });
    const savedSteps = "Read the provider timetable and compare the latest date.";
    const brief = `${"Keep this working summary current. ".repeat(19)}\n\n${savedSteps}\n\n${"Older evidence. ".repeat(140)}`;
    const ids = Array.from({ length: 8 }, (_, index) => `check-topic-${index}`);
    for (const id of ids) {
      await checker.execute(`add-${id}`, {
        action: "add",
        id,
        title: `Fixture topic ${id}`,
        brief,
        completionRule: "The next timetable is verified.",
        observation: "The previous timetable still applies.",
      });
    }
    const due = await checker.execute("due-window", { action: "due", limit: ids.length });
    expect(due.details).toMatchObject({
      topics: ids.map((id) => ({
        id,
        revision: 1,
        briefExcerpt: expect.stringContaining(savedSteps),
        observations: [{ text: "The previous timetable still applies." }],
      })),
    });
    expect(due.details).not.toHaveProperty("omitted");
    const receipt = await checker.execute("check-window", {
      action: "record_check",
      operationId: "check-window",
      updates: ids.map((id) => ({ id, expectedRevision: 1, observation: "No new timetable." })),
    });
    expect(receipt.details).toMatchObject({
      topics: ids.map((id) => ({ id, revision: 1, status: "active" })),
    });
    expect(bytes(due) + bytes(receipt)).toBeLessThan(22_000);

    const additionalIds = Array.from({ length: 16 }, (_, index) =>
      `later-topic-${index}`.padEnd(96, "x"),
    );
    const longFinding = "Verified the published date with the regulator. ".repeat(18);
    for (const id of additionalIds) {
      await checker.execute(`add-${id}`, {
        action: "add",
        id,
        title: "Future timetable publication status",
        brief,
        notes: longFinding,
        completionRule: longFinding,
        observation: longFinding,
      });
    }
    const allIds = [...ids, ...additionalIds];
    for (const operationId of ["check-fixture-history-1", "check-fixture-history-2"]) {
      await checker.execute(operationId, {
        action: "record_check",
        operationId,
        updates: additionalIds.map((id) => ({
          id,
          expectedRevision: 1,
          observation: `${operationId}: ${longFinding}`,
        })),
      });
    }
    let remainingIds = allIds;
    const readIds: string[] = [];
    for (let call = 0; remainingIds.length && call < 3; call++) {
      const page = await checker.execute(`read-batch-${call}`, {
        action: "lookup",
        ids: remainingIds,
      });
      expect(bytes(page)).toBeLessThanOrEqual(22_000);
      const details = page.details as { topics: { id: string }[]; remainingIds?: string[] };
      readIds.push(...details.topics.map(({ id }) => id));
      remainingIds = details.remainingIds ?? [];
    }
    expect(readIds).toEqual(allIds);
    const [denseId] = additionalIds;
    const single = await checker.execute("single-summary", { action: "lookup", id: denseId });
    await expect(
      checker.execute("batch-summary", { action: "lookup", ids: [denseId] }),
    ).resolves.toMatchObject({ details: { topics: [single.details] } });
    await expect(
      checker.execute("read-missing", { action: "lookup", ids: [ids[0], "missing"] }),
    ).resolves.toMatchObject({
      details: { topics: [{ id: ids[0] }, { id: "missing", status: "missing" }] },
    });

    const largeBrief = 'Archived synthetic 📰 result: "unchanged".\n'.repeat(650);
    const largeId = "large-archived-topic";
    const large = {
      action: "add",
      id: largeId,
      title: "Large archived topic",
      brief: "Check the registry for the latest price.",
    } as const;
    const archivePath = path.join(path.dirname(databasePath), "legacy-research-text.sqlite");
    const archive = open(archivePath);
    const legacyId = "legacy-brief";
    await run(large, admit, archive);
    await run({ ...large, id: legacyId }, admit, archive);
    await archive.close();
    const findingAt = Date.now();
    const texts = Array.from({ length: 5 }, (_, i) => `${i}: ${"値".repeat(1_750)}`);
    const database = openNodeSqliteDatabase(archivePath, undefined, {
      version: 1,
      encryption: "required",
      environment: workerContext.stateContext.environment,
    });
    try {
      const aad = JSON.stringify(["research-member-storage-v1", "synthetic-member", "research"]);
      const payload = database
        .prepare("SELECT payload FROM member_ledger WHERE singleton=1")
        .get()?.payload;
      if (!(payload instanceof Uint8Array)) {
        throw new Error("Expected an encrypted legacy fixture.");
      }
      const state: unknown = JSON.parse(openSqliteStorageBytes(database, payload, aad).toString());
      const rows: unknown = Array.isArray(state) && state[1];
      if (!Array.isArray(rows) || !rows.every(Array.isArray)) {
        throw new Error("Expected archived topic rows.");
      }
      const historyRow = rows.find((row) => row[0] === largeId);
      const briefRow = rows.find((row) => row[0] === legacyId);
      if (!historyRow || !briefRow) {
        throw new Error("Expected a topic for each legacy text case.");
      }
      historyRow[29] = JSON.stringify(
        texts.toReversed().map((text) => ({
          atMs: findingAt,
          source: source("managed-research"),
          text,
        })),
      );
      briefRow[2] = largeBrief;
      database
        .prepare("UPDATE member_ledger SET payload=? WHERE singleton=1")
        .run(sealSqliteStorageBytes(database, Buffer.from(JSON.stringify(state)), aad));
    } finally {
      database.close();
    }
    const archived = open(archivePath);
    const archiveChecker = tool(archived, { observationSource: source("managed-research") });
    const head = await archiveChecker.execute("full-with-history", {
      action: "lookup",
      id: largeId,
      full: true,
    });
    expect(bytes(head)).toBeLessThanOrEqual(22_000);
    const raw = await archived.readTopicDetail(largeId, assertCurrent);
    expect(raw?.observations).toEqual(
      expect.arrayContaining(texts.map((text) => expect.objectContaining({ text }))),
    );
    const headDetails = head.details as {
      observations: unknown[];
      nextFinding: { beforeFinding: number; skipAtFinding: number };
    };
    expect(head.details).toMatchObject({
      brief: large.brief,
      nextFinding: { beforeFinding: findingAt, skipAtFinding: headDetails.observations.length },
      remainingFindings: raw!.observations.length - headDetails.observations.length,
    });
    const tail = await archiveChecker.execute("older-history", {
      action: "lookup",
      id: largeId,
      full: true,
      ...headDetails.nextFinding,
    });
    expect(tail.details).toMatchObject({
      id: largeId,
      observations: raw!.observations.slice(headDetails.observations.length),
    });
    expect(tail.details).not.toHaveProperty("brief");
    const legacyPage = await archiveChecker.execute("read-legacy-brief", {
      action: "lookup",
      id: legacyId,
      full: true,
    });
    expect(bytes(legacyPage)).toBeLessThanOrEqual(22_000);
    expect(legacyPage.details).toMatchObject({
      briefTruncated: true,
      brief: expect.stringMatching(/…$/u),
    });
    const legacyCheck = {
      action: "record_check",
      id: legacyId,
      expectedRevision: 1,
      operationId: "check-legacy-brief",
    };
    await expect(
      archiveChecker.execute("oversized-finding", {
        ...legacyCheck,
        observation: "値".repeat(401),
      }),
    ).rejects.toThrow(/Shorten observation to 1200 UTF-8 bytes/u);
    await archiveChecker.execute("normal-legacy-check", {
      ...legacyCheck,
      observation: "No new finding.",
    });
    expect(await archived.readTopicDetail(legacyId, assertCurrent)).toMatchObject({
      brief: largeBrief,
      revision: 1,
    });
    const replace = (replacement: string) => ({
      action: "update",
      updates: [{ id: legacyId, expectedRevision: 1, changes: { brief: replacement } }],
    });
    await expect(
      archiveChecker.execute("oversized-rewrite", replace("値".repeat(1025))),
    ).rejects.toThrow(/Shorten brief to 3072 UTF-8 bytes/u);
    await archiveChecker.execute("reconcile-legacy-brief", replace(large.brief));
    expect(await archived.readTopicDetail(legacyId, assertCurrent)).toMatchObject({
      brief: large.brief,
      revision: 2,
    });
  });

  it("accepts a slightly long observation and a null monitoring reason on the first call", async () => {
    const owner = open(path.join(path.dirname(databasePath), "topic-tolerant-args.sqlite"));
    const id = "tolerant-args";
    await run(
      {
        action: "add",
        id,
        title: "Tolerant arguments",
        workState: "monitoring",
        monitoringReason: "Watch for the release.",
        nextDueAtMs: now + 60_000,
        completionRule: "A person confirms the task is done.",
      },
      admit,
      owner,
    );
    await expect(
      run(
        {
          action: "update",
          updates: [
            {
              id,
              expectedRevision: 1,
              changes: {
                observation: "o".repeat(1_074),
                workState: "ready",
                monitoringReason: null,
                nextDueAtMs: null,
              },
            },
          ],
        },
        admit,
        owner,
        caller,
        { kind: "automation", automationId: "pc", runId: "run" },
      ),
    ).resolves.toMatchObject({
      topics: [{ id, workState: "ready", nextDueAtMs: null }],
    });
    await expect(run({ action: "lookup", id, full: true }, admit, owner)).resolves.toMatchObject({
      observations: [{ text: "o".repeat(1_074) }],
    });
    await owner.close();
  });

  it("expires a waiting topic without treating its deadline as evidence or delivery", async () => {
    const owner = open(path.join(path.dirname(databasePath), "topic-expiry.sqlite"));
    const id = "day-limited";
    await run(
      {
        action: "add",
        id,
        title: "Short follow-up",
        workState: "waiting",
        expiresAtMs: now,
        notes: "Keep these observations.",
        completionRule: "A person confirms the task is done.",
      },
      admit,
      owner,
    );
    await expect(run({ action: "due" }, admit, owner)).resolves.toMatchObject({
      topics: [{ id, expiresAtMs: now }],
    });
    await expect(
      run(
        {
          action: "complete",
          id,
          expectedRevision: 1,
          reason: "Synthetic evidence",
        },
        admit,
        owner,
      ),
    ).rejects.toThrow("topic expired");
    const post = (expectedRevision: number) =>
      owner.run(
        (scope) =>
          scope.execute({
            type: "hostStagePublication",
            input: {
              source: { kind: "automation", automationId: "watch", runId: "synthetic-run" },
              topic: { id, expectedRevision, createdAtMs: now, completionId: null },
              destination: { kind: "main", ...mainSession, lifecycleRevision: null },
              mainSession,
              operationId: "deadline-post",
              message: "Must not publish an expired finding.",
              now,
            },
          }),
        assertCurrent,
        true,
        admit,
        retain,
      );
    await expect(post(1)).rejects.toThrow("topic expired");
    await expect(
      run(
        {
          action: "record_check",
          id,
          expectedRevision: 1,
          operationId: "deadline-check",
        },
        admit,
        owner,
      ),
    ).resolves.toMatchObject({ status: "expired", notes: "Keep these observations." });
    await expect(post(2)).rejects.toThrow("topic expired");
    await expect(run({ action: "due" }, admit, owner)).resolves.toEqual({ topics: [] });
  });

  it("persists a real chat source without inventing a topic or automation and binds only that run", async () => {
    const filename = path.join(path.dirname(databasePath), "chat-publication.sqlite");
    let owner = open(filename);
    const input: HostResultPost = {
      source: {
        kind: "chat",
        ...caller,
        lifecycleRevision: "chat-generation",
        runId: "chat-run",
      },
      destination: { kind: "main", ...mainSession, lifecycleRevision: "main-generation" },
      mainSession,
      operationId: "chat-post",
      message: "Synthetic chat finding",
      now,
    };
    const stage = (post = input) =>
      owner.run(
        (scope) => scope.execute({ type: "hostStagePublication", input: post }),
        assertCurrent,
        true,
        admit,
        retain,
      );
    const page = () =>
      owner.run(
        (scope) => scope.execute({ type: "memberPublications", input: { limit: 10 } }),
        assertCurrent,
        false,
      );
    const staged = await stage();
    if (typeof staged !== "object" || staged === null) {
      throw new Error("Expected a staged publication receipt");
    }
    await owner.close();
    owner = open(filename);
    expect(await stage()).toMatchObject({ ...staged, replayed: true });
    await expect(stage({ ...input, message: "Different finding" })).rejects.toMatchObject({
      code: "research-check:publicationOperationConflict",
    });
    const [publication] = (await page()).operations;
    expect(publication).toMatchObject({
      automationId: null,
      topicId: null,
      sourceSessionKey: caller.sessionKey,
      sourceSessionId: caller.sessionId,
      sourceLifecycleRevision: "chat-generation",
      resultId: null,
      receiptJson: null,
    });
    if (!publication) {
      throw new Error("Expected the persisted chat publication");
    }
    const bind = (runId: string) =>
      owner.run(
        (scope) =>
          scope.execute({
            type: "hostBindPublications",
            input: {
              operationId: publication.operationId,
              automationId: null,
              runId,
              resultId: "native-chat-response",
            },
          }),
        assertCurrent,
        true,
        admit,
        retain,
      );
    await expect(bind("different-run")).rejects.toThrow();
    expect((await page()).operations[0]?.resultId).toBeNull();
    await bind(input.source.runId);
    expect((await page()).operations[0]?.resultId).toBe("native-chat-response");
    const encrypted = readFileSync(filename);
    for (const secret of [caller.sessionKey, caller.sessionId, input.message]) {
      expect(encrypted.includes(Buffer.from(secret))).toBe(false);
    }
  });

  it("keeps private topic fields encrypted and authenticates reopen", async () => {
    const missingPath = path.join(path.dirname(databasePath), "missing-member.sqlite");
    const missing = open(missingPath);
    expect(await missing.storedBytes(assertCurrent, true)).toBe(0);
    expect(existsSync(missingPath)).toBe(false);
    const secrets = [
      "private-title",
      "private-brief",
      "private-why",
      "private-notes",
      "private-findings",
      "private-rule",
      "private-notify",
      "private-alias",
      "private-tag",
      "private-source",
      caller.sessionKey,
      caller.sessionId,
      "private-message-id",
      mainSession.sessionKey,
      mainSession.sessionId,
    ];
    await run({ action: "source_set", id: "private-source", minimumIntervalMinutes: 1 });
    await run({
      action: "add",
      id: "encrypted",
      title: secrets[0],
      brief: secrets[1],
      why: secrets[2],
      notes: secrets[3],
      findingsRef: secrets[4],
      completionRule: secrets[5],
      notifyBar: secrets[6],
      aliases: [secrets[7]],
      tags: [secrets[8]],
      sourceIds: [secrets[9]],
      sessionRefs: [{ ...caller, messageId: "private-message-id" }],
    });
    for (const filename of readdirSync(path.dirname(databasePath))) {
      if (!filename.startsWith("ledger.sqlite")) {
        continue;
      }
      const bytes = readFileSync(path.join(path.dirname(databasePath), filename));
      for (const secret of secrets) {
        expect(bytes.includes(Buffer.from(secret)), `${filename}: ${secret}`).toBe(false);
      }
    }
    await expect(run({ action: "lookup", queries: ["private-title"] })).resolves.toMatchObject({
      topics: expect.arrayContaining([expect.objectContaining({ id: "encrypted" })]),
    });
    await ledger.close();
    const wrongKeyPath = path.join(path.dirname(path.dirname(databasePath)), "wrong-key");
    writeFileSync(wrongKeyPath, Buffer.alloc(32, 72), { mode: 0o600 });
    const wrong = open(databasePath, {
      ...workerContext,
      stateContext: {
        environment: {
          ...workerContext.stateContext.environment,
          OPENCLAW_PROTECTED_STORAGE_KEY_FILE: wrongKeyPath,
        },
      },
    });
    await expect(run({ action: "lookup", id: "encrypted" }, admit, wrong)).rejects.toThrow("key");
    const wrongLane = open(databasePath, workerContext, "synthetic-member", "other-lane");
    await expect(run({ action: "lookup", id: "encrypted" }, admit, wrongLane)).rejects.toThrow(
      "key",
    );
    const wrongMember = open(databasePath, workerContext, "other-member");
    await expect(run({ action: "lookup", id: "encrypted" }, admit, wrongMember)).rejects.toThrow(
      "key",
    );
    ledger = open(databasePath);
    await expect(run({ action: "lookup", queries: ["private-title"] })).resolves.toMatchObject({
      topics: expect.arrayContaining([expect.objectContaining({ id: "encrypted" })]),
    });
    await expect(run({ action: "lookup", id: "encrypted", full: true })).resolves.toMatchObject({
      title: "private-title",
      brief: "private-brief",
    });
    await run({
      action: "complete",
      id: "encrypted",
      expectedRevision: 1,
      reason: "Verified evidence.",
    });
    await expect(run({ action: "add", id: "encrypted", title: "Late producer" })).rejects.toThrow(
      "closed",
    );
  });

  it("returns an old pending evidence completion to ready work and lets it close", async () => {
    const filename = path.join(path.dirname(databasePath), "old-pending.sqlite");
    const id = "old-pending";
    let owner = open(filename);
    await run(
      { action: "add", id, title: "Old pending topic", completionRule: "Verified externally." },
      admit,
      owner,
    );
    const closure = {
      action: "complete",
      id: "already-closed",
      reason: "Checked the old catalog.",
    };
    await run(
      { action: "add", id: closure.id, title: "Old catalog", completionRule: "Catalog published." },
      admit,
      owner,
    );
    await run({ ...closure, expectedRevision: 1 }, admit, owner);
    await owner.close();
    const database = openNodeSqliteDatabase(filename, undefined, {
      version: 1,
      encryption: "required",
      environment: workerContext.stateContext.environment,
    });
    try {
      const aad = JSON.stringify(["research-member-storage-v1", "synthetic-member", "research"]);
      const payload = database
        .prepare("SELECT payload FROM member_ledger WHERE singleton=1")
        .get()?.payload;
      if (!(payload instanceof Uint8Array)) {
        throw new Error("Expected the encrypted topic fixture");
      }
      const state: unknown = JSON.parse(openSqliteStorageBytes(database, payload, aad).toString());
      if (!Array.isArray(state) || !Array.isArray(state[1]?.[0])) {
        throw new Error("Expected a v100 topic row");
      }
      const row = state[1][0];
      const deadline = Date.now() - 1_000;
      row[8] = "waiting";
      row[9] = "completion_pending";
      row[15] = deadline - 2;
      row[16] = deadline - 1;
      row[24] = "legacy-completion";
      row[25] = "Legacy evidence.";
      row[27] = deadline - 1;
      row[28] = deadline;
      row.pop(); // v100 topics had no checker column.
      database.exec("PRAGMA user_version=100");
      database
        .prepare("UPDATE member_ledger SET payload=? WHERE singleton=1")
        .run(sealSqliteStorageBytes(database, Buffer.from(JSON.stringify(state)), aad));
    } finally {
      database.close();
    }
    owner = open(filename);
    const priorCommits = commits.length;
    await expect(run(closure, admit, owner)).resolves.toMatchObject({
      deleted: true,
      replayed: true,
    });
    expect(commits).toHaveLength(priorCommits);
    await expect(run({ action: "due" }, admit, owner)).resolves.toMatchObject({
      topics: [{ id, workState: "ready", revision: 2 }],
    });
    await expect(run({ action: "lookup", id, full: true }, admit, owner)).resolves.toMatchObject({
      completionId: null,
      completionReason: null,
      expiresAtMs: null,
      checkerId: null,
    });
    await expect(
      run(
        { action: "complete", id, expectedRevision: 2, reason: "Evidence verified again." },
        admit,
        owner,
      ),
    ).resolves.toMatchObject({ deleted: true });
    await owner.close();
    owner = open(filename);
    await expect(owner.readTopic(id, assertCurrent)).resolves.toMatchObject({ topic: null });
  });

  it("uses the renamed topic heading for staged publications", async () => {
    const owner = open(path.join(path.dirname(databasePath), "publication-heading.sqlite"));
    const id = "topic-heading";
    await run(
      {
        action: "add",
        id,
        title: "Old event name",
        shortTitle: "Old event",
        completionRule: "Done.",
      },
      admit,
      owner,
    );
    const publication = () =>
      owner.run(
        (scope) => scope.execute({ type: "publication", input: { id } }),
        assertCurrent,
        false,
      );
    await run(
      { action: "update", updates: [{ id, expectedRevision: 1, changes: { title: "New event" } }] },
      admit,
      owner,
    );
    await expect(publication()).resolves.toMatchObject({ title: "New event", shortTitle: null });
    await run(
      {
        action: "update",
        updates: [
          {
            id,
            expectedRevision: 2,
            changes: { title: "Final event name", shortTitle: "Final event" },
          },
        ],
      },
      admit,
      owner,
    );
    await expect(publication()).resolves.toMatchObject({
      title: "Final event name",
      shortTitle: "Final event",
    });
  });

  it("reserves scheduled check offers across runs and preserves other posts", async () => {
    const filename = path.join(path.dirname(databasePath), "publication-offers.sqlite");
    let owner = open(filename);
    for (const id of ["price", "date", "linked", "merged-price", "retired"]) {
      await run(
        {
          action: "add",
          id,
          title: id,
          completionRule: "Confirmed.",
          ...(id === "merged-price" && { expiresAtMs: now + 60_000 }),
        },
        admit,
        owner,
      );
    }
    const topics = await owner.checkTopics({}, assertCurrent);
    await owner.setCheckTopics(
      { checkerId: "known-checker", topics: topics.filter(({ id }) => id === "linked") },
      assertCurrent,
      admit,
    );
    const stage = async (id: string, runId: string) => {
      const { revision, createdAtMs, completionId } = await owner.run(
        (scope) => scope.execute({ type: "publication", input: { id } }),
        assertCurrent,
        false,
      );
      return owner.run(
        (scope) =>
          scope.execute({
            type: "hostStagePublication",
            input: {
              source: { kind: "automation", automationId: "fixture-research", runId },
              topic: { id, expectedRevision: revision, createdAtMs, completionId },
              destination: { ...mainSession, kind: "main", lifecycleRevision: null },
              mainSession,
              operationId: id,
              message: "The operator confirmed the official bulletin.",
              suggestScheduledCheck: true,
              now,
            },
          }),
        assertCurrent,
        true,
        admit,
        retain,
      );
    };
    const first = await stage("price", "first");
    assert.ok(
      first &&
        typeof first === "object" &&
        "operationId" in first &&
        typeof first.operationId === "string",
    );
    const operationId = first.operationId;
    await expect(stage("price", "first")).resolves.toMatchObject({
      operationId,
      replayed: true,
    });
    await stage("date", "first");
    await owner.close();
    owner = open(filename);
    await stage("price", "second");
    await stage("linked", "second");
    await stage("date", "second");
    const page = await owner.run(
      (scope) => scope.execute({ type: "memberPublications", input: { limit: 10 } }),
      assertCurrent,
      false,
    );
    expect(
      page.operations
        .map(
          ({ runId, topicId, scheduledCheckOffer }) => `${runId}:${topicId}:${scheduledCheckOffer}`,
        )
        .toSorted(),
    ).toEqual([
      "first:date:0",
      "first:price:1",
      "second:date:1",
      "second:linked:0",
      "second:price:0",
    ]);
    const write = <T>(operation: Parameters<typeof owner.run<T>>[0]) =>
      owner.run(operation, assertCurrent, true, admit, retain);
    const bind = (id: string, runId: string) =>
      write((scope) =>
        scope.execute({
          type: "hostBindPublications",
          input: {
            operationId: id,
            automationId: "fixture-research",
            runId,
            resultId: `${runId}-result`,
          },
        }),
      );
    const confirm = (id: string, runId: string) =>
      write((scope) =>
        scope.execute({
          type: "hostConfirmPublication",
          input: {
            operationId: id,
            resultId: `${runId}-result`,
            receipt: {
              ...mainSession,
              kind: "owner_inbox",
              messageId: `published-${runId}`,
              completedAtMs: now,
            },
          },
        }),
      );
    await bind(operationId, "first");
    await run(
      {
        action: "merge",
        id: "merged-price",
        expectedRevision: 1,
        sourceId: "price",
        sourceRevision: 1,
        changes: { title: "Merged price", brief: "Continue the price check." },
      },
      admit,
      owner,
    );
    await stage("merged-price", "third");
    await confirm(operationId, "first");
    const offers = await owner.run(
      (scope) =>
        scope.execute({
          type: "memberPublications",
          input: { includeConfirmed: true, activeOfferAtMs: now, limit: 10 },
        }),
      assertCurrent,
      false,
    );
    expect(offers.operations).toEqual([
      expect.objectContaining({
        operationId,
        topicId: "merged-price",
        receiptJson: expect.stringContaining("published-first"),
      }),
    ]);
    const pending = await owner.run(
      (scope) => scope.execute({ type: "memberPublications", input: { runId: "third", limit: 1 } }),
      assertCurrent,
      false,
    );
    expect(pending.operations).toEqual([
      expect.objectContaining({ topicId: "merged-price", scheduledCheckOffer: 0 }),
    ]);
    const expired = await owner.run(
      (scope) =>
        scope.execute({
          type: "memberPublications",
          input: { includeConfirmed: true, activeOfferAtMs: now + 60_000, limit: 10 },
        }),
      assertCurrent,
      false,
    );
    expect(expired.operations).toEqual([]);
    await run(
      {
        action: "merge",
        id: "merged-price",
        expectedRevision: 2,
        sourceId: "date",
        sourceRevision: 1,
        changes: { title: "Merged price", brief: "Continue the price and date checks." },
      },
      admit,
      owner,
    );
    await stage("retired", "completing");
    await run(
      { action: "complete", id: "retired", expectedRevision: 1, reason: "Confirmed." },
      admit,
      owner,
    );
    const readRun = (runId: string) =>
      owner.run(
        (scope) => scope.execute({ type: "memberPublications", input: { runId, limit: 10 } }),
        assertCurrent,
        false,
      );
    const [
      {
        operations: [completed],
      },
      { operations: unbound },
    ] = await Promise.all([readRun("completing"), readRun("second")]);
    const merged = unbound.find(({ topicId }) => topicId === "date");
    assert.ok(completed && merged);
    for (const publication of [completed, merged]) {
      expect(publication.scheduledCheckOffer).toBe(0);
      expect(publication.message).toBe("The operator confirmed the official bulletin.");
      await bind(publication.operationId, publication.runId);
      await expect(confirm(publication.operationId, publication.runId)).resolves.toMatchObject({
        confirmed: true,
      });
    }
  });

  async function checkPublicationUpgrade(cells: number) {
    const filename = path.join(path.dirname(databasePath), `publications-${cells}.sqlite`);
    let owner = open(filename);
    await run(
      {
        action: "add",
        id: "publication",
        title: "Publication goal",
        completionRule: "A supported answer",
        sessionRefs: [mainSession],
      },
      admit,
      owner,
      mainSession,
    );
    await run({ action: "link_session", id: "publication" }, admit, owner);
    const topic = await owner.run(
      (scope) =>
        scope.execute({ type: "publication", input: { id: "publication", expectedRevision: 1 } }),
      assertCurrent,
      false,
    );
    const post = {
      action: "post_update" as const,
      id: topic.id,
      expectedRevision: topic.revision,
      ...caller,
      message: "private queued publication",
      operationId: "thread-update",
    };
    const notice = {
      action: "notify_main" as const,
      id: topic.id,
      expectedRevision: topic.revision,
      message: "private queued Main notice",
      operationId: "main-update",
    };
    const host = {
      automationId: "fixture-research",
      runId: "fixture-native-run",
      destinationLifecycleRevision: "fixture-native-lifecycle",
      now,
      mainSession,
    };
    const write = (operation: Parameters<ResearchLedger["run"]>[0]) =>
      owner.run(operation, assertCurrent, true, admit, retain);
    const page = () =>
      owner.run(
        (scope) => scope.execute({ type: "memberPublications", input: { limit: 10 } }),
        assertCurrent,
        false,
      );
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostStagePublication",
          input: {
            ...host,
            request: { ...post, ...mainSession, operationId: "main-as-session" },
          },
        }),
      ),
    ).rejects.toThrow("Use the Main reference");
    await expect(
      owner.run(
        (scope) =>
          scope.execute({ type: "hostStagePublication", input: { ...host, request: post } }),
        assertCurrent,
        true,
        {
          ...admit,
          admit() {
            throw new Error("Publication quota refused");
          },
        },
      ),
    ).rejects.toThrow("Publication quota refused");
    expect((await page()).operations).toEqual([]);
    for (const request of [post, notice]) {
      await write((scope) =>
        scope.execute({ type: "hostStagePublication", input: { ...host, request } }),
      );
    }
    await expect(
      write((scope) =>
        scope.execute({ type: "hostStagePublication", input: { ...host, request: notice } }),
      ),
    ).resolves.toMatchObject({ status: "staged", replayed: true });
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostStagePublication",
          input: { ...host, request: { ...notice, message: "Different synthetic Main notice." } },
        }),
      ),
    ).rejects.toMatchObject({ code: "research-check:publicationOperationConflict" });
    const mainPost: HostResultPost = {
      source: { kind: "automation", automationId: host.automationId, runId: host.runId },
      topic: {
        id: topic.id,
        expectedRevision: topic.revision,
        createdAtMs: topic.createdAtMs,
        completionId: topic.completionId,
      },
      destination: {
        kind: "main",
        ...mainSession,
        lifecycleRevision: host.destinationLifecycleRevision,
      },
      mainSession,
      operationId: "another-main-operation",
      message: "A reworded version of the same Main notice.",
      now,
    };
    await expect(
      write((scope) => scope.execute({ type: "hostStagePublication", input: mainPost })),
    ).rejects.toMatchObject({ code: "research-check:publicationAlreadyStaged" });
    const pending = (await page()).operations;
    expect(pending).toHaveLength(2);
    expect(pending.every((item) => item.resultId === null && item.receiptJson === null)).toBe(true);
    const firstPage = await owner.run(
      (scope) => scope.execute({ type: "memberPublications", input: { limit: 1 } }),
      assertCurrent,
      false,
    );
    const cursor = firstPage.operations[0];
    if (!cursor) {
      throw new Error("Expected the first bounded publication page");
    }
    const secondPage = await owner.run(
      (scope) =>
        scope.execute({
          type: "memberPublications",
          input: {
            limit: 1,
            after: { createdAtMs: cursor.createdAtMs, operationId: cursor.operationId },
          },
        }),
      assertCurrent,
      false,
    );
    expect(firstPage.hasMore).toBe(true);
    expect(secondPage.hasMore).toBe(false);
    expect([...firstPage.operations, ...secondPage.operations]).toEqual(pending);
    await owner.close();
    const database = openNodeSqliteDatabase(filename, undefined, {
      version: 1,
      encryption: "required",
      environment: workerContext.stateContext.environment,
    });
    try {
      const payload = database
        .prepare("SELECT payload FROM member_ledger WHERE singleton=1")
        .get()?.payload;
      if (!(payload instanceof Uint8Array)) {
        throw new Error("Expected the encrypted publication fixture");
      }
      const aad = JSON.stringify(["research-member-storage-v1", "synthetic-member", "research"]);
      const state: unknown = JSON.parse(openSqliteStorageBytes(database, payload, aad).toString());
      if (!Array.isArray(state) || !Array.isArray(state[1]) || !Array.isArray(state[8])) {
        throw new Error("Expected the topic and publication tables in the encrypted fixture");
      }
      if (cells === 17) {
        state[1] = state[1].map((row: unknown) => {
          if (!Array.isArray(row)) {
            throw new Error("Expected a persisted topic row");
          }
          return row.slice(0, 30);
        });
      }
      state[8] = state[8].map((row: unknown) => {
        if (!Array.isArray(row)) {
          throw new Error("Expected a persisted publication row");
        }
        return row.slice(0, cells);
      });
      database
        .prepare("UPDATE member_ledger SET payload=? WHERE singleton=1")
        .run(sealSqliteStorageBytes(database, Buffer.from(JSON.stringify(state)), aad));
      database.exec(`PRAGMA user_version=${cells === 20 ? 102 : 101}`);
    } finally {
      database.close();
    }
    owner = open(filename);
    expect((await page()).operations).toEqual(pending);
    await expect(
      write((scope) =>
        scope.execute({ type: "hostStagePublication", input: { ...host, request: post } }),
      ),
    ).resolves.toMatchObject({ status: "staged", replayed: true });
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostStagePublication",
          input: { ...host, request: { ...post, message: "Changed wording" } },
        }),
      ),
    ).rejects.toMatchObject({ code: "research-check:publicationOperationConflict" });
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostStagePublication",
          input: {
            ...host,
            request: post,
            destinationLifecycleRevision: "replacement-native-lifecycle",
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "research-check:publicationOperationConflict" });
    const resultId = "fixture-native-result";
    const first = pending[0];
    if (!first) {
      throw new Error("Expected a staged publication");
    }
    const receipt = {
      sessionKey: first.sessionKey,
      sessionId: first.sessionId,
      kind: first.kind === "main" ? ("owner_inbox" as const) : ("session_message" as const),
      messageId: "fixture-delivery-receipt",
      completedAtMs: now,
    };
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostConfirmPublication",
          input: { operationId: first.operationId, resultId, receipt },
        }),
      ),
    ).rejects.toThrow("matching committed result");
    for (const publication of pending) {
      await write((scope) =>
        scope.execute({
          type: "hostBindPublications",
          input: {
            operationId: publication.operationId,
            automationId: host.automationId,
            runId: host.runId,
            resultId,
          },
        }),
      );
    }
    await write((scope) =>
      scope.execute({
        type: "hostStagePublication",
        input: {
          source: {
            kind: "automation",
            automationId: host.automationId,
            runId: "fixture-failed-run",
          },
          destination: mainPost.destination,
          mainSession,
          operationId: "failed-run-notice",
          message: "An unbound notice from a failed run.",
          now,
        },
      }),
    );
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostDiscardPublications",
          input: { automationId: host.automationId, runId: host.runId },
        }),
      ),
    ).resolves.toEqual({ status: "discarded", discarded: 0 });
    expect((await page()).operations).toHaveLength(3);
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostDiscardPublications",
          input: { automationId: host.automationId, runId: "fixture-failed-run" },
        }),
      ),
    ).resolves.toEqual({ status: "discarded", discarded: 1 });
    expect((await page()).operations).toHaveLength(2);
    await write((scope) =>
      scope.execute({
        type: "hostDeferPublication",
        input: { operationId: first.operationId, resultId, code: "busy" },
      }),
    );
    expect(
      (await page()).operations.find((item) => item.operationId === first.operationId),
    ).toMatchObject({ blockedCode: "busy" });
    await expect(
      write((scope) =>
        scope.execute({
          type: "hostConfirmPublication",
          input: {
            operationId: first.operationId,
            resultId,
            receipt: { ...receipt, sessionId: "another-member-chat" },
          },
        }),
      ),
    ).rejects.toThrow("does not match");
    for (const publication of pending) {
      const confirmation = {
        operationId: publication.operationId,
        resultId,
        receipt: {
          sessionKey: publication.sessionKey,
          sessionId: publication.sessionId,
          kind:
            publication.kind === "main" ? ("owner_inbox" as const) : ("session_message" as const),
          messageId: `receipt-${publication.kind}`,
          completedAtMs: now,
        },
      };
      await write((scope) =>
        scope.execute({ type: "hostConfirmPublication", input: confirmation }),
      );
      await expect(
        write((scope) => scope.execute({ type: "hostConfirmPublication", input: confirmation })),
      ).resolves.toMatchObject({ confirmed: true, replayed: true });
      await expect(
        write((scope) =>
          scope.execute({
            type: "hostDeferPublication",
            input: { operationId: publication.operationId, resultId, code: "busy" },
          }),
        ),
      ).rejects.toThrow("cannot become deferred");
    }
    expect((await page()).operations).toEqual([]);
    for (const file of readdirSync(path.dirname(filename))) {
      if (file.startsWith("publications.sqlite")) {
        const bytes = readFileSync(path.join(path.dirname(filename), file));
        expect(bytes.includes(Buffer.from(post.message)), file).toBe(false);
        expect(bytes.includes(Buffer.from(notice.message)), file).toBe(false);
      }
    }
    await run(
      {
        action: "complete",
        id: topic.id,
        expectedRevision: topic.revision,
        reason: "Verified evidence.",
      },
      admit,
      owner,
    );
    await expect(
      write((scope) =>
        scope.execute({ type: "hostStagePublication", input: { ...host, request: post } }),
      ),
    ).rejects.toThrow("closing or closed");
  }
  it.each([17, 20])(
    "reopens %i-cell publications and validates native result receipts",
    checkPublicationUpgrade,
  );

  it("refuses to drain a run with a bound Research publication without deleting its unbound work", async () => {
    const owner = open(path.join(path.dirname(databasePath), "publication-drain.sqlite"));
    const source = { kind: "automation" as const, automationId: "fixture", runId: "run" };
    const stage = (operationId: string, runId = source.runId) =>
      owner.run(
        (scope) =>
          scope.execute({
            type: "hostStagePublication",
            input: {
              source: { ...source, runId },
              destination: { kind: "main", ...mainSession, lifecycleRevision: "main-generation" },
              mainSession,
              operationId,
              message: "Synthetic scheduled finding",
              now,
            },
          }),
        assertCurrent,
        true,
        admit,
        retain,
      );
    const discard = (runId: string, requireUnbound?: true) =>
      owner.run(
        (scope) =>
          scope.execute({
            type: "hostDiscardPublications",
            input: { automationId: source.automationId, runId, requireUnbound },
          }),
        assertCurrent,
        true,
        admit,
        retain,
      );
    const bound = await stage("to-bind");
    const unbound = await stage("to-keep");
    expect(bound).toMatchObject({ status: "staged" });
    expect(unbound).toMatchObject({ status: "staged" });
    if (
      typeof bound !== "object" ||
      bound === null ||
      !("operationId" in bound) ||
      typeof bound.operationId !== "string" ||
      typeof unbound !== "object" ||
      unbound === null ||
      !("operationId" in unbound) ||
      typeof unbound.operationId !== "string"
    ) {
      throw new Error("Expected native staged publication receipts.");
    }
    const operationId = bound.operationId;
    await stage("to-discard", "other-run");
    await owner.run(
      (scope) =>
        scope.execute({
          type: "hostBindPublications",
          input: {
            automationId: source.automationId,
            runId: source.runId,
            operationId,
            resultId: "native-result",
          },
        }),
      assertCurrent,
      true,
      admit,
      retain,
    );
    const page = () =>
      owner.run(
        (scope) => scope.execute({ type: "memberPublications", input: { limit: 10 } }),
        assertCurrent,
        false,
      );
    await expect(discard(source.runId, true)).resolves.toEqual({ status: "bound" });
    await expect(discard("other-run", true)).resolves.toEqual({
      status: "discarded",
      discarded: 1,
    });
    const { operations } = await page();
    expect(operations).toHaveLength(2);
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operationId: bound.operationId, resultId: "native-result" }),
        expect.objectContaining({ operationId: unbound.operationId, resultId: null }),
      ]),
    );
    await expect(discard(source.runId)).resolves.toEqual({ status: "discarded", discarded: 1 });
    expect((await page()).operations).toEqual([
      expect.objectContaining({ operationId: bound.operationId, resultId: "native-result" }),
    ]);
  });

  it("erases the native envelope only after host retirement admission and returns exact zero-byte facts", async () => {
    const filename = path.join(path.dirname(databasePath), "retirement.sqlite");
    let owner = open(filename);
    await run({ action: "add", id: "retiring-goal", title: "Private retired goal" }, admit, owner);
    const before = await owner.storedBytes(assertCurrent, true);
    const erase = (retirement?: MemberRetirementAdmission) =>
      owner.run(
        (scope) => scope.execute({ type: "hostRetireMember", input: undefined }),
        assertCurrent,
        true,
        admit,
        retirement,
      );
    await expect(erase()).rejects.toThrow("host result-retirement admission");
    expect(await owner.storedBytes(assertCurrent, true)).toBe(before);
    expect((await owner.readTopic("retiring-goal", assertCurrent)).topic?.title).toBe(
      "Private retired goal",
    );
    await expect(
      erase(async () => {
        throw new Error("Retirement authority expired");
      }),
    ).rejects.toThrow("Retirement authority expired");
    expect(await owner.storedBytes(assertCurrent, true)).toBe(before);
    await erase(async (topics) => {
      expect(topics.map((topic) => topic.id)).toEqual(["retiring-goal"]);
    });
    expect(commits.at(-1)).toMatchObject({ beforeBytes: before, afterBytes: 0 });
    expect(await owner.storedBytes(assertCurrent, true)).toBe(0);
    await owner.close();
    owner = open(filename);
    expect(await owner.storedBytes(assertCurrent, true)).toBe(0);
    expect(await owner.readTopic("retiring-goal", assertCurrent)).toEqual({
      topic: null,
      closure: null,
    });
    await expect(erase()).rejects.toThrow("host result-retirement admission");
    await erase(async (topics) => {
      expect(topics).toEqual([]);
    });
    expect(commits.at(-1)).toMatchObject({ beforeBytes: 0, afterBytes: 0 });
  });

  it("admits projected bytes before commit, rolls back denial/revocation, and retains retry-safe Close tombstones", async () => {
    await run({ action: "add", id: "quota", title: "Original", brief: "x".repeat(2_000) });
    const before = projections.at(-1);
    if (!before) {
      throw new Error("Expected quota projection");
    }
    expect(commits.at(-1)).toMatchObject({
      beforeBytes: before.beforeBytes,
      afterBytes: before.afterBytes,
      memberId: "synthetic-member",
      laneId: "research",
    });
    expect(settlements.at(-1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: { kind: "completed" }, committed: commits.at(-1) }),
      ]),
    );
    const commitCount = commits.length;
    await expect(
      run(
        {
          action: "update",
          updates: [{ id: "quota", expectedRevision: 1, changes: { brief: "y".repeat(3_000) } }],
        },
        {
          ...admit,
          admit(projection) {
            expect(projection.beforeBytes).toBe(before.afterBytes);
            expect(projection.growthBytes).toBeGreaterThan(0);
            throw new Error("Quota denied");
          },
        },
      ),
    ).rejects.toThrow("Quota denied");
    await expect(
      run(
        {
          action: "update",
          updates: [{ id: "quota", expectedRevision: 1, changes: { title: "Revoked write" } }],
        },
        {
          ...admit,
          admit() {
            active = false;
          },
        },
      ),
    ).rejects.toThrow("Member revoked");
    active = true;
    expect(commits).toHaveLength(commitCount);
    await expect(run({ action: "lookup", id: "quota" })).resolves.toMatchObject({
      title: "Original",
      revision: 1,
    });
    expect(() =>
      ledger.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: { request: { action: "add", id: "no-admission", title: "Denied" }, now },
          }),
        assertCurrent,
        true,
      ),
    ).toThrow("projected-byte");
    const publicationRequest = {
      action: "notify_main" as const,
      id: "quota",
      expectedRevision: 1,
      operationId: "before-close",
      message: "A staged finding must not escape a partial Close.",
    };
    const publicationHost = {
      automationId: "fixture-research",
      runId: "fixture-close-run",
      destinationLifecycleRevision: null,
      now,
      mainSession,
      request: publicationRequest,
    };
    await ledger.run(
      (scope) => scope.execute({ type: "hostStagePublication", input: publicationHost }),
      assertCurrent,
      true,
      admit,
      retain,
    );
    const {
      operations: [staged],
    } = await ledger.run(
      (scope) =>
        scope.execute({
          type: "memberPublications",
          input: { runId: publicationHost.runId, limit: 1 },
        }),
      assertCurrent,
      false,
    );
    if (!staged) {
      throw new Error("Expected the actual staged publication before Close.");
    }
    const association = {
      operationId: staged.operationId,
      automationId: publicationHost.automationId,
      runId: publicationHost.runId,
      resultId: "fixture-close-result",
    };
    await ledger.run(
      (scope) => scope.execute({ type: "hostBindPublications", input: association }),
      assertCurrent,
      true,
      admit,
      retain,
    );
    const close = {
      id: "quota",
      expectedRevision: 1,
      operationId: "confirmed-close",
      confirmed: true,
    } as const;
    await expect(
      ledger.closeTopic(close, assertCurrent, admit, async () => {
        throw new Error("Retention temporarily unavailable");
      }),
    ).rejects.toThrow("Retention temporarily unavailable");
    await expect(ledger.readTopic("quota", assertCurrent)).resolves.toMatchObject({
      topic: { title: "Original", revision: 1, status: "completion_pending" },
      closure: { operationId: "confirmed-close", revision: 1 },
    });
    for (const operation of [
      { type: "hostStagePublication" as const, input: publicationHost },
      {
        type: "hostStagePublication" as const,
        input: {
          ...publicationHost,
          request: { ...publicationRequest, operationId: "after-close" },
        },
      },
      { type: "hostBindPublications" as const, input: association },
      {
        type: "hostConfirmPublication" as const,
        input: {
          operationId: staged.operationId,
          resultId: association.resultId,
          receipt: {
            ...mainSession,
            kind: "owner_inbox" as const,
            messageId: "fixture-late-receipt",
            completedAtMs: now,
          },
        },
      },
    ]) {
      await expect(
        ledger.run((scope) => scope.execute(operation), assertCurrent, true, admit, retain),
      ).rejects.toThrow("closing or closed");
    }
    await expect(
      ledger.run(
        (scope) =>
          scope.execute({
            type: "memberPublications",
            input: { limit: 10, includeConfirmed: true, recoveryOnly: true },
          }),
        assertCurrent,
        false,
      ),
    ).resolves.toEqual({ operations: [], hasMore: false });
    await expect(
      run({
        action: "update",
        updates: [
          { id: "quota", expectedRevision: 1, changes: { title: "Edit during partial Close" } },
        ],
      }),
    ).rejects.toThrow("closing or closed");
    await expect(run({ action: "reopen", id: "quota", expectedRevision: 1 })).rejects.toThrow(
      "closing or closed",
    );
    await expect(
      ledger.closeTopic(close, assertCurrent, admit, async (topics) => {
        expect(topics).toMatchObject([{ id: "quota", title: "Original", revision: 1 }]);
      }),
    ).resolves.toEqual({
      id: "quota",
      closed: true,
      replayed: false,
    });
    const retired = projections.at(-1);
    expect(retired?.retirementBytes).toBeGreaterThan(0);
    await expect(ledger.closeTopic(close, assertCurrent, admit, retain)).resolves.toEqual({
      id: "quota",
      closed: true,
      replayed: true,
    });
    expect(projections.at(-1)).toMatchObject({ growthBytes: 0, retirementBytes: 0 });
    await expect(
      run({ action: "record_check", id: "quota", expectedRevision: 1, operationId: "late" }),
    ).rejects.toThrow("closing or closed");
    await expect(run({ action: "add", id: "quota", title: "Recreated" })).rejects.toThrow("closed");
  });

  it("ranks eligible work by weighted wait and preserves category filtering and check replay", async () => {
    await run({
      action: "add",
      id: "round-first",
      title: "First",
      priority: "low",
      tags: ["round"],
    });
    await run(
      { action: "add", id: "round-next", title: "Next", priority: "high", tags: ["round"] },
      admit,
      ledger,
      caller,
      undefined,
      now - 60_000,
    );
    await run({
      action: "add",
      id: "round-waiting",
      title: "Waiting",
      workState: "waiting",
      tags: ["round"],
    });
    await expect(run({ action: "due", category: "round" })).resolves.toMatchObject({
      topics: [
        { id: "round-next", serviceCount: 0 },
        { id: "round-first", revision: 1, serviceCount: 0 },
      ],
    });
    await expect(run({ action: "due", category: "rou" })).resolves.toMatchObject({ topics: [] });
    await expect(
      ledger.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: { request: { action: "due", limit: 1 }, now, includeDueCount: true },
          }),
        assertCurrent,
        false,
      ),
    ).resolves.toMatchObject({ topics: [{ id: "round-next" }], dueCount: 2 });
    const check = {
      action: "record_check",
      id: "round-first",
      expectedRevision: 1,
      operationId: "useful-unit",
    };
    const checked = await Promise.all([run(check), run(check)]);
    expect(checked).toMatchObject([
      { revision: 1, serviceCount: 1 },
      { revision: 1, serviceCount: 1, replayed: true },
    ]);
    expect(projections.at(-1)).toMatchObject({ growthBytes: 0, retirementBytes: 0 });
    await expect(run({ action: "due", category: "round" })).resolves.toMatchObject({
      topics: [{ id: "round-next" }],
    });
    await expect(
      run({ action: "due", category: "round" }, admit, ledger, caller, undefined, now + 86_400_000),
    ).resolves.toMatchObject({
      topics: [{ id: "round-next" }, { id: "round-first" }],
    });
  });

  it("ranks due deadlines and new chat evidence before priority, then rotates equal work", async () => {
    const owner = open(path.join(path.dirname(databasePath), "due-urgency.sqlite"));
    const day = 86_400_000;
    const category = "urgency";
    const at = (value: unknown, atMs: number) =>
      run(value, admit, owner, caller, { kind: "chat", sessionId: caller.sessionId }, atMs);
    for (const [id, priority, expiresAtMs] of [
      ["old-high", "high", now + 3 * day],
      ["new-high", "high", now + 2 * day],
      ["chat-finding", "low", now + 2 * day],
      ["deadline", "low", now + 3_600_000],
    ] as const) {
      await at(
        { action: "add", id, title: id, priority, expiresAtMs, tags: [category] },
        now - day,
      );
    }
    for (const [id, atMs] of [
      ["old-high", now - (2 * day) / 3],
      ["new-high", now - day / 2],
      ["chat-finding", now - day / 2],
    ] as const) {
      await at(
        {
          action: "record_check",
          id,
          expectedRevision: 1,
          operationId: `check-${id}`,
          workState: "monitoring",
          monitoringReason: "Wait for the operator's next update",
          nextDueAtMs: now,
        },
        atMs,
      );
    }
    await at(
      {
        action: "update",
        updates: [
          {
            id: "chat-finding",
            expectedRevision: 1,
            changes: { observation: "The member confirmed the venue.", newInformation: true },
          },
        ],
      },
      now - 1,
    );
    await expect(at({ action: "due", category }, now)).resolves.toMatchObject({
      topics: [{ id: "deadline" }, { id: "chat-finding" }, { id: "old-high" }, { id: "new-high" }],
    });
    await at(
      {
        action: "record_check",
        id: "deadline",
        expectedRevision: 1,
        operationId: "deadline-checked",
        workState: "monitoring",
        monitoringReason: "Wait for the operator's next update",
        nextDueAtMs: now + 60_000,
      },
      now,
    );
    await expect(at({ action: "due", category, limit: 3 }, now + 60_000)).resolves.toMatchObject({
      topics: [{ id: "chat-finding" }, { id: "old-high" }, { id: "new-high" }],
    });
  });

  it("ranks forty topics for three checks each minute without starving any priority", async () => {
    const owner = open(path.join(path.dirname(databasePath), "due-aging.sqlite"));
    const minute = 60_000;
    const ids = Array.from({ length: 40 }, (_, i) => `aging-${String(i).padStart(2, "0")}`);
    for (const [i, id] of ids.entries()) {
      await run(
        { action: "add", id, title: id, priority: i < 5 ? "high" : i < 30 ? "normal" : "low" },
        admit,
        owner,
      );
    }
    const seen = new Set<string>();
    for (let pass = 1; pass <= 30; pass++) {
      const atMs = now + pass * minute;
      const result = await owner.run(
        (scope) =>
          scope.execute({
            type: "request",
            input: { request: { action: "due", limit: 3 }, now: atMs, includeDueCount: true },
          }),
        assertCurrent,
        false,
      );
      assert.ok(
        result && typeof result === "object" && "topics" in result && Array.isArray(result.topics),
      );
      const updates = result.topics.map((topic: unknown) => {
        assert.ok(
          topic &&
            typeof topic === "object" &&
            "id" in topic &&
            typeof topic.id === "string" &&
            "revision" in topic &&
            typeof topic.revision === "number",
        );
        const { id, revision } = topic;
        seen.add(id);
        return {
          id,
          expectedRevision: revision,
          workState: "monitoring" as const,
          monitoringReason: "Continuous ready-queue fixture",
          nextDueAtMs: atMs + minute,
        };
      });
      assert.equal(updates.length, 3);
      await run(
        {
          action: "record_check",
          operationId: `aging-pass-${pass}`,
          updates,
        },
        admit,
        owner,
        caller,
        undefined,
        atMs,
      );
    }
    expect(seen).toEqual(new Set(ids));
  });
  it("refuses plaintext reuse and missing keys without changing personal storage", async () => {
    const missing = open(databasePath, {
      ...workerContext,
      stateContext: {
        environment: {
          OPENCLAW_STATE_DIR: workerContext.stateContext.environment.OPENCLAW_STATE_DIR,
        },
      },
    });
    await expect(run({ action: "list" }, admit, missing)).rejects.toThrow("captured environment");
    const filename = path.join(
      directories.make("research-personal-", process.cwd()),
      "ledger.sqlite",
    );
    const personal = new ResearchLedger(filename, runtimeSource);
    ledgers.push(personal);
    await run({ action: "add", id: "personal", title: "Personal unchanged" }, admit, personal);
    await personal.close();
    const protectedOwner = open(filename);
    await expect(protectedOwner.storedBytes(assertCurrent, true)).rejects.toThrow(
      "Existing MEMBER ledger requires its admitted encrypted schema",
    );
    await expect(run({ action: "lookup", id: "personal" }, admit, protectedOwner)).rejects.toThrow(
      "plaintext",
    );
    const reopened = new ResearchLedger(filename, runtimeSource);
    ledgers.push(reopened);
    await expect(run({ action: "lookup", id: "personal" }, admit, reopened)).resolves.toMatchObject(
      {
        title: "Personal unchanged",
        revision: 1,
      },
    );
  });
});
