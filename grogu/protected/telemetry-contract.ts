import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { z } from "zod";
import {
  ProtectedBrowserFailureEvidenceSchema,
  ProtectedSdkIdentityFailureSchema,
  ProtectedToolFailureEvidenceSchema,
  ProtectedTurnIssueSchema,
  ProtectedToolValidationRuleSchema,
  WorkerStartupControlPhaseSchema,
  WorkerStartupOperationSchema,
  WorkerStartupTransportReasonSchema,
  WorkspaceOpenDiagnosticSchema,
  protectedWorkerStartFailureSchema,
  type ProtectedSdkIdentityFailure,
  type ProtectedWorkerStartFailure,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import {
  journalProjectionMismatches,
  workerCleanupFailureCodes,
} from "../../src/state/protected-run-details.js";
import {
  gmailReadAuthorityFailures,
  isConnectorReadStage,
  isGmailReadFailureCode,
  type ConnectorReadStage,
} from "../../src/state/protected-tool-telemetry.js";
import { protectedApiResponseReason, protectedFailure } from "./api-response-outcomes.js";
import { automationValidationCodes } from "./automations.js";
import {
  isMessagesWindowFailureCode,
  messagesWindowFailureFields,
  type MessagesWindowFailureCode,
} from "./main-connector-tools/contract.js";
import {
  nativeCompactionCounts,
  nativeWorkerFailureCodesSchema,
  sparkyContinuationBlockSchema,
  type NativeWorkerFailureCodes,
} from "./member-worker-contract.js";
import {
  journalPublishReasons,
  sdkFailureClasses,
  sdkFailureCodes,
} from "./native-diagnostic-codes.js";
import {
  nativeWarmMissMarks,
  nativeWarmOrigins,
  nativeWarmRetirementReasons,
} from "./native-warm-marks.js";
import {
  sparkyProviderErrorCodePattern,
  sparkyStreamProviderError,
} from "./reply-repeat-evidence.js";

const id = z.string().min(1);
const time = z.int().nonnegative();
const outcome = z.enum([
  "pending",
  "running",
  "interrupted",
  "complete",
  "failed",
  "stopped",
  "skipped",
  "refused",
]);
const telemetryTrace = z
  .strictObject({
    trace_id: id,
    request_id: id.nullable(),
    feature: id,
    trigger: id.nullable(),
    started_at_ms: time,
    ended_at_ms: time.nullable(),
    outcome,
  })
  .refine((row) => row.ended_at_ms === null || row.ended_at_ms >= row.started_at_ms, {
    path: ["ended_at_ms"],
    message: "Must not precede the start time",
  });
const telemetrySpan = z
  .strictObject({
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
  })
  .refine(
    (row) =>
      row.ended_at_ms === null ||
      row.started_at_ms === null ||
      row.ended_at_ms >= row.started_at_ms,
    { path: ["ended_at_ms"], message: "Must not precede the start time" },
  )
  .refine((row) => row.parent_span_id !== row.span_id, {
    path: ["parent_span_id"],
    message: "Must not reference itself",
  });
export const automationPushTtlSeconds = 86_400;
export const automationPushFacts = z.strictObject({
  provider: z.enum(["apple", "fcm", "other"]),
  accepted_at_ms: time.nullable(),
  worker_received_at_ms: time.nullable(),
  worker_shown_at_ms: time.nullable(),
  receipt_at_ms: time.nullable(),
  delivery_delay_ms: time.nullable(),
});
const eventIdentity = {
  event_id: id,
  trace_id: id,
  span_id: id.nullable(),
  at_ms: time,
  recorded_at_ms: time,
  source: id,
};
const issuePhase = z.enum(
  ProtectedTurnIssueSchema.properties.phase.anyOf.map(({ const: code }) => code),
);
const issueReason = z.enum(
  ProtectedTurnIssueSchema.properties.reason.anyOf.map(({ const: code }) => code),
);
const failureEvent = {
  ...eventIdentity,
  schema_version: z.literal(1),
  reason: issueReason,
  http_status: z.int().min(100).max(599).nullable(),
  facts: z.strictObject({
    duration_ms: time.nullable(),
  }),
} as const;
const turnFailureEvent = {
  ...failureEvent,
  reason: issueReason.or(z.literal("workspace_open_failed")),
  facts: failureEvent.facts.extend({
    workspace_open_diagnostic: z
      .custom<string>((value) => Value.Check(WorkspaceOpenDiagnosticSchema, value))
      .optional(),
  }),
};
const measuredMs = z.number().nonnegative().nullable();
export const automationLifecycleReason = z.string().regex(/^[a-z][a-z0-9_-]{0,127}$/u);
const automationDeliveryStage = z.enum([
  "result_publication",
  "inbox_write",
  "inbox_retry",
  "post_result",
]);
export const automationDeliveryReason = z.enum([
  "busy",
  "delivery_pending",
  "forbidden",
  "lifecycle_busy",
  "lifecycle_conflict",
  "lifecycle_result_missing",
  "member_inactive",
  "not_found",
  "quota_exceeded",
  "storage_full",
  "unavailable",
]);
const journalSaveMeasurements = {
  journal_bytes: z.int().nonnegative(),
  written_bytes: z.int().nonnegative(),
  staging: z
    .strictObject({
      elapsed_ms: time,
      worker_read_ms: time,
      chunk_write_ms: time,
      chunk_hash_ms: time,
      flush_ms: time,
      worker_bytes: z.int().nonnegative(),
      prior_format: z.enum(["none", "legacy", "chunked"]),
      shared_prefix: z.boolean(),
    })
    .optional(),
  seal_check_ms: time,
  stored_prefix_check_ms: time,
  record_read_ms: time,
  projection_ms: time,
  access_check_ms: time,
  text_differs: z
    .strictObject({
      saved_chars: z.int().nonnegative(),
      streamed_chars: z.int().nonnegative(),
      first_difference: z.int().nonnegative(),
    })
    .optional(),
};
const journalSuffixRefusalReasons = [
  "suffix_invalid_record",
  "suffix_duplicate_event",
  "suffix_prior_user_reference",
  "suffix_duplicate_user",
  "suffix_non_conversation_user",
  "suffix_invalid_user_text",
  "suffix_request_mismatch",
  "suffix_unmatched_steering",
  "suffix_prelude_event",
  "suffix_missing_user",
  "suffix_prior_image_reference",
] as const;
export type JournalSuffixRefusalReason = (typeof journalSuffixRefusalReasons)[number];
const journalSaveFacts = z.discriminatedUnion("verification", [
  z.strictObject({ ...journalSaveMeasurements, verification: z.literal("append") }),
  z.strictObject({
    ...journalSaveMeasurements,
    verification: z.literal("whole"),
    reason: z.enum([
      "first_message",
      "first_message_reply",
      "continuation",
      "no_prior_events",
      "events_did_not_grow",
      "prefix_changed",
      "not_record_boundary",
      "prefix_check_unavailable",
      "prior_projection_unavailable",
      ...journalSuffixRefusalReasons,
      "unsupported_suffix",
    ]),
  }),
]);
export type JournalSaveFacts = z.infer<typeof journalSaveFacts>;
const nativeWorkerTiming = z.strictObject({
  native_workspace_fifo_ms: time.optional(),
  native_workspace_open_ms: time.optional(),
  native_journal_restore_ms: time.optional(),
  native_worker_admission_ms: time.optional(),
  native_sdk_open_ms: time.optional(),
});
export type NativeWorkerTiming = z.infer<typeof nativeWorkerTiming>;
const turnTimingFacts = z.strictObject({
  ending: z.enum(["complete", "failed", "stopped", "refused"]),
  test_traffic: z.boolean().optional(),
  interruption_reason: z
    .enum([
      "member_stop",
      "release_interrupted",
      "runtime_shutdown",
      "access_lost",
      "access_check_failed",
      "unknown",
    ])
    .optional(),
  admission_ms: time.nullable(),
  provider_start_host_ms: time.nullable(),
  worker_queue_wait_ms: time.optional(),
  native_warm_lookup_ms: time.optional(),
  native_warm_claim_ms: time.optional(),
  ...nativeWorkerTiming.shape,
  first_model_output_ms: time.nullable(),
  first_output_attempt: z.int().positive().nullable(),
  first_visible_output_ms: time.nullable(),
  first_reasoning_host_ms: time.optional(),
  first_text_host_ms: time.optional(),
  first_reasoning_guest_ms: time.optional(),
  sdk_model_settings_ms: time.optional(),
  sdk_tool_binding_ms: time.optional(),
  first_text_guest_ms: time.optional(),
  last_text_to_done_ms: time.optional(),
  photo_original_bytes: z.int().positive().optional(),
  photo_model_bytes: z.int().positive().optional(),
  photo_prepare_ms: time.optional(),
  journal_bytes: z.int().nonnegative().optional(),
  journal_scratch_bytes: z.int().positive().optional(),
  journal_limit_bytes: z.int().positive().optional(),
  journal_scratch_refusal: z.enum(["guest_disk", "journal_limit"]).optional(),
  journal_publish_ms: time.optional(),
  journal_first_message_save: journalSaveFacts.optional(),
  journal_reply_save: journalSaveFacts.optional(),
  journal_reply_suffix_refusal: z.enum(journalSuffixRefusalReasons).optional(),
  turn_request_lookup_ms: time.optional(),
  journal_publish_to_result_ms: time.optional(),
  finish_artifact_scan_ms: time.optional(),
  outcome_save_ms: time.optional(),
  result_to_done_ms: time.optional(),
  completion_ms: time,
  session_mode: z.enum(["fresh", "reopened"]).nullable(),
  warm_outcome: z.enum(["hit", "join", "miss", "no_lookup"]),
  warm_miss_reason: z.enum([...nativeWarmMissMarks, "unrecorded"]).nullable(),
  warm_origin: z.enum(nativeWarmOrigins).optional(),
  warm_hint_timing: z.enum(["before_send", "after_send"]).optional(),
  warm_capacity_phase: z.enum(["pressure", "custody", "maintenance", "unrecorded"]).optional(),
});
export type TurnTimingFacts = z.infer<typeof turnTimingFacts>;

const workerStartCodes = Type.Union(
  protectedWorkerStartFailureSchema.anyOf.map((variant) =>
    Type.Object(
      {
        ...Type.Pick(variant, ["operation", "refusalReason", "errorClass"]).properties,
        controlPhase: Type.Optional(WorkerStartupControlPhaseSchema),
      },
      { additionalProperties: false },
    ),
  ),
);
type WorkerStartCodes = Pick<
  ProtectedWorkerStartFailure,
  "operation" | "refusalReason" | "errorClass"
> & {
  controlPhase?: Static<typeof WorkerStartupControlPhaseSchema>;
};
const sdkIdentityCodes = Type.Union(
  ProtectedSdkIdentityFailureSchema.anyOf.map((variant) =>
    Type.Pick(variant, ["kind", "bodyCode", "httpStatus"], { additionalProperties: false }),
  ),
);
type SdkIdentityCodes =
  | Pick<Extract<ProtectedSdkIdentityFailure, { kind: "http" }>, "kind" | "bodyCode" | "httpStatus">
  | Pick<Exclude<ProtectedSdkIdentityFailure, { kind: "http" }>, "kind">;
const sdkFailureCode = z.enum(sdkFailureCodes);
const isListedTurnErrorCode = (code: string) =>
  protectedApiResponseReason(code) !== undefined || sdkFailureCode.safeParse(code).success;
export function telemetryTurnErrorCode(code: string | undefined) {
  if (!code?.trim()) {
    return "reason_unavailable";
  }
  return isListedTurnErrorCode(code) ? code : "unlisted_code";
}
const turnErrorCode = z
  .string()
  .refine(
    (code) =>
      code === "reason_unavailable" || code === "unlisted_code" || isListedTurnErrorCode(code),
  );
const turnDiagnosticFacts = z.strictObject({
  timing_event_id: id,
  run_error_code: turnErrorCode.optional(),
  degraded: z.literal(true).optional(),
  worker_start: z
    .custom<WorkerStartCodes>((value) => Value.Check(workerStartCodes, value))
    .optional(),
  warm_worker_start: z
    .custom<WorkerStartCodes>((value) => Value.Check(workerStartCodes, value))
    .optional(),
  worker_cleanup: z.enum(workerCleanupFailureCodes).optional(),
  native_worker_failure: z
    .custom<NativeWorkerFailureCodes>((value) => Value.Check(nativeWorkerFailureCodesSchema, value))
    .optional(),
  sdk_failure: z
    .strictObject({
      code: sdkFailureCode,
      error_class: z.enum(sdkFailureClasses),
      http_status: z.int().min(400).max(599).optional(),
    })
    .optional(),
  sdk_identity: z
    .array(z.custom<SdkIdentityCodes>((value) => Value.Check(sdkIdentityCodes, value)))
    .max(2)
    .optional(),
  journal: z
    .strictObject({
      reason: z.enum([...Object.values(journalPublishReasons), "unknown"]),
      mismatch: z.enum(journalProjectionMismatches).optional(),
    })
    .optional(),
});
export type TurnDiagnosticFacts = Omit<z.infer<typeof turnDiagnosticFacts>, "timing_event_id">;

export const toolArgumentFacts = {
  argument_code: z.enum([
    ...ProtectedToolValidationRuleSchema.enum,
    ...Object.keys(messagesWindowFailureFields),
    ...automationValidationCodes,
    "invalid_arguments",
    "empty_object",
    "malformed_json",
  ]),
  argument_field: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u)
    .optional(),
  argument_count: z.int().min(2).optional(),
  argument_location: z
    .string()
    .max(255)
    .regex(/^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/u)
    .optional(),
};
export type ToolArgumentFacts = z.infer<z.ZodObject<typeof toolArgumentFacts>>;

const messagesReadFacts = {
  messages_mode: z.enum(["list", "search"]).optional(),
  messages_explicit_dates: z.boolean().optional(),
  messages_truncated: z.boolean().optional(),
};
export type MessagesReadFacts = z.infer<z.ZodObject<typeof messagesReadFacts>>;

const messagesReadPhaseFacts = {
  messages_queue_ms: time.optional(),
  messages_admission_ms: time.optional(),
  messages_sudo_admit_ms: time.optional(),
  messages_registration_ms: time.optional(),
  messages_sudo_status_ms: z.array(time).optional(),
  messages_ready_ms: time.optional(),
  messages_ready_retries: time.optional(),
  messages_rpc_ms: time.optional(),
  messages_retirement_ms: time.optional(),
};
export type MessagesReadPhase = keyof typeof messagesReadPhaseFacts;
const chatSearchFacts = z.object({
  stale_checks_ms: time,
  stale_chats: time,
  refresh_read_ms: time,
  refresh_write_ms: time,
  rank_ms: time,
  match_read_ms: time,
  snippets_ms: time,
  index_write_failures: time,
  index_write_failure: z
    .enum([
      "sqlite_integer_range",
      "snapshot_save_failed",
      "timeout",
      "unavailable",
      "overloaded",
      "failed",
      "unexpected",
    ])
    .optional(),
});
export type ChatSearchFacts = z.infer<typeof chatSearchFacts>;
const toolOutcome = z.enum([
  "ok",
  "empty",
  "truncated",
  "refused",
  "failed",
  "interrupted",
  "unknown",
]);
export type ToolOutcome = z.infer<typeof toolOutcome>;
const browserFailure = ProtectedBrowserFailureEvidenceSchema.properties;

const journalPageFallbackReason = z.enum([
  "whole_chat_contract",
  "legacy_storage",
  "index_rebuild",
  "unsupported_history",
]);
export type JournalPageFallbackReason = z.infer<typeof journalPageFallbackReason>;

export const telemetryEvent = z.discriminatedUnion("type", [
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("journal.page_fallback")
      .describe("A chat page could not use its journal index."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: journalPageFallbackReason,
    http_status: z.null(),
    facts: z.strictObject({}),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("journal.integrity_failed").describe("A saved journal failed verification."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.literal("journal_damaged"),
    http_status: z.literal(500),
    facts: z.strictObject({ chat_id: z.uuid() }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("chat.run_stream")
      .describe(
        "One admitted reply stream join. Counts, catch-up size and timing, and why the reader ended. Contains no member or run identifiers.",
      ),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.enum(["done", "error", "disconnected", "slow_reader", "access_lost"]),
    http_status: z.null(),
    facts: z.strictObject({
      count: z.literal(1),
      catchup_bytes: time,
      first_catchup_byte_ms: time.nullable(),
      test_traffic: z.boolean(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("worker.memory")
      .describe(
        "Guest memory and workspace counts, balloon target, and Mac free memory. Sampled at guest boot and about every five minutes. Contains no member identifiers.",
      ),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.null(),
    http_status: z.null(),
    facts: z.strictObject({
      boot: z.boolean(),
      anonymous_bytes: time,
      kernel_bytes: time,
      pressure_some_basis_points: time.max(10_000),
      pressure_full_basis_points: time.max(10_000),
      oom_kills_since_boot: time,
      sample_series_id: z.uuid().describe("Random ID shared by samples from the same guest boot."),
      open_workspaces: time,
      idle_workspaces: time,
      balloon_target_bytes: time.nullable(),
      host_free_bytes: time.nullable(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("report.failure")
      .describe(
        "A report was submitted about a failed or disconnected Send. No report text or chat content is recorded.",
      ),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.null(),
    http_status: z.int().min(400).max(599).nullable(),
    facts: z.strictObject({
      outcome: z.enum(["failed", "refused", "stopped", "unknown"]),
      error_code: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,99}$/u)
        .nullable(),
      attempt_at_ms: time.nullable(),
      attempt_trace_id: id.nullable(),
      model: z
        .string()
        .regex(/^[A-Za-z0-9._:/-]{1,128}$/u)
        .nullable(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("worker.warm_retired").describe("A warm worker was retired."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.enum(nativeWarmRetirementReasons),
    http_status: z.null(),
    facts: z.strictObject({
      scope: z.enum(["draft", "saved_chat"]).optional(),
      warm_origin: z.enum(nativeWarmOrigins).optional(),
      replacement_origin: z.enum(nativeWarmOrigins).optional(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("worker.native_exchange_failed")
      .describe("A native exchange failed during worker admission, SDK open, or session work."),
    schema_version: z.literal(1),
    phase: z.enum(["admission", "sdk-open", "session"]),
    reason: z.null(),
    http_status: z.null(),
    facts: z.strictObject({
      failure: z.custom<ProtectedWorkerStartFailure>(
        (value) =>
          Value.Check(protectedWorkerStartFailureSchema, value) &&
          value.operation === "native.exchange" &&
          value.refusalReason !== "unknown",
      ),
      warm_origin: z.enum(nativeWarmOrigins).optional(),
      preparation: nativeWorkerTiming.optional(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("turn.timing")
      .describe(
        "Host, guest streaming, and finish timing, test traffic, and warm worker facts. journal_first_message_save and journal_reply_save report journal_bytes, written_bytes (staged plaintext, including retries), verification (append or whole, with a fixed reason for whole), seal_check_ms, stored_prefix_check_ms, record_read_ms, projection_ms, access_check_ms, and text_differs (both lengths and the first differing position) when the saved reply text is not the text the guest streamed. If the full projection rejects the save, journal_reply_suffix_refusal still records why append verification was refused. Suffix reasons distinguish invalid records, ID collisions, prior message references, user or request mismatches, and a missing or unrecognized turn boundary. The optional staging object reports elapsed_ms, worker_read_ms, chunk_write_ms, chunk_hash_ms, flush_ms, worker_bytes, prior_format (none, legacy, or chunked), and shared_prefix (the prior chunk map and worker seal match).",
      ),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.null(),
    http_status: z.null(),
    facts: turnTimingFacts,
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("turn.diagnostics")
      .describe(
        `Additional bounded failure evidence for a turn. worker_start and warm_worker_start name the startup stage by operation (${WorkerStartupOperationSchema.anyOf.map((op) => op.const).join(", ")}) and refusalReason. A prior workspace close can block startup with workspace-scratch-retained or workspace-close-unconfirmed. Transport refusals include ${WorkerStartupTransportReasonSchema.anyOf.map((reason) => reason.const).join(", ")}. Control timeouts include controlPhase (${WorkerStartupControlPhaseSchema.anyOf.map((phase) => phase.const).join(", ")}).`,
      ),
    schema_version: z.literal(1),
    phase: issuePhase.nullable(),
    reason: issueReason.nullable(),
    http_status: z.int().min(100).max(599).nullable(),
    facts: turnDiagnosticFacts,
  }),
  z.strictObject({
    ...failureEvent,
    type: z.literal("model.failed").describe("A model failed during a run."),
    phase: issuePhase,
  }),
  z.strictObject({
    ...turnFailureEvent,
    type: z.literal("send.failed").describe("A submitted chat turn failed."),
    phase: issuePhase,
  }),
  z.strictObject({
    ...turnFailureEvent,
    type: z.literal("automation.turn_failed").describe("An automation or Research turn failed."),
    phase: issuePhase,
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("automation.lifecycle")
      .describe(
        "An automation or Research run changed state. The pending event for a new run records automation_id.",
      ),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: automationLifecycleReason.nullable(),
    http_status: z.null(),
    facts: z.strictObject({
      outcome,
      automation_id: z.uuid().optional(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("automation.delivery").describe("An automation delivery stage or failure."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: automationDeliveryReason.or(z.literal("reason_unavailable")).nullable(),
    http_status: z.null(),
    facts: z.strictObject({ stage: automationDeliveryStage }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("automation.push")
      .describe("A push attempt and any provider and worker acknowledgments."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.null(),
    http_status: z.null(),
    facts: automationPushFacts,
  }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("sdk.compaction").describe("One observed SDK compaction and its outcome."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.null(),
    http_status: z.null(),
    facts: z.strictObject({
      execution: z.enum(["background", "blocking"]),
      outcome: z.enum(["running", "completed", "failed", "cancelled"]),
      started_at_ms: time,
      ended_at_ms: time.optional(),
      duration_ms: time.optional(),
      counts: z.custom<Static<typeof nativeCompactionCounts>>((value) =>
        Value.Check(nativeCompactionCounts, value),
      ),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("turn.steering").describe("One accepted addition to an interactive reply."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.null(),
    http_status: z.null(),
    facts: z.strictObject({
      outcome: z.enum(["taken", "withdrawn", "deferred", "unsent"]),
      taken_after_ms: time.nullable(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z.literal("model.attempt").describe("A model choice, attempt, or skipped fallback."),
    schema_version: z.literal(1),
    phase: issuePhase.nullable(),
    reason: issueReason.or(z.enum(["cached_outage", "fallback_not_started"])).nullable(),
    http_status: z.int().min(100).max(599).nullable(),
    facts: z.strictObject({
      timing_event_id: id,
      decision_order: z.int().positive(),
      attempt_number: z.int().positive().nullable(),
      kind: z.enum(["primary", "fallback", "continuation"]),
      provider: id,
      model: id,
      report_status: z.enum(["reported", "unreported", "skipped"]),
      outcome: z.enum(["completed", "failed", "cancelled"]).nullable(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("model.request")
      .describe(
        "A host or guest model request observation; select an observation source before counting requests.",
      ),
    schema_version: z.literal(1),
    phase: issuePhase.nullable(),
    reason: issueReason.nullable(),
    http_status: z.int().min(100).max(599).nullable(),
    facts: z.strictObject({
      request_id: id.nullable(),
      attempt_id: id.optional(),
      observation: z
        .enum(["attempt_summary", "guest_model_call", "host_sparky_stream_error"])
        .optional(),
      wire_link: z.literal("unavailable").optional(),
      sparky_continuation_blocked: z.enum(sparkyContinuationBlockSchema.enum).optional(),
      failure_kind: z.enum(["api", "transport", "unreported"]).optional(),
      termination: z.literal(sparkyStreamProviderError).optional(),
      provider_error_code: z.string().regex(sparkyProviderErrorCodePattern).optional(),
      provider: id.nullable(),
      model: id.nullable(),
      outcome: id.nullable(),
      work_class: id.nullable(),
      usage_source: id.nullable(),
      duration_ms: measuredMs,
      queue_ms: measuredMs,
      headers_ms: measuredMs,
      first_byte_ms: measuredMs,
      first_output_ms: measuredMs,
      first_text_ms: measuredMs,
      first_reasoning_ms: measuredMs,
      input_tokens: time.nullable(),
      output_tokens: time.nullable(),
      cache_read_tokens: time.nullable(),
      cache_write_tokens: time.nullable(),
      reasoning_tokens: time.nullable(),
      output_limit_stops: time.nullable(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("tool.call")
      .describe(
        `Host-observed tool operation and outcome. notification_notify records an accepted notification decision, not delivery. dispatch_wait_ms measures observed tool start to host dispatch; messages_queue_ms measures the Messages connector lease wait. browser_timing holds browser admission, cold startup wait, and dispatched Playwright call time in ms. browser_timing.script holds navigation_ms, sleep_ms, wait_ms, read_ms, screenshot_ms, and peak tab_count. Gmail read authority failures in host_failure_code: ${gmailReadAuthorityFailures.map((reason) => `gmail-read-${reason}`).join(", ")}.`,
      ),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: id.nullable(),
    http_status: z.int().min(100).max(599).nullable(),
    facts: z.strictObject({
      tool: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u),
      status: z.enum(["done", "failed", "interrupted"]),
      outcome: toolOutcome.optional(),
      notification_notify: z.boolean().optional(),
      exit_code: z.int().min(0).max(255).optional(),
      attempt_id: id.optional(),
      action: z
        .string()
        .regex(/^[a-z_]{1,40}$/u)
        .optional(),
      cause_code: z
        .union([
          z.literal("unmapped_failure"),
          z.custom<MessagesWindowFailureCode>(isMessagesWindowFailureCode),
          z.custom<ConnectorReadStage>(isConnectorReadStage),
          z.custom<string>(isGmailReadFailureCode),
        ])
        .optional(),
      duration_ms: time,
      earlier_identical_calls: time.nullable().optional(),
      dispatch_wait_ms: time.optional(),
      ...messagesReadPhaseFacts,
      chat_search: chatSearchFacts.optional(),
      browser_timing: z
        .strictObject({
          admit_wait_ms: time,
          startup_wait_ms: time.optional(),
          backend_ms: time.optional(),
          script: z
            .strictObject({
              navigation_ms: time,
              sleep_ms: time,
              wait_ms: time,
              read_ms: time,
              screenshot_ms: time,
              tab_count: time,
            })
            .optional(),
        })
        .optional(),
      input_bytes: time.nullable(),
      output_bytes: time.nullable(),
      full_output_bytes: time.nullable(),
      requested_limit: time.nullable(),
      returned_count: time.nullable(),
      failure_stage: z.enum(["host", "sdk"]).nullable(),
      fetch_outcome: id.nullable(),
      native_fetch_failure_code: id.nullable(),
      post_failure_code: id.nullable(),
      research_failure_code: id.nullable(),
      operation: z
        .string()
        .regex(/^[A-Za-z0-9_.:-]{1,128}$/u)
        .optional(),
      host_error_class: z
        .string()
        .refine((value) =>
          Value.Check(ProtectedToolFailureEvidenceSchema.properties.errorClass, value),
        )
        .optional(),
      host_failure_code: z
        .string()
        .regex(/^[A-Za-z0-9_.:-]{1,128}$/u)
        .optional(),
      host_failure_frame: z
        .string()
        .regex(/^[a-z-]+\.[cm]?[jt]s:\d{1,6}$/u)
        .optional(),
      argument_code: toolArgumentFacts.argument_code.optional(),
      argument_field: toolArgumentFacts.argument_field,
      argument_count: toolArgumentFacts.argument_count,
      argument_location: toolArgumentFacts.argument_location,
      ...messagesReadFacts,
      browser_stage: z.enum(browserFailure.stage.anyOf.map(({ const: code }) => code)).optional(),
      browser_cause: z.enum(browserFailure.cause.anyOf.map(({ const: code }) => code)).optional(),
      browser_rpc_phase: z
        .enum(browserFailure.rpcPhase.anyOf.map(({ const: code }) => code))
        .optional(),
      browser_error_class: z
        .enum(browserFailure.errorClass.anyOf.map(({ const: code }) => code))
        .optional(),
    }),
  }),
  z.strictObject({
    ...eventIdentity,
    type: z
      .literal("tool.capture_incomplete")
      .describe("The worker reported a gap in tool-call evidence."),
    schema_version: z.literal(1),
    phase: z.null(),
    reason: z.literal("upstream_truncation"),
    http_status: z.null(),
    facts: z.strictObject({}),
  }),
]);

export type ModelAttemptEvent = Extract<z.infer<typeof telemetryEvent>, { type: "model.attempt" }>;
export type SdkCompactionEvent = Extract<
  z.infer<typeof telemetryEvent>,
  { type: "sdk.compaction" }
>;
export type ModelRequestEvent = Extract<z.infer<typeof telemetryEvent>, { type: "model.request" }>;

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const fieldName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,47}$/u);
const rejection = z.strictObject({
  record: z.enum(["batch", "trace", "span", "event", "failure"]),
  traceId: identifier.optional(),
  recordId: identifier.optional(),
  parentId: identifier.optional(),
  issues: z.array(
    z.strictObject({
      code: fieldName,
      path: z.array(z.union([fieldName, z.int().nonnegative()])),
      keys: z.array(fieldName).optional(),
    }),
  ),
});
export type TelemetryRejection = z.infer<typeof rejection>;
export const preparedTelemetryWrite = z.strictObject({
  traces: z.array(telemetryTrace),
  spans: z.array(telemetrySpan),
  events: z.array(telemetryEvent),
  failures: z.array(protectedFailure).default([]),
  rejections: z.array(rejection),
});
export type TelemetryWrite = Omit<z.input<typeof preparedTelemetryWrite>, "rejections">;

const rowFields = {
  trace: "trace_id",
  span: "span_id",
  event: "event_id",
  failure: "failure_id",
} as const;
const objectShape = z.looseObject({});
const list = z.array(z.unknown());

function isFieldName(key: PropertyKey): key is string {
  return fieldName.safeParse(key).success;
}

export function telemetryRejection(
  kind: TelemetryRejection["record"],
  input: unknown,
  issues: TelemetryRejection["issues"],
  parentId?: string,
): TelemetryRejection {
  if (kind === "batch") {
    return { record: kind, issues };
  }
  const parsed = objectShape.safeParse(input);
  const field = rowFields[kind];
  return {
    record: kind,
    traceId: identifier.safeParse(parsed.data?.trace_id).data,
    recordId: identifier.safeParse(parsed.data?.[field]).data,
    parentId: identifier.safeParse(parentId).data,
    issues,
  };
}

function issueFacts(issues: readonly z.core.$ZodIssue[]): TelemetryRejection["issues"] {
  return issues.map((issue) => ({
    code: issue.code,
    path: issue.path.map((part) =>
      typeof part === "number" || isFieldName(part) ? part : "_unknown",
    ),
    ...(issue.code === "unrecognized_keys" && { keys: issue.keys.filter(isFieldName) }),
  }));
}

export function prepareTelemetryWrite(input: unknown): z.infer<typeof preparedTelemetryWrite> {
  const envelope = objectShape.safeParse(input);
  const rejections: TelemetryRejection[] = [];
  function collect<T>(
    key: keyof TelemetryWrite,
    kind: TelemetryRejection["record"],
    schema: z.ZodType<T>,
  ): T[] {
    const records = list.safeParse(envelope.data?.[key]);
    if (!records.success) {
      if (key === "failures" && !Object.hasOwn(envelope.data ?? {}, key)) {
        return [];
      }
      rejections.push(telemetryRejection("batch", input, [{ code: "invalid_type", path: [key] }]));
      return [];
    }
    const valid: T[] = [];
    for (const raw of records.data) {
      const parsed = schema.safeParse(raw);
      if (parsed.success) {
        valid.push(parsed.data);
      } else {
        rejections.push(telemetryRejection(kind, raw, issueFacts(parsed.error.issues)));
      }
    }
    return valid;
  }
  const unknownKeys = Object.keys(envelope.data ?? {}).filter(
    (key) => key !== "traces" && key !== "spans" && key !== "events" && key !== "failures",
  );
  if (unknownKeys.length) {
    rejections.push(
      telemetryRejection("batch", input, [
        {
          code: "unrecognized_keys",
          path: [],
          keys: unknownKeys.filter(isFieldName),
        },
      ]),
    );
  }
  return {
    traces: collect("traces", "trace", telemetryTrace),
    spans: collect("spans", "span", telemetrySpan),
    events: collect("events", "event", telemetryEvent),
    failures: collect("failures", "failure", protectedFailure),
    rejections,
  };
}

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

export const telemetryDatabaseName = "telemetry.sqlite";
export const telemetrySchemaVersion = 4;
export const protectedTelemetryRetentionMs = 90 * 86_400_000;
const automationPushUpdate = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("accepted"), eventId: id, acceptedAtMs: time }),
  z.strictObject({
    kind: z.literal("shown"),
    eventId: id,
    receivedAtMs: time,
    shownAtMs: time,
    receiptAtMs: time,
  }),
]);
export type AutomationPushUpdate = z.infer<typeof automationPushUpdate>;
export const telemetryWorkerCommand = z.union([
  telemetryWorkerWrite,
  z.strictObject({ pruneBeforeMs: time, hostStartedAtMs: time }),
  z.strictObject({ pushUpdate: automationPushUpdate }),
]);
export type TelemetryWorkerCommand = z.infer<typeof telemetryWorkerCommand>;

export type TelemetryWriteResult = "committed" | "rejected" | "push_event_not_found";
