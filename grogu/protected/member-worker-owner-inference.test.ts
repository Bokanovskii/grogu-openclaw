import assert from "node:assert/strict";
import { test } from "node:test";
import { createProtectedAgentCatalog } from "./agents.js";
import { AlcoveBrowserOpenParametersSchema } from "./alcove-browser/contract.js";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./automations-chat/contract.js";
import { createNotificationDecisionTool } from "./automations-chat/notification-decision.js";
import { OWNER_WORKER_EXTENDED_PROMPT } from "./member-worker-contract.js";
import { createOwnerWorkerInference } from "./member-worker-owner-inference.js";

const request = (model: string) =>
  Buffer.from(
    JSON.stringify({
      model,
      stream: true,
      messages: [{ role: "user", content: "Hi", name: "untrusted" }],
      url: "https://not-the-provider.invalid",
      authorization: "untrusted",
      enable_thinking: true,
    }),
  );

const noScriptInstruction = {
  role: "system",
  content:
    "Script execution is unavailable in this chat. If asked to run a script, say you cannot run it here. Do not claim that any script ran or invent results.",
};

test("owner automation decisions execute only the exact completed call and cannot be replayed", async (t) => {
  const model = "fixture-model";
  const decisions: boolean[] = [];
  const tool = createNotificationDecisionTool({
    assertInvocationCurrent: () => t.signal.throwIfAborted(),
    toolRuntimeBindings: {
      [AUTOMATIONS_CHAT_PLUGIN_ID]: {
        decideNotification: (notify: boolean) => decisions.push(notify),
      },
    },
  });
  assert.ok(tool);
  const call = {
    type: "function_call",
    call_id: "call_notify",
    name: tool.name,
    arguments: '{"notify":false}',
    status: "completed",
  };
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    provider: "github-copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    model,
    resolveCredential: async () => "synthetic",
    automationTools: [tool],
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: { status: "completed", output: [call] },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const invoke = (notify: boolean) =>
    infer(
      Buffer.from(
        JSON.stringify({
          type: "alcove.tool",
          id: call.call_id,
          name: call.name,
          arguments: { notify },
        }),
      ),
      t.signal,
    );
  await assert.rejects(invoke(false).next(), { code: "invalid_request" });
  for await (const _ of infer(request(model), t.signal)) {
    // The tool is admitted only after the provider response settles.
  }
  await assert.rejects(invoke(true).next(), { code: "invalid_request" });
  assert.deepEqual(decisions, []);
  const result: Uint8Array[] = [];
  for await (const frame of invoke(false)) {
    result.push(frame);
  }
  assert.match(Buffer.concat(result).toString(), /decided/);
  await assert.rejects(invoke(false).next(), { code: "invalid_request" });
  assert.deepEqual(decisions, [false]);
});

test("owner inference advertises browser tools and returns the host's public page result", async (t) => {
  const model = "fixture-model";
  const args = { url: "https://example.test/" };
  const tool = {
    name: "browser_open",
    description: "Open a public page.",
    parameters: AlcoveBrowserOpenParametersSchema,
    async execute(id: string, input: unknown) {
      assert.equal(id, "call_open");
      assert.deepEqual(input, args);
      return { content: [{ type: "text", text: "Synthetic public page." }] };
    },
  };
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    provider: "github-copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    model,
    resolveCredential: async () => "synthetic",
    automationTools: [tool],
    fetch: async (_url, init) => {
      assert.deepEqual(
        JSON.parse(String(init?.body)).tools.map(({ name }: { name: string }) => name),
        ["browser_open"],
      );
      return new Response(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "function_call",
                status: "completed",
                call_id: "call_open",
                name: tool.name,
                arguments: JSON.stringify(args),
              },
            ],
          },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  for await (const _ of infer(request(model), t.signal)) {
    // Let the provider finish issuing its tool call.
  }
  const frames: Uint8Array[] = [];
  for await (const frame of infer(
    Buffer.from(
      JSON.stringify({ type: "alcove.tool", id: "call_open", name: tool.name, arguments: args }),
    ),
    t.signal,
  )) {
    frames.push(frame);
  }
  assert.match(Buffer.concat(frames).toString(), /Synthetic public page\./u);
});

test("owner connector results retain their grant and do not remove public tools", async (t) => {
  const model = "fixture-model";
  const call = {
    type: "function_call",
    status: "completed",
    call_id: "call_connector",
    name: "recent_messages",
    arguments: "{}",
  };
  for (const revoked of [false, true]) {
    let released = false;
    let requests = 0;
    const infer = createOwnerWorkerInference({
      authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
      provider: "github-copilot",
      baseUrl: "https://api.individual.githubcopilot.com",
      model,
      resolveCredential: async () => "synthetic",
      webSearch: async () => "Synthetic public search result.",
      mainConnectors: {
        names: ["calendar_list_events", "recent_messages"],
        async read(name) {
          assert.equal(name, "recent_messages");
          return { status: "ok", text: "Synthetic connector result." };
        },
        assertReleaseCurrent(name) {
          assert.equal(name, "recent_messages");
          if (released && revoked) {
            throw new Error("Synthetic connector grant revoked.");
          }
        },
      },
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        assert.deepEqual(
          body.tools.map(({ name }: { name: string }) => name),
          ["web_search", "recent_messages"],
        );
        if (++requests === 2) {
          assert.match(body.input.at(-1).output, /Synthetic connector result/u);
          assert.doesNotMatch(body.input.at(-1).output, /guest copy/u);
        }
        return new Response(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output: requests === 1 ? [call] : [],
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const collect = async (bytes: Uint8Array) => {
      const frames: Uint8Array[] = [];
      for await (const frame of infer(bytes, t.signal)) {
        frames.push(frame);
      }
      return Buffer.concat(frames).toString();
    };
    const encode = (input: object) => Buffer.from(JSON.stringify(input));
    await collect(request(model));
    assert.match(
      await collect(
        encode({ type: "alcove.tool", id: call.call_id, name: call.name, arguments: {} }),
      ),
      /Synthetic connector result/u,
    );
    released = true;
    const followUp = encode({
      model,
      stream: true,
      messages: [{ role: "tool", tool_call_id: call.call_id, content: "guest copy" }],
    });
    if (revoked) {
      await assert.rejects(collect(followUp), /Synthetic connector grant revoked/u);
      assert.equal(requests, 1);
    } else {
      await collect(followUp);
      assert.equal(requests, 2);
    }
  }
});

test("owner Copilot OAuth translates Responses into the installed SDK stream", async (t) => {
  const model = "gpt-6-luna";
  const summaries: string[] = [];
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    provider: "github-copilot",
    reasoningEffort: "medium",
    async onReasoningSummary(text: string) {
      summaries.push(text);
    },
    baseUrl: "https://api.individual.githubcopilot.com",
    model,
    resolveCredential: async () => "fixture-oauth-token",
    fetch: async (target, init) => {
      assert.equal(String(target), "https://api.individual.githubcopilot.com/responses");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-oauth-token");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model,
        input: [noScriptInstruction, { role: "user", content: "Hi" }],
        stream: true,
        store: false,
        reasoning: { effort: "medium", summary: "auto" },
      });
      return new Response(
        [
          'data: {"type":"response.reasoning_text.delta","delta":"Private reasoning."}\n\n',
          'data: {"type":"response.reasoning_summary_text.delta","delta":"Checking the answer."}\n\n',
          'data: {"type":"response.reasoning_summary_text.done","text":"Checking the answer. Verified."}\n\n',
          'data: {"type":"response.reasoning_summary_part.done","part":{"type":"summary_text","text":"Checking the answer. Verified."}}\n\n',
          'data: {"type":"response.output_text.delta","delta":"Hi back."}\n\n',
          'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"reasoning","summary":[{"type":"summary_text","text":"Checking sources."}],"content":[{"type":"reasoning_text","text":"Private item."}]}}\n\n',
          'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"Checking the answer. Verified."}]},{"type":"reasoning","summary":[{"type":"summary_text","text":"Checking sources."}]},{"type":"reasoning","summary":[{"type":"summary_text","text":"Final summary."}],"encrypted_content":"private"}],"usage":{"input_tokens":7,"output_tokens":2,"total_tokens":9}}}\n\n',
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const frames = [];
  for await (const frame of infer(request(model), t.signal)) {
    assert.equal(summaries[0], "Checking the answer.");
    frames.push(...Buffer.from(frame).toString().trim().split("\n\n"));
  }
  assert.equal(frames.pop(), "data: [DONE]");
  const events = frames.map((frame) => JSON.parse(frame.slice("data: ".length)));
  assert.equal(events[0].choices[0].delta.content, "Hi back.");
  assert.equal(events[1].choices[0].finish_reason, "stop");
  assert.equal(events[2].usage.total_tokens, 9);
  assert.deepEqual(summaries, [
    "Checking the answer.",
    " Verified.",
    "\n\nChecking sources.",
    "\n\nFinal summary.",
  ]);
  assert.doesNotMatch(frames.join(""), /Private|summary|Checking/u);
});

test("owner extended context rejects an oversized provider request before credentials or dispatch", async (t) => {
  const model = "fixture-model";
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    provider: "github-copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    model,
    extendedContext: {
      prompt: '"'.repeat(10_000),
      size: 20_000,
      maxOutputTokens: 1024,
    },
    resolveCredential: async () => assert.fail("Oversized input must not resolve credentials."),
    fetch: async () => assert.fail("Oversized input must not reach Copilot."),
  });
  const guest = Buffer.from(
    JSON.stringify({
      model,
      stream: true,
      messages: [{ role: "user", content: OWNER_WORKER_EXTENDED_PROMPT }],
    }),
  );
  await assert.rejects(infer(guest, t.signal).next(), {
    code: "invalid_request",
    message: "This turn exceeds its Copilot context budget.",
  });
});

test("owner inference binds model and destination and honors a long Retry-After without replay", async (t) => {
  let dispatches = 0;
  const failures: unknown[] = [];
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    onProviderFailure: (event) => failures.push(event),
    resolveCredential: async () => "fixture-token",
    fetch: async (target, init) => {
      dispatches++;
      assert.equal(String(target), "https://provider.invalid/v1/chat/completions");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: "owner-model",
        messages: [noScriptInstruction, { role: "user", content: "Hi" }],
        stream: true,
        stream_options: { include_usage: true },
        enable_thinking: false,
      });
      return new Response("private provider details", {
        status: 429,
        headers: { "retry-after": "120" },
      });
    },
  });
  await assert.rejects(infer(request("other-model"), t.signal).next(), { code: "invalid_request" });
  assert.equal(dispatches, 0);
  await assert.rejects(infer(request("owner-model"), t.signal).next(), {
    code: "provider_busy",
    message: "The model provider is busy.",
  });
  await assert.rejects(infer(request("owner-model"), t.signal).next(), { code: "conflict" });
  assert.equal(dispatches, 1);
  assert.deepEqual(failures, [{ status: 429, retryAfterSeconds: 120, attempt: 1 }]);
});

test("owner inference bounds retries and logs each upstream refusal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const failures: unknown[] = [];
  const announced = Promise.withResolvers<void>();
  const retried = Promise.withResolvers<void>();
  let calls = 0;
  let revalidations = 0;
  const infer = createOwnerWorkerInference({
    authority: {
      signal: t.signal,
      assertCurrent() {},
      async revalidate() {
        revalidations++;
      },
    },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => "fixture-token",
    onProviderFailure(event) {
      failures.push(event);
      announced.resolve();
      if (event.attempt === 2) {
        retried.resolve();
      }
    },
    fetch: async () =>
      ++calls === 1
        ? new Response(null, { status: 429, headers: { "retry-after": "1" } })
        : new Response(null, { status: 503 }),
  });
  const rejected = assert.rejects(infer(request("owner-model"), t.signal).next(), {
    code: "provider_busy",
  });
  await announced.promise;
  await setImmediate();
  t.mock.timers.tick(999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await retried.promise;
  await setImmediate();
  t.mock.timers.tick(1000);
  await rejected;
  assert.equal(calls, 3);
  assert.equal(revalidations, 3);
  assert.deepEqual(failures, [
    { status: 429, retryAfterSeconds: 1, attempt: 1 },
    { status: 503, retryAfterSeconds: null, attempt: 2 },
    { status: 503, retryAfterSeconds: null, attempt: 3 },
  ]);
});

test("owner inference does not retry with a credential revoked during backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const announced = Promise.withResolvers<void>();
  let calls = 0;
  let credential = "fixture-token";
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => credential,
    onProviderFailure: () => announced.resolve(),
    fetch: async () => {
      calls++;
      return new Response(null, { status: 503 });
    },
  });
  const rejected = assert.rejects(infer(request("owner-model"), t.signal).next(), {
    code: "provider_credential_required",
  });
  await announced.promise;
  await setImmediate();
  credential = "";
  t.mock.timers.tick(1000);
  await rejected;
  assert.equal(calls, 1);
});

test("owner search retries a rejected continuation without replaying the search", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rejectedContinuation = Promise.withResolvers<void>();
  const model = "gpt-6-luna";
  const call = {
    type: "function_call",
    call_id: "call_1",
    name: "web_search",
    arguments: '{"query":"public weather"}',
  };
  const output = "Host-owned search result";
  const reasoning = {
    type: "reasoning",
    id: "rs_1",
    encrypted_content: "opaque-provider-reasoning",
    summary: [{ type: "summary_text", text: "Reviewing the question." }],
  };
  const idlessReasoning = { type: "reasoning", encrypted_content: "opaque-idless-reasoning" };
  const boundReasoning = {
    type: "reasoning",
    id: Buffer.from("fixture connection-scoped reasoning").toString("base64"),
    encrypted_content: "opaque-connection-reasoning",
    status: null,
  };
  const measured: Array<[number | undefined, number | undefined, number | undefined]> = [];
  let dispatches = 0;
  let searches = 0;
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    provider: "github-copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    model,
    reasoningEffort: "medium",
    onProviderFailure: () => rejectedContinuation.resolve(),
    onProviderUsage: ({ input, output: generated, cacheRead }) =>
      measured.push([input, generated, cacheRead]),
    resolveCredential: async () => "fixture-oauth-token",
    webSearch: async (id, query) => {
      searches++;
      assert.deepEqual(measured, [[9, 3, 2]]);
      assert.equal(id, call.call_id);
      assert.equal(query, "public weather");
      return output;
    },
    fetch: async (_target, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(new Headers(init?.headers).get("x-initiator"), dispatches ? "agent" : "user");
      assert.deepEqual(
        body.tools.map((tool: { name: string }) => tool.name),
        ["web_search"],
      );
      assert.equal(body.parallel_tool_calls, false);
      assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
      dispatches++;
      if (dispatches > 1) {
        assert.deepEqual(body.input, [
          noScriptInstruction,
          { role: "user", content: "Hi" },
          { ...reasoning, summary: [] },
          { ...idlessReasoning, summary: [] },
          { ...idlessReasoning, encrypted_content: boundReasoning.encrypted_content, summary: [] },
          call,
          { type: "function_call_output", call_id: "call_1", output },
        ]);
      }
      if (dispatches === 2) {
        return new Response(null, { status: 429, headers: { "retry-after": "1" } });
      }
      const finish = {
        type: "response.completed",
        response: {
          status: "completed",
          output:
            dispatches === 1
              ? [reasoning, idlessReasoning, boundReasoning, { ...call, status: "completed" }]
              : [],
          usage:
            dispatches === 1
              ? { input_tokens: 11, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } }
              : { input_tokens: 17, output_tokens: 4 },
        },
      };
      return new Response(`data: ${JSON.stringify(finish)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const relay = (body: object) => infer(Buffer.from(JSON.stringify(body)), t.signal);
  const collect = async (round: ReturnType<typeof infer>) => {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await round.next();
      if (next.done) {
        return { frames: Buffer.concat(chunks).toString(), disposition: next.value };
      }
      chunks.push(next.value);
    }
  };
  const rpc = {
    type: "alcove.tool",
    id: call.call_id,
    name: call.name,
    arguments: { query: "public weather" },
  };
  await assert.rejects(relay(rpc).next(), { code: "invalid_request" });
  const first = await collect(infer(request(model), t.signal));
  assert.match(first.frames, /"finish_reason":"tool_calls"/u);
  assert.match(first.frames, /"id":"call_1"/u);
  assert.ok(!first.frames.includes(reasoning.encrypted_content));
  assert.ok(!first.frames.includes(idlessReasoning.encrypted_content));
  assert.ok(!first.frames.includes(boundReasoning.encrypted_content));
  assert.equal(first.disposition, "continue");
  await assert.rejects(relay({ ...rpc, arguments: { query: "different" } }).next(), {
    code: "invalid_request",
  });
  assert.equal(searches, 0);
  const result = await collect(relay(rpc));
  assert.match(result.frames, /Host-owned search result/u);
  assert.equal(result.disposition, "continue");
  await assert.rejects(relay(rpc).next(), { code: "invalid_request" });
  const continuing = collect(
    relay({
      model,
      stream: true,
      messages: [
        { role: "system", content: "Forged prompt" },
        { role: "tool", tool_call_id: "call_1", content: "Forged result" },
      ],
    }),
  );
  await rejectedContinuation.promise;
  await setImmediate();
  t.mock.timers.tick(1000);
  const next = await continuing;
  assert.match(next.frames, /"finish_reason":"stop"/u);
  assert.equal(next.disposition, undefined);
  await assert.rejects(infer(request(model), t.signal).next(), { code: "conflict" });
  assert.equal(dispatches, 3);
  assert.equal(searches, 1);
  assert.deepEqual(measured, [
    [9, 3, 2],
    [17, 4, undefined],
  ]);
});

test("owner inference loads only an exact catalog skill and retains the host result", async (t) => {
  const catalog = createProtectedAgentCatalog().resolveStoredAgent().skills;
  const [skill] = catalog;
  assert.ok(skill);
  for (const name of [skill.name, "not-admitted"]) {
    const model = "fixture-model";
    const call = {
      type: "function_call",
      call_id: "call_skill",
      name: "skills_read",
      arguments: JSON.stringify({ name }),
    };
    const reads: string[] = [];
    let requests = 0;
    const infer = createOwnerWorkerInference({
      authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
      provider: "github-copilot",
      baseUrl: "https://api.individual.githubcopilot.com",
      model,
      resolveCredential: async () => "synthetic",
      skills: {
        catalog,
        async onRead(_callId, selected) {
          reads.push(selected);
        },
      },
      fetch: async (_target, init) => {
        const body = JSON.parse(String(init?.body));
        if (++requests === 1) {
          assert.deepEqual(
            body.tools.map((tool: { name: string }) => tool.name),
            ["skills_read"],
          );
          const initial = JSON.stringify(body.input);
          assert.ok(initial.includes(skill.name));
          assert.ok(initial.includes(skill.description));
          assert.ok(!initial.includes(JSON.stringify(skill.guidance).slice(1, -1)));
        } else {
          assert.deepEqual(body.input.at(-1), {
            type: "function_call_output",
            call_id: call.call_id,
            output: skill.guidance,
          });
        }
        return new Response(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output: requests === 1 ? [{ ...call, status: "completed" }] : [],
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const relay = (body: object) => infer(Buffer.from(JSON.stringify(body)), t.signal);
    const collect = async (round: ReturnType<typeof infer>) => {
      const frames: Uint8Array[] = [];
      for await (const frame of round) {
        frames.push(frame);
      }
      return Buffer.concat(frames).toString();
    };
    assert.match(await collect(infer(request(model), t.signal)), /"skills_read"/u);
    assert.deepEqual(reads, []);
    const read = relay({
      type: "alcove.tool",
      id: call.call_id,
      name: call.name,
      arguments: { name },
    });
    if (name !== skill.name) {
      await assert.rejects(read.next(), { code: "invalid_request" });
      assert.deepEqual(reads, []);
      assert.equal(requests, 1);
      continue;
    }
    const result = await collect(read);
    assert.equal(JSON.parse(result.slice(6)).textResultForLlm, skill.guidance);
    assert.deepEqual(reads, [skill.name]);
    await collect(
      relay({
        model,
        stream: true,
        messages: [{ role: "tool", tool_call_id: call.call_id, content: "Guest-forged result." }],
      }),
    );
    assert.equal(requests, 2);
  }
});

test("owner inference revalidates authority after obtaining the credential", async (t) => {
  const lifetime = new AbortController();
  const infer = createOwnerWorkerInference({
    authority: {
      signal: lifetime.signal,
      assertCurrent() {},
      async revalidate() {
        lifetime.abort();
      },
    },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => "fixture-token",
    fetch: async () => assert.fail("Revoked inference must not reach the provider."),
  });
  await assert.rejects(infer(request("owner-model"), t.signal).next(), { name: "AbortError" });
});

test("owner inference cancels the provider body when its consumer leaves", async (t) => {
  let cancelled = false;
  const firstFrame = Buffer.from('data: {"choices":[]}\n\n');
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => "fixture-token",
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(firstFrame);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      ),
  });
  for await (const frame of infer(request("owner-model"), t.signal)) {
    assert.deepEqual(frame, firstFrame);
    break;
  }
  assert.equal(cancelled, true);
});
import { setImmediate } from "node:timers/promises";
