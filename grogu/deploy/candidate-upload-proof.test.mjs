import assert from "node:assert/strict";
import test from "node:test";
import {
  candidateLoopbackOrigin,
  createCandidateLaneClient,
} from "./candidate-proof-lane-client.mjs";
import { runUpload } from "./candidate-upload-proof.mjs";

for (const scenario of [
  { model: "gpt-6-luna", tool: "rg", correct: true },
  { model: "gpt-6-luna", tool: "rg", lostStart: true, incomplete: true, reason: "turn incomplete" },
  { model: "claude-haiku-5.5", tool: "grep", correct: true },
  { model: "gpt-6-luna", tool: "other", correct: true },
  {
    model: "gpt-6-luna",
    tool: "view",
    failedRead: true,
    reason: "no completed file-reading tool call observed",
  },
  { model: "claude-haiku-5.5", tool: "grep", reason: "answer missing after a completed read" },
  {
    model: "gpt-6-luna",
    tool: "bash",
    exitCode: 7,
    reason: "no completed file-reading tool call observed",
  },
  { model: "gpt-6-luna", tool: "rg", correct: true, incomplete: true, reason: "turn incomplete" },
]) {
  test(`${scenario.model} ${scenario.tool}: ${scenario.reason ?? "passed"}`, async () => {
    const chatId = "upload-chat";
    const records = [];
    let messages;
    let requestId;
    let deleted = false;
    let turns = 0;
    const tool = {
      type: "activity",
      id: "read",
      tool: scenario.tool,
      status: scenario.failedRead ? "failed" : "done",
    };
    const client = createCandidateLaneClient({
      base: "http://127.0.0.1:19889/api/protected/v1",
      origin: candidateLoopbackOrigin,
      async fetch(url, init) {
        const route = new URL(url).pathname;
        if (route.endsWith("/chat-warm")) {
          return new Response(null, { status: 204 });
        }
        if (route.endsWith("/first-turns")) {
          turns++;
          const turn = JSON.parse(init.body.get("turn"));
          requestId = turn.requestId;
          const marker = (await init.body.get("file").text()).trim();
          assert.equal(turn.model, scenario.model);
          assert.match(marker, /^upload-[a-f0-9-]{36}$/u);
          assert(!turn.text.includes(marker));
          messages = [
            { role: "user", requestId: turn.requestId, text: turn.text },
            {
              role: "assistant",
              text: scenario.correct ? `The code is ${marker}.` : "No code found.",
            },
          ];
          const events = scenario.lostStart ? [] : [{ type: "start", chatId }, tool];
          if (!scenario.incomplete) {
            events.push({ type: "done" });
          }
          return new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
        }
        if (route.endsWith(`/first-turns/${requestId}`)) {
          assert(scenario.lostStart);
          return Response.json({ chat: { id: chatId, messages } });
        }
        if (route.endsWith("/admin/health")) {
          assert.equal(new URL(url).searchParams.get("requestId"), requestId);
          return Response.json({
            run: { requestId, outcome: "completed" },
            events: [
              {
                type: "tool.call",
                facts: { tool: tool.tool, status: tool.status, exit_code: scenario.exitCode },
              },
            ],
            spans: [],
          });
        }
        if (route.endsWith(`/chats/${chatId}/delete-preview`)) {
          return Response.json({ chats: [{ id: chatId }], version: "preview-1" });
        }
        assert(route.endsWith(`/chats/${chatId}`));
        if (init.method === "DELETE") {
          assert.equal(records[0].requestId, messages[0].requestId);
          assert.equal(records[0].chatId, chatId);
          if (scenario.reason) {
            assert.deepEqual(records[0].messages, messages);
            assert.deepEqual(records[0].tools, scenario.lostStart ? [] : [tool]);
          }
          deleted = true;
          return new Response(null, { status: 204 });
        }
        return deleted
          ? new Response(null, { status: 404 })
          : Response.json({ chat: { messages, version: "chat-1" } });
      },
    });
    const result = await runUpload({
      client,
      model: scenario.model,
      record: async (row) => records.push(structuredClone(row)),
    });
    assert.equal(result.passed, !scenario.reason);
    assert.equal(result.failure, scenario.reason ?? null);
    assert.equal(turns, 1);
    assert.equal(records[1].verified404, true);
  });
}
