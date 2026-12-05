import { registerHooks } from "node:module";
import path from "node:path";
import { setTimeout as nextTimer } from "node:timers/promises";
import { pathToFileURL } from "node:url";

type ModuleTiming = [name: string, durationMs: number];

/** Measures Node's synchronous source-load hooks, not module evaluation. */
export async function traceProtectedStartupImport<T>(
  serviceRoot: string,
  load: () => Promise<T>,
): Promise<{ module: T; metrics: ModuleTiming[] }> {
  const rootUrl = pathToFileURL(path.resolve(serviceRoot) + path.sep).href;
  const started = performance.now();
  const cpu = process.cpuUsage();
  const intervalMs = 10;
  let lastSample = started;
  let eventLoopLagMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    eventLoopLagMs = Math.max(eventLoopLagMs, now - lastSample - intervalMs);
    lastSample = now;
  }, intervalMs);
  timer.unref();
  let loadCalls = 0;
  let loadMs = 0;
  let resolveCalls = 0;
  let resolveMs = 0;
  const slowest: ModuleTiming[] = [];
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const start = performance.now();
      try {
        return next(specifier, context);
      } finally {
        resolveCalls++;
        resolveMs += performance.now() - start;
      }
    },
    load(url, context, next) {
      const start = performance.now();
      try {
        return next(url, context);
      } finally {
        const elapsed = performance.now() - start;
        loadCalls++;
        loadMs += elapsed;
        if (url.startsWith(rootUrl) && elapsed > (slowest[9]?.[1] ?? 0)) {
          const name = url.slice(rootUrl.length);
          if (
            !name.includes("/node_modules/") &&
            /^(?:src|grogu|extensions|packages|scripts)\/[\w./-]+\.[cm]?[jt]s$/u.test(name)
          ) {
            slowest.push([name, elapsed]);
            slowest.sort((a, b) => b[1] - a[1]);
            if (slowest.length > 10) {
              slowest.pop();
            }
          }
        }
      }
    },
  });
  try {
    const module = await load();
    const used = process.cpuUsage(cpu);
    const wallMs = performance.now() - started;
    // Let an overdue sample run after a load that never yielded to timers.
    await nextTimer(0);
    return {
      module,
      metrics: [
        ["wallMs", Math.round(wallMs)],
        ["cpuMs", Math.round((used.user + used.system) / 1000)],
        ["eventLoopLagMs", Math.round(eventLoopLagMs)],
        ["loadCalls", loadCalls],
        ["syncLoadMs", Math.round(loadMs)],
        ["resolveCalls", resolveCalls],
        ["syncResolveMs", Math.round(resolveMs)],
        ...slowest.map(([name, elapsed]): ModuleTiming => [name, Math.round(elapsed * 100) / 100]),
      ],
    };
  } finally {
    clearInterval(timer);
    hook.deregister();
  }
}
