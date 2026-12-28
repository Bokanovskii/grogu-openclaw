import {
  ProtectedAutomationCreateRequestSchema,
  ProtectedAutomationIdSchema,
  ProtectedAutomationModelSchema,
  ProtectedAutomationPatchRequestSchema,
  ProtectedAutomationScheduleSchema,
  type ProtectedAutomationDraft,
  type ProtectedAutomationDraftValidation,
  type ProtectedAutomationRecord,
} from "@openclaw/gateway-protocol/protected";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

export const defaultAutomationTimeZone = "America/Los_Angeles";
const node = <T extends import("typebox").TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

export const AUTOMATIONS_CHAT_PLUGIN_ID = "alcove-automations-chat";
export const AUTOMATIONS_PROPOSE_TOOL_NAME = "automations_propose";
export const AUTOMATIONS_CHAT_TOOL_NAMES = [
  "automations_list",
  "automations_read",
  AUTOMATIONS_PROPOSE_TOOL_NAME,
] as const;
export const NEXT_CHECK_TOOL_NAME = "next_check";
export const NOTIFICATION_DECISION_TOOL_NAME = "notification_decision";
export const NotificationDecisionParametersSchema = node({ notify: Type.Boolean() });
export type NotificationDecisionBindings = {
  decideNotification: (notify: boolean) => "post" | void;
};
export function isNotificationDecisionParameters(
  value: unknown,
): value is Static<typeof NotificationDecisionParametersSchema> {
  return Value.Check(NotificationDecisionParametersSchema, value);
}

export const AUTOMATION_COMPLETE_TOOL_NAME = "automation_complete";
export const AutomationCompleteParametersSchema = node({
  reason: Type.String({
    minLength: 1,
    maxLength: 500,
    description: "Concrete evidence that the done-when condition is met.",
  }),
});
export function isAutomationCompleteParameters(
  value: unknown,
): value is Static<typeof AutomationCompleteParametersSchema> {
  return Value.Check(AutomationCompleteParametersSchema, value) && value.reason.trim() !== "";
}
export type AutomationCompleteResult = { status: "recorded" };
/** Host-bound to the current run's automation; the model never names the target. */
export type AutomationCompleteBindings = {
  completeAutomation: (reason: string) => Promise<AutomationCompleteResult>;
};

export const NextCheckParametersSchema = node({
  in: Type.String({ minLength: 1, maxLength: 100, description: 'Relative delay, e.g. "15m".' }),
});
export function isNextCheckParameters(
  value: unknown,
): value is Static<typeof NextCheckParametersSchema> {
  return Value.Check(NextCheckParametersSchema, value);
}

export type NextCheckBindings = {
  parseDurationMs: (duration: string) => number;
  proposeNextCheck: (delayMs: number) => void;
};

export const AutomationsChatListParametersSchema = node({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
});
export const AutomationsChatReadParametersSchema = node({
  automationId: ProtectedAutomationIdSchema,
});
// Quiet hours are set in the automation editor, which negotiates them; chat drafts omit them.
const automationCreateFields = Type.Omit(ProtectedAutomationCreateRequestSchema, [
  "quietHours",
  "model",
  "topicMoves",
]).properties;
const [intervalSchedule, cronSchedule] = ProtectedAutomationScheduleSchema.anyOf;
const chatSchedule = Type.Union(
  [
    intervalSchedule,
    node({ ...cronSchedule.properties, tz: Type.Optional(cronSchedule.properties.tz) }),
  ],
  {
    description: "Use cron for local times.",
  },
);
const AutomationsChatDraftSchema = node({
  ...automationCreateFields,
  ...Type.Required(Type.Pick(ProtectedAutomationCreateRequestSchema, ["howToCheck"])).properties,
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});
export const AutomationsChatProposalPatchSchema = Type.Omit(
  ProtectedAutomationPatchRequestSchema,
  ["enabled", "quietHours", "contextAccess", "topicMoves"],
  { additionalProperties: false },
);
const AutomationsChatProposalEditSchema = node({
  automationId: ProtectedAutomationIdSchema,
  expectedVersion: Type.String({ minLength: 1, maxLength: 16, pattern: "^[1-9]\\d*$" }),
  patch: AutomationsChatProposalPatchSchema,
});
const fallbackPatchModel = AutomationsChatProposalPatchSchema.properties.fallbackModel;
const createModel = Type.String({ minLength: 1, maxLength: 256 });
const automationProposalEnvelope = {
  mode: Type.Enum(["create", "edit"]),
  automationId: Type.Optional(AutomationsChatProposalEditSchema.properties.automationId),
  expectedVersion: Type.Optional(AutomationsChatProposalEditSchema.properties.expectedVersion),
};
const proposalEnvelopeSchema = node({ ...automationProposalEnvelope, fields: Type.Unknown() });
const createProposalSchema = node({
  mode: Type.Literal("create"),
  fields: node({
    ...AutomationsChatDraftSchema.properties,
    schedule: Type.Optional(chatSchedule),
    whenToNotify: Type.Optional(automationCreateFields.whenToNotify),
  }),
});
const editProposalSchema = node({
  mode: Type.Literal("edit"),
  automationId: AutomationsChatProposalEditSchema.properties.automationId,
  expectedVersion: AutomationsChatProposalEditSchema.properties.expectedVersion,
  fields: Type.Object(
    { ...AutomationsChatProposalPatchSchema.properties, schedule: Type.Optional(chatSchedule) },
    {
      additionalProperties: false,
      minProperties: 1,
    },
  ),
});

export function automationProposalValidationParameters(value: unknown) {
  const mode =
    typeof value === "object" && value !== null && "mode" in value ? value.mode : undefined;
  return mode === "create"
    ? createProposalSchema
    : mode === "edit"
      ? editProposalSchema
      : proposalEnvelopeSchema;
}

function proposalParameters(model: TSchema) {
  const fields = AutomationsChatProposalPatchSchema.properties;
  return node({
    ...automationProposalEnvelope,
    fields: node({
      ...fields,
      instructions: Object.assign(Value.Clone(fields.instructions), {
        description: "What to watch and report, not lookup steps.",
      }),
      howToCheck: Object.assign(Value.Clone(fields.howToCheck), {
        description: "Required for create. Give sources or steps to find and verify them.",
      }),
      whenToNotify: Object.assign(Value.Clone(fields.whenToNotify), {
        description: "Honor the requested alert rule. For change watches, stay quiet if unchanged.",
      }),
      schedule: Type.Optional(chatSchedule),
      contextAccess: automationCreateFields.contextAccess,
      model: Type.Optional(model),
      // The native worker allows 16 JSON containers. Flatten the nullable object
      // here without changing the validator used for submitted proposals.
      fallbackModel: Type.Optional(
        Type.Unsafe<Static<typeof fallbackPatchModel>>({
          ...fallbackPatchModel.anyOf[0],
          type: ["object", "null"],
        }),
      ),
    }),
  });
}
export const AutomationsChatProposeParametersSchema = proposalParameters(
  Type.Union([createModel, ProtectedAutomationModelSchema]),
);
export function automationProposalParameters(modelIds: readonly string[]) {
  return proposalParameters(
    modelIds.length
      ? Type.Union([
          Type.Enum([...modelIds], {
            description: "Scheduled model ID for create. Omit to use the member's default.",
          }),
          ProtectedAutomationModelSchema,
        ])
      : ProtectedAutomationModelSchema,
  );
}

export type AutomationsChatListParameters = Static<typeof AutomationsChatListParametersSchema>;
export type AutomationsChatReadParameters = Static<typeof AutomationsChatReadParametersSchema>;
export type AutomationsChatProposalPatch = Omit<
  Static<typeof ProtectedAutomationPatchRequestSchema>,
  "enabled" | "quietHours" | "contextAccess" | "topicMoves"
>;

export type AutomationProposalValidationErrors = Extract<
  ProtectedAutomationDraftValidation,
  { valid: false }
>["errors"];
type InvalidProposal = {
  status: "invalid";
  writeApplied: false;
  errors: AutomationProposalValidationErrors;
  message: string;
};
export type AutomationProposalTopic = { id: string; title: string; checkedBy: string };

export type AutomationsChatBindings = {
  proposalModelIds: readonly string[];
  list: (input: AutomationsChatListParameters) => Promise<{
    status: "ok";
    writeApplied: false;
    total: number;
    offset: number;
    limit: number;
    automations: ProtectedAutomationRecord[];
    managedAutomations: Pick<ProtectedAutomationRecord, "name" | "enabled">[];
  }>;
  read: (
    input: AutomationsChatReadParameters,
  ) => Promise<
    | { status: "found"; writeApplied: false; automation: ProtectedAutomationRecord }
    | { status: "not_found"; writeApplied: false }
  >;
  proposeCreate: (input: { draft: Static<typeof AutomationsChatDraftSchema> }) => Promise<
    | { status: "proposed"; writeApplied: false; draft: ProtectedAutomationDraft }
    | {
        status: "select_topics";
        writeApplied: false;
        topics: AutomationProposalTopic[];
        message: string;
      }
    | InvalidProposal
  >;
  proposePatch: (input: Static<typeof AutomationsChatProposalEditSchema>) => Promise<
    | {
        status: "proposed";
        writeApplied: false;
        automationId: string;
        expectedVersion: string;
        draft: ProtectedAutomationDraft;
      }
    | InvalidProposal
    | { status: "not_found"; writeApplied: false }
    | { status: "version_mismatch"; writeApplied: false; currentVersion: string }
  >;
};

export function isAutomationsChatListParameters(
  value: unknown,
): value is AutomationsChatListParameters {
  return Value.Check(AutomationsChatListParametersSchema, value);
}

export function isAutomationsChatReadParameters(
  value: unknown,
): value is AutomationsChatReadParameters {
  return Value.Check(AutomationsChatReadParametersSchema, value);
}

export function parseAutomationProposalParameters(value: unknown) {
  const schema = automationProposalValidationParameters(value);
  if (schema === createProposalSchema && Value.Check(createProposalSchema, value)) {
    const { schedule, whenToNotify, ...fields } = value.fields;
    return {
      mode: value.mode,
      draft: {
        ...fields,
        whenToNotify:
          whenToNotify ?? "Only notify when there is a new, useful result. Stay quiet otherwise.",
        schedule: schedule
          ? resolveChatSchedule(schedule)
          : { kind: "every" as const, everyMs: 86_400_000 },
      },
    };
  }
  if (schema === editProposalSchema && Value.Check(editProposalSchema, value)) {
    const {
      mode,
      automationId,
      expectedVersion,
      fields: { schedule, ...fields },
    } = value;
    const patch = schedule ? { ...fields, schedule: resolveChatSchedule(schedule) } : fields;
    return { mode, edit: { automationId, expectedVersion, patch } };
  }
  return undefined;
}

function resolveChatSchedule(
  schedule: Static<typeof chatSchedule>,
): Static<typeof ProtectedAutomationScheduleSchema> {
  return schedule.kind === "cron"
    ? { ...schedule, tz: schedule.tz ?? defaultAutomationTimeZone }
    : schedule;
}

export function isAutomationsChatProposalPatch(
  value: unknown,
): value is AutomationsChatProposalPatch {
  return (
    Value.Check(AutomationsChatProposalPatchSchema, value) &&
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length > 0
  );
}
