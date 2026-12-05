import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { ALCOVE_BROWSER_PLUGIN_ID, ALCOVE_BROWSER_TOOL_NAMES } from "./contract.ts";
import { createAlcoveBrowserTools, isAlcoveBrowserBindings } from "./tools.ts";

export default definePluginEntry({
  id: ALCOVE_BROWSER_PLUGIN_ID,
  name: "Alcove Browser",
  description: "Read-only tools for a fresh private browser session in an interactive member chat.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(context) {
          const bindings = context.toolRuntimeBindings?.[ALCOVE_BROWSER_PLUGIN_ID];
          return isAlcoveBrowserBindings(bindings)
            ? createAlcoveBrowserTools(
                () => bindings,
                () => context.assertInvocationCurrent(),
              )
            : null;
        },
      },
      { names: [...ALCOVE_BROWSER_TOOL_NAMES] },
    );
  },
});
