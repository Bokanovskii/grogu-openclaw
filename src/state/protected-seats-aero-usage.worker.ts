import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type {
  WorkerOperationHandlers,
  WorkerOperations,
  WorkerWriteOperationContext,
} from "./worker-operation-registry.js";

const dayMs = 86_400_000;
const retentionDays = 30;

type UsageDatabase = {
  protected_seats_aero_usage: {
    day: number;
    profile_id: string;
    tool: string;
    request_count: number;
  };
};

function utcDay(now: number): number {
  if (!Number.isSafeInteger(now)) {
    throw new Error("Seats.aero usage requires an epoch-millisecond timestamp.");
  }
  return Math.floor(now / dayMs);
}

export const protectedSeatsAeroUsageOperations = {
  "protectedSeatsAeroUsage.prune": (now: number, { writeAdmitted }) => {
    const firstRetainedDay = utcDay(now) - (retentionDays - 1);
    writeAdmitted(
      ({ db }) => {
        const queries = getNodeSqliteKysely<UsageDatabase>(db);
        executeSqliteQuerySync(
          db,
          queries.deleteFrom("protected_seats_aero_usage").where("day", "<", firstRetainedDay),
        );
      },
      { operationLabel: "protected.seatsAeroUsage.prune" },
    );
  },
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;

export type ProtectedSeatsAeroUsageWorkerOperations = WorkerOperations<
  typeof protectedSeatsAeroUsageOperations
>;
