import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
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

function scriptPage(t, evaluate) {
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
    isDetached() {
      return false;
    }
    async evaluate(probe) {
      if (evaluate) {
        return evaluate(probe);
      }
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
    isClosed: () => false,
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
    async advance(ms, sampleStep = 500) {
      await setImmediate();
      for (let remaining = ms; remaining > 0;) {
        const step = Math.min(sampleStep, remaining);
        remaining -= step;
        now += step;
        t.mock.timers.tick(step);
        await setImmediate();
      }
    },
  };
}

const request = (type, url = "https://example.test/fare") => ({
  resourceType: () => type,
  url: () => url,
});

for (const delay of [6000, 9000, 12000, 18000]) {
  test(`finds a fare after ${delay / 1000}s despite an earlier fast response`, async (t) => {
    const fixture = scriptPage(t);
    const fast = request("fetch");
    const fare = request("xhr");
    fixture.page.emit("request", fast);
    fixture.page.emit("request", fare);
    const target = fixture.run(() => fixture.page.locator("#fare").waitFor({ timeout: 30000 }));
    const outcome = target.catch((error) => error);
    await fixture.advance(1000);
    fixture.page.emit("requestfinished", fast);
    fixture.changeText();
    await fixture.advance(delay - 1000);

    fixture.page.emit("requestfinished", fare);
    fixture.changeText();
    fixture.native.resolve("fare");
    assert.equal(await outcome, "fare");
  });
}

test("a hanging HTTP request stops delaying the quiet window after 15 seconds", async (t) => {
  const fixture = scriptPage(t);
  fixture.page.emit("request", request("script"));
  const wait = fixture.run(() => fixture.page.locator("#missing").waitFor({ timeout: 30000 }));
  let error;
  const outcome = wait.catch((reason) => (error = reason));
  await fixture.advance(7000);
  await fixture.advance(9000, 9000);
  await fixture.advance(6500);
  assert.equal(error, undefined);
  await fixture.advance(500);
  fixture.native.resolve();
  assert.equal((await outcome)?.name, "TimeoutError");
});

test("an old HTTP poll and a pending blob do not block a missing-target hint", async (t) => {
  const fixture = scriptPage(t);
  fixture.page.emit("request", request("fetch"));
  await fixture.advance(4000);
  fixture.page.emit("request", request("script", "blob:https://example.test/loader"));
  const wait = fixture.run(() => fixture.page.locator("#missing").waitFor({ timeout: 16000 }));
  const outcome = assert.rejects(wait, {
    name: "TimeoutError",
    message: /Fare search; Flights/,
  });
  await fixture.advance(9000);
  fixture.native.resolve();
  await outcome;
});

test("a navigation that interrupts sampling restarts the quiet window", async (t) => {
  let navigating = false;
  const fixture = scriptPage(t, () => {
    if (navigating) {
      throw new Error("Execution context was destroyed, most likely because of a navigation.");
    }
    return { document: 1, ready: true, hash: 0, title: "Fare search", headings: ["Flights"] };
  });
  const wait = fixture.run(() => fixture.page.locator("#missing").waitFor({ timeout: 30000 }));
  let error;
  const outcome = wait.catch((reason) => (error = reason));
  await fixture.advance(7000);
  navigating = true;
  await fixture.advance(500);
  navigating = false;
  await fixture.advance(7500);
  assert.equal(error, undefined);
  await fixture.advance(1000);
  fixture.native.resolve();
  assert.equal((await outcome)?.name, "TimeoutError");
});

test("only visible loading indicators delay the early timeout", async (t) => {
  const element = (opacity, parentOpacity = 1, innerText = "") => ({
    getClientRects: () => [{ width: 100, height: 4 }],
    checkVisibility: ({ opacityProperty }) => !opacityProperty || opacity * parentOpacity > 0,
    innerText,
  });
  const invisible = [element(0), element(1, 0)];
  let loading = [...invisible, element(1)];
  const document = {
    readyState: "complete",
    title: "Fare search",
    body: { innerText: "Flights" },
    querySelectorAll: (selector) =>
      selector.includes("progressbar")
        ? loading
        : [element(0, 1, "Hidden"), element(1, 1, "Flights")],
  };
  const fixture = scriptPage(t, (probe) =>
    runInNewContext(`(${probe})()`, {
      document,
      performance: { timeOrigin: 1 },
      getComputedStyle: () => ({ visibility: "visible" }),
    }),
  );
  const wait = fixture.run(() => fixture.page.locator("#missing").waitFor({ timeout: 30000 }));
  let settled = false;
  const outcome = wait.catch((error) => {
    settled = true;
    return error;
  });
  await fixture.advance(9000);
  assert.equal(settled, false);

  loading = invisible;
  await fixture.advance(9000);
  fixture.native.resolve();
  assert.match((await outcome)?.message ?? "", /Page title and headings: Fare search; Flights\.$/u);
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
