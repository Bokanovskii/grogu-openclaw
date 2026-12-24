import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type {
  WorkerOperationHandlers,
  WorkerOperations,
  WorkerWriteOperationContext,
} from "./worker-operation-registry.js";

const dayMs = 86_400_000;
const retentionDays = 30;
const dailyAllowance = 1_000;
const chatReserve = 300;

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
  "protectedSeatsAeroUsage.admit": (
    { now, automation, exhausted }: { now: number; automation: boolean; exhausted?: true },
    { writeAdmitted },
  ) => {
    const day = utcDay(now);
    return writeAdmitted(
      ({ db }) => {
        const queries = getNodeSqliteKysely<UsageDatabase>(db);
        const row = executeSqliteQueryTakeFirstSync(
          db,
          queries
            .selectFrom("protected_seats_aero_usage")
            .where("day", "=", day)
            .select(({ fn }) => fn.sum<number | null>("request_count").as("used")),
        );
        const used = row?.used ?? 0;
        const reason: "daily_quota_exhausted" | "daily_quota_reserved" | undefined =
          used >= dailyAllowance
            ? "daily_quota_exhausted"
            : automation && used >= dailyAllowance - chatReserve
              ? "daily_quota_reserved"
              : undefined;
        const charge = exhausted ? Math.max(0, dailyAllowance - used) : reason ? 0 : 1;
        if (charge > 0) {
          executeSqliteQuerySync(
            db,
            queries
              .insertInto("protected_seats_aero_usage")
              .values({ day, profile_id: "", tool: "shared", request_count: charge })
              .onConflict((conflict) =>
                conflict.columns(["day", "profile_id", "tool"]).doUpdateSet(({ eb }) => ({
                  request_count: eb("protected_seats_aero_usage.request_count", "+", charge),
                })),
              ),
          );
        }
        return { used: used + charge, reason };
      },
      { operationLabel: "protected.seatsAeroUsage.admit" },
    );
  },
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
