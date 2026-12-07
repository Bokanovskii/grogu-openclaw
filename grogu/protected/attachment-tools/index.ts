import {
  definePluginEntry,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import {
  ATTACHMENT_PLUGIN_ID,
  ATTACHMENT_TOOL_NAME,
  attachmentReadDefinition,
  isAttachmentRead,
  type AttachmentBindings,
} from "./contract.ts";

function bindingsOf(value: unknown): value is AttachmentBindings {
  return (
    typeof value === "object" &&
    value !== null &&
    "read" in value &&
    typeof value.read === "function"
  );
}

export default definePluginEntry({
  id: ATTACHMENT_PLUGIN_ID,
  name: "Alcove attachments",
  description: "Read admitted protected chat documents without filesystem or network access.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create: (context: OpenClawPluginToolContext<2>) => {
          const bindings = context.toolRuntimeBindings?.[ATTACHMENT_PLUGIN_ID];
          if (!bindingsOf(bindings)) {
            return null;
          }
          return {
            ...attachmentReadDefinition,
            label: "Read attachment",
            async execute(_id: string, input: unknown) {
              context.assertInvocationCurrent();
              if (!isAttachmentRead(input)) {
                throw new Error("Invalid attachment read parameters.");
              }
              const result = await bindings.read(input);
              context.assertInvocationCurrent();
              return textResult(JSON.stringify(result), result);
            },
          };
        },
      },
      { names: [ATTACHMENT_TOOL_NAME], optional: true, declarations: [attachmentReadDefinition] },
    );
  },
});
