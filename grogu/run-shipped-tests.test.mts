import assert from "node:assert/strict";
import { test } from "node:test";
import { readTestSelectorImportNames } from "../scripts/lib/test-selector-source-facts.mts";
import { shippedTestOwner, shippedTestRunner } from "./run-shipped-tests.mts";

test("resolves the last qualified stem and direct imports to shipped owners only", () => {
  const shipped = new Set(["src/sessions/history.ts", "packages/core/src/index.ts"]);
  const pick = (file: string, source = "") => shippedTestOwner(file, () => source, shipped);
  assert.equal(pick("src/sessions/history.privacy.isolated.test.ts"), "src/sessions/history.ts");
  assert.equal(
    pick("src/alternate.test.ts", 'const run = () => import("./sessions/history.js");'),
    "src/sessions/history.ts",
  );
  assert.equal(
    pick("packages/other/src/behavior.test.ts", 'import { read } from "../../core/src/index.js";'),
    "packages/core/src/index.ts",
  );
  assert.equal(pick("src/sessions/deleted.test.ts", 'import "./sessions/deleted.js";'), undefined);
});

test("a deferred owner cannot hide a direct import of a priority source", () => {
  const priorityOwner = "src/state/store.ts";
  const namedOwner = "src/legacy/service.ts";
  const earlierImport = "src/legacy/bridge.ts";
  const shipped = new Set([namedOwner, earlierImport, priorityOwner]);
  const readSource = () =>
    'import { bridge } from "./bridge.js";\nimport { store } from "../state/store.js";';
  const priority = new Set([priorityOwner]);

  assert.equal(
    shippedTestOwner("src/legacy/service.test.ts", readSource, shipped, [], priority),
    priorityOwner,
  );
  assert.equal(
    shippedTestOwner("src/legacy/behavior.test.ts", readSource, shipped, [], priority),
    priorityOwner,
  );
  assert.equal(
    shippedTestOwner("src/legacy/service.test.ts", () => "", shipped, [], priority),
    namedOwner,
  );
});

test("keeps app package test runners and leaves Gateway boot fixtures and E2E to separate lanes", () => {
  const native = readTestSelectorImportNames('import { test } from "node:test";');
  const mixed = new Map([
    ["node:test", ["name:mock"]],
    ["vitest", ["name:it"]],
  ]);
  const bootsGateway = readTestSelectorImportNames(
    'import { startGatewayServer } from "../gateway/server.js";',
  );
  assert.equal(shippedTestRunner("packages/widget-host/protected-host.test.mjs", native), "node");
  assert.equal(shippedTestRunner("src/infra/worker.test.ts", mixed), "vitest");
  assert.equal(shippedTestRunner("src/agents/automation.test.ts", bootsGateway), undefined);
  assert.equal(
    shippedTestRunner("src/gateway/gateway-wizard-cancel.e2e.test.ts", mixed),
    undefined,
  );
  assert.equal(shippedTestRunner("src/plugins/loader.test.ts", mixed), undefined);
});
