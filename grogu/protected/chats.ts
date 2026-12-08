import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ProtectedActivitySchema,
  ProtectedAnsweringModelSchema,
  ProtectedModelFallbackReasonSchema,
  ProtectedFileReferenceSchema,
  ProtectedMessageSchema,
  type ProtectedChat,
  type ProtectedChatSummary,
  type ProtectedActivity,
  type ProtectedMessage,
  type ProtectedChatResponse,
  type ProtectedFileReference,
} from "@openclaw/gateway-protocol/protected";
import {
  isProtectedAuthoringDraft,
  type ProtectedAuthoringDraft,
} from "@openclaw/gateway-protocol/protected-authoring";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Value } from "typebox/value";
import { iterateSessionContextEntries } from "../../packages/agent-core/src/harness/session/session.js";
import { isSyntheticMissingToolResult } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import {
  ProtectedAutomationAlertSchema,
  ProtectedAutomationReplyContextSchema,
  ProtectedAutomationCreationReceiptSchema,
  ProtectedAutomationProposalSchema,
  isProtectedAutomationReplyRequest,
  isProtectedAutomationStartRequest,
  type ProtectedAutomationAlert,
  type ProtectedAutomationReplyContext,
  type ProtectedAutomationReplyRequest,
  type ProtectedAutomationStartRequest,
  type ProtectedAutomationCreationReceipt,
  type ProtectedAutomationProposal,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import { classifyFailoverReason } from "../../src/agents/failover/classify.js";
import { FailoverError } from "../../src/agents/failover/error.js";
import type { TerminalModelRequestMetadata } from "../../src/agents/model-request-telemetry.js";
import {
  chargeTranscriptWrite,
  hasTranscriptWriteBudget,
} from "../../src/agents/sessions/transcript-write-budget.js";
import { retireTransientSubagentRun } from "../../src/agents/subagents/registry/subagent-registry-transient-recovery.js";
import { derivePromptTokens, makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import { formatSqliteSessionFileMarker } from "../../src/config/sessions/legacy-sqlite-marker.js";
import {
  createSessionEntryWithTranscript,
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  patchSessionEntryCore,
  persistSessionTranscriptTurn,
} from "../../src/config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../../src/config/sessions/session-accessor.sqlite-entry.js";
import {
  buildForkedChildTranscriptEvents,
  resolveParentForkSourceTranscript,
} from "../../src/config/sessions/session-accessor.sqlite-parent-fork.js";
import { canonicalizeTranscriptEventMedia } from "../../src/config/sessions/session-accessor.sqlite-transcript-store.js";
import { isIndexedSessionEntry } from "../../src/config/sessions/session-entry-codec.js";
import { sessionCreatorProfileId } from "../../src/config/sessions/session-entry-provenance.js";
import {
  readSessionEntrySummariesInWorker,
  withSessionEntriesFromStoreInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../../src/config/sessions/session-entry-read-runtime.js";
import { readDurableTranscriptPrefix } from "../../src/config/sessions/session-transcript-events.js";
import { readTranscriptStatsAsync } from "../../src/config/sessions/session-transcript-stats.js";
import { readSessionTranscriptWatermarkAsync } from "../../src/config/sessions/session-transcript-watermark.js";
import { readSessionTransientLifetime } from "../../src/config/sessions/session-transient-lifetime.js";
import { recoverTransientSessionEntries } from "../../src/config/sessions/session-transient-recovery.js";
import { createSessionTranscriptHeader } from "../../src/config/sessions/transcript-header.js";
import {
  appendExactAssistantMessageToSessionTranscript,
  type SessionTranscriptAssistantMessage,
} from "../../src/config/sessions/transcript.js";
import type { InternalSessionEntry, SessionEntry } from "../../src/config/sessions/types.js";
import {
  aggregateSessionTranscriptUsage,
  createSessionTranscriptUsageAccumulator,
} from "../../src/gateway/session-transcript-derived-readers.js";
import {
  createAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import {
  runExclusiveSessionLifecycle,
  runExclusiveSessionLifecycleMutation,
} from "../../src/sessions/session-lifecycle-admission.js";
import { createUserTurnTranscriptRecorder } from "../../src/sessions/user-turn-transcript.js";
import { escapeMarkdownText } from "../../src/shared/text/escape-markdown.js";
import { stripMarkdown } from "../../src/shared/text/strip-markdown.js";
import {
  isTranscriptOnlyOpenClawAssistantMessage,
  OPENCLAW_DELIVERY_MIRROR_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../../src/shared/transcript-only-openclaw-assistant.js";
import type { ProtectedAutomationLifecycleWrite } from "../../src/state/protected-automation-lifecycle.types.js";
import type { ProtectedChatSharePin } from "../../src/state/protected-chat-share-view.js";
import type { ProtectedAgentCatalog } from "./agents.js";
import {
  attachmentPath,
  protectedAttachmentPolicy,
  protectedSavedAttachments,
  protectedUserMessage,
  readSavedAttachmentImage,
  type PreparedAttachment,
} from "./attachments.js";
import {
  extractAutomationNotice,
  protectedUserModelText,
  type MainAutomationPostSelection,
  type MainAutomationPosts,
} from "./automation-notification-text.js";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./automations-chat/contract.js";
import type {
  createProtectedChatDisclosures,
  ProtectedChatWriteAdmission,
} from "./chat-disclosures.js";
import { removeChatFilesDirectory } from "./chat-files.js";
import {
  protectedChatSessionStore,
  validProtectedChatId as validId,
} from "./chat-session-store.js";
import { ProtectedError, publicError, unavailable } from "./errors.js";
import type { ProtectedScriptBroker } from "./member-scripts.js";
import type {
  NativeHistoryToolRequest,
  NativeSessionCredential,
} from "./member-worker-contract.js";
import type { NativeSparkyRoute } from "./member-worker-native-sparky.js";
import {
  createSdkJournalProjectionCache,
  isHiddenSdkJournalOperation,
  projectSdkJournal,
  type SdkJournalImportedMessage,
  type SdkJournalImportedToolEvent,
  sdkJournalTailBoundary,
  verifySdkJournalAppend,
  verifySdkJournalImport,
} from "./sdk-journal-projection.js";
import {
  assertSdkJournalPublication,
  type SdkJournalGeneration,
  type SdkJournalLease,
  type StoredSdkJournal,
} from "./sdk-journal-snapshot.js";
import {
  openCommittedSdkJournal,
  publishSdkJournalSnapshot,
  readCommittedSdkJournalImage,
  readCommittedSdkJournalRecords,
  retireSdkJournalGeneration,
} from "./sdk-journal-storage.js";
import { runProtectedSharing } from "./sharing-store.js";
import { composeSideReturnText } from "./side-return.js";
import {
  activityToolName,
  applyActivityDurations,
  createWidgetChain,
  mergeActivityDetail,
  projectActivity,
  projectNativeBrowserFailure,
  projectNativeToolActivity,
  projectConnectorFailure,
  projectFileOutcome,
  projectToolCallId,
  projectToolInput,
  projectToolOutcome,
  projectToolResult,
  projectWebSources,
  projectScriptActivity,
  widgetIdPattern,
  withActivityFile,
  type Widget,
} from "./tool-events.js";
import {
  digestTranscriptRecords,
  readVerifiedTranscriptPrefix,
  type TranscriptPrefix,
} from "./transcript-prefix.js";

export type ProtectedChatAuthority = {
  profileId: string;
  assertCurrent: () => void;
  isOwner?: boolean;
};

type SdkJournalWorkerFence = Pick<SdkJournalLease, "bootGeneration" | "workspaceId" | "jobId">;
export type NativeJournalCompactionRoute =
  | { provider: "sparky"; route: NativeSparkyRoute }
  | {
      provider: "github-copilot";
      model: string;
      github: NativeSessionCredential;
      assertCurrent(): void;
      revalidate(): Promise<void>;
    };

type PrivateScheduledOccurrence = NonNullable<ProtectedAutomationLifecycleWrite["scheduledStart"]>;
type PrivateScheduledTarget = { chatId: string; sessionKey: string; lifecycleRevision: string };
const settledPrivateScheduledTargets = new WeakMap<
  () => void,
  {
    stateDir: string;
    occurrence: PrivateScheduledOccurrence;
    target: PrivateScheduledTarget;
    assertResearchCurrent: () => void;
  }
>();

export function requirePrivateScheduledNativeHandoff(
  stateDir: string,
  occurrence: PrivateScheduledOccurrence,
  target: PrivateScheduledTarget,
  assertNativeCurrent: () => void,
) {
  const handoff = settledPrivateScheduledTargets.get(assertNativeCurrent);
  if (
    !handoff ||
    handoff.stateDir !== stateDir ||
    !isDeepStrictEqual(handoff.occurrence, occurrence) ||
    !isDeepStrictEqual(handoff.target, target)
  ) {
    throw new Error("Private scheduled custody requires the exact settled native target.");
  }
  return handoff.assertResearchCurrent;
}

function missing(): never {
  throw new ProtectedError(404, "not_found", "Chat not found.");
}

// Native transcript IDs share a database across profiles. A client nonce is never a native ID.
export function firstTurnChatId(profileDirectory: string, requestId: string) {
  if (!validId(requestId)) {
    return missing();
  }
  const hash = createHash("sha256")
    .update(`protected:first-turn:${profileDirectory}:${requestId}`)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x40;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function transcriptText(content: unknown): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((block) => isRecord(block) && block.type === "text")
          .map((block) => (typeof block.text === "string" ? block.text : ""))
          .join("\n")
      : "";
}

function memberFacingAlertText(text: string, allowRoutine = false): string {
  const notice = extractAutomationNotice(text);
  return notice ? filterAlertBody(notice, allowRoutine) : "";
}

// A Main alert saved before its text was filtered still reads without run plumbing. Its heading stays, and an alert
// with nothing useful left keeps its place with a short line, so message IDs, pages and replies stay stable.
export function memberFacingSavedAlertText(text: string): string {
  const notice = extractAutomationNotice(text);
  const heading = notice ? undefined : /^(\*\*From [^\n]*\*\*)\n\n/u.exec(text);
  const body = filterAlertBody(notice ?? (heading ? text.slice(heading[0].length) : text), true);
  const kept = body || "✅ Nothing new to report.";
  return heading ? `${heading[1]}\n\n${kept}` : kept;
}

function filterAlertBody(notice: string, allowRoutine: boolean): string {
  // A member never needs the run's plumbing: Main delivery state, authorization, source and provider budgets, or the
  // scheduler's next check. Each concept is matched on its own, so a reworded sentence still counts as internal.
  const internalPatterns = [
    /\bmain (?:posts?|delivery|deliveries)\b[^.;]{0,40}\b(?:blocked|staged|pending|delivered|sent|withheld|skipped)\b/iu,
    /\b(?:couldn['’]t|could not|cannot|can['’]t) (?:post|deliver)\b[^.;]{0,15}\bmain\b/iu,
    /\b(?:posting|delivery|post) to main\b[^.;]{0,20}\b(?:blocked|failed|pending|skipped)\b/iu,
    /\b(?:host-)?authori[sz]ed (?:session )?(?:references?|destinations?)\b/iu,
    /\bsource[ _]lists?\b/iu,
    /\bno research (?:sources|providers) were available\b/iu,
    /\b(?:sources?|providers?)\b[^.;]{0,30}\bbudget(?:ed|s)?\b/iu,
    /\bbudget(?:ed)?\b[^.;]{0,30}\b(?:sources?|providers?)\b/iu,
    /\b(?:recheck|next check)\b[^.;]{0,30}\bpropos(?:ed|e|al)\b/iu,
    /\bpropos(?:ed|e|al)\b[^.;]{0,30}\b(?:recheck|next check)\b/iu,
    /\bno (?:new |fresh )?(?:fetch|web check)e?s? (?:was|were) (?:possible|made)\b/iu,
    /\bI made no fresh web checks\b/iu,
    /\bI logged the uncertainty\b/iu,
    /\b(?:missing|no) retirement (?:authorization|admission)\b/iu,
    /\bno (?:Main )?post was (?:delivered|staged|sent)\b/iu,
    /\b(?:notify|notification_decision)\s*:\s*(?:true|false)\b/iu,
  ];
  const internalCopy = {
    test: (text: string) => internalPatterns.some((pattern) => pattern.test(text)),
  };
  const body = notice
    .split(/\r?\n/u)
    .map((line) => {
      const heading = line.replace(/^[^\p{L}\p{N}]+/u, "").replace(/[*_`]/gu, "");
      if (
        /^(?:paused|run summary|run status|delivery status|source budget)\s*:/iu.test(heading) ||
        /^done\s*:.* — paused\./iu.test(heading)
      ) {
        return "";
      }
      if (!internalCopy.test(line)) {
        return line;
      }
      const retained = line
        .split(/;\s+|(?<=[.!?])\s+|,\s+(?:and|but|so)\s+/iu)
        .filter((part) => !internalCopy.test(part));
      const clause = retained.join("; ").trim();
      return clause && !/[.!?]$/u.test(clause) ? `${clause}.` : clause;
    })
    .join("\n")
    .trim();
  const routine =
    /^(?:no (?:new |material |significant )?(?:updates?|changes?|findings?)(?: (?:yet|today))?|(?:routine )?check complete(?:d)?|(?:a new )?(?:result|alert) (?:is )?ready)[.!]?$/iu;
  return stripMarkdown(body, { linkStyle: "label", stripHtml: true })
    .split(/\n|(?<=[.!?;])\s+/u)
    .some((line) => {
      const subject = line.replace(/^[^\p{L}\p{N}]+/u, "").trim();
      return subject && (allowRoutine || !routine.test(subject));
    })
    ? body
    : "";
}

export function hasMemberFacingMainAlert(text: string, allowRoutine = false): boolean {
  return Boolean(memberFacingAlertText(text, allowRoutine));
}

function mainAlertText(
  text: string,
  alert: ProtectedAutomationAlert,
  allowRoutine: boolean,
): string {
  const body = memberFacingAlertText(text, allowRoutine);
  const literal = (label: string) => escapeMarkdownText(label.trim().replace(/\s+/gu, " "));
  const name = alert.automationName && literal(alert.automationName);
  const topic = alert.topicTitle && literal(alert.topicTitle);
  return body && name ? `**From ${name}${topic ? `: ${topic}` : ""}**\n\n${body}` : body;
}

export function mainJournalPost(input: {
  text: string;
  alert?: ProtectedAutomationAlert;
  automationProposal?: ProtectedAutomationProposal;
  allowRoutineAlert?: true;
  operation?: SdkJournalImportedMessage["operation"];
}): Omit<SdkJournalImportedMessage, "id" | "role" | "delivery"> & Pick<ProtectedMessage, "text"> {
  const text = input.alert
    ? mainAlertText(input.text, input.alert, input.allowRoutineAlert === true)
    : input.text;
  if (!text.trim() && !isHiddenSdkJournalOperation(input)) {
    throw new ProtectedError(409, "delivery_pending", "There is no member-facing Main update.");
  }
  return {
    text,
    status: "complete",
    ...(input.alert && { automationAlert: input.alert }),
    ...(input.automationProposal && { automationProposal: input.automationProposal }),
    ...(input.operation && { operation: input.operation }),
    ...(input.operation?.kind === "creationReceipt" && {
      automationCreated: input.operation.receipt,
    }),
  };
}

function readJournalOperation(
  message: Record<string, unknown>,
): SdkJournalImportedMessage["operation"] {
  if (
    message.api !== OPENCLAW_TRANSCRIPT_ARTIFACT_API ||
    message.provider !== OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER
  ) {
    return;
  }
  if (
    message.model === "protected-automation-create-intent" &&
    isProtectedAutomationStartRequest(message.protectedAutomationCreateIntent)
  ) {
    return { kind: "creationIntent", request: message.protectedAutomationCreateIntent };
  }
  if (
    message.model === "protected-automation-created" &&
    Value.Check(ProtectedAutomationCreationReceiptSchema, message.protectedAutomationCreated)
  ) {
    return { kind: "creationReceipt", receipt: message.protectedAutomationCreated };
  }
  const binding = message.protectedReplyBinding;
  if (
    message.model === "protected-reply-binding" &&
    isRecord(binding) &&
    typeof binding.requestId === "string" &&
    isProtectedAutomationReplyRequest(binding.request) &&
    Value.Check(ProtectedAutomationReplyContextSchema, binding.context)
  ) {
    return {
      kind: "binding",
      requestId: binding.requestId,
      request: binding.request,
      context: binding.context,
    };
  }
  return undefined;
}

function readAuthoringDraft(entry: SessionEntry): ProtectedAuthoringDraft | undefined {
  const value = entry.pluginExtensions?.[AUTOMATIONS_CHAT_PLUGIN_ID]?.draft;
  if (value === undefined) {
    return undefined;
  }
  if (!isProtectedAuthoringDraft(value)) {
    throw new ProtectedError(500, "invalid_draft", "The stored automation draft cannot be read.");
  }
  return value;
}

export function chatTitleFromFirstInput(text: string): string {
  const plain = stripMarkdown(text, { stripHtml: true, linkStyle: "label" })
    .replace(/\s+/gu, " ")
    .trim();
  if (!plain) {
    return "New chat";
  }
  const prefix = truncateUtf16Safe(plain, 48);
  if (prefix === plain || plain.charAt(prefix.length) === " ") {
    return prefix.trimEnd();
  }
  const space = prefix.lastIndexOf(" ");
  return space > 0 ? prefix.slice(0, space) : prefix;
}

function draftBytes(snapshot: ProtectedAuthoringDraft | undefined) {
  return snapshot ? Buffer.byteLength(JSON.stringify(snapshot)) : 0;
}

function sideOf(entry: SessionEntry) {
  return entry.protectedSideParentId && entry.protectedSideForkedAt
    ? {
        parentId: entry.protectedSideParentId,
        forkedAt: {
          messageId: entry.protectedSideForkedAt.messageId,
          messageCount: entry.protectedSideForkedAt.messageCount,
        },
      }
    : undefined;
}

const sideReturnModel = "protected-side-return";
const conversationPluginId = "alcove-conversations";

function conversationOf(entry: SessionEntry) {
  return entry.pluginExtensions?.[conversationPluginId];
}

export function isOrdinaryProtectedChat(entry: SessionEntry) {
  return (
    !entry.protectedSideParentId &&
    !entry.protectedAutomationRunId &&
    !entry.protectedAuthoringKind &&
    !conversationOf(entry)
  );
}

/** A parent-chat message that a member sent back from one of its side chats. */
function sideReturnOf(message: Record<string, unknown>) {
  const note = message.protectedSideNote;
  return message.role === "assistant" &&
    message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
    message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    message.model === sideReturnModel &&
    isRecord(note) &&
    typeof note.chatId === "string" &&
    validId(note.chatId) &&
    typeof note.title === "string"
    ? { chatId: note.chatId, title: note.title }
    : undefined;
}

/** Main is a system conversation each member gets once; it never uses a chat-budget slot. */
export function isProtectedMainChat(entry: SessionEntry) {
  return conversationOf(entry)?.kind === "main";
}

// UUID v4 form is required by the native chat owner; callers cannot choose the identity.
export function protectedConversationId(profileId: string, operation: string) {
  const bytes = createHash("sha256")
    .update(JSON.stringify([profileId, operation]))
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isExactProtectedMainChat(entry: SessionEntry, profileId: string) {
  return (
    isProtectedMainChat(entry) &&
    entry.sessionId === protectedConversationId(profileId, "main") &&
    entry.createdVia === "plugin" &&
    sessionCreatorProfileId(entry.createdActor) === profileId &&
    !entry.protectedSideParentId &&
    !entry.protectedAutomationRunId &&
    !entry.protectedAuthoringKind
  );
}

export function isExactProtectedOrdinaryChat(
  entry: InternalSessionEntry,
  profileId: string,
  chatId: string,
  lifecycleRevision: string,
) {
  return (
    entry.sessionId === chatId &&
    entry.lifecycleRevision === lifecycleRevision &&
    entry.archivedAt === undefined &&
    entry.createdVia === "plugin" &&
    sessionCreatorProfileId(entry.createdActor) === profileId &&
    chatId !== protectedConversationId(profileId, "main") &&
    conversationOf(entry) === undefined &&
    entry.protectedAutomationId === undefined &&
    entry.protectedSideParentId === undefined &&
    entry.protectedSideRequestId === undefined &&
    entry.protectedSideForkedAt === undefined &&
    entry.protectedAutomationRunId === undefined &&
    entry.protectedAuthoringKind === undefined &&
    entry.transientLifetime === undefined &&
    entry.parentSessionKey === undefined &&
    entry.spawnedBy === undefined &&
    entry.spawnedBySessionId === undefined
  );
}

export function tracksProtectedChatAdmission(entry: SessionEntry, profileId: string) {
  return isOrdinaryProtectedChat(entry) || isExactProtectedMainChat(entry, profileId);
}

function chargesChatBudget(entry: SessionEntry) {
  return !isProtectedMainChat(entry);
}

function readRunUsageReceipt(message: Record<string, unknown>) {
  const receipt = message.protectedRunUsage;
  if (
    message.role === "assistant" &&
    message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
    message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    message.model === OPENCLAW_DELIVERY_MIRROR_MODEL &&
    isRecord(receipt)
  ) {
    return receipt;
  }
  return undefined;
}

function sameSdkJournalImages(
  saved: ProtectedMessage["attachments"],
  expected: ProtectedMessage["attachments"],
): boolean {
  const savedImages = saved?.filter(({ kind }) => kind === "image") ?? [];
  const expectedImages = expected?.filter(({ kind }) => kind === "image") ?? [];
  return (
    savedImages.length === expectedImages.length &&
    expectedImages.every(
      ({ mimeType, size }, index) =>
        savedImages[index]?.mimeType === mimeType && savedImages[index]?.size === size,
    )
  );
}

function sdkJournalSourceRuns(identity: SdkJournalImportedMessage) {
  return identity.sourceRunIds ?? (identity.native && identity.runId ? [identity.runId] : []);
}

function sdkJournalReplyUsage(journal: StoredSdkJournal, retainedIds?: ReadonlySet<string>) {
  return (
    journal.importedIdentities?.findLast(
      ([, identity]) =>
        identity.replyUsage !== undefined && (!retainedIds || retainedIds.has(identity.id)),
    )?.[1].replyUsage ?? undefined
  );
}

function summarizeChat(entry: SessionEntry, selectedAgentId: string): ProtectedChatSummary {
  const side = sideOf(entry);
  const conversation = conversationOf(entry);
  return {
    id: entry.sessionId,
    title: entry.displayName ?? "New chat",
    version: String(entry.updatedAt),
    updatedAt: entry.updatedAt,
    selectedAgentId,
    ...(entry.protectedAutomationRunId
      ? { automationRun: { automationId: entry.protectedAutomationRunId } }
      : {}),
    ...(entry.protectedAuthoringKind === "automation"
      ? {
          authoring: {
            kind: "automation" as const,
            ...(entry.protectedAutomationId ? { automationId: entry.protectedAutomationId } : {}),
          },
        }
      : {}),
    ...(side ? { side } : {}),
    ...(isProtectedMainChat(entry) ? { main: true as const } : {}),
    ...(Value.Check(ProtectedAutomationReplyContextSchema, conversation?.context)
      ? { automationReply: conversation!.context as ProtectedAutomationReplyContext }
      : {}),
  };
}

/** Storage remains the canonical session/transcript owner, not a Family chat store. */
export function createProtectedChats(options: {
  stateDir: string;
  maxChatsPerUser: number;
  agentCatalog: ProtectedAgentCatalog;
  usersRoot: Parameters<typeof createAuthorizedUserFiles>[0]["usersRoot"];
  encryption?: Parameters<typeof createAuthorizedUserFiles>[0]["encryption"];
  maxFileBytes: number | null;
  retireIdleNativeChat?: (profileId: string, chatId: string) => Promise<void>;
  chatDisclosures?: Pick<
    ReturnType<typeof createProtectedChatDisclosures>,
    "withTranscriptWrite" | "closeTrackedAdmission"
  >;
}) {
  if (!path.isAbsolute(options.stateDir) || options.maxChatsPerUser < 1) {
    throw new TypeError("Protected chats require an isolated absolute state directory and budget.");
  }
  const {
    store: { agentId, env, storePath },
    prefix,
    ownsTransient,
  } = protectedChatSessionStore(options.stateDir);
  const sdkProjection = createSdkJournalProjectionCache();
  const isOwnerPrivate = (
    authority: ProtectedChatAuthority,
    chatId: string,
    requireUnshared?: true,
  ) =>
    runProtectedSharing(
      options.stateDir,
      "protectedSharing.isOwnerPrivateChat",
      { ownerProfileId: authority.profileId, chatId, requireUnshared },
      authority.assertCurrent,
    );
  const withTrackedChatWrite = <T>(
    authority: ProtectedChatAuthority,
    entry: SessionEntry,
    write: (admission?: ProtectedChatWriteAdmission) => Promise<T>,
    admittedTurn?: ProtectedChatWriteAdmission,
  ) =>
    options.chatDisclosures && tracksProtectedChatAdmission(entry, authority.profileId)
      ? options.chatDisclosures.withTranscriptWrite(
          { ownerProfileId: authority.profileId, chatId: entry.sessionId },
          write,
          admittedTurn,
        )
      : write();
  const scope = (authority: ProtectedChatAuthority, id: string) => ({
    agentId,
    env,
    storePath,
    sessionKey: `${prefix(authority.profileId)}${id}`,
  });
  const summary = (entry: SessionEntry) =>
    summarizeChat(entry, options.agentCatalog.resolveStoredAgent(entry.protectedAgentId).id);
  const visibleChatMessages = (entry: SessionEntry, history: ProtectedMessage[]) => {
    const fork = entry.protectedSideForkedAt;
    if (!fork) {
      return history;
    }
    // The stable message ID still anchors older forks if projection rules changed.
    const anchor = history.findIndex(({ id }) => id === fork.messageId);
    return history.slice(anchor === -1 ? fork.messageCount : anchor + 1);
  };
  const removeFiles = async (profileId: string, sessionId: string, assertCurrent: () => void) => {
    const files = await createAuthorizedUserFiles({
      usersRoot: options.usersRoot,
      profileId,
      assertCurrent,
      maxBytes: options.maxFileBytes,
    });
    try {
      assertCurrent();
      await removeChatFilesDirectory(files, sessionId);
      assertCurrent();
    } finally {
      files.dispose();
    }
  };
  const check = (authority: ProtectedChatAuthority, id: string, entry?: SessionEntry) => {
    authority.assertCurrent();
    if (
      !entry ||
      entry.sessionId !== id ||
      entry.createdVia !== "plugin" ||
      entry.createdActor?.type !== "human" ||
      entry.createdActor.source !== "profile" ||
      entry.createdActor.id !== authority.profileId
    ) {
      return missing();
    }
    return entry;
  };
  const readEntry = async (authority: ProtectedChatAuthority, id: string) => {
    authority.assertCurrent();
    if (!validId(id)) {
      return missing();
    }
    const entry = await withSessionEntryReadOnlyInWorker(
      scope(authority, id),
      authority.assertCurrent,
      async (result, owner) => {
        if (!result.ok) {
          throw result.error;
        }
        owner.assertCurrent();
        return result.value;
      },
    );
    // A refusal thrown inside the worker scope retires the read worker; the next read pays its boot.
    return check(authority, id, entry);
  };
  const commitSdkJournal = async (
    authority: ProtectedChatAuthority,
    lease: SdkJournalLease,
    next: StoredSdkJournal,
    readWorkerFence: () => Pick<
      SdkJournalLease,
      "leaseId" | "bootGeneration" | "workspaceId" | "jobId"
    >,
    acknowledge: () => void,
    firstEntry?: SessionEntry,
  ) => {
    const assertCurrent = () => {
      authority.assertCurrent();
      assertSdkJournalPublication(lease, {
        ...lease,
        ...readWorkerFence(),
        committed: lease.expected,
      });
    };
    assertCurrent();
    if (authority.profileId !== lease.profileId || !validId(lease.chatId)) {
      return missing();
    }
    if (firstEntry) {
      const entry = check(authority, lease.chatId, firstEntry);
      if (
        lease.expected ||
        entry.protectedSdkJournal ||
        lease.lifecycleRevision !== entry.lifecycleRevision
      ) {
        throw new Error("The first SDK journal changed before publication.");
      }
      const result = await createSessionEntryWithTranscript(
        scope(authority, lease.chatId),
        ({ existingEntry }) =>
          existingEntry
            ? { ok: false, error: "This first message was already admitted." }
            : {
                ok: true,
                entry: {
                  ...entry,
                  protectedSdkJournal: { ...next, lifecycleRevision: lease.lifecycleRevision },
                },
              },
        {
          requireWriteSuccess: true,
          commitGuard: assertCurrent,
          onLifecycleCommitted: acknowledge,
        },
      );
      if (!result.ok) {
        throw new ProtectedError(409, "turn_already_admitted", result.error);
      }
      return;
    }
    let committed = false;
    await patchSessionEntryCore(
      scope(authority, lease.chatId),
      (candidate) => {
        const entry = check(authority, lease.chatId, candidate);
        const previous = entry.protectedSdkJournal;
        if (previous && previous.lifecycleRevision !== entry.lifecycleRevision) {
          throw new Error("The stored SDK journal does not match this chat lifecycle.");
        }
        assertSdkJournalPublication(lease, {
          ...lease,
          ...readWorkerFence(),
          lifecycleRevision: entry.lifecycleRevision ?? "",
          committed: previous ?? null,
        });
        return {
          protectedSdkJournalPending: undefined,
          protectedSdkJournal: {
            ...(previous?.importedIdentities && {
              importedIdentities: previous.importedIdentities,
            }),
            ...next,
            lifecycleRevision: lease.lifecycleRevision,
          },
          updatedAt: Math.max(Date.now(), entry.updatedAt + 1),
        };
      },
      {
        workerGuard: { assertCurrent },
        requireWriteSuccess: true,
        onCommitted: (entry) => {
          committed = entry.protectedSdkJournal?.generation === next.generation;
          if (committed) {
            sdkProjection.clear({ profileId: authority.profileId, chatId: lease.chatId });
            acknowledge();
          }
        },
      },
    );
    if (!committed) {
      throw new Error("The SDK journal generation was not committed.");
    }
  };
  const prepareSdkJournal = async (
    input: {
      authority: ProtectedChatAuthority;
      chatId: string;
      worker: SdkJournalWorkerFence;
      readWorkerFence(): SdkJournalWorkerFence;
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "read" | "create" | "remove">;
      retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
      onCommitted?(generation: string): void;
      requireUnimported?: true;
      verifyOnly?: true;
      firstEntry?: SessionEntry;
      truncateTail?: { generation: string; userMessageId: string; replyMessageId: string };
    },
    restoredLease?: SdkJournalLease,
  ) => {
    const { authority, chatId, worker, files } = input;
    const entry = input.firstEntry
      ? check(authority, chatId, input.firstEntry)
      : await readEntry(authority, chatId);
    const previous = entry.protectedSdkJournal;
    if (input.requireUnimported && previous) {
      throw new ProtectedError(409, "chat_conflict", "Chat history is already in the SDK journal.");
    }
    if (
      !entry.lifecycleRevision ||
      (previous && previous.lifecycleRevision !== entry.lifecycleRevision)
    ) {
      throw new Error("The stored SDK journal does not match this chat lifecycle.");
    }
    let truncateEventId: string | undefined;
    if (input.truncateTail) {
      const { generation, userMessageId, replyMessageId } = input.truncateTail;
      if (previous?.generation !== generation) {
        throw new ProtectedError(
          412,
          "version_mismatch",
          "Reload the chat before deleting the turn.",
        );
      }
      const projection = await projectSdkJournalEntry(authority, chatId, files, entry);
      truncateEventId =
        projection && sdkJournalTailBoundary(projection, userMessageId, replyMessageId);
      if (!truncateEventId) {
        throw new ProtectedError(
          409,
          "main_tail_changed",
          "The chat has newer activity. No messages were deleted.",
        );
      }
    }
    const current = {
      ...worker,
      leaseId: restoredLease?.leaseId ?? randomUUID(),
      profileId: authority.profileId,
      chatId,
      lifecycleRevision: entry.lifecycleRevision,
    };
    if (restoredLease) {
      assertSdkJournalPublication(restoredLease, { ...current, committed: previous ?? null });
    }
    const lease: SdkJournalLease = restoredLease ?? { ...current, expected: previous ?? null };
    const readWorkerFence = () => ({ ...input.readWorkerFence(), leaseId: lease.leaseId });
    let settled = false;
    let publishing = false;
    const assertCurrent = () => {
      authority.assertCurrent();
      files.assertCurrent();
      if (settled) {
        throw new Error("The SDK journal custody has settled.");
      }
      assertSdkJournalPublication(lease, {
        ...lease,
        ...readWorkerFence(),
        committed: lease.expected,
      });
    };
    assertCurrent();
    const read = previous && openCommittedSdkJournal({ chatId, journal: previous, files });
    return {
      ...(truncateEventId && { truncateEventId }),
      admission: {
        leaseId: lease.leaseId,
        expectedGeneration: previous?.generation ?? null,
        ...(previous && { sdkSessionId: previous.sdkSessionId }),
      },
      ...(previous &&
        read && {
          snapshot: previous.files,
          async read(...args: Parameters<typeof read>) {
            if (publishing) {
              throw new Error("The SDK journal custody already attempted publication.");
            }
            assertCurrent();
            const chunk = await read(...args);
            assertCurrent();
            if (publishing) {
              throw new Error("The SDK journal custody already attempted publication.");
            }
            return chunk;
          },
        }),
      async publish(
        manifest: unknown,
        readFile: Parameters<typeof publishSdkJournalSnapshot>[0]["source"]["read"],
        importedIdentities?:
          | StoredSdkJournal["importedIdentities"]
          | NonNullable<Parameters<typeof publishSdkJournalSnapshot>[0]["verify"]>,
      ) {
        assertCurrent();
        if (publishing) {
          throw new Error("The SDK journal custody already attempted publication.");
        }
        publishing = true;
        return await publishSdkJournalSnapshot({
          lease,
          manifest,
          ...(typeof importedIdentities === "function"
            ? { verify: importedIdentities }
            : { importedIdentities }),
          source: { assertCurrent, read: readFile },
          files,
          commit: input.verifyOnly
            ? null
            : async (next, acknowledge) => {
                await commitSdkJournal(
                  authority,
                  lease,
                  next,
                  () => {
                    assertCurrent();
                    return readWorkerFence();
                  },
                  () => {
                    acknowledge();
                    input.onCommitted?.(next.generation);
                  },
                  input.firstEntry,
                );
              },
          retainForRecovery: input.retainForRecovery,
        });
      },
      settle() {
        settled = true;
      },
    };
  };
  const projectSdkJournalEntry = async (
    authority: ProtectedChatAuthority,
    id: string,
    files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">,
    entry: SessionEntry,
  ) => {
    const journal = entry.protectedSdkJournal;
    if (!journal) {
      return undefined;
    }
    if (journal.lifecycleRevision !== entry.lifecycleRevision) {
      throw new Error("The stored SDK journal does not match this chat lifecycle.");
    }
    const assertCurrent = () => {
      authority.assertCurrent();
      files.assertCurrent();
    };
    return sdkProjection.read(
      { profileId: authority.profileId, chatId: id, lifecycleRevision: journal.lifecycleRevision },
      journal.generation,
      assertCurrent,
      async function* () {
        yield* readCommittedSdkJournalRecords({ chatId: id, journal, files });
        const current = await readEntry(authority, id);
        if (
          current.protectedSdkJournal?.generation !== journal.generation ||
          current.lifecycleRevision !== journal.lifecycleRevision
        ) {
          throw new Error("The SDK journal changed during projection.");
        }
      },
      journal.importedIdentities && new Map(journal.importedIdentities),
    );
  };
  const updateMetadata = async (
    authority: ProtectedChatAuthority,
    id: string,
    version: string,
    patch: Partial<
      Pick<
        SessionEntry,
        | "displayName"
        | "protectedTitlePending"
        | "protectedAgentId"
        | "protectedAutomationId"
        | "pluginExtensions"
      >
    >,
    conflict: ProtectedError,
  ): Promise<ProtectedChatSummary> => {
    const current = await readEntry(authority, id);
    if (String(current.updatedAt) !== version) {
      throw conflict;
    }
    if (current.protectedAuthoringKind && patch.protectedAgentId !== undefined) {
      throw new ProtectedError(409, "authoring_chat", "Authoring chats always use Grogu.");
    }
    if (
      patch.protectedAutomationId !== undefined &&
      (current.protectedAuthoringKind !== "automation" ||
        (current.protectedAutomationId !== undefined &&
          current.protectedAutomationId !== patch.protectedAutomationId))
    ) {
      throw new ProtectedError(
        409,
        "authoring_bound",
        "This chat already belongs to another automation.",
      );
    }
    let committed = false;
    const entry = await withTrackedChatWrite(authority, current, () =>
      applySessionEntryOperation(
        scope(authority, id),
        {
          kind: "fields",
          expected: {
            sessionId: id,
            createdVia: "plugin",
            createdActorProfileId: authority.profileId,
            updatedAt: current.updatedAt,
          },
          patch: { ...patch, updatedAt: Math.max(Date.now(), current.updatedAt + 1) },
        },
        {
          workerGuard: { assertCurrent: authority.assertCurrent },
          requireWriteSuccess: true,
          onCommitted: () => {
            committed = true;
          },
        },
      ),
    );
    authority.assertCurrent();
    if (!entry) {
      return missing();
    }
    check(authority, id, entry);
    if (!committed) {
      throw conflict;
    }
    return summary(entry);
  };
  const ownedEntries = async (authority: ProtectedChatAuthority) => {
    authority.assertCurrent();
    const entries = await readSessionEntrySummariesInWorker({ agentId, env, storePath });
    authority.assertCurrent();
    return entries.flatMap(({ sessionKey, entry }) =>
      sessionKey !== `${prefix(authority.profileId)}${entry.sessionId}` ||
      !validId(entry.sessionId) ||
      entry.createdVia !== "plugin" ||
      entry.createdActor?.type !== "human" ||
      entry.createdActor.source !== "profile" ||
      entry.createdActor.id !== authority.profileId
        ? []
        : [entry],
    );
  };
  const list = async (authority: ProtectedChatAuthority) =>
    (await ownedEntries(authority)).map(summary);
  const assertChatCountAvailable = (authority: ProtectedChatAuthority, owned: SessionEntry[]) => {
    const limit = options.maxChatsPerUser;
    if (!authority.isOwner && owned.filter(chargesChatBudget).length >= limit) {
      throw new ProtectedError(
        422,
        "chat_limit_reached",
        `You have reached the maximum of ${limit} ${limit === 1 ? "chat" : "chats"}.`,
      );
    }
  };
  const prepareNewEntry = async (
    authority: ProtectedChatAuthority,
    id: string,
    title: string | undefined,
    selectedAgentId: string,
    { firstTurn = false, budgetExempt = false, needsFirstTitle = false } = {},
  ): Promise<SessionEntry> => {
    const owned = await ownedEntries(authority);
    if (firstTurn && owned.some((entry) => entry.sessionId === id)) {
      throw new ProtectedError(
        409,
        "turn_already_admitted",
        "This message was already admitted. Read its first turn.",
      );
    }
    if (!budgetExempt) {
      assertChatCountAvailable(authority, owned);
    }
    const now = Date.now();
    return {
      sessionId: id,
      lifecycleRevision: randomUUID(),
      updatedAt: now,
      createdAt: now,
      displayName: title ?? "New chat",
      ...(needsFirstTitle ? { protectedTitlePending: true } : {}),
      protectedAgentId: selectedAgentId,
      createdVia: "plugin",
      createdActor: { type: "human", source: "profile", id: authority.profileId },
    };
  };
  const capacityEntries = async () => {
    const entries = await readSessionEntrySummariesInWorker({ agentId, env, storePath });
    return entries.flatMap<{
      profileId: string;
      id: string;
      sessionKey: string;
      updatedAt: number;
      transient: boolean;
      title?: string;
      authoringDraftBytes?: number;
    }>(({ sessionKey, entry }) => {
      const internal: InternalSessionEntry = entry;
      if (internal.transientLifetime !== undefined) {
        const lifetime = readSessionTransientLifetime(internal);
        if (
          !lifetime ||
          !/^[a-zA-Z0-9_-]{1,128}$/u.test(lifetime.profileId) ||
          !validId(lifetime.parentSessionId) ||
          lifetime.parentSessionKey !==
            `${prefix(lifetime.profileId)}${lifetime.parentSessionId}` ||
          !validId(entry.sessionId) ||
          !sessionKey.startsWith(`agent:${agentId}:subagent:`) ||
          entry.createdVia !== "spawn" ||
          entry.parentSessionKey !== lifetime.parentSessionKey ||
          entry.spawnedBy !== lifetime.parentSessionKey
        ) {
          throw new Error("Cannot account for an ambiguous transient Family session.");
        }
        return [
          {
            profileId: lifetime.profileId,
            id: entry.sessionId,
            sessionKey,
            updatedAt: entry.updatedAt,
            transient: true,
          },
        ];
      }
      const actor = entry.createdActor;
      if (
        entry.createdVia !== "plugin" ||
        actor?.type !== "human" ||
        actor.source !== "profile" ||
        !actor.id ||
        !validId(entry.sessionId) ||
        sessionKey !== `${prefix(actor.id)}${entry.sessionId}`
      ) {
        return [];
      }
      return [
        {
          profileId: actor.id,
          id: entry.sessionId,
          sessionKey,
          updatedAt: entry.updatedAt,
          transient: false,
          title: entry.displayName,
          ...(entry.protectedAuthoringKind
            ? { authoringDraftBytes: draftBytes(readAuthoringDraft(entry)) }
            : {}),
        },
      ];
    });
  };
  // Chats must open at any size, so this read has no byte budget.
  const readTranscriptSource = async (
    authority: ProtectedChatAuthority,
    id: string,
    admitted?: SessionEntry,
  ) => {
    const entry = admitted ?? (await readEntry(authority, id));
    const events = await loadTranscriptEvents({
      ...scope(authority, id),
      sessionId: entry.sessionId,
    });
    authority.assertCurrent();
    return { entry, events };
  };
  const assertEmptyJournalSource = async (
    authority: ProtectedChatAuthority,
    entry: SessionEntry,
  ) => {
    const id = entry.sessionId;
    const { eventCount } = await readTranscriptStatsAsync({
      ...scope(authority, id),
      sessionId: id,
    });
    if (eventCount === 0) {
      return;
    }
    if (eventCount === 1) {
      const { events } = await readTranscriptSource(authority, id, entry);
      const [header] = events;
      if (
        events.length === 1 &&
        isRecord(header) &&
        header.type === "session" &&
        header.id === id
      ) {
        return;
      }
    }
    throw new ProtectedError(409, "chat_history_not_migrated", "This chat has not been imported.");
  };
  const readConversationOperations = async (
    authority: ProtectedChatAuthority,
    id: string,
    admitted?: SessionEntry,
  ) => {
    const entry = admitted ?? (await readEntry(authority, id));
    return entry.protectedSdkJournal
      ? (entry.protectedSdkJournal.importedIdentities ?? []).map(
          ([, identity]) => identity.operation,
        )
      : (await readTranscriptSource(authority, id, entry)).events.map((event) =>
          isRecord(event) && isRecord(event.message)
            ? readJournalOperation(event.message)
            : undefined,
        );
  };
  const projectTranscriptSource = (
    entry: SessionEntry,
    events: Awaited<ReturnType<typeof loadTranscriptEvents>>,
    includeModelHistory = false,
    includeJournalMetadata = false,
  ) => {
    const id = entry.sessionId;
    const messages: ProtectedMessage[] = [];
    let projections = projectToolResult(undefined, undefined);
    let reply: ProtectedMessage | undefined;
    let replyMessage: Record<string, unknown> | undefined;
    const toolReplies: ProtectedMessage[] = [];
    let reasoning: string[] = [];
    let activity = new Map<string, ProtectedActivity>();
    let turnStartedAt: number | undefined;
    let turnMessageStart = 0;
    let usage: ProtectedChatResponse["usage"];
    const usageByReply = includeJournalMetadata
      ? new Map<string, NonNullable<ProtectedChatResponse["usage"]> | null>()
      : undefined;
    let runUsage = createSessionTranscriptUsageAccumulator();
    const widgetChain = createWidgetChain();
    // A side chat's chain starts after the parent prefix; it never points at the parent's widgets.
    const inheritedEvents = entry.protectedSideForkedAt?.eventCount ?? 0;
    for (const [eventIndex, event] of events.entries()) {
      if (!isRecord(event) || !isRecord(event.message)) {
        continue;
      }
      const chainWidget = eventIndex < inheritedEvents ? (widget: Widget) => widget : widgetChain;
      if (
        event.message.role === "assistant" &&
        event.message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        event.message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        event.message.model === "protected-model-selection"
      ) {
        if (
          reply &&
          Value.Check(ProtectedAnsweringModelSchema, event.message.protectedAnsweringModel) &&
          (event.message.protectedFallbackReason === undefined ||
            Value.Check(ProtectedModelFallbackReasonSchema, event.message.protectedFallbackReason))
        ) {
          reply.answeringModel = event.message.protectedAnsweringModel;
          delete reply.fallbackReason;
          delete reply.requestedModel;
          if (
            Value.Check(ProtectedModelFallbackReasonSchema, event.message.protectedFallbackReason)
          ) {
            reply.fallbackReason = event.message.protectedFallbackReason;
            if (Value.Check(ProtectedAnsweringModelSchema, event.message.protectedRequestedModel)) {
              reply.requestedModel = event.message.protectedRequestedModel;
            }
          }
        }
        continue;
      }
      const runReceipt = readRunUsageReceipt(event.message);
      if (runReceipt) {
        if (reply?.id === runReceipt.responseId) {
          // Archived child replies use different activity IDs from the enclosing turn.
          for (const message of messages.slice(turnMessageStart)) {
            if (message.activity) {
              message.activity = applyActivityDurations(
                message.activity,
                runReceipt.activityDurations,
              );
            }
          }
        }
        if (usage && reply?.id === runReceipt.responseId && runReceipt.sourceOnly !== true) {
          for (const field of ["inputTokens", "outputTokens"] as const) {
            delete usage[field];
            const value = runReceipt[field];
            if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
              usage[field] = value;
            }
          }
        }
        continue;
      }
      const budgetReceipt = event.message.protectedContextBudget;
      if (
        event.message.role === "assistant" &&
        event.message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        event.message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        event.message.model === OPENCLAW_DELIVERY_MIRROR_MODEL &&
        isRecord(budgetReceipt)
      ) {
        if (
          usage &&
          reply?.id === budgetReceipt.responseId &&
          typeof budgetReceipt.contextSize === "number" &&
          Number.isSafeInteger(budgetReceipt.contextSize) &&
          budgetReceipt.contextSize > 0
        ) {
          usage.contextSize = budgetReceipt.contextSize;
        }
        continue;
      }
      const terminalReceipt =
        event.message.role === "assistant" &&
        event.message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        event.message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        event.message.model === OPENCLAW_DELIVERY_MIRROR_MODEL &&
        (event.message.protectedTerminalCompletion === "tool-batch" ||
          event.message.protectedTerminalCompletion === "source-reply");
      if (
        event.message.role === "assistant" &&
        event.message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        event.message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        event.message.model === OPENCLAW_DELIVERY_MIRROR_MODEL &&
        isRecord(event.message.protectedSpecialistTask)
      ) {
        // Old task receipts are control records, not chat messages.
        continue;
      }
      const completedReply =
        terminalReceipt && replyMessage?.stopReason === "toolUse" ? reply : undefined;
      if (terminalReceipt && !completedReply) {
        continue;
      }
      // A host receipt completes the existing reply; it is not another model message.
      const message: Record<string, unknown> = completedReply
        ? { ...replyMessage, stopReason: "stop" }
        : event.message;
      if (message.role === "toolResult") {
        const callId = projectToolCallId(message.toolCallId);
        const prior = callId && activity.get(callId);
        if (prior) {
          const script = projectScriptActivity(
            message.toolName,
            message.details,
            message.isError ? (message.content ?? []) : undefined,
          );
          // A placeholder result records only that the tool never finished; it has no real time.
          const interrupted = isSyntheticMissingToolResult(message);
          const failure = interrupted
            ? "interrupted"
            : projectConnectorFailure(message.toolName, message.details);
          const failed =
            Boolean(message.isError) || failure !== undefined || script?.kind === "error";
          const detail = mergeActivityDetail(
            prior.detail,
            !failed || (!interrupted && message.toolName === "web_fetch")
              ? projectToolOutcome(message.toolName, message.details)
              : undefined,
            failure ? { failure } : undefined,
            failed
              ? projectNativeBrowserFailure(message.toolName, message.protectedBrowserFailure)
              : undefined,
          );
          const settled: ProtectedActivity = {
            ...prior,
            status: failed ? "failed" : "done",
            ...(script ? { script } : {}),
            ...(!interrupted &&
            typeof message.timestamp === "number" &&
            Number.isSafeInteger(message.timestamp) &&
            message.timestamp >= 0
              ? { finishedAt: message.timestamp }
              : {}),
            ...(detail ? { detail } : {}),
          };
          activity.set(
            prior.id,
            failed
              ? settled
              : withActivityFile(settled, projectFileOutcome(message.toolName, message.details)),
          );
        }
        if (!message.isError) {
          const projected = projectToolResult(message.toolName, message.details);
          projections.sources = [...projections.sources, ...projected.sources].slice(0, 20);
          projections.widgets = [
            ...projections.widgets,
            ...projected.widgets.map(chainWidget),
          ].slice(0, 20);
          if (projected.files) {
            const files = new Map((projections.files ?? []).map((file) => [file.id, file]));
            for (const file of projected.files) {
              files.set(file.id, file);
            }
            projections.files = [...files.values()];
          }
          if (reply) {
            reply.sources = projections.sources;
            reply.widgets = projections.widgets;
            if (projections.files) {
              reply.files = projections.files;
            }
          }
        }
        continue;
      }
      if (message.role !== "user" && message.role !== "assistant") {
        continue;
      }
      // Hidden runner prompts (retry continuations) are model-only context, not member turns,
      // so they neither show nor start a new turn.
      if (message.role === "user" && message.display === false) {
        continue;
      }
      const content = transcriptText(message.content);
      const provider = typeof message.provider === "string" ? message.provider : undefined;
      if (
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        message.model === "protected-automation-proposal" &&
        Value.Check(ProtectedAutomationProposalSchema, message.protectedAutomationProposal)
      ) {
        messages.push({
          id: typeof event.id === "string" ? event.id : `${id}:${messages.length}`,
          role: "assistant",
          text: content,
          status: "complete",
          automationProposal: message.protectedAutomationProposal,
        });
        continue;
      }
      if (
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        message.model === "protected-automation-created" &&
        Value.Check(ProtectedAutomationCreationReceiptSchema, message.protectedAutomationCreated)
      ) {
        const receipt = message.protectedAutomationCreated as ProtectedAutomationCreationReceipt;
        messages.push({
          id: typeof event.id === "string" ? event.id : `${id}:${messages.length}`,
          role: "assistant",
          text: content,
          status: "complete",
          automationCreated: receipt,
        });
        continue;
      }
      if (
        message.model === "protected-automation-create-intent" &&
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER
      ) {
        continue;
      }
      if (
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        message.model === "protected-automation-alert" &&
        Value.Check(ProtectedAutomationAlertSchema, message.protectedAutomationAlert)
      ) {
        messages.push({
          id: typeof event.id === "string" ? event.id : `${id}:${messages.length}`,
          role: "assistant",
          text: memberFacingSavedAlertText(content),
          status: "complete",
          automationAlert: message.protectedAutomationAlert as ProtectedAutomationAlert,
        });
        continue;
      }
      if (
        message.model === "protected-reply-binding" &&
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER
      ) {
        continue;
      }
      if (
        message.model === "protected-research-update" &&
        message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER
      ) {
        messages.push({
          id: typeof event.id === "string" ? event.id : `${id}:${messages.length}`,
          role: "assistant",
          text: content,
          status: "complete",
        });
        continue;
      }
      const sideReturn = sideReturnOf(message);
      if (sideReturn) {
        // A returned reply stands alone: it is not the turn's reply and carries no usage or timing.
        messages.push({
          id: typeof event.id === "string" ? event.id : `${id}:${messages.length}`,
          role: "assistant",
          text: content,
          status: "complete",
          sideNote: sideReturn,
          // These are references to the side chat's widgets, so they never join this chat's chain.
          widgets: Array.isArray(message.protectedSideWidgets)
            ? message.protectedSideWidgets.flatMap((widget) =>
                isRecord(widget) &&
                typeof widget.id === "string" &&
                widgetIdPattern.test(widget.id) &&
                typeof widget.title === "string"
                  ? [{ id: widget.id, title: widget.title }]
                  : [],
              )
            : [],
        });
        continue;
      }
      // Existing assistant replies keep their text and artifacts; task controls are no longer read.
      const childMessage =
        provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
        message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
        message.model === "protected-child";
      const childUsage =
        childMessage && isRecord(message.protectedChildUsage)
          ? message.protectedChildUsage
          : undefined;
      const usageMessage = childUsage
        ? {
            ...message,
            provider: childUsage.modelProvider,
            model: childUsage.model,
            usage: {
              input: childUsage.inputTokens,
              output: childUsage.outputTokens,
              cacheRead: childUsage.cacheRead,
              cacheWrite: childUsage.cacheWrite,
              contextUsage: childUsage.contextUsage,
            },
          }
        : message;
      if (message.role === "user") {
        runUsage = createSessionTranscriptUsageAccumulator();
      } else if (
        !completedReply &&
        (provider === "sparky" ||
          provider === "github-copilot" ||
          provider === "anthropic" ||
          provider === "openai" ||
          childUsage)
      ) {
        runUsage.add(usageMessage);
      }
      const errorText = typeof message.errorMessage === "string" ? message.errorMessage : "";
      const text =
        message.role === "assistant" && message.stopReason === "error"
          ? publicError(
              new FailoverError("Saved assistant failure", {
                reason: classifyFailoverReason(errorText, { provider }) ?? "unknown",
                provider,
              }),
            ).message
          : content;
      const status =
        message.role === "assistant"
          ? childMessage && message.protectedChildStatus === "failed"
            ? "failed"
            : message.stopReason === "aborted"
              ? "interrupted"
              : message.stopReason === "error" || message.stopReason === "toolUse"
                ? "failed"
                : "complete"
          : undefined;
      if (message.role === "assistant" && status === "complete") {
        const snapshot = childUsage ?? aggregateSessionTranscriptUsage([usageMessage]);
        const tokens = runUsage.finish();
        const inputTokens = derivePromptTokens({
          input: tokens?.inputTokens,
          cacheRead: tokens?.cacheRead,
          cacheWrite: tokens?.cacheWrite,
        });
        const usageProvider = snapshot?.modelProvider;
        usage =
          typeof snapshot?.totalTokens === "number" &&
          typeof snapshot.model === "string" &&
          (usageProvider === "sparky" ||
            usageProvider === "github-copilot" ||
            usageProvider === "anthropic" ||
            usageProvider === "openai")
            ? {
                contextTokens: snapshot.totalTokens,
                // Native run usage omits zero counters, which can be adapter defaults.
                ...(inputTokens !== undefined && Number.isSafeInteger(inputTokens)
                  ? { inputTokens }
                  : {}),
                ...(tokens?.outputTokens !== undefined &&
                Number.isSafeInteger(tokens.outputTokens) &&
                tokens.outputTokens > 0
                  ? { outputTokens: tokens.outputTokens }
                  : {}),
                provider: usageProvider,
                model: snapshot.model,
              }
            : undefined;
      }
      if (message.role === "user") {
        projections = projectToolResult(undefined, undefined);
        reply = undefined;
        replyMessage = undefined;
        toolReplies.length = 0;
        reasoning = [];
        activity = new Map();
        const timestamp =
          typeof event.timestamp === "string" ? Date.parse(event.timestamp) : Number.NaN;
        turnStartedAt = Number.isFinite(timestamp) ? timestamp : undefined;
        turnMessageStart = messages.length;
      } else if (!completedReply && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isRecord(block)) {
            continue;
          }
          if (block.type === "thinking" && typeof block.thinking === "string") {
            reasoning.push(block.thinking.trim());
          }
          if (block.type === "toolCall") {
            const native =
              message.excludeFromContext === true &&
              typeof message.idempotencyKey === "string" &&
              message.idempotencyKey.startsWith("protected-native:");
            const item = (native ? projectNativeToolActivity : projectActivity)(
              block.name,
              block.id,
              "running",
              block.arguments,
            );
            if (item) {
              const tool = item.tool ?? activityToolName(block.name);
              const detail = item.detail ?? projectToolInput(block.name, block.arguments);
              activity.set(item.id, {
                ...item,
                ...(tool ? { tool } : {}),
                ...(detail ? { detail } : {}),
              });
            }
          }
        }
      }
      const completedAt =
        typeof event.timestamp === "string" ? Date.parse(event.timestamp) : Number.NaN;
      const attachments = message.role === "user" ? protectedSavedAttachments(message) : [];
      const metadata = message["__openclaw"];
      const childActivity: ProtectedActivity[] = [];
      if (childMessage && message.protectedChildActivity !== undefined) {
        if (!Array.isArray(message.protectedChildActivity)) {
          throw new ProtectedError(
            500,
            "history_invalid",
            "Saved reply activity is invalid. Ask the server operator to check this chat.",
          );
        }
        for (const item of message.protectedChildActivity) {
          if (!Value.Check(ProtectedActivitySchema, item)) {
            throw new ProtectedError(
              500,
              "history_invalid",
              "Saved reply activity is invalid. Ask the server operator to check this chat.",
            );
          }
          childActivity.push(item);
        }
      }
      const nativeReply =
        typeof message.idempotencyKey === "string" &&
        message.idempotencyKey.startsWith("protected-native:");
      // Native replies keep selection on the message, not in a separate artifact.
      const fallbackReason = nativeReply
        ? (message.protectedFallbackReason ?? message.fallbackReason)
        : undefined;
      const nativeFallback = Value.Check(ProtectedModelFallbackReasonSchema, fallbackReason);
      const answeringModel = (nativeFallback
        ? (message.protectedAnsweringModel ?? message.answeringModel)
        : undefined) ?? { provider, id: message.model };
      const requestedModel = message.protectedRequestedModel;
      const modelFallback = message.protectedModelFallback;
      const timedChildActivity = applyActivityDurations(
        childActivity,
        message.protectedChildActivityDurations,
      );
      const savedActivityOrder = message.protectedActivityOrder;
      const activityOrder =
        nativeReply &&
        savedActivityOrder !== undefined &&
        Value.Check(ProtectedMessageSchema.properties.activityOrder, savedActivityOrder)
          ? savedActivityOrder
          : undefined;
      const nativeReasoning = activityOrder
        ? Array.isArray(message.content)
          ? message.content
              .flatMap((block) =>
                isRecord(block) && block.type === "thinking" && typeof block.thinking === "string"
                  ? [block.thinking]
                  : [],
              )
              .join("")
          : ""
        : undefined;
      const validActivityOrder =
        nativeReasoning !== undefined &&
        activityOrder !== undefined &&
        activityOrder.length === activity.size &&
        new Set(activityOrder.map(({ activityId }) => activityId)).size === activity.size &&
        activityOrder.every(
          ({ activityId, reasoningOffset }, index) =>
            activity.has(activityId) &&
            reasoningOffset <= nativeReasoning.length &&
            reasoningOffset >= (activityOrder[index - 1]?.reasoningOffset ?? 0),
        );
      const projected: ProtectedMessage = {
        id:
          completedReply?.id ??
          (typeof event.id === "string" ? event.id : `${id}:${messages.length}`),
        role: message.role,
        text,
        ...(message.role === "assistant" &&
        status === "complete" &&
        Value.Check(ProtectedAnsweringModelSchema, answeringModel)
          ? { answeringModel }
          : {}),
        ...(message.role === "assistant" && status === "complete" && nativeFallback
          ? {
              fallbackReason,
              ...(Value.Check(ProtectedAnsweringModelSchema, requestedModel)
                ? { requestedModel }
                : {}),
            }
          : {}),
        ...(message.role === "assistant" &&
        status === "complete" &&
        nativeReply &&
        modelFallback !== undefined &&
        Value.Check(ProtectedMessageSchema.properties.modelFallback, modelFallback)
          ? { modelFallback }
          : {}),
        ...(message.role === "user" && isRecord(metadata)
          ? {
              ...(typeof metadata.protectedRequestId === "string"
                ? { requestId: metadata.protectedRequestId }
                : {}),
              ...(attachments.length ? { attachments } : {}),
            }
          : {}),
        ...(message.role === "assistant" &&
        typeof message.protectedAgentId === "string" &&
        /^[a-z][a-z0-9-]{0,47}$/u.test(message.protectedAgentId)
          ? { agentId: message.protectedAgentId }
          : {}),
        ...(childMessage &&
        typeof message.protectedChildRunId === "string" &&
        validId(message.protectedChildRunId)
          ? { runId: message.protectedChildRunId }
          : {}),
        ...(status ? { status } : {}),
        ...(message.role === "assistant"
          ? childMessage
            ? {
                widgets: Array.isArray(message.protectedChildWidgets)
                  ? message.protectedChildWidgets
                      .filter(
                        (widget): widget is Widget =>
                          isRecord(widget) &&
                          typeof widget.id === "string" &&
                          widgetIdPattern.test(widget.id) &&
                          typeof widget.title === "string",
                      )
                      .map((widget) => chainWidget({ id: widget.id, title: widget.title }))
                  : [],
                ...(Array.isArray(message.protectedChildFiles)
                  ? {
                      files: message.protectedChildFiles.filter(
                        (file): file is ProtectedFileReference =>
                          Value.Check(ProtectedFileReferenceSchema, file),
                      ),
                    }
                  : {}),
              }
            : {
                ...projections,
                ...(nativeReply &&
                status === "complete" &&
                Array.isArray(message.protectedNativeFiles)
                  ? {
                      files: message.protectedNativeFiles.filter(
                        (file): file is ProtectedFileReference =>
                          Value.Check(ProtectedFileReferenceSchema, file),
                      ),
                    }
                  : {}),
                ...(nativeReply &&
                status === "complete" &&
                Array.isArray(message.protectedNativeSources)
                  ? { sources: projectWebSources(message.protectedNativeSources) }
                  : {}),
              }
          : {}),
        ...(message.role === "assistant" && !childMessage && status !== "failed" && reasoning.length
          ? { reasoning: validActivityOrder ? nativeReasoning : reasoning.join("\n") }
          : {}),
        ...(message.role === "assistant" && !childMessage && status !== "failed" && activity.size
          ? { activity: [...activity.values()] }
          : {}),
        ...(message.role === "assistant" &&
        !childMessage &&
        status !== "failed" &&
        validActivityOrder
          ? { activityOrder }
          : {}),
        ...(message.role === "assistant" && timedChildActivity.length
          ? { activity: timedChildActivity }
          : {}),
        ...(message.role === "assistant" &&
        status === "complete" &&
        turnStartedAt !== undefined &&
        Number.isFinite(completedAt) &&
        completedAt >= turnStartedAt
          ? { durationMs: completedAt - turnStartedAt }
          : {}),
      };
      if (completedReply) {
        messages[messages.length - 1] = projected;
      } else {
        messages.push(projected);
      }
      if (message.role === "assistant") {
        if (message.stopReason === "toolUse" && text.trim()) {
          toolReplies.push(projected);
        } else if (
          completedReply ||
          (message.stopReason === "stop" &&
            typeof provider === "string" &&
            provider !== OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
            message.api !== OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
            !isTranscriptOnlyOpenClawAssistantMessage(message))
        ) {
          // A completed turn also settles its earlier visible tool-call fragments.
          for (const toolReply of toolReplies) {
            toolReply.status = "complete";
          }
          toolReplies.length = 0;
        }
        if (reply && !childMessage && replyMessage?.model !== "protected-child") {
          delete reply.sources;
          delete reply.widgets;
        }
        reply = projected;
        replyMessage = message;
        if (completedReply && event.message.protectedTerminalCompletion === "source-reply") {
          // The widget stays with the model's preamble; the host delivered the note after it.
          reply = {
            id: typeof event.id === "string" ? event.id : `${id}:${messages.length}`,
            role: "assistant",
            text: transcriptText(event.message.content),
            status: "complete",
          };
          messages.push(reply);
          replyMessage = event.message;
        }
        if (status === "complete" && reply) {
          usageByReply?.set(reply.id, usage ?? null);
        }
      }
    }
    const visible = messages.filter(
      (message) =>
        message.role === "user" ||
        message.text.trim() ||
        message.widgets?.length ||
        message.status !== "failed",
    );
    const chat: ProtectedChat = {
      ...summary(entry),
      messages: visibleChatMessages(entry, visible),
    };
    return {
      chat,
      usage,
      ...(includeModelHistory ? { modelHistory: visible } : {}),
      ...(usageByReply && { usageByReply }),
    };
  };
  const readWithUsage = async (
    authority: ProtectedChatAuthority,
    id: string,
    admitted?: SessionEntry,
  ) => {
    const entry = admitted ?? (await readEntry(authority, id));
    if (entry.protectedSdkJournal) {
      const files = await createAuthorizedUserFiles({
        usersRoot: options.usersRoot,
        encryption: options.encryption,
        profileId: authority.profileId,
        assertCurrent: authority.assertCurrent,
        maxBytes: options.maxFileBytes,
      });
      try {
        const projection = await projectSdkJournalEntry(authority, id, files, entry);
        if (!projection) {
          throw new Error("The committed SDK journal could not be projected.");
        }
        const messages = visibleChatMessages(entry, projection.messages);
        return {
          chat: { ...summary(entry), messages },
          journalMessages: projection.messages,
          journalMessageTimes: projection.messageTimes,
          usage: sdkJournalReplyUsage(
            entry.protectedSdkJournal,
            entry.protectedSideForkedAt
              ? new Set(messages.map((message) => message.id))
              : undefined,
          ),
          entry,
        };
      } finally {
        files.dispose();
      }
    }
    const { events } = await readTranscriptSource(authority, id, entry);
    return { ...projectTranscriptSource(entry, events), entry };
  };
  const shareMessages = (messages: readonly ProtectedMessage[]) =>
    messages.map(({ id, role, text, status }) => ({ id, role, text, ...(status && { status }) }));
  const journalReportEvents = (messages: readonly ProtectedMessage[]) =>
    shareMessages(messages).map(({ id, role, text, status }) => ({
      id,
      type: "message",
      message: { role, content: text, status },
    }));
  const forkSdkJournal = async (input: {
    authority: ProtectedChatAuthority & { revalidate(): Promise<void>; signal: AbortSignal };
    parent: SessionEntry;
    entry: SessionEntry;
    files: AuthorizedUserFiles;
    scripts: Pick<ProtectedScriptBroker, "openNativeCopilot">;
  }) => {
    const { authority, parent, entry, files, scripts } = input;
    const source = parent.protectedSdkJournal;
    const projection = await projectSdkJournalEntry(authority, parent.sessionId, files, parent);
    const parentMessages = projection?.messages;
    const boundary =
      parentMessages?.findLastIndex(
        ({ role, status }) => role === "assistant" && status === "complete",
      ) ?? -1;
    const anchor = parentMessages?.[boundary];
    if (!source || !projection || !parentMessages || !anchor) {
      throw new ProtectedError(
        422,
        "side_unavailable",
        "Send a message in this chat before starting a side chat.",
      );
    }
    const omitted = parentMessages[boundary + 1];
    const cut = omitted && projection.userEventByMessageId.get(omitted.id);
    if (omitted && !cut) {
      throw new Error("The SDK journal has no event at the side-chat boundary.");
    }
    entry.protectedSideForkedAt = {
      messageId: anchor.id,
      messageCount: boundary + 1,
      eventCount: 0,
    };
    const assertParentCurrent = async () => {
      const current = await readEntry(authority, parent.sessionId);
      await authority.revalidate();
      if (current.protectedSdkJournal?.generation !== source.generation) {
        throw new ProtectedError(
          409,
          "chat_history_changed",
          "The parent chat changed. Retry the fork.",
        );
      }
    };
    const restore = openCommittedSdkJournal({ chatId: parent.sessionId, journal: source, files });
    let target: Awaited<ReturnType<typeof prepareSdkJournal>> | undefined;
    const session = await scripts.openNativeCopilot(
      { ...authority, memberId: authority.profileId, sessionId: entry.sessionId },
      {
        type: "open",
        historyOnly: true,
        model: "grogu-journal",
        sessionId: source.sdkSessionId,
        github: null,
        sparky: null,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      async (worker, readWorkerFence) => {
        await assertParentCurrent();
        target = await prepareSdkJournal({
          authority,
          chatId: entry.sessionId,
          firstEntry: entry,
          worker,
          readWorkerFence,
          files,
          retainForRecovery() {
            process.stderr.write("Side journal publication requires reconciliation.\n");
          },
        });
        return {
          leaseId: target.admission.leaseId,
          sdkSessionId: source.sdkSessionId,
          restore: { files: source.files, read: restore },
        };
      },
    );
    try {
      if (!target || !session.forkHistory || !session.sealJournal) {
        throw new Error("The admitted SDK worker cannot fork chat history.");
      }
      await session.forkHistory(cut);
      const sealed = await session.sealJournal();
      await target.publish(sealed.manifest, sealed.source.read, async (records) => {
        const identities = new Map(source.importedIdentities);
        const retained: typeof identities = new Map();
        async function* bind() {
          for await (const record of records) {
            const { event } = record;
            if (isRecord(event) && typeof event.id === "string") {
              const identity = identities.get(event.id);
              if (identity) {
                retained.set(event.id, identity);
              }
            }
            yield record;
          }
        }
        // Project with the parent ID so SDK-generated image IDs compare in the source namespace.
        const fork = await projectSdkJournal(parent.sessionId, bind(), identities);
        if (!isDeepStrictEqual(fork.messages, parentMessages.slice(0, boundary + 1))) {
          throw new Error("The SDK fork did not preserve the admitted history prefix.");
        }
        await assertParentCurrent();
        return [...retained];
      });
    } finally {
      target?.settle();
      await session.close();
    }
  };
  const readReportTranscript = async (authority: ProtectedChatAuthority, id: string) => {
    const source = await readTranscriptSource(authority, id);
    // Report evidence for a side chat excludes the inherited parent events.
    return { ...source, inherited: source.entry.protectedSideForkedAt?.eventCount ?? 0 };
  };
  return {
    env,
    agentId,
    storePath,
    scope,
    readEntry,
    withFeedbackWrite<T>(
      authority: ProtectedChatAuthority,
      chatId: string,
      signal: AbortSignal,
      write: () => Promise<T>,
    ) {
      return runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [chatId, scope(authority, chatId).sessionKey],
        signal,
        run: write,
      });
    },
    withExistingMainTarget<T>(
      authority: ProtectedChatAuthority,
      chatId: string,
      signal: AbortSignal,
      use: (lifecycleRevision: string, assertNativeCurrent: () => void) => Promise<T>,
    ) {
      if (!validId(chatId)) {
        return missing();
      }
      const { sessionKey } = scope(authority, chatId);
      return runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [chatId, sessionKey],
        signal,
        run: () =>
          withSessionEntriesFromStoreInWorker(
            { agentId, env, storePath, projection: "exact", sessionKeys: [sessionKey] },
            async ({ result, assertCurrent }) => {
              const entry: InternalSessionEntry = check(
                authority,
                chatId,
                result.entries.find((candidate) => candidate.sessionKey === sessionKey)?.entry,
              );
              if (
                entry.archivedAt !== undefined ||
                !entry.lifecycleRevision ||
                !isExactProtectedMainChat(entry, authority.profileId)
              ) {
                return missing();
              }
              return await use(entry.lifecycleRevision, assertCurrent);
            },
          ),
      });
    },
    prepareNewEntry,
    async admitFirstMessage(
      authority: ProtectedChatAuthority,
      entry: SessionEntry,
      input: Parameters<typeof protectedUserMessage>[0],
    ) {
      const id = entry.sessionId;
      const recorder = createUserTurnTranscriptRecorder({
        message: protectedUserMessage(input),
        target: {
          ...scope(authority, id),
          sessionId: id,
          expectedSessionId: id,
          initialSessionEntry: entry,
          sessionEntry: undefined,
        },
        assertOriginalInputCommit: authority.assertCurrent,
      });
      const saved = await recorder.persistApproved();
      if (!saved?.appended || !saved.sessionEntry) {
        throw new ProtectedError(409, "request_conflict", "Read the first turn before retrying.");
      }
      authority.assertCurrent();
      return { recorder, entry: saved.sessionEntry };
    },
    list,
    async automationRunChats(authority: ProtectedChatAuthority, automationId: string) {
      return (await ownedEntries(authority))
        .filter(
          (entry) =>
            entry.protectedAutomationRunId === automationId &&
            entry.protectedAuthoringKind === undefined,
        )
        .map(summary);
    },
    async hasAutomationRunHistory(authority: ProtectedChatAuthority, automationId: string) {
      authority.assertCurrent();
      const entries = await readSessionEntrySummariesInWorker({ agentId, env, storePath });
      authority.assertCurrent();
      return entries.some(({ entry }) => entry.protectedAutomationRunId === automationId);
    },
    async sideChatsOf(authority: ProtectedChatAuthority, parentId: string) {
      return (await list(authority)).filter((chat) => chat.side?.parentId === parentId);
    },
    read: async (authority: ProtectedChatAuthority, id: string) =>
      (await readWithUsage(authority, id)).chat,
    async readForTurn(
      authority: ProtectedChatAuthority,
      id: string,
      mainPostMode?: "send" | "reply",
    ) {
      const entry = await readEntry(authority, id);
      const main = isExactProtectedMainChat(entry, authority.profileId);
      const { events } = await readTranscriptSource(authority, id, entry);
      const { chat, modelHistory } = projectTranscriptSource(
        entry,
        events,
        entry.protectedSideForkedAt !== undefined,
      );
      const savedPosts = new Map<string, MainAutomationPosts>();
      if (main || modelHistory) {
        for (const event of events) {
          if (
            !isRecord(event) ||
            typeof event.id !== "string" ||
            !isRecord(event.message) ||
            event.message.role !== "user" ||
            !isRecord(event.message["__openclaw"])
          ) {
            continue;
          }
          const posts = event.message["__openclaw"].protectedMainAutomationPosts;
          if (posts === undefined) {
            continue;
          }
          if (
            !isRecord(posts) ||
            !(posts.through === null || typeof posts.through === "string") ||
            typeof posts.context !== "string"
          ) {
            throw new ProtectedError(
              500,
              "history_invalid",
              "Saved Main notification context is invalid.",
            );
          }
          savedPosts.set(event.id, { through: posts.through, context: posts.context });
        }
      }
      const conversation: ProtectedMessage[] = [];
      for (const message of modelHistory ?? chat.messages) {
        if (!message.automationAlert) {
          const context = savedPosts.get(message.id)?.context;
          conversation.push(
            context ? { ...message, text: protectedUserModelText(message.text, context) } : message,
          );
        }
      }
      if (
        !modelHistory ||
        !events.some(
          (event) => isRecord(event) && (event.type === "compaction" || event.type === "reset"),
        )
      ) {
        if (!main || !mainPostMode) {
          return { messages: chat.messages, modelHistory: conversation };
        }
        const priorTurn = chat.messages.findLast(({ role }) => role === "user");
        const lastAdmission = chat.messages.findLast((message) => savedPosts.has(message.id));
        const priorPosts = lastAdmission && savedPosts.get(lastAdmission.id);
        const through = priorPosts ? priorPosts.through : (priorTurn?.id ?? null);
        const boundary =
          through === null ? -1 : chat.messages.findIndex((message) => message.id === through);
        if (through !== null && boundary === -1) {
          throw new ProtectedError(
            500,
            "history_invalid",
            "The saved Main notification boundary is missing.",
          );
        }
        const posts =
          mainPostMode === "send"
            ? chat.messages
                .slice(boundary + 1)
                .filter(({ automationAlert }) => automationAlert)
                .slice(-10)
            : [];
        const automationPosts: MainAutomationPostSelection = {
          through: posts.at(-1)?.id ?? through,
          posts,
        };
        return { messages: chat.messages, modelHistory: conversation, automationPosts };
      }
      const branch = resolveParentForkSourceTranscript(events)?.branchEntries ?? [];
      const selected = Array.from(
        iterateSessionContextEntries(branch.filter(isIndexedSessionEntry)),
      );
      const retained = new Set(selected.map(({ entry: selectedEntry }) => selectedEntry.id));
      const boundary = selected[0]?.entry;
      const effectiveHistory = conversation.filter((message) => retained.has(message.id));
      if (boundary?.type === "compaction" && boundary.summary) {
        effectiveHistory.unshift({
          id: boundary.id,
          role: "assistant",
          text: `Summary of earlier conversation:\n${boundary.summary}`,
          status: "complete",
        });
      }
      return { messages: chat.messages, modelHistory: effectiveHistory };
    },
    readWithUsage: (authority: ProtectedChatAuthority, id: string) => readWithUsage(authority, id),
    async readCommittedToolTranscript(
      authority: ProtectedChatAuthority,
      sessionKey: string,
      expectedSessionId: string,
    ) {
      if (scope(authority, expectedSessionId).sessionKey !== sessionKey) {
        throw new Error("The chat changed after session access was granted.");
      }
      const entry = await readEntry(authority, expectedSessionId);
      if (!entry.protectedSdkJournal) {
        return undefined;
      }
      const { chat, journalMessageTimes } = await readWithUsage(
        authority,
        expectedSessionId,
        entry,
      );
      if (!journalMessageTimes) {
        throw new Error("The chat journal changed during session access.");
      }
      return chat.messages.map(({ id: messageId, role, text }) => ({
        id: messageId,
        role,
        text,
        timestamp: journalMessageTimes.get(messageId),
      }));
    },
    async readSdkJournalReceipt(
      authority: ProtectedChatAuthority,
      id: string,
      operationId: string,
    ) {
      const { chat, entry } = await readWithUsage(authority, id);
      const identity = entry.protectedSdkJournal?.importedIdentities?.find(
        ([, item]) => item.delivery?.operationId === operationId,
      )?.[1];
      if (!identity?.delivery) {
        return undefined;
      }
      const message = chat.messages.find((candidate) => candidate.id === identity.id);
      if (!message && !isHiddenSdkJournalOperation(identity)) {
        throw new Error("The stored journal delivery receipt does not resolve to a message.");
      }
      return {
        messageId: identity.id,
        completedAtMs: identity.delivery.completedAtMs,
        text: message?.text ?? "",
      };
    },
    commitSdkJournal,
    prepareSdkJournal,
    async prepareSdkJournalWarm(input: {
      authority: ProtectedChatAuthority;
      chatId: string;
      expectedGeneration: string;
      worker: SdkJournalWorkerFence;
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
    }) {
      const { authority, chatId, files } = input;
      const entry = await readEntry(authority, chatId);
      const journal = entry.protectedSdkJournal;
      if (entry.archivedAt !== undefined) {
        return missing();
      }
      if (
        !entry.lifecycleRevision ||
        journal?.generation !== input.expectedGeneration ||
        journal.lifecycleRevision !== entry.lifecycleRevision
      ) {
        throw new ProtectedError(
          409,
          "main_history_changed",
          "Chat history changed. Retry this turn.",
        );
      }
      const lease: SdkJournalLease = {
        ...input.worker,
        leaseId: randomUUID(),
        profileId: authority.profileId,
        chatId,
        lifecycleRevision: entry.lifecycleRevision,
        expected: { generation: journal.generation, sdkSessionId: journal.sdkSessionId },
      };
      return {
        lease,
        leaseId: lease.leaseId,
        sdkSessionId: journal.sdkSessionId,
        restore: {
          files: journal.files,
          read: openCommittedSdkJournal({ chatId, journal, files }),
        },
      };
    },
    async prepareSdkJournalTurn(input: {
      authority: ProtectedChatAuthority & { revalidate(): Promise<void> };
      chatId: string;
      expectedGeneration: string | null;
      resumeFirstRequestId?: string;
      firstEntry?: SessionEntry;
      worker: SdkJournalWorkerFence;
      readWorkerFence(): SdkJournalWorkerFence;
      restoredLease?: SdkJournalLease;
      files: AuthorizedUserFiles;
      retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
    }) {
      const { authority, chatId, files, firstEntry, ...fence } = input;
      const entry = firstEntry
        ? check(authority, chatId, firstEntry)
        : await readEntry(authority, chatId);
      if (entry.archivedAt !== undefined) {
        return missing();
      }
      let previous: StoredSdkJournal | undefined = entry.protectedSdkJournal;
      const checkpointsFirstMessage = previous === undefined;
      if (
        (previous?.generation ?? null) !== input.expectedGeneration ||
        (!previous && !firstEntry && !entry.protectedSdkJournalPending) ||
        (firstEntry && (previous || input.restoredLease))
      ) {
        throw new ProtectedError(
          409,
          "main_history_changed",
          "Chat history changed. Retry this turn.",
        );
      }
      if (!previous && !firstEntry) {
        await assertEmptyJournalSource(authority, entry);
        await authority.revalidate();
      }
      let before = await projectSdkJournalEntry(authority, chatId, files, entry);
      if (input.resumeFirstRequestId !== undefined) {
        const [user] = before?.messages ?? [];
        const eventId = user && before?.userEventByMessageId.get(user.id);
        const receipt = previous?.importedIdentities?.find(([id]) => id === eventId)?.[1];
        if (
          before?.messages.length !== 1 ||
          user?.role !== "user" ||
          user.requestId !== input.resumeFirstRequestId ||
          receipt?.nativeFirstMessage !== true
        ) {
          throw new ProtectedError(
            409,
            "main_history_changed",
            "Chat history changed. Retry this turn.",
          );
        }
      }
      const hasAdmittedFirstMessage =
        checkpointsFirstMessage || input.resumeFirstRequestId !== undefined;
      let custody = await prepareSdkJournal(input, input.restoredLease);
      if (
        custody.admission.expectedGeneration !== input.expectedGeneration ||
        (previous &&
          (!before || !custody.snapshot || !custody.read || !custody.admission.sdkSessionId))
      ) {
        custody.settle();
        throw new ProtectedError(
          409,
          "main_history_changed",
          "Chat history changed. Retry this turn.",
        );
      }
      return {
        opening: {
          leaseId: custody.admission.leaseId,
          ...(custody.snapshot &&
            custody.read && {
              sdkSessionId: custody.admission.sdkSessionId,
              restore: { files: custody.snapshot, read: custody.read },
            }),
        },
        ...(checkpointsFirstMessage && {
          async publishFirstMessage(
            manifest: unknown,
            readFile: Parameters<typeof custody.publish>[1],
            expected: {
              messageId: string;
              requestId: string;
              userText: string;
              attachments?: ProtectedMessage["attachments"];
              ownerTestSessionHash?: string;
            },
          ) {
            if (previous || !entry.lifecycleRevision) {
              throw new Error("The first SDK message was already admitted.");
            }
            try {
              previous = await custody.publish(manifest, readFile, async (records) => {
                const projected = await projectSdkJournal(chatId, records, undefined, {
                  firstMessageId: expected.messageId,
                });
                const [user] = projected.messages;
                const event = user && projected.userEventByMessageId.get(user.id);
                if (
                  projected.messages.length !== 1 ||
                  user?.role !== "user" ||
                  user.id !== expected.messageId ||
                  user.requestId !== expected.requestId ||
                  user.text !== expected.userText ||
                  !event ||
                  !sameSdkJournalImages(user.attachments, expected.attachments)
                ) {
                  throw new Error("The SDK journal did not publish the admitted first message.");
                }
                await authority.revalidate();
                return [
                  [
                    event,
                    {
                      id: user.id,
                      role: "user",
                      native: true,
                      nativeFirstMessage: true,
                      ...(projected.firstMessageCheckpointErrorId && {
                        firstMessageCheckpointErrorId: projected.firstMessageCheckpointErrorId,
                      }),
                      ...(expected.attachments && { attachments: expected.attachments }),
                      ...(expected.ownerTestSessionHash && {
                        ownerTestSessionHash: expected.ownerTestSessionHash,
                      }),
                    },
                  ],
                ];
              });
            } finally {
              custody.settle();
            }
            const committed = await readEntry(authority, chatId);
            before = await projectSdkJournalEntry(authority, chatId, files, committed);
            if (!before || committed.protectedSdkJournal?.generation !== previous.generation) {
              throw new Error("The committed first SDK message could not be recovered.");
            }
            previous = committed.protectedSdkJournal;
            const leaseId = custody.admission.leaseId;
            custody = await prepareSdkJournal(
              { authority, chatId, files, ...fence },
              {
                ...fence.worker,
                leaseId,
                profileId: authority.profileId,
                chatId,
                lifecycleRevision: entry.lifecycleRevision,
                expected: previous,
              },
            );
            return previous.generation;
          },
        }),
        async publish(
          manifest: unknown,
          readFile: Parameters<typeof custody.publish>[1],
          expected: {
            requestId: string;
            runId?: string;
            creationIntents?: readonly ProtectedAutomationStartRequest[];
            ownerTestSessionHash?: string;
            replyUsage?: SdkJournalImportedMessage["replyUsage"];
            userText: string;
            answer: string;
            attachments?: ProtectedMessage["attachments"];
            reply?: Pick<
              ProtectedMessage,
              | "answeringModel"
              | "requestedModel"
              | "fallbackReason"
              | "modelFallback"
              | "activity"
              | "activityOrder"
              | "widgets"
              | "files"
            >;
          },
        ) {
          try {
            return await custody.publish(manifest, readFile, async (records) => {
              const projected = await projectSdkJournal(
                chatId,
                records,
                previous?.importedIdentities && new Map(previous.importedIdentities),
              );
              const [user, assistant] = projected.messages.slice(-2);
              const nativeUser = user && projected.userEventByMessageId.get(user.id);
              const nativeReply = assistant && projected.replyEventByMessageId.get(assistant.id);
              if (
                !isDeepStrictEqual(
                  projected.messages.slice(0, hasAdmittedFirstMessage ? -1 : -2),
                  before?.messages ?? [],
                ) ||
                user?.role !== "user" ||
                user.text !== expected.userText ||
                user.requestId !== expected.requestId ||
                assistant?.role !== "assistant" ||
                assistant.status !== "complete" ||
                assistant.text !== expected.answer ||
                !nativeUser ||
                !nativeReply ||
                !sdkJournalTailBoundary(projected, user.id, assistant.id) ||
                !sameSdkJournalImages(user.attachments, expected.attachments)
              ) {
                throw new Error(
                  "The SDK journal did not preserve chat history and the completed turn.",
                );
              }
              await authority.revalidate();
              return [
                ...(previous?.importedIdentities ?? []),
                ...(!hasAdmittedFirstMessage
                  ? [
                      [
                        nativeUser,
                        {
                          id: user.id,
                          role: "user",
                          native: true,
                          attachments: expected.attachments,
                          ...(expected.ownerTestSessionHash && {
                            ownerTestSessionHash: expected.ownerTestSessionHash,
                          }),
                        },
                      ] as const,
                    ]
                  : []),
                [
                  nativeReply,
                  {
                    id: assistant.id,
                    role: "assistant",
                    native: true,
                    runId: expected.runId,
                    ...(expected.ownerTestSessionHash && {
                      ownerTestSessionHash: expected.ownerTestSessionHash,
                    }),
                    ...(expected.creationIntents?.length && {
                      creationIntents: expected.creationIntents,
                    }),
                    replyUsage: expected.replyUsage,
                    ...expected.reply,
                  },
                ],
              ];
            });
          } finally {
            custody.settle();
          }
        },
      };
    },
    async editSdkJournal(input: {
      authority: ProtectedChatAuthority & { revalidate(): Promise<void>; signal: AbortSignal };
      chatId: string;
      files: AuthorizedUserFiles;
      scripts: Pick<ProtectedScriptBroker, "openNativeCopilot">;
      retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
      edit:
        | {
            type: "import";
            notificationTargets: readonly string[];
            linkedMessageTargets?: readonly string[];
            version?: string;
            verifyOnly?: true;
            prepareCompaction?: () => Promise<NativeJournalCompactionRoute>;
            inspectCompactionRequest?: (body: string) => Promise<never>;
            report?: (facts: {
              legacyCount?: number;
              importedCount?: number;
              prefixCheck?: "passed" | "failed";
              importMs?: number;
              prefixCheckMs?: number;
              journalVersionAfter?: string;
            }) => void;
          }
        | {
            type: "append";
            operationId: string;
            expectedLifecycleRevision?: string | null;
            message: ReturnType<typeof mainJournalPost>;
          }
        | {
            type: "truncate";
            generation: string;
            version?: string;
            userMessageId: string;
            replyMessageId: string;
            ownerTestSessionHash?: string;
          };
      admittedTurn?: ProtectedChatWriteAdmission;
    }) {
      const { chatId, files, scripts, edit } = input;
      const caller = input.authority;
      const { sessionKey } = scope(caller, chatId);
      const verifyOnly = edit.type === "import" && edit.verifyOnly === true;
      const current = await readEntry(caller, chatId);
      if (edit.type !== "import" && current.archivedAt !== undefined) {
        return missing();
      }
      const editUnderLock = () =>
        runExclusiveSessionLifecycle({
          scope: storePath,
          identities: [chatId, sessionKey],
          signal: caller.signal,
          run: async () => {
            await caller.revalidate();
            const entry = await readEntry(caller, chatId);
            if (edit.type !== "import" && entry.archivedAt !== undefined) {
              return missing();
            }
            if (edit.type === "import" && entry.protectedSdkJournal) {
              throw new ProtectedError(
                409,
                "chat_conflict",
                "Chat history is already in the SDK journal.",
              );
            }
            if (
              edit.type !== "append" &&
              edit.version !== undefined &&
              edit.version !== String(entry.updatedAt)
            ) {
              throw new ProtectedError(
                412,
                "version_mismatch",
                "Reload the chat before changing its history.",
              );
            }
            if (
              edit.type === "append" &&
              edit.expectedLifecycleRevision !== undefined &&
              edit.expectedLifecycleRevision !== (entry.lifecycleRevision ?? null)
            ) {
              throw new ProtectedError(
                409,
                "delivery_pending",
                "The Research destination was replaced.",
              );
            }
            if (
              edit.type === "truncate" &&
              entry.protectedSdkJournal?.generation !== edit.generation
            ) {
              throw new ProtectedError(
                412,
                "version_mismatch",
                "Reload the chat before deleting the turn.",
              );
            }
            const legacyTarget = { ...scope(caller, chatId), sessionId: chatId };
            const legacyWatermark =
              edit.type === "import"
                ? await readSessionTranscriptWatermarkAsync(legacyTarget)
                : undefined;
            const legacy =
              edit.type === "import"
                ? await readTranscriptSource(caller, chatId, entry)
                : undefined;
            const branch =
              legacy && resolveParentForkSourceTranscript(legacy.events)?.branchEntries;
            const boundary =
              branch &&
              iterateSessionContextEntries(branch.filter(isIndexedSessionEntry)).next().value
                ?.entry;
            const compact = boundary?.type === "compaction" || boundary?.type === "reset";
            const compactionRoute =
              compact && edit.type === "import" ? await edit.prepareCompaction?.() : undefined;
            if (edit.type === "import" && edit.inspectCompactionRequest && !compact) {
              throw new ProtectedError(
                409,
                "journal_compaction_not_needed",
                "This chat has no legacy compaction boundary.",
              );
            }
            if (compact && !compactionRoute) {
              throw new ProtectedError(
                503,
                "unavailable",
                "A member model route is required to compact this imported history.",
              );
            }
            const legacyProjection =
              legacy && projectTranscriptSource(entry, legacy.events, true, true);
            const empty =
              edit.type === "append" &&
              !entry.protectedSdkJournal &&
              entry.protectedSdkJournalPending;
            if (empty) {
              await assertEmptyJournalSource(caller, entry);
              await caller.revalidate();
            }
            const source = legacyProjection
              ? (legacyProjection.modelHistory ?? legacyProjection.chat.messages)
              : empty
                ? []
                : (await projectSdkJournalEntry(caller, chatId, files, entry))?.messages;
            if (edit.type === "import" && source) {
              edit.report?.({ legacyCount: source.length, importedCount: 0 });
            }
            if (!source) {
              throw new ProtectedError(
                409,
                "chat_conflict",
                "Chat history is not in the SDK journal.",
              );
            }
            const previousJournal = entry.protectedSdkJournal;
            if (
              edit.type === "truncate" &&
              edit.ownerTestSessionHash !== undefined &&
              ![edit.userMessageId, edit.replyMessageId].every((id) =>
                previousJournal?.importedIdentities?.some(
                  ([, item]) =>
                    item.id === id &&
                    item.native &&
                    item.ownerTestSessionHash === edit.ownerTestSessionHash,
                ),
              )
            ) {
              throw new ProtectedError(
                403,
                "forbidden",
                "Only this test session's own Main turn can be deleted.",
              );
            }
            if (
              edit.type === "truncate" &&
              previousJournal?.importedIdentities?.some(
                ([, item]) => item.id === edit.replyMessageId && item.creationIntents?.length,
              )
            ) {
              throw new ProtectedError(
                409,
                "main_tail_changed",
                "This reply holds an automation request. No history was changed.",
              );
            }
            if (
              edit.type === "append" &&
              previousJournal?.importedIdentities?.some(
                ([, identity]) => identity.delivery?.operationId === edit.operationId,
              )
            ) {
              return previousJournal;
            }
            let custody: Awaited<ReturnType<typeof prepareSdkJournal>> | undefined;
            const copilot = compactionRoute?.provider === "github-copilot" ? compactionRoute : null;
            const sparky = compactionRoute?.provider === "sparky" ? compactionRoute.route : null;
            const editorAuthority = {
              ...caller,
              memberId: caller.profileId,
              sessionId: chatId,
              ...(copilot && {
                assertCurrent() {
                  caller.assertCurrent();
                  copilot.assertCurrent();
                },
                async revalidate() {
                  await caller.revalidate();
                  await copilot.revalidate();
                },
              }),
            };
            const session = await scripts.openNativeCopilot(
              editorAuthority,
              {
                type: "open",
                historyOnly: true,
                model: sparky ? `sparky/${sparky.model}` : (copilot?.model ?? "grogu-journal"),
                sessionId: randomUUID(),
                github: copilot?.github ?? null,
                sparky: sparky ? { model: sparky.model } : null,
                ...(compactionRoute && { historyCompaction: true }),
              },
              sparky ?? undefined,
              undefined,
              undefined,
              undefined,
              async (worker, readWorkerFence) => {
                custody = await prepareSdkJournal({
                  ...input,
                  authority: editorAuthority,
                  worker,
                  readWorkerFence,
                  ...(edit.type === "import" && { requireUnimported: true }),
                  ...(verifyOnly && { verifyOnly: true }),
                  ...(edit.type === "import" && {
                    onCommitted: (generation) => edit.report?.({ journalVersionAfter: generation }),
                  }),
                  ...(edit.type === "truncate" && { truncateTail: edit }),
                });
                return {
                  leaseId: custody.admission.leaseId,
                  sdkSessionId: custody.admission.sdkSessionId,
                  ...(custody.snapshot &&
                    custody.read && {
                      restore: { files: custody.snapshot, read: custody.read },
                    }),
                };
              },
            );
            try {
              if (!custody || !session.sealJournal) {
                throw new Error("The SDK journal edit was not admitted.");
              }
              let verify: NonNullable<Parameters<typeof publishSdkJournalSnapshot>[0]["verify"]>;
              if (edit.type === "import") {
                const importStarted = performance.now();
                if (!session.importHistoryMessage) {
                  throw new Error("The admitted SDK worker cannot import chat history.");
                }
                const importHistoryMessage = session.importHistoryMessage.bind(session);
                const deliveries = new Map<
                  string,
                  { operationId: string; completedAtMs: number }
                >();
                const operations = new Map<
                  string,
                  NonNullable<SdkJournalImportedMessage["operation"]>
                >();
                const sourceRuns = new Map<string, Set<string>>();
                const order = new Map<string, number>();
                const toolRequests = new Map<
                  string,
                  { sourceTurnId: string; requests: NativeHistoryToolRequest[]; text: string }
                >();
                const pendingTools = new Map<string, { callId: string; sourceTurnId: string }>();
                const toolResults: {
                  index: number;
                  toolCallId: string;
                  turnId: string;
                  success: boolean;
                  text: string;
                }[] = [];
                const branchIds = compactionRoute
                  ? new Set(branch?.filter(isIndexedSessionEntry).map(({ id }) => id))
                  : null;
                let sourceTurnId = randomUUID();
                for (const [index, event] of (legacy?.events ?? []).entries()) {
                  if (isRecord(event) && typeof event.id === "string" && isRecord(event.message)) {
                    order.set(event.id, index);
                    const operation = readJournalOperation(event.message);
                    if (operation) {
                      operations.set(event.id, operation);
                    }
                    const receipt = readRunUsageReceipt(event.message);
                    if (
                      index >= (entry.protectedSideForkedAt?.eventCount ?? 0) &&
                      typeof receipt?.responseId === "string" &&
                      typeof receipt.runId === "string"
                    ) {
                      const runs = sourceRuns.get(receipt.responseId) ?? new Set<string>();
                      runs.add(receipt.runId);
                      sourceRuns.set(receipt.responseId, runs);
                    }
                    if (branchIds?.has(event.id)) {
                      const message = event.message;
                      if (message.role === "user") {
                        sourceTurnId = randomUUID();
                      } else if (message.role === "assistant" && Array.isArray(message.content)) {
                        const requests: NativeHistoryToolRequest[] = [];
                        for (const block of message.content) {
                          if (!isRecord(block) || block.type !== "toolCall") {
                            continue;
                          }
                          if (
                            typeof block.id !== "string" ||
                            typeof block.name !== "string" ||
                            !isRecord(block.arguments) ||
                            pendingTools.has(block.id)
                          ) {
                            throw new Error(
                              "A legacy SDK import contains an invalid tool invocation.",
                            );
                          }
                          const toolCallId = randomUUID();
                          pendingTools.set(block.id, { callId: toolCallId, sourceTurnId });
                          requests.push({
                            name: block.name,
                            toolCallId,
                            arguments: block.arguments,
                          });
                        }
                        if (requests.length) {
                          toolRequests.set(event.id, {
                            sourceTurnId,
                            requests,
                            text: transcriptText(message.content),
                          });
                        }
                      } else if (message.role === "toolResult") {
                        const sourceId = message.toolCallId;
                        const call =
                          typeof sourceId === "string" ? pendingTools.get(sourceId) : undefined;
                        if (
                          !call ||
                          typeof sourceId !== "string" ||
                          (Array.isArray(message.content) &&
                            message.content.some(
                              (block) => !isRecord(block) || block.type !== "text",
                            ))
                        ) {
                          throw new Error(
                            "A legacy SDK import contains an unsupported tool result.",
                          );
                        }
                        pendingTools.delete(sourceId);
                        toolResults.push({
                          index,
                          toolCallId: call.callId,
                          turnId: call.sourceTurnId,
                          success: message.isError !== true,
                          text: transcriptText(message.content),
                        });
                      }
                    }
                  }
                  if (
                    isRecord(event) &&
                    typeof event.id === "string" &&
                    isRecord(event.message) &&
                    event.message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
                    event.message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
                    typeof event.message.idempotencyKey === "string" &&
                    typeof event.message.timestamp === "number" &&
                    Number.isSafeInteger(event.message.timestamp)
                  ) {
                    deliveries.set(event.id, {
                      operationId: event.message.idempotencyKey,
                      completedAtMs: event.message.timestamp,
                    });
                  }
                }
                if (pendingTools.size) {
                  throw new Error("A legacy SDK import contains an unfinished tool invocation.");
                }
                const expected: Parameters<typeof verifySdkJournalImport>[1][number][] = [];
                const expectedTools: SdkJournalImportedToolEvent[] = [];
                const hidden = [...operations]
                  .filter(([, operation]) => isHiddenSdkJournalOperation({ operation }))
                  .map(([id]) => ({
                    id,
                    role: "assistant" as const,
                    text: "",
                    status: "complete" as const,
                  }));
                const sourceIds = new Set(source.map(({ id }) => id));
                const modelOnly = [...toolRequests]
                  .filter(([id]) => !sourceIds.has(id))
                  .map(([id, { text }]) => ({
                    id,
                    text,
                    role: "assistant" as const,
                    modelOnly: true as const,
                  }));
                const importMessages: (ProtectedMessage & { modelOnly?: true })[] =
                  hidden.length || modelOnly.length
                    ? [...source, ...hidden, ...modelOnly].toSorted(
                        (a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity),
                      )
                    : source;
                let resultIndex = 0;
                const importResultsBefore = async (index: number) => {
                  for (
                    let result = toolResults[resultIndex];
                    result && result.index < index;
                    result = toolResults[resultIndex]
                  ) {
                    const { toolCallId, success, text, turnId } = result;
                    resultIndex++;
                    await importHistoryMessage({
                      role: "tool",
                      phase: "complete",
                      sourceTurnId: turnId,
                      toolCallId,
                      success,
                      text,
                    });
                    expectedTools.push({
                      type: "tool.execution_complete",
                      afterMessageCount: expected.length,
                      toolCallId,
                      success,
                      text,
                      turnId,
                    });
                  }
                };
                let importedCount = 0;
                for (const message of importMessages) {
                  await importResultsBefore(order.get(message.id) ?? Infinity);
                  const images = [];
                  const calls = toolRequests.get(message.id);
                  if (message.role === "user") {
                    for (const attachment of message.attachments ?? []) {
                      if (attachment.kind !== "image") {
                        await caller.revalidate();
                        const stat = await files.stat(attachmentPath(attachment));
                        if (!stat.isFile || stat.size !== attachment.size) {
                          throw new Error(
                            "A saved chat attachment could not be verified before import.",
                          );
                        }
                        continue;
                      }
                      const image = await readSavedAttachmentImage(
                        files,
                        attachment,
                        caller.revalidate,
                      );
                      if (!image) {
                        throw new Error("A saved chat image could not be verified before import.");
                      }
                      images.push({
                        bytes: Buffer.from(image.data, "base64"),
                        mimeType: image.mimeType,
                      });
                    }
                    await importHistoryMessage({
                      role: "user",
                      text: message.text,
                      images,
                    });
                  } else {
                    await importHistoryMessage({
                      role: "assistant",
                      text: message.text,
                      messageId: randomUUID(),
                      ...(calls && {
                        sourceTurnId: calls.sourceTurnId,
                        toolRequests: calls.requests,
                      }),
                    });
                  }
                  const replyUsage = legacyProjection?.usageByReply?.get(message.id);
                  const runIds = sourceRuns.get(message.id);
                  expected.push({
                    ...message,
                    ...(deliveries.has(message.id) && { delivery: deliveries.get(message.id) }),
                    ...(operations.has(message.id) && { operation: operations.get(message.id) }),
                    ...(replyUsage !== undefined && { replyUsage }),
                    ...(runIds && { sourceRunIds: [...runIds] }),
                    ...(calls && {
                      sourceTurnId: calls.sourceTurnId,
                      toolRequests: calls.requests,
                    }),
                    nativeImages: images.map(({ bytes, mimeType }) => ({
                      mimeType,
                      sha256: createHash("sha256").update(bytes).digest("hex"),
                    })),
                  });
                  if (calls) {
                    const turnId = calls.sourceTurnId;
                    for (const request of calls.requests) {
                      await importHistoryMessage({
                        role: "tool",
                        phase: "start",
                        sourceTurnId: turnId,
                        request,
                        text: "",
                      });
                      expectedTools.push({
                        type: "tool.execution_start",
                        afterMessageCount: expected.length,
                        request,
                        turnId,
                      });
                    }
                  }
                  if (
                    !message.modelOnly &&
                    !isHiddenSdkJournalOperation({ operation: operations.get(message.id) })
                  ) {
                    edit.report?.({ importedCount: ++importedCount });
                  }
                }
                await importResultsBefore(Infinity);
                if (compactionRoute) {
                  if (!session.compactHistory) {
                    throw new Error(
                      "The admitted SDK worker cannot compact imported chat history.",
                    );
                  }
                  const inspectCompactionRequest = edit.inspectCompactionRequest;
                  await session.compactHistory(
                    inspectCompactionRequest &&
                      (async (body) => {
                        if (
                          !isDeepStrictEqual(
                            legacyWatermark,
                            await readSessionTranscriptWatermarkAsync(legacyTarget),
                          )
                        ) {
                          throw new ProtectedError(
                            409,
                            "main_history_changed",
                            "Chat history changed during the compaction preflight.",
                          );
                        }
                        await caller.revalidate();
                        return inspectCompactionRequest(body);
                      }),
                  );
                }
                edit.report?.({ importMs: Math.round(performance.now() - importStarted) });
                verify = async (records) => {
                  const started = performance.now();
                  try {
                    const identities = await verifySdkJournalImport(
                      chatId,
                      expected,
                      records,
                      [
                        ...new Set([
                          ...edit.notificationTargets,
                          ...source.flatMap(({ id, automationAlert }) =>
                            automationAlert ? [id] : [],
                          ),
                        ]),
                      ],
                      edit.linkedMessageTargets,
                      compactionRoute && expectedTools,
                    );
                    if (
                      !isDeepStrictEqual(
                        legacyWatermark,
                        await readSessionTranscriptWatermarkAsync(legacyTarget),
                      )
                    ) {
                      throw new ProtectedError(
                        409,
                        "main_history_changed",
                        "Chat history changed during import. No history was replaced.",
                      );
                    }
                    await editorAuthority.revalidate();
                    edit.report?.({
                      prefixCheck: "passed",
                      prefixCheckMs: Math.round(performance.now() - started),
                    });
                    return identities;
                  } catch (error) {
                    edit.report?.({
                      prefixCheck: "failed",
                      prefixCheckMs: Math.round(performance.now() - started),
                    });
                    throw error;
                  }
                };
              } else if (edit.type === "append") {
                if (!session.importHistoryMessage) {
                  throw new Error("The admitted SDK worker cannot append a Main post.");
                }
                const next = {
                  ...edit.message,
                  id: randomUUID(),
                  role: "assistant" as const,
                  delivery: { operationId: edit.operationId, completedAtMs: Date.now() },
                };
                await session.importHistoryMessage({
                  role: "assistant",
                  text: next.text,
                  messageId: next.id,
                });
                verify = async (records) => {
                  const identities = await verifySdkJournalAppend({
                    chatId,
                    next,
                    previous: source,
                    identities: previousJournal?.importedIdentities ?? [],
                    records,
                  });
                  await caller.revalidate();
                  return identities;
                };
              } else {
                if (!custody.truncateEventId || !session.truncateHistory) {
                  throw new Error("The admitted SDK worker cannot truncate Main history.");
                }
                await session.truncateHistory(custody.truncateEventId);
                const retained = entry.protectedSdkJournal?.importedIdentities?.filter(
                  ([, identity]) =>
                    identity.id !== edit.userMessageId && identity.id !== edit.replyMessageId,
                );
                verify = async (records) => {
                  const projection = await projectSdkJournal(
                    chatId,
                    records,
                    retained && new Map(retained),
                  );
                  if (!isDeepStrictEqual(projection.messages, source.slice(0, -2))) {
                    throw new Error(
                      "Native truncation changed messages outside the admitted Main tail.",
                    );
                  }
                  await caller.revalidate();
                  return retained;
                };
              }
              const sealed = await session.sealJournal();
              return await custody.publish(sealed.manifest, sealed.source.read, verify);
            } finally {
              custody?.settle();
              await session.close();
            }
          },
        });
      if (edit.type === "append") {
        return await withTrackedChatWrite(caller, current, editUnderLock, input.admittedTurn);
      }
      const admission = await options.chatDisclosures?.closeTrackedAdmission(
        { ownerProfileId: caller.profileId, chatId },
        caller.signal,
        "refuse_active_writes",
      );
      if (admission?.status !== "closed") {
        throw new ProtectedError(409, "chat_busy", "The chat is busy. No history was changed.");
      }
      try {
        return await editUnderLock();
      } finally {
        admission.reopen();
      }
    },
    // Run under the same exclusive chat admission as publication, with fresh file authority.
    async reconcileSdkJournal(input: {
      authority: ProtectedChatAuthority;
      chatId: string;
      lifecycleRevision: string;
      previous: SdkJournalGeneration | null;
      staged: SdkJournalGeneration;
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "remove">;
      assertWriterSettled(): void;
    }) {
      const { authority, chatId, lifecycleRevision, previous, staged, files } = input;
      const assertCurrent = () => {
        authority.assertCurrent();
        files.assertCurrent();
        input.assertWriterSettled();
      };
      assertCurrent();
      if (
        !validId(chatId) ||
        !validId(staged.generation) ||
        !validId(staged.sdkSessionId) ||
        (previous &&
          (!validId(previous.generation) ||
            previous.generation === staged.generation ||
            previous.sdkSessionId !== staged.sdkSessionId))
      ) {
        throw new Error("Invalid SDK journal recovery candidates.");
      }
      let winner: SdkJournalGeneration | null | undefined;
      // A read-only worker could return the old pointer while a retained writer is settling.
      await patchSessionEntryCore(
        scope(authority, chatId),
        (candidate) => {
          const entry = check(authority, chatId, candidate);
          const current = entry.protectedSdkJournal;
          if (
            entry.lifecycleRevision !== lifecycleRevision ||
            (current && current.lifecycleRevision !== lifecycleRevision)
          ) {
            throw new Error("The SDK journal recovery belongs to a different chat lifecycle.");
          }
          winner = current ?? null;
          return null;
        },
        { workerGuard: { assertCurrent } },
      );
      assertCurrent();
      if (winner === undefined) {
        return missing();
      }
      const matches = (expected: SdkJournalGeneration | null) =>
        winner?.generation === expected?.generation &&
        winner?.sdkSessionId === expected?.sdkSessionId;
      const obsolete = matches(staged) ? previous : matches(previous) ? staged : undefined;
      if (obsolete === undefined) {
        throw new Error("The committed SDK journal matches neither recovery candidate.");
      }
      if (obsolete !== null) {
        assertCurrent();
        await retireSdkJournalGeneration(files, chatId, obsolete);
      }
      assertCurrent();
      return winner;
    },
    async readSdkJournalProjection(
      authority: ProtectedChatAuthority,
      id: string,
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">,
    ) {
      return await projectSdkJournalEntry(authority, id, files, await readEntry(authority, id));
    },
    async readSdkJournalImage(
      authority: ProtectedChatAuthority,
      id: string,
      filename: string,
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">,
      revalidate: () => Promise<void>,
    ) {
      const entry = await readEntry(authority, id);
      const journal = entry.protectedSdkJournal;
      if (!journal) {
        return missing();
      }
      const projection = await projectSdkJournalEntry(authority, id, files, entry);
      const image = projection?.images.get(filename);
      if (
        !image ||
        image.metadata.size > protectedAttachmentPolicy(options.maxFileBytes).maxImageBytes
      ) {
        return missing();
      }
      const bytes = await readCommittedSdkJournalImage({ chatId: id, journal, files }, image);
      await revalidate();
      const current = await readEntry(authority, id);
      files.assertCurrent();
      if (
        current.protectedSdkJournal?.generation !== journal.generation ||
        current.lifecycleRevision !== journal.lifecycleRevision
      ) {
        return missing();
      }
      return { bytes, mimeType: image.metadata.mimeType };
    },
    clearSdkJournalProjection: sdkProjection.clear,
    async readOwnerReportChat(authority: ProtectedChatAuthority, id: string, responseId?: string) {
      const entry = await readEntry(authority, id);
      if (entry.protectedSdkJournal) {
        const { chat, usage } = await readWithUsage(authority, id, entry);
        const runIds = new Set(
          entry.protectedAutomationRunId && responseId !== undefined
            ? (entry.protectedSdkJournal.importedIdentities ?? []).flatMap(([, identity]) =>
                identity.id !== responseId ? [] : sdkJournalSourceRuns(identity),
              )
            : [],
        );
        // Raw SDK records can contain private prompt context and provider tool arguments.
        return {
          chat,
          usage,
          transcript: undefined,
          runId: runIds.size === 1 ? runIds.values().next().value : undefined,
        };
      }
      const { events } = await readTranscriptSource(authority, id, entry);
      const runIds = new Set<string>();
      if (entry.protectedAutomationRunId && responseId !== undefined) {
        for (const event of events.slice(entry.protectedSideForkedAt?.eventCount ?? 0)) {
          if (!isRecord(event) || !isRecord(event.message)) {
            continue;
          }
          const receipt = readRunUsageReceipt(event.message);
          if (receipt?.responseId === responseId && typeof receipt.runId === "string") {
            runIds.add(receipt.runId);
          }
        }
      }
      return {
        ...projectTranscriptSource(entry, events),
        transcript: events,
        runId: runIds.size === 1 ? runIds.values().next().value : undefined,
      };
    },
    async creationOperations(
      authority: ProtectedChatAuthority,
      id: string,
    ): Promise<
      {
        request?: ProtectedAutomationStartRequest;
        receipt?: ProtectedAutomationCreationReceipt;
      }[]
    > {
      const entry = await readEntry(authority, id);
      const intents = (entry.protectedSdkJournal?.importedIdentities ?? []).flatMap(
        ([, identity]) => (identity.creationIntents ?? []).map((request) => ({ request })),
      );
      const operations = await readConversationOperations(authority, id, entry);
      return [
        ...intents,
        ...operations.flatMap<{
          request?: ProtectedAutomationStartRequest;
          receipt?: ProtectedAutomationCreationReceipt;
        }>((operation) =>
          operation?.kind === "creationIntent"
            ? [{ request: operation.request }]
            : operation?.kind === "creationReceipt"
              ? [{ receipt: operation.receipt }]
              : [],
        ),
      ];
    },
    async readMainCreationIntents(authority: ProtectedChatAuthority, id: string, runId: string) {
      const entry = await readEntry(authority, id);
      if (!isExactProtectedMainChat(entry, authority.profileId) || !entry.protectedSdkJournal) {
        return [];
      }
      return (entry.protectedSdkJournal.importedIdentities ?? []).flatMap(([, item]) =>
        item.runId === runId ? (item.creationIntents ?? []) : [],
      );
    },
    async appendConversationMessage(
      authority: ProtectedChatAuthority,
      id: string,
      input: {
        operationId: string;
        text: string;
        expectedLifecycleRevision?: string | null;
        allowRoutineAlert?: true;
        alert?: ProtectedAutomationAlert;
        creationIntent?: ProtectedAutomationStartRequest;
        creationReceipt?: ProtectedAutomationCreationReceipt;
        automationProposal?: ProtectedAutomationProposal;
        binding?: {
          requestId: string;
          request: ProtectedAutomationReplyRequest;
          context: ProtectedAutomationReplyContext;
        };
      },
      admittedTurn?: ProtectedChatWriteAdmission,
    ) {
      const entry = await readEntry(authority, id);
      if (
        input.expectedLifecycleRevision !== undefined &&
        input.expectedLifecycleRevision !== (entry.lifecycleRevision ?? null)
      ) {
        throw new ProtectedError(409, "delivery_pending", "The Research destination was replaced.");
      }
      const message: SessionTranscriptAssistantMessage & {
        protectedAutomationAlert?: ProtectedAutomationAlert;
        protectedAutomationCreateIntent?: ProtectedAutomationStartRequest;
        protectedAutomationCreated?: ProtectedAutomationCreationReceipt;
        protectedAutomationProposal?: ProtectedAutomationProposal;
        protectedReplyBinding?: typeof input.binding;
      } = {
        role: "assistant",
        content: input.text ? [{ type: "text", text: input.text }] : [],
        api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
        provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
        model: input.creationIntent
          ? "protected-automation-create-intent"
          : input.creationReceipt
            ? "protected-automation-created"
            : input.automationProposal
              ? "protected-automation-proposal"
              : input.alert
                ? "protected-automation-alert"
                : input.binding
                  ? "protected-reply-binding"
                  : "protected-research-update",
        usage: makeZeroUsageSnapshot(),
        stopReason: "stop",
        timestamp: Date.now(),
        ...(input.alert ? { protectedAutomationAlert: input.alert } : {}),
        ...(input.creationIntent ? { protectedAutomationCreateIntent: input.creationIntent } : {}),
        ...(input.creationReceipt ? { protectedAutomationCreated: input.creationReceipt } : {}),
        ...(input.automationProposal && { protectedAutomationProposal: input.automationProposal }),
        ...(input.binding ? { protectedReplyBinding: input.binding } : {}),
      };
      const { alert } = input;
      let committed: { messageId: string; completedAtMs: number; text: string } | undefined;
      const appendOptions: Parameters<typeof appendExactAssistantMessageToSessionTranscript>[0] = {
        ...scope(authority, id),
        expectedSessionId: id,
        expectedLifecycleRevision: entry.lifecycleRevision ?? null,
        idempotencyKey: input.operationId,
        assertCurrent: authority.assertCurrent,
        message,
        ...(alert
          ? {
              beforeMessageWrite: ({ message: pendingMessage }) => {
                if (pendingMessage.role !== "assistant") {
                  return null;
                }
                const text = mainAlertText(
                  transcriptText(pendingMessage.content),
                  alert,
                  input.allowRoutineAlert === true,
                );
                if (!text) {
                  throw new ProtectedError(
                    409,
                    "delivery_pending",
                    "There is no member-facing Main update.",
                  );
                }
                return { ...pendingMessage, content: [{ type: "text", text }] };
              },
            }
          : {}),
        onMessageCommitted: (receipt) => {
          if (
            !isRecord(receipt.message) ||
            typeof receipt.message.timestamp !== "number" ||
            !Number.isSafeInteger(receipt.message.timestamp) ||
            receipt.message.timestamp < 0
          ) {
            throw new ProtectedError(
              409,
              "delivery_pending",
              "The stored chat update has no native timestamp. Reconcile this operation.",
            );
          }
          committed = {
            messageId: receipt.messageId,
            completedAtMs: receipt.message.timestamp,
            text: transcriptText(receipt.message.content),
          };
        },
      };
      const saved = await withTrackedChatWrite(
        authority,
        entry,
        async () => {
          if ((await readEntry(authority, id)).protectedSdkJournal) {
            throw new ProtectedError(
              409,
              "delivery_pending",
              "Chat updates must use the SDK journal.",
            );
          }
          return await appendExactAssistantMessageToSessionTranscript(appendOptions);
        },
        admittedTurn,
      );
      authority.assertCurrent();
      if (!saved.ok || !committed || committed.messageId !== saved.messageId) {
        throw new ProtectedError(
          409,
          "delivery_pending",
          "The chat update was not confirmed. Retry the same operation.",
        );
      }
      return { ...saved, completedAtMs: committed.completedAtMs, text: committed.text };
    },
    async saveRunUsage(
      authority: ProtectedChatAuthority,
      id: string,
      result: {
        runId: string;
        responseId: string;
        parentLifecycleRevision: string | null;
        requests: readonly TerminalModelRequestMetadata[];
        activityDurations?: Readonly<Record<string, number>>;
      },
    ) {
      const tokens = aggregateSessionTranscriptUsage(
        result.requests.map((request) => ({
          usage: {
            input: request.inputTokens ?? undefined,
            output: request.outputTokens ?? undefined,
          },
        })),
      );
      const counters = {
        ...(result.requests.every((request) => request.inputTokens !== null) &&
        tokens?.inputTokens !== undefined &&
        Number.isSafeInteger(tokens.inputTokens) &&
        tokens.inputTokens > 0
          ? { inputTokens: tokens.inputTokens }
          : {}),
        ...(result.requests.every((request) => request.outputTokens !== null) &&
        tokens?.outputTokens !== undefined &&
        Number.isSafeInteger(tokens.outputTokens) &&
        tokens.outputTokens > 0
          ? { outputTokens: tokens.outputTokens }
          : {}),
      };
      const message = {
        role: "assistant",
        content: [],
        api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
        provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
        model: OPENCLAW_DELIVERY_MIRROR_MODEL,
        usage: makeZeroUsageSnapshot(),
        stopReason: "stop",
        timestamp: Date.now(),
        protectedRunUsage: {
          runId: result.runId,
          responseId: result.responseId,
          ...(result.requests.length === 0 ? { sourceOnly: true } : {}),
          ...counters,
          ...(result.activityDurations ? { activityDurations: result.activityDurations } : {}),
        },
      } satisfies SessionTranscriptAssistantMessage & {
        protectedRunUsage: {
          runId: string;
          responseId: string;
          inputTokens?: number;
          outputTokens?: number;
          sourceOnly?: boolean;
          // Older runtimes read only the token counters from this receipt.
          activityDurations?: Readonly<Record<string, number>>;
        };
      };
      const saved = await appendExactAssistantMessageToSessionTranscript({
        ...scope(authority, id),
        expectedSessionId: id,
        expectedLifecycleRevision: result.parentLifecycleRevision,
        idempotencyKey: `protected-run-usage:${result.runId}`,
        assertCurrent: authority.assertCurrent,
        message,
      });
      authority.assertCurrent();
      if (!saved.ok) {
        throw new ProtectedError(
          500,
          "save_failed",
          "The run's saved reply could not be recorded.",
        );
      }
    },
    async readRunSource(
      authority: ProtectedChatAuthority,
      source: {
        sessionKey: string;
        sessionId: string;
        lifecycleRevision: string | null;
        runId: string;
        boundResponseId?: string;
      },
    ) {
      if (scope(authority, source.sessionId).sessionKey !== source.sessionKey) {
        throw new ProtectedError(403, "forbidden", "The result source is outside this member.");
      }
      const entry = await readEntry(authority, source.sessionId);
      if ((entry.lifecycleRevision ?? null) !== source.lifecycleRevision) {
        throw new ProtectedError(409, "delivery_pending", "The result source was replaced.");
      }
      if (entry.protectedSdkJournal) {
        const ids = new Set(
          (entry.protectedSdkJournal.importedIdentities ?? []).flatMap(([, identity]) =>
            identity.role === "assistant" && sdkJournalSourceRuns(identity).includes(source.runId)
              ? [identity.id]
              : [],
          ),
        );
        if (
          ids.size > 1 ||
          (source.boundResponseId !== undefined && ids.size && !ids.has(source.boundResponseId))
        ) {
          throw new ProtectedError(
            409,
            "delivery_pending",
            "The result source association changed.",
          );
        }
        const responseId = source.boundResponseId ?? ids.values().next().value;
        if (!responseId) {
          return undefined;
        }
        const { chat } = await readWithUsage(authority, source.sessionId, entry);
        if (
          !chat.messages.some(
            ({ id, role, status }) =>
              id === responseId && role === "assistant" && status === "complete",
          )
        ) {
          throw new ProtectedError(
            409,
            "delivery_pending",
            "The result source reply is unavailable.",
          );
        }
        authority.assertCurrent();
        return { responseId };
      }
      const { events } = await readTranscriptSource(authority, source.sessionId, entry);
      const ownEvents = events.slice(entry.protectedSideForkedAt?.eventCount ?? 0);
      const responses = new Set<string>();
      for (const event of ownEvents) {
        if (!isRecord(event) || !isRecord(event.message)) {
          continue;
        }
        const receipt = readRunUsageReceipt(event.message);
        if (receipt?.runId === source.runId) {
          if (typeof receipt.responseId !== "string" || !receipt.responseId) {
            throw new ProtectedError(
              409,
              "delivery_pending",
              "The result source has no saved reply.",
            );
          }
          responses.add(receipt.responseId);
        }
      }
      if (
        responses.size > 1 ||
        (source.boundResponseId !== undefined &&
          responses.size === 1 &&
          !responses.has(source.boundResponseId))
      ) {
        throw new ProtectedError(409, "delivery_pending", "The result source association changed.");
      }
      // Only a persisted host binding can stand in for a pruned run receipt, not the reply.
      const responseId = source.boundResponseId ?? responses.values().next().value;
      if (responseId === undefined) {
        return undefined;
      }
      const response = projectTranscriptSource(
        { ...entry, protectedSideForkedAt: undefined },
        ownEvents,
      ).chat.messages.find((message) => message.id === responseId);
      if (!response || response.role !== "assistant" || response.status !== "complete") {
        throw new ProtectedError(
          409,
          "delivery_pending",
          "The result source reply is unavailable.",
        );
      }
      authority.assertCurrent();
      return { responseId: response.id };
    },
    async readReportChatSource(
      authority: ProtectedChatAuthority,
      id: string,
      reportAccess?: { submitting: true },
    ) {
      const current = await readEntry(authority, id);
      if (!reportAccess?.submitting && (await isOwnerPrivate(authority, id))) {
        return missing();
      }
      if (current.protectedSdkJournal) {
        const { chat, usage } = await readWithUsage(authority, id, current);
        return {
          chat,
          usage,
          events: journalReportEvents(chat.messages),
          source: "sdk-journal" as const,
        };
      }
      const { entry, events, inherited } = await readReportTranscript(authority, id);
      return {
        ...projectTranscriptSource(entry, events),
        events: events.slice(inherited),
        source: undefined,
      };
    },
    async readRetainedReportChatSource(
      authority: ProtectedChatAuthority,
      id: string,
      reference: TranscriptPrefix & { title: string; source?: "sdk-journal" },
    ) {
      if (reference.source === "sdk-journal") {
        const current = await readEntry(authority, id);
        if (!current.protectedSdkJournal || (await isOwnerPrivate(authority, id))) {
          return undefined;
        }
        const { chat } = await readWithUsage(authority, id, current);
        const events = readVerifiedTranscriptPrefix(journalReportEvents(chat.messages), reference);
        if (!events) {
          return undefined;
        }
        const messages = chat.messages.slice(0, events.length);
        return {
          chat: { ...chat, title: reference.title, messages },
          usage: sdkJournalReplyUsage(
            current.protectedSdkJournal,
            new Set(messages.map((message) => message.id)),
          ),
          events,
        };
      }
      if (await isOwnerPrivate(authority, id)) {
        return missing();
      }
      const { entry, events, inherited } = await readReportTranscript(authority, id);
      const verified = readVerifiedTranscriptPrefix(events, reference, inherited);
      if (!verified) {
        return undefined;
      }
      return {
        ...projectTranscriptSource(
          { ...entry, displayName: reference.title },
          events.slice(0, inherited + verified.length),
        ),
        events: verified,
      };
    },
    async readPinnedSharedChat(
      authority: ProtectedChatAuthority,
      id: string,
      reference: ProtectedChatSharePin,
    ): Promise<ProtectedChat | undefined> {
      const entry = await readEntry(authority, id);
      if (
        entry.protectedShareDisclosureEpoch !== reference.epoch ||
        (!isOrdinaryProtectedChat(entry) && !isExactProtectedMainChat(entry, authority.profileId))
      ) {
        return undefined;
      }
      const { title, updatedAt } = reference;
      if (reference.source === "sdk-journal") {
        if (!entry.protectedSdkJournal) {
          return undefined;
        }
        const { chat } = await readWithUsage(authority, id, entry);
        const messages = readVerifiedTranscriptPrefix(shareMessages(chat.messages), reference);
        const current = await readEntry(authority, id);
        return messages &&
          current.protectedShareDisclosureEpoch === reference.epoch &&
          current.protectedSdkJournal?.generation === entry.protectedSdkJournal.generation
          ? { id, title, updatedAt, version: String(updatedAt), messages }
          : undefined;
      }
      const events = await readDurableTranscriptPrefix(
        { ...scope(authority, id), sessionId: entry.sessionId },
        reference,
      );
      authority.assertCurrent();
      const verified = events && readVerifiedTranscriptPrefix(events, reference);
      if (!verified) {
        return undefined;
      }
      const { chat } = projectTranscriptSource(entry, verified);
      // Linked assets need separate version proof. Never enrich this projection from live files.
      return {
        id,
        title,
        updatedAt,
        version: String(updatedAt),
        messages: shareMessages(chat.messages),
      };
    },
    withRefreshedSharePin<T>(
      authority: ProtectedChatAuthority,
      id: string,
      lifecycleRevision: string,
      signal: AbortSignal,
      publish: (pin: ProtectedChatSharePin) => Promise<T>,
    ): Promise<T> {
      const target = { ...scope(authority, id), sessionId: id };
      return runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [id, target.sessionKey],
        signal,
        run: async () => {
          const entry = await readEntry(authority, id);
          const owns = (current: InternalSessionEntry) =>
            isExactProtectedOrdinaryChat(current, authority.profileId, id, lifecycleRevision) ||
            (current.sessionId === id &&
              current.lifecycleRevision === lifecycleRevision &&
              current.archivedAt === undefined &&
              isExactProtectedMainChat(current, authority.profileId));
          if (!owns(entry)) {
            return missing();
          }
          if (entry.protectedSdkJournal) {
            const generation = entry.protectedSdkJournal.generation;
            const { chat } = await readWithUsage(authority, id, entry);
            const messages = shareMessages(chat.messages);
            if (!messages.length) {
              throw new ProtectedError(
                409,
                "share_cutoff_unavailable",
                "No committed chat history is available to share.",
              );
            }
            const pin: ProtectedChatSharePin = {
              source: "sdk-journal",
              epoch: randomUUID(),
              generation: generation.replaceAll("-", ""),
              eventCount: messages.length,
              digest: digestTranscriptRecords(messages),
              title: chat.title,
              updatedAt: chat.updatedAt,
            };
            const installed = await patchSessionEntryCore(
              target,
              (current) =>
                owns(current) &&
                current.protectedSdkJournal?.generation === generation &&
                current.updatedAt === entry.updatedAt &&
                current.protectedShareDisclosureEpoch === entry.protectedShareDisclosureEpoch
                  ? { protectedShareDisclosureEpoch: pin.epoch }
                  : null,
              {
                preserveActivity: true,
                requireWriteSuccess: true,
                skipMaintenance: true,
                workerGuard: { assertCurrent: authority.assertCurrent },
              },
            );
            if (installed?.protectedShareDisclosureEpoch !== pin.epoch) {
              unavailable(
                "The service could not confirm the committed share cutoff. Try sharing again.",
              );
            }
            authority.assertCurrent();
            const result = await publish(pin);
            const current = await readEntry(authority, id);
            if (
              !owns(current) ||
              current.protectedShareDisclosureEpoch !== pin.epoch ||
              current.protectedSdkJournal?.generation !== generation
            ) {
              unavailable(
                "The service could not verify the refreshed chat share. Try sharing again.",
              );
            }
            return result;
          }
          const { generation, maxSeq } = await readSessionTranscriptWatermarkAsync(target);
          const { eventCount, maxSeq: statsSeq } = await readTranscriptStatsAsync(target);
          const events =
            generation && maxSeq === statsSeq
              ? await readDurableTranscriptPrefix(target, { generation, eventCount })
              : undefined;
          if (!generation || !events) {
            throw new ProtectedError(
              409,
              "share_cutoff_unavailable",
              "No committed chat history is available to share.",
            );
          }
          const { title, updatedAt } = summary(entry);
          const pin = {
            epoch: randomUUID(),
            generation,
            eventCount,
            digest: digestTranscriptRecords(events),
            title,
            updatedAt,
          };
          let cutoffCommitted = false;
          await patchSessionEntryCore(
            target,
            (current) =>
              owns(current) &&
              current.updatedAt === updatedAt &&
              current.displayName === entry.displayName &&
              current.protectedShareDisclosureEpoch === entry.protectedShareDisclosureEpoch
                ? { protectedShareDisclosureEpoch: pin.epoch }
                : null,
            {
              preserveActivity: true,
              requireWriteSuccess: true,
              skipMaintenance: true,
              workerGuard: {
                assertCurrent: authority.assertCurrent,
                shouldCommitIf: {
                  kind: "transcript",
                  sessionId: id,
                  generation,
                  leafEntryId: null,
                },
              },
              onCommitted: (committed, predicate) => {
                cutoffCommitted =
                  committed.protectedShareDisclosureEpoch === pin.epoch &&
                  predicate?.watermark.maxSeq === maxSeq;
              },
            },
          );
          if (!cutoffCommitted) {
            unavailable(
              "The service could not confirm the committed share cutoff. Try sharing again.",
            );
          }
          authority.assertCurrent();
          // A failed shared write must leave the native epoch in place: the old view cannot match it.
          const result = await publish(pin);
          const current = await readEntry(authority, id);
          const retained = await readDurableTranscriptPrefix(target, pin);
          if (
            !owns(current) ||
            current.protectedShareDisclosureEpoch !== pin.epoch ||
            !retained ||
            !readVerifiedTranscriptPrefix(retained, pin)
          ) {
            unavailable(
              "The service could not verify the refreshed chat share. Try sharing again.",
            );
          }
          authority.assertCurrent();
          return result;
        },
      });
    },
    capacityEntries,
    async saveLatestTurn(
      authority: ProtectedChatAuthority,
      id: string,
      lifecycleRevision: string | undefined,
      result: NonNullable<SessionEntry["protectedLatestTurn"]>,
      onlyIfLatest = false,
    ) {
      let committed = false;
      await applySessionEntryOperation(
        scope(authority, id),
        {
          kind: "fields",
          expected: {
            sessionId: id,
            createdVia: "plugin",
            createdActorProfileId: authority.profileId,
            lifecycleRevision,
            ...(onlyIfLatest && { protectedLatestTurnRunId: result.runId }),
          },
          patch: { protectedLatestTurn: result },
        },
        {
          preserveActivity: true,
          skipMaintenance: true,
          requireWriteSuccess: true,
          workerGuard: { assertCurrent: authority.assertCurrent },
          onCommitted: () => {
            committed = true;
          },
        },
      );
      authority.assertCurrent();
      if (!committed && !onlyIfLatest) {
        throw new ProtectedError(409, "chat_changed", "The chat changed before the turn settled.");
      }
    },
    async saveContextBudget(
      authority: ProtectedChatAuthority,
      id: string,
      result: {
        runId: string;
        responseId: string;
        contextSize: number;
        lifecycleRevision: string | null;
      },
    ) {
      const message = {
        role: "assistant",
        content: [],
        api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
        provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
        model: OPENCLAW_DELIVERY_MIRROR_MODEL,
        usage: makeZeroUsageSnapshot(),
        stopReason: "stop",
        timestamp: Date.now(),
        protectedContextBudget: { responseId: result.responseId, contextSize: result.contextSize },
      } satisfies SessionTranscriptAssistantMessage & {
        protectedContextBudget: { responseId: string; contextSize: number };
      };
      const saved = await appendExactAssistantMessageToSessionTranscript({
        ...scope(authority, id),
        expectedSessionId: id,
        expectedLifecycleRevision: result.lifecycleRevision,
        idempotencyKey: `protected-context-budget:${result.runId}`,
        message,
        assertCurrent: authority.assertCurrent,
      });
      authority.assertCurrent();
      if (!saved.ok) {
        throw new ProtectedError(500, "save_failed", "The context budget could not be saved.");
      }
    },
    async withFileAction<T>(
      authority: ProtectedChatAuthority,
      id: string,
      use: () => Promise<T>,
      admittedTurn?: ProtectedChatWriteAdmission,
    ) {
      const target = scope(authority, id);
      const run = () =>
        runExclusiveSessionLifecycle({
          scope: storePath,
          identities: [id, target.sessionKey],
          run: async () => {
            await readEntry(authority, id);
            authority.assertCurrent();
            return await use();
          },
        });
      if (!options.chatDisclosures) {
        return await run();
      }
      // Take custody before waiting for the native lock. The locked read still checks liveness.
      const entry = await readEntry(authority, id);
      return await withTrackedChatWrite(authority, entry, run, admittedTurn);
    },
    // The native runner writes the keyed member message before dispatching the model.
    async saveUserMessage(
      authority: ProtectedChatAuthority,
      id: string,
      input: {
        runId: string;
        text: string;
        timestamp: number;
        requestId?: string;
        attachments?: readonly PreparedAttachment[];
        mainAutomationPosts?: MainAutomationPosts;
        parentLifecycleRevision: string | null;
      },
    ) {
      const entry = await readEntry(authority, id);
      if (entry.protectedSdkJournal) {
        throw new ProtectedError(
          409,
          "main_history_changed",
          "Chat turns must use the SDK journal.",
        );
      }
      const chargeWrite = hasTranscriptWriteBudget();
      const turn = await persistSessionTranscriptTurn(scope(authority, id), {
        assertCurrent: authority.assertCurrent,
        expectedSessionId: id,
        expectedLifecycleRevision: input.parentLifecycleRevision,
        updateMode: "inline",
        touchSessionEntry: true,
        messages: [
          {
            message: protectedUserMessage({
              text: input.text,
              timestamp: input.timestamp,
              runId: input.runId,
              requestId: input.requestId,
              attachments: input.attachments,
              mainAutomationPosts: input.mainAutomationPosts,
            }),
            idempotencyLookup: "scan",
            ...(chargeWrite
              ? {
                  workerPreparation: {
                    prepareMessageAfterIdempotencyCheck: (candidate: unknown) => {
                      chargeTranscriptWrite(candidate);
                      return candidate;
                    },
                  },
                }
              : {}),
          },
        ],
      });
      authority.assertCurrent();
      if (turn.rejectedReason || !turn.messages[0]) {
        throw new ProtectedError(500, "save_failed", "The message could not be saved.");
      }
    },
    recoverTransient(assertCurrent: () => void) {
      return recoverTransientSessionEntries({
        agentId,
        env,
        storePath,
        assertCurrent,
        retireRegistry: ({
          sessionKey,
          sessionId,
          lifecycleRevision,
          parentSessionKey,
          assertCurrent: assertRecoveryCurrent,
        }) =>
          retireTransientSubagentRun({
            env,
            assertCurrent: assertRecoveryCurrent,
            childSessionKey: sessionKey,
            childSessionId: sessionId,
            childLifecycleRevision: lifecycleRevision,
            parentSessionKey,
          }),
        beforeDelete: ({ sessionId, lifetime, assertCurrent: assertRecoveryCurrent }) =>
          removeFiles(lifetime.profileId, sessionId, assertRecoveryCurrent),
        owns: ownsTransient,
      });
    },
    async transcriptBytes(sessionId: string, sessionKey: string) {
      const stats = await readTranscriptStatsAsync({
        agentId,
        env,
        storePath,
        sessionId,
        sessionKey,
      });
      return stats.sizeBytes;
    },
    isOwnerPrivate,
    withTrackedChatWrite,
    async withPrivateScheduledTarget(
      authority: ProtectedChatAuthority,
      originalOccurrence: PrivateScheduledOccurrence,
      signal: AbortSignal,
      reserveTarget: (target: PrivateScheduledTarget) => Promise<void>,
      recordCreated: (target: { chatId: string; sessionKey: string }) => void,
      use: (target: PrivateScheduledTarget, assertNativeCurrent: () => void) => Promise<void>,
    ) {
      const occurrence = { ...originalOccurrence };
      const assertCurrent = () => {
        signal.throwIfAborted();
        authority.assertCurrent();
      };
      assertCurrent();
      if (occurrence.profileId !== authority.profileId || !validId(occurrence.automationId)) {
        throw new Error("Private scheduled continuation has no matching chat owner.");
      }
      const chatId = await runProtectedSharing(
        options.stateDir,
        "protectedSharing.reserveOwnerPrivateChat",
        { ownerProfileId: authority.profileId },
        assertCurrent,
      );
      const target = scope(authority, chatId);
      await runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [chatId, target.sessionKey],
        signal,
        async run() {
          const entry = await prepareNewEntry(authority, chatId, "Private automation run", "grogu");
          if (!entry.lifecycleRevision) {
            throw new Error("Private scheduled target has no native lifecycle revision.");
          }
          await reserveTarget({
            chatId,
            sessionKey: target.sessionKey,
            lifecycleRevision: entry.lifecycleRevision,
          });
          assertCurrent();
          const occurrenceKey = "grogu-scheduled-custody";
          let committed = false;
          let accountingFailure: { error: unknown } | undefined;
          const created = await createSessionEntryWithTranscript(
            target,
            ({ existingEntry, targetEntry }) =>
              existingEntry || targetEntry
                ? { ok: false, error: "Private scheduled target already exists." }
                : {
                    ok: true,
                    entry: {
                      ...entry,
                      protectedSdkJournalPending: true,
                      protectedAutomationRunId: occurrence.automationId,
                      pluginExtensions: { [occurrenceKey]: occurrence },
                    },
                  },
            {
              commitGuard: assertCurrent,
              requireWriteSuccess: true,
              onLifecycleCommitted: () => {
                committed = true;
                try {
                  recordCreated({ chatId, sessionKey: target.sessionKey });
                } catch (error) {
                  accountingFailure = { error };
                }
              },
            },
          );
          assertCurrent();
          if (!created.ok || !committed || created.sessionFile !== target.sessionKey) {
            throw new Error("Private scheduled target has no confirmed native commit.");
          }
          if (accountingFailure) {
            throw accountingFailure.error;
          }
          await withSessionEntriesFromStoreInWorker(
            { agentId, env, storePath, projection: "exact", sessionKeys: [target.sessionKey] },
            async ({ result, assertCurrent: assertNativeCurrent }) => {
              const native = check(
                authority,
                chatId,
                result.entries.find(({ sessionKey }) => sessionKey === target.sessionKey)?.entry,
              );
              if (
                native.archivedAt !== undefined ||
                !native.lifecycleRevision ||
                native.lifecycleRevision !== entry.lifecycleRevision ||
                native.protectedAutomationRunId !== occurrence.automationId ||
                !isDeepStrictEqual(native.pluginExtensions?.[occurrenceKey], occurrence)
              ) {
                throw new Error("Private scheduled target changed before its custody handoff.");
              }
              const assert = () => {
                assertCurrent();
                assertNativeCurrent();
              };
              assert();
              const settledTarget = {
                chatId,
                sessionKey: target.sessionKey,
                lifecycleRevision: native.lifecycleRevision,
              };
              settledPrivateScheduledTargets.set(assert, {
                stateDir: options.stateDir,
                occurrence,
                target: { ...settledTarget },
                assertResearchCurrent: authority.assertCurrent,
              });
              try {
                await use(settledTarget, assert);
              } finally {
                settledPrivateScheduledTargets.delete(assert);
              }
            },
          );
        },
      });
    },
    async create(
      authority: ProtectedChatAuthority,
      title: string | undefined = undefined,
      selectedAgentId = options.agentCatalog.defaultAgentId,
      creation?:
        | { kind: "automation"; automationId?: string }
        | { reserveTranscriptHeader(bytes: number): void },
      automationRun?: { chatId: string; automationId: string },
      conversation?: {
        chatId: string;
        kind: "main" | "reply";
        context?: ProtectedAutomationReplyContext;
        requestId?: string;
        request?: ProtectedAutomationReplyRequest;
      },
      privacy?: "owner-private",
    ): Promise<ProtectedChat> {
      authority.assertCurrent();
      const authoring = creation && "kind" in creation ? creation : undefined;
      if (automationRun && (authoring || !validId(automationRun.automationId))) {
        throw new ProtectedError(400, "invalid_request", "The automation identity is invalid.");
      }
      if (privacy === "owner-private" && (automationRun || authoring || conversation)) {
        throw new ProtectedError(
          400,
          "invalid_request",
          "Only a new ordinary chat can be reserved as owner-private.",
        );
      }
      const id =
        privacy === "owner-private"
          ? await runProtectedSharing(
              options.stateDir,
              "protectedSharing.reserveOwnerPrivateChat",
              { ownerProfileId: authority.profileId },
              authority.assertCurrent,
            )
          : (automationRun?.chatId ?? conversation?.chatId ?? randomUUID());
      if (!validId(id)) {
        throw new ProtectedError(400, "invalid_request", "The chat identity is invalid.");
      }
      const entry = await prepareNewEntry(authority, id, title, selectedAgentId, {
        budgetExempt: conversation?.kind === "main",
        needsFirstTitle: title === undefined && !authoring && !automationRun && !conversation,
      });
      let header: ReturnType<typeof createSessionTranscriptHeader> | undefined;
      if (creation && "reserveTranscriptHeader" in creation) {
        header = createSessionTranscriptHeader({ sessionId: id });
        creation.reserveTranscriptHeader(Buffer.byteLength(JSON.stringify(header)));
      }
      const result = await createSessionEntryWithTranscript(
        scope(authority, id),
        ({ existingEntry }) => {
          authority.assertCurrent();
          if (existingEntry) {
            return { ok: false, error: "Chat identity collision" };
          }
          return {
            ok: true,
            ...(header && { transcriptEvents: [header] }),
            entry: {
              ...entry,
              protectedSdkJournalPending: true,
              ...(conversation
                ? {
                    pluginExtensions: {
                      [conversationPluginId]: {
                        kind: conversation.kind,
                        ...(conversation.context ? { context: conversation.context } : {}),
                        ...(conversation.requestId ? { requestId: conversation.requestId } : {}),
                        ...(conversation.request ? { request: conversation.request } : {}),
                      },
                    },
                  }
                : {}),
              ...(automationRun ? { protectedAutomationRunId: automationRun.automationId } : {}),
              ...(authoring
                ? {
                    protectedAuthoringKind: authoring.kind,
                    ...(authoring.automationId
                      ? { protectedAutomationId: authoring.automationId }
                      : {}),
                  }
                : {}),
            },
          };
        },
        { requireWriteSuccess: true, commitGuard: authority.assertCurrent },
      );
      authority.assertCurrent();
      if (!result.ok) {
        throw new ProtectedError(500, "save_failed", "The chat could not be saved.");
      }
      return { ...summary(result.entry), messages: [] };
    },
    async createSide(
      authority: ProtectedChatAuthority,
      parentId: string,
      input: { requestId: string; title?: string; selectedAgentId?: string },
      reserveTranscript?: (bytes: number) => void,
      journal?: Pick<Parameters<typeof forkSdkJournal>[0], "authority" | "files" | "scripts">,
    ): Promise<{ chat: ProtectedChatSummary; created: boolean }> {
      authority.assertCurrent();
      const requested = await readEntry(authority, parentId);
      // One level only: a side chat branches from the chat it was forked from.
      const parent = requested.protectedSideParentId
        ? await readEntry(authority, requested.protectedSideParentId)
        : requested;
      return await withTrackedChatWrite(authority, parent, async () => {
        if (parent.protectedAutomationRunId || parent.protectedAuthoringKind) {
          throw new ProtectedError(422, "side_unavailable", "This chat cannot have side chats.");
        }
        const owned = await ownedEntries(authority);
        const replay = owned.find((entry) => entry.protectedSideRequestId === input.requestId);
        if (replay) {
          if (replay.protectedSideParentId !== parent.sessionId) {
            throw new ProtectedError(
              409,
              "request_conflict",
              "This request already created a side chat for another chat.",
            );
          }
          return { chat: summary(replay), created: false };
        }
        assertChatCountAvailable(authority, owned);
        const parentAgentId = summary(parent).selectedAgentId;
        const selectedAgentId =
          input.selectedAgentId ??
          (parentAgentId && options.agentCatalog.getSelectable(parentAgentId)
            ? parentAgentId
            : options.agentCatalog.defaultAgentId);
        if (!options.agentCatalog.getSelectable(selectedAgentId)) {
          throw new ProtectedError(422, "agent_unavailable", "This agent is not available.");
        }
        const liveParent = await readEntry(authority, parent.sessionId);
        authority.assertCurrent();
        const id = randomUUID();
        const now = Date.now();
        const entry: SessionEntry = {
          sessionId: id,
          lifecycleRevision: randomUUID(),
          updatedAt: now,
          createdAt: now,
          displayName: input.title ?? "Side chat",
          protectedAgentId: selectedAgentId,
          protectedSideParentId: parent.sessionId,
          protectedSideRequestId: input.requestId,
          createdVia: "plugin",
          createdActor: { type: "human", source: "profile", id: authority.profileId },
        };
        if (liveParent.protectedSdkJournal || journal) {
          if (!journal) {
            throw new ProtectedError(503, "unavailable", "Journal fork storage is unavailable.");
          }
          await forkSdkJournal({ ...journal, entry, parent: liveParent });
          return { chat: summary(entry), created: true };
        }
        const source = resolveParentForkSourceTranscript(
          await loadTranscriptEvents({
            ...scope(authority, parent.sessionId),
            sessionId: parent.sessionId,
          }),
          "last-completed",
        );
        const forkEvents = source
          ? buildForkedChildTranscriptEvents({
              parentSessionFile: formatSqliteSessionFileMarker({
                agentId,
                sessionId: parent.sessionId,
                storePath,
              }),
              source,
              targetSessionId: id,
            })
          : [];
        const inherited = projectTranscriptSource(entry, forkEvents).chat.messages;
        const last = inherited.at(-1);
        if (!last) {
          throw new ProtectedError(
            422,
            "side_unavailable",
            "Send a message in this chat before starting a side chat.",
          );
        }
        entry.protectedSideForkedAt = {
          messageId: last.id,
          messageCount: inherited.length,
          eventCount: forkEvents.length,
        };
        const result = await createSessionEntryWithTranscript(
          scope(authority, id),
          ({ existingEntry }) => {
            authority.assertCurrent();
            if (existingEntry) {
              return { ok: false, error: "Chat identity collision" };
            }
            reserveTranscript?.(
              forkEvents.reduce<number>(
                (bytes, event) =>
                  bytes +
                  Buffer.byteLength(JSON.stringify(canonicalizeTranscriptEventMedia(event))),
                0,
              ),
            );
            return { ok: true, entry, transcriptEvents: forkEvents };
          },
          { requireWriteSuccess: true, commitGuard: authority.assertCurrent },
        );
        authority.assertCurrent();
        if (!result.ok) {
          throw new ProtectedError(500, "save_failed", "The chat could not be saved.");
        }
        return { chat: summary(result.entry), created: true };
      });
    },
    /** Copies chosen side replies into the parent as one message; no model call. */
    async returnSide(
      authority: ProtectedChatAuthority,
      sideId: string,
      input: { requestId: string; messageIds: string[]; note?: string },
      // Wraps only a new append, so a replay never needs storage admission.
      withStorage: <T>(append: () => Promise<T>) => Promise<T> = (append) => append(),
      appendJournal?: (
        parentId: string,
        edit: { operationId: string; message: Omit<ProtectedMessage, "id" | "role"> },
        admittedTurn?: ProtectedChatWriteAdmission,
      ) => Promise<{ messageId: string }>,
    ): Promise<{ parent: { id: string; version: string }; message: ProtectedMessage }> {
      authority.assertCurrent();
      const side = await readEntry(authority, sideId);
      if (!side.protectedSideParentId) {
        throw new ProtectedError(422, "side_unavailable", "This chat is not a side chat.");
      }
      const parentId = side.protectedSideParentId;
      const parentEntry = await readEntry(authority, parentId);
      return await withTrackedChatWrite(authority, parentEntry, async (admittedTurn) => {
        const parent = await readEntry(authority, parentId);
        if (appendJournal && !parent.protectedSdkJournal && !parent.protectedSdkJournalPending) {
          throw new ProtectedError(
            409,
            "chat_history_not_migrated",
            "The parent chat is not ready for a returned reply.",
          );
        }
        const source = parent.protectedSdkJournal
          ? undefined
          : await readTranscriptSource(authority, parentId, parent);
        const takeReceipt = async (messageId: string) => {
          const { chat } = await readWithUsage(authority, parentId);
          const message = chat.messages.find((candidate) => candidate.id === messageId);
          if (!message?.sideNote || message.sideNote.chatId !== sideId) {
            throw new ProtectedError(
              409,
              "request_conflict",
              "This request already sent a reply from another chat.",
            );
          }
          return { parent: { id: parentId, version: chat.version }, message };
        };
        const idempotencyKey = `protected-side-return:${input.requestId}`;
        const journalPrior = parent.protectedSdkJournal?.importedIdentities?.find(
          ([, identity]) => identity.delivery?.operationId === idempotencyKey,
        )?.[1];
        const prior = source?.events.find(
          (event) =>
            isRecord(event) &&
            isRecord(event.message) &&
            event.message.idempotencyKey === idempotencyKey,
        );
        if (journalPrior) {
          return await takeReceipt(journalPrior.id);
        }
        if (prior && isRecord(prior) && typeof prior.id === "string") {
          return await takeReceipt(prior.id);
        }
        const own = (await readWithUsage(authority, sideId)).chat.messages;
        const chosen = new Set(input.messageIds);
        const replies = own.filter((message) => chosen.has(message.id));
        if (
          replies.length !== chosen.size ||
          replies.some(
            (reply) =>
              reply.role !== "assistant" ||
              reply.status !== "complete" ||
              (!reply.text.trim() && !reply.widgets?.length),
          )
        ) {
          throw new ProtectedError(
            422,
            "invalid_message",
            "Choose finished replies from this side chat.",
          );
        }
        const widgets = [
          ...new Map(
            replies.flatMap((reply) => reply.widgets ?? []).map((widget) => [widget.id, widget]),
          ).values(),
        ]
          .slice(0, 20)
          .map((widget) => ({ id: widget.id, title: widget.title }));
        const title = side.displayName ?? "Side chat";
        const text = composeSideReturnText(
          replies.map((reply) => reply.text),
          input.note,
          widgets.map((widget) => widget.title),
        );
        if (parent.protectedSdkJournal || (appendJournal && parent.protectedSdkJournalPending)) {
          if (!appendJournal) {
            throw new ProtectedError(503, "unavailable", "Main journal storage is unavailable.");
          }
          const receipt = await appendJournal(
            parentId,
            {
              operationId: idempotencyKey,
              message: { text, status: "complete", sideNote: { chatId: sideId, title }, widgets },
            },
            admittedTurn,
          );
          return await takeReceipt(receipt.messageId);
        }
        const message = {
          role: "assistant",
          content: [
            {
              type: "text",
              text,
            },
          ],
          api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
          provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
          model: sideReturnModel,
          usage: makeZeroUsageSnapshot(),
          stopReason: "stop",
          timestamp: Date.now(),
          protectedSideNote: { chatId: sideId, title },
          protectedSideWidgets: widgets,
        } satisfies SessionTranscriptAssistantMessage & {
          protectedSideNote: { chatId: string; title: string };
          protectedSideWidgets: Widget[];
        };
        const saved = await withStorage(() =>
          appendExactAssistantMessageToSessionTranscript({
            ...scope(authority, parentId),
            expectedSessionId: parentId,
            expectedLifecycleRevision: parent.lifecycleRevision ?? null,
            idempotencyKey,
            message,
            assertCurrent: authority.assertCurrent,
          }),
        );
        authority.assertCurrent();
        if (!saved.ok) {
          throw new ProtectedError(500, "save_failed", "The reply could not be sent.");
        }
        return await takeReceipt(saved.messageId);
      });
    },
    async selectAgent(
      authority: ProtectedChatAuthority,
      id: string,
      version: string,
      selectedAgentId: string,
    ): Promise<ProtectedChatSummary> {
      return updateMetadata(
        authority,
        id,
        version,
        { protectedAgentId: selectedAgentId },
        new ProtectedError(
          409,
          "version_conflict",
          "This chat changed. Reload before changing its agent.",
        ),
      );
    },
    async rename(
      authority: ProtectedChatAuthority,
      id: string,
      version: string,
      title: string,
    ): Promise<ProtectedChatSummary> {
      return await updateMetadata(
        authority,
        id,
        version,
        { displayName: title, protectedTitlePending: false },
        new ProtectedError(412, "version_conflict", "This chat changed. Reload before renaming."),
      );
    },
    async nameFromFirstInput(authority: ProtectedChatAuthority, entry: SessionEntry, text: string) {
      if (!entry.protectedTitlePending || entry.displayName !== "New chat") {
        return;
      }
      await patchSessionEntryCore(
        scope(authority, entry.sessionId),
        (current) => {
          authority.assertCurrent();
          return current.sessionId === entry.sessionId &&
            current.lifecycleRevision === entry.lifecycleRevision &&
            current.createdVia === "plugin" &&
            sessionCreatorProfileId(current.createdActor) === authority.profileId &&
            current.protectedTitlePending &&
            current.displayName === "New chat"
            ? {
                displayName: chatTitleFromFirstInput(text),
                protectedTitlePending: false,
              }
            : null;
        },
        {
          workerGuard: { assertCurrent: authority.assertCurrent },
          requireWriteSuccess: true,
          preserveActivity: true,
        },
      );
    },
    async delete(
      authority: ProtectedChatAuthority,
      id: string,
      version: string,
      removeChatFiles: () => Promise<void>,
      sideChatIds: readonly string[] = [],
      sideChatVersions?: readonly { id: string; version: string }[],
      onDeleted?: (id: string) => void,
    ) {
      const target = scope(authority, id);
      const ids = [id, ...sideChatIds];
      const keys = new Set(ids.map((chatId) => scope(authority, chatId).sessionKey));
      return runExclusiveSessionLifecycleMutation("delete", {
        scope: storePath,
        identities: [...ids, ...keys],
        run: async () => {
          const entry = await readEntry(authority, id);
          const conflict = () =>
            new ProtectedError(
              409,
              "version_conflict",
              "This chat changed. Reload before deleting.",
            );
          if (version !== String(entry.updatedAt)) {
            throw conflict();
          }
          const selectedEntries = [{ id, entry }];
          for (const side of sideChatVersions ?? []) {
            if (!sideChatIds.includes(side.id)) {
              throw conflict();
            }
            const sideEntry = await readEntry(authority, side.id);
            if (side.version !== String(sideEntry.updatedAt)) {
              throw conflict();
            }
            selectedEntries.push({ id: side.id, entry: sideEntry });
          }
          const entries = await readSessionEntrySummariesInWorker(target);
          authority.assertCurrent();
          if (
            entries.some(
              ({ entry: child }) =>
                child.transientLifetime !== undefined &&
                [
                  child.parentSessionKey,
                  child.spawnedBy,
                  child.transientLifetime?.parentSessionKey,
                ].some((key) => key !== undefined && keys.has(key)),
            )
          ) {
            throw new ProtectedError(
              409,
              "busy",
              "Wait for temporary session cleanup before deleting.",
            );
          }
          await removeChatFiles();
          authority.assertCurrent();
          for (const selected of selectedEntries) {
            const selectedTarget = scope(authority, selected.id);
            const result = await deleteSessionEntryLifecycle({
              ...selectedTarget,
              target: {
                canonicalKey: selectedTarget.sessionKey,
                storeKeys: [selectedTarget.sessionKey],
              },
              archiveTranscript: false,
              deleteTranscriptWithoutArchive: true,
              deleteDeliveryArtifacts: true,
              expectedEntry: selected.entry,
              expectedSessionId: selected.id,
              expectedUpdatedAt: selected.entry.updatedAt,
              commitGuard: authority.assertCurrent,
              requireWriteSuccess: true,
            });
            if (result.deletedEntry) {
              onDeleted?.(selected.id);
              sdkProjection.clear({ profileId: authority.profileId, chatId: selected.id });
              await options.retireIdleNativeChat?.(authority.profileId, selected.id);
            }
            authority.assertCurrent();
            if (!result.deletedEntry) {
              throw conflict();
            }
          }
        },
      });
    },
  };
}

export type ProtectedChats = ReturnType<typeof createProtectedChats>;
