import type { ProtectedTurnProgressEvent } from "@openclaw/gateway-protocol/protected";

// Cached Sparky prompts usually answer within a few seconds; a longer silence is worth naming.
const waitingAfterMs = 10_000;

type Timer = (run: () => void, delayMs: number) => () => void;
const defaultTimer: Timer = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

const count = (value: unknown, minimum: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : undefined;

/**
 * Projects runner lifecycle signals into the member-visible load status. Every state is
 * observed (a running request without output, a scheduled retry, compaction, a memory save);
 * none predicts how long the provider will take.
 */
export function createTurnProgress(
  emit: (event: ProtectedTurnProgressEvent) => void,
  options: { now?: () => number; timer?: Timer } = {},
) {
  const { now = Date.now, timer = defaultTimer } = options;
  let showing = false;
  let cancelWaiting: (() => void) | undefined;
  const stopWaiting = () => {
    cancelWaiting?.();
    cancelWaiting = undefined;
  };
  const show = (event: ProtectedTurnProgressEvent) => {
    showing = true;
    emit(event);
  };
  return {
    modelCallStarted() {
      stopWaiting();
      if (showing) {
        // A new request replaces the retry, compaction or memory status it was waiting on.
        show({ type: "progress", phase: "waiting", elapsedMs: 0 });
        return;
      }
      const startedAt = now();
      cancelWaiting = timer(() => {
        cancelWaiting = undefined;
        show({
          type: "progress",
          phase: "waiting",
          elapsedMs: Math.max(0, Math.round(now() - startedAt)),
        });
      }, waitingAfterMs);
    },
    output() {
      stopWaiting();
      if (showing) {
        showing = false;
        emit({ type: "progress", phase: "responding" });
      }
    },
    agentEvent(stream: string, data: Record<string, unknown>) {
      if (stream === "compaction" && data.phase === "start") {
        stopWaiting();
        show({ type: "progress", phase: "compacting" });
        return;
      }
      if (stream !== "run_status" || data.phase !== "retrying" || data.reason === "output_limit") {
        return;
      }
      const attempt = count(data.attempt, 2);
      const maxAttempts = count(data.maxAttempts, 2);
      const retryInMs = count(data.delayMs, 0);
      if (attempt === undefined || maxAttempts === undefined || retryInMs === undefined) {
        return;
      }
      stopWaiting();
      show({
        type: "progress",
        phase: "retrying",
        reason:
          data.reason === "rate_limit" || data.reason === "overloaded" ? "busy" : "unavailable",
        attempt,
        maxAttempts,
        retryInMs,
      });
    },
    savingMemory() {
      stopWaiting();
      show({ type: "progress", phase: "saving-memory" });
    },
    close: stopWaiting,
  };
}

/**
 * Native SDK compaction runs before the model request and can take minutes. Name it to the
 * member when enabled, and record when it started, settled and how long it ran.
 */
export function createNativeCompactionProgress(hooks: {
  progress?: (event: ProtectedTurnProgressEvent) => void;
  markStep: (step: "sdkCompactionStarted" | "sdkCompactionSettled", observedAt?: number) => void;
  noteTiming?: (name: "sdkCompactionMs", value: number) => void;
  now?: () => number;
}) {
  const { now = () => performance.now() } = hooks;
  let startedAt: number | undefined;
  let totalMs = 0;
  return (status: "running" | "done", showProgress: boolean) => {
    if (status === "running") {
      if (startedAt !== undefined) {
        return;
      }
      startedAt = now();
      hooks.markStep("sdkCompactionStarted", startedAt);
      if (showProgress) {
        hooks.progress?.({ type: "progress", phase: "compacting" });
      }
      return;
    }
    if (startedAt === undefined) {
      return;
    }
    const settledAt = now();
    hooks.markStep("sdkCompactionSettled", settledAt);
    totalMs += settledAt - startedAt;
    startedAt = undefined;
    hooks.noteTiming?.("sdkCompactionMs", Math.round(totalMs));
    if (showProgress) {
      hooks.progress?.({ type: "progress", phase: "responding" });
    }
  };
}
