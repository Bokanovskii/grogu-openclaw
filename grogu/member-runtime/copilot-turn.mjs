import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";

export async function withDisposableCopilotSession({ directory, model, baseUrl }, useSession) {
  const client = new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: directory }),
    github: { useLoggedInUser: false },
  });
  try {
    const session = await client.createSession({
      workingDirectory: directory,
      model,
      github: { capi: { enabled: false }, telemetryEnabled: false },
      inference: {
        defaultProvider: "worker",
        providers: [{ name: "worker", type: "openai", baseUrl, wireApi: "completions" }],
      },
      events: { streaming: true },
      tools: { availableTools: [] },
      permissions: { onRequest: () => ({ kind: "denied-by-rules" }) },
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
