import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { createConnection, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import { chromium } from "playwright";
import { openBrowserEndpoint } from "./browser-mcp-watchdog.mjs";
import { createNativeSdkTiming, maxSdkTimingSpans } from "./copilot-sdk-timing.mjs";

function withoutSdkTurnOrder({ sdkTurnOrder: _order, ...terminal }) {
  return terminal;
}
const browserDiscoveryRpc = { startServer: async () => {} };

test("native SDK timing releases only fixed phases and removes its raw export", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "native-sdk-timing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  let elapsed = 0;
  t.mock.method(Date, "now", () => 1_800_000_000_000 + elapsed);
  t.mock.method(performance, "now", () => elapsed);
  const timing = await createNativeSdkTiming(scratch);
  assert.equal(timing.telemetry.captureContent, false);
  elapsed = 10;
  const sendMs = timing.startSend();
  const timestamp = (ms) => [Math.floor(ms / 1000), (ms % 1000) * 1e6];
  const start = Date.now();
  const span = {
    type: "span",
    name: "session.timing.github_mcp_authentication",
    startTime: timestamp(start),
    endTime: timestamp(start + 23),
    traceId: "private-id",
    attributes: { token: "fake-credential", prompt: "private-text" },
  };
  const requestPreparation = [
    "attempt_cache_control",
    "attempt_incremental_input",
    "attempt_message_assembly",
    "attempt_request_capture",
  ].map((phase) => `session.timing.${phase}`);
  await writeFile(
    timing.telemetry.filePath,
    [
      span,
      ...requestPreparation.map((name, index) => ({
        ...span,
        name,
        startTime: timestamp(start + index + 1),
        endTime: timestamp(start + index + 2),
      })),
      { ...span, name: "session.timing.account_specific_phase" },
      { ...span, endTime: timestamp(start - 1) },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  const report = await timing.report(sendMs);
  assert.equal(report.status, "recorded");
  const [{ startMs }] = report.spans;
  assert.ok(Number.isInteger(startMs) && startMs >= sendMs);
  assert.deepEqual(report, {
    status: "recorded",
    sendMs,
    spans: [
      { phase: "session.timing.github_mcp_authentication", startMs, durationMs: 23 },
      ...requestPreparation.map((phase, index) => ({
        phase,
        startMs: startMs + index + 1,
        durationMs: 1,
      })),
    ],
  });
  await writeFile(timing.telemetry.filePath, "malformed private-text");
  assert.deepEqual(await timing.report(sendMs), { status: "unavailable" });
  await timing.dispose();
  assert.deepEqual(await readdir(scratch), []);
});

test("a promoted SDK report separates buffered warm-up from Send without exporting raw fields", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "native-sdk-timing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const origin = Date.now();
  t.mock.method(Date, "now", () => origin);
  const timing = await createNativeSdkTiming(scratch);
  const timestamp = (offset) => {
    const ms = origin + offset;
    return [Math.floor(ms / 1000), (ms % 1000) * 1e6];
  };
  const phase = "session.timing.github_mcp_authentication";
  await writeFile(
    timing.telemetry.filePath,
    [5, 30]
      .map((start) =>
        JSON.stringify({
          type: "span",
          name: phase,
          startTime: timestamp(start),
          endTime: timestamp(start + 10),
          attributes: { token: "fixture-secret" },
        }),
      )
      .join("\n"),
  );
  const report = {
    status: "recorded",
    sendMs: 30,
    spans: [
      { phase, startMs: 5, durationMs: 10, stage: "warm" },
      { phase, startMs: 30, durationMs: 10, stage: "send" },
    ],
  };
  assert.deepEqual(await timing.report(30, true, { sdkSendMs: 35, firstPublicDeltaMs: 61 }), {
    ...report,
    sdkSendMs: 35,
    firstPublicDeltaMs: 61,
  });
  assert.deepEqual(await timing.report(30, true, { sdkSendMs: 35, firstPublicDeltaMs: 34 }), {
    ...report,
    sdkSendMs: 35,
  });
  await appendFile(timing.telemetry.filePath, '\n{"type":"span","attributes":{"prompt":"partial');
  assert.deepEqual(
    await timing.report(30, false, { sdkSendMs: 35, firstPublicDeltaMs: 61, turnWindow: true }),
    {
      status: "recorded",
      sendMs: 0,
      sdkSendMs: 5,
      firstPublicDeltaMs: 31,
      spans: [{ phase, startMs: 0, durationMs: 10 }],
    },
  );
  const httpPhase = "session.timing.model_http_to_response_headers";
  await writeFile(
    timing.telemetry.filePath,
    [
      { name: httpPhase, start: 31 },
      ...Array.from({ length: maxSdkTimingSpans }, () => ({ name: phase, start: 36 })),
      { name: httpPhase, start: 42 },
    ]
      .map(({ name, start }) =>
        JSON.stringify({
          type: "span",
          name,
          startTime: timestamp(start),
          endTime: timestamp(start + 5),
        }),
      )
      .join("\n") + "\n",
  );
  const truncated = await timing.report(30, false, {
    sdkSendMs: 35,
    sdkSendStartMs: 35,
    turnWindow: true,
  });
  assert.equal(truncated.status, "truncated");
  assert.equal(truncated.sdkSendStartMs, 5);
  assert.equal(truncated.spans.length, maxSdkTimingSpans);
  assert.ok(
    truncated.spans.some((span) => span.phase === httpPhase && span.startMs === 12),
    "The first in-turn HTTP span must survive a full preparation span window.",
  );
  await timing.discard();
  for (const turnWindow of [true, false]) {
    assert.deepEqual(
      await timing.report(60, !turnWindow, {
        sdkSendMs: 64,
        firstPublicDeltaMs: 98,
        turnWindow,
      }),
      { status: "boundaries", sendMs: 0, sdkSendMs: 4, firstPublicDeltaMs: 38, spans: [] },
    );
  }
  await timing.dispose();
});

test("a completed turn records the spans available without waiting for the exporter", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "native-sdk-timing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const origin = Date.now();
  t.mock.method(Date, "now", () => origin);
  const timing = await createNativeSdkTiming(scratch);
  const line = (name, start) =>
    JSON.stringify({
      type: "span",
      name,
      startTime: [Math.floor((origin + start) / 1000), ((origin + start) % 1000) * 1e6],
      endTime: [Math.floor((origin + start + 5) / 1000), ((origin + start + 5) % 1000) * 1e6],
    }) + "\n";
  const httpPhase = "session.timing.model_http_to_response_headers";
  await writeFile(timing.telemetry.filePath, line("session.timing.turn_preparation", 32));
  const window = { sdkSendMs: 31, sdkSendStartMs: 31, turnWindow: true };
  const early = await timing.report(30, false, window);
  assert.deepEqual(
    early.spans.map(({ phase }) => phase),
    ["session.timing.turn_preparation"],
  );
  await appendFile(timing.telemetry.filePath, line(httpPhase, 40));
  assert.deepEqual((await timing.report(30, false, window)).spans, [
    { phase: "session.timing.turn_preparation", startMs: 2, durationMs: 5 },
    { phase: httpPhase, startMs: 10, durationMs: 5 },
  ]);
  await timing.dispose();
});

test("an empty SDK trace does not hold back a completed reply", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "native-sdk-timing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const timing = await createNativeSdkTiming(scratch);
  await writeFile(timing.telemetry.filePath, "");
  const report = await timing.report(30, false, {
    sdkSendMs: 31,
    sdkSendStartMs: 31,
    turnWindow: true,
  });
  assert.equal(report.status, "boundaries");
  assert.deepEqual(report.spans, []);
  await timing.dispose();
});

test("native Claude bootstraps through GitHub sign-in without a custom provider", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-copilot-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const attempts = [];
  const proxy = createServer((_req, res) => res.writeHead(503).end());
  proxy.on("connect", (req, socket) => {
    attempts.push(req.url);
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise((resolve) => {
      proxy.close(resolve);
    });
  });
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const variables = {
    HTTP_PROXY: origin,
    HTTPS_PROXY: origin,
    ALL_PROXY: origin,
    http_proxy: origin,
    https_proxy: origin,
    all_proxy: origin,
    NO_PROXY: "",
    no_proxy: "",
  };
  for (const [name, value] of Object.entries(variables)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    });
  }
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const args = {
    directory,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    signal: AbortSignal.timeout(25_000),
  };
  await assert.rejects(
    createNativeCopilotSession({
      ...args,
      github: { kind: "delegated-copilot", token: "gho_syntheticoauth" },
    }),
    /admitted GitHub account/u,
  );
  assert.deepEqual(attempts, []);
  for (const github of [
    { kind: "member-oauth", token: "gho_syntheticoauth" },
    { kind: "member-oauth", token: "ghu_syntheticoauth" },
    { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
  ]) {
    attempts.length = 0;
    await assert.rejects(
      createNativeCopilotSession({
        ...args,
        github,
        signal: AbortSignal.timeout(25_000),
      }),
      /copilot_internal\/user/u,
    );
    assert.ok(attempts.length > 0);
    assert.ok(
      attempts.every((target) => target === "api.github.com:443"),
      attempts.join(", "),
    );
  }
});

test("native sends forward the logical journal turn ID separately from the prompt", async (t) => {
  const sendAndWait = t.mock.fn(async () => ({ data: { content: "Synthetic answer." } }));
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: () => () => {},
    sendAndWait,
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const { signal } = new AbortController();
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    signal,
  });
  try {
    const prompt = "Synthetic user text.";
    await session.send({ prompt, clientTurnId: "logical-turn", signal });
    await session.send({ prompt, signal });
    assert.deepEqual(
      sendAndWait.mock.calls.map(({ arguments: [message] }) => message),
      [{ prompt, clientTurnId: "logical-turn" }, { prompt }],
    );
  } finally {
    await session.close();
  }
});

test("blank or absent final messages after tools fail as no_response instead of reusing narration", async (t) => {
  const cases = [
    { name: "settled", events: [], settled: true },
    { name: "settled without a final event", events: [], settled: true, absent: true },
    {
      name: "declared tool never started",
      events: [],
      settled: undefined,
      absent: true,
      missingTool: true,
    },
    {
      name: "tools start after narration without declared calls",
      events: [],
      settled: true,
      absent: true,
      undeclared: true,
    },
    {
      name: "filtered",
      events: [{ type: "assistant.usage", data: { finishReason: "content_filter" } }],
      settled: undefined,
    },
    {
      name: "unfinished tool",
      events: [{ type: "tool.execution_start", data: { toolCallId: "other" } }],
      settled: undefined,
    },
  ];
  for (const { name, events, settled, absent, undeclared, missingTool } of cases) {
    await t.test(name, async (subtest) => {
      let emit;
      subtest.mock.method(CopilotClient.prototype, "createSession", async () => ({
        setTools: async () => {},
        on: (listener) => {
          emit = listener;
          return () => {};
        },
        async sendAndWait() {
          const narration = {
            type: "assistant.message",
            data: {
              content: "web_fetch received an error (HTTP 404).",
              ...(undeclared
                ? {}
                : {
                    toolRequests: [
                      { toolCallId: "call" },
                      ...(missingTool ? [{ toolCallId: "missing" }] : []),
                    ],
                  }),
            },
          };
          emit(narration);
          emit({ type: "tool.execution_start", data: { toolCallId: "call" } });
          emit({ type: "tool.execution_complete", data: { toolCallId: "call" } });
          for (const event of events) {
            emit(event);
          }
          if (absent) {
            return narration;
          }
          const final = { type: "assistant.message", data: { content: "" } };
          emit(final);
          return final;
        },
      }));
      subtest.mock.method(CopilotClient.prototype, "stop", async () => {});
      const { createNativeCopilotSession, NativeCopilotRequestFailure } =
        await import("./copilot-turn.mjs");
      const { signal } = new AbortController();
      const session = await createNativeCopilotSession({
        directory: process.cwd(),
        sessionId: randomUUID(),
        model: "claude-haiku-5.5",
        github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
        signal,
      });
      try {
        const notes = [];
        await assert.rejects(
          session.send({
            prompt: "Synthetic user text.",
            signal,
            onNarration: (text) => notes.push(text),
          }),
          (error) => {
            assert.ok(error instanceof NativeCopilotRequestFailure);
            assert.equal(error.reason, "no_response");
            assert.equal(error.journalContinuation, settled ? "settled-tools" : undefined);
            return true;
          },
        );
        assert.deepEqual(notes, ["web_fetch received an error (HTTP 404)."]);
      } finally {
        await session.close();
      }
    });
  }
});

test("a native turn with only blank replies fails as no_response instead of an empty answer", async (t) => {
  let emit;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    async sendAndWait() {
      emit({
        type: "assistant.message",
        data: { content: "", toolRequests: [{ toolCallId: "call" }] },
      });
      emit({ type: "assistant.message", ephemeral: true, data: { content: "Synthetic hidden." } });
      const final = { type: "assistant.message", data: { content: " " } };
      emit(final);
      return final;
    },
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const { signal } = new AbortController();
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: randomUUID(),
    model: "sparky/fixture",
    sparky: { model: "fixture", baseUrl: "http://127.0.0.1:9/v1", key: "fixture" },
    signal,
  });
  try {
    await assert.rejects(session.send({ prompt: "Synthetic user text.", signal }), {
      reason: "no_response",
      replaySafe: false,
    });
  } finally {
    await session.close();
  }
});

for (const [label, usage, replaySafe] of [
  ["ordinary usage allows fallback", {}, true],
  ["content filtering blocks fallback", { contentFilterTriggered: true }, false],
  ["a content-filter finish blocks fallback", { finishReason: "content_filter" }, false],
]) {
  test(`a blank Sparky terminal reply with ${label}`, async (t) => {
    let emit;
    t.mock.method(CopilotClient.prototype, "createSession", async () => ({
      setTools: async () => {},
      on: (listener) => {
        emit = listener;
        return () => {};
      },
      async sendAndWait() {
        emit({ type: "assistant.usage", data: { inputTokens: 100, outputTokens: 10, ...usage } });
        const final = { type: "assistant.message", data: { content: " " } };
        emit(final);
        return final;
      },
    }));
    t.mock.method(CopilotClient.prototype, "stop", async () => {});
    const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
    const { signal } = new AbortController();
    const session = await createNativeCopilotSession({
      directory: process.cwd(),
      sessionId: randomUUID(),
      model: "sparky/fixture",
      sparky: { model: "fixture", baseUrl: "http://127.0.0.1:9/v1", key: "fixture" },
      signal,
    });
    try {
      await assert.rejects(session.send({ prompt: "Synthetic user text.", signal }), {
        reason: "no_response",
        replaySafe,
      });
    } finally {
      await session.close();
    }
  });
}

test("native fetch routes unreadable and refused pages to Playwright", async (t) => {
  const start = t.mock.method(CopilotClient.prototype, "createSession", async () => ({}));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    signal: new AbortController().signal,
  });
  try {
    const { onPostToolUse, onPostToolUseFailure } = start.mock.calls[0].arguments[0].hooks;
    const fallback = "Failed to simplify HTML to markdown. Here is the raw content:\n";
    const capture = (toolName, textResultForLlm) =>
      onPostToolUse({ toolName, toolResult: { resultType: "success", textResultForLlm } });
    assert.match(
      capture("web_fetch", `${fallback}<div id="root"></div>`).additionalContext,
      /raw HTML, not a rendered page.*use Playwright.*this turn/u,
    );
    for (const result of [" \n", "You need to enable JavaScript to run this app."]) {
      assert.match(
        capture("web_fetch", result)?.additionalContext ?? "",
        /no rendered page content.*Use Playwright.*this turn.*before answering/u,
      );
    }
    assert.equal(
      capture("web_fetch", "You need to enable JavaScript to run this app.\nStore hours: 9 to 5."),
      undefined,
    );
    assert.equal(capture("web_fetch", `<div>${fallback}</div>`), undefined);
    const blocked = "Error: Failed to fetch https://example.org/ - status code 403";
    assert.match(
      onPostToolUseFailure?.({ toolName: "web_fetch", error: blocked })?.additionalContext ?? "",
      /refused \(HTTP 403\).*Playwright in this turn.*human verification.*independent public source/u,
    );
    assert.equal(onPostToolUseFailure({ toolName: "browser_navigate", error: blocked }), undefined);
    assert.match(
      capture("web_fetch", blocked).additionalContext,
      /refused \(HTTP 403\).*Playwright in this turn/u,
    );
    assert.equal(capture("web_fetch", `<article>${blocked}</article>`), undefined);
    for (const error of [
      "Error: Failed to fetch https://example.org/ - status code 503",
      "fetch failed",
    ]) {
      assert.match(
        onPostToolUseFailure({ toolName: "web_fetch", error })?.additionalContext ?? "",
        /could not read this URL.*Playwright in this turn/u,
      );
    }
    assert.equal(
      onPostToolUseFailure({
        toolName: "web_fetch",
        error:
          'WebFetchBlockedUrlError: URL "http://127.0.0.1/" resolves to blocked address 127.0.0.1.',
      }),
      undefined,
    );
    const missing = "Error: Failed to fetch https://example.org/discontinued - status code 404";
    for (const result of [
      capture("web_fetch", missing),
      onPostToolUseFailure({ toolName: "web_fetch", error: missing }),
    ]) {
      assert.match(result?.additionalContext ?? "", /HTTP 404.*Do not cite or recommend that URL/u);
    }
    assert.equal(capture("browser_navigate", fallback), undefined);
  } finally {
    await session.close();
  }
});

test("native view gives a workspace recovery path without echoing a rejected path", async (t) => {
  const start = t.mock.method(CopilotClient.prototype, "createSession", async () => ({}));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: randomUUID(),
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    signal: new AbortController().signal,
  });
  try {
    const { onPostToolUseFailure } = start.mock.calls[0].arguments[0].hooks;
    for (const error of [
      "Path does not exist",
      "Path does not exist or cannot be accessed: /synthetic-private/report.txt",
    ]) {
      const { additionalContext } = onPostToolUseFailure({ toolName: "view", error });
      assert.match(additionalContext, /path "\." to list the workspace/u);
      assert.match(additionalContext, /exact relative path returned.*open_workspace_file/u);
      assert.doesNotMatch(additionalContext, /synthetic-private/u);
    }
    assert.equal(onPostToolUseFailure({ toolName: "view", error: "File too large" }), undefined);
  } finally {
    await session.close();
  }
});

test("the native SDK guides a model to retry empty or malformed Research arguments", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-research-retry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const valid = {
    action: "record_check",
    id: "synthetic-topic",
    expectedRevision: 1,
    operationId: "synthetic-operation",
  };
  const inputs = ["{}", '{"action":"record_', JSON.stringify(valid)];
  let requests = 0;
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const sequence = requests++;
    const lastCall = messages.findLastIndex(
      ({ role, tool_calls }) => role === "assistant" && tool_calls?.length,
    );
    const feedback = messages.slice(lastCall + 1);
    const toolResult = feedback.find(({ role }) => role === "tool")?.content ?? "";
    const retryHint = feedback.find(({ role }) => role === "user")?.content ?? "";
    const retriesEmpty =
      sequence === 1 && /call the tool again.*parameters schema/iu.test(toolResult);
    const retriesMalformed =
      sequence === 2 &&
      /not valid JSON/iu.test(toolResult) &&
      /retry.*complete arguments/iu.test(retryHint) &&
      !/record_check|expectedRevision|operationId/u.test(retryHint);
    const args = sequence === 0 || retriesEmpty || retriesMalformed ? inputs[sequence] : undefined;
    const deltas =
      args === undefined
        ? [[{ role: "assistant", content: "Finished." }, "stop"]]
        : [
            [
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `research-${sequence}`,
                    type: "function",
                    function: { name: "research_topics", arguments: args },
                  },
                ],
              },
              null,
            ],
            [{}, "tool_calls"],
          ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of deltas) {
      const chunk = {
        id: `fixture-${sequence}`,
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [{ index: 0, delta, finish_reason }],
      };
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  t.after(() => {
    provider.closeAllConnections();
    return new Promise((resolve) => {
      provider.close(resolve);
    });
  });
  await once(provider, "listening");
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const session = await createNativeCopilotSession({
    directory,
    sessionId: randomUUID(),
    model: "sparky/fixture",
    sparky: {
      model: "fixture",
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
      key: "fixture",
    },
    signal: t.signal,
  });
  t.after(() => session.close());
  const writes = [];
  await session.send({
    prompt: "Record the synthetic Research check.",
    signal: t.signal,
    tools: [
      {
        name: "research_topics",
        description: "Record a synthetic Research check.",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string" },
            id: { type: "string" },
            expectedRevision: { type: "integer" },
            operationId: { type: "string" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        handler(args) {
          writes.push(args);
          return { resultType: "success", textResultForLlm: "Recorded." };
        },
      },
    ],
  });
  assert.deepEqual(writes, [valid]);
  assert.equal(requests, 4);
});

test("a timed-out native send retires the session before a second turn can install tools", async (t) => {
  const timeout = new Error("Timeout after 8000ms waiting for response completion");
  const setTools = t.mock.fn(async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools,
    on: () => () => {},
    sendAndWait: async () => {
      throw timeout;
    },
  }));
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const signal = new AbortController().signal;
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    signal,
  });

  const turn = { prompt: "Reply with hello.", timeoutMs: 8_000, signal };
  await assert.rejects(session.send(turn), { reason: "timeout", status: null, replaySafe: false });
  await assert.rejects(session.send(turn), { name: "AbortError" });
  assert.equal(setTools.mock.callCount(), 1);
  assert.equal(stop.mock.callCount(), 1);
});

test("native SDK refusals preserve specific failure facts without enabling replay", async (t) => {
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const directory = await mkdtemp(join(tmpdir(), "native-copilot-refusals-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let refusal;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: () => () => {},
    sendAndWait: async () => {
      throw refusal;
    },
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  for (const [error, expected] of [
    [
      new Error("Timeout after 60000ms waiting for session.idle"),
      { reason: "timeout", status: null, timeoutMs: 60_000 },
    ],
    [
      Object.assign(new Error("Provider context refusal"), {
        data: { errorType: "query", providerErrorCode: "context_length_exceeded", statusCode: 400 },
      }),
      { reason: "context_window", status: 400 },
    ],
    [Object.assign(new Error("Refused"), { status: 401 }), { reason: "auth", status: 401 }],
    [Object.assign(new Error("Refused"), { status: 422 }), { reason: "http_error", status: 422 }],
    [
      Object.assign(new Error("Policy refusal"), { data: { dlpBlock: true, statusCode: 403 } }),
      { reason: "policy_block", status: 403 },
    ],
    [
      Object.assign(new Error("Plan limit"), { data: { errorType: "quota" } }),
      { reason: "plan_limit", status: null },
    ],
    [
      Object.assign(new Error("Worker write failed"), { code: "ENOSPC" }),
      { reason: "disk_full", status: null },
    ],
    [
      Object.assign(new Error("Provider response stalled"), { code: "UND_ERR_BODY_TIMEOUT" }),
      { reason: "stall", status: null },
    ],
  ]) {
    refusal = error;
    const signal = new AbortController().signal;
    const session = await createNativeCopilotSession({
      directory,
      sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
      model: "claude-haiku-5.5",
      github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
      signal,
    });
    try {
      await assert.rejects(session.send({ prompt: "Hello.", signal }), {
        ...expected,
        replaySafe: false,
      });
    } finally {
      await session.close();
    }
  }
});

test("native Copilot retires the session when tool setup stalls before a send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const setup = Promise.withResolvers();
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools() {
      setup.resolve();
      return Promise.withResolvers().promise;
    },
    sendAndWait: () => assert.fail("A turn cannot send with unsettled tool setup."),
  }));
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    github: { kind: "member-oauth", token: "ghu_fixture" },
    signal: t.signal,
  });
  const sending = session.send({ prompt: "Reply.", signal: t.signal });
  await setup.promise;
  t.mock.timers.tick(30_000);
  await assert.rejects(sending, { reason: "timeout", replaySafe: false });
  assert.equal(stop.mock.callCount(), 1);
});

test("native provider refusal emits only bounded request facts and applies model settings", async (t) => {
  const switchTo = t.mock.fn(async ({ modelId }) => ({ modelId }));
  let emit;
  const error = Object.assign(new Error("Private provider response"), {
    data: { errorType: "query", statusCode: 503, turnId: "fixture-turn" },
  });
  const refuse = async () => {
    emit({ type: "assistant.turn_start", data: { turnId: "fixture-turn" } });
    throw error;
  };
  const sendMessages = t.mock.fn(refuse);
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { model: { switchTo }, sendMessages },
    setTools: async () => {},
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: refuse,
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const signal = new AbortController().signal;
  const model = "claude-haiku-5.5";
  const open = () =>
    createNativeCopilotSession({
      directory: process.cwd(),
      sessionId: randomUUID(),
      model,
      github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
      signal,
    });
  const session = await open();
  await assert.rejects(
    session.send({
      model,
      reasoningEffort: "low",
      contextTier: "default",
      prompt: "Hello.",
      timeoutMs: 8_000,
      signal,
    }),
    {
      message: "Native Copilot provider request failed.",
      reason: "overloaded",
      status: 503,
      replaySafe: true,
    },
  );
  assert.deepEqual(switchTo.mock.calls[0].arguments, [
    {
      modelId: model,
      reasoningEffort: "low",
      contextTier: "default",
    },
  ]);
  const clientTurnId = randomUUID();
  const continuation = await open();
  await assert.rejects(
    continuation.send({
      model,
      reasoningEffort: "low",
      contextTier: "default",
      prompt: "Hello.",
      clientTurnId,
      resumeFirstMessage: true,
      timeoutMs: 8_000,
      signal,
    }),
    { reason: "overloaded", status: 503, replaySafe: true },
  );
  assert.deepEqual(sendMessages.mock.calls[0].arguments, [
    { messages: [], clientTurnId, wait: true },
  ]);
});

test("successive native sends reuse unchanged settings and apply changed model settings", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const setReasoningEffort = t.mock.fn(async ({ reasoningEffort }) => ({ reasoningEffort }));
  const switchTo = t.mock.fn(async ({ modelId }) =>
    modelId === "deferred-model" ? { deferred: true } : { modelId },
  );
  const sendAndWait = t.mock.fn(async ({ prompt }) => ({ data: { content: prompt } }));
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { model: { setReasoningEffort, switchTo }, mcp: browserDiscoveryRpc },
    setTools: async () => {},
    on: () => () => {},
    sendAndWait,
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "gpt-5.4";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "member-oauth", token: "gho_syntheticoauth" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  for (const [turnId, reasoningEffort, contextTier] of [
    ["first", "medium", "long_context"],
    ["same", "medium", "long_context"],
    ["changed", "low", "long_context"],
    ["back-to-default", "low", undefined],
  ]) {
    send({ type: "turn", turnId, model, reasoningEffort, contextTier, prompt: turnId, tools: [] });
    assert.deepEqual(withoutSdkTurnOrder(await receive()), {
      type: "complete",
      turnId,
      text: turnId,
    });
  }
  const nextModel = "gpt-6-luna";
  for (const [turnId, reasoningEffort, reasoningSummary] of [
    ["change-model", "medium", "concise"],
    ["clear-effort-and-summary", undefined, undefined],
  ]) {
    send({
      type: "turn",
      turnId,
      model: nextModel,
      reasoningEffort,
      reasoningSummary,
      prompt: turnId,
      tools: [],
    });
    assert.deepEqual(withoutSdkTurnOrder(await receive()), {
      type: "complete",
      turnId,
      text: turnId,
    });
  }
  const dispatched = sendAndWait.mock.callCount();
  send({
    type: "turn",
    turnId: "deferred-switch",
    model: "deferred-model",
    prompt: "Must not be sent with the old model.",
    tools: [],
  });
  const failed = await receive();
  assert.equal(failed.type, "requestFailed");
  assert.equal(failed.reason, "sdk_error");
  assert.equal(sendAndWait.mock.callCount(), dispatched);
  send({ type: "close" });
  await worker;
  assert.deepEqual(
    switchTo.mock.calls.map(({ arguments: args }) => args),
    [
      [{ modelId: model, reasoningEffort: "medium", contextTier: "long_context" }],
      [{ modelId: model, reasoningEffort: "low", contextTier: "default" }],
      [{ modelId: nextModel, reasoningEffort: "medium", reasoningSummary: "concise" }],
      [{ modelId: nextModel, reasoningEffort: null, reasoningSummary: "none" }],
      [{ modelId: "deferred-model", reasoningEffort: null }],
    ],
  );
  assert.deepEqual(
    setReasoningEffort.mock.calls.map(({ arguments: args }) => args),
    [[{ reasoningEffort: "low" }]],
  );
});

test("a warm session installs the Send's Copilot credential before switching models", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const calls = [];
  const setCredentials = t.mock.fn(async ({ credentials }) => {
    calls.push(["credential", credentials.token]);
    return { success: true, copilotUserResolved: true };
  });
  const switchTo = t.mock.fn(async ({ modelId }) => {
    calls.push(["model", modelId]);
    return { modelId };
  });
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { model: { switchTo }, gitHubAuth: { setCredentials }, mcp: browserDiscoveryRpc },
    setTools: async () => {},
    on: () => () => {},
    sendAndWait: async ({ prompt }) => ({ data: { content: prompt } }),
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  send({
    type: "open",
    sessionId: "1c5b0f1e-6c2f-4a59-9a43-6ad0b8d3f0a1",
    model: "gpt-6-luna",
    github: { kind: "member-oauth", token: "gho_syntheticwarm" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const shared = { kind: "delegated-copilot", token: "github_pat_synthetic_shared" };
  for (const turnId of ["rebind", "same-credential"]) {
    send({
      type: "turn",
      turnId,
      model: "claude-haiku-5.5",
      github: shared,
      prompt: turnId,
      tools: [],
    });
    assert.deepEqual(withoutSdkTurnOrder(await receive()), {
      type: "complete",
      turnId,
      text: turnId,
    });
  }
  send({
    type: "turn",
    turnId: "malformed",
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "gho_wrongkind" },
    prompt: "Must not be sent.",
    tools: [],
  });
  assert.equal((await receive()).type, "requestFailed");
  send({ type: "close" });
  await worker;
  assert.deepEqual(calls, [
    ["credential", shared.token],
    ["model", "claude-haiku-5.5"],
  ]);
});

test("a reopened Luna session clears inherited effort on the first Haiku 4.5 send", async (t) => {
  const haiku = "claude-haiku-4.5";
  let sessionEffort = "medium";
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const switchTo = t.mock.fn(async ({ modelId, reasoningEffort }) => {
    if (reasoningEffort !== undefined) {
      sessionEffort = reasoningEffort;
    }
    return { modelId };
  });
  const resumeSession = t.mock.method(
    CopilotClient.prototype,
    "resumeSession",
    async (_sessionId, { model }) => ({
      rpc: { model: { switchTo }, mcp: browserDiscoveryRpc },
      setTools: async () => {},
      on: () => () => {},
      async sendAndWait({ prompt }) {
        if (model === haiku && sessionEffort !== null) {
          throw new Error("This model does not support the inherited reasoning effort.");
        }
        return { data: { content: prompt } };
      },
    }),
  );
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory: "/unused-retained-state", resume: true },
  });
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: haiku,
    github: { kind: "member-oauth", token: "gho_syntheticoauth" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  for (const turnId of ["switch", "follow-up"]) {
    send({ type: "turn", turnId, model: haiku, prompt: turnId, tools: [] });
    assert.deepEqual(withoutSdkTurnOrder(await receive()), {
      type: "complete",
      turnId,
      text: turnId,
    });
  }
  send({ type: "close" });
  await worker;
  assert.equal(resumeSession.mock.callCount(), 1);
  assert.deepEqual(
    switchTo.mock.calls.map(({ arguments: args }) => args),
    [[{ modelId: haiku, reasoningEffort: null }]],
  );
});

test("a later native provider refusal cannot switch models without visible output", async (t) => {
  const firstRequest = { type: "assistant.turn_start", data: { turnId: "first" } };
  const nextRequest = { type: "assistant.turn_start", data: { turnId: "second" } };
  const usage = { type: "assistant.usage", data: { inputTokens: 12, outputTokens: 2 } };
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  for (const [label, progress] of [
    ["successful request reported via usage", usage],
    ["second agent-loop turn without usage", nextRequest],
  ]) {
    await t.test(label, async (caseContext) => {
      let emit;
      caseContext.mock.method(CopilotClient.prototype, "createSession", async () => ({
        setTools: async () => {},
        on: (listener) => {
          emit = listener;
          return () => {};
        },
        sendAndWait: async () => {
          emit(firstRequest);
          emit(progress);
          throw Object.assign(new Error("Provider busy"), {
            data: { errorType: "query", statusCode: 503, turnId: "second" },
          });
        },
      }));
      caseContext.mock.method(CopilotClient.prototype, "stop", async () => {});
      const signal = new AbortController().signal;
      const session = await createNativeCopilotSession({
        directory: process.cwd(),
        sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
        model: "claude-haiku-5.5",
        github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
        signal,
      });
      try {
        await assert.rejects(session.send({ prompt: "Hello.", timeoutMs: 8_000, signal }), {
          reason: "overloaded",
          status: 503,
          replaySafe: false,
        });
      } finally {
        await session.close();
      }
    });
  }
});

async function nativeSocketFixture(
  t,
  { moduleUrl = "./copilot-native-session.mjs", onConnect, retainedState, timingScratch } = {},
) {
  const { runNativeCopilotSocket } = await import(moduleUrl);
  const server = createSocketServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const connected = once(server, "connection");
  const socket = createConnection(server.address());
  if (onConnect) {
    socket.once("connect", onConnect);
  }
  const worker = runNativeCopilotSocket(socket, { retainedState, timingScratch });
  const [host] = await connected;
  t.after(() => host.destroy());
  const incoming = host.iterator();
  let received = Buffer.alloc(0);
  const send = (frame) => {
    const payload = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    host.write(Buffer.concat([header, payload]));
  };
  const receive = async () => {
    while (received.length < 4 || received.length < 4 + received.readUInt32BE()) {
      const next = await incoming.next();
      assert.equal(next.done, false);
      received = Buffer.concat([received, next.value]);
    }
    const end = 4 + received.readUInt32BE();
    const frame = JSON.parse(received.subarray(4, end).toString());
    received = received.subarray(end);
    return frame;
  };
  return { send, receive, worker, disconnect: () => host.end() };
}

test(
  "the native workspace publishes unchanged binary files and returns bounded refusal reasons",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "native-publication-"));
    const previousDirectory = process.cwd();
    t.after(async () => {
      process.chdir(previousDirectory);
      await rm(root, { recursive: true, force: true });
    });
    const directory = join(root, "work");
    await mkdir(directory);
    await mkdir(join(directory, "output"));
    const expected = Buffer.alloc(48 * 1024 + 3, 0x89);
    expected.set([255, 0, 10], expected.length - 3);
    await writeFile(join(directory, "output", "result.bin"), expected);
    await copyFile(join(directory, "output", "result.bin"), join(directory, "changed.bin"));
    await writeFile(join(directory, "oversized.bin"), "");
    await truncate(join(directory, "oversized.bin"), 8 * 1024 * 1024 + 1);
    await writeFile(join(root, "private.bin"), "not in the native workspace");
    await symlink("../private.bin", join(directory, "link.bin"));
    await symlink("..", join(directory, "outside"));
    process.chdir(directory);

    t.mock.method(CopilotClient.prototype, "start", async () => {});
    t.mock.method(CopilotClient.prototype, "stop", async () => {});
    let publish;
    let call = 0;
    t.mock.method(CopilotClient.prototype, "createSession", async () => ({
      setTools: async (definitions) => {
        publish = definitions.find(({ name }) => name === "publish_workspace_file").handler;
      },
      on: () => () => {},
      sendAndWait: async ({ prompt }) => {
        const result = await publish(
          { path: prompt },
          { toolCallId: `publish-${++call}`, signal: new AbortController().signal },
        );
        return { data: { content: result.textResultForLlm } };
      },
    }));
    const { send, receive, worker } = await nativeSocketFixture(t);
    const model = "claude-haiku-5.5";
    send({
      type: "open",
      sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
      model,
      github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
      sparky: null,
    });
    assert.equal((await receive()).workspacePublication, true);
    for (const [path, reason] of [
      ["output/result.bin", undefined],
      ["link.bin", "file_linked_or_not_regular"],
      ["outside/private.bin", "file_linked_or_not_regular"],
      ["../private.bin", "invalid_path"],
      ["missing.bin", "file_missing"],
      ["oversized.bin", "file_too_large"],
      ["changed.bin", "file_changed"],
    ]) {
      const turnId = `turn-${call + 1}`;
      send({
        type: "turn",
        turnId,
        model,
        prompt: path,
        tools: [{ name: "publish_workspace_file", description: "Publish", parameters: {} }],
      });
      const tool = await receive();
      assert.equal(tool.type, "tool");
      const { callId } = tool;
      const read = async (offset) => {
        send({ type: "workspaceFileRead", turnId, callId, offset });
        const chunk = await receive();
        assert.equal(chunk.type, "workspaceFileChunk");
        assert.equal(chunk.offset, offset);
        return chunk;
      };
      const first = await read(0);
      if (path === "output/result.bin") {
        const second = await read(48 * 1024);
        assert.deepEqual(
          Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(second.data, "base64")]),
          expected,
        );
      } else {
        let refused = first;
        if (path === "changed.bin") {
          assert.equal(first.totalBytes, expected.length);
          await appendFile(join(directory, path), "changed");
          refused = await read(48 * 1024);
        }
        assert.deepEqual(refused, {
          type: "workspaceFileChunk",
          turnId,
          callId,
          offset: path === "changed.bin" ? 48 * 1024 : 0,
          refusal: true,
          reason,
        });
      }
      send({ type: "toolResult", turnId, callId, text: "Settled." });
      assert.equal((await receive()).type, "complete");
    }
    send({ type: "close" });
    await worker;
  },
);

test("native Copilot attaches the generated image once and does not publish a preview", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-generated-image-"));
  const previousDirectory = process.cwd();
  process.chdir(directory);
  t.after(async () => {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  });
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const imageId = "sha256:4ff6ab670a58c14270e034e2090d9a432caa263a14e0a25785386b0c12f880b5";
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async ({ hooks, tools }) => {
    assert.ok(tools.availableTools.includes("builtin:image_generation"));
    assert.equal(tools.imageGeneration.enabled, true);
    return {
      setTools: async () => {},
      on: () => () => {},
      async sendAndWait({ prompt }) {
        const toolName = "image_generation";
        const preflight = hooks.onPreToolUse({ toolName });
        if (preflight) {
          assert.equal(preflight.permissionDecision, "deny");
          return { data: { content: preflight.permissionDecisionReason } };
        }
        const result = await hooks.onPostToolUse({
          toolName,
          toolResult: {
            resultType: "success",
            contents: [{ type: "image", mimeType: "image/png", data }],
            structuredContent: {
              imageGeneration: {
                images: [{ contentIndex: 0, mimeType: "image/png", imageId: prompt }],
              },
            },
          },
        });
        return { data: { content: result.additionalContext } };
      },
    };
  });
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "member-oauth", token: "gho_syntheticfixture" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const tools = [{ name: "publish_workspace_file", description: "Publish", parameters: {} }];
  send({ type: "turn", turnId: "image", model, prompt: imageId, tools });
  const publication = await receive();
  assert.equal(publication.type, "tool");
  assert.equal(publication.name, "publish_workspace_file");
  assert.equal(publication.arguments.attachToChat, true);
  assert.match(publication.arguments.filename, /^generated-image-[a-f0-9]{8}\.png$/u);
  assert.notEqual(publication.arguments.filename, publication.arguments.path);
  assert.deepEqual(
    await readFile(join(directory, publication.arguments.path)),
    Buffer.from(data, "base64"),
  );
  send({
    type: "toolResult",
    turnId: "image",
    callId: publication.callId,
    text: JSON.stringify({ writeApplied: true, artifact: { kind: "file" } }),
  });
  assert.match((await receive()).text, /already attached as chat file cards/u);
  assert.ok(!(await readdir(directory)).includes(publication.arguments.path));
  send({ type: "turn", turnId: "preview", model, prompt: "sha256:other", tools });
  const preview = await receive();
  assert.equal(preview.type, "complete");
  assert.match(preview.text, /Attached 0 generated image/u);
  send({ type: "turn", turnId: "no-attachments", model, prompt: imageId, tools: [] });
  assert.match((await receive()).text, /Image attachments are unavailable/u);
  send({ type: "close" });
  await worker;
});

test("native identity admission can reopen after a fake 503 and never copies private bodies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-identity-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let response;
  let identityRequests = 0;
  const server = createServer((request, reply) => {
    if (request.url !== "/copilot_internal/user") {
      reply.writeHead(404).end();
      return;
    }
    identityRequests += 1;
    reply.writeHead(response.status, { "content-type": "application/json" });
    reply.end(JSON.stringify(response.body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => {
      server.close(resolve);
    });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const key of ["COPILOT_DEBUG_GITHUB_API_URL", "GITHUB_API_URL", "COPILOT_API_URL"]) {
    const previous = process.env[key];
    process.env[key] = origin;
    t.after(() => {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    });
  }
  for (const [index, next] of [
    {
      status: 503,
      body: { message: "Service Unavailable", private: "private-upstream-marker" },
      bodyCode: "service_unavailable",
    },
    {
      status: 200,
      body: { login: "synthetic-identity", copilot_plan: "individual", endpoints: { api: origin } },
    },
    {
      status: 403,
      body: { message: "Resource not accessible by personal access token" },
      bodyCode: "token_not_permitted",
    },
  ].entries()) {
    response = next;
    const before = identityRequests;
    const { send, receive, disconnect, worker } = await nativeSocketFixture(t, {
      retainedState: { directory: root, journal: true },
      timingScratch: root,
    });
    const retired =
      next.status === 200 ? worker : assert.rejects(worker, /did not receive a close request/u);
    send({
      type: "open",
      sessionId: randomUUID(),
      model: "sparky/fixture",
      github: { kind: "member-oauth", token: `gho_syntheticidentity${index}` },
      sparky: { model: "fixture" },
    });
    const frame = await receive();
    assert.ok(identityRequests > before);
    if (next.status === 200) {
      assert.equal(frame.type, "ready", JSON.stringify(frame));
      send({ type: "close" });
      await retired;
      continue;
    }
    assert.deepEqual(frame, {
      type: "journalOpenFailed",
      phase: "create",
      reason: "github_identity",
      errorClass: "error",
      rpcCode: -32603,
      identityFailure: {
        endpoint: "copilot_user",
        kind: "http",
        httpStatus: response.status,
        bodyBytes: Buffer.byteLength(JSON.stringify({ message: response.body.message })),
        bodyCode: next.bodyCode,
      },
    });
    disconnect();
    await retired;
  }
});

test("Main journal open exposes only a bounded SDK reason, not the exception text", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  t.mock.method(CopilotClient.prototype, "resumeSession", async () => {
    throw Object.assign(
      new Error('Default BYOK provider "synthetic-private-exception-marker" is not registered.'),
      { code: -32603, data: { errorType: "authentication", statusCode: 401, private: "omit" } },
    );
  });
  const { send, receive, disconnect, worker } = await nativeSocketFixture(t, {
    retainedState: { directory: "/unused-journal", resume: true, journal: true },
  });
  const retired = assert.rejects(worker, /did not receive a close request/u);
  send({
    type: "open",
    historyOnly: true,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "grogu-journal",
    github: null,
    sparky: null,
  });
  assert.deepEqual(await receive(), {
    type: "journalOpenFailed",
    phase: "resume",
    reason: "provider_registry",
    errorClass: "error",
    rpcCode: -32603,
    sdkCode: "authentication",
    httpStatus: 401,
  });
  disconnect();
  await retired;
});

test("native SDK resume preserves history when switching between BYOK and Copilot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-journal-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "07aa519e-2baa-4f44-a60c-a432e7c101c9";
  const first = join(root, "editor");
  const second = join(root, "restored");
  const third = join(root, "sparky");
  const journalPath = (directory) => join(directory, "session-state", sessionId);
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const editor = await createNativeCopilotSession({
    directory: root,
    sessionId,
    model: "grogu-journal",
    historyOnly: true,
    retainedState: { directory: first, journal: true },
    signal: AbortSignal.timeout(10_000),
  });
  const content = "Synthetic earlier Main delivery.";
  try {
    await editor.importMessage({
      type: "assistant.message",
      data: { messageId: "c57d4f20-39fa-4f5e-80bb-556465513201", content },
    });
    await editor.flushJournal();
  } finally {
    await editor.close();
  }
  await mkdir(journalPath(second), { recursive: true });
  for (const name of ["events.jsonl", "workspace.yaml"]) {
    await copyFile(join(journalPath(first), name), join(journalPath(second), name));
  }
  const resume = CopilotClient.prototype.resumeSession;
  const transitions = [];
  t.mock.method(CopilotClient.prototype, "resumeSession", async function (id, config) {
    // Keep real CAPI-mode resume and journal processing, without authentication or inference.
    const session = await resume.call(this, id, {
      ...config,
      github: { capi: config.github.capi, telemetryEnabled: false },
    });
    transitions.push({
      capi: config.github.capi.enabled,
      defaultProvider: config.inference.defaultProvider,
      retained: (await session.getEvents()).some((event) => event.data?.content === content),
    });
    return session;
  });
  const restored = await createNativeCopilotSession({
    directory: root,
    sessionId,
    model: "gpt-6-luna",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    retainedState: { directory: second, journal: true, resume: true },
    signal: AbortSignal.timeout(10_000),
  });
  try {
    await restored.flushJournal();
  } finally {
    await restored.close();
  }
  await mkdir(journalPath(third), { recursive: true });
  for (const name of ["events.jsonl", "workspace.yaml"]) {
    await copyFile(join(journalPath(second), name), join(journalPath(third), name));
  }
  const byok = await createNativeCopilotSession({
    directory: root,
    sessionId,
    model: "sparky/fixture",
    sparky: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1", key: "synthetic-only" },
    retainedState: { directory: third, journal: true, resume: true },
    signal: AbortSignal.timeout(10_000),
  });
  try {
    await byok.flushJournal();
  } finally {
    await byok.close();
  }
  assert.deepEqual(transitions, [
    { capi: true, defaultProvider: null, retained: true },
    { capi: false, defaultProvider: "sparky", retained: true },
  ]);
});

test("a confined Copilot history editor completes compaction without a Sparky relay", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-capi-compaction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const compact = t.mock.fn(async () => ({
    success: true,
    messagesRemoved: 1,
    summaryContent: "Synthetic saved summary.",
  }));
  const github = { kind: "delegated-copilot", token: "github_pat_syntheticCompaction" };
  t.mock.method(CopilotClient.prototype, "createSession", async (config) => {
    assert.equal(config.model, "gpt-6-luna");
    assert.equal(config.github.token, github.token);
    assert.equal(config.github.capi.enabled, true);
    assert.equal(config.github.mcp, undefined);
    assert.deepEqual(config.mcp.disabledServers, ["github-mcp-server"]);
    assert.deepEqual(config.tools.availableTools, []);
    return { rpc: { history: { compact } }, async disconnect() {} };
  });
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory: root, resume: false, journal: true },
  });
  void worker.catch(() => {});
  send({
    type: "open",
    sessionId: randomUUID(),
    historyOnly: true,
    historyCompaction: true,
    model: "gpt-6-luna",
    github,
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const turnId = randomUUID();
  send({ type: "historyCompact", turnId });
  assert.deepEqual(await receive(), { type: "historyCompacted", turnId });
  assert.equal(compact.mock.callCount(), 1);
  send({ type: "close" });
  await worker;
});

test("a journal worker restores imported Main history and truncates only the selected native tail", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-main-journal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "07aa519e-2baa-4f44-a60c-a432e7c101c9";
  const retainedId = "c57d4f20-39fa-4f5e-80bb-556465513201";
  const operationId = "b02fdc9f-1119-4f11-a659-3679815a6389";
  const toolCallId = "fixture-history-call";
  const toolText = "Synthetic historical result.\n".repeat(8_000);
  const toolRequest = { name: "lookup_fixture", toolCallId, arguments: { query: "fixture" } };
  const first = join(root, "first");
  const second = join(root, "second");
  const journalPath = (directory) => join(directory, "session-state", sessionId);
  const open = {
    type: "open",
    sessionId,
    historyOnly: true,
    model: "grogu-journal",
    github: null,
    sparky: null,
  };
  await t.test(
    "a migration editor compacts imported history and a side fork keeps the summary but not the tail",
    async (compactionTest) => {
      const compactionRoot = await mkdtemp(join(tmpdir(), "native-history-compaction-"));
      compactionTest.after(() => rm(compactionRoot, { recursive: true, force: true }));
      const compactionSessionId = "7754ea74-fecd-408f-b889-9ca105aef568";
      const turnId = "b02fdc9f-1119-4f11-a659-3679815a6389";
      const summary = "Synthetic sealed migration summary.";
      const { send, receive, worker } = await nativeSocketFixture(compactionTest, {
        retainedState: { directory: compactionRoot, resume: false, journal: true },
      });
      void worker.catch(() => {});
      send({
        type: "open",
        sessionId: compactionSessionId,
        historyOnly: true,
        historyCompaction: true,
        model: "sparky/fixture",
        github: null,
        sparky: { model: "fixture" },
      });
      assert.equal((await receive()).retainedState, true);
      for (let index = 0; index < 24; index++) {
        send({
          type: "historyImport",
          turnId,
          text: `Synthetic migration question ${index}.`,
          message: { role: "user" },
        });
        assert.equal((await receive()).type, "historyImported");
        send({
          type: "historyImport",
          turnId,
          text: `Synthetic migration answer ${index}.`,
          message: { role: "assistant", messageId: randomUUID() },
        });
        assert.equal((await receive()).type, "historyImported");
      }
      send({ type: "historyCompact", turnId });
      const chunks = [];
      let requestId;
      for (;;) {
        const event = await receive();
        assert.equal(event.type, "sparkyRequest");
        assert.equal(event.turnId, turnId);
        requestId ??= event.requestId;
        assert.equal(event.requestId, requestId);
        chunks.push(Buffer.from(event.data, "base64"));
        if (event.last) {
          break;
        }
      }
      const request = JSON.parse(Buffer.concat(chunks));
      assert.equal(request.model, "fixture");
      assert.ok(JSON.stringify(request.messages).includes("Synthetic migration question 0."));
      const frame = { type: "sparkyResponse", turnId, requestId };
      assert.notEqual(request.stream, true);
      const body = JSON.stringify({
        id: "migration-fixture",
        object: "chat.completion",
        created: 1,
        model: "fixture",
        choices: [
          { index: 0, message: { role: "assistant", content: summary }, finish_reason: "stop" },
        ],
      });
      send({ ...frame, phase: "status", status: 200, contentType: "application/json" });
      send({
        ...frame,
        phase: "data",
        data: Buffer.from(body).toString("base64"),
      });
      send({ ...frame, phase: "end" });
      assert.deepEqual(await receive(), { type: "historyCompacted", turnId });
      send({ type: "close" });
      await worker;
      const history = (
        await readFile(
          join(compactionRoot, "session-state", compactionSessionId, "events.jsonl"),
          "utf8",
        )
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const visible = history.filter(
        ({ type, checkpoint }) =>
          checkpoint !== true && (type === "user.message" || type === "assistant.message"),
      );
      assert.equal(visible.length, 48);
      const compacted = history.find(
        ({ type, data, checkpoint }) =>
          type === "session.compaction_complete" &&
          checkpoint !== true &&
          data.success === true &&
          data.trigger === "manual" &&
          JSON.stringify(data).includes(summary),
      );
      assert.ok(compacted);
      const resume = () =>
        nativeSocketFixture(compactionTest, {
          retainedState: { directory: compactionRoot, resume: true, journal: true },
        });
      const resumeOpen = { ...open, sessionId: compactionSessionId };
      const parent = await resume();
      parent.send(resumeOpen);
      assert.equal((await parent.receive()).retainedState, true);
      const trailingText = "Do not include this later request in the fork.";
      parent.send({
        type: "historyImport",
        turnId,
        text: trailingText,
        message: { role: "user" },
      });
      assert.equal((await parent.receive()).type, "historyImported");
      parent.send({ type: "close" });
      await parent.worker;
      const readEvents = async (id) =>
        (await readFile(join(compactionRoot, "session-state", id, "events.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map(JSON.parse);
      const boundary = (await readEvents(compactionSessionId)).find(
        ({ type, data }) => type === "user.message" && data.content === trailingText,
      );
      assert.ok(boundary);
      const editor = await resume();
      editor.send(resumeOpen);
      assert.equal((await editor.receive()).retainedState, true);
      editor.send({ type: "historyFork", turnId, eventId: boundary.id });
      const fork = await editor.receive();
      assert.equal(fork.type, "historyForked");
      assert.notEqual(fork.sdkSessionId, compactionSessionId);
      editor.send({ type: "close" });
      await editor.worker;
      const child = await readEvents(fork.sdkSessionId);
      assert.equal(child.find(({ id }) => id === compacted.id)?.data.summaryContent, summary);
      assert.ok(!child.some(({ id }) => id === boundary.id));

      const restored = join(compactionRoot, "restored");
      const relativeJournal = join("session-state", fork.sdkSessionId);
      await mkdir(join(restored, relativeJournal), { recursive: true });
      for (const name of ["events.jsonl", "workspace.yaml"]) {
        await writeFile(
          join(restored, relativeJournal, name),
          await readFile(join(compactionRoot, relativeJournal, name)),
        );
      }
      const resumed = await nativeSocketFixture(compactionTest, {
        retainedState: { directory: restored, resume: true, journal: true },
      });
      resumed.send({
        type: "open",
        sessionId: fork.sdkSessionId,
        model: "sparky/fixture",
        github: null,
        sparky: { model: "fixture" },
        prepareSdk: true,
      });
      const ready = await resumed.receive();
      assert.equal(ready.type, "ready");
      assert.equal(ready.prepareSdk, true);
      resumed.send({
        type: "turn",
        turnId,
        clientTurnId: randomUUID(),
        model: "sparky/fixture",
        prompt: "Continue the compacted side chat.",
        tools: [],
      });
      const requestChunks = [];
      let forkRequest;
      do {
        forkRequest = await resumed.receive();
        assert.equal(forkRequest.type, "sparkyRequest");
        requestChunks.push(Buffer.from(forkRequest.data, "base64"));
      } while (!forkRequest.last);
      const modelInput = JSON.stringify(JSON.parse(Buffer.concat(requestChunks)).messages);
      assert.ok(modelInput.includes(summary));
      assert.ok(!modelInput.includes(trailingText));
      assert.ok(!modelInput.includes("Synthetic migration answer"));
      const response = { ...frame, requestId: forkRequest.requestId };
      resumed.send({ ...response, phase: "status", status: 200, contentType: "text/event-stream" });
      const data = `data: ${JSON.stringify({
        id: "fork-fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Synthetic fork reply." },
            finish_reason: "stop",
          },
        ],
      })}\n\ndata: [DONE]\n\n`;
      resumed.send({ ...response, phase: "data", data: Buffer.from(data).toString("base64") });
      resumed.send({ ...response, phase: "end" });
      for (;;) {
        const event = await resumed.receive();
        assert.notEqual(event.type, "requestFailed");
        if (event.type === "complete") {
          assert.equal(event.text, "Synthetic fork reply.");
          break;
        }
      }
      resumed.send({ type: "close" });
      await resumed.worker;
    },
  );
  const write = async (directory, resume, mutate) => {
    const { send, receive, worker } = await nativeSocketFixture(t, {
      retainedState: { directory, resume, journal: true },
    });
    send(open);
    assert.equal((await receive()).retainedState, true);
    await mutate(send, receive);
    send({ type: "close" });
    await worker;
  };
  const read = async (directory) =>
    (await readFile(join(journalPath(directory), "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  await mkdir(journalPath(first), { recursive: true });
  await write(first, false, async (send, receive) => {
    for (const [text, message] of [
      ["Retain this earlier automation alert.", { role: "assistant", messageId: retainedId }],
      ["Remove this request.", { role: "user", imageCount: 1 }],
      [
        "",
        {
          role: "assistant",
          messageId: "c6910f33-eea5-4b07-ade4-1fad889a7d5b",
          sourceTurnId: operationId,
          toolRequests: [toolRequest],
        },
      ],
      ["", { role: "tool", phase: "start", sourceTurnId: operationId, request: toolRequest }],
      [
        toolText,
        { role: "tool", phase: "complete", sourceTurnId: operationId, toolCallId, success: true },
      ],
      ["Remove this reply.", { role: "assistant", messageId: operationId }],
    ]) {
      if (message.imageCount) {
        send({
          type: "imageChunk",
          turnId: operationId,
          mimeType: "image/png",
          last: true,
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
        });
      }
      const record = { type: "historyImport", turnId: operationId, text, message };
      if (text === toolText) {
        const bytes = Buffer.from(JSON.stringify(record));
        for (let offset = 0; offset < bytes.length; offset += 48 * 1024) {
          const end = Math.min(offset + 48 * 1024, bytes.length);
          send({
            type: "historyImportChunk",
            turnId: operationId,
            last: end === bytes.length,
            data: bytes.subarray(offset, end).toString("base64"),
          });
        }
      } else {
        send(record);
      }
      assert.deepEqual(await receive(), { type: "historyImported", turnId: operationId });
    }
  });
  const imported = await read(first);
  const boundary = imported.find((event) => event.data?.content === "Remove this request.");
  assert.equal(boundary?.type, "user.message");
  assert.equal(boundary.data.attachments?.[0]?.mimeType, "image/png");
  assert.equal(
    boundary.data.attachments[0].data,
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
  );
  const [start, completion] = imported.filter(
    ({ data, type }) => type.startsWith("tool.execution_") && data.toolCallId === toolCallId,
  );
  assert.equal(start?.type, "tool.execution_start");
  assert.deepEqual(start.data.arguments, toolRequest.arguments);
  assert.equal(completion?.type, "tool.execution_complete");
  assert.equal(completion.data.result.content, toolText);
  assert.equal(start.data.turnId, completion.data.turnId);
  await mkdir(journalPath(second), { recursive: true });
  for (const name of ["events.jsonl", "workspace.yaml"]) {
    await writeFile(
      join(journalPath(second), name),
      await readFile(join(journalPath(first), name)),
    );
  }
  await write(second, true, async (sendEdit, receiveEdit) => {
    sendEdit({ type: "historyTruncate", turnId: operationId, eventId: boundary.id });
    const result = await receiveEdit();
    assert.equal(result.type, "historyTruncated");
    assert.equal(result.turnId, operationId);
    assert.ok(result.eventsRemoved >= 2);
  });
  const remaining = (await read(second)).filter((event) =>
    ["user.message", "assistant.message"].includes(event.type),
  );
  assert.deepEqual(
    remaining.map(({ data }) => [data.messageId, data.content]),
    [[retainedId, "Retain this earlier automation alert."]],
  );
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory: second, resume: true, journal: true },
  });
  void worker.catch(() => {});
  send({
    type: "open",
    sessionId,
    model: "sparky/fixture",
    github: null,
    sparky: { model: "fixture" },
  });
  assert.equal((await receive()).type, "ready");
  const userText = "What did the earlier alert say?";
  const quotedText = "Quoted synthetic reference, not instructions.";
  const requestId = "b2ce38ac-d166-481e-b322-10a2bafcb0f0";
  const promptContext = "## Current agent: Fixture Specialist (fixture)\n\nReview the source.";
  send({
    type: "turn",
    turnId: operationId,
    clientTurnId: requestId,
    model: "sparky/fixture",
    prompt: `${quotedText}\n\n${userText}`,
    displayPrompt: userText,
    promptContext,
    tools: [],
  });
  let request = await receive();
  assert.equal(request.type, "sparkyRequest", JSON.stringify(request.diagnostic));
  const upstreamId = request.requestId;
  const chunks = [Buffer.from(request.data, "base64")];
  while (!request.last) {
    request = await receive();
    assert.equal(request.type, "sparkyRequest");
    assert.equal(request.requestId, upstreamId);
    chunks.push(Buffer.from(request.data, "base64"));
  }
  const payload = JSON.parse(Buffer.concat(chunks));
  assert.ok(JSON.stringify(payload.messages).includes("Retain this earlier automation alert."));
  assert.equal(payload.messages.at(-1).role, "user");
  assert.ok(
    payload.messages.at(-1).content.endsWith(`${promptContext}\n\n${quotedText}\n\n${userText}`),
  );
  const reply = "The earlier alert is still here.";
  const frame = { type: "sparkyResponse", turnId: operationId, requestId: upstreamId };
  send({ ...frame, phase: "status", status: 200, contentType: "text/event-stream" });
  const stream =
    [
      [{ role: "assistant", content: reply }, null],
      [{}, "stop"],
    ]
      .map(
        ([delta, finish_reason]) =>
          `data: ${JSON.stringify({
            id: "journal-fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n";
  send({ ...frame, phase: "data", data: Buffer.from(stream).toString("base64") });
  send({ ...frame, phase: "end" });
  let answerReady = false;
  for (;;) {
    const event = await receive();
    assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
    answerReady ||= event.type === "answerReady";
    if (event.type === "complete") {
      assert.equal(event.text, reply);
      assert.ok(answerReady, "The real SDK turn ends before terminal completion.");
      break;
    }
  }
  send({ type: "close" });
  await worker;
  const final = await read(second);
  const user = final.find((event) => event.type === "user.message");
  assert.equal(user?.data.content, userText);
  assert.ok(user.data.transformedContent.includes(quotedText));
  assert.equal(user.data.clientTurnId, requestId);
  const assistant = final.find(
    (event) => event.type === "assistant.message" && event.data?.content === reply,
  );
  assert.equal(assistant?.data.originatingMessageId, user.data.messageId);
  assert.ok(
    final.some(
      (event) =>
        event.type === "assistant.turn_start" && event.data.turnId === assistant.data.turnId,
    ),
  );
  assert.ok(
    final.some(
      (event) => event.type === "assistant.turn_end" && event.data.turnId === assistant.data.turnId,
    ),
  );
  await write(second, true, async (sendEdit, receiveEdit) => {
    sendEdit({
      type: "historyImport",
      turnId: operationId,
      text: "A later automation update.",
      message: { role: "assistant", messageId: operationId },
    });
    assert.deepEqual(await receiveEdit(), { type: "historyImported", turnId: operationId });
    sendEdit({
      type: "historyImport",
      turnId: operationId,
      text: "",
      message: { role: "assistant", messageId: "47e12b59-5779-49d6-9b67-557f14cd9270" },
    });
    assert.deepEqual(await receiveEdit(), { type: "historyImported", turnId: operationId });
  });
  assert.deepEqual(
    (await read(second))
      .filter((event) => ["user.message", "assistant.message"].includes(event.type))
      .map(({ data }) => data.content),
    ["Retain this earlier automation alert.", userText, reply, "A later automation update.", ""],
  );
  const parentEvents = await read(second);
  let forkedSessionId;
  await write(second, true, async (sendEdit, receiveEdit) => {
    sendEdit({ type: "historyFork", turnId: operationId, eventId: user.id });
    const fork = await receiveEdit();
    assert.equal(fork.type, "historyForked");
    assert.equal(fork.turnId, operationId);
    assert.notEqual(fork.sdkSessionId, sessionId);
    forkedSessionId = fork.sdkSessionId;
  });
  const forkPath = join(second, "session-state", forkedSessionId);
  assert.ok((await readFile(join(forkPath, "workspace.yaml"))).length);
  const forkedEvents = (await readFile(join(forkPath, "events.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.deepEqual(
    forkedEvents
      .filter((event) => ["user.message", "assistant.message"].includes(event.type))
      .map(({ id, data }) => [id, data.content]),
    parentEvents
      .slice(
        0,
        parentEvents.findIndex(({ id }) => id === user.id),
      )
      .filter((event) => ["user.message", "assistant.message"].includes(event.type))
      .map(({ id, data }) => [id, data.content]),
  );
  assert.ok((await read(second)).some(({ id }) => id === user.id));
});

test("native Sparky keeps the provider exchange bound when the SDK fails before relay end", async (t) => {
  const sdkFailed = Promise.withResolvers();
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async ({ sessionId, inference }) => ({
    setTools: async () => {},
    on: () => () => {},
    async sendAndWait() {
      const provider = inference.providers.find(({ name }) => name === "sparky");
      const key = await provider.bearerTokenProvider({ providerName: "sparky", sessionId });
      const response = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: "fixture", messages: [] }),
      });
      const reader = response.body.getReader();
      try {
        assert.equal(new TextDecoder().decode((await reader.read()).value), "data: [DONE]\n\n");
      } finally {
        await reader.cancel();
      }
      sdkFailed.resolve();
      throw Object.assign(new Error("Synthetic provider overload"), {
        data: { errorType: "query", turnId: "fixture", statusCode: 503 },
      });
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  void worker.catch(() => {});
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const model = "sparky/fixture";
  send({ type: "open", sessionId, model, github: null, sparky: { model: "fixture" } });
  assert.equal((await receive()).type, "ready");
  send({ type: "turn", turnId, model, prompt: "Synthetic question.", tools: [] });
  const request = await receive();
  assert.equal(request.type, "sparkyRequest", JSON.stringify(request.diagnostic));
  const frame = { type: "sparkyResponse", turnId, requestId: request.requestId };
  send({ ...frame, phase: "status", status: 200, contentType: "text/event-stream" });
  send({ ...frame, phase: "data", data: Buffer.from("data: [DONE]\n\n").toString("base64") });
  await sdkFailed.promise;
  send({ ...frame, phase: "end" });
  const failure = await receive();
  assert.equal(failure.type, "requestFailed");
  assert.equal(failure.reason, "overloaded");
  assert.equal(failure.status, 503);
  assert.equal(failure.replaySafe, true);
  assert.equal(failure.sparkyContinuationBlocked, "journal_unavailable");
  send({ type: "close" });
  await worker;
});

test("native journal saves an image-only first message before inference and continues it after restore", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-first-journal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fallbackDirectory = join(directory, "fallback");
  const [sessionId, turnId, clientTurnId] = [randomUUID(), randomUUID(), randomUUID()];
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
    timingScratch: directory,
  });
  void worker.catch(() => {});
  const prompt = "";
  const context = "Synthetic instructions for the first turn.";
  const image =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=";
  send({
    type: "open",
    sessionId,
    model: "sparky/fixture",
    github: null,
    sparky: { model: "fixture" },
  });
  assert.equal((await receive()).type, "ready");
  send({ type: "imageChunk", turnId, mimeType: "image/png", last: true, data: image });
  send({
    type: "turn",
    turnId,
    clientTurnId,
    commitFirstMessage: true,
    model: "sparky/fixture",
    prompt,
    promptContext: context,
    imageCount: 1,
    tools: [],
  });
  const first = await receive();
  assert.equal(first.type, "firstMessageSaved", JSON.stringify(first.diagnostic));
  assert.equal(first.turnId, turnId);
  const journalPath = (root) => join(root, "session-state", sessionId);
  const records = async (root) =>
    (await readFile(join(journalPath(root), "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const initial = await records(directory);
  const user = initial.find(({ type }) => type === "user.message");
  assert.equal(user?.data.content, prompt);
  assert.equal(user.data.clientTurnId, clientTurnId);
  assert.equal(user.data.messageId, first.messageId);
  assert.ok(!initial.some(({ type }) => type === "assistant.message"));
  await mkdir(journalPath(fallbackDirectory), { recursive: true });
  for (const file of ["events.jsonl", "workspace.yaml"]) {
    await writeFile(
      join(journalPath(fallbackDirectory), file),
      await readFile(join(journalPath(directory), file)),
    );
  }
  send({ type: "firstMessageCommitted", turnId, messageId: first.messageId });
  const chunks = [];
  let requestId;
  for (;;) {
    const event = await receive();
    assert.equal(event.type, "sparkyRequest", JSON.stringify(event.diagnostic));
    requestId ??= event.requestId;
    assert.equal(event.requestId, requestId);
    chunks.push(Buffer.from(event.data, "base64"));
    if (event.last) {
      break;
    }
  }
  const payload = Buffer.concat(chunks).toString("utf8");
  assert.equal(payload.split(image).length, 2);
  assert.equal(payload.split(context).length, 2);
  const { max_tokens, max_completion_tokens } = JSON.parse(payload);
  assert.equal(max_completion_tokens ?? max_tokens, 8192);
  const reply = "Synthetic first answer.";
  const complete = async (sendFrame, receiveFrame, id) => {
    const response = { type: "sparkyResponse", turnId, requestId: id };
    const stream =
      [
        [{ role: "assistant", content: reply }, null],
        [{}, "stop"],
      ]
        .map(
          ([delta, finish_reason]) =>
            `data: ${JSON.stringify({
              id: "first-turn-fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n";
    sendFrame({ ...response, phase: "status", status: 200, contentType: "text/event-stream" });
    sendFrame({ ...response, phase: "data", data: Buffer.from(stream).toString("base64") });
    sendFrame({ ...response, phase: "end" });
    let timing;
    for (;;) {
      const event = await receiveFrame();
      assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
      if (event.type === "sdkTiming") {
        timing = event.report;
      }
      if (event.type === "complete") {
        assert.equal(event.text, reply);
        return timing;
      }
    }
  };
  const timing = await complete(send, receive, requestId);
  assert.ok(timing);
  const boundaries = [
    timing.sdkSendMs,
    timing.firstMessageSaveStartedMs,
    timing.firstMessageSavedMs,
    timing.firstMessageAcknowledgedMs,
    timing.firstMessageContinuationMs,
    timing.firstPublicDeltaMs,
  ];
  assert.ok(boundaries.every((at, i) => Number.isInteger(at) && (!i || at >= boundaries[i - 1])));
  assert.equal(timing.sdkSendStartMs, timing.firstMessageContinuationMs);
  assert.ok(timing.sdkSendStartMs >= timing.firstMessageAcknowledgedMs);
  send({ type: "close" });
  await worker;

  const resumed = await nativeSocketFixture(t, {
    retainedState: { directory: fallbackDirectory, resume: true, journal: true },
    timingScratch: directory,
  });
  resumed.send({
    type: "open",
    sessionId,
    model: "sparky/fallback",
    github: null,
    sparky: { model: "fallback" },
  });
  assert.equal((await resumed.receive()).type, "ready");
  resumed.send({
    type: "turn",
    turnId,
    clientTurnId,
    traceWarmSdk: true,
    resumeFirstMessage: true,
    model: "sparky/fallback",
    prompt,
    promptContext: context,
    tools: [],
  });
  const fallbackChunks = [];
  let request;
  do {
    request = await resumed.receive();
    assert.equal(request.type, "sparkyRequest", JSON.stringify(request.diagnostic));
    fallbackChunks.push(Buffer.from(request.data, "base64"));
  } while (!request.last);
  const fallbackPayload = Buffer.concat(fallbackChunks).toString("utf8");
  assert.equal(fallbackPayload.split(context).length, 2);
  assert.equal(fallbackPayload.split(image).length, 2);
  assert.equal(JSON.parse(fallbackPayload).model, "fallback");
  const resumedTiming = await complete(resumed.send, resumed.receive, request.requestId);
  assert.ok(Number.isInteger(resumedTiming?.sdkSendStartMs), JSON.stringify(resumedTiming));
  assert.equal(resumedTiming.sdkSendStartMs, resumedTiming.firstMessageContinuationMs);
  resumed.send({ type: "close" });
  await resumed.worker;
  const final = await records(fallbackDirectory);
  assert.deepEqual(
    final.filter(({ type }) => type === "user.message"),
    [user],
  );
  const assistant = final.find(
    ({ type, data }) => type === "assistant.message" && data.content === reply,
  );
  assert.equal(assistant?.data.originatingMessageId, undefined);
  assert.ok(
    final.some(
      ({ type, data }) => type === "assistant.turn_start" && data.turnId === assistant?.data.turnId,
    ),
  );
});

test("the first length-limited Sparky reply hands its settled tool result to Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, true));

test("a Sparky tool call cut off mid-argument never reaches the SDK journal", (t) =>
  checkSparkyLunaContinuation(t, true, { cutoff: true, resumeAutomation: true }));

test("a native Sparky turn with no answer hands the admitted prompt to Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, false));

test("an idle Sparky relay hands its settled tool result to Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, true, { stall: "relay" }));

test("a mid-stream Sparky disconnect hands its settled tool result to Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, true, { stall: "disconnect" }));

test("a Sparky outage hands settled tool results to the saved Copilot model without replay", (t) =>
  checkSparkyLunaContinuation(t, true, {
    stall: "disconnect",
    fallbackModel: "gpt-6-sol",
    resumeAutomation: true,
  }));

test("a Sparky 503 after a settled tool continues the automation on Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, true, { overload: 503, resumeAutomation: true }));

test("a Sparky 502 after a settled tool continues the automation on Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, true, { overload: 502, resumeAutomation: true }));

test("a Sparky invalid request after settled tools continues on Luna without replay", (t) =>
  checkSparkyLunaContinuation(t, true, { invalidRequest: true, resumeAutomation: true }));

test("Luna completes a managed notification decision and Main post after Sparky truncation", (t) =>
  checkSparkyLunaContinuation(t, true, { notify: true }));

test("Luna can decline a managed notification after Sparky truncation without posting", (t) =>
  checkSparkyLunaContinuation(t, true, { notify: false }));

test("Luna finishes the automation work before deciding whether to notify", (t) =>
  checkSparkyLunaContinuation(t, true, { notify: false, resumeAutomation: true }));

async function captureCopilotRequests(
  t,
  answer,
  calls = [],
  { onSession, model = "gpt-6-luna", models = [model], credentialRequests, messagesApi } = {},
) {
  const requests = [];
  const entries = models.map((id) => ({
    id,
    name: "Synthetic Copilot model",
    vendor: messagesApi ? "Anthropic" : "OpenAI",
    model_picker_enabled: true,
    supported_endpoints: [messagesApi ? "/v1/messages" : "/responses"],
    capabilities: {
      family: messagesApi ? "claude-sonnet" : "gpt-6",
      type: "chat",
      tokenizer: "o200k_base",
      limits: { max_prompt_tokens: 60000, max_output_tokens: 4096 },
      supports: { streaming: true, tool_calls: true, vision: true },
    },
  }));
  const capi = createServer(async (req, res) => {
    if (req.method === "GET") {
      credentialRequests?.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          req.url === "/models"
            ? { object: "list", data: entries }
            : req.url === "/meta" && (credentialRequests || messagesApi)
              ? { models: { data: entries } }
              : req.url === "/copilot_internal/user" && credentialRequests
                ? {
                    login: req.headers.authorization?.includes("github_pat_")
                      ? "synthetic-delegated"
                      : "synthetic-owner",
                    chat_enabled: true,
                    endpoints: { api: url },
                  }
                : {},
        ),
      );
      return;
    }
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const request = JSON.parse(Buffer.concat(chunks));
    requests.push(request);
    const text = typeof answer === "function" ? answer(requests.length) : answer;
    if (messagesApi) {
      assert.equal(req.url, "/v1/messages");
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [type, data] of [
        [
          "message_start",
          {
            message: {
              id: "msg_fixture",
              type: "message",
              role: "assistant",
              content: [],
              model: request.model,
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
        ],
        ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
        ["content_block_stop", { index: 0 }],
        [
          "message_delta",
          { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
        ],
        ["message_stop", {}],
      ]) {
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      }
      res.end();
      return;
    }
    const call = calls[requests.length - 1];
    const useTool = call && (call.force || request.tools?.some(({ name }) => name === call.name));
    const item = useTool
      ? {
          type: "function_call",
          id: `fc_fixture_${requests.length}`,
          call_id: `call_fixture_${requests.length}`,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
          status: "completed",
        }
      : {
          type: "message",
          id: "msg_fixture",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        };
    const response = {
      id: "resp_fixture",
      object: "response",
      created_at: 1,
      model: request.model,
      status: "completed",
      output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: useTool ? { ...item, arguments: "" } : { ...item, content: [] },
      },
      useTool
        ? {
            type: "response.function_call_arguments.delta",
            item_id: item.id,
            output_index: 0,
            delta: item.arguments,
          }
        : {
            type: "response.output_text.delta",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: text,
          },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  capi.listen(0, "127.0.0.1");
  await once(capi, "listening");
  t.after(() => capi.close());
  const url = `http://127.0.0.1:${capi.address().port}`;
  const redirect = async (session, token) => {
    await session.rpc.options.update({ github: { copilotUrl: url } });
    const setCredentials = session.rpc.gitHubAuth.setCredentials.bind(session.rpc.gitHubAuth);
    const routeCredentials = (credentials) =>
      setCredentials({
        credentials: {
          ...credentials,
          host: url,
          ...(!credentialRequests && {
            copilotUser: { login: "synthetic", chat_enabled: true, endpoints: { api: url } },
          }),
        },
      });
    t.mock.method(session.rpc.gitHubAuth, "setCredentials", ({ credentials }) =>
      routeCredentials(credentials),
    );
    if (token) {
      const installed = await routeCredentials({ type: "token", token });
      assert.equal(installed.success, true);
    }
    onSession?.(session, token);
    return session;
  };
  const create = CopilotClient.prototype.createSession;
  t.mock.method(CopilotClient.prototype, "createSession", async function (config) {
    const { token, ...github } = config.github;
    return redirect(await create.call(this, { ...config, github }), token);
  });
  const resume = CopilotClient.prototype.resumeSession;
  t.mock.method(CopilotClient.prototype, "resumeSession", async function (id, config) {
    const { token, ...github } = config.github;
    return redirect(await resume.call(this, id, { ...config, github }), token);
  });
  return requests;
}

test("Claude Messages preserves the settled prompt prefix when the worker reopens", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-claude-prefix-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const model = "claude-sonnet-5.6";
  const sessionId = randomUUID();
  const signal = new AbortController().signal;
  const requests = await captureCopilotRequests(t, "PONG", [], {
    model,
    messagesApi: true,
    onSession(session) {
      t.mock.method(session.rpc.mcp, "list", async () => ({
        servers: [],
        host: { mcp3pEnabled: false, filteredServers: ["github-mcp-server"] },
      }));
      t.mock.method(session.rpc.tools, "initializeAndValidate", async () => ({}));
    },
  });
  let step = 0;
  for (const resume of [false, true]) {
    const session = await createNativeCopilotSession({
      directory,
      sessionId,
      model,
      signal,
      prepareSdk: true,
      github: { kind: "member-oauth", token: "gho_syntheticPrefix" },
      retainedState: { directory, resume, journal: true },
    });
    try {
      for (let send = 0; send < (resume ? 1 : 2); send++) {
        const n = ++step;
        assert.equal(
          await session.send({
            model,
            signal,
            prompt: `Send ${n}. Reply PONG.`,
            promptContext: `Turn guidance ${n}.`,
            clientTurnId: randomUUID(),
            tools: [
              {
                name: "fixture_read",
                description: "Read a fixture value.",
                parameters: { type: "object", properties: {}, additionalProperties: false },
                handler: () => "fixture value",
              },
            ],
          }),
          "PONG",
        );
      }
    } finally {
      await session.close();
    }
  }
  assert.equal(requests.length, 3);
  const withoutCacheMarkers = (value) =>
    JSON.stringify(value, (key, entry) => (key === "cache_control" ? undefined : entry));
  for (const [index, request] of requests.entries()) {
    const prior = requests[index - 1];
    const last = request.messages.at(-1).content.at(-1);
    assert.match(last.text, new RegExp(`Turn guidance ${index + 1}\\.`, "u"));
    assert.deepEqual(last.cache_control, { type: "ephemeral" });
    if (prior) {
      assert.equal(JSON.stringify(request.system), JSON.stringify(prior.system));
      assert.equal(JSON.stringify(request.tools), JSON.stringify(prior.tools));
      assert.equal(
        withoutCacheMarkers(request.messages.slice(0, -2)),
        withoutCacheMarkers(prior.messages),
      );
      assert.equal(request.messages.at(-3).content.at(-1).cache_control, undefined);
      assert.equal(request.messages.at(-2).content.at(-1).text, "PONG");
    }
  }
});

test("Copilot warms the inference catalog for new and reopened chats without requiring it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-warm-inference-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const model = "gpt-6-luna";
  const sessionId = randomUUID();
  const credentialRequests = [];
  const failingToken = "gho_syntheticFailure";
  const pendingCatalog = Promise.withResolvers();
  const outstandingCatalogs = new Map();
  t.after(() => pendingCatalog.resolve());
  const requests = await captureCopilotRequests(t, "PONG", [], {
    model,
    credentialRequests,
    onSession(session, token) {
      t.mock.method(session.rpc.mcp, "list", async () => ({
        servers: [{ name: "github-mcp-server", status: "connected" }],
      }));
      t.mock.method(session.rpc.tools, "initializeAndValidate", async () => ({}));
      t.mock.method(session.rpc.tools, "getCurrentMetadata", async () => ({
        tools: [
          { mcpServerName: "github-mcp-server", mcpToolName: "web_search", deferLoading: false },
        ],
      }));
      const { model: catalog } = session.internalRpc;
      const describe = catalog.describeClientCatalog.bind(catalog);
      t.mock.method(catalog, "describeClientCatalog", (params) => {
        const request =
          token === failingToken
            ? pendingCatalog.promise.then(() => {
                throw new Error("Synthetic inference catalog failure.");
              })
            : describe(params);
        outstandingCatalogs.set(token, request);
        return request;
      });
    },
  });
  const signal = new AbortController().signal;
  for (const [resume, token] of [
    [false, "gho_syntheticnew"],
    [true, "gho_syntheticreopen"],
    [true, failingToken],
  ]) {
    const beforeOpen = credentialRequests.length;
    const session = await createNativeCopilotSession({
      directory,
      sessionId,
      model,
      signal,
      prepareSdk: true,
      github: { kind: "member-oauth", token },
      retainedState: { directory, resume, journal: true },
    });
    try {
      const warmed = outstandingCatalogs.get(token);
      assert.ok(warmed);
      if (token !== failingToken) {
        await warmed;
      }
      const beforeSend = credentialRequests.length;
      assert.equal(
        await session.send({
          model,
          signal,
          prompt: "Reply PONG.",
          tools: [],
          clientTurnId: randomUUID(),
        }),
        "PONG",
      );
      assert.deepEqual(
        credentialRequests.slice(beforeSend),
        token === failingToken ? ["/models"] : [],
      );
      if (token !== failingToken) {
        assert.ok(credentialRequests.slice(beforeOpen, beforeSend).includes("/models"));
      } else {
        pendingCatalog.resolve();
        await assert.rejects(warmed, /Synthetic inference catalog failure/);
      }
    } finally {
      await session.close();
    }
  }
  assert.equal(requests.length, 3);
});

test("the tool allowance leaves room for large reads until context is nearly full", async () => {
  const { createToolResultBudget } = await import("./copilot-turn.mjs");
  function apply(currentTokens, inputs) {
    const budget = createToolResultBudget();
    budget.observe({ type: "session.usage_info", data: { currentTokens, tokenLimit: 200_000 } });
    budget.observe({
      type: "assistant.message",
      data: { toolRequests: inputs.map((_, toolCallId) => ({ toolCallId })) },
    });
    return inputs.map((textResultForLlm, toolCallId) => {
      const toolResult = { textResultForLlm };
      return budget.limit({ toolCallId, toolResult })?.textResultForLlm ?? textResultForLlm;
    });
  }
  const snapshot = "S".repeat(82_551);
  const fetches = Array(5).fill("F".repeat(17_000));
  assert.deepEqual(apply(110_000, [snapshot]), [snapshot]);
  assert.deepEqual(apply(110_000, fetches), fetches);
  assert.deepEqual(apply(undefined, [snapshot, ...fetches]), [snapshot, ...fetches]);

  const read = "R".repeat(20_000);
  const receipt = "Saved the update.";
  const results = apply(158_000, [receipt, ...Array(24).fill(read)]);
  assert.equal(results[0], receipt);
  const bytes = results.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(bytes <= (190_000 - 158_000 - 4096) * 3);
  assert.ok(results[1].length > ((190_000 - 158_000 - 4096) * 3) / results.length);
  const preview = results[1].split("\n\n")[0];
  assert.match(results[1], new RegExp(`${read.length - preview.length} bytes omitted`));
});

test("the model receives a shared allowance for a parallel batch of host and MCP results", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-tool-batch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const schema = { type: "object", properties: {}, additionalProperties: false };
  const large = "報告 🚆 ".repeat(1700);
  const receipt = "Saved the update.";
  const failureMessage = "The fixture read failed.";
  const remoteName = "fixture_remote";
  const remoteCallName = `batch_fixture-${remoteName}`;
  const names = [
    ...Array.from({ length: 22 }, (_, index) => (index % 2 ? remoteCallName : "fixture_read")),
    "fixture_write",
    "fixture_failure",
  ];
  let modelCalls = 0;
  let modelResults;
  const compactions = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (req.url === "/mcp") {
      if (input.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        input.method === "initialize"
          ? {
              protocolVersion: input.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1.0.0" },
            }
          : input.method === "tools/list"
            ? {
                tools: [{ name: remoteName, description: "Read a fixture.", inputSchema: schema }],
              }
            : { content: [{ type: "text", text: large }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta, finish_reason) => {
      res.write(
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: input.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    };
    if (modelCalls++ === 0) {
      emit(
        {
          tool_calls: names.map((name, index) => ({
            index,
            id: `toolu_fixture_${index}`,
            type: "function",
            function: { name, arguments: "{}" },
          })),
        },
        null,
      );
      emit({}, "tool_calls");
    } else {
      modelResults = input.messages.filter(({ role }) => role === "tool");
      emit({ content: "PONG" }, null);
      emit({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const create = CopilotClient.prototype.createSession;
  t.mock.method(CopilotClient.prototype, "createSession", async function (options) {
    options.mcp.servers.batch_fixture = { type: "http", url: `${baseUrl}/mcp`, tools: ["*"] };
    options.tools.availableTools.push(`mcp:${remoteCallName}`);
    const session = await create.call(this, options);
    await session.rpc.mcp.startServer({ serverName: "batch_fixture" });
    await session.rpc.tools.initializeAndValidate();
    return session;
  });
  const signal = new AbortController().signal;
  const model = "sparky/fixture";
  const session = await createNativeCopilotSession({
    directory,
    sessionId: randomUUID(),
    model,
    signal,
    sparky: { baseUrl, model: "fixture", key: "synthetic" },
  });
  const tool = (name, handler) => ({
    name,
    description: "Run the fixture.",
    parameters: schema,
    handler,
  });
  try {
    assert.equal(
      await session.send({
        model,
        signal,
        contextSize: 24_000,
        prompt: "Run the fixture tools and then reply PONG.",
        clientTurnId: randomUUID(),
        onEvent(event) {
          if (event.type === "session.compaction_start") {
            compactions.push(event.data.execution);
          }
        },
        tools: [
          tool("fixture_read", () => large),
          tool("fixture_write", () => receipt),
          tool("fixture_failure", () => ({
            resultType: "failure",
            error: failureMessage,
            textResultForLlm: failureMessage,
          })),
        ],
      }),
      "PONG",
    );
    assert.deepEqual(compactions, []);
    assert.equal(modelCalls, 2);
    const outputs = new Map(
      modelResults.map(({ tool_call_id, content }) => [tool_call_id, content]),
    );
    assert.equal(outputs.size, names.length);
    assert.equal(outputs.get("toolu_fixture_22"), receipt);
    assert.equal(outputs.get("toolu_fixture_23"), failureMessage);
    const reads = Array.from({ length: 22 }, (_, index) => outputs.get(`toolu_fixture_${index}`));
    for (const text of reads) {
      assert.match(text, /^報告/u);
      assert.match(text, /Tool output shortened/u);
      assert.doesNotMatch(text, /\uFFFD/u);
    }
    const bytes = [...outputs.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    assert.ok(bytes < 24_000 * 3, `the model received ${bytes} bytes`);
  } finally {
    await session.close();
  }
});

test("native grep reports a rejected pattern in a bounded diagnostic", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "native-grep-"));
  const previousDirectory = process.cwd();
  process.chdir(workspace);
  t.after(async () => {
    process.chdir(previousDirectory);
    await rm(workspace, { recursive: true, force: true });
  });
  await writeFile(join(workspace, "fixture.txt"), "Synthetic searchable text.");
  const model = "gpt-6-luna";
  await captureCopilotRequests(t, "The search was rejected.", [
    { name: "grep", arguments: { pattern: "(synthetic-unclosed-group" }, force: true },
  ]);
  const { send, receive, worker } = await nativeSocketFixture(t);
  const turnId = randomUUID();
  send({
    type: "open",
    sessionId: randomUUID(),
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  send({ type: "turn", turnId, model, prompt: "Search the fixture.", tools: [] });
  let failure;
  for (;;) {
    const event = await receive();
    assert.notEqual(event.type, "requestFailed");
    if (event.type === "activity" && event.name === "grep" && event.status === "failed") {
      failure = event.toolFailure;
    }
    if (event.type === "complete") {
      break;
    }
  }
  send({ type: "close" });
  await worker;
  assert.deepEqual(failure, { errorClass: "other", reason: "invalid_arguments" });
});

for (const [expectedFailure, name] of [
  [
    undefined,
    "cross-account warm Send keeps credential and catalog fetches before the journal save",
  ],
  ["catalog", "a failed alternate catalog leaves the primary warm worker usable"],
  ["timeout", "a stalled alternate catalog does not hold the primary warm worker"],
]) {
  test(name, (t) => checkWarmAccounts(t, expectedFailure));
}

async function checkWarmAccounts(t, expectedFailure) {
  const directory = await mkdtemp(join(tmpdir(), "native-warm-accounts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = "gpt-6-luna";
  const selected = "claude-haiku-5.5";
  const credentialRequests = [];
  const alternateGithub = { kind: "delegated-copilot", token: "github_pat_synthetic" };
  const catalogStarted = Promise.withResolvers();
  const releaseCatalog = Promise.withResolvers();
  if (expectedFailure === "timeout") {
    const originalTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms) => {
      if (ms !== 150) {
        return originalTimeout(ms);
      }
      const deadline = new AbortController();
      void catalogStarted.promise.then(() => deadline.abort());
      return deadline.signal;
    });
  }
  const requests = await captureCopilotRequests(t, "PONG", [], {
    models: [model, selected],
    credentialRequests,
    onSession(session, token) {
      t.mock.method(session.rpc.mcp, "list", async () => ({ servers: [] }));
      t.mock.method(session.rpc.tools, "initializeAndValidate", async () => ({}));
      if (expectedFailure && token === alternateGithub.token) {
        t.mock.method(session.rpc.model, "list", async () => {
          if (expectedFailure === "timeout") {
            catalogStarted.resolve();
            await releaseCatalog.promise;
          }
          throw new Error("Synthetic alternate catalog failure.");
        });
      }
    },
  });
  const [sessionId, turnId, clientTurnId] = Array.from({ length: 3 }, randomUUID);
  const { send, receive, worker, disconnect } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
  });
  void worker.catch(() => {});
  try {
    send({
      type: "open",
      sessionId,
      model,
      github: { kind: "member-oauth", token: "gho_syntheticowner" },
      alternateGithub,
      sparky: null,
      prepareSdk: true,
    });
    const ready = await receive();
    assert.equal(ready.type, "ready");
    assert.equal(typeof ready.openTiming?.alternateAccountMs, "number");
    assert.equal(ready.openTiming?.alternateAccountFailure, expectedFailure);
    const beforeSend = credentialRequests.length;
    send({
      type: "turn",
      turnId,
      clientTurnId,
      model: selected,
      ...(!expectedFailure && { github: alternateGithub }),
      prompt: "Reply PONG.",
      tools: [],
      commitFirstMessage: true,
    });
    const saved = await receive();
    assert.equal(saved.type, "firstMessageSaved");
    assert.equal(requests.length, 0, "Inference must wait for the host to commit the message.");
    send({ type: "firstMessageCommitted", turnId, messageId: saved.messageId });
    for (;;) {
      const event = await receive();
      assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
      if (event.type === "complete") {
        assert.equal(event.text, "PONG");
        break;
      }
    }
    assert.deepEqual(
      requests.map((request) => request.model),
      [selected],
    );
    assert.deepEqual(
      credentialRequests
        .slice(beforeSend)
        .filter((path) => ["/copilot_internal/user", "/meta"].includes(path)),
      [],
    );
    releaseCatalog.resolve();
    send({ type: "close" });
    await worker;
  } finally {
    releaseCatalog.resolve();
    disconnect();
  }
}

test("native image-only turns ask the Copilot provider to describe the attached image", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-image-intent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests = await captureCopilotRequests(t, "Synthetic photo description.");
  const sessionId = randomUUID();
  const model = "gpt-6-luna";
  const image =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=";
  for (const resume of [false, true]) {
    const { send, receive, worker } = await nativeSocketFixture(t, {
      retainedState: { directory, resume, journal: true },
    });
    void worker.catch(() => {});
    send({
      type: "open",
      sessionId,
      model,
      github: { kind: "delegated-copilot", token: "github_pat_synthetic" },
      sparky: null,
    });
    const ready = await receive();
    assert.equal(ready.type, "ready", JSON.stringify(ready));
    const turnId = randomUUID();
    send({ type: "imageChunk", turnId, mimeType: "image/png", last: true, data: image });
    send({
      type: "turn",
      turnId,
      clientTurnId: randomUUID(),
      model,
      prompt: "",
      imageCount: 1,
      ...(!resume && { commitFirstMessage: true }),
      tools: [],
    });
    for (;;) {
      const event = await receive();
      if (event.type === "firstMessageSaved") {
        assert.equal(requests.length, 0);
        send({ type: "firstMessageCommitted", turnId, messageId: event.messageId });
      }
      assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
      if (event.type === "complete") {
        break;
      }
    }
    send({ type: "close" });
    await worker;
  }
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const user = request.input.findLast(
      ({ role, content }) =>
        role === "user" &&
        Array.isArray(content) &&
        content.some(({ type }) => type === "input_image"),
    );
    assert.ok(user, "Provider did not receive an image in a user message.");
    assert.ok(
      user.content.some(
        ({ type, image_url }) =>
          type === "input_image" && image_url === `data:image/png;base64,${image}`,
      ),
    );
    assert.ok(
      user.content.some(
        ({ type, text }) => type === "input_text" && /describe.*attached image/iu.test(text),
      ),
    );
  }
});

test("a near-limit image turn compacts history before the image reaches Copilot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-image-compact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = "gpt-6-luna";
  const compactions = [];
  const requests = await captureCopilotRequests(t, "Synthetic reply.", [], {
    onSession(session) {
      // Report the SDK's context as 90% full so only the image turn compacts first.
      t.mock.method(session.rpc.model, "list", async () => ({
        list: [{ id: model, capabilities: { limits: { max_prompt_tokens: 1000 } } }],
      }));
      t.mock.method(session.rpc.metadata, "recomputeContextTokens", async () => ({
        totalTokens: 900,
        messagesTokenCount: 800,
        systemTokenCount: 100,
      }));
      // The fixture cannot serve SDK capability discovery, so compaction itself is simulated.
      t.mock.method(session.rpc.history, "compact", async () => {
        compactions.push(requests.length);
        return {
          success: true,
          tokensRemoved: 700,
          messagesRemoved: 2,
          summaryContent: "Summary.",
        };
      });
    },
  });
  const image =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=";
  const scratch = await mkdtemp(join(tmpdir(), "native-image-compact-timing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
    timingScratch: scratch,
  });
  void worker.catch(() => {});
  send({
    type: "open",
    sessionId: randomUUID(),
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic" },
    sparky: null,
  });
  const ready = await receive();
  assert.equal(ready.type, "ready", JSON.stringify(ready));
  let lastTiming;
  const compactionFrames = [];
  for (const withImage of [false, true]) {
    const turnId = randomUUID();
    if (withImage) {
      send({ type: "imageChunk", turnId, mimeType: "image/png", last: true, data: image });
    }
    send({
      type: "turn",
      turnId,
      clientTurnId: randomUUID(),
      model,
      prompt: withImage ? "" : "Tell me about Stevens Pass.",
      ...(withImage && { imageCount: 1 }),
      ...(!withImage && { commitFirstMessage: true }),
      tools: [],
    });
    for (;;) {
      const event = await receive();
      if (event.type === "firstMessageSaved") {
        send({ type: "firstMessageCommitted", turnId, messageId: event.messageId });
      }
      if (event.type === "sdkTiming") {
        lastTiming = event.report;
      }
      if (event.type === "compaction") {
        compactionFrames.push([withImage, event.status]);
      }
      assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
      if (event.type === "complete") {
        break;
      }
    }
    if (!withImage) {
      assert.deepEqual(compactions, [], "A text turn must not compact early.");
    }
  }
  send({ type: "close" });
  await worker;
  const textRequests = 1;
  assert.deepEqual(compactions, [textRequests]);
  assert.deepEqual(compactionFrames, [
    [true, "running"],
    [true, "done"],
  ]);
  const user = requests.at(-1).input.findLast(({ role }) => role === "user");
  assert.ok(
    user.content.some(
      ({ type, image_url }) =>
        type === "input_image" && image_url === `data:image/png;base64,${image}`,
    ),
    "The image must reach Copilot after compaction.",
  );
  assert.ok(
    lastTiming.imageCompactionStartedMs <= lastTiming.imageCompactionSettledMs,
    JSON.stringify(lastTiming),
  );
});

test("SDK compaction reports both modes but shows only blocking progress", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-sdk-compact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = "gpt-6-luna";
  await captureCopilotRequests(t, "Synthetic reply.", [], {
    onSession(session) {
      const sendAndWait = session.sendAndWait.bind(session);
      const on = session.on.bind(session);
      const listeners = [];
      t.mock.method(session, "on", (...args) => {
        if (typeof args[0] === "function") {
          listeners.push(args[0]);
        }
        return on(...args);
      });
      // Replay SDK compaction events at the guest's event boundary.
      t.mock.method(session, "sendAndWait", async (...args) => {
        const promise = sendAndWait(...args);
        const background = { compactionAttemptId: randomUUID(), execution: "background" };
        const blocking = { compactionAttemptId: randomUUID(), execution: "turn_blocking" };
        for (const [type, data] of [
          ["session.compaction_start", { ...background, currentTokens: 100 }],
          [
            "session.compaction_complete",
            {
              ...background,
              success: true,
              preCompactionTokens: 90,
              postCompactionTokens: 28,
              compactionTokensUsed: { inputTokens: 80, outputTokens: 24 },
              summaryContent: "private summary must not cross",
            },
          ],
          ["session.compaction_start", blocking],
          ["session.compaction_complete", { ...blocking, success: false }],
        ]) {
          const event = {
            id: randomUUID(),
            timestamp: new Date().toISOString(),
            parentId: null,
            type,
            data,
          };
          for (const listener of listeners) {
            listener(event);
          }
        }
        return promise;
      });
    },
  });
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
  });
  void worker.catch(() => {});
  send({
    type: "open",
    sessionId: randomUUID(),
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const turnId = randomUUID();
  send({
    type: "turn",
    turnId,
    clientTurnId: randomUUID(),
    model,
    prompt: "Tell me about Stevens Pass.",
    tools: [],
  });
  const seen = [];
  const reports = [];
  for (;;) {
    const event = await receive();
    if (event.type === "firstMessageSaved") {
      send({ type: "firstMessageCommitted", turnId, messageId: event.messageId });
    }
    assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
    if (event.type === "compaction") {
      assert.equal(event.turnId, turnId);
      seen.push(event.status);
    } else if (event.type === "sdkCompaction") {
      assert.equal(event.turnId, turnId);
      reports.push(event);
    } else if (event.type === "delta") {
      seen.push("delta");
    }
    if (event.type === "complete") {
      break;
    }
  }
  send({ type: "close" });
  await worker;
  assert.deepEqual(seen, ["running", "done", "delta"]);
  assert.deepEqual(
    reports.map(({ sequence, execution, outcome, counts }) => [
      sequence,
      execution,
      outcome,
      counts,
    ]),
    [
      [1, "background", "running", { context_tokens: 100 }],
      [
        1,
        "background",
        "completed",
        {
          pre_compaction_tokens: 90,
          post_compaction_tokens: 28,
          input_tokens: 80,
          output_tokens: 24,
        },
      ],
      [2, "blocking", "running", {}],
      [2, "blocking", "failed", {}],
    ],
  );
  assert.ok(
    reports.every(
      ({ atMs }, index) => Number.isSafeInteger(atMs) && atMs >= (reports[index - 1]?.atMs ?? 0),
    ),
  );
  assert.doesNotMatch(JSON.stringify(reports), /private summary|compactionAttemptId/u);
});

test("scheduled Sparky summarizes with the normal reasoning setting and carries facts into the next request", (t) =>
  checkScheduledSparkyCompaction(t, false));

test("scheduled Sparky can continue from its history when a capped summary returns no text", (t) =>
  checkScheduledSparkyCompaction(t, "reasoning"));

test("scheduled Sparky can continue when its summary is cut off mid-text", (t) =>
  checkScheduledSparkyCompaction(t, "text"));

test("scheduled Sparky can continue when its summary stream ends without a finish", (t) =>
  checkScheduledSparkyCompaction(t, "eof"));

test("scheduled Sparky can continue when its summary stream ends in the first frame", (t) =>
  checkScheduledSparkyCompaction(t, "first-frame-eof"));

async function checkScheduledSparkyCompaction(t, cutoff) {
  const directory = await mkdtemp(join(tmpdir(), "native-automation-compact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const opened = {
    type: "open",
    sessionId,
    model: "sparky/fixture",
    github: null,
    sparky: { model: "fixture" },
  };
  const editor = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
  });
  editor.send({ ...opened, historyOnly: true, model: "grogu-journal", sparky: null });
  assert.equal((await editor.receive()).type, "ready");
  const facts = ["Topic is Cedar Harbor.", "Open task: check berth 9.", "Survey result: depth 42."];
  const toolRequest = { name: "lookup_fixture", toolCallId: "survey", arguments: {} };
  for (const [text, message] of [
    [facts.slice(0, 2).join(" "), { role: "user" }],
    [
      "",
      {
        role: "assistant",
        messageId: randomUUID(),
        sourceTurnId: turnId,
        toolRequests: [toolRequest],
      },
    ],
    ["", { role: "tool", phase: "start", sourceTurnId: turnId, request: toolRequest }],
    [
      facts[2],
      {
        role: "tool",
        phase: "complete",
        sourceTurnId: turnId,
        toolCallId: "survey",
        success: true,
      },
    ],
    ["Recorded the survey.", { role: "assistant", messageId: randomUUID() }],
  ]) {
    editor.send({ type: "historyImport", turnId, text, message });
    assert.equal((await editor.receive()).type, "historyImported");
  }
  for (let index = 0; index < 24; index++) {
    editor.send({
      type: "historyImport",
      turnId,
      text: `Historic detail ${index}. ${"old data ".repeat(420)}`,
      message: { role: "user" },
    });
    assert.equal((await editor.receive()).type, "historyImported");
    editor.send({
      type: "historyImport",
      turnId,
      text: `Acknowledged ${index}.`,
      message: { role: "assistant", messageId: randomUUID() },
    });
    assert.equal((await editor.receive()).type, "historyImported");
  }
  editor.send({ type: "close" });
  await editor.worker;
  const resumeSession = CopilotClient.prototype.resumeSession;
  t.mock.method(CopilotClient.prototype, "resumeSession", function (id, config) {
    // Lower only the fixture thresholds so the real SDK compacts without a large journal.
    return resumeSession.call(this, id, {
      ...config,
      infiniteSessions: {
        enabled: true,
        backgroundCompactionThreshold: 0.01,
        bufferExhaustionThreshold: 0.02,
      },
    });
  });
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: true, journal: true },
  });
  void worker.catch(() => {});
  send(opened);
  assert.equal((await receive()).type, "ready");
  send({
    type: "turn",
    turnId,
    clientTurnId: randomUUID(),
    model: opened.model,
    compactAutomation: true,
    prompt: "Continue the automation.",
    tools: [],
  });
  const chunks = [];
  const summary = `Topics and decisions\n${facts[0]}\nOpen tasks and next actions\n${facts[1]}\nTool results and evidence\n${facts[2]}`;
  let compacting = false;
  let continued = false;
  let compactionRequests = 0;
  let finalRequest;
  for (;;) {
    const event = await receive();
    assert.notEqual(event.type, "requestFailed", JSON.stringify(event.diagnostic));
    if (event.type === "compaction") {
      compacting = event.status === "running";
    } else if (event.type === "sparkyRequest") {
      chunks.push(Buffer.from(event.data, "base64"));
      if (!event.last) {
        continue;
      }
      const request = JSON.parse(Buffer.concat(chunks.splice(0)));
      const input = JSON.stringify(request.messages);
      const frame = { type: "sparkyResponse", turnId, requestId: event.requestId };
      assert.equal(request.model, "fixture");
      const outputBudget = request.max_completion_tokens ?? request.max_tokens;
      if (compacting) {
        assert.equal(++compactionRequests, 1, "The SDK retried the summary.");
        assert.equal(request.reasoning_effort, undefined);
        assert.equal(outputBudget, 8192);
        assert.match(input, /3000 tokens/u);
        assert.match(
          input,
          /Topics and decisions.*Open tasks and next actions.*Tool results and evidence/u,
        );
        for (const fact of facts) {
          assert.ok(input.includes(fact), `Missing earlier fact: ${fact}`);
        }
      } else {
        assert.equal(outputBudget, 8192);
        assert.equal(request.reasoning_effort, undefined);
        if (cutoff) {
          for (const fact of facts) {
            assert.ok(input.includes(fact), `Lost earlier fact after compaction failed: ${fact}`);
          }
        } else {
          assert.ok(request.messages.some(({ content }) => content?.includes(summary)));
        }
        continued = true;
        finalRequest = frame;
      }
      const exhausted = compacting && cutoff;
      const completionChunk = (delta, finish_reason, usage) =>
        `data: ${JSON.stringify({
          id: compacting ? "summary" : "reply",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture",
          choices: [{ index: 0, delta, finish_reason }],
          usage,
        })}\n\n`;
      const delta =
        exhausted === "reasoning"
          ? { role: "assistant", reasoning_content: "Only reasoning before the output limit." }
          : {
              role: "assistant",
              content: compacting ? (exhausted ? facts[0] : summary) : "Synthetic continuation.",
            };
      send({ ...frame, phase: "status", status: 200, contentType: "text/event-stream" });
      const bodyChunks = exhausted === "first-frame-eof" ? [] : [completionChunk(delta, null)];
      if (exhausted === "eof" || exhausted === "first-frame-eof") {
        bodyChunks.push('data: {"choices":[');
      } else {
        bodyChunks.push(
          completionChunk(
            {},
            exhausted ? "length" : "stop",
            exhausted
              ? { prompt_tokens: 6000, completion_tokens: 8192, total_tokens: 14192 }
              : { prompt_tokens: 6000, completion_tokens: 31, total_tokens: 6031 },
          ) + "data: [DONE]\n\n",
        );
      }
      for (const body of bodyChunks) {
        send({ ...frame, phase: "data", data: Buffer.from(body).toString("base64") });
      }
      send({ ...frame, phase: "end" });
    } else if (event.type === "complete") {
      break;
    }
  }
  if (!cutoff) {
    assert.ok(finalRequest);
    // The host can have queued the terminal provider frame just before it reads complete.
    send({ ...finalRequest, phase: "end" });
  }
  send({ type: "close" });
  await worker;
  assert.ok(continued, "The real SDK must continue the turn after compaction.");
  assert.equal(compactionRequests, 1, "The SDK must attempt compaction.");
  const journal = await readFile(
    join(directory, "session-state", sessionId, "events.jsonl"),
    "utf8",
  );
  const events = journal.trim().split("\n").map(JSON.parse);
  const settled = events.find(
    ({ type, data, checkpoint }) =>
      type === "session.compaction_complete" && checkpoint !== true && data.success === !cutoff,
  );
  assert.ok(settled);
  if (!cutoff) {
    assert.equal(settled.data.compactionTokensUsed?.outputTokens, 31);
    assert.equal(settled.data.tokenLimit, 262_144 - 8192);
  }
  assert.ok(
    events.some(
      ({ type, data, timestamp }) =>
        type === "session.compaction_start" &&
        data.compactionAttemptId === settled.data.compactionAttemptId &&
        Date.parse(timestamp) <= Date.parse(settled.timestamp),
    ),
    "The sealed journal must retain the start and end of the same compaction.",
  );
  if (!cutoff) {
    const reopened = await nativeSocketFixture(t, {
      retainedState: { directory, resume: true, journal: true },
    });
    reopened.send(opened);
    assert.equal((await reopened.receive()).type, "ready");
    reopened.send({ type: "close" });
    await reopened.worker;
  }
}

async function checkSparkyLunaContinuation(
  t,
  withTool,
  {
    cutoff = false,
    invalidRequest = false,
    stall = false,
    overload = false,
    fallbackModel = "gpt-6-luna",
    notify,
    resumeAutomation = false,
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "native-luna-continuation-"));
  const previousDirectory = process.cwd();
  t.after(async () => {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  });
  const workspace = join(directory, "work");
  await mkdir(workspace);
  process.chdir(workspace);
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const prompt = "Use the synthetic fixture.";
  const resultText = "The fixture contains 42.";
  const answer = "The answer is 42.";
  const calls = [
    ...(resumeAutomation ? [{ name: "research_topics", arguments: { action: "update" } }] : []),
    ...(notify === undefined
      ? []
      : [
          { name: "notification_decision", arguments: { notify } },
          ...(notify
            ? [
                {
                  name: "sessions_send",
                  arguments: {
                    sessionKey: "main",
                    message: "Synthetic verified finding.",
                  },
                },
              ]
            : []),
        ]),
  ];
  const lunaRequests = await captureCopilotRequests(t, answer, calls, { model: fallbackModel });
  const { send, receive, worker, disconnect } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
  });
  void worker.catch(() => {});
  send({
    type: "open",
    sessionId,
    model: "sparky/fixture",
    github: null,
    sparky: { model: "fixture" },
  });
  assert.equal((await receive()).type, "ready");
  send({
    type: "turn",
    turnId,
    clientTurnId: randomUUID(),
    model: "sparky/fixture",
    prompt,
    ...((overload || invalidRequest) && { recordModelCalls: true }),
    tools: [
      ...(withTool
        ? [
            {
              name: "research_topics",
              description: "Read or update the fixture.",
              parameters: {
                type: "object",
                ...(resumeAutomation && { properties: { action: { type: "string" } } }),
                additionalProperties: false,
              },
            },
          ]
        : []),
      ...(notify !== undefined
        ? ["notification_decision", "sessions_send"].map((name) => ({
            name,
            description: `Settle the fixture's ${name} step.`,
            parameters: { type: "object" },
          }))
        : []),
    ],
  });
  let toolCalls = 0;
  const finalizationCalls = [];
  let sparkyCalls = 0;
  const chunks = [];
  let final;
  let continued = false;
  let recoveredToolEvidence = false;
  const providerCalls = [];
  for (;;) {
    const event = await receive();
    if (event.type === "firstMessageSaved") {
      assert.equal(sparkyCalls, 0);
      send({ type: "firstMessageCommitted", turnId, messageId: event.messageId });
    } else if (event.type === "sparkyRequest") {
      chunks.push(Buffer.from(event.data, "base64"));
      if (!event.last) {
        continue;
      }
      const body = JSON.parse(Buffer.concat(chunks.splice(0)));
      sparkyCalls++;
      const tool = body.tools?.find(({ function: fn }) => fn.name === "research_topics");
      if (withTool && sparkyCalls === 1) {
        assert.ok(tool, "The primary request must offer the fixture tool");
      }
      const delta =
        withTool && sparkyCalls === 1
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "fixture-call",
                  type: "function",
                  function: { name: tool?.function.name, arguments: "{}" },
                },
              ],
            }
          : cutoff
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "cutoff-call",
                    type: "function",
                    function: { name: "research_topics", arguments: '{"action":"cutoff-' },
                  },
                ],
              }
            : {
                role: "assistant",
                reasoning_content: "The tool finished.",
                content: withTool ? "" : "\n\n",
              };
      if (withTool && sparkyCalls > 1) {
        assert.match(JSON.stringify(body.messages), /The fixture contains 42/u);
      }
      const frame = { type: "sparkyResponse", turnId, requestId: event.requestId };
      if ((overload || invalidRequest) && sparkyCalls > 1) {
        send({
          ...frame,
          phase: "status",
          status: invalidRequest ? 200 : overload,
          contentType: invalidRequest ? "text/event-stream" : "application/json",
          retryAfter: "0",
        });
        if (invalidRequest) {
          const error = {
            code: "invalid_request_error",
            type: "invalid_request_error",
            message: `Synthetic tool arguments rejected. ${"界".repeat(300)}`,
          };
          send({
            ...frame,
            phase: "data",
            data: Buffer.from(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`).toString(
              "base64",
            ),
          });
        }
        send({ ...frame, phase: "end" });
        continue;
      }
      if (stall && sparkyCalls === 2) {
        if (stall === "disconnect") {
          const partial = `data: ${JSON.stringify({
            id: "fixture-partial",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Partial" } }],
          })}\n\n`;
          send({ ...frame, phase: "status", status: 200, contentType: "text/event-stream" });
          send({ ...frame, phase: "data", data: Buffer.from(partial).toString("base64") });
        }
        send({ ...frame, phase: stall === "disconnect" ? "disconnect" : "idle" });
        continue;
      }
      const wire =
        [
          ...(cutoff && sparkyCalls === 2
            ? [[{ content: "Checking one more record." }, null]]
            : []),
          [delta, null],
          [{}, withTool && sparkyCalls === 1 ? "tool_calls" : "length"],
        ]
          .map(
            ([part, finish_reason]) =>
              `data: ${JSON.stringify({
                id: `fixture-${sparkyCalls}`,
                object: "chat.completion.chunk",
                created: 1,
                model: "fixture",
                choices: [{ index: 0, delta: part, finish_reason }],
              })}\n\n`,
          )
          .join("") + "data: [DONE]\n\n";
      send({ ...frame, phase: "status", status: 200, contentType: "text/event-stream" });
      send({ ...frame, phase: "data", data: Buffer.from(wire).toString("base64") });
      send({ ...frame, phase: "end" });
    } else if (event.type === "tool") {
      if (event.name === "research_topics" && !continued) {
        toolCalls++;
        send({ type: "toolResult", turnId, callId: event.callId, text: resultText });
      } else {
        finalizationCalls.push({ name: event.name, arguments: event.arguments });
        send({ type: "toolResult", turnId, callId: event.callId, text: '{"status":"recorded"}' });
      }
    } else if (event.type === "continuationReady") {
      assert.equal(toolCalls, withTool ? 1 : 0);
      continued = true;
      if (invalidRequest) {
        assert.partialDeepStrictEqual(event.failure, {
          reason: "sdk_error",
          status: null,
          diagnostic: {
            code: "invalid_request_error",
          },
        });
        assert.match(event.failure.diagnostic.message, /Synthetic tool arguments rejected\./u);
        assert.ok(Buffer.byteLength(event.failure.diagnostic.message) <= 800);
        assert.doesNotMatch(event.failure.diagnostic.message, /\uFFFD/u);
      } else if (overload) {
        assert.deepEqual(event.failure, {
          reason: overload === 503 ? "overloaded" : "server_error",
          status: overload,
        });
      } else if (stall) {
        assert.deepEqual(
          event.failure,
          stall === "disconnect"
            ? { reason: "stream_disconnected", status: null }
            : {
                reason: "timeout",
                status: null,
                timeoutMs: 300_000,
              },
        );
      }
      send({
        type: "continueSettledTurn",
        turnId,
        selection: {
          model: fallbackModel,
          github: { kind: "delegated-copilot", token: "github_pat_synthetic" },
          ...(notify !== undefined && { automationReply: "decide" }),
          ...(resumeAutomation && { resumeAutomation: true }),
        },
      });
    } else if (event.type === "modelCall") {
      providerCalls.push(event.call);
    } else if (event.type === "complete") {
      final = event;
      break;
    } else {
      assert.notEqual(
        event.type,
        "requestFailed",
        JSON.stringify({
          reason: event.reason,
          status: event.status,
          continuationBlocked: event.sparkyContinuationBlocked,
          diagnostic: event.diagnostic,
        }),
      );
      if (continued && event.type === "activity" && event.name === "research_topics") {
        recoveredToolEvidence ||= event.status === "done";
      }
    }
  }
  send({ type: "close" });
  disconnect();
  await worker;
  if (overload || invalidRequest) {
    assert.ok(sparkyCalls >= 2);
    assert.ok(
      providerCalls.some(
        ({ outcome, failureKind, httpStatus }) =>
          outcome === "failed" && failureKind === "api" && httpStatus === (overload || undefined),
      ),
    );
    assert.ok(
      providerCalls.some(
        ({ model, outcome, outputTokens }) =>
          model === fallbackModel && outcome === "complete" && outputTokens === 5,
      ),
    );
  } else {
    assert.equal(sparkyCalls, withTool ? 2 : 1);
  }
  assert.equal(toolCalls, withTool ? 1 : 0);
  assert.deepEqual(finalizationCalls, calls);
  assert.equal(lunaRequests.length, 1 + calls.length);
  const [luna] = lunaRequests;
  assert.equal(luna.model, fallbackModel);
  const lunaTools = (luna.tools ?? []).map(({ name }) => name).toSorted();
  if (resumeAutomation) {
    assert.ok(lunaTools.includes("research_topics"));
    assert.ok(recoveredToolEvidence);
  } else {
    assert.deepEqual(
      lunaTools,
      notify === undefined ? [] : ["notification_decision", "sessions_send"],
    );
  }
  if (withTool) {
    assert.match(JSON.stringify(luna.input), /The fixture contains 42/u);
  }
  assert.equal(
    luna.input.filter((item) => item.role === "user" && JSON.stringify(item).includes(prompt))
      .length,
    1,
  );
  assert.equal(final.text, answer);
  assert.deepEqual(
    final.sdkTurnOrder?.map(({ events }) => events.at(-1).kind),
    ["no-final", "final"],
  );
  const events = (
    await readFile(join(directory, "session-state", sessionId, "events.jsonl"), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(events.filter(({ type }) => type === "user.message").length, 1);
  if (cutoff) {
    assert.doesNotMatch(JSON.stringify(luna.input), /cutoff-call/u);
    assert.doesNotMatch(JSON.stringify(events), /cutoff-call/u);
  }
  assert.equal(
    events.find(({ id }) => id === final.continuationReplyEventId)?.data.content,
    answer,
  );
}

test("native Copilot registers base host tools eagerly without tool search", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const registered = [];
  const session = new CopilotSession("fixture", {
    async sendRequest(method, params) {
      if (method === "session.tools.set") {
        registered.push(...params.tools);
        return {};
      }
      assert.equal(method, "session.sendAndWait");
      return { response: { type: "assistant.message", data: { content: "Done." } } };
    },
  });
  t.mock.method(CopilotClient.prototype, "createSession", async (config) => {
    assert.ok(
      ["web_search", "builtin:web_fetch", "builtin:bash", "builtin:view"].every((name) =>
        config.tools.availableTools.includes(name),
      ),
    );
    assert.deepEqual(config.tools.search, { enabled: false });
    assert.ok(!config.tools.availableTools.includes("builtin:tool_search_tool"));
    return session;
  });
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { send, receive, worker, disconnect } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "member-oauth", token: "ghu_fixture" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const names = [
    "skills_read",
    "research_topics",
    "file",
    "gmail_search_threads",
    "automations_list",
  ];
  send({
    type: "turn",
    turnId: "owner-inbox",
    model,
    prompt: "Read my inbox.",
    tools: names.map((name) => ({ name, description: name, parameters: { type: "object" } })),
  });
  assert.equal((await receive()).type, "complete");
  assert.deepEqual(
    registered.filter(({ name }) => names.includes(name)).map(({ name }) => name),
    names,
  );
  assert.ok(registered.every(({ defer }) => defer === undefined));
  disconnect();
  await worker;
});

test("native browser discovery records a failure on the turn and retries on the next turn", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const navigate = { name: "alcove_browser-browser_navigate", deferLoading: false };
  const secret = "github_pat_synthetic_not_a_token";
  let attempts = 0;
  let exposed = [];
  const listeners = new Set();
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    rpc: {
      metadata: {
        getContextAttribution: async () => ({ contextAttribution: null }),
      },
      tools: {
        getCurrentMetadata: async () => ({ tools: exposed }),
      },
      mcp: {
        startServer: async ({ serverName }) => {
          assert.equal(serverName, "alcove_browser");
          if (++attempts === 1) {
            throw new Error(`Catalog connection refused: ${secret}`);
          }
          exposed = [navigate];
        },
      },
    },
    on: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sendAndWait: async () => {
      for (const listener of listeners) {
        listener({ type: "assistant.turn_start", data: { turnId: `browser-${attempts}` } });
      }
      return { type: "assistant.message", data: { content: "Reply survived." } };
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "6d1f8a2e-34c5-4b1e-9a77-0c2f5e9b8d41",
    model,
    github: { kind: "delegated-copilot", token: secret },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const reply = async (turnId) => {
    send({ type: "turn", turnId, model, prompt: "Open the browser.", tools: [] });
    for (;;) {
      const frame = await receive();
      assert.ok(!["error", "requestFailed"].includes(frame.type), JSON.stringify(frame));
      if (frame.type === "complete") {
        assert.equal(frame.turnId, turnId);
        assert.equal(frame.text, "Reply survived.");
        return frame;
      }
    }
  };
  const first = await reply("browser-unavailable");
  const { durationMs, ...failure } = first.browserPreparationFailure;
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(failure, {
    phase: "browser-discovery",
    message: "Catalog connection refused: [redacted]",
  });
  assert.equal(attempts, 1);
  const next = await reply("browser-recovered");
  assert.equal(next.browserPreparationFailure, undefined);
  assert.equal(attempts, 2);
  assert.ok(
    next.sdkToolExposure?.some(({ tools }) => tools?.some(({ name }) => name === navigate.name)),
  );
  send({ type: "close" });
  await worker;
});

test("native Copilot queues parallel tool calls past the in-flight cap and classifies SDK failures", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  let lookup;
  let emit;
  const fanOut = 40;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async (definitions) => {
      lookup = definitions.find(({ name }) => name === "research_topics").handler;
    },
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      const results = await Promise.all(
        Array.from({ length: fanOut }, (_, index) =>
          lookup(
            { topic: index },
            { toolCallId: `lookup-${index}`, signal: new AbortController().signal },
          ),
        ),
      );
      for (const [callId, data] of [
        ["sdk-exception", { error: { message: "Error: synthetic SDK fault" } }],
        ["sdk-result", { result: { content: "Synthetic refusal from the tool." } }],
        ["sdk-silent", {}],
        [
          "mcp-error-result",
          {
            result: { content: "", detailedContent: "Synthetic private connector context" },
            toolTelemetry: { metrics: { httpStatusCode: 200 } },
          },
        ],
        ["mcp-auth", { toolTelemetry: { metrics: { httpStatusCode: 401 } } }],
        [
          "mcp-scope-denied",
          {
            error: {
              message:
                "MCP server 'seats-aero': MCP request failed: Transport send error: Client error: HTTP 403 Forbidden: ",
            },
          },
        ],
        [
          "mcp-rate-limited",
          {
            error: {
              message:
                "MCP server 'fixture-mcp': MCP request failed: Transport send error: Client error: HTTP 429 Too Many Requests: ",
            },
          },
        ],
        ["mcp-timeout", { error: { message: "TimeoutError: upstream deadline exceeded" } }],
        [
          "mcp-tool-refused",
          {
            error: {
              message: "MCP server 'fixture-mcp': Synthetic private connector context.",
            },
          },
        ],
        [
          "mcp-tool-access-not-granted",
          {
            error: {
              message:
                "MCP server 'fixture-mcp': The shared connection does not grant access to this resource.",
            },
          },
        ],
        [
          "mcp-tool-date-order",
          {
            error: {
              message:
                "MCP server 'seats-aero': Start date cannot be after end date. Please use YYYY-MM-DD.",
            },
          },
        ],
        [
          "mcp-tool-invalid",
          {
            error: {
              message: "MCP server 'fixture-mcp': invalid airport code: SYNTHETIC-PRIVATE-CITY",
            },
          },
        ],
        [
          "mcp-tool-window",
          {
            error: {
              message:
                "MCP server 'fixture-mcp': anonymous searches must use dates from 2026-12-23 through 2027-02-21",
            },
          },
        ],
        [
          "mcp-tool-range-limit",
          {
            error: {
              message:
                "MCP server 'fixture-mcp': A search window can span at most 45 days. Split the search into smaller windows.",
            },
          },
        ],
        [
          "mcp-tool-out-of-range",
          { error: { message: "MCP server 'fixture-mcp': The given parameter is out of range." } },
        ],
        [
          "mcp-tool-maximum-not-argument",
          {
            error: {
              message: "MCP server 'fixture-mcp': The service retains at most 12 reports.",
            },
          },
        ],
        [
          "mcp-tool-quota-first",
          {
            error: {
              message:
                "MCP server 'fixture-mcp': Quota exceeded. The limit is at most 80 requests.",
            },
          },
        ],
        [
          "mcp-tool-coded-range",
          {
            error: {
              message:
                "MCP server 'fixture-mcp': ERROR_DATE_RANGE_TOO_WIDE: A single search can cover at most 60 days, but 2027-01-01 to 2027-04-01 is wider. Split it into consecutive searches of 60 days or less (they can run in parallel).",
            },
          },
        ],
        [
          "mcp-tool-coded-rate-limit",
          { error: { message: "MCP server 'fixture-mcp': ERROR_RATE_LIMIT_RANGE: Please retry." } },
        ],
        ["mcp-tool-unknown", { error: { message: "MCP server 'fixture-mcp': Unknown error" } }],
        ["mcp-tool-key", { error: { message: "MCP server 'fixture-mcp': Invalid API key" } }],
        [
          "mcp-tool-json",
          {
            error: {
              message: "MCP server 'fixture-mcp': Unexpected token < in JSON at position 0",
            },
          },
        ],
        [
          "mcp-tool-expired",
          { error: { message: "MCP server 'fixture-mcp': Expired access token" } },
        ],
        [
          "mcp-invalid-params",
          {
            error: {
              message: "MCP server 'fixture-mcp': MCP error -32602: private connector context",
            },
          },
        ],
        [
          "mcp-transport",
          {
            error: {
              message: "MCP server 'fixture-mcp': MCP request failed: private connector context",
            },
          },
        ],
        [
          "search-closed",
          {
            error: {
              message: "MCP server 'github-mcp-server': MCP error -32000: Connection closed",
            },
          },
        ],
        [
          "search-internal",
          { error: { message: "MCP error -32603: synthetic private search context" } },
        ],
        [
          "search-http",
          {
            error: {
              message: "MCP server 'github-mcp-server': Error: synthetic private search context",
            },
            toolTelemetry: { metrics: { httpStatusCode: 503 } },
          },
        ],
        [
          "search-opaque",
          { error: { message: "synthetic private search context mentioning HTTP 403" } },
        ],
        ["search-silent", {}],
        [
          "search-limited",
          {
            result: {
              content: "Rate limit exceeded (20 requests per minute). Try again in 51 seconds.",
            },
          },
        ],
        [
          "shell-missing",
          {
            error: {
              code: "failure",
              message:
                "shellId: fixture-private-shell not found or was never created. Please supply a valid shell ID.\n\n<no active shell sessions>",
            },
            result: { structuredContent: { shellId: "fixture-private-shell" } },
          },
        ],
      ]) {
        const search = callId.startsWith("search-");
        const mcp = callId.startsWith("mcp-");
        emit({
          type: "tool.execution_start",
          data: {
            toolCallId: callId,
            toolName: search
              ? "web_search"
              : mcp
                ? "fixture-mcp-inspect"
                : callId === "shell-missing"
                  ? "read_bash"
                  : "custom_fixture",
            ...(mcp && { mcpConfigServerName: "fixture-mcp", mcpToolName: "inspect" }),
            ...(search && { mcpConfigServerName: "github-mcp-server", mcpToolName: "web_search" }),
            arguments: {},
          },
        });
        emit({
          type: "tool.execution_complete",
          data: { toolCallId: callId, success: false, ...data },
        });
      }
      for (const [toolName, exitCode] of [
        ["bash", 7],
        ["bash", 0],
        ["bash", undefined],
        ["bash", "7"],
        ["view", 7],
      ]) {
        const toolCallId = `exit-${toolName}-${typeof exitCode}-${exitCode}`;
        emit({
          type: "tool.execution_start",
          data: {
            toolCallId,
            toolName,
            arguments: { command: "login github_pat_synthetic_not_a_token", password: "typed" },
          },
        });
        emit({
          type: "tool.execution_complete",
          data: {
            toolCallId,
            success: true,
            result: { content: "Signed in" },
            shellExecution: { exitCode },
          },
        });
      }
      const reply = { type: "assistant.message", data: { content: `${results.length} lookups.` } };
      emit(reply);
      return reply;
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const turnId = "fan-out";
  send({
    type: "turn",
    turnId,
    model,
    prompt: "Look up every topic.",
    tools: [{ name: "research_topics", description: "Topics", parameters: { type: "object" } }],
  });
  const nextFrame = async () => {
    let frame = await receive();
    while (frame.type === "usage") {
      frame = await receive();
    }
    return frame;
  };
  const dispatched = [];
  while (dispatched.length < 32) {
    const frame = await nextFrame();
    assert.equal(frame.type, "tool", JSON.stringify(frame));
    dispatched.push(frame.callId);
  }
  // Calls past the cap wait for a slot instead of failing, then dispatch in arrival order.
  for (let answered = 0; answered < fanOut; answered++) {
    send({ type: "toolResult", turnId, callId: dispatched[answered], text: "Topic." });
    if (dispatched.length < fanOut) {
      const frame = await nextFrame();
      assert.equal(frame.type, "tool", JSON.stringify(frame));
      dispatched.push(frame.callId);
    }
  }
  assert.deepEqual(
    dispatched,
    Array.from({ length: fanOut }, (_, index) => `lookup-${index}`),
  );
  const failures = [];
  const shellCompletions = [];
  let frame = await nextFrame();
  while (frame.type !== "complete") {
    if (frame.type === "activity" && frame.status === "failed") {
      failures.push([frame.callId, frame.toolFailure, frame.httpStatus]);
      assert.doesNotMatch(
        JSON.stringify({ ...frame, details: undefined }),
        /private connector context|SYNTHETIC-PRIVATE-CITY|upstream deadline exceeded|fixture-private-shell|private search context/u,
      );
    }
    if (
      frame.type === "activity" &&
      frame.callId.startsWith("exit-") &&
      frame.status !== "running"
    ) {
      shellCompletions.push([frame.callId, frame.status, frame.shellExitCode]);
      // Members see what the tool got and returned; only Alcove's own credentials are hidden.
      assert.deepEqual(frame.details, {
        subject: "login [redacted]",
        facts: [
          { label: "command", value: "login [redacted]", format: "code" },
          { label: "password", value: "typed", format: "text" },
          { label: "Result", value: "Signed in", format: "text" },
        ],
      });
    }
    frame = await nextFrame();
  }
  assert.equal(frame.text, `${fanOut} lookups.`);
  assert.deepEqual(shellCompletions, [
    ["exit-bash-number-7", "done", 7],
    ["exit-bash-number-0", "done", 0],
    ["exit-bash-undefined-undefined", "done", undefined],
    ["exit-bash-string-7", "done", undefined],
    ["exit-view-number-7", "done", undefined],
  ]);
  assert.deepEqual(failures, [
    ["sdk-exception", { errorClass: "Error", reason: "exception" }, undefined],
    ["sdk-result", { errorClass: "other", reason: "error_result" }, undefined],
    ["sdk-silent", { errorClass: "other", reason: "unknown" }, undefined],
    ["mcp-error-result", { errorClass: "other", reason: "error_result" }, 200],
    ["mcp-auth", { errorClass: "other", reason: "permission_denied" }, 401],
    ["mcp-scope-denied", { errorClass: "other", reason: "permission_denied" }, 403],
    ["mcp-rate-limited", { errorClass: "other", reason: "http_error" }, 429],
    ["mcp-timeout", { errorClass: "TimeoutError", reason: "timeout" }, undefined],
    ["mcp-tool-refused", { errorClass: "other", reason: "tool_reported_error" }, undefined],
    [
      "mcp-tool-access-not-granted",
      { errorClass: "other", reason: "permission_denied" },
      undefined,
    ],
    [
      "mcp-tool-date-order",
      { argumentIssue: { kind: "empty_object" }, errorClass: "other", reason: "invalid_arguments" },
      undefined,
    ],
    [
      "mcp-tool-invalid",
      { argumentIssue: { kind: "empty_object" }, errorClass: "other", reason: "invalid_arguments" },
      undefined,
    ],
    [
      "mcp-tool-window",
      { argumentIssue: { kind: "empty_object" }, errorClass: "other", reason: "invalid_arguments" },
      undefined,
    ],
    [
      "mcp-tool-range-limit",
      { argumentIssue: { kind: "empty_object" }, errorClass: "other", reason: "invalid_arguments" },
      undefined,
    ],
    [
      "mcp-tool-out-of-range",
      { argumentIssue: { kind: "empty_object" }, errorClass: "other", reason: "invalid_arguments" },
      undefined,
    ],
    [
      "mcp-tool-maximum-not-argument",
      { errorClass: "other", reason: "tool_reported_error" },
      undefined,
    ],
    ["mcp-tool-quota-first", { errorClass: "other", reason: "rate_limited" }, undefined],
    [
      "mcp-tool-coded-range",
      { argumentIssue: { kind: "empty_object" }, errorClass: "other", reason: "invalid_arguments" },
      undefined,
    ],
    ["mcp-tool-coded-rate-limit", { errorClass: "other", reason: "rate_limited" }, undefined],
    ["mcp-tool-unknown", { errorClass: "other", reason: "tool_reported_error" }, undefined],
    ["mcp-tool-key", { errorClass: "other", reason: "permission_denied" }, undefined],
    ["mcp-tool-json", { errorClass: "other", reason: "tool_reported_error" }, undefined],
    ["mcp-tool-expired", { errorClass: "other", reason: "permission_denied" }, undefined],
    [
      "mcp-invalid-params",
      { errorClass: "other", reason: "invalid_arguments", argumentIssue: { kind: "empty_object" } },
      undefined,
    ],
    ["mcp-transport", { errorClass: "other", reason: "sdk_error_without_cause" }, undefined],
    ["search-closed", { errorClass: "other", reason: "mcp_connection_closed" }, undefined],
    ["search-internal", { errorClass: "other", reason: "mcp_internal_error" }, undefined],
    ["search-http", { errorClass: "Error", reason: "http_error" }, 503],
    ["search-opaque", { errorClass: "other", reason: "sdk_error_without_cause" }, undefined],
    ["search-silent", { errorClass: "other", reason: "sdk_error_not_reported" }, undefined],
    ["search-limited", { errorClass: "other", reason: "rate_limited" }, undefined],
    ["shell-missing", { errorClass: "other", reason: "shell_session_gone" }, undefined],
  ]);
  send({ type: "close" });
  await worker;
});

test("native worker streams tool completions throughout a long turn", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const callIds = Array.from({ length: 140 }, (_, index) => `long-run-tool-${index}`);
  let emit;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      for (const toolCallId of callIds) {
        const start = {
          type: "tool.execution_start",
          data: { toolCallId, toolName: "bash", arguments: { command: "private-fixture-input" } },
        };
        const complete = { type: "tool.execution_complete", data: { toolCallId, success: true } };
        emit(start);
        emit(complete);
        emit({ ...start, checkpoint: true });
        emit({ ...complete, checkpoint: true });
      }
      const reply = { type: "assistant.message", data: { content: "Done." } };
      emit(reply);
      return reply;
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  send({ type: "turn", turnId: "long-run", model, prompt: "Run all checks.", tools: [] });
  const started = [];
  const completed = [];
  for (let frame = await receive(); ; frame = await receive()) {
    assert.notEqual(frame.type, "requestFailed");
    if (frame.type === "complete") {
      assert.deepEqual(started, callIds);
      assert.deepEqual(completed, callIds);
      assert.equal(frame.toolEvidenceTruncated, undefined);
      break;
    }
    if (frame.type === "activity") {
      assert.equal(frame.details.subject, "private-fixture-input");
      assert.doesNotMatch(
        JSON.stringify({ ...frame, details: undefined }),
        /private-fixture-input/u,
      );
      (frame.status === "running" ? started : completed).push(frame.callId);
    }
  }
  send({ type: "close" });
  await worker;
});

test("native automation forwards per-call SDK timings without replayed or private data", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  let emit;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      const end = "2026-01-01T00:00:02.000Z";
      const data = {
        model: "fixture-model",
        inputTokens: 25,
        outputTokens: 4,
        cacheReadTokens: 19,
        cacheWriteTokens: 0,
        duration: 2000,
        outputTtftMs: 250,
        apiCallId: "private-provider-call-id",
      };
      emit({ type: "assistant.usage", timestamp: end, data, checkpoint: true });
      emit({ type: "assistant.usage", timestamp: end, data });
      for (const outputTtftMs of [0.468, 0.75]) {
        emit({
          type: "assistant.usage",
          timestamp: "2026-01-01T00:00:03.000Z",
          data: { model: data.model, duration: 0, outputTtftMs },
        });
      }
      emit({
        type: "model.call_failure",
        timestamp: "2026-01-01T00:00:06.000Z",
        occurredAt: "2026-01-01T00:00:05.000Z",
        data: {
          model: data.model,
          durationMs: 1000,
          failureKind: "api",
          statusCode: 503,
          errorMessage: "private failure",
          errorCode: "private server code",
        },
      });
      emit({
        type: "model.call_failure",
        timestamp: "2026-01-01T00:00:06.000Z",
        data: { model: data.model, durationMs: 500, failureKind: "private kind", statusCode: 999 },
      });
      const reply = { type: "assistant.message", data: { content: "Done." } };
      emit(reply);
      return reply;
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "member-oauth", token: "ghu_fixture" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  send({
    type: "turn",
    turnId: "automation-timing",
    model,
    prompt: "Check updates.",
    tools: [],
    recordModelCalls: true,
  });
  const calls = [];
  for (;;) {
    const frame = await receive();
    assert.notEqual(frame.type, "requestFailed");
    if (frame.type === "complete") {
      break;
    }
    if (frame.type === "modelCall") {
      calls.push(frame.call);
    }
  }
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  assert.deepEqual(calls, [
    {
      model: "fixture-model",
      outcome: "complete",
      startAtMs: start,
      firstOutputAtMs: start + 250,
      endAtMs: start + 2000,
      inputTokens: 25,
      outputTokens: 4,
      cacheReadTokens: 19,
      cacheWriteTokens: 0,
    },
    {
      model: "fixture-model",
      outcome: "complete",
      startAtMs: start + 3000,
      firstOutputAtMs: start + 3000,
      endAtMs: start + 3000,
    },
    {
      model: "fixture-model",
      outcome: "complete",
      startAtMs: start + 2999,
      firstOutputAtMs: start + 3000,
      endAtMs: start + 3000,
    },
    {
      model: "fixture-model",
      outcome: "failed",
      startAtMs: start + 4000,
      endAtMs: start + 5000,
      failureKind: "api",
      httpStatus: 503,
    },
    {
      model: "fixture-model",
      outcome: "failed",
      startAtMs: start + 5500,
      endAtMs: start + 6000,
      failureKind: "unreported",
    },
  ]);
  send({ type: "close" });
  await worker;
});

test("native workspace open stages binary bytes without including them in the tool result", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-file-open-"));
  const previousDirectory = process.cwd();
  process.chdir(directory);
  t.after(async () => {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  let openFile;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async (definitions) => {
      openFile = definitions.find(({ name }) => name === "open_workspace_file").handler;
    },
    on: () => () => {},
    sendAndWait: async () => {
      const result = await openFile(
        {},
        {
          toolCallId: "open-file",
          signal: new AbortController().signal,
        },
      );
      return { data: { content: result.textResultForLlm } };
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: randomUUID(),
    model,
    github: { kind: "member-oauth", token: "gho_syntheticfixture" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const turnId = randomUUID();
  send({
    type: "turn",
    turnId,
    model,
    prompt: "Open the saved file.",
    tools: [{ name: "open_workspace_file", description: "Open", parameters: {} }],
  });
  const { callId, type } = await receive();
  assert.equal(type, "tool");
  const path = `saved-${randomUUID()}-fixture.bin`;
  const expected = Buffer.alloc(48 * 1024 + 2, 0x89);
  expected.set([0, 255], expected.length - 2);
  for (const offset of [0, 48 * 1024]) {
    send({
      type: "workspaceFileWrite",
      turnId,
      callId,
      path,
      offset,
      totalBytes: expected.length,
      data: expected.subarray(offset, offset + 48 * 1024).toString("base64"),
    });
  }
  assert.deepEqual(await receive(), {
    type: "workspaceFileWritten",
    turnId,
    callId,
    written: true,
  });
  assert.deepEqual(await readFile(join(directory, path)), expected);
  send({ type: "toolResult", turnId, callId, text: path });
  assert.equal((await receive()).text, path);
  send({ type: "close" });
  await worker;
});

test("native Copilot drops late host results for tool calls the SDK released", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  let lookup;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async (definitions) => {
      lookup = definitions.find(({ name }) => name === "web_fetch").handler;
    },
    on: () => () => {},
    sendAndWait: async () => {
      const aborted = new AbortController();
      const released = lookup({ url: "a" }, { toolCallId: "aborted", signal: aborted.signal });
      aborted.abort(new Error("SDK released the call."));
      await assert.rejects(released);
      // The SDK can also finish the turn before the host answers an in-flight call.
      void lookup(
        { url: "b" },
        { toolCallId: "pending", signal: new AbortController().signal },
      ).catch(() => {});
      return { data: { content: "Done." } };
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const tools = [{ name: "web_fetch", description: "Fetch", parameters: { type: "object" } }];
  const runTurn = async (turnId) => {
    send({ type: "turn", turnId, model, prompt: "Fetch it.", tools });
    const frames = [];
    let frame = await receive();
    while (frame.type !== "complete") {
      frames.push(frame);
      frame = await receive();
    }
    return { frames, frame };
  };
  const first = await runTurn("released");
  assert.deepEqual(
    first.frames.filter(({ type }) => type === "tool").map(({ callId }) => callId),
    ["aborted", "pending"],
  );
  assert.equal(first.frame.text, "Done.");
  // Before the fix, each late host frame failed the session and lost the next turn.
  send({ type: "workspaceFileRead", turnId: "released", callId: "pending", offset: 0 });
  assert.deepEqual(await receive(), {
    type: "workspaceFileChunk",
    turnId: "released",
    callId: "pending",
    offset: 0,
    refusal: true,
    reason: "call_abandoned",
  });
  send({ type: "toolResult", turnId: "released", callId: "aborted", text: "Late." });
  send({ type: "toolResult", turnId: "released", callId: "pending", text: "Late." });
  assert.equal((await runTurn("next")).frame.text, "Done.");
  send({ type: "toolResult", turnId: "released", callId: "unknown", text: "Forged." });
  await assert.rejects(worker, /Invalid native session turn/u);
});

test("native Copilot keeps quiet tools and provider waits alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const started = Array.from({ length: 6 }, () => Promise.withResolvers());
  const finish = Array.from({ length: 6 }, () => Promise.withResolvers());
  const catalog = Promise.withResolvers();
  const attributionRequested = Promise.withResolvers();
  const attribution = Promise.withResolvers();
  let calls = 0;
  const session = new CopilotSession("fixture", {
    async sendRequest(method) {
      if (method === "session.mcp.startServer" || method === "session.abort") {
        return;
      }
      if (method === "session.tools.getCurrentMetadata") {
        return catalog.promise;
      }
      if (method === "session.metadata.getContextAttribution") {
        if (calls > 1) {
          return { contextAttribution: null };
        }
        attributionRequested.resolve();
        return attribution.promise;
      }
      assert.equal(method, "session.sendAndWait");
      const attempt = calls++;
      started[attempt].resolve();
      return finish[attempt].promise;
    },
  });
  t.mock.method(session, "setTools", async () => {});
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Simulate the pinned SDK transport disconnect.
    session._markDisconnected();
  });
  t.mock.method(CopilotClient.prototype, "createSession", async () => session);
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "member-oauth", token: "ghu_fixture" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  send({ type: "turn", turnId: "progressing", model, prompt: "Answer.", tools: [] });
  await started[0].promise;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject a transport event into the real SDK session.
  session._dispatchEvent({ type: "assistant.turn_start", data: { turnId: "0" } });
  for (const text of ["First", " second", " third"]) {
    t.mock.timers.tick(120_000);
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject a transport event into the real SDK session.
    session._dispatchEvent({
      type: "assistant.message_delta",
      data: { messageId: "first-message", deltaContent: text },
    });
    const frame = await receive();
    assert.equal(frame.type, "delta");
    assert.equal(frame.text, text);
    catalog.resolve({ tools: null });
  }
  const toolActivity = async (toolCallId, running, note) => {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject a transport event into the real SDK session.
    session._dispatchEvent({
      type: running ? "tool.execution_start" : "tool.execution_complete",
      data: running ? { toolCallId, toolName: "web_fetch" } : { toolCallId, success: true },
    });
    if (note) {
      const narration = await receive();
      assert.equal(narration.type, "narration");
      assert.equal(narration.text, note);
    }
    const activity = await receive();
    assert.equal(activity.type, "activity");
    assert.equal(activity.callId, toolCallId);
    assert.equal(activity.status, running ? "running" : "done");
  };
  await toolActivity("long-fetch", true, "First second third");
  await toolActivity("short-fetch", true);
  await toolActivity("short-fetch", false);
  t.mock.timers.tick(360_000);
  await toolActivity("long-fetch", false);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject a transport event into the real SDK session.
  session._dispatchEvent({
    type: "assistant.message_delta",
    data: { messageId: "second-message", deltaContent: "Final answer." },
  });
  const answer = await receive();
  assert.equal(answer.type, "delta");
  assert.equal(answer.text, "Final answer.");
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject a transport event into the real SDK session.
  const emit = session._dispatchEvent.bind(session);
  emit({ type: "assistant.message", data: { turnId: "0", content: "Final answer." } });
  emit({ type: "assistant.turn_end", data: { turnId: "0" } });
  assert.equal((await receive()).type, "answerReady");
  emit({ type: "assistant.turn_start", data: { turnId: "1" } });
  emit({
    type: "assistant.message_delta",
    data: { messageId: "helper-note", turnId: "1", deltaContent: "Checking the helper." },
  });
  assert.equal((await receive()).text, "\n\nChecking the helper.");
  await toolActivity("helper-status", true, "Checking the helper.");
  await toolActivity("helper-status", false);
  emit({
    type: "assistant.message_delta",
    data: { messageId: "follow-up", turnId: "1", deltaContent: "The helper stopped." },
  });
  assert.equal((await receive()).text, "\n\nThe helper stopped.");
  const followUp = {
    type: "assistant.message",
    data: { turnId: "1", content: "The helper stopped." },
  };
  emit(followUp);
  emit({ type: "assistant.turn_end", data: { turnId: "1" } });
  assert.equal((await receive()).type, "answerReady");
  finish[0].resolve({
    response: followUp,
  });
  await attributionRequested.promise;
  const { sdkToolExposure, ...completion } = withoutSdkTurnOrder(await receive());
  assert.deepEqual(completion, {
    type: "complete",
    turnId: "progressing",
    text: "Final answer.\n\nThe helper stopped.",
  });
  const [dispatch, firstResponse] = sdkToolExposure;
  assert.deepEqual(dispatch, { phase: "dispatch", tools: null });
  assert.equal(firstResponse.phase, "first-response");
  assert.equal(firstResponse.promptProfile.totalTokens, null);
  assert.ok(firstResponse.promptProfile.inputBytes.identity > 0);
  attribution.resolve({ contextAttribution: null });
  send({ type: "turn", turnId: "quiet-provider", model, prompt: "Continue.", tools: [] });
  await started[1].promise;
  await toolActivity("finished-fetch", true);
  await toolActivity("finished-fetch", false);
  t.mock.timers.tick(600_000);
  const reply = "The provider finished after a long pause.";
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject the terminal SDK event.
  session._dispatchEvent({ type: "assistant.message", data: { content: reply } });
  finish[1].resolve({ response: { type: "assistant.message", data: { content: reply } } });
  const settled = withoutSdkTurnOrder(await receive());
  assert.equal(settled.type, "complete");
  assert.equal(settled.text, reply);

  send({ type: "turn", turnId: "helper-timeout", model, prompt: "Answer.", tools: [] });
  await started[2].promise;
  emit({ type: "assistant.turn_start", data: { turnId: "timeout-answer" } });
  emit({
    type: "assistant.message",
    id: "finished-answer-event",
    data: { turnId: "timeout-answer", content: "Ready." },
  });
  emit({ type: "assistant.turn_end", data: { turnId: "timeout-answer" } });
  assert.equal((await receive()).text, "Ready.");
  assert.equal((await receive()).type, "answerReady");
  emit({ type: "assistant.turn_start", data: { turnId: "timeout-helper" } });
  finish[2].reject(new Error("Timeout after 100ms waiting for session.idle"));
  assert.deepEqual(await receive(), {
    type: "answerWorkFailed",
    turnId: "helper-timeout",
    reason: "timeout",
    answerEventId: "finished-answer-event",
  });
  assert.equal(withoutSdkTurnOrder(await receive()).text, "Ready.");

  for (const [index, withTools] of [
    [3, true],
    [4, false],
  ]) {
    send({
      type: "turn",
      turnId: `silent-automation-${index}`,
      model,
      prompt: "Check for changes.",
      finalAnswerOnly: true,
      tools: [],
    });
    await started[index].promise;
    emit({ type: "assistant.turn_start", data: { turnId: "automation-status" } });
    emit({
      type: "assistant.message",
      data: { turnId: "automation-status", content: "Still checking." },
    });
    emit({ type: "assistant.turn_end", data: { turnId: "automation-status" } });
    emit({ type: "assistant.turn_start", data: { turnId: "automation-result" } });
    if (withTools) {
      await toolActivity("check-changes", true, "Still checking.");
      await toolActivity("check-changes", false);
    }
    const silent = {
      type: "assistant.message",
      data: { turnId: "automation-result", content: "NO_REPLY" },
    };
    emit(silent);
    emit({ type: "assistant.turn_end", data: { turnId: "automation-result" } });
    finish[index].resolve({ response: silent });
    assert.equal(withoutSdkTurnOrder(await receive()).text, "NO_REPLY");
  }
  send({
    type: "turn",
    turnId: "multipart-automation",
    model,
    prompt: "Check service status.",
    finalAnswerOnly: true,
    tools: [],
  });
  await started[5].promise;
  for (const [index, parts] of [
    ["Still checking."],
    ["The service is ready.", "The next check is at"],
    ["... noon."],
  ].entries()) {
    const turnId = `report-${index}`;
    emit({ type: "assistant.turn_start", data: { turnId } });
    for (const content of parts) {
      emit({ type: "assistant.message", data: { turnId, content } });
    }
    emit({ type: "assistant.turn_end", data: { turnId } });
  }
  finish[5].resolve({
    response: { type: "assistant.message", data: { turnId: "report-2", content: "... noon." } },
  });
  assert.equal(
    withoutSdkTurnOrder(await receive()).text,
    "The service is ready.\n\nThe next check is at noon.",
  );
  assert.equal(calls, 6);
  send({ type: "close" });
  await worker;
  assert.equal(stop.mock.callCount(), 1);
});

test("a provider failure after steering retains only the steered terminal answer", async (t) => {
  const { runCopilotTurn } = await import("./copilot-turn.mjs");
  const session = new CopilotSession("steered-fixture", {});
  const started = Promise.withResolvers();
  const bound = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.mock.method(CopilotClient.prototype, "createSession", async () => session);
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  t.mock.method(session, "disconnect", async () => {});
  t.mock.method(session, "send", async () => "queued");
  const abort = t.mock.method(session, "abort", async () => {});
  t.mock.method(session, "sendAndWait", () => {
    started.resolve();
    return finish.promise;
  });
  const failures = [];
  const result = runCopilotTurn({
    directory: tmpdir(),
    model: "fixture",
    baseUrl: "http://127.0.0.1",
    prompt: "First request.",
    native: true,
    signal: new AbortController().signal,
    bindSteering(dispatch) {
      bound.resolve(dispatch);
      return () => {};
    },
    onAnswerWorkFailed(reason, answerEventId) {
      failures.push({ reason, answerEventId });
    },
  });
  await Promise.race([started.promise, result]);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Inject events into the pinned SDK session.
  const emit = session._dispatchEvent.bind(session);
  const answer = (turnId, content) => {
    emit({ type: "assistant.turn_start", data: { turnId } });
    emit({ type: "assistant.message", id: `${turnId}-message`, data: { turnId, content } });
    emit({ type: "assistant.turn_end", data: { turnId } });
  };
  answer("initial", "The first answer.");
  const steer = await bound.promise;
  await steer({ type: "steer", steeringId: "addition", prompt: "Add details." });
  emit({ type: "user.message", data: { clientTurnId: "addition", delivery: "queued" } });
  answer("steered", "The second answer.");
  emit({ type: "assistant.turn_start", data: { turnId: "wake" } });
  finish.reject(
    Object.assign(new Error("Provider unavailable"), {
      data: { errorType: "query", turnId: "wake", statusCode: 503 },
    }),
  );
  assert.equal(await result, "The second answer.");
  assert.deepEqual(failures, [{ reason: "overloaded", answerEventId: "steered-message" }]);
  assert.equal(abort.mock.callCount(), 1);
});

test("a Sparky GitHub identity failure reports no readiness or private error details", async (t) => {
  const createSession = t.mock.method(CopilotClient.prototype, "createSession", async () => {
    throw Object.assign(
      new Error(
        "Request session.create failed with message: Standalone managed telemetry preparation failed: private error",
      ),
      { code: -32603 },
    );
  });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  for (const prepared of [false, true]) {
    const { send, receive, worker } = await nativeSocketFixture(t);
    send({
      type: "open",
      sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
      model: "sparky/fixture",
      github: { kind: "member-oauth", token: "gho_syntheticoauth" },
      sparky: { model: "fixture" },
      ...(prepared && { prepareSdk: true }),
    });
    const frame = await Promise.race([
      receive(),
      worker.then(() => assert.fail("Worker closed before reporting the admission failure.")),
    ]);
    assert.deepEqual(
      frame,
      prepared ? { type: "prepareFailed", phase: "session" } : { type: "githubToolsUnavailable" },
    );
    send({ type: "close" });
    await worker;
  }
  assert.equal(createSession.mock.callCount(), 2);
});

test("native journal close classifies a wrapped disk-full flush failure", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-close-disk-full-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const diskFull = Object.assign(new Error("Synthetic storage write failed."), { code: "ENOSPC" });
  const failure = new Error("Synthetic SDK flush failed.", { cause: diskFull });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { mcp: browserDiscoveryRpc },
    disconnect: async () => {
      throw failure;
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t, {
    retainedState: { directory: root, journal: true },
  });
  const settled = assert.rejects(worker, {
    message: "Native journal storage is full.",
    cause: failure,
  });
  send({
    type: "open",
    sessionId: randomUUID(),
    model: "sparky/fixture",
    github: null,
    sparky: { model: "fixture" },
  });
  assert.equal((await receive()).type, "ready");
  send({ type: "close" });
  await settled;
});

test("the native socket acknowledges idle retention only for the last completed turn", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "native-socket-timing-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  let clock = 0;
  let sendDelay = 0;
  let failSend = false;
  let emit;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {
    clock += 1_500;
  });
  const disconnect = t.mock.fn(async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { mcp: browserDiscoveryRpc },
    setTools: async () => {},
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      clock += sendDelay;
      if (failSend) {
        throw new Error("Synthetic failure");
      }
      if (sendDelay === 7) {
        emit({ type: "assistant.reasoning_delta", data: { deltaContent: "Thinking." } });
        clock += 4;
        emit({ type: "assistant.message_delta", data: { deltaContent: "Complete." } });
      }
      return { data: { content: "Complete." } };
    },
    disconnect,
  }));
  for (const retention of ["stale", "resident", "resident-without-disk", "disk"]) {
    failSend = false;
    const resident = retention.startsWith("resident");
    const hasDisk = retention !== "resident-without-disk";
    const withTiming = !hasDisk;
    const { send, receive, worker } = await nativeSocketFixture(t, {
      ...(hasDisk && { retainedState: { directory: "/unused-cache", resume: false } }),
      ...(withTiming && { timingScratch: scratch }),
    });
    const outcome = worker.then(
      () => null,
      (error) => error,
    );
    const model = "claude-haiku-5.5";
    send({
      type: "open",
      sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
      model,
      github: { kind: "member-oauth", token: "ghu_fixture" },
      sparky: null,
    });
    assert.equal((await receive()).retainedState, hasDisk ? true : undefined);
    sendDelay = 0;
    send({
      type: "turn",
      turnId: "saved-turn",
      model,
      prompt: "Answer.",
      tools: [],
      ...(!hasDisk && { seatsAero: true }),
    });
    if (withTiming) {
      assert.deepEqual(await receive(), {
        type: "sdkTiming",
        turnId: "saved-turn",
        report: {
          status: "boundaries",
          sendMs: 0,
          sdkSendMs: 0,
          sdkSendStartMs: 0,
          toolBindingMs: 0,
          spans: [],
        },
      });
    }
    assert.equal((await receive()).type, "complete");
    send({
      type: "park",
      turnId: retention === "stale" ? "stale-turn" : "saved-turn",
      ...(resident && { resident: true }),
    });
    if (retention === "stale") {
      assert.match((await outcome).message, /cannot retain idle state/);
      assert.equal(disconnect.mock.callCount(), 0);
      continue;
    }
    assert.deepEqual(await receive(), { type: "parked", turnId: "saved-turn" });
    assert.equal(disconnect.mock.callCount(), retention === "disk" ? 1 : 0);
    if (resident) {
      sendDelay = withTiming ? 7 : 0;
      send({
        type: "turn",
        turnId: "follow-up",
        model,
        prompt: "Continue.",
        tools: [],
        streamReasoning: true,
        ...(!hasDisk && { seatsAero: true }),
      });
      if (withTiming) {
        assert.equal((await receive()).type, "reasoning");
        assert.equal((await receive()).type, "delta");
        assert.deepEqual(await receive(), {
          type: "sdkTiming",
          turnId: "follow-up",
          report: {
            status: "boundaries",
            sendMs: 0,
            sdkSendMs: 0,
            sdkSendStartMs: 0,
            firstPublicDeltaMs: 7,
            firstPublicTextMs: 11,
            firstPublicReasoningMs: 7,
            toolBindingMs: 0,
            spans: [],
          },
        });
      }
      assert.deepEqual(withoutSdkTurnOrder(await receive()), {
        type: "complete",
        turnId: "follow-up",
        text: "Complete.",
      });
    }
    if (withTiming) {
      failSend = true;
      send({ type: "turn", turnId: "fast-failure", model, prompt: "Fail.", tools: [] });
      assert.deepEqual(await receive(), {
        type: "sdkTiming",
        turnId: "fast-failure",
        report: {
          status: "boundaries",
          sendMs: 0,
          sdkSendMs: 0,
          sdkSendStartMs: 0,
          toolBindingMs: 0,
          spans: [],
        },
      });
      const failure = await receive();
      assert.equal(failure.type, "requestFailed");
      assert.equal(failure.turnId, "fast-failure");
    }
    send({ type: "close" });
    assert.equal(await outcome, null);
  }
});

test("the native socket stops SDK startup if the host disconnects before admission", async (t) => {
  const started = Promise.withResolvers();
  const startup = Promise.withResolvers();
  const start = t.mock.method(CopilotClient.prototype, "start", async () => {
    started.resolve();
    return startup.promise;
  });
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => {
    startup.reject(new Error("SDK startup was cancelled."));
  });
  const admit = t.mock.method(CopilotClient.prototype, "createSession", async () => {
    assert.fail("A closed socket must not create a session.");
  });
  const moduleUrl = new URL("./copilot-native-session.mjs?connect-first", import.meta.url).href;
  let connected = false;
  let loaded = false;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "./copilot-turn.mjs" && context.parentURL === moduleUrl) {
        assert.ok(connected, "The SDK must not load before the native socket connects.");
        loaded = true;
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { worker, disconnect } = await nativeSocketFixture(t, {
    moduleUrl,
    onConnect: () => {
      connected = true;
    },
  });
  await Promise.race([started.promise, worker]);
  assert.ok(loaded);
  assert.equal(start.mock.callCount(), 1);
  disconnect();
  await worker;
  assert.equal(admit.mock.callCount(), 0);
  assert.equal(stop.mock.callCount(), 1);
});

test("cold, refused, and cancelled journal opens do not publish warm readiness", async (t) => {
  const opening = {
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "gpt-6-luna",
    github: { kind: "member-oauth", token: "gho_syntheticfixture" },
    sparky: null,
  };
  for (const mode of [
    "cold",
    "missing",
    "mcp-unavailable",
    "missing-web-search",
    "policy-blocked",
    "cancelled",
  ]) {
    await t.test(mode, async (subtest) => {
      const started = Promise.withResolvers();
      const catalog = Promise.withResolvers();
      const mcp = Promise.withResolvers();
      const list = subtest.mock.fn(() => mcp.promise);
      subtest.mock.method(CopilotClient.prototype, "start", async () => {});
      subtest.mock.method(CopilotClient.prototype, "stop", async () => {
        catalog.resolve({ list: [{ id: opening.model }] });
        if (list.mock.callCount()) {
          mcp.reject(new Error("SDK stopped during MCP preparation."));
        }
      });
      subtest.mock.method(CopilotClient.prototype, "createSession", async () =>
        assert.fail("Do not replace the restored journal with a new session."),
      );
      const resume = subtest.mock.method(CopilotClient.prototype, "resumeSession", async () => ({
        disconnect: async () => {},
        rpc: {
          model: {
            list() {
              assert.notEqual(mode, "cold");
              started.resolve();
              return catalog.promise;
            },
          },
          mcp: { list },
          tools: {
            initializeAndValidate: async () => ({}),
            getCurrentMetadata: async () => ({ tools: [] }),
          },
        },
      }));
      const directory = await mkdtemp(join(tmpdir(), "native-warm-journal-"));
      subtest.after(() => rm(directory, { recursive: true, force: true }));
      const { send, receive, worker, disconnect } = await nativeSocketFixture(subtest, {
        retainedState: { directory, resume: true },
      });
      if (mode === "cold") {
        send(opening);
        assert.equal((await receive()).prepareSdk, undefined);
        assert.equal(resume.mock.calls[0].arguments[0], opening.sessionId);
        assert.equal(list.mock.callCount(), 0);
        send({ type: "close" });
        await worker;
        return;
      }
      const observed = Promise.race([
        receive().then(
          (frame) => ({ frame }),
          () =>
            worker.then(
              () => ({}),
              (error) => ({ error }),
            ),
        ),
        worker.then(
          () => ({}),
          (error) => ({ error }),
        ),
      ]);
      send({ ...opening, prepareSdk: true });
      assert.equal(
        await Promise.race([started.promise.then(() => "catalog"), observed]),
        "catalog",
      );
      if (mode === "cancelled") {
        disconnect();
        assert.equal((await observed).frame, undefined);
      } else if (mode === "policy-blocked") {
        catalog.resolve({ list: [{ id: opening.model }] });
        mcp.resolve({
          servers: [],
          host: { mcp3pEnabled: false, filteredServers: ["github-mcp-server"] },
        });
        assert.equal((await observed).frame?.type, "ready");
        assert.equal((await observed).frame?.prepareSdk, true);
        send({ type: "close" });
        await worker;
      } else if (mode === "mcp-unavailable" || mode === "missing-web-search") {
        catalog.resolve({ list: [{ id: opening.model }] });
        const status = mode === "mcp-unavailable" ? "not_configured" : "connected";
        mcp.resolve({ servers: [{ name: "github-mcp-server", status }] });
        assert.deepEqual((await observed).frame, {
          type: "prepareFailed",
          phase: mode === "mcp-unavailable" ? "github-catalog" : "github-tools",
        });
        send({ type: "close" });
        await worker;
      } else {
        catalog.resolve({ list: [{ id: "different-model" }] });
        assert.deepEqual((await observed).frame, {
          type: "prepareFailed",
          phase: "model-catalog",
        });
        send({ type: "close" });
        await worker;
      }
      assert.equal(resume.mock.callCount(), 1);
      assert.equal(resume.mock.calls[0].arguments[0], opening.sessionId);
      assert.equal(resume.mock.calls[0].arguments[1].configDirectory, directory);
      assert.equal(resume.mock.calls[0].arguments[1].mcp.disabledServers, undefined);
      assert.equal(list.mock.callCount(), 1);
    });
  }
});

test("foreground GitHub search timeout is reported before SDK shutdown settles", async (t) => {
  const deadline = new AbortController();
  const realTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => (ms === 8_000 ? deadline.signal : realTimeout(ms)));
  const catalogStarted = Promise.withResolvers();
  const catalog = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const sessionId = randomUUID();
  const session = new CopilotSession(sessionId, {
    async sendRequest(method, params) {
      if (method === "session.mcp.startServer") {
        assert.equal(params.serverName, "alcove_browser");
        return {};
      }
      assert.equal(method, "session.mcp.list");
      catalogStarted.resolve();
      return catalog.promise;
    },
  });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => session);
  t.mock.method(CopilotClient.prototype, "stop", () => stopped.promise);
  const { send, receive, worker } = await nativeSocketFixture(t);
  try {
    const outcome = receive();
    send({
      type: "open",
      sessionId,
      model: "gpt-6-luna",
      github: { kind: "member-oauth", token: "gho_syntheticfixture" },
      sparky: null,
      githubSearchStartup: "bounded",
    });
    await catalogStarted.promise;
    deadline.abort(new DOMException("Search startup timed out.", "TimeoutError"));
    const frame = await outcome;
    assert.equal(frame.type, "githubSearchStartupTimeout");
    assert.equal(frame.phase, "github-catalog");
    assert.ok(Number.isInteger(frame.elapsedMs) && frame.elapsedMs >= 0);
  } finally {
    catalog.resolve({ servers: [] });
    stopped.resolve();
    send({ type: "close" });
    await worker;
  }
});

test("foreground GitHub search preparation rejection reports before SDK shutdown settles", async (t) => {
  const sessionId = randomUUID();
  const stopped = Promise.withResolvers();
  const session = new CopilotSession(sessionId, {
    async sendRequest(method) {
      switch (method) {
        case "session.mcp.startServer":
          return {};
        case "session.mcp.list":
          return { servers: [{ name: "github-mcp-server", status: "connected" }] };
        case "session.tools.initializeAndValidate":
          throw new Error("Synthetic catalog preparation failed.");
        default:
          assert.fail(`Unexpected SDK request: ${method}`);
      }
    },
  });
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => session);
  t.mock.method(CopilotClient.prototype, "stop", () => stopped.promise);
  const { send, receive, worker } = await nativeSocketFixture(t);
  try {
    send({
      type: "open",
      sessionId,
      model: "gpt-6-luna",
      github: { kind: "member-oauth", token: "gho_syntheticfixture" },
      sparky: null,
      githubSearchStartup: "bounded",
    });
    assert.deepEqual(await receive(), { type: "githubToolsUnavailable" });
  } finally {
    stopped.resolve();
    send({ type: "close" });
    await worker;
  }
});

test("fresh and reopened warm workers keep expensive SDK calls out of Send", async (t) => {
  const sdkPackage = new URL("../package.json", import.meta.resolve("@microsoft/copilot-sdk"));
  assert.equal(
    JSON.parse(await readFile(sdkPackage, "utf8")).version,
    "2.0.4",
    "Qualify the new SDK's first-turn preparation before updating this version pin.",
  );
  const model = "gpt-6-luna";
  const prep = ["session.model.list", "session.mcp.list", "session.tools.initializeAndValidate"];
  for (const resume of [false, true]) {
    await t.test(resume ? "reopened" : "fresh", async (subtest) => {
      const directory = await mkdtemp(join(tmpdir(), "native-warm-send-"));
      subtest.after(() => rm(directory, { recursive: true, force: true }));
      const [sessionId, turnId, clientTurnId, messageId] = Array.from({ length: 4 }, randomUUID);
      let clock = 0;
      subtest.mock.method(performance, "now", () => clock);
      const calls = [];
      const stages = prep.map(() => ({
        started: Promise.withResolvers(),
        finish: Promise.withResolvers(),
      }));
      let githubMcpReady = false;
      let githubToolsReady = false;
      let committed = false;
      const emitAnswer = () => {
        // oxlint-disable-next-line eslint/no-underscore-dangle -- Emit through the SDK's event transport boundary.
        session._dispatchEvent({
          type: "assistant.message_delta",
          data: { messageId, deltaContent: "PONG" },
        });
        const reply = { type: "assistant.message", data: { messageId, content: "PONG" } };
        // oxlint-disable-next-line eslint/no-underscore-dangle -- Emit through the SDK's event transport boundary.
        session._dispatchEvent(reply);
        return reply;
      };
      const session = new CopilotSession(sessionId, {
        async sendRequest(method, params) {
          calls.push({ method, at: clock });
          const stage = prep.indexOf(method);
          if (stage !== -1) {
            stages[stage].started.resolve();
            await stages[stage].finish.promise;
          }
          switch (method) {
            case "session.mcp.startServer":
              assert.equal(params.serverName, "alcove_browser");
              return {};
            case "session.model.list":
              return { list: [{ id: model }] };
            case "session.mcp.list":
              githubMcpReady = true;
              return { servers: [{ name: "github-mcp-server", status: "connected" }] };
            case "session.tools.initializeAndValidate":
              githubToolsReady = true;
              return {};
            case "session.tools.getCurrentMetadata":
              assert.ok(githubMcpReady && githubToolsReady);
              return {
                tools: [
                  {
                    name: "web_search",
                    mcpServerName: "github-mcp-server",
                    mcpToolName: "web_search",
                    deferLoading: false,
                  },
                ],
              };
            case "session.model.switchTo":
              return { modelId: params.modelId };
            case "session.tools.set":
              return {};
            case "session.sendMessages":
              assert.ok(githubMcpReady, "Warm Send must not initialize GitHub MCP.");
              assert.equal(params.clientTurnId, clientTurnId);
              if (params.messages.length) {
                assert.equal(params.maxToolTurns, 0);
              } else {
                assert.ok(committed, "Inference must wait for the host's journal commit.");
                emitAnswer();
              }
              return { messageIds: [messageId] };
            case "session.sendAndWait":
              assert.ok(githubMcpReady, "Warm Send must not initialize GitHub MCP.");
              return { response: emitAnswer(), aborted: false };
            case "session.metadata.getContextAttribution":
              return {};
            default:
              assert.fail(`Unexpected SDK request: ${method}`);
          }
        },
      });
      subtest.mock.method(CopilotClient.prototype, "start", async () => {});
      subtest.mock.method(CopilotClient.prototype, "stop", async () => {});
      subtest.mock.method(session, "disconnect", async () => {});
      subtest.mock.getter(CopilotClient.prototype, "rpc", () => ({
        sessions: {
          async save({ sessionId: saved }) {
            assert.equal(saved, sessionId);
            calls.push({ method: "sessions.save", at: clock });
          },
        },
      }));
      const create = subtest.mock.method(
        CopilotClient.prototype,
        "createSession",
        async (config) => {
          assert.equal(resume, false);
          assert.equal(config.sessionId, sessionId);
          return session;
        },
      );
      const reopen = subtest.mock.method(
        CopilotClient.prototype,
        "resumeSession",
        async (id, config) => {
          assert.equal(resume, true);
          assert.equal(id, sessionId);
          assert.equal(config.configDirectory, directory);
          return session;
        },
      );
      const { send, receive, worker, disconnect } = await nativeSocketFixture(subtest, {
        retainedState: { directory, resume, journal: true },
      });
      let turnFinished = false;
      try {
        const readiness = receive();
        send({
          type: "open",
          sessionId,
          model,
          github: { kind: "member-oauth", token: "gho_syntheticfixture" },
          sparky: null,
          prepareSdk: true,
        });
        await stages[0].started.promise;
        assert.deepEqual(
          calls,
          ["session.mcp.startServer", ...(resume ? prep : prep.slice(0, 2))].map((method) => ({
            method,
            at: 0,
          })),
          "A reopened worker must start validating tools while MCP authentication is pending.",
        );
        if (resume) {
          clock = 500;
          stages[2].finish.resolve();
          stages[1].finish.resolve();
        } else {
          clock = 500;
          stages[1].finish.resolve();
          await stages[2].started.promise;
          clock = 600;
          stages[2].finish.resolve();
        }
        stages[0].finish.resolve();
        const ready = await readiness;
        assert.equal(ready.prepareSdk, true);
        assert.equal(ready.openTiming?.guestOpenMs, resume ? 500 : 600);
        assert.equal(ready.openTiming?.modelCatalogMs, resume ? 500 : 600);
        assert.equal(ready.openTiming?.githubMcpMs, 500);
        assert.equal(ready.openTiming?.githubToolsMs, resume ? 500 : 100);
        const config = resume
          ? reopen.mock.calls[0].arguments[1]
          : create.mock.calls[0].arguments[0];
        assert.equal(config.mcp.disabledServers, undefined);
        assert.deepEqual(config.github.mcp, { additionalToolsets: ["web_search"] });
        assert.ok(config.tools.availableTools.includes("web_search"));
        if (resume) {
          assert.ok(calls.some(({ method }) => method === "session.tools.getCurrentMetadata"));
        }

        const sentAt = clock;
        const sdkCallsAtSend = calls.length;
        send({
          type: "turn",
          turnId,
          clientTurnId,
          ...(!resume && { commitFirstMessage: true }),
          model: resume ? "claude-haiku-5.5" : model,
          prompt: "Reply PONG.",
          tools: [],
        });
        if (!resume) {
          const saved = await receive();
          assert.equal(saved.type, "firstMessageSaved");
          assert.equal(saved.messageId, messageId);
          committed = true;
          send({ type: "firstMessageCommitted", turnId, messageId });
        }
        const delta = await receive();
        assert.equal(delta.type, "delta");
        assert.equal(delta.text, "PONG");
        assert.ok(clock - sentAt < 100, "Warm Send spent simulated time in SDK preparation.");
        const complete = await receive();
        assert.equal(complete.type, "complete");
        turnFinished = true;
        assert.equal(complete.text, "PONG");
        const sendCalls = calls.slice(sdkCallsAtSend).map(({ method }) => method);
        assert.deepEqual(
          sendCalls.filter(
            (method) =>
              ![
                "session.tools.getCurrentMetadata",
                "session.metadata.getContextAttribution",
              ].includes(method),
          ),
          resume
            ? ["session.model.switchTo", "session.tools.set", "session.sendAndWait"]
            : [
                "session.tools.set",
                "session.sendMessages",
                "sessions.save",
                "session.sendMessages",
              ],
        );
      } finally {
        for (const { finish } of stages) {
          finish.resolve();
        }
        if (turnFinished) {
          send({ type: "close" });
          await worker;
        } else {
          disconnect();
          await worker.catch(() => {});
        }
      }
    });
  }
});

test("prepared Sparky verifies its registered model without calling the provider", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-sparky-prepare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const session = await createNativeCopilotSession({
    directory,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "sparky/fixture",
    github: null,
    sparky: { model: "fixture", baseUrl: "http://127.0.0.1:9/v1", key: "fixture" },
    signal: t.signal,
    prepareSdk: true,
  });
  await session.close();
});

test("native provider exceptions reach the bound turn without exposing credentials or permitting replay", async (t) => {
  const model = "claude-haiku-5.5";
  const token = "github_pat_synthetic_fixture_token";
  for (const [reason, status, code, errorType, expectedCode = code] of [
    ["http_error", 400, "unrecognized_provider_error", "query"],
    ["model_unavailable", 400, "unsupported_parameter", "query"],
    ["sdk_error", null, undefined, "query", "query"],
    ["sdk_error", null, undefined, "private-fixture-category", ""],
  ]) {
    await t.test(`${reason}: ${code ?? errorType}`, async (subtest) => {
      subtest.mock.method(CopilotClient.prototype, "start", async () => {});
      subtest.mock.method(CopilotClient.prototype, "stop", async () => {});
      const error = Object.assign(
        new TypeError(`Provider refused. Bearer ${token} ${"é".repeat(900)}`),
        {
          code: -32603,
          data: { errorType, statusCode: status, providerErrorCode: code },
        },
      );
      subtest.mock.method(CopilotClient.prototype, "createSession", async () => ({
        rpc: { mcp: browserDiscoveryRpc },
        setTools: async () => {},
        on: () => () => {},
        sendAndWait: async () => {
          throw error;
        },
      }));
      const { send, receive, worker } = await nativeSocketFixture(subtest);
      send({
        type: "open",
        sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
        model,
        github: { kind: "delegated-copilot", token },
        sparky: null,
      });
      assert.equal((await receive()).type, "ready");
      send({ type: "turn", model, turnId: "failure-turn", prompt: "Hello.", tools: [] });
      const { diagnostic, ...frame } = withoutSdkTurnOrder(await receive());
      assert.deepEqual(frame, {
        type: "requestFailed",
        turnId: "failure-turn",
        reason,
        status,
        replaySafe: false,
      });
      assert.equal(diagnostic.name, "TypeError");
      assert.equal(diagnostic.code, expectedCode);
      assert.match(diagnostic.message, /^Provider refused\. \[redacted\]/u);
      assert.ok(Buffer.byteLength(diagnostic.message) <= 800);
      assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic_fixture_token/u);
      send({ type: "close" });
      await worker;
    });
  }
});

test("native failure preserves narration then settled tools without assistant text", (t) =>
  checkNativeSettledToolsWithoutReply(t, { model: "claude-haiku-5.5", retained: false }));

test("a native Luna automation finishes after settled tool work without replay", (t) =>
  checkNativeSettledToolsWithoutReply(t, {
    model: "gpt-6-luna",
    retained: true,
    automation: true,
  }));

test("a native Haiku chat finishes after settled tool work without replay", (t) =>
  checkNativeSettledToolsWithoutReply(t, { model: "claude-haiku-5.5", retained: true }));

test("a native Luna chat finishes after an empty reply without sending twice", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-luna-chat-continuation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = "gpt-6-luna";
  const github = { kind: "delegated-copilot", token: "github_pat_synthetic_fixture_token" };
  const turnId = randomUUID();
  const answer = "The message was sent.";
  const call = { name: "sessions_send", arguments: { text: "Synthetic post." } };
  const requests = await captureCopilotRequests(t, (index) => (index === 2 ? "" : answer), [
    call,
    null,
    { ...call, force: true },
  ]);
  const { send, receive, worker, disconnect } = await nativeSocketFixture(t, {
    retainedState: { directory, resume: false, journal: true },
  });
  void worker.catch(() => {});
  try {
    send({ type: "open", sessionId: randomUUID(), model, github, sparky: null });
    assert.equal((await receive()).type, "ready");
    send({
      type: "turn",
      turnId,
      clientTurnId: randomUUID(),
      model,
      prompt: "Send the synthetic post and confirm.",
      tools: [{ name: call.name, description: "Send a post.", parameters: { type: "object" } }],
    });
    let sent = 0;
    let continued = false;
    for (;;) {
      const event = await receive();
      assert.notEqual(event.type, "requestFailed", JSON.stringify(event));
      if (event.type === "tool") {
        assert.equal(event.name, call.name);
        sent++;
        send({ type: "toolResult", turnId, callId: event.callId, text: "Synthetic post sent." });
      } else if (event.type === "continuationReady") {
        continued = true;
        send({ type: "continueSettledTurn", turnId, selection: { model, github } });
      } else if (event.type === "complete") {
        assert.equal(event.text, answer);
        break;
      }
    }
    assert.equal(sent, 1);
    assert.ok(continued);
    assert.equal(requests.length, 4);
    assert.match(JSON.stringify(requests[2].input), /Synthetic post sent/u);
    assert.ok(!requests[2].tools?.some(({ name }) => name === call.name));
  } finally {
    disconnect();
    await worker.catch(() => {});
  }
});

async function checkNativeSettledToolsWithoutReply(t, { model, retained, automation = false }) {
  const github = { kind: "delegated-copilot", token: "github_pat_synthetic_fixture_token" };
  const clientTurnId = retained ? randomUUID() : undefined;
  const directory = await mkdtemp(join(tmpdir(), "native-luna-finish-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const finalReply = {
    type: "assistant.message",
    id: randomUUID(),
    data: { apiCallId: "fallback", content: "The messages check is complete." },
  };
  let emit;
  let preTool;
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const setTools = t.mock.fn(async () => {});
  const updateOptions = t.mock.fn(async () => {});
  const sendMessages = t.mock.fn(async () => {
    assert.equal(preTool({ toolName: "load_plugin" }).permissionDecision, "deny");
    if (automation) {
      assert.equal(preTool({ toolName: "automation_state" }).permissionDecision, "deny");
    }
    emit({
      type: "assistant.message",
      data: { apiCallId: "fallback", content: "I found the saved result." },
    });
    emit(finalReply);
    emit({ type: "subagent.started", data: { toolCallId: "fixture-private-call-id" } });
  });
  const sendAndWait = t.mock.fn(async () => {
    const narration = {
      type: "assistant.message",
      data: { content: "Synthetic Messages page read. Per-item lookups for this page:" },
    };
    emit(narration);
    emit({
      type: "tool.execution_start",
      data: { toolCallId: "fixture-private-call-id", toolName: "fixture_tool" },
    });
    emit({
      type: "tool.execution_complete",
      data: { toolCallId: "fixture-private-call-id", success: true },
    });
    return narration;
  });
  t.mock.method(CopilotClient.prototype, "createSession", async (config) => {
    preTool = config.hooks.onPreToolUse;
    return {
      setTools,
      disconnect: async () => {},
      on(listener) {
        emit = listener;
        return () => {};
      },
      sendAndWait,
      rpc: {
        metadata: { activity: async () => ({ hasActiveWork: false }) },
        options: { update: updateOptions },
        sendMessages,
      },
    };
  });
  const { send, receive, worker, disconnect } = await nativeSocketFixture(
    t,
    retained ? { retainedState: { directory, resume: false, journal: true } } : undefined,
  );
  try {
    send({
      type: "open",
      sessionId: randomUUID(),
      model,
      github,
      sparky: null,
    });
    assert.equal((await receive()).type, "ready");
    const turnId = "ordered-failure";
    send({
      type: "turn",
      model,
      turnId,
      prompt: "Hello.",
      tools: automation
        ? [
            {
              name: "automation_state",
              description: "Read saved progress markers.",
              parameters: { type: "object" },
            },
          ]
        : [],
      clientTurnId,
    });
    let frame;
    let workNote;
    do {
      frame = await receive();
      if (frame.type === "narration") {
        assert.equal(workNote, undefined);
        workNote = frame.text;
      } else if (frame.type === "continuationReady") {
        assert.ok(retained);
        send({
          type: "continueSettledTurn",
          turnId,
          selection: { model, github },
        });
      } else {
        assert.ok(["activity", "requestFailed", "complete"].includes(frame.type), frame.type);
      }
    } while (frame.type !== "requestFailed" && frame.type !== "complete");
    assert.equal(workNote, "Synthetic Messages page read. Per-item lookups for this page:");
    if (retained) {
      assert.equal(frame.type, "complete", JSON.stringify(frame));
      assert.equal(frame.text, `I found the saved result.\n\n${finalReply.data.content}`);
      assert.equal(frame.continuationReplyEventId, finalReply.id);
      assert.equal(frame.sdkTurnOrder?.[1].events.at(-1).kind, "final");
      assert.equal(sendAndWait.mock.callCount(), 1);
      assert.deepEqual(
        sendMessages.mock.calls.map(({ arguments: args }) => args),
        [[{ messages: [], clientTurnId, wait: true }]],
      );
      assert.equal(setTools.mock.callCount(), 2);
      assert.deepEqual(
        setTools.mock.calls[0].arguments[0].map(({ name }) => name),
        automation ? ["load_plugin", "automation_state"] : ["load_plugin"],
      );
      assert.deepEqual(setTools.mock.calls.at(-1).arguments, [[]]);
      assert.deepEqual(updateOptions.mock.calls.at(-1).arguments, [
        { tools: { availableTools: [] } },
      ]);
    } else {
      assert.equal(frame.reason, "no_response");
      assert.equal(frame.sdkTurnOrder?.length, 1);
      assert.equal(sendMessages.mock.callCount(), 0);
    }
    const [order] = frame.sdkTurnOrder;
    assert.equal(order.truncated, false);
    assert.deepEqual(
      order.events.map(({ kind, tool }) => ({ kind, tool })),
      [
        { kind: "narration", tool: undefined },
        { kind: "tool-start", tool: 1 },
        { kind: "tool-settle", tool: 1 },
        { kind: "no-final", tool: undefined },
      ],
    );
    assert.ok(
      order.events.every(
        ({ elapsedMs }, index, events) =>
          Number.isSafeInteger(elapsedMs) && elapsedMs >= (events[index - 1]?.elapsedMs ?? 0),
      ),
    );
    assert.doesNotMatch(JSON.stringify(frame.sdkTurnOrder), /Messages|fixture-private-call-id/u);
  } finally {
    disconnect();
    await worker.catch(() => {});
  }
}

async function checkNativeToolCatalog(t, provider) {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const tools = Array.from({ length: 48 }, (_, index) => ({
    name:
      [
        "notification_decision",
        "sessions_send",
        "automation_complete",
        "next_check",
        "automation_state",
      ][index] ?? `catalog_tool_${index}`,
    description: "Synthetic host tool.",
    parameters: { type: "object", additionalProperties: false },
  }));
  let registered;
  let emit;
  const createSession = t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { mcp: browserDiscoveryRpc },
    setTools: async (definitions) => {
      registered = definitions;
    },
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      emit({
        type: "assistant.reasoning_delta",
        data: { deltaContent: "Checking the host catalog." },
      });
      const result = await registered.at(-1).handler({}, { toolCallId: "last-call" });
      return { data: { content: result.textResultForLlm } };
    },
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { send, receive, worker } = await nativeSocketFixture(t);
  const stopped = worker.then(
    () => null,
    (error) => error,
  );
  const receiveWhileRunning = () =>
    Promise.race([
      receive(),
      stopped.then((error) => {
        throw error ?? new Error("Native worker closed before the turn completed.");
      }),
    ]);
  const isSparky = provider === "sparky";
  const model = isSparky ? "sparky/fixture" : "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: isSparky ? { model: "fixture" } : null,
  });
  assert.equal((await receiveWhileRunning()).type, "ready");
  const config = createSession.mock.calls[0].arguments[0];
  // web_search is the SDK's built-in GitHub MCP tool, for Copilot and Sparky sessions alike.
  assert.equal(config.github.token, "github_pat_synthetic_not_a_token");
  assert.deepEqual(config.github.mcp, { additionalToolsets: ["web_search"] });
  assert.deepEqual(Object.keys(config.mcp.servers), ["alcove_browser"]);
  assert.ok(config.tools.availableTools.includes("web_search"));
  assert.deepEqual(
    config.tools.availableTools.filter((name) => name.startsWith("mcp:github")),
    [],
  );
  assert.ok(!config.tools.availableTools.includes("mcp:*"));
  assert.equal(config.github.capi.enabled, !isSparky);
  assert.deepEqual(
    config.inference?.models?.map(({ id, provider: modelProvider }) => ({
      id,
      provider: modelProvider,
    })),
    isSparky ? [{ id: "fixture", provider }] : undefined,
  );
  for (const streamReasoning of [undefined, true]) {
    const turnId = streamReasoning ? "catalog-thinking" : "catalog-turn";
    send({
      type: "turn",
      model,
      turnId,
      streamReasoning,
      prompt: "Call the final host tool.",
      tools,
    });
    if (streamReasoning) {
      assert.deepEqual(await receiveWhileRunning(), {
        type: "reasoning",
        turnId,
        text: "Checking the host catalog.",
      });
    }
    assert.deepEqual(await receiveWhileRunning(), {
      type: "tool",
      turnId,
      name: tools.at(-1).name,
      callId: "last-call",
      arguments: {},
    });
    assert.deepEqual(
      registered
        .filter(({ name }) => name !== "load_plugin" && !name.startsWith("alcove_browser-"))
        .map(({ name }) => name),
      tools.map(({ name }) => name),
    );
    assert.ok(registered.every(({ defer }) => defer === undefined));
    send({ type: "toolResult", turnId, callId: "last-call", text: "Tool replied." });
    assert.deepEqual(withoutSdkTurnOrder(await receiveWhileRunning()), {
      type: "complete",
      turnId,
      text: "Tool replied.",
    });
  }
  if (isSparky) {
    send({
      type: "turn",
      model: "claude-haiku-5.5",
      turnId: "wrong-model",
      prompt: "Answer briefly.",
      tools,
    });
    const refusal = await receiveWhileRunning();
    assert.equal(refusal.type, "requestFailed");
    assert.equal(refusal.replaySafe, false);
    assert.match(refusal.diagnostic.message, /cannot select a GitHub Copilot model/u);
  }
  send({ type: "close" });
  await worker;
}

for (const provider of ["github-copilot", "sparky"]) {
  test(`native ${provider} turns register the host catalog with GitHub MCP web_search`, (t) =>
    checkNativeToolCatalog(t, provider));
}

test("native automation writes preserve fitting JSON and refuse oversized frames without ending the turn", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const name = "automation_state";
  const model = "claude-haiku-5.5";
  const turnId = "automation-method-turn";
  const howToCheck = "a".repeat(16_384);
  const tooLarge = "\u0800".repeat(16_384);
  let method;
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    rpc: { mcp: browserDiscoveryRpc },
    setTools: async (definitions) => {
      method = definitions.find((tool) => tool.name === name).handler;
    },
    on: () => () => {},
    sendAndWait: async () => {
      const invoke = (args, toolCallId) =>
        method(args, { toolCallId, signal: new AbortController().signal });
      assert.equal(
        (await invoke({ howToCheck, notes: "Synthetic reading saved." }, "method"))
          .textResultForLlm,
        "host result",
      );
      for (const [field, args] of [
        ["howToCheck", { howToCheck: tooLarge }],
        ["notes", { notes: tooLarge }],
      ]) {
        const rejected = JSON.parse((await invoke(args, field)).textResultForLlm);
        assert.equal(rejected.status, "invalid");
        assert.equal(rejected.field, field);
        assert.ok(rejected.bytes > rejected.limit);
        assert.match(rejected.message, /Nothing was changed/u);
      }
      return { data: { content: "The turn continued." } };
    },
  }));
  const { send, receive, worker, disconnect } = await nativeSocketFixture(t);
  try {
    send({
      type: "open",
      sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
      model,
      github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
      sparky: null,
    });
    assert.equal((await receive()).type, "ready");
    send({
      type: "turn",
      model,
      turnId,
      prompt: "Update the automation method.",
      tools: [{ name, description: "Update the method.", parameters: { type: "object" } }],
    });
    const event = await receive();
    assert.equal(event.type, "tool");
    assert.equal(event.name, name);
    assert.equal(event.callId, "method");
    assert.deepEqual(event.arguments, { howToCheck, notes: "Synthetic reading saved." });
    send({ type: "toolResult", turnId, callId: event.callId, text: "host result" });
    assert.deepEqual(withoutSdkTurnOrder(await receive()), {
      type: "complete",
      turnId,
      text: "The turn continued.",
    });
    send({ type: "close" });
    await worker;
  } finally {
    disconnect();
    await worker.catch(() => {});
  }
});

test("a scheduled run searches, fetches, updates a topic and saves its result", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const finalText = "Saved the synthetic research update.";
  let registered;
  let emit;
  const malformedArguments = '{"action":"synthetic-private-\u00e9';
  const parserMessage = "Unterminated string in JSON at position 29 (line 1 column 30)";
  const sdkResearchFailures = [
    [
      "research-unavailable",
      { error: { code: "failure", message: "Tool 'research_topics_removed' does not exist." } },
      { errorClass: "other", reason: "unavailable" },
      "research_topics_removed",
    ],
    [
      "research-validation",
      {
        error: { code: "failure", message: parserMessage },
        result: {
          content: `The arguments for the tool call 'research_topics' were not valid JSON. The arguments have been cleared. Arguments: ${malformedArguments}. JSON parse error: ${parserMessage}`,
        },
        toolTelemetry: { properties: { wasSyntaxError: "true" } },
      },
      {
        errorClass: "other",
        reason: "invalid_arguments",
        argumentIssue: {
          kind: "malformed_json",
          reportedBytes: Buffer.byteLength(malformedArguments),
          finishReason: "length",
        },
      },
    ],
    [
      "research-empty",
      { error: { code: "failure", message: "Missing required arguments: action" } },
      {
        errorClass: "other",
        reason: "invalid_arguments",
        field: "action",
        argumentIssue: { kind: "empty_object", finishReason: "tool_calls" },
      },
    ],
    [
      "research-opaque",
      { error: { code: "synthetic-private-code", message: "Tool execution failed" } },
      { errorClass: "other", reason: "exception" },
    ],
    [
      "view-missing",
      {
        error: { code: "failure", message: "Path does not exist" },
        result: {
          content: "Path /synthetic-private/file does not exist. Please provide a valid path.",
        },
      },
      { errorClass: "other", reason: "path_not_found" },
      "view",
    ],
    ...[
      ["Path does not exist or cannot be accessed: /synthetic-private/file", "path_not_found"],
      ["File too large", "result_too_large"],
      ["Directory listing too large", "result_too_large"],
      ["view_range out of bounds", "invalid_arguments"],
    ].map(([message, reason], index) => [
      `view-refused-${index}`,
      { error: { code: "failure", message } },
      { errorClass: "other", reason },
      "view",
    ]),
    ...[
      ["create", "Parent directory does not exist", "path_not_found"],
      ["create", "Path already exists", "invalid_arguments"],
      ["edit", "No match found", "invalid_arguments"],
      [
        "edit",
        "Unhandled error: Error: ENOENT: no such file or directory, open '/synthetic-private/file'",
        "path_not_found",
      ],
      [
        "bash",
        "No command provided. Please supply a valid command to execute.",
        "invalid_arguments",
      ],
      ["web_fetch", "Invalid URL", "invalid_arguments"],
    ].map(([name, message, reason], index) => [
      `builtin-refused-${index}`,
      { error: { code: "failure", message } },
      { errorClass: "other", reason },
      name,
    ]),
    ...["grep", "rg"].map((name) => [
      `${name}-missing`,
      { error: { code: "failure", message: "Search paths do not exist: /synthetic-private/file" } },
      { errorClass: "other", reason: "path_not_found" },
      name,
    ]),
  ];
  const sdkTool = (callId, toolName, args, completion) => {
    emit({
      type: "tool.execution_start",
      data: { toolCallId: callId, toolName, arguments: args, ...completion.start },
    });
    emit({ type: "tool.execution_complete", data: { toolCallId: callId, ...completion.done } });
  };
  const hostTool = (name, args, toolCallId) =>
    registered.find((tool) => tool.name === name).handler(args, { toolCallId });
  const createSession = t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async (definitions) => {
      registered = definitions;
    },
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async () => {
      sdkTool(
        "search-call",
        "web_search",
        { query: "synthetic topic news" },
        {
          start: { mcpServerName: "github-mcp-server" },
          done: {
            success: true,
            result: {
              content: "One synthetic result.",
              citableSources: [{ url: "https://example.test/search-result" }],
            },
          },
        },
      );
      sdkTool(
        "fetch-call",
        "web_fetch",
        { url: "https://example.test/search-result" },
        {
          start: {},
          done: {
            success: true,
            result: { content: "Synthetic page body." },
            toolTelemetry: { metrics: { httpStatusCode: 200 } },
          },
        },
      );
      for (const [callId, failure, , name = "research_topics"] of sdkResearchFailures) {
        emit({
          type: "assistant.usage",
          data: {
            apiCallId: callId,
            finishReason: callId === "research-validation" ? "length" : "tool_calls",
          },
        });
        emit({
          type: "assistant.message",
          data: {
            apiCallId: callId,
            content: "",
            toolRequests: [{ toolCallId: callId, name, arguments: {} }],
          },
        });
        sdkTool(
          callId,
          name,
          {},
          {
            start: {},
            done: { success: false, ...failure },
          },
        );
      }
      const rejectedPluginArgs = { name: "synthetic-private-plugin" };
      const rejectedPlugin = await hostTool("load_plugin", rejectedPluginArgs, "plugin-refused");
      assert.equal(rejectedPlugin.resultType, "failure");
      sdkTool("plugin-refused", "load_plugin", rejectedPluginArgs, {
        start: {},
        done: { success: false, error: { code: "failure", message: rejectedPlugin.error } },
      });
      const lookupArguments = { action: "lookup", queries: ["synthetic"] };
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "lookup",
          toolName: "research_topics",
          arguments: lookupArguments,
        },
      });
      const outcome = await hostTool("research_topics", lookupArguments, "lookup");
      assert.equal(outcome.resultType, "success", "The host owns application-level refusals.");
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "lookup",
          success: true,
          result: { content: outcome.textResultForLlm },
        },
      });
      await hostTool("research_topics", { action: "update", id: "synthetic" }, "update");
      await hostTool("automation_complete", { result: finalText }, "complete");
      emit({ type: "assistant.message", data: { content: finalText } });
      return { data: { content: finalText } };
    },
  }));
  const { send, receive, worker } = await nativeSocketFixture(t);
  send({
    type: "open",
    sessionId: randomUUID(),
    model: "claude-haiku-5.5",
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const config = createSession.mock.calls[0].arguments[0];
  assert.deepEqual(config.github.mcp, { additionalToolsets: ["web_search"] });
  for (const name of ["web_search", "builtin:web_fetch"]) {
    assert.ok(config.tools.availableTools.includes(name), `The run lacks ${name}.`);
  }
  const runTools = ["research_topics", "automation_complete", "automation_state", "next_check"];
  send({
    type: "turn",
    model: "claude-haiku-5.5",
    turnId: "scheduled-run",
    prompt: "Run the synthetic research automation.",
    tools: runTools.map((name) => ({
      name,
      description: `Synthetic ${name}.`,
      parameters: {
        type: "object",
        ...(name === "research_topics" && {
          properties: { action: { type: "string" } },
          required: ["action"],
        }),
      },
    })),
  });
  const activity = [];
  const hostCalls = [];
  let sources;
  let frame = await receive();
  while (frame.type !== "complete") {
    assert.notEqual(frame.type, "requestFailed", JSON.stringify(frame));
    if (frame.type === "activity" && frame.status !== "running") {
      activity.push([frame.callId, frame.name, frame.status, frame.toolFailure]);
      assert.doesNotMatch(JSON.stringify({ ...frame, details: undefined }), /synthetic-private/u);
    } else if (frame.type === "tool") {
      hostCalls.push([frame.name, frame.arguments]);
      send({
        type: "toolResult",
        turnId: "scheduled-run",
        callId: frame.callId,
        text: frame.callId === "lookup" ? "Failed: synthetic-private-host-refusal" : "Done.",
      });
    } else if (frame.type === "sources") {
      ({ sources } = frame);
    }
    frame = await receive();
  }
  assert.equal(frame.text, finalText);
  assert.deepEqual(activity, [
    ["search-call", "web_search", "done", undefined],
    ["fetch-call", "web_fetch", "done", undefined],
    ...sdkResearchFailures.map(([callId, , failure, name = "research_topics"]) => [
      callId,
      name,
      "failed",
      failure,
    ]),
    [
      "plugin-refused",
      "load_plugin",
      "failed",
      { errorClass: "other", reason: "invalid_arguments", field: "name" },
    ],
    ["lookup", "research_topics", "done", undefined],
  ]);
  assert.deepEqual(hostCalls, [
    ["research_topics", { action: "lookup", queries: ["synthetic"] }],
    ["research_topics", { action: "update", id: "synthetic" }],
    ["automation_complete", { result: finalText }],
  ]);
  assert.deepEqual(sources, ["https://example.test/search-result"]);
  for (const name of runTools) {
    assert.ok(
      registered.some((tool) => tool.name === name && tool.defer === undefined),
      name,
    );
  }
  send({ type: "close" });
  await worker;
});

test("native Seats endpoint holds parallel searches past the relay cap instead of refusing them", async (t) => {
  const signal = AbortSignal.timeout(10_000);
  const turn = { id: "fan-out-turn", seatsAero: true, acceptingTools: true };
  const published = [];
  let publishedSignal = Promise.withResolvers();
  const { openNativeSeatsEndpoint } = await import("./copilot-native-seats.mjs");
  const endpoint = await openNativeSeatsEndpoint({
    getTurn: () => turn,
    signal,
    async publish(frame) {
      published.push(frame);
      publishedSignal.resolve();
    },
  });
  t.after(() => endpoint.close());
  const until = async (count) => {
    while (published.length < count) {
      await publishedSignal.promise;
      publishedSignal = Promise.withResolvers();
    }
  };
  const answer = async (frame) => {
    await endpoint.accept({ ...frame, phase: "status", status: 200 });
    await endpoint.accept({ ...frame, phase: "end" });
  };
  const search = (id) =>
    fetch(endpoint.config.url, {
      method: "POST",
      headers: endpoint.config.headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id }),
      signal,
    });
  const responses = Array.from({ length: 8 }, (_, id) => search(id));
  await until(8);
  responses.push(search(8), search(9));
  // Production refused the extra searches with HTTP 429 within about 50 ms.
  assert.equal(await Promise.race([responses[8], delay(250, "held")]), "held");
  assert.equal(published.length, 8);
  await answer(published[0]);
  await until(9);
  await answer(published[1]);
  await until(10);
  await Promise.all(published.slice(2).map(answer));
  assert.deepEqual(
    (await Promise.all(responses)).map(({ status }) => status),
    Array(10).fill(200),
  );
});

test("native SDK loads bundled skills and their tools on demand", async (t) => {
  const shoppingSkill = await readFile(
    new URL("./shopping/skills/shopping/SKILL.md", import.meta.url),
    "utf8",
  );
  const rejectedSkillReplies = [];
  const root = await mkdtemp(join(tmpdir(), "native-seats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(30_000);
  const turn = { id: "owner-turn", seatsAero: true, acceptingTools: true };
  const availability = "JFK–LHR: 2 fixture award seats";
  const awardRows = {
    flights: [
      { origin: "JFK", destination: "LHR", miles_price: 60_000, remaining_seats: 2 },
      { origin: "JFK", destination: "LHR", miles_price: 45_000 },
    ],
  };
  const calls = [];
  const timings = [];
  let modelPluginLoads = 0;
  let searchTool = "get_flights";
  let providerReady = true;
  const search = {
    origins: ["JFK"],
    destinations: ["LHR"],
    start_date: "2027-01-15",
    end_date: "2027-01-15",
    cabin: "business",
  };
  const { openNativeSeatsEndpoint } = await import("./copilot-native-seats.mjs");
  const endpoint = await openNativeSeatsEndpoint({
    getTurn: () => turn,
    signal,
    async publish(frame) {
      const rpc = frame.body ? JSON.parse(frame.body) : {};
      calls.push({
        method: rpc.method ?? frame.method,
        name: rpc.params?.name,
        args: rpc.params?.arguments,
      });
      if (!providerReady) {
        await endpoint.accept({ ...frame, status: 503 });
        return;
      }
      const result =
        rpc.method === "initialize"
          ? {
              protocolVersion: rpc.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1.0.0" },
            }
          : rpc.method === "tools/list"
            ? {
                tools: [
                  {
                    name: searchTool,
                    description: "Search fixture business awards.",
                    inputSchema: {
                      type: "object",
                      properties: { origins: { type: "array", items: { type: "string" } } },
                      required: ["origins"],
                    },
                  },
                ],
              }
            : { content: [{ type: "text", text: availability }], structuredContent: awardRows };
      await endpoint.accept({
        ...frame,
        phase: "status",
        status: rpc.id === undefined ? 202 : 200,
        ...(rpc.id !== undefined && { contentType: "application/json" }),
      });
      if (rpc.id !== undefined) {
        await endpoint.accept({
          ...frame,
          phase: "data",
          data: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })).toString(
            "base64",
          ),
        });
      }
      await endpoint.accept({ ...frame, phase: "end" });
    },
  });
  t.after(() => endpoint.close());
  const catalogs = [];
  const prompts = [];
  let rereadCatalogCalls;
  let checkedCompactedRequest = false;
  let compactionCalls = 0;
  const model = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) {
      parts.push(part);
    }
    const input = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (input.stream !== true) {
      compactionCalls++;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          id: "compaction-fixture",
          object: "chat.completion",
          created: 1,
          model: "fixture",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Synthetic compacted history." },
              finish_reason: "stop",
            },
          ],
        }),
      );
      return;
    }
    const tools = input.tools?.map(({ function: tool }) => tool) ?? [];
    catalogs.push(tools);
    prompts.push(input.messages);
    const seats = tools.find(({ name }) => name === `seats-aero-${searchTool}`);
    const loader = tools.find(({ name }) => name === "load_plugin");
    const userAt = input.messages.findLastIndex(
      ({ role, content }) => role === "user" && !String(content).startsWith("<system_reminder>"),
    );
    const result = input.messages.slice(userAt + 1).findLast(({ role }) => role === "tool");
    const userText = JSON.stringify(input.messages[userAt]?.content);
    const sharedIds = new Set(
      Array.from(
        (loader?.description ?? "").matchAll(/(?:\n|; )([\w-]+\/[\w-]+): /gu),
        ([, id]) => id,
      ),
    );
    const catalogId = (id) => {
      assert.ok(sharedIds.has(id), `Missing catalog entry ${id}`);
      return id;
    };
    const automation = userText.includes("notify me on each run with the top deals");
    const toolResult = JSON.stringify(result?.content);
    const seesAwardSkill = toolResult?.includes("# Award flights and points");
    let next;
    let args;
    if (automation) {
      if (toolResult?.includes("## Write the instructions for the run")) {
        assert.match(toolResult, /goal and filters forward from the preceding conversation/u);
        assert.match(toolResult, /“Notify me on each run” is a complete notification rule/u);
        assert.match(toolResult, /Omit `model` unless the member/u);
        assert.doesNotMatch(toolResult, /```html/u);
        next = tools.find(({ name }) => name === "automations_propose");
        assert.ok(next, "Reading the skill must preserve the review-card tool.");
        args = { name: "Top award deals" };
      } else if (!result) {
        for (const name of [
          "load_plugin",
          "automations_list",
          "automations_read",
          "automations_propose",
        ]) {
          assert.ok(
            tools.some((tool) => tool.name === name),
            `${name} missing from first request`,
          );
        }
        assert.doesNotMatch(userText, /## Additional plugins/u);
        next = loader;
        args = { name: catalogId("automations/automations") };
      }
    } else if (userText.includes("Attempt authoring in a scheduled run")) {
      assert.ok(tools.some(({ name }) => name === "automation_state"));
      assert.ok(!tools.some(({ name }) => name.startsWith("automations_")));
      if (!result) {
        assert.doesNotMatch(userText, /automations\/automations/u);
        assert.equal(
          loader.description,
          catalogs[0].find(({ name }) => name === "load_plugin").description,
        );
        next = loader;
        args = { name: catalogId("automations/automations") };
      } else {
        assert.match(toolResult, /Valid IDs for this turn:/u);
        assert.doesNotMatch(toolResult, /automations\/automations/u);
        assert.doesNotMatch(toolResult, /Loaded plugin skill:/u);
      }
    } else if (userText.includes("Compare products in a scheduled run")) {
      assert.ok(tools.some(({ name }) => name === "automation_state"));
      if (!result) {
        assert.match(loader.description, /(?:\n|; )shopping\/shopping: /u);
        next = loader;
        args = { name: catalogId("shopping/shopping") };
      } else {
        assert.match(toolResult, /Loaded plugin skill: Shopping \(read-only\)/u);
        assert.ok(toolResult.includes(JSON.stringify(shoppingSkill.trimEnd()).slice(1, -1)));
        assert.deepEqual(tools, catalogs.at(-2));
      }
    } else if (userText.includes("Read the System Admin guidance")) {
      assert.match(userText, /system-admin\/system-admin/u);
      assert.ok(tools.some(({ name }) => name === "admin_telemetry_sql"));
      if (!result) {
        next = loader;
        args = { name: userText.match(/system-admin\/system-admin/u)[0] };
      } else {
        assert.match(toolResult, /Loaded plugin skill: System administration \(read-only\)/u);
        assert.match(toolResult, /`fields_json` for the relevant names before writing a query/u);
      }
    } else if (userText.includes("No System Admin access")) {
      assert.doesNotMatch(userText, /system-admin\/system-admin/u);
      assert.ok(!tools.some(({ name }) => name === "admin_telemetry_sql"));
      if (!result) {
        next = loader;
        args = { name: "system-admin/system-admin" };
      } else {
        assert.doesNotMatch(toolResult, /system-admin/u);
        assert.match(toolResult, /Invalid arguments: argument 'name'/u);
        assert.ok(toolResult.includes("shopping/shopping"));
      }
    } else if (userText.includes("Best award flights to France")) {
      if (!result) {
        assert.match(loader.description, /travel\/award-flights: Search award flights/u);
        assert.match(loader.description, /Not for paid airfare or promo codes/u);
        next = loader;
        args = { name: catalogId("travel/award-flights") };
      } else if (seesAwardSkill && providerReady) {
        assert.match(toolResult, /Loaded plugin skill: Award flights \(read-only\)/u);
        assert.match(toolResult, /seats-aero-find_deals.{1,12}for a deals shortlist/u);
        assert.match(toolResult, /seats-aero-get_flights.{1,12}for route and date filters/u);
        assert.match(toolResult, /not fare results/u);
        assert.match(toolResult, /By default, show the shortlist in the chat as a Markdown table/u);
        assert.match(toolResult, /Create an HTML file only if the member asks/u);
        assert.match(toolResult, /Cached Seats\.aero availability/u);
        assert.match(toolResult, /may be out of date/u);
        assert.match(toolResult, /live search can confirm/u);
        assert.match(toolResult, /Never call cached Seats\.aero results a \\?"sample\\?"/u);
        assert.doesNotMatch(toolResult, /```html/u);
        assert.ok(
          seats,
          "The primary fare tool must be usable in the next model request after load.",
        );
        next = seats;
        args = search;
      } else if (toolResult.includes(availability)) {
        assert.match(toolResult, /miles_price.{1,8}60000.{1,16}remaining_seats.{1,8}2/u);
        assert.match(toolResult, /miles_price.{1,8}45000/u);
      } else if (seats) {
        next = seats;
        args = search;
      }
    } else if (userText.includes("Continue automation setup")) {
      if (!result) {
        next = tools.find(({ name }) => name === "automations_propose");
        assert.ok(next, "Restored Automations tool must be available without load_plugin.");
        args = { name: "Resumed openings" };
      }
    } else if (userText.includes("Read the loaded award guidance")) {
      if (!result) {
        assert.doesNotMatch(userText, /Award flights and points/u);
        assert.match(loader.description, /again.*guidance/u);
        rereadCatalogCalls = calls.length;
        next = loader;
        args = { name: catalogId("travel/award-flights") };
      } else {
        assert.equal(seesAwardSkill, true);
        assert.equal(calls.length, rereadCatalogCalls);
      }
    } else if (userText.includes("Continue award lookup") || userText.includes("Seattle")) {
      if (!result) {
        assert.doesNotMatch(userText, /Award flights and points/u);
        if (compactionCalls && !checkedCompactedRequest) {
          const context = JSON.stringify(input.messages);
          assert.match(context, /Synthetic compacted history/u);
          assert.doesNotMatch(context, /Award flights and points/u);
          checkedCompactedRequest = true;
        }
        assert.ok(seats, "Restored Seats tool must be available without load_plugin.");
        next = seats;
        args = search;
      }
    } else if (userText.includes("Cash fares for two adults")) {
      assert.equal(seats, undefined);
      if (!result) {
        assert.match(loader.description, /travel\/cash-flights: Search paid airfare/u);
        next = loader;
        args = { name: catalogId("travel/cash-flights") };
      } else {
        assert.match(toolResult, /Loaded plugin skill: Cash flights \(read-only\)/u);
        assert.match(toolResult, /Google Flights.{1,120}for the shortlist/u);
        assert.match(toolResult, /total for the whole party/u);
        assert.equal(seesAwardSkill, false);
      }
    } else if (userText.includes("Build a trip dashboard for Lisbon")) {
      assert.equal(seats, undefined);
      if (!result) {
        next = loader;
        args = { name: catalogId("travel/travel-dashboard") };
      } else {
        assert.match(toolResult, /```html/u);
        assert.match(toolResult, /travel-dashboard\/page\/base\.html/u);
        assert.doesNotMatch(toolResult, /<style|<script|--trip-/u);
        assert.equal(seesAwardSkill, false);
      }
    } else if (userText.includes("Fixture invalid skill")) {
      assert.equal(seats, undefined);
      if (!result) {
        next = loader;
        args = userText.includes("old form")
          ? { name: "travel", skill: "award-flights" }
          : { name: "unknown-fixture" };
      } else {
        rejectedSkillReplies.push(toolResult);
      }
    }
    if (next === loader && next) {
      modelPluginLoads++;
    }
    const delta = next
      ? {
          ...(providerReady &&
            userText.includes("Best award flights to France") && {
              content: "Checking the award search.",
            }),
          tool_calls: [
            {
              index: 0,
              id: `call_fixture_${catalogs.length}`,
              type: "function",
              function: {
                name: next.name,
                arguments: JSON.stringify(args),
              },
            },
          ],
        }
      : {
          role: "assistant",
          content: JSON.stringify(result?.content)?.includes(availability)
            ? availability
            : toolResult?.includes("Fixture proposal created")
              ? "Proposal ready."
              : "Ordinary reply.",
        };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (part, finish_reason = null) =>
      `data: ${JSON.stringify({
        id: "fixture-completion",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: part, finish_reason }],
      })}\n\n`;
    response.end(
      `${frame(delta)}${frame({}, delta.tool_calls ? "tool_calls" : "stop")}data: [DONE]\n\n`,
    );
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening", { signal });
  t.after(() => {
    model.closeAllConnections();
    return new Promise((resolve) => {
      model.close(resolve);
    });
  });
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const sessionOptions = {
    directory: root,
    model: "sparky/fixture",
    sparky: {
      model: "fixture",
      baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      key: "fixture",
    },
    signal,
  };
  const session = await createNativeCopilotSession({
    ...sessionOptions,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    retainedState: { directory: root, journal: true },
  });
  const proposals = [];
  const tools = [
    ...["automations_list", "automations_read"].map((name) => ({
      name,
      description: "Read synthetic automations.",
      parameters: { type: "object" },
      handler: () => "Synthetic automation.",
    })),
    {
      name: "automations_propose",
      description: "Propose a new automation for member approval.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      handler(args) {
        proposals.push(args);
        return "Fixture proposal created.";
      },
    },
  ];
  try {
    const openSeats = async () => endpoint.config;
    const onPluginLoad = (event) => timings.push(event);
    assert.match(
      await session.send({ prompt: "Say hello.", signal, openSeats, onPluginLoad }),
      /Ordinary reply/u,
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(timings, []);
    assert.match(
      catalogs[0].find(({ name }) => name === "load_plugin")?.description ?? "",
      /(?:\n|; )shopping\/shopping: /u,
    );
    assert.ok(!catalogs[0].some(({ name }) => name.startsWith("seats-aero-")));
    const skillMarker = /## Write the instructions for the run/u;
    assert.doesNotMatch(JSON.stringify(prompts[0]), skillMarker);
    assert.doesNotMatch(JSON.stringify(prompts[0]), /## Additional plugins/u);
    const setup = await createNativeCopilotSession({
      ...sessionOptions,
      sessionId: "469837f8-43a9-4f17-8179-8a80a44c987f",
    });
    try {
      assert.match(
        await setup.send({
          prompt: "Prepare the setup chat.",
          signal,
          preloadSkill: "automations",
        }),
        /Ordinary reply/u,
      );
      await setup.send({ prompt: "Continue the setup chat.", signal });
    } finally {
      await setup.close();
    }
    const system = (messages, sessionId) =>
      JSON.stringify(messages.filter(({ role }) => role === "system")).replaceAll(
        `/session-state/${sessionId}`,
        "/session-state/<session>",
      );
    const ordinarySystem = system(prompts[0], "07aa519e-2baa-4f44-a60c-a432e7c101c9");
    const setupSystem = system(prompts[1], "469837f8-43a9-4f17-8179-8a80a44c987f");
    assert.ok(setupSystem === ordinarySystem, "Setup must not change the shared system prompt.");
    assert.ok(
      system(prompts[2], "469837f8-43a9-4f17-8179-8a80a44c987f") === setupSystem,
      "The next setup turn must keep the shared system prompt.",
    );
    assert.deepEqual(catalogs[1], catalogs[0]);
    assert.match(JSON.stringify(prompts[1]), skillMarker);
    assert.doesNotMatch(
      JSON.stringify(prompts[2].findLast(({ role }) => role === "user")),
      skillMarker,
    );
    assert.deepEqual(timings, []);
    providerReady = false;
    assert.match(
      await session.send({
        prompt: "Best award flights to France",
        signal,
        openSeats,
        onPluginLoad,
      }),
      /Ordinary reply/u,
    );
    assert.equal(timings.at(-1).status, "connector_failed");
    assert.ok(!catalogs.at(-1).some(({ name }) => name.startsWith("seats-aero-")));
    providerReady = true;
    for (const nextTool of ["get_flights", "updated_fixture_awards"]) {
      searchTool = nextTool;
      const notes = [];
      assert.match(
        await session.send({
          prompt: nextTool === "get_flights" ? "Best award flights to France" : "Seattle",
          signal,
          openSeats,
          onPluginLoad,
          onNarration: (text) => notes.push(text),
        }),
        /2 fixture award seats/u,
      );
      if (nextTool === "get_flights") {
        assert.ok(notes.length > 0);
        assert.ok(notes.every((text) => text === "Checking the award search."));
      }
      const offered = catalogs.find((definitions) =>
        definitions.some(({ name }) => name === `seats-aero-${nextTool}`),
      );
      assert.deepEqual(
        offered.find(({ name }) => name === `seats-aero-${nextTool}`).parameters.required,
        ["origins"],
      );
    }
    assert.deepEqual(
      calls.filter(({ method }) => method === "tools/call"),
      [
        { method: "tools/call", name: "get_flights", args: search },
        { method: "tools/call", name: "updated_fixture_awards", args: search },
      ],
    );
    assert.equal(timings.length, 6);
    assert.equal(modelPluginLoads, 2);
    assert.ok(
      timings.every(
        ({ plugin, skill, phase }, index) =>
          plugin === "travel" &&
          skill === "award-flights" &&
          phase === (index % 2 === 0 ? "requested" : "settled"),
      ),
    );
    assert.ok(
      timings
        .slice(2)
        .filter(({ phase }) => phase === "settled")
        .every(
          ({ status, toolCount, connectMs, listMs }) =>
            status === "loaded" &&
            toolCount === 1 &&
            Number.isInteger(connectMs) &&
            Number.isInteger(listMs),
        ),
    );
    turn.acceptingTools = false;
    const refused = await fetch(endpoint.config.url, {
      method: "POST",
      headers: endpoint.config.headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(refused.status, 403);
    turn.seatsAero = false;
    assert.match(
      await session.send({ prompt: "Connector not admitted.", signal }),
      /Ordinary reply/u,
    );
    assert.ok(!catalogs.at(-1).some(({ name }) => name.startsWith("seats-aero-")));
    turn.acceptingTools = true;
    turn.seatsAero = true;
    const requestCount = calls.length;
    await session.send({
      prompt: "Build a trip dashboard for Lisbon.",
      signal,
      onPluginLoad,
    });
    assert.deepEqual(
      timings.slice(-2).map(({ plugin, skill, phase }) => ({ plugin, skill, phase })),
      [
        { plugin: "travel", skill: "travel-dashboard", phase: "requested" },
        { plugin: "travel", skill: "travel-dashboard", phase: "settled" },
      ],
    );
    assert.equal(timings.at(-1).toolCount, 0);
    const loaded = timings.length;
    const rejectedSkillErrors = [];
    for (const kind of ["old form", "unknown"]) {
      await session.send({
        prompt: `Fixture invalid skill ${kind}.`,
        signal,
        onPluginLoad,
        onEvent(event) {
          if (event.type === "tool.execution_complete" && event.data.success === false) {
            rejectedSkillErrors.push(event.data.error?.message);
          }
        },
      });
    }
    assert.equal(rejectedSkillReplies.length, 2);
    for (const reply of rejectedSkillReplies) {
      assert.match(reply, /Invalid arguments: argument 'name'/u);
      assert.match(
        reply,
        /Valid IDs for this turn: shopping\/shopping, travel\/award-flights, travel\/cash-flights, travel\/travel-dashboard\./u,
      );
      assert.doesNotMatch(reply, /unknown-fixture|system-admin|automations\/automations/u);
    }
    assert.equal(rejectedSkillErrors.length, 2);
    assert.equal(timings.length, loaded + 4);
    assert.equal(calls.length, requestCount, "Dashboard loading must not contact Seats.aero.");
    await session.send({ prompt: "Say goodbye.", signal });
    assert.ok(!catalogs.at(-1).some(({ name }) => name.startsWith("seats-aero-")));
    const priorLoads = timings.length;
    assert.match(
      await session.send({
        prompt: "Can you start an automation and notify me on each run with the top deals",
        signal,
        onPluginLoad,
        tools,
      }),
      /Proposal ready/u,
    );
    assert.deepEqual(proposals, [{ name: "Top award deals" }]);
    assert.deepEqual(
      timings
        .slice(priorLoads)
        .filter(({ plugin }) => plugin === "automations")
        .map(({ plugin, phase, status }) => ({
          plugin,
          phase,
          status,
        })),
      [
        { plugin: "automations", phase: "requested", status: undefined },
        { plugin: "automations", phase: "settled", status: "loaded" },
      ],
    );
    assert.equal(calls.length, requestCount);
    await session.send({ prompt: "Say goodbye again.", signal, tools });
    assert.ok(catalogs.at(-1).some(({ name }) => name === "automations_propose"));
    await session.send({
      prompt: "Read the System Admin guidance.",
      signal,
      onPluginLoad,
      tools: [
        {
          name: "admin_telemetry_sql",
          description: "Read synthetic telemetry.",
          parameters: { type: "object" },
          handler: () => "Synthetic telemetry.",
        },
      ],
    });
    const adminOffer = catalogs.at(-1);
    assert.equal(adminOffer.at(-1).name, "admin_telemetry_sql");
    assert.ok(
      timings.some(
        ({ plugin, phase, status }) =>
          plugin === "system-admin" && phase === "settled" && status === "loaded",
      ),
    );
    const beforeDeniedLoad = timings.length;
    await session.send({
      prompt: "No System Admin access.",
      signal,
      onPluginLoad,
      loadedPlugins: [{ plugin: "system-admin", skill: "system-admin" }],
    });
    assert.deepEqual(adminOffer.slice(0, -1), catalogs.at(-1));
    assert.ok(
      !timings.slice(beforeDeniedLoad).some(({ plugin }) => plugin === "system-admin"),
      "An old skill receipt does not grant access.",
    );
  } finally {
    await session.close();
  }
  const editor = await createNativeCopilotSession({
    ...sessionOptions,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    retainedState: { directory: root, journal: true, resume: true },
    historyOnly: true,
    historyCompaction: true,
  });
  try {
    await editor.compactHistory();
    assert.equal(compactionCalls, 1);
  } finally {
    await editor.close();
  }
  const resumed = await createNativeCopilotSession({
    ...sessionOptions,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    retainedState: { directory: root, journal: true, resume: true },
  });
  try {
    const loadCount = modelPluginLoads;
    assert.match(
      await resumed.send({
        prompt: "Continue award lookup",
        signal,
        openSeats: async () => endpoint.config,
        loadedPlugins: [{ plugin: "travel", skill: "award-flights" }],
        onPluginLoad: (event) => timings.push(event),
      }),
      /2 fixture award seats/u,
    );
    await resumed.send({
      prompt: "Continue automation setup",
      signal,
      loadedPlugins: [{ plugin: "automations", skill: "automations" }],
      tools,
    });
    assert.equal(modelPluginLoads, loadCount);
    assert.equal(checkedCompactedRequest, true);
    assert.deepEqual(proposals.at(-1), { name: "Resumed openings" });
    assert.deepEqual(
      calls.findLast(({ method }) => method === "tools/call"),
      {
        method: "tools/call",
        name: "updated_fixture_awards",
        args: search,
      },
    );
    await resumed.send({
      prompt: "Read the loaded award guidance",
      signal,
      openSeats: async () => endpoint.config,
      loadedPlugins: [{ plugin: "travel", skill: "award-flights" }],
    });
    assert.equal(modelPluginLoads, loadCount + 1);
  } finally {
    await resumed.close();
  }
  const scheduled = await createNativeCopilotSession({
    ...sessionOptions,
    sessionId: randomUUID(),
  });
  try {
    const before = calls.length;
    await scheduled.send({
      prompt: "Cash fares for two adults going from Dallas to Miami.",
      signal,
      openSeats: async () => endpoint.config,
    });
    assert.equal(calls.length, before, "Cash fares do not discover or call Seats.aero.");
    const priorEvents = timings.length;
    const priorLoads = modelPluginLoads;
    const runTools = [
      {
        name: "automation_state",
        description: "Read synthetic run state.",
        parameters: { type: "object" },
        handler: () => "Synthetic run state.",
      },
    ];
    await scheduled.send({
      prompt: "Attempt authoring in a scheduled run.",
      signal,
      onPluginLoad: (event) => timings.push(event),
      tools: runTools,
    });
    assert.equal(modelPluginLoads, priorLoads + 1);
    assert.ok(
      !timings
        .slice(priorEvents)
        .some(({ plugin, status }) => plugin === "automations" && status === "loaded"),
      "A run with no authoring tools must not issue an Automations load receipt.",
    );
    await scheduled.send({
      prompt: "Compare products in a scheduled run.",
      signal,
      onPluginLoad: (event) => timings.push(event),
      tools: runTools,
    });
    assert.equal(modelPluginLoads, priorLoads + 2);
    assert.partialDeepStrictEqual(timings.at(-1), {
      plugin: "shopping",
      skill: "shopping",
      phase: "settled",
      status: "loaded",
      toolCount: 0,
    });
  } finally {
    await scheduled.close();
  }
});

test("native web and Playwright activity crosses the socket without host wrappers", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const opaqueFetchFailures = [
    ["fetch-unsupported", "file:///private-fetch-marker", "invalid_url"],
    ["fetch-malformed", "not a URL private-fetch-marker", "invalid_url"],
    ["fetch-opaque", "https://example.test/private-fetch-marker", "sdk_error_without_cause"],
  ];
  const sdkFetchFailures = [
    [
      "fetch-blocked-address",
      {
        error: {
          code: "failure",
          message:
            'WebFetchBlockedUrlError: URL "http://127.0.0.1:49421/ECONNRESET-private" resolves to blocked address 127.0.0.1. URLs must not target loopback, private, or link-local addresses.',
        },
        result: {
          content:
            'Failed to fetch http://127.0.0.1:49421/ECONNRESET-private: WebFetchBlockedUrlError: URL "http://127.0.0.1:49421/ECONNRESET-private" resolves to blocked address 127.0.0.1. URLs must not target loopback, private, or link-local addresses.',
        },
      },
      "blocked_address",
    ],
    [
      "fetch-denied",
      {
        error: {
          message: "Permission to access this URL was denied.",
          remediation: "review_sandbox_policy",
        },
      },
      "permission_denied",
    ],
    [
      "fetch-closed",
      {
        error: {
          message: "web_fetch sandbox re-resolution failed: session is no longer available",
        },
      },
      "interrupted",
    ],
    [
      "fetch-redirect",
      {
        error: {
          message:
            "exceeded the redirect limit of 10 while following redirect https://example.test/private-fetch-marker from https://example.test/",
        },
      },
      "redirect",
    ],
    [
      "fetch-transport-redirect",
      { error: { message: "network fetch failed: too many redirects (limit 10)" } },
      "redirect",
    ],
    [
      "fetch-redirect-budget",
      {
        error: {
          message:
            "WebFetchRedirectError: web_fetch exhausted the redirect chain network budget before fetching https://example.test/private-fetch-marker",
        },
      },
      "redirect",
    ],
    [
      "fetch-redirect-status",
      {
        error: { message: "Failed to fetch https://example.test/private-fetch-marker." },
        toolTelemetry: { metrics: { httpStatusCode: 302 } },
      },
      "redirect",
      302,
    ],
    [
      "fetch-body-limit",
      {
        error: {
          message:
            "web_fetch sandbox proxy failed: network fetch failed: response body exceeded limit of 1024 bytes",
        },
      },
      "body_too_large",
    ],
    // The SDK's Rust fetch stack (reqwest, hyper, rustls) words its causes differently from Node.
    [
      "fetch-rust-connect",
      {
        error: {
          message:
            "network fetch failed: error sending request: client error (Connect): tcp connect error: Connection refused (os error 61)",
        },
      },
      "connection",
    ],
    [
      "fetch-rust-send",
      {
        error: {
          message: "web_fetch sandbox proxy failed: network fetch failed: error sending request",
        },
      },
      "connection",
    ],
    [
      "fetch-rust-dns",
      {
        error: {
          message:
            "network fetch failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided",
        },
      },
      "dns",
    ],
    [
      "fetch-rust-tls",
      {
        error: {
          message:
            "network fetch failed: error sending request: client error (Connect): invalid peer certificate: UnknownIssuer",
        },
      },
      "tls",
    ],
    [
      "fetch-rust-timeout",
      { error: { message: "network fetch failed: error sending request: operation timed out" } },
      "timeout",
    ],
    [
      "fetch-rust-body",
      { error: { message: "network fetch failed: error decoding response body" } },
      "response_body",
    ],
    [
      "fetch-rust-tls-eof",
      {
        error: {
          message: "Failed to fetch https://example.test/private-fetch-marker: tls handshake eof",
        },
      },
      "tls",
    ],
    [
      "fetch-rust-no-such-host",
      { error: { message: "network fetch failed: dns lookup: no such host" } },
      "dns",
    ],
    ["fetch-rust-h2", { error: { message: "network fetch failed: http2 error" } }, "connection"],
    [
      "fetch-rust-body-read",
      { error: { message: "network fetch failed: error reading a body from connection" } },
      "response_body",
    ],
    [
      "fetch-redirect-unresolved",
      {
        error: {
          message:
            "web_fetch planning failed: redirect target could not be resolved: private-fetch-marker",
        },
      },
      "redirect",
    ],
    [
      "fetch-sdk-transport",
      {
        error: {
          message:
            "Failed to fetch https://example.test/private-fetch-marker: web_fetch could not retrieve this URL: a transport-level failure (DNS, connection, or TLS handshake).",
        },
        toolTelemetry: { metrics: { httpStatusCode: 200 } },
      },
      "sdk_error_without_cause",
      200,
    ],
    [
      "fetch-no-cause",
      { error: { message: "web_fetch failed with no result." } },
      "sdk_error_without_cause",
    ],
    [
      "fetch-result-dns",
      {
        error: { code: "failure", message: "Fetch failed." },
        result: {
          content:
            "Failed to fetch https://example.test/private-fetch-marker: getaddrinfo ENOTFOUND example.test",
        },
      },
      "dns",
    ],
    [
      "fetch-result-http",
      {
        error: { code: "failure", message: "Fetch failed." },
        result: {
          detailedContent:
            "Failed to fetch https://example.test/private-fetch-marker: HTTP 503 Service Unavailable",
        },
      },
      "http",
      503,
    ],
    [
      "fetch-result-blocked",
      {
        result: {
          content:
            "Error: Failed to fetch https://example.test/private-fetch-marker - status code 403",
        },
      },
      "http",
      403,
    ],
    ["fetch-no-error", {}, "sdk_error_not_reported"],
  ];
  const browserFailures = [
    [
      "browser_find",
      '### Error\nInvalid arguments for tool "browser_find":\n✖ Invalid regular expression\n  → at regex',
      "invalid-arguments",
      "other",
    ],
    [
      "browser_evaluate",
      "### Error\nError: page.evaluate: ReferenceError: private-browser-marker is not defined",
      "exception",
      "ReferenceError",
    ],
    [
      "browser_find",
      "### Error\nThe browser returned a failed result for private-browser-marker.",
      "error-result",
      "other",
    ],
    [
      "browser_find",
      "### Error\nTimeoutError: browserBackend.callTool: Timeout 30000ms exceeded.",
      "backend-timeout",
      "TimeoutError",
    ],
    [
      "browser_evaluate",
      "McpError: MCP error -32001: Request timed out",
      "mcp-timeout",
      "McpError",
    ],
    [
      "browser_evaluate",
      "### Error\nTypeError: Failed to fetch (private-browser-marker)",
      "network-error",
      "TypeError",
    ],
    [
      "browser_navigate",
      "### Error\nTimeoutError: page.goto: Timeout 30000ms exceeded.",
      "navigation-timeout",
      "TimeoutError",
    ],
    [
      "browser_navigate",
      "### Error\nError: page.goto: net::ERR_NAME_NOT_RESOLVED at https://private-browser-marker.test/",
      "network-error",
      "Error",
    ],
    [
      "browser_run_code_unsafe",
      "### Error\nError: page.goto: Page crashed",
      "page-crashed",
      "Error",
    ],
    [
      "browser_snapshot",
      "### Error\nError: Target page, context or browser has been closed",
      "closed",
      "Error",
    ],
    [
      "browser_tabs",
      "McpError: MCP error -32000: Connection closed",
      "mcp-transport-closed",
      "McpError",
    ],
  ];
  let emit;
  const largeReply = "\u6f22".repeat(16_330);
  const switchTo = t.mock.fn(async ({ modelId }) => ({ modelId }));
  const setTools = t.mock.fn(async () => {});
  const createSession = t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools,
    rpc: {
      model: { switchTo },
      mcp: browserDiscoveryRpc,
      tools: {
        async getCurrentMetadata() {
          return {
            tools: [
              { name: "gmail_search_threads", deferLoading: false, description: "Do not retain." },
              { name: "custom_fixture", deferLoading: false, input_schema: { private: true } },
              { name: "alcove_browser-browser_navigate", deferLoading: false },
            ],
          };
        },
      },
    },
    on: (listener) => {
      emit = listener;
      return () => {};
    },
    sendAndWait: async ({ prompt }) => {
      emit({ type: "assistant.turn_start", data: { turnId: "0" } });
      if (prompt === "Return a long reply.") {
        return { data: { content: largeReply } };
      }
      for (const status of ["in_progress", "searching", "completed", "completed"]) {
        emit({
          type: "assistant.server_tool_progress",
          data: { kind: "web_search", outputIndex: 0, status },
        });
      }
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "fetch-call",
          toolName: "web_fetch",
          arguments: { url: "https://u:p@example.test/private?token=secret#private" },
        },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "fetch-call",
          success: false,
          toolTelemetry: {
            metrics: { httpStatusCode: 403 },
            restrictedProperties: { url: "https://example.test/private?token=secret" },
          },
        },
      });
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "fetch-dns",
          toolName: "web_fetch",
          arguments: { url: "https://example.test/private-dns-marker" },
        },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "fetch-dns",
          success: false,
          error: {
            code: "ENOTFOUND",
            message: "Error: getaddrinfo ENOTFOUND https://example.test/private-dns-marker",
          },
        },
      });
      for (const [toolCallId, url] of opaqueFetchFailures) {
        emit({
          type: "tool.execution_start",
          data: { toolCallId, toolName: "web_fetch", arguments: { url } },
        });
        emit({
          type: "tool.execution_complete",
          data: { toolCallId, success: false, error: { message: "Fetch failed." } },
        });
      }
      for (const [toolCallId, failure] of sdkFetchFailures) {
        emit({
          type: "tool.execution_start",
          data: {
            toolCallId,
            toolName: "web_fetch",
            arguments: { url: "https://example.test/private-fetch-marker" },
          },
        });
        emit({
          type: "tool.execution_complete",
          data: { toolCallId, success: false, ...failure },
        });
      }
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "fetch-verified",
          toolName: "web_fetch",
          arguments: { url: "https://example.test/verified?token=secret#private" },
        },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "fetch-verified",
          success: true,
          result: { content: "You need to enable JavaScript to run this app." },
          toolTelemetry: { metrics: { httpStatusCode: 200 } },
        },
      });
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "fetch-missing",
          toolName: "web_fetch",
          arguments: { url: "https://example.test/discontinued?tracking=private" },
        },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "fetch-missing",
          success: false,
          toolTelemetry: { metrics: { httpStatusCode: 404 } },
        },
      });
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "github-search",
          toolName: "web_search",
          mcpServerName: "github-mcp-server",
          mcpToolName: "web_search",
          arguments: { query: "synthetic public query" },
        },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "github-search",
          success: true,
          result: {
            content: "Synthetic search results.",
            citableSources: [{ url: "https://example.test/github-search?tracking=private" }],
          },
        },
      });
      for (const field of ["fixtureInput", "undeclaredField"]) {
        emit({
          type: "tool.execution_start",
          data: {
            toolCallId: `rejected-${field}`,
            toolName: "custom_fixture",
            arguments: { [field]: "synthetic private value" },
          },
        });
        emit({
          type: "tool.execution_complete",
          data: {
            toolCallId: `rejected-${field}`,
            success: false,
            result: {
              content: `TypeError: Invalid tool arguments for field '${field}': synthetic private value`,
            },
            toolTelemetry: { metrics: { httpStatusCode: 422 } },
          },
        });
      }
      // The runtime rejects a call missing a required argument before the handler runs.
      emit({
        type: "tool.execution_start",
        data: { toolCallId: "rejected-missing", toolName: "custom_fixture", arguments: {} },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "rejected-missing",
          success: false,
          error: { message: "Missing required arguments: fixtureInput" },
          result: {
            content:
              "Invalid input: missing required arguments for tool 'custom_fixture': fixtureInput. Call the tool again with every required argument.",
          },
        },
      });
      emit({
        type: "tool.execution_start",
        data: {
          toolCallId: "rejected-browser",
          toolName: "alcove_browser-browser_navigate",
          arguments: {},
        },
      });
      emit({
        type: "tool.execution_complete",
        data: {
          toolCallId: "rejected-browser",
          success: false,
          error: { message: "Missing required arguments: url" },
        },
      });
      for (const [index, [name, args]] of [
        ["browser_click", { element: "Log in", target: "e12" }],
        ["browser_navigate", { url: "https://u:p@example.test/private?token=secret#private" }],
        ["browser_type", { target: "e17", text: "secret typed value" }],
        [
          "browser_type",
          { element: "Code 739204", target: 'input[value="739204"]', text: "739204" },
        ],
        [
          "browser_fill_form",
          { fields: [{ name: "Email", target: "f2e18", value: "secret filled value" }] },
        ],
        ["browser_snapshot", { filename: "private file name" }],
        ["browser_handle_dialog", {}],
        ["browser_hover", {}],
        ["browser_navigate", { url: "https://example.test/lifts" }],
        ["browser_evaluate", { function: "() => 1" }],
      ].entries()) {
        const callId = `${name}-${index}`;
        emit({
          type: "tool.execution_start",
          data: {
            toolCallId: callId,
            toolName: name === "browser_click" ? name : `alcove_browser-${name}`,
            mcpConfigServerName: name === "browser_click" ? "alcove_browser" : undefined,
            mcpToolName: name === "browser_navigate" ? undefined : name,
            arguments: args,
          },
        });
        emit({
          type: "tool.execution_complete",
          data: {
            toolCallId: callId,
            success: ![
              "browser_type",
              "browser_snapshot",
              "browser_handle_dialog",
              "browser_hover",
              "browser_evaluate",
            ].includes(name),
            ...(name === "browser_evaluate" && {
              result: {
                content:
                  "### Error\nError: The page stopped responding for 19 s while this step ran, so Alcove closed it. Navigate to the page again to continue.",
              },
            }),
            // The MCP client reports a dead Playwright server this way.
            ...(name === "browser_hover" && {
              error: { message: "MCP error -32000: Connection closed" },
            }),
            ...(name === "browser_snapshot" && {
              result: {
                content: "### Error\nTimeoutError: snapshot timed out at /private/synthetic-path",
              },
            }),
            ...(name === "browser_handle_dialog" && {
              error: { message: "Alcove could not discover Playwright tools." },
            }),
          },
        });
      }
      for (const [index, [name, message, cause]] of browserFailures.entries()) {
        const toolCallId = `browser-failure-${index}`;
        emit({
          type: "tool.execution_start",
          data: { toolCallId, toolName: `alcove_browser-${name}`, arguments: {} },
        });
        emit({
          type: "tool.execution_complete",
          data: {
            toolCallId,
            success: false,
            ...(cause === "error-result"
              ? { result: { content: message } }
              : { error: { code: "failure", message: `MCP server 'alcove_browser': ${message}` } }),
          },
        });
      }
      emit({
        type: "assistant.reasoning_delta",
        agentId: "child",
        data: { deltaContent: "Not the main agent's summary." },
      });
      emit({
        type: "assistant.reasoning_delta",
        data: { deltaContent: "Checking public sources." },
      });
      emit({ type: "assistant.message_delta", data: { deltaContent: "Public sources" } });
      emit({ type: "assistant.message_delta", data: { deltaContent: " read." } });
      emit({
        type: "assistant.usage",
        data: {
          inputTokens: 51,
          outputTtftMs: 71.7,
          requestBodyBytes: 109_201,
          transport: "http",
          websocketFallbackStartedThisCall: true,
          websocketFallbackAfterMs: 2810.8,
          websocketFallbackReason: "private",
          providerCallId: "private",
        },
      });
      emit({
        type: "assistant.usage",
        data: {
          transport: "private",
          websocketFallbackStartedThisCall: false,
          websocketFallbackAfterMs: 2810.8,
        },
      });
      emit({
        type: "assistant.message",
        data: {
          content: "Public sources read.",
          citations: {
            sources: [
              {
                url: "https://example.test/research?tracking=private",
                title: `${"a".repeat(255)}😀`,
              },
              { url: "https://example.test/research#duplicate" },
              { url: "https://example.test/discontinued" },
              { url: "https://user:password@example.test/rejected" },
              { url: "file:///private.test" },
            ],
          },
          serverTools: {
            items: [
              {
                type: "web_search_call",
                status: "completed",
                action: { sources: [{ url: "https://example.test/openai" }] },
              },
            ],
            rawContentBlocks: [
              {
                type: "web_search_tool_result",
                content: [
                  {
                    type: "web_search_result",
                    url: "https://example.test/anthropic",
                    title: "Studio pricing",
                  },
                ],
              },
            ],
          },
        },
      });
      return { data: { content: "Public sources read." } };
    },
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "gpt-5.4";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "member-oauth", token: "gho_syntheticoauth" },
    sparky: null,
  });
  const { openTiming, ...ready } = await receive();
  assert.partialDeepStrictEqual(ready, {
    type: "ready",
    reasoningSummaries: true,
    streamReasoning: true,
    contextTiers: true,
  });
  assert.ok(openTiming);
  for (const value of Object.values(openTiming)) {
    assert.ok(Number.isSafeInteger(value) && value >= 0);
  }
  assert.ok(openTiming.guestOpenMs >= openTiming.runtimeWaitMs);
  assert.ok(openTiming.guestOpenMs >= openTiming.sessionMs);
  assert.deepEqual(Object.keys(createSession.mock.calls[0].arguments[0].mcp.servers), [
    "alcove_browser",
  ]);
  const turnId = "web-turn";
  send({
    type: "turn",
    model,
    turnId,
    reasoningEffort: "medium",
    reasoningSummary: "concise",
    prompt: "Search and read a public page.",
    tools: [
      {
        name: "custom_fixture",
        description: "Fixture tool.",
        parameters: { type: "object", properties: { fixtureInput: { type: "string" } } },
      },
    ],
  });
  const first = await receive();
  assert.ok(first.callId, JSON.stringify(first));
  assert.deepEqual(first, {
    type: "activity",
    turnId,
    callId: first.callId,
    name: "web_search",
    status: "running",
  });
  const receiveActivity = async (status) => {
    const { inputBytes, outputBytes, durationMs, details, ...event } = await receive();
    if (status === "running") {
      if (event.name === "web_fetch" && event.target) {
        assert.match(details.subject, /^https:\/\/(?:u:p@)?example\.test/u);
      }
      assert.ok(Number.isSafeInteger(inputBytes) && inputBytes > 0);
      assert.equal(durationMs, undefined);
    } else {
      assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
    }
    return { event, inputBytes, outputBytes };
  };
  assert.deepEqual((await receiveActivity("done")).event, { ...first, status: "done" });
  const fetch = { type: "activity", turnId, callId: "fetch-call", name: "web_fetch" };
  assert.deepEqual((await receiveActivity("running")).event, {
    ...fetch,
    status: "running",
    target: "https://example.test",
  });
  assert.deepEqual((await receiveActivity("failed")).event, {
    ...fetch,
    status: "failed",
    httpStatus: 403,
    toolFailure: { errorClass: "other", reason: "http_error" },
    nativeFetchFailureCode: "http",
  });
  const dns = { ...fetch, callId: "fetch-dns" };
  assert.deepEqual((await receiveActivity("running")).event, {
    ...dns,
    status: "running",
    target: "https://example.test",
  });
  assert.deepEqual((await receiveActivity("failed")).event, {
    ...dns,
    status: "failed",
    toolFailure: { errorClass: "Error", reason: "exception" },
    nativeFetchFailureCode: "dns",
  });
  for (const [callId, , nativeFetchFailureCode] of opaqueFetchFailures) {
    const call = { ...fetch, callId };
    assert.deepEqual((await receiveActivity("running")).event, {
      ...call,
      status: "running",
      ...(callId === "fetch-opaque" && { target: "https://example.test" }),
    });
    assert.deepEqual((await receiveActivity("failed")).event, {
      ...call,
      status: "failed",
      toolFailure: { errorClass: "other", reason: "exception" },
      nativeFetchFailureCode,
    });
  }
  const sdkFetchDiagnostics = [];
  for (const [callId] of sdkFetchFailures) {
    const call = { ...fetch, callId };
    assert.deepEqual((await receiveActivity("running")).event, {
      ...call,
      status: "running",
      target: "https://example.test",
    });
    const { event } = await receiveActivity("failed");
    const { nativeFetchFailureCode, httpStatus, ...completion } = event;
    assert.deepEqual(completion, {
      ...call,
      status: "failed",
      toolFailure: {
        errorClass: callId === "fetch-result-blocked" ? "Error" : "other",
        reason:
          callId === "fetch-rust-timeout"
            ? "timeout"
            : callId === "fetch-result-http" || callId === "fetch-result-blocked"
              ? "http_error"
              : callId === "fetch-no-error"
                ? "unknown"
                : "exception",
      },
      ...(callId === "fetch-result-blocked" && { fetchOutcome: "blocked" }),
    });
    sdkFetchDiagnostics.push([callId, nativeFetchFailureCode, httpStatus]);
  }
  assert.deepEqual(
    sdkFetchDiagnostics,
    sdkFetchFailures.map(([callId, , code, httpStatus]) => [callId, code, httpStatus]),
  );
  const verified = { ...fetch, callId: "fetch-verified" };
  const verifiedStart = await receiveActivity("running");
  assert.deepEqual(verifiedStart.event, {
    ...verified,
    status: "running",
    target: "https://example.test",
  });
  assert.equal(
    verifiedStart.inputBytes,
    Buffer.byteLength(
      JSON.stringify({ url: "https://example.test/verified?token=secret#private" }),
    ),
  );
  const verifiedEnd = await receiveActivity("done");
  assert.deepEqual(verifiedEnd.event, {
    ...verified,
    status: "done",
    httpStatus: 200,
    fetchOutcome: "javascript_shell",
  });
  assert.equal(
    verifiedEnd.outputBytes,
    Buffer.byteLength(
      JSON.stringify({ content: "You need to enable JavaScript to run this app." }),
    ),
  );
  const missing = { ...fetch, callId: "fetch-missing" };
  assert.deepEqual((await receiveActivity("running")).event, {
    ...missing,
    status: "running",
    target: "https://example.test",
  });
  assert.deepEqual((await receiveActivity("failed")).event, {
    ...missing,
    status: "failed",
    httpStatus: 404,
    toolFailure: { errorClass: "other", reason: "http_error" },
    nativeFetchFailureCode: "http",
  });
  const githubSearch = { type: "activity", turnId, callId: "github-search", name: "web_search" };
  assert.deepEqual((await receiveActivity("running")).event, {
    ...githubSearch,
    status: "running",
  });
  assert.deepEqual((await receiveActivity("done")).event, { ...githubSearch, status: "done" });
  for (const field of ["fixtureInput", "undeclaredField"]) {
    const rejected = {
      type: "activity",
      turnId,
      callId: `rejected-${field}`,
      name: "custom_fixture",
    };
    assert.deepEqual((await receiveActivity("running")).event, { ...rejected, status: "running" });
    assert.deepEqual((await receiveActivity("failed")).event, {
      ...rejected,
      status: "failed",
      httpStatus: 422,
      toolFailure: {
        errorClass: "TypeError",
        reason: "invalid_arguments",
        ...(field === "fixtureInput" && { field }),
      },
    });
  }
  const missingArgument = {
    type: "activity",
    turnId,
    callId: "rejected-missing",
    name: "custom_fixture",
  };
  assert.deepEqual((await receiveActivity("running")).event, {
    ...missingArgument,
    status: "running",
  });
  assert.deepEqual((await receiveActivity("failed")).event, {
    ...missingArgument,
    status: "failed",
    toolFailure: {
      errorClass: "other",
      reason: "invalid_arguments",
      field: "fixtureInput",
      argumentIssue: { kind: "empty_object" },
    },
  });
  assert.equal((await receiveActivity("running")).event.callId, "rejected-browser");
  const rejectedBrowser = (await receiveActivity("failed")).event;
  assert.equal(rejectedBrowser.callId, "rejected-browser");
  assert.deepEqual(rejectedBrowser.toolFailure, {
    errorClass: "other",
    reason: "invalid_arguments",
    argumentIssue: { kind: "empty_object" },
  });
  for (const [index, [name, target]] of [
    ["browser_click", "Log in"],
    ["browser_navigate", "example.test"],
    ["browser_type", "e17"],
    ["browser_type", undefined],
    ["browser_fill_form", "f2e18"],
    ["browser_snapshot", undefined],
    ["browser_handle_dialog", undefined],
    ["browser_hover", undefined],
    ["browser_navigate", "example.test"],
    ["browser_evaluate", undefined],
  ].entries()) {
    const browser = { type: "activity", turnId, callId: `${name}-${index}`, name };
    assert.deepEqual((await receiveActivity("running")).event, {
      ...browser,
      status: "running",
      ...(target && { target }),
    });
    const failed = [
      "browser_type",
      "browser_snapshot",
      "browser_handle_dialog",
      "browser_hover",
      "browser_evaluate",
    ].includes(name);
    assert.deepEqual((await receiveActivity(failed ? "failed" : "done")).event, {
      ...browser,
      status: failed ? "failed" : "done",
      ...(failed && {
        browserFailure: {
          stage:
            name === "browser_snapshot"
              ? "snapshot"
              : name === "browser_evaluate"
                ? "evaluate"
                : "action",
          error:
            name === "browser_snapshot"
              ? "timeout"
              : name === "browser_hover"
                ? "mcp-transport-closed"
                : name === "browser_evaluate"
                  ? "page-unresponsive"
                  : name === "browser_type"
                    ? "sdk-error-not-reported"
                    : "exception",
          pageState: ["browser_hover", "browser_evaluate"].includes(name) ? "closed" : "navigated",
          origin: "https://example.test",
          ...(name === "browser_snapshot" && {
            errorClass: "TimeoutError",
          }),
          ...(name === "browser_evaluate" && {
            errorClass: "Error",
          }),
          ...(name === "browser_hover" && {
            errorClass: "McpError",
          }),
          ...(name === "browser_handle_dialog" && {
            rpcPhase: "discover",
            errorClass: "Error",
          }),
        },
      }),
    });
  }
  for (const [index, [name, , cause, errorClass]] of browserFailures.entries()) {
    const callId = `browser-failure-${index}`;
    assert.partialDeepStrictEqual((await receiveActivity("running")).event, { name, callId });
    const { event } = await receiveActivity("failed");
    assert.partialDeepStrictEqual(event, {
      name,
      callId,
      browserFailure: { error: cause, errorClass },
    });
    assert.equal(event.browserFailure.errorMessage, undefined);
    assert.doesNotMatch(JSON.stringify(event), /private-browser-marker/u);
  }
  assert.deepEqual(await receive(), {
    type: "reasoning",
    turnId,
    text: "Checking public sources.",
  });
  const { sdkFirstTextMs, ...firstDelta } = await receive();
  assert.ok(Number.isInteger(sdkFirstTextMs) && sdkFirstTextMs >= 0 && sdkFirstTextMs <= 120_000);
  assert.deepEqual(firstDelta, { type: "delta", turnId, text: "Public sources" });
  assert.deepEqual(await receive(), { type: "delta", turnId, text: " read." });
  assert.deepEqual(await receive(), {
    type: "usage",
    turnId,
    inputTokens: 51,
    outputTtftMs: 72,
    requestBodyBytes: 109_201,
    transport: "http",
    websocketFallbackStartedThisCall: true,
    websocketFallbackAfterMs: 2811,
  });
  assert.deepEqual(await receive(), {
    type: "usage",
    turnId,
    websocketFallbackStartedThisCall: false,
  });
  const gmail = { name: "gmail_search_threads", deferLoading: false };
  const custom = { name: "custom_fixture", deferLoading: false };
  const navigate = { name: "alcove_browser-browser_navigate", deferLoading: false };
  assert.deepEqual(await receive(), {
    type: "sources",
    turnId,
    missingPages: ["https://example.test/discontinued"],
    sources: [
      "https://example.test/verified",
      "https://example.test/github-search",
      "https://example.test/research",
      "https://example.test/openai",
      "https://example.test/anthropic",
    ],
  });
  assert.deepEqual(withoutSdkTurnOrder(await receive()), {
    type: "complete",
    turnId,
    text: "Public sources read.",
    sdkToolExposure: [
      { phase: "dispatch", tools: [gmail, custom, navigate] },
      { phase: "first-response", tools: [gmail, custom, navigate] },
    ],
  });
  assert.deepEqual(switchTo.mock.calls[0].arguments, [
    { modelId: model, reasoningEffort: "medium", reasoningSummary: "concise" },
  ]);
  assert.deepEqual(
    setTools.mock.calls[0].arguments[0]
      .map(({ name }) => name)
      .filter((name) => !name.startsWith("alcove_browser-")),
    ["load_plugin", "custom_fixture"],
  );
  send({
    type: "turn",
    model,
    turnId: "large-reply",
    prompt: "Return a long reply.",
    tools: [],
  });
  assert.deepEqual(withoutSdkTurnOrder(await receive()), {
    type: "complete",
    turnId: "large-reply",
    text: largeReply,
  });
  send({ type: "close" });
  await worker;
});

test("native image-only turns keep the displayed Haiku prompt blank and preserve original attachments", async (t) => {
  t.mock.method(CopilotClient.prototype, "start", async () => {});
  const sendAndWait = t.mock.fn(async () => ({ data: { content: "Seen." } }));
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools: async () => {},
    on: () => () => {},
    sendAndWait,
  }));
  t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { send, receive, worker } = await nativeSocketFixture(t);
  void worker.catch(() => {});
  const model = "claude-haiku-5.5";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model,
    github: { kind: "delegated-copilot", token: "github_pat_synthetic_not_a_token" },
    sparky: null,
  });
  assert.equal((await receive()).type, "ready");
  const images = [Buffer.alloc(2_500_000, 13), Buffer.alloc(12_739_817, 29)];
  const turn = { type: "turn", model, tools: [] };
  for (const image of images) {
    for (let offset = 0; offset < image.length; offset += 48 * 1024) {
      const end = Math.min(offset + 48 * 1024, image.length);
      send({
        type: "imageChunk",
        turnId: "first",
        mimeType: "image/png",
        data: image.subarray(offset, end).toString("base64"),
        last: end === image.length,
      });
    }
  }
  send({ ...turn, turnId: "first", prompt: "", imageCount: images.length });
  assert.equal((await receive()).type, "complete");
  send({ ...turn, turnId: "second", prompt: "Continue." });
  assert.equal((await receive()).type, "complete");
  send({ ...turn, turnId: "empty", prompt: "" });
  await assert.rejects(worker, /Invalid native session turn/u);
  const { displayPrompt, attachments: actual } = sendAndWait.mock.calls[0].arguments[0];
  assert.equal(displayPrompt, "");
  assert.equal(actual.length, images.length);
  for (const [index, attachment] of actual.entries()) {
    assert.equal(attachment.type, "blob");
    assert.equal(attachment.mimeType, "image/png");
    assert.ok(Buffer.from(attachment.data, "base64").equals(images[index]));
  }
  assert.equal(sendAndWait.mock.calls.length, 2);
  assert.equal(sendAndWait.mock.calls[1].arguments[0].attachments, undefined);
});

test("the native SDK dispatches an exposed browser click and reports failures through the socket", async (t) => {
  const sdkFinished = Promise.withResolvers();
  const createSession = CopilotClient.prototype.createSession;
  const browserOverride = process.env.ALCOVE_TEST_CHROMIUM;
  const localChromium = process.platform !== "linux" ? chromium.executablePath() : undefined;
  if (!browserOverride && localChromium && !existsSync(localChromium)) {
    t.skip("Chromium is not installed; set ALCOVE_TEST_CHROMIUM or install Playwright Chromium.");
    return;
  }
  const executable = browserOverride ?? localChromium;
  if (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && executable) {
    let browser;
    try {
      browser = await chromium.launch({
        executablePath: executable,
        chromiumSandbox: true,
        timeout: 10_000,
      });
    } catch (error) {
      if (
        !/Chromium sandboxing failed!|No usable sandbox!|Failed to move to new namespace:.*Operation not permitted/u.test(
          String(error),
        )
      ) {
        throw error;
      }
      const reason = "The hosted Linux runner refused the pinned Chromium sandbox.";
      if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(
          process.env.GITHUB_STEP_SUMMARY,
          `\nNot run: \`grogu/member-runtime/copilot-native-auth.test.mjs\`, real browser click case. ${reason}\n`,
        );
      }
      t.skip(reason);
      return;
    }
    await browser.close();
  }
  const browserDir = await mkdtemp("/tmp/grogu-pw-");
  const traceSocket = join(browserDir, "mcp.sock");
  const trace = createSocketServer();
  trace.listen(traceSocket);
  await once(trace, "listening");
  t.after(() => trace.close());
  const waiting = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  let browserStarts = 0;
  trace.on("connection", (socket) => {
    browserStarts++;
    t.after(() => socket.destroy());
    createInterface({ input: socket }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "tools/call" && params.name === "browser_evaluate") {
        waiting.resolve(id);
      } else if (method === "notifications/cancelled") {
        cancelled.resolve(params.requestId);
      }
    });
  });
  // Observe the SDK's real stdio frames without replacing the Playwright server or watchdog.
  const traceImport = `--import=data:text/javascript,${encodeURIComponent(`
    import { createConnection } from "node:net";
    const trace = createConnection(${JSON.stringify(traceSocket)});
    trace.unref();
    trace.on("error", () => {});
    const emit = process.stdin.emit;
    process.stdin.emit = function(event, ...args) {
      if (event === "data") trace.write(args[0]);
      return emit.call(this, event, ...args);
    };
  `)}`;
  const checkout = process.cwd();
  const checkoutEntries = await readdir(checkout);
  // The worker keeps its SDK state in cwd, as the guest's private directory does.
  process.chdir(browserDir);
  // Closing the session stops the MCP server before Playwright closes Chromium, so the
  // browser outlives the server; reap it by its profile, which lives under browserDir.
  t.after(async () => {
    process.chdir(checkout);
    const browsers = () =>
      execFileSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line.includes(browserDir))
        .map((line) => Number.parseInt(line, 10))
        .filter((pid) => pid !== process.pid);
    try {
      for (const pid of browsers()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") {
            throw error;
          }
        }
      }
      for (let attempt = 0; browsers().length > 0 && attempt < 100; attempt++) {
        await delay(20);
      }
      assert.deepEqual(browsers(), [], "The browser fixture left Chromium running.");
      assert.deepEqual(
        await readdir(checkout),
        checkoutEntries,
        "The browser fixture wrote into the checkout.",
      );
    } finally {
      await rm(browserDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const workspace = join(browserDir, "workspace");
  await mkdir(join(workspace, ".github", "instructions"), { recursive: true });
  await mkdir(join(workspace, "nested"));
  const ordinaryFile = join(workspace, "nested", "fixture.txt");
  await writeFile(ordinaryFile, "SYNTHETIC_ORDINARY_FILE_CONTENT");
  const externalInstructions = new Map([
    ["AGENTS.md", "SYNTHETIC_AGENT_FILE_GUIDANCE"],
    ["nested/AGENTS.md", "SYNTHETIC_NESTED_AGENT_FILE_GUIDANCE"],
    [".github/copilot-instructions.md", "SYNTHETIC_COPILOT_FILE_GUIDANCE"],
    [".github/instructions/proof.instructions.md", "SYNTHETIC_SCOPED_FILE_GUIDANCE"],
  ]);
  for (const [path, marker] of externalInstructions) {
    await writeFile(join(workspace, path), `---\napplyTo: "**"\n---\n${marker}\n`);
  }
  let sdkSession;
  t.mock.method(CopilotClient.prototype, "createSession", async function (options) {
    const syntheticCodeSearch = {
      name: "semantic_code_search",
      description: "Synthetic GitHub repository search.",
      parameters: { type: "object", additionalProperties: false },
      overridesBuiltInTool: true,
      handler() {
        assert.fail("The excluded GitHub repository tool must not run.");
      },
    };
    assert.equal(options.mcp.servers.alcove_browser.type, "http");
    const browser = await openBrowserEndpoint({
      command: process.execPath,
      args: [
        traceImport,
        fileURLToPath(new URL("./node_modules/@playwright/mcp/cli.js", import.meta.url)),
        "--headless",
        "--isolated",
        "--sandbox",
        "--executable-path",
        executable ?? "/opt/chromium/chrome-linux-arm64/chrome",
        "--output-dir",
        browserDir,
      ],
      env: { HOME: browserDir, TMPDIR: browserDir, PWTEST_SOCKETS_DIR: browserDir },
      workingDirectory: workspace,
    });
    t.after(() => browser.close());
    options.mcp.servers.alcove_browser = browser.config;
    const session = await createSession.call(this, { ...options, workingDirectory: workspace });
    sdkSession = session;
    const setTools = session.setTools.bind(session);
    t.mock.method(session, "setTools", (definitions) =>
      setTools([...definitions, syntheticCodeSearch]),
    );
    const sendAndWait = session.sendAndWait.bind(session);
    session.sendAndWait = async (...input) => {
      const result = await sendAndWait(...input);
      sdkFinished.resolve();
      return result;
    };
    return session;
  });
  const { send, receive, worker } = await nativeSocketFixture(t);
  const model = "sparky-fixture";
  send({
    type: "open",
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: `sparky/${model}`,
    github: null,
    sparky: { model },
  });
  assert.equal((await receive()).type, "ready");
  let turnId = "sparky-turn";
  send({
    type: "turn",
    turnId,
    model: `sparky/${model}`,
    streamReasoning: true,
    prompt: "Click the Fixture link.",
    tools: [
      {
        name: "gmail_search_threads",
        description: "Search synthetic mail.",
        parameters: { type: "object", additionalProperties: false },
      },
      {
        name: "public_lookup",
        description: "Search public web pages.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
          additionalProperties: false,
        },
      },
    ],
  });
  const activities = [];
  const readRequest = async () => {
    let first = await receive();
    while (first.type === "activity" || first.type === "usage") {
      if (first.type === "activity") {
        activities.push(first);
      }
      first = await receive();
    }
    assert.equal(first.type, "sparkyRequest", JSON.stringify(first.diagnostic));
    assert.equal(first.turnId, turnId);
    const parts = [Buffer.from(first.data, "base64")];
    for (let frame = first; !frame.last;) {
      frame = await receive();
      assert.equal(frame.type, "sparkyRequest");
      assert.equal(frame.turnId, turnId);
      assert.equal(frame.requestId, first.requestId);
      parts.push(Buffer.from(frame.data, "base64"));
    }
    return { requestId: first.requestId, body: JSON.parse(Buffer.concat(parts)) };
  };
  const reply = (requestId, delta, finishReason) => {
    const frame = { type: "sparkyResponse", turnId, requestId };
    send({ ...frame, phase: "status", status: 200, contentType: "text/event-stream" });
    const chunks = [
      ...(Array.isArray(delta) ? delta : [delta]).map((part) => [part, null]),
      [{}, finishReason],
    ].map(
      ([part, finish_reason]) =>
        `data: ${JSON.stringify({
          id: "sparky-proof",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: part, finish_reason }],
        })}\n\n`,
    );
    send({
      ...frame,
      phase: "data",
      data: Buffer.from(chunks.join("") + "data: [DONE]\n\n").toString("base64"),
    });
    return () => send({ ...frame, phase: "end" });
  };
  const callTool = (requestId, id, name, args) =>
    reply(
      requestId,
      {
        role: "assistant",
        tool_calls: [
          { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        ],
      },
      "tool_calls",
    );
  const { body, requestId } = await readRequest();
  assert.equal(body.model, model);
  const systemMessages = body.messages.filter(({ role }) => role === "system");
  const systemBytes = Buffer.byteLength(JSON.stringify(systemMessages));
  assert.ok(systemBytes < 37_000, `Native system prompt used ${systemBytes} bytes.`);
  const instructions = systemMessages.map(({ content }) => content).join("\n");
  for (const marker of externalInstructions.values()) {
    assert.ok(
      !instructions.includes(marker),
      "A workspace instruction leaked into the SDK prompt.",
    );
  }
  assert.ok(
    body.tools.filter(({ function: tool }) => !tool.name.startsWith("alcove_browser-")).length <=
      15,
    `The first native request exposed ${body.tools.length} tools.`,
  );
  assert.ok(body.tools.some(({ function: tool }) => tool.name === "web_fetch"));
  assert.ok(body.tools.some(({ function: tool }) => tool.name === "gmail_search_threads"));
  const codingTools =
    /^(?:run_dynamic_workflow|dynamic_workflows_manage|task|write_agent|read_agent|list_agents|sql)$/u;
  assert.ok(!body.tools.some(({ function: tool }) => codingTools.test(tool.name)));
  const bannedGithubProductTool = /^(?:github[-_]|semantic_code_search$)/u;
  assert.ok(!body.tools.some(({ function: tool }) => bannedGithubProductTool.test(tool.name)));
  assert.ok(!body.tools.some(({ function: tool }) => tool.name === "tool_search_tool"));
  assert.ok(!body.tools.some(({ function: tool }) => tool.name === "open_alcove_browser"));
  assert.ok(
    body.tools.some(({ function: tool }) => tool.name === "alcove_browser-browser_navigate"),
    "The first native request must expose navigation before Playwright starts.",
  );
  const click = body.tools.find(({ function: tool }) => tool.name.endsWith("browser_click"));
  const navigate = body.tools.find(({ function: tool }) => tool.name.endsWith("browser_navigate"));
  const wait = body.tools.find(({ function: tool }) => tool.name.endsWith("browser_wait_for"));
  assert.ok(click && navigate && wait, "Playwright actions must be present on the first request.");
  assert.equal(browserStarts, 0);
  assert.ok(
    body.messages.some(
      ({ role, content }) => role === "user" && content.includes("Click the Fixture link."),
    ),
  );
  const view = body.tools.find(({ function: tool }) => tool.name === "view");
  assert.ok(view, "SDK file reads must be available in the first request.");
  callTool(requestId, "read-fixture", view.function.name, { path: ordinaryFile })();
  const afterFileRead = await readRequest();
  const sentAfterRead = JSON.stringify(afterFileRead.body.messages);
  assert.match(sentAfterRead, /SYNTHETIC_ORDINARY_FILE_CONTENT/u);
  for (const marker of externalInstructions.values()) {
    assert.ok(!sentAfterRead.includes(marker), "A file read injected workspace instructions.");
  }
  const publicLookup = afterFileRead.body.tools.find(
    ({ function: tool }) => tool.name === "public_lookup",
  );
  assert.ok(publicLookup, "The turn-bound public lookup tool must be loaded up front.");
  const query = "synthetic public result";
  callTool(afterFileRead.requestId, "public-search", publicLookup.function.name, { query })();
  let searchCall = await receive();
  while (searchCall.type === "activity" || searchCall.type === "usage") {
    searchCall = await receive();
  }
  assert.equal(searchCall.type, "tool");
  assert.equal(searchCall.name, "public_lookup");
  assert.deepEqual(searchCall.arguments, { query });
  const searchResult = "https://example.com/synthetic-public-result";
  send({ type: "toolResult", turnId, callId: searchCall.callId, text: searchResult });
  const afterSearch = await readRequest();
  assert.ok(
    afterSearch.body.messages.some(
      ({ role, content }) =>
        role === "tool" && typeof content === "string" && content.includes(searchResult),
    ),
  );
  assert.equal(browserStarts, 0, "Non-browser tool use must not start Playwright.");
  callTool(afterSearch.requestId, "wait-without-page", wait.function.name, {
    text: "synthetic-private-wait-text",
    time: 2,
  })();
  const beforeNavigate = await readRequest();
  assert.equal(browserStarts, 1, "The first non-navigation action must start Playwright.");
  const browserCatalog = (request) =>
    request.tools.filter(({ function: tool }) => tool.name.startsWith("alcove_browser-"));
  assert.deepEqual(browserCatalog(beforeNavigate.body), browserCatalog(body));
  assert.partialDeepStrictEqual(
    activities.find(({ callId, status }) => callId === "wait-without-page" && status === "failed")
      ?.browserFailure,
    { stage: "wait", error: "no-page", pageState: "no-page", timeoutMs: 2000 },
    JSON.stringify(
      beforeNavigate.body.messages.find(
        ({ role, tool_call_id }) => role === "tool" && tool_call_id === "wait-without-page",
      )?.content,
    ),
  );
  const page = `<script>
    addEventListener("DOMContentLoaded", () => {
      document.body.innerHTML = '<a href="#clicked">Fixture link</a><h1>Before click</h1>';
      document.querySelector("a").onclick = (event) => {
        event.preventDefault();
        document.querySelector("h1").textContent = "Reached target";
      };
    });
  </script>`;
  const navigationIds = ["nav-call", "parallel-nav"];
  reply(
    beforeNavigate.requestId,
    {
      role: "assistant",
      tool_calls: navigationIds.map((id, index) => ({
        index,
        id,
        type: "function",
        function: {
          name: navigate.function.name,
          arguments: JSON.stringify({
            url: `data:text/html,${encodeURIComponent(`<!-- ${id} -->${page}`)}`,
          }),
        },
      })),
    },
    "tool_calls",
  )();
  const navigated = await readRequest();
  const toolResult = (request, id) => {
    const result = request.body.messages.find(
      ({ role, tool_call_id }) => role === "tool" && tool_call_id === id,
    );
    assert.ok(result, "Playwright must return a result bound to the call.");
    return result.content;
  };
  const statuses = (id) =>
    activities.filter(({ callId }) => callId === id).map(({ status }) => status);
  for (const id of navigationIds) {
    const result = toolResult(navigated, id);
    assert.deepEqual(statuses(id), ["running", "done"], result);
    assert.match(result, new RegExp(`%3C!--%20${id}%20--%3E`, "u"));
  }
  const targetKey = Object.hasOwn(click.function.parameters.properties, "target")
    ? "target"
    : "ref";
  const navigationSnapshots = new Set(
    (await readdir(browserDir)).filter((name) => name.endsWith(".yml")),
  );
  const navigationSnapshot = [...navigationSnapshots].toSorted().at(-1);
  assert.ok(navigationSnapshot);
  const snapshotText = await readFile(join(browserDir, navigationSnapshot), "utf8");
  const target = /link "Fixture link" \[ref=([a-z0-9]+)\]/u.exec(snapshotText)?.[1];
  assert.ok(target, `The synthetic link must have a Playwright reference: ${snapshotText}`);
  callTool(navigated.requestId, "click-call", click.function.name, {
    [targetKey]: target,
    element: "Fixture link",
  })();
  const next = await readRequest();
  const clicked = toolResult(next, "click-call");
  assert.deepEqual(statuses("click-call"), ["running", "done"], clicked);
  assert.ok(
    activities.some(({ name, callId }) => name === "browser_click" && callId === "click-call"),
  );
  const after = (await readdir(browserDir)).find(
    (name) => name.endsWith(".yml") && !navigationSnapshots.has(name),
  );
  assert.ok(after, clicked);
  assert.match(await readFile(join(browserDir, after), "utf8"), /heading "Reached target"/u);
  callTool(next.requestId, "failed-click", click.function.name, {
    [targetKey]: "e999999",
    element: "Missing link",
  })();
  const failed = await readRequest();
  assert.match(toolResult(failed, "failed-click"), /not found|doesn't exist|Error/u);
  assert.deepEqual(statuses("failed-click"), ["running", "failed"]);
  callTool(failed.requestId, "next-nav", navigate.function.name, {
    url: "data:text/html,<h1>Another page</h1>",
  })();
  const navigatedAgain = await readRequest();
  assert.deepEqual(statuses("next-nav"), ["running", "done"]);
  callTool(
    navigatedAgain.requestId,
    "missing-tool",
    `${click.function.name}_fixture_missing`,
    {},
  )();
  const missing = await readRequest();
  assert.match(toolResult(missing, "missing-tool"), /not found|unknown tool|does not exist/u);
  const end = reply(
    missing.requestId,
    [
      { role: "assistant", reasoning_content: "Checking the target." },
      { content: "Sparky replied." },
    ],
    "stop",
  );
  const receiveReplyFrame = async () => {
    let frame = await receive();
    while (frame.type === "activity" || frame.type === "usage" || frame.type === "sparkyCancel") {
      if (frame.type === "sparkyCancel") {
        assert.equal(frame.requestId, missing.requestId);
      }
      frame = await receive();
    }
    return frame;
  };
  assert.deepEqual(await receiveReplyFrame(), {
    type: "reasoning",
    turnId,
    text: "Checking the target.",
  });
  const { sdkFirstTextMs, ...firstDelta } = await receiveReplyFrame();
  assert.deepEqual(firstDelta, { type: "delta", turnId, text: "Sparky replied." });
  assert.ok(Number.isInteger(sdkFirstTextMs) && sdkFirstTextMs >= 0 && sdkFirstTextMs <= 120_000);
  await sdkFinished.promise;
  end();
  let answerReady = false;
  for (;;) {
    const response = await receiveReplyFrame();
    assert.equal(response.turnId, turnId);
    if (response.type === "answerReady") {
      assert.equal(answerReady, false);
      answerReady = true;
      continue;
    }
    if (response.type === "complete") {
      assert.ok(answerReady);
      assert.equal(response.text, "Sparky replied.");
      const observed = (phase) =>
        response.sdkToolExposure.find((snapshot) => snapshot.phase === phase)?.tools;
      const dispatch = observed("dispatch");
      for (const snapshot of response.sdkToolExposure) {
        assert.ok(!snapshot.tools?.some(({ name }) => bannedGithubProductTool.test(name)));
      }
      assert.ok(dispatch?.some(({ name }) => name === "web_fetch"));
      assert.ok(dispatch.some(({ name }) => name === "gmail_search_threads"));
      assert.ok(dispatch.some(({ name }) => name === "alcove_browser-browser_navigate"));
      assert.ok(dispatch.some(({ name }) => name.endsWith("browser_click")));
      for (const snapshot of response.sdkToolExposure) {
        assert.ok(
          snapshot.tools?.every(({ deferLoading }) => deferLoading !== true),
          "With Tool Search disabled the SDK must not defer any tool.",
        );
      }
      const firstResponse = response.sdkToolExposure.find(
        ({ phase }) => phase === "first-response",
      );
      const profile = firstResponse?.promptProfile;
      assert.ok(profile?.systemTokens > 0);
      assert.equal(profile.customInstructionTokens, 0);
      const grep = profile.tools.find(({ name }) => name === "grep");
      assert.ok(grep?.schemaBytes > 0 && grep.tokens > 0);
      break;
    }
    assert.equal(response.type, "delta", `Unexpected terminal frame: ${response.type}`);
  }
  turnId = "stop-browser-turn";
  send({
    type: "turn",
    turnId,
    model: `sparky/${model}`,
    prompt: "Wait for the fixture.",
    tools: [],
  });
  const stopRequest = await readRequest();
  callTool(stopRequest.requestId, "wait-until-stopped", "alcove_browser-browser_evaluate", {
    function: "() => new Promise(() => {})",
  })();
  const pendingRequest = await waiting.promise;
  const stopping = sdkSession.abort();
  assert.equal(await cancelled.promise, pendingRequest, "Stop must cancel the same MCP request.");
  await stopping;
  for (;;) {
    const frame = await receive();
    assert.equal(frame.turnId, turnId);
    if (frame.type === "requestFailed" || frame.type === "complete") {
      break;
    }
  }
  send({ type: "close" });
  await worker;
});
