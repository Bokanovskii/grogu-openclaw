#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openCandidateProofEvidence } from "../grogu/deploy/candidate-proof-evidence.mjs";
import { compareTrials, evaluateCase } from "./lib/alcove-eval-core.mjs";
import { assertSupportedModel, openLiveLane } from "./lib/alcove-eval-lane.mjs";
import { createEvalOperations, liveResearchCase } from "./lib/alcove-eval-operations.mjs";

const models = {
  luna: { provider: "github-copilot", id: "gpt-6-luna" },
  haiku: { provider: "github-copilot", id: "claude-haiku-5.5" },
  sparky: { provider: "sparky", id: "qwen3.8-flash-next" },
};

async function input(path, variant) {
  if (!path) {
    return undefined;
  }
  const raw = (await readFile(path, "utf8")).trim();
  if (raw.startsWith('{"event":"matrix"')) {
    const [matrix, ...rows] = raw.split("\n").map(JSON.parse);
    assert.equal(matrix.variant, variant, `The ${variant} witness belongs to a different side.`);
    const key = ({ model, caseId, repeat }) => JSON.stringify([model, caseId, repeat]);
    const settled = new Set(rows.filter(({ event }) => event === "settled").map(key));
    const trials = rows.filter(
      ({ event, model, caseId, repeat }) =>
        event === "trial" && settled.has(key({ model, caseId, repeat })),
    );
    assert.equal(new Set(trials.map(key)).size, trials.length, "The witness repeats a trial.");
    return { matrix, trials };
  }
  return { config: JSON.parse(raw) };
}

async function cases(extra) {
  const dir = new URL("./fixtures/alcove-eval/", import.meta.url);
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json")).toSorted();
  const specs = (
    await Promise.all(
      names.map(async (name) => JSON.parse(await readFile(new URL(name, dir), "utf8"))),
    )
  ).flat();
  if (extra) {
    specs.push(...JSON.parse(await readFile(extra, "utf8")));
  }
  assert.equal(new Set(specs.map(({ id }) => id)).size, specs.length, "Duplicate eval case ID.");
  return specs;
}

async function captureSdkPair(inputs, values) {
  assert(!values.live, "Capture live revisions separately during their authorized windows.");
  assert(values.witness, "Supply a new private witness prefix for the two captures.");
  const sides = ["baseline", "candidate"];
  for (const { config } of inputs) {
    assert.equal(config.kind, "sdk", "Capture both sides at once only with SDK lanes.");
    assert(
      typeof config.cwd === "string" && config.cwd.length > 0,
      "Set cwd to each pinned SDK source directory.",
    );
  }
  const flags = [
    ...(values.cases ? ["--cases", resolve(values.cases)] : []),
    ...values.case.flatMap((id) => ["--case", id]),
    ...values.model.flatMap((name) => ["--model", name]),
    "--repeats",
    values.repeats,
  ];
  const witnesses = sides.map((side) => resolve(`${values.witness}.${side}.jsonl`));
  for (const [index, side] of sides.entries()) {
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-test-module-mocks",
        "--import",
        "./scripts/tsx.mjs",
        fileURLToPath(import.meta.url),
        `--${side}`,
        resolve(values[side]),
        "--witness",
        witnesses[index],
        ...flags,
      ],
      { cwd: resolve(inputs[index].config.cwd), stdio: ["ignore", "ignore", "inherit"] },
    );
    if (child.error) {
      throw child.error;
    }
    assert(child.status === 0 || child.status === 1, `SDK capture interrupted: ${side}.`);
    inputs[index] = await input(witnesses[index], side);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      baseline: { type: "string" },
      candidate: { type: "string" },
      witness: { type: "string" },
      case: { type: "string", multiple: true },
      cases: { type: "string" },
      model: { type: "string", multiple: true },
      repeats: { type: "string", default: "3" },
      live: { type: "boolean" },
      list: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: node scripts/alcove-eval.mjs [--baseline FILE] [--candidate FILE] --case ID --model luna|haiku|sparky [--repeats 3] [--witness NEW_PRIVATE_PATH] [--live]\nUse --list to show case IDs. With two SDK lanes, set cwd in each lane JSON and use --witness as a prefix. A side may also be a verified witness from an earlier run. Use --cases FILE to load additional local SDK cases.",
    );
    return;
  }
  assert(!values.live || !values.cases, "Live runs use only repository cases.");
  const available = await cases(values.cases);
  if (values.list) {
    for (const { id } of available) {
      console.log(id);
    }
    return;
  }
  assert(
    values.case?.length && values.model?.length && (values.baseline || values.candidate),
    "Select cases, models, and at least one pinned side.",
  );
  const inputs = await Promise.all([
    input(values.baseline, "baseline"),
    input(values.candidate, "candidate"),
  ]);
  const specs = values.case.map((caseId) => {
    const spec = available.find(({ id }) => id === caseId);
    assert(spec, `Unknown case: ${caseId}`);
    return spec;
  });
  const requested = [...new Set(values.model)];
  assert(
    requested.every((model) => Object.hasOwn(models, model)),
    "Unknown model.",
  );
  const repeats = Number(values.repeats);
  assert(Number.isSafeInteger(repeats) && repeats >= 1 && repeats <= 10, "Use 1 to 10 repeats.");
  const selection = {
    caseIds: specs.map(({ id }) => id),
    caseDigest: createHash("sha256").update(JSON.stringify(specs)).digest("hex"),
    models: requested.map((name) => ({ name, ...models[name] })),
    repeats,
  };
  assert.equal(new Set(selection.caseIds).size, specs.length, "Select each case once.");
  const active = inputs.filter((side) => side?.config);
  if (active.length === 2) {
    for (const model of requested) {
      assertSupportedModel("sdk", models[model].provider);
    }
    await captureSdkPair(inputs, values);
  }
  const targets = inputs
    .filter(Boolean)
    .map((side) => side.config?.kind ?? side.matrix.identity?.kind);
  assert(
    targets.every((kind) => kind === targets[0] && ["live", "sdk"].includes(kind)),
    "Compare witnesses from the same target: live HTTP or local SDK.",
  );
  for (const side of inputs) {
    if (side?.matrix) {
      assert.deepEqual(
        side.matrix.selection,
        selection,
        "The witness used a different case or model selection.",
      );
      const key = (model, caseId, repeat) => JSON.stringify([model, caseId, repeat]);
      const expected = new Set(
        requested.flatMap((model) =>
          specs.flatMap(({ id }) =>
            Array.from({ length: repeats }, (_, index) => key(model, id, index + 1)),
          ),
        ),
      );
      assert.deepEqual(
        new Set(
          side.trials.map(({ model, caseId, repeat, variant }) => {
            assert.equal(variant, side.matrix.variant, "A trial belongs to the wrong side.");
            return key(model, caseId, repeat);
          }),
        ),
        expected,
        "The witness does not contain exactly the selected settled trials.",
      );
    }
    if (side?.config) {
      assert(values.witness, "Supply a new private witness path for real runs.");
      assert(
        side.config.kind !== "live" || values.live,
        "Live owner-test runs require explicit --live.",
      );
      if (side.config.kind === "live") {
        assert(
          specs.every((spec) => spec.live === true),
          "This case has no live owner-test approval.",
        );
        if (specs.some(({ id }) => id === liveResearchCase)) {
          assert.deepEqual(
            requested,
            ["luna"],
            "The live Research fixture is authorized for Luna only.",
          );
        }
      }
      for (const model of requested) {
        assertSupportedModel(side.config.kind, models[model].provider);
      }
    }
  }
  const output = [];
  for (const [index, side] of inputs.entries()) {
    if (!side) {
      continue;
    }
    const variant = index === 0 ? "baseline" : "candidate";
    if (side.trials) {
      output.push(...side.trials);
      continue;
    }
    const witness = await openCandidateProofEvidence(resolve(values.witness));
    try {
      const live = side.config.kind === "live" ? await openLiveLane(side.config) : undefined;
      const { openSdkLane } = live ? {} : await import("./lib/alcove-eval-sdk.mjs");
      const identity = { kind: side.config.kind, hostCommit: side.config.commit };
      await witness.record({ event: "matrix", variant, identity, selection });
      for (const model of requested) {
        for (const spec of specs) {
          for (let repeat = 1; repeat <= repeats; repeat++) {
            const coordinates = { variant, model, caseId: spec.id, repeat };
            const record = (event) => witness.record({ ...event, ...coordinates });
            const lane = live ?? (await openSdkLane(side.config, models[model]));
            try {
              await lane.verify();
              await lane.admitTrial(spec);
              const { operations, cleanup } = createEvalOperations({
                lane,
                model: models[model],
                record,
                caseId: spec.id,
              });
              let result;
              try {
                result = await evaluateCase(spec, operations, record);
              } catch (error) {
                result = { status: "ungraded", reason: error.message };
              }
              const trial = { event: "trial", ...coordinates, ...result };
              await witness.beforeCleanup(
                () => trial,
                async () => {
                  await lane.verify();
                  await cleanup();
                },
              );
              await lane.verify();
              output.push(trial);
            } finally {
              await lane.dispose?.();
            }
            await record({ event: "settled" });
          }
        }
      }
    } finally {
      await witness.close();
    }
  }
  console.log(JSON.stringify({ comparison: compareTrials(output) }, null, 2));
  if (output.some(({ status }) => status !== "pass")) {
    process.exitCode = 1;
  }
}

await main();
