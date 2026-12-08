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
  AutomationsChatListParametersSchema,
  AutomationsChatProposeCreateParametersSchema,
  AutomationsChatProposePatchParametersSchema,
  AutomationsChatReadParametersSchema,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  isAutomationsChatListParameters,
  isAutomationsChatProposeCreateParameters,
  isAutomationsChatProposePatchParameters,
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
    description: "List the member's private automations and their current enabled state.",
    parameters: AutomationsChatListParametersSchema,
  },
  read: {
    name: "automations_read",
    description:
      "Read the member's saved automation, including its current version and enabled state.",
    parameters: AutomationsChatReadParametersSchema,
  },
  proposeCreate: {
    name: "automations_propose_create",
    description:
      "When the member asks to set up an automation and the chat establishes the check and notification condition, call this now to show the review card. Choose a sensible recurring schedule if none was specified. This proposes the draft; the member reviews and saves it.",
    parameters: AutomationsChatProposeCreateParametersSchema,
  },
  proposePatch: {
    name: "automations_propose_patch",
    description:
      "Propose changes against the automation's saved version for the member to review and save.",
    parameters: AutomationsChatProposePatchParametersSchema,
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
  return chat ? createChatTools(context, chat) : null;
}

function createChatTools(context: OpenClawPluginToolContext<2>, bindings: AutomationsChatBindings) {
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
      ...automationDefinitions.proposeCreate,
      label: "Propose automation",
      async execute(_toolCallId: string, params: unknown) {
        return isAutomationsChatProposeCreateParameters(params)
          ? invoke(() => bindings.proposeCreate(params))
          : invalid();
      },
    },
    {
      ...automationDefinitions.proposePatch,
      label: "Propose automation changes",
      async execute(_toolCallId: string, params: unknown) {
        return isAutomationsChatProposePatchParameters(params)
          ? invoke(() => bindings.proposePatch(params))
          : invalid();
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
