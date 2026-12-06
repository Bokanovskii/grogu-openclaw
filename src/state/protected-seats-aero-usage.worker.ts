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

const legacyLiveBucket = "live_search";
const livePrefix = "call:";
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

type Reservation = { profileId: string; tool: string; live: boolean; now: number };
type Decision = "allowed" | "member-limit" | "shared-limit";

function utcDay(now: number): number {
  if (!Number.isSafeInteger(now)) {
    throw new Error("Seats.aero usage requires an epoch-millisecond timestamp.");
  }
  return Math.floor(now / dayMs);
}

export const protectedSeatsAeroUsageOperations = {
  "protectedSeatsAeroUsage.reserve": (
    { profileId, tool, live, now }: Reservation,
    { writeAdmitted },
  ): Decision => {
    if (!profileId || !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool)) {
      throw new Error("Seats.aero usage requires a member ID and a tool name.");
    }
    const day = utcDay(now);
    // MCP doesn't advertise a billing class. Apply the stricter budget to every tool call.
    const bucket = live ? `${livePrefix}${tool}` : tool;
    return writeAdmitted(
      ({ db }) => {
        const queries = getNodeSqliteKysely<UsageDatabase>(db);
        const counts = executeSqliteQueryTakeFirstSync(
          db,
          queries
            .selectFrom("protected_seats_aero_usage")
            .where("day", "=", day)
            .select(({ fn, eb }) => [
              fn.sum<number | null>("request_count").as("shared"),
              fn
                .sum<number | null>("request_count")
                .filterWhere("profile_id", "=", profileId)
                .as("member"),
              fn
                .sum<number | null>("request_count")
                .filterWhere(
                  eb.or([eb("tool", "=", legacyLiveBucket), eb("tool", "like", `${livePrefix}%`)]),
                )
                .as("sharedLive"),
              fn
                .sum<number | null>("request_count")
                .filterWhere(
                  eb.or([eb("tool", "=", legacyLiveBucket), eb("tool", "like", `${livePrefix}%`)]),
                )
                .filterWhere("profile_id", "=", profileId)
                .as("memberLive"),
            ]),
        );
        if ((counts?.shared ?? 0) >= 50 || (live && (counts?.sharedLive ?? 0) >= 5)) {
          return "shared-limit";
        }
        if ((counts?.member ?? 0) >= 10 || (live && (counts?.memberLive ?? 0) >= 2)) {
          return "member-limit";
        }
        executeSqliteQuerySync(
          db,
          queries
            .insertInto("protected_seats_aero_usage")
            .values({ day, profile_id: profileId, tool: bucket, request_count: 1 })
            .onConflict((conflict) =>
              conflict.columns(["day", "profile_id", "tool"]).doUpdateSet(({ eb }) => ({
                request_count: eb("protected_seats_aero_usage.request_count", "+", 1),
              })),
            ),
        );
        return "allowed";
      },
      { operationLabel: "protected.seatsAeroUsage.reserve" },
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
