import { PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT } from "@openclaw/gateway-protocol/protected";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./contract.ts";

const markers = Type.Record(Type.String(), Type.Union([Type.String(), Type.Integer()]));
const notes = Type.Optional(Type.String());
const method = Type.Optional(Type.String());
const schemaOptions = { additionalProperties: false, minProperties: 1 };
const notesDescription =
  "Save what the next run needs. notes replaces the full notes: where you stopped, values to compare, and what you already reported.";
const saveDescription = " Never save credentials or source contents. Saves only after success.";
const notesOnlyDefinition = {
  description: notesDescription + saveDescription,
  parameters: Type.Object({ notes }, schemaOptions),
};

export const automationStateDefinition = {
  name: "automation_state",
  description: `${notesDescription} howToCheck replaces the full method, so keep the steps that still work. Never put this run's values in it.${saveDescription}`,
  parameters: Type.Object({ notes, howToCheck: method }, schemaOptions),
};

export type AutomationState = Static<typeof markers>;
type SaveAutomationState = Static<typeof automationStateDefinition.parameters>;
export type AutomationStateBinding = {
  canEditHowToCheck: boolean;
  save(update: SaveAutomationState): boolean;
};

function isAutomationStateBinding(value: unknown): value is AutomationStateBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    "canEditHowToCheck" in value &&
    typeof value.canEditHowToCheck === "boolean" &&
    "save" in value &&
    typeof value.save === "function"
  );
}

export function parseAutomationState(text: string): AutomationState {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(markers, value)) {
    throw new Error("Saved automation markers are invalid.");
  }
  return value;
}

function invalidField(field: string, reason: string) {
  return jsonResult({ status: "invalid", field, message: `${field}: ${reason}` });
}

export function createAutomationStateTool(
  context: Pick<OpenClawPluginToolContext<2>, "toolRuntimeBindings" | "assertInvocationCurrent">,
) {
  const binding = context.toolRuntimeBindings?.[AUTOMATIONS_CHAT_PLUGIN_ID];
  if (!binding || typeof binding !== "object" || !("state" in binding)) {
    return null;
  }
  const { state } = binding;
  if (!isAutomationStateBinding(state)) {
    return null;
  }
  return {
    ...automationStateDefinition,
    ...(!state.canEditHowToCheck && notesOnlyDefinition),
    label: "Automation notes",
    async execute(_toolCallId: string, input: unknown) {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return invalidField("input", "provide an object.");
      }
      const update: SaveAutomationState = {};
      for (const field of Object.keys(input)) {
        if (field !== "notes" && field !== "howToCheck") {
          return invalidField(field, "unknown field.");
        }
        if (field === "howToCheck" && !state.canEditHowToCheck) {
          return invalidField(field, "not editable in this automation.");
        }
        const value: unknown = Reflect.get(input, field);
        if (typeof value !== "string" || !value.isWellFormed()) {
          return invalidField(field, "provide well-formed text.");
        }
        if (field === "howToCheck" && value.length > PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT) {
          return jsonResult({
            status: "invalid",
            field,
            reason: "how_to_check_too_long",
            length: value.length,
            limit: PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT,
            message: `howToCheck: ${value.length} code units exceeds ${PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT}; condense and retry.`,
          });
        }
        if (field === "howToCheck" && !value.trim()) {
          return invalidField(field, "provide nonempty text.");
        }
        update[field] = value;
      }
      if (update.notes === undefined && update.howToCheck === undefined) {
        return invalidField(
          "input",
          state.canEditHowToCheck ? "provide notes or howToCheck." : "provide notes.",
        );
      }
      context.assertInvocationCurrent();
      return jsonResult({
        status: state.save(update) ? "staged" : "unchanged",
        writeApplied: false,
      });
    },
  };
}
