import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  AUTOMATIONS_CHAT_PLUGIN_ID,
  AutomationCompleteParametersSchema,
  isAutomationCompleteParameters,
} from "./contract.ts";

export function createAutomationCompleteTool(context: OpenClawPluginToolContext<2>) {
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
    name: AUTOMATION_COMPLETE_TOOL_NAME,
    label: "Complete automation",
    description:
      "Pause this automation because its done-when condition is met. Call only with concrete evidence from this run. This run still saves and delivers its report.",
    parameters: AutomationCompleteParametersSchema,
    async execute(_toolCallId: string, params: unknown) {
      if (!isAutomationCompleteParameters(params)) {
        return jsonResult({ status: "invalid", writeApplied: false, reason: "expected_reason" });
      }
      context.assertInvocationCurrent();
      const result: unknown = await complete(params.reason.trim());
      context.assertInvocationCurrent();
      const completed =
        typeof result === "object" &&
        result !== null &&
        "status" in result &&
        result.status === "completed";
      return jsonResult(
        completed
          ? { status: "completed", paused: true, writeApplied: true }
          : { status: "unavailable", writeApplied: false },
      );
    },
  };
}
