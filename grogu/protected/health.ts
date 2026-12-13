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
      sdkFailure: health.sdkFailure,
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
            interrupted: "The fetch was interrupted.",
            permission_denied: "The SDK denied permission to fetch the URL.",
            blocked_address: "The URL resolves to an address the SDK blocks.",
            redirect: "The fetch exceeded its redirect limit.",
            body_too_large: "The response body exceeded the fetch size limit.",
            unclassified: "The SDK reported a fetch failure without a recognized cause.",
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
type Bucket = {
  source: Source;
  failure?: Failure;
  count: number;
  failed: number;
  latency: number[];
  examples: Map<string, string>;
};

export function summarizeHealth({ runs, requests, nextCursor, lifecycle = [] }: Telemetry) {
  const buckets = new Map<string, Bucket>();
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
    const { feature, requestId, tools } = run.health;
    const issue = run.diagnostics?.issue;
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
    for (const request of requestsByRun.get(run.id) ?? []) {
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
      latency.sort((a, b) => a - b);
      const denominator = failure
        ? (buckets.get(JSON.stringify([source, undefined]))?.count ?? count)
        : count;
      return Object.assign(
        {
          count,
          failed,
          failureRate: failed / denominator,
          p50Ms: latency[Math.ceil(latency.length * 0.5) - 1] ?? null,
          p95Ms: latency[Math.ceil(latency.length * 0.95) - 1] ?? null,
          examples: Array.from(examples, ([runId, requestId]) => ({ runId, requestId })),
        },
        source,
        failure,
      );
    }),
  };
}
