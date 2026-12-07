import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { travelPluginId } from "./index.ts";
import { seatsAeroToolDefinition } from "./seats-aero.ts";

export default definePluginEntry({
  id: travelPluginId,
  name: "Travel",
  description: "On-demand trip planning and Seats.aero award flight search.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(context) {
          const binding = context.toolRuntimeBindings?.[travelPluginId];
          if (
            !binding ||
            typeof binding !== "object" ||
            !("execute" in binding) ||
            typeof binding.execute !== "function"
          ) {
            return null;
          }
          const { execute } = binding;
          return {
            ...seatsAeroToolDefinition,
            label: "Travel awards",
            async execute(_id, args, signal) {
              const text: unknown = await execute(args, {
                signal: signal ?? new AbortController().signal,
                assertCurrent: () => context.assertInvocationCurrent(),
              });
              if (typeof text !== "string") {
                throw new Error("Invalid Travel tool response.");
              }
              return textResult(wrapExternalContent(text, { source: "api" }), undefined);
            },
          };
        },
      },
      {
        names: [seatsAeroToolDefinition.name],
        optional: true,
        declarations: [seatsAeroToolDefinition],
      },
    );
  },
});
