import path from "node:path";
import { pathToFileURL } from "node:url";
import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import {
  executeOpenClawStateWorker,
  runOpenClawStateWorkerOperation,
} from "../../src/state/openclaw-state-worker-store.js";
import type { submitProtectedFeedbackReport as submitReport } from "../../src/state/protected-feedback-reports.js";
import type { AdminTelemetryQuery } from "../../src/state/protected-feedback-telemetry.js";
import type {
  ProtectedFeedbackRating,
  ProtectedFeedbackStatus,
  ProtectedProducedFile,
  ProtectedReportRecord,
  ProtectedReportSummary,
  ProtectedTelemetryRun,
  ProtectedStoredDataEntry,
  ProtectedTurnTelemetryInput,
  readProtectedStoredTurnDiagnostics as readStoredTurnDiagnostics,
  replaceProtectedStoredTurnDiagnostics as replaceStoredTurnDiagnostics,
} from "../../src/state/protected-feedback.js";
import type { ProtectedReportTelemetryQuery } from "../../src/state/protected-owner-report-telemetry.worker.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";
import { protectedTelemetryRetentionMs } from "./telemetry-contract.js";
import { resolveProtectedTelemetryDatabase } from "./telemetry-store-path.js";

export type {
  ProtectedProducedFile,
  ProtectedReportRecord,
  ProtectedReportSummary,
  ProtectedTelemetryRun,
  ProtectedTurnTelemetryInput,
};

export function listProtectedFeedback(stateDir: string, profileId: string, chatId: string) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.listRatings",
    input: { profileId, chatId },
  });
}

export function setProtectedFeedback(
  stateDir: string,
  input: {
    profileId: string;
    chatId: string;
    responseId: string;
    rating: ProtectedFeedbackRating | null;
    now: number;
    storageOverheadBytes: number;
    requireActiveMember?: boolean;
  },
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.setRating",
    input,
  });
}

export function findProtectedFeedbackSubmission(
  stateDir: string,
  profileId: string,
  submissionId: string,
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.findSubmission",
    input: { profileId, submissionId },
  });
}

export function findProtectedFeedbackRequestChat(
  stateDir: string,
  profileId: string,
  requestId: string,
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.findRequestChat",
    input: { profileId, requestId },
  });
}

export function submitProtectedFeedbackReport(
  stateDir: string,
  input: Parameters<typeof submitReport>[1],
  assertCurrent?: () => void,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const check = () => {
    context.admission.assertCurrent();
    assertCurrent?.();
  };
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedFeedback.submitReport", input }),
    {
      assertCurrent: check,
      createAdmission: () => ({
        nativeLocations: [context.admission.databasePath],
        admission: createSqliteWorkerOperationAdmission(({ stage, facts }, grant) => {
          if ((stage !== "transaction" && stage !== "commit") || facts !== input.submissionId) {
            throw new Error("Protected report write admission is invalid.");
          }
          check();
          if (!grant()) {
            throw new Error("Protected report write admission expired.");
          }
        }),
      }),
    },
  );
}

export function listProtectedFeedbackReports(
  stateDir: string,
  input: {
    status: "open" | "all";
    now: number;
    allTime?: { cursor?: { at: number; id: string } };
  },
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.listReports",
    input,
  });
}

export function expireProtectedReportEvidence(
  stateDir: string,
  now: number,
  overheadBytes: number,
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.expireEvidence",
    input: { now, overheadBytes },
  });
}

export async function recordProtectedTurnTelemetry(
  stateDir: string,
  input: ProtectedTurnTelemetryInput,
  assertCurrent: () => void,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedFeedback.recordTurn", input }),
    { assertCurrent },
  );
  assertCurrent();
  return result;
}

export function readProtectedChatTurnDiagnostics(
  stateDir: string,
  input: { profileId: string; chatId: string },
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.chatTurnDiagnostics",
    input,
  });
}

export function readProtectedStoredTurnDiagnostics(
  stateDir: string,
  input: Parameters<typeof readStoredTurnDiagnostics>[1],
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.storedTurnDiagnostics",
    input,
  });
}

export function readProtectedTurnToolEvidence(stateDir: string, runId: string) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.turnToolEvidence",
    input: runId,
  });
}

export function replaceProtectedStoredTurnDiagnostics(
  stateDir: string,
  input: Parameters<typeof replaceStoredTurnDiagnostics>[1],
  assertCurrent: () => void,
) {
  return runOpenClawStateWorkerOperation(
    captureProtectedStateWorkerContext(stateDir),
    (scope) => scope.execute({ type: "protectedFeedback.replaceStoredTurnDiagnostics", input }),
    { assertCurrent },
  );
}

export function readProtectedFeedbackReport(stateDir: string, id: string) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.readReport",
    input: { id },
  });
}

export function readProtectedOwnerReportTelemetry(
  stateDir: string,
  input: ProtectedReportTelemetryQuery,
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.ownerReportTelemetry",
    input,
  });
}

export function setProtectedFeedbackReportStatus(
  stateDir: string,
  input: { id: string; status: ProtectedFeedbackStatus; now: number },
  assertCurrent: () => void,
) {
  return runOpenClawStateWorkerOperation(
    captureProtectedStateWorkerContext(stateDir),
    (scope) => scope.execute({ type: "protectedFeedback.setReportStatus", input }),
    { assertCurrent },
  );
}

export function removeProtectedChatFeedback(
  stateDir: string,
  profileId: string,
  chatId: string,
  overheadBytes: number,
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.removeChat",
    input: { profileId, chatId, overheadBytes },
  });
}

export function readProtectedFeedbackStorageUsage(
  stateDir: string,
  overheadBytes: number,
  assertCurrent: () => void,
): Promise<ProtectedStoredDataEntry[]> {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.storageUsage",
    input: { overheadBytes },
  }).then((entries) => {
    assertCurrent();
    return entries;
  });
}

function resolveUsageTelemetryUri(stateDir: string) {
  try {
    const file = resolveProtectedTelemetryDatabase(path.resolve(stateDir, "telemetry"), false);
    if (file) {
      const uri = pathToFileURL(file);
      uri.searchParams.set("mode", "ro");
      return uri.href;
    }
  } catch {
    console.warn("[protected-telemetry] automation attribution storage unavailable");
    return null;
  }
  return undefined;
}

export function listProtectedTelemetry(stateDir: string, input: AdminTelemetryQuery) {
  const includeAttribution =
    (input.extended || input.days === "all") && (!input.feature || input.feature === "automation");
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.telemetry.list",
    input: {
      ...input,
      attribution: includeAttribution
        ? {
            uri: resolveUsageTelemetryUri(stateDir),
            startAt: input.now - protectedTelemetryRetentionMs,
          }
        : undefined,
    },
  });
}

export function readProtectedTelemetryPage(stateDir: string, input: AdminTelemetryQuery) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.telemetry.page",
    input,
  });
}

export function readProtectedModelHealth(stateDir: string, until: number) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.modelHealth",
    input: { since: until - 15 * 60_000, until },
  });
}
