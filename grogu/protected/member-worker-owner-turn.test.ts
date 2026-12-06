import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ProtectedError } from "./errors.js";
import { MemberWorkerFailure } from "./member-worker-contract.js";
import { createOwnerWorkerInference } from "./member-worker-owner-inference.js";
import { exchangeOwnerWorkerTurn } from "./member-worker-owner-turn.js";

test("a worker that cannot settle after inference fails instead of polling forever", async (t) => {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  let reads = 0;
  await assert.rejects(
    exchangeOwnerWorkerTurn({
      jobId: "job",
      model: "synthetic",
      prompt: "Reply.",
      signal: t.signal,
      async *infer() {
        yield Buffer.from("response");
      },
      onEvent() {
        assert.fail("The failed worker delivered no events.");
      },
      async command(operation, fields) {
        let payload: object = { accepted: true };
        if (operation.op === "owner.inference") {
          if (operation.action.phase === "poll") {
            payload = { offset: 0, totalBytes: 1, data: "eA==" };
          } else if (operation.action.phase === "finish") {
            finish();
          }
        } else if (operation.op === "workspace.output") {
          await finished;
          assert.equal(++reads, 1, "The failed worker cannot finish draining.");
          payload = { eof: false, data: "", totalBytes: 0 };
        } else if (operation.op === "workspace.status") {
          payload = {
            state: "failed",
            settled: false,
            executionSettled: false,
            workspaceClosed: false,
            exitCode: 0,
            textBytes: 0,
            textTruncated: false,
          };
        }
        return Value.Parse(Type.Object(fields), payload);
      },
    }),
    new MemberWorkerFailure("execution-failed"),
  );
});

test(
  "the owner relay reopens only after the trusted response stream explicitly continues",
  { timeout: 5000 },
  async (t) => {
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    const output = Buffer.from('{"type":"complete","text":"Done"}\n');
    const phases: string[] = [];
    let round = 0;
    const exchange = exchangeOwnerWorkerTurn({
      jobId: "job",
      model: "synthetic",
      prompt: "Record decisions and stage the result.",
      automationTools: [
        { name: "research_topics", description: "Check the admitted topic.", parameters: {} },
      ],
      signal: t.signal,
      async *infer(request) {
        assert.equal(Buffer.from(request).toString(), String(round));
        yield Buffer.from(`response ${round}`);
        return round < 16 ? "continue" : undefined;
      },
      onEvent() {
        assert.fail("This fixture emits only the terminal result.");
      },
      async command(operation, fields) {
        let payload: object;
        switch (operation.op) {
          case "owner.start":
            payload = { accepted: true };
            break;
          case "owner.inference": {
            const action = operation.action;
            phases.push(action.phase);
            if (action.phase === "poll") {
              payload = {
                offset: 0,
                totalBytes: Buffer.byteLength(String(round)),
                data: Buffer.from(String(round)).toString("base64"),
              };
            } else {
              if (action.phase === "continue") {
                round++;
              } else if (action.phase === "finish") {
                finish();
              } else if (action.phase === "data") {
                assert.equal(Buffer.from(action.data, "base64").toString(), `response ${round}`);
              }
              payload = { accepted: true };
            }
            break;
          }
          case "workspace.output":
            await finished;
            payload = { data: output.toString("base64"), eof: true, totalBytes: output.length };
            break;
          case "workspace.status":
            payload = {
              state: "exited",
              settled: true,
              executionSettled: true,
              workspaceClosed: false,
              exitCode: 0,
              textBytes: output.length,
              textTruncated: false,
            };
            break;
          default:
            assert.fail(`Unexpected operation ${operation.op}.`);
        }
        return Value.Parse(Type.Object(fields), payload);
      },
    });
    t.signal.addEventListener("abort", () => finish(), { once: true });
    assert.equal(await exchange, "Done");
    assert.deepEqual(
      phases,
      Array.from({ length: 17 }, (_, index) => [
        "poll",
        "status",
        "data",
        index < 16 ? "continue" : "finish",
      ]).flat(),
    );
  },
);

test("legacy SDK timeout is reported only after terminal worker settlement", async (t) => {
  for (const executionSettled of [true, false]) {
    const output = Buffer.from('{"type":"timeout"}\n');
    await assert.rejects(
      exchangeOwnerWorkerTurn({
        jobId: "job",
        model: "synthetic",
        prompt: "Reply.",
        signal: t.signal,
        async *infer() {},
        onEvent: () => assert.fail("A timeout is not a progress event."),
        async command(operation, fields) {
          let payload: object;
          switch (operation.op) {
            case "owner.start":
              payload = { accepted: true };
              break;
            case "owner.inference":
              payload = { pending: true };
              break;
            case "workspace.output":
              payload = {
                data: output.toString("base64"),
                eof: true,
                totalBytes: output.length,
              };
              break;
            case "workspace.status":
              payload = {
                state: "exited",
                settled: executionSettled,
                executionSettled,
                workspaceClosed: false,
                exitCode: 0,
                textBytes: output.length,
                textTruncated: false,
              };
              break;
            default:
              assert.fail(`Unexpected operation ${operation.op}.`);
          }
          return Value.Parse(Type.Object(fields), payload);
        },
      }),
      executionSettled
        ? (error) => error instanceof ProtectedError && error.code === "provider_timeout"
        : new MemberWorkerFailure("execution-failed"),
    );
  }
});

test("connector revocation during the status acknowledgment blocks worker delivery", async (t) => {
  const model = "synthetic";
  const call = {
    type: "function_call",
    status: "completed",
    call_id: "call_mail",
    name: "gmail_search_threads",
    arguments: "{}",
  };
  const requests = [
    { model, stream: true, messages: [{ role: "user", content: "Read the inbox." }] },
    { type: "alcove.tool", id: call.call_id, name: call.name, arguments: {} },
  ].map((request) => Buffer.from(JSON.stringify(request)));
  let revoked = false;
  let round = 0;
  const received: string[] = [];
  const revokedError = new Error("Synthetic connector grant revoked.");
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    provider: "github-copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    model,
    resolveCredential: async () => "synthetic",
    mainConnectors: {
      names: ["gmail_search_threads"],
      async read() {
        return { status: "ok", text: "Synthetic private inbox result." };
      },
      assertReleaseCurrent() {
        if (revoked) {
          throw revokedError;
        }
      },
    },
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: { status: "completed", output: [call] },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const output = Buffer.from('{"type":"complete","text":"Done"}\n');
  const exchange = exchangeOwnerWorkerTurn({
    jobId: "job",
    model,
    prompt: "Read the inbox.",
    signal: t.signal,
    infer,
    onEvent() {},
    async command(operation, fields, assertReleaseCurrent) {
      let payload: object = { accepted: true };
      if (operation.op === "owner.inference") {
        const { action } = operation;
        if (action.phase === "poll") {
          const bytes = requests[round];
          assert.ok(bytes);
          payload = { offset: 0, totalBytes: bytes.length, data: bytes.toString("base64") };
        } else if (action.phase === "continue") {
          round++;
        } else if (action.phase === "status" && round === 1) {
          revoked = true;
        } else if (action.phase === "data") {
          assertReleaseCurrent?.();
          received.push(Buffer.from(action.data, "base64").toString());
        }
      } else if (operation.op === "workspace.output") {
        payload = { data: output.toString("base64"), eof: true, totalBytes: output.length };
      } else if (operation.op === "workspace.status") {
        payload = {
          state: "exited",
          settled: true,
          executionSettled: true,
          workspaceClosed: false,
          exitCode: 0,
          textBytes: output.length,
          textTruncated: false,
        };
      }
      return Value.Parse(Type.Object(fields), payload);
    },
  });
  await assert.rejects(exchange, revokedError);
  assert.equal(round, 1);
  assert.ok(received.some((frame) => frame.includes("call_mail")));
  assert.ok(received.every((frame) => !frame.includes("Synthetic private inbox result.")));
});
