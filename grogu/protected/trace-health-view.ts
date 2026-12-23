import type { z } from "zod";
import type { telemetryEvent, TelemetryWrite } from "./telemetry-contract.js";
import { healthCursorScope, healthHourMs, type TraceHealthSelection } from "./trace-health.js";

type ContractEvent = z.infer<typeof telemetryEvent>;
type Timing = Extract<ContractEvent, { type: "turn.timing" }> & {
  facts: { turn_ordinal?: number };
};
export type HealthEvent = Exclude<ContractEvent, { type: "turn.timing" }> | Timing;
type Event = HealthEvent;
type Trace = TelemetryWrite["traces"][number];
type RunOutcome = Exclude<Trace["outcome"], "complete"> | "completed" | "unknown";
type Span = TelemetryWrite["spans"][number];
type Request = Extract<Event, { type: "model.request" }>;
type WindowQuery = Extract<TraceHealthSelection, { from: number }>;

const unknownModel = { key: "unknown", provider: null, model: null };
function modelRef(provider: string | null, model: string | null) {
  return provider && model ? { key: `${provider}/${model}`, provider, model } : unknownModel;
}
type Model = ReturnType<typeof modelRef>;
function areaOf(feature: string): "chat" | "side-chat" | "automation" | "research" | "unknown" {
  switch (feature) {
    case "chat":
    case "side-chat":
    case "automation":
    case "research":
      return feature;
    default:
      return "unknown";
  }
}
type Area = ReturnType<typeof areaOf>;
function cause(phase: string, reason: string) {
  return { key: `${phase}:${reason}`, phase, reason };
}
function terminalCause(outcome: RunOutcome, events: Event[], interruption?: string) {
  switch (outcome) {
    case "interrupted": {
      const lifecycle = events.findLast(
        (event) => event.type === "automation.lifecycle" && event.facts.outcome === "interrupted",
      );
      return cause("lifecycle", interruption ?? lifecycle?.reason ?? "interrupted");
    }
    case "failed":
    case "refused": {
      const recent = events.findLast(
        (event) => event.type === "turn.timing" && event.facts.ending === outcome,
      );
      const lifecycle = events.findLast(
        (event) => event.type === "automation.lifecycle" && event.facts.outcome === outcome,
      );
      const lastAdmission = events.findLast(
        (event) =>
          event.type === "automation.lifecycle" &&
          (event.facts.outcome === "pending" || event.facts.outcome === "running"),
      );
      const failure = events.findLast(
        (event) =>
          (event.type === "send.failed" || event.type === "automation.turn_failed") &&
          (lastAdmission === undefined || event.at_ms >= lastAdmission.at_ms),
      );
      if (failure?.phase && failure.reason) {
        return cause(failure.phase, failure.reason);
      }
      const diagnostic = events.findLast(
        (event) =>
          event.type === "turn.diagnostics" &&
          event.facts.timing_event_id === recent?.event_id &&
          (!lastAdmission || (recent !== undefined && recent.at_ms >= lastAdmission.at_ms)),
      );
      const code =
        diagnostic?.type === "turn.diagnostics" ? diagnostic.facts.run_error_code : undefined;
      if (code && code !== "reason_unavailable") {
        return cause("unknown", code);
      }
      if (lifecycle?.reason) {
        return cause("lifecycle", lifecycle.reason);
      }
      return cause("unknown", "unknown");
    }
    default:
      return null;
  }
}
type Recovered = ReturnType<typeof cause> & {
  kind: "model" | "tool";
  operation: string | null;
};
function recover(kind: "model" | "tool", operation: string | null, phase: string, reason: string) {
  return {
    kind,
    operation,
    phase,
    reason,
    key: JSON.stringify([kind, operation, phase, reason]),
  };
}
const successfulRequest = new Set(["complete", "completed", "protocol_complete", "eof"]);
const cancelledRequest = new Set(["cancelled", "interrupted"]);
function requestFailed(event: Request) {
  const { facts, http_status } = event;
  if (
    (http_status ?? 0) >= 400 ||
    facts.failure_kind === "api" ||
    facts.failure_kind === "transport"
  ) {
    return true;
  }
  if (facts.outcome === null || facts.failure_kind === "unreported") {
    return null;
  }
  return !successfulRequest.has(facts.outcome) && !cancelledRequest.has(facts.outcome);
}

function runFacts(trace: Trace, events: Event[], detailRecorded = events.length > 0) {
  const timing: Timing[] = events.filter((event) => event.type === "turn.timing");
  const ordinals = new Map(
    timing.map(({ event_id, facts }, index) => [event_id, facts.turn_ordinal ?? index + 1]),
  );
  const attempts = events
    .filter((event) => event.type === "model.attempt")
    .toSorted(
      (a, b) =>
        (ordinals.get(a.facts.timing_event_id) ?? Infinity) -
          (ordinals.get(b.facts.timing_event_id) ?? Infinity) ||
        a.facts.decision_order - b.facts.decision_order,
    );
  const initial = attempts.find(({ facts }) => facts.kind !== "continuation");
  const model = initial ? modelRef(initial.facts.provider, initial.facts.model) : unknownModel;
  const fallbacks = new Map<string, Model>();
  const requests = events.filter(
    (event): event is Request =>
      event.type === "model.request" && event.facts.observation === "attempt_summary",
  );
  const recovered: Recovered[] = [];
  let failedModelAttempts = 0;
  let failedToolCalls = 0;
  const failedRequestsByAttempt = new Map<string, Request[]>();
  if (trace.outcome === "complete") {
    for (const event of events) {
      if (event.type === "model.request" && requestFailed(event) && event.facts.attempt_id) {
        const failures = failedRequestsByAttempt.get(event.facts.attempt_id) ?? [];
        failures.push(event);
        failedRequestsByAttempt.set(event.facts.attempt_id, failures);
      } else if (event.type === "tool.call" && event.facts.status === "failed") {
        failedToolCalls++;
        recovered.push(recover("tool", event.facts.tool, "tool", event.reason ?? "unknown"));
      }
    }
  }
  let runningModel: Model | undefined;
  for (const attempt of attempts) {
    const { facts } = attempt;
    if (facts.attempt_number !== null) {
      const ref = modelRef(facts.provider, facts.model);
      if (
        facts.kind === "fallback" ||
        (facts.kind === "continuation" && runningModel && runningModel.key !== ref.key)
      ) {
        fallbacks.set(ref.key, ref);
      }
      runningModel = ref;
    }
    if (trace.outcome !== "complete") {
      continue;
    }
    const failures = failedRequestsByAttempt.get(attempt.event_id);
    if (facts.outcome === "failed") {
      failedModelAttempts++;
      const evidence = attempt.reason ? attempt : (failures?.at(-1) ?? attempt);
      recovered.push(
        recover("model", null, evidence.phase ?? "unknown", evidence.reason ?? "unknown"),
      );
    } else if (failures) {
      // The host record describes the whole attempt, not an individual guest
      // call. Keep each guest failure, without counting the summary again.
      const guest = failures.filter((receipt) => receipt.facts.observation === "guest_model_call");
      for (const receipt of guest.length ? guest : failures) {
        recovered.push(
          recover("model", null, receipt.phase ?? "unknown", receipt.reason ?? "unknown"),
        );
      }
    }
  }
  const area = areaOf(trace.feature);
  const chat = area === "chat" || area === "side-chat";
  const stop = chat ? timing.findLast(({ facts }) => facts.ending === "stopped") : undefined;
  const legacyRelease =
    stop &&
    events.some(
      (event) =>
        event.type === "turn.diagnostics" &&
        event.facts.timing_event_id === stop.event_id &&
        event.facts.run_error_code === "release",
    );
  const interruption =
    stop?.facts.interruption_reason ??
    (legacyRelease
      ? "release_interrupted"
      : // The host process ended before the chat could record how it stopped.
        chat && trace.outcome === "interrupted"
        ? "host_stopped"
        : undefined);
  const outcome: RunOutcome =
    trace.outcome === "complete"
      ? "completed"
      : chat && trace.outcome === "stopped" && interruption !== "member_stop"
        ? interruption === undefined || interruption === "unknown"
          ? "unknown"
          : "interrupted"
        : trace.outcome;
  const terminal = terminalCause(outcome, events, interruption);
  return {
    row: {
      runId: trace.trace_id,
      area,
      startedAtMs: trace.started_at_ms,
      endedAtMs: trace.ended_at_ms,
      outcome,
      model,
      causeKey: terminal?.key ?? null,
      detailStatus: detailRecorded ? "recorded" : "missing",
    },
    terminal,
    fallbacks,
    recovered,
    failedModelAttempts,
    failedToolCalls,
    timing,
    requests,
  };
}
type Run = ReturnType<typeof runFacts>;

function counts(runs: readonly Run[]) {
  const result = {
    runs: runs.length,
    completed: 0,
    failed: 0,
    interrupted: 0,
    refused: 0,
    stopped: 0,
    skipped: 0,
    pending: 0,
    running: 0,
    unknown: 0,
    recoveredRuns: 0,
    failedModelAttemptsInRecoveredRuns: 0,
    failedToolCallsInRecoveredRuns: 0,
  };
  for (const run of runs) {
    result[run.row.outcome]++;
    result.recoveredRuns += Number(run.recovered.length > 0);
    result.failedModelAttemptsInRecoveredRuns += run.failedModelAttempts;
    result.failedToolCallsInRecoveredRuns += run.failedToolCalls;
  }
  return result;
}

function percentiles(values: (number | null)[]) {
  const measured = values.filter((value) => value !== null).toSorted((a, b) => a - b);
  return {
    sampleCount: measured.length,
    missingCount: values.length - measured.length,
    p50Ms: measured[Math.ceil(measured.length * 0.5) - 1] ?? null,
    p95Ms: measured[Math.ceil(measured.length * 0.95) - 1] ?? null,
  };
}
function timings(run: Run) {
  if (run.timing.length) {
    return run.timing.map(({ facts }) => facts);
  }
  // A run can terminate without a turn. In that case the missing timing is
  // evidence only when a turn began, not for queued or skipped work.
  switch (run.row.outcome) {
    case "completed":
    case "failed":
    case "interrupted":
    case "stopped":
      return [null];
    default:
      return [];
  }
}
function latency(runs: Run[]) {
  const entries = runs.flatMap(timings);
  return {
    firstModelOutput: percentiles(entries.map((entry) => entry?.first_model_output_ms ?? null)),
    completion: percentiles(entries.map((entry) => entry?.completion_ms ?? null)),
  };
}
function warmWorkers(timing: Timing[]) {
  const result = { hit: 0, join: 0, miss: 0, no_lookup: 0 };
  const reasons = new Map<string, number>();
  for (const { facts } of timing) {
    result[facts.warm_outcome]++;
    if (facts.warm_outcome === "miss") {
      const reason = facts.warm_miss_reason ?? "unrecorded";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  return {
    hits: result.hit,
    joins: result.join,
    misses: result.miss,
    noLookup: result.no_lookup,
    missReasons: [...reasons].map(([reason, count]) => ({ reason, count })),
  };
}
function requestStats(requests: Request[]) {
  const failures = requests.filter((request) => requestFailed(request) === true);
  const unknownOutcome =
    requests.length === 0 || requests.some((request) => requestFailed(request) === null);
  const isTimeout = (request: Request) => /timeout|timed_out|deadline/u.test(request.reason ?? "");
  const unclassifiedFailure = failures.some((request) => request.reason === null);
  return {
    count: requests.length || null,
    failed: unknownOutcome ? null : failures.length,
    timeouts: unknownOutcome || unclassifiedFailure ? null : failures.filter(isTimeout).length,
    outputLimitStops:
      requests.length === 0 || requests.some(({ facts }) => facts.output_limit_stops === null)
        ? null
        : requests.reduce((sum, { facts }) => sum + (facts.output_limit_stops ?? 0), 0),
    lastFailureAtMs: failures.length
      ? failures.reduce((at, row) => Math.max(at, row.at_ms), 0)
      : null,
    latency: {
      firstOutput: percentiles(requests.map(({ facts }) => facts.first_output_ms)),
      completion: percentiles(requests.map(({ facts }) => facts.duration_ms)),
    },
  };
}
function addTo<K, V>(group: Map<K, V[]>, key: K, value: V) {
  const values = group.get(key) ?? [];
  values.push(value);
  group.set(key, values);
}
function causes<T extends { key: string }>(runs: Run[], rows: (run: Run) => T[]) {
  const groups = new Map<string, { info: T; records: Run[] }>();
  for (const run of runs) {
    for (const info of rows(run)) {
      const group = groups.get(info.key) ?? { info, records: [] };
      group.records.push(run);
      groups.set(info.key, group);
    }
  }
  return [...groups.values()].map(({ info, records }) => {
    const areaCounts = new Map<Area, number>();
    for (const run of new Set(records)) {
      const area = run.row.area;
      areaCounts.set(area, (areaCounts.get(area) ?? 0) + 1);
    }
    return {
      info,
      recordCount: records.length,
      runCount: new Set(records).size,
      byArea: [...areaCounts].map(([area, runCount]) => ({ area, runCount })),
    };
  });
}

export function traceHealthWindow(
  selection: WindowQuery,
  historyStartsAtMs: number | null,
  traces: Trace[],
  events: Event[],
  tracesWithSpans: ReadonlySet<string>,
) {
  const byRun = new Map<string, Event[]>();
  for (const event of events) {
    addTo(byRun, event.trace_id, event);
  }
  const runs = traces.map((trace) => {
    const facts = byRun.get(trace.trace_id) ?? [];
    return runFacts(trace, facts, facts.length > 0 || tracesWithSpans.has(trace.trace_id));
  });
  const base = {
    historyStartsAtMs,
    window: { fromMs: selection.from, toMs: selection.to },
  };
  const modelRequests = new Map<string, Request[]>();
  const modelRefs = new Map<string, Model>();
  for (const run of runs) {
    modelRefs.set(run.row.model.key, run.row.model);
    for (const model of run.fallbacks.values()) {
      modelRefs.set(model.key, model);
    }
    for (const request of run.requests) {
      const model = modelRef(request.facts.provider, request.facts.model);
      modelRefs.set(model.key, model);
      addTo(modelRequests, model.key, request);
    }
  }
  if (selection.kind === "overview") {
    const modelGroups = new Map<string, Run[]>();
    const areaGroups = new Map<Area, Run[]>();
    const fallbackToRuns = new Map<string, number>();
    for (const run of runs) {
      addTo(modelGroups, run.row.model.key, run);
      addTo(areaGroups, run.row.area, run);
      for (const to of run.fallbacks.values()) {
        fallbackToRuns.set(to.key, (fallbackToRuns.get(to.key) ?? 0) + 1);
      }
    }
    return {
      ...base,
      counts: counts(runs),
      latency: latency(runs),
      models: Array.from(modelRefs.values(), (model) => {
        const group = modelGroups.get(model.key) ?? [];
        return {
          ...model,
          counts: counts(group),
          latency: latency(group),
          requests: requestStats(modelRequests.get(model.key) ?? []),
          fallbackFromRuns: group.filter((run) => run.fallbacks.size > 0).length,
          fallbackToRuns: fallbackToRuns.get(model.key) ?? 0,
        };
      }),
      areas: [...areaGroups].map(([area, group]) => ({ area, counts: counts(group) })),
      warmWorkers: warmWorkers(runs.flatMap((run) => run.timing)),
    };
  }
  const group = runs.filter(
    ({ row }) =>
      (!selection.modelKey || row.model.key === selection.modelKey) &&
      (!selection.area || row.area === selection.area),
  );
  if (selection.kind === "runs") {
    const { cursor } = selection;
    const match =
      "causeKey" in selection
        ? { causeKey: selection.causeKey }
        : { recoveredCauseKey: selection.recoveredCauseKey };
    const limit = 50;
    const page = group
      .filter(({ row, recovered }) => {
        return (
          (!cursor ||
            row.startedAtMs < cursor.startedAtMs ||
            (row.startedAtMs === cursor.startedAtMs && row.runId < cursor.runId)) &&
          ("causeKey" in match
            ? row.causeKey === match.causeKey
            : recovered.some(({ key }) => key === match.recoveredCauseKey))
        );
      })
      .slice(0, limit + 1);
    const last = page[limit - 1]?.row;
    return {
      ...base,
      ...match,
      runs: page.slice(0, limit).map(({ row }) => row),
      nextCursor:
        page.length > limit && last
          ? Buffer.from(
              JSON.stringify({
                startedAtMs: last.startedAtMs,
                runId: last.runId,
                scope: healthCursorScope(selection),
              }),
            ).toString("base64url")
          : null,
    };
  }
  const fallbackGroups = new Map<string, Model & { count: number }>();
  const bucketGroups = new Map<number, Run[]>();
  for (const run of group) {
    addTo(bucketGroups, Math.floor((run.row.startedAtMs - selection.from) / healthHourMs), run);
    for (const model of run.fallbacks.values()) {
      fallbackGroups.set(model.key, {
        ...model,
        count: (fallbackGroups.get(model.key)?.count ?? 0) + 1,
      });
    }
  }
  const model = modelRefs.get(selection.modelKey ?? "");
  return {
    ...base,
    ...(selection.area
      ? { area: selection.area }
      : {
          model: {
            ...model,
            key: selection.modelKey,
            provider: model?.provider ?? null,
            model: model?.model ?? null,
            requests: requestStats(modelRequests.get(selection.modelKey ?? "") ?? []),
          },
        }),
    counts: counts(group),
    latency: latency(group),
    timeline: Array.from(
      { length: Math.ceil((selection.to - selection.from) / healthHourMs) },
      (_, index) => {
        const fromMs = selection.from + index * healthHourMs;
        const toMs = Math.min(fromMs + healthHourMs, selection.to);
        return {
          fromMs,
          toMs,
          counts:
            historyStartsAtMs === null || toMs <= historyStartsAtMs
              ? null
              : counts(bucketGroups.get(index) ?? []),
        };
      },
    ),
    causes: causes(group, (run) => (run.terminal ? [run.terminal] : [])).map(
      ({ info, runCount, byArea }) => Object.assign({}, info, { runCount, byArea }),
    ),
    recoveredCauses: causes(group, (run) => run.recovered).map(
      ({ info, recordCount, runCount, byArea }) =>
        Object.assign({}, info, { recordCount, runCount, byArea }),
    ),
    fallbacks: [...fallbackGroups.values()].map(({ count, ...to }) => ({ to, runCount: count })),
  };
}

export function traceHealthDetail(
  historyStartsAtMs: number | null,
  trace: Trace,
  events: Event[],
  spans: Span[],
) {
  const { row } = runFacts(trace, events, events.length > 0 || spans.length > 0);
  return {
    historyStartsAtMs,
    run: {
      ...row,
      requestId: trace.request_id,
      trigger: trace.trigger,
      durationMs: trace.ended_at_ms === null ? null : trace.ended_at_ms - trace.started_at_ms,
      lastActivityAtMs: events.reduce<number | null>(
        (latest, event) => Math.max(latest ?? 0, event.recorded_at_ms),
        null,
      ),
    },
    events: events.map((event) => ({
      id: event.event_id,
      spanId: event.span_id,
      atMs: event.at_ms,
      type: event.type,
      phase: event.phase,
      reason: event.reason,
      httpStatus: event.http_status,
      facts: event.facts,
    })),
    spans: spans.map((span) => ({
      id: span.span_id,
      parentId: span.parent_span_id,
      kind: span.kind,
      startedAtMs: span.started_at_ms,
      endedAtMs: span.ended_at_ms,
      outcome: span.outcome,
      provider: span.provider,
      model: span.model,
      operation: span.operation,
    })),
  };
}
