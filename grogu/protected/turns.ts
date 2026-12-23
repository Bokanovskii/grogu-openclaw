import type {
  ProtectedModel,
  ProtectedMessage,
  ProtectedActivity,
  ProtectedTurnEvent,
  ProtectedTurnProgressEvent,
  ProtectedTurnRequest,
  ProtectedFileReference,
  ProtectedAttachment,
} from "@openclaw/gateway-protocol/protected";
import type { ProtectedProviderFailure } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import type {
  ProtectedSdkIdentityFailure,
  ProtectedTurnIssue,
  ProtectedWorkerStartFailure,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import type { TerminalModelRequestMetadata } from "../../src/agents/model-request-telemetry.js";
import type { HostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import type { SessionEntry } from "../../src/config/sessions/types.js";
import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import type { ResearchMemberBinding } from "../plugins/research-topics/ledger.js";
import type { ProtectedAgentDefinition } from "./agents.js";
import type { PreparedAttachment } from "./attachments.js";
import type {
  AutomationCompleteBindings,
  AutomationsChatBindings,
} from "./automations-chat/contract.js";
import type { StorageFiles } from "./capacity.js";
import type { createProtectedChats } from "./chats.js";
import type { AlcoveFileBindings } from "./files/contract.js";
import type { MainConnectorBindings } from "./main-connector-tools/contract.js";
import type {
  NativeChatWorkspace,
  NativeSessionCredential,
  NativeSettledTurnSelection,
} from "./member-worker-contract.js";
import type { ProtectedCopilotModel } from "./models.js";
import type { createNativeProtectedTurns } from "./native-turn-runner.js";
import type { OwnerRouteRule } from "./owner-route-counts.js";
import type { ModelAttemptEvent, ModelRequestEvent } from "./telemetry-contract.js";
import type { Source, Widget } from "./tool-events.js";
import type { RetainedSdkFailure } from "./turn-diagnostics.js";
import type { ProtectedTurnTimer } from "./turn-timing.js";
/** Output-limit stops are counted per provider attempt; earlier rows lack them. */
export type ProtectedModelRequestRecord = TerminalModelRequestMetadata & {
  outputLimitStops?: number;
};
export type ModelRequestTraceLink = Pick<
  ModelRequestEvent["facts"],
  "attempt_id" | "observation" | "wire_link" | "failure_kind"
>;
export type ModelRequestObservation = Omit<ProtectedModelRequestRecord, "requestId"> & {
  requestId: string | null;
};

export type TurnInput = {
  text: string;
  timeZone?: string;
  account?: "server";
  accountGrantId?: string;
  requestId?: string;
  attachments?: PreparedAttachment[];
  provider: ProtectedModel["provider"];
  model: string;
  credential?: { accessToken: string; expiresAt?: number };
  thinking?: ProtectedTurnRequest["thinking"];
  contextSize?: number;
  copilotModel?: ProtectedCopilotModel;
  fallback?: {
    accountGrantId?: string;
    provider: ProtectedModel["provider"];
    model: string;
    credential?: { accessToken: string; expiresAt?: number };
    thinking?: ProtectedTurnRequest["thinking"];
    contextSize?: number;
    copilotModel?: ProtectedCopilotModel;
    assertCurrent?: () => void;
    revalidate?: () => Promise<void>;
  };
};

type PrepareMainSdkTurn = ReturnType<typeof createProtectedChats>["prepareSdkJournalTurn"];

export type ProtectedTurn = {
  id: string;
  runId: string;
  profileId: string;
  /** Set by authenticated owner-chat admission, never by model arguments. */
  seatsAeroEligible?: true;
  loadedPlugins?: readonly { plugin: string; skill: string }[];
  captureSeatsAeroFlightProof?(
    callId: string,
    result: import("./seats-aero-mcp.js").SeatsAeroFlightProof,
  ): void;
  countOwnerRoute?: (rule: OwnerRouteRule) => void;
  ownerEmbeddedRule?: OwnerRouteRule;
  nativeHistory?: readonly ProtectedMessage[];
  priorAutomationProposal?: ProtectedMessage["automationProposal"];
  preloadSkill?: "automations";
  nativeOwner?: true;
  nativeChatWorkspace?: NativeChatWorkspace;
  holdNativeChatWorkspace?: () => { release(): Promise<void> };
  nativeWarmBindings?: (githubToolsAccountId?: string) => {
    binding: string;
  };
  recordWarmWorkerFailure?: (failure: ProtectedWorkerStartFailure) => void;
  prepareNativeGithubTools?: () => Promise<
    | {
        github: NativeSessionCredential;
        authProfileId?: string;
        assertCurrent(): void;
      }
    | undefined
  >;
  traceNativeSdk?: true;
  assertNativePrimaryAccount?: () => void;
  prepareNativeFallback?: (
    signal: AbortSignal,
    failure?: Pick<ProtectedProviderFailure, "reason"> & { status: number | null },
    continueFromJournal?: boolean,
  ) => Promise<TurnInput["fallback"]>;
  useCachedNativeFallback?: () => boolean;
  nativeFallbackSelected?: (marker: NonNullable<ProtectedMessage["modelFallback"]>) => void;
  /** Owner connector reads for native chats; never set for isolated automations. */
  nativeConnectors?: MainConnectorBindings;
  readAdminTelemetry?: (
    sql: string,
    signal?: AbortSignal,
  ) => Promise<{ failed: boolean; text: string }>;
  prepareMainJournal?: {
    generation: string | null;
    /** Committed generation an interrupted automation run resumes from, without a new message. */
    resumeGeneration?: string;
    prepare(
      fence: Pick<
        Parameters<PrepareMainSdkTurn>[0],
        "worker" | "readWorkerFence" | "restoredLease" | "preparedLeaseId"
      >,
      resumedFirstGeneration?: string,
    ): Promise<
      Omit<Awaited<ReturnType<PrepareMainSdkTurn>>, "interruptedToolCalls"> & {
        /** Owner-decided outcomes of calls the interrupted attempt left without a result. */
        resumeContext?: string;
      }
    >;
    onFirstMessage?(): Promise<void>;
  };
  mainCreationIntents?: () => readonly import("../../packages/gateway-protocol/src/protected-conversations.js").ProtectedAutomationStartRequest[];
  ownerTestSessionHash?: string;
  ownerCopilot?: {
    testGrantId?: string;
    scheduled?: true;
    history: readonly ProtectedMessage[];
    revalidateAccount?: () => Promise<void>;
  };
  automationContextAccess?: "isolated" | "member";
  automationTrigger?: "scheduled" | "manual";
  target: {
    agentId: string;
    sessionKey: string;
    storePath: string;
    nativeSessionId: string;
    lifecycleRevision: string | null;
  };
  input: TurnInput;
  availableAttachments?: readonly ProtectedAttachment[];
  automationChat?: AutomationsChatBindings;
  automationState?: import("./automations-chat/automation-state.js").AutomationStateBinding;
  researchTopics?: ResearchMemberBinding;
  replyContextText?: string;
  mainAutomationLedgerPosts?: ReturnType<
    typeof import("./automation-notification-text.js").selectMainAutomationLedgerPosts
  >;
  /** Server-bound to this scheduled adaptive run; only successful settlement can use its proposal. */
  proposeNextCheck?: (delayMs: number) => void;
  decideNotification?: (notify: boolean) => void;
  /** Required settlement by default; recovery also guards optional notification effects. */
  pendingAutomationReply?: (
    scope?: "recovery",
  ) => NativeSettledTurnSelection["automationReply"] | "post_unconfirmed";
  /** Server-bound to this run's automation; present only when its definition has `doneWhen`. */
  completeAutomation?: AutomationCompleteBindings["completeAutomation"];
  /**
   * Server-derived: a fresh, empty browser with no profile or member data. Never set for
   * follow-ups in stored run chats or shared views.
   */
  browserAccess?: "fresh";
  ownerChatBrowser?: true;
  agent: Readonly<ProtectedAgentDefinition>;
  sessionAccess: HostSessionAccess;
  sessionEntry?: SessionEntry;
  files: AuthorizedUserFiles;
  memoryFiles?: StorageFiles;
  fileActions?: AlcoveFileBindings;
  file?: (file: ProtectedFileReference) => Promise<void>;
  retainWidget?: (widget: Widget) => Promise<void>;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
  streamAuthority?: { pendingValidation(): Promise<void> | undefined };
  markTiming: (
    phase: "providerRequestStartMs" | "firstProviderOutputMs",
    modelOutputAttempt?: number,
  ) => void;
  markStep: ProtectedTurnTimer["at"];
  noteNativeSessionOpened?: ProtectedTurnTimer["nativeSessionOpened"];
  noteTiming?: ProtectedTurnTimer["note"];
  noteNativeSdkTiming?: ProtectedTurnTimer["nativeSdk"];
  modelCallTiming?: ProtectedTurnTimer["modelCall"];
  noteNativeToolExposure?: ProtectedTurnTimer["nativeToolExposure"];
  noteNativeSdkTurnOrder?: ProtectedTurnTimer["nativeSdkTurnOrder"];
  noteNativeSparkyRequestTools?: ProtectedTurnTimer["nativeSparkyRequestTools"];
  noteReplyRepeat?: ProtectedTurnTimer["noteReplyRepeat"];
  noteSparkyRequestOutcome?: ProtectedTurnTimer["noteSparkyRequestOutcome"];
  noteSparkyGuestClose?: ProtectedTurnTimer["noteSparkyGuestClose"];
  noteSparkyWatchdog?: ProtectedTurnTimer["noteSparkyWatchdog"];
  /** Reports one finished tool call of the turn. */
  toolTiming: (kind: ProtectedActivity["kind"], durationMs: number) => void;
  toolCalls?: import("./turn-timing.js").ProtectedTurnTimer["toolCalls"];
  scriptEvidence?: Pick<
    import("./turn-timing.js").ProtectedTurnTimer["scripts"],
    "offered" | "tool"
  >;
  usage: (tokens: number | null) => void;
  answeringModel?: (
    model: { provider: ProtectedModel["provider"]; id: string; accountGrantId?: string },
    fallbackReason?: string,
  ) => void;
  modelSelected?: (provider: string, model: string) => void;
  modelAttempt?: (attempt: {
    id: string;
    number: number | null;
    kind: ModelAttemptEvent["facts"]["kind"];
    provider: string;
    model: string;
    skipReason?: "cached_outage" | "fallback_not_started";
    outcome?: NonNullable<ModelAttemptEvent["facts"]["outcome"]>;
    issue?: ProtectedTurnIssue;
  }) => void;
  modelRequest: (
    record: ProtectedModelRequestRecord,
    accountGrantId?: string,
    issue?: ProtectedTurnIssue,
    trace?: ModelRequestTraceLink,
  ) => void;
  modelRequestObservation?: (record: ModelRequestObservation, trace: ModelRequestTraceLink) => void;
  nativeErrorDiagnostic?: (message: string) => void;
  noteWebSearchUnavailable?: () => void;
  noteBrowserPreparationFailure?: (
    failure: import("../../packages/gateway-protocol/src/protected-turn-diagnostics.js").ProtectedBrowserPreparationFailure,
  ) => void;
  noteGithubSearchStartupTimeout?: ProtectedTurnTimer["noteGithubSearchStartupTimeout"];
  noteSdkIdentityFailure?: (failure: ProtectedSdkIdentityFailure) => void;
  /** Present for automation runs, which save their state with each checkpoint and the reply. */
  runCheckpoint?: {
    /**
     * Captures run state synchronously; the result encrypts it for one journal generation.
     * `final` marks the record saved with the reply, from which a stopped run finishes.
     */
    capture(final?: true): (generation: string) => string;
    failed(reason: string, code?: string): void;
  };
  nativeTurnFailure?: (
    issue: ProtectedTurnIssue,
    failure?: ProtectedProviderFailure,
    sdkFailure?: RetainedSdkFailure,
  ) => void;
  toolFailure?: (
    toolName: string,
    httpStatus?: number,
    browserFailure?: import("../../packages/gateway-protocol/src/protected-turn-diagnostics.js").ProtectedBrowserFailureEvidence,
    failureReason?: import("../../packages/gateway-protocol/src/protected-turn-diagnostics.js").ProtectedToolFailureEvidence["reason"],
    fetchFailure?: import("../../src/state/protected-tool-telemetry.js").ProtectedToolCall["nativeFetchFailureCode"],
  ) => void;
  hasCappedDelegatedModel?: () => boolean;
  checkDelegatedModel?: (
    grantId: string,
    estimatedNewInput: number,
    observedTotalInput?: number,
  ) => void;
  reasoningLength: (length: number) => void;
  delta: (text: string) => Promise<void>;
  resetAnswer?: () => void;
  reasoning: (text: string) => Promise<void>;
  activity: (item: ProtectedActivity) => Promise<void>;
  sources: (sources: Source[]) => Promise<void>;
  widget: (widget: Widget) => Promise<void>;
  widgetDraft: (draft: Extract<ProtectedTurnEvent, { type: "widget-draft" }>) => Promise<void>;
  /** Present only for clients that negotiated the provider-load status events. */
  progress?: (event: ProtectedTurnProgressEvent) => void;
};

type NativeTurns = ReturnType<typeof createNativeProtectedTurns>;
export type ProtectedTurns = Pick<NativeTurns, "models" | "run"> &
  Partial<Omit<NativeTurns, "models" | "run" | "steer">> & {
    steer(input: {
      id: string;
      steeringId: string;
      text: string;
      replyContextText?: string;
      signal: AbortSignal;
      assertCurrent: () => void;
      onSettled: () => void;
      isCurrent: () => boolean;
    }): Promise<{ queued: boolean }>;
  };

export type { ProtectedModel };
