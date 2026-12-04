import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node } from "./protected-fields.js";

export const PROTECTED_PERSONAL_CONNECTIONS_SETTINGS_CAPABILITY =
  "personal-connections-settings-v1";
export const ProtectedPersonalConnectionsSettingsSchema = node({
  enabled: Type.Boolean(),
  mainPrivacyConfirmationRequired: Type.Boolean(),
});
export type ProtectedPersonalConnectionsSettings = Static<
  typeof ProtectedPersonalConnectionsSettingsSchema
>;
export const isProtectedPersonalConnectionsSettings = (
  value: unknown,
): value is ProtectedPersonalConnectionsSettings =>
  Value.Check(ProtectedPersonalConnectionsSettingsSchema, value);

export const ProtectedPersonalConnectionsSettingsUpdateSchema = Type.Union([
  node({ enabled: Type.Literal(false) }),
  node({ enabled: Type.Literal(true), confirmMainPrivate: Type.Literal(true) }),
  node({ enabled: Type.Literal(true) }),
]);
export type ProtectedPersonalConnectionsSettingsUpdate = Static<
  typeof ProtectedPersonalConnectionsSettingsUpdateSchema
>;
export const isProtectedPersonalConnectionsSettingsUpdate = (
  value: unknown,
): value is ProtectedPersonalConnectionsSettingsUpdate =>
  Value.Check(ProtectedPersonalConnectionsSettingsUpdateSchema, value);

export const PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY =
  "personal-connection-read-approval-v1";
export const PROTECTED_FOREGROUND_CALENDAR_LIST_CAPABILITY = "foreground-calendar-list-v2";
export const PROTECTED_FOREGROUND_CALENDAR_MAX_CHOICES = 8;
export const PROTECTED_FOREGROUND_GMAIL_SEARCH_CAPABILITY = "foreground-gmail-search-v1";
export const PROTECTED_OWNER_GMAIL_CONNECTION_CAPABILITY = "owner-gmail-connection-v1";
export const PROTECTED_OWNER_GMAIL_CONNECTION_PATH = "/api/protected/v1/personal-connections/gmail";
export const PROTECTED_OWNER_GMAIL_CALLBACK_PATH = `${PROTECTED_OWNER_GMAIL_CONNECTION_PATH}/callback`;
export const PROTECTED_FOREGROUND_RECENT_MESSAGES_CAPABILITY = "foreground-recent-messages-v1";
export const PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS = 10;
export const PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_CAPABILITY =
  "foreground-messages-conversation-v1";
export const PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT = 10;

export const ProtectedOwnerGmailSignInSchema = node({
  authorizationUrl: Type.String({ format: "uri" }),
  expiresAt: Type.Integer({ minimum: 1 }),
});
export const ProtectedOwnerGmailDisconnectSchema = node({
  kind: Type.Literal("disconnected"),
  providerRevocation: Type.Union([
    Type.Literal("not-attempted"),
    Type.Literal("confirmed"),
    Type.Literal("unconfirmed"),
  ]),
});
export type ProtectedOwnerGmailSignIn = Static<typeof ProtectedOwnerGmailSignInSchema>;
export type ProtectedOwnerGmailDisconnect = Static<typeof ProtectedOwnerGmailDisconnectSchema>;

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
const reviewedChoiceId = Type.String({ pattern: "^[a-f0-9]{32}$" });
const reviewedChoiceLabel = Type.String({ minLength: 1, maxLength: 80 });
const reviewedChoices = (maxItems: number) =>
  Type.Array(node({ choiceId: reviewedChoiceId, label: reviewedChoiceLabel }), {
    minItems: 1,
    maxItems,
  });
const expiresAt = ProtectedPersonalConnectionReadApprovalSchema.properties.expiresAt;

export const ProtectedForegroundCalendarChoicesSchema = node({
  expiresAt,
  choices: reviewedChoices(PROTECTED_FOREGROUND_CALENDAR_MAX_CHOICES),
});
export type ProtectedForegroundCalendarChoices = Static<
  typeof ProtectedForegroundCalendarChoicesSchema
>;
export const ProtectedForegroundCalendarListInputSchema = node({
  choiceId: reviewedChoiceId,
  ...ProtectedCalendarEventListFields,
});
export type ProtectedForegroundCalendarListInput = Static<
  typeof ProtectedForegroundCalendarListInputSchema
>;
export const ProtectedForegroundCalendarListApprovalSchema = node({
  id,
  expiresAt,
  operation: node({
    kind: Type.Literal("calendar_events"),
    calendarLabel: reviewedChoiceLabel,
    ...ProtectedCalendarEventListFields,
  }),
});
export type ProtectedForegroundCalendarListApproval = Static<
  typeof ProtectedForegroundCalendarListApprovalSchema
>;
export const isProtectedForegroundCalendarListInput = (
  value: unknown,
): value is ProtectedForegroundCalendarListInput =>
  Value.Check(ProtectedForegroundCalendarListInputSchema, value);

const unixSeconds = { minimum: 0, maximum: 253402300799 };
const recentMessagesFields = {
  sinceTs: Type.Integer(unixSeconds),
  beforeTs: Type.Integer(unixSeconds),
  limit: Type.Integer({ minimum: 1, maximum: PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS }),
};
export const ProtectedForegroundRecentMessagesInputSchema = Type.Refine(
  node(recentMessagesFields),
  ({ sinceTs, beforeTs }) => beforeTs > sinceTs && beforeTs - sinceTs <= 86_400,
);
export type ProtectedForegroundRecentMessagesInput = Static<
  typeof ProtectedForegroundRecentMessagesInputSchema
>;
export const isProtectedForegroundRecentMessagesInput = (
  value: unknown,
): value is ProtectedForegroundRecentMessagesInput =>
  Value.Check(ProtectedForegroundRecentMessagesInputSchema, value);

export const ProtectedForegroundRecentMessagesApprovalSchema = node({
  id,
  expiresAt,
  operation: node({
    kind: Type.Literal("recent_messages"),
    ...recentMessagesFields,
  }),
});
export type ProtectedForegroundRecentMessagesApproval = Static<
  typeof ProtectedForegroundRecentMessagesApprovalSchema
>;

export const ProtectedForegroundRecentMessagesResultSchema = node({
  messages: Type.Array(node({ ts: Type.Number(unixSeconds), isFromMe: Type.Boolean() }), {
    maxItems: PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS,
  }),
  hasMore: Type.Boolean(),
});
export type ProtectedForegroundRecentMessagesResult = Static<
  typeof ProtectedForegroundRecentMessagesResultSchema
>;
export const isProtectedForegroundRecentMessagesResult = (
  value: unknown,
): value is ProtectedForegroundRecentMessagesResult =>
  Value.Check(ProtectedForegroundRecentMessagesResultSchema, value);

export const ProtectedForegroundMessagesConversationChoicesSchema = node({
  expiresAt,
  choices: reviewedChoices(1),
});
export const ProtectedForegroundMessagesConversationInputSchema = node({
  choiceId: reviewedChoiceId,
});
export type ProtectedForegroundMessagesConversationInput = Static<
  typeof ProtectedForegroundMessagesConversationInputSchema
>;
export const isProtectedForegroundMessagesConversationInput = (
  value: unknown,
): value is ProtectedForegroundMessagesConversationInput =>
  Value.Check(ProtectedForegroundMessagesConversationInputSchema, value);

export const ProtectedForegroundMessagesConversationApprovalSchema = node({
  id,
  expiresAt,
  operation: node({
    kind: Type.Literal("get_conversation"),
    conversationLabel: reviewedChoiceLabel,
    limit: Type.Literal(PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT),
  }),
});
export type ProtectedForegroundMessagesConversationApproval = Static<
  typeof ProtectedForegroundMessagesConversationApprovalSchema
>;
export const ProtectedForegroundMessagesConversationResultSchema = node({
  messages: Type.Array(ProtectedForegroundRecentMessagesResultSchema.properties.messages.items, {
    maxItems: PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT,
  }),
});
export type ProtectedForegroundMessagesConversationResult = Static<
  typeof ProtectedForegroundMessagesConversationResultSchema
>;

const gmailSearchMaxThreads = 10;
const gmailSearchMaxTextLength = 256;
const controlCharacter = "[\\x00-\\x1f\\x7f-\\x9f]";
const withoutControls = `^(?![\\s\\S]*${controlCharacter})`;
export const ProtectedForegroundGmailSearchInputSchema = node({
  query: Type.String({
    minLength: 1,
    maxLength: gmailSearchMaxTextLength,
    pattern: `${withoutControls}(?=[\\s\\S]*\\S)`,
  }),
  limit: Type.Integer({ minimum: 1, maximum: gmailSearchMaxThreads }),
});
export type ProtectedForegroundGmailSearchInput = Static<
  typeof ProtectedForegroundGmailSearchInputSchema
>;
export const isProtectedForegroundGmailSearchInput = (
  value: unknown,
): value is ProtectedForegroundGmailSearchInput =>
  // Keep the existing HTTP limit in UTF-16 code units.
  Value.Check(ProtectedForegroundGmailSearchInputSchema, value) &&
  value.query.length <= gmailSearchMaxTextLength;

const allowOnce = Type.Literal("ALLOW_ONCE");
const denyOnce = Type.Literal("DENY_ONCE");
export const ProtectedForegroundGmailSearchAnswerSchema = node({
  choice: Type.Union([allowOnce, denyOnce]),
});
export type ProtectedForegroundGmailSearchAnswer = Static<
  typeof ProtectedForegroundGmailSearchAnswerSchema
>;
export const isProtectedForegroundGmailSearchAnswer = (
  value: unknown,
): value is ProtectedForegroundGmailSearchAnswer =>
  Value.Check(ProtectedForegroundGmailSearchAnswerSchema, value);

const gmailChoiceMaxLabelLength = 128;
const gmailChoiceLabel = Type.String({
  minLength: 1,
  maxLength: gmailChoiceMaxLabelLength,
  pattern: withoutControls,
});
const allowOnceChoice = node({ value: allowOnce, label: gmailChoiceLabel });
const denyOnceChoice = node({ value: denyOnce, label: gmailChoiceLabel });
const gmailSearchApproval = node({
  kind: Type.Literal("approval"),
  id: Type.String({ minLength: 36, maxLength: 36, pattern: "^[a-f0-9-]{36}$" }),
  expiresAt,
  choices: Type.Union([
    Type.Tuple([allowOnceChoice]),
    Type.Tuple([allowOnceChoice, denyOnceChoice]),
    Type.Tuple([denyOnceChoice, allowOnceChoice]),
  ]),
});
const gmailProviderApproval = Type.Union([
  Type.Literal("not-requested"),
  Type.Literal("allowed-once"),
]);
export type ProtectedForegroundGmailProviderApproval = Static<typeof gmailProviderApproval>;

export const ProtectedForegroundGmailSearchFrameSchema = Type.Union([
  gmailSearchApproval,
  node({
    kind: Type.Literal("result"),
    providerApproval: gmailProviderApproval,
    threads: Type.Array(
      node({
        subject: Type.Union([Type.String({ maxLength: gmailSearchMaxTextLength }), Type.Null()]),
        messageCount: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
      }),
      { maxItems: gmailSearchMaxThreads },
    ),
  }),
  node({ kind: Type.Literal("denied") }),
  node({ kind: Type.Literal("unavailable") }),
]);
export type ProtectedForegroundGmailSearchFrame = Static<
  typeof ProtectedForegroundGmailSearchFrameSchema
>;
export const isProtectedForegroundGmailSearchFrame = (
  value: unknown,
): value is ProtectedForegroundGmailSearchFrame =>
  Value.Check(ProtectedForegroundGmailSearchFrameSchema, value) &&
  (value.kind === "approval"
    ? value.choices.every(({ label }) => label.length <= gmailChoiceMaxLabelLength)
    : value.kind !== "result" ||
      value.threads.every(
        ({ subject }) => subject === null || subject.length <= gmailSearchMaxTextLength,
      ));
