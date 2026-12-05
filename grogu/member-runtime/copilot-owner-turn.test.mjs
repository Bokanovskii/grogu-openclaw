import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { runOwnerCopilotTurn } from "./copilot-owner-turn.mjs";

test("confined owner turn reads caller input and uses only the job inference socket", async (t) => {
  const workPath = await mkdtemp("/tmp/copilot-owner-job-");
  const inputPath = join(workPath, "input");
  const socketPath = join(workPath, "inference.sock");
  const prompt = "Use this exact owner request.";
  const cancelPrompt = "Hold this owner request until cancellation.";
  const searchPrompt = "Use web search for synthetic weather.";
  const searchResult = "Only the host supplies this search result.";
  const scriptPrompt = "Stage a synthetic script.";
  const skillPrompt = "Load the synthetic travel skill.";
  const skillResult = "The host loaded the whole travel skill.";
  const skillArgs = { name: "travel-dashboard" };
  const browserPrompt = "Read a public page through the host.";
  const fetchPrompt = "Fetch a public page through the host.";
  const connectorPrompt = "Read a synthetic inbox through the host.";
  const browserResult = "The host read the public page.";
  const browserArgs = { url: "https://example.test/" };
  const scriptArgs = { path: "proof.py", text: "print(42)" };
  const scriptTools = [
    {
      name: "temporary_file_write",
      description: "Stage a file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, text: { type: "string" } },
        required: ["path", "text"],
      },
    },
    {
      name: "script_execute",
      description: "Run a file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, language: { type: "string" } },
        required: ["path", "language"],
      },
    },
  ];
  const searchRounds = [];
  const scriptRounds = [];
  const skillRounds = [];
  const browserRounds = [];
  let observed;
  const broker = createServer((request, response) => {
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      observed = { method: request.method, url: request.url, headers: request.headers, body };
      response.writeHead(200, {
        "content-type": "text/event-stream",
      });
      const requestBody = JSON.parse(body);
      if (requestBody.type === "alcove.tool") {
        if (["browser_open", "web_fetch", "gmail_search_threads"].includes(requestBody.name)) {
          browserRounds.push(requestBody);
          response.end(
            `data: ${JSON.stringify({ resultType: "success", textResultForLlm: browserResult })}\n\n`,
          );
          return;
        }
        const script = requestBody.name === "temporary_file_write";
        const skill = requestBody.name === "skills_read";
        (script ? scriptRounds : skill ? skillRounds : searchRounds).push(requestBody);
        response.end(
          `data: ${JSON.stringify({ resultType: "success", textResultForLlm: script ? "Staged." : skill ? skillResult : searchResult })}\n\n`,
        );
        return;
      }
      if (body.includes(cancelPrompt)) {
        response.flushHeaders();
        broker.emit("held-request", response);
        return;
      }
      if (body.includes(searchPrompt)) {
        searchRounds.push(requestBody);
      }
      if (body.includes(scriptPrompt)) {
        scriptRounds.push(requestBody);
      }
      if (body.includes(skillPrompt)) {
        skillRounds.push(requestBody);
      }
      const usePublicPage = body.includes(browserPrompt) || body.includes(fetchPrompt);
      const useConnector = body.includes(connectorPrompt);
      if (usePublicPage || useConnector) {
        browserRounds.push(requestBody);
      }
      const callSearch = body.includes(searchPrompt) && searchRounds.length === 1;
      const callScript = body.includes(scriptPrompt) && scriptRounds.length === 1;
      const callSkill = body.includes(skillPrompt) && skillRounds.length === 1;
      const callBrowser = (usePublicPage || useConnector) && browserRounds.length === 1;
      for (const [choices, usage] of callSearch || callScript || callSkill || callBrowser
        ? [
            [
              [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: callBrowser
                          ? "call_open"
                          : callScript
                            ? "call_stage"
                            : callSkill
                              ? "call_skill"
                              : "call_weather",
                        type: "function",
                        function: {
                          name: callBrowser
                            ? useConnector
                              ? "gmail_search_threads"
                              : body.includes(fetchPrompt)
                                ? "web_fetch"
                                : "browser_open"
                            : callScript
                              ? "temporary_file_write"
                              : callSkill
                                ? "skills_read"
                                : "web_search",
                          arguments: callBrowser
                            ? JSON.stringify(useConnector ? {} : browserArgs)
                            : callScript
                              ? JSON.stringify(scriptArgs)
                              : callSkill
                                ? JSON.stringify(skillArgs)
                                : '{"query":"synthetic weather"}',
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            ],
            [[{ index: 0, delta: {}, finish_reason: "tool_calls" }]],
            [[], { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 }],
          ]
        : [
            [[{ index: 0, delta: { role: "assistant", content: "From " }, finish_reason: null }]],
            [[{ index: 0, delta: { content: "the broker." }, finish_reason: null }]],
            [[{ index: 0, delta: {}, finish_reason: "stop" }]],
            [[], { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 }],
          ]) {
        response.write(
          `data: ${JSON.stringify({ id: "owner-proof", object: "chat.completion.chunk", created: 1, model: "owner-proof", choices, usage })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    });
  });
  try {
    broker.listen(socketPath);
    await once(broker, "listening");
    const receipts = [];
    const run = (signal = t.signal) =>
      runOwnerCopilotTurn({
        inputPath,
        socketPath,
        workPath,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        emit: (data) => receipts.push(JSON.parse(data)),
      });
    await writeFile(
      inputPath,
      JSON.stringify({ model: "owner-proof", prompt, token: "forbidden" }),
    );
    await assert.rejects(run, /Invalid Copilot turn input/);
    assert.equal(observed, undefined);
    await writeFile(inputPath, JSON.stringify({ model: "owner-proof", prompt }));
    await run();
    assert.equal(observed.method, "POST");
    assert.equal(observed.url, "/v1/chat/completions");
    assert.equal(observed.headers.authorization, undefined);
    const body = JSON.parse(observed.body);
    assert.equal(body.model, "owner-proof");
    assert.ok(
      JSON.stringify(body.messages.findLast(({ role }) => role === "user")).includes(prompt),
    );
    assert.equal(
      receipts
        .filter(({ type }) => type === "delta")
        .map(({ text }) => text)
        .join(""),
      "From the broker.",
    );
    assert.deepEqual(receipts.at(-1), { type: "complete", text: "From the broker." });
    await writeFile(
      inputPath,
      JSON.stringify({ model: "owner-proof", prompt: scriptPrompt, scriptTools }),
    );
    await run();
    const [first, invoked, continued] = scriptRounds;
    assert.deepEqual(
      first.tools.map(({ function: tool }) => tool.name),
      ["temporary_file_write", "script_execute"],
    );
    assert.deepEqual(invoked, {
      type: "alcove.tool",
      id: "call_stage",
      name: "temporary_file_write",
      arguments: scriptArgs,
    });
    assert.ok(
      JSON.stringify(continued.messages.findLast(({ role }) => role === "tool")).includes(
        "Staged.",
      ),
    );
    const usage = receipts.find(({ type }) => type === "usage");
    assert.deepEqual([usage.inputTokens, usage.outputTokens], [17, 4]);
    receipts.length = 0;
    await writeFile(inputPath, JSON.stringify({ model: "owner-proof", prompt: cancelPrompt }));
    const controller = new AbortController();
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]);
    const held = once(broker, "held-request", { signal });
    const cancelled = assert.rejects(run(controller.signal), { name: "AbortError" });
    const [response] = await Promise.race([
      held,
      cancelled.then(() => assert.fail("The turn settled before reaching the broker.")),
    ]);
    const closedResponse = once(response, "close", { signal });
    controller.abort();
    await Promise.all([closedResponse, cancelled]);
    assert.deepEqual(receipts, []);
    await writeFile(
      inputPath,
      JSON.stringify({ model: "owner-proof", prompt: searchPrompt, webSearch: true }),
    );
    await run();
    assert.equal(searchRounds.length, 3);
    assert.deepEqual(
      searchRounds[0].tools.map(({ function: tool }) => tool.name),
      ["web_search"],
    );
    assert.deepEqual(searchRounds[1], {
      type: "alcove.tool",
      id: "call_weather",
      name: "web_search",
      arguments: { query: "synthetic weather" },
    });
    const result = searchRounds[2].messages.findLast(({ role }) => role === "tool");
    assert.equal(result.tool_call_id, "call_weather");
    assert.ok(JSON.stringify(result.content).includes(searchResult));
    assert.deepEqual(
      receipts
        .filter(({ type }) => type === "usage")
        .map(({ inputTokens, outputTokens }) => [inputTokens, outputTokens]),
      [
        [11, 3],
        [17, 4],
      ],
    );
    assert.deepEqual(receipts.at(-1), { type: "complete", text: "From the broker." });
    await writeFile(
      inputPath,
      JSON.stringify({ model: "owner-proof", prompt: skillPrompt, skillsRead: true }),
    );
    await run();
    const [skillRequest, skillCall, skillContinuation] = skillRounds;
    assert.deepEqual(
      skillRequest.tools.map(({ function: tool }) => tool.name),
      ["skills_read"],
    );
    assert.deepEqual(skillCall, {
      type: "alcove.tool",
      id: "call_skill",
      name: "skills_read",
      arguments: skillArgs,
    });
    const skillMessage = skillContinuation.messages.findLast(({ role }) => role === "tool");
    assert.equal(skillMessage.tool_call_id, "call_skill");
    assert.ok(JSON.stringify(skillMessage.content).includes(skillResult));
    for (const [name, webPrompt] of [
      ["browser_open", browserPrompt],
      ["web_fetch", fetchPrompt],
      ["gmail_search_threads", connectorPrompt],
    ]) {
      browserRounds.length = 0;
      await writeFile(
        inputPath,
        JSON.stringify({
          model: "owner-proof",
          prompt: webPrompt,
          automationTools: [
            {
              name,
              description: "Read a synthetic result from the host.",
              parameters:
                name === "gmail_search_threads"
                  ? { type: "object", properties: {}, additionalProperties: false }
                  : {
                      type: "object",
                      properties: { url: { type: "string" } },
                      required: ["url"],
                    },
            },
          ],
        }),
      );
      await run();
      const [browserRequest, browserCall, browserContinuation] = browserRounds;
      assert.deepEqual(
        browserRequest.tools.map(({ function: tool }) => tool.name),
        [name],
      );
      assert.deepEqual(browserCall, {
        type: "alcove.tool",
        id: "call_open",
        name,
        arguments: name === "gmail_search_threads" ? {} : browserArgs,
      });
      const browserMessage = browserContinuation.messages.findLast(({ role }) => role === "tool");
      assert.equal(browserMessage.tool_call_id, "call_open");
      assert.ok(JSON.stringify(browserMessage.content).includes(browserResult));
    }
  } finally {
    const closed = new Promise((resolve) => {
      broker.close(resolve);
    });
    broker.closeAllConnections();
    await closed;
    await rm(workPath, { recursive: true, force: true });
  }
});
