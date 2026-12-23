import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  NativeSparkyGuestCloseSchema,
  ProtectedModelCallTimingsSchema,
  ProtectedSdkIdentityFailureSchema,
  sparkyGuestCloseLimit,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";

export const protectedHealthRunLimit = 250;

export const journalProjectionMismatches = [
  "history",
  "user",
  "reply",
  "terminal_text",
  "tail",
  "attachments",
] as const;
export const workerCleanupFailureCodes = [
  "workspace_close_unconfirmed",
  "workspace_scratch_retained",
  "worker_not_ready",
  "connection_lost",
  "control_timeout",
  "retirement_unconfirmed",
] as const;
export const journalHistoryMismatchField = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" });
const journalHistoryMismatchRole = Type.Enum(["user", "assistant", "other", "missing"] as const);
// Content-free position of a history mismatch; never message values.
export const journalHistoryMismatchSchema = Type.Object(
  {
    beforeCount: Type.Integer({ minimum: 0 }),
    projectedCount: Type.Integer({ minimum: 0 }),
    firstDiff: Type.Integer({ minimum: 0 }),
    beforeRole: journalHistoryMismatchRole,
    projectedRole: journalHistoryMismatchRole,
    fields: Type.Array(journalHistoryMismatchField, { maxItems: 16 }),
  },
  { additionalProperties: false },
);
export type JournalHistoryMismatch = Static<typeof journalHistoryMismatchSchema>;

const journalAttachmentCount = Type.Integer({ minimum: 0, maximum: 100 });
export const journalCheckpointAttachmentShapeSchema = Type.Object(
  {
    expected: journalAttachmentCount,
    entries: journalAttachmentCount,
    references: journalAttachmentCount,
    projected: journalAttachmentCount,
    rejected: Type.Optional(
      Type.Enum([
        "event_id",
        "entry_type",
        "asset_id",
        "asset_missing",
        "asset_inline",
        "asset_too_large",
        "asset_unavailable",
        "asset_unsupported_format",
        "mime",
        "size",
      ]),
    ),
  },
  { additionalProperties: false },
);
export type JournalCheckpointAttachmentShape = Static<
  typeof journalCheckpointAttachmentShapeSchema
>;

export const protectedRunDetailsSchema = Type.Object(
  {
    conversation: Type.Optional(Type.Enum(["main", "side-chat"])),
    landmarks: Type.Optional(
      Type.Record(
        Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" }),
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        { maxProperties: 160 },
      ),
    ),
    sdkIdentityFailures: Type.Optional(
      Type.Array(ProtectedSdkIdentityFailureSchema, { minItems: 1, maxItems: 2 }),
    ),
    modelCalls: Type.Optional(ProtectedModelCallTimingsSchema),
    sparkyGuestCloses: Type.Optional(
      Type.Object(
        {
          requests: Type.Array(NativeSparkyGuestCloseSchema, {
            minItems: 1,
            maxItems: sparkyGuestCloseLimit,
          }),
          dropped: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        },
        { additionalProperties: false },
      ),
    ),
    // Last model call's prompt; summed run input tokens count every call.
    contextTokens: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    workerCleanupFailure: Type.Optional(Type.Enum(workerCleanupFailureCodes)),
    // The automation attempt that wrote this row; a resumed run's later attempt replaces it.
    attempt: Type.Optional(
      Type.Object(
        {
          startedAtMs: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
          resumedFrom: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" })),
        },
        { additionalProperties: false },
      ),
    ),
    journalFailure: Type.Optional(
      Type.Object(
        {
          phase: Type.Literal("journal_publish"),
          reason: Type.String({ pattern: "^[a-z_]{1,40}$" }),
          mismatch: Type.Optional(Type.Enum(journalProjectionMismatches)),
          history: Type.Optional(journalHistoryMismatchSchema),
          checkpointAttachments: Type.Optional(journalCheckpointAttachmentShapeSchema),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ProtectedRunDetails = Static<typeof protectedRunDetailsSchema>;
export const isProtectedRunDetails = (value: unknown): value is ProtectedRunDetails =>
  Value.Check(protectedRunDetailsSchema, value);

export function projectProtectedRunDetails(parsed: unknown): ProtectedRunDetails | undefined {
  // Future optional details must not hide a run from Health or leak through older readers.
  const value =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.fromEntries(
          Object.entries(parsed).filter(([key]) =>
            Object.hasOwn(protectedRunDetailsSchema.properties, key),
          ),
        )
      : parsed;
  return isProtectedRunDetails(value) ? value : undefined;
}

export function parseProtectedRunDetails(raw: string | null): ProtectedRunDetails | undefined {
  if (raw === null) {
    return undefined;
  }
  const details = projectProtectedRunDetails(JSON.parse(raw));
  if (!details) {
    throw new Error("Stored protected run details are invalid.");
  }
  return details;
}

// Most specific miss mark wins, e.g. nativeHotMissNoLeaseCapacity over nativeHotMissNoLease.
export function protectedWorkerOutcome(landmarks: Record<string, number> | undefined) {
  if (landmarks?.nativeHotLookupStarted === undefined) {
    // Background runs, and Sends that cannot use a spare, open a worker without a warm lookup.
    return landmarks?.nativePromptReady === undefined ? "none" : "cold:NoLookup";
  }
  if (landmarks.nativeHotClaimed !== undefined) {
    return landmarks.nativeHotLookupPending === undefined ? "claimed" : "joined";
  }
  const miss = Object.keys(landmarks)
    .filter((mark) => mark.startsWith("nativeHotMiss"))
    .toSorted((a, b) => b.length - a.length)[0];
  return miss ? `cold:${miss.slice("nativeHotMiss".length)}` : "cold:Unrecorded";
}

const between = (start: number | undefined, end: number | undefined) =>
  start === undefined || end === undefined || end < start ? null : end - start;

/** Run facts derived from stored run details JSON for telemetry and Health. */
export function storedRunFacts(raw: string | null) {
  const { contextTokens, landmarks } = raw
    ? (projectProtectedRunDetails(JSON.parse(raw)) ?? {})
    : {};
  const worker = protectedWorkerOutcome(landmarks);
  return {
    // Summed inputTokens counts every model call; this is the last call's prompt size.
    contextTokens: contextTokens ?? null,
    worker: landmarks ? worker : null,
    queueWaitMs:
      worker === "none"
        ? null
        : between(
            landmarks?.nativeHotLookupStarted ?? landmarks?.nativePromptReady,
            landmarks?.nativeHotClaimed ?? landmarks?.nativeWorkerReady,
          ),
    deliveryMs: between(landmarks?.replyLastDelta, landmarks?.doneSent),
  };
}
