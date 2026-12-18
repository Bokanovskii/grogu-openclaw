import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import {
  AUTOMATIONS_CHAT_PLUGIN_ID,
  NOTIFICATION_DECISION_TOOL_NAME,
  NotificationDecisionParametersSchema,
  isNotificationDecisionParameters,
} from "./contract.ts";

export const notificationDecisionDefinition = {
  name: NOTIFICATION_DECISION_TOOL_NAME,
  description:
    "Record whether this run meets the member's notification rule. Call with notify:false for a quiet check and notify:true only for a qualifying alert. This tool does not send a notification. Follow any nextAction in the result, then write the final report.",
  parameters: NotificationDecisionParametersSchema,
};

export function createNotificationDecisionTool(
  context: Pick<OpenClawPluginToolContext<2>, "toolRuntimeBindings" | "assertInvocationCurrent">,
) {
  const bindings = context.toolRuntimeBindings?.[AUTOMATIONS_CHAT_PLUGIN_ID];
  if (
    typeof bindings !== "object" ||
    bindings === null ||
    !("decideNotification" in bindings) ||
    typeof bindings.decideNotification !== "function"
  ) {
    return null;
  }
  const decide = bindings.decideNotification;
  return {
    ...notificationDecisionDefinition,
    label: "Decide whether to notify",
    async execute(_toolCallId: string, params: unknown) {
      if (!isNotificationDecisionParameters(params)) {
        return jsonResult({ status: "invalid", writeApplied: false, reason: "expected_boolean" });
      }
      context.assertInvocationCurrent();
      const next: unknown = decide(params.notify);
      return jsonResult({
        status: "decided",
        notify: params.notify,
        writeApplied: false,
        ...(next === "post" && {
          nextAction:
            'Call sessions_send with mode="post" and sessionKey="main" to stage the marked report before writing the final answer. The decision alone does not stage it.',
        }),
      });
    },
  };
}
