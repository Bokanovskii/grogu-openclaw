import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  ProtectedFileMutationResponseSchema,
  ProtectedTurnEventSchema,
  type ProtectedActivity,
  type ProtectedAutomationResponse,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { root } from "../../src/infra/fs-safe.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { addProtectedSubject } from "./admission-store.js";
import { ProtectedError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import { processLoadNotes } from "./process-load.js";
import {
  admitSyntheticReply,
  publishSyntheticReply,
  syntheticHistoryWorker,
} from "./sharing-fixture.test-support.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import type { ProtectedTurn } from "./turns.js";

void test("protected chunks publish without remote access work and stop at local invalidation", async (t) => {
  // No canonical model runner or provider fixture is loaded by this HTTP boundary proof.
  t.mock.method(globalThis, "fetch", () => assert.fail("Network is forbidden in this proof."));
  const stateDir = path.resolve(".artifacts", `protected-streaming-${randomUUID()}`);
  const priorStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  // The protected service refuses to start without its storage key, which must sit outside the state.
  const keyFile = `${stateDir}.protected-storage-key`;
  const priorKeyFile = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  const origin = "https://synthetic.example";
  let run: (turn: ProtectedTurn) => Promise<void> = async () => {};
  let remoteChecks = 0;
  let accessElapsedMs = 0;
  let validateRun: (() => Promise<void>) | undefined;
  let holdIdentity: (() => Promise<void>) | undefined;
  let releaseHeld = () => {};
  const expiresAt = Date.now() + 120_000;
  let expiredCredential = false;
  const expired = new Set<string>();
  const deniedRemotely = new Set<string>();
  const timingLogs: string[] = [];
  // Storage admission measures stored data, which needs an admitted encrypted state database.
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  await prepareProtectedSharedState(stateDir, () => {});
  t.mock.method(console, "info", (...args: unknown[]) => {
    if (args[0] === "[protected-turn-timing]") {
      assert.equal(typeof args[1], "string");
      timingLogs.push(String(args[1]));
    }
  });
  const appOptions = {
    origin,
    accessIssuer: origin,
    stateDir,
    directory: { issuer: origin, allowedSubjects: [] },
    usersRoot: await root(usersDir),
    encryption,
    maxChatsPerUser: 10,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    assertStorageHostCurrent() {},
    verifyIdentity: async (request) => {
      await holdIdentity?.();
      const subject = request.headers.get("cookie")!;
      return {
        issuer: origin,
        subject,
        kind: "human",
        expiresAt: expiredCredential ? Date.now() - 1 : expiresAt,
        sessionId: createHash("sha256").update(subject).digest("hex"),
        assertCurrent() {
          if (expired.has(subject)) {
            throw new ProtectedError(401, "unauthorized", "Synthetic expiry.");
          }
        },
        async revalidate() {
          remoteChecks++;
          // Controlled 100ms identity latency, without a real sleep or provider request.
          accessElapsedMs += 100;
          if (deniedRemotely.has(subject)) {
            throw new ProtectedError(401, "unauthorized", "Synthetic remote revocation.");
          }
          if (new URL(request.url).pathname.endsWith("/turns")) {
            await validateRun?.();
          }
        },
      };
    },
    turns: {
      mainJournalWorker: syntheticHistoryWorker,
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          thinking: { levels: ["medium"], default: "medium" },
        },
        {
          provider: "anthropic",
          id: "synthetic-anthropic",
          label: "Synthetic alternate",
          attachments: { inputs: ["text", "image"], maxImages: 1 },
        },
      ],
      run: (turn) => run(turn),
    },
  } satisfies Parameters<typeof createProtectedHttp>[0];
  const app = createProtectedHttp(appOptions);
  t.after(async () => {
    releaseHeld();
    await app.shutdown();
    await rm(stateDir, { recursive: true, force: true });
    await rm(keyFile, { force: true });
    if (priorStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = priorStateDir;
    }
    if (priorKeyFile === undefined) {
      delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
    } else {
      process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = priorKeyFile;
    }
  });
  await app.initializeStorageMeasurement();
  const call = (subject: string, route: string, init?: RequestInit, reader = app) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", subject);
    headers.set("content-type", "application/json");
    return reader.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers,
      }),
    );
  };
  const setup = async (subject: string) => {
    // Admit the member before creating their chat.
    await addProtectedSubject(stateDir, { issuer: origin, subject });
    const me = await (await call(subject, "/me")).json();
    const created = await call(subject, "/chats", { method: "POST", body: "{}" });
    assert.equal(created.status, 200);
    const { chat } = await created.json();
    return { profileId: me.user.id as string, route: `/chats/${chat.id}` };
  };
  const start = (subject: string, profileId: string, route: string) =>
    call(subject, `${route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": profileId },
      body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
    });

  const smooth = await setup("smooth");
  await app.startAutomations(() => {});
  await t.test(
    "repeated authenticated GETs do not commit writes and still enforce expiry",
    async () => {
      assert.equal((await call("smooth", smooth.route)).status, 200);
      using reader = new DatabaseSync(resolveOpenClawStateSqlitePath(process.env), {
        readOnly: true,
      });
      const version = reader.prepare("PRAGMA data_version");
      const before = version.get()?.data_version;
      assert.equal(typeof before, "number");
      for (let index = 0; index < 3; index++) {
        assert.equal((await call("smooth", smooth.route)).status, 200);
        assert.equal(version.get()?.data_version, before, "GET must not commit a state write");
      }
      expiredCredential = true;
      try {
        assert.equal((await call("smooth", smooth.route)).status, 401);
        assert.equal(version.get()?.data_version, before);
      } finally {
        expiredCredential = false;
      }
    },
  );
  let streamingChecks = 0;
  let streamingAccessMs = 0;
  let streamingWallMs = 0;
  let entryChecks = 0;
  let finalJournalReads = 0;
  let replyCommitted = false;
  const replyText = Array.from({ length: 12 }, (_, i) => `chunk-${i}`).join("");
  const { decrypt } = encryption;
  t.mock.method(encryption, "decrypt", (value: Buffer, context: string) => {
    if (replyCommitted && context.startsWith("openclaw:user-file:")) {
      finalJournalReads++;
    }
    return decrypt(value, context);
  });
  const beforeSendChecks = remoteChecks;
  run = async (turn) => {
    entryChecks = remoteChecks - beforeSendChecks;
    const publish = await admitSyntheticReply(turn);
    await turn.revalidate();
    turn.markStep("runnerStarting");
    turn.markTiming("providerRequestStartMs");
    turn.markTiming("firstProviderOutputMs");
    turn.modelRequest({
      requestId: randomUUID(),
      provider: "sparky",
      model: "synthetic",
      workClass: null,
      outcome: "completed",
      usageSource: "provider",
      wallDurationMs: 900,
      queueWaitMs: null,
      timeToHeadersMs: null,
      timeToFirstByteMs: null,
      timeToFirstOutputMs: 300,
      timeToFirstTextMs: 400,
      timeToFirstReasoningMs: 300,
      inputTokens: 1200,
      outputTokens: 80,
      cacheReadTokens: 1000,
      cacheWriteTokens: null,
      reasoningTokens: 30,
    });
    turn.toolTiming("fetch", 25.4);
    turn.toolTiming("tool", 10);
    const before = remoteChecks;
    const beforeMs = accessElapsedMs;
    const beforeTime = performance.now();
    for (let i = 0; i < 12; i++) {
      await turn.delta(`chunk-${i}`);
      await turn.reasoning(`reason-${i}`);
      await turn.activity({
        id: `activity-${i}`,
        kind: "fetch",
        label: `Synthetic source ${i}`,
        status: "done",
      });
      await turn.widgetDraft({
        type: "widget-draft",
        id: "draft",
        title: "Synthetic",
        receivedChars: 0,
      });
    }
    streamingChecks = remoteChecks - before;
    streamingAccessMs = accessElapsedMs - beforeMs;
    streamingWallMs = performance.now() - beforeTime;
    await publish(replyText);
    replyCommitted = true;
  };
  const response = await start("smooth", smooth.profileId, smooth.route);
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.equal(stream.match(/"type":"delta"/gu)?.length, 12);
  assert.equal(stream.match(/"type":"reasoning"/gu)?.length, 12);
  assert.equal(stream.match(/"type":"activity"/gu)?.length, 12);
  assert.equal(stream.match(/"type":"widget-draft"/gu)?.length, 12);
  assert.match(stream, /"type":"done"/u);
  assert.doesNotMatch(stream, /"type":"error"/u);
  assert.equal(entryChecks, 4, "Turn preparation must not repeat the final admission grant check.");
  assert.equal(finalJournalReads, 0, "Finishing must not read the committed journal again.");
  const saved = await (await call("smooth", smooth.route)).json();
  assert.equal(saved.chat.messages.at(-1)?.status, "complete");
  assert.equal(saved.chat.messages.at(-1)?.text, replyText);
  assert.equal(finalJournalReads, 0, "The existing handler can serve its saved projection.");
  const coldReader = createProtectedHttp(appOptions);
  try {
    const coldResponse = await call("smooth", smooth.route, undefined, coldReader);
    assert.equal(coldResponse.status, 200);
    const cold = await coldResponse.json();
    assert.equal(cold.chat.messages.at(-1)?.text, replyText);
    assert.equal(cold.chat.messages.at(-1)?.status, "complete");
    assert.ok(finalJournalReads > 0, "A fresh handler can read the durable journal.");
  } finally {
    await coldReader.shutdown();
  }
  replyCommitted = false;
  assert.equal(timingLogs.length, 1);
  const timing: unknown = JSON.parse(timingLogs[0]!);
  assert.ok(isRecord(timing));
  {
    using reader = new DatabaseSync(resolveOpenClawStateSqlitePath(process.env), {
      readOnly: true,
    });
    const retained = reader
      .prepare("SELECT id, request_id FROM protected_feedback_runs WHERE profile_id = ?")
      .get(smooth.profileId);
    assert.ok(retained);
    assert.equal(retained.request_id, null);
    assert.equal(timing.evidenceRunId, retained.id);
  }
  assert.deepEqual(
    Object.keys(timing).toSorted(),
    [
      "admissionMs",
      "admissionSteps",
      "providerRequestStartMs",
      "firstProviderOutputMs",
      "firstClientVisibleOutputMs",
      "completionMs",
      "accessChecks",
      "accessValidationMs",
      "outcome",
      "evidenceRunId",
      "turnOrdinal",
      "finishedAtSec",
      "activeTurns",
      "storageQueueMs",
      "storageScanMs",
      "modelRequests",
      "modelWallMs",
      "modelFirstOutputMs",
      "modelFirstTextMs",
      "modelInputTokens",
      "modelOutputTokens",
      "modelCacheReadTokens",
      "modelReasoningTokens",
      "toolCalls",
      "toolMs",
      "fetchMs",
      "finishArtifactScanMs",
      "outcomeSaveMs",
      "replyEndToDoneMs",
      ...processLoadNotes,
      "marks",
    ].toSorted(),
  );
  assert.equal(timing.outcome, "complete");
  assert.ok(Number.isInteger(timing.turnOrdinal) && Number(timing.turnOrdinal) >= 1);
  assert.equal(timing.activeTurns, 1);
  assert.equal(timing.storageScanMs, 0, "the saved chat's first Send uses startup accounting");
  for (const note of ["storageQueueMs", "storageScanMs", ...processLoadNotes]) {
    assert.ok(Number.isInteger(timing[note]) && Number(timing[note]) >= 0);
  }
  // Admission and the saved reply write to SQLite through the process's writer.
  assert.ok(Number(timing.sqliteBrokerRequests) >= 1);
  // Model requests and tool calls report totals; a tool kind that never ran has no total.
  assert.deepEqual(
    [
      timing.modelRequests,
      timing.modelWallMs,
      timing.modelFirstOutputMs,
      timing.modelFirstTextMs,
      timing.modelInputTokens,
      timing.modelOutputTokens,
      timing.modelCacheReadTokens,
      timing.modelReasoningTokens,
      timing.toolCalls,
      timing.toolMs,
      timing.fetchMs,
    ],
    [1, 900, 300, 400, 1200, 80, 1000, 30, 2, 35, 25],
  );
  assert.ok(Math.abs(Number(timing.finishedAtSec) - Date.now() / 1000) < 60);
  const marks: unknown = timing.marks;
  assert.ok(isRecord(marks));
  // Every step is recorded once, in the order the request reached it.
  assert.deepEqual(Object.keys(marks), [
    "identityVerified",
    "memberResolved",
    "accessAdmitted",
    "accessBound",
    "chatEntryRead",
    "routeGrantChecked",
    "bodyParsed",
    "aliasesPrepared",
    "storageAdmitted",
    "turnEntryRead",
    "admissionGrantChecked",
    "historyRead",
    "artifactsListed",
    "runnerStarting",
    "firstReplyDelta",
    "firstReasoning",
    "resultRead",
    "replyLastDelta",
    "doneSent",
  ]);
  let reached = 0;
  for (const [step, value] of Object.entries(marks)) {
    if (step === "replyLastDelta") {
      assert.ok(typeof value === "number" && value <= reached);
      continue;
    }
    assert.ok(typeof value === "number" && value >= reached);
    reached = value;
  }
  let previous = 0;
  for (const phase of [
    "admissionMs",
    "providerRequestStartMs",
    "firstProviderOutputMs",
    "firstClientVisibleOutputMs",
    "completionMs",
  ]) {
    const value: unknown = timing[phase];
    assert.equal(typeof value, "number");
    assert.ok(typeof value === "number" && value >= previous);
    // Admission measures pre-run work; the remaining phases start after admission.
    previous = phase === "admissionMs" ? 0 : value;
  }
  t.diagnostic(
    JSON.stringify({
      streamingChecks,
      streamingAccessMs,
      streamingWallMs: Math.round(streamingWallMs * 100) / 100,
      entryChecks,
      chunks: 48,
      remoteFixtureMs: 100,
    }),
  );
  await t.test("reopened saved chats and Main also send without a storage scan", async () => {
    const main = await call("smooth", "/conversations/main", {
      headers: {
        "x-grogu-profile": smooth.profileId,
      },
    });
    assert.equal(main.status, 200, await main.clone().text());
    const { chatId } = await main.json();
    for (const route of [smooth.route, `/chats/${chatId}`]) {
      assert.equal((await call("smooth", route)).status, 200, route);
      // Unmatched writes used to drop the ledger before the handler returned 404.
      assert.equal((await call("smooth", `${route}/unknown`, { method: "POST" })).status, 404);
      const before = timingLogs.length;
      const reply = await start("smooth", smooth.profileId, route);
      assert.equal(reply.status, 200, await reply.clone().text());
      assert.match(await reply.text(), /"type":"done"/u);
      assert.equal(timingLogs.length, before + 1);
      const admission: unknown = JSON.parse(timingLogs[before]!);
      assert.ok(isRecord(admission));
      assert.equal(admission.storageScanMs, 0, route);
      assert.ok(isRecord(admission.marks));
      assert.equal(
        Object.keys(admission.marks).some((mark) => mark.startsWith("storageScan")),
        false,
        route,
      );
    }
  });
  await t.test("revocation after route access prevents turn admission", async () => {
    const member = await setup("admission-revoked");
    let entered = false;
    run = async () => {
      entered = true;
    };
    validateRun = async () => {
      deniedRemotely.add("admission-revoked");
    };
    try {
      const reply = await start("admission-revoked", member.profileId, member.route);
      assert.equal(reply.status, 401);
      assert.equal(entered, false);
    } finally {
      validateRun = undefined;
      deniedRemotely.delete("admission-revoked");
    }
  });
  await t.test("provider-load progress reaches the client", async () => {
    const member = await setup("load-progress");
    const offered: boolean[] = [];
    run = async (turn) => {
      offered.push(turn.progress !== undefined);
      turn.progress?.({
        type: "progress",
        phase: "retrying",
        reason: "busy",
        attempt: 2,
        maxAttempts: 10,
        retryInMs: 15_000,
      });
      turn.progress?.({ type: "progress", phase: "responding" });
      await publishSyntheticReply(turn, "Synthetic reply");
    };
    const turnResponse = await call("load-progress", `${member.route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": member.profileId },
      body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
    });
    const events = (await turnResponse.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "done");
    const progress = events.filter((event) => event.type === "progress");
    assert.deepEqual(progress, [
      {
        type: "progress",
        seq: 2,
        phase: "retrying",
        reason: "busy",
        attempt: 2,
        maxAttempts: 10,
        retryInMs: 15_000,
      },
      { type: "progress", seq: 3, phase: "responding" },
    ]);
    assert.ok(progress.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
    assert.deepEqual(offered, [true]);
  });
  await t.test("step details reach the owner, live and saved", async () => {
    const member = await setup("activity-details");
    const finishedAt = 1_800_000_000_123;
    let turnCount = 0;
    run = async (turn) => {
      turnCount++;
      const publish = await admitSyntheticReply(turn);
      const searchId = `call_search_${turnCount}`;
      const fetchId = `call_fetch_${turnCount}`;
      await turn.activity({
        id: searchId,
        kind: "search",
        label: "Searching the web",
        status: "running",
        tool: "Web search",
        detail: { query: "weather in Seattle" },
      });
      const search = {
        id: searchId,
        kind: "search",
        label: "Searching the web",
        status: "done",
        tool: "Web search",
        finishedAt,
        detail: { query: "weather in Seattle", count: 2 },
      } satisfies ProtectedActivity;
      await turn.activity(search);
      await publish("Synthetic reply", {
        activity: [
          search,
          {
            kind: "fetch",
            id: fetchId,
            label: "Fetching a source",
            status: "failed",
            tool: "Web page",
            detail: { target: "docs.example.com", failure: "interrupted" },
          },
        ],
      });
    };
    const turnResponse = await call("activity-details", `${member.route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": member.profileId },
      body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
    });
    const events = (await turnResponse.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "done");
    const activity = events.filter((event) => event.type === "activity");
    assert.equal(activity.length, 2);
    assert.ok(events.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
    assert.deepEqual(
      activity.map(({ tool, finishedAt: at, detail }) => ({ tool, at, detail })),
      [
        { tool: "Web search", at: undefined, detail: { query: "weather in Seattle" } },
        {
          tool: "Web search",
          at: finishedAt,
          detail: { query: "weather in Seattle", count: 2 },
        },
      ],
    );
    const owned = (
      await (
        await call("activity-details", member.route, {
          headers: { "x-grogu-profile": member.profileId },
        })
      ).json()
    ).chat.messages.flatMap(
      (message: { activity?: ProtectedActivity[] }) => message.activity ?? [],
    ) as ProtectedActivity[];
    assert.equal(owned.length, 2);
    assert.deepEqual(
      owned.find((item) => item.id === "call_search_1"),
      {
        id: "call_search_1",
        kind: "search",
        label: "Searching the web",
        status: "done",
        tool: "Web search",
        finishedAt,
        detail: { query: "weather in Seattle", count: 2 },
      },
    );
    assert.deepEqual(
      owned.find((item) => item.id === "call_fetch_1"),
      {
        id: "call_fetch_1",
        kind: "fetch",
        label: "Fetching a source",
        status: "failed",
        tool: "Web page",
        detail: { target: "docs.example.com", failure: "interrupted" },
      },
    );
  });
  await t.test("a file step names its file only while the owner still has it", async () => {
    const member = await setup("activity-file");
    let created: { id: string; version: string } | undefined;
    run = async (turn) => {
      const publish = await admitSyntheticReply(turn);
      const action = created
        ? { action: "delete" as const, id: created.id, expectedVersion: created.version }
        : {
            action: "create" as const,
            filename: "report.pdf",
            encoding: "utf8" as const,
            content: "Synthetic report",
          };
      const callId = created ? "call_file_delete" : "call_file_create";
      const result = await turn.fileActions?.execute(action);
      const activity = {
        id: callId,
        kind: "tool",
        label: "Working on a file",
        status: "done",
        tool: "File",
        detail: created ? { action: "delete" } : { action: "create", file: "report.pdf" },
      } satisfies ProtectedActivity;
      await turn.activity(activity);
      if (!created) {
        assert.ok(Value.Check(ProtectedFileMutationResponseSchema, result));
        created = { id: result.artifact.id, version: result.artifact.version };
      }
      await publish(
        "Synthetic reply",
        { activity: [activity] },
        {
          activityFileIds: action.action === "create" && created ? [[callId, created.id]] : [],
        },
      );
    };
    const turn = () =>
      call("activity-file", `${member.route}/turns`, {
        method: "POST",
        headers: { "x-grogu-profile": member.profileId },
        body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
      }).then((reply) => reply.text());
    const liveDetail = (lines: string) =>
      lines
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "activity")
        .map((event) => event.detail);
    const details = async () =>
      (
        await (
          await call("activity-file", member.route, {
            headers: { "x-grogu-profile": member.profileId },
          })
        ).json()
      ).chat.messages
        .flatMap((message: { activity?: ProtectedActivity[] }) => message.activity ?? [])
        .map((item: ProtectedActivity) => [item.id, item.detail]);
    assert.deepEqual(liveDetail(await turn()), [{ action: "create", file: "report.pdf" }]);
    assert.deepEqual(await details(), [
      ["call_file_create", { action: "create", file: "report.pdf" }],
    ]);
    // Deleting the file removes its name from every earlier step; the action stays.
    assert.deepEqual(liveDetail(await turn()), [{ action: "delete" }]);
    assert.deepEqual(await details(), [
      ["call_file_create", { action: "create" }],
      ["call_file_delete", { action: "delete" }],
    ]);
  });
  await t.test("measured step durations reach the client, live and saved", async () => {
    const member = await setup("activity-timing");
    let turnCount = 0;
    run = async (turn) => {
      turnCount++;
      const publish = await admitSyntheticReply(turn);
      const callId = `call_${turnCount}`;
      await turn.activity({
        id: callId,
        kind: "search",
        label: "Searching the web",
        status: "running",
      });
      const activity = {
        id: callId,
        kind: "search",
        label: "Searching the web",
        status: "done",
        durationMs: 1840,
      } satisfies ProtectedActivity;
      await turn.activity(activity);
      await publish("Synthetic reply", { activity: [activity] });
    };
    const turnResponse = await call("activity-timing", `${member.route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": member.profileId },
      body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
    });
    const events = (await turnResponse.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "done");
    const activity = events.filter((event) => event.type === "activity");
    assert.deepEqual(
      activity.map((event) => event.durationMs),
      [undefined, 1840],
    );
    assert.ok(events.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
    const timed = (
      await (
        await call("activity-timing", member.route, {
          headers: { "x-grogu-profile": member.profileId },
        })
      ).json()
    ).chat.messages.flatMap(
      (message: { activity?: ProtectedActivity[] }) => message.activity ?? [],
    ) as ProtectedActivity[];
    assert.ok(timed.some((item) => item.id === "call_1" && item.durationMs === 1840));
  });
  await t.test("journal usage agrees in the stream and saved chat", async () => {
    const query = await setup("query-tokens");
    for (const usage of [
      { contextTokens: 200, inputTokens: 300, outputTokens: 30 },
      { contextTokens: 50, inputTokens: 100 },
    ]) {
      const replyUsage = { ...usage, provider: "sparky" as const, model: "synthetic" };
      run = async (turn) => {
        const publish = await admitSyntheticReply(turn);
        await publish("Synthetic reply", undefined, { replyUsage });
      };
      const next = await start("query-tokens", query.profileId, query.route);
      const events = (await next.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(events.at(-1)?.type, "done");
      assert.deepEqual(events.at(-2), { type: "usage", seq: 2, ...usage });
      assert.deepEqual((await (await call("query-tokens", query.route)).json()).usage, replyUsage);
    }
  });
  for (const kind of ["expiry", "logout", "revoke", "stop"] as const) {
    const subject = `synthetic-${kind}`;
    const { profileId, route } = await setup(subject);
    const started = Promise.withResolvers<ProtectedTurn>();
    const release = Promise.withResolvers<void>();
    releaseHeld = release.resolve;
    run = async (turn) => {
      await turn.delta("before-invalidation");
      started.resolve(turn);
      await release.promise;
      if (kind === "expiry") {
        await turn.reasoning("forbidden-after-invalidation");
      } else if (kind === "logout") {
        await turn.activity({
          id: "forbidden",
          kind: "fetch",
          label: "forbidden-after-invalidation",
          status: "done",
        });
      }
      await turn.delta("forbidden-after-invalidation");
      await turn.widgetDraft({
        type: "widget-draft",
        id: "forbidden",
        title: "Forbidden",
        receivedChars: 0,
      });
    };
    const active = await start(subject, profileId, route);
    const turn = await started.promise;
    if (kind === "expiry") {
      expired.add(subject);
    } else if (kind === "revoke") {
      assert.equal(await app.revokeProfile(profileId), true);
    } else {
      const result = await call(
        subject,
        kind === "logout" ? "/logout" : `${route}/runs/${turn.runId}/stop`,
        { method: "POST" },
      );
      assert.equal(result.status, kind === "logout" ? 204 : 200);
    }
    release.resolve();
    const tail = await active.text();
    assert.match(tail, /before-invalidation/u);
    assert.doesNotMatch(tail, /forbidden-after-invalidation|"id":"forbidden"|"type":"done"/u);
    assert.match(tail, /"type":"error"/u);
  }

  const coalesced = await setup("coalesced");
  run = async (turn) => {
    const remote = Promise.withResolvers<void>();
    releaseHeld = remote.resolve;
    validateRun = () => remote.promise;
    const before = remoteChecks;
    const first = turn.revalidate();
    const second = turn.revalidate();
    try {
      assert.equal(remoteChecks - before, 1, "Concurrent lifecycle checks share remote work.");
      await turn.delta("published-during-validation");
    } finally {
      remote.resolve();
      await Promise.all([first, second]);
      validateRun = undefined;
    }
  };
  const coalescedReply = await start("coalesced", coalesced.profileId, coalesced.route);
  assert.match(await coalescedReply.text(), /published-during-validation/u);

  const remoteRevoked = await setup("remote-revoked");
  const remoteStarted = Promise.withResolvers<ProtectedTurn>();
  const remoteRelease = Promise.withResolvers<void>();
  releaseHeld = remoteRelease.resolve;
  run = async (turn) => {
    await turn.delta("before-remote-revocation");
    remoteStarted.resolve(turn);
    await remoteRelease.promise;
    await turn.delta("forbidden-after-remote-revocation");
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const remoteReply = await start("remote-revoked", remoteRevoked.profileId, remoteRevoked.route);
  const remoteTurn = await remoteStarted.promise;
  const aborted = Promise.withResolvers<void>();
  remoteTurn.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
  deniedRemotely.add("remote-revoked");
  t.mock.timers.tick(5000);
  await aborted.promise;
  remoteRelease.resolve();
  const remoteTail = await remoteReply.text();
  assert.match(remoteTail, /before-remote-revocation/u);
  assert.doesNotMatch(remoteTail, /forbidden-after-remote-revocation|"type":"done"/u);
  assert.match(remoteTail, /"code":"interrupted"/u);
  t.mock.timers.reset();

  assert.doesNotMatch(
    timingLogs
      .join("")
      .replace(/"(?:profile|sessionAdmission|sessionEntry)":|"failurePhase":"sdk_session"/gu, ""),
    /synthetic|smooth|chunk-|draft|authorization|subject|profile|session|credential/iu,
  );
  assert.equal(streamingChecks, 0, "Chunks must not trigger identity requests or SQLite checks.");
  await t.test("editing a running member automation fences its next output", async () => {
    const headers = { "x-grogu-profile": smooth.profileId };
    const created = await call("smooth", "/automations", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Synthetic member automation",
        instructions: "Return a synthetic result.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const { automation } = (await created.json()) as ProtectedAutomationResponse;
    const route = `/automations/${automation.id}`;
    const running = Promise.withResolvers<ProtectedTurn>();
    const hold = Promise.withResolvers<void>();
    releaseHeld = hold.resolve;
    run = async (turn) => {
      running.resolve(turn);
      await hold.promise;
      turn.assertCurrent();
    };
    try {
      const started = await call("smooth", `${route}/run`, { method: "POST", headers });
      assert.equal(started.status, 202, await started.clone().text());
      const turn = await running.promise;
      await turn.delta("before-automation-edit");
      const edited = await call("smooth", route, {
        method: "PATCH",
        headers: { ...headers, "if-match": automation.version },
        body: JSON.stringify({ instructions: "Return an updated synthetic result." }),
      });
      assert.equal(edited.status, 200, await edited.clone().text());
      await assert.rejects(turn.delta("after-automation-edit"), { code: "definition_changed" });
    } finally {
      hold.resolve();
    }
  });
  await t.test("maintenance blocks writes but allows reads and accepted turns", async () => {
    const active = await setup("maintenance");
    const accepted = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    releaseHeld = hold.resolve;
    run = async (turn) => {
      const publish = await admitSyntheticReply(turn);
      accepted.resolve();
      await hold.promise;
      await turn.delta("accepted response");
      await publish("accepted response");
    };
    const acceptedResponse = await start("maintenance", active.profileId, active.route);
    await accepted.promise;
    const deadline = new AbortController();
    const drain = app.drainUserRequests(deadline.signal);
    assert.deepEqual(await (await call("maintenance", "/service-status")).json(), {
      status: "maintenance",
    });
    const rejected = await start("maintenance", active.profileId, active.route);
    assert.equal(rejected.status, 503);
    assert.equal(rejected.headers.get("retry-after"), "3");
    assert.equal((await rejected.json()).error.code, "service_maintenance");
    assert.equal((await call("maintenance", active.route)).status, 200);
    expired.add("maintenance");
    try {
      const revoked = await call("maintenance", active.route);
      assert.equal(revoked.status, 503);
      assert.equal((await revoked.json()).error.code, "service_maintenance");
    } finally {
      expired.delete("maintenance");
    }
    deadline.abort();
    assert.equal((await drain).drained, false);
    hold.resolve();
    assert.match(await acceptedResponse.text(), /accepted response/u);
    assert.deepEqual(await app.drainUserRequests(), { drained: true, remainingUserRequests: 0 });
    const savedReply = await call("maintenance", active.route);
    assert.equal(savedReply.status, 200);
    assert.equal((await savedReply.json()).chat.messages.at(-1)?.text, "accepted response");
  });
  await t.test(
    "shutdown refuses new member requests and masks an in-flight authority failure",
    async () => {
      const reader = createProtectedHttp(appOptions);
      const feedback = `${smooth.route}/feedback`;
      const read = (route: string, init?: RequestInit) => call("smooth", route, init, reader);
      const verifyMaintenance = async (reply: Response) => {
        assert.equal(reply.status, 503);
        assert.equal(reply.headers.get("retry-after"), "3");
        assert.equal((await reply.json()).error.code, "service_maintenance");
      };
      const revoke = () => {
        throw new ProtectedError(401, "unauthorized", "Synthetic revoked session.");
      };
      holdIdentity = revoke;
      try {
        assert.equal((await read(feedback)).status, 401);
      } finally {
        holdIdentity = undefined;
      }
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      holdIdentity = async () => {
        entered.resolve();
        await resume.promise;
        revoke();
      };
      const inFlight = read(feedback);
      await entered.promise;
      holdIdentity = undefined;
      const closing = reader.shutdown();
      try {
        await verifyMaintenance(await read(smooth.route));
        await verifyMaintenance(await read(feedback));
        await verifyMaintenance(await read("/chats", { method: "POST", body: "{}" }));
        await verifyMaintenance(await read("/logout", { method: "POST" }));
        await verifyMaintenance(
          await read(`${smooth.route}/runs/${randomUUID()}/stream`, {
            headers: { "x-grogu-profile": smooth.profileId },
          }),
        );
      } finally {
        resume.resolve();
        await closing;
      }
      await verifyMaintenance(await inFlight);
    },
  );
});
