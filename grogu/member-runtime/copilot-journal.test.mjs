import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";

test(
  "restores settled tool history and forks at an exclusive event boundary",
  { timeout: 30_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "alcove-sdk-restart-"));
    const isolated = join(root, "generation-1");
    const restored = join(root, "generation-2");
    const other = join(root, "other-member");
    const token = "synthetic-secret-that-must-not-persist";
    const initial = "Synthetic original question.";
    const otherMarker = "Synthetic separate member marker.";
    const followup = "Synthetic follow-up after fork boundary.";
    const requests = [];
    const usageEvents = [];
    let toolExecutions = 0;
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body.messages);
      assert.ok(
        request.headers.authorization === `Bearer ${token}`,
        "Fixture bearer was not admitted.",
      );
      const isInitial = body.messages.at(-1)?.content?.includes(initial);
      const hasResult = body.messages.some((message) => message.role === "tool");
      const deltas =
        isInitial && !hasResult
          ? [
              [
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: "synthetic-call",
                      type: "function",
                      function: { name: "lookup_fixture", arguments: "{}" },
                    },
                  ],
                },
                null,
              ],
              [{}, "tool_calls"],
            ]
          : [
              [{ role: "assistant", content: "Synthetic answer." }, null],
              [{}, "stop"],
            ];
      if (body.stream !== true) {
        response.setHeader("Content-Type", "application/json");
        const message = Object.assign({ role: "assistant" }, ...deltas.map(([delta]) => delta));
        response.end(
          JSON.stringify({
            id: "fixture",
            object: "chat.completion",
            created: 1,
            model: "fixture-model",
            choices: [{ index: 0, message, finish_reason: deltas.at(-1)[1] }],
            usage: {
              prompt_tokens: 100 + requests.length,
              completion_tokens: 2,
              total_tokens: 102 + requests.length,
            },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [delta, finish_reason] of deltas) {
        response.write(
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture-model",
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const config = {
      workingDirectory: root,
      configDirectory: isolated,
      enableConfigDiscovery: false,
      model: "fixture-model",
      github: { capi: { enabled: false }, telemetryEnabled: false },
      inference: {
        defaultProvider: "fixture",
        providers: [
          {
            name: "fixture",
            type: "openai",
            wireApi: "completions",
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            bearerTokenProvider: async () => token,
          },
        ],
      },
      tools: {
        availableTools: ["custom:lookup_fixture"],
        definitions: [
          {
            name: "lookup_fixture",
            description: "Return a fixed fictional result.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: () => {
              toolExecutions++;
              return { textResultForLlm: "Synthetic tool result.", resultType: "success" };
            },
          },
        ],
      },
      permissions: { onRequest: () => ({ kind: "approve-once" }) },
      state: {
        enableCrossSessionStore: false,
        skipEmbeddingRetrieval: true,
        embeddingCacheStorage: "in-memory",
      },
    };
    const sessionId = randomUUID();
    const withSdk = async (operation, baseDirectory) => {
      const worker = baseDirectory ?? (await mkdtemp(join(root, "worker-")));
      const client = new CopilotClient({
        mode: "empty",
        runtime: RuntimeConnection.forInProcess({ baseDirectory: worker }),
        github: { useLoggedInUser: false },
      });
      try {
        await operation(client);
      } finally {
        try {
          await client.stop();
        } finally {
          if (!baseDirectory) {
            await rm(worker, { recursive: true, force: true });
          }
        }
      }
    };
    const send = async (session, prompt) => {
      const unsubscribe = session.on("assistant.usage", ({ data }) => {
        usageEvents.push(data.inputTokens);
      });
      try {
        return await session.sendAndWait({ prompt }, 15_000);
      } finally {
        unsubscribe();
      }
    };
    try {
      await withSdk(async (client) => {
        const session = await client.createSession({ ...config, sessionId });
        await send(session, initial);
        await session.disconnect();
      });
      await withSdk(async (client) => {
        const session = await client.createSession({
          ...config,
          configDirectory: other,
          sessionId: randomUUID(),
        });
        await send(session, otherMarker);
        await session.disconnect();
      });
      const admittedFiles = new Set(["events.jsonl", "workspace.yaml"]);
      const copied = [];
      for (const entry of await readdir(isolated, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !admittedFiles.has(entry.name)) {
          continue;
        }
        const source = join(entry.parentPath, entry.name);
        const name = relative(isolated, source);
        const destination = join(restored, name);
        assert.ok(!(await readFile(source)).includes(token), "Synthetic token in snapshot source.");
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await copyFile(source, destination);
        assert.ok(
          !(await readFile(destination)).includes(token),
          "Synthetic token in copied snapshot.",
        );
        copied.push(entry.name);
      }
      assert.deepEqual(copied.toSorted(), ["events.jsonl", "workspace.yaml"]);
      await rm(isolated, { recursive: true, force: true });
      await withSdk(async (client) => {
        const session = await client.resumeSession(sessionId, {
          ...config,
          configDirectory: restored,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        assert.equal(session.sessionId, sessionId);
        await send(session, followup);
        const resumedRequest = JSON.stringify(requests.at(-1));
        assert.match(resumedRequest, /Synthetic original question/);
        assert.match(resumedRequest, /Synthetic tool result/);
        assert.doesNotMatch(resumedRequest, /Synthetic separate member marker/);
        const events = await session.getEvents();
        const boundary = events.find(
          ({ type, data }) => type === "user.message" && data.content === followup,
        );
        assert.ok(boundary, "The SDK did not expose the exact user event boundary.");
        const fork = await client.rpc.sessions.fork({ sessionId, toEventId: boundary.id });
        await session.disconnect();
        assert.notEqual(fork.sessionId, sessionId);
        const side = await client.resumeSession(fork.sessionId, {
          ...config,
          configDirectory: restored,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        const forkEvents = await side.getEvents();
        assert.ok(
          forkEvents.some(({ type, data }) => type === "user.message" && data.content === initial),
        );
        assert.ok(forkEvents.some(({ type }) => type === "tool.execution_complete"));
        assert.ok(
          !forkEvents.some(
            ({ type, data }) => type === "user.message" && data.content === followup,
          ),
        );
        await send(side, "Synthetic side chat question.");
        await side.disconnect();
      }, restored);
      assert.match(JSON.stringify(requests.at(-1)), /Synthetic original question/);
      assert.match(JSON.stringify(requests.at(-1)), /Synthetic tool result/);
      assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Synthetic separate member marker/);
      assert.doesNotMatch(
        JSON.stringify(requests.at(-1)),
        /Synthetic follow-up after fork boundary/,
      );
      assert.equal(toolExecutions, 1, "Restore and fork must not replay a settled tool.");
      assert.deepEqual(usageEvents, [101, 102, 103, 104, 105]);
      const files = (await readdir(restored, { recursive: true, withFileTypes: true })).filter(
        (entry) => entry.isFile(),
      );
      for (const file of files) {
        assert.ok(
          !(await readFile(join(file.parentPath, file.name))).includes(token),
          "Synthetic token persisted.",
        );
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
      await rm(root, { recursive: true, force: true });
    }
  },
);
