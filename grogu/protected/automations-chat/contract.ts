import {
  ProtectedAutomationDraftSchema,
  ProtectedAutomationIdSchema,
  ProtectedAutomationPatchRequestSchema,
  type ProtectedAutomationDraft,
  type ProtectedAutomationDraftValidation,
  type ProtectedAutomationRecord,
} from "@openclaw/gateway-protocol/protected";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const node = <T extends import("typebox").TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

export const AUTOMATIONS_CHAT_PLUGIN_ID = "alcove-automations-chat";
export const AUTOMATIONS_CHAT_TOOL_NAMES = [
  "automations_list",
  "automations_read",
  "automations_propose_create",
  "automations_propose_patch",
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
export const AutomationsChatProposePatchParametersSchema = node({
  automationId: ProtectedAutomationIdSchema,
  expectedVersion: Type.String({ minLength: 1, maxLength: 16, pattern: "^[1-9]\\d*$" }),
  patch: AutomationsChatProposalPatchSchema,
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
