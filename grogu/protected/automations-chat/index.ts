import {
  definePluginEntry,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import {
  automationCompleteDefinition,
  createAutomationCompleteTool,
} from "./automation-complete.ts";
import { automationStateDefinition, createAutomationStateTool } from "./automation-state.ts";
// The captured source plugin resolves its TypeScript sibling directly.
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  AUTOMATIONS_CHAT_TOOL_NAMES,
  AUTOMATIONS_CHAT_PLUGIN_ID,
  AUTOMATIONS_PROPOSE_TOOL_NAME,
  AutomationsChatListParametersSchema,
  AutomationsChatProposeParametersSchema,
  AutomationsChatReadParametersSchema,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  automationProposalParameters,
  isAutomationsChatListParameters,
  isAutomationsChatProposeParameters,
  isAutomationsChatReadParameters,
  type AutomationsChatBindings,
} from "./contract.ts";
import { createNextCheckTool, nextCheckDefinition } from "./next-check.ts";
import {
  createNotificationDecisionTool,
  notificationDecisionDefinition,
} from "./notification-decision.ts";

const automationDefinitions = {
  list: {
    name: "automations_list",
    description:
      "List the member's private automations and their current enabled state. The separate managedAutomations list shows Alcove-managed jobs by name and enabled state. Those jobs are not editable in chat; point the member to their pause and resume controls in Automations.",
    parameters: AutomationsChatListParametersSchema,
  },
  read: {
    name: "automations_read",
    description:
      "Read the member's saved automation, including its current version and enabled state.",
    parameters: AutomationsChatReadParametersSchema,
  },
  propose: {
    name: AUTOMATIONS_PROPOSE_TOOL_NAME,
    description:
      "Show an automation review card now when the check and notification condition are known. For a new automation or a revision of an unsaved new draft, supply only draft; choose a sensible schedule if none was specified. To change a saved automation, read it first, then supply only edit with its ID, version, and changes. The member reviews and saves the proposal.",
    parameters: AutomationsChatProposeParametersSchema,
  },
};

function isAutomationsChatBindings(value: unknown): value is AutomationsChatBindings {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "list" in value &&
    typeof value.list === "function" &&
    "read" in value &&
    typeof value.read === "function" &&
    "proposeCreate" in value &&
    typeof value.proposeCreate === "function" &&
    "proposePatch" in value &&
    typeof value.proposePatch === "function"
  );
}

function createTools(context: OpenClawPluginToolContext<2>) {
  const bindings = context.toolRuntimeBindings?.[AUTOMATIONS_CHAT_PLUGIN_ID];
  if (typeof bindings !== "object" || bindings === null) {
    return null;
  }
  const chat =
    "chat" in bindings && isAutomationsChatBindings(bindings.chat) ? bindings.chat : null;
  const modelIds = "proposalModelIds" in bindings ? bindings.proposalModelIds : undefined;
  return chat && Array.isArray(modelIds) && modelIds.every((id) => typeof id === "string")
    ? createChatTools(context, chat, modelIds)
    : null;
}

function createChatTools(
  context: OpenClawPluginToolContext<2>,
  bindings: AutomationsChatBindings,
  modelIds: readonly string[],
) {
  const invoke = async <T>(run: () => Promise<T>) => {
    context.assertInvocationCurrent();
    const result = await run();
    context.assertInvocationCurrent();
    return textResult(JSON.stringify(result), result);
  };
  const invalid = () =>
    textResult("Invalid automation request. No changes were made.", {
      status: "invalid",
      writeApplied: false,
    });

  return [
    {
      ...automationDefinitions.list,
      label: "List automations",
      async execute(_toolCallId: string, params: unknown) {
        return isAutomationsChatListParameters(params)
          ? invoke(() => bindings.list(params))
          : invalid();
      },
    },
    {
      ...automationDefinitions.read,
      label: "Read automation",
      async execute(_toolCallId: string, params: unknown) {
        return isAutomationsChatReadParameters(params)
          ? invoke(() => bindings.read(params))
          : invalid();
      },
    },
    {
      ...automationDefinitions.propose,
      parameters: automationProposalParameters(modelIds),
      label: "Propose automation",
      async execute(_toolCallId: string, params: unknown) {
        if (isAutomationsChatProposeParameters(params)) {
          const { draft, edit } = params;
          if (draft && !edit) {
            return invoke(() => bindings.proposeCreate({ draft }));
          }
          if (edit && !draft) {
            return invoke(() => bindings.proposePatch(edit));
          }
        }
        return textResult("Supply only draft for a new automation, or only edit for a saved one.", {
          status: "invalid",
          reason: "proposal_input",
          writeApplied: false,
        });
      },
    },
  ];
}

export default definePluginEntry({
  id: AUTOMATIONS_CHAT_PLUGIN_ID,
  name: "Alcove Automations Chat",
  description: "Member-scoped automation reads and review proposals.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => createTools(context),
      },
      {
        names: [...AUTOMATIONS_CHAT_TOOL_NAMES],
        declarations: Object.values(automationDefinitions),
      },
    );
    api.registerTool(
      { contextVersion: 2, create: createNextCheckTool },
      { name: NEXT_CHECK_TOOL_NAME, optional: true, declarations: [nextCheckDefinition] },
    );
    api.registerTool(
      { contextVersion: 2, create: createNotificationDecisionTool },
      {
        name: NOTIFICATION_DECISION_TOOL_NAME,
        optional: true,
        declarations: [notificationDecisionDefinition],
      },
    );
    api.registerTool(
      { contextVersion: 2, create: createAutomationCompleteTool },
      {
        name: AUTOMATION_COMPLETE_TOOL_NAME,
        optional: true,
        declarations: [automationCompleteDefinition],
      },
    );
    api.registerTool(
      { contextVersion: 2, create: createAutomationStateTool },
      {
        name: automationStateDefinition.name,
        optional: true,
        declarations: [automationStateDefinition],
      },
    );
  },
});
