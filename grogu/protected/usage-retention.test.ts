import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { ProtectedTurnDiagnosticsSchema } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { deletedChatIssueSummary } from "../../src/state/protected-feedback-chat.js";
import type { ProtectedStoredDataRetirement } from "../../src/state/protected-feedback.js";
import {
  parseProtectedRunDetails,
  protectedRunDetailsSchema,
} from "../../src/state/protected-run-details.js";
import {
  protectedToolEvidenceSchema,
  type ProtectedToolEvidence,
} from "../../src/state/protected-tool-telemetry.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { createGatewaySchedulerClock } from "../../src/test-utils/gateway-scheduler-clock.js";
import {
  expireProtectedReportEvidence,
  listProtectedFeedbackReports,
  listProtectedTelemetry,
  readProtectedFeedbackReport,
  readProtectedFeedbackStorageUsage,
  readProtectedOwnerReportTelemetry,
  readProtectedStoredTurnDiagnostics,
  readProtectedTelemetryPage,
  readProtectedTurnToolEvidence,
  removeProtectedChatFeedback,
  setProtectedFeedback,
  submitProtectedFeedbackReport,
} from "./feedback-store.js";
import { buildHealthDetail, summarizeHealth } from "./health.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { createProtectedTurnTiming } from "./turn-timing.js";
import { startProtectedUsageRetention } from "./usage-retention.js";
import { listProtectedUsage, recordProtectedUsage } from "./usage-store.js";

void test("usage survives the report evidence deadline and still counts each run once", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-usage-test-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const keyFile = `${stateDir}.key`;
  await writeFile(keyFile, Buffer.alloc(32, 7), { mode: 0o600 });
  const originalKey = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  const originalDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  const resources: { retention?: Awaited<ReturnType<typeof startProtectedUsageRetention>> } = {};
  t.after(async () => {
    try {
      await resources.retention?.stop();
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
      );
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
      } else {
        process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalKey;
      }
      if (originalDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalDir;
      }
      await rm(stateDir, { recursive: true, force: true });
      await rm(keyFile, { force: true });
    }
  });
  await prepareProtectedSharedState(stateDir, () => {});
  const { id: profileId } = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
  );
  const start = Date.UTC(2026, 0, 1);
  const runId = randomUUID();
  const fetchFailures = [
    ["permission_denied", "The SDK denied permission to fetch the URL."],
    ["blocked_address", "The URL resolves to an address the SDK blocks."],
    ["redirect", "The fetch exceeded its redirect limit."],
    ["body_too_large", "The response body exceeded the fetch size limit."],
    ["tls", "The secure connection to the server failed."],
    ["response_body", "The response body could not be read."],
    ["sdk_error_without_cause", "The SDK reported a fetch error without an identifiable cause."],
    ["sdk_error_not_reported", "The SDK reported the fetch failed but supplied no error."],
  ] as const;
  const toolCalls = {
    calls: [
      {
        tool: "sessions_history",
        operation: "sessions_history",
        status: "failed",
        durationMs: 2,
        failure: "tool_error",
        hostFailureDetail: "textCursor requires messageId",
        toolFailure: { stage: "host", errorClass: "ToolInputError", reason: "invalid_arguments" },
      },
      {
        tool: "sessions_send",
        operation: "post",
        status: "failed",
        durationMs: 2,
        failure: "tool_error",
        postFailureCode: "research-check:publicationOperationConflict",
        hostFailureDetail: "Result publication operation already describes a different request.",
        toolFailure: { stage: "host", errorClass: "Error", reason: "exception" },
      },
      {
        tool: "research_topics",
        operation: "update",
        status: "failed",
        durationMs: 2,
        failure: "tool_error",
        researchFailureCode: "research-check:inactivityDeadline",
        hostFailureDetail: "The inactivity policy must keep its deadline in expiresAtMs.",
        toolFailure: { stage: "host", errorClass: "Error", reason: "exception" },
      },
      {
        tool: "research_topics",
        operation: "research_topics",
        status: "failed",
        durationMs: 2,
        inputBytes: 2,
        failure: "sdk_error",
        toolFailure: {
          stage: "sdk",
          errorClass: "other",
          reason: "invalid_arguments",
          argumentIssue: { kind: "malformed_json", reportedBytes: 31, finishReason: "length" },
        },
      },
      {
        tool: "recent_messages",
        operation: "recent_messages",
        status: "failed",
        durationMs: 2,
        failure: "tool_error",
        hostFailureDetail: "database-locked",
        toolFailure: { stage: "host", errorClass: "Error", reason: "error_result" },
      },
      {
        tool: "browser_evaluate",
        operation: "browser_evaluate",
        status: "failed",
        durationMs: 180_000,
        failure: "sdk_error",
        browserFailure: { stage: "evaluate", cause: "mcp-timeout", errorClass: "McpError" },
      },
      {
        tool: "browser_evaluate",
        operation: "browser_evaluate",
        status: "failed",
        durationMs: 2,
        failure: "sdk_error",
        browserFailure: { stage: "evaluate", cause: "exception", errorClass: "ReferenceError" },
      },
      {
        tool: "browser_evaluate",
        operation: "browser_evaluate",
        status: "failed",
        durationMs: 2,
        failure: "sdk_error",
        browserFailure: { stage: "evaluate", cause: "network-error", errorClass: "TypeError" },
      },
      ...fetchFailures.map(([nativeFetchFailureCode]) => ({
        tool: "web_fetch",
        operation: "web_fetch",
        status: "failed" as const,
        durationMs: 2,
        failure: "sdk_error" as const,
        nativeFetchFailureCode,
        toolFailure: { stage: "sdk", errorClass: "other", reason: "exception" } as const,
      })),
    ],
    truncated: false,
  } satisfies ProtectedToolEvidence;
  const firstCall = {
    model: "synthetic-model",
    outcome: "complete",
    startAtMs: start + 10,
    firstOutputAtMs: start + 16,
    endAtMs: start + 30,
    inputTokens: 25,
    outputTokens: 4,
    cacheReadTokens: 19,
    cacheWriteTokens: 0,
  } as const;
  const overlappingCall = {
    model: "synthetic-model",
    outcome: "complete",
    startAtMs: start + 20,
    endAtMs: start + 25,
  } as const;
  const failedCall = {
    model: "synthetic-model",
    outcome: "failed",
    startAtMs: start + 40,
    endAtMs: start + 65,
    failureKind: "api",
    httpStatus: 503,
  } as const;
  const timing = createProtectedTurnTiming(performance.now());
  timing.modelCall(overlappingCall);
  timing.modelCall(failedCall);
  timing.modelCall(firstCall);
  const guestClose = {
    stage: "queued",
    closer: "sdk_peer",
    closedAtMs: start + 40,
    waitMs: 30_500,
    bodyBytes: 0,
    declaredBytes: 480_000,
    connectionRequest: 1,
    activeCount: 1,
    queuedCount: 0,
  } as const;
  for (let index = 0; index < 65; index++) {
    timing.noteSparkyGuestClose({ ...guestClose, closedAtMs: guestClose.closedAtMs + index });
  }
  const { modelCalls, sparkyGuestCloses } = timing.finish("complete");
  const input = {
    runId,
    profileId,
    model: "synthetic-model",
    messages: 2,
    tokens: 10,
    failed: true,
    now: start,
    telemetry: {
      id: runId,
      profileId,
      memberLabel: "Synthetic member",
      createdAt: start,
      origin: "automation" as const,
      runDetails: {
        modelCalls,
        sparkyGuestCloses,
        contextTokens: 64_175,
        // Production Haiku Main Send beb63a4a: cold worker after a capacity miss.
        landmarks: {
          nativeHotLookupStarted: 151,
          nativeHotMissNoLease: 151,
          nativeHotMissNoLeaseCapacity: 151,
          nativeWorkerReady: 3563,
          replyLastDelta: 14_252,
          doneSent: 16_567,
        },
        workerCleanupFailure: "workspace_close_unconfirmed" as const,
      },
      agentId: "grogu",
      status: "failed" as const,
      chatId: randomUUID(),
      responseId: randomUUID(),
      errorCode: "script_worker_failed",
      reasoningSummaryChars: 3,
      admissionMs: 1,
      providerStartMs: 2,
      firstOutputMs: 3,
      firstVisibleMs: 4,
      completionMs: 5,
      files: [],
      toolCalls,
      requests: [
        {
          requestId: randomUUID(),
          provider: "sparky",
          model: "synthetic",
          outcome: "complete",
          usageSource: "provider",
          wallDurationMs: 2,
          inputTokens: 5,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 1,
        },
      ],
      storageOverheadBytes: 0,
    },
  };
  await recordProtectedUsage(stateDir, input);
  assert.deepEqual((await readProtectedTurnToolEvidence(stateDir, runId))?.toolEvidence, toolCalls);
  const ownerHealth = await readProtectedOwnerReportTelemetry(stateDir, {
    ownerProfileId: profileId,
    runId,
    health: true,
  });
  const toolFailureGroups = (telemetry: typeof ownerHealth) =>
    summarizeHealth(telemetry, { from: start, to: start + 60_000 })
      .groups.flatMap((group) =>
        "reason" in group &&
        "tool" in group &&
        (group.tool === "research_topics" || group.tool === "sessions_send")
          ? [`${group.tool}/${group.reason}`]
          : [],
      )
      .toSorted();
  assert.deepEqual(toolFailureGroups(ownerHealth), [
    "research_topics/invalid_arguments",
    "research_topics/research-check:inactivityDeadline",
    "sessions_send/research-check:publicationOperationConflict",
  ]);
  const otherMemberHealth = await readProtectedOwnerReportTelemetry(stateDir, {
    ownerProfileId: randomUUID(),
    runId,
    health: true,
  });
  assert.deepEqual(toolFailureGroups(otherMemberHealth), [
    "research_topics/exception",
    "research_topics/invalid_arguments",
    "sessions_send/exception",
  ]);
  const receipts = buildHealthDetail(ownerHealth, runId);
  assert.ok(receipts && "toolReceipts" in receipts);
  assert.equal(receipts.feature, "automation");
  const expectedModelCalls = {
    calls: [firstCall, { ...overlappingCall, gapBeforeMs: 0 }, { ...failedCall, gapBeforeMs: 10 }],
    truncated: false,
  };
  assert.deepEqual(receipts.modelCalls, expectedModelCalls);
  assert.deepEqual(receipts.sparkyGuestCloses, {
    requests: Array.from({ length: 64 }, (_, index) => ({
      ...guestClose,
      closedAtMs: guestClose.closedAtMs + index + 1,
    })),
    dropped: 1,
  });
  assert.equal(receipts.workerCleanupFailure, "workspace_close_unconfirmed");
  // Peak prompt stays separate from summed input so the sum is not read as prompt size.
  assert.deepEqual(
    [ownerHealth.runs[0]?.inputTokens, ownerHealth.runs[0]?.contextTokens],
    [5, 64_175],
  );
  const { worker, queueWaitMs, deliveryMs } = ownerHealth.runs[0] ?? {};
  assert.deepEqual(
    { worker, queueWaitMs, deliveryMs },
    {
      worker: "cold:NoLeaseCapacity",
      queueWaitMs: 3412,
      deliveryMs: 2315,
    },
  );
  assert.equal(otherMemberHealth.runs[0]?.health?.modelCalls, undefined);
  assert.equal(otherMemberHealth.runs[0]?.health?.sparkyGuestCloses, undefined);
  assert.equal(otherMemberHealth.runs[0]?.health?.workerCleanupFailure, undefined);
  assert.deepEqual(
    parseProtectedRunDetails(JSON.stringify({ modelCalls, futureOptionalField: "not exported" })),
    { modelCalls: expectedModelCalls },
  );
  assert.deepEqual(
    receipts.toolReceipts?.calls.find(({ toolFailure }) => toolFailure?.argumentIssue)?.toolFailure,
    {
      stage: "sdk",
      errorClass: "other",
      reason: "invalid_arguments",
      argumentIssue: { kind: "malformed_json", reportedBytes: 31, finishReason: "length" },
    },
  );
  assert.deepEqual(
    receipts.tools
      ?.filter(({ tool }) => tool === "browser_evaluate" || tool === "web_fetch")
      .map(({ reason }) => reason),
    [
      "mcp-timeout",
      "browser-js:ReferenceError",
      "network-error",
      ...fetchFailures.map(([code]) => code),
    ],
  );
  assert.deepEqual(
    receipts.toolReceipts?.calls
      .filter(({ tool }) => tool === "web_fetch")
      .map(({ nativeFetchFailureCode, ...call }) => [
        nativeFetchFailureCode,
        "nativeFetchFailureMessage" in call ? call.nativeFetchFailureMessage : undefined,
      ]),
    fetchFailures,
  );
  await recordProtectedUsage(stateDir, input);
  const telemetryAtCreation = await listProtectedTelemetry(stateDir, { now: start, days: 1 });
  assert.equal(telemetryAtCreation.totals.runs, 1, "duplicate run receipts do not double count");
  assert.equal(telemetryAtCreation.totals.inputTokens.total, 5);
  assert.ok(
    (await readProtectedFeedbackStorageUsage(stateDir, 0, () => {})).some(
      (entry) => entry.id === `run:${runId}`,
    ),
  );
  const clock = createGatewaySchedulerClock(start + 89 * 24 * 60 * 60_000);
  const retention = await startProtectedUsageRetention(
    stateDir,
    async (now) => {
      await expireProtectedReportEvidence(stateDir, now, 0);
    },
    clock.clock,
  );
  resources.retention = retention;
  assert.deepEqual(await listProtectedUsage(stateDir, input.profileId, clock.clock.now()), [
    {
      day: "2026-01-01",
      messages: 2,
      tokens: 10,
      models: ["synthetic-model"],
      errors: 1,
      missingUsage: 0,
      missingMessages: 0,
    },
  ]);
  void clock.advanceBy(24 * 60 * 60_000);
  await retention.stop();
  assert.deepEqual(
    await listProtectedUsage(stateDir, input.profileId, start + 89 * 24 * 60 * 60_000),
    [
      {
        day: "2026-01-01",
        messages: 2,
        tokens: 10,
        models: ["synthetic-model"],
        errors: 1,
        missingUsage: 0,
        missingMessages: 0,
      },
    ],
  );
  const expiryNow = clock.clock.now() + 1;
  await expireProtectedReportEvidence(stateDir, expiryNow, 0);
  const expiredTelemetry = await listProtectedTelemetry(stateDir, {
    now: expiryNow,
    days: 90,
  });
  assert.equal(expiredTelemetry.totals.runs, 0);
  const all = await listProtectedTelemetry(stateDir, {
    now: expiryNow,
    days: "all",
    includeRequestCoverage: true,
  });
  assert.equal(all.totals.runs, 1);
  assert.ok("providerRequests" in all);
  assert.equal(all.providerRequests.total, 1);
  assert.equal(all.providerRequests.sinceAt, start);
  const filtered = await listProtectedTelemetry(stateDir, {
    now: expiryNow,
    days: 1,
    extended: true,
    includeRequestCoverage: true,
    provider: "unattributed",
  });
  assert.ok("providerRequests" in filtered);
  assert.equal(filtered.providerRequests.total, 0);
  assert.equal(filtered.providerRequests.sinceAt, start);
  assert.equal(all.providerRequests.cacheReadTokens.total, 0);
  const page = await readProtectedTelemetryPage(stateDir, {
    now: expiryNow,
    days: "all",
    cursor: Buffer.from(`${start + 1}:${runId}`).toString("base64url"),
  });
  assert.equal(page.pageOnly, true);
  assert.deepEqual(
    page.runs.map((run) => run.id),
    [runId],
  );
  assert.equal("totals" in page, false);
  assert.equal(
    (await readProtectedFeedbackStorageUsage(stateDir, 0, () => {})).some(
      (entry) => entry.id === `run:${runId}`,
    ),
    true,
  );
});

void test("report records outlive their evidence without restoring revoked chat references", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-report-retention-${randomUUID()}`);
  const keyFile = `${stateDir}.key`;
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(keyFile, Buffer.alloc(32, 7), { mode: 0o600 });
  const originalKey = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  const originalDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  t.after(async () => {
    try {
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
      );
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
      } else {
        process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalKey;
      }
      if (originalDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalDir;
      }
      await rm(stateDir, { recursive: true, force: true });
      await rm(keyFile, { force: true });
    }
  });
  const now = Date.now();
  const atDeadline = now - 90 * 24 * 60 * 60_000;
  const { id: profileId } = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env: process.env },
  );
  const create = async (createdAt: number, runAt?: number) => {
    const chatId = randomUUID();
    const responseId = randomUUID();
    if (runAt !== undefined) {
      const runId = randomUUID();
      await recordProtectedUsage(stateDir, {
        runId,
        profileId,
        model: "synthetic",
        messages: 2,
        tokens: 1,
        failed: false,
        now: runAt,
        telemetry: {
          id: runId,
          profileId,
          memberLabel: "Synthetic member",
          createdAt: runAt,
          agentId: "grogu",
          status: "complete",
          chatId,
          responseId,
          errorCode: null,
          reasoningSummaryChars: null,
          admissionMs: null,
          providerStartMs: null,
          firstOutputMs: null,
          firstVisibleMs: null,
          completionMs: 1,
          files: [{ id: "synthetic-file", name: "Synthetic.txt", size: 12, origin: "produced" }],
          requests: [],
          storageOverheadBytes: 0,
        },
      });
    }
    const report = await submitProtectedFeedbackReport(stateDir, {
      profileId,
      chatId,
      responseId,
      submissionId: randomUUID(),
      memberLabel: "Synthetic member",
      category: "slow",
      description: "Synthetic description",
      now: createdAt,
      storageOverheadBytes: 0,
      chatReference: {
        title: "Synthetic",
        digest: "0".repeat(64),
        eventCount: 0,
        capturedAt: createdAt,
        files: [],
      },
    });
    assert.equal(report.kind, "created");
    return { id: report.report.id, chatId };
  };
  const expired = await create(atDeadline, atDeadline);
  const revoked = await create(now, now);
  const late = await create(now - 1, atDeadline - 1);
  const overhead = 128;
  const inventory = () => readProtectedFeedbackStorageUsage(stateDir, overhead, () => {});
  const before = await inventory();
  const rating = before.find((entry) => entry.id.startsWith(`feedback:${revoked.chatId}:`));
  assert.ok(rating);
  const receipts = await removeProtectedChatFeedback(stateDir, profileId, revoked.chatId, overhead);
  const after = new Map((await inventory()).map((entry) => [entry.id, entry]));
  assert.deepEqual(
    receipts.toSorted((a, b) => a.removed.id.localeCompare(b.removed.id)),
    before
      .flatMap<ProtectedStoredDataRetirement>((removed) => {
        if (removed.id === rating.id) {
          return [{ removed, reusable: true }];
        }
        const retained = after.get(removed.id);
        return retained && removed.bytes !== retained.bytes ? [{ removed, retained }] : [];
      })
      .toSorted((a, b) => a.removed.id.localeCompare(b.removed.id)),
  );
  assert.deepEqual(receipts.map(({ removed }) => removed.id.split(":")[0]).toSorted(), [
    "feedback",
    "report-chat",
    "run",
  ]);
  assert.equal(after.has(rating.id), false);
  assert.deepEqual(
    await removeProtectedChatFeedback(stateDir, profileId, revoked.chatId, overhead),
    [],
  );
  const standaloneRating = {
    profileId,
    chatId: randomUUID(),
    responseId: randomUUID(),
    now,
    storageOverheadBytes: overhead,
  };
  const rated = await setProtectedFeedback(stateDir, { ...standaloneRating, rating: "up" });
  assert.ok(rated.entry);
  const cleared = await setProtectedFeedback(stateDir, { ...standaloneRating, rating: null });
  assert.deepEqual(cleared.removed, { removed: rated.entry, reusable: true });
  assert.equal(
    (await inventory()).some((entry) => entry.id === rated.entry?.id),
    false,
  );
  const rerated = await setProtectedFeedback(stateDir, { ...standaloneRating, rating: "down" });
  assert.deepEqual(rerated.entry, rated.entry);
  const beforeExpiry = await inventory();
  const expiry = await expireProtectedReportEvidence(stateDir, now, overhead);
  const afterExpiry = new Map((await inventory()).map((entry) => [entry.id, entry]));
  assert.deepEqual(
    expiry.toSorted((a, b) => a.removed.id.localeCompare(b.removed.id)),
    beforeExpiry
      .flatMap((removed) => {
        const retained = afterExpiry.get(removed.id);
        if (!retained) {
          return [{ removed }];
        }
        return removed.bytes !== retained.bytes ? [{ removed, retained }] : [];
      })
      .toSorted((a, b) => a.removed.id.localeCompare(b.removed.id)),
  );
  assert.deepEqual(expiry.map(({ removed }) => removed.id.split(":")[0]).toSorted(), [
    "report-chat",
    "run",
  ]);
  assert.deepEqual(await expireProtectedReportEvidence(stateDir, now, overhead), []);
  const first = await readProtectedFeedbackReport(stateDir, expired.id);
  const second = await readProtectedFeedbackReport(stateDir, revoked.id);
  assert.equal(first?.description, "Synthetic description");
  assert.equal(first?.evidence, "expired");
  assert.equal(first?.chatReference, null);
  assert.equal(second?.evidence, "deleted");
  assert.equal(second?.chatReference, null);
  const lateEvidence = await readProtectedFeedbackReport(stateDir, late.id);
  assert.equal(lateEvidence?.evidence, "available");
  assert.deepEqual(
    lateEvidence?.files.map((file) => file.id),
    ["synthetic-file"],
  );
  const all = await listProtectedFeedbackReports(stateDir, { status: "all", now, allTime: {} });
  assert.deepEqual(
    all.reports.map((report) => report.id),
    [revoked.id, late.id, expired.id],
  );
  const legacy = await listProtectedFeedbackReports(stateDir, { status: "all", now });
  assert.deepEqual(
    legacy.reports.map((report) => report.id),
    [revoked.id, late.id],
  );
});

function unrestrictedStrings(schema: unknown, at: string, found: Set<string>) {
  if (!schema || typeof schema !== "object") {
    return found;
  }
  const node = schema as Record<string, unknown>;
  if (node.type === "string" && !("pattern" in node) && !("const" in node) && !("enum" in node)) {
    found.add(at);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    for (const option of (node[key] as unknown[] | undefined) ?? []) {
      unrestrictedStrings(option, at, found);
    }
  }
  for (const [name, child] of Object.entries((node.properties as object | undefined) ?? {})) {
    unrestrictedStrings(child, `${at}.${name}`, found);
  }
  for (const child of Object.values((node.patternProperties as object | undefined) ?? {})) {
    unrestrictedStrings(child, `${at}.*`, found);
  }
  unrestrictedStrings(node.items, `${at}[]`, found);
  return found;
}

void test("kept run telemetry has no free text beyond the fields chat deletion scrubs", () => {
  // Identifiers (run ID, tool, provider, and model names) stay; deletedChatRunEvidence rewrites
  // summaries, error messages, browser preparation messages, and host failure detail. A new
  // free-text field fails here.
  const issueFields = [".summary", ".toolName", ".browserFailure.errorMessage"];
  assert.deepEqual(
    [...unrestrictedStrings(ProtectedTurnDiagnosticsSchema, "diagnostics", new Set())].toSorted(),
    [
      ...issueFields.map((field) => `diagnostics.attempts[].issue${field}`),
      "diagnostics.attempts[].model",
      "diagnostics.attempts[].provider",
      "diagnostics.browserPreparationFailure.message",
      ...issueFields.map((field) => `diagnostics.issue${field}`),
      "diagnostics.runId",
    ].toSorted(),
  );
  assert.deepEqual(
    [...unrestrictedStrings(protectedToolEvidenceSchema, "tools", new Set())].toSorted(),
    ["tools.calls[].browserFailure.errorMessage", "tools.calls[].hostFailureDetail"],
  );
  assert.deepEqual([...unrestrictedStrings(protectedRunDetailsSchema, "details", new Set())], []);
});

void test("deleting a chat keeps its content-free Health row", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-usage-test-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const keyFile = `${stateDir}.key`;
  await writeFile(keyFile, Buffer.alloc(32, 7), { mode: 0o600 });
  const originalKey = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  const originalDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  t.after(async () => {
    try {
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
      );
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
      } else {
        process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalKey;
      }
      if (originalDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalDir;
      }
      await rm(stateDir, { recursive: true, force: true });
      await rm(keyFile, { force: true });
    }
  });
  await prepareProtectedSharedState(stateDir, () => {});
  const { id: profileId } = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
  );
  const secret = "https://private.example/secret-page?q=chat-text";
  const browserFailure = {
    stage: "evaluate",
    errorClass: "TimeoutError",
    cause: "timeout",
    durationMs: 9,
    errorMessage: `Timed out on ${secret}`,
  } as const;
  const fetchTools: ProtectedToolEvidence = {
    calls: [
      {
        tool: "web_fetch",
        operation: "web_fetch",
        status: "failed",
        durationMs: 9,
        failure: "tool_error",
        httpStatus: 404,
        nativeFetchFailureCode: "http",
        toolFailure: { stage: "sdk", errorClass: "other", reason: "error_result" },
      },
      {
        tool: "web_fetch",
        operation: "web_fetch",
        status: "done",
        durationMs: 2,
        httpStatus: 200,
      },
    ],
    truncated: false,
  };
  const record = async (chatId: string, fetchFailure = false) => {
    const runId = randomUUID();
    const requestId = randomUUID();
    const now = Date.now();
    await recordProtectedUsage(stateDir, {
      runId,
      profileId,
      model: "synthetic",
      messages: 2,
      tokens: 1,
      failed: !fetchFailure,
      now,
      telemetry: {
        id: runId,
        requestId,
        runDetails: { conversation: "side-chat", landmarks: { streamOpened: 4 } },
        profileId,
        memberLabel: "Synthetic member",
        createdAt: now,
        agentId: "grogu",
        status: fetchFailure ? "complete" : "failed",
        chatId,
        responseId: randomUUID(),
        errorCode: "tool_error",
        ...(!fetchFailure && { errorDiagnostic: `failed on ${secret}` }),
        diagnostics: {
          runId,
          outcome: fetchFailure ? "degraded" : "failed",
          durationMs: 9,
          ...(!fetchFailure && {
            browserPreparationFailure: {
              phase: "browser-discovery",
              durationMs: 3,
              message: `Chromium could not open ${secret}`,
            },
          }),
          issue: {
            phase: "tool",
            reason: "tool_error",
            ...(fetchFailure
              ? { summary: "SDK web_fetch returned HTTP 404 status.", toolName: "web_fetch" }
              : { summary: `Failed on ${secret}`, toolName: "browser_evaluate", browserFailure }),
          },
          attempts: [
            {
              provider: "sparky",
              model: "synthetic",
              durationMs: 9,
              ...(!fetchFailure && {
                issue: { phase: "tool", reason: "tool_error", summary: secret, browserFailure },
              }),
            },
          ],
        },
        toolCalls: fetchFailure
          ? fetchTools
          : {
              calls: [
                {
                  tool: "browser_evaluate",
                  operation: "browser_evaluate",
                  status: "failed",
                  durationMs: 9,
                  failure: "tool_error",
                  browserFailure,
                  toolFailure: { stage: "sdk", errorClass: "other", reason: "exception" },
                },
                {
                  tool: "sessions_history",
                  operation: "sessions_history",
                  status: "failed",
                  durationMs: 2,
                  failure: "tool_error",
                  hostFailureDetail: `textCursor ${secret}`,
                  toolFailure: {
                    stage: "host",
                    errorClass: "ToolInputError",
                    reason: "invalid_arguments",
                  },
                },
                {
                  tool: "recent_messages",
                  operation: "recent_messages",
                  status: "failed",
                  durationMs: 2,
                  failure: "tool_error",
                  hostFailureDetail: "database-locked",
                  toolFailure: { stage: "host", errorClass: "Error", reason: "error_result" },
                },
                {
                  tool: "gmail_search_threads",
                  operation: "gmail_search_threads",
                  status: "failed",
                  durationMs: 2,
                  failure: "tool_error",
                  hostFailureDetail: "gmail-read-http-503",
                  toolFailure: { stage: "host", errorClass: "Error", reason: "error_result" },
                },
              ],
              truncated: false,
            },
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 9,
        files: fetchFailure
          ? []
          : [{ id: "synthetic-file", name: "Secret.txt", size: 12, origin: "produced" }],
        requests: [],
        storageOverheadBytes: 0,
      },
    });
    await removeProtectedChatFeedback(stateDir, profileId, chatId, 0);
    const telemetry = await readProtectedOwnerReportTelemetry(stateDir, {
      ownerProfileId: profileId,
      runId: requestId,
      health: true,
    });
    return { runId, requestId, telemetry };
  };
  const chatId = randomUUID();
  const { runId, requestId, telemetry } = await record(chatId);
  const health = buildHealthDetail(telemetry, requestId);
  assert.ok(health, "the deleted chat's run still answers its Health request ID");
  assert.equal(health.runId, runId);
  assert.equal(health.requestId, requestId);
  assert.equal(health.feature, "side-chat");
  const serialized = JSON.stringify(telemetry);
  assert.equal(serialized.includes("private.example"), false);
  assert.equal(serialized.includes("Secret.txt"), false);
  assert.equal(serialized.includes(chatId), false);
  const [run] = telemetry.runs;
  assert.equal(run?.diagnostics?.issue?.summary, deletedChatIssueSummary);
  assert.equal(run?.diagnostics?.issue?.browserFailure?.cause, "timeout");
  assert.deepEqual(run?.diagnostics?.browserPreparationFailure, {
    phase: "browser-discovery",
    durationMs: 3,
    message: deletedChatIssueSummary,
  });
  assert.deepEqual(
    run?.toolCalls?.calls.map(({ tool, hostFailureDetail }) => [tool, hostFailureDetail]),
    [
      ["browser_evaluate", undefined],
      ["sessions_history", undefined],
      ["recent_messages", "database-locked"],
      ["gmail_search_threads", "gmail-read-http-503"],
    ],
  );
  const fetchChatId = randomUUID();
  const fetch = await record(fetchChatId, true);
  const fetchHealth = buildHealthDetail(fetch.telemetry, fetch.requestId);
  assert.equal(fetchHealth?.runId, fetch.runId);
  assert.equal(fetchHealth?.status, "complete");
  assert.equal(fetchHealth?.diagnostics?.issue?.summary, deletedChatIssueSummary);
  assert.equal(JSON.stringify(fetch.telemetry).includes(fetchChatId), false);
  assert.deepEqual(
    fetchHealth?.toolReceipts?.calls.map(({ status, httpStatus, nativeFetchFailureCode }) => [
      status,
      httpStatus,
      nativeFetchFailureCode,
    ]),
    [
      ["failed", 404, "http"],
      ["done", 200, undefined],
    ],
  );
});

void test("a resumed run keeps one telemetry row that both attempts count toward", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-resume-usage-test-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const keyFile = `${stateDir}.key`;
  await writeFile(keyFile, Buffer.alloc(32, 7), { mode: 0o600 });
  const originalKey = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  const originalDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  t.after(async () => {
    try {
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
      );
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
      } else {
        process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalKey;
      }
      if (originalDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalDir;
      }
      await rm(stateDir, { recursive: true, force: true });
      await rm(keyFile, { force: true });
    }
  });
  await prepareProtectedSharedState(stateDir, () => {});
  const { id: profileId } = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
  );
  const start = Date.UTC(2026, 0, 1);
  const chatId = randomUUID();
  const attempt = (
    runId: string,
    input: { startedAtMs: number; resumedFrom?: string; tokens: number; stopped?: true },
  ) => ({
    runId,
    profileId,
    model: "synthetic-model",
    messages: 1,
    tokens: input.tokens,
    failed: input.stopped === true,
    now: input.startedAtMs,
    attempt: {
      startedAtMs: input.startedAtMs,
      ...(input.resumedFrom && { resumedFrom: input.resumedFrom }),
    },
    telemetry: {
      id: runId,
      profileId,
      memberLabel: "Synthetic member",
      createdAt: input.startedAtMs,
      origin: "automation" as const,
      runDetails: {
        attempt: {
          startedAtMs: input.startedAtMs,
          ...(input.resumedFrom && { resumedFrom: input.resumedFrom }),
        },
      },
      agentId: "grogu",
      status: input.stopped ? ("failed" as const) : ("complete" as const),
      chatId,
      responseId: randomUUID(),
      errorCode: input.stopped ? "release_interrupted" : null,
      ...(input.stopped && {
        diagnostics: {
          runId,
          outcome: "failed" as const,
          durationMs: 9,
          attempts: [],
          issue: {
            phase: "worker" as const,
            reason: "interrupted" as const,
            summary: "Stopped by an Alcove update before the automation could finish.",
          },
        },
      }),
      reasoningSummaryChars: 0,
      admissionMs: 1,
      providerStartMs: 2,
      firstOutputMs: 3,
      firstVisibleMs: 4,
      completionMs: 5,
      files: [],
      requests: [
        {
          requestId: randomUUID(),
          provider: "sparky",
          model: "synthetic",
          outcome: "complete" as const,
          usageSource: "provider" as const,
          wallDurationMs: 2,
          inputTokens: input.tokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
      ],
      storageOverheadBytes: 0,
    },
  });
  const stored = async (runId: string) => {
    const row = await readProtectedStoredTurnDiagnostics(stateDir, {
      profileId,
      runId,
      overheadBytes: 0,
    });
    return [row?.errorCode ?? null, row?.diagnostics?.outcome];
  };
  const totals = async () => {
    const telemetry = await listProtectedTelemetry(stateDir, { now: start, days: 1 });
    const { totals: runTotals } = telemetry;
    const [day] = await listProtectedUsage(stateDir, profileId, start);
    return [runTotals.runs, runTotals.inputTokens.total, day?.messages, day?.tokens];
  };

  // A repeated settlement of each attempt counts once.
  const runId = randomUUID();
  const first = attempt(runId, { startedAtMs: start, tokens: 5, stopped: true });
  const resumed = attempt(runId, { startedAtMs: start + 10, resumedFrom: "g1", tokens: 7 });
  await recordProtectedUsage(stateDir, first);
  await recordProtectedUsage(stateDir, resumed);
  assert.deepEqual(await stored(runId), [null, undefined]);
  assert.deepEqual(await totals(), [1, 12, 2, 12]);
  assert.deepEqual(await recordProtectedUsage(stateDir, resumed), []);
  await recordProtectedUsage(stateDir, first);
  assert.deepEqual(await totals(), [1, 12, 2, 12]);
  assert.deepEqual(await stored(runId), [null, undefined]);

  // A late write from the first attempt adds its usage but keeps the resumed result.
  const lateRunId = randomUUID();
  await recordProtectedUsage(
    stateDir,
    attempt(lateRunId, { startedAtMs: start + 10, resumedFrom: "g1", tokens: 7 }),
  );
  await recordProtectedUsage(
    stateDir,
    attempt(lateRunId, { startedAtMs: start, tokens: 5, stopped: true }),
  );
  assert.deepEqual(await stored(lateRunId), [null, undefined]);
  assert.deepEqual(await totals(), [2, 24, 4, 24]);

  // A repeated first-attempt key is the same settlement; a resume into another chat is refused.
  assert.deepEqual(
    await recordProtectedUsage(stateDir, attempt(runId, { startedAtMs: start + 20, tokens: 1 })),
    [],
  );
  await assert.rejects(
    recordProtectedUsage(stateDir, {
      ...resumed,
      attempt: { startedAtMs: start + 20, resumedFrom: "g2" },
      telemetry: {
        ...resumed.telemetry,
        chatId: randomUUID(),
        runDetails: { attempt: { startedAtMs: start + 20, resumedFrom: "g2" } },
      },
    }),
    /different run/,
  );
  assert.deepEqual(await totals(), [2, 24, 4, 24]);

  // Resumes from the same generation are separate attempts; a resume outranks an equal start.
  const repeatRunId = randomUUID();
  await recordProtectedUsage(
    stateDir,
    attempt(repeatRunId, { startedAtMs: start, tokens: 1, stopped: true }),
  );
  await recordProtectedUsage(
    stateDir,
    attempt(repeatRunId, { startedAtMs: start, resumedFrom: "g1", tokens: 2, stopped: true }),
  );
  assert.deepEqual(await stored(repeatRunId), ["release_interrupted", "failed"]);
  await recordProtectedUsage(
    stateDir,
    attempt(repeatRunId, { startedAtMs: start + 5, resumedFrom: "g1", tokens: 3 }),
  );
  assert.deepEqual(await stored(repeatRunId), [null, undefined]);
  assert.deepEqual(await totals(), [3, 30, 7, 30]);
});
