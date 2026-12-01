import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectProviderError } from "../../../../packages/ai/src/utils/provider-error.js";
import * as diagnosticsTimeline from "../../../infra/diagnostics-timeline.js";
import { FailoverError } from "../../failover-error.js";
import { resolveRetryAfterMs } from "../../failover/retry-evidence.js";
import { createRequestModelCredential } from "../../request-model-credential.js";

const mocks = vi.hoisted(() => ({
  sleepWithAbort: vi.fn(async (_ms: number, _abortSignal?: AbortSignal): Promise<void> => {}),
  warn: vi.fn((_message: string) => {}),
}));

vi.mock("../logger.js", async () => {
  const actual = await vi.importActual<typeof import("../logger.js")>("../logger.js");
  return { ...actual, log: { ...actual.log, warn: mocks.warn } };
});

vi.mock("../../../infra/backoff.js", async () => {
  const actual = await vi.importActual<typeof import("../../../infra/backoff.js")>(
    "../../../infra/backoff.js",
  );
  return { ...actual, sleepWithAbort: mocks.sleepWithAbort };
});

import { createEmbeddedRunFailoverRetryController } from "./failover-retry-controller.js";

type ControllerInput = Parameters<typeof createEmbeddedRunFailoverRetryController>[0];

function createController(
  advanceAuthProfile: ControllerInput["preparedRuntime"]["advanceAttemptAuthProfile"],
  fallbackConfigured = false,
  abortSignal?: AbortSignal,
  onRetryWait?: ControllerInput["runInput"]["runParams"]["onRetryWait"],
  timeoutMs = 60_000,
  runStartedAtMs = Date.now(),
  recovery: Pick<
    ControllerInput["runInput"]["runParams"],
    "providerFailureRecovery" | "requestModelCredential"
  > = {},
) {
  return createEmbeddedRunFailoverRetryController({
    runInput: {
      runParams: {
        runId: "run:failover-retry-controller-test",
        abortSignal,
        onRetryWait,
        timeoutMs,
        ...recovery,
      } as ControllerInput["runInput"]["runParams"],
      globalLane: "test",
      agentDir: "/tmp/openclaw-failover-retry-controller-test",
      fallbackConfigured,
    },
    preparedRuntime: {
      provider: "openai",
      modelId: "gpt-5.6-luna",
      profileFailureStore: { version: 1, profiles: {} },
      snapshot: () => ({
        lastProfileId: "openai:p1",
        pluginHarnessOwnsTransport: false,
        agentHarness: { id: "embedded" },
      }),
      getApiKeyInfo: () => null,
      advanceAttemptAuthProfile: advanceAuthProfile,
    },
    getSessionId: () => "session:failover-retry-controller-test",
    runStartedAtMs,
  });
}

const rateLimitContext = {
  failoverProvider: "openai",
  failoverModel: "gpt-5.6-luna",
  logFallbackDecision: vi.fn(),
};

describe("createEmbeddedRunFailoverRetryController", () => {
  beforeEach(() => {
    mocks.sleepWithAbort.mockReset().mockResolvedValue(undefined);
    mocks.warn.mockClear();
    rateLimitContext.logFallbackDecision.mockClear();
  });
  it("settles request-owned fallback failures without retrying, while ordinary callers keep recovery", async () => {
    const credential = createRequestModelCredential({
      provider: "openai",
      model: "gpt-5.6-luna",
      accessToken: "synthetic-request-token",
      assertCurrent() {},
    });
    try {
      const create = (requestOwned: boolean) =>
        createController(
          vi.fn(async () => false),
          true,
          undefined,
          undefined,
          60_000,
          Date.now(),
          {
            providerFailureRecovery: "caller",
            ...(requestOwned ? { requestModelCredential: credential.handle } : {}),
          },
        );
      const owned = create(true);
      for (const reason of ["rate_limit", "server_error", "overloaded", "timeout"] as const) {
        await expect(owned.maybeRetryTransient({ reason })).resolves.toBe(false);
      }
      expect(mocks.sleepWithAbort).not.toHaveBeenCalled();
      const ordinary = create(false);
      await expect(ordinary.maybeRetryTransient({ reason: "rate_limit" })).resolves.toBe(true);
      expect(mocks.sleepWithAbort).toHaveBeenCalledOnce();
    } finally {
      credential.close();
    }
  });

  it("reports bounded retry-owner reasons without provider or credential metadata", async () => {
    const emit = vi.spyOn(diagnosticsTimeline, "emitDiagnosticsTimelineEvent");
    try {
      const controller = createController(vi.fn(async () => false));
      await expect(
        controller.maybeRetryTransient({
          reason: "auth",
          message: "private-error",
          retryAfterMs: 1000,
        }),
      ).resolves.toBe(false);
      await expect(
        controller.maybeRetryTransient({
          reason: "rate_limit",
          message: "weekly usage limit exhausted private-error",
        }),
      ).resolves.toBe(false);
      const cappedController = createController(
        vi.fn(async () => false),
        true,
      );
      await expect(
        cappedController.maybeRetryTransient({
          reason: "rate_limit",
          message: "private-error",
          retryAfterMs: 200,
          maxRetryDelayMs: 100,
        }),
      ).resolves.toBe(false);
      controller.observeAttempt({ providerRetryMaxRetries: 1 });
      await expect(controller.maybeRetryTransient({ reason: "timeout" })).resolves.toBe(true);
      await expect(controller.maybeRetryTransient({ reason: "timeout" })).resolves.toBe(false);
      const events = emit.mock.calls
        .map(([event]) => event)
        .filter((event) => event.name === "model.retry.decision");
      expect(events.map((event) => event.attributes)).toEqual([
        { decision: "rejected", reason: "non_transient", retryCount: 0 },
        { decision: "rejected", reason: "long_window_rate_limit", retryCount: 0 },
        { decision: "rejected", reason: "retry_delay_exceeds_cap", retryCount: 0 },
        { decision: "accepted", reason: "backoff_completed", retryCount: 0 },
        { decision: "rejected", reason: "retry_budget_exhausted", retryCount: 1 },
      ]);
      expect(events.every((event) => event.runId === "run:failover-retry-controller-test")).toBe(
        true,
      );
      expect(JSON.stringify(events)).not.toMatch(
        /private-error|openai:p1|modelId|provider|sessionId/,
      );
    } finally {
      emit.mockRestore();
    }
  });

  it.each([
    { jitter: 0, delays: [500, 1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000] },
    { jitter: 0.999, delays: [1499, 2998, 5996, 11992, 23984, 30000, 30000, 30000, 30000] },
  ])(
    "retries rate limits for ten attempts with capped backoff (jitter=$jitter)",
    async ({ jitter, delays }) => {
      const random = vi.spyOn(Math, "random").mockReturnValue(jitter);
      const events: Array<Record<string, unknown>> = [];
      const onRetry = (status: Record<string, unknown>) => {
        events.push(status);
      };
      try {
        const controller = createController(vi.fn(async () => false));
        for (let attempt = 2; attempt <= 10; attempt++) {
          await expect(
            controller.maybeRetryTransient({ reason: "rate_limit", onRetry }),
          ).resolves.toBe(true);
          expect(events.at(-1)).toEqual({
            reason: "rate_limit",
            attempt: attempt - 1,
            maxRetries: 9,
            delayMs: expect.any(Number),
          });
        }
        await expect(controller.maybeRetryTransient({ reason: "rate_limit" })).resolves.toBe(false);
        expect(mocks.sleepWithAbort.mock.calls.map(([delay]) => delay)).toEqual(delays);
        expect(events).toHaveLength(9);
      } finally {
        random.mockRestore();
      }
    },
  );

  it.each([
    { budget: undefined, earlierRetries: 3, expectedRetries: 9 },
    { budget: 3, earlierRetries: 0, expectedRetries: 3 },
    { budget: 12, earlierRetries: 0, expectedRetries: 9 },
  ])(
    "shares the retry ceiling across reasons ($budget, $earlierRetries)",
    async ({ budget, earlierRetries, expectedRetries }) => {
      const controller = createController(vi.fn(async () => false));
      controller.observeAttempt({ providerRetryMaxRetries: budget });
      for (let retry = 0; retry < expectedRetries; retry++) {
        await expect(
          controller.maybeRetryTransient({
            reason: retry < earlierRetries ? "server_error" : "rate_limit",
          }),
        ).resolves.toBe(true);
      }
      await expect(controller.maybeRetryTransient({ reason: "rate_limit" })).resolves.toBe(false);
      await expect(controller.maybeRetryTransient({ reason: "server_error" })).resolves.toBe(false);
      expect(controller.transientRetryCount).toBe(expectedRetries);
      expect(mocks.sleepWithAbort).toHaveBeenCalledTimes(expectedRetries);
    },
  );

  it("retains the non-rate retry window after a long rate-limit wait", async () => {
    let nowMs = 1_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const controller = createController(
        vi.fn(async () => false),
        false,
        undefined,
        undefined,
        180_000,
        nowMs,
      );
      await expect(
        controller.maybeRetryTransient({ reason: "rate_limit", retryAfterMs: 120000 }),
      ).resolves.toBe(true);
      expect(mocks.sleepWithAbort).toHaveBeenCalledWith(120000, undefined);
      nowMs += 120000;
      await expect(controller.maybeRetryTransient({ reason: "server_error" })).resolves.toBe(false);
    } finally {
      dateNow.mockRestore();
    }
  });

  it.each([
    "429 daily request limit reached",
    // Sparky closes admission for the key; even a tiny request is refused for hours.
    '429 {"error":{"code":"prefill_budget_exceeded","message":"The request is larger than the model\'s current admission budget; split or shorten it and retry.","param":null,"type":"invalid_request_error"}}',
  ])("leaves exhausted usage windows to profile failover: %s", async (message) => {
    const controller = createController(vi.fn(async () => false));
    const onRetry = vi.fn();
    await expect(
      controller.maybeRetryTransient({ reason: "rate_limit", message, onRetry }),
    ).resolves.toBe(false);
    expect(mocks.sleepWithAbort).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
    expect(controller.transientRetryCount).toBe(0);
  });

  it.each([
    ["fallback", true, undefined, 30_000, "rate_limit", 9_897_000, false],
    ["no fallback", false, undefined, 30_000, "rate_limit", 9_897_000, true],
    ["replay-unsafe", true, false, 30_000, "rate_limit", 9_897_000, true],
    ["disabled cap", true, undefined, 0, "rate_limit", 9_897_000, true],
    ["absent cap", true, undefined, undefined, "rate_limit", 9_897_000, true],
    ["inside cap", true, undefined, 30_000, "rate_limit", 20_000, true],
    ["non-rate limit", true, undefined, 30_000, "server_error", 60_000, true],
  ] as const)(
    "handles provider retry floors: %s",
    async (_name, fallback, failoverEligible, maxRetryDelayMs, reason, retryAfterMs, expected) => {
      // Session-window 429s can carry hours of Retry-After without usage-window keywords.
      const message =
        'HTTP 429: {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';
      expect(resolveRetryAfterMs(message, Date.now(), { headers: { "retry-after": "9897" } })).toBe(
        9_897_000,
      );
      const controller = createController(
        vi.fn(async () => false),
        fallback,
        undefined,
        undefined,
        10_000_000,
      );
      controller.observeAttempt({ providerRetryMaxRetries: 3 });
      const onRetry = vi.fn();
      await expect(
        controller.maybeRetryTransient({
          reason,
          message,
          retryAfterMs,
          maxRetryDelayMs,
          failoverEligible,
          onRetry,
        }),
      ).resolves.toBe(expected);
      expect(controller.transientRetryCount).toBe(expected ? 1 : 0);
      if (expected) {
        expect(mocks.sleepWithAbort).toHaveBeenCalledWith(retryAfterMs, undefined);
      } else {
        expect(mocks.sleepWithAbort).not.toHaveBeenCalled();
        expect(onRetry).not.toHaveBeenCalled();
        const failoverLog = mocks.warn.mock.calls.at(-1)?.[0];
        expect(failoverLog).toContain("rate-limit retry floor 9897000ms");
        expect(failoverLog).toContain("retry.provider.maxRetryDelayMs=30000");
        expect(failoverLog).toContain("failing over");
      }
    },
  );

  it.each([false, true])(
    "declines an unrepresentable provider floor (projected=%s)",
    async (projected) => {
      const controller = createController(vi.fn(async () => false));
      const onRetry = vi.fn();
      const error = { headers: { "retry-after": "9".repeat(400) } };
      const retryAfterMs = projected
        ? resolveRetryAfterMs(projectProviderError(error).errorMessage)
        : resolveRetryAfterMs(undefined, Date.now(), error);
      await expect(
        controller.maybeRetryTransient({ reason: "rate_limit", retryAfterMs, onRetry }),
      ).resolves.toBe(false);
      expect(mocks.sleepWithAbort).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
      expect(controller.transientRetryCount).toBe(0);
    },
  );

  it("keeps retry waits and the next attempt inside run and delivery authority", async () => {
    let nowMs = 1_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const controller = createController(
        vi.fn(async () => false),
        false,
        undefined,
        undefined,
        60_000,
        nowMs,
      );
      const onRetry = vi.fn();

      await expect(
        controller.maybeRetryTransient({
          reason: "rate_limit",
          retryAfterMs: 60_000,
          onRetry,
        }),
      ).resolves.toBe(false);
      expect(onRetry).not.toHaveBeenCalled();
      expect(mocks.sleepWithAbort).not.toHaveBeenCalled();

      await expect(
        controller.maybeRetryTransient({
          reason: "rate_limit",
          retryAfterMs: 30_000,
        }),
      ).resolves.toBe(true);
      nowMs += 30_000;
      expect(controller.resolveAttemptTimeoutMs(60_000)).toBe(30_000);

      const callbackOverrunController = createController(
        vi.fn(async () => false),
        false,
        undefined,
        undefined,
        60_000,
        nowMs,
      );
      mocks.sleepWithAbort.mockImplementationOnce(async (delayMs: number) => {
        nowMs += delayMs;
      });
      await expect(
        callbackOverrunController.maybeRetryTransient({
          reason: "rate_limit",
          retryAfterMs: 30_000,
          onRetry: () => {
            nowMs += 30_001;
          },
        }),
      ).resolves.toBe(false);
      expect(callbackOverrunController.transientRetryCount).toBe(0);
    } finally {
      dateNow.mockRestore();
    }
  });

  it("records the truncation when the window ends a budget that still has attempts", async () => {
    let nowMs = 1_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const controller = createController(
        vi.fn(async () => false),
        false,
        undefined,
        undefined,
        120_000,
        nowMs,
      );
      // A raised budget only delivers the attempts the 90s window fits; without this
      // record an operator cannot tell why the configured retries never ran.
      controller.observeAttempt({ providerRetryMaxRetries: 8 });
      await expect(controller.maybeRetryTransient({ reason: "server_error" })).resolves.toBe(true);
      nowMs += 90_000;
      await expect(controller.maybeRetryTransient({ reason: "server_error" })).resolves.toBe(false);

      expect(controller.transientRetryCount).toBe(1);
      const truncationLog = mocks.warn.mock.calls.at(-1)?.[0];
      expect(truncationLog).toContain("transient retry window elapsed");
      expect(truncationLog).toContain("after 1/8 retries");
    } finally {
      dateNow.mockRestore();
    }
  });

  it("does not truncate a provider wait to fit the remaining outage window", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const controller = createController(
        vi.fn(async () => false),
        false,
        undefined,
        undefined,
        120_000,
        nowMs,
      );
      await expect(controller.maybeRetryTransient({ reason: "timeout" })).resolves.toBe(true);
      nowMs += 89_000;
      const retryAfterMs = resolveRetryAfterMs(
        "HTTP 503: temporary failure; Retry-After: Thu, 01 Jan 2026 00:01:31 GMT",
        nowMs,
      );
      expect(retryAfterMs).toBe(2000);
      await expect(
        controller.maybeRetryTransient({ reason: "timeout", retryAfterMs }),
      ).resolves.toBe(false);
      expect(mocks.sleepWithAbort).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });

  it("bounds transient retries across reasons and honors Retry-After", async () => {
    // The 90s budget is wall-clock from the first consult, so the mocked sleep
    // must advance the clock for the exhaustion branch to be reachable.
    let nowMs = 1_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    mocks.sleepWithAbort.mockImplementation(async (delayMs: number) => {
      nowMs += delayMs;
    });
    try {
      const controller = createController(
        vi.fn(async () => false),
        false,
        undefined,
        undefined,
        120_000,
        nowMs,
      );

      await expect(
        controller.maybeRetryTransient({ reason: "server_error", retryAfterMs: 60_000 }),
      ).resolves.toBe(true);
      await expect(
        controller.maybeRetryTransient({ reason: "timeout", retryAfterMs: 30_000 }),
      ).resolves.toBe(true);
      await expect(controller.maybeRetryTransient({ reason: "overloaded" })).resolves.toBe(false);

      expect(controller.transientRetryCount).toBe(2);
      expect(mocks.sleepWithAbort).toHaveBeenCalledTimes(2);
      expect(mocks.sleepWithAbort.mock.calls[0]?.[0]).toBe(60_000);
      expect(mocks.sleepWithAbort.mock.calls[1]?.[0]).toBe(30_000);
    } finally {
      dateNow.mockRestore();
    }
  });

  it("keeps profile rotation separate from transient retry accounting", async () => {
    const advanceAuthProfile = vi.fn(async () => true);
    const controller = createController(advanceAuthProfile);

    await expect(controller.advanceAuthProfile("rate_limit", rateLimitContext)).resolves.toBe(true);
    await expect(controller.maybeRetryTransient({ reason: "rate_limit" })).resolves.toBe(true);

    expect(advanceAuthProfile).toHaveBeenCalledTimes(1);
    expect(controller.transientRetryCount).toBe(1);
    expect(mocks.sleepWithAbort).toHaveBeenCalledTimes(1);
  });

  it("allows eight transient retries across failure reasons when the ceiling has room", async () => {
    const controller = createController(vi.fn(async () => false));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const reason of ["rate_limit", "overloaded", "timeout", "server_error"] as const) {
        await expect(controller.maybeRetryTransient({ reason })).resolves.toBe(true);
      }
    }
    await expect(controller.maybeRetryTransient({ reason: "server_error" })).resolves.toBe(false);
    expect(controller.transientRetryCount).toBe(8);
  });

  it.each([
    ["server_error", 0],
    ["server_error", 1],
    ["rate_limit", 0],
    ["rate_limit", 1],
  ] as const)("honors the saved %s retry budget of %i", async (reason, budget) => {
    const controller = createController(vi.fn(async () => false));
    controller.observeAttempt({ providerRetryMaxRetries: budget });
    const onRetry = vi.fn();
    for (let retry = 0; retry < budget; retry++) {
      await expect(controller.maybeRetryTransient({ reason, onRetry })).resolves.toBe(true);
      expect(onRetry).toHaveBeenLastCalledWith(expect.objectContaining({ maxRetries: budget }));
    }
    await expect(controller.maybeRetryTransient({ reason, onRetry })).resolves.toBe(false);
    expect(controller.transientRetryCount).toBe(budget);
    expect(onRetry).toHaveBeenCalledTimes(budget);
    expect(mocks.sleepWithAbort).toHaveBeenCalledTimes(budget);
  });

  it("reports the scheduled recovery before waiting for backoff", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.sleepWithAbort.mockImplementation(
      (delayMs) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        }),
    );
    try {
      const controller = createController(vi.fn(async () => false));
      const onRetry = vi.fn();
      const retry = controller.maybeRetryTransient({ reason: "server_error", onRetry });
      expect(onRetry).toHaveBeenCalledWith({
        attempt: 1,
        maxRetries: 8,
        delayMs: 500,
        reason: "server_error",
      });
      expect(controller.transientRetryCount).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      await expect(retry).resolves.toBe(true);
      expect(mocks.sleepWithAbort).toHaveBeenCalledWith(500, undefined);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("escalates after one successful rate-limit rotation without advancing again", async () => {
    const advanceAuthProfile = vi.fn(async () => true);
    const controller = createController(advanceAuthProfile, true);

    await expect(controller.advanceAuthProfile("rate_limit", rateLimitContext)).resolves.toBe(true);
    await expect(
      controller.advanceAuthProfile("rate_limit", rateLimitContext),
    ).rejects.toMatchObject({
      name: "FailoverError",
      reason: "rate_limit",
      status: 429,
    } satisfies Partial<FailoverError>);
    await expect(
      controller.advanceAuthProfile("rate_limit", rateLimitContext),
    ).rejects.toBeInstanceOf(FailoverError);

    expect(advanceAuthProfile).toHaveBeenCalledTimes(1);
    expect(rateLimitContext.logFallbackDecision).toHaveBeenCalledTimes(2);
    expect(rateLimitContext.logFallbackDecision).toHaveBeenNthCalledWith(1, "fallback_model", {
      status: 429,
    });
  });
});
