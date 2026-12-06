import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  ProtectedActivitySchema,
  ProtectedFileMutationResponseSchema,
  ProtectedTurnEventSchema,
  type ProtectedActivity,
  type ProtectedFileReference,
  type ProtectedSpecialistTask,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
} from "../../src/config/sessions/session-accessor.js";
import { root } from "../../src/infra/fs-safe.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { addProtectedSubject } from "./admission-store.js";
import { ProtectedError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import { processLoadNotes } from "./process-load.js";
import { travelFixtureAgent } from "./specialist-agent.test-support.js";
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
  const app = createProtectedHttp({
    origin,
    accessIssuer: origin,
    stateDir,
    directory: { issuer: origin, allowedSubjects: [] },
    usersRoot: await root(usersDir),
    encryption,
    maxChatsPerUser: 10,
    maxFileBytes: 64_000,
    agentExtensions: [
      travelFixtureAgent,
      {
        id: "helper",
        name: "Helper",
        description: "Synthetic second specialist.",
        instructions: "Answer the synthetic task.",
        selectable: true,
      },
    ],
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    verifyIdentity: async (request) => {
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
      models: [
        { provider: "sparky", id: "synthetic", label: "Synthetic" },
        {
          provider: "anthropic",
          id: "synthetic-anthropic",
          label: "Synthetic alternate",
          attachments: { inputs: ["text", "image"], maxImages: 1 },
        },
      ],
      run: (turn) => run(turn),
      async steer() {
        assert.fail("No steering is needed.");
      },
    },
  });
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
  const call = (subject: string, route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", subject);
    headers.set("content-type", "application/json");
    return app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers,
      }),
    );
  };
  const setup = async (subject: string) => {
    // A human member's first /me opens their private Main, which needs an approved admission.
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
  run = async (turn) => {
    await turn.revalidate();
    turn.markStep("runnerStarting");
    turn.markTiming("providerRequestStartMs");
    turn.markTiming("firstProviderOutputMs");
    turn.modelRequest({
      requestId: "synthetic-request",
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
    for (const message of [
      { role: "user", content: turn.input.text },
      {
        role: "assistant",
        content: Array.from({ length: 12 }, (_, i) => `chunk-${i}`).join(""),
        stopReason: "stop",
      },
    ]) {
      turn.assertCurrent();
      await appendTranscriptMessage(
        { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
        { message },
      );
    }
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
  const saved = await (await call("smooth", smooth.route)).json();
  assert.equal(saved.chat.messages.at(-1)?.status, "complete");
  assert.equal(timingLogs.length, 1);
  const timing: unknown = JSON.parse(timingLogs[0]!);
  assert.ok(isRecord(timing));
  assert.deepEqual(
    Object.keys(timing).toSorted(),
    [
      "admissionMs",
      "providerRequestStartMs",
      "firstProviderOutputMs",
      "firstClientVisibleOutputMs",
      "completionMs",
      "accessChecks",
      "accessValidationMs",
      "outcome",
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
      ...processLoadNotes,
      "marks",
    ].toSorted(),
  );
  assert.equal(timing.outcome, "complete");
  assert.ok(Number.isInteger(timing.turnOrdinal) && Number(timing.turnOrdinal) >= 1);
  assert.equal(timing.activeTurns, 1);
  for (const note of ["storageQueueMs", "storageScanMs", ...processLoadNotes]) {
    assert.ok(Number.isInteger(timing[note]) && Number(timing[note]) >= 0);
  }
  // Admission and the saved reply write to SQLite through the process's writer.
  assert.ok(Number(timing.sqliteWrites) >= 1);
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
    "turnGrantChecked",
    "aliasesPrepared",
    "storageAdmitted",
    "turnEntryRead",
    "admissionGrantChecked",
    "historyRead",
    "artifactsListed",
    "runnerStarting",
    "resultRead",
  ]);
  let reached = 0;
  for (const value of Object.values(marks)) {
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
      chunks: 48,
      remoteFixtureMs: 100,
    }),
  );
  await t.test("provider-load progress reaches only clients that negotiate it", async () => {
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
      for (const message of [
        { role: "user", content: turn.input.text },
        { role: "assistant", content: "Synthetic reply", stopReason: "stop" },
      ]) {
        await appendTranscriptMessage(
          { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
          { message },
        );
      }
    };
    for (const capabilities of [undefined, "files-v1,turn-progress-v1"]) {
      const turnResponse = await call("load-progress", `${member.route}/turns`, {
        method: "POST",
        headers: {
          "x-grogu-profile": member.profileId,
          ...(capabilities ? { "x-alcove-capabilities": capabilities } : {}),
        },
        body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
      });
      const events = (await turnResponse.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(events.at(-1)?.type, "done");
      const progress = events.filter((event) => event.type === "progress");
      assert.deepEqual(
        progress,
        capabilities
          ? [
              {
                type: "progress",
                phase: "retrying",
                reason: "busy",
                attempt: 2,
                maxAttempts: 10,
                retryInMs: 15_000,
              },
              { type: "progress", phase: "responding" },
            ]
          : [],
      );
      assert.ok(progress.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
    }
    assert.deepEqual(offered, [false, true]);
  });
  await t.test("step details reach only the owner's activity-details clients", async () => {
    const member = await setup("activity-details");
    // The activity shape before step details: installed strict clients accept only this.
    const preDetailsActivity = Type.Object(
      Object.fromEntries(
        Object.entries(ProtectedActivitySchema.properties).filter(
          ([key]) => !["tool", "finishedAt", "detail"].includes(key),
        ),
      ),
      { additionalProperties: false },
    );
    const finishedAt = 1_800_000_000_123;
    let turnCount = 0;
    run = async (turn) => {
      turnCount++;
      const searchId = `call_search_${turnCount}`;
      const fetchId = `call_fetch_${turnCount}`;
      const append = (message: object) =>
        appendTranscriptMessage(
          { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
          { message },
        );
      await append({ role: "user", content: turn.input.text, timestamp: Date.now() });
      await turn.activity({
        id: searchId,
        kind: "search",
        label: "Searching the web",
        status: "running",
        tool: "Web search",
        detail: { query: "weather in Seattle" },
      });
      await turn.activity({
        id: searchId,
        kind: "search",
        label: "Searching the web",
        status: "done",
        tool: "Web search",
        finishedAt,
        detail: { query: "weather in Seattle", count: 2 },
      });
      await append({
        role: "assistant",
        provider: "sparky",
        model: "synthetic",
        api: "openai-completions",
        content: [
          {
            type: "toolCall",
            id: searchId,
            name: "web_search",
            arguments: { query: "weather in Seattle" },
          },
          {
            type: "toolCall",
            id: fetchId,
            name: "web_fetch",
            arguments: { url: "https://docs.example.com/private/path?token=synthetic" },
          },
        ],
        usage: { input: 10, output: 2 },
        stopReason: "toolUse",
        timestamp: Date.now(),
      });
      await append({
        role: "toolResult",
        toolCallId: searchId,
        toolName: "web_search",
        content: [],
        details: {
          results: [
            { title: "One", url: "https://example.com/one" },
            { title: "Two", url: "https://example.com/two" },
          ],
        },
        isError: false,
        timestamp: finishedAt,
      });
      await append({
        role: "toolResult",
        toolCallId: fetchId,
        toolName: "web_fetch",
        content: [{ type: "text", text: "Tool result missing." }],
        details: { openclawSyntheticMissingToolResult: true },
        isError: true,
        timestamp: finishedAt + 5,
      });
      await append({
        role: "assistant",
        provider: "sparky",
        model: "synthetic",
        api: "openai-completions",
        content: "Synthetic reply",
        usage: { input: 12, output: 3 },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    };
    for (const negotiated of [false, true]) {
      const turnResponse = await call("activity-details", `${member.route}/turns`, {
        method: "POST",
        headers: {
          "x-grogu-profile": member.profileId,
          ...(negotiated ? { "x-alcove-capabilities": "activity-details-v1" } : {}),
        },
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
      if (negotiated) {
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
      } else {
        for (const { type, ...item } of activity) {
          assert.equal(type, "activity");
          assert.ok(Value.Check(preDetailsActivity, item), JSON.stringify(item));
        }
      }
    }
    const read = async (capabilities?: string) =>
      (
        await (
          await call("activity-details", member.route, {
            headers: {
              "x-grogu-profile": member.profileId,
              ...(capabilities ? { "x-alcove-capabilities": capabilities } : {}),
            },
          })
        ).json()
      ).chat.messages.flatMap(
        (message: { activity?: ProtectedActivity[] }) => message.activity ?? [],
      ) as ProtectedActivity[];
    // Saved rows are rebuilt from the transcript, so details need no receipt or new storage.
    const owned = await read("activity-details-v1");
    assert.equal(owned.length, 4);
    for (const turn of [1, 2]) {
      assert.deepEqual(
        owned.find((item) => item.id === `call_search_${turn}`),
        {
          id: `call_search_${turn}`,
          kind: "search",
          label: "Searching the web",
          status: "done",
          tool: "Web search",
          finishedAt,
          detail: { query: "weather in Seattle", count: 2 },
        },
      );
      assert.deepEqual(
        owned.find((item) => item.id === `call_fetch_${turn}`),
        {
          id: `call_fetch_${turn}`,
          kind: "fetch",
          label: "Fetching a source",
          status: "failed",
          tool: "Web page",
          detail: { target: "docs.example.com", failure: "interrupted" },
        },
      );
    }
    assert.doesNotMatch(JSON.stringify(owned), /private|token/u);
    const legacy = await read();
    assert.equal(legacy.length, 4);
    assert.ok(legacy.every((item) => Value.Check(preDetailsActivity, item)));
  });
  await t.test("a file step names its file only while the owner still has it", async () => {
    const member = await setup("activity-file");
    let created: { id: string; version: string } | undefined;
    run = async (turn) => {
      const append = (message: object) =>
        appendTranscriptMessage(
          { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
          { message },
        );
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
      await turn.activity({
        id: callId,
        kind: "tool",
        label: "Working on a file",
        status: "done",
        tool: "File",
        detail: created ? { action: "delete" } : { action: "create", file: "report.pdf" },
      });
      if (!created) {
        assert.ok(Value.Check(ProtectedFileMutationResponseSchema, result));
        created = { id: result.artifact.id, version: result.artifact.version };
      }
      await append({ role: "user", content: turn.input.text, timestamp: Date.now() });
      await append({
        role: "assistant",
        provider: "sparky",
        model: "synthetic",
        api: "openai-completions",
        content: [{ type: "toolCall", id: callId, name: "file", arguments: action }],
        usage: { input: 1, output: 1 },
        stopReason: "toolUse",
        timestamp: Date.now(),
      });
      await append({
        role: "toolResult",
        toolCallId: callId,
        toolName: "file",
        content: [],
        details: result,
        isError: false,
        timestamp: Date.now(),
      });
      await append({
        role: "assistant",
        provider: "sparky",
        model: "synthetic",
        api: "openai-completions",
        content: "Synthetic reply",
        usage: { input: 1, output: 1 },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    };
    const turn = (capabilities: string) =>
      call("activity-file", `${member.route}/turns`, {
        method: "POST",
        headers: { "x-grogu-profile": member.profileId, "x-alcove-capabilities": capabilities },
        body: '{"provider":"sparky","model":"synthetic","text":"synthetic prompt"}',
      }).then((reply) => reply.text());
    const liveDetail = (lines: string) =>
      lines
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "activity")
        .map((event) => event.detail);
    const details = async (capabilities = "activity-details-v1,activity-files-v1") =>
      (
        await (
          await call("activity-file", member.route, {
            headers: {
              "x-grogu-profile": member.profileId,
              "x-alcove-capabilities": capabilities,
            },
          })
        ).json()
      ).chat.messages
        .flatMap((message: { activity?: ProtectedActivity[] }) => message.activity ?? [])
        .map((item: ProtectedActivity) => [item.id, item.detail]);
    // A client that negotiated only activity-details-v1 never sees the name, live or saved.
    assert.deepEqual(liveDetail(await turn("activity-details-v1")), [{ action: "create" }]);
    assert.deepEqual(await details(), [
      ["call_file_create", { action: "create", file: "report.pdf" }],
    ]);
    // Installed activity-details-v1 clients validate `detail` strictly and never see names.
    assert.deepEqual(await details("activity-details-v1"), [
      ["call_file_create", { action: "create" }],
    ]);
    // Deleting the file removes its name from every earlier step; the action stays.
    assert.deepEqual(liveDetail(await turn("activity-details-v1,activity-files-v1")), [
      { action: "delete" },
    ]);
    assert.deepEqual(await details(), [
      ["call_file_create", { action: "create" }],
      ["call_file_delete", { action: "delete" }],
    ]);
  });
  await t.test(
    "measured step durations reach only activity-timing clients, live and saved",
    async () => {
      const member = await setup("activity-timing");
      const legacyActivity = Type.Object(
        Object.fromEntries(
          Object.entries(ProtectedActivitySchema.properties).filter(
            ([key]) => !["durationMs", "tool", "finishedAt", "detail"].includes(key),
          ),
        ),
        { additionalProperties: false },
      );
      let target: (ProtectedTurn["target"] & { sessionId: string }) | undefined;
      let turnCount = 0;
      run = async (turn) => {
        turnCount++;
        target = { ...turn.target, sessionId: turn.id };
        const callId = `call_${turnCount}`;
        const childRunId = randomUUID();
        const append = (message: object) =>
          appendTranscriptMessage(
            { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
            { message },
          );
        await append({ role: "user", content: turn.input.text, timestamp: Date.now() });
        await turn.activity({
          id: callId,
          kind: "search",
          label: "Searching the web",
          status: "running",
        });
        await turn.activity({
          id: callId,
          kind: "search",
          label: "Searching the web",
          status: "done",
          durationMs: 1840,
        });
        turn.activityTimed(callId, 1840);
        await append({
          role: "assistant",
          provider: "sparky",
          model: "synthetic",
          api: "openai-completions",
          content: [{ type: "toolCall", id: callId, name: "web_search", arguments: {} }],
          usage: { input: 10, output: 2 },
          stopReason: "toolUse",
          timestamp: Date.now(),
        });
        await append({
          role: "toolResult",
          toolCallId: callId,
          toolName: "web_search",
          content: [],
          details: {},
          isError: false,
          timestamp: Date.now(),
        });
        await turn.saveChildResult({
          runId: childRunId,
          agentId: "travel",
          text: "Specialist answer",
          timestamp: Date.now(),
          activity: [
            {
              id: `${childRunId}:call_s`,
              kind: "tool",
              label: "Queuing a script",
              status: "done",
              durationMs: 75,
            },
          ],
        });
        turn.modelRequest({
          requestId: randomUUID(),
          provider: "sparky",
          model: "synthetic",
          workClass: null,
          outcome: "completed",
          usageSource: "native_terminal",
          wallDurationMs: null,
          queueWaitMs: null,
          timeToHeadersMs: null,
          timeToFirstByteMs: null,
          timeToFirstOutputMs: null,
          timeToFirstTextMs: null,
          timeToFirstReasoningMs: null,
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
        });
        await append({
          role: "assistant",
          provider: "sparky",
          model: "synthetic",
          api: "openai-completions",
          content: "Synthetic reply",
          usage: { input: 12, output: 3 },
          stopReason: "stop",
          timestamp: Date.now(),
        });
      };
      const capabilities = "specialist-stream-v1,activity-timing-v1";
      for (const negotiated of [false, true]) {
        const turnResponse = await call("activity-timing", `${member.route}/turns`, {
          method: "POST",
          headers: {
            "x-grogu-profile": member.profileId,
            ...(negotiated ? { "x-alcove-capabilities": capabilities } : {}),
          },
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
          negotiated ? [undefined, 1840] : [undefined, undefined],
        );
        assert.ok(events.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
        if (!negotiated) {
          assert.ok(activity.every((event) => !("durationMs" in event)));
        }
      }
      const read = async (headers: Record<string, string>) =>
        (
          await (
            await call("activity-timing", member.route, {
              headers: { "x-grogu-profile": member.profileId, ...headers },
            })
          ).json()
        ).chat.messages.flatMap(
          (message: { activity?: ProtectedActivity[] }) => message.activity ?? [],
        ) as ProtectedActivity[];
      const timed = await read({ "x-alcove-capabilities": capabilities });
      for (const id of ["call_1", "call_2"]) {
        assert.ok(timed.some((item) => item.id === id && item.durationMs === 1840));
      }
      assert.equal(timed.filter((item) => item.durationMs === 75).length, 2);
      const legacy = await read({ "x-alcove-capabilities": "specialist-stream-v1" });
      assert.ok(legacy.length >= 4 && legacy.every((item) => !("durationMs" in item)));
      assert.ok(legacy.every((item) => Value.Check(legacyActivity, item)));
      // An older runtime reads only token counters from the run receipt and strictly validates
      // saved specialist activity, so every stored row stays readable after a rollback.
      assert.ok(target);
      const stored = (
        await loadTranscriptEvents({ ...target, env: { OPENCLAW_STATE_DIR: stateDir } })
      ).flatMap((event) => (isRecord(event) && isRecord(event.message) ? [event.message] : []));
      const receipts = stored.flatMap((message) =>
        isRecord(message.protectedRunUsage) ? [message.protectedRunUsage] : [],
      );
      assert.equal(receipts.length, 2);
      for (const receipt of receipts) {
        assert.equal(typeof receipt.inputTokens, "number");
        assert.ok(isRecord(receipt.activityDurations));
        assert.deepEqual(Object.values(receipt.activityDurations), [1840]);
      }
      const childRows = stored.filter((message) => Array.isArray(message.protectedChildActivity));
      assert.equal(childRows.length, 2);
      for (const row of childRows) {
        assert.ok(
          (row.protectedChildActivity as unknown[]).every((item) =>
            Value.Check(legacyActivity, item),
          ),
        );
        assert.ok(isRecord(row.protectedChildActivityDurations));
        assert.deepEqual(Object.values(row.protectedChildActivityDurations), [75]);
      }
    },
  );
  await t.test(
    "last query totals include steering and specialists in both stream and saved chat",
    async () => {
      const query = await setup("query-tokens");
      const request = (turn: ProtectedTurn, inputTokens: number, outputTokens: number | null) =>
        turn.modelRequest({
          requestId: randomUUID(),
          provider: "sparky",
          model: "synthetic",
          workClass: null,
          outcome: "completed",
          usageSource: "native_terminal",
          wallDurationMs: null,
          queueWaitMs: null,
          timeToHeadersMs: null,
          timeToFirstByteMs: null,
          timeToFirstOutputMs: null,
          timeToFirstTextMs: null,
          timeToFirstReasoningMs: null,
          inputTokens,
          outputTokens,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
        });
      const append = async (turn: ProtectedTurn, message: object) => {
        await appendTranscriptMessage(
          { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
          { message },
        );
      };
      const reply = (input: number, output: number) => ({
        role: "assistant",
        provider: "sparky",
        model: "synthetic",
        api: "openai-completions",
        content: "Synthetic reply",
        usage: { input, output },
        stopReason: "stop",
        timestamp: Date.now(),
      });
      run = async (turn) => {
        await turn.saveUserMessage();
        request(turn, 1_000, 100);
        await append(turn, reply(1_000, 100));
      };
      assert.match(
        await (await start("query-tokens", query.profileId, query.route)).text(),
        /"type":"done"/u,
      );
      run = async (turn) => {
        await turn.saveUserMessage();
        request(turn, 100, 10);
        await append(turn, {
          ...reply(3, 10),
          usage: { input: 3, cacheRead: 97, output: 10 },
          stopReason: "toolUse",
        });
        // Accepted steering is a user row inside this same run, not a new HTTP turn.
        await append(turn, { role: "user", content: "A steering addition", timestamp: Date.now() });
        request(turn, 200, 20);
        await append(turn, reply(200, 20));
        request(turn, 300, 30);
        await turn.saveChildResult({
          runId: randomUUID(),
          agentId: "travel",
          text: "The query's specialist answer",
          timestamp: Date.now(),
          usage: {
            modelProvider: "sparky",
            model: "synthetic",
            inputTokens: 3,
            cacheRead: 297,
            outputTokens: 30,
            totalTokens: 300,
          },
        });
      };
      const result = await start("query-tokens", query.profileId, query.route);
      const events = (await result.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(events.at(-1)?.type, "done");
      assert.deepEqual(events.at(-2), {
        type: "usage",
        contextTokens: 300,
        inputTokens: 600,
        outputTokens: 60,
      });
      const completed = await (await call("query-tokens", query.route)).json();
      assert.deepEqual(completed.usage, {
        contextTokens: 300,
        inputTokens: 600,
        outputTokens: 60,
        provider: "sparky",
        model: "synthetic",
      });
      assert.equal(completed.chat.messages.at(-1)?.agentId, "travel");
      for (const incomplete of [false, true]) {
        run = async (turn) => {
          await turn.saveUserMessage();
          request(turn, 50, 5);
          if (incomplete) {
            request(turn, 50, null);
          }
          await append(turn, reply(50, 5));
        };
        const next = await start("query-tokens", query.profileId, query.route);
        assert.match(await next.text(), /"type":"done"/u);
        assert.deepEqual((await (await call("query-tokens", query.route)).json()).usage, {
          contextTokens: 50,
          inputTokens: incomplete ? 100 : 50,
          ...(incomplete ? {} : { outputTokens: 5 }),
          provider: "sparky",
          model: "synthetic",
        });
      }
    },
  );
  await t.test(
    "task-only retries retain the original turn, recover receipts, and reject busy or stale targets",
    async () => {
      const member = await setup("task-retry");
      const other = await setup("task-other");
      const headers = {
        "x-grogu-profile": member.profileId,
        "x-alcove-capabilities": "specialist-retry-v1,files-v1,artifacts-retention-v1",
      };
      const me = await (await call("task-retry", "/me", { headers })).json();
      assert.equal(me.capabilities.specialistRetry, true);
      assert.equal(me.capabilities.files, true);
      assert.equal(me.capabilities.artifactRetention, true);
      const read = async () => (await call("task-retry", member.route, { headers })).json();
      const execute = async (
        turn: ProtectedTurn,
        agentId: string,
        fail = false,
        saveFile = false,
      ) => {
        const owner = turn.specialistTask;
        assert.ok(owner);
        await owner.begin(agentId, turn.input.text);
        const runId = randomUUID();
        await owner.started(runId);
        turn.childEvent({ type: "child-start", agentId, runId });
        const files: ProtectedFileReference[] = [];
        if (saveFile) {
          const bindings = turn.fileActions?.bindChild?.(turn.assertCurrent);
          assert.ok(bindings);
          const createdFile = await bindings.execute({
            action: "create",
            filename: "specialist-result.txt",
            encoding: "utf8",
            content: "Requested specialist result.",
          });
          assert.ok(Value.Check(ProtectedFileMutationResponseSchema, createdFile));
          assert.ok(createdFile.artifact.kind === "file");
          const { id, version, name, size } = createdFile.artifact;
          const file = { id, version, name, size };
          files.push(file);
          turn.childEvent({ type: "child-file", agentId, runId, file });
        }
        await turn.saveChildResult({
          agentId,
          runId,
          text: fail ? "Synthetic failure." : `Answer from ${agentId}.`,
          timestamp: Date.now(),
          status: fail ? "failed" : "complete",
          files,
        });
        await owner.finish(fail ? "failed" : "complete");
        if (fail) {
          throw new ProtectedError(502, "agent_failed", "Synthetic failure.");
        }
        turn.childResult({ agentId, runId, text: `Answer from ${agentId}.` });
      };
      run = async (turn) => {
        await turn.saveUserMessage();
        await execute(turn, "helper");
        await execute(turn, "travel", true, true);
      };
      const original = await call("task-retry", `${member.route}/turns`, {
        method: "POST",
        headers: { ...headers, "x-alcove-capabilities": "specialist-retry-v1" },
        body: JSON.stringify({
          provider: "sparky",
          model: "synthetic",
          thinking: "medium",
          text: "Original specialist prompt. Save the result file.",
          mentions: [{ agentId: "helper" }, { agentId: "travel" }],
        }),
      });
      assert.equal(original.status, 200);
      const originalEvents = (await original.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(originalEvents.at(-1).type, "error");
      assert.ok(!originalEvents.some((event) => event.type === "child-file"));
      assert.ok(
        originalEvents.findIndex((event) => event.type === "specialist-task") <
          originalEvents.findIndex((event) => event.type === "child-start"),
      );
      const before = await read();
      assert.ok(before.chat.specialistTasks, "Specialist admission must survive a failed turn.");
      const failed: ProtectedSpecialistTask = before.chat.specialistTasks.find(
        (task: ProtectedSpecialistTask) => task.agentId === "travel",
      );
      assert.equal(failed.state, "failed");
      assert.ok(failed.runId);
      const user = before.chat.messages.find(
        (message: { role: string }) => message.role === "user",
      );
      assert.equal(user.parentRunId, failed.parentRunId);
      const sibling = before.chat.messages.find(
        (message: { agentId?: string }) => message.agentId === "helper",
      );
      const retryId = randomUUID();
      const retryRoute = `${member.route}/tasks/${failed.taskId}/retry`;
      const retryBody = JSON.stringify({ requestId: retryId, attemptId: failed.attemptId });
      const receiptRoute = `${member.route}/tasks/${failed.taskId}/retries/${retryId}`;
      const collision = await call("task-retry", retryRoute, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: failed.attemptId, attemptId: failed.attemptId }),
      });
      assert.equal(collision.status, 409);
      assert.equal((await collision.json()).error.code, "request_conflict");
      assert.equal(
        (
          await call("task-retry", retryRoute, {
            method: "POST",
            headers: { "x-grogu-profile": member.profileId },
            body: retryBody,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await call("task-other", retryRoute, {
            method: "POST",
            headers: { ...headers, "x-grogu-profile": other.profileId },
            body: retryBody,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await call("task-retry", retryRoute, {
            method: "POST",
            headers,
            body: JSON.stringify({
              requestId: retryId,
              attemptId: failed.attemptId,
              text: "Replace the original prompt.",
            }),
          })
        ).status,
        400,
      );
      assert.equal(
        (await (await call("task-retry", receiptRoute, { headers })).json()).state,
        "not-admitted",
      );
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      releaseHeld = release.resolve;
      let retryExecutions = 0;
      run = async (turn) => {
        retryExecutions++;
        assert.equal(turn.specialistRetry?.agent.id, "travel");
        assert.equal(
          turn.specialistRetry?.task,
          "Original specialist prompt. Save the result file.",
        );
        assert.equal(turn.input.model, "synthetic");
        assert.equal(turn.input.thinking, "medium");
        assert.equal(turn.mentionedAgents.length, 0);
        started.resolve();
        await release.promise;
        await execute(turn, "travel", false, true);
      };
      const retry = await call("task-retry", retryRoute, {
        method: "POST",
        headers,
        body: retryBody,
      });
      assert.equal(retry.status, 200);
      await started.promise;
      const pending = await (await call("task-retry", receiptRoute, { headers })).json();
      assert.equal(pending.state, "running");
      assert.equal(pending.task.replacesAttemptId, failed.attemptId);
      const duplicate = await call("task-retry", retryRoute, {
        method: "POST",
        headers,
        body: retryBody,
      });
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json()).error.code, "task_already_admitted");
      assert.equal(
        (
          await call("task-retry", retryRoute, {
            method: "POST",
            headers,
            body: JSON.stringify({ requestId: randomUUID(), attemptId: pending.task.attemptId }),
          })
        ).status,
        409,
      );
      release.resolve();
      const retriedEvents = (await retry.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(retriedEvents[0].type, "start");
      assert.equal(retriedEvents.at(-1).type, "done");
      assert.ok(!retriedEvents.some((event) => event.type === "delta"));
      const fileEvent = retriedEvents.find((event) => event.type === "child-file");
      assert.ok(fileEvent);
      assert.ok(Value.Check(ProtectedTurnEventSchema, fileEvent));
      assert.ok(fileEvent.type === "child-file");
      assert.equal(retryExecutions, 1);
      const completed = await (await call("task-retry", receiptRoute, { headers })).json();
      assert.equal(completed.state, "complete");
      assert.equal(
        (await call("task-retry", retryRoute, { method: "POST", headers, body: retryBody })).status,
        409,
      );
      assert.equal(retryExecutions, 1);
      const completedTarget = await call("task-retry", retryRoute, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: randomUUID(), attemptId: completed.task.attemptId }),
      });
      assert.equal((await completedTarget.json()).error.code, "task_not_retryable");
      const after = await read();
      assert.equal(
        after.chat.messages.filter((message: { role: string }) => message.role === "user").length,
        1,
      );
      assert.deepEqual(
        after.chat.messages.find((message: { id: string }) => message.id === sibling.id),
        sibling,
      );
      assert.equal(after.chat.messages.at(-1).parentRunId, user.parentRunId);
      assert.equal(after.chat.messages.at(-1).runId, completed.task.runId);
      assert.deepEqual(after.chat.messages.at(-1).files, [fileEvent.file]);
      const stale = await call("task-retry", retryRoute, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId: randomUUID(), attemptId: failed.attemptId }),
      });
      assert.equal((await stale.json()).error.code, "task_stale");
      const parentStarted = Promise.withResolvers<void>();
      const releaseParent = Promise.withResolvers<void>();
      const image = {
        name: "original.png",
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
      };
      releaseHeld = releaseParent.resolve;
      run = async (turn) => {
        await turn.saveUserMessage();
        parentStarted.resolve();
        await releaseParent.promise;
        throw new ProtectedError(502, "agent_failed", "Failed before any child dispatch.");
      };
      const noResult = await call("task-retry", `${member.route}/turns`, {
        method: "POST",
        headers: {
          ...headers,
          "x-alcove-capabilities": `${headers["x-alcove-capabilities"]},chat-attachments-v1`,
        },
        body: JSON.stringify({
          provider: "anthropic",
          model: "synthetic-anthropic",
          text: "No-result prompt.",
          requestId: randomUUID(),
          attachments: [image],
          credential: { accessToken: "synthetic-original-token" },
          mentions: [{ agentId: "helper" }],
        }),
      });
      assert.equal(noResult.status, 200);
      await parentStarted.promise;
      const pendingParent: ProtectedSpecialistTask = (await read()).chat.specialistTasks.at(-1);
      const parentBusy = await call(
        "task-retry",
        `${member.route}/tasks/${pendingParent.taskId}/retry`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ requestId: randomUUID(), attemptId: pendingParent.attemptId }),
        },
      );
      assert.equal(parentBusy.status, 409);
      assert.equal((await parentBusy.json()).error.code, "busy");
      releaseParent.resolve();
      await noResult.text();
      const noResultTask: ProtectedSpecialistTask = (await read()).chat.specialistTasks.at(-1);
      assert.equal(noResultTask.state, "failed");
      assert.equal(noResultTask.runId, undefined);
      assert.equal(noResultTask.provider, "anthropic");
      assert.equal(noResultTask.model, "synthetic-anthropic");
      assert.ok(!JSON.stringify(noResultTask).includes("synthetic-original-token"));
      const paged = await (
        await call("task-retry", `${member.route}?limit=1`, {
          headers: {
            ...headers,
            "x-alcove-capabilities": `${headers["x-alcove-capabilities"]},chat-pages-v1`,
          },
        })
      ).json();
      assert.equal(paged.chat.specialistTasks.length, (await read()).chat.specialistTasks.length);
      assert.equal(paged.chat.messages[0].parentRunId, noResultTask.parentRunId);
      run = async (turn) => {
        assert.equal(turn.specialistRetry?.agent.id, "helper");
        assert.equal(turn.input.text, "No-result prompt.");
        assert.equal(turn.input.provider, "anthropic");
        assert.equal(turn.input.model, "synthetic-anthropic");
        assert.equal(turn.input.credential?.accessToken, "synthetic-renewed-token");
        assert.deepEqual(
          turn.input.attachments?.map(({ bytes }) => bytes.toString("base64")),
          [image.data],
        );
        await execute(turn, "helper");
      };
      const noResultRetry = await call(
        "task-retry",
        `${member.route}/tasks/${noResultTask.taskId}/retry`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            requestId: randomUUID(),
            attemptId: noResultTask.attemptId,
            credential: { accessToken: "synthetic-renewed-token" },
          }),
        },
      );
      assert.match(await noResultRetry.text(), /"type":"done"/u);
      assert.equal(
        (await read()).chat.messages.filter((message: { role: string }) => message.role === "user")
          .length,
        2,
      );
      const legacy = await (await call("task-retry", member.route)).json();
      assert.equal(legacy.chat.specialistTasks, undefined);
      const streamOnly = await (
        await call("task-retry", member.route, {
          headers: { ...headers, "x-alcove-capabilities": "specialist-stream-v1" },
        })
      ).json();
      assert.equal(streamOnly.chat.specialistTasks, undefined);
      assert.ok(
        streamOnly.chat.messages.every(
          (message: { specialistTask?: unknown; parentRunId?: string }) =>
            message.specialistTask === undefined && message.parentRunId === undefined,
        ),
      );
      assert.ok(
        legacy.chat.messages.every(
          (message: { parentRunId?: string; specialistTask?: unknown }) =>
            message.parentRunId === undefined && message.specialistTask === undefined,
        ),
      );
    },
  );
  for (const kind of ["expiry", "logout", "revoke", "stop"] as const) {
    const subject = `synthetic-${kind}`;
    const { profileId, route } = await setup(subject);
    const started = Promise.withResolvers<ProtectedTurn>();
    const release = Promise.withResolvers<void>();
    releaseHeld = release.resolve;
    const childRunId = randomUUID();
    run = async (turn) => {
      turn.childEvent({ type: "child-start", runId: childRunId, agentId: "travel" });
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
    if (kind === "stop") {
      const stoppedChat = await (
        await call(subject, route, {
          headers: { "x-alcove-capabilities": "specialist-stream-v1" },
        })
      ).json();
      const reply = stoppedChat.chat.messages.at(-1);
      assert.equal(reply?.agentId, "travel");
      assert.equal(reply.runId, childRunId);
      assert.equal(reply.status, "failed");
      assert.match(reply.text, /did not finish/u);
    }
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
    timingLogs.join(""),
    /synthetic|smooth|chunk-|draft|authorization|subject|profile|session|credential/iu,
  );
  assert.equal(streamingChecks, 0, "Chunks must not trigger identity requests or SQLite checks.");
  await t.test("maintenance closes new writes but lets an accepted user turn settle", async () => {
    const active = await setup("maintenance");
    const accepted = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    releaseHeld = hold.resolve;
    run = async (turn) => {
      await turn.saveUserMessage();
      accepted.resolve();
      await hold.promise;
      await turn.delta("accepted response");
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
    deadline.abort();
    assert.equal((await drain).drained, false);
    hold.resolve();
    assert.match(await acceptedResponse.text(), /accepted response/u);
    assert.deepEqual(await app.drainUserRequests(), { drained: true, remainingUserRequests: 0 });
  });
});
