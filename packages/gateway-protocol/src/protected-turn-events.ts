import { Type, type Static, type TObject } from "typebox";
import { id, node } from "./protected-fields.js";
import { ProtectedDelegatedModelLimitErrorFields } from "./protected-model-accounts.js";
import { ProtectedTurnDiagnosticsSchema } from "./protected-turn-diagnostics.js";

const turnEventSequence = Type.Optional(
  Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
type SequencedEvents<T extends TObject[]> = {
  [K in keyof T]: TObject<T[K]["properties"] & { seq: typeof turnEventSequence }>;
};
export function sequenceTurnEvents<T extends TObject[]>(...events: T): SequencedEvents<T> {
  const sequenced = events.map((event) => node({ ...event.properties, seq: turnEventSequence }));
  // SAFETY: Each output at index K keeps variant K's properties and adds seq.
  return sequenced as SequencedEvents<T>;
}

const errorFields = { code: Type.String(), message: Type.String() };
const delegatedLimitFields = {
  ...errorFields,
  code: Type.Literal("delegated_limit_reached"),
  ...ProtectedDelegatedModelLimitErrorFields,
};
const diagnostics = Type.Optional(ProtectedTurnDiagnosticsSchema);
export const ProtectedErrorSchema = node({
  error: Type.Union([
    node({ ...errorFields, diagnostics }),
    node({ ...delegatedLimitFields, diagnostics }),
  ]),
});
const errorEvent = {
  type: Type.Literal("error"),
  diagnostics,
};
export const ProtectedTurnErrorEventSchema = Type.Union([
  node({ ...errorEvent, ...errorFields }),
  node({ ...errorEvent, ...delegatedLimitFields }),
]);
export const ProtectedWidgetDraftEventSchema = node({
  type: Type.Literal("widget-draft"),
  id,
  title: Type.Optional(Type.String({ maxLength: 200 })),
  html: Type.Optional(Type.String({ maxLength: 262144 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 262144 })),
  receivedChars: Type.Integer({ minimum: 0 }),
  unavailable: Type.Optional(
    Type.Union([
      Type.Literal("limit"),
      Type.Literal("gap"),
      Type.Literal("unsupported"),
      Type.Literal("invalid"),
    ]),
  ),
});

// Observed provider-load states only; Sparky exposes no queue position or prefill progress.
export const ProtectedTurnProgressEventSchema = Type.Union([
  node({
    type: Type.Literal("progress"),
    phase: Type.Literal("waiting"),
    elapsedMs: Type.Integer({ minimum: 0 }),
  }),
  node({
    type: Type.Literal("progress"),
    phase: Type.Literal("retrying"),
    reason: Type.Union([Type.Literal("busy"), Type.Literal("unavailable")]),
    attempt: Type.Integer({ minimum: 2 }),
    maxAttempts: Type.Integer({ minimum: 2 }),
    retryInMs: Type.Integer({ minimum: 0 }),
  }),
  node({
    type: Type.Literal("progress"),
    phase: Type.Union([
      Type.Literal("compacting"),
      Type.Literal("saving-memory"),
      Type.Literal("responding"),
    ]),
  }),
]);
export type ProtectedTurnProgressEvent = Static<typeof ProtectedTurnProgressEventSchema>;
