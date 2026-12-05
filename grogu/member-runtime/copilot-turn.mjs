import { addAbortListener } from "node:events";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";

const alcoveIdentity = [
  "You are Alcove, an assistant for everyday work and research.",
  "Answer directly in plain language. Use the tools available in this session when they help.",
  "Load task-specific guidance when needed. Do not claim an action succeeded unless a tool confirms it.",
].join("\n");

async function withDisposableCopilotSession({ directory, model, baseUrl, tools }, useSession) {
  const toolNames = new Set(tools.map(({ name }) => name));
  const client = new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: directory }),
    github: { useLoggedInUser: false },
  });
  try {
    const session = await client.createSession({
      workingDirectory: directory,
      model,
      systemMessage: {
        mode: "customize",
        sections: {
          identity: { action: "replace", content: alcoveIdentity },
          environment_context: { action: "remove" },
          code_change_rules: { action: "remove" },
        },
      },
      github: { capi: { enabled: false }, telemetryEnabled: false },
      inference: {
        defaultProvider: "worker",
        providers: [{ name: "worker", type: "openai", baseUrl, wireApi: "completions" }],
      },
      events: { streaming: true },
      tools: {
        definitions: tools,
        availableTools: [...toolNames].map((name) => `custom:${name}`),
      },
      permissions: {
        onRequest: (request) =>
          request.kind === "custom-tool" &&
          !request.managedApprovalRequired &&
          toolNames.has(request.toolName)
            ? { kind: "approve-once" }
            : { kind: "denied-by-rules" },
      },
    });
    try {
      return await useSession(session);
    } finally {
      await session.disconnect();
    }
  } finally {
    await client.stop();
  }
}

export async function runCopilotTurn({
  directory,
  model,
  baseUrl,
  prompt,
  timeoutMs,
  signal,
  onDelta,
  onUsage,
  tools = [],
}) {
  signal.throwIfAborted();
  return withDisposableCopilotSession({ directory, model, baseUrl, tools }, async (session) => {
    signal.throwIfAborted();
    let deliveryError;
    let abort;
    const stop = () => {
      abort ??= session.abort().then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error }),
      );
    };
    const unsubscribe = session.on((event) => {
      if (event.agentId || signal.aborted || deliveryError) {
        return;
      }
      try {
        if (event.type === "assistant.message_delta") {
          onDelta(event.data.deltaContent);
        } else if (event.type === "assistant.usage" && onUsage) {
          const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = event.data;
          onUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
        }
      } catch (error) {
        deliveryError = { error };
        stop();
      }
    });
    const cancellation = addAbortListener(signal, stop);
    const outcome = await session.sendAndWait({ prompt }, timeoutMs).then(
      (message) => ({ ok: true, message }),
      (error) => ({ ok: false, error }),
    );
    cancellation[Symbol.dispose]();
    unsubscribe();
    const stopped = await abort;
    if (stopped?.ok === false) {
      throw stopped.error;
    }
    if (deliveryError) {
      throw deliveryError.error;
    }
    signal.throwIfAborted();
    if (!outcome.ok) {
      throw outcome.error;
    }
    if (!outcome.message) {
      throw new Error("Copilot did not return an assistant response.");
    }
    return outcome.message.data.content;
  });
}
