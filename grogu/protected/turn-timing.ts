import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ProtectedActivity } from "@openclaw/gateway-protocol/protected";
import { stableStringify } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import {
  protectedModelCallTimingLimit,
  sparkyGuestCloseLimit,
  type NativeSparkyGuestClose,
  type NativeSdkModelCallTiming,
  type ProtectedMissingTools,
  type ProtectedModelCallTimings,
  type ProtectedTurnIssue,
  type ProtectedWorkerStartFailure,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { protectedWorkerOutcome } from "../../src/state/protected-run-details.js";
import {
  isGmailReadFailureCode,
  isGmailReadTool,
  isMessagesReadTool,
  protectedToolCallLimit,
  type ConnectorReadStage,
  type ProtectedToolCall,
  type ProtectedToolEvidence,
} from "../../src/state/protected-tool-telemetry.js";
import { isMessagesWindowFailureCode } from "./main-connector-tools/contract.js";
import {
  maxNativeSparkyRequestToolLists,
  nativeSdkTurnOrderLimit,
  workerStartupOperation,
  type NativeGithubSearchTimeout,
  type NativeSdkTiming,
  type NativeSdkTurnOrder,
  type NativeToolExposure,
} from "./member-worker-contract.js";
import { nativeWarmMissMarks, type NativeWarmOrigin } from "./native-warm-marks.js";
import { createProcessLoad, processLoadNotes, type ProcessLoad } from "./process-load.js";
import {
  appendSparkyRequestOutcome,
  type ReplyRepeatEvidence,
  type SparkyRequestOutcome,
  type SparkyRequestOutcomes,
} from "./reply-repeat-evidence.js";
import type {
  ChatSearchFacts,
  JournalSaveFacts,
  JournalSuffixRefusalReason,
  NativeWorkerTiming,
  MessagesReadFacts,
  MessagesReadPhase,
  TelemetryWrite,
  ToolArgumentFacts,
  ToolOutcome,
  TurnTimingFacts,
} from "./telemetry-contract.js";
import { retainedSdkModelSchema, type RetainedSdkFailure } from "./turn-diagnostics.js";
type ToolCallEvent = Extract<TelemetryWrite["events"][number], { type: "tool.call" }>;
type Phase =
  | "admissionMs"
  | "providerRequestStartMs"
  | "firstProviderOutputMs"
  | "firstClientVisibleOutputMs";
export type ProtectedTurnTiming = Record<Phase, number | null> & { completionMs: number };

function warmCapacityPhase(
  failure: ProtectedWorkerStartFailure | undefined,
): NonNullable<TurnTimingFacts["warm_capacity_phase"]> {
  if (
    failure?.operation !== "workspace.open" ||
    failure.refusalReason !== "capacity" ||
    !("workspaceOpenDiagnostic" in failure)
  ) {
    return "unrecorded";
  }
  switch (failure.workspaceOpenDiagnostic) {
    case "admission:member-warm-custody":
    case "admission:workspace-custody":
      return "custody";
    case "admission:memory-shrink":
    case "admission:memory-pressure":
    case "admission:scratch-reserve":
    case "admission:startup-memory":
      return "pressure";
    default:
      return "unrecorded";
  }
}

/**
 * Fixed steps of a request, in the order they normally happen. A step records milliseconds
 * since the request started, so its cost is the gap to the step before it.
 */
export const protectedTurnMarks = [
  "identityVerified",
  "memberResolved",
  "accessAdmitted",
  "accessBound",
  "chatEntryRead",
  "routeGrantChecked",
  "bodyParsed",
  "aliasesPrepared",
  "storageScanUnprepared",
  "storageScanNonreusable",
  "storageScanArtifactRecovery",
  "storageScanAccountingChange",
  "storageAdmitted",
  "turnEntryRead",
  "admissionGrantChecked",
  "historyRead",
  "artifactsListed",
  "keyResolved",
  "memoryOpened",
  "runnerStarting",
  "nativeToolsStarting",
  "nativeToolsReady",
  "nativePromptReady",
  "nativeReadinessStarted",
  "nativeReadinessReady",
  "nativeWorkspaceQueued",
  "nativeWorkspaceDequeued",
  "nativeWorkspaceCapacityRefused",
  "nativeWorkspaceOpenExchangeStarted",
  "nativeWorkspaceOpenDispatched",
  "nativeWorkspaceReady",
  "nativeStartAccepted",
  "nativeJournalRestoreStarted",
  "nativeJournalRestoreSettled",
  "nativeWorkerReady",
  "nativeSdkOpenExchangeStarted",
  "nativeSdkOpenDispatched",
  "nativeSdkOpenAcknowledged",
  "nativeSdkOpenPollingStarted",
  "nativeSdkOpenReceipt",
  "nativeGithubToolsUnavailable",
  "nativeSdkReady",
  "nativeWarmAccountPrepared",
  "nativeWarmJournalBound",
  "nativeHotLookupStarted",
  "nativeHotLookupPending",
  "nativeHotLeaseReady",
  "nativeHotClaimed",
  "nativeResidentClaimed",
  ...nativeWarmMissMarks,
  "executionQueued",
  "executionAdmitted",
  "runnerEntered",
  "modelResolved",
  "authResolved",
  "contextEngineReady",
  "attemptDispatched",
  "contextAssembled",
  "toolStarted",
  "runnerReturned",
  "updatesFlushed",
  "childGatewayAdmitting",
  "childGatewayAdmitted",
  "childGatewaySdkClosing",
  "childGatewaySdkSettled",
  "childGatewaySchedulerStopping",
  "childGatewaySchedulerSettled",
  "resultRead",
  "firstReasoning",
  "firstReplyDelta",
  "nativeFirstMessageCommitStarted",
  "nativeFirstMessageJournalPublishStarted",
  "nativeFirstMessageJournalPublishSettled",
  "nativeFirstMessageCommitSettled",
  "journalPublishStarted",
  "journalPublishSettled",
  "journalCheckpointRead",
  "journalStaged",
  "journalVerified",
  "budgetSaved",
  "replyLastDelta",
  "nativeSdkTimingReceived",
  "journalCommitStarted",
  "nativeSessionClosed",
  "doneSent",
  "sdkCompactionStarted",
  "sdkCompactionSettled",
] as const;
export type ProtectedTurnMark = (typeof protectedTurnMarks)[number];
export function nativeWorkerPhaseTimings(
  marks: Partial<Record<ProtectedTurnMark, number>>,
  incomplete?: { phase: "admission" | "sdk-open"; at: number },
): NativeWorkerTiming {
  const duration = (start?: number, end?: number) =>
    start !== undefined && end !== undefined && end >= start ? Math.round(end - start) : undefined;
  return {
    native_workspace_fifo_ms: duration(marks.nativeWorkspaceQueued, marks.nativeWorkspaceDequeued),
    native_workspace_open_ms: duration(
      marks.nativeWorkspaceOpenDispatched,
      marks.nativeWorkspaceReady,
    ),
    native_journal_restore_ms: duration(
      marks.nativeJournalRestoreStarted,
      marks.nativeJournalRestoreSettled,
    ),
    native_worker_admission_ms: duration(
      marks.nativeJournalRestoreSettled ?? marks.nativeStartAccepted,
      marks.nativeWorkerReady ?? (incomplete?.phase === "admission" ? incomplete.at : undefined),
    ),
    native_sdk_open_ms: duration(
      marks.nativeSdkOpenExchangeStarted,
      marks.nativeSdkReady ?? (incomplete?.phase === "sdk-open" ? incomplete.at : undefined),
    ),
  };
}
export const protectedAdmissionSteps = [
  "identity",
  "profile",
  "sessionAdmission",
  "body",
  "storedAccount",
  "copilotCatalog",
  "newSessionEntry",
  "aliases",
  "storageLimit",
  "storageReservation",
  "sessionEntry",
  "turnRequestLookup",
  "finalAccess",
  "stagedFileSettlement",
  "firstMessageCommit",
] as const;
type AdmissionStep = (typeof protectedAdmissionSteps)[number];

/** Counts and durations a turn may report about the load it ran under and the work it did. */
export const protectedTurnNotes = [
  "activeTurns",
  "automationUnboundMainPostsAfterTopicUpdate",
  "copilotAccountMs",
  "copilotCatalogMs",
  "storageQueueMs",
  "storageScanMs",
  "modelRequests",
  "modelWallMs",
  "modelFirstOutputMs",
  "modelFirstTextMs",
  "modelInputTokens",
  "modelOutputTokens",
  "modelCacheReadTokens",
  "modelReasoningTokens",
  "nativeFirstRequestBytes",
  "photoOriginalBytes",
  "photoModelBytes",
  "photoPrepareMs",
  "journalBytes",
  "journalScratchBytes",
  "journalLimitBytes",
  "journalScratchRefused",
  "journalLimitRefused",
  "nativeSdkFirstTextMs",
  "nativeWorkerPrepareMs",
  "nativeWorkerContainerCreateMs",
  "nativeWorkerContainerPidMs",
  "nativeWorkerPeerAdmissionMs",
  "nativeSdkRuntimeStartMs",
  "nativeSdkRuntimeWaitMs",
  "nativeSdkSessionOpenMs",
  "nativeSdkGuestOpenMs",
  "nativeWarmPreparationMs",
  "nativeWarmControlWaitMs",
  "new_worker_starting",
  "exact_worker_starting",
  "nativeWarmWaitRetirementMs",
  "nativeWarmWaitBeforeSdkMs",
  "nativeWarmWaitSdkOpenMs",
  "nativeWarmStartToLookupMs",
  "nativeWarmStartToWorkspaceMs",
  "nativeWarmStartToNativeStartMs",
  "nativeWarmStartToWorkerReadyMs",
  "nativeWarmStartToAccountPreparedMs",
  "nativeWarmStartToBindMs",
  "nativeWarmStartToReadyMs",
  "nativeSdkWarmModelCatalogMs",
  "nativeSdkWarmGithubMcpMs",
  "nativeSdkWarmGithubToolsMs",
  "nativeSdkWarmAlternateAccountMs",
  "nativeFirstRequestWebSocket",
  "nativeFirstRequestStartedWsFallback",
  "nativeFirstRequestWsFallbackMs",
  "toolCalls",
  "toolMs",
  "searchMs",
  "fetchMs",
  "finishArtifactScanMs",
  "outcomeSaveMs",
  "replyEndToDoneMs",
  "sdkCompactionMs",
  ...processLoadNotes,
] as const;
export type ProtectedTurnNote = (typeof protectedTurnNotes)[number];

/** The numbers a terminal model request reports; a field is null when it was not measured. */
export type ModelRequestFacts = {
  wallDurationMs: number | null;
  timeToFirstOutputMs: number | null;
  timeToFirstTextMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  reasoningTokens: number | null;
};

/** Optional numbers on the timing line, in output order. */
export const protectedTurnExtras = ["turnOrdinal", "finishedAtSec", ...protectedTurnNotes] as const;
type Extra = (typeof protectedTurnExtras)[number];

// Counts admitted turns since this process started, so a first-turn warm-up cost stands out.
let admittedTurns = 0;

// Started by the first request, because it runs a timer and a diagnostics listener until exit.
let sharedLoad: ProcessLoad | undefined;
const processLoad = () => (sharedLoad ??= createProcessLoad());

/** Only timings, counts, and bounded diagnostics leave the protected turn's timing owner. */
export function createProtectedTurnTiming(startedAt: number, load: ProcessLoad = processLoad()) {
  const modelCalls: NativeSdkModelCallTiming[] = [];
  const nativeGithubSearchStartupTimeouts: NativeGithubSearchTimeout[] = [];
  let modelCallsTruncated = false;
  // Emit only the fixed timing record in the admission context, not private runner diagnostics.
  const emit = AsyncLocalStorage.bind((record: string) =>
    console.info("[protected-turn-timing]", record),
  );
  const phases: Record<Phase, number | null> = {
    admissionMs: null,
    providerRequestStartMs: null,
    firstProviderOutputMs: null,
    firstClientVisibleOutputMs: null,
  };
  const entryMarks: Partial<Record<Phase, number>> = {};
  let firstOutputAttempt: number | null = null;
  let sessionMode: TurnTimingFacts["session_mode"] = null;
  let warmOrigin: NativeWarmOrigin | undefined;
  let joinedWarmPhases: NativeWorkerTiming | undefined;
  let warmHintAt: number | undefined;
  let completedAt: number | undefined;
  const entryOffset = (now: number) => Math.round(now - startedAt);
  // Insertion order is the order the steps first happened.
  const marks: Partial<Record<ProtectedTurnMark, number>> = {};
  const admissionSteps = new Map<AdmissionStep, { start: number; end: number }>();
  const notes: Partial<Record<Extra, number>> = {};
  const journalSaves: Partial<Record<"first_message" | "reply", JournalSaveFacts>> = {};
  let journalReplySuffixRefusal: JournalSuffixRefusalReason | undefined;
  let admittedAt: number | undefined;
  let accessChecks = 0;
  let accessValidationMs = 0;
  let toolCalls = 0;
  let toolMs = 0;
  let nativeSdk: NativeSdkTiming | undefined;
  let nativeSdkModel: Pick<RetainedSdkFailure, "provider" | "model"> | undefined;
  const sdkTurnOrder: NativeSdkTurnOrder[] = [];
  let remainingTurnOrderEvents = nativeSdkTurnOrderLimit;
  let warmWorkerFailure: ProtectedWorkerStartFailure | undefined;
  let sdkToolExposure: (NativeToolExposure[number] & { sha256?: string })[] | undefined;
  let missingNativeTools: ProtectedMissingTools = [];
  const observedMissingNativeTools = new Map<string, ProtectedMissingTools[number]>();
  let sparkyRequestTools: { requests: (string[] | null)[]; truncated: boolean } | undefined;
  let replyRepeatEvidence: ReplyRepeatEvidence | undefined;
  let sparkyRequestOutcomes: SparkyRequestOutcomes | undefined;
  let sparkyGuestCloses: { requests: NativeSparkyGuestClose[]; dropped: number } | undefined;
  let finished = false;
  let firstSparkySentAt: number | undefined;
  let sparkyWatchdogExchangeInFlight: boolean | undefined;
  const toolMsByKind: Partial<Record<ProtectedActivity["kind"], number>> = {};
  const loadAtStart = load.mark();
  type TimedToolCall = {
    eventId: string;
    started: number;
    attemptId?: string;
    evidence: ProtectedToolCall;
    action?: string;
    resultOutcome?: ToolOutcome;
    notificationNotify?: boolean;
    shellExitCode?: number;
    earlierIdenticalCalls?: number;
    dispatchWaitMs?: number;
    argumentFailure?: ToolArgumentFacts;
    messagesRead?: MessagesReadFacts;
    chatSearch?: ChatSearchFacts;
    browserTiming?: ToolCallEvent["facts"]["browser_timing"];
    messagesReadPhases?: Partial<
      Record<Exclude<MessagesReadPhase, "messages_sudo_status_ms">, number>
    > & {
      messages_sudo_status_ms?: number[];
    };
    connectorReadStage?: ConnectorReadStage;
    reportedEnd?: number;
    hostFailure?: {
      operation: string;
      errorClass: NonNullable<ProtectedToolCall["toolFailure"]>["errorClass"];
      code?: string;
      exception?: { httpStatus?: number };
      sourceFrame?: string;
    };
    /** The latest facts were written as the call ended; the turn end skips it. */
    written?: boolean;
  };
  const calls = new Map<string, TimedToolCall>();
  const hostInvocations = new Map<string, number>();
  let retainToolTrace = false;
  let liveTrace: { traceId: string; write: (event: ToolCallEvent) => void } | undefined;
  const traceStartMs = () => Math.round(performance.timeOrigin + startedAt);
  let truncated = false;
  const toolEvidence = ({ started, evidence }: TimedToolCall, ended: number): ProtectedToolCall =>
    evidence.status === "interrupted"
      ? {
          ...evidence,
          status: evidence.failure ? "failed" : "interrupted",
          durationMs: Math.round(ended - started),
        }
      : evidence;
  const toolCallEvent = (
    traceId: string,
    call: TimedToolCall,
    ended: number,
    recordedAtMs: number,
  ): ToolCallEvent => {
    call.reportedEnd = ended;
    const evidence = toolEvidence(call, ended);
    const browser = evidence.browserFailure;
    const reason =
      evidence.toolFailure?.reason ??
      evidence.failure ??
      (call.shellExitCode !== undefined && call.shellExitCode !== 0 ? "shell_nonzero_exit" : null);
    const outcome: ToolOutcome =
      call.shellExitCode !== undefined
        ? call.shellExitCode === 0
          ? "ok"
          : "failed"
        : reason === "interrupted" || evidence.status === "interrupted"
          ? "interrupted"
          : call.resultOutcome === "refused" ||
              reason === "permission_denied" ||
              reason === "invalid_arguments" ||
              evidence.fetchOutcome === "blocked" ||
              evidence.httpStatus === 401 ||
              evidence.httpStatus === 403
            ? "refused"
            : evidence.status === "failed"
              ? "failed"
              : (call.resultOutcome ??
                (evidence.fetchOutcome === "empty" || evidence.fetchOutcome === "javascript_shell"
                  ? "empty"
                  : evidence.fetchOutcome === "raw_html"
                    ? "ok"
                    : "unknown"));
    const argumentCode = call.argumentFailure?.argument_code;
    const messagesWindowCause =
      reason === "invalid_arguments" &&
      isMessagesReadTool(evidence.tool) &&
      isMessagesWindowFailureCode(argumentCode)
        ? argumentCode
        : undefined;
    const hostCode = call.hostFailure?.code;
    const gmailCause =
      isGmailReadTool(evidence.tool) &&
      isGmailReadFailureCode(hostCode) &&
      (hostCode !== "gmail-read-not-confirmed" || !call.connectorReadStage)
        ? hostCode
        : undefined;
    const cause = messagesWindowCause ?? gmailCause ?? call.connectorReadStage;
    const unmapped =
      evidence.status === "failed" &&
      call.shellExitCode === undefined &&
      [null, "unknown", "exception", "error_result", "sdk_error", "tool_error"].includes(reason) &&
      (!call.hostFailure?.code || call.hostFailure.code === "unexpected_error") &&
      (evidence.httpStatus === undefined ||
        (evidence.httpStatus >= 200 && evidence.httpStatus < 300)) &&
      !evidence.postFailureCode &&
      !evidence.researchFailureCode &&
      !evidence.nativeFetchFailureCode &&
      !browser;
    return {
      event_id: call.eventId,
      trace_id: traceId,
      span_id: null,
      at_ms: Math.round(performance.timeOrigin + call.started),
      recorded_at_ms: recordedAtMs,
      source: "protected-tool",
      type: "tool.call",
      schema_version: 1,
      phase: null,
      reason,
      http_status: evidence.httpStatus ?? null,
      facts: {
        tool: evidence.tool,
        status: evidence.status,
        outcome,
        ...(call.notificationNotify !== undefined && {
          notification_notify: call.notificationNotify,
        }),
        ...(call.shellExitCode !== undefined && { exit_code: call.shellExitCode }),
        ...(call.attemptId && { attempt_id: call.attemptId }),
        ...(call.action && { action: call.action }),
        ...(cause ? { cause_code: cause } : unmapped && { cause_code: "unmapped_failure" }),
        duration_ms: evidence.durationMs,
        earlier_identical_calls: call.earlierIdenticalCalls ?? null,
        ...(call.dispatchWaitMs !== undefined && { dispatch_wait_ms: call.dispatchWaitMs }),
        ...call.messagesReadPhases,
        ...(call.chatSearch && { chat_search: call.chatSearch }),
        ...(call.browserTiming && { browser_timing: call.browserTiming }),
        input_bytes: evidence.inputBytes ?? null,
        output_bytes: evidence.outputBytes ?? null,
        full_output_bytes: evidence.fullOutputBytes ?? null,
        requested_limit: evidence.requestedLimit ?? null,
        returned_count: evidence.returnedCount ?? null,
        failure_stage: evidence.toolFailure?.stage ?? null,
        fetch_outcome: evidence.fetchOutcome ?? null,
        native_fetch_failure_code: evidence.nativeFetchFailureCode ?? null,
        post_failure_code: evidence.postFailureCode ?? null,
        research_failure_code: evidence.researchFailureCode ?? null,
        ...(call.hostFailure && {
          operation: call.hostFailure.operation,
          host_error_class: call.hostFailure.errorClass,
          host_failure_code: call.hostFailure.code,
          host_failure_frame: call.hostFailure.sourceFrame,
        }),
        ...call.argumentFailure,
        ...call.messagesRead,
        ...(browser && {
          browser_stage: browser.stage,
          browser_cause: browser.cause,
          browser_rpc_phase: browser.rpcPhase,
          browser_error_class: browser.errorClass,
        }),
      },
    };
  };
  return {
    traceStartMs,
    noteGithubSearchStartupTimeout(timing: NativeGithubSearchTimeout) {
      nativeGithubSearchStartupTimeouts.push(timing);
    },
    nativeSdkTurnOrder(order: NativeSdkTurnOrder) {
      if (remainingTurnOrderEvents === 0) {
        const last = sdkTurnOrder.at(-1);
        if (last) {
          last.truncated = true;
        }
        return;
      }
      const events =
        order.events.length <= remainingTurnOrderEvents
          ? order.events
          : [...order.events.slice(0, remainingTurnOrderEvents - 1), order.events.at(-1)!];
      remainingTurnOrderEvents -= events.length;
      sdkTurnOrder.push({
        events,
        truncated: order.truncated || events.length < order.events.length,
      });
    },
    noteSparkyRequestOutcome(
      outcome: SparkyRequestOutcome,
      openedAt?: number,
      sentAt?: number,
      headersAt?: number,
    ) {
      firstSparkySentAt ??= sentAt;
      sparkyRequestOutcomes ??= { requests: [], truncated: false };
      appendSparkyRequestOutcome(sparkyRequestOutcomes, {
        ...outcome,
        ...(openedAt !== undefined && {
          openedMs: Math.round(openedAt - startedAt),
          closedMs: Math.round(performance.now() - startedAt),
        }),
        ...(sentAt !== undefined && { sentMs: Math.round(sentAt - startedAt) }),
        ...(headersAt !== undefined && { headersMs: Math.round(headersAt - startedAt) }),
      });
    },
    noteSparkyWatchdog(exchangeInFlight: boolean) {
      sparkyWatchdogExchangeInFlight = exchangeInFlight;
    },
    noteSparkyGuestClose(receipt: NativeSparkyGuestClose) {
      if (finished) {
        return false;
      }
      sparkyGuestCloses ??= { requests: [], dropped: 0 };
      if (sparkyGuestCloses.requests.length === sparkyGuestCloseLimit) {
        sparkyGuestCloses.requests.shift();
        sparkyGuestCloses.dropped += 1;
      }
      sparkyGuestCloses.requests.push(receipt);
      return true;
    },
    noteReplyRepeat(facts: ReplyRepeatEvidence) {
      const provider = replyRepeatEvidence?.provider;
      replyRepeatEvidence = { ...replyRepeatEvidence, ...facts };
      if (provider && facts.provider && provider.repeatedWords > facts.provider.repeatedWords) {
        replyRepeatEvidence.provider = provider;
      }
    },
    toolCalls: {
      retainForTrace() {
        retainToolTrace = true;
      },
      /** Writes each call when it ends, so a long or crashed turn keeps its finished calls. */
      writeLive(traceId: string, write: (event: ToolCallEvent) => void) {
        liveTrace = { traceId, write };
      },
      start(id: string, tool: string, inputBytes?: number, attemptId?: string) {
        const prior = calls.get(id);
        if (prior) {
          prior.evidence.inputBytes ??= inputBytes;
          prior.attemptId ??= attemptId;
          return;
        }
        if (!retainToolTrace && calls.size >= protectedToolCallLimit) {
          truncated = true;
          return;
        }
        const started = performance.now();
        calls.set(id, {
          eventId: randomUUID(),
          started,
          attemptId,
          evidence: {
            tool,
            operation: tool,
            status: "interrupted",
            startedAtMs: Math.round(started - startedAt),
            durationMs: 0,
            inputBytes,
          },
        });
      },
      noteHostInvocation(id: string, args: unknown) {
        const call = calls.get(id);
        if (finished || !call || call.earlierIdenticalCalls !== undefined) {
          return;
        }
        const key = stableStringify([call.evidence.tool, args]);
        const earlier = hostInvocations.get(key) ?? 0;
        call.earlierIdenticalCalls = earlier;
        hostInvocations.set(key, earlier + 1);
        call.written = false;
      },
      noteHostDispatch(id: string, dispatchedAt: number) {
        const call = calls.get(id);
        if (call) {
          call.dispatchWaitMs = Math.max(0, Math.round(dispatchedAt - call.started));
        }
      },
      finish(
        id: string,
        {
          toolFailure,
          shellExitCode,
          browserTiming,
          ...fact
        }: Partial<Omit<ProtectedToolCall, "tool">> & {
          shellExitCode?: number;
          browserTiming?: ToolCallEvent["facts"]["browser_timing"];
        },
      ) {
        const call = calls.get(id);
        if (call) {
          call.shellExitCode ??= shellExitCode;
          call.browserTiming ??= browserTiming;
          Object.assign(call.evidence, fact, {
            durationMs: fact.durationMs ?? Math.round(performance.now() - call.started),
          });
          if (toolFailure) {
            call.evidence.toolFailure ??= toolFailure;
          }
          if (call.evidence.failure !== undefined) {
            call.evidence.status = "failed";
          }
          if (liveTrace && retainToolTrace) {
            const now = performance.now();
            liveTrace.write(
              toolCallEvent(liveTrace.traceId, call, now, Math.round(performance.timeOrigin + now)),
            );
            call.written = true;
          }
        }
      },
      note(
        id: string,
        fact: Partial<
          Pick<
            ProtectedToolCall,
            | "failure"
            | "operation"
            | "httpStatus"
            | "requestedLimit"
            | "returnedCount"
            | "fullOutputBytes"
            | "toolFailure"
            | "hostFailureDetail"
            | "postFailureCode"
            | "researchFailureCode"
          >
        >,
      ) {
        const call = calls.get(id);
        if (call) {
          Object.assign(call.evidence, fact);
          call.written = false;
        }
      },
      noteArgumentFailure(id: string, facts: ToolArgumentFacts) {
        const call = calls.get(id);
        if (call) {
          call.argumentFailure ??= facts;
          call.written = false;
        }
      },
      noteConnectorReadStage(id: string, stage: ConnectorReadStage) {
        const call = calls.get(id);
        if (call) {
          call.connectorReadStage = stage;
          call.written = false;
        }
      },
      noteMessagesRead(id: string, facts: MessagesReadFacts) {
        const call = calls.get(id);
        if (call) {
          call.messagesRead = { ...call.messagesRead, ...facts };
          call.written = false;
        }
      },
      noteChatSearch(id: string, facts: ChatSearchFacts) {
        const call = calls.get(id);
        if (call) {
          call.chatSearch = facts;
          call.written = false;
        }
      },
      noteMessagesReadPhase(id: string, phase: MessagesReadPhase, ms: number) {
        const call = calls.get(id);
        if (!call) {
          return;
        }
        const readPhases = (call.messagesReadPhases ??= {});
        if (phase === "messages_sudo_status_ms") {
          readPhases.messages_sudo_status_ms = [...(readPhases.messages_sudo_status_ms ?? []), ms];
        } else if (phase === "messages_registration_ms") {
          readPhases[phase] = (readPhases[phase] ?? 0) + ms;
        } else {
          readPhases[phase] = ms;
        }
        // Cancellation can return before retirement. Update the same event without
        // extending its duration or waiting for cleanup on the reply path.
        if (liveTrace && call.reportedEnd !== undefined) {
          liveTrace.write(
            toolCallEvent(
              liveTrace.traceId,
              call,
              call.reportedEnd,
              Math.round(performance.timeOrigin + performance.now()),
            ),
          );
          call.written = true;
        }
      },
      noteAction(id: string, action: string) {
        const call = calls.get(id);
        if (call) {
          call.action = action;
          call.written = false;
        }
      },
      noteResultOutcome(id: string, outcome: ToolOutcome) {
        const call = calls.get(id);
        if (call) {
          call.resultOutcome = outcome;
          call.written = false;
        }
      },
      noteNotificationDecision(id: string, notify: boolean) {
        const call = calls.get(id);
        if (call) {
          call.notificationNotify = notify;
          call.written = false;
        }
      },
      noteHostFailure(id: string, failure: NonNullable<TimedToolCall["hostFailure"]>) {
        const call = calls.get(id);
        if (call) {
          call.hostFailure = failure;
          call.evidence.operation = failure.operation;
          call.written = false;
        }
      },
      automationHostToolFailureSummary(): string | undefined {
        if (!retainToolTrace) {
          return undefined;
        }
        let failures = 0;
        let closedScopes = 0;
        for (const { earlierIdenticalCalls, evidence, hostFailure } of calls.values()) {
          // Only native host dispatch records an invocation, even on the first call.
          if (earlierIdenticalCalls === undefined) {
            continue;
          }
          const reason = evidence.toolFailure?.reason;
          if (
            evidence.status !== "failed" ||
            evidence.toolFailure?.stage !== "host" ||
            !hostFailure?.exception
          ) {
            return undefined;
          }
          if (hostFailure.code === "async_work_scope_closed") {
            closedScopes++;
          } else if (
            !evidence.researchFailureCode?.startsWith("research-storage:") &&
            (!hostFailure.code ||
              hostFailure.code === "sqlite_outcome_unknown" ||
              (hostFailure.code.startsWith("artifact_") &&
                hostFailure.code.endsWith("_unconfirmed")) ||
              (hostFailure.exception.httpStatus !== undefined &&
                hostFailure.exception.httpStatus < 500) ||
              reason === "invalid_arguments" ||
              reason === "permission_denied" ||
              reason === "path_not_found" ||
              reason === "result_too_large" ||
              reason === "interrupted" ||
              reason === "timeout" ||
              reason === "rate_limited")
          ) {
            return undefined;
          }
          failures++;
        }
        return failures === 0
          ? undefined
          : closedScopes === failures
            ? "All tool calls failed because Alcove closed the run's tool access."
            : "All tool calls failed inside Alcove.";
      },
      truncate() {
        truncated = true;
      },
      snapshot(): ProtectedToolEvidence | undefined {
        if (!calls.size && !truncated) {
          return undefined;
        }
        const ended = performance.now();
        const legacy: ProtectedToolCall[] = [];
        for (const call of calls.values()) {
          if (legacy.length === protectedToolCallLimit) {
            break;
          }
          legacy.push(toolEvidence(call, ended));
        }
        return {
          calls: legacy,
          truncated: truncated || calls.size > protectedToolCallLimit,
        };
      },
    },
    elapsedMs: () => entryOffset(performance.now()),
    workerStartOperation: () => workerStartupOperation((mark) => marks[mark] !== undefined),
    mark: (phase: Phase, modelOutputAttempt?: number) => {
      const now = performance.now();
      if (phase !== "firstProviderOutputMs" || modelOutputAttempt !== undefined) {
        entryMarks[phase] ??= entryOffset(now);
        if (phase === "firstProviderOutputMs") {
          firstOutputAttempt ??= modelOutputAttempt ?? null;
        }
      }
      if (phase === "admissionMs") {
        if (admittedAt === undefined) {
          phases.admissionMs = Math.round(now - startedAt);
          admittedAt = now;
          notes.turnOrdinal = ++admittedTurns;
        }
      } else {
        phases[phase] ??= Math.round(now - (admittedAt ?? startedAt));
      }
    },
    nativeSessionOpened(mode: NonNullable<TurnTimingFacts["session_mode"]>) {
      sessionMode ??= mode;
    },
    warmOrigin(origin: NativeWarmOrigin, hintAt?: number) {
      warmOrigin = origin;
      warmHintAt = hintAt;
    },
    joinedWarmPhases(durations: NativeWorkerTiming) {
      joinedWarmPhases = durations;
    },
    turnTiming(ending: TurnTimingFacts["ending"], clientVisible: boolean): TurnTimingFacts {
      const warm = protectedWorkerOutcome(marks);
      const lookup = marks.nativeHotLookupStarted !== undefined;
      const miss =
        lookup && warm !== "claimed" && warm !== "joined"
          ? (nativeWarmMissMarks.find(
              (mark) => `cold:${mark.slice("nativeHotMiss".length)}` === warm,
            ) ?? "unrecorded")
          : null;
      // Guest offsets share a clock with the SDK send, not with the host's Send.
      const guest = nativeSdk?.status !== "unavailable" ? nativeSdk : undefined;
      const sdkSend = guest?.sdkSendStartMs ?? guest?.sdkSendMs;
      const duration = (start: number | undefined, end: number | undefined) =>
        start !== undefined && end !== undefined && end >= start ? end - start : undefined;
      const requestLookup = admissionSteps.get("turnRequestLookup");
      return {
        ending,
        admission_ms: entryMarks.admissionMs ?? null,
        provider_start_host_ms: entryMarks.providerRequestStartMs ?? null,
        worker_queue_wait_ms: duration(
          marks.nativeHotLookupStarted ?? marks.nativePromptReady,
          marks.nativeHotClaimed ?? marks.nativeWorkerReady,
        ),
        ...(warm === "joined"
          ? {
              ...joinedWarmPhases,
              native_warm_lookup_ms: marks.nativeHotLookupStarted,
              native_warm_claim_ms: marks.nativeHotClaimed,
            }
          : nativeWorkerPhaseTimings(marks)),
        first_model_output_ms: entryMarks.firstProviderOutputMs ?? null,
        first_output_attempt: firstOutputAttempt,
        first_visible_output_ms: clientVisible
          ? (entryMarks.firstClientVisibleOutputMs ?? null)
          : null,
        first_reasoning_host_ms: marks.firstReasoning,
        first_text_host_ms: marks.firstReplyDelta,
        first_reasoning_guest_ms: duration(sdkSend, guest?.firstPublicReasoningMs),
        first_text_guest_ms: duration(sdkSend, guest?.firstPublicTextMs),
        sdk_model_settings_ms: guest?.modelSettingsMs,
        sdk_tool_binding_ms: guest?.toolBindingMs,
        turn_request_lookup_ms:
          requestLookup && Math.round(requestLookup.end - requestLookup.start),
        last_text_to_done_ms: notes.replyEndToDoneMs,
        photo_original_bytes: notes.photoOriginalBytes,
        photo_model_bytes: notes.photoModelBytes,
        photo_prepare_ms: notes.photoPrepareMs,
        journal_bytes: notes.journalBytes,
        journal_scratch_bytes: notes.journalScratchBytes,
        journal_limit_bytes: notes.journalLimitBytes,
        journal_scratch_refusal: notes.journalLimitRefused
          ? ("journal_limit" as const)
          : notes.journalScratchRefused
            ? ("guest_disk" as const)
            : undefined,
        journal_publish_ms: duration(marks.journalPublishStarted, marks.journalPublishSettled),
        journal_first_message_save: journalSaves.first_message,
        journal_reply_save: journalSaves.reply,
        journal_reply_suffix_refusal: journalSaves.reply ? undefined : journalReplySuffixRefusal,
        journal_publish_to_result_ms: duration(marks.journalPublishSettled, marks.resultRead),
        finish_artifact_scan_ms: notes.finishArtifactScanMs,
        outcome_save_ms: notes.outcomeSaveMs,
        result_to_done_ms: duration(marks.resultRead, marks.doneSent),
        completion_ms: entryOffset(completedAt ?? performance.now()),
        session_mode: sessionMode,
        warm_outcome: !lookup ? "no_lookup" : warm === "claimed" ? "hit" : miss ? "miss" : "join",
        ...(lookup && warmOrigin && { warm_origin: warmOrigin }),
        ...(lookup &&
          warmHintAt !== undefined &&
          miss !== "nativeHotMissBindingMismatchOtherChat" && {
            warm_hint_timing: warmHintAt > startedAt ? "after_send" : "before_send",
          }),
        ...(miss === "nativeHotMissNoLeaseCapacity" && {
          warm_capacity_phase: warmCapacityPhase(warmWorkerFailure),
        }),
        warm_miss_reason: miss,
      };
    },
    at: (step: ProtectedTurnMark, observedAt = performance.now()) => {
      marks[step] ??= Math.round(observedAt - startedAt);
    },
    async admissionStep<T>(step: AdmissionStep, run: () => Promise<T>) {
      const start = performance.now();
      try {
        return await run();
      } finally {
        admissionSteps.set(step, { start, end: performance.now() });
      }
    },
    note: (name: ProtectedTurnNote, value: number) => {
      notes[name] = Math.round(value);
    },
    noteJournalSave(stage: "first_message" | "reply", facts: JournalSaveFacts) {
      journalSaves[stage] = facts;
    },
    noteJournalReplySuffixRefusal(reason: JournalSuffixRefusalReason) {
      journalReplySuffixRefusal = reason;
    },
    warmWorkerFailure(failure: ProtectedWorkerStartFailure) {
      warmWorkerFailure = failure;
    },
    nativeSdk(report: NativeSdkTiming, provider: string, model: string) {
      nativeSdk = report;
      const selection = { provider, model };
      nativeSdkModel = Value.Check(retainedSdkModelSchema, selection) ? selection : undefined;
    },
    modelCall(call: NativeSdkModelCallTiming) {
      if (modelCalls.length === protectedModelCallTimingLimit) {
        modelCallsTruncated = true;
      } else {
        modelCalls.push(call);
      }
    },
    missingNativeTools: () => (missingNativeTools.length ? missingNativeTools : undefined),
    nativeToolExposure(
      snapshots: NativeToolExposure,
      admittedTools: readonly string[],
      searchFailure?: "github_search_startup_timeout" | "github_search_startup_failed",
    ) {
      const catalog =
        snapshots.find(({ phase }) => phase === "dispatch")?.tools ??
        snapshots.find(({ phase }) => phase === "first-response")?.tools;
      const registered = catalog && new Set(catalog.map(({ name }) => name));
      missingNativeTools = [...new Set(admittedTools)]
        .toSorted()
        .flatMap<ProtectedMissingTools[number]>((name) => {
          const reason =
            name === "web_search" && searchFailure
              ? searchFailure
              : registered && !registered.has(name)
                ? "missing_from_sdk_catalog"
                : undefined;
          return reason ? [{ name, reason }] : [];
        })
        .slice(0, 96);
      for (const tool of missingNativeTools) {
        observedMissingNativeTools.set(tool.name, tool);
      }
      if (!snapshots.length) {
        return;
      }
      sdkToolExposure = snapshots.map(({ tools, ...sample }) => {
        if (tools === null) {
          return { ...sample, tools };
        }
        const flagOrder = (flag: boolean | null) => (flag === null ? -1 : Number(flag));
        const ordered = tools.toSorted((a, b) =>
          a.name === b.name
            ? flagOrder(a.deferLoading) - flagOrder(b.deferLoading)
            : a.name < b.name
              ? -1
              : 1,
        );
        const sha256 = createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
        return { ...sample, tools: ordered, sha256 };
      });
    },
    nativeSparkyRequestTools(names: string[] | null) {
      sparkyRequestTools ??= { requests: [], truncated: false };
      if (sparkyRequestTools.requests.length >= maxNativeSparkyRequestToolLists) {
        sparkyRequestTools.truncated = true;
      } else {
        sparkyRequestTools.requests.push(names);
      }
    },
    /** One finished tool call. Parallel calls overlap, so their durations add up past wall time. */
    tool: (kind: ProtectedActivity["kind"], durationMs: number) => {
      toolCalls++;
      toolMs += durationMs;
      toolMsByKind[kind] = (toolMsByKind[kind] ?? 0) + durationMs;
    },
    /** Totals across the turn's model requests, which can overlap. */
    modelRequests: (requests: readonly ModelRequestFacts[]) => {
      if (requests.length === 0) {
        return;
      }
      notes.modelRequests = requests.length;
      // A total is left out when no request measured it, so a missing value is never read as zero.
      const total = (
        name: ProtectedTurnNote,
        pick: (request: ModelRequestFacts) => number | null,
      ) => {
        let sum: number | undefined;
        for (const request of requests) {
          const value = pick(request);
          if (value !== null) {
            sum = (sum ?? 0) + value;
          }
        }
        if (sum !== undefined) {
          notes[name] = Math.round(sum);
        }
      };
      total("modelWallMs", (request) => request.wallDurationMs);
      total("modelFirstOutputMs", (request) => request.timeToFirstOutputMs);
      total("modelFirstTextMs", (request) => request.timeToFirstTextMs);
      total("modelInputTokens", (request) => request.inputTokens);
      total("modelOutputTokens", (request) => request.outputTokens);
      total("modelCacheReadTokens", (request) => request.cacheReadTokens);
      total("modelReasoningTokens", (request) => request.reasoningTokens);
    },
    accessValidation() {
      const checkingAt = performance.now();
      accessChecks++;
      return () => {
        accessValidationMs += performance.now() - checkingAt;
      };
    },
    qualificationSpans(traceId: string, sparkyModel?: string) {
      const start = traceStartMs();
      const spans: TelemetryWrite["spans"] = [];
      const addSpan = (kind: string, provider: string, model: string, from: number, to: number) => {
        spans.push({
          trace_id: traceId,
          span_id: kind,
          parent_span_id: null,
          kind,
          provider,
          model,
          operation: null,
          started_at_ms: start + Math.round(from),
          ended_at_ms: start + Math.round(to),
          outcome: "complete",
        });
      };
      if (firstSparkySentAt !== undefined && sparkyModel) {
        addSpan(
          "send_to_provider_request_sent",
          "sparky",
          sparkyModel,
          0,
          firstSparkySentAt - startedAt,
        );
      }
      if (nativeSdk?.status !== undefined && nativeSdk.status !== "unavailable" && nativeSdkModel) {
        const { sendMs, sdkSendStartMs, spans: sdkSpans } = nativeSdk;
        const { admissionMs, providerRequestStartMs } = phases;
        const claimed = marks.nativeHotClaimed;
        if (
          sdkSendStartMs !== undefined &&
          sdkSendStartMs >= sendMs &&
          admissionMs !== null &&
          providerRequestStartMs !== null &&
          claimed !== undefined &&
          admissionMs + providerRequestStartMs + 3 >= claimed
        ) {
          const dispatch = Math.max(claimed, admissionMs + providerRequestStartMs);
          const rpc = dispatch + sdkSendStartMs - sendMs;
          const { provider, model } = nativeSdkModel;
          addSpan("send_to_sdk_rpc", provider, model, 0, rpc);
          const httpStart = sdkSpans.find(
            ({ phase, stage, startMs }) =>
              phase === "session.timing.model_http_to_response_headers" &&
              stage !== "warm" &&
              startMs >= sdkSendStartMs,
          )?.startMs;
          if (httpStart !== undefined) {
            addSpan(
              "sdk_rpc_to_provider_dispatch",
              provider,
              model,
              rpc,
              rpc + httpStart - sdkSendStartMs,
            );
          }
        }
      }
      const ended = performance.now();
      const endedAtMs = Math.round(performance.timeOrigin + ended);
      const toolEvents: TelemetryWrite["events"] = [];
      if (retainToolTrace) {
        for (const call of calls.values()) {
          if (!call.written) {
            toolEvents.push(toolCallEvent(traceId, call, ended, endedAtMs));
          }
        }
        if (truncated) {
          toolEvents.push({
            trace_id: traceId,
            span_id: null,
            recorded_at_ms: endedAtMs,
            source: "protected-tool",
            schema_version: 1,
            phase: null,
            event_id: randomUUID(),
            at_ms: endedAtMs,
            type: "tool.capture_incomplete",
            reason: "upstream_truncation",
            http_status: null,
            facts: {},
          });
        }
      }
      return {
        startedAtMs: start,
        endedAtMs,
        spans,
        toolEvents,
      };
    },
    finish(
      outcome: "complete" | "failed" | "interrupted",
      issue?: {
        phase: ProtectedTurnIssue["phase"];
        reason: ProtectedTurnIssue["reason"] | "release";
      },
      workerFailure?: ProtectedWorkerStartFailure,
      requestId?: string,
      evidenceRunId?: string,
      sdkFailure?: RetainedSdkFailure,
    ) {
      finished = true;
      hostInvocations.clear();
      completedAt ??= performance.now();
      const result = {
        ...phases,
        completionMs: Math.round(completedAt - (admittedAt ?? startedAt)),
      };
      notes.finishedAtSec = Math.round(Date.now() / 1000);
      const processChange = load.since(loadAtStart);
      for (const name of processLoadNotes) {
        notes[name] = Math.round(processChange[name]);
      }
      if (toolCalls > 0) {
        notes.toolCalls = toolCalls;
        notes.toolMs = Math.round(toolMs);
        if (toolMsByKind.search !== undefined) {
          notes.searchMs = Math.round(toolMsByKind.search);
        }
        if (toolMsByKind.fetch !== undefined) {
          notes.fetchMs = Math.round(toolMsByKind.fetch);
        }
      }
      const admission = Object.fromEntries(
        [...admissionSteps].map(([step, { start, end }]) => [
          step,
          {
            wallMs: Math.round(end - start),
            loopStallMs: Math.round(load.loopStallBetween(start, end)),
          },
        ]),
      );
      let modelCallTimings: ProtectedModelCallTimings | undefined;
      if (modelCalls.length > 0) {
        const completeTimeline =
          !modelCallsTruncated && modelCalls.every(({ startAtMs }) => startAtMs !== undefined);
        let latestEndAtMs: number | undefined;
        const timeline: ProtectedModelCallTimings["calls"] = [];
        for (const call of modelCalls.toSorted(
          (a, b) => (a.startAtMs ?? a.endAtMs) - (b.startAtMs ?? b.endAtMs),
        )) {
          if (completeTimeline && latestEndAtMs !== undefined && call.startAtMs !== undefined) {
            timeline.push({ ...call, gapBeforeMs: Math.max(0, call.startAtMs - latestEndAtMs) });
          } else {
            timeline.push(call);
          }
          latestEndAtMs = Math.max(latestEndAtMs ?? 0, call.endAtMs);
        }
        modelCallTimings = { calls: timeline, truncated: modelCallsTruncated };
      }
      emit(
        JSON.stringify({
          ...result,
          accessChecks,
          accessValidationMs: Math.round(accessValidationMs),
          outcome,
          ...(nativeGithubSearchStartupTimeouts.length && {
            nativeGithubSearchStartupTimeouts,
          }),
          ...(requestId && { requestId }),
          ...(evidenceRunId && requestId !== evidenceRunId && { evidenceRunId }),
          ...(issue && { failurePhase: issue.phase, failureReason: issue.reason }),
          ...(outcome === "failed" && sdkFailure && { sdkFailure }),
          ...(workerFailure && { workerFailure }),
          ...(warmWorkerFailure && { warmWorkerFailure }),
          ...notes,
          marks,
          admissionSteps: admission,
          ...(nativeSdk ? { nativeSdk } : {}),
          ...(nativeSdkModel ? { nativeSdkModel } : {}),
          ...(sdkTurnOrder.length > 0 ? { sdkTurnOrder } : {}),
          ...(sdkToolExposure ? { sdkToolExposure } : {}),
          ...(observedMissingNativeTools.size > 0 && {
            missingTools: [...observedMissingNativeTools.values()]
              .toSorted((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1))
              .slice(0, 96),
          }),
          ...(sparkyRequestTools ? { sparkyRequestTools } : {}),
          ...(replyRepeatEvidence ? { replyRepeatEvidence } : {}),
          ...(sparkyRequestOutcomes ? { sparkyRequestOutcomes } : {}),
          ...(sparkyWatchdogExchangeInFlight !== undefined && { sparkyWatchdogExchangeInFlight }),
        }),
      );
      return {
        ...result,
        modelCalls: modelCallTimings,
        sparkyGuestCloses,
        warmWorkerFailure,
        landmarks: {
          ...Object.fromEntries(Object.entries(marks).filter(([, elapsed]) => elapsed >= 0)),
          ...Object.fromEntries(
            Object.entries(admission).map(([step, { wallMs }]) => [`admission_${step}Ms`, wallMs]),
          ),
        },
      };
    },
  };
}

export type ProtectedTurnTimer = ReturnType<typeof createProtectedTurnTiming>;
