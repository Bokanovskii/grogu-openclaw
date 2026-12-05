import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { MAIN_CONNECTOR_PLUGIN_ID, MAIN_CONNECTOR_TOOL_NAMES } from "./contract.ts";

const parameters = Type.Object({}, { additionalProperties: false });
const descriptions = {
  calendar_list_events:
    "Read up to 10 events from the first reviewed calendar over the next 7 days. Call only if useful for the user's request. This takes no arguments; filter the returned events here.",
  gmail_search_threads:
    "Read up to 10 Gmail inbox thread previews from the past 7 days. Call only if useful for the user's request. This takes no arguments; filter the returned subjects and message counts here.",
  recent_messages:
    "Read metadata for up to 10 recent entries from Apple Messages over the past 24 hours: timestamps, incoming or outgoing direction, and whether more rows exist. Call only if useful for the user's request. This takes no arguments and cannot read message text or identify senders.",
};

export default definePluginEntry({
  id: MAIN_CONNECTOR_PLUGIN_ID,
  name: "Alcove Main Connectors",
  description: "Exact read-only operations bound to one owner-private chat turn.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(context) {
          const binding = context.toolRuntimeBindings?.[MAIN_CONNECTOR_PLUGIN_ID];
          if (
            typeof binding !== "object" ||
            binding === null ||
            !("names" in binding) ||
            !Array.isArray(binding.names) ||
            !("read" in binding) ||
            typeof binding.read !== "function" ||
            !("assertReleaseCurrent" in binding) ||
            typeof binding.assertReleaseCurrent !== "function"
          ) {
            return null;
          }
          const { names, read, assertReleaseCurrent } = binding;
          return MAIN_CONNECTOR_TOOL_NAMES.filter((name) => names.includes(name)).map((name) => ({
            name,
            label: name,
            description: descriptions[name],
            parameters,
            async execute(_id, args, signal) {
              context.assertInvocationCurrent();
              if (!Value.Check(parameters, args)) {
                throw new Error("This read does not accept model-supplied arguments.");
              }
              let result: unknown;
              try {
                result = await read(name, signal);
                signal?.throwIfAborted();
                assertReleaseCurrent(name);
              } catch {
                throw new Error("The private connection read was not released.");
              }
              context.assertInvocationCurrent();
              if (typeof result !== "string") {
                throw new Error("The private connection read was not released.");
              }
              return textResult(wrapExternalContent(result, { source: "api" }), undefined);
            },
          }));
        },
      },
      { names: [...MAIN_CONNECTOR_TOOL_NAMES], optional: true },
    );
  },
});
