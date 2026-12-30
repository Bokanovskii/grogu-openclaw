import { ProtectedScriptExecutionStatusSchema } from "@openclaw/gateway-protocol/protected";
import { Type, type Static, type TObject, type TProperties } from "typebox";
import { Value } from "typebox/value";
import { ProtectedActivityDetailsSchema } from "../../packages/gateway-protocol/src/protected-activity.js";
import { ProtectedProviderFailureReasonSchema } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import {
  NativeFetchFailureCodeSchema,
  NativeSparkyGuestCloseSchema,
  NativeSdkToolFailureSchema,
  NativeSdkModelCallTimingSchema,
  ProtectedBrowserFailureEvidenceSchema,
  ProtectedBrowserPreparationFailureSchema,
  ProtectedFetchOutcomeSchema,
  ProtectedSdkIdentityFailureSchema,
  ProtectedWorkerAdmissionTerminationSchema,
  ProtectedWorkerRefusalSchema,
  ProtectedWorkerTerminationSchema,
  WorkerStartupOperationSchema,
  NativeExchangeFailureReasonSchema,
  NativeJournalOpenReasonSchema,
  NativeSparePreparationPhaseSchema,
  WorkerWorkspaceCloseRefusalSchema,
  type WorkerStartupControlPhaseSchema,
  type WorkerStartupTransportReasonSchema,
  WorkspaceOpenCapacitySchema,
  WorkspaceOpenDiagnosticSchema,
  type ProtectedWorkerStartFailure,
  type WorkerStartupOperation,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import {
  DEFAULT_GITHUB_COPILOT_DOMAIN,
  parseGithubCopilotBoundToken,
} from "../../src/plugin-sdk/github-copilot-domain.js";
import {
  maxSdkTimingMs,
  maxSdkTimingSpans,
  sdkTimingPhases,
} from "../member-runtime/copilot-sdk-timing.mjs";
import { ProtectedError } from "./errors.js";
import type { HostNetworkExchange } from "./member-network/contract.js";

export const MEMBER_WORKER_VERSION = "member-worker-private-v1";
export const MEMBER_WORKER_ORCHESTRATION_PROOF_MS = 60_000;
export const NATIVE_FRESH_WARM_BUDGET_MS = 15_000;
export const MEMBER_WORKER_CHUNK_BYTES = 49152;
export const NATIVE_JOURNAL_RESTORE_CHUNK_BYTES = MEMBER_WORKER_CHUNK_BYTES * 32;
export const MEMBER_WORKER_HISTORY_RECORD_BYTES = 8 * 1024 * 1024;
export const MEMBER_WORKER_PUBLICATION_BYTES = 8 * 1024 * 1024;
export const NATIVE_WORKSPACE_PUBLICATION_TOOL = "publish_workspace_file";
export const NATIVE_WORKSPACE_OPEN_TOOL = "open_workspace_file";
export const MEMBER_WORKER_TEXT_BYTES = 65536;
export const MEMBER_WORKER_TOOL_RESULT_BYTES = 24 * 1024;
export const MEMBER_WORKER_FRAME_BYTES = 96 * 1024;
// Six JSON bytes per UTF-16 unit for the bounded automation fields, plus room
// for the existing turn envelope, topic context and tool catalog.
export const NATIVE_TURN_FRAME_BYTES = 512 * 1024;
export const NATIVE_JOURNAL_RESTORE_FRAME_BYTES =
  (NATIVE_JOURNAL_RESTORE_CHUNK_BYTES * 4) / 3 + MEMBER_WORKER_FRAME_BYTES;
export const MEMBER_WORKER_ACCEPTANCE_OUTPUT_BYTES = 2048;

export const guestNativeClaimRefusalSchema = Type.Enum([
  "workspace-missing",
  "native-job-missing",
  "idle-expired",
  "not-warm",
  "not-prepared",
  "preempted",
  "job-mismatch",
  "workspace-retired",
  "job-cancelled",
  "job-settled",
  "job-expired",
  "engine-unavailable",
  "channel-unavailable",
  "conflicting-job",
]);
export type NativeClaimRefusal =
  | Static<typeof guestNativeClaimRefusalSchema>
  | "warm-authority-revoked"
  | "worker-boot-replaced";

const acceptanceSettlementSchema = Type.Object(
  {
    status: ProtectedScriptExecutionStatusSchema,
    failedChecks: Type.Array(
      Type.Union([
        Type.Literal("state"),
        Type.Literal("exitCode"),
        Type.Literal("executionSettled"),
        Type.Literal("workspaceClosed"),
        Type.Literal("textTruncated"),
        Type.Literal("textBytes"),
      ]),
      { minItems: 1, maxItems: 6, uniqueItems: true },
    ),
  },
  { additionalProperties: false },
);
export type MemberWorkerAcceptanceSettlement = Static<typeof acceptanceSettlementSchema>;
export const isMemberWorkerAcceptanceSettlement = (
  value: unknown,
): value is MemberWorkerAcceptanceSettlement => Value.Check(acceptanceSettlementSchema, value);

export const statusFields = {
  state: Type.Union([
    Type.Literal("running"),
    Type.Literal("exited"),
    Type.Literal("cancelled"),
    Type.Literal("failed"),
  ]),
  settled: Type.Boolean(),
  executionSettled: Type.Boolean(),
  workspaceClosed: Type.Boolean(),
  exitCode: Type.Union([Type.Integer({ minimum: 0, maximum: 255 }), Type.Null()]),
  textBytes: Type.Integer({ minimum: 0, maximum: MEMBER_WORKER_TEXT_BYTES }),
  textTruncated: Type.Boolean(),
  journalStorageFull: Type.Optional(Type.Literal(true)),
};
export const readFields = {
  data: Type.String({ maxLength: 4 * Math.ceil(MEMBER_WORKER_CHUNK_BYTES / 3) }),
  eof: Type.Boolean(),
  totalBytes: Type.Integer({ minimum: 0, maximum: 256 * 1024 * 1024 }),
};
export const MEMBER_WORKER_MAX_JOURNAL_BYTES = 8 * 1024 ** 3;
export const memberWorkerScratchBytes = Type.Integer({
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
});
export const memberWorkerJournalNameSchema = Type.Union([
  Type.Literal("events.jsonl"),
  Type.Literal("workspace.yaml"),
]);
type MemberWorkerJournalRead = {
  op: "native.journal.read";
  jobId: string;
  leaseId: string;
  name: Static<typeof memberWorkerJournalNameSchema>;
  offset: number;
  limit: number;
};
type MemberWorkerJournalRestore = Omit<MemberWorkerJournalRead, "op" | "limit"> & {
  op: "native.journal.restore";
  chunk: Static<TObject<typeof readFields>>;
};

export type NativeSessionCredential =
  | { kind: "member-oauth"; token: string }
  | { kind: "delegated-copilot"; token: string };

export type NativeSettledTurnSelection = {
  model: string;
  github: NativeSessionCredential;
  reasoningEffort?: string;
  automationReply?: "decide" | "post";
  resumeAutomation?: true;
};

export function nativeSessionCredential(
  accessToken: string | undefined,
): NativeSessionCredential | null {
  const bound = accessToken && parseGithubCopilotBoundToken(accessToken);
  const token = (bound && bound.token) || accessToken;
  if (!token || (bound && bound.githubDomain !== DEFAULT_GITHUB_COPILOT_DOMAIN)) {
    return null;
  }
  if (/^gh[ou]_[A-Za-z0-9]+$/u.test(token)) {
    return { kind: "member-oauth", token };
  }
  return /^github_pat_[A-Za-z0-9_]+$/u.test(token) ? { kind: "delegated-copilot", token } : null;
}

export type NativeHistoryToolRequest = {
  name: string;
  toolCallId: string;
  arguments: Record<string, unknown>;
};

export type NativeHistoryImportMessage =
  | { role: "user"; imageCount?: number }
  | {
      role: "assistant";
      messageId: string;
      sourceTurnId?: string;
      toolRequests?: readonly NativeHistoryToolRequest[];
    }
  | {
      role: "tool";
      phase: "start";
      sourceTurnId: string;
      request: NativeHistoryToolRequest;
    }
  | {
      role: "tool";
      phase: "complete";
      sourceTurnId: string;
      toolCallId: string;
      success: boolean;
    };

export type NativeSessionFrame =
  | {
      type: "open";
      sessionId: string;
      model: string;
      github: NativeSessionCredential | null;
      alternateGithub?: NativeSessionCredential;
      sparky: { model: string } | null;
      prepareSdk?: true;
      historyOnly?: true;
      githubSearchStartup?: "bounded" | "disabled";
    }
  | {
      type: "turn";
      turnId: string;
      model: string;
      prompt: string;
      reasoningEffort?: string;
      reasoningSummary?: "concise";
      streamReasoning?: true;
      recordModelCalls?: true;
      compactAutomation?: true;
      finalAnswerOnly?: true;
      traceWarmSdk?: true;
      contextSize?: number;
      contextTier?: "default" | "long_context";
      imageCount?: number;
      clientTurnId?: string;
      commitFirstMessage?: true;
      resumeFirstMessage?: true;
      promptContext?: string;
      preloadSkill?: "automations";
      loadedPlugins?: readonly { plugin: string; skill: string }[];
      seatsAero?: true;
      displayPrompt?: string;
      github?: NativeSessionCredential;
      tools: readonly { name: string; description: string; parameters: object }[];
    }
  | { type: "imageChunk"; turnId: string; mimeType: string; data: string; last: boolean }
  | ({
      type: "sparkyResponse";
      turnId: string;
      requestId: string;
    } & (
      | {
          phase: "status";
          status: number;
          contentType: "text/event-stream" | "application/json";
          retryAfter?: string;
        }
      | { phase: "data"; data: string }
      | { phase: "end" | "idle" | "disconnect" }
    ))
  | { type: "toolResult"; turnId: string; callId: string; text: string }
  | { type: "steer"; turnId: string; steeringId: string; prompt: string; displayPrompt?: string }
  | { type: "withdrawSteer"; turnId: string; steeringId: string }
  | { type: "stopSteeringTurn"; turnId: string }
  | { type: "workspaceFileRead"; turnId: string; callId: string; offset: number }
  | {
      type: "workspaceFileWrite";
      turnId: string;
      callId: string;
      path: string;
      offset: number;
      totalBytes: number;
      data: string;
    }
  | ({
      type: "seatsResponse";
      turnId: string;
      requestId: string;
    } & SeatsResponsePhase)
  | {
      type: "historyImport";
      turnId: string;
      text: string;
      message: NativeHistoryImportMessage;
    }
  | { type: "historyImportChunk"; turnId: string; data: string; last: boolean }
  | { type: "historyFork"; turnId: string; eventId?: string }
  | { type: "historyTruncate"; turnId: string; eventId: string }
  | { type: "firstMessageCommitted"; turnId: string; messageId: string }
  | { type: "continueSettledTurn"; turnId: string; selection: NativeSettledTurnSelection | null }
  | { type: "park"; turnId: string; resident?: true }
  | { type: "close" };

export type SeatsResponsePhase =
  | {
      phase: "status";
      status: number;
      contentType?: string;
      sessionId?: string;
      protocolVersion?: string;
    }
  | { phase: "data"; data: string }
  | { phase: "end" | "error" };

const nativeId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" });
const sparkyGuestCloseFrame = Type.Object(
  {
    type: Type.Literal("sparkyGuestClose"),
    turnId: nativeId,
    receipt: NativeSparkyGuestCloseSchema,
  },
  { additionalProperties: false },
);
const nativeWorkspaceFileChunk = {
  type: Type.Literal("workspaceFileChunk"),
  turnId: nativeId,
  callId: nativeId,
  offset: Type.Integer({ minimum: 0, maximum: MEMBER_WORKER_PUBLICATION_BYTES - 1 }),
};
const nativeSdkTimingMs = Type.Integer({ minimum: 0, maximum: maxSdkTimingMs });
export const nativeGithubSearchTimeoutSchema = Type.Object(
  {
    phase: Type.Union([Type.Literal("github-catalog"), Type.Literal("github-tools")]),
    elapsedMs: nativeSdkTimingMs,
  },
  { additionalProperties: false },
);
export type NativeGithubSearchTimeout = Static<typeof nativeGithubSearchTimeoutSchema>;
const nativeSdkBoundaries = {
  sdkSendMs: Type.Optional(nativeSdkTimingMs),
  sdkSendStartMs: Type.Optional(nativeSdkTimingMs),
  modelSettingsMs: Type.Optional(nativeSdkTimingMs),
  toolBindingMs: Type.Optional(nativeSdkTimingMs),
  firstMessageSaveStartedMs: Type.Optional(nativeSdkTimingMs),
  firstMessageSavedMs: Type.Optional(nativeSdkTimingMs),
  firstMessageAcknowledgedMs: Type.Optional(nativeSdkTimingMs),
  firstMessageContinuationMs: Type.Optional(nativeSdkTimingMs),
  firstPublicDeltaMs: Type.Optional(nativeSdkTimingMs),
  firstPublicTextMs: Type.Optional(nativeSdkTimingMs),
  firstPublicReasoningMs: Type.Optional(nativeSdkTimingMs),
  imageCompactionStartedMs: Type.Optional(nativeSdkTimingMs),
  imageCompactionSettledMs: Type.Optional(nativeSdkTimingMs),
};
const nativeSdkTiming = Type.Union([
  Type.Object({ status: Type.Literal("unavailable") }, { additionalProperties: false }),
  Type.Object(
    {
      status: Type.Literal("boundaries"),
      sendMs: Type.Literal(0),
      ...nativeSdkBoundaries,
      spans: Type.Tuple([]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Union([Type.Literal("recorded"), Type.Literal("truncated")]),
      sendMs: nativeSdkTimingMs,
      ...nativeSdkBoundaries,
      spans: Type.Array(
        Type.Object(
          {
            phase: Type.Union(sdkTimingPhases.map((phase) => Type.Literal(phase))),
            startMs: nativeSdkTimingMs,
            durationMs: nativeSdkTimingMs,
            stage: Type.Optional(Type.Union([Type.Literal("warm"), Type.Literal("send")])),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: maxSdkTimingSpans },
      ),
    },
    { additionalProperties: false },
  ),
]);
export type NativeSdkTiming = Static<typeof nativeSdkTiming>;
export const isNativeSdkTiming = (value: unknown): value is NativeSdkTiming =>
  Value.Check(nativeSdkTiming, value);
const nativeText = Type.String({ maxLength: MEMBER_WORKER_FRAME_BYTES });
export const NativeBrowserFailureSchema = Type.Object(
  {
    stage: ProtectedBrowserFailureEvidenceSchema.properties.stage,
    error: ProtectedBrowserFailureEvidenceSchema.properties.cause,
    rpcPhase: ProtectedBrowserFailureEvidenceSchema.properties.rpcPhase,
    errorClass: ProtectedBrowserFailureEvidenceSchema.properties.errorClass,
    errorMessage: ProtectedBrowserFailureEvidenceSchema.properties.errorMessage,
    pageState: Type.Union([
      Type.Literal("requested"),
      Type.Literal("navigated"),
      Type.Literal("no-page"),
      Type.Literal("closed"),
      Type.Literal("unknown"),
    ]),
    origin: Type.Optional(Type.String({ pattern: "^https?://[a-z0-9.:\\[\\]-]{1,240}$" })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120_000 })),
  },
  { additionalProperties: false },
);
export type NativeBrowserFailure = Static<typeof NativeBrowserFailureSchema>;

const profileCount = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const optionalProfileCount = Type.Union([profileCount, Type.Null()]);
const nativeToolName = Type.String({ pattern: "^[A-Za-z0-9_./:-]{1,128}$" });
const nativeToolNames = Type.Array(nativeToolName, { maxItems: 96 });
export const isNativeToolNames = (value: unknown): value is string[] =>
  Value.Check(nativeToolNames, value);
const nativeRegisteredTools = Type.Union([
  Type.Null(),
  Type.Array(
    Type.Object(
      {
        name: nativeToolName,
        deferLoading: Type.Union([Type.Boolean(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    { maxItems: 96 },
  ),
]);
export const isNativeRegisteredTools = (
  value: unknown,
): value is Static<typeof nativeRegisteredTools> => Value.Check(nativeRegisteredTools, value);
export const maxNativeSparkyRequestToolLists = 16;
const nativeSparkyRequestTools = Type.Object(
  {
    requests: Type.Array(Type.Union([nativeToolNames, Type.Null()]), {
      maxItems: maxNativeSparkyRequestToolLists,
    }),
    truncated: Type.Boolean(),
  },
  { additionalProperties: false },
);
export const isNativeSparkyRequestTools = (
  value: unknown,
): value is Static<typeof nativeSparkyRequestTools> => Value.Check(nativeSparkyRequestTools, value);
const nativePromptProfile = Type.Object(
  {
    inputBytes: Type.Object(
      { identity: profileCount, toolInstructions: profileCount, pluginCatalog: profileCount },
      { additionalProperties: false },
    ),
    totalTokens: optionalProfileCount,
    systemTokens: optionalProfileCount,
    customInstructionTokens: optionalProfileCount,
    systemToolTokens: optionalProfileCount,
    mcpToolTokens: optionalProfileCount,
    messageTokens: optionalProfileCount,
    skillTokens: optionalProfileCount,
    tools: Type.Union([
      Type.Null(),
      Type.Array(
        Type.Object(
          {
            name: nativeToolName,
            descriptionBytes: optionalProfileCount,
            schemaBytes: optionalProfileCount,
            tokens: optionalProfileCount,
          },
          { additionalProperties: false },
        ),
        { maxItems: 96 },
      ),
    ]),
  },
  { additionalProperties: false },
);
type NativePromptProfile = Static<typeof nativePromptProfile>;
export const isNativePromptProfile = (value: unknown): value is NativePromptProfile =>
  Value.Check(nativePromptProfile, value);
const nativeToolExposure = Type.Array(
  Type.Object(
    {
      phase: Type.Union([
        Type.Literal("dispatch"),
        Type.Literal("first-response"),
        Type.Literal("playwright"),
      ]),
      tools: nativeRegisteredTools,
      promptProfile: Type.Optional(nativePromptProfile),
    },
    { additionalProperties: false },
  ),
  { maxItems: 8 },
);
export type NativeToolExposure = Static<typeof nativeToolExposure>;

export const nativeSdkTurnOrderLimit = 128;
const sdkTurnElapsed = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const nativeSdkTurnOrder = Type.Object(
  {
    truncated: Type.Boolean(),
    events: Type.Array(
      Type.Union([
        Type.Object(
          {
            kind: Type.Union([
              Type.Literal("narration"),
              Type.Literal("final"),
              Type.Literal("no-final"),
            ]),
            elapsedMs: sdkTurnElapsed,
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            kind: Type.Union([Type.Literal("tool-start"), Type.Literal("tool-settle")]),
            elapsedMs: sdkTurnElapsed,
            tool: Type.Integer({ minimum: 1, maximum: nativeSdkTurnOrderLimit }),
          },
          { additionalProperties: false },
        ),
      ]),
      { minItems: 1, maxItems: nativeSdkTurnOrderLimit },
    ),
  },
  { additionalProperties: false },
);
export type NativeSdkTurnOrder = Static<typeof nativeSdkTurnOrder>;
const nativeSdkTurnOrders = Type.Array(nativeSdkTurnOrder, { minItems: 1, maxItems: 2 });

export function isNativeSdkTurnOrder(value: unknown): value is NativeSdkTurnOrder {
  return (
    Value.Check(nativeSdkTurnOrder, value) &&
    value.events.every(
      ({ kind, elapsedMs }, index, events) =>
        elapsedMs >= (events[index - 1]?.elapsedMs ?? 0) &&
        (kind === "final" || kind === "no-final") === (index === events.length - 1),
    )
  );
}
const nativeTokenCount = Type.Optional(
  Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
export const nativeCompactionCounts = Type.Object(
  {
    context_tokens: nativeTokenCount,
    pre_compaction_tokens: nativeTokenCount,
    post_compaction_tokens: nativeTokenCount,
    input_tokens: nativeTokenCount,
    output_tokens: nativeTokenCount,
    cache_read_tokens: nativeTokenCount,
    cache_write_tokens: nativeTokenCount,
  },
  { additionalProperties: false },
);
const nativeProviderFailure = {
  reason: ProtectedProviderFailureReasonSchema,
  status: Type.Union([Type.Integer({ minimum: 100, maximum: 599 }), Type.Null()]),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  sparkyExchangeInFlight: Type.Optional(Type.Boolean()),
};
const nativeProviderDiagnostic = Type.Object(
  {
    name: Type.String({ maxLength: 64 }),
    message: Type.String({ maxLength: 800 }),
    code: Type.String({ maxLength: 96 }),
  },
  { additionalProperties: false },
);
export const sparkyContinuationBlockSchema = Type.Enum([
  "failure_ineligible",
  "tool_interrupted",
  "answer_visible",
  "journal_not_recoverable",
  "journal_unavailable",
  "recovery_unavailable",
  "sdk_busy",
  "host_declined",
  "recovery_failed",
]);
const nativeEvent = Type.Union([
  Type.Object(
    {
      type: Type.Literal("continuationReady"),
      turnId: nativeId,
      failure: Type.Optional(
        Type.Union([
          Type.Object(
            {
              ...nativeProviderFailure,
              reason: Type.Union([
                Type.Literal("timeout"),
                Type.Literal("stall"),
                Type.Literal("stream_disconnected"),
              ]),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              ...nativeProviderFailure,
              reason: Type.Literal("overloaded"),
              status: Type.Literal(503),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              ...nativeProviderFailure,
              reason: Type.Literal("server_error"),
              status: Type.Integer({ minimum: 500, maximum: 599 }),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              ...nativeProviderFailure,
              reason: Type.Literal("http_error"),
              status: Type.Literal(400),
              diagnostic: nativeProviderDiagnostic,
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              ...nativeProviderFailure,
              reason: Type.Literal("sdk_error"),
              status: Type.Null(),
              diagnostic: nativeProviderDiagnostic,
            },
            { additionalProperties: false },
          ),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("ready"),
      retainedState: Type.Optional(Type.Literal(true)),
      reasoningSummaries: Type.Optional(Type.Literal(true)),
      streamReasoning: Type.Optional(Type.Literal(true)),
      contextTiers: Type.Optional(Type.Literal(true)),
      workspacePublication: Type.Optional(Type.Literal(true)),
      workspaceFileOpen: Type.Optional(Type.Literal(true)),
      steering: Type.Optional(Type.Literal(true)),
      finalAnswerOnly: Type.Optional(Type.Literal(true)),
      launchTiming: Type.Optional(
        Type.Object(
          {
            prepareMs: nativeSdkTimingMs,
            containerCreateMs: nativeSdkTimingMs,
            containerPidMs: nativeSdkTimingMs,
            peerAdmissionMs: nativeSdkTimingMs,
          },
          { additionalProperties: false },
        ),
      ),
      openTiming: Type.Optional(
        Type.Object(
          {
            runtimeStartMs: nativeSdkTimingMs,
            runtimeWaitMs: nativeSdkTimingMs,
            sessionMs: nativeSdkTimingMs,
            guestOpenMs: nativeSdkTimingMs,
            modelCatalogMs: Type.Optional(nativeSdkTimingMs),
            githubMcpMs: Type.Optional(nativeSdkTimingMs),
            githubToolsMs: Type.Optional(nativeSdkTimingMs),
            alternateAccountMs: Type.Optional(nativeSdkTimingMs),
            alternateAccountFailure: Type.Optional(
              Type.Union([
                Type.Literal("session"),
                Type.Literal("catalog"),
                Type.Literal("cleanup"),
                Type.Literal("timeout"),
              ]),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      prepareSdk: Type.Optional(Type.Literal(true)),
      traceSdk: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("delta"),
      turnId: nativeId,
      text: nativeText,
      sdkFirstTextMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 120_000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("reasoning"), turnId: nativeId, text: nativeText },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("answerReady"), turnId: nativeId },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("answerWorkFailed"),
      turnId: nativeId,
      reason: ProtectedProviderFailureReasonSchema,
      answerEventId: nativeId,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("narration"), turnId: nativeId, text: Type.Optional(nativeText) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("sources"),
      turnId: nativeId,
      sources: Type.Array(Type.String({ maxLength: 1536 }), { maxItems: 20 }),
      missingPages: Type.Optional(Type.Array(Type.String({ maxLength: 1536 }), { maxItems: 20 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("historyImported"), turnId: nativeId },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("historyForked"), turnId: nativeId, sdkSessionId: nativeId },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("firstMessageSaved"), turnId: nativeId, messageId: nativeId },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("compaction"),
      turnId: nativeId,
      status: Type.Union([Type.Literal("running"), Type.Literal("done")]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("sdkCompaction"),
      turnId: nativeId,
      sequence: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      atMs: profileCount,
      execution: Type.Union([Type.Literal("background"), Type.Literal("blocking")]),
      outcome: Type.Union([
        Type.Literal("running"),
        Type.Literal("completed"),
        Type.Literal("failed"),
        Type.Literal("cancelled"),
      ]),
      counts: nativeCompactionCounts,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("historyTruncated"),
      turnId: nativeId,
      eventsRemoved: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("activity"),
      turnId: nativeId,
      callId: nativeId,
      name: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" }),
      status: Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("failed")]),
      target: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      details: Type.Optional(ProtectedActivityDetailsSchema),
      browserFailure: Type.Optional(NativeBrowserFailureSchema),
      browserTiming: Type.Optional(
        Type.Object(
          {
            admit_wait_ms: profileCount,
            startup_wait_ms: Type.Optional(profileCount),
            backend_ms: Type.Optional(profileCount),
            script: Type.Optional(
              Type.Object(
                {
                  navigation_ms: profileCount,
                  sleep_ms: profileCount,
                  wait_ms: profileCount,
                  read_ms: profileCount,
                  screenshot_ms: profileCount,
                  tab_count: profileCount,
                },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      fetchOutcome: Type.Optional(ProtectedFetchOutcomeSchema),
      nativeFetchFailureCode: Type.Optional(NativeFetchFailureCodeSchema),
      toolFailure: Type.Optional(NativeSdkToolFailureSchema),
      httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
      durationMs: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      inputBytes: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      outputBytes: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      shellExitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("usage"),
      turnId: nativeId,
      inputTokens: nativeTokenCount,
      outputTokens: nativeTokenCount,
      cacheReadTokens: nativeTokenCount,
      cacheWriteTokens: nativeTokenCount,
      outputTtftMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 120_000 })),
      requestBodyBytes: Type.Optional(Type.Integer({ minimum: 0, maximum: 32 * 1024 * 1024 })),
      transport: Type.Optional(Type.Union([Type.Literal("http"), Type.Literal("websocket")])),
      websocketFallbackStartedThisCall: Type.Optional(Type.Boolean()),
      websocketFallbackAfterMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 120_000 })),
      outputLimit: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    { type: Type.Literal("modelCall"), turnId: nativeId, call: NativeSdkModelCallTimingSchema },
    { additionalProperties: false },
  ),
  sparkyGuestCloseFrame,
  Type.Object(
    {
      type: Type.Literal("steeringTaken"),
      turnId: nativeId,
      steeringId: nativeId,
      atMs: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("steeringWithdrawn"),
      turnId: nativeId,
      steeringId: nativeId,
      removed: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("steeringStop"), turnId: nativeId, accepted: Type.Boolean() },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("sdkTiming"), turnId: nativeId, report: nativeSdkTiming },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("tool"),
      turnId: nativeId,
      callId: nativeId,
      name: nativeId,
      arguments: Type.Unknown(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("workspaceFileWritten"),
      turnId: nativeId,
      callId: nativeId,
      written: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...nativeWorkspaceFileChunk,
      refusal: Type.Literal(true),
      reason: Type.Optional(
        Type.Union([
          Type.Literal("call_abandoned"),
          Type.Literal("invalid_path"),
          Type.Literal("file_missing"),
          Type.Literal("file_linked_or_not_regular"),
          Type.Literal("file_too_large"),
          Type.Literal("file_changed"),
          Type.Literal("file_unavailable"),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...nativeWorkspaceFileChunk,
      data: readFields.data,
      totalBytes: Type.Integer({ minimum: 0, maximum: MEMBER_WORKER_PUBLICATION_BYTES }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("sparkyRequest"),
      turnId: nativeId,
      requestId: nativeId,
      data: Type.String({ minLength: 1, maxLength: 4 * Math.ceil(MEMBER_WORKER_CHUNK_BYTES / 3) }),
      last: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("sparkyCancel"),
      turnId: nativeId,
      requestId: nativeId,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("seatsRequest"),
      turnId: nativeId,
      requestId: nativeId,
      method: Type.Union([Type.Literal("POST"), Type.Literal("DELETE")]),
      sessionId: Type.Optional(Type.String({ maxLength: 256 })),
      protocolVersion: Type.Optional(Type.String({ maxLength: 256 })),
      body: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("pluginLoad"),
      turnId: nativeId,
      plugin: nativeId,
      skill: Type.Optional(nativeId),
      phase: Type.Literal("requested"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("pluginLoad"),
      turnId: nativeId,
      plugin: nativeId,
      skill: Type.Optional(nativeId),
      phase: Type.Literal("settled"),
      status: Type.Union([
        Type.Literal("loaded"),
        Type.Literal("connector_failed"),
        Type.Literal("failed"),
      ]),
      loadMs: Type.Integer({ minimum: 0 }),
      connectMs: Type.Union([Type.Null(), Type.Integer({ minimum: 0 })]),
      listMs: Type.Union([Type.Null(), Type.Integer({ minimum: 0 })]),
      toolCount: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("complete"),
      stopped: Type.Optional(Type.Literal(true)),
      turnId: nativeId,
      text: nativeText,
      continuationReplyEventId: Type.Optional(nativeId),
      sdkToolExposure: Type.Optional(nativeToolExposure),
      browserPreparationFailure: Type.Optional(ProtectedBrowserPreparationFailureSchema),
      sdkTurnOrder: Type.Optional(nativeSdkTurnOrders),
      toolEvidenceTruncated: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object({ type: Type.Literal("parked"), turnId: nativeId }, { additionalProperties: false }),
  Type.Object(
    { type: Type.Literal("parkSkipped"), turnId: nativeId },
    { additionalProperties: false },
  ),
  Type.Object({ type: Type.Literal("resumeMiss") }, { additionalProperties: false }),
  Type.Object(
    {
      type: Type.Literal("journalOpenFailed"),
      phase: Type.Union([Type.Literal("create"), Type.Literal("resume")]),
      errorClass: Type.Optional(
        Type.Union([
          Type.Literal("range"),
          Type.Literal("type"),
          Type.Literal("aborted"),
          Type.Literal("error"),
          Type.Literal("non_error"),
        ]),
      ),
      rpcCode: Type.Optional(Type.Integer({ minimum: -2_147_483_647, maximum: 2_147_483_647 })),
      sdkCode: Type.Optional(
        Type.Union([
          Type.Literal("authentication"),
          Type.Literal("authorization"),
          Type.Literal("context_limit"),
          Type.Literal("policy"),
          Type.Literal("query"),
          Type.Literal("quota"),
          Type.Literal("rate_limit"),
          Type.Literal("session_limits"),
        ]),
      ),
      httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
      identityFailure: Type.Optional(ProtectedSdkIdentityFailureSchema),
      reason: NativeJournalOpenReasonSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object({ type: Type.Literal("githubToolsUnavailable") }, { additionalProperties: false }),
  Type.Object(
    {
      type: Type.Literal("githubSearchStartupTimeout"),
      ...nativeGithubSearchTimeoutSchema.properties,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("prepareFailed"),
      phase: NativeSparePreparationPhaseSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("requestFailed"),
      turnId: nativeId,
      ...nativeProviderFailure,
      replaySafe: Type.Boolean(),
      toolWorkSettled: Type.Optional(Type.Literal(true)),
      sparkyContinuationBlocked: Type.Optional(sparkyContinuationBlockSchema),
      sdkToolExposure: Type.Optional(nativeToolExposure),
      browserPreparationFailure: Type.Optional(ProtectedBrowserPreparationFailureSchema),
      sdkTurnOrder: Type.Optional(nativeSdkTurnOrders),
      toolEvidenceTruncated: Type.Optional(Type.Literal(true)),
      diagnostic: Type.Optional(nativeProviderDiagnostic),
    },
    { additionalProperties: false },
  ),
]);
export type NativeSessionEvent = Static<typeof nativeEvent>;

const nativeEventKindSchema = Type.Enum(
  nativeEvent.anyOf.map(({ properties }) => properties.type.const),
);
const nativeEventKinds = new Set<string>(nativeEventKindSchema.enum);

function rejectNativeEvent(rawFrame: unknown) {
  const kind =
    rawFrame && typeof rawFrame === "object" && "type" in rawFrame ? rawFrame.type : undefined;
  return new MemberWorkerNativeFrameFailure(
    "invalid-native-reply",
    Value.Check(nativeEventKindSchema, kind) ? { eventType: kind } : {},
  );
}

export function parseNativeSessionExchange(
  operation: Extract<MemberWorkerRequest, { op: "native.exchange" }>,
  value: unknown,
  turnId: string | null,
): { admitted: boolean; frame: NativeSessionEvent | null } {
  const { admitted, frame: rawFrame } = parseMemberWorkerResponse(
    operation,
    { admitted: Type.Boolean(), frame: Type.Unknown() },
    value,
  );
  if (
    typeof rawFrame === "object" &&
    rawFrame !== null &&
    "type" in rawFrame &&
    rawFrame.type === "sparkyGuestClose"
  ) {
    if (admitted && Value.Check(sparkyGuestCloseFrame, rawFrame)) {
      return { admitted, frame: rawFrame };
    }
    console.warn("[protected-sparky-guest-close] Invalid guest close receipt ignored.");
    return { admitted, frame: null };
  }
  if (
    admitted &&
    typeof rawFrame === "object" &&
    rawFrame !== null &&
    "type" in rawFrame &&
    typeof rawFrame.type === "string" &&
    rawFrame.type.length > 0 &&
    !nativeEventKinds.has(rawFrame.type)
  ) {
    process.stderr.write(
      `${JSON.stringify({
        event: "protected-native-session-reply",
        reason: "unknown-event-kind",
        at: new Date().toISOString(),
      })}\n`,
    );
    return { admitted, frame: null };
  }
  // Ignore additive fields, but keep the known event schema and turn binding strict.
  const frame =
    rawFrame === null || Value.Check(nativeEvent, rawFrame)
      ? rawFrame
      : Value.Clean(nativeEvent, rawFrame);
  if (frame !== null && !Value.Check(nativeEvent, frame)) {
    throw rejectNativeEvent(rawFrame);
  }
  if (
    (!admitted && (operation.frame !== null || frame !== null)) ||
    (frame &&
      rawFrame &&
      typeof rawFrame === "object" &&
      "turnId" in rawFrame &&
      !("turnId" in frame)) ||
    (frame && ("turnId" in frame ? frame.turnId !== turnId : turnId !== null)) ||
    (frame?.type === "activity" &&
      frame.nativeFetchFailureCode !== undefined &&
      (frame.name !== "web_fetch" || frame.status !== "failed")) ||
    (frame?.type === "activity" &&
      frame.shellExitCode !== undefined &&
      (frame.name !== "bash" || frame.status === "running")) ||
    (frame &&
      (frame.type === "complete" || frame.type === "requestFailed") &&
      frame.sdkTurnOrder &&
      (!frame.sdkTurnOrder.every(isNativeSdkTurnOrder) ||
        frame.sdkTurnOrder.reduce((count, order) => count + order.events.length, 0) >
          nativeSdkTurnOrderLimit ||
        (frame.sdkTurnOrder.length > 1 &&
          frame.sdkTurnOrder[0]?.events.at(-1)?.kind !== "no-final") ||
        frame.sdkTurnOrder.at(-1)?.events.at(-1)?.kind !==
          (frame.type === "complete" ? "final" : "no-final")))
  ) {
    throw rejectNativeEvent(rawFrame);
  }
  return { admitted, frame };
}

export type NativeChatWorkspace = { profileDirectory: string; chatId: string };

export type WorkspaceRequest =
  | {
      op: "workspace.open";
      memberKey: string;
      priority?: "warm" | "chat-warm";
      journalBytes?: number;
      journalFork?: true;
    }
  | {
      op: "workspace.write";
      path: string;
      transferId: string;
      offset: number;
      totalBytes: number;
      sha256: string;
      data: string;
    }
  | { op: "workspace.read"; path: string; offset: number; limit: number }
  | { op: "workspace.edit"; path: string; start: number; end: number; data: string }
  | {
      op: "workspace.execute";
      jobId: string;
      language: "bash" | "python" | "node" | "browser";
      path: string;
    }
  | {
      op: "workspace.executeLocal";
      jobId: string;
      language: "bash" | "python" | "node";
      path: string;
    }
  | { op: "workspace.status" | "workspace.cancel"; jobId: string }
  | { op: "orchestration.start"; jobId: string }
  | { op: "orchestration.exchange"; jobId: string; afterSequence: number }
  | {
      op: "native.start";
      jobId: string;
      traceSdk?: true;
      sdkCache?: string;
      journal?: { sessionId: string; leaseId: string; restore: boolean };
      chatWorkspace?: NativeChatWorkspace;
    }
  | { op: "native.claim"; jobId: string }
  | { op: "native.exchange"; jobId: string; frame: NativeSessionFrame | null }
  | MemberWorkerJournalRead
  | MemberWorkerJournalRestore
  | { op: "native.journal.manifest"; jobId: string; leaseId: string }
  | { op: "workspace.output"; jobId: string; offset: number; limit: number }
  | { op: "workspace.close" }
  | { op: "workspace.keepalive" };

export type MemberWorkerRequest =
  | HostNetworkExchange
  | {
      version: typeof MEMBER_WORKER_VERSION;
      requestId: string;
      op: "readiness";
      includeMemoryTelemetry?: true;
    }
  | {
      version: typeof MEMBER_WORKER_VERSION;
      requestId: string;
      op: "readiness.networkless" | "readiness.orchestration" | "readiness.disk";
    }
  | {
      version: typeof MEMBER_WORKER_VERSION;
      requestId: string;
      op: "readiness.native";
      includeBootGeneration?: true;
    }
  | {
      version: typeof MEMBER_WORKER_VERSION;
      requestId: string;
      op: "readiness.nativeJournal";
      includeBootGeneration?: true;
      journalRouting?: true;
    }
  | (WorkspaceRequest & {
      version: typeof MEMBER_WORKER_VERSION;
      requestId: string;
      workspaceId: string;
      expectedBootGeneration?: string;
    });

export type MemberWorkerWarmControl = {
  id: string;
  /** Read at each admission wake; false once a user Send joins the warm-up. */
  readonly background: boolean;
  noteControlWait?(milliseconds: number): void;
};

/** A caller that reports a workspace.open wait itself skips the per-refusal control line. */
export type MemberWorkerExchangeReporting = { quietWorkspaceRefusals?: true };

/** Implemented only by the fixed authenticated native transport, never an exec fallback. */
export type MemberWorkerControl = {
  supportsNetworklessExecution?: (
    assertCurrent: () => void,
    signal: AbortSignal,
  ) => Promise<boolean>;
  supportsOrchestrationProof?: (assertCurrent: () => void, signal: AbortSignal) => Promise<boolean>;
  /** Re-run control admission after warm-ups in flight changed or a Send joined one. */
  reprioritize?: (inFlightWarmups: number) => void;
  exchange: (
    request: MemberWorkerRequest,
    assertCurrent: () => void,
    signal?: AbortSignal,
    onDispatch?: () => void,
    context?: MemberWorkerWarmControl | { healthProbe: true } | { backgroundRun: true },
    reporting?: MemberWorkerExchangeReporting,
  ) => Promise<unknown>;
};

export class MemberWorkerFailure extends ProtectedError {
  constructor(
    readonly reason: string,
    readonly operation?: MemberWorkerRequest["op"],
    readonly termination?: Static<typeof ProtectedWorkerTerminationSchema>,
    readonly admissionTermination?: Static<typeof ProtectedWorkerAdmissionTerminationSchema>,
    readonly workspaceOpenDiagnostic?: string,
    publicIssue?: ProtectedError,
    readonly scratchBytes?: number,
  ) {
    super(
      publicIssue?.status ?? 503,
      publicIssue?.code ?? "script_worker_failed",
      publicIssue?.message ??
        (reason === "workspace-missing"
          ? "This run's scratch workspace is gone. Start a new run to recreate its temporary files."
          : reason === "workspace-scratch-retained"
            ? "The worker stopped this run but could not remove its temporary workspace."
            : reason === "workspace-close-unconfirmed"
              ? "The worker has not confirmed cleanup of this run's temporary workspace."
              : `Script worker: ${reason}.`),
    );
  }
}

export class MemberWorkerNativeAdmissionRefusal extends MemberWorkerFailure {
  constructor(readonly refusal: MemberWorkerFailure) {
    super(refusal.reason, "native.exchange", undefined, refusal.admissionTermination);
  }
}
class MemberWorkerRelayRefusal extends MemberWorkerFailure {}

export function memberWorkerJournalStorageFull(
  stage: "open" | "save" | "journal-limit" = "save",
): ProtectedError {
  return new ProtectedError(
    507,
    "storage_full",
    stage === "journal-limit"
      ? "This chat is too large to continue. You can still read its history. Start a new chat to continue."
      : stage === "open"
        ? "There is not enough space to open this chat. No reply was started."
        : "There is not enough space to save this reply. The previous chat history is unchanged.",
  );
}

const nativeCompleteGuardSchema = Type.Union([
  Type.Literal("first-message-pending"),
  Type.Literal("seats-output-pending"),
  Type.Literal("seats-request-pending"),
  Type.Literal("continuation-binding-mismatch"),
  Type.Literal("notification-incomplete"),
]);

export class MemberWorkerNativeFrameFailure extends MemberWorkerFailure {
  constructor(
    reason: "invalid-request" | "invalid-native-reply",
    readonly frameDetails: {
      eventType?: NativeSessionEvent["type"];
      completeGuard?: Static<typeof nativeCompleteGuardSchema>;
    } = {},
    readonly publicIssue?: ProtectedError,
  ) {
    super(reason, "native.exchange", undefined, undefined, undefined, publicIssue);
  }
}

const nativeRelayRefusalSchema = Type.Union([
  ProtectedWorkerRefusalSchema,
  Type.Literal("invalid-native-reply"),
]);
export const nativeWorkerFailureCodesSchema = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("native.exchange"),
      refusalReason: Type.Union([
        Type.Literal("invalid-request"),
        Type.Literal("invalid-native-reply"),
      ]),
      source: Type.Literal("host-frame-validation"),
      eventType: Type.Optional(nativeEventKindSchema),
      completeGuard: Type.Optional(nativeCompleteGuardSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("native.exchange"),
      refusalReason: nativeRelayRefusalSchema,
      source: Type.Literal("relay-refusal"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Union([Type.Literal("native.start"), Type.Literal("native.exchange")]),
      refusalReason: Type.Literal("execution-failed"),
      source: Type.Literal("worker-exit"),
    },
    { additionalProperties: false },
  ),
]);
export type NativeWorkerFailureCodes = Static<typeof nativeWorkerFailureCodesSchema>;

export function nativeWorkerFailureCodes(cause: unknown): NativeWorkerFailureCodes | undefined {
  const primary = cause instanceof MemberWorkerRetirementError ? cause.primary : cause;
  const error = primary instanceof MemberWorkerNativeAdmissionRefusal ? primary.refusal : primary;
  if (!(error instanceof MemberWorkerFailure)) {
    return undefined;
  }
  const operation = error.operation;
  if (
    error.reason === "execution-failed" &&
    ((operation === "native.start" && error.termination) ||
      (operation === "native.exchange" &&
        error.admissionTermination?.stage === "early-exit" &&
        (error.admissionTermination.exitCode !== undefined ||
          error.admissionTermination.signal !== undefined)))
  ) {
    return { operation, refusalReason: error.reason, source: "worker-exit" };
  }
  if (operation !== "native.exchange") {
    return undefined;
  }
  const refusalReason = error.reason;
  if (
    error instanceof MemberWorkerNativeFrameFailure &&
    (refusalReason === "invalid-request" || refusalReason === "invalid-native-reply")
  ) {
    return {
      operation,
      refusalReason,
      source: "host-frame-validation",
      ...(error.frameDetails.eventType && { eventType: error.frameDetails.eventType }),
      ...(error.frameDetails.completeGuard && { completeGuard: error.frameDetails.completeGuard }),
    };
  }
  if (
    error instanceof MemberWorkerRelayRefusal &&
    Value.Check(nativeRelayRefusalSchema, refusalReason)
  ) {
    return { operation, refusalReason, source: "relay-refusal" };
  }
  return undefined;
}

export class MemberWorkerAdmissionFailure extends Error {
  constructor(
    readonly phase: "native-readiness",
    cause: unknown,
  ) {
    super("Private worker admission failed.", { cause });
  }
}

export class MemberWorkerConnectionLost extends Error {
  operation?: MemberWorkerRequest["op"];
}

export class MemberWorkerNativeAdmissionDisconnected extends MemberWorkerConnectionLost {}

export class MemberWorkerNativeExchangeFailure extends ProtectedError {
  constructor(
    readonly exchangeReason: Static<typeof NativeExchangeFailureReasonSchema>,
    issue: ProtectedError,
    readonly evidence?: {
      identityKind?: "network" | "timeout" | "http";
      httpStatus?: number;
    },
  ) {
    super(issue.status, issue.code, issue.message);
  }
}

export class MemberWorkerTransportFailure extends ProtectedError {
  constructor(
    readonly operation: MemberWorkerRequest["op"],
    readonly transportReason: Static<typeof WorkerStartupTransportReasonSchema>,
    message: string,
  ) {
    super(503, "script_transport_unavailable", message);
  }
}

export class MemberWorkerControlTimeout extends Error {
  operation?: MemberWorkerRequest["op"];

  constructor(readonly controlPhase: Static<typeof WorkerStartupControlPhaseSchema>) {
    super(
      `The script worker ${
        {
          connect: "connection",
          write: "request write",
          reply: "response",
          admission: "admission",
        }[controlPhase]
      } timed out.`,
    );
  }
}
export class MemberWorkerNativeAdmissionTimeout extends MemberWorkerControlTimeout {}

export class MemberWorkerRetirementError extends AggregateError {
  constructor(
    readonly primary: unknown,
    settlementError: unknown,
  ) {
    super([primary, settlementError], "Native session retirement was not confirmed.", {
      cause: settlementError,
    });
  }
}

export function nativeWorkerStartFailure(
  cause: unknown,
  telemetry?: { step?: WorkerStartupOperation },
): ProtectedWorkerStartFailure | undefined {
  const error = cause instanceof MemberWorkerRetirementError ? cause.primary : cause;
  if (
    error instanceof MemberWorkerFailure &&
    error.operation === "workspace.open" &&
    (error.reason === "capacity" || error.reason === "storage-full")
  ) {
    return {
      operation: error.operation,
      refusalReason: error.reason,
      errorClass: "worker_refusal",
      ...(error.workspaceOpenDiagnostic !== undefined && {
        workspaceOpenDiagnostic: error.workspaceOpenDiagnostic,
      }),
    };
  }
  if (
    error instanceof MemberWorkerFailure &&
    error.operation === "workspace.open" &&
    error.reason === "workspace-open-failed" &&
    error.workspaceOpenDiagnostic !== undefined
  ) {
    return {
      operation: error.operation,
      refusalReason: error.reason,
      errorClass: "worker_refusal",
      workspaceOpenDiagnostic: error.workspaceOpenDiagnostic,
    };
  }
  // Only the original startup failures override the public turn error.
  if (
    !telemetry &&
    !(error instanceof MemberWorkerNativeAdmissionTimeout) &&
    !(error instanceof MemberWorkerNativeAdmissionDisconnected) &&
    !(error instanceof MemberWorkerNativeAdmissionRefusal) &&
    !(
      (error instanceof MemberWorkerFailure || error instanceof MemberWorkerConnectionLost) &&
      error.operation === "native.start"
    )
  ) {
    return undefined;
  }
  if (
    error instanceof MemberWorkerFailure &&
    error.operation === "workspace.close" &&
    Value.Check(WorkerWorkspaceCloseRefusalSchema, error.reason)
  ) {
    return {
      operation: error.operation,
      refusalReason: error.reason,
      errorClass: "worker_refusal",
    };
  }
  const step = telemetry?.step;
  const reportedOperation =
    error instanceof MemberWorkerFailure ||
    error instanceof MemberWorkerConnectionLost ||
    error instanceof MemberWorkerControlTimeout ||
    error instanceof MemberWorkerTransportFailure
      ? error.operation
      : undefined;
  const operation =
    error instanceof MemberWorkerNativeAdmissionTimeout ||
    error instanceof MemberWorkerNativeAdmissionDisconnected ||
    error instanceof MemberWorkerNativeAdmissionRefusal
      ? "native.exchange"
      : (reportedOperation !== "native.exchange" || telemetry !== undefined) &&
          Value.Check(WorkerStartupOperationSchema, reportedOperation)
        ? reportedOperation
        : step;
  if (!operation) {
    return undefined;
  }
  if (operation === "native.exchange" && error instanceof MemberWorkerNativeExchangeFailure) {
    return {
      operation,
      refusalReason: error.exchangeReason,
      errorClass: "native_exchange_failed",
      ...error.evidence,
    };
  }
  if (error instanceof MemberWorkerTransportFailure) {
    return { operation, refusalReason: error.transportReason, errorClass: "transport_refusal" };
  }
  if (error instanceof MemberWorkerControlTimeout) {
    return {
      operation,
      refusalReason: "control-timeout",
      errorClass: "control_timeout",
      controlPhase: error.controlPhase,
    };
  }
  if (error instanceof MemberWorkerConnectionLost) {
    return {
      operation,
      refusalReason: "connection-lost",
      errorClass: "control_disconnected",
    };
  }
  if (error instanceof MemberWorkerNativeAdmissionRefusal) {
    if (error.admissionTermination) {
      return {
        operation: "native.exchange",
        refusalReason: "execution-failed",
        errorClass: "worker_admission_failed",
        ...error.admissionTermination,
      };
    }
  } else if (error instanceof MemberWorkerFailure && error.operation === "native.start") {
    if (error.termination) {
      return {
        operation: error.operation,
        refusalReason: "execution-failed",
        ...error.termination,
      };
    }
  }
  if (
    error instanceof MemberWorkerFailure &&
    Value.Check(ProtectedWorkerRefusalSchema, error.reason)
  ) {
    return { operation, refusalReason: error.reason, errorClass: "worker_refusal" };
  }
  if (operation === "native.exchange") {
    return {
      operation,
      refusalReason:
        error instanceof MemberWorkerFailure && error.reason === "invalid-native-reply"
          ? "invalid-native-reply"
          : error instanceof Error && error.name === "AbortError"
            ? "operation-cancelled"
            : error instanceof Error && error.name === "TimeoutError"
              ? "exchange-deadline"
              : "exchange-exception",
      errorClass: "native_exchange_failed",
    };
  }
  return telemetry
    ? { operation, refusalReason: "unknown", errorClass: "unclassified" }
    : undefined;
}

export function workerStartupOperation(
  has: (
    mark:
      | "nativeReadinessStarted"
      | "nativeReadinessReady"
      | "nativeWorkspaceReady"
      | "nativeStartAccepted"
      | "nativeJournalRestoreStarted"
      | "nativeJournalRestoreSettled"
      | "nativeSdkReady",
  ) => boolean,
): WorkerStartupOperation | undefined {
  if (!has("nativeReadinessStarted") || has("nativeSdkReady")) {
    return undefined;
  }
  if (has("nativeJournalRestoreStarted") && !has("nativeJournalRestoreSettled")) {
    return "native.journal.restore";
  }
  return has("nativeStartAccepted")
    ? "native.exchange"
    : has("nativeWorkspaceReady")
      ? "native.start"
      : has("nativeReadinessReady")
        ? "workspace.open"
        : "readiness.native";
}

export type MemberWorkerAdmissionCode =
  | "unknown"
  | "script_unavailable"
  | "script_transport_unavailable"
  | "invalid-request"
  | "capacity"
  | "not-found"
  | "conflict"
  | "not-ready"
  | "filesystem-unavailable"
  | "execution-failed"
  | "internal-error";

export function memberWorkerAdmissionCode(error: unknown): MemberWorkerAdmissionCode {
  if (error instanceof MemberWorkerFailure) {
    switch (error.reason) {
      case "invalid-request":
      case "capacity":
      case "not-found":
      case "conflict":
      case "not-ready":
      case "filesystem-unavailable":
      case "execution-failed":
      case "internal-error":
        return error.reason;
    }
  }
  if (error instanceof ProtectedError) {
    switch (error.code) {
      case "script_unavailable":
      case "script_transport_unavailable":
        return error.code;
    }
  }
  return "unknown";
}

/** Names an unmapped failure by kind only; messages can carry private member data. */
export function memberWorkerErrorKind(error: unknown): string {
  if (error instanceof MemberWorkerConnectionLost) {
    return error.operation ? `connection-lost (${error.operation})` : "connection-lost";
  }
  if (error instanceof ProtectedError) {
    return error.code;
  }
  if (error instanceof Error) {
    if (error.name === "AbortError") {
      return "aborted";
    }
    if (error.name === "TimeoutError") {
      return "timeout";
    }
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    if (code && /^E[A-Z0-9_]{1,31}$/.test(code)) {
      return code;
    }
    const name = /^[A-Za-z][\w.-]{0,63}$/.test(error.name) ? error.name : "Error";
    // The first frame names the throw site; source paths and lines carry no member data.
    const site = /\(?(?:file:\/\/)?[^\s()]*[\\/]([\w.-]+\.[cm]?[jt]s):(\d+):\d+\)?$/m.exec(
      error.stack?.split("\n").find((line) => line.trimStart().startsWith("at ")) ?? "",
    );
    return site ? `${name}@${site[1]}:${site[2]}` : name;
  }
  return error === undefined ? "undefined" : error === null ? "null" : typeof error;
}

export function decodeMemberWorkerChunk(data: string, maximum: number) {
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maximum || bytes.toString("base64") !== data) {
    throw new Error("The script worker returned invalid bytes.");
  }
  return bytes;
}

export function parseMemberWorkerResponse<T extends TProperties>(
  operation: MemberWorkerRequest,
  fields: T,
  value: unknown,
): Static<TObject<T>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (operation.op === "native.exchange") {
      throw new MemberWorkerNativeFrameFailure("invalid-native-reply");
    }
    throw new Error("The script worker returned an invalid response.");
  }
  const envelope = Type.Object(
    {
      version: Type.Literal(MEMBER_WORKER_VERSION),
      requestId: Type.Literal(operation.requestId),
      op: Type.Literal(operation.op),
      ...("workspaceId" in operation ? { workspaceId: Type.Literal(operation.workspaceId) } : {}),
      ...("jobId" in operation ? { jobId: Type.Literal(operation.jobId) } : {}),
      ...(operation.op === "network.exchange"
        ? {
            channelId: Type.Literal(operation.channelId),
            networkVersion: Type.Literal(operation.networkVersion),
          }
        : {}),
    },
    { additionalProperties: true },
  );
  if (!Value.Check(envelope, value)) {
    if (operation.op === "native.exchange") {
      throw new MemberWorkerNativeFrameFailure("invalid-native-reply");
    }
    throw new Error("The script worker response did not match the request.");
  }
  const result = Object.fromEntries(
    Object.entries(value).filter(([name]) => !Object.hasOwn(envelope.properties, name)),
  );
  if ("error" in result) {
    const storageFullAllowed =
      operation.op === "native.journal.manifest" ||
      operation.op === "native.journal.restore" ||
      operation.op === "native.exchange" ||
      (operation.op === "workspace.open" && operation.journalBytes !== undefined);
    if (
      (result.error === "workspace-open-failed" && operation.op !== "workspace.open") ||
      (result.error === "storage-full" && !storageFullAllowed) ||
      !Value.Check(
        Type.Object(
          {
            error: Type.Union([
              ProtectedWorkerRefusalSchema,
              ...(operation.op === "native.exchange" ? [Type.Literal("invalid-native-reply")] : []),
              ...(operation.op === "workspace.close" ? [WorkerWorkspaceCloseRefusalSchema] : []),
            ]),
            ...(operation.op === "native.start" &&
              result.error === "execution-failed" && {
                termination: Type.Optional(ProtectedWorkerTerminationSchema),
              }),
            ...(operation.op === "native.exchange" &&
              operation.frame === null &&
              result.error === "execution-failed" && {
                admissionTermination: Type.Optional(ProtectedWorkerAdmissionTerminationSchema),
              }),
            ...(result.error === "workspace-open-failed" && {
              workspaceOpenDiagnostic: WorkspaceOpenDiagnosticSchema,
            }),
            ...(operation.op === "workspace.open" &&
              result.error === "capacity" && {
                workspaceOpenDiagnostic: Type.Optional(WorkspaceOpenCapacitySchema),
              }),
            ...(operation.op === "workspace.open" &&
              result.error === "storage-full" && {
                workspaceOpenDiagnostic: Type.Union([
                  Type.Literal("admission:scratch-reserve"),
                  Type.Literal("admission:journal-limit"),
                ]),
                scratchBytes: memberWorkerScratchBytes,
              }),
          },
          { additionalProperties: false },
        ),
        result,
      )
    ) {
      if (operation.op === "native.exchange") {
        throw new MemberWorkerNativeFrameFailure("invalid-native-reply");
      }
      throw new Error("The script worker returned an invalid error.");
    }
    const termination = Value.Check(ProtectedWorkerTerminationSchema, result.termination)
      ? result.termination
      : undefined;
    const admissionTermination = Value.Check(
      ProtectedWorkerAdmissionTerminationSchema,
      result.admissionTermination,
    )
      ? result.admissionTermination
      : undefined;
    throw new MemberWorkerRelayRefusal(
      result.error,
      operation.op,
      termination,
      admissionTermination,
      typeof result.workspaceOpenDiagnostic === "string"
        ? result.workspaceOpenDiagnostic
        : undefined,
      result.error === "storage-full"
        ? memberWorkerJournalStorageFull(
            result.workspaceOpenDiagnostic === "admission:journal-limit"
              ? "journal-limit"
              : operation.op === "workspace.open" || operation.op === "native.journal.restore"
                ? "open"
                : "save",
          )
        : undefined,
      typeof result.scratchBytes === "number" ? result.scratchBytes : undefined,
    );
  }
  if (!Value.Check(Type.Object(fields, { additionalProperties: false }), result)) {
    if (operation.op === "native.exchange") {
      throw new MemberWorkerNativeFrameFailure("invalid-native-reply");
    }
    throw new Error("The script worker returned an invalid operation result.");
  }
  return result;
}

export function parseMemberWorkerJournalRead(
  request: Extract<MemberWorkerRequest, { op: "native.journal.read" }>,
  response: unknown,
) {
  const { offset, limit } = request;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset % MEMBER_WORKER_CHUNK_BYTES !== 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MEMBER_WORKER_CHUNK_BYTES
  ) {
    throw new Error("The SDK journal read was outside its admitted chunk range.");
  }
  const { data, totalBytes, eof } = parseMemberWorkerResponse(
    request,
    {
      ...readFields,
      totalBytes: Type.Integer({ minimum: 1, maximum: MEMBER_WORKER_MAX_JOURNAL_BYTES }),
    },
    response,
  );
  const expected = Math.min(MEMBER_WORKER_CHUNK_BYTES, totalBytes - offset);
  if (expected < 1 || expected > limit || eof !== (offset + expected === totalBytes)) {
    throw new Error("The SDK journal read returned an invalid extent.");
  }
  const bytes = decodeMemberWorkerChunk(data, expected);
  if (bytes.length !== expected) {
    throw new Error("The SDK journal read returned an incomplete chunk.");
  }
  return { data: bytes, totalBytes, eof };
}
