import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import configureBrowserPage, {
  browserScriptScope,
  createBrowserScriptPhases,
  readBrowserScriptPhases,
} from "./browser-page-setup.mjs";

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

function scriptPage(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  let hash = 0;
  t.mock.method(performance, "now", () => now);
  const native = Promise.withResolvers();
  const page = new EventEmitter();
  const context = new EventEmitter();
  const frame = new (class {
    page() {
      return page;
    }
    async evaluate() {
      return { document: 1, ready: true, hash, title: "Fare search", headings: ["Flights"] };
    }
    waitForSelector() {
      return native.promise;
    }
  })();
  class Locator {
    _frame = frame;
    constructor(selector) {
      this.selector = selector;
    }
    selectorForQuery() {
      return this.selector;
    }
    waitFor() {
      return native.promise;
    }
  }
  Object.assign(context, {
    pages: () => [page],
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
  });
  Object.assign(page, {
    context: () => context,
    mainFrame: () => frame,
    locator: (selector) => new Locator(selector),
  });
  configureBrowserPage({ page });
  return {
    page,
    native,
    changeText() {
      hash++;
    },
    run: (fn) => browserScriptScope.run(createBrowserScriptPhases(), fn),
    async advance(ms) {
      await setImmediate();
      for (let remaining = ms; remaining > 0;) {
        const step = Math.min(500, remaining);
        remaining -= step;
        now += step;
        t.mock.timers.tick(step);
        await setImmediate();
      }
    },
  };
}

test("a new slow fare request stays busy after a fast request changes the text", async (t) => {
  const fixture = scriptPage(t);
  const fast = { resourceType: () => "fetch" };
  const fare = { resourceType: () => "xhr" };
  fixture.page.emit("request", fast);
  fixture.page.emit("request", fare);
  const target = fixture.run(() => fixture.page.locator("#fare").waitFor({ timeout: 16000 }));
  // Attach a rejection observer before advancing time to the obsolete early deadline.
  const targetOutcome = target.catch((error) => error);
  await fixture.advance(1000);
  fixture.page.emit("requestfinished", fast);
  fixture.changeText();
  await fixture.advance(11000);

  fixture.page.emit("requestfinished", fare);
  fixture.changeText();
  fixture.native.resolve("fare");
  assert.equal(await targetOutcome, "fare");
});

test("a settled missing target ends a long wait despite an old poll", async (t) => {
  const fixture = scriptPage(t);
  fixture.page.emit("request", { resourceType: () => "fetch" });
  await fixture.advance(4000);
  const wait = fixture.run(() => fixture.page.locator("#missing").waitFor({ timeout: 16000 }));
  const outcome = assert.rejects(wait, {
    name: "TimeoutError",
    message: /Fare search; Flights/,
  });
  await fixture.advance(9000);
  await outcome;
});

test("a locator in an unknown frame keeps the native wait", async (t) => {
  const fixture = scriptPage(t);
  const selector = "iframe >> internal:control=enter-frame >> #fare";
  const wait = fixture.run(() => fixture.page.locator(selector).waitFor({ timeout: 16000 }));
  const outcome = wait.catch((error) => error);
  await fixture.advance(10000);
  fixture.native.resolve("fare");
  assert.equal(await outcome, "fare");
});
