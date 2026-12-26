import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerTransportFailure,
  memberWorkerAdmissionCode,
} from "./member-worker-contract.js";

export type ProtectedWorkerOutageReason =
  | "filesystem-unavailable"
  | "runtime-unavailable"
  | "turn-failures";

const workerOutageWindowMs = 180_000;
const workerRecoveryWindowMs = 60_000;

export function startProtectedWorkerHealth(
  probe: (signal: AbortSignal) => Promise<void>,
  reportOutage: (reason: ProtectedWorkerOutageReason) => void,
  now = () => performance.now(),
) {
  const lifetime = new AbortController();
  let next: ReturnType<typeof setTimeout> | undefined;
  let readyUntil = -Infinity;
  let unavailableSince: number | undefined;
  let readySince: number | undefined;
  let alerted = false;
  let turnAlerted = false;
  let failedTurnTimes: number[] = [];
  let filesystemAlerted = false;
  let diskFailureCount = 0;
  let lastReason: string | undefined;
  const record = (reason: string, elapsedMs?: number) => {
    if (reason !== lastReason) {
      process.stderr.write(
        `${JSON.stringify({
          event: "protected-worker-readiness",
          at: new Date().toISOString(),
          reason,
          elapsedMs,
        })}\n`,
      );
      lastReason = reason;
    }
  };

  const sample = async () => {
    const startedAt = now();
    const observedDiskFailures = diskFailureCount;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
    const result = await racePromiseWithAbortSignal(
      () => probe(signal),
      signal,
      (aborted) => aborted.reason,
    ).then(
      () => ({ ready: true }) as const,
      (error: unknown) => ({ ready: false, error }) as const,
    );
    if (lifetime.signal.aborted) {
      return;
    }
    const sampledAt = now();
    if (observedDiskFailures !== diskFailureCount) {
      next = setTimeout(() => void sample(), 2_000).unref();
      return;
    }
    if (result.ready) {
      if (lastReason) {
        record("recovered", sampledAt - startedAt);
        lastReason = undefined;
      }
      readyUntil = sampledAt + 15_000;
      readySince ??= sampledAt;
      // A worker that recovers between samples but keeps failing is still an outage.
      if (sampledAt - readySince >= workerRecoveryWindowMs || unavailableSince === undefined) {
        unavailableSince = undefined;
        alerted = false;
        filesystemAlerted = false;
      }
    } else {
      readyUntil = -Infinity;
      readySince = undefined;
      unavailableSince ??= sampledAt;
      const error = result.error;
      const reason =
        error === signal.reason && signal.aborted
          ? "probe-timeout"
          : error instanceof MemberWorkerTransportFailure
            ? error.transportReason
            : error instanceof MemberWorkerControlTimeout
              ? `control-${error.controlPhase}-timeout`
              : error instanceof MemberWorkerConnectionLost
                ? "connection-lost"
                : memberWorkerAdmissionCode(error);
      record(reason, sampledAt - startedAt);
      if (
        result.error instanceof MemberWorkerFailure &&
        result.error.reason === "filesystem-unavailable"
      ) {
        alerted = true;
        if (!filesystemAlerted) {
          filesystemAlerted = true;
          reportOutage("filesystem-unavailable");
        }
      } else if (!alerted && sampledAt - unavailableSince >= workerOutageWindowMs) {
        alerted = true;
        reportOutage("runtime-unavailable");
      }
    }
    // An unready worker blocks every send, so recheck it sooner to clear the outage quickly.
    next = setTimeout(() => void sample(), result.ready ? 10_000 : 2_000).unref();
  };
  void sample();
  const unavailableReason = () => {
    if (lifetime.signal.aborted) {
      return "probe-stopped";
    }
    if (now() < readyUntil) {
      return undefined;
    }
    if (readyUntil !== -Infinity) {
      record("sample-expired");
      return "sample-expired";
    }
    return lastReason ?? "probe-pending";
  };
  return {
    unavailableReason,
    ready: () => unavailableReason() === undefined,
    recordTurn(outcome: "worker-failed" | "worker-disk-io" | "complete") {
      if (lifetime.signal.aborted) {
        return;
      }
      if (outcome === "worker-disk-io") {
        diskFailureCount++;
        readyUntil = -Infinity;
        readySince = undefined;
        unavailableSince ??= now();
        record("workspace-disk-io");
      }
      if (outcome === "complete") {
        failedTurnTimes = [];
        turnAlerted = false;
      } else if (!turnAlerted) {
        const finishedAt = now();
        failedTurnTimes = failedTurnTimes.filter(
          (time) => finishedAt - time < workerOutageWindowMs,
        );
        failedTurnTimes.push(finishedAt);
        if (failedTurnTimes.length === 3) {
          turnAlerted = true;
          if (!alerted) {
            reportOutage("turn-failures");
          }
        }
      }
    },
    stop() {
      lifetime.abort();
      clearTimeout(next);
    },
  };
}
