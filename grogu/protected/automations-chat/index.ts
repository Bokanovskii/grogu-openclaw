import {
  ProtectedAutomationStartRequestSchema,
  isProtectedAutomationStartRequest,
} from "@openclaw/gateway-protocol/protected";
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
  AUTOMATIONS_AUTHORING_TOOL_NAMES,
  AUTOMATIONS_CHAT_TOOL_NAMES,
  AUTOMATIONS_CHAT_PLUGIN_ID,
  AUTOMATIONS_START_TOOL_NAME,
  AUTOMATIONS_UPDATE_TOOL_NAME,
  AUTOMATIONS_RUN_TOOL_NAME,
  AutomationsAuthoringReadParametersSchema,
  AutomationsAuthoringSaveParametersSchema,
  AutomationsAuthoringUpdateParametersSchema,
  AutomationsChatListParametersSchema,
  AutomationsChatProposeCreateParametersSchema,
  AutomationsChatProposePatchParametersSchema,
  AutomationsChatReadParametersSchema,
  AutomationsChatRunParametersSchema,
  AutomationsChatUpdateParametersSchema,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  isAutomationsAuthoringSaveParameters,
  isAutomationsAuthoringUpdateParameters,
  isAutomationsChatListParameters,
  isAutomationsChatProposeCreateParameters,
  isAutomationsChatProposePatchParameters,
  isAutomationsChatReadParameters,
  isAutomationsChatRunParameters,
  isAutomationsChatUpdateParameters,
  type AutomationsAuthoringBindings,
  type AutomationsChatBindings,
} from "./contract.ts";
import { createNextCheckTool, nextCheckDefinition } from "./next-check.ts";
import {
  createNotificationDecisionTool,
  notificationDecisionDefinition,
} from "./notification-decision.ts";

const automationDefinitions = {
  start: {
    name: AUTOMATIONS_START_TOOL_NAME,
    description:
      "Only for the member's explicit request to create or start an automation: save a complete private definition and activate it when start is true, without a second approval. For draft-only requests use start false. Never invent a location, credential or required context. Retain the same requestId and exact draft after an uncertain result; retry this operation, never create a new one. Report the server receipt's actual status, defaults and next check. Queued means nothing is saved or started yet; Main will show the settled receipt. This does not authorize publication or deletion.",
    parameters: ProtectedAutomationStartRequestSchema,
  },
  update: {
    name: AUTOMATIONS_UPDATE_TOOL_NAME,
    description:
      "Apply changes the member explicitly asked for to one of their automations. Read it first and pass its version. To link or unlink Research topics, send the full revised researchTopicIds list, or [] to clear it. Only an updated result changed anything; report what it returned.",
    parameters: AutomationsChatUpdateParametersSchema,
  },
  run: {
    name: AUTOMATIONS_RUN_TOOL_NAME,
    description:
      "Only when the member explicitly asks to run one of their automations now: queue one run. A queued result means it started; its result arrives in Main later, so do not describe findings yet.",
    parameters: AutomationsChatRunParametersSchema,
  },
  list: {
    name: "automations_list",
    description:
      "List this member's private automations and their current enabled state. Use this result instead of earlier chat messages or run reports when saying what is active or paused.",
    parameters: AutomationsChatListParametersSchema,
  },
  read: {
    name: "automations_read",
    description:
      "Read one of this member's private automations, including its current enabled state. Use this result instead of earlier chat messages or run reports. Other members' automations are not visible.",
    parameters: AutomationsChatReadParametersSchema,
  },
  proposeCreate: {
    name: "automations_propose_create",
    description:
      "Validate and propose a paused private automation. This is only a suggestion; it is never saved or scheduled.",
    parameters: AutomationsChatProposeCreateParametersSchema,
  },
  proposePatch: {
    name: "automations_propose_patch",
    description:
      "Propose changes to one of this member's paused private automations. The proposal cannot turn it on and is never saved.",
    parameters: AutomationsChatProposePatchParametersSchema,
  },
  draftRead: {
    name: "automation_draft_read",
    description:
      "Read the automation draft the member is editing now, its draft revision, and its saved record if one exists.",
    parameters: AutomationsAuthoringReadParametersSchema,
  },
  draftUpdate: {
    name: "automation_draft_update",
    description:
      "Replace the member's unsaved automation draft with the complete revision. Include relevant topic IDs in researchTopicIds for a member-context draft. On draft_updated the app shows the card; nothing is saved or scheduled.",
    parameters: AutomationsAuthoringUpdateParametersSchema,
  },
  draftSave: {
    name: "automation_draft_save",
    description:
      "Only when the member explicitly asks to save: save the unchanged draft they sent this turn as a paused automation. Call directly without reading the revision first. A changed or incomplete draft is refused. This never turns the automation on.",
    parameters: AutomationsAuthoringSaveParametersSchema,
  },
};

function isAutomationsAuthoringBindings(value: unknown): value is AutomationsAuthoringBindings {
  return (
    typeof value === "object" &&
    value !== null &&
    "authoring" in value &&
    value.authoring === "automation" &&
    "read" in value &&
    typeof value.read === "function" &&
    "update" in value &&
    typeof value.update === "function" &&
    "save" in value &&
    typeof value.save === "function"
  );
}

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
  const draft =
    "draft" in bindings && isAutomationsAuthoringBindings(bindings.draft) ? bindings.draft : null;
  if (!chat && !draft) {
    return null;
  }
  return [
    ...(chat ? createChatTools(context, chat) : []),
    ...(draft ? createAuthoringTools(context, draft) : []),
  ];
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
    ...(bindings.start
      ? [
          {
            ...automationDefinitions.start,
            label: "Create automation",
            async execute(_toolCallId: string, params: unknown) {
              return isProtectedAutomationStartRequest(params)
                ? invoke(() => bindings.start!(params))
                : invalid();
            },
          },
        ]
      : []),
    ...(bindings.update
      ? [
          {
            ...automationDefinitions.update,
            label: "Update automation",
            async execute(_toolCallId: string, params: unknown) {
              const update = bindings.update!;
              return isAutomationsChatUpdateParameters(params)
                ? invoke(() => update(params))
                : invalid();
            },
          },
        ]
      : []),
    ...(bindings.run
      ? [
          {
            ...automationDefinitions.run,
            label: "Run automation now",
            async execute(_toolCallId: string, params: unknown) {
              const run = bindings.run!;
              return isAutomationsChatRunParameters(params) ? invoke(() => run(params)) : invalid();
            },
          },
        ]
      : []),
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

function createAuthoringTools(
  context: OpenClawPluginToolContext<2>,
  bindings: AutomationsAuthoringBindings,
) {
  const invoke = async <T>(run: () => Promise<T>) => {
    context.assertInvocationCurrent();
    const result = await run();
    context.assertInvocationCurrent();
    return textResult(JSON.stringify(result), result);
  };
  const invalid = () =>
    textResult("Invalid automation draft request. No changes were made.", {
      status: "invalid",
      writeApplied: false,
    });
  return [
    {
      ...automationDefinitions.draftRead,
      label: "Read automation draft",
      async execute() {
        return invoke(() => bindings.read());
      },
    },
    {
      ...automationDefinitions.draftUpdate,
      label: "Update automation draft",
      async execute(_toolCallId: string, params: unknown) {
        return isAutomationsAuthoringUpdateParameters(params)
          ? invoke(() => bindings.update(params))
          : invalid();
      },
    },
    {
      ...automationDefinitions.draftSave,
      label: "Save automation draft",
      async execute(_toolCallId: string, params: unknown) {
        return isAutomationsAuthoringSaveParameters(params)
          ? invoke(() => bindings.save(params))
          : invalid();
      },
    },
  ];
}

export default definePluginEntry({
  id: AUTOMATIONS_CHAT_PLUGIN_ID,
  name: "Alcove Automations Chat",
  description: "Member-scoped automation reads, creation, proposals, and authoring drafts.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create: (context) => createTools(context),
      },
      {
        names: [...AUTOMATIONS_CHAT_TOOL_NAMES, ...AUTOMATIONS_AUTHORING_TOOL_NAMES],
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
