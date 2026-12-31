import { AsyncLocalStorage } from "node:async_hooks";
import timers from "node:timers/promises";

export const nativeBrowserTimeouts = { action: 5000, navigation: 60_000 };
export const browserScriptPhaseKey = "ai.grogu.browserScriptPhases";
export const browserScriptScope = new AsyncLocalStorage();

const instrumented = new WeakSet();
const configuredContexts = new WeakSet();
const configuredWaitMethods = new WeakSet();
const pendingByPage = new WeakMap();
// Poll on the client so a background tab need not schedule animation frames.
const sampleMs = 500;
// Give late content time to appear before failing a missing selector.
const selectorQuietMs = 8000;
// Ignore requests already open this long when the wait starts, not newer requests.
const recentRequestMs = 3000;
// A hanging request cannot keep an otherwise idle page busy indefinitely.
const maxPendingRequestMs = 15_000;
const loadingResources = new Set(["document", "script", "xhr", "fetch"]);
let activeContext;
const phases = {
  navigation_ms: new Set(["goto", "goBack", "goForward", "reload", "setContent"]),
  sleep_ms: new Set(["waitForTimeout"]),
  wait_ms: new Set([
    "__waitInfo__",
    "waitForSelector",
    "waitForFunction",
    "waitForLoadState",
    "waitForURL",
  ]),
  read_ms: new Set([
    "evaluateExpression",
    "evaluateExpressionHandle",
    "evalOnSelector",
    "evalOnSelectorAll",
    "querySelector",
    "querySelectorAll",
    "ariaSnapshot",
    "content",
    "count",
    "getAttribute",
    "innerHTML",
    "innerText",
    "inputValue",
    "isChecked",
    "isEnabled",
    "isVisible",
    "textContent",
  ]),
  screenshot_ms: new Set(["screenshot"]),
};
const phaseByMethod = new Map(
  Object.entries(phases).flatMap(([phase, methods]) =>
    [...methods].map((method) => [method, phase]),
  ),
);

export function createBrowserScriptPhases(now = () => performance.now()) {
  const spans = new Map();
  const totals = new Map();
  let tabCount = activeContext?.deref()?.pages().length ?? 0;
  return {
    tabs(count) {
      tabCount = Math.max(tabCount, count);
    },
    begin(zone, method) {
      const phase = phaseByMethod.get(method);
      if (!phase) {
        return;
      }
      const span = totals.get(phase) ?? { active: 0, elapsed: 0, start: 0 };
      if (span.active++ === 0) {
        span.start = now();
      }
      totals.set(phase, span);
      spans.set(zone, span);
    },
    end(zone) {
      const span = spans.get(zone);
      if (!span) {
        return;
      }
      spans.delete(zone);
      if (--span.active === 0) {
        span.elapsed += now() - span.start;
      }
    },
    receipt() {
      const end = now();
      return {
        ...Object.fromEntries(
          Object.keys(phases).map((phase) => {
            const span = totals.get(phase);
            return [
              phase,
              span ? Math.round(span.elapsed + (span.active ? end - span.start : 0)) : 0,
            ];
          }),
        ),
        tab_count: tabCount,
      };
    },
  };
}

export function readBrowserScriptPhases(value) {
  const keys = [...Object.keys(phases), "tab_count"];
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0)
  ) {
    return undefined;
  }
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

function trackPage(page) {
  const pending = new Map();
  pendingByPage.set(page, pending);
  page.on("request", (request) => {
    if (loadingResources.has(request.resourceType()) && /^https?:/iu.test(request.url())) {
      pending.set(request, performance.now());
    }
  });
  const finish = (request) => pending.delete(request);
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
}

function guardSelectorWait(prototype, method, optionIndex, getFrame) {
  const wait = prototype[method];
  if (configuredWaitMethods.has(wait)) {
    return;
  }
  prototype[method] = async function (...args) {
    const options = args[optionIndex];
    if (
      !browserScriptScope.getStore() ||
      !Number.isFinite(options?.timeout) ||
      options.timeout <= selectorQuietMs
    ) {
      return await wait.apply(this, args);
    }
    const frame = getFrame(this);
    const pending = frame && pendingByPage.get(frame.page());
    if (!frame || !pending) {
      return await wait.apply(this, args);
    }

    const abort = new AbortController();
    args[optionIndex] = {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal,
    };
    try {
      const original = wait.apply(this, args);
      return await Promise.race([
        original,
        // A failed observation is not proof of readiness. Playwright owns errors and deadlines.
        browserScriptScope
          .exit(() => observePage(frame, pending, abort.signal))
          .then(
            ({ title, headings }) => {
              const details = [title, ...headings].filter(Boolean).join("; ");
              const error = new Error(
                `The page finished loading, but the element did not reach the requested state.${details ? ` Page title and headings: ${details}.` : ""}`,
              );
              error.name = "TimeoutError";
              throw error;
            },
            () => original,
          ),
      ]);
    } finally {
      abort.abort();
    }
  };
  configuredWaitMethods.add(prototype[method]);
}

async function observePage(frame, pending, signal) {
  const started = performance.now();
  const requestCutoff = started - recentRequestMs;
  let previous;
  let quietSince = started;
  while (true) {
    signal.throwIfAborted();
    const snapshot = await frame
      .evaluate(() => {
        const visible = (element) =>
          element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        const ready =
          document.readyState === "complete" &&
          !Array.from(
            document.querySelectorAll('[aria-busy="true"],[role="progressbar"],progress'),
          ).some(visible);
        // Compare all visible text without returning it over the browser connection.
        // oxlint-disable-next-line unicorn/prefer-dom-node-text-content
        const text = document.body?.innerText ?? "";
        let hash = 0;
        for (let i = 0; i < text.length; i++) {
          hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
        }
        const label = (value) => value.replace(/\s+/g, " ").trim().slice(0, 80);
        return {
          document: performance.timeOrigin,
          hash,
          ready,
          title: label(document.title),
          headings: Array.from(document.querySelectorAll('h1,h2,h3,[role="heading"]'))
            .filter(visible)
            .slice(0, 3)
            // oxlint-disable-next-line unicorn/prefer-dom-node-text-content
            .map((heading) => label(heading.innerText ?? "")),
        };
      })
      .catch((error) => {
        if (signal.aborted || frame.isDetached() || frame.page().isClosed()) {
          throw error;
        }
        // Navigation can destroy the context between samples. Start a fresh quiet window.
        return undefined;
      });
    signal.throwIfAborted();
    const now = performance.now();
    if (
      !snapshot?.ready ||
      (previous && (snapshot.document !== previous.document || snapshot.hash !== previous.hash))
    ) {
      quietSince = now;
    }
    for (const time of pending.values()) {
      if (time >= requestCutoff) {
        quietSince = Math.max(quietSince, Math.min(now, time + maxPendingRequestMs));
      }
    }
    previous = snapshot;
    if (snapshot?.ready && now - quietSince >= selectorQuietMs) {
      return snapshot;
    }
    await timers.setTimeout(sampleMs, undefined, { signal });
  }
}

export default function configureBrowserPage({ page }) {
  // MCP action options do not reach the Page passed to run-code scripts.
  const context = page.context();
  activeContext = new WeakRef(context);
  context.setDefaultTimeout(nativeBrowserTimeouts.action);
  // Keep the existing 30 s script default; browser_navigate still allows 60 s for slow pages.
  context.setDefaultNavigationTimeout(30_000);
  if (!configuredContexts.has(context)) {
    configuredContexts.add(context);
    for (const openPage of context.pages()) {
      trackPage(openPage);
    }
    context.on("page", trackPage);
    // Locator and frame waits call the same Playwright protocol method through separate APIs.
    guardSelectorWait(
      Object.getPrototypeOf(page.mainFrame()),
      "waitForSelector",
      1,
      (frame) => frame,
    );
    guardSelectorWait(Object.getPrototypeOf(page.locator("body")), "waitFor", 0, (locator) => {
      // The pinned client keeps nested FrameLocator targets in its selector. The source
      // frame does not describe the document that will satisfy those waits.
      if (locator.selectorForQuery().includes("internal:control=enter-frame")) {
        return;
      }
      // oxlint-disable-next-line eslint/no-underscore-dangle
      return locator._frame;
    });
  }
  browserScriptScope.getStore()?.tabs(context.pages().length);
  // The pinned Playwright client shares one instrumentation object across its pages.
  // oxlint-disable-next-line eslint/no-underscore-dangle
  const instrumentation = page._instrumentation;
  if (!instrumentation || instrumented.has(instrumentation)) {
    return;
  }
  instrumented.add(instrumentation);
  instrumentation.addListener({
    onApiCallBegin(zone, { method }) {
      const timing = browserScriptScope.getStore();
      timing?.tabs(activeContext?.deref()?.pages().length ?? 0);
      timing?.begin(zone, method);
    },
    onApiCallEnd(zone) {
      const timing = browserScriptScope.getStore();
      timing?.tabs(activeContext?.deref()?.pages().length ?? 0);
      timing?.end(zone);
    },
  });
}
