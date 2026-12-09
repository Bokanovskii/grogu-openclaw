import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";

export function startProtectedWorkerHealth(
  probe: (signal: AbortSignal) => Promise<void>,
  reportOutage: () => void,
  now = () => performance.now(),
) {
  const lifetime = new AbortController();
  let next: ReturnType<typeof setTimeout> | undefined;
  let readyUntil = -Infinity;
  let unavailableSince: number | undefined;
  let alerted = false;

  const sample = async () => {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
    const ready = await racePromiseWithAbortSignal(() => probe(signal), signal).then(
      () => true,
      () => false,
    );
    if (lifetime.signal.aborted) {
      return;
    }
    const sampledAt = now();
    if (ready) {
      readyUntil = sampledAt + 15_000;
      unavailableSince = undefined;
      alerted = false;
    } else {
      readyUntil = -Infinity;
      unavailableSince ??= sampledAt;
      if (!alerted && sampledAt - unavailableSince >= 30_000) {
        alerted = true;
        reportOutage();
      }
    }
    next = setTimeout(() => void sample(), 10_000).unref();
  };
  void sample();
  return {
    ready: () => !lifetime.signal.aborted && now() < readyUntil,
    stop() {
      lifetime.abort();
      clearTimeout(next);
    },
  };
}
