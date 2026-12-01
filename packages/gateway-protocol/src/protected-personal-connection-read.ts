import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node } from "./protected-fields.js";

export const PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY =
  "personal-connection-read-approval-v1";
export const PROTECTED_FOREGROUND_CALENDAR_LIST_CAPABILITY = "foreground-calendar-list-v1";

export const ProtectedPersonalConnectionReadSchema = node({
  connectionId: id,
  tool: id,
  arguments: Type.Record(Type.String(), Type.Unknown()),
});
export type ProtectedPersonalConnectionRead = Static<typeof ProtectedPersonalConnectionReadSchema>;

export const ProtectedPersonalConnectionReadApprovalSchema = node({
  id,
  expiresAt: Type.Integer({ minimum: 0 }),
  provider: Type.Union([Type.Literal("seaglass"), Type.Literal("calendar")]),
  operation: ProtectedPersonalConnectionReadSchema,
});
export type ProtectedPersonalConnectionReadApproval = Static<
  typeof ProtectedPersonalConnectionReadApprovalSchema
>;

export const ProtectedPersonalConnectionReadAnswerSchema = node({
  id,
  decision: Type.Union([Type.Literal("allow_once"), Type.Literal("deny")]),
});
export type ProtectedPersonalConnectionReadAnswer = Static<
  typeof ProtectedPersonalConnectionReadAnswerSchema
>;
export const isProtectedPersonalConnectionRead = (
  value: unknown,
): value is ProtectedPersonalConnectionRead =>
  Value.Check(ProtectedPersonalConnectionReadSchema, value);
export const isProtectedPersonalConnectionReadAnswer = (
  value: unknown,
): value is ProtectedPersonalConnectionReadAnswer =>
  Value.Check(ProtectedPersonalConnectionReadAnswerSchema, value);

const calendarInstant = Type.String({
  pattern:
    "^[0-9]{4}-(0[1-9]|1[0-2])-([0-2][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]{1,3})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$",
});
export const ProtectedCalendarEventListFields = {
  start: calendarInstant,
  end: calendarInstant,
  limit: Type.Integer({ minimum: 1, maximum: 100, default: 50 }),
};
export const ProtectedForegroundCalendarListInputSchema = node({
  calendarId: id,
  ...ProtectedCalendarEventListFields,
});
export type ProtectedForegroundCalendarListInput = Static<
  typeof ProtectedForegroundCalendarListInputSchema
>;
export const ProtectedForegroundCalendarListApprovalSchema = node({
  id,
  expiresAt: ProtectedPersonalConnectionReadApprovalSchema.properties.expiresAt,
  operation: node({
    kind: Type.Literal("calendar_events"),
    ...ProtectedForegroundCalendarListInputSchema.properties,
  }),
});
export type ProtectedForegroundCalendarListApproval = Static<
  typeof ProtectedForegroundCalendarListApprovalSchema
>;
export const isProtectedForegroundCalendarListInput = (
  value: unknown,
): value is ProtectedForegroundCalendarListInput =>
  Value.Check(ProtectedForegroundCalendarListInputSchema, value);
