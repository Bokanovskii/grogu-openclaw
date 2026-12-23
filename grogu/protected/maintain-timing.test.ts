import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../src/state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { removeProtectedChatFeedbackEvidence } from "../../src/state/protected-feedback-chat.js";
import { insertProtectedTurnTelemetry } from "../../src/state/protected-feedback-telemetry-write.js";
import { ensureProtectedFeedbackSchema } from "../../src/state/protected-feedback.js";
import type { ProtectedToolEvidence } from "../../src/state/protected-tool-telemetry.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createProtectedDeploymentControl,
  getTurnToolEvidenceRunId,
} from "./deployment-control.js";
import { readProtectedTurnToolEvidence } from "./feedback-store.js";
import { sparkyRef } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { JournalProjectionMismatch, journalPublishFailure } from "./turn-diagnostics.js";

void test("Copilot maintenance accepts no selection and prints only a closed status", async (t) => {
  const cleanupState: { closeControl?: () => Promise<void> } = {};
  const home = useAutoCleanupTempDirTracker((cleanup) =>
    t.after(async () => {
      await cleanupState.closeControl?.();
      cleanup();
    }),
  ).make("gproof-");
  const config = path.join(home, "config");
  await mkdir(config, { mode: 0o700 });
  let result: unknown = "qualified";
  let calls = 0;
  const control = await createProtectedDeploymentControl(
    path.join(config, "runtime-control.sock"),
    async (action) => {
      assert.equal(action, "qualify-owner-copilot");
      calls++;
      return result;
    },
  );
  cleanupState.closeControl = () => control.close();
  const run = (...args: string[]) =>
    new Promise<{ code: string | number | undefined; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          [
            "--import",
            "./scripts/tsx.mjs",
            "grogu/protected/maintain.ts",
            "qualify-owner-copilot",
            ...args,
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              OPENCLAW_STATE_DIR: path.join(home, "state"),
              OPENCLAW_CONFIG_PATH: path.join(config, "openclaw.json"),
              OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets", "storage-key"),
            },
          },
          (error, stdout, stderr) => resolve({ code: error?.code, stdout, stderr }),
        );
      },
    );
  const qualified = await run();
  assert.equal(qualified.code, undefined, qualified.stderr);
  assert.equal(qualified.stdout, '{"status":"qualified"}\n');
  result = "unavailable";
  const unavailable = await run();
  assert.equal(unavailable.code, 1, unavailable.stderr);
  assert.equal(unavailable.stdout, '{"status":"unavailable"}\n');
  result = { status: "qualified", details: "synthetic-private-diagnostic" };
  const invalid = await run();
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /qualification status is invalid/u);
  assert.doesNotMatch(invalid.stderr, /synthetic-private-diagnostic/u);
  const selection = await run("another-owner");
  assert.equal(selection.code, 1);
  assert.equal(selection.stdout, "");
  assert.equal(calls, 3);
});

void test("worker maintenance emits bounded settlement failure evidence and refuses raw output", async (t) => {
  const cleanupState: { closeControl?: () => Promise<void> } = {};
  const home = useAutoCleanupTempDirTracker((cleanup) =>
    t.after(async () => {
      await cleanupState.closeControl?.();
      cleanup();
    }),
  ).make("gproof-");
  const config = path.join(home, "config");
  await mkdir(config, { mode: 0o700 });
  const status = {
    state: "failed",
    settled: true,
    executionSettled: true,
    workspaceClosed: false,
    exitCode: null,
    textBytes: 43,
    textTruncated: false,
  };
  const settlementFailure = { failedChecks: ["state", "exitCode"], status };
  let includeRawOutput = false;
  const control = await createProtectedDeploymentControl(
    path.join(config, "runtime-control.sock"),
    async () => ({
      ownership: "operator-synthetic",
      scope: "ordinary-runtime-clock-idle-expiry",
      evidence: {
        outcome: "failed",
        failure: "program-settlement",
        settlementFailure: includeRawOutput
          ? { ...settlementFailure, status: { ...status, output: "never-export" } }
          : settlementFailure,
      },
    }),
  );
  cleanupState.closeControl = () => control.close();
  const run = () =>
    new Promise<{ code: string | number | undefined; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          [
            "--import",
            "./scripts/tsx.mjs",
            "grogu/protected/maintain.ts",
            "member-worker-acceptance",
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              OPENCLAW_STATE_DIR: path.join(home, "state"),
              OPENCLAW_CONFIG_PATH: path.join(config, "openclaw.json"),
              OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets", "storage-key"),
            },
          },
          (error, stdout, stderr) => resolve({ code: error?.code ?? undefined, stdout, stderr }),
        );
      },
    );
  const refusal = await run();
  assert.equal(refusal.code, 1, refusal.stderr);
  assert.deepEqual(JSON.parse(refusal.stdout).evidence.settlementFailure, settlementFailure);
  includeRawOutput = true;
  const invalid = await run();
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /settlement evidence is invalid/u);
  assert.doesNotMatch(invalid.stderr, /never-export/u);
});

void test("maintenance returns only recent timing fields and allowlisted script evidence", async (t) => {
  const cleanup: { closeControl?: () => Promise<void>; releaseOwner?: () => void } = {};
  const home = useAutoCleanupTempDirTracker((remove) =>
    t.after(async () => {
      try {
        await cleanup.closeControl?.();
        await closeOpenClawStateDatabaseByPathAsync(
          resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: path.join(home, "state") }),
        );
      } finally {
        cleanup.releaseOwner?.();
        remove();
      }
    }),
  ).make("gproof-");
  const stateDir = path.join(home, "state");
  const configDir = path.join(home, "config");
  const requestId = randomUUID();
  const olderRequestId = randomUUID();
  const evidenceRunId = randomUUID();
  const chatId = randomUUID();
  const profileId = randomUUID();
  const env = {
    ...process.env,
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(configDir, "openclaw.json"),
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets", "storage-key"),
  };
  await mkdir(path.join(stateDir, "logs"), { recursive: true });
  const owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  cleanup.releaseOwner = () => owner.release();
  await mkdir(path.dirname(env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE), { mode: 0o700 });
  await writeFile(env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE, randomBytes(32), { mode: 0o600 });
  await mkdir(configDir, { mode: 0o700 });
  const control = await createProtectedDeploymentControl(
    path.join(configDir, "runtime-control.sock"),
    async (action) => {
      const runId = getTurnToolEvidenceRunId(action);
      assert.ok(runId);
      const keys = ["OPENCLAW_STATE_DIR", "OPENCLAW_PROTECTED_STORAGE_KEY_FILE"] as const;
      const previous = keys.map((key) => [key, process.env[key]] as const);
      process.env.OPENCLAW_STATE_DIR = stateDir;
      process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
      try {
        return await readProtectedTurnToolEvidence(stateDir, runId);
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      }
    },
  );
  cleanup.closeControl = () => control.close();
  const nativeSdk = {
    status: "recorded",
    sendMs: 15,
    sdkSendMs: 38,
    firstMessageSaveStartedMs: 41,
    firstMessageSavedMs: 44,
    firstMessageAcknowledgedMs: 50,
    firstMessageContinuationMs: 51,
    sdkSendStartMs: 51,
    firstPublicDeltaMs: 64,
    firstPublicTextMs: 78,
    spans: [{ phase: "session.timing.model_websocket_connect", startMs: 40, durationMs: 8 }],
  };
  const nativeSdkModel = { provider: "github-copilot", model: "gpt-6-luna" };
  const promptProfile = {
    inputBytes: { identity: 196, toolInstructions: 890, pluginCatalog: 54 },
    totalTokens: 2720,
    systemTokens: 1395,
    customInstructionTokens: 0,
    systemToolTokens: 1100,
    mcpToolTokens: 76,
    messageTokens: 149,
    skillTokens: null,
    tools: [{ name: "web_fetch", descriptionBytes: 43, schemaBytes: 104, tokens: 32 }],
  };
  const registeredTools = [
    { name: "web_fetch", deferLoading: false },
    { name: "automations_list", deferLoading: true },
    { name: "github-web_search", deferLoading: null },
  ];
  const sparkyRequestTools = {
    requests: [["web_fetch"], ["web_fetch", "automations_list"]],
    truncated: false,
  };
  const toolEvidence: ProtectedToolEvidence = {
    calls: [
      {
        tool: "web_fetch",
        operation: "web_fetch",
        status: "failed",
        durationMs: 2,
        failure: "sdk_error",
        toolFailure: { stage: "sdk", errorClass: "Error", reason: "exception" },
        nativeFetchFailureCode: "dns",
      },
      ...(["script_input", "temporary_file_write"] as const).map((tool) => ({
        tool,
        operation: tool,
        status: "failed" as const,
        durationMs: 5,
        toolFailure: {
          stage: "host" as const,
          errorClass: "MemberWorkerFailure" as const,
          reason: "exception" as const,
        },
        hostFailureDetail: "Script worker: not-found (workspace.write).",
      })),
    ],
    truncated: false,
  };
  const sdkFailure = {
    provider: "github-copilot",
    model: "synthetic",
    code: "ERR_INVALID_STATE",
    errorClass: "TypeError",
    frames: ["native-protected-turn.ts:380:12"],
    message: "Exception message withheld.",
  };
  const sdkErrorDiagnostic =
    'native-sdk:{"phase":"sdk_session","code":"ERR_INVALID_STATE","message":"Synthetic SDK detail."}';
  const sdkTurnOrder = [
    {
      events: [
        { kind: "narration", elapsedMs: 2 },
        { kind: "tool-start", elapsedMs: 4, tool: 1 },
        { kind: "tool-settle", elapsedMs: 8, tool: 1 },
        { kind: "no-final", elapsedMs: 9 },
      ],
      truncated: false,
    },
  ];
  const records = Array.from({ length: 25 }, (_, accessChecks) =>
    JSON.stringify({
      admissionMs: 1,
      providerRequestStartMs: 2,
      firstProviderOutputMs: null,
      firstClientVisibleOutputMs: 3,
      accessChecks,
      accessValidationMs: 4,
      completionMs: 5,
      // Every record written before the step marks existed already carried an outcome.
      outcome: "complete",
      privateText: "do-not-export",
      ...(accessChecks === 0 ? { requestId: olderRequestId } : {}),
      ...(accessChecks === 24
        ? {
            requestId,
            evidenceRunId,
            outcome: "failed",
            failurePhase: "sdk_session",
            failureReason: "sdk_error",
            sdkFailure: {
              ...sdkFailure,
              journal: journalPublishFailure(new JournalProjectionMismatch("terminal_text")),
            },
            turnOrdinal: 7,
            finishedAtSec: 1_800_000_000,
            activeTurns: 2,
            nativeSdk,
            nativeSdkModel,
            nativeGithubSearchStartupTimeouts: [{ phase: "github-tools", elapsedMs: 8_002 }],
            sdkTurnOrder,
            sdkToolExposure: [
              { phase: "dispatch", tools: registeredTools },
              { phase: "first-response", promptProfile },
            ],
            sparkyRequestTools,
            replyRepeatEvidence: {
              provider: { repeatSeam: true, repeatedWords: 4, text: "do-not-export" },
              sdkFinal: { repeatSeam: true, repeatedWords: 4, messagesJoined: 2 },
              saved: { repeatSeam: true, repeatedWords: 999 },
            },
            sparkyRequestOutcomes: {
              requests: [
                {
                  finishReason: "tool_calls",
                  openedMs: 171,
                  closedMs: 508,
                  promptTokens: 10,
                  completionTokens: 2,
                  reply: "do-not-export",
                },
                {
                  finishReason: "length",
                  promptTokens: 80,
                  completionTokens: 8,
                  reasoningTokens: 8,
                },
                { finishReason: "private text", promptTokens: -1 },
              ],
              truncated: false,
            },
            sparkyWatchdogExchangeInFlight: false,
            admissionSteps: {
              storedAccount: { wallMs: 42, loopStallMs: 9, raw: "do-not-export" },
              copilotCatalog: { wallMs: 3, loopStallMs: "private text" },
              "private-step": { wallMs: 1, loopStallMs: 0 },
            },
            scripts: {
              offered: ["script_execute", "private-tool", "temporary_file_write"],
              called: ["script_execute", "path:synthetic"],
              workerOutcome: "exited",
              payload: "do-not-export",
            },
            marks: {
              identityVerified: 3,
              "private-step": 4,
              bodyParsed: "private text",
              modelResolved: -1,
              runnerStarting: 40,
              nativeHotMissPending: 41,
              nativeWorkspaceOpenExchangeStarted: 41,
              nativeWorkspaceOpenDispatched: 42,
            },
          }
        : {}),
      ...(accessChecks === 22
        ? {
            outcome: "failed",
            sdkFailure: {
              ...sdkFailure,
              journal: {
                phase: "journal_publish",
                reason: "projection_mismatch",
                mismatch: "do-not-export",
              },
            },
          }
        : {}),
      ...(accessChecks === 23
        ? {
            requestId: "not-a-uuid",
            outcome: "failed",
            failurePhase: "private text",
            failureReason: "private text",
            sdkFailure: { ...sdkFailure, message: "do-not-export" },
            activeTurns: -1,
            nativeGithubSearchStartupTimeouts: [
              { phase: "github-catalog", elapsedMs: 8_002, payload: "do-not-export" },
            ],
            marks: "private text",
            nativeSdk: {
              ...nativeSdk,
              spans: [{ ...nativeSdk.spans[0], attributes: "do-not-export" }],
            },
            sdkToolExposure: [
              {
                phase: "dispatch",
                tools: [{ ...registeredTools[0], schema: "do-not-export" }],
              },
              {
                phase: "first-response",
                promptProfile: {
                  ...promptProfile,
                  tools: [{ ...promptProfile.tools[0], description: "do-not-export" }],
                },
              },
            ],
            sparkyRequestTools: { ...sparkyRequestTools, prompt: "do-not-export" },
            toolEvidence: {
              ...toolEvidence,
              calls: [{ ...toolEvidence.calls[0], output: "do-not-export" }],
            },
          }
        : {}),
    }),
  );
  await writeFile(
    path.join(stateDir, "logs", "runtime.stdout.log"),
    `[protected-turn-timing] ${records[0]}\n` +
      `${"unrelated log padding\n".repeat(50_000)}` +
      `${records
        .slice(1)
        .map((record) => `[protected-turn-timing] ${record}`)
        .join("\n")}\n` +
      '[protected-turn-timing] {"admissionMs":"private text"}\n',
  );
  const run = (...args: string[]) =>
    new Promise<{ code: string | number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "turn-timings", ...args],
        { env, encoding: "utf8" },
        (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private|do-not-export/u);
  const returned = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(returned.length, 20);
  const record = (index: number) => {
    const found = returned[index];
    assert.ok(found, `Record ${index} is missing.`);
    return found;
  };
  assert.equal(record(0).accessChecks, 5);
  assert.equal(record(19).accessChecks, 24);
  const timingKeys = [
    "admissionMs",
    "providerRequestStartMs",
    "firstProviderOutputMs",
    "firstClientVisibleOutputMs",
    "accessChecks",
    "accessValidationMs",
    "completionMs",
  ];
  assert.deepEqual(Object.keys(record(0)), [...timingKeys, "outcome"]);
  // Invalid optional values are dropped without discarding the record.
  assert.deepEqual(Object.keys(record(17)), [...timingKeys, "outcome"]);
  assert.deepEqual(Object.keys(record(18)), [...timingKeys, "outcome"]);
  assert.deepEqual(record(19), {
    admissionMs: 1,
    providerRequestStartMs: 2,
    firstProviderOutputMs: null,
    firstClientVisibleOutputMs: 3,
    accessChecks: 24,
    accessValidationMs: 4,
    completionMs: 5,
    outcome: "failed",
    failurePhase: "sdk_session",
    failureReason: "sdk_error",
    sdkFailure: {
      ...sdkFailure,
      journal: {
        phase: "journal_publish",
        reason: "projection_mismatch",
        mismatch: "terminal_text",
      },
    },
    requestId,
    turnOrdinal: 7,
    admissionSteps: { storedAccount: { wallMs: 42, loopStallMs: 9 } },
    finishedAtSec: 1_800_000_000,
    activeTurns: 2,
    marks: {
      identityVerified: 3,
      runnerStarting: 40,
      nativeHotMissPending: 41,
      nativeWorkspaceOpenExchangeStarted: 41,
      nativeWorkspaceOpenDispatched: 42,
    },
    scripts: {
      offered: ["script_execute", "temporary_file_write"],
      called: ["script_execute"],
      workerOutcome: "exited",
    },
    nativeSdk,
    nativeSdkModel,
    nativeGithubSearchStartupTimeouts: [{ phase: "github-tools", elapsedMs: 8_002 }],
    registeredTools,
    promptProfile,
    sparkyRequestTools,
    replyRepeatEvidence: {
      provider: { repeatSeam: true, repeatedWords: 4 },
      sdkFinal: { repeatSeam: true, repeatedWords: 4, messagesJoined: 2 },
    },
    sparkyRequestOutcomes: {
      requests: [
        {
          finishReason: "tool_calls",
          promptTokens: 10,
          completionTokens: 2,
          openedMs: 171,
          closedMs: 508,
        },
        { finishReason: "length", promptTokens: 80, completionTokens: 8, reasoningTokens: 8 },
        {},
      ],
      truncated: false,
    },
    sparkyWatchdogExchangeInFlight: false,
  });
  assert.deepEqual(Object.keys(record(19)).slice(timingKeys.length), [
    "outcome",
    "failurePhase",
    "failureReason",
    "sdkFailure",
    "requestId",
    "turnOrdinal",
    "nativeGithubSearchStartupTimeouts",
    "finishedAtSec",
    "activeTurns",
    "admissionSteps",
    "marks",
    "scripts",
    "nativeSdk",
    "nativeSdkModel",
    "registeredTools",
    "promptProfile",
    "sparkyRequestTools",
    "replyRepeatEvidence",
    "sparkyRequestOutcomes",
    "sparkyWatchdogExchangeInFlight",
  ]);
  const database = openOpenClawStateDatabase({ env });
  ensureProtectedFeedbackSchema(database);
  runOpenClawStateWriteTransaction(
    ({ db }) =>
      insertProtectedTurnTelemetry(db, {
        id: evidenceRunId,
        profileId,
        memberLabel: "Synthetic",
        chatId,
        responseId: randomUUID(),
        createdAt: Date.now(),
        agentId: null,
        status: "failed",
        errorCode: "provider_failed",
        errorDiagnostic: sdkErrorDiagnostic,
        toolCalls: toolEvidence,
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 5,
        files: [],
        requests: [],
        storageOverheadBytes: 0,
      }),
    { database, env },
  );
  const exact = await run(requestId);
  assert.equal(exact.code, 0, exact.stderr);
  assert.deepEqual(JSON.parse(exact.stdout), {
    ...record(19),
    sdkTurnOrder,
    toolEvidence,
    sdkErrorDiagnostic,
  });
  removeProtectedChatFeedbackEvidence(database, { profileId, chatId, overheadBytes: 0 });
  const deleted = await run(requestId);
  assert.equal(deleted.code, 0, deleted.stderr);
  // Chat deletion keeps content-free tool evidence but drops free host failure text.
  const contentFree = structuredClone(toolEvidence);
  for (const call of contentFree.calls) {
    delete call.hostFailureDetail;
  }
  assert.deepEqual(JSON.parse(deleted.stdout), {
    ...record(19),
    sdkTurnOrder,
    toolEvidence: contentFree,
  });
  assert.doesNotMatch(deleted.stdout, /Script worker|Synthetic SDK detail/u);
  const older = await run(olderRequestId);
  assert.equal(older.code, 0, older.stderr);
  assert.equal(JSON.parse(older.stdout).requestId, olderRequestId);
  assert.equal(JSON.parse(older.stdout).accessChecks, 0);
  await writeFile(path.join(stateDir, "logs", "runtime.stdout.log"), "unrelated log text\n");
  const empty = await run();
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout, "");
});

void test("owner route maintenance merges daily counters and does not print private log data", async (t) => {
  const home = useAutoCleanupTempDirTracker((cleanup) => t.after(cleanup)).make("gproof-");
  const stateDir = path.join(home, "state");
  await mkdir(path.join(stateDir, "logs"), { recursive: true });
  await writeFile(
    path.join(stateDir, "logs", "runtime.stdout.log"),
    [
      "private text outside the aggregate",
      '[protected-owner-route-counts] {"day":"2026-12-01","counts":{"sdk":2,"specialist":1,"private text":99}}',
      '[protected-owner-route-counts] {"day":"2026-12-01","counts":{"sdk":3,"worker-unavailable":2,"worker-broker-missing":1,"worker-scheduled-not-ready":1,"worker-documents-not-ready":1,"scheduled-bindings-missing":1,"managed-member-research-embedded":1}}',
      '[protected-owner-route-counts] {"day":"2026-12-02","counts":{"specialist":4,"sdk":"private text"}}',
      '[protected-owner-route-counts] {"day":"2026-12-02","counts":{"sdk":99}}',
    ].join("\n"),
  );
  const result = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "owner-route-counts"],
    {
      env: {
        ...process.env,
        HOME: home,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    truncated: false,
    days: [
      {
        day: "2026-12-01",
        counts: {
          sdk: 5,
          specialist: 1,
          "worker-unavailable": 2,
          "worker-broker-missing": 1,
          "worker-scheduled-not-ready": 1,
          "worker-documents-not-ready": 1,
          "scheduled-bindings-missing": 1,
          "managed-member-research-embedded": 1,
        },
      },
      { day: "2026-12-02", counts: { specialist: 4 } },
    ],
  });
});

void test("enable-fresh-browser leaves protected.json unchanged when the download fails", async (t) => {
  const home = path.resolve(".artifacts", `protected-browser-${randomUUID()}`);
  const configPath = path.join(home, "config", "protected.json");
  await mkdir(path.join(home, "config"), { recursive: true });
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = `${JSON.stringify({ stateDir: path.join(home, "state") })}\n`;
  await writeFile(configPath, original);
  const result = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "enable-fresh-browser"],
    {
      env: {
        ...process.env,
        HOME: home,
        OPENCLAW_STATE_DIR: path.join(home, "state"),
        OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
        // An empty cache plus an unreachable mirror forces the download to fail offline.
        PLAYWRIGHT_BROWSERS_PATH: path.join(home, "browsers"),
        PLAYWRIGHT_DOWNLOAD_HOST: "http://127.0.0.1:9",
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /protected\.json is unchanged/u);
  assert.equal(await readFile(configPath, "utf8"), original);
});

void test("member script maintenance reports only its setting and restores each prior state", async (t) => {
  const home = path.resolve(".artifacts", `protected-script-settings-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const configPath = path.join(home, "config", "protected.json");
  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await mkdir(stateDir, { mode: 0o700 });
  t.after(() => rm(home, { recursive: true, force: true }));
  const configuration = {
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: "https://example.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    stateDir,
    allowedSubjects: [],
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: path.join(stateDir, "copilot-requests-pat"),
    browser: "fresh",
    otherOwnerSetting: { value: "synthetic-preserved" },
    storageLimits: { userBytes: 1024, globalBytes: 2048, freeFloorBytes: 1024 },
  };
  const run = (setting: string, command = "member-scripts") =>
    spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", command, setting],
      {
        env: {
          ...process.env,
          HOME: home,
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
        },
        encoding: "utf8",
      },
    );
  for (const previous of [undefined, false, true]) {
    const original = {
      ...configuration,
      ...(previous === undefined ? {} : { memberScripts: previous }),
    };
    await writeFile(configPath, `${JSON.stringify(original)}\n`, { mode: 0o600 });
    const status = run("status");
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout, `${previous === undefined ? "none" : String(previous)}\n`);
    const enabled = run("true");
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      ...configuration,
      memberScripts: true,
    });
    const restored = run(status.stdout.trim());
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), original);
  }
  for (const previous of [undefined, false, true]) {
    const original = {
      ...configuration,
      ...(previous === undefined ? {} : { localPersonalConnections: previous }),
    };
    await writeFile(configPath, `${JSON.stringify(original)}\n`, { mode: 0o600 });
    const status = run("status", "personal-connections");
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout, `${previous === undefined ? "none" : String(previous)}\n`);
    const enabled = run("true", "personal-connections");
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
      ...configuration,
      localPersonalConnections: true,
    });
    const restored = run(status.stdout.trim(), "personal-connections");
    assert.equal(restored.status, 0, restored.stderr);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), original);
  }
  await writeFile(configPath, `${JSON.stringify(configuration)}\n`, { mode: 0o600 });
  const original = await readFile(configPath, "utf8");
  const invalid = run("yes");
  assert.notEqual(invalid.status, 0);
  assert.equal(
    invalid.stderr,
    "Alcove maintenance failed. Check the isolated account, config, and command arguments.\n",
  );
  assert.equal(invalid.stdout, "");
  assert.equal(await readFile(configPath, "utf8"), original);
  const malformed = `${JSON.stringify({ ...configuration, memberScripts: "true" })}\n`;
  await writeFile(configPath, malformed);
  const rejected = run("false");
  assert.notEqual(rejected.status, 0);
  assert.equal(
    rejected.stderr,
    "Alcove maintenance failed. Check the isolated account, config, and command arguments.\n",
  );
  assert.equal(rejected.stdout, "");
  assert.equal(await readFile(configPath, "utf8"), malformed);
  await writeFile(configPath, original);
  const listener = await acquireProtectedStateOwner(stateDir);
  assert.ok(listener);
  try {
    const refused = run("false");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /Stop the listener before changing member script settings/u);
    assert.equal(refused.stdout, "");
    assert.equal(await readFile(configPath, "utf8"), original);
  } finally {
    listener.release();
  }
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(path.dirname(configPath)), ["protected.json"]);
});
