import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";

test("SDK imports Main history and truncates the exact inclusive native boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "alcove-main-history-"));
  const sessionId = randomUUID();
  const earlier = "Synthetic retained automation result.";
  const prompt = "Synthetic disposable Main request.";
  const reply = "Synthetic disposable Main reply.";
  const importedId = randomUUID();
  const client = new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: root }),
    github: { useLoggedInUser: false },
  });
  try {
    const session = await client.createSession({
      sessionId,
      workingDirectory: root,
      configDirectory: root,
      enableConfigDiscovery: false,
      github: { capi: { enabled: false }, telemetryEnabled: false },
      model: "fixture-model",
      inference: {
        defaultProvider: "fixture",
        providers: [
          {
            name: "fixture",
            type: "openai",
            wireApi: "completions",
            baseUrl: "http://127.0.0.1:1/v1",
            bearerTokenProvider: async () => "synthetic-fixture",
          },
        ],
      },
      state: { enableCrossSessionStore: false, skipEmbeddingRetrieval: true },
      tools: { availableTools: [] },
    });
    await session.rpc.history.importConversation({
      events: [
        { type: "assistant.message", data: { messageId: importedId, content: earlier } },
        { type: "user.message", data: { content: prompt } },
        { type: "assistant.message", data: { messageId: randomUUID(), content: reply } },
      ],
    });
    const before = await session.getEvents();
    const boundary = before.find((event) => event.data?.content === prompt);
    assert.ok(boundary);
    assert.equal(boundary.type, "user.message");
    assert.equal(boundary.data.clientTurnId, undefined);
    const retained = before.find((event) => event.data?.content === earlier);
    assert.ok(retained);
    assert.equal(retained.data.messageId, importedId);
    assert.ok(before.some((event) => event.data?.content === reply));
    assert.ok((await session.rpc.history.truncate({ eventId: boundary.id })).eventsRemoved > 0);
    const after = await session.getEvents();
    assert.ok(after.some((event) => event.data?.content === earlier));
    assert.ok(
      !after.some((event) => event.data?.content === prompt || event.data?.content === reply),
    );
    await session.disconnect();
  } finally {
    await client.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "restores member-scoped SDK history, including image blobs, across journal generations",
  { timeout: 30_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "alcove-sdk-restart-"));
    const isolated = join(root, "generation-1");
    const restored = join(root, "generation-2");
    const compacted = join(root, "compacted-side");
    const truncated = join(root, "truncated-side");
    const other = join(root, "other-member");
    const restoredOther = join(root, "other-member-restored");
    const otherSessionId = randomUUID();
    const image =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=";
    const followupImage =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
    const token = "synthetic-secret-that-must-not-persist";
    const initial = "Synthetic original question.";
    const otherMarker = "Synthetic separate member marker.";
    const followup = "Synthetic follow-up after fork boundary.";
    const sidePrompt = "Synthetic side chat question.";
    const failedPrompt = "Synthetic rejected request.";
    const abortedPrompt = "Synthetic cancelled request.";
    const enteredCancellation = Promise.withResolvers();
    const toolResult = "Synthetic tool result.";
    const summary = `Synthetic compacted context marker: ${toolResult}`;
    const afterCompaction = "Synthetic post-compaction request.";
    const replacement = "Synthetic replacement after truncate.";
    const removedAnswers = new Map([
      [sidePrompt, "Synthetic selected-turn answer."],
      [afterCompaction, "Synthetic later-turn answer."],
    ]);
    let compacting = false;
    let compactionAnswer = summary;
    let compactedSessionId;
    const migrationQuestions = Array.from(
      { length: 24 },
      (_, index) => `Synthetic migration question ${index}.`,
    );
    const migrationReplies = migrationQuestions.map(
      (_, index) => `Synthetic migration reply ${index}.`,
    );
    const requests = [];
    const usageEvents = [];
    let toolExecutions = 0;
    const assertImageOnOriginalMessage = (messages) => {
      const original = messages.find(
        (message) =>
          message.role === "user" &&
          Array.isArray(message.content) &&
          message.content.some(({ type, text }) => type === "text" && text.includes(otherMarker)),
      );
      assert.ok(
        original?.content.some(
          (part) =>
            part.type === "image_url" && part.image_url?.url === `data:image/png;base64,${image}`,
        ),
        "The provider must receive a structured PNG attached to the original message.",
      );
    };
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
      const lastPrompt = body.messages.at(-1)?.content;
      const migrationIndex = migrationQuestions.findIndex(
        (prompt) =>
          lastPrompt?.includes(prompt) ||
          (body.messages.at(-1)?.role === "tool" &&
            body.messages.some(
              ({ role, content }) => role === "user" && content?.includes(prompt),
            )),
      );
      const isInitial = lastPrompt?.includes(initial) || migrationIndex === 0;
      if (body.messages.at(-1)?.content?.includes(failedPrompt)) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Synthetic provider rejection." } }));
        return;
      }
      if (body.messages.at(-1)?.content?.includes(abortedPrompt)) {
        enteredCancellation.resolve();
        return;
      }
      const hasResult = body.messages.some((message) => message.role === "tool");
      const summarizeResult = compacting && JSON.stringify(body.messages).includes(toolResult);
      const fixtureAnswer = [...removedAnswers].find(([prompt]) =>
        body.messages.at(-1)?.content?.includes(prompt),
      )?.[1];
      const answer = summarizeResult
        ? compactionAnswer
        : (migrationReplies[migrationIndex] ?? fixtureAnswer ?? "Synthetic answer.");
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
              [{ role: "assistant", content: answer }, null],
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
              return { textResultForLlm: toolResult, resultType: "success" };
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
    const imageTools = {
      ...config.tools,
      availableTools: [...config.tools.availableTools, "builtin:image_generation"],
      imageGeneration: { enabled: true, saveToDisk: false },
    };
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
    const send = async (session, prompt, attachments) => {
      const unsubscribe = session.on("assistant.usage", ({ data }) => {
        usageEvents.push(data.inputTokens);
      });
      try {
        return await session.sendAndWait(
          { prompt, clientTurnId: `fixture-${requests.length}`, attachments },
          15_000,
        );
      } finally {
        unsubscribe();
      }
    };
    const copyJournal = async (from, to, journalSessionId) => {
      const copied = new Map();
      for (const entry of await readdir(from, { recursive: true, withFileTypes: true })) {
        if (
          !entry.isFile() ||
          (entry.name !== "events.jsonl" && entry.name !== "workspace.yaml") ||
          basename(entry.parentPath) !== journalSessionId
        ) {
          continue;
        }
        const source = join(entry.parentPath, entry.name);
        const destination = join(to, relative(from, source));
        assert.ok(!(await readFile(source)).includes(token), "Synthetic token in snapshot source.");
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await copyFile(source, destination);
        copied.set(entry.name, destination);
      }
      assert.deepEqual([...copied.keys()].toSorted(), ["events.jsonl", "workspace.yaml"]);
      return copied;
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
          sessionId: otherSessionId,
          tools: imageTools,
        });
        await send(session, otherMarker, [{ type: "blob", mimeType: "image/png", data: image }]);
        await session.disconnect();
      });
      assertImageOnOriginalMessage(requests.at(-1));
      await copyJournal(isolated, restored, sessionId);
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
        assert.equal(boundary.data.clientTurnId, "fixture-3");
        assert.ok(
          events.some(
            ({ type, data }) =>
              type === "assistant.message" && data.originatingMessageId === boundary.data.messageId,
          ),
          "The SDK did not bind the reply to the submitted message.",
        );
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
        // Side chats show message times from the fork, so the fork must keep each event's time.
        const parentTimes = new Map(events.map(({ id, timestamp }) => [id, timestamp]));
        const forkedMessages = forkEvents.filter(({ type }) =>
          ["user.message", "assistant.message"].includes(type),
        );
        assert.ok(forkedMessages.length > 0);
        for (const { id, timestamp } of forkedMessages) {
          assert.equal(timestamp, parentTimes.get(id));
        }
        await send(side, sidePrompt);
        const beforeIdleAbort = (await side.getEvents()).length;
        await side.abort();
        const idleAbortEvents = (await side.getEvents()).slice(beforeIdleAbort);
        assert.ok(
          !idleAbortEvents.some(({ type }) => type === "abort"),
          JSON.stringify(idleAbortEvents),
        );
        compactedSessionId = side.sessionId;
        compacting = true;
        const compaction = await side.rpc.history.compact({ trigger: "manual" }).finally(() => {
          compacting = false;
        });
        assert.ok(compaction.success, JSON.stringify(compaction));
        assert.ok(compaction.messagesRemoved > 0, JSON.stringify(compaction));
        assert.ok(compaction.summaryContent.includes(summary));
        await assert.rejects(
          side.sendAndWait({ prompt: failedPrompt, clientTurnId: "fixture-error" }, 5_000),
          /Synthetic provider rejection/u,
        );
        await side.send({ prompt: abortedPrompt, clientTurnId: "fixture-abort" });
        await enteredCancellation.promise;
        await side.abort();
        const outcomes = await side.getEvents();
        assert.ok(
          outcomes.some(
            ({ type, data }) =>
              type === "session.compaction_complete" &&
              data.success === true &&
              data.trigger === "manual",
          ),
        );
        const rejected = outcomes.find(
          ({ type, data }) => type === "user.message" && data.clientTurnId === "fixture-error",
        );
        const cancelled = outcomes.findIndex(
          ({ type, data }) => type === "user.message" && data.clientTurnId === "fixture-abort",
        );
        assert.ok(rejected);
        assert.ok(
          outcomes.some(
            ({ type, data }) =>
              type === "session.error" && data.originatingMessageId === rejected.data.messageId,
          ),
        );
        assert.ok(cancelled >= 0);
        const interruptedEvents = outcomes.slice(cancelled + 1);
        const modelStart = interruptedEvents.findIndex(
          ({ type }) => type === "assistant.turn_start",
        );
        const abort = interruptedEvents.findIndex(({ type }) => type === "abort");
        const modelEnd = interruptedEvents.findIndex(({ type }) => type === "assistant.turn_end");
        assert.ok(modelStart >= 0 && modelStart < abort && abort < modelEnd);
        await side.disconnect();
      }, restored);
      const sideRequest = JSON.stringify(requests[4]);
      assert.match(sideRequest, /Synthetic original question/);
      assert.match(sideRequest, /Synthetic tool result/);
      assert.doesNotMatch(sideRequest, /Synthetic separate member marker/);
      assert.doesNotMatch(sideRequest, /Synthetic follow-up after fork boundary/);
      assert.equal(toolExecutions, 1, "Restore and fork must not replay a settled tool.");
      assert.deepEqual(usageEvents, [101, 102, 103, 104, 105]);
      assert.ok(compactedSessionId);
      await copyJournal(restored, compacted, compactedSessionId);
      await withSdk(async (client) => {
        const side = await client.resumeSession(compactedSessionId, {
          ...config,
          configDirectory: compacted,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        const history = await side.getEvents();
        assert.ok(
          history.some(
            ({ type, data, checkpoint }) =>
              type === "user.message" && data.content === initial && checkpoint !== true,
          ),
          "Runtime compaction must preserve the original visible user event.",
        );
        await send(side, afterCompaction);
        await side.disconnect();
      }, compacted);
      const compactedRequest = JSON.stringify(requests.at(-1));
      assert.ok(requests.at(-1).at(-1)?.content?.includes(afterCompaction));
      assert.ok(compactedRequest.includes(summary));
      assert.doesNotMatch(compactedRequest, /Synthetic separate member marker/);
      assert.equal(toolExecutions, 1, "Restoring compaction must not replay a settled tool.");
      await withSdk(async (client) => {
        const side = await client.resumeSession(compactedSessionId, {
          ...config,
          configDirectory: compacted,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        const history = await side.getEvents();
        const target = history.find(
          ({ type, data }) =>
            type === "user.message" &&
            data.content === sidePrompt &&
            data.clientTurnId === "fixture-4",
        );
        assert.ok(target);
        const replies = new Set(
          history
            .filter(({ type }) => type === "assistant.message")
            .map(({ data }) => data.content),
        );
        for (const reply of removedAnswers.values()) {
          assert.ok(
            replies.has(reply),
            `Expected a distinct fixture reply before truncation: ${reply}`,
          );
        }
        const result = await side.rpc.history.truncate({ eventId: target.id });
        assert.ok(result.eventsRemoved > 0);
        await side.disconnect();
      }, compacted);
      await copyJournal(compacted, truncated, compactedSessionId);
      await rm(compacted, { recursive: true, force: true });
      const removedText = [
        sidePrompt,
        failedPrompt,
        abortedPrompt,
        afterCompaction,
        summary,
        ...removedAnswers.values(),
      ];
      for (const entry of await readdir(truncated, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) {
          const bytes = await readFile(join(entry.parentPath, entry.name));
          assert.ok(removedText.every((text) => !bytes.includes(text)));
        }
      }
      await withSdk(async (client) => {
        const side = await client.resumeSession(compactedSessionId, {
          ...config,
          configDirectory: truncated,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        const history = await side.getEvents();
        const visibleText = new Set(
          history
            .filter(
              ({ type, checkpoint }) =>
                (type === "user.message" || type === "assistant.message") && checkpoint !== true,
            )
            .map(({ data }) => data.content),
        );
        assert.ok(visibleText.has(initial));
        assert.ok(removedText.every((text) => !visibleText.has(text)));
        await send(side, replacement);
        await side.disconnect();
      }, truncated);
      const replacementRequest = requests.at(-1);
      assert.ok(replacementRequest.at(-1)?.content?.includes(replacement));
      const replacementWire = JSON.stringify(replacementRequest);
      assert.ok(replacementWire.includes(toolResult));
      for (const text of [...removedText, otherMarker]) {
        assert.ok(!replacementWire.includes(text));
      }
      assert.equal(toolExecutions, 1, "Truncating and resending must not replay a settled tool.");
      assert.ok(!requests.slice(3).some((request) => JSON.stringify(request).includes(image)));
      const copiedImageJournal = await copyJournal(other, restoredOther, otherSessionId);
      const imageJournal = (await readFile(copiedImageJournal.get("events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const imageBytes = Buffer.from(image, "base64");
      const assetId = `sha256:${createHash("sha256").update(imageBytes).digest("hex")}`;
      const originalWithImage = imageJournal.find(
        ({ type, data }) => type === "user.message" && data.content === otherMarker,
      );
      assert.ok(
        originalWithImage?.data.attachments?.some(
          ({ type, assetId: ref, mimeType, byteLength }) =>
            type === "blob" &&
            ref === assetId &&
            mimeType === "image/png" &&
            byteLength === imageBytes.length,
        ),
      );
      assert.ok(
        imageJournal.some(
          ({ type, data }) =>
            type === "session.binary_asset" &&
            data.type === "image" &&
            data.assetId === assetId &&
            data.mimeType === "image/png" &&
            data.data === image,
        ),
      );
      await rm(other, { recursive: true, force: true });
      await withSdk(async (client) => {
        const session = await client.resumeSession(otherSessionId, {
          ...config,
          configDirectory: restoredOther,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
          tools: imageTools,
        });
        await send(session, "Synthetic image history follow-up.", [
          { type: "blob", mimeType: "image/png", data: followupImage },
        ]);
        await client.rpc.sessions.save({ sessionId: otherSessionId });
        await session.disconnect();
      }, restoredOther);
      const addedAssets = (await readFile(copiedImageJournal.get("events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .slice(imageJournal.length)
        .map((line) => JSON.parse(line))
        .filter(({ type }) => type === "session.binary_asset");
      assert.equal(addedAssets.length, 1);
      assert.equal(addedAssets[0].data.data, followupImage);
      assert.equal(addedAssets[0].data.metadata?.imageEditSource, undefined);
      const imageFollowup = JSON.stringify(requests.at(-1));
      assert.match(imageFollowup, /Synthetic image history follow-up/u);
      assertImageOnOriginalMessage(requests.at(-1));
      assert.doesNotMatch(imageFollowup, /Synthetic original question/u);
      await withSdk(async (client) => {
        const session = await client.resumeSession(compactedSessionId, {
          ...config,
          configDirectory: truncated,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        await send(session, "Synthetic member isolation follow-up.");
        await session.disconnect();
      }, truncated);
      const otherMemberRequest = requests.at(-1);
      assert.ok(
        otherMemberRequest.at(-1)?.content?.includes("Synthetic member isolation follow-up."),
      );
      assert.doesNotMatch(JSON.stringify(otherMemberRequest), /"image_url"/u);
      assert.ok(!JSON.stringify(otherMemberRequest).includes(image));
      const importedSummary = "Summary of earlier conversation:\nSynthetic legacy summary.";
      const retainedQuestion = "Synthetic retained question.";
      const retainedResult = "Synthetic retained tool result.";
      const retainedAnswer = "Synthetic retained answer.";
      const importedFollowup = "Synthetic imported compacted history follow-up.";
      const importedSessionId = randomUUID();
      const toolCallId = "synthetic-imported-call";
      await withSdk(async (client) => {
        const session = await client.createSession({
          ...config,
          configDirectory: truncated,
          sessionId: importedSessionId,
        });
        const toolName = "lookup_fixture";
        const turnId = randomUUID();
        await session.rpc.history.importConversation({
          events: [
            {
              type: "assistant.message",
              data: { messageId: randomUUID(), content: importedSummary },
            },
            { type: "user.message", data: { content: retainedQuestion } },
            {
              type: "assistant.message",
              data: {
                messageId: randomUUID(),
                content: "",
                turnId,
                toolRequests: [{ name: toolName, toolCallId, arguments: {} }],
              },
            },
            {
              type: "tool.execution_start",
              data: { toolName, toolCallId, arguments: {}, turnId },
            },
            {
              type: "tool.execution_complete",
              data: { toolCallId, success: true, result: { content: retainedResult }, turnId },
            },
            {
              type: "assistant.message",
              data: { messageId: randomUUID(), content: retainedAnswer, turnId },
            },
          ],
        });
        await session.disconnect();
      }, truncated);
      await withSdk(async (client) => {
        const session = await client.resumeSession(importedSessionId, {
          ...config,
          configDirectory: truncated,
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        });
        await send(session, importedFollowup);
        await session.disconnect();
      }, truncated);
      const importedRequest = requests.at(-1);
      const conversation = importedRequest.filter(
        ({ role }) => role !== "system" && role !== "developer",
      );
      assert.deepEqual(
        conversation.slice(0, 5).map(({ role, content }) => [role, content ?? ""]),
        [
          ["assistant", importedSummary],
          ["user", retainedQuestion],
          ["assistant", ""],
          ["tool", retainedResult],
          ["assistant", retainedAnswer],
        ],
      );
      assert.equal(conversation[2]?.tool_calls?.[0]?.id, toolCallId);
      assert.equal(conversation[3]?.tool_call_id, toolCallId);
      assert.ok(
        conversation
          .slice(5, -1)
          .every(({ role, content }) => role === "user" && content.startsWith("<system_reminder>")),
      );
      assert.ok(conversation.at(-1)?.content?.endsWith(importedFollowup));
      assert.equal(toolExecutions, 1, "Imported tool history must not run the tool again.");

      const migrationSummary = "Synthetic SDK-native migration summary.";
      const migrationFollowup = "Synthetic request after migration compaction.";
      async function compactedMigrationReplay(importHistory) {
        const migrationId = randomUUID();
        await withSdk(async (client) => {
          const session = await client.createSession({
            ...config,
            configDirectory: truncated,
            sessionId: migrationId,
          });
          if (importHistory) {
            const turnId = randomUUID();
            const toolName = "lookup_fixture";
            const events = migrationQuestions.flatMap((content, index) => [
              { type: "user.message", data: { content } },
              ...(index === 0
                ? [
                    {
                      type: "assistant.message",
                      data: {
                        messageId: randomUUID(),
                        content: "",
                        turnId,
                        toolRequests: [{ name: toolName, toolCallId, arguments: {} }],
                      },
                    },
                    { type: "tool.execution_start", data: { toolName, toolCallId, turnId } },
                    {
                      type: "tool.execution_complete",
                      data: { toolCallId, success: true, result: { content: toolResult }, turnId },
                    },
                  ]
                : []),
              {
                type: "assistant.message",
                data: { messageId: randomUUID(), content: migrationReplies[index] },
              },
            ]);
            for (const event of events) {
              await session.rpc.history.importConversation({ events: [event] });
            }
          } else {
            for (const question of migrationQuestions) {
              await send(session, question);
            }
          }
          compacting = true;
          compactionAnswer = migrationSummary;
          const result = await session.rpc.history.compact({ trigger: "manual" }).finally(() => {
            compacting = false;
            compactionAnswer = summary;
          });
          assert.ok(result.success && result.messagesRemoved > 0, JSON.stringify(result));
          assert.ok(result.summaryContent?.includes(migrationSummary));
          await session.disconnect();
        }, truncated);
        await copyJournal(truncated, compacted, migrationId);
        await withSdk(async (client) => {
          const session = await client.resumeSession(migrationId, {
            ...config,
            configDirectory: compacted,
            continuePendingWork: false,
            allowTranscriptRecovery: false,
          });
          const history = await session.getEvents();
          for (const content of [...migrationQuestions, ...migrationReplies]) {
            assert.ok(
              history.some(
                ({ data, checkpoint }) => data?.content === content && checkpoint !== true,
              ),
              `Compaction erased visible history: ${content}`,
            );
          }
          assert.ok(history.some(({ type }) => type === "tool.execution_complete"));
          await send(session, migrationFollowup);
          await session.disconnect();
        }, compacted);
        const request = requests.at(-1);
        assert.ok(request.at(-1)?.content?.endsWith(migrationFollowup));
        const context = JSON.stringify(request);
        assert.ok(context.includes(migrationSummary));
        for (const retired of [...migrationReplies, toolResult]) {
          assert.ok(!context.includes(retired), `Compaction replayed a retired record: ${retired}`);
        }
        return migrationQuestions.filter((question) => context.includes(question));
      }
      const nativeReplay = await compactedMigrationReplay(false);
      assert.ok(nativeReplay.length > 0 && nativeReplay.length < migrationQuestions.length);
      assert.deepEqual(await compactedMigrationReplay(true), nativeReplay);
      assert.equal(toolExecutions, 2, "Import, compaction, and restore must not re-run tools.");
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
