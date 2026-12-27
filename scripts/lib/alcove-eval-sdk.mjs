import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readEvalTurn, requireResponse } from "./alcove-eval-lane.mjs";

export async function openSdkLane({ commit, archive }, model) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const verify = () => {
    if (archive) {
      assert.equal(
        readFileSync(".alcove-eval-commit", "utf8").trim(),
        commit,
        "Archive pin changed.",
      );
      return;
    }
    assert.equal(git("rev-parse", "HEAD"), commit, "Run from the pinned source checkout.");
    assert.equal(
      git(
        "status",
        "--porcelain",
        "--untracked-files=no",
        "--",
        "src",
        "grogu/protected",
        "grogu/member-runtime",
        "grogu/plugins",
        ":(exclude)grogu/protected/README.md",
      ),
      "",
      "Commit runtime edits before measuring a revision.",
    );
  };
  verify();
  const token = process.env.GH_TOKEN;
  assert(token, "Load the authorized Copilot credential in GH_TOKEN.");
  const from = (file) => import(pathToFileURL(resolve(file)).href);
  const require = createRequire(resolve("grogu/member-runtime/package.json"));
  const { Value } = require("typebox/value");
  const { CopilotClient, RuntimeConnection } = await import(
    pathToFileURL(require.resolve("@microsoft/copilot-sdk")).href
  );
  const dir = await mkdtemp(join(tmpdir(), "alcove-eval-"));
  const stateDir = join(dir, "state");
  const scope = new AsyncDisposableStack();
  scope.defer(() => rm(dir, { recursive: true, force: true }));
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
    const previous = process.env[key];
    scope.defer(() => {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    });
  }
  // Set the synthetic paths before importing any runtime modules.
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = join(dir, "no-config.json");
  try {
    const [
      { createSharingFixture, publishSyntheticReply },
      { useTestStorageKey },
      { createTestPluginApi },
      { nativeHostToolFailureReason, projectNativeToolDefinitions },
      { createNativeCopilotSession },
      { turnAgentPrompt },
    ] = await Promise.all([
      from("grogu/protected/sharing-fixture.test-support.ts"),
      from("grogu/protected/storage-key.test-support.ts"),
      from("src/plugin-sdk/plugin-test-api.ts"),
      from("grogu/protected/native-protected-turn.ts"),
      from("grogu/member-runtime/copilot-turn.mjs"),
      from("grogu/protected/turn-runner-context.ts"),
    ]);
    async function factory(id, entry, options, accepts = () => true) {
      const { default: plugin } = await from(entry);
      let toolFactory;
      plugin.register(
        createTestPluginApi({
          id,
          runtimeSource: resolve(entry),
          ...options,
          registerTool(value, registration) {
            if (accepts(registration)) {
              toolFactory = value;
            }
          },
        }),
      );
      assert(toolFactory, `No registered ${id} tool factory.`);
      return toolFactory;
    }
    const research = await factory("research-topics", "grogu/plugins/research-topics/index.ts", {
      pluginConfig: { ledgerMode: "member" },
    });
    const { describeInvalidRequest, readResearchCheckRefusal } = await from(
      "grogu/plugins/research-topics/schema.ts",
    );
    const { truncateUtf8Prefix } = await from("src/utils/utf8-truncate.ts");
    const { compactResearchReadReply, observeResearchRevisions } = await from(
      "grogu/protected/research-lookup-reply.ts",
    );
    const { MEMBER_WORKER_TOOL_RESULT_BYTES } = await from(
      "grogu/protected/member-worker-contract.ts",
    );
    const { AUTOMATIONS_CHAT_PLUGIN_ID: proposalId } = await from(
      "grogu/protected/automations-chat/contract.ts",
    );
    const proposal = await factory(
      proposalId,
      "grogu/protected/automations-chat/index.ts",
      {},
      (registration) => registration?.names?.includes("automations_propose"),
    );
    const storage = await useTestStorageKey(
      { after: (callback) => scope.defer(callback) },
      stateDir,
    );
    let active;
    const traces = new Map();
    const { app, call } = await createSharingFixture(
      {
        after: (callback) => storage.defer(callback),
        diagnostic: (message) => process.stderr.write(`${message}\n`),
      },
      async (turn) => {
        const scheduled = turn.automationContextAccess !== undefined;
        if (scheduled && turn.automationTrigger !== "manual") {
          return;
        }
        const attempt = active ?? (scheduled ? { events: [], model: model.id } : undefined);
        assert(
          attempt && (scheduled || turn.input.text === attempt.text),
          "Received an unexpected synthetic turn.",
        );
        const revisions = observeResearchRevisions
          ? new Map(turn.assignedTopicRevisions)
          : undefined;
        const topicTool = research.create({
          sessionKey: turn.target.sessionKey,
          sessionId: turn.id,
          assertInvocationCurrent: turn.assertCurrent,
          toolRuntimeBindings: {
            "research-topics": revisions
              ? { ...turn.researchTopics, observedRevisions: revisions }
              : turn.researchTopics,
          },
        });
        assert(topicTool && !Array.isArray(topicTool));
        if (attempt.seed) {
          const details = (await topicTool.execute(randomUUID(), attempt.seed)).details;
          assert.equal(details?.id, attempt.seed.id, "The real tool did not seed the topic.");
          await publishSyntheticReply(turn, "Seeded.");
          return true;
        }
        const tools = [topicTool];
        if (attempt.setup === "automation") {
          const chat = turn.automationChat;
          assert(chat, "Missing proposal context.");
          const automationTools = proposal.create({
            assertInvocationCurrent: turn.assertCurrent,
            toolRuntimeBindings: {
              [proposalId]: { chat, proposalModelIds: chat.proposalModelIds },
            },
          });
          assert(Array.isArray(automationTools));
          tools.push(...automationTools);
        }
        const byName = new Map(tools.map((tool) => [tool.name, tool]));
        const events = attempt.events;
        const note = (tool, outcome, reason) =>
          events.push({ type: "tool.call", facts: { tool, outcome, reason } });
        const nativeTools = projectNativeToolDefinitions(tools).map((definition) => {
          const tool = byName.get(definition.name);
          definition.handler = async (args, invocation) => {
            try {
              const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
              if (tool === topicTool && !Value.Check(tool.parameters, prepared)) {
                note(tool.name, "refused", describeInvalidRequest(prepared, "telemetry"));
                return {
                  resultType: "success",
                  textResultForLlm: truncateUtf8Prefix(
                    describeInvalidRequest(prepared, "member-reply"),
                    1024,
                  ),
                };
              }
              const { details, content } = await tool.execute(
                invocation.toolCallId,
                prepared,
                turn.signal,
              );
              const outcome =
                details?.ok === false ||
                ["invalid", "conflict", "refused", "denied"].includes(details?.status)
                  ? "refused"
                  : "ok";
              let text = content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n");
              if (tool === topicTool) {
                const action = args?.action;
                let visible = details;
                if (
                  (action === "list" || action === "lookup") &&
                  Buffer.byteLength(text) > MEMBER_WORKER_TOOL_RESULT_BYTES
                ) {
                  const fitted = compactResearchReadReply(details);
                  if (fitted) {
                    text = fitted.text;
                    visible = fitted.visible;
                  }
                }
                if (Buffer.byteLength(text) > MEMBER_WORKER_TOOL_RESULT_BYTES) {
                  note(tool.name, "failed", "result_too_large");
                  return {
                    resultType: "failure",
                    textResultForLlm:
                      "The Research result is too large to return. Read a smaller page.",
                  };
                }
                if (revisions && typeof action === "string" && !action.startsWith("source_")) {
                  observeResearchRevisions(revisions, visible);
                }
              }
              note(tool.name, outcome, details?.reason ?? details?.status);
              return { resultType: "success", textResultForLlm: text };
            } catch (error) {
              const refusal = readResearchCheckRefusal(error);
              if (tool !== topicTool && !refusal) {
                note(tool.name, "failed", "handler_error");
                throw error;
              }
              const code =
                refusal?.code ?? (typeof error?.code === "string" ? error.code : undefined);
              note(
                tool.name,
                refusal ? "refused" : "failed",
                code ?? nativeHostToolFailureReason(tool.name, error),
              );
              return {
                resultType: "success",
                textResultForLlm:
                  refusal?.message ??
                  "The Research tool could not confirm the operation. Read the topic before retrying.",
              };
            }
          };
          return definition;
        });
        const home = await mkdtemp(join(dir, "sdk-"));
        const client = new CopilotClient({
          mode: "coding-agent",
          runtime: RuntimeConnection.forSpawnedStdio({
            baseDirectory: home,
            workingDirectory: home,
            env: { HOME: home, PATH: process.env.PATH },
          }),
          github: { useLoggedInUser: false },
        });
        const createSession = client.createSession.bind(client);
        client.createSession = (options) =>
          createSession({
            ...options,
            tools: {
              ...options.tools,
              availableTools: ["custom:*"],
              imageGeneration: { enabled: false },
            },
          });
        const signal = AbortSignal.timeout(75_000);
        let session;
        try {
          session = await createNativeCopilotSession({
            directory: home,
            sessionId: randomUUID(),
            signal,
            model: attempt.model,
            github: {
              kind: token.startsWith("github_pat_") ? "delegated-copilot" : "member-oauth",
              token,
            },
            githubSearchStartup: "disabled",
            runtime: {
              client,
              stop: () => client.stop(),
              async wait() {
                await client.start();
                return 0;
              },
            },
          });
          const reply = await session.send({
            prompt: turn.input.text,
            ...(attempt.setup === "automation" && {
              preloadSkill: turn.preloadSkill,
              promptContext: turnAgentPrompt(turn, turn.agent.native),
            }),
            tools: nativeTools,
            signal,
            onModelCall({ data }) {
              events.push({
                type: "model.request",
                facts: {
                  observation: "guest_model_call",
                  input_tokens: data.inputTokens,
                  output_tokens: data.outputTokens,
                },
              });
            },
          });
          if (scheduled) {
            turn.decideNotification?.(false);
            traces.set(turn.runId, events);
          }
          await publishSyntheticReply(turn, reply);
          return true;
        } finally {
          if (session) {
            await session.close();
          } else {
            await client.stop();
          }
        }
      },
      undefined,
      { stateDir, maxChatsPerUser: 200, maxFileBytes: null, assertStorageHostCurrent() {} },
    );
    const storageModel = { provider: "sparky", id: "synthetic" };
    return {
      live: false,
      identity: { kind: "sdk", hostCommit: commit },
      storageModel,
      verify,
      async admitTrial(spec) {
        const steps = [...(spec.setup ?? []), ...spec.steps];
        assert(
          steps.every(({ operation }) => operation !== "source.truth"),
          "SDK trials use synthetic sources. Use HTTP for public-source trials.",
        );
        if (
          steps.some(
            ({ operation, input }) =>
              operation === "automation.run" ||
              operation === "automation.seed" ||
              (operation === "topic.seed" && input?.completionRule !== undefined),
          )
        ) {
          await app.initializeStorageMeasurement();
          await app.startAutomations(() => {});
        }
      },
      async json(route, { method = "GET", body, version, allowMissing } = {}) {
        const response = await requireResponse(
          await call("owner", route, {
            method,
            body,
            headers: version === undefined ? {} : { "If-Match": String(version) },
          }),
          route,
          method,
          allowMissing,
        );
        return response && response.status !== 204 ? await response.json() : undefined;
      },
      async turn({ chatId, requestId, text, setup, seed, selection, onChat }) {
        const route = chatId ? `/chats/${chatId}/turns` : "/first-turns";
        active = { text, setup, seed, model: selection.model, events: [] };
        try {
          const response = await requireResponse(
            await call("owner", route, {
              method: "POST",
              body: {
                provider: storageModel.provider,
                model: storageModel.id,
                text,
                setup,
                requestId,
              },
            }),
            route,
            "POST",
          );
          const result = await readEvalTurn(response, chatId ? undefined : onChat);
          traces.set(requestId, active.events);
          return result;
        } finally {
          active = undefined;
        }
      },
      async evidence(requestId) {
        const result = traces.get(requestId);
        traces.delete(requestId);
        return result;
      },
      dispose: () => scope.disposeAsync(),
    };
  } catch (error) {
    await scope.disposeAsync();
    throw error;
  }
}
