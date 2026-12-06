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
const alertDays = new Set([14, 3, 1, 0]);

type AlertDatabase = {
  protected_copilot_token_alerts: {
    profile_id: string;
    expires_at: number;
    days_left: number;
    sent_at: number;
  };
};

type Alert = { profileId: string; expiresAt: number; daysLeft: number };

function assertAlert({ profileId, expiresAt, daysLeft }: Alert) {
  if (!profileId || !Number.isSafeInteger(expiresAt) || !alertDays.has(daysLeft)) {
    throw new Error("Copilot token alert is invalid.");
  }
}

export const protectedCopilotTokenAlertOperations = {
  /** True when this alert, or a more urgent one for the same token, was already sent. */
  "protectedCopilotTokenAlerts.sent": (alert: Alert, { open }): boolean => {
    assertAlert(alert);
    const { db } = open();
    const sent = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<AlertDatabase>(db)
        .selectFrom("protected_copilot_token_alerts")
        .select(["expires_at", "days_left"])
        .where("profile_id", "=", alert.profileId),
    );
    return sent?.expires_at === alert.expiresAt && sent.days_left <= alert.daysLeft;
  },
  "protectedCopilotTokenAlerts.record": (alert: Alert & { now: number }, { writeAdmitted }) => {
    assertAlert(alert);
    const row = { expires_at: alert.expiresAt, days_left: alert.daysLeft, sent_at: alert.now };
    writeAdmitted(
      ({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<AlertDatabase>(db)
            .insertInto("protected_copilot_token_alerts")
            .values({ profile_id: alert.profileId, ...row })
            .onConflict((conflict) => conflict.column("profile_id").doUpdateSet(row)),
        );
      },
      { operationLabel: "protected.copilotTokenAlerts.record" },
    );
  },
  /** Drops records once their token is a day past expiry, when no alert can be due. */
  "protectedCopilotTokenAlerts.prune": (now: number, { writeAdmitted }) => {
    writeAdmitted(
      ({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<AlertDatabase>(db)
            .deleteFrom("protected_copilot_token_alerts")
            .where("expires_at", "<=", now - dayMs),
        );
      },
      { operationLabel: "protected.copilotTokenAlerts.prune" },
    );
  },
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;

export type ProtectedCopilotTokenAlertWorkerOperations = WorkerOperations<
  typeof protectedCopilotTokenAlertOperations
>;
