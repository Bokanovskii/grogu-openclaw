import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { DomainScope } from "../../src/state/openclaw-state-worker-store.types.js";
import type { ProtectedSeatsAeroUsageWorkerOperations } from "../../src/state/protected-seats-aero-usage.worker.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type Authority = { assertCurrent(): void; signal: AbortSignal };
type Reservation =
  ProtectedSeatsAeroUsageWorkerOperations["protectedSeatsAeroUsage.reserve"]["input"];

async function writeUsage<T>(
  stateDir: string,
  execute: (scope: DomainScope) => Promise<T>,
  authority: Authority,
): Promise<T> {
  const assertCurrent = () => {
    authority.signal.throwIfAborted();
    authority.assertCurrent();
  };
  assertCurrent();
  const context = captureProtectedStateWorkerContext(stateDir);
  const result = await runOpenClawStateWorkerOperation(context, execute, {
    assertCurrent,
    signal: authority.signal,
    createAdmission: () => ({
      nativeLocations: [context.admission.databasePath],
      admission: createSqliteWorkerOperationAdmission((_request, grant) => {
        context.admission.assertCurrent();
        assertCurrent();
        if (!grant()) {
          throw new Error("Seats.aero usage write admission expired.");
        }
      }),
    }),
  });
  assertCurrent();
  return result;
}

export function reserveSeatsAeroUsage(
  stateDir: string,
  { profileId, tool, live, now }: Reservation,
  authority: Authority,
) {
  return writeUsage(
    stateDir,
    (scope) =>
      scope.execute({
        type: "protectedSeatsAeroUsage.reserve",
        input: { profileId, tool, live, now },
      }),
    authority,
  );
}

export function pruneSeatsAeroUsage(stateDir: string, now: number, authority: Authority) {
  return writeUsage(
    stateDir,
    (scope) => scope.execute({ type: "protectedSeatsAeroUsage.prune", input: now }),
    authority,
  );
}
