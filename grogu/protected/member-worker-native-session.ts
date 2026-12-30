import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { Type } from "typebox";
import { sleepWithAbort } from "../../packages/retry/src/index.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import {
  nativeAttachmentImageBatchBytes,
  nativeAttachmentImageBytes,
} from "../member-runtime/attachment-image-limits.mjs";
import { nativeAttachmentImageMimeTypes, protectedAttachmentPolicy } from "./attachments.js";
import { protectedUserModelText } from "./automation-notification-text.js";
import { AutomationNotificationIncomplete } from "./automation-run-tools.js";
import { ProtectedError, publicError } from "./errors.js";
import {
  decodeMemberWorkerChunk,
  MEMBER_WORKER_CHUNK_BYTES,
  MEMBER_WORKER_HISTORY_RECORD_BYTES,
  MEMBER_WORKER_PUBLICATION_BYTES,
  MEMBER_WORKER_TOOL_RESULT_BYTES,
  MEMBER_WORKER_VERSION,
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerNativeAdmissionDisconnected,
  MemberWorkerNativeAdmissionRefusal,
  MemberWorkerNativeAdmissionTimeout,
  MemberWorkerNativeExchangeFailure,
  MemberWorkerNativeFrameFailure,
  MemberWorkerRetirementError,
  NATIVE_WORKSPACE_PUBLICATION_TOOL,
  NATIVE_WORKSPACE_OPEN_TOOL,
  guestNativeClaimRefusalSchema,
  memberWorkerJournalStorageFull,
  nativeWorkerStartFailure,
  parseMemberWorkerResponse,
  parseNativeSessionExchange,
  statusFields,
  type MemberWorkerControl,
  type NativeChatWorkspace,
  type NativeClaimRefusal,
  type NativeGithubSearchTimeout,
  type NativeHistoryImportMessage,
  type NativeSessionEvent,
  type MemberWorkerRequest,
  type NativeSessionFrame,
  type NativeSdkTurnOrder,
  type NativeSessionCredential,
  type NativeSettledTurnSelection,
  type SeatsResponsePhase,
} from "./member-worker-contract.js";
import {
  appendNativeSparkyRequest,
  exchangeNativeSparkyResponse,
  prepareNativeSparkyRelay,
  sparkySdkClosed,
  type NativeSparkyRoute,
} from "./member-worker-native-sparky.js";
import {
  bindSdkJournalWorkerTransfer,
  type SdkJournalSnapshotManifest,
} from "./sdk-journal-snapshot.js";
import type { SdkCompactionEvent } from "./telemetry-contract.js";
import type { ProtectedTurnTimer } from "./turn-timing.js";

export class NativeWarmPreparationRetired extends DOMException {
  constructor() {
    super("The broker retired this warm preparation.", "AbortError");
  }
}

export function isNativeWarmPreparationRetired(error: unknown): boolean {
  return (
    error instanceof NativeWarmPreparationRetired ||
    (error instanceof Error &&
      error.name === "AbortError" &&
      error.cause instanceof NativeWarmPreparationRetired)
  );
}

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
      await sleepWithAbort(250, signal);
    }
  }
}

const inFlightNotReadyGraceMs = 60_000;

// The broker answers not-ready before it dispatches a member frame (for example while
// the guest clock settles after boot), so an admitted turn can replay that exchange.
async function waitOutNotReady<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const startedAt = performance.now();
  let refusals = 0;
  for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, 5_000)) {
    try {
      const result = await operation();
      if (refusals) {
        process.stderr.write(
          `[protected-worker-refusal] ${JSON.stringify({
            op: "native.exchange",
            reason: "not-ready",
            outcome: "recovered",
            refusals,
            waitedMs: Math.round(performance.now() - startedAt),
          })}\n`,
        );
      }
      return result;
    } catch (error) {
      if (
        !(error instanceof MemberWorkerFailure && error.reason === "not-ready") ||
        performance.now() - startedAt + delayMs > inFlightNotReadyGraceMs
      ) {
        throw error;
      }
      refusals++;
      await sleepWithAbort(delayMs, signal);
    }
  }
}

type Opening = Omit<Extract<NativeSessionFrame, { type: "open" }>, "alternateGithub"> & {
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
type Tool = Extract<NativeSessionEvent, { type: "tool" }>;
type Output = Extract<
  NativeSessionEvent,
  {
    type:
      | "delta"
      | "answerReady"
      | "answerWorkFailed"
      | "steeringTaken"
      | "reasoning"
      | "narration"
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
  // Shared only by wrappers that check the same live run in storage.
  streamAuthority?: { pendingValidation(): Promise<void> | undefined };
};

async function refreshAuthorities(admitted: Authority, current: Authority, signal: AbortSignal) {
  const shared = current.streamAuthority === admitted.streamAuthority && current.streamAuthority;
  if (shared) {
    // At an effect boundary, don't reuse an earlier liveness read that may have
    // sampled the grant before these bytes or this action reached the host.
    const pending = shared.pendingValidation();
    if (pending) {
      await racePromiseWithAbortSignal(() => pending, signal);
    }
  } else if (current !== admitted) {
    await admitted.revalidate();
  }
  await current.revalidate();
  admitted.assertCurrent();
  current.assertCurrent();
}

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
  | "reason"
  | "status"
  | "diagnostic"
  | "timeoutMs"
  | "sparkyExchangeInFlight"
  | "sparkyContinuationBlocked"
> &
  ({ sparkyOutage?: never } | { sparkyOutage: true; reason: "overloaded" | "server_error" });
type NativeImages = readonly { mimeType: string; bytes: Uint8Array }[];
type WorkspaceFileRead = (offset: number) => Promise<{ bytes: Buffer; totalBytes: number }>;
type SealedSdkJournal = {
  manifest: SdkJournalSnapshotManifest;
  source: ReturnType<typeof bindSdkJournalWorkerTransfer>;
};
type SettledContinuation = {
  selection: NativeSettledTurnSelection;
  authority: Authority;
  onStart(): void | Promise<void>;
  planTool?(event: Tool): "execute" | { type: "reply"; text: string } | undefined;
  assertComplete?(): void;
};
type TurnInput = {
  turn: Omit<Turn, "type" | "turnId" | "imageCount" | "traceWarmSdk">;
  steering?: import("./turn-steering.js").ProtectedTurnSteering;
  onSdkCompaction?(id: string, facts: SdkCompactionEvent["facts"]): void;
  traceSdk?: true;
  prepareContinuation?(authority: Authority): SettledContinuation | undefined;
  images?: NativeImages;
  authority: Authority;
  onSeatsAeroCall?(call: import("./seats-aero-mcp.js").SeatsAeroCall, callId: string): void;
  seatsAeroDiscovery?: {
    memberId: string;
    afterReply(
      discovery: ReturnType<typeof import("./seats-aero-mcp.js").openSeatsAeroDiscovery>,
    ): void;
  };
  seatsAeroBudget?: import("./seats-aero-mcp.js").SeatsAeroBudget;
  onSeatsAeroDiscovery?(result: import("./seats-aero-mcp.js").SeatsAeroDiscovery): void;
  onSeatsAeroFlightProof?(
    callId: string,
    result: import("./seats-aero-mcp.js").SeatsAeroFlightProof,
  ): void;
  onPluginLoad?(event: Extract<NativeSessionEvent, { type: "pluginLoad" }>): void | Promise<void>;
  onFrame?(type: NativeSessionEvent["type"], tool?: string): void;
  onToolEvidenceTruncated?(): void;
  onBrowserPreparationFailure?(
    failure: NonNullable<
      Extract<NativeSessionEvent, { type: "complete" }>["browserPreparationFailure"]
    >,
  ): void;
  onToolExposure?(
    exposure: NonNullable<Extract<NativeSessionEvent, { type: "complete" }>["sdkToolExposure"]>,
    admittedTools: ReadonlySet<string>,
  ): void;
  onSdkTurnOrder?(order: NativeSdkTurnOrder): void;
  onSparkyRequestTools?(names: string[] | null): void;
  onSparkyReply?: Parameters<typeof exchangeNativeSparkyResponse>[7];
  onSparkyRequestOutcome?: Parameters<typeof exchangeNativeSparkyResponse>[8];
  onSparkyGuestClose?: ProtectedTurnTimer["noteSparkyGuestClose"];
  onEvent(event: Output): void | Promise<void>;
  onReplyReadyToSave?(): void;
  commitFirstMessage?(sealed: SealedSdkJournal, messageId: string): Promise<void>;
  commitJournal?(
    sealed: SealedSdkJournal,
    text: string,
    continuation?: { replyEventId: string; authority: Authority },
    stopped?: true,
  ): Promise<void>;
  onTool(
    event: Tool,
    signal: AbortSignal,
    custody: Readonly<{ jobId: string; workspaceId: string }>,
    readWorkspaceFile?: WorkspaceFileRead,
    writeWorkspaceFile?: (path: string, bytes: Buffer) => Promise<void>,
  ): Promise<{ type: "reply"; text: string } | { type: "retire" }>;
};
type TurnResult =
  | { type: "complete"; text: string }
  | { type: "retired"; turnId: string; callId: string; jobId: string; workspaceId: string };
type Fallback = {
  continuationOnly?: true;
  deferCompletedRetirement?(session: NativeSession): void;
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
  readonly finalAnswerOnlyAvailable?: boolean;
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
  probeWarmWorkspace?(signal: AbortSignal): Promise<boolean>;
  renewWarmWorkspace?(signal: AbortSignal): Promise<void>;
  park?(): Promise<string | undefined>;
  holdResident?(): Promise<boolean>;
  sealJournal?(): Promise<SealedSdkJournal>;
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

export class NativeGithubSearchStartupTimeout extends Error {
  constructor(readonly timing: NativeGithubSearchTimeout) {
    super("GitHub web search startup timed out before the request was sent.");
  }
}

export class NativeSparePreparationFailure extends MemberWorkerNativeExchangeFailure {
  constructor(
    readonly phase: Extract<NativeSessionEvent, { type: "prepareFailed" }>["phase"],
    readonly openElapsedMs: number,
  ) {
    super(phase, new MemberWorkerFailure("execution-failed", "native.exchange"));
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

type WorkspaceFileRefusalReason = Extract<
  NativeSessionEvent,
  { type: "workspaceFileChunk"; refusal: true }
>["reason"];

const workspaceFileRecovery =
  'Use view with path "." to list the workspace and find the exact relative path.';
const workspaceFileRefusals = {
  call_abandoned:
    "The workspace file transfer ended before publication. Verify the file before trying again.",
  invalid_path: `Publication needs a relative file path inside the workspace. ${workspaceFileRecovery}`,
  file_missing: `The workspace file was not found. ${workspaceFileRecovery}`,
  file_linked_or_not_regular:
    "Publication needs a regular file. It cannot use a link or directory.",
  file_too_large: "The workspace file exceeds the 8 MiB publication limit.",
  file_changed: "The workspace file changed during publication. Finish writing it before retrying.",
  file_unavailable: "Alcove could not read the workspace file. Check that the file is readable.",
} satisfies Record<NonNullable<WorkspaceFileRefusalReason>, string>;

export class NativeWorkspaceFileRefusal extends ProtectedError {
  constructor(readonly workspaceReason: WorkspaceFileRefusalReason) {
    super(
      422,
      "workspace_file_unreadable",
      workspaceFileRefusals[workspaceReason ?? "file_unavailable"],
    );
  }
}

export class NativeJournalOpenFailure extends MemberWorkerNativeExchangeFailure {
  constructor(
    readonly sdkFailure: Extract<NativeSessionEvent, { type: "journalOpenFailed" }>,
    readonly sdkSummary: string,
  ) {
    const resuming = sdkFailure.phase === "resume";
    const identity = sdkFailure.identityFailure;
    const auth = identity?.kind === "http" && [401, 403].includes(identity.httpStatus);
    super(
      sdkFailure.reason,
      new ProtectedError(
        503,
        resuming ? "main_journal_resume_failed" : "main_journal_open_failed",
        auth
          ? "GitHub did not authorize the Copilot connection. Reconnect GitHub Copilot or ask the account owner to check its permissions. No model request was sent."
          : `The SDK could not ${resuming ? "reopen" : "create"} Main history. ${sdkSummary} No model request was sent.`,
      ),
      {
        identityKind: identity?.kind,
        httpStatus: identity?.kind === "http" ? identity.httpStatus : sdkFailure.httpStatus,
      },
    );
  }
}

const unexpected = () => new MemberWorkerFailure("invalid-request");

export type NativeExchangeFailureObserver = (
  phase: "admission" | "sdk-open" | "session",
  failure: NonNullable<ReturnType<typeof nativeWorkerStartFailure>>,
) => void;

export async function openMemberWorkerNativeSession(options: {
  control: MemberWorkerControl;
  workspaceId: string;
  opening: Opening;
  sparky?: NativeSparkyRoute;
  warm?: true;
  warmAlternate?: Pick<Authority, "assertCurrent" | "revalidate"> & {
    github: NativeSessionCredential;
  };
  residentAdmission?: true;
  relayContextTiers?: boolean;
  journal?: NativeJournal;
  chatWorkspace?: NativeChatWorkspace;
  authority: Authority;
  markSetup?: ProtectedTurnTimer["at"];
  onStartAccepted?: () => void;
  onExchangeFailure?: NativeExchangeFailureObserver;
  noteSetup?: ProtectedTurnTimer["note"];
  settleWorkspace(): Promise<void>;
  onCleanupError(error: unknown): void;
}): Promise<NativeSession> {
  const { control, workspaceId, settleWorkspace, warm, residentAdmission, onCleanupError } =
    options;
  let openingAuthority: Authority | undefined = options.authority;
  let exchangeAuthority: Authority | undefined = openingAuthority;
  const { warmAlternate } = options;
  const { traceSdk, sdkCache, ...opening } = options.opening;
  // The SDK's current Copilot inference credential, or undefined once a failed rebind or
  // continuation makes it unknown; a turn sends its credential only when it may differ.
  let inferenceCredential: NativeSessionCredential | null | undefined = opening.github;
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
  let sealing = false;
  let claimed = !warm;
  let claiming = false;
  let reasoningSummaries = false;
  let streamReasoningAvailable = false;
  let contextTiersAvailable = false;
  let workspacePublicationAvailable = false;
  let workspaceFileOpenAvailable = false;
  let steeringAvailable = false;
  let finalAnswerOnlyAvailable = false;
  let canPark: boolean;
  let exchangePhase: Parameters<NativeExchangeFailureObserver>[0] | undefined;
  function recordExchangeFailure(phase: NonNullable<typeof exchangePhase>, error: unknown) {
    if (!options.onExchangeFailure) {
      return;
    }
    const diagnostic =
      error instanceof NativeGithubSearchStartupTimeout
        ? new MemberWorkerNativeExchangeFailure("github-search-startup-timeout", publicError(error))
        : error instanceof NativeGithubToolsUnavailable
          ? new MemberWorkerNativeExchangeFailure("github-tools-unavailable", publicError(error))
          : error;
    const failure = nativeWorkerStartFailure(diagnostic, { step: "native.exchange" });
    if (failure?.operation === "native.exchange") {
      options.onExchangeFailure(phase, failure);
    }
  }
  let guestCloseObserver:
    | { turnId: string; note: NonNullable<TurnInput["onSparkyGuestClose"]> }
    | undefined;
  const sdkCompactions = new Map<
    string,
    {
      id: string;
      facts: SdkCompactionEvent["facts"];
      publish: NonNullable<TurnInput["onSdkCompaction"]>;
    }
  >();
  const settleCompaction = (
    key: string,
    outcome: "completed" | "failed" | "cancelled",
    atMs: number,
    counts?: SdkCompactionEvent["facts"]["counts"],
  ) => {
    const activeCompaction = sdkCompactions.get(key);
    if (!activeCompaction) {
      return;
    }
    sdkCompactions.delete(key);
    const { id, facts, publish } = activeCompaction;
    const endedAt = Math.max(atMs, facts.started_at_ms);
    publish(id, {
      ...facts,
      outcome,
      ended_at_ms: endedAt,
      duration_ms: endedAt - facts.started_at_ms,
      counts: { ...facts.counts, ...counts },
    });
  };
  const close = () => {
    lifetime.abort();
    if (!closing) {
      closing = Promise.resolve().then(settleWorkspace);
      const atMs = Date.now();
      for (const key of sdkCompactions.keys()) {
        settleCompaction(key, "cancelled", atMs);
      }
    }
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
    ...args: Parameters<typeof exchangeFrame>
  ): Promise<Awaited<ReturnType<typeof exchangeFrame>>> {
    try {
      return await exchangeFrame(...args);
    } catch (error) {
      if (exchangePhase === "session") {
        recordExchangeFailure("session", error);
      }
      throw error;
    }
  }
  async function exchangeFrame(
    frame: NativeSessionFrame | null,
    current: Authority,
    signal: AbortSignal,
    turnId: string | null,
    onDispatch?: () => void,
    ordinaryStreamData?: true,
    assertControlCurrent?: () => void,
  ): Promise<{ admitted: boolean; frame: NativeSessionEvent | null }> {
    signal.throwIfAborted();
    const admitted = exchangeAuthority;
    if (!admitted) {
      throw unexpected();
    }
    const stream =
      sparky && turnId !== null && admitted.streamAuthority === current.streamAuthority
        ? current.streamAuthority
        : undefined;
    const waitForValidation = async () => {
      const pending = stream?.pendingValidation();
      if (pending) {
        await racePromiseWithAbortSignal(() => pending, signal);
      }
    };
    // An empty poll sends no user data. Check the live grant before handling a
    // returned frame, not while waiting for active output.
    const receiveOnly = frame === null && active;
    const localSend = stream && ordinaryStreamData;
    if (localSend) {
      await waitForValidation();
    } else if (!receiveOnly) {
      await refreshAuthorities(admitted, current, signal);
    }
    const request = { ...envelope(), op: "native.exchange" as const, frame };
    let controlDispatched = false;
    const assertCurrent = () => {
      admitted.assertCurrent();
      current.assertCurrent();
      if (!controlDispatched) {
        assertControlCurrent?.();
      }
    };
    const response = await control.exchange(
      request,
      assertCurrent,
      signal,
      assertControlCurrent
        ? () => {
            controlDispatched = true;
            onDispatch?.();
          }
        : onDispatch,
    );
    signal.throwIfAborted();
    assertCurrent();
    const result = parseNativeSessionExchange(request, response, turnId);
    if ((receiveOnly || localSend) && result.frame) {
      if (stream && (result.frame.type === "delta" || result.frame.type === "reasoning")) {
        await waitForValidation();
      } else {
        await refreshAuthorities(admitted, current, signal);
      }
      signal.throwIfAborted();
      assertCurrent();
    }
    if (result.frame?.type === "sparkyGuestClose") {
      const { receipt } = result.frame;
      if (guestCloseObserver?.turnId !== result.frame.turnId || !guestCloseObserver.note(receipt)) {
        console.info("[protected-sparky-guest-close]", JSON.stringify(receipt));
      }
      return { admitted: result.admitted, frame: null };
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
      { type: "historyImport" | "historyTruncate" | "historyFork" }
    >,
    images: NativeImages = [],
  ) {
    const current = openingAuthority;
    if (!journal || !opening.historyOnly || !current || active || sealing || closing || !claimed) {
      throw unexpected();
    }
    active = true;
    const signal = AbortSignal.any([current.signal, lifetime.signal, AbortSignal.timeout(30_000)]);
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
      while (!result) {
        await pause(25, undefined, { signal });
        result = (await exchange(null, current, signal, frame.turnId)).frame;
      }
      if (frame.type === "historyFork" && result.type === "historyForked") {
        if (result.sdkSessionId === opening.sessionId) {
          throw unexpected();
        }
        forkSessionId = result.sdkSessionId;
      } else if (
        !(
          (frame.type === "historyImport" && result.type === "historyImported") ||
          (frame.type === "historyTruncate" && result.type === "historyTruncated")
        )
      ) {
        throw unexpected();
      }
    } catch (error) {
      return retireAfterError(error);
    } finally {
      active = false;
    }
  }
  try {
    const authority = openingAuthority;
    if (
      (warmAlternate && (!warm || journal?.restore)) ||
      (opening.historyOnly && !journal) ||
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
        ...(options.chatWorkspace && { chatWorkspace: options.chatWorkspace }),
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
    if (warm) {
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
    if (journal?.restore) {
      options.markSetup?.("nativeJournalRestoreStarted");
      await restoreJournal(journal);
      options.markSetup?.("nativeJournalRestoreSettled");
    }
    exchangePhase = "admission";
    try {
      for (;;) {
        const { admitted, frame } = await exchange(null, authority, startSignal, null);
        if (frame) {
          throw new MemberWorkerNativeFrameFailure("invalid-request");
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
        throw new MemberWorkerNativeAdmissionRefusal(error);
      }
      if (error instanceof MemberWorkerConnectionLost) {
        throw new MemberWorkerNativeAdmissionDisconnected(error.message, { cause: error });
      }
      throw error;
    }
    options.markSetup?.("nativeWorkerReady");
    exchangePhase = "sdk-open";
    const openStartedAt = performance.now();
    options.markSetup?.("nativeSdkOpenExchangeStarted", openStartedAt);
    const dispatchOpen = (
      admission: Authority,
      onDispatch: () => void,
      alternateGithub?: NativeSessionCredential,
    ) =>
      exchange(
        {
          ...opening,
          ...(alternateGithub && { alternateGithub }),
          sparky: options.sparky ? { model: options.sparky.model } : null,
        },
        admission,
        startSignal,
        null,
        onDispatch,
      );
    const markDispatch = () => options.markSetup?.("nativeSdkOpenDispatched");
    const open = async () => {
      if (warmAlternate) {
        let dispatched = false;
        let alternateRefused = false;
        // Release the alternate credential only while its admission is live.
        // After delivery the primary account owns readiness, claim, and the journal.
        const alternateAdmission: Authority = {
          ...authority,
          assertCurrent() {
            authority.assertCurrent();
            if (!dispatched) {
              try {
                warmAlternate.assertCurrent();
              } catch (error) {
                alternateRefused = true;
                throw error;
              }
            }
          },
          async revalidate() {
            try {
              await warmAlternate.revalidate();
            } catch (error) {
              alternateRefused = true;
              throw error;
            }
          },
        };
        try {
          return await dispatchOpen(
            alternateAdmission,
            () => {
              dispatched = true;
              markDispatch();
            },
            warmAlternate.github,
          );
        } catch (error) {
          if (!alternateRefused || dispatched) {
            throw error;
          }
          console.warn(
            "[protected-copilot-alternate-warm]",
            JSON.stringify({
              reason: publicError(error).code,
              durationMs: Math.round(performance.now() - openStartedAt),
            }),
          );
        }
      }
      return dispatchOpen(authority, markDispatch);
    };
    let event = (await open()).frame;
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
      throw new MemberWorkerNativeExchangeFailure(
        "resume-miss",
        new ProtectedError(
          503,
          "main_journal_resume_failed",
          "The SDK could not reopen Main history. No reply was requested or saved.",
        ),
      );
    }
    if (
      event.type === "githubToolsUnavailable" &&
      opening.github &&
      (options.sparky || opening.githubSearchStartup === "bounded")
    ) {
      throw new NativeGithubToolsUnavailable();
    }
    if (event.type === "githubSearchStartupTimeout" && opening.githubSearchStartup === "bounded") {
      throw new NativeGithubSearchStartupTimeout({
        phase: event.phase,
        elapsedMs: event.elapsedMs,
      });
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
      throw new MemberWorkerNativeFrameFailure("invalid-native-reply", { eventType: event.type });
    }
    if (sdkCache && sdkCache !== "seed" && !event.retainedState) {
      throw new NativeSdkCacheMiss();
    }
    canPark = Boolean(sdkCache && event.retainedState);
    reasoningSummaries = event.reasoningSummaries === true;
    streamReasoningAvailable = event.streamReasoning === true;
    contextTiersAvailable = options.relayContextTiers === true && event.contextTiers === true;
    workspacePublicationAvailable = event.workspacePublication === true;
    workspaceFileOpenAvailable = event.workspaceFileOpen === true;
    steeringAvailable = event.steering === true;
    finalAnswerOnlyAvailable = event.finalAnswerOnly === true;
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
      const {
        modelCatalogMs,
        githubMcpMs,
        githubToolsMs,
        alternateAccountMs,
        alternateAccountFailure,
      } = event.openTiming;
      if (modelCatalogMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmModelCatalogMs", modelCatalogMs);
      }
      if (githubMcpMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmGithubMcpMs", githubMcpMs);
      }
      if (githubToolsMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmGithubToolsMs", githubToolsMs);
      }
      if (alternateAccountMs !== undefined) {
        options.noteSetup?.("nativeSdkWarmAlternateAccountMs", alternateAccountMs);
        if (alternateAccountFailure) {
          console.warn(
            "[protected-copilot-alternate-warm]",
            JSON.stringify({ reason: alternateAccountFailure, durationMs: alternateAccountMs }),
          );
        }
      }
    }
    options.markSetup?.("nativeSdkReady");
    exchangePhase = "session";
  } catch (error) {
    const failure =
      exchangePhase === "sdk-open" &&
      startupDeadline.aborted &&
      startSignal.reason === startupDeadline.reason
        ? new MemberWorkerNativeAdmissionTimeout("admission")
        : error;
    if (
      exchangePhase &&
      !(failure instanceof NativeSdkCacheMiss) &&
      !isNativeWarmPreparationRetired(failure)
    ) {
      recordExchangeFailure(exchangePhase, failure);
    }
    return retireAfterError(failure);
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
        guestCloseObserver = undefined;
      }
      return { current, signal };
    } finally {
      if (resident) {
        parking = false;
      }
    }
  }
  function readStatus(current: Authority, signal: AbortSignal) {
    const request = { ...envelope(), op: "workspace.status" as const };
    return control
      .exchange(request, current.assertCurrent, signal)
      .then((response) =>
        parseMemberWorkerResponse(
          request,
          { ...statusFields, sdkCacheReceipt: Type.Optional(Type.String({ format: "uuid" })) },
          response,
        ),
      );
  }
  async function requestClose(current: Authority, signal: AbortSignal) {
    const acknowledged = await exchange({ type: "close" }, current, signal, null);
    if (!acknowledged.admitted || acknowledged.frame) {
      throw unexpected();
    }
  }
  async function waitForClose(current: Authority, signal: AbortSignal) {
    for (;;) {
      await current.revalidate();
      signal.throwIfAborted();
      const status = await readStatus(current, signal);
      current.assertCurrent();
      if (status.journalStorageFull) {
        throw memberWorkerJournalStorageFull();
      }
      if (status.settled) {
        if (status.state !== "exited" || status.exitCode !== 0 || !status.executionSettled) {
          throw unexpected();
        }
        return status;
      }
      await pause(25, undefined, { signal });
    }
  }
  async function closeAndWait(current: Authority, signal: AbortSignal) {
    await requestClose(current, signal);
    return await waitForClose(current, signal);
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
    : async (beforeCleanup = false) => {
        const current = openingAuthority;
        if (!current || active || closing || sealing) {
          throw unexpected();
        }
        sealing = true;
        const lifetimeSignal = AbortSignal.any([current.signal, lifetime.signal]);
        const signal = AbortSignal.any([lifetimeSignal, AbortSignal.timeout(30_000)]);
        await requestClose(current, signal);
        if (beforeCleanup) {
          try {
            const sealed = await readSealedJournal(current);
            await current.revalidate();
            signal.throwIfAborted();
            current.assertCurrent();
            return sealed;
          } catch (error) {
            if (!(error instanceof MemberWorkerFailure && error.reason === "not-ready")) {
              throw error;
            }
            // Older workers expose the final manifest only after resource cleanup.
          }
        }
        const status = await waitForClose(current, signal);
        if (status.workspaceClosed || status.sdkCacheReceipt) {
          throw unexpected();
        }
        return await readSealedJournal(current);
      };
  return {
    get finalAnswerOnlyAvailable() {
      return finalAnswerOnlyAvailable;
    },
    sessionId: opening.sessionId,
    ...(warm && {
      async probeWarmWorkspace(signal: AbortSignal) {
        return (await readStatus(options.authority, signal)).settled;
      },
      async renewWarmWorkspace(signal: AbortSignal) {
        await options.authority.revalidate();
        signal.throwIfAborted();
        const assertCurrent = () => {
          signal.throwIfAborted();
          options.authority.assertCurrent();
        };
        const request: MemberWorkerRequest = {
          version: MEMBER_WORKER_VERSION,
          requestId: randomUUID(),
          workspaceId,
          op: "workspace.keepalive",
        };
        const result = await control.exchange(request, assertCurrent, signal);
        assertCurrent();
        parseMemberWorkerResponse(request, { retained: Type.Literal(true) }, result);
      },
    }),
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
      const settlement = close();
      if (!replyComplete) {
        return settlement;
      }
      // The broker retains an unconfirmed workspace; its deletion cannot invalidate this reply.
      completedClose ??= settlement.catch(onCleanupError);
      return completedClose;
    },
    async send(input, fallback) {
      // An implicit fallback may only continue the existing journal.
      const fullFallback = fallback?.continuationOnly ? undefined : fallback;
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
      let continuing: SettledContinuation | undefined;
      let stoppingSteeringTurn = false;
      const steeringToolStop = input.steering && new AbortController();
      const withdrawals = new Map<string, PromiseWithResolvers<boolean>>();
      let steeringReceiptReady = Promise.withResolvers<void>();
      let stopReceipt: PromiseWithResolvers<boolean> | undefined;
      let steeringClosed = false;
      let unbindSteering: (() => void) | undefined;
      const receiveStop = (accepted: boolean) => {
        if (accepted && stopReceipt) {
          stoppingSteeringTurn = true;
          steeringToolStop?.abort();
        }
        stopReceipt?.resolve(accepted);
      };
      const finishSteering = () => {
        steeringClosed = true;
        unbindSteering?.();
        stopReceipt?.resolve(false);
        for (const withdrawal of withdrawals.values()) {
          withdrawal.resolve(false);
        }
        withdrawals.clear();
      };
      const controlSteering = async (
        frame: Extract<
          NativeSessionFrame,
          { type: "steer" | "withdrawSteer" | "stopSteeringTurn" }
        >,
        assertCurrent: () => void,
        controlSignal = signal,
      ) => {
        const continuation = continuing;
        const attempt = continuation?.authority ?? current;
        const attemptSignal = continuation
          ? AbortSignal.any([controlSignal, attempt.signal])
          : controlSignal;
        const received = await exchange(
          frame,
          attempt,
          attemptSignal,
          turnId,
          undefined,
          undefined,
          () => {
            assertCurrent();
            if (steeringClosed || continuing !== continuation) {
              throw new ProtectedError(
                409,
                "steering_unavailable",
                "The turn is no longer active.",
              );
            }
          },
        );
        if (!received.admitted || received.frame) {
          throw unexpected();
        }
      };
      guestCloseObserver =
        opening.sparky && input.onSparkyGuestClose
          ? { turnId, note: input.onSparkyGuestClose }
          : undefined;
      const definitions = input.turn.tools.filter(
        ({ name }) =>
          (workspacePublicationAvailable || name !== NATIVE_WORKSPACE_PUBLICATION_TOOL) &&
          (workspaceFileOpenAvailable || name !== NATIVE_WORKSPACE_OPEN_TOOL),
      );
      const tools = new Set(definitions.map(({ name }) => name));
      const handled = new Set<string>();
      let sawSdkTool = false;
      const deferred: NativeSessionEvent[] = [];
      const rejectEvent = (
        event: NativeSessionEvent,
        completeGuard?: MemberWorkerNativeFrameFailure["frameDetails"]["completeGuard"],
        publicIssue?: ProtectedError,
      ) =>
        new MemberWorkerNativeFrameFailure(
          "invalid-request",
          { eventType: event.type, completeGuard },
          publicIssue,
        );
      type WorkspaceReceipt = Extract<
        NativeSessionEvent,
        { type: "workspaceFileChunk" | "workspaceFileWritten" }
      >;
      let workspaceReceipt: { callId: string; frame?: WorkspaceReceipt } | undefined;
      function routeToolFrame(frame: NativeSessionEvent) {
        switch (frame.type) {
          case "workspaceFileChunk":
          case "workspaceFileWritten":
            if (
              !workspaceReceipt ||
              workspaceReceipt.callId !== frame.callId ||
              workspaceReceipt.frame
            ) {
              throw rejectEvent(frame);
            }
            workspaceReceipt.frame = frame;
            break;
          case "steeringWithdrawn":
            withdrawals.get(frame.steeringId)?.resolve(frame.removed);
            break;
          case "steeringStop":
            receiveStop(frame.accepted);
            break;
          default:
            if (
              workspaceReceipt &&
              ((!stoppingSteeringTurn &&
                (frame.type === "complete" || frame.type === "requestFailed")) ||
                deferred.length >= 64)
            ) {
              throw rejectEvent(frame);
            }
            deferred.push(frame);
        }
      }
      async function exchangeWorkspaceFile(
        request: Extract<NativeSessionFrame, { type: "workspaceFileRead" | "workspaceFileWrite" }>,
        authority: Authority,
        toolSignal: AbortSignal,
        waitForReceipt: boolean,
      ) {
        toolSignal.throwIfAborted();
        // Once sent, the guest owes this exchange a receipt even if Stop cancels the tool.
        const receiptSignal =
          authority === current ? signal : AbortSignal.any([signal, authority.signal]);
        let pending: NativeSessionFrame | null = request;
        const receipt: NonNullable<typeof workspaceReceipt> = { callId: request.callId };
        if (waitForReceipt) {
          workspaceReceipt = receipt;
        }
        try {
          for (;;) {
            const send = pending;
            const { admitted: accepted, frame } = await waitOutNotReady(
              () => exchange(send, authority, receiptSignal, turnId),
              receiptSignal,
            );
            if (!accepted) {
              throw unexpected();
            }
            pending = null;
            if (frame) {
              routeToolFrame(frame);
            }
            if (receipt.frame || !waitForReceipt) {
              toolSignal.throwIfAborted();
              return receipt.frame ?? null;
            }
            if (!frame) {
              await pause(25, undefined, { signal: receiptSignal });
              if (receipt.frame) {
                toolSignal.throwIfAborted();
                return receipt.frame;
              }
            }
          }
        } finally {
          workspaceReceipt = undefined;
        }
      }
      async function readWorkspaceFile(
        callId: string,
        offset: number,
        authority: Authority,
        toolSignal: AbortSignal,
      ) {
        const frame = await exchangeWorkspaceFile(
          { type: "workspaceFileRead", turnId, callId, offset },
          authority,
          toolSignal,
          true,
        );
        if (!frame) {
          throw unexpected();
        }
        if (frame.type !== "workspaceFileChunk" || frame.offset !== offset) {
          throw rejectEvent(frame);
        }
        if ("refusal" in frame) {
          throw new NativeWorkspaceFileRefusal(frame.reason);
        }
        let bytes: Buffer;
        try {
          bytes = decodeMemberWorkerChunk(frame.data, MEMBER_WORKER_CHUNK_BYTES);
        } catch (error) {
          throw rejectEvent(frame, undefined, publicError(error));
        }
        if (bytes.length !== Math.min(MEMBER_WORKER_CHUNK_BYTES, frame.totalBytes - offset)) {
          throw rejectEvent(frame);
        }
        return { bytes, totalBytes: frame.totalBytes };
      }
      async function writeWorkspaceFile(
        callId: string,
        path: string,
        bytes: Buffer,
        authority: Authority,
        toolSignal: AbortSignal,
      ) {
        if (bytes.length > MEMBER_WORKER_PUBLICATION_BYTES) {
          throw unexpected();
        }
        let offset = 0;
        do {
          const end = Math.min(offset + MEMBER_WORKER_CHUNK_BYTES, bytes.length);
          const last = end === bytes.length;
          const frame = await exchangeWorkspaceFile(
            {
              type: "workspaceFileWrite",
              turnId,
              callId,
              path,
              offset,
              totalBytes: bytes.length,
              data: bytes.subarray(offset, end).toString("base64"),
            },
            authority,
            toolSignal,
            last,
          );
          if (last && frame?.type !== "workspaceFileWritten") {
            throw frame ? rejectEvent(frame) : unexpected();
          }
          if (frame?.type === "workspaceFileWritten" && !frame.written) {
            throw new ProtectedError(
              422,
              "workspace_file_unavailable",
              "The saved file could not be copied into the workspace.",
            );
          }
          offset = end;
        } while (offset < bytes.length);
      }
      const sparkyRequests = new Set<string>();
      const seatsRequests = new Set<string>();
      type SeatsRequest = Extract<NativeSessionEvent, { type: "seatsRequest" }>;
      const seatsPending: SeatsRequest[] = [];
      let seatsDiscovery:
        | ReturnType<typeof import("./seats-aero-mcp.js").openSeatsAeroDiscovery>
        | undefined;
      type SeatsRead = {
        result?: { next: IteratorResult<SeatsResponsePhase, void> } | { error: unknown };
      };
      let seatsOutput:
        | {
            requestId: string;
            frames: AsyncGenerator<SeatsResponsePhase, void>;
            abort: AbortController;
            read?: SeatsRead;
          }
        | undefined;
      const closeSeatsOutput = async () => {
        const output = seatsOutput;
        seatsOutput = undefined;
        // Cancel a pending upstream wait so the generator can return.
        output?.abort.abort();
        await output?.frames.return(undefined).catch(onCleanupError);
      };
      let sparkyInput: { id: string; chunks: Uint8Array[]; bytes: number } | undefined;
      let sparkyOutput: ReturnType<typeof exchangeNativeSparkyResponse> | undefined;
      let sparkyExchange: { id: string; abort: AbortController } | undefined;
      let sparkyOutage: RequestFailure | undefined;
      type SparkyFrame = Awaited<ReturnType<NonNullable<typeof sparkyOutput>["next"]>>;
      type SparkyRead = { result?: { next: SparkyFrame } | { error: unknown } };
      let sparkyRead: SparkyRead | undefined;
      let replaySafe = true;
      let timingReceived = false;
      let continuationOffered = false;
      let firstMessagePending = input.commitFirstMessage !== undefined;
      const canReplaySparkyRequest = () =>
        !firstMessagePending && replaySafe && sparkyRequests.size === 1;
      const canFallbackImmediately = () =>
        fullFallback !== undefined && !input.turn.resumeFirstMessage && canReplaySparkyRequest();
      const {
        reasoningSummary,
        streamReasoning: requestedReasoning,
        finalAnswerOnly,
        github: turnGithub,
        ...turn
      } = input.turn;
      const rebind =
        turnGithub && JSON.stringify(turnGithub) !== JSON.stringify(inferenceCredential)
          ? turnGithub
          : undefined;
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
        ...(finalAnswerOnlyAvailable && finalAnswerOnly && { finalAnswerOnly }),
        ...(stagedTiming && { traceWarmSdk: true }),
        ...(images.length > 0 && { imageCount: images.length }),
        ...(firstMessagePending && { commitFirstMessage: true }),
        ...(rebind && { github: rebind }),
        type: "turn",
        turnId,
      };
      let ordinaryStreamData: true | undefined;
      if (rebind) {
        inferenceCredential = rebind;
      }
      try {
        await transferImages(images, turnId, current, signal);
        for (;;) {
          if (!outbound && sparkyOutput) {
            if (!sparkyRead) {
              // Keep receiving worker events even before the provider sends its first chunk.
              const read: SparkyRead = {};
              sparkyRead = read;
              void sparkyOutput.next().then(
                (next) => {
                  read.result = { next };
                },
                (error: unknown) => {
                  read.result = { error };
                },
              );
            }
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
                const {
                  outageStatus,
                  ordinaryStreamData: streamData,
                  ...providerFrame
                } = next.value;
                if (outageStatus !== undefined) {
                  sparkyOutage = {
                    reason: outageStatus === 503 ? "overloaded" : "server_error",
                    status: outageStatus,
                    sparkyOutage: true,
                  };
                  const canReplay = !input.turn.resumeFirstMessage && canReplaySparkyRequest();
                  if (
                    canFallbackImmediately() ||
                    !journal ||
                    !input.turn.clientTurnId ||
                    firstMessagePending
                  ) {
                    throw new NativeWorkerRequestFailure(sparkyOutage, canReplay);
                  }
                }
                if (next.value.phase === "status") {
                  const { status } = next.value;
                  const canReplay = canReplaySparkyRequest();
                  const reason =
                    status === 429
                      ? "rate_limit"
                      : status >= 500 &&
                          fullFallback?.prepareContinuation &&
                          (handled.size > 0 || sawSdkTool)
                        ? undefined // The SDK owns settlement and can continue in this journal.
                        : status === 503
                          ? "overloaded"
                          : status === 530 || (status >= 500 && canFallbackImmediately())
                            ? "server_error"
                            : undefined;
                  if (reason) {
                    // A refusal is not a completion. Retire before the SDK can retry it.
                    await sparkyOutput.return(undefined);
                    sparkyOutput = undefined;
                    signal.throwIfAborted();
                    throw new NativeWorkerRequestFailure({ reason, status }, canReplay);
                  }
                }
                if (next.value.phase !== "status" && next.value.phase !== "data") {
                  sparkyOutput = undefined;
                  sparkyExchange = undefined;
                }
                ordinaryStreamData = streamData;
                outbound = providerFrame;
              }
            }
          }
          if (!outbound) {
            if (!seatsOutput && seatsPending.length) {
              const request = seatsPending.shift()!;
              const { openSeatsAeroDiscovery, relaySeatsAeroMcp } =
                await import("./seats-aero-mcp.js");
              if (input.seatsAeroDiscovery) {
                seatsDiscovery ??= openSeatsAeroDiscovery(input.seatsAeroDiscovery.memberId);
              }
              const recoveryAuthority = continuing?.authority;
              const seatsAbort = new AbortController();
              const frames = relaySeatsAeroMcp(
                request,
                {
                  async revalidate() {
                    await refreshAuthorities(admitted, current, seatsAbort.signal);
                    await recoveryAuthority?.revalidate();
                  },
                  assertCurrent() {
                    admitted.assertCurrent();
                    current.assertCurrent();
                    recoveryAuthority?.assertCurrent();
                  },
                },
                AbortSignal.any([
                  signal,
                  seatsAbort.signal,
                  ...(recoveryAuthority ? [recoveryAuthority.signal] : []),
                ]),
                (call) => {
                  // Discovery does not spend a tool call or suppress model fallback.
                  replaySafe = false;
                  input.onSeatsAeroCall?.(call, request.requestId);
                },
                input.onSeatsAeroDiscovery,
                input.onSeatsAeroFlightProof
                  ? (result) => input.onSeatsAeroFlightProof?.(request.requestId, result)
                  : undefined,
                input.seatsAeroBudget,
                seatsDiscovery,
              );
              seatsOutput = { requestId: request.requestId, frames, abort: seatsAbort };
            }
            if (seatsOutput) {
              const output = seatsOutput;
              if (!output.read) {
                // An upstream throttle wait must not stop worker events.
                const read: SeatsRead = {};
                output.read = read;
                void output.frames.next().then(
                  (next) => {
                    read.result = { next };
                  },
                  (error: unknown) => {
                    read.result = { error };
                  },
                );
                await Promise.resolve();
              }
              const result = output.read.result;
              if (result) {
                output.read = undefined;
                if ("error" in result) {
                  throw result.error;
                }
                const { next } = result;
                if (next.done) {
                  throw unexpected();
                }
                if (next.value.phase === "end" || next.value.phase === "error") {
                  await closeSeatsOutput();
                }
                outbound = {
                  type: "seatsResponse",
                  turnId,
                  requestId: output.requestId,
                  ...next.value,
                };
              }
            }
          }
          let event: NativeSessionEvent | null = deferred[0] ?? null;
          if (outbound || !event) {
            const sent = outbound?.type;
            const attempt = continuing?.authority ?? current;
            const attemptSignal = continuing ? AbortSignal.any([signal, attempt.signal]) : signal;
            const received = await waitOutNotReady(
              () =>
                exchange(outbound, attempt, attemptSignal, turnId, undefined, ordinaryStreamData),
              attemptSignal,
            );
            if (!received.admitted) {
              throw unexpected();
            }
            if (received.frame) {
              deferred.push(received.frame);
            }
            if (
              steeringAvailable &&
              input.steering &&
              !unbindSteering &&
              ((sent === "turn" && !firstMessagePending) || sent === "firstMessageCommitted")
            ) {
              unbindSteering = input.steering.bind({
                async send(message) {
                  const frame = {
                    type: "steer",
                    turnId,
                    steeringId: message.id,
                    prompt: protectedUserModelText(message.text, message.replyContextText),
                    ...(message.replyContextText && { displayPrompt: message.text }),
                  } as const;
                  if (Buffer.byteLength(JSON.stringify(frame)) > 90 * 1024) {
                    throw new Error("The native steering prompt exceeds the relay frame limit.");
                  }
                  await controlSteering(frame, message.assertCurrent);
                },
                async withdraw(steeringId, assertCurrent) {
                  const prior = withdrawals.get(steeringId);
                  if (prior) {
                    return prior.promise;
                  }
                  const result = Promise.withResolvers<boolean>();
                  withdrawals.set(steeringId, result);
                  try {
                    await controlSteering(
                      { type: "withdrawSteer", turnId, steeringId },
                      assertCurrent,
                    );
                    steeringReceiptReady.resolve();
                    return await result.promise;
                  } finally {
                    withdrawals.delete(steeringId);
                  }
                },
                async stop(assertCurrent) {
                  const receipt = Promise.withResolvers<boolean>();
                  stopReceipt = receipt;
                  const deadline = AbortSignal.timeout(1_000);
                  const expired = () => receipt.resolve(false);
                  deadline.addEventListener("abort", expired, { once: true });
                  try {
                    await controlSteering(
                      { type: "stopSteeringTurn", turnId },
                      assertCurrent,
                      AbortSignal.any([signal, deadline]),
                    );
                    steeringReceiptReady.resolve();
                    return await receipt.promise;
                  } finally {
                    stopReceipt = undefined;
                    deadline.removeEventListener("abort", expired);
                  }
                },
              });
            }
            outbound = null;
            ordinaryStreamData = undefined;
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
            if ("browserPreparationFailure" in event && event.browserPreparationFailure) {
              input.onBrowserPreparationFailure?.(event.browserPreparationFailure);
            }
            if (event.type === "complete" || event.type === "requestFailed") {
              input.onToolExposure?.(event.sdkToolExposure ?? [], tools);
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
              if (!sparkyRead?.result && !seatsOutput?.read?.result && !seatsPending.length) {
                await pause(25, undefined, { signal });
              }
              break;
            case "firstMessageSaved":
              if (!firstMessagePending || !input.commitFirstMessage || outbound) {
                throw rejectEvent(event);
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
              finishSteering();
              if (event.stopped && !stoppingSteeringTurn) {
                throw rejectEvent(event);
              }
              if (firstMessagePending) {
                throw rejectEvent(event, "first-message-pending");
              }
              if (seatsOutput) {
                throw rejectEvent(event, "seats-output-pending");
              }
              if (seatsPending.length) {
                throw rejectEvent(event, "seats-request-pending");
              }
              if (
                (event.continuationReplyEventId && !continuing) ||
                (!event.stopped && continuing && !event.continuationReplyEventId)
              ) {
                throw rejectEvent(event, "continuation-binding-mismatch");
              }
              try {
                continuing?.assertComplete?.();
              } catch (error) {
                if (error instanceof AutomationNotificationIncomplete) {
                  throw rejectEvent(event, "notification-incomplete", error);
                }
                throw error;
              }
              input.onReplyReadyToSave?.();
              if (sparkyInput || sparkyOutput) {
                // The guest has finished the turn. Do not send it any more provider frames.
                sparkyExchange?.abort.abort();
                await sparkyOutput?.return(undefined);
                sparkyInput = undefined;
                sparkyOutput = undefined;
                sparkyExchange = undefined;
              }
              if (input.commitJournal && sealJournal) {
                active = false;
                const sealed = await sealJournal(true);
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
                  event.stopped || (stoppingSteeringTurn ? true : undefined),
                );
              }
              replyComplete = true;
              completedTurnId = turnId;
              if (!continuing && seatsDiscovery?.needsRefresh) {
                input.seatsAeroDiscovery?.afterReply(seatsDiscovery);
              }
              return { type: "complete", text: event.text } as const;
            case "steeringTaken":
              input.steering?.taken(event.steeringId, event.atMs);
              replaySafe = false;
              await onEvent(event);
              break;
            case "steeringWithdrawn":
              withdrawals.get(event.steeringId)?.resolve(event.removed);
              break;
            case "steeringStop":
              receiveStop(event.accepted);
              break;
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
                throw rejectEvent(event);
              }
              continuationOffered = true;
              continuing = input.prepareContinuation
                ? input.prepareContinuation(current)
                : await fallback?.prepareContinuation?.(
                    (event.failure?.reason === "stream_disconnected" && sparkyOutage) ||
                      event.failure || { reason: "no_response", status: null },
                  );
              if (continuing) {
                await continuing.authority.revalidate();
                signal.throwIfAborted();
                continuing.authority.assertCurrent();
                await continuing.onStart();
                signal.throwIfAborted();
                continuing.authority.assertCurrent();
              }
              outbound = {
                type: "continueSettledTurn",
                turnId,
                selection: continuing?.selection ?? null,
              };
              if (continuing) {
                inferenceCredential = undefined;
              }
              break;
            case "requestFailed": {
              if (journal && event.reason === "disk_full") {
                throw memberWorkerJournalStorageFull();
              }
              await closeSeatsOutput();
              const emptySparkyResponse = opening.sparky != null && event.reason === "no_response";
              throw new NativeWorkerRequestFailure(
                {
                  ...((!continuing && event.reason === "stream_disconnected" && sparkyOutage) || {
                    reason: event.reason,
                    status: event.status,
                    ...(event.timeoutMs !== undefined && { timeoutMs: event.timeoutMs }),
                    ...(event.sparkyExchangeInFlight !== undefined && {
                      sparkyExchangeInFlight: event.sparkyExchangeInFlight,
                    }),
                    ...(event.diagnostic && { diagnostic: event.diagnostic }),
                  }),
                  ...(opening.sparky &&
                    event.sparkyContinuationBlocked && {
                      sparkyContinuationBlocked: event.sparkyContinuationBlocked,
                    }),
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
            case "answerReady":
            case "answerWorkFailed":
            case "narration":
            case "delta":
            case "activity":
            case "sources":
              if (event.type === "reasoning" && ((!summary && !streamReasoning) || !event.text)) {
                throw rejectEvent(event);
              }
              if (event.type === "delta" && !event.text) {
                break;
              }
              replaySafe = false;
              sawSdkTool ||= event.type === "activity";
              await onEvent(event);
              break;
            case "usage":
            case "compaction":
              await onEvent(event);
              break;
            case "sdkCompaction": {
              const publish = input.onSdkCompaction;
              if (!publish) {
                break;
              }
              const key = `${turnId}:${event.sequence}`;
              if (event.outcome !== "running") {
                settleCompaction(key, event.outcome, event.atMs, event.counts);
              } else if (!sdkCompactions.has(key)) {
                const id = randomUUID();
                const facts = {
                  execution: event.execution,
                  outcome: event.outcome,
                  started_at_ms: event.atMs,
                  counts: event.counts,
                };
                sdkCompactions.set(key, { id, facts, publish });
                publish(id, facts);
              }
              break;
            }
            case "modelCall":
              if (!input.turn.recordModelCalls) {
                throw rejectEvent(event);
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
                throw rejectEvent(event);
              }
              timingReceived = true;
              await onEvent(event);
              break;
            }
            case "sparkyRequest": {
              if (firstMessagePending || continuationOffered) {
                throw rejectEvent(event);
              }
              if (
                !sparky ||
                !opening.sparky ||
                input.turn.model !== `sparky/${opening.sparky.model}` ||
                sparkyOutput ||
                (sparkyInput && sparkyInput.id !== event.requestId) ||
                sparkyRequests.has(event.requestId)
              ) {
                throw rejectEvent(event);
              }
              sparkyInput ??= { id: event.requestId, chunks: [], bytes: 0 };
              let body: string | undefined;
              try {
                appendNativeSparkyRequest(sparkyInput, event.data);
                if (event.last) {
                  body = new TextDecoder("utf-8", { fatal: true }).decode(
                    Buffer.concat(sparkyInput.chunks, sparkyInput.bytes),
                  );
                }
              } catch (error) {
                throw rejectEvent(event, undefined, publicError(error));
              }
              if (body !== undefined) {
                sparkyRequests.add(event.requestId);
                sparkyInput = undefined;
                const abort = new AbortController();
                sparkyExchange = { id: event.requestId, abort };
                const providerSignal = AbortSignal.any([signal, abort.signal]);
                sparkyOutput = exchangeNativeSparkyResponse(
                  sparky,
                  body,
                  {
                    revalidate: () => refreshAuthorities(admitted, current, providerSignal),
                    assertCurrent() {
                      admitted.assertCurrent();
                      current.assertCurrent();
                    },
                  },
                  providerSignal,
                  turnId,
                  event.requestId,
                  input.onSparkyRequestTools,
                  input.onSparkyReply,
                  input.onSparkyRequestOutcome,
                  Boolean(fallback?.prepareContinuation) && !canFallbackImmediately(),
                );
              }
              break;
            }
            case "sparkyCancel": {
              if (!sparkyRequests.has(event.requestId)) {
                throw rejectEvent(event);
              }
              if (sparkyExchange?.id !== event.requestId) {
                break; // The host already sent the terminal frame.
              }
              sparkyExchange.abort.abort(sparkySdkClosed);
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
                throw rejectEvent(event);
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
                seatsPending.some(({ requestId }) => requestId === event.requestId) ||
                seatsPending.length >= 8
              ) {
                throw rejectEvent(event);
              }
              seatsRequests.add(event.requestId);
              seatsPending.push(event);
              break;
            }
            case "tool": {
              if (steeringToolStop?.signal.aborted) {
                break;
              }
              replaySafe = false;
              if (!tools.has(event.name)) {
                throw rejectEvent(
                  event,
                  undefined,
                  new ProtectedError(
                    502,
                    "native_tool_not_admitted",
                    "The private worker requested a tool that was not available for this turn.",
                  ),
                );
              }
              if (handled.has(event.callId)) {
                throw rejectEvent(
                  event,
                  undefined,
                  new ProtectedError(
                    502,
                    "native_tool_duplicate",
                    "The private worker repeated a tool call ID. The call was not executed again.",
                  ),
                );
              }
              handled.add(event.callId);
              await refreshAuthorities(admitted, current, signal);
              const attempt = continuing?.authority ?? current;
              if (attempt !== current) {
                await attempt.revalidate();
              }
              if (steeringToolStop?.signal.aborted) {
                break;
              }
              const attemptSignal =
                attempt === current ? signal : AbortSignal.any([signal, attempt.signal]);
              const toolSignal = steeringToolStop
                ? AbortSignal.any([attemptSignal, steeringToolStop.signal])
                : attemptSignal;
              toolSignal.throwIfAborted();
              admitted.assertCurrent();
              current.assertCurrent();
              attempt.assertCurrent();
              const plan = continuationOffered ? continuing?.planTool?.(event) : "execute";
              if (!plan) {
                throw rejectEvent(event);
              }
              let result: Awaited<ReturnType<TurnInput["onTool"]>>;
              try {
                if (plan !== "execute") {
                  result = plan;
                } else {
                  const work = onTool(
                    event,
                    toolSignal,
                    Object.freeze({ jobId, workspaceId }),
                    event.name === NATIVE_WORKSPACE_PUBLICATION_TOOL
                      ? (offset) => readWorkspaceFile(event.callId, offset, attempt, toolSignal)
                      : undefined,
                    event.name === NATIVE_WORKSPACE_OPEN_TOOL
                      ? (path, bytes) =>
                          writeWorkspaceFile(event.callId, path, bytes, attempt, toolSignal)
                      : undefined,
                  );
                  if (unbindSteering) {
                    // File transfers can also read frames. Both paths use the same receipt routing.
                    let settled = false;
                    const finished = work.then(
                      () => true,
                      () => true,
                    );
                    try {
                      while (!settled) {
                        if (withdrawals.size === 0 && !stopReceipt) {
                          settled = await Promise.race([
                            finished,
                            steeringReceiptReady.promise.then(() => false),
                          ]);
                          steeringReceiptReady = Promise.withResolvers<void>();
                          continue;
                        }
                        const { frame } = await exchange(null, attempt, attemptSignal, turnId);
                        if (frame) {
                          routeToolFrame(frame);
                        }
                        settled = await Promise.race([
                          finished,
                          frame ? false : pause(25, false, { signal: attemptSignal }),
                        ]);
                      }
                    } catch (error) {
                      steeringToolStop?.abort();
                      await finished;
                      throw error;
                    }
                  }
                  result = await work;
                }
              } catch (error) {
                if (steeringToolStop?.signal.aborted && error === steeringToolStop.signal.reason) {
                  break;
                }
                throw error;
              }
              if (steeringToolStop?.signal.aborted) {
                break;
              }
              if (result.type === "retire") {
                // The callback remains pending in the SDK until the workspace owner settles it.
                await close();
                await refreshAuthorities(admitted, current, current.signal);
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
            case "parked":
            case "parkSkipped":
            case "resumeMiss":
            case "journalOpenFailed":
            case "githubToolsUnavailable":
            case "githubSearchStartupTimeout":
            case "prepareFailed":
            case "workspaceFileChunk":
            case "workspaceFileWritten":
              throw rejectEvent(event);
          }
        }
      } catch (error) {
        if (rebind) {
          inferenceCredential = undefined;
        }
        await closeSeatsOutput();
        try {
          return await retireAfterError(error);
        } catch (settledError) {
          if (
            !fullFallback ||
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
          const next = await fullFallback.prepare(settledError.failure);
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
            fullFallback.onAttempt({
              ...settledError.failure,
              primaryModel: input.turn.model,
              fallbackModel: next.input.turn.model,
            });
            reply = await next.session.send({ ...next.input, authority: attemptAuthority });
          } catch (fallbackError) {
            return await retireAfterError(fallbackError, () => next.session.close());
          }
          if (reply.type === "complete" && fullFallback.deferCompletedRetirement) {
            fullFallback.deferCompletedRetirement(next.session);
          } else {
            await next.session.close();
          }
          return reply;
        }
      } finally {
        finishSteering();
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
