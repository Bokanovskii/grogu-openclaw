import {
  ProtectedAutomationDraftSchema,
  ProtectedAutomationIdSchema,
  ProtectedAutomationPatchRequestSchema,
  type ProtectedAutomationCreationReceipt,
  type ProtectedAutomationDraft,
  type ProtectedAutomationDraftValidation,
  type ProtectedAutomationRecord,
  type ProtectedAutomationStartRequest,
} from "@openclaw/gateway-protocol/protected";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const node = <T extends import("typebox").TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

export const AUTOMATIONS_CHAT_PLUGIN_ID = "alcove-automations-chat";
export const AUTOMATIONS_START_TOOL_NAME = "automations_start";
export const AUTOMATIONS_UPDATE_TOOL_NAME = "automations_update";
export const AUTOMATIONS_RUN_TOOL_NAME = "automations_run";
export const AUTOMATIONS_CHAT_TOOL_NAMES = [
  "automations_list",
  "automations_read",
  "automations_propose_create",
  "automations_propose_patch",
  AUTOMATIONS_START_TOOL_NAME,
  AUTOMATIONS_UPDATE_TOOL_NAME,
  AUTOMATIONS_RUN_TOOL_NAME,
] as const;
/** These tools are scoped to the current setup draft. */
export const AUTOMATIONS_AUTHORING_TOOL_NAMES = [
  "automation_draft_read",
  "automation_draft_update",
  "automation_draft_save",
] as const;
export const NEXT_CHECK_TOOL_NAME = "next_check";
export const NOTIFICATION_DECISION_TOOL_NAME = "notification_decision";
export const NotificationDecisionParametersSchema = node({ notify: Type.Boolean() });
export type NotificationDecisionBindings = { decideNotification: (notify: boolean) => void };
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
const AutomationsChatDraftSchema = Type.Omit(ProtectedAutomationDraftSchema, ["quietHours"]);
export const AutomationsChatProposeCreateParametersSchema = node({
  draft: AutomationsChatDraftSchema,
});
export const AutomationsChatProposalPatchSchema = Type.Omit(
  ProtectedAutomationPatchRequestSchema,
  ["enabled", "quietHours", "contextAccess"],
  { additionalProperties: false },
);
export const AutomationsChatUpdateParametersSchema = node({
  automationId: ProtectedAutomationIdSchema,
  expectedVersion: Type.String({ minLength: 1, maxLength: 16, pattern: "^[1-9]\\d*$" }),
  // Omit drops the source's closed shape, so restate it.
  patch: Type.Omit(ProtectedAutomationPatchRequestSchema, ["quietHours", "contextAccess"], {
    additionalProperties: false,
    minProperties: 1,
  }),
});
export type AutomationsChatUpdateParameters = Static<typeof AutomationsChatUpdateParametersSchema>;
export function isAutomationsChatUpdateParameters(
  value: unknown,
): value is AutomationsChatUpdateParameters {
  return Value.Check(AutomationsChatUpdateParametersSchema, value);
}
export const AutomationsChatRunParametersSchema = node({
  automationId: ProtectedAutomationIdSchema,
});
export function isAutomationsChatRunParameters(
  value: unknown,
): value is Static<typeof AutomationsChatRunParametersSchema> {
  return Value.Check(AutomationsChatRunParametersSchema, value);
}
/** Server refusals a member can act on; anything else is a tool error. */
export const AUTOMATIONS_RUN_REFUSALS = [
  "automation_disabled",
  "automation_busy",
  "delivery_pending",
  "definition_changed",
  "scheduler_unavailable",
  "service_maintenance",
  "storage_unavailable",
] as const;
export const AutomationsChatProposePatchParametersSchema = node({
  automationId: ProtectedAutomationIdSchema,
  expectedVersion: Type.String({ minLength: 1, maxLength: 16, pattern: "^[1-9]\\d*$" }),
  patch: AutomationsChatProposalPatchSchema,
});

export const AutomationsAuthoringReadParametersSchema = node({});
export const AutomationsAuthoringUpdateParametersSchema = node({
  draft: AutomationsChatDraftSchema,
});
export const AutomationsAuthoringSaveParametersSchema = node({
  draftRevision: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 16,
      pattern: "^[1-9]\\d*$",
      description: "Only supply this if the member specifies a revision. Otherwise omit it.",
    }),
  ),
});

export type AutomationsChatListParameters = Static<typeof AutomationsChatListParametersSchema>;
export type AutomationsChatReadParameters = Static<typeof AutomationsChatReadParametersSchema>;
export type AutomationsChatProposeCreateParameters = Static<
  typeof AutomationsChatProposeCreateParametersSchema
>;
export type AutomationsChatProposalPatch = Omit<
  Static<typeof ProtectedAutomationPatchRequestSchema>,
  "enabled" | "quietHours" | "contextAccess"
>;
export type AutomationsChatProposePatchParameters = Static<
  typeof AutomationsChatProposePatchParametersSchema
>;

type ValidationErrors = Extract<ProtectedAutomationDraftValidation, { valid: false }>["errors"];

export type AutomationsChatBindings = {
  start?: (input: ProtectedAutomationStartRequest) => Promise<
    | ProtectedAutomationCreationReceipt
    | {
        status: "queued";
        requestId: string;
        writeApplied: false;
        note: string;
      }
  >;
  /** Queues one member-requested run now through the run owner; results arrive in Main. */
  run?: (input: { automationId: string }) => Promise<
    | { status: "queued"; writeApplied: true; runId?: string }
    | { status: "not_found"; writeApplied: false }
    | {
        status: "unavailable";
        writeApplied: false;
        reason: (typeof AUTOMATIONS_RUN_REFUSALS)[number];
      }
  >;
  /** Applies a member-requested edit, pause or resume through the PATCH owner. */
  update?: (input: AutomationsChatUpdateParameters) => Promise<
    | { status: "updated"; writeApplied: true; automation: ProtectedAutomationRecord }
    | { status: "invalid"; writeApplied: false; errors: ValidationErrors }
    | { status: "not_found"; writeApplied: false }
    | { status: "version_mismatch"; writeApplied: false; currentVersion?: string }
    | {
        status: "unavailable";
        writeApplied: false;
        reason:
          | "automation_busy"
          | "scheduler_unavailable"
          | "research_managed"
          | "storage_unavailable";
      }
  >;
  list: (input: AutomationsChatListParameters) => Promise<{
    status: "ok";
    writeApplied: false;
    total: number;
    offset: number;
    limit: number;
    automations: ProtectedAutomationRecord[];
  }>;
  read: (
    input: AutomationsChatReadParameters,
  ) => Promise<
    | { status: "found"; writeApplied: false; automation: ProtectedAutomationRecord }
    | { status: "not_found"; writeApplied: false }
  >;
  proposeCreate: (
    input: AutomationsChatProposeCreateParameters,
  ) => Promise<
    | { status: "proposed"; writeApplied: false; draft: ProtectedAutomationDraft }
    | { status: "invalid"; writeApplied: false; errors: ValidationErrors }
  >;
  proposePatch: (input: AutomationsChatProposePatchParameters) => Promise<
    | {
        status: "proposed";
        writeApplied: false;
        automationId: string;
        expectedVersion: string;
        draft: ProtectedAutomationDraft;
      }
    | { status: "invalid"; writeApplied: false; errors: ValidationErrors }
    | { status: "not_found"; writeApplied: false }
    | { status: "version_mismatch"; writeApplied: false; currentVersion: string }
    | { status: "unavailable"; writeApplied: false; reason: "automation_active" }
  >;
};

export type AutomationsAuthoringUpdateParameters = Static<
  typeof AutomationsAuthoringUpdateParametersSchema
>;
export type AutomationsAuthoringSaveParameters = Static<
  typeof AutomationsAuthoringSaveParametersSchema
>;

/** Draft results are unsaved (writeApplied:false); only save reports a committed record. */
export type AutomationsAuthoringBindings = {
  authoring: "automation";
  read: () => Promise<{
    status: "ok";
    writeApplied: false;
    draftRevision: string;
    draft: ProtectedAutomationDraft;
    saved: ProtectedAutomationRecord | null;
  }>;
  update: (input: AutomationsAuthoringUpdateParameters) => Promise<
    | {
        status: "draft_updated";
        writeApplied: false;
        draftRevision: string;
        draft: ProtectedAutomationDraft;
      }
    | { status: "invalid"; writeApplied: false; errors: ValidationErrors }
  >;
  save: (input: AutomationsAuthoringSaveParameters) => Promise<
    | { status: "saved"; writeApplied: true; automation: ProtectedAutomationRecord }
    | { status: "invalid"; writeApplied: false; errors: ValidationErrors }
    | {
        status: "refused";
        writeApplied: false;
        reason:
          | "draft_changed"
          | "version_mismatch"
          | "not_found"
          | "automation_active"
          | "unavailable";
      }
  >;
};

export type AutomationsToolBindings = {
  chat?: AutomationsChatBindings;
  draft?: AutomationsAuthoringBindings;
};

export function automationToolNames({ chat, draft }: AutomationsToolBindings) {
  return [
    ...(chat
      ? automationChatToolNames({
          start: chat.start !== undefined,
          update: chat.update !== undefined,
          run: chat.run !== undefined,
        })
      : []),
    ...(draft ? AUTOMATIONS_AUTHORING_TOOL_NAMES : []),
  ];
}

export function automationChatToolNames(policy: { start: boolean; update: boolean; run: boolean }) {
  return AUTOMATIONS_CHAT_TOOL_NAMES.filter(
    (name) =>
      (name !== AUTOMATIONS_START_TOOL_NAME || policy.start) &&
      (name !== AUTOMATIONS_UPDATE_TOOL_NAME || policy.update) &&
      (name !== AUTOMATIONS_RUN_TOOL_NAME || policy.run),
  );
}

export function isAutomationsAuthoringUpdateParameters(
  value: unknown,
): value is AutomationsAuthoringUpdateParameters {
  return Value.Check(AutomationsAuthoringUpdateParametersSchema, value);
}

export function isAutomationsAuthoringSaveParameters(
  value: unknown,
): value is AutomationsAuthoringSaveParameters {
  return Value.Check(AutomationsAuthoringSaveParametersSchema, value);
}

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

export function isAutomationsChatProposeCreateParameters(
  value: unknown,
): value is AutomationsChatProposeCreateParameters {
  return Value.Check(AutomationsChatProposeCreateParametersSchema, value);
}

export function isAutomationsChatProposePatchParameters(
  value: unknown,
): value is AutomationsChatProposePatchParameters {
  return Value.Check(AutomationsChatProposePatchParametersSchema, value);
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
