import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { Type } from "typebox";
import { racePromiseWithAbortSignal, sleepWithAbort } from "../../packages/retry/src/index.js";
import {
  nativeAttachmentImageBatchBytes,
  nativeAttachmentImageBytes,
} from "../member-runtime/attachment-image-limits.mjs";
import { nativeAttachmentImageMimeTypes, protectedAttachmentPolicy } from "./attachments.js";
import { ProtectedError } from "./errors.js";
import {
  decodeMemberWorkerChunk,
  MEMBER_WORKER_CHUNK_BYTES,
  MEMBER_WORKER_HISTORY_RECORD_BYTES,
  MEMBER_WORKER_TOOL_RESULT_BYTES,
  MEMBER_WORKER_VERSION,
  MemberWorkerConnectionLost,
  MemberWorkerControlCapacity,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerNativeAdmissionDisconnected,
  MemberWorkerNativeAdmissionRefusal,
  MemberWorkerNativeAdmissionTimeout,
  MemberWorkerRetirementError,
  NATIVE_WORKSPACE_PUBLICATION_TOOL,
  guestNativeClaimRefusalSchema,
  parseMemberWorkerResponse,
  parseNativeSessionExchange,
  statusFields,
  type MemberWorkerControl,
  type NativeClaimRefusal,
  type NativeHistoryImportMessage,
  type NativeSessionEvent,
  type NativeSessionFrame,
  type NativeSdkTurnOrder,
  type NativeSettledTurnSelection,
  type SeatsResponsePhase,
} from "./member-worker-contract.js";
import {
  appendNativeSparkyRequest,
  exchangeNativeSparkyResponse,
  prepareNativeSparkyRelay,
  type NativeSparkyRoute,
} from "./member-worker-native-sparky.js";
import {
  bindSdkJournalWorkerTransfer,
  type SdkJournalSnapshotManifest,
} from "./sdk-journal-snapshot.js";
import type { ProtectedTurnTimer } from "./turn-timing.js";

export async function retryNativeWorkerCapacity<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  matches = (error: unknown) => error instanceof MemberWorkerFailure && error.reason === "capacity",
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (!matches(error)) {
        throw error;
      }
      if (error instanceof MemberWorkerControlCapacity) {
        await racePromiseWithAbortSignal(error.slotReleased, signal, (aborted) => aborted.reason);
      } else {
        await sleepWithAbort(250, signal);
      }
    }
  }
}

type Opening = Extract<NativeSessionFrame, { type: "open" }> & {
  traceSdk?: true;
  sdkCache?: string;
};
type NativeJournal = {
  jobId: string;
  leaseId: string;
  restore?: {
    files: SdkJournalSnapshotManifest["files"];
    read: Parameters<ReturnType<typeof bindSdkJournalWorkerTransfer>["restore"]>[1];
  };
};
type Turn = Extract<NativeSessionFrame, { type: "turn" }>;
type SparkyResponse = ReturnType<typeof exchangeNativeSparkyResponse>;
type SparkyRead = {
  result?: { next: Awaited<ReturnType<SparkyResponse["next"]>> } | { error: unknown };
};
function readSparkyFrame(response: SparkyResponse): SparkyRead {
  const read: SparkyRead = {};
  void response.next().then(
    (next) => {
      read.result = { next };
    },
    (error: unknown) => {
      read.result = { error };
    },
  );
  return read;
}
type Tool = Extract<NativeSessionEvent, { type: "tool" }>;
type Output = Extract<
  NativeSessionEvent,
  {
    type:
      | "delta"
      | "reasoning"
      | "usage"
      | "activity"
      | "modelCall"
      | "sdkTiming"
      | "sources"
      | "compaction";
  }
>;
type Authority = {
  signal: AbortSignal;
  assertCurrent(): void;
  revalidate(): Promise<void>;
};

export function isRevokedNativeWarmAuthority(error: unknown): boolean {
  return (
    error instanceof ProtectedError &&
    (error.code === "unauthorized" ||
      error.code === "model_account_reconnect_required" ||
      error.code === "model_account_grant_unavailable")
  );
}
type RequestFailure = Pick<
  Extract<NativeSessionEvent, { type: "requestFailed" }>,
  "reason" | "status" | "diagnostic" | "timeoutMs" | "sparkyExchangeInFlight"
>;
type NativeImages = readonly { mimeType: string; bytes: Uint8Array }[];
type WorkspaceFileRead = (offset: number) => Promise<{ bytes: Buffer; totalBytes: number }>;
type SealedSdkJournal = {
  manifest: SdkJournalSnapshotManifest;
  source: ReturnType<typeof bindSdkJournalWorkerTransfer>;
};
type SettledContinuation = {
  selection: NativeSettledTurnSelection;
  authority: Authority;
  onStart(): void;
  planTool?(event: Tool): "execute" | { type: "reply"; text: string } | undefined;
  assertComplete?(): void;
};
type TurnInput = {
  turn: Omit<Turn, "type" | "turnId" | "imageCount" | "traceWarmSdk">;
  traceSdk?: true;
  prepareContinuation?(authority: Authority): SettledContinuation | undefined;
  images?: NativeImages;
  authority: Authority;
  onSeatsAeroCall?(call: import("./seats-aero-mcp.js").SeatsAeroCall, callId: string): void;
  onSeatsAeroDiscovery?(result: import("./seats-aero-mcp.js").SeatsAeroDiscovery): void;
  onSeatsAeroFlightProof?(
    callId: string,
    result: import("./seats-aero-mcp.js").SeatsAeroFlightProof,
  ): void;
  onPluginLoad?(event: Extract<NativeSessionEvent, { type: "pluginLoad" }>): void | Promise<void>;
  onFrame?(type: NativeSessionEvent["type"], tool?: string): void;
  onToolEvidenceTruncated?(): void;
  onToolExposure?(
    exposure: NonNullable<Extract<NativeSessionEvent, { type: "complete" }>["sdkToolExposure"]>,
  ): void;
  onSdkTurnOrder?(order: NativeSdkTurnOrder): void;
  onSparkyRequestTools?(names: string[] | null): void;
  onSparkyReply?: Parameters<typeof exchangeNativeSparkyResponse>[7];
  onSparkyRequestOutcome?: Parameters<typeof exchangeNativeSparkyResponse>[8];
  onEvent(event: Output): void | Promise<void>;
  commitFirstMessage?(sealed: SealedSdkJournal, messageId: string): Promise<void>;
  commitJournal?(
    sealed: SealedSdkJournal,
    text: string,
    continuation?: { replyEventId: string; authority: Authority },
  ): Promise<void>;
  onTool(
    event: Tool,
    signal: AbortSignal,
    custody: Readonly<{ jobId: string; workspaceId: string }>,
    readWorkspaceFile?: WorkspaceFileRead,
  ): Promise<{ type: "reply"; text: string } | { type: "retire" }>;
};
type TurnResult =
  | { type: "complete"; text: string; needsIdleCompaction?: true }
  | { type: "retired"; turnId: string; callId: string; jobId: string; workspaceId: string };
type Fallback = {
  interceptSparkyOutage?: boolean;
  prepare(
    failure: RequestFailure,
  ): Promise<{ session: NativeSession; input: TurnInput } | undefined>;
  prepareContinuation?(
    failure: NativeWorkerRequestFailure["failure"],
  ): Promise<SettledContinuation | undefined>;
  onAttempt(event: RequestFailure & { primaryModel: string; fallbackModel: string }): void;
};
export type NativeSession = {
  readonly sessionId: string;
  readonly freshJournal?: {
    worker: { bootGeneration: string; workspaceId: string; jobId: string };
    readWorkerFence(): { bootGeneration: string; workspaceId: string; jobId: string };
    preparedLeaseId: string;
  };
  readonly restoredJournal?: {
    worker: { bootGeneration: string; workspaceId: string; jobId: string };
    readWorkerFence(): { bootGeneration: string; workspaceId: string; jobId: string };
    restoredLease: import("./sdk-journal-snapshot.js").SdkJournalLease;
  };
  claim(
    current: Authority,
    resolveSparkyCredential?: NativeSparkyRoute["resolveCredential"],
    noteRefusal?: (refusal: NativeClaimRefusal) => void,
  ): Promise<boolean>;
  close(): Promise<void>;
  park?(): Promise<string | undefined>;
  holdResident?(): Promise<boolean>;
  sealJournal?(): Promise<SealedSdkJournal>;
  compactHistory?(): Promise<void>;
  forkHistory?(eventId?: string): Promise<void>;
  importHistoryMessage?(
    input:
      | { role: "user"; text: string; images?: NativeImages }
      | (Exclude<NativeHistoryImportMessage, { role: "user" }> & { text: string }),
  ): Promise<void>;
  truncateHistory?(eventId: string): Promise<void>;
  send(input: TurnInput, fallback?: Fallback): Promise<TurnResult>;
};

export class NativeSdkCacheMiss extends Error {
  constructor() {
    super("The native SDK cache could not be resumed.");
  }
}

export class NativeGithubToolsUnavailable extends Error {
  constructor() {
    super("The native SDK could not prepare the admitted GitHub tool identity.");
  }
}

export class NativeSparePreparationFailure extends MemberWorkerFailure {
  constructor(
    readonly phase: Extract<NativeSessionEvent, { type: "prepareFailed" }>["phase"],
    readonly openElapsedMs: number,
  ) {
    super("execution-failed", "native.exchange");
  }
}

export class NativeWorkerRequestFailure extends Error {
  constructor(
    readonly failure: RequestFailure,
    readonly replaySafe: boolean,
  ) {
    super("Native Copilot provider request failed.");
  }
}

export class NativeJournalOpenFailure extends ProtectedError {
  constructor(
    readonly sdkFailure: Extract<NativeSessionEvent, { type: "journalOpenFailed" }>,
    readonly sdkSummary: string,
  ) {
    const resuming = sdkFailure.phase === "resume";
    const identity = sdkFailure.identityFailure;
    const auth = identity?.kind === "http" && [401, 403].includes(identity.httpStatus);
    super(
      503,
      resuming ? "main_journal_resume_failed" : "main_journal_open_failed",
      auth
        ? "GitHub did not authorize the Copilot connection. Reconnect GitHub Copilot or ask the account owner to check its permissions. No model request was sent."
        : `The SDK could not ${resuming ? "reopen" : "create"} Main history. ${sdkSummary} No model request was sent.`,
    );
  }
}

const unexpected = () => new MemberWorkerFailure("invalid-request");

export async function openMemberWorkerNativeSession(options: {
  control: MemberWorkerControl;
  workspaceId: string;
  opening: Opening;
  sparky?: NativeSparkyRoute;
  warm?: true;
  freshStartRetry?: {
    signal: AbortSignal;
    onRefusal(error: MemberWorkerControlCapacity): void;
  };
  residentAdmission?: true;
  relayContextTiers?: boolean;
  journal?: NativeJournal;
  authority: Authority;
  markSetup?: ProtectedTurnTimer["at"];
  onStartAccepted?: () => void;
  noteSetup?: ProtectedTurnTimer["note"];
  settleWorkspace(): Promise<void>;
  onCleanupError(error: unknown): void;
}): Promise<NativeSession> {
  const { control, workspaceId, settleWorkspace, warm, residentAdmission, onCleanupError } =
    options;
  let openingAuthority: Authority | undefined = options.authority;
  let exchangeAuthority: Authority | undefined = openingAuthority;
  const { traceSdk, sdkCache, ...opening } = options.opening;
  const journal = options.journal;
  let sparky: ReturnType<typeof prepareNativeSparkyRelay> | undefined;
  let resolveCredential = warm ? undefined : options.sparky?.resolveCredential;
  const jobId = journal?.jobId ?? randomUUID();
  const lifetime = new AbortController();
  const startupDeadline = AbortSignal.timeout(30_000);
  const workspaceSignal = AbortSignal.any([openingAuthority.signal, lifetime.signal]);
  const startSignal = AbortSignal.any([workspaceSignal, startupDeadline]);
  let closing: Promise<void> | undefined;
  let completedClose: Promise<void> | undefined;
  let replyComplete = false;
  let completedTurnId: string | undefined;
  let parking = false;
  let active = false;
  let compacting: Promise<void> | undefined;
  let sealing = false;
  let claimed = !warm;
  let claiming = false;
  let reasoningSummaries = false;
  let streamReasoningAvailable = false;
  let contextTiersAvailable = false;
  let workspacePublicationAvailable = false;
  let canPark: boolean;
  const close = () => {
    lifetime.abort();
    closing ??= Promise.resolve().then(settleWorkspace);
    return closing;
  };
  const retireAfterError = async (error: unknown, retire = close): Promise<never> => {
    try {
      await retire();
    } catch (settlementError) {
      if (error instanceof MemberWorkerRetirementError && error.cause === settlementError) {
        throw error;
      }
      throw new MemberWorkerRetirementError(error, settlementError);
    }
    throw error;
  };
  const envelope = () =>
    ({
      version: MEMBER_WORKER_VERSION,
      requestId: randomUUID(),
      workspaceId,
      jobId,
    }) as const;
  async function exchange(
    frame: NativeSessionFrame | null,
    current: Authority,
    signal: AbortSignal,
    turnId: string | null,
    onDispatch?: () => void,
  ): Promise<{ admitted: boolean; frame: NativeSessionEvent | null }> {
    signal.throwIfAborted();
    const admitted = exchangeAuthority;
    if (!admitted) {
      throw unexpected();
    }
    const refreshAuthority = async () => {
      if (current !== admitted) {
        await admitted.revalidate();
      }
      await current.revalidate();
    };
    // An empty poll sends no user data. Check the live grant before handling a
    // returned frame, not while waiting for active output.
    const receiveOnly = frame === null && active;
    if (!receiveOnly) {
      await refreshAuthority();
    }
    const request = { ...envelope(), op: "native.exchange" as const, frame };
    const assertCurrent = () => {
      admitted.assertCurrent();
      current.assertCurrent();
    };
    const response = await control.exchange(request, assertCurrent, signal, onDispatch);
    signal.throwIfAborted();
    assertCurrent();
    const result = parseNativeSessionExchange(request, response, turnId);
    if (receiveOnly && result.frame) {
      await refreshAuthority();
      signal.throwIfAborted();
      assertCurrent();
    }
    return result;
  }
  async function transferImages(
    images: NativeImages,
    turnId: string,
    current: Authority,
    signal: AbortSignal,
  ) {
    const policy = protectedAttachmentPolicy(null);
    let imageBytes = 0;
    if (
      images.length > policy.maxAttachments ||
      images.some(({ mimeType, bytes }) => {
        imageBytes += bytes.byteLength;
        return (
          !nativeAttachmentImageMimeTypes.includes(mimeType) ||
          bytes.byteLength === 0 ||
          bytes.byteLength > nativeAttachmentImageBytes ||
          imageBytes > nativeAttachmentImageBatchBytes
        );
      })
    ) {
      throw unexpected();
    }
    for (const { mimeType, bytes } of images) {
      for (let offset = 0; offset < bytes.byteLength; offset += MEMBER_WORKER_CHUNK_BYTES) {
        const end = Math.min(offset + MEMBER_WORKER_CHUNK_BYTES, bytes.byteLength);
        const { admitted, frame } = await exchange(
          {
            type: "imageChunk",
            turnId,
            mimeType,
            data: Buffer.from(bytes.subarray(offset, end)).toString("base64"),
            last: end === bytes.byteLength,
          },
          current,
          signal,
          turnId,
        );
        if (!admitted || frame) {
          throw unexpected();
        }
      }
    }
  }
  async function mutateHistory(
    frame: Extract<
      NativeSessionFrame,
      { type: "historyImport" | "historyTruncate" | "historyFork" | "historyCompact" }
    >,
    images: NativeImages = [],
  ) {
    const current = openingAuthority;
    if (!journal || !opening.historyOnly || !current || active || sealing || closing || !claimed) {
      throw unexpected();
    }
    active = true;
    const relayAbort = new AbortController();
    const signal = AbortSignal.any([
      current.signal,
      lifetime.signal,
      relayAbort.signal,
      AbortSignal.timeout(frame.type === "historyCompact" ? 120_000 : 30_000),
    ]);
    let response: SparkyResponse | undefined;
    let responseRead: SparkyRead | undefined;
    let request: { id: string; chunks: Uint8Array[]; bytes: number } | undefined;
    let requestSent = false;
    try {
      await transferImages(images, frame.turnId, current, signal);
      const encoded = frame.type === "historyImport" ? Buffer.from(JSON.stringify(frame)) : null;
      if (encoded && encoded.byteLength > MEMBER_WORKER_HISTORY_RECORD_BYTES) {
        throw new Error("A legacy history record exceeds the SDK import limit.");
      }
      let result: NativeSessionEvent | null = null;
      if (encoded && encoded.byteLength > 16 * 1024) {
        for (let offset = 0; offset < encoded.byteLength; offset += MEMBER_WORKER_CHUNK_BYTES) {
          const end = Math.min(offset + MEMBER_WORKER_CHUNK_BYTES, encoded.byteLength);
          const last = end === encoded.byteLength;
          const reply = await exchange(
            {
              type: "historyImportChunk",
              turnId: frame.turnId,
              data: encoded.subarray(offset, end).toString("base64"),
              last,
            },
            current,
            signal,
            frame.turnId,
          );
          if (!reply.admitted || (!last && reply.frame)) {
            throw unexpected();
          }
          result = reply.frame;
        }
      } else {
        result = (await exchange(frame, current, signal, frame.turnId)).frame;
      }
      while (!result || (frame.type === "historyCompact" && result.type === "sparkyRequest")) {
        let outbound: NativeSessionFrame | null = null;
        if (result?.type === "sparkyRequest") {
          if (!sparky || requestSent || (request && request.id !== result.requestId)) {
            throw unexpected();
          }
          request ??= { id: result.requestId, chunks: [], bytes: 0 };
          appendNativeSparkyRequest(request, result.data);
          if (result.last) {
            requestSent = true;
            const body = new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(request.chunks, request.bytes),
            );
            response = exchangeNativeSparkyResponse(
              sparky,
              body,
              current,
              signal,
              frame.turnId,
              request.id,
            );
            request = undefined;
          }
        }
        if (response) {
          responseRead ??= readSparkyFrame(response);
          const settled = responseRead.result;
          if (settled) {
            responseRead = undefined;
            if ("error" in settled) {
              throw settled.error;
            }
            if (settled.next.done) {
              response = undefined;
            } else {
              outbound = settled.next.value;
            }
          }
        }
        if (!outbound && !result) {
          await pause(25, undefined, { signal });
        }
        const reply = await exchange(outbound, current, signal, frame.turnId);
        if (!reply.admitted) {
          throw unexpected();
        }
        result = reply.frame;
        if (result?.type === "sparkyCancel" && frame.type === "historyCompact" && requestSent) {
          throw new Error("The SDK canceled the idle compaction request.");
        }
      }
      if (frame.type === "historyFork" && result.type === "historyForked") {
        if (result.sdkSessionId === opening.sessionId) {
          throw unexpected();
        }
        forkSessionId = result.sdkSessionId;
      } else if (
        !(
          (frame.type === "historyImport" && result.type === "historyImported") ||
          (frame.type === "historyTruncate" && result.type === "historyTruncated") ||
          (frame.type === "historyCompact" && result.type === "historyCompacted" && !request)
        )
      ) {
        throw unexpected();
      }
    } catch (error) {
      return retireAfterError(error);
    } finally {
      try {
        relayAbort.abort();
        await response?.return(undefined);
      } finally {
        active = false;
      }
    }
  }
  try {
    const authority = openingAuthority;
    if (
      (opening.historyOnly && !journal) ||
      (opening.historyCompaction && (!opening.historyOnly || !journal?.restore)) ||
      (journal &&
        (residentAdmission ||
          traceSdk ||
          sdkCache ||
          Boolean(warm) !== Boolean(opening.prepareSdk)))
    ) {
      throw unexpected();
    }
    if ((options.sparky?.model ?? null) !== (opening.sparky?.model ?? null)) {
      throw unexpected();
    }
    if (options.sparky) {
      const route = options.sparky;
      sparky = prepareNativeSparkyRelay({
        ...route,
        resolveCredential: () => {
          if (!resolveCredential) {
            throw unexpected();
          }
          return resolveCredential();
        },
      });
    }
    const start = async () => {
      await authority.revalidate();
      startSignal.throwIfAborted();
      const request = {
        ...envelope(),
        op: "native.start" as const,
        ...(traceSdk && { traceSdk }),
        ...(sdkCache && { sdkCache }),
        ...(journal && {
          journal: {
            sessionId: opening.sessionId,
            leaseId: journal.leaseId,
            restore: Boolean(journal.restore),
          },
        }),
      };
      try {
        parseMemberWorkerResponse(
          request,
          { accepted: Type.Literal(true) },
          await control.exchange(request, authority.assertCurrent, startSignal),
        );
      } catch (error) {
        if (error instanceof MemberWorkerConnectionLost) {
          error.operation = request.op;
        }
        if (
          sdkCache &&
          sdkCache !== "seed" &&
          error instanceof MemberWorkerFailure &&
          error.reason === "not-found"
        ) {
          throw new NativeSdkCacheMiss();
        }
        throw error;
      }
    };
    if (options.freshStartRetry) {
      const retry = options.freshStartRetry;
      await retryNativeWorkerCapacity(
        start,
        AbortSignal.any([startSignal, retry.signal]),
        (error) => {
          if (!(error instanceof MemberWorkerControlCapacity)) {
            return false;
          }
          retry.onRefusal(error);
          return true;
        },
      );
    } else if (warm) {
      await start();
    } else {
      await retryNativeWorkerCapacity(start, startSignal);
    }
    options.markSetup?.("nativeStartAccepted");
    options.onStartAccepted?.();
    const restoreJournal = async (admitted: NativeJournal, current = authority) => {
      if (!admitted.restore) {
        return;
      }
      const transfer = bindSdkJournalWorkerTransfer({
        workspaceId,
        jobId,
        leaseId: admitted.leaseId,
        signal: startSignal,
        assertCurrent: current.assertCurrent,
        async exchange(operation, assertCurrent, signal) {
          if (current !== authority) {
            await current.revalidate();
            signal?.throwIfAborted();
          }
          return control.exchange(operation, assertCurrent, signal);
        },
      });
      await transfer.restore(admitted.restore.files, admitted.restore.read);
    };
    if (journal) {
      await restoreJournal(journal);
    }
    try {
      for (;;) {
        const { admitted, frame } = await exchange(null, authority, startSignal, null);
        if (frame) {
          throw unexpected();
        }
        if (admitted) {
          break;
        }
        await pause(50, undefined, { signal: startSignal });
      }
    } catch (error) {
      if (startupDeadline.aborted && startSignal.reason === startupDeadline.reason) {
        throw new MemberWorkerNativeAdmissionTimeout("admission");
      }
      if (error instanceof MemberWorkerControlTimeout) {
        throw new MemberWorkerNativeAdmissionTimeout(error.controlPhase);
      }
      if (error instanceof MemberWorkerFailure) {
        throw new MemberWorkerNativeAdmissionRefusal(
          error.reason,
          "native.exchange",
          undefined,
          error.admissionTermination,
        );
      }
      if (error instanceof MemberWorkerConnectionLost) {
        throw new MemberWorkerNativeAdmissionDisconnected(error.message, { cause: error });
      }
      throw error;
    }
    options.markSetup?.("nativeWorkerReady");
    const openStartedAt = performance.now();
    options.markSetup?.("nativeSdkOpenExchangeStarted", openStartedAt);
    let event = (
      await exchange(
        { ...opening, sparky: options.sparky ? { model: options.sparky.model } : null },
        authority,
        startSignal,
        null,
        options.markSetup && (() => options.markSetup?.("nativeSdkOpenDispatched")),
      )
    ).frame;
    options.markSetup?.("nativeSdkOpenAcknowledged");
    if (!event) {
      options.markSetup?.("nativeSdkOpenPollingStarted");
    }
    while (!event) {
      await pause(50, undefined, { signal: startSignal });
      event = (await exchange(null, authority, startSignal, null)).frame;
    }
    options.markSetup?.("nativeSdkOpenReceipt");
    if (
      event.type === "journalOpenFailed" &&
      journal &&
      event.phase === (journal.restore ? "resume" : "create")
    ) {
      const message = {
        provider_registry: "The requested provider was not registered.",
        github_identity: "The SDK could not establish its GitHub identity.",
        model_admission: "The requested model was not admitted.",
        journal_state: "The SDK reported an error in the journal state.",
        unexpected: "The SDK refused to open its session.",
      }[event.reason];
      process.stderr.write(
        `${JSON.stringify({
          event: "protected_main_sdk_open_failed",
          jobId,
          phase: event.phase,
          reason: event.reason,
          message,
          errorClass: event.errorClass,
          rpcCode: event.rpcCode,
          sdkCode: event.sdkCode,
          httpStatus: event.httpStatus,
          identityFailure: event.identityFailure,
        })}\n`,
      );
      throw new NativeJournalOpenFailure(event, message);
    }
    if (event.type === "resumeMiss" && journal?.restore) {
      throw new ProtectedError(
        503,
        "main_journal_resume_failed",
        "The SDK could not reopen Main history. No reply was requested or saved.",
      );
    }
    if (event.type === "githubToolsUnavailable" && opening.github && options.sparky) {
      throw new NativeGithubToolsUnavailable();
    }
    if (event.type === "resumeMiss" && sdkCache && sdkCache !== "seed") {
      throw new NativeSdkCacheMiss();
    }
    if (event.type === "prepareFailed" && warm && opening.prepareSdk) {
      throw new NativeSparePreparationFailure(
        event.phase,
        Math.round(performance.now() - openStartedAt),
      );
    }
    if (
      event.type !== "ready" ||
      event.prepareSdk !== opening.prepareSdk ||
      event.traceSdk !== traceSdk ||
      (journal && !event.retainedState)
    ) {
      throw unexpected();
    }
    if (sdkCache && sdkCache !== "seed" && !event.retainedState) {
      throw new NativeSdkCacheMiss();
    }
    canPark = Boolean(sdkCache && event.retainedState);
    reasoningSummaries = event.reasoningSummaries === true;
    streamReasoningAvailable = event.streamReasoning === true;
    contextTiersAvailable = options.relayContextTiers === true && event.contextTiers === true;
    workspacePublicationAvailable = event.workspacePublication === true;
    if (event.launchTiming) {
      options.noteSetup?.("nativeWorkerPrepareMs", event.launchTiming.prepareMs);
      options.noteSetup?.("nativeWorkerContainerCreateMs", event.launchTiming.containerCreateMs);
      options.noteSetup?.("nativeWorkerContainerPidMs", event.launchTiming.containerPidMs);
      options.noteSetup?.("nativeWorkerPeerAdmissionMs", event.launchTiming.peerAdmissionMs);
    }
    if (event.openTiming) {
      options.noteSetup?.("nativeSdkRuntimeStartMs", event.openTiming.runtimeStartMs);
      options.noteSetup?.("nativeSdkRuntimeWaitMs", event.openTiming.runtimeWaitMs);
      options.noteSetup?.("nativeSdkSessionOpenMs", event.openTiming.sessionMs);
      options.noteSetup?.("nativeSdkGuestOpenMs", event.openTiming.guestOpenMs);
      const { modelCatalogMs, githubMcpMs, githubToolsMs } = event.openTiming;
      if (modelCatalogMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmModelCatalogMs", modelCatalogMs);
      }
      if (githubMcpMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmGithubMcpMs", githubMcpMs);
      }
      if (githubToolsMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmGithubToolsMs", githubToolsMs);
      }
    }
    options.markSetup?.("nativeSdkReady");
  } catch (error) {
    return retireAfterError(error);
  }
  async function parkTurn(resident?: true) {
    const turnId = completedTurnId;
    const current = openingAuthority ?? exchangeAuthority;
    if (!turnId || !current || active || closing || parking || !claimed) {
      throw unexpected();
    }
    parking = true;
    const signal = AbortSignal.any([current.signal, lifetime.signal, AbortSignal.timeout(5_000)]);
    try {
      let event = (
        await exchange(
          { type: "park", turnId, ...(resident && { resident }) },
          current,
          signal,
          turnId,
        )
      ).frame;
      while (!event) {
        await pause(25, undefined, { signal });
        event = (await exchange(null, current, signal, turnId)).frame;
      }
      if (event.type === "parkSkipped") {
        return;
      }
      if (event.type !== "parked") {
        throw unexpected();
      }
      if (resident) {
        claimed = false;
        openingAuthority = undefined;
        exchangeAuthority = undefined;
        resolveCredential = undefined;
        completedTurnId = undefined;
      }
      return { current, signal };
    } finally {
      if (resident) {
        parking = false;
      }
    }
  }
  async function closeAndWait(current: Authority, signal: AbortSignal) {
    const acknowledged = await exchange({ type: "close" }, current, signal, null);
    if (!acknowledged.admitted || acknowledged.frame) {
      throw unexpected();
    }
    for (;;) {
      await current.revalidate();
      signal.throwIfAborted();
      const request = { ...envelope(), op: "workspace.status" as const };
      const status = parseMemberWorkerResponse(
        request,
        { ...statusFields, sdkCacheReceipt: Type.Optional(Type.String({ format: "uuid" })) },
        await control.exchange(request, current.assertCurrent, signal),
      );
      current.assertCurrent();
      if (status.settled) {
        if (status.state !== "exited" || status.exitCode !== 0 || !status.executionSettled) {
          throw unexpected();
        }
        return status;
      }
      await pause(25, undefined, { signal });
    }
  }
  let forkSessionId: string | undefined;
  async function readSealedJournal(current: Authority) {
    if (!journal) {
      throw unexpected();
    }
    const source = bindSdkJournalWorkerTransfer({
      workspaceId,
      jobId,
      leaseId: journal.leaseId,
      signal: AbortSignal.any([current.signal, lifetime.signal]),
      assertCurrent: current.assertCurrent,
      exchange: control.exchange,
    });
    return { manifest: await source.manifest(forkSessionId ?? opening.sessionId), source };
  }
  const sealJournal = !journal
    ? undefined
    : async () => {
        const current = openingAuthority;
        if (!current || active || closing || sealing) {
          throw unexpected();
        }
        sealing = true;
        const lifetimeSignal = AbortSignal.any([current.signal, lifetime.signal]);
        const status = await closeAndWait(
          current,
          AbortSignal.any([lifetimeSignal, AbortSignal.timeout(30_000)]),
        );
        if (status.workspaceClosed || status.sdkCacheReceipt) {
          throw unexpected();
        }
        return await readSealedJournal(current);
      };
  return {
    sessionId: opening.sessionId,
    ...(sealJournal && { sealJournal }),
    ...(journal &&
      opening.historyOnly && {
        async importHistoryMessage(
          input: Parameters<NonNullable<NativeSession["importHistoryMessage"]>>[0],
        ) {
          const images = input.role === "user" ? (input.images ?? []) : [];
          const { text, ...record } = input;
          await mutateHistory(
            {
              type: "historyImport",
              turnId: randomUUID(),
              text,
              message:
                record.role === "user"
                  ? { role: "user", ...(images.length && { imageCount: images.length }) }
                  : record,
            },
            images,
          );
        },
        async truncateHistory(eventId: string) {
          await mutateHistory({ type: "historyTruncate", turnId: randomUUID(), eventId });
        },
        ...(opening.historyCompaction && {
          async compactHistory() {
            if (compacting) {
              throw unexpected();
            }
            compacting = mutateHistory({ type: "historyCompact", turnId: randomUUID() });
            try {
              await compacting;
            } finally {
              compacting = undefined;
            }
          },
        }),
        async forkHistory(eventId?: string) {
          if (!journal?.restore || forkSessionId) {
            throw unexpected();
          }
          await mutateHistory({ type: "historyFork", turnId: randomUUID(), eventId });
        },
      }),
    ...(!traceSdk &&
      residentAdmission && {
        async holdResident() {
          return Boolean(await parkTurn(true));
        },
      }),
    ...(canPark && {
      async park() {
        const parked = await parkTurn();
        if (!parked) {
          return;
        }
        return (await closeAndWait(parked.current, parked.signal)).sdkCacheReceipt;
      },
    }),
    async claim(current, resolveSparkyCredential, noteRefusal) {
      if (claimed || claiming) {
        throw unexpected();
      }
      claiming = true;
      const pendingWarm = warm ? openingAuthority : undefined;
      const signal = AbortSignal.any([
        ...(pendingWarm ? [pendingWarm.signal] : []),
        current.signal,
        lifetime.signal,
        AbortSignal.timeout(5_000),
      ]);
      let revokedWarmAuthority = false;
      let dispatched = false;
      try {
        if (pendingWarm) {
          try {
            await pendingWarm.revalidate();
          } catch (error) {
            revokedWarmAuthority = isRevokedNativeWarmAuthority(error);
            throw error;
          }
        }
        await current.revalidate();
        const assertCurrent = () => {
          signal.throwIfAborted();
          if (pendingWarm) {
            try {
              pendingWarm.assertCurrent();
            } catch (error) {
              revokedWarmAuthority = isRevokedNativeWarmAuthority(error);
              throw error;
            }
          }
          current.assertCurrent();
        };
        const request = { ...envelope(), op: "native.claim" as const };
        assertCurrent();
        const response = await control.exchange(request, assertCurrent, signal, () => {
          dispatched = true;
        });
        assertCurrent();
        const result = parseMemberWorkerResponse(
          request,
          { claimed: Type.Boolean(), refusal: Type.Optional(guestNativeClaimRefusalSchema) },
          response,
        );
        if (result.claimed === (result.refusal !== undefined)) {
          throw new MemberWorkerFailure("invalid-native-reply", request.op);
        }
        claimed = result.claimed;
        if (result.refusal) {
          noteRefusal?.(result.refusal);
        }
        if (claimed) {
          exchangeAuthority = current;
          resolveCredential = resolveSparkyCredential;
        } else if (pendingWarm) {
          void close().catch(onCleanupError);
        } else {
          await close();
        }
        return claimed;
      } catch (error) {
        void close().catch(onCleanupError);
        if (revokedWarmAuthority && !dispatched) {
          // A different browser can share the empty worker, but not its old authority.
          current.signal.throwIfAborted();
          await current.revalidate();
          current.assertCurrent();
          noteRefusal?.("warm-authority-revoked");
          return false;
        }
        throw error;
      } finally {
        claiming = false;
      }
    },
    close() {
      if (compacting) {
        return compacting.then(close, close);
      }
      const settlement = close();
      if (!replyComplete) {
        return settlement;
      }
      // The broker retains an unconfirmed workspace; its deletion cannot invalidate this reply.
      completedClose ??= settlement.catch(onCleanupError);
      return completedClose;
    },
    async send(input, fallback) {
      if (
        opening.historyOnly ||
        Boolean(input.commitJournal) !== Boolean(journal) ||
        (input.commitFirstMessage && (!journal || journal.restore || !input.turn.clientTurnId)) ||
        (input.turn.resumeFirstMessage &&
          (!journal?.restore || !input.turn.clientTurnId || input.images?.length))
      ) {
        throw unexpected();
      }
      if (input.turn.contextTier !== undefined && !contextTiersAvailable) {
        throw new MemberWorkerFailure("not-ready", "native.exchange");
      }
      const { authority: current, images = [], onEvent, onTool } = input;
      const admitted = openingAuthority ?? exchangeAuthority;
      if (!admitted || (!openingAuthority && current !== admitted)) {
        throw new MemberWorkerFailure("conflict");
      }
      const signal = AbortSignal.any([admitted.signal, current.signal, lifetime.signal]);
      signal.throwIfAborted();
      if (active || parking || sealing || !claimed) {
        throw new MemberWorkerFailure("conflict");
      }
      active = true;
      replyComplete = false;
      completedTurnId = undefined;
      const turnId = randomUUID();
      const definitions = input.turn.tools.filter(
        ({ name }) => workspacePublicationAvailable || name !== NATIVE_WORKSPACE_PUBLICATION_TOOL,
      );
      const tools = new Set(definitions.map(({ name }) => name));
      const handled = new Set<string>();
      let sawSdkTool = false;
      const deferred: NativeSessionEvent[] = [];
      const readWorkspaceFile =
        (callId: string): WorkspaceFileRead =>
        async (offset) => {
          let request: NativeSessionFrame | null = {
            type: "workspaceFileRead",
            turnId,
            callId,
            offset,
          };
          for (;;) {
            const { admitted: accepted, frame } = await exchange(request, current, signal, turnId);
            if (!accepted) {
              throw unexpected();
            }
            request = null;
            if (frame?.type === "workspaceFileChunk") {
              if (frame.callId !== callId || frame.offset !== offset) {
                throw unexpected();
              }
              if ("refusal" in frame) {
                throw new ProtectedError(
                  422,
                  "workspace_file_unreadable",
                  "Use an unchanged regular file of at most 8 MiB at a relative path within this workspace. Links are not accepted.",
                );
              }
              const { totalBytes } = frame;
              const bytes = decodeMemberWorkerChunk(frame.data, MEMBER_WORKER_CHUNK_BYTES);
              if (bytes.length !== Math.min(MEMBER_WORKER_CHUNK_BYTES, totalBytes - offset)) {
                throw unexpected();
              }
              return { bytes, totalBytes };
            }
            if (!frame) {
              await pause(25, undefined, { signal });
            } else if (
              frame.type === "complete" ||
              frame.type === "requestFailed" ||
              deferred.length >= 64
            ) {
              throw unexpected();
            } else {
              deferred.push(frame);
            }
          }
        };
      const sparkyRequests = new Set<string>();
      const seatsRequests = new Set<string>();
      type SeatsRequest = Extract<NativeSessionEvent, { type: "seatsRequest" }>;
      const seatsPending: { request: SeatsRequest; limited: boolean }[] = [];
      let seatsOutput:
        | { requestId: string; frames: AsyncGenerator<SeatsResponsePhase, void> }
        | undefined;
      const closeSeatsOutput = async () => {
        const output = seatsOutput;
        seatsOutput = undefined;
        await output?.frames.return(undefined).catch(onCleanupError);
      };
      let sparkyInput: { id: string; chunks: Uint8Array[]; bytes: number } | undefined;
      let sparkyOutput: SparkyResponse | undefined;
      let sparkyExchange: { id: string; abort: AbortController } | undefined;
      let sparkyRead: SparkyRead | undefined;
      let replaySafe = true;
      let timingReceived = false;
      let continuationOffered = false;
      let continuing: SettledContinuation | undefined;
      let firstMessagePending = input.commitFirstMessage !== undefined;
      const { reasoningSummary, streamReasoning: requestedReasoning, ...turn } = input.turn;
      // Workers that only advertise summaries accept this setting for Luna alone.
      const summary =
        reasoningSummaries && (streamReasoningAvailable || turn.model === "gpt-6-luna")
          ? reasoningSummary
          : undefined;
      const streamReasoning = streamReasoningAvailable && requestedReasoning;
      const traceJournal = Boolean(journal && input.traceSdk);
      const flushTiming = traceSdk || traceJournal;
      const stagedTiming = (warm && traceSdk) || traceJournal;
      let outbound: NativeSessionFrame | null = {
        ...turn,
        tools: definitions,
        ...(summary && { reasoningSummary: summary }),
        ...(streamReasoning && { streamReasoning }),
        ...(stagedTiming && { traceWarmSdk: true }),
        ...(images.length > 0 && { imageCount: images.length }),
        ...(firstMessagePending && { commitFirstMessage: true }),
        type: "turn",
        turnId,
      };
      try {
        await transferImages(images, turnId, current, signal);
        for (;;) {
          if (!outbound && sparkyOutput) {
            // Keep receiving worker events while the provider is quiet.
            sparkyRead ??= readSparkyFrame(sparkyOutput);
            const result = sparkyRead.result;
            if (result) {
              sparkyRead = undefined;
              if ("error" in result) {
                throw result.error;
              }
              const { next } = result;
              if (next.done) {
                sparkyOutput = undefined;
                sparkyExchange = undefined;
              } else {
                if (next.value.phase === "status") {
                  const { status } = next.value;
                  const reason =
                    status === 429
                      ? "rate_limit"
                      : status === 503
                        ? fallback?.prepareContinuation && (handled.size > 0 || sawSdkTool)
                          ? undefined // The SDK owns settlement and can continue in this journal.
                          : "overloaded"
                        : status === 530 || (fallback?.interceptSparkyOutage && status >= 500)
                          ? "server_error"
                          : undefined;
                  if (reason) {
                    // A refusal is not a completion. Retire before the SDK can retry it.
                    await sparkyOutput.return(undefined);
                    sparkyOutput = undefined;
                    signal.throwIfAborted();
                    throw new NativeWorkerRequestFailure(
                      { reason, status },
                      !firstMessagePending && replaySafe && sparkyRequests.size === 1,
                    );
                  }
                }
                if (next.value.phase !== "status" && next.value.phase !== "data") {
                  sparkyOutput = undefined;
                  sparkyExchange = undefined;
                }
                outbound = next.value;
              }
            }
          }
          if (!outbound) {
            if (!seatsOutput && seatsPending.length) {
              const { request, limited } = seatsPending.shift()!;
              const { relaySeatsAeroMcp } = await import("./seats-aero-mcp.js");
              const recoveryAuthority = continuing?.authority;
              async function* refuseSeats(): AsyncGenerator<SeatsResponsePhase, void> {
                yield { phase: "status", status: 429 };
                yield { phase: "end" };
              }
              const frames = limited
                ? refuseSeats()
                : relaySeatsAeroMcp(
                    request,
                    {
                      async revalidate() {
                        await admitted.revalidate();
                        if (current !== admitted) {
                          await current.revalidate();
                        }
                        await recoveryAuthority?.revalidate();
                      },
                      assertCurrent() {
                        admitted.assertCurrent();
                        current.assertCurrent();
                        recoveryAuthority?.assertCurrent();
                      },
                    },
                    recoveryAuthority
                      ? AbortSignal.any([signal, recoveryAuthority.signal])
                      : signal,
                    (call) => {
                      // Discovery does not spend a tool call or suppress model fallback.
                      replaySafe = false;
                      input.onSeatsAeroCall?.(call, request.requestId);
                    },
                    input.onSeatsAeroDiscovery,
                    input.onSeatsAeroFlightProof
                      ? (result) => input.onSeatsAeroFlightProof?.(request.requestId, result)
                      : undefined,
                  );
              seatsOutput = { requestId: request.requestId, frames };
            }
            if (seatsOutput) {
              const { requestId, frames } = seatsOutput;
              const next = await frames.next();
              if (next.done) {
                throw unexpected();
              }
              if (next.value.phase === "end" || next.value.phase === "error") {
                await closeSeatsOutput();
              }
              outbound = { type: "seatsResponse", turnId, requestId, ...next.value };
            }
          }
          let event: NativeSessionEvent | null = deferred[0] ?? null;
          if (outbound || !event) {
            const attempt = continuing?.authority ?? current;
            const attemptSignal = continuing ? AbortSignal.any([signal, attempt.signal]) : signal;
            const received = await exchange(outbound, attempt, attemptSignal, turnId);
            if (!received.admitted) {
              throw unexpected();
            }
            if (received.frame) {
              deferred.push(received.frame);
            }
            outbound = null;
          }
          event = deferred.shift() ?? null;
          if (event) {
            // Report the last decoded frame, including one this turn rejects below.
            const name =
              event.type === "tool" || event.type === "activity" ? event.name : undefined;
            input.onFrame?.(event.type, name && tools.has(name) ? name : undefined);
            if ("toolEvidenceTruncated" in event && event.toolEvidenceTruncated) {
              input.onToolEvidenceTruncated?.();
            }
            if (
              (event.type === "complete" || event.type === "requestFailed") &&
              event.sdkToolExposure
            ) {
              input.onToolExposure?.(event.sdkToolExposure);
            }
            if (
              (event.type === "complete" || event.type === "requestFailed") &&
              event.sdkTurnOrder
            ) {
              for (const order of event.sdkTurnOrder) {
                input.onSdkTurnOrder?.(order);
              }
            }
          }
          switch (event?.type) {
            case undefined:
              if (!sparkyRead?.result && !seatsOutput && !seatsPending.length) {
                await pause(25, undefined, { signal });
              }
              break;
            case "firstMessageSaved":
              if (!firstMessagePending || !input.commitFirstMessage || outbound) {
                throw unexpected();
              }
              await input.commitFirstMessage(await readSealedJournal(current), event.messageId);
              await current.revalidate();
              signal.throwIfAborted();
              outbound = {
                type: "firstMessageCommitted",
                turnId,
                messageId: event.messageId,
              };
              firstMessagePending = false;
              break;
            case "complete":
              if (
                firstMessagePending ||
                sparkyInput ||
                sparkyOutput ||
                seatsOutput ||
                seatsPending.length ||
                Boolean(event.continuationReplyEventId) !== Boolean(continuing)
              ) {
                throw unexpected();
              }
              continuing?.assertComplete?.();
              if (input.commitJournal && sealJournal) {
                active = false;
                const sealed = await sealJournal();
                await continuing?.authority.revalidate();
                continuing?.authority.assertCurrent();
                await input.commitJournal(
                  sealed,
                  event.text,
                  continuing && event.continuationReplyEventId
                    ? {
                        replyEventId: event.continuationReplyEventId,
                        authority: continuing.authority,
                      }
                    : undefined,
                );
              }
              replyComplete = true;
              completedTurnId = turnId;
              return {
                type: "complete",
                text: event.text,
                ...(event.needsIdleCompaction && { needsIdleCompaction: true }),
              } as const;
            case "continuationReady":
              if (
                (!opening.sparky && !input.prepareContinuation) ||
                !journal ||
                !input.turn.clientTurnId ||
                firstMessagePending ||
                sparkyInput ||
                sparkyOutput ||
                seatsOutput ||
                seatsPending.length ||
                continuationOffered
              ) {
                throw unexpected();
              }
              continuationOffered = true;
              continuing = input.prepareContinuation
                ? input.prepareContinuation(current)
                : await fallback?.prepareContinuation?.(
                    event.failure ?? { reason: "no_response", status: null },
                  );
              if (continuing) {
                await continuing.authority.revalidate();
                signal.throwIfAborted();
                continuing.authority.assertCurrent();
                continuing.onStart();
              }
              outbound = {
                type: "continueSettledTurn",
                turnId,
                selection: continuing?.selection ?? null,
              };
              break;
            case "requestFailed": {
              await closeSeatsOutput();
              const emptySparkyResponse = opening.sparky != null && event.reason === "no_response";
              throw new NativeWorkerRequestFailure(
                {
                  reason: event.reason,
                  status: event.status,
                  ...(event.timeoutMs !== undefined && { timeoutMs: event.timeoutMs }),
                  ...(event.sparkyExchangeInFlight !== undefined && {
                    sparkyExchangeInFlight: event.sparkyExchangeInFlight,
                  }),
                  ...(event.diagnostic && { diagnostic: event.diagnostic }),
                },
                !firstMessagePending &&
                  !input.turn.resumeFirstMessage &&
                  !continuing &&
                  replaySafe &&
                  event.replaySafe &&
                  (!emptySparkyResponse || sparkyRequests.size === 1) &&
                  (input.commitFirstMessage
                    ? emptySparkyResponse ||
                      event.reason === "rate_limit" ||
                      event.reason === "overloaded" ||
                      event.reason === "server_error"
                    : event.reason !== "model_unavailable" && event.reason !== "unclassified"),
              );
            }
            case "reasoning":
            case "delta":
            case "activity":
            case "sources":
              if (event.type === "reasoning" && ((!summary && !streamReasoning) || !event.text)) {
                throw unexpected();
              }
              replaySafe = false;
              sawSdkTool ||= event.type === "activity";
              await onEvent(event);
              break;
            case "usage":
            case "compaction":
              await onEvent(event);
              break;
            case "modelCall":
              if (!input.turn.recordModelCalls) {
                throw unexpected();
              }
              await onEvent(event);
              break;
            case "sdkTiming": {
              const { report } = event;
              if (
                timingReceived ||
                (!flushTiming && (report.status === "unavailable" || report.sendMs !== 0)) ||
                ((report.status === "recorded" || report.status === "truncated") &&
                  report.spans.some((span) =>
                    stagedTiming
                      ? span.stage !== (span.startMs < report.sendMs ? "warm" : "send")
                      : span.stage !== undefined,
                  ))
              ) {
                throw unexpected();
              }
              timingReceived = true;
              await onEvent(event);
              break;
            }
            case "sparkyRequest": {
              if (firstMessagePending || continuationOffered) {
                throw unexpected();
              }
              if (
                !sparky ||
                !opening.sparky ||
                input.turn.model !== `sparky/${opening.sparky.model}` ||
                sparkyOutput ||
                (sparkyInput && sparkyInput.id !== event.requestId) ||
                sparkyRequests.has(event.requestId)
              ) {
                throw unexpected();
              }
              sparkyInput ??= { id: event.requestId, chunks: [], bytes: 0 };
              appendNativeSparkyRequest(sparkyInput, event.data);
              if (event.last) {
                sparkyRequests.add(event.requestId);
                const body = new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(sparkyInput.chunks, sparkyInput.bytes),
                );
                sparkyInput = undefined;
                const abort = new AbortController();
                sparkyExchange = { id: event.requestId, abort };
                sparkyOutput = exchangeNativeSparkyResponse(
                  sparky,
                  body,
                  {
                    async revalidate() {
                      await admitted.revalidate();
                      if (current !== admitted) {
                        await current.revalidate();
                      }
                    },
                    assertCurrent() {
                      admitted.assertCurrent();
                      current.assertCurrent();
                    },
                  },
                  AbortSignal.any([signal, abort.signal]),
                  turnId,
                  event.requestId,
                  input.onSparkyRequestTools,
                  input.onSparkyReply,
                  input.onSparkyRequestOutcome,
                );
              }
              break;
            }
            case "sparkyCancel": {
              if (!sparkyRequests.has(event.requestId)) {
                throw unexpected();
              }
              if (sparkyExchange?.id !== event.requestId) {
                break; // The host already sent the terminal frame.
              }
              sparkyExchange.abort.abort();
              await sparkyOutput?.return(undefined);
              sparkyExchange = undefined;
              sparkyOutput = undefined;
              sparkyRead = undefined;
              signal.throwIfAborted();
              outbound = {
                type: "sparkyResponse",
                phase: "end",
                turnId,
                requestId: event.requestId,
              };
              break;
            }
            case "pluginLoad":
              if (continuationOffered && !continuing?.selection.resumeAutomation) {
                throw unexpected();
              }
              await input.onPluginLoad?.(event);
              break;
            case "seatsRequest": {
              if (
                (continuationOffered && !continuing?.selection.resumeAutomation) ||
                !turn.seatsAero ||
                !input.onSeatsAeroCall ||
                seatsRequests.has(event.requestId) ||
                seatsOutput?.requestId === event.requestId ||
                seatsPending.some(({ request }) => request.requestId === event.requestId) ||
                seatsPending.length >= 8
              ) {
                throw unexpected();
              }
              const limited = seatsRequests.size >= 64;
              if (!limited) {
                seatsRequests.add(event.requestId);
              }
              seatsPending.push({ request: event, limited });
              break;
            }
            case "tool": {
              replaySafe = false;
              if (!tools.has(event.name)) {
                throw new ProtectedError(
                  502,
                  "native_tool_not_admitted",
                  "The private worker requested a tool that was not available for this turn.",
                );
              }
              if (handled.has(event.callId)) {
                throw new ProtectedError(
                  502,
                  "native_tool_duplicate",
                  "The private worker repeated a tool call ID. The call was not executed again.",
                );
              }
              handled.add(event.callId);
              await admitted.revalidate();
              if (current !== admitted) {
                await current.revalidate();
              }
              const attempt = continuing?.authority ?? current;
              if (attempt !== current) {
                await attempt.revalidate();
              }
              const toolSignal =
                attempt === current ? signal : AbortSignal.any([signal, attempt.signal]);
              toolSignal.throwIfAborted();
              admitted.assertCurrent();
              current.assertCurrent();
              attempt.assertCurrent();
              const plan = continuationOffered ? continuing?.planTool?.(event) : "execute";
              if (!plan) {
                throw unexpected();
              }
              const result =
                plan === "execute"
                  ? await onTool(
                      event,
                      toolSignal,
                      Object.freeze({ jobId, workspaceId }),
                      event.name === NATIVE_WORKSPACE_PUBLICATION_TOOL
                        ? readWorkspaceFile(event.callId)
                        : undefined,
                    )
                  : plan;
              if (result.type === "retire") {
                // The callback remains pending in the SDK until the workspace owner settles it.
                await close();
                await admitted.revalidate();
                if (current !== admitted) {
                  await current.revalidate();
                }
                admitted.assertCurrent();
                current.signal.throwIfAborted();
                current.assertCurrent();
                return {
                  type: "retired",
                  turnId,
                  callId: event.callId,
                  jobId,
                  workspaceId,
                } as const;
              }
              if (Buffer.byteLength(result.text) > MEMBER_WORKER_TOOL_RESULT_BYTES) {
                throw unexpected();
              }
              outbound = { type: "toolResult", turnId, callId: event.callId, text: result.text };
              break;
            }
            case "ready":
            case "historyCompacted":
            case "parked":
            case "parkSkipped":
            case "resumeMiss":
            case "journalOpenFailed":
            case "githubToolsUnavailable":
            case "prepareFailed":
            case "workspaceFileChunk":
              throw unexpected();
          }
        }
      } catch (error) {
        await closeSeatsOutput();
        try {
          return await retireAfterError(error);
        } catch (settledError) {
          if (
            !fallback ||
            !(settledError instanceof NativeWorkerRequestFailure) ||
            !settledError.replaySafe
          ) {
            throw settledError;
          }
          // Closing the old workspace aborts its lifetime, not the logical turn.
          current.signal.throwIfAborted();
          await current.revalidate();
          current.signal.throwIfAborted();
          current.assertCurrent();
          const next = await fallback.prepare(settledError.failure);
          if (!next) {
            throw settledError;
          }
          let reply: Awaited<ReturnType<NativeSession["send"]>>;
          try {
            current.signal.throwIfAborted();
            current.assertCurrent();
            const candidate = next.input.authority;
            const attemptAuthority: Authority = {
              signal: AbortSignal.any([current.signal, candidate.signal]),
              assertCurrent() {
                current.assertCurrent();
                candidate.assertCurrent();
              },
              async revalidate() {
                await current.revalidate();
                if (candidate !== current) {
                  await candidate.revalidate();
                }
                current.assertCurrent();
                candidate.assertCurrent();
              },
            };
            fallback.onAttempt({
              ...settledError.failure,
              primaryModel: input.turn.model,
              fallbackModel: next.input.turn.model,
            });
            reply = await next.session.send({ ...next.input, authority: attemptAuthority });
          } catch (fallbackError) {
            return await retireAfterError(fallbackError, () => next.session.close());
          }
          await next.session.close();
          return reply;
        }
      } finally {
        try {
          await closeSeatsOutput();
          sparkyExchange?.abort.abort();
          await sparkyOutput?.return(undefined);
        } finally {
          active = false;
        }
      }
    },
  };
}
