import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openCandidateProofEvidence } from "./candidate-proof-evidence.mjs";

test("candidate cleanup sees retained evidence and never runs after failed collection", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "candidate-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, "receipt.jsonl");
  const state = path.join(root, "disposable.json");
  const evidence = await openCandidateProofEvidence(output);
  t.after(() => evidence.close());
  await writeFile(state, '{"outcome":"failed","httpStatus":503}');
  await evidence.beforeCleanup(
    async () => JSON.parse(await readFile(state, "utf8")),
    async () => {
      assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
        outcome: "failed",
        httpStatus: 503,
      });
      await rm(state);
    },
  );
  await writeFile(state, '{"outcome":"unsettled"}');
  await assert.rejects(
    evidence.beforeCleanup(
      async () => undefined,
      () => rm(state),
    ),
    /evidence was not collected/u,
  );
  await assert.rejects(
    evidence.beforeCleanup(
      async () => ({ outcome: "unrelated" }),
      () => rm(state),
    ),
    /evidence export failure/u,
  );
  assert.equal(await readFile(state, "utf8"), '{"outcome":"unsettled"}');
});

test("candidate cleanup is not called when evidence cannot be written", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "candidate-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "disposable.json");
  await writeFile(state, "{}");
  const evidence = await openCandidateProofEvidence(path.join(root, "receipt.jsonl"));
  await evidence.close();
  await assert.rejects(
    evidence.beforeCleanup(
      async () => ({ outcome: "failed" }),
      () => rm(state),
    ),
    { code: "EBADF" },
  );
  assert.equal(await readFile(state, "utf8"), "{}");
});
