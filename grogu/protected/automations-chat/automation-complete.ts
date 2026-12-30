import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  AUTOMATIONS_CHAT_PLUGIN_ID,
  AutomationCompleteParametersSchema,
  isAutomationCompleteParameters,
} from "./contract.ts";

export const automationCompleteDefinition = {
  name: AUTOMATION_COMPLETE_TOOL_NAME,
  description:
    "Mark this automation complete because its done-when condition is met and nothing is left to check, ever. Call only with concrete evidence from this run. It pauses after this run saves and delivers its report.",
  parameters: AutomationCompleteParametersSchema,
};

export function createAutomationCompleteTool(
  context: Pick<OpenClawPluginToolContext<2>, "toolRuntimeBindings" | "assertInvocationCurrent">,
) {
  const bindings = context.toolRuntimeBindings?.[AUTOMATIONS_CHAT_PLUGIN_ID];
  if (
    typeof bindings !== "object" ||
    bindings === null ||
    !("completeAutomation" in bindings) ||
    typeof bindings.completeAutomation !== "function"
  ) {
    return null;
  }
  const complete = bindings.completeAutomation;
  return {
    ...automationCompleteDefinition,
    label: "Complete automation",
    async execute(_toolCallId: string, params: unknown) {
      if (!isAutomationCompleteParameters(params)) {
        return jsonResult({ status: "invalid", writeApplied: false, reason: "expected_reason" });
      }
      context.assertInvocationCurrent();
      const result: unknown = await complete(params.reason.trim());
      context.assertInvocationCurrent();
      const recorded =
        typeof result === "object" &&
        result !== null &&
        "status" in result &&
        result.status === "recorded";
      return jsonResult(
        recorded
          ? { status: "recorded", pausesAfterThisRun: true }
          : { status: "unavailable", writeApplied: false },
      );
    },
  };
}
