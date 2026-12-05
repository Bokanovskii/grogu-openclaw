import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { exchangeOwnerWorkerTurn } from "./member-worker-owner-turn.js";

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
