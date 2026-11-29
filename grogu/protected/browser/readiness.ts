import type { Page, Request } from "playwright-core";

export type PageActivity = { pending: Set<Request>; changedAt: number; wake?: () => void };

export async function waitForPageReadiness(
  target: Page,
  activity: PageActivity,
  signal: AbortSignal,
  deadline: number,
): Promise<"settled" | "loading"> {
  const until = Math.min(deadline - 1_000, Date.now() + 5_000);
  const networkQuiet = async (): Promise<boolean> => {
    while (Date.now() < until && !signal.aborted && !target.isClosed()) {
      const quiet = Math.max(0, 500 - (Date.now() - activity.changedAt));
      if (activity.pending.size === 0 && quiet === 0) {
        return true;
      }
      const waiting = Promise.withResolvers<void>();
      const wake = () => waiting.resolve();
      activity.wake = wake;
      signal.addEventListener("abort", wake, { once: true });
      target.once("close", wake);
      const remaining = until - Date.now();
      const timer = setTimeout(
        wake,
        Math.max(1, activity.pending.size ? remaining : Math.min(remaining, quiet)),
      );
      try {
        await waiting.promise;
      } finally {
        clearTimeout(timer);
        activity.wake = undefined;
        signal.removeEventListener("abort", wake);
        target.off("close", wake);
      }
    }
    return false;
  };
  if (!(await networkQuiet())) {
    return "loading";
  }
  const budget = until - Date.now();
  if (budget <= 0) {
    return "loading";
  }
  const expired = Promise.withResolvers<boolean>();
  const unavailable = () => expired.resolve(false);
  signal.addEventListener("abort", unavailable, { once: true });
  target.once("close", unavailable);
  const limitTimer = setTimeout(unavailable, budget);
  let quiet: boolean;
  try {
    quiet = await Promise.race([
      target.evaluate(
        (timeout) =>
          new Promise<boolean>((resolve) => {
            let quietTimer: ReturnType<typeof setTimeout> | undefined;
            const callbacks = {
              finish(settled: boolean) {
                clearTimeout(quietTimer);
                clearTimeout(limit);
                observer.disconnect();
                window.removeEventListener("load", callbacks.changed);
                resolve(settled);
              },
              changed() {
                clearTimeout(quietTimer);
                if (
                  document.readyState === "complete" &&
                  !document.querySelector('[aria-busy="true"], [role="progressbar"], progress')
                ) {
                  quietTimer = setTimeout(() => callbacks.finish(true), 500);
                }
              },
            };
            const observer = new MutationObserver(callbacks.changed);
            const limit = setTimeout(() => callbacks.finish(false), timeout);
            observer.observe(document, {
              subtree: true,
              childList: true,
              characterData: true,
              attributes: true,
            });
            window.addEventListener("load", callbacks.changed);
            callbacks.changed();
          }),
        budget,
      ),
      expired.promise,
    ]);
  } finally {
    clearTimeout(limitTimer);
    signal.removeEventListener("abort", unavailable);
    target.off("close", unavailable);
  }
  if (!quiet || until <= Date.now()) {
    return "loading";
  }
  return (await networkQuiet()) ? "settled" : "loading";
}
