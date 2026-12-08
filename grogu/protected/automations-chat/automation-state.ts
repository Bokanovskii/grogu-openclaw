import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./contract.ts";

const markers = Type.Record(Type.String(), Type.Union([Type.String(), Type.Integer()]));
const parameters = Type.Union([
  Type.Object(
    {
      action: Type.Literal("get"),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object({ action: Type.Literal("set"), markers }, { additionalProperties: false }),
]);

export const automationStateGuidance =
  "Save only where this automation left off, such as read markers, last-processed IDs, and times. Save findings in Research topics, not automation state. Never save credentials or source contents.";

export const automationStateDefinition = {
  name: "automation_state",
  description: `${automationStateGuidance} Get returns this run's state. If it returns a JSON chunk, follow nextOffset and join the chunks. Set replaces the markers and stages them until the run finishes successfully.`,
  parameters,
};

export type AutomationState = Static<typeof markers>;
export type AutomationStateBinding = {
  get(): AutomationState;
  set(markers: AutomationState): void;
};

function isAutomationStateBinding(value: unknown): value is AutomationStateBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    "get" in value &&
    typeof value.get === "function" &&
    "set" in value &&
    typeof value.set === "function"
  );
}

export function parseAutomationState(text: string): AutomationState {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(markers, value)) {
    throw new Error("Saved automation markers are invalid.");
  }
  return value;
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
    label: "Automation progress",
    async execute(_toolCallId: string, input: unknown) {
      if (!Value.Check(parameters, input)) {
        return jsonResult({ status: "invalid", reason: "expected_get_or_set_markers" });
      }
      context.assertInvocationCurrent();
      if (input.action === "get") {
        const current = state.get();
        const encoded = JSON.stringify(current);
        if (input.offset === undefined && Buffer.byteLength(encoded) <= 3_000) {
          return jsonResult({ status: "ok", markers: current });
        }
        const offset = input.offset ?? 0;
        if (
          offset > encoded.length ||
          (/[\uDC00-\uDFFF]/u.test(encoded[offset] ?? "") &&
            /[\uD800-\uDBFF]/u.test(encoded[offset - 1] ?? ""))
        ) {
          return jsonResult({ status: "invalid", reason: "invalid_marker_offset" });
        }
        let next = Math.min(offset + 3_000, encoded.length);
        if (
          /[\uD800-\uDBFF]/u.test(encoded[next - 1] ?? "") &&
          /[\uDC00-\uDFFF]/u.test(encoded[next] ?? "")
        ) {
          next--;
        }
        const chunk = encoded.slice(offset, next);
        return jsonResult({ status: "ok", chunk, nextOffset: next < encoded.length ? next : null });
      }
      state.set(input.markers);
      return jsonResult({ status: "staged", writeApplied: false });
    },
  };
}
