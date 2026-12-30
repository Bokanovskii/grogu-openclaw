import {
  ProtectedAutomationCreateRequestSchema,
  ProtectedAutomationIdSchema,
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
const chatOmittedFields = ["quietHours", "model", "topicMoves"] as const;
// Meeting this condition ends the automation, so models must not fill it with what each run does.
const doneWhenDescription =
  "Only if the member asks for an end: what ends this automation for good. Omit it for an ongoing check; never describe a normal run.";
const automationCreateFields = {
  ...Type.Omit(ProtectedAutomationCreateRequestSchema, chatOmittedFields).properties,
  doneWhen: Type.Optional(
    Type.String({
      ...ProtectedAutomationCreateRequestSchema.properties.doneWhen,
      description: doneWhenDescription,
    }),
  ),
};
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
  schedule: chatSchedule,
});
export const AutomationsChatProposalPatchSchema = node({
  ...Type.Omit(ProtectedAutomationPatchRequestSchema, [
    "enabled",
    "quietHours",
    "contextAccess",
    "topicMoves",
  ]).properties,
  doneWhen: Type.Optional(
    Type.Union(ProtectedAutomationPatchRequestSchema.properties.doneWhen.anyOf, {
      description: doneWhenDescription,
    }),
  ),
  schedule: Type.Optional(chatSchedule),
});
const fallbackPatchModel = AutomationsChatProposalPatchSchema.properties.fallbackModel;
const createModel = Type.String({ minLength: 1, maxLength: 256 });
function createProposal<M extends TSchema>(model: M) {
  return node({
    ...AutomationsChatDraftSchema.properties,
    model: Type.Optional(model),
    schedule: Type.Optional(chatSchedule),
    whenToNotify: Type.Optional(automationCreateFields.whenToNotify),
  });
}

function editProposal<F extends TSchema>(fallbackModel: F) {
  return Type.Object(
    {
      automationId: ProtectedAutomationIdSchema,
      ...AutomationsChatProposalPatchSchema.properties,
      fallbackModel: Type.Optional(fallbackModel),
    },
    { additionalProperties: false, minProperties: 2 },
  );
}

const createProposalSchema = node({ create: createProposal(createModel) });
const editProposalSchema = node({ edit: editProposal(fallbackPatchModel) });
function proposalActions<C extends TSchema, E extends TSchema>(create: C, edit: E) {
  return Type.Object(
    { create: Type.Optional(create), edit: Type.Optional(edit) },
    { additionalProperties: false, minProperties: 1, maxProperties: 1 },
  );
}
const proposalEnvelopeSchema = proposalActions(Type.Unknown(), Type.Unknown());

export function automationProposalAction(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  if (Object.hasOwn(value, "create")) {
    return Object.hasOwn(value, "edit") ? undefined : "create";
  }
  return Object.hasOwn(value, "edit") ? "edit" : undefined;
}

export function automationProposalValidationParameters(value: unknown) {
  const action = automationProposalAction(value);
  return action === "create"
    ? createProposalSchema
    : action === "edit"
      ? editProposalSchema
      : proposalEnvelopeSchema;
}

function proposalParameters(model: TSchema) {
  // Flatten the nullable object to stay within the native worker's schema depth.
  const fallback = Type.Unsafe<Static<typeof fallbackPatchModel>>({
    ...fallbackPatchModel.anyOf[0],
    type: ["object", "null"],
  });
  return proposalActions(createProposal(model), editProposal(fallback));
}
export const AutomationsChatProposeParametersSchema = proposalParameters(createModel);
export function automationProposalParameters(modelIds: readonly string[]) {
  return proposalParameters(
    modelIds.length
      ? Type.Enum([...modelIds], { description: "Omit to use the member's default model." })
      : createModel,
  );
}

export type AutomationsChatListParameters = Static<typeof AutomationsChatListParametersSchema>;
export type AutomationsChatReadParameters = Static<typeof AutomationsChatReadParametersSchema>;
export type AutomationsChatSchedule = Static<typeof chatSchedule>;
export type AutomationsChatProposalPatch = Static<typeof AutomationsChatProposalPatchSchema>;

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
  proposePatch: (input: { automationId: string; patch: AutomationsChatProposalPatch }) => Promise<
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
    const { schedule, whenToNotify, ...fields } = value.create;
    return {
      mode: "create" as const,
      draft: {
        ...fields,
        whenToNotify:
          whenToNotify ?? "Only notify when there is a new, useful result. Stay quiet otherwise.",
        schedule: schedule ?? { kind: "every" as const, everyMs: 86_400_000 },
      },
    };
  }
  if (schema === editProposalSchema && Value.Check(editProposalSchema, value)) {
    const { automationId, ...patch } = value.edit;
    return { mode: "edit" as const, edit: { automationId, patch } };
  }
  return undefined;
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
