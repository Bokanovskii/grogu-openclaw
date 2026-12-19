import { protectedHealthRunLimit } from "../../src/state/protected-run-details.js";
import { ProtectedError } from "./errors.js";
import type { readProtectedOwnerReportTelemetry } from "./feedback-store.js";

type Telemetry = Awaited<ReturnType<typeof readProtectedOwnerReportTelemetry>>;
const dayMs = 86_400_000;

export function readHealthSelection(query: URLSearchParams, now: number) {
  const id = query.get("requestId");
  if (id !== null) {
    return query.size === 1 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)
      ? { runId: id }
      : null;
  }
  for (const [key, value] of query) {
    if (
      (key !== "from" && key !== "to") ||
      query.getAll(key).length !== 1 ||
      !/^\d+$/u.test(value)
    ) {
      return null;
    }
  }
  const to = Number(query.get("to") ?? now);
  const from = Number(query.get("from") ?? to - dayMs);
  return Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    from >= 0 &&
    to > from &&
    to - from <= 7 * dayMs
    ? { from, to }
    : null;
}

function lifecycleHealth(run: NonNullable<Telemetry["lifecycle"]>[number]) {
  return {
    runId: run.id,
    requestId: run.id,
    at: run.at,
    feature: "automation",
    status: run.status,
    errorCode: run.errorCode,
    provider: null,
    model: null,
    phase: run.providerReason ? "provider" : run.errorCode ? "lifecycle" : undefined,
    reason: run.providerReason ?? run.errorCode ?? undefined,
    modelChain: [],
    landmarks: {
      queuedToStartMs: run.startedAt === null ? null : run.startedAt - run.at,
      queuedToFinishMs: run.finishedAt === null ? null : run.finishedAt - run.at,
    },
  };
}

export function buildHealthDetail({ runs, requests, lifecycle = [] }: Telemetry, id: string) {
  const exact = runs.find((run) => run.id === id);
  const lifecycleRun = lifecycle.find((run) => run.id === id);
  if (!exact && lifecycleRun) {
    return lifecycleHealth(lifecycleRun);
  }
  if (!exact && runs.length > 1) {
    throw new ProtectedError(
      409,
      "request_id_ambiguous",
      `This request ID matched several runs. Look up one of these run IDs: ${runs
        .map((run) => run.id)
        .join(", ")}.`,
    );
  }
  const run = exact ?? runs[0];
  if (!run?.health) {
    return undefined;
  }
  const { health, diagnostics } = run;
  const issue = diagnostics?.issue;
  return {
    runId: run.id,
    requestId: health.requestId,
    at: run.at,
    feature: health.feature,
    status: run.status,
    errorCode: run.errorCode,
    provider: run.provider,
    model: run.model,
    phase: issue?.phase,
    reason: issue?.reason,
    modelChain: requests
      .filter(({ runId }) => runId === run.id)
      .map(({ provider, model, outcome, wallDurationMs }) => ({
        provider,
        model,
        outcome,
        wallDurationMs,
      })),
    attempts: diagnostics?.attempts.map(({ provider, model, durationMs, issue: attemptIssue }) => ({
      provider,
      model,
      durationMs,
      phase: attemptIssue?.phase,
      reason: attemptIssue?.reason,
    })),
    landmarks: {
      admissionMs: run.admissionMs,
      providerStartMs: run.providerStartMs,
      firstOutputMs: run.firstOutputMs,
      firstVisibleMs: run.firstVisibleMs,
      completionMs: run.completionMs,
      ...health.landmarks,
    },
    tools: health.tools,
    ...(health.owned && {
      diagnostics,
      errorDiagnostic: run.errorDiagnostic,
      workerFailure: run.workerFailure,
      ...(health.workerCleanupFailure && { workerCleanupFailure: health.workerCleanupFailure }),
      sdkFailure: health.sdkFailure,
      ...(health.modelCalls && { modelCalls: health.modelCalls }),
      toolReceipts: run.toolCalls && {
        ...run.toolCalls,
        calls: run.toolCalls.calls.map((call) => {
          const code = call.nativeFetchFailureCode;
          if (!code) {
            return call;
          }
          const message = {
            http: "The server returned an HTTP error.",
            invalid_url: "The fetch URL was invalid.",
            dns: "The server name could not be resolved.",
            timeout: "The fetch timed out.",
            connection: "The fetch connection failed.",
            tls: "The secure connection to the server failed.",
            response_body: "The response body could not be read.",
            interrupted: "The fetch was interrupted.",
            permission_denied: "The SDK denied permission to fetch the URL.",
            blocked_address: "The URL resolves to an address the SDK blocks.",
            redirect: "The fetch exceeded its redirect limit.",
            body_too_large: "The response body exceeded the fetch size limit.",
            unclassified: "The SDK reported a fetch failure without a recognized cause.",
            sdk_error_without_cause:
              "The SDK reported a fetch error without an identifiable cause.",
            sdk_error_not_reported: "The SDK reported the fetch failed but supplied no error.",
          }[code];
          return Object.assign({}, call, { nativeFetchFailureMessage: message });
        }),
      },
    }),
  };
}

type Source = {
  feature: string;
  provider?: string | null;
  model?: string | null;
  tool?: string;
};
type Failure = { phase: string; reason: string; errorCode: string | null };
const normalModelOutcomes = new Set([
  "complete",
  "completed",
  "protocol_complete",
  "eof",
  "cancelled",
]);
const completedModelOutcomes = new Set(["complete", "completed", "protocol_complete", "eof"]);
const timeoutPattern = /timeout|timed_out|deadline/iu;
const timelineBuckets = 24;
type ModelHealth = {
  provider: string | null;
  model: string | null;
  requests: number;
  failed: number;
  timeouts: number;
  outputLimits: number;
  fallbacksFrom: number;
  fallbacksTo: number;
  latency: number[];
  firstOutput: number[];
  lastFailureAt: number | null;
  reasons: Map<string, number>;
  timeline: { at: number; requests: number; failed: number }[];
};
type Bucket = {
  source: Source;
  failure?: Failure;
  count: number;
  failed: number;
  latency: number[];
  examples: Map<string, string>;
};

// Most specific miss mark wins, e.g. nativeHotMissNoLeaseCapacity over nativeHotMissNoLease.
function warmOutcome(landmarks: Record<string, number> | undefined) {
  if (landmarks?.nativeHotLookupStarted === undefined) {
    return "none";
  }
  if (landmarks.nativeHotClaimed !== undefined) {
    return landmarks.nativeHotLookupPending === undefined ? "claimed" : "joined";
  }
  const miss = Object.keys(landmarks)
    .filter((mark) => mark.startsWith("nativeHotMiss"))
    .toSorted((a, b) => b.length - a.length)[0];
  return miss ? `cold:${miss.slice("nativeHotMiss".length)}` : "cold:Unrecorded";
}

function percentiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95].map((quantile) => sorted[Math.ceil(sorted.length * quantile) - 1] ?? null);
}

export function summarizeHealth(
  { runs, requests, nextCursor, lifecycle = [] }: Telemetry,
  { from, to }: { from: number; to: number },
) {
  const buckets = new Map<string, Bucket>();
  const warm = new Map<
    string,
    {
      feature: string;
      fresh: boolean;
      provider: string | null;
      model: string | null;
      outcome: string;
      count: number;
      sendToProvider: number[];
    }
  >();
  const warmTotals = new Map<string, number>();
  const models = new Map<string, ModelHealth>();
  const width = (to - from) / timelineBuckets;
  const modelHealth = ({ provider, model }: { provider: string | null; model: string | null }) => {
    const key = JSON.stringify([provider, model]);
    const entry = models.get(key) ?? {
      provider,
      model,
      requests: 0,
      failed: 0,
      timeouts: 0,
      outputLimits: 0,
      fallbacksFrom: 0,
      fallbacksTo: 0,
      latency: [],
      firstOutput: [],
      lastFailureAt: null,
      reasons: new Map<string, number>(),
      timeline: Array.from({ length: timelineBuckets }, (_, index) => ({
        at: Math.floor(from + index * width),
        requests: 0,
        failed: 0,
      })),
    };
    models.set(key, entry);
    return entry;
  };
  const requestsByRun = new Map<string, Telemetry["requests"]>();
  for (const request of requests) {
    const group = requestsByRun.get(request.runId);
    if (group) {
      group.push(request);
    } else {
      requestsByRun.set(request.runId, [request]);
    }
  }
  const add = (
    source: Source,
    runId: string,
    requestId: string,
    durationMs: number | null,
    failure?: Failure,
  ) => {
    function count(issue?: Failure) {
      const key = JSON.stringify([source, issue]);
      const bucket = buckets.get(key) ?? {
        source,
        failure: issue,
        count: 0,
        failed: 0,
        latency: [],
        examples: new Map<string, string>(),
      };
      buckets.set(key, bucket);
      bucket.count++;
      if (failure) {
        bucket.failed++;
        if (bucket.examples.size < 3) {
          bucket.examples.set(runId, requestId);
        }
      }
      if (durationMs !== null) {
        bucket.latency.push(durationMs);
      }
    }
    count();
    if (failure) {
      count(failure);
    }
  };
  const ordered = [
    ...runs.map((run) => ({ id: run.id, at: run.at, run })),
    ...lifecycle.map((run) => ({ id: run.id, at: run.at, outcome: lifecycleHealth(run) })),
  ];
  ordered.sort((a, b) => b.at - a.at || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
  const sampled = ordered.slice(0, protectedHealthRunLimit);
  for (const entry of sampled) {
    if ("outcome" in entry) {
      const { feature, runId, requestId, landmarks, phase, reason, errorCode } = entry.outcome;
      add(
        { feature },
        runId,
        requestId,
        landmarks.queuedToFinishMs,
        phase && reason ? { phase, reason, errorCode } : undefined,
      );
      continue;
    }
    const { run } = entry;
    if (!run.health) {
      continue;
    }
    const { feature, requestId, tools, landmarks } = run.health;
    const issue = run.diagnostics?.issue;
    if (
      landmarks?.nativeHotLookupStarted !== undefined ||
      feature === "main" ||
      feature === "side-chat"
    ) {
      const group = {
        feature,
        fresh: landmarks?.admission_newSessionEntryMs !== undefined,
        provider: run.provider,
        model: run.model,
      };
      const outcome = warmOutcome(landmarks);
      const totalKey = JSON.stringify(group);
      const key = JSON.stringify([group, outcome]);
      const send = warm.get(key) ?? { ...group, outcome, count: 0, sendToProvider: [] };
      warm.set(key, send);
      warmTotals.set(totalKey, (warmTotals.get(totalKey) ?? 0) + 1);
      send.count++;
      if (run.admissionMs !== null && run.providerStartMs !== null) {
        send.sendToProvider.push(run.admissionMs + run.providerStartMs);
      }
    }
    add(
      { feature },
      run.id,
      requestId,
      run.completionMs,
      run.status === "failed" || issue
        ? {
            phase: issue?.phase ?? "unknown",
            reason: issue?.reason ?? run.errorCode ?? "unknown",
            errorCode: run.errorCode,
          }
        : undefined,
    );
    const chain = requestsByRun.get(run.id) ?? [];
    const attempts = [...(run.diagnostics?.attempts ?? [])];
    const slot =
      run.at >= from && run.at < to
        ? Math.min(timelineBuckets - 1, Math.floor((run.at - from) / width))
        : undefined;
    for (const request of chain) {
      const stats = modelHealth(request);
      const failed = request.outcome !== null && !normalModelOutcomes.has(request.outcome);
      stats.requests++;
      stats.outputLimits += request.outputLimitStops ?? 0;
      if (request.wallDurationMs !== null) {
        stats.latency.push(request.wallDurationMs);
      }
      const bucket = slot === undefined ? undefined : stats.timeline[slot];
      if (bucket) {
        bucket.requests++;
        bucket.failed += Number(failed);
      }
      if (failed) {
        const index = attempts.findIndex(
          (attempt) =>
            attempt.issue &&
            attempt.provider === request.provider &&
            attempt.model === request.model,
        );
        const attemptIssue = index === -1 ? undefined : attempts.splice(index, 1)[0]?.issue;
        const reason = attemptIssue?.reason ?? request.outcome!;
        stats.failed++;
        stats.timeouts += Number(
          timeoutPattern.test(request.outcome!) || timeoutPattern.test(reason),
        );
        stats.reasons.set(reason, (stats.reasons.get(reason) ?? 0) + 1);
        stats.lastFailureAt = Math.max(stats.lastFailureAt ?? 0, run.at);
      }
    }
    const final = chain.at(-1);
    if (final) {
      if (run.firstOutputMs !== null) {
        modelHealth(final).firstOutput.push(run.firstOutputMs);
      }
      const abandoned = new Set(
        chain
          .filter(
            (request) =>
              (request.provider !== final.provider || request.model !== final.model) &&
              !completedModelOutcomes.has(request.outcome ?? ""),
          )
          .map(({ provider, model }) => JSON.stringify([provider, model])),
      );
      if (abandoned.size > 0 && completedModelOutcomes.has(final.outcome ?? "")) {
        modelHealth(final).fallbacksTo++;
        for (const key of abandoned) {
          models.get(key)!.fallbacksFrom++;
        }
      }
    }
    for (const request of chain) {
      add(
        { feature, provider: request.provider, model: request.model },
        run.id,
        requestId,
        request.wallDurationMs,
        request.outcome && !normalModelOutcomes.has(request.outcome)
          ? { phase: "provider", reason: request.outcome, errorCode: null }
          : undefined,
      );
    }
    for (const tool of tools ?? []) {
      add(
        { feature, tool: tool.tool },
        run.id,
        requestId,
        tool.durationMs,
        tool.status !== "done" || (tool.httpStatus ?? 0) >= 400
          ? {
              phase: "tool",
              reason: tool.reason ?? ((tool.httpStatus ?? 0) >= 400 ? "http_error" : tool.status),
              errorCode: null,
            }
          : undefined,
      );
    }
  }
  return {
    sampledRuns: sampled.length,
    truncated: nextCursor !== null || ordered.length > sampled.length,
    groups: [...buckets.values()].map(({ source, failure, count, failed, latency, examples }) => {
      const [p50Ms, p95Ms] = percentiles(latency);
      const denominator = failure
        ? (buckets.get(JSON.stringify([source, undefined]))?.count ?? count)
        : count;
      return Object.assign(
        {
          count,
          failed,
          failureRate: failed / denominator,
          p50Ms,
          p95Ms,
          examples: Array.from(examples, ([runId, requestId]) => ({ runId, requestId })),
        },
        source,
        failure,
      );
    }),
    warm: [...warm.values()].map(({ sendToProvider, ...entry }) => {
      const [p50Ms, p95Ms] = percentiles(sendToProvider);
      const { feature, fresh, provider, model } = entry;
      return Object.assign(entry, {
        share: entry.count / warmTotals.get(JSON.stringify({ feature, fresh, provider, model }))!,
        sendToProviderP50Ms: p50Ms,
        sendToProviderP95Ms: p95Ms,
      });
    }),
    models: [...models.values()]
      .toSorted((a, b) => b.requests - a.requests)
      .map(({ latency, firstOutput, reasons, ...stats }) => {
        const [p50Ms, p95Ms] = percentiles(latency);
        const [firstOutputP50Ms, firstOutputP95Ms] = percentiles(firstOutput);
        return Object.assign(stats, {
          p50Ms,
          p95Ms,
          firstOutputP50Ms,
          firstOutputP95Ms,
          reasons: Array.from(reasons, ([reason, count]) => ({ reason, count }))
            .toSorted((a, b) => b.count - a.count)
            .slice(0, 5),
        });
      }),
  };
}
