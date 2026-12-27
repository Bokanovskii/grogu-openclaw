import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Value } from "typebox/value";
import {
  MAIN_CONNECTOR_DESCRIPTIONS,
  MAIN_CONNECTOR_MESSAGES_TOOL_NAMES,
  MAIN_CONNECTOR_PLUGIN_ID,
  MAIN_CONNECTOR_TOOL_NAMES,
  connectorTopicSelectionProblem,
  isConnectorHostFault,
  messagesWindowProblem,
  personalConnectionsReadParameters,
  rejectedMessagesWindow,
  type MainConnectorReadOutcome,
} from "./contract.ts";
import { describeMainConnectorResult, serializeMainConnectorResult } from "./result.ts";

const connectorDeclarations = MAIN_CONNECTOR_TOOL_NAMES.map((name) => ({
  name,
  description: MAIN_CONNECTOR_DESCRIPTIONS[name],
  parameters: personalConnectionsReadParameters(name),
}));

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
          const bindTopicReads = "bindTopicReads" in binding && binding.bindTopicReads === true;
          return connectorDeclarations
            .filter(({ name }) => names.includes(name))
            .map(({ name, parameters, description }) => ({
              name,
              parameters,
              description,
              label: name,
              async execute(_id, args, signal) {
                context.assertInvocationCurrent();
                const gmail = name === "gmail_read_thread" || name === "gmail_search_threads";
                const topicProblem = connectorTopicSelectionProblem(name, args, bindTopicReads);
                if (topicProblem) {
                  const unavailable = {
                    status: "unavailable" as const,
                    message: topicProblem,
                    ...(gmail && { gmailReadFailure: "gmail-invalid-request" }),
                  };
                  return textResult(
                    gmail ? serializeMainConnectorResult(unavailable) : JSON.stringify(unavailable),
                    unavailable,
                  );
                }
                if (!Value.Check(parameters, args)) {
                  throw new Error(`Invalid ${name} arguments.`);
                }
                const failed = `The ${name} read could not finish. Try again.`;
                const messages = (MAIN_CONNECTOR_MESSAGES_TOOL_NAMES as readonly string[]).includes(
                  name,
                );
                const problem = messages ? messagesWindowProblem(args, Date.now()) : undefined;
                if (problem) {
                  const unavailable = { status: "unavailable" as const, message: problem.message };
                  return textResult(serializeMainConnectorResult(unavailable), {
                    ...unavailable,
                    messagesReadFailure: "invalid-arguments",
                    messagesWindowFailureCode: problem.code,
                  });
                }
                const readArgs =
                  messages && "handle" in args && typeof args.handle === "string"
                    ? { ...args, handle: args.handle.trim() }
                    : args;
                try {
                  const outcome: unknown = await read(name, readArgs, signal);
                  signal?.throwIfAborted();
                  if (!outcome || typeof outcome !== "object" || !("status" in outcome)) {
                    throw new Error(failed);
                  }
                  if (outcome.status === "unavailable") {
                    context.assertInvocationCurrent();
                    const unavailable: MainConnectorReadOutcome = {
                      status: "unavailable",
                      message:
                        "message" in outcome && typeof outcome.message === "string"
                          ? outcome.message
                          : failed,
                      ...("gmailReadFailure" in outcome &&
                        outcome.gmailReadFailure === "gmail-invalid-request" && {
                          gmailReadFailure: outcome.gmailReadFailure,
                        }),
                      ...("messagesReadFailure" in outcome &&
                        outcome.messagesReadFailure === "invalid-arguments" && {
                          messagesReadFailure: outcome.messagesReadFailure,
                        }),
                    };
                    const rejected =
                      messages && unavailable.messagesReadFailure === "invalid-arguments"
                        ? rejectedMessagesWindow(args)
                        : undefined;
                    return textResult(serializeMainConnectorResult(unavailable), {
                      ...unavailable,
                      ...("connectorReadStage" in outcome && {
                        connectorReadStage: outcome.connectorReadStage,
                      }),
                      ...("hostFault" in outcome &&
                        isConnectorHostFault(outcome.hostFault) && {
                          hostFault: outcome.hostFault,
                        }),
                      ...("gmailReadFailure" in outcome && {
                        gmailReadFailure: outcome.gmailReadFailure,
                      }),
                      ...(gmail &&
                        "gmailHttpStatus" in outcome &&
                        typeof outcome.gmailHttpStatus === "number" && {
                          gmailHttpStatus: outcome.gmailHttpStatus,
                        }),
                      ...("messagesReadFailure" in outcome && {
                        messagesReadFailure: outcome.messagesReadFailure,
                      }),
                      ...(rejected && {
                        messagesWindowFailureCode: rejected.code,
                        messagesWindowFailureCount: rejected.count,
                      }),
                    });
                  }
                  if (
                    outcome.status !== "ok" ||
                    !("text" in outcome) ||
                    typeof outcome.text !== "string"
                  ) {
                    throw new Error(failed);
                  }
                  // This check also binds released data to the private transport's revocation guard.
                  assertReleaseCurrent(name);
                  context.assertInvocationCurrent();
                  const { returnedCount, truncated, notice } = describeMainConnectorResult(
                    name,
                    outcome.text,
                  );
                  return textResult(
                    serializeMainConnectorResult({ status: "ok", text: outcome.text }, notice),
                    returnedCount === undefined && !truncated
                      ? undefined
                      : {
                          returnedCount,
                          ...(name === "search_messages" && { truncated }),
                        },
                  );
                } catch {
                  signal?.throwIfAborted();
                  context.assertInvocationCurrent();
                  if (gmail) {
                    const unavailable = {
                      status: "unavailable" as const,
                      message: failed,
                      gmailReadFailure: "gmail-read-not-confirmed",
                    };
                    return textResult(serializeMainConnectorResult(unavailable), unavailable);
                  }
                  throw new Error(failed);
                }
              },
            }));
        },
      },
      {
        names: [...MAIN_CONNECTOR_TOOL_NAMES],
        optional: true,
        declarations: connectorDeclarations,
      },
    );
  },
});
