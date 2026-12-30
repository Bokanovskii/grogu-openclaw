import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { refreshPreparedModelRuntimeSnapshots } from "../../src/agents/prepared-model-runtime.js";
import { onAgentEvent } from "../../src/infra/agent-events.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { MemberWorkerFailure, MemberWorkerRetirementError } from "./member-worker-contract.js";
import { nativeSendErrorDiagnostic } from "./native-protected-turn.js";
import { createNativeProtectedTurns } from "./native-turn-runner.js";
import { protectedOpenClawConfig } from "./settings.js";
import {
  syntheticSparkyJournalWorker,
  type FixtureCleanup,
} from "./sharing-fixture.test-support.js";

export const priorResearchMarker = "SYNTHETIC_PRIOR_RESEARCH_REPORT";

/** A local provider exercises the real runner, scoped tools, and saved result. */
export type SyntheticModelResponder = (
  body: Record<string, unknown>,
  respond: (delta: object, finished: boolean, promptTokens?: number) => void,
) => void | Promise<void>;

export async function canonicalProtectedTurns(
  t: FixtureCleanup,
  stateDir: string,
  completion: "active" | "main" | "linked" = "active",
  responder?: SyntheticModelResponder,
  notify = false,
  includeMainConnectors = false,
  toolHosts?: Pick<Parameters<typeof createNativeProtectedTurns>[0], "scripts"> & {
    nativeDispatcher: "public";
    providerRequestBytes?: number;
    supportsImages?: boolean;
  },
  modelId = "synthetic",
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
        if (bytes > (toolHosts?.providerRequestBytes ?? 512_000)) {
          throw new Error("Synthetic provider request exceeds its proof budget.");
        }
        parts.push(Buffer.from(part));
      }
      const text = Buffer.concat(parts).toString("utf8");
      const body: unknown = JSON.parse(text);
      assert.ok(isRecord(body) && Array.isArray(body.messages));
      assert.ok(
        requests.length < (responder ? 128 : 12),
        "Synthetic provider request budget exhausted.",
      );
      requests.push(text);
      const respond = (delta: object, finished: boolean, promptTokens?: number) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({
            id: `synthetic-completion-${requests.length}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: modelId,
            choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }],
            ...(promptTokens === undefined
              ? {}
              : {
                  usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: 1,
                    total_tokens: promptTokens + 1,
                  },
                }),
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
          `The turn must receive its lane tool; received ${[...names].join(", ")}.`,
        );
        assert.ok(
          names.has("notification_decision"),
          "The turn must receive a live decision grant.",
        );
        assert.ok(names.has("sessions_send"), "The turn must receive host-owned result posting.");
        const send = body.tools.find(
          (tool) =>
            isRecord(tool) && isRecord(tool.function) && tool.function.name === "sessions_send",
        );
        assert.ok(isRecord(send) && isRecord(send.function) && isRecord(send.function.parameters));
        const { properties } = send.function.parameters;
        assert.ok(isRecord(properties) && isRecord(properties.topicIds));
        assert.equal(properties.topicIds.minItems, 1);
        assert.equal(properties.topicIds.maxItems, 1);
        assert.equal("contextId" in properties, false);
        assert.ok(
          names.has("sessions_history") && names.has("sessions_list"),
          "Managed Research has the same session tools as a regular member automation.",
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
          "The real turn tool must read the admitted topic.",
        );
        assert.equal(due.topics.length, 1);
        const topic = due.topics[0];
        assert.ok(isRecord(topic) && typeof topic.title === "string");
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
        const stageCalls = calls.filter(
          (call) =>
            isRecord(call) && isRecord(call.function) && call.function.name === "sessions_send",
        );
        if (stageCalls.length === 0) {
          topicTitles.push(topic.title);
          const completeCall = researchCalls.find((item) => item.action === "lookup")?.call;
          const completeMessage = isRecord(completeCall)
            ? body.messages.find(
                (message) =>
                  isRecord(message) &&
                  message.role === "tool" &&
                  message.tool_call_id === completeCall.id,
              )
            : undefined;
          const completed: unknown =
            isRecord(completeMessage) && typeof completeMessage.content === "string"
              ? JSON.parse(completeMessage.content)
              : undefined;
          assert.ok(isRecord(completed) && typeof completed.id === "string");
          assert.equal("deliveryContextId" in completed, false);
          const linked: unknown[] = Array.isArray(completed.sessionRefs)
            ? completed.sessionRefs
            : [];
          const destination = linked[0];
          if (completion === "linked") {
            assert.equal(linked.length, 1);
            assert.ok(isRecord(destination) && typeof destination.sessionId === "string");
            assert.deepEqual(topic.sessionRefs, [{ sessionId: destination.sessionId }]);
          }
          respond(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "synthetic-main-stage",
                  type: "function",
                  function: {
                    name: "sessions_send",
                    arguments: JSON.stringify({
                      sessionKey: "main",
                      topicIds: [completed.id],
                      ...(completion === "active" && { suggestScheduledCheck: true }),
                      message:
                        "[[GROGU_NOTIFICATION]]\nSynthetic queued Research finding.\n[[/GROGU_NOTIFICATION]]",
                    }),
                  },
                },
                ...(completion === "linked" && isRecord(destination)
                  ? [
                      {
                        index: 1,
                        id: "synthetic-linked-stage",
                        type: "function",
                        function: {
                          name: "sessions_send",
                          arguments: JSON.stringify({
                            topicIds: [completed.id],
                            sessionKey: destination.sessionId,
                            message: "Synthetic queued linked Research finding.",
                          }),
                        },
                      },
                    ]
                  : []),
              ],
            },
            false,
          );
          return;
        }
        for (const stageCall of stageCalls) {
          assert.ok(isRecord(stageCall) && typeof stageCall.id === "string");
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
              staged.state === "pending-source-commit",
            "The native turn must stage an admitted operation, not fabricate a delivery receipt.",
          );
          assert.equal("receipt" in staged, false);
          if (isRecord(stageCall.function) && typeof stageCall.function.arguments === "string") {
            const args: unknown = JSON.parse(stageCall.function.arguments);
            if (isRecord(args) && args.sessionKey === "main") {
              assert.ok(typeof staged.message === "string");
              assert.match(staged.message, /post to Main is queued/u);
            }
          }
          if (!researchCalls.some((item) => item.action === "complete")) {
            stagedOperations.push(staged.operationId);
          }
        }
        if (completeTopics) {
          const completed = researchCalls.find((item) => item.action === "complete");
          if (!completed) {
            respond(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "synthetic-topic-completion",
                    type: "function",
                    function: {
                      name: "research_topics",
                      arguments: JSON.stringify({
                        action: "complete",
                        completions: [
                          {
                            id: "scheduled-ready",
                            expectedRevision: 1,
                            reason: "Synthetic evidence answers the recorded question.",
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
              false,
            );
            return;
          }
          const result = body.messages.find(
            (message) => isRecord(message) && message.tool_call_id === completed.call.id,
          );
          assert.ok(isRecord(result) && typeof result.content === "string");
          assert.deepEqual(JSON.parse(result.content), {
            topics: [{ id: "scheduled-ready", deleted: true }],
          });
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
              {
                index: 2,
                id: "synthetic-topic-read",
                type: "function",
                function: {
                  name: "research_topics",
                  arguments: JSON.stringify({ action: "lookup", id: "scheduled-ready" }),
                },
              },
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
  const config = protectedOpenClawConfig(stateDir, process.cwd(), includeMainConnectors);
  if (includeMainConnectors) {
    config.diagnostics = {
      enabled: true,
      otel: { enabled: true, captureContent: true },
    };
  }
  config.agents = {
    ...config.agents,
    defaults: {
      ...config.agents?.defaults,
      model: { primary: `sparky/${modelId}` },
      compaction: {
        ...config.agents?.defaults?.compaction,
        ...(includeMainConnectors ? { keepRecentTokens: 32 } : {}),
      },
    },
  };
  config.models = {
    mode: "replace",
    providers: {
      sparky: {
        baseUrl: `${toolHosts?.nativeDispatcher ? "https" : "http"}://127.0.0.1:${address.port}/v1`,
        api: "openai-completions",
        models: [
          {
            id: modelId,
            name: "Synthetic",
            reasoning: true,
            input: toolHosts?.supportsImages ? ["text", "image"] : ["text"],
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
  const turnOptions = {
    config,
    workspaceDir,
    agentDir,
    models: [
      {
        provider: "sparky",
        id: modelId,
        label: "Synthetic",
        thinking: { levels: ["medium"], default: "medium" },
        ...(toolHosts?.supportsImages && {
          attachments: { inputs: ["text", "image"], maxImages: 2 },
        }),
      },
    ],
    resolveSparkyKey: async () => "synthetic-proof-key",
  } satisfies Omit<Parameters<typeof createNativeProtectedTurns>[0], "scripts">;
  const scripts = toolHosts?.scripts ?? {
    ...createProtectedScriptBroker({
      enabled: false,
      onCleanupError: (error) => assert.fail(String(error)),
    }),
    ...syntheticSparkyJournalWorker(`http://127.0.0.1:${address.port}/v1`, "synthetic-proof-key"),
  };
  const turns = createNativeProtectedTurns({ ...turnOptions, scripts });
  return {
    scripts,
    requests,
    modelBaseUrl: config.models.providers?.sparky?.baseUrl,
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
            error instanceof MemberWorkerFailure || error instanceof MemberWorkerRetirementError
              ? nativeSendErrorDiagnostic(error)
              : error instanceof Error && error.cause instanceof Error
                ? error.cause.message
                : String(error),
          );
          throw error;
        }
      },
    },
  };
}
