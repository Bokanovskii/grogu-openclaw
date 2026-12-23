import { z } from "zod";
import { ProtectedTurnIssueSchema } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";

const id = z.string().min(1);
const time = z.int().nonnegative();
const outcome = z.enum([
  "pending",
  "running",
  "complete",
  "failed",
  "stopped",
  "skipped",
  "refused",
]);
const trace = z.strictObject({
  trace_id: id,
  request_id: id.nullable(),
  feature: id,
  trigger: id.nullable(),
  started_at_ms: time,
  ended_at_ms: time.nullable(),
  outcome,
});
const span = z.strictObject({
  trace_id: id,
  span_id: id,
  parent_span_id: id.nullable(),
  kind: id,
  provider: id.nullable(),
  model: id.nullable(),
  operation: id.nullable(),
  started_at_ms: time.nullable(),
  ended_at_ms: time.nullable(),
  outcome,
});
const eventIdentity = {
  event_id: id,
  trace_id: id,
  span_id: id.nullable(),
  at_ms: time,
  recorded_at_ms: time,
  source: id,
};
export const telemetryEvent = z.strictObject({
  ...eventIdentity,
  type: z.literal("model.failed"),
  schema_version: z.literal(1),
  phase: z.enum(ProtectedTurnIssueSchema.properties.phase.anyOf.map(({ const: code }) => code)),
  reason: z.enum(ProtectedTurnIssueSchema.properties.reason.anyOf.map(({ const: code }) => code)),
  http_status: z.int().min(100).max(599).nullable(),
  facts: z.strictObject({
    duration_ms: time.nullable(),
  }),
});

export const telemetryWriteEnvelope = z.strictObject({
  traces: z.array(trace),
  spans: z.array(span),
  events: z.array(z.unknown()),
});
export type TelemetryWrite = Omit<z.infer<typeof telemetryWriteEnvelope>, "events"> & {
  events: z.infer<typeof telemetryEvent>[];
};

export const telemetryReplay = z.strictObject({
  reason: z.enum(["admission", "write"]),
  atMs: time,
  version: id,
});
export const telemetryWorkerWrite = z.strictObject({
  id: z.uuid(),
  records: z.unknown(),
  replay: telemetryReplay.optional(),
});
export type TelemetryWorkerWrite = z.infer<typeof telemetryWorkerWrite>;

export type TelemetryWriteResult = "committed" | "rejected";

export function telemetryRecordsForRecovery(input: TelemetryWrite): unknown {
  const parsed = telemetryWriteEnvelope.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  return {
    ...parsed.data,
    events: parsed.data.events.map((event) => {
      const validated = telemetryEvent.safeParse(event);
      if (validated.success) {
        return validated.data;
      }
      if (
        event &&
        typeof event === "object" &&
        "trace_id" in event &&
        z.uuid().safeParse(event.trace_id).success
      ) {
        return { trace_id: event.trace_id };
      }
      return null;
    }),
  };
}
