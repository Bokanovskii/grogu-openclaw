import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { refreshPreparedModelRuntimeSnapshots } from "../../src/agents/prepared-model-runtime.js";
import { onAgentEvent } from "../../src/infra/agent-events.js";
import { protectedOpenClawConfig } from "./settings.js";
import type { FixtureCleanup } from "./sharing-fixture.test-support.js";
import { createCanonicalProtectedTurns } from "./turns.js";

export const priorResearchMarker = "SYNTHETIC_PRIOR_RESEARCH_REPORT";

/** A local provider exercises the real runner, child admission, tools, and saved result. */
export type SyntheticModelResponder = (
  body: Record<string, unknown>,
  respond: (delta: object, finished: boolean) => void,
) => void | Promise<void>;

export async function canonicalProtectedTurns(
  t: FixtureCleanup,
  stateDir: string,
  completion: "active" | "main" | "linked" = "active",
  responder?: SyntheticModelResponder,
  notify = false,
) {
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  if (previousStateDir !== stateDir) {
    process.env.OPENCLAW_STATE_DIR = stateDir;
    t.after(() => {
      if (previousStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousStateDir;
      }
    });
  }
  const completeTopics = completion !== "active";
  const requests: string[] = [];
  let completedRequests = 0;
  const errors: string[] = [];
  const topicTitles: string[] = [];
  const stagedOperations: string[] = [];
  t.after(
    onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data.phase === "error" && errors.length < 8) {
        errors.push(JSON.stringify(event.data));
      }
    }),
  );
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      assert.equal(request.headers.authorization, "Bearer synthetic-proof-key");
      const parts: Buffer[] = [];
      let bytes = 0;
      for await (const part of request) {
        bytes += Buffer.byteLength(part);
        if (bytes > 512_000) {
          throw new Error("Synthetic provider request exceeds its proof budget.");
        }
        parts.push(Buffer.from(part));
      }
      const text = Buffer.concat(parts).toString("utf8");
      const body: unknown = JSON.parse(text);
      assert.ok(isRecord(body) && Array.isArray(body.messages));
      if (!responder) {
        assert.equal(
          text.includes(priorResearchMarker),
          false,
          "A fresh child cannot read prior run reports.",
        );
      }
      assert.ok(
        requests.length < (responder ? 128 : 8),
        "Synthetic provider request budget exhausted.",
      );
      requests.push(text);
      const respond = (delta: object, finished: boolean) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({
            id: `synthetic-completion-${requests.length}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: "synthetic",
            choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }],
          })}\n\ndata: [DONE]\n\n`,
        );
        completedRequests += 1;
      };
      if (responder) {
        await responder(body, respond);
        return;
      }
      const hasToolResult = body.messages.some(
        (message) => isRecord(message) && message.role === "tool",
      );
      if (!hasToolResult) {
        assert.ok(Array.isArray(body.tools));
        const names = new Set(
          body.tools.flatMap((tool) =>
            isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === "string"
              ? [tool.function.name]
              : [],
          ),
        );
        assert.ok(
          names.has("research_topics"),
          `The child must receive its lane tool; received ${[...names].join(", ")}.`,
        );
        assert.ok(
          names.has("notification_decision"),
          "The child must receive a live decision grant.",
        );
        assert.equal(
          names.has("sessions_history") || names.has("sessions_list"),
          false,
          "A managed pass cannot read shared run-chat history across Research lanes.",
        );
      } else {
        const calls = body.messages.flatMap((message) =>
          isRecord(message) && message.role === "assistant" && Array.isArray(message.tool_calls)
            ? message.tool_calls
            : [],
        );
        const researchCalls = calls.flatMap((call) => {
          if (
            !isRecord(call) ||
            !isRecord(call.function) ||
            call.function.name !== "research_topics" ||
            typeof call.function.arguments !== "string"
          ) {
            return [];
          }
          const argumentsValue: unknown = JSON.parse(call.function.arguments);
          return isRecord(argumentsValue) ? [{ call, action: argumentsValue.action }] : [];
        });
        const dueCall = researchCalls.find((item) => item.action === "due")?.call;
        assert.ok(isRecord(dueCall) && typeof dueCall.id === "string");
        const dueMessage = body.messages.find(
          (message) =>
            isRecord(message) && message.role === "tool" && message.tool_call_id === dueCall.id,
        );
        assert.ok(
          isRecord(dueMessage) && typeof dueMessage.content === "string",
          `Research tool result: ${JSON.stringify(dueMessage)}`,
        );
        const due: unknown = JSON.parse(dueMessage.content);
        assert.ok(isRecord(due) && Array.isArray(due.topics));
        assert.ok(
          due.topics.some((topic) => isRecord(topic) && topic.id === "scheduled-ready"),
          "The real child tool must read the admitted topic.",
        );
        assert.equal(due.topics.length, 1);
        const topic = due.topics[0];
        assert.ok(isRecord(topic) && typeof topic.title === "string");
        topicTitles.push(topic.title);
        const decisionCall = calls.find(
          (call) =>
            isRecord(call) &&
            isRecord(call.function) &&
            call.function.name === "notification_decision",
        );
        assert.ok(isRecord(decisionCall) && typeof decisionCall.id === "string");
        const decisionMessage = body.messages.find(
          (message) =>
            isRecord(message) &&
            message.role === "tool" &&
            message.tool_call_id === decisionCall.id,
        );
        assert.ok(isRecord(decisionMessage) && typeof decisionMessage.content === "string");
        const decision: unknown = JSON.parse(decisionMessage.content);
        assert.ok(
          isRecord(decision) && decision.status === "decided" && decision.notify === notify,
        );
        const stageCalls = researchCalls.filter(
          (item) => item.action === "notify_main" || item.action === "post_update",
        );
        if (completion === "linked" && stageCalls.length === 0) {
          const completeCall = researchCalls.find((item) => item.action === "complete")?.call;
          assert.ok(isRecord(completeCall) && typeof completeCall.id === "string");
          const completeMessage = body.messages.find(
            (message) =>
              isRecord(message) &&
              message.role === "tool" &&
              message.tool_call_id === completeCall.id,
          );
          assert.ok(isRecord(completeMessage) && typeof completeMessage.content === "string");
          const completed: unknown = JSON.parse(completeMessage.content);
          assert.ok(
            isRecord(completed) &&
              completed.status === "completion_pending" &&
              typeof completed.completionId === "string" &&
              typeof completed.revision === "number" &&
              Array.isArray(completed.destinations),
          );
          const linked = completed.destinations.filter(
            (destination) => isRecord(destination) && destination.kind === "session",
          );
          assert.equal(linked.length, 1);
          const destination = linked[0];
          assert.ok(
            isRecord(destination) &&
              typeof destination.sessionKey === "string" &&
              typeof destination.sessionId === "string",
          );
          respond(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "synthetic-main-stage",
                  type: "function",
                  function: {
                    name: "research_topics",
                    arguments: JSON.stringify({
                      action: "notify_main",
                      id: topic.id,
                      expectedRevision: completed.revision,
                      operationId: "native-main-finding",
                      message: "Synthetic queued Research finding.",
                    }),
                  },
                },
                {
                  index: 1,
                  id: "synthetic-linked-stage",
                  type: "function",
                  function: {
                    name: "research_topics",
                    arguments: JSON.stringify({
                      action: "post_update",
                      id: topic.id,
                      expectedRevision: completed.revision,
                      completionId: completed.completionId,
                      operationId: "native-linked-finding",
                      sessionKey: destination.sessionKey,
                      sessionId: destination.sessionId,
                      message: "Synthetic queued linked Research finding.",
                    }),
                  },
                },
              ],
            },
            false,
          );
          return;
        }
        assert.ok(stageCalls.some((item) => item.action === "notify_main"));
        for (const { call: stageCall } of stageCalls) {
          assert.ok(typeof stageCall.id === "string");
          const stageMessage: unknown = body.messages.find(
            (message) =>
              isRecord(message) && message.role === "tool" && message.tool_call_id === stageCall.id,
          );
          assert.ok(isRecord(stageMessage) && typeof stageMessage.content === "string");
          const staged: unknown = JSON.parse(stageMessage.content);
          assert.ok(
            isRecord(staged) &&
              staged.status === "staged" &&
              typeof staged.operationId === "string" &&
              /^[a-f0-9]{64}$/u.test(staged.operationId) &&
              staged.replayed === false,
            "The native child must stage an admitted operation, not fabricate a delivery receipt.",
          );
          assert.equal("receipt" in staged, false);
          stagedOperations.push(staged.operationId);
        }
      }
      const delta = hasToolResult
        ? { content: priorResearchMarker }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "synthetic-research-due",
                type: "function",
                function: {
                  name: "research_topics",
                  arguments: JSON.stringify({ action: "due", limit: 1 }),
                },
              },
              {
                index: 1,
                id: "synthetic-notification",
                type: "function",
                function: {
                  name: "notification_decision",
                  arguments: JSON.stringify({ notify }),
                },
              },
              ...(completeTopics
                ? [
                    {
                      index: 2,
                      id: "synthetic-topic-completion",
                      type: "function",
                      function: {
                        name: "research_topics",
                        arguments: JSON.stringify({
                          action: "complete",
                          id: "scheduled-ready",
                          expectedRevision: 1,
                          reason: "Synthetic evidence answers the recorded question.",
                        }),
                      },
                    },
                  ]
                : []),
              ...(completion !== "linked"
                ? [
                    {
                      index: completeTopics ? 3 : 2,
                      id: "synthetic-main-stage",
                      type: "function",
                      function: {
                        name: "research_topics",
                        arguments: JSON.stringify({
                          action: "notify_main",
                          id: "scheduled-ready",
                          expectedRevision: completeTopics ? 2 : 1,
                          operationId: "native-main-finding",
                          message: "Synthetic queued Research finding.",
                        }),
                      },
                    },
                  ]
                : []),
            ],
          };
      respond(delta, hasToolResult);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Synthetic provider failed.");
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: error instanceof Error ? error.message : "Synthetic provider failed." },
        }),
      );
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = protectedOpenClawConfig(stateDir, process.cwd());
  config.agents = {
    ...config.agents,
    defaults: {
      ...config.agents?.defaults,
      model: { primary: "sparky/synthetic" },
    },
  };
  config.models = {
    mode: "replace",
    providers: {
      sparky: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-completions",
        models: [
          {
            id: "synthetic",
            name: "Synthetic",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 4096,
          },
        ],
      },
    },
  };
  const workspaceDir = path.join(stateDir, "workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const configPath = path.join(stateDir, "openclaw.json");
  const previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  t.after(() => {
    if (previousConfigPath === undefined) {
      delete process.env.OPENCLAW_CONFIG_PATH;
    } else {
      process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
    }
  });
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    startup: true,
    catalogMode: "static",
    allowGatewaySubagentBinding: false,
    defaultWorkspaceDir: workspaceDir,
  });
  const turns = createCanonicalProtectedTurns({
    config,
    workspaceDir,
    agentDir,
    models: [
      {
        provider: "sparky",
        id: "synthetic",
        label: "Synthetic",
        thinking: { levels: ["medium"], default: "medium" },
      },
    ],
    resolveSparkyKey: async () => "synthetic-proof-key",
  });
  return {
    requests,
    get completedRequests() {
      return completedRequests;
    },
    errors,
    topicTitles,
    stagedOperations,
    turns: {
      ...turns,
      async run(turn: Parameters<typeof turns.run>[0]) {
        try {
          await turns.run(turn);
        } catch (error) {
          errors.push(
            error instanceof Error && error.cause instanceof Error
              ? error.cause.message
              : String(error),
          );
          throw error;
        }
      },
    },
  };
}
