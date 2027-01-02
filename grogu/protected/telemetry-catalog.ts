import {
  hostFailureReasons,
  modelAccountReconnectLabels,
  protectedFailure,
} from "./api-response-outcomes.js";
import { preparedTelemetryWrite, telemetryEvent } from "./telemetry-contract.js";
import { telemetryFailureFactFields } from "./telemetry-failures-sql.js";

export type WriteDiagnostic =
  | {
      type: "telemetry.record_rejected";
      reason: "invalid_contract" | "missing_parent" | "constraint_failed";
    }
  | { type: "telemetry.write_failed"; reason: "invalid_batch_contract" }
  | { type: "telemetry.write_committed"; reason: null }
  | { type: "telemetry.write_recovered"; reason: "admission" | "write" };

const telemetryWriteDiagnostics = {
  "telemetry.record_rejected": [
    "A record failed validation or could not be linked.",
    ["record", "traceId", "recordId", "parentId", "issues"],
  ],
  "telemetry.write_failed": [
    "No usable telemetry batch could be committed.",
    ["failed_at_ms", "version"],
  ],
  "telemetry.write_committed": ["A telemetry batch committed.", []],
  "telemetry.write_recovered": [
    "A previously failed batch committed on replay.",
    ["failed_at_ms", "version"],
  ],
} as const satisfies Record<WriteDiagnostic["type"], readonly [string, readonly string[]]>;

const { traces, spans } = preparedTelemetryWrite.shape;
const { facts: _facts, ...eventColumns } = telemetryEvent.options[0].shape;
const failureFacts = new Set<string>(telemetryFailureFactFields);
const modelAccountReasons = Object.entries(modelAccountReconnectLabels)
  .map(([code, label]) => `${code} (${label})`)
  .join(", ");

export const telemetryCatalog = [
  [
    "table",
    "traces",
    "One row per run; join on trace_id. The telemetry feature is internal.",
    Object.keys(traces.element.shape),
  ],
  [
    "table",
    "spans",
    "Timed intervals within traces; join on trace_id and span_id.",
    Object.keys(spans.element.shape),
  ],
  [
    "table",
    "events",
    "Observations within traces; event entries describe facts_json keys.",
    [...Object.keys(eventColumns), "facts_json"],
  ],
  [
    "table",
    "failures",
    `HTTP, app, and host failures. Host reasons: ${hostFailureReasons.options.join(", ")}. HTTP model account reconnect reasons: ${modelAccountReasons}. Older rows can use model_account_reconnect_required. Sum count, not rows. Group test_traffic = 1 separately; NULL means unclassified. trace_id joins runs; request_id is a client alias. App Send failures use kind = 'send' and have no trace or request ID. Read the rejected HTTP input field with json_extract(facts_json, '$.field') and the app schema path with json_extract(facts_json, '$.schema_path'). For crash locations, extract $.file, $.line, and $.column from facts_json and group by all three.`,
    [
      ...new Set(
        protectedFailure.options.flatMap(({ shape }) =>
          Object.keys(shape).filter((field) => !failureFacts.has(field)),
        ),
      ),
      "facts_json",
    ],
  ],
  [
    "table",
    "telemetry_catalog",
    "Live query reference; fields_json lists columns for tables and facts_json keys for events.",
    ["kind", "name", "description", "fields_json"],
  ],
  ...telemetryEvent.options.map(
    ({ shape }) =>
      [
        "event",
        shape.type.value,
        shape.type.description ?? "",
        [
          ...Object.keys(shape.facts.shape),
          ...(shape.type.value === "turn.timing" ? ["turn_ordinal"] : []),
        ],
      ] as const,
  ),
  ...Object.entries(telemetryWriteDiagnostics).map(
    ([type, [description, fields]]) => ["event", type, description, fields] as const,
  ),
] as const;
