import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const protectedHealthRunLimit = 250;

export const journalProjectionMismatches = [
  "history",
  "user",
  "reply",
  "terminal_text",
  "tail",
  "attachments",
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
const journalAttachmentRejections = ["event_id", "entry_type", "asset_id", "mime", "size"] as const;
export const journalCheckpointAttachmentShapeSchema = Type.Object(
  {
    expected: journalAttachmentCount,
    entries: journalAttachmentCount,
    references: journalAttachmentCount,
    projected: journalAttachmentCount,
    rejected: Type.Optional(Type.Enum(journalAttachmentRejections)),
  },
  { additionalProperties: false },
);
export const journalCheckpointAttachmentTimingShapeSchema = Type.Object(
  {
    ...journalCheckpointAttachmentShapeSchema.properties,
    rejected: Type.Optional(
      Type.Enum([
        ...journalAttachmentRejections,
        "asset_missing",
        "asset_inline",
        "asset_too_large",
        "asset_unavailable",
        "asset_unsupported_format",
      ]),
    ),
  },
  { additionalProperties: false },
);
export type JournalCheckpointAttachmentTimingShape = Static<
  typeof journalCheckpointAttachmentTimingShapeSchema
>;

const schema = Type.Object(
  {
    conversation: Type.Optional(Type.Enum(["main", "side-chat"])),
    landmarks: Type.Optional(
      Type.Record(
        Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" }),
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        { maxProperties: 160 },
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
export type ProtectedRunDetails = Static<typeof schema>;
export const isProtectedRunDetails = (value: unknown): value is ProtectedRunDetails =>
  Value.Check(schema, value);

export function parseProtectedRunDetails(raw: string | null): ProtectedRunDetails | undefined {
  if (raw === null) {
    return undefined;
  }
  const value: unknown = JSON.parse(raw);
  if (!isProtectedRunDetails(value)) {
    throw new Error("Stored protected run details are invalid.");
  }
  return value;
}
