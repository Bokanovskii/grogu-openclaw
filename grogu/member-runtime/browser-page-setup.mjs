import { AsyncLocalStorage } from "node:async_hooks";

export const nativeBrowserTimeouts = { action: 5000, navigation: 60_000 };
export const browserScriptPhaseKey = "ai.grogu.browserScriptPhases";
export const browserScriptScope = new AsyncLocalStorage();

const instrumented = new WeakSet();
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

export default function configureBrowserPage({ page }) {
  // MCP action options do not reach the Page passed to run-code scripts.
  const context = page.context();
  activeContext = new WeakRef(context);
  context.setDefaultTimeout(nativeBrowserTimeouts.action);
  // Keep the existing 30 s script default; browser_navigate still allows 60 s for slow pages.
  context.setDefaultNavigationTimeout(30_000);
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
