import { onTestFinished, vi } from "vitest";
import * as gatewayWorkAdmission from "../../../process/gateway-work-admission.js";
import { observeAsyncWorkScopeRuns } from "../../../shared/async-work-scope.test-support.js";

function createRootAdmissionObservation() {
  const admitted = new WeakMap<Promise<unknown>, { entered: boolean }>();
  const admissions = (
    [
      "runWithGatewayDetachedWorkAdmission",
      "runWithGatewayIndependentRootWorkAdmission",
      "runWithGatewayIndependentRootWorkContinuation",
      "runWithGatewayDetachedWorkContinuation",
    ] as const
  ).map((name) => {
    const original: typeof gatewayWorkAdmission.runWithGatewayIndependentRootWorkAdmission =
      gatewayWorkAdmission[name];
    const observe: typeof original = (run, origin, signal) => {
      const entry = { entered: false };
      const result = original(
        () => {
          entry.entered = true;
          return run();
        },
        origin,
        signal,
      );
      admitted.set(result, entry);
      return result;
    };
    return vi.spyOn(gatewayWorkAdmission, name).mockImplementation(observe);
  });
  return { admitted, admissions, subscribers: 0 };
}

let rootAdmissionObservation: ReturnType<typeof createRootAdmissionObservation> | undefined;

export function observeRootWork(): (keepObserving?: boolean) => Promise<void> {
  const rootWork = (rootAdmissionObservation ??= createRootAdmissionObservation());
  rootWork.subscribers += 1;
  const { admissions } = rootWork;
  // Detached completion resolves its result before this scope drains and releases its root.
  const scopeRuns = observeAsyncWorkScopeRuns();
  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    if (--rootWork.subscribers === 0) {
      for (const admission of admissions) {
        admission.mockRestore();
      }
      rootAdmissionObservation = undefined;
    }
    scopeRuns[Symbol.dispose]();
  };
  onTestFinished(dispose);
  const observations = [...admissions, scopeRuns];
  const positions = observations.map((observation) => observation.mock.results.length);
  return async (keepObserving = false) => {
    const failures: unknown[] = [];
    try {
      // A settled task writer can admit cleanup roots while another scope drains.
      while (
        observations.some(
          (observation, index) => observation.mock.results.length > positions[index]!,
        )
      ) {
        for (const [index, observation] of observations.entries()) {
          while (positions[index]! < observation.mock.results.length) {
            const result = observation.mock.results[positions[index]!]!;
            positions[index]! += 1;
            try {
              if (result.type === "throw") {
                throw result.value;
              }
              await result.value;
            } catch (error) {
              // A refused admission never owned cleanup; its caller handles that rejection.
              const admission = rootWork.admitted.get(result.value);
              if (admission?.entered !== false) {
                failures.push(error);
              }
            }
          }
        }
      }
    } finally {
      if (!keepObserving) {
        dispose();
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "Failed to settle subagent cleanup roots");
    }
  };
}
