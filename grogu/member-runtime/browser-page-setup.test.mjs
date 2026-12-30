import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserScriptPhases, readBrowserScriptPhases } from "./browser-page-setup.mjs";

test("script timing counts overlapping operations once per phase and omits operation details", () => {
  let now = 0;
  const timing = createBrowserScriptPhases(() => now);
  const first = {};
  const second = {};
  const wait = {};
  timing.tabs(2);
  timing.begin(first, "goto");
  now = 10;
  timing.begin(second, "goto");
  timing.begin(wait, "waitForTimeout");
  now = 20;
  timing.end(first);
  timing.tabs(3);
  now = 25;
  timing.end(wait);
  timing.tabs(2);
  now = 40;
  assert.deepEqual(timing.receipt(), {
    navigation_ms: 40,
    sleep_ms: 15,
    wait_ms: 0,
    read_ms: 0,
    screenshot_ms: 0,
    tab_count: 3,
  });
  timing.end(second);
});

test("script timing rejects metadata with URL, missing value, or nonnumeric duration", () => {
  const receipt = createBrowserScriptPhases().receipt();
  assert.deepEqual(readBrowserScriptPhases(receipt), receipt);
  assert.equal(readBrowserScriptPhases({ ...receipt, url: "https://example.test/" }), undefined);
  assert.equal(readBrowserScriptPhases({ ...receipt, read_ms: "10" }), undefined);
  const { wait_ms: _wait, ...incomplete } = receipt;
  assert.equal(readBrowserScriptPhases(incomplete), undefined);
});
