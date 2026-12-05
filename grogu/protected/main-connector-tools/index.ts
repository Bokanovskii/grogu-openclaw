import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { jsonResult, textResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  MAIN_CONNECTOR_PLUGIN_ID,
  MAIN_CONNECTOR_READ_NOT_RELEASED,
  MAIN_CONNECTOR_TOOL_NAMES,
} from "./contract.ts";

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
              try {
                const outcome: unknown = await read(name, signal);
                signal?.throwIfAborted();
                if (!outcome || typeof outcome !== "object" || !("status" in outcome)) {
                  throw new Error(MAIN_CONNECTOR_READ_NOT_RELEASED);
                }
                if (outcome.status === "unavailable") {
                  context.assertInvocationCurrent();
                  return jsonResult({
                    status: "unavailable",
                    message: MAIN_CONNECTOR_READ_NOT_RELEASED,
                  });
                }
                if (
                  outcome.status !== "ok" ||
                  !("text" in outcome) ||
                  typeof outcome.text !== "string"
                ) {
                  throw new Error(MAIN_CONNECTOR_READ_NOT_RELEASED);
                }
                // This check also binds released data to the private transport's revocation guard.
                assertReleaseCurrent(name);
                context.assertInvocationCurrent();
                return textResult(
                  JSON.stringify({
                    status: "ok",
                    result: wrapExternalContent(outcome.text, { source: "api" }),
                  }),
                  undefined,
                );
              } catch {
                throw new Error(MAIN_CONNECTOR_READ_NOT_RELEASED);
              }
            },
          }));
        },
      },
      { names: [...MAIN_CONNECTOR_TOOL_NAMES], optional: true },
    );
  },
});
