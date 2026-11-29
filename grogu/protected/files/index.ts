import {
  ProtectedFileActionSchema,
  isProtectedFileAction,
} from "@openclaw/gateway-protocol/protected";
import {
  definePluginEntry,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import {
  ALCOVE_FILES_PLUGIN_ID,
  ALCOVE_FILE_TOOL_NAME,
  type AlcoveFileBindings,
} from "./contract.ts";

function bindingsFor(context: OpenClawPluginToolContext<2>): AlcoveFileBindings | undefined {
  const value = context.toolRuntimeBindings?.[ALCOVE_FILES_PLUGIN_ID];
  if (typeof value !== "object" || value === null || !("execute" in value)) {
    return undefined;
  }
  const execute = value.execute;
  return typeof execute === "function"
    ? { execute: async (input) => await execute(input) }
    : undefined;
}
export default definePluginEntry({
  id: ALCOVE_FILES_PLUGIN_ID,
  name: "Alcove Files",
  description: "Requested member deliverables without script execution.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(context) {
          const bindings = bindingsFor(context);
          if (!bindings) {
            return null;
          }
          return {
            name: ALCOVE_FILE_TOOL_NAME,
            label: "File",
            description:
              "List or read permitted files, or create a file only when the member requests a durable deliverable. Update, rename, attach, detach or delete only explicitly requested targets. IDs and versions come from this tool. Attach and detach use only the current chat. A requested script file does not authorize execution. Recurring reports create new final reports, never silently overwrite or delete earlier reports. Do not save internal working content. A committed file does not prove that the reply is complete.",
            parameters: ProtectedFileActionSchema,
            async execute(_toolCallId: string, input: unknown) {
              context.assertInvocationCurrent();
              if (!isProtectedFileAction(input)) {
                throw new Error("Invalid file action. No changes were made.");
              }
              const result = await bindings.execute(input);
              context.assertInvocationCurrent();
              return textResult(JSON.stringify(result), result);
            },
          };
        },
      },
      { names: [ALCOVE_FILE_TOOL_NAME] },
    );
  },
});
