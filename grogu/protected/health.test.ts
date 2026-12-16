import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeHealth } from "./health.js";

type Telemetry = Parameters<typeof summarizeHealth>[0];
const hour = 3_600_000;
const from = 1_000 * hour;
const to = from + 24 * hour;

function run(id: string, at: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    at,
    status: "complete",
    errorCode: null,
    firstOutputMs: null,
    completionMs: 1_000,
    health: { requestId: id, feature: "main", tools: [] },
    ...extra,
  };
}

function request(
  runId: string,
  model: string,
  outcome: string,
  wallDurationMs: number,
  outputLimitStops?: number | null,
) {
  return {
    outputLimitStops,
    requestId: `${runId}-${model}`,
    runId,
    provider: model === "qwen3.8-flash-next" ? "sparky" : "github-copilot",
    model,
    outcome,
    wallDurationMs,
  };
}

const telemetry = {
  runs: [
    run("fallback", from + 2 * hour + 5, {
      status: "complete",
      firstOutputMs: 900,
      diagnostics: {
        runId: "fallback",
        outcome: "degraded",
        durationMs: 60_000,
        issue: { phase: "provider_request", reason: "timeout", summary: "Sparky timed out." },
        attempts: [
          {
            provider: "sparky",
            model: "qwen3.8-flash-next",
            durationMs: 45_000,
            issue: { phase: "provider_request", reason: "timeout", summary: "Sparky timed out." },
          },
          { provider: "github-copilot", model: "gpt-6-luna", durationMs: 15_000 },
        ],
      },
    }),
    run("sparky", from + 20 * hour, { firstOutputMs: 300 }),
    run("old", from - hour),
  ],
  requests: [
    request("fallback", "qwen3.8-flash-next", "stall_abort", 45_000),
    request("fallback", "gpt-6-luna", "complete", 15_000),
    request("sparky", "qwen3.8-flash-next", "complete", 2_000, 1),
    request("old", "qwen3.8-flash-next", "provider_unavailable", 10),
  ],
  nextCursor: null,
  lifecycle: [],
} as unknown as Telemetry;

void test("model health reports Sparky fallbacks, timeouts, reasons, and timeline", () => {
  const { models } = summarizeHealth(telemetry, { from, to });
  assert.equal(models.length, 2);
  const [sparky, luna] = models as [(typeof models)[number], (typeof models)[number]];
  assert.deepEqual(
    { ...sparky, timeline: undefined },
    {
      provider: "sparky",
      model: "qwen3.8-flash-next",
      requests: 3,
      failed: 2,
      timeouts: 1,
      outputLimits: 1,
      fallbacksFrom: 1,
      fallbacksTo: 0,
      p50Ms: 2_000,
      p95Ms: 45_000,
      firstOutputP50Ms: 300,
      firstOutputP95Ms: 300,
      lastFailureAt: from + 2 * hour + 5,
      reasons: [
        { reason: "timeout", count: 1 },
        { reason: "provider_unavailable", count: 1 },
      ],
      timeline: undefined,
    },
  );
  assert.equal(sparky.timeline.length, 24);
  assert.deepEqual(sparky.timeline[0], { at: from, requests: 0, failed: 0 });
  assert.deepEqual(sparky.timeline[2], { at: from + 2 * hour, requests: 1, failed: 1 });
  assert.deepEqual(sparky.timeline[20], { at: from + 20 * hour, requests: 1, failed: 0 });
  assert.equal(
    sparky.timeline.reduce((total, bucket) => total + bucket.requests, 0),
    2,
  );
  assert.deepEqual(
    {
      provider: luna.provider,
      model: luna.model,
      requests: luna.requests,
      failed: luna.failed,
      outputLimits: luna.outputLimits,
      fallbacksTo: luna.fallbacksTo,
      firstOutputP50Ms: luna.firstOutputP50Ms,
      reasons: luna.reasons,
    },
    {
      provider: "github-copilot",
      model: "gpt-6-luna",
      requests: 1,
      failed: 0,
      outputLimits: 0,
      fallbacksTo: 1,
      firstOutputP50Ms: 900,
      reasons: [],
    },
  );
});

void test("model health leaves existing summary fields unchanged", () => {
  const { models, ...summary } = summarizeHealth(telemetry, { from, to });
  assert.ok(models);
  assert.deepEqual(Object.keys(summary), ["sampledRuns", "truncated", "groups", "warm"]);
  assert.equal(summary.sampledRuns, 3);
  assert.equal(summary.truncated, false);
  const sparkyGroup = summary.groups.find(
    (group) => "model" in group && group.model === "qwen3.8-flash-next" && !("phase" in group),
  );
  assert.deepEqual(sparkyGroup, {
    count: 3,
    failed: 2,
    failureRate: 2 / 3,
    p50Ms: 2_000,
    p95Ms: 45_000,
    examples: [
      { runId: "fallback", requestId: "fallback" },
      { runId: "old", requestId: "old" },
    ],
    feature: "main",
    provider: "sparky",
    model: "qwen3.8-flash-next",
  });
});

void test("chat health reports each Send's warm outcome share and Send-to-provider latency", () => {
  const chat = (id: string, landmarks: Record<string, number> | undefined, admissionMs: number) =>
    run(id, from + hour, {
      provider: "github-copilot",
      model: "claude-haiku-5.5",
      admissionMs,
      providerStartMs: 100,
      health: { requestId: id, feature: "main", tools: [], landmarks },
    });
  const fresh = { admission_newSessionEntryMs: 4, nativeHotLookupStarted: 10 };
  const reopened = { nativeHotLookupStarted: 10 };
  const { warm } = summarizeHealth(
    {
      runs: [
        chat("claimed", { ...fresh, nativeHotLeaseReady: 11, nativeHotClaimed: 12 }, 50),
        chat("joined", { ...reopened, nativeHotLookupPending: 11, nativeHotClaimed: 900 }, 900),
        chat(
          "capacity",
          { ...reopened, nativeHotMissNoLease: 11, nativeHotMissNoLeaseCapacity: 11 },
          1_200,
        ),
        chat("mismatch", { ...reopened, nativeHotMissBindingMismatch: 11 }, 1_100),
        chat("unrecorded", reopened, 1_300),
        chat("ineligible", undefined, 2_000),
      ],
      requests: [],
      nextCursor: null,
      lifecycle: [],
    } as unknown as Telemetry,
    { from, to },
  );
  const group = { feature: "main", provider: "github-copilot", model: "claude-haiku-5.5" };
  const byOutcome = (a: { outcome: string }, b: { outcome: string }) =>
    a.outcome.localeCompare(b.outcome);
  assert.deepEqual(
    warm.toSorted(byOutcome),
    [
      {
        ...group,
        fresh: true,
        outcome: "claimed",
        count: 1,
        share: 1,
        sendToProviderP50Ms: 150,
        sendToProviderP95Ms: 150,
      },
      {
        ...group,
        fresh: false,
        outcome: "joined",
        count: 1,
        share: 0.2,
        sendToProviderP50Ms: 1_000,
        sendToProviderP95Ms: 1_000,
      },
      {
        ...group,
        fresh: false,
        outcome: "cold:NoLeaseCapacity",
        count: 1,
        share: 0.2,
        sendToProviderP50Ms: 1_300,
        sendToProviderP95Ms: 1_300,
      },
      {
        ...group,
        fresh: false,
        outcome: "cold:BindingMismatch",
        count: 1,
        share: 0.2,
        sendToProviderP50Ms: 1_200,
        sendToProviderP95Ms: 1_200,
      },
      {
        ...group,
        fresh: false,
        outcome: "cold:Unrecorded",
        count: 1,
        share: 0.2,
        sendToProviderP50Ms: 1_400,
        sendToProviderP95Ms: 1_400,
      },
      {
        ...group,
        fresh: false,
        outcome: "none",
        count: 1,
        share: 0.2,
        sendToProviderP50Ms: 2_100,
        sendToProviderP95Ms: 2_100,
      },
    ].toSorted(byOutcome),
  );
});
