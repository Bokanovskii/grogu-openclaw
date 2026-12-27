import assert from "node:assert/strict";
import { test } from "node:test";
import { compareTrials, evaluateCase } from "./alcove-eval-core.mjs";

test("grades a fresh run against a changing reference and excludes setup metrics", async () => {
  const key = "public-reference";
  const spec = {
    setup: [{ save: "truth", operation: "reference", input: { key } }],
    steps: [{ save: "run", operation: "run", input: { key: { $ref: "truth.key" } } }],
    expect: [
      { path: "run.reply", includes: { $ref: "truth.fact" } },
      { path: "run.kind", equals: "fresh" },
      { path: "run.reply", matches: "regular" },
      { path: "run.error", absent: true },
    ],
  };
  const metrics = {
    refused: 0,
    failed: 0,
    modelCalls: 1,
    inputTokens: 100,
    outputTokens: 12,
    seconds: 0.5,
  };
  const reference = () => ({ value: { key, fact: "$3.35" }, metrics: { ...metrics, refused: 1 } });
  const record = (event) => evidence.push(event);
  const evidence = [];
  function runTrial(reply, refused) {
    return evaluateCase(
      spec,
      {
        reference,
        run(input) {
          assert.equal(input.key, key);
          return { value: { kind: "fresh", reply }, metrics: { ...metrics, refused } };
        },
      },
      record,
    );
  }
  const first = await runTrial("Regular costs $3.35.", 1);
  const second = await runTrial("Regular costs $3.36.", 0);
  assert.equal(first.status, "pass");
  assert.equal(second.status, "fail");
  assert.deepEqual(second.failures, ["run.reply"]);
  const [summary] = compareTrials(
    [first, second, { status: "ungraded" }].map((trial) =>
      Object.assign(trial, { variant: "candidate", model: "synthetic" }),
    ),
  );
  assert.deepEqual(summary, {
    variant: "candidate",
    model: "synthetic",
    passed: 1,
    graded: 2,
    ungraded: 1,
    passRate: 0.5,
    refused: 1,
    failed: 0,
    modelCalls: 2,
    inputTokens: 200,
    outputTokens: 24,
    seconds: 1,
    measuredTrials: 2,
  });
  assert.equal(evidence.length, 4);
});

test("grades a missing persisted proposal without attempting confirmation", async () => {
  const result = await evaluateCase(
    {
      steps: [
        { save: "draft", operation: "draft", input: {} },
        { save: "saved", operation: "confirm", input: { proposal: { $ref: "draft.proposal" } } },
      ],
      expect: [{ path: "saved.automation.id", matches: ".+" }],
    },
    {
      draft: () => ({ value: {}, failure: "no persisted proposal" }),
      confirm: () => assert.fail("Cannot confirm a missing proposal."),
    },
    () => {},
  );
  assert.equal(result.status, "fail");
  assert.deepEqual(result.failures, ["draft: no persisted proposal"]);
});
