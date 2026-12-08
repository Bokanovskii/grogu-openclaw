import {
  executeOpenClawStateWorker,
  runOpenClawStateWorkerOperation,
} from "../../src/state/openclaw-state-worker-store.js";
import type { AdminTelemetryQuery } from "../../src/state/protected-feedback-telemetry.js";
import type {
  ProtectedFeedbackCategory,
  ProtectedFeedbackRating,
  ProtectedFeedbackStatus,
  ProtectedProducedFile,
  ProtectedReportRecord,
  ProtectedReportChatReference,
  ProtectedReportSummary,
  ProtectedTelemetryRun,
  ProtectedStoredDataEntry,
  ProtectedTurnTelemetryInput,
  readProtectedStoredTurnDiagnostics as readStoredTurnDiagnostics,
  replaceProtectedStoredTurnDiagnostics as replaceStoredTurnDiagnostics,
} from "../../src/state/protected-feedback.js";
import type { ProtectedReportTelemetryQuery } from "../../src/state/protected-owner-report-telemetry.worker.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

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

export function findProtectedFeedbackForResponse(
  stateDir: string,
  profileId: string,
  chatId: string,
  responseId: string,
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.findForResponse",
    input: { profileId, chatId, responseId },
  });
}

export function submitProtectedFeedbackReport(
  stateDir: string,
  input: {
    profileId: string;
    memberLabel: string;
    chatId: string;
    responseId: string;
    submissionId: string;
    category: ProtectedFeedbackCategory;
    description: string;
    now: number;
    storageOverheadBytes: number;
    requireActiveMember?: boolean;
    automation?: ProtectedReportRecord["automation"];
    chatReference?: ProtectedReportChatReference;
  },
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.submitReport",
    input,
  });
}

export function listProtectedFeedbackReports(
  stateDir: string,
  input: {
    status: "open" | "all";
    now: number;
    allTime?: { cursor?: { at: number; id: string } };
    ownerProfileId?: string;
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

export function readProtectedFeedbackReport(stateDir: string, id: string, ownerProfileId?: string) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.readReport",
    input: { id, ownerProfileId },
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
  input: { id: string; status: ProtectedFeedbackStatus; now: number; ownerProfileId?: string },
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

export function listProtectedTelemetry(stateDir: string, input: AdminTelemetryQuery) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedFeedback.telemetry.list",
    input,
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
