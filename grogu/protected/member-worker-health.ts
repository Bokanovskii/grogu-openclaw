import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { MemberWorkerFailure } from "./member-worker-contract.js";

export function startProtectedWorkerHealth(
  probe: (signal: AbortSignal) => Promise<void>,
  reportOutage: (error: unknown) => void,
  now = () => performance.now(),
) {
  const lifetime = new AbortController();
  let next: ReturnType<typeof setTimeout> | undefined;
  let readyUntil = -Infinity;
  let unavailableSince: number | undefined;
  let alerted = false;
  let filesystemAlerted = false;

  const sample = async () => {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
    const result = await racePromiseWithAbortSignal(() => probe(signal), signal).then(
      () => ({ ready: true }) as const,
      (error: unknown) => ({ ready: false, error }) as const,
    );
    if (lifetime.signal.aborted) {
      return;
    }
    const sampledAt = now();
    if (result.ready) {
      readyUntil = sampledAt + 15_000;
      unavailableSince = undefined;
      alerted = false;
      filesystemAlerted = false;
    } else {
      readyUntil = -Infinity;
      unavailableSince ??= sampledAt;
      if (
        result.error instanceof MemberWorkerFailure &&
        result.error.reason === "filesystem-unavailable"
      ) {
        alerted = true;
        if (!filesystemAlerted) {
          filesystemAlerted = true;
          reportOutage(result.error);
        }
      } else if (!alerted && sampledAt - unavailableSince >= 30_000) {
        alerted = true;
        reportOutage(result.error);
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
