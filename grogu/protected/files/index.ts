import {
  ProtectedFileActionSchema,
  isProtectedFileAction,
} from "@openclaw/gateway-protocol/protected";
import {
  definePluginEntry,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Value } from "typebox/value";
import {
  ALCOVE_FILES_PLUGIN_ID,
  ALCOVE_FILE_TOOL_NAME,
  type AlcoveFileBindings,
} from "./contract.ts";
import { unreadableHtmlFileMessage } from "./html-readable.ts";

/**
 * Providers flatten the action union into one object that requires only `action`,
 * so models omit `encoding` for ordinary text. Default it before the strict check.
 */
function prepareFileAction(input: unknown): unknown {
  if (
    typeof input === "object" &&
    input !== null &&
    "action" in input &&
    (input.action === "create" || input.action === "update") &&
    !("encoding" in input)
  ) {
    return { ...input, encoding: "utf8" };
  }
  return input;
}

function invalidFileAction(input: unknown): Error {
  const action =
    typeof input === "object" && input !== null && "action" in input ? input.action : undefined;
  const branch = ProtectedFileActionSchema.anyOf.find(
    (schema) => schema.properties.action.const === action,
  );
  if (!branch) {
    return new Error(
      "Invalid file action. Use list, read, create, update, rename, attach, detach, or delete. No changes were made.",
    );
  }
  const issues = Value.Errors(branch, input)
    .slice(0, 3)
    .map((error) => {
      const path = JSON.stringify((error.instancePath || "/").slice(0, 120));
      if (error.keyword === "additionalProperties") {
        const fields = error.params.additionalProperties
          .slice(0, 3)
          .map((field) => JSON.stringify(field.slice(0, 120)))
          .join(", ");
        return `${path}: unsupported fields ${fields}`;
      }
      return `${path}: ${error.message}`;
    });
  return new Error(
    `Invalid file ${String(action)} action: ${issues.join("; ")}. No changes were made.`,
  );
}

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
              "List or read permitted files, or create a file only when the member requests a durable deliverable. Update, rename, attach, detach or delete only explicitly requested targets. IDs and versions come from this tool. Attach and detach use only the current chat. Create needs filename (letters, digits, dot, dash, underscore; no spaces) and content; encoding defaults to utf8, so use base64 for binary files such as PDF. An HTML file must be a standalone document whose content is static HTML that reads without scripts. A requested script file does not authorize execution. Recurring reports create new final reports, never silently overwrite or delete earlier reports. Do not save internal working content. A committed file does not prove that the reply is complete.",
            parameters: ProtectedFileActionSchema,
            async execute(_toolCallId: string, raw: unknown) {
              context.assertInvocationCurrent();
              const input = prepareFileAction(raw);
              if (!isProtectedFileAction(input)) {
                throw invalidFileAction(input);
              }
              const unreadable = unreadableHtmlFileMessage(input);
              if (unreadable) {
                throw new Error(unreadable);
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
