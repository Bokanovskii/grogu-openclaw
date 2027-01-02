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
