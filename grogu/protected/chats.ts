import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  ProtectedChat,
  ProtectedChatSummary,
  ProtectedMessage,
} from "@openclaw/gateway-protocol/protected";
import {
  isProtectedAuthoringDraft,
  type ProtectedAuthoringDraft,
} from "@openclaw/gateway-protocol/protected-authoring";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Value } from "typebox/value";
import {
  ProtectedAutomationReplyContextSchema,
  type ProtectedAutomationAlert,
  type ProtectedAutomationReplyContext,
  type ProtectedAutomationReplyRequest,
  type ProtectedAutomationStartRequest,
  type ProtectedAutomationCreationReceipt,
  type ProtectedAutomationProposal,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import { retireTransientSubagentRun } from "../../src/agents/subagents/registry/subagent-registry-transient-recovery.js";
import {
  createSessionEntryWithTranscript,
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  patchSessionEntryCore,
  prewarmSessionEntryCreation,
  withTranscriptWriteLock,
} from "../../src/config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../../src/config/sessions/session-accessor.sqlite-entry.js";
import { withSqliteSessionPageReclamation } from "../../src/config/sessions/session-accessor.sqlite-page-reclamation.js";
import { sessionCreatorProfileId } from "../../src/config/sessions/session-entry-provenance.js";
import {
  readSessionEntrySummariesInWorker,
  withSessionEntriesFromStoreInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../../src/config/sessions/session-entry-read-runtime.js";
import { readTranscriptStatsAsync } from "../../src/config/sessions/session-transcript-stats.js";
import { readSessionTransientLifetime } from "../../src/config/sessions/session-transient-lifetime.js";
import { recoverTransientSessionEntries } from "../../src/config/sessions/session-transient-recovery.js";
import { createSessionTranscriptHeader } from "../../src/config/sessions/transcript-header.js";
import type { InternalSessionEntry, SessionEntry } from "../../src/config/sessions/types.js";
import { SessionWorkStartChangedError } from "../../src/config/sessions/work-start-error.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
  forEachAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import {
  isSessionLifecycleMutationActive,
  runExclusiveSessionLifecycle,
  runExclusiveSessionLifecycleMutation,
} from "../../src/sessions/session-lifecycle-admission.js";
import { escapeMarkdownText } from "../../src/shared/text/escape-markdown.js";
import { stripMarkdown } from "../../src/shared/text/strip-markdown.js";
import type { ProtectedAgentCatalog } from "./agents.js";
import { protectedAttachmentPolicy } from "./attachments.js";
import {
  listProtectedConversationPostSequences,
  listProtectedMainPostHistory,
  listProtectedMainPosts,
} from "./automation-lifecycle-store.js";
import { automationPostNotice, extractAutomationNotice } from "./automation-notification-text.js";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./automations-chat/contract.js";
import type {
  createProtectedChatDisclosures,
  ProtectedChatWriteAdmission,
} from "./chat-disclosures.js";
import { chatSdkJournalDirectory, removeChatFilesDirectory } from "./chat-files.js";
import { pageChatMessages, type ChatPageRequest } from "./chat-pages.js";
import { createProtectedChatSearch } from "./chat-search.js";
import {
  protectedChatSessionStore,
  validProtectedChatId as validId,
} from "./chat-session-store.js";
import { ProtectedError, ProtectedJournalDamagedError, publicError } from "./errors.js";
import type { ProtectedScriptBroker } from "./member-scripts.js";
import {
  buildSdkJournalPageIndex,
  currentSdkJournalPageIndex,
  indexedSdkJournalImage,
  projectSdkJournalExchange,
} from "./sdk-journal-page-index.js";
import {
  createSdkJournalProjectionCache,
  extendSdkJournalProjection,
  isHiddenSdkJournalOperation,
  projectSdkJournal,
  projectSdkJournalReplyAppend,
  type SdkJournalImportedMessage,
  type SdkJournalProjection,
  sdkJournalTailBoundary,
  verifySdkJournalAppend,
} from "./sdk-journal-projection.js";
import {
  assertSdkJournalPublication,
  type SdkJournalGeneration,
  type SdkJournalLease,
  type StoredSdkJournal,
} from "./sdk-journal-snapshot.js";
import {
  openCommittedSdkJournal,
  openCommittedSdkJournalWindows,
  publishSdkJournalSnapshot,
  readCommittedSdkJournalImage,
  readCommittedSdkJournalRecords,
  recoverSdkJournalFiles,
  retireSupersededSdkJournal,
  type SdkJournalRetirement,
  type VerifySdkJournal,
} from "./sdk-journal-storage.js";
import { composeSideReturnText } from "./side-return.js";
import type {
  JournalPageFallbackReason,
  JournalSaveFacts,
  JournalSuffixRefusalReason,
} from "./telemetry-contract.js";
import { readVerifiedTranscriptPrefix, type TranscriptPrefix } from "./transcript-prefix.js";
import { JournalProjectionMismatch, journalHistoryMismatch } from "./turn-diagnostics.js";

export type ProtectedChatAuthority = {
  profileId: string;
  assertCurrent: () => void;
  isOwner?: boolean;
};

type SdkJournalWorkerFence = Pick<SdkJournalLease, "bootGeneration" | "workspaceId" | "jobId">;

async function settleJournalWorker(closing: Promise<void>, writeError: unknown) {
  try {
    await closing;
  } catch (error) {
    if (publicError(writeError).code !== "storage_full") {
      throw error;
    }
    console.warn(
      "[protected-journal-worker]",
      JSON.stringify({
        reason: "cleanup_failed_after_storage_full",
        code: publicError(error).code,
      }),
    );
  }
}

function missing(): never {
  throw new ProtectedError(404, "not_found", "Chat not found.");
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

/** Names the rule a Main automation post breaks, so the model and telemetry see which one to fix. */
export function mainAlertRefusal(text: string): "notification_not_useful" | undefined {
  return filterAlertBody(automationPostNotice(text), false) ? undefined : "notification_not_useful";
}

function mainAlertText(
  text: string,
  alert: ProtectedAutomationAlert,
  allowRoutine: boolean,
  stagedMainAlert: boolean,
): string {
  const body = stagedMainAlert
    ? filterAlertBody(automationPostNotice(text), allowRoutine)
    : memberFacingAlertText(text, allowRoutine);
  const literal = (label: string) => escapeMarkdownText(label.trim().replace(/\s+/gu, " "));
  const name = alert.automationName && literal(alert.automationName);
  const topic = alert.topicTitle && literal(alert.topicTitle);
  return body && name ? `**From ${name}${topic ? `: ${topic}` : ""}**\n\n${body}` : body;
}

export function mainJournalPost(input: {
  text: string;
  alert?: ProtectedAutomationAlert;
  allowRoutineAlert?: true;
  stagedMainAlert?: true;
  operation?: SdkJournalImportedMessage["operation"];
}): Omit<SdkJournalImportedMessage, "id" | "role" | "delivery"> & Pick<ProtectedMessage, "text"> {
  const text = input.alert
    ? mainAlertText(
        input.text,
        input.alert,
        input.allowRoutineAlert === true,
        input.stagedMainAlert === true,
      )
    : input.text;
  if (!text.trim() && !isHiddenSdkJournalOperation(input)) {
    throw new ProtectedError(409, "delivery_pending", "There is no member-facing Main update.");
  }
  return {
    text,
    status: "complete",
    ...(input.alert && { automationAlert: input.alert }),
    ...(input.operation && { operation: input.operation }),
    ...(input.operation?.kind === "creationReceipt" && {
      automationCreated: input.operation.receipt,
    }),
  };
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
  return !isProtectedMainChat(entry) && !entry.protectedAutomationRunId;
}

type AdmittedJournalImageInput = { mimeType: string; sha256: string };

function matchesSdkJournalImages(
  projection: SdkJournalProjection,
  saved: ProtectedMessage["attachments"],
  expected: readonly AdmittedJournalImageInput[] = [],
): boolean {
  const savedImages = saved?.filter(({ kind }) => kind === "image") ?? [];
  return (
    savedImages.length === expected.length &&
    expected.every(({ mimeType, sha256 }, index) => {
      const savedImage = savedImages[index];
      if (!savedImage) {
        return false;
      }
      const filename = savedImage.id.slice(savedImage.id.lastIndexOf("~") + 1);
      const image = projection.images.get(filename);
      return (
        image?.metadata.mimeType === mimeType &&
        (!image.derived || image.derived.sourceSha256 === sha256)
      );
    })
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

export type CommittedSdkReply = {
  generation: string;
  responseId: string;
  userCreatedAt: number | undefined;
  createdAt: number | undefined;
  takenSteeringIds?: readonly string[];
  stopped?: true;
  /** The saved text is not what the guest streamed, so the reader must load the saved chat. */
  textDiffers?: NonNullable<JournalSaveFacts["text_differs"]>;
  proposals: readonly ProtectedAutomationProposal[];
  usage: ReturnType<typeof sdkJournalReplyUsage>;
};

/** Where the saved text and the streamed text part, without keeping either. */
function textDifference(saved: string, streamed: string) {
  let first = 0;
  while (first < saved.length && saved[first] === streamed[first]) {
    first += 1;
  }
  return { saved_chars: saved.length, streamed_chars: streamed.length, first_difference: first };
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
  usersRoot: Parameters<typeof forEachAuthorizedUserFiles>[0]["usersRoot"];
  encryption?: Parameters<typeof createAuthorizedUserFiles>[0]["encryption"];
  assertStorageHostCurrent?: () => void;
  onTitleChanged?: (authority: ProtectedChatAuthority, id: string, title: string) => Promise<void>;
  onChatChanged?: (profileId: string) => void;
  noteDamagedJournal?: (chatId: string) => Promise<void>;
  noteJournalPageFallback?: (reason: JournalPageFallbackReason) => void;
  maxFileBytes: number | null;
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
  const notifyChatChanged = (
    profileId: string,
    entry: Pick<SessionEntry, "protectedAutomationRunId">,
  ) => {
    if (!entry.protectedAutomationRunId) {
      options.onChatChanged?.(profileId);
    }
  };
  const chatSearch = createProtectedChatSearch(
    options.encryption
      ? async (profileId, assertCurrent, use) => {
          const files = await createAuthorizedUserFiles({
            profileId,
            assertCurrent: () => {
              options.assertStorageHostCurrent?.();
              assertCurrent();
            },
            usersRoot: options.usersRoot,
            encryption: options.encryption,
            maxBytes: options.maxFileBytes,
          });
          try {
            return await use(files);
          } finally {
            files.dispose();
          }
        }
      : undefined,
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
  const requestIds = (messages: ProtectedMessage[]) =>
    messages.flatMap(({ requestId }) => (requestId ? [requestId] : []));
  const visibleRequestIds = (entry: SessionEntry, history: ProtectedMessage[]) =>
    requestIds(visibleChatMessages(entry, history));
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
  const readEntry = async (
    authority: ProtectedChatAuthority,
    id: string,
    includeSdkJournalPageIndex?: true,
  ) => {
    authority.assertCurrent();
    if (!validId(id)) {
      return missing();
    }
    const entry = await withSessionEntryReadOnlyInWorker(
      { ...scope(authority, id), includeSdkJournalPageIndex },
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
    projection?: SdkJournalProjection,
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
          onLifecycleCommitted: () => {
            notifyChatChanged(authority.profileId, entry);
            acknowledge();
          },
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
            acknowledge();
            const projectionScope = {
              profileId: authority.profileId,
              chatId: lease.chatId,
              lifecycleRevision: lease.lifecycleRevision,
            };
            sdkProjection.clear(projectionScope);
            if (projection) {
              sdkProjection.set(projectionScope, next.generation, projection);
            }
            notifyChatChanged(authority.profileId, entry);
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
      files: Pick<
        AuthorizedUserFiles,
        "assertCurrent" | "read" | "create" | "list" | "remove" | "removeFile" | "sync"
      >;
      retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
      preparedLeaseId?: string;
      firstEntry?: SessionEntry;
      truncateTail?: { generation: string; userMessageId: string; replyMessageId: string };
      previousProjection?(): SdkJournalProjection | undefined;
    },
    restoredLease?: SdkJournalLease,
  ) => {
    const { authority, chatId, worker, files } = input;
    const entry = input.firstEntry
      ? check(authority, chatId, input.firstEntry)
      : await readEntry(authority, chatId);
    const previous = entry.protectedSdkJournal;
    if (
      !entry.lifecycleRevision ||
      (previous && previous.lifecycleRevision !== entry.lifecycleRevision)
    ) {
      throw new Error("The stored SDK journal does not match this chat lifecycle.");
    }
    let truncateBoundary: ReturnType<typeof sdkJournalTailBoundary>;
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
      truncateBoundary =
        projection && sdkJournalTailBoundary(projection, userMessageId, replyMessageId, true);
      if (!truncateBoundary) {
        throw new ProtectedError(
          409,
          "main_tail_changed",
          "The chat has newer activity. No messages were deleted.",
        );
      }
    }
    const current = {
      ...worker,
      leaseId: restoredLease?.leaseId ?? input.preparedLeaseId ?? randomUUID(),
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
      ...(truncateBoundary && { truncateBoundary }),
      admission: {
        leaseId: lease.leaseId,
        expectedGeneration: previous?.generation ?? null,
        ...(previous && { sdkSessionId: previous.sdkSessionId }),
      },
      ...(previous &&
        read && {
          snapshot: previous.files,
          read: Object.assign(
            async (...args: Parameters<typeof read>) => {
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
            { withReadScope: read.withReadScope, authenticatedChunks: read.authenticatedChunks },
          ),
        }),
      async publish(
        manifest: unknown,
        readFile: Parameters<typeof publishSdkJournalSnapshot>[0]["source"]["read"],
        importedIdentities?: StoredSdkJournal["importedIdentities"] | VerifySdkJournal,
        continuationAuthority?: Pick<ProtectedChatAuthority, "assertCurrent">,
      ) {
        assertCurrent();
        if (publishing) {
          throw new Error("The SDK journal custody already attempted publication.");
        }
        publishing = true;
        let projection: SdkJournalProjection | undefined;
        const indexPages =
          !input.firstEntry && !entry.protectedSideParentId && !entry.protectedAuthoringKind;
        let committedJournal = previous;
        if (indexPages && previous) {
          const indexedJournal = (await readEntry(authority, chatId, true)).protectedSdkJournal;
          if (
            indexedJournal?.generation !== previous.generation ||
            indexedJournal.lifecycleRevision !== previous.lifecycleRevision
          ) {
            throw new ProtectedError(
              409,
              "chat_conflict",
              "Chat history changed before publication.",
            );
          }
          committedJournal = indexedJournal;
        }
        return await publishSdkJournalSnapshot({
          lease,
          manifest,
          ...(typeof importedIdentities === "function"
            ? { verify: importedIdentities }
            : { importedIdentities }),
          source: {
            assertCurrent() {
              assertCurrent();
              continuationAuthority?.assertCurrent();
            },
            read: readFile,
          },
          files,
          ...(committedJournal && { committed: committedJournal }),
          ...(indexPages && { indexPages: true }),
          onProjection(next, append) {
            const prefixProjection = append ? input.previousProjection?.() : undefined;
            projection = prefixProjection
              ? extendSdkJournalProjection(prefixProjection, next)
              : append
                ? undefined
                : next;
          },
          noteTransfer(transfer) {
            console.info("[protected-journal-transfer]", JSON.stringify(transfer));
          },
          maxFileBytes: options.maxFileBytes,
          commit: async (next, acknowledge) => {
            await commitSdkJournal(
              authority,
              lease,
              next,
              () => {
                assertCurrent();
                continuationAuthority?.assertCurrent();
                return readWorkerFence();
              },
              acknowledge,
              input.firstEntry,
              projection,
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
    const assertGenerationCurrent = async () => {
      const current = await readEntry(authority, id);
      if (
        current.protectedSdkJournal?.generation !== journal.generation ||
        current.lifecycleRevision !== journal.lifecycleRevision
      ) {
        throw new SessionWorkStartChangedError("The SDK journal changed during projection.");
      }
    };
    try {
      return await sdkProjection.read(
        {
          profileId: authority.profileId,
          chatId: id,
          lifecycleRevision: journal.lifecycleRevision,
        },
        journal.generation,
        assertCurrent,
        async function* () {
          yield* readCommittedSdkJournalRecords({ chatId: id, journal, files });
          await assertGenerationCurrent();
        },
        journal.importedIdentities && new Map(journal.importedIdentities),
      );
    } catch (error) {
      if (error instanceof ProtectedJournalDamagedError) {
        await assertGenerationCurrent();
        await options.noteDamagedJournal?.(id);
      }
      throw error;
    }
  };
  const updateMetadata = async (
    authority: ProtectedChatAuthority,
    id: string,
    version: string,
    patch: Partial<
      Pick<SessionEntry, "protectedAgentId" | "protectedAutomationId" | "pluginExtensions">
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
            notifyChatChanged(authority.profileId, current);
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
  const countMainAlertJournal = async (
    authority: ProtectedChatAuthority,
    chatId: string,
    journal: StoredSdkJournal,
  ) => {
    const alerts = new Set(
      (journal.importedIdentities ?? []).flatMap(([id, item]) =>
        item.role === "assistant" && !item.native && item.automationAlert ? [id] : [],
      ),
    );
    if (!alerts.size) {
      return { entryCount: 0, alertCount: 0 };
    }
    const files = await createAuthorizedUserFiles({
      usersRoot: options.usersRoot,
      profileId: authority.profileId,
      assertCurrent: authority.assertCurrent,
      maxBytes: options.maxFileBytes,
      encryption: options.encryption,
    });
    try {
      let entryCount = 0;
      let alertCount = 0;
      for await (const { event } of readCommittedSdkJournalRecords({ chatId, journal, files })) {
        entryCount++;
        if (
          isRecord(event) &&
          event.type === "assistant.message" &&
          typeof event.id === "string" &&
          alerts.delete(event.id)
        ) {
          alertCount++;
        }
      }
      authority.assertCurrent();
      return { entryCount, alertCount };
    } finally {
      files.dispose();
    }
  };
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
    id: string | (() => string),
    title: string | undefined,
    selectedAgentId: string,
    { budgetExempt = false, needsFirstTitle = false } = {},
    ownedEntriesSnapshot?: SessionEntry[],
  ): Promise<SessionEntry> => {
    const owned = ownedEntriesSnapshot ?? (await ownedEntries(authority));
    if (!budgetExempt) {
      assertChatCountAvailable(authority, owned);
    }
    const now = Date.now();
    return {
      sessionId: typeof id === "string" ? id : id(),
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
      journalPageIndexBytes?: number;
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
          journalPageIndexBytes: entry.protectedSdkJournal?.pageIndexBytes,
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
    throw new ProtectedError(409, "chat_conflict", "The SDK journal is unavailable for this chat.");
  };
  const readConversationOperations = async (
    authority: ProtectedChatAuthority,
    id: string,
    admitted?: SessionEntry,
  ) => {
    const entry = admitted ?? (await readEntry(authority, id));
    return (entry.protectedSdkJournal?.importedIdentities ?? []).map(
      ([, identity]) => identity.operation,
    );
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
    if (!entry.protectedSdkJournalPending) {
      if (entry.protectedAutomationRunId) {
        throw new ProtectedError(
          409,
          "chat_conflict",
          "This automation run's chat history is not available in the SDK journal.",
        );
      }
      return missing();
    }
    await assertEmptyJournalSource(authority, entry);
    authority.assertCurrent();
    return {
      chat: { ...summary(entry), messages: [] satisfies ProtectedMessage[] },
      journalMessages: [] satisfies ProtectedMessage[],
      usage: undefined,
      entry,
    };
  };
  const journalReportEvents = (messages: readonly ProtectedMessage[]) =>
    messages.map(({ id, role, text, status }) => ({
      id,
      type: "message",
      message: { role, content: text, status },
    }));
  const mergeChatPosts = <T extends Pick<ProtectedMessage, "createdAt">>(
    messages: T[],
    posts: T[],
  ) =>
    [...messages, ...posts].toSorted(
      (left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0),
    );
  const showsChatPosts = (chat: ProtectedChatSummary) => !chat.automationRun && !chat.authoring;
  const committedSearchRevision = (entry: SessionEntry) =>
    entry.archivedAt === undefined
      ? (entry.protectedSdkJournal?.generation ??
        (entry.protectedSdkJournalPending && showsChatPosts(summary(entry))
          ? "no-journal"
          : undefined))
      : undefined;
  const postReadAuthority = (
    authority: ProtectedChatAuthority & { revalidate?: () => Promise<void> },
  ) => ({
    ...authority,
    revalidate: authority.revalidate ?? (async () => authority.assertCurrent()),
  });
  const readChatPosts = async (
    authority: ProtectedChatAuthority & { revalidate?: () => Promise<void> },
    chat: ProtectedChatSummary,
    sequences?: readonly number[],
  ) => {
    if (!showsChatPosts(chat)) {
      return [];
    }
    const reader = postReadAuthority(authority);
    let posts: Awaited<ReturnType<typeof listProtectedMainPosts>>;
    if (sequences === undefined) {
      posts = await listProtectedMainPostHistory(options.stateDir, reader, chat.id);
    } else {
      posts = [];
      const pageSize = 200;
      for (let offset = 0; offset < sequences.length; offset += pageSize) {
        posts.push(
          ...(await listProtectedMainPosts(options.stateDir, reader, {
            chatId: chat.id,
            sequences: sequences.slice(offset, offset + pageSize),
            limit: pageSize,
          })),
        );
      }
    }
    return posts.map(({ message, postedAt, sequence }) => {
      if (!chat.main) {
        delete message.automationAlert;
      }
      return { sequence, message: Object.assign(message, { createdAt: postedAt }) };
    });
  };
  const toolMessage = ({ id, role, text, createdAt }: ProtectedMessage) => ({
    id,
    role,
    text,
    timestamp: createdAt,
  });
  const readWithPosts = async (
    authority: ProtectedChatAuthority & { revalidate?: () => Promise<void> },
    id: string,
    admitted?: SessionEntry,
  ) => {
    const result = await readWithUsage(authority, id, admitted);
    const { chat } = result;
    const messages = chat.messages;
    const postMessages = (await readChatPosts(authority, chat)).map(({ message }) => message);
    if (showsChatPosts(chat)) {
      chat.messages = mergeChatPosts(messages, postMessages);
    }
    return { ...result, messages, postMessages };
  };
  const readPageWithPostsOnce = async (
    authority: ProtectedChatAuthority & { revalidate(): Promise<void> },
    id: string,
    request: ChatPageRequest,
  ) => {
    const entry = await readEntry(authority, id, true);
    const chat = summary(entry);
    if (chat.side || chat.authoring) {
      options.noteJournalPageFallback?.("whole_chat_contract");
      return { ...(await readWithPosts(authority, id, entry)), page: undefined };
    }
    const journal = entry.protectedSdkJournal;
    const fullPage = async () => {
      const result = await readWithPosts(authority, id, entry);
      const { page, messages } = pageChatMessages(result.chat.messages, request);
      return { ...result, chat: { ...result.chat, messages }, page };
    };
    if (!journal?.chunks) {
      if (journal) {
        options.noteJournalPageFallback?.("legacy_storage");
      }
      return await fullPage();
    }
    if (journal.lifecycleRevision !== entry.lifecycleRevision) {
      throw new Error("The stored SDK journal does not match this chat lifecycle.");
    }
    const files = await createAuthorizedUserFiles({
      usersRoot: options.usersRoot,
      encryption: options.encryption,
      profileId: authority.profileId,
      assertCurrent: authority.assertCurrent,
      maxBytes: options.maxFileBytes,
    });
    const assertGeneration = async () => {
      const current = await readEntry(authority, id);
      if (
        current.protectedSdkJournal?.generation !== journal.generation ||
        current.lifecycleRevision !== journal.lifecycleRevision
      ) {
        throw new SessionWorkStartChangedError("The SDK journal changed during paging.");
      }
    };
    try {
      const source = openCommittedSdkJournalWindows({ chatId: id, journal, files });
      let index = currentSdkJournalPageIndex(journal);
      if (!index) {
        let projection: SdkJournalProjection | undefined;
        const rebuilt = await buildSdkJournalPageIndex({
          chatId: id,
          journal,
          source,
          onProjection(value) {
            projection = value;
          },
        });
        if (!rebuilt) {
          options.noteJournalPageFallback?.("unsupported_history");
          return await fullPage();
        }
        if (!rebuilt.unsupported) {
          options.noteJournalPageFallback?.("index_rebuild");
        }
        await authority.revalidate();
        try {
          await patchSessionEntryCore(
            scope(authority, id),
            (candidate) => {
              const current = check(authority, id, candidate).protectedSdkJournal;
              return current?.generation === journal.generation &&
                current.lifecycleRevision === journal.lifecycleRevision &&
                !currentSdkJournalPageIndex(current)
                ? { protectedSdkJournal: { ...current, pageIndex: rebuilt } }
                : null;
            },
            {
              preserveActivity: true,
              skipMaintenance: true,
              workerGuard: { assertCurrent: authority.assertCurrent },
            },
          );
        } catch (error) {
          await authority.revalidate();
          await assertGeneration();
          console.warn("[protected-journal-index]", { code: publicError(error).code });
        }
        if (projection) {
          await assertGeneration();
          files.assertCurrent();
          sdkProjection.set(
            {
              profileId: authority.profileId,
              chatId: id,
              lifecycleRevision: journal.lifecycleRevision,
            },
            journal.generation,
            projection,
          );
        }
        index = rebuilt;
      }
      if (index.unsupported) {
        options.noteJournalPageFallback?.("unsupported_history");
        return await fullPage();
      }
      const savedIndex = index;
      const posts = (await readChatPosts(authority, chat)).map(({ message }) => message);
      return await source.withReadScope(async () => {
        type Anchor = Pick<ProtectedMessage, "role" | "id" | "createdAt"> &
          ({ exchange: number; row: number } | { post: ProtectedMessage });
        const anchors: Anchor[] = savedIndex.exchanges.flatMap(
          ({ anchors: exchangeRows }, exchange) =>
            exchangeRows.map(({ id: messageId, role, createdAt }, row) => ({
              id: messageId,
              role,
              createdAt,
              exchange,
              row,
            })),
        );
        const ordered = chat.automationRun
          ? anchors
          : mergeChatPosts<Anchor>(
              anchors,
              posts.map((post) => ({
                id: post.id,
                role: post.role,
                createdAt: post.createdAt,
                post,
              })),
            );
        const { page, messages } = pageChatMessages(ordered, request);
        const rows = new Map<number, ProtectedMessage[]>();
        const identities = new Map(journal.importedIdentities);
        for (const anchor of messages) {
          if ("exchange" in anchor && !rows.has(anchor.exchange)) {
            const projected = await projectSdkJournalExchange({
              chatId: id,
              exchange: savedIndex.exchanges[anchor.exchange]!,
              photos: savedIndex.photos,
              identities,
              source,
            });
            rows.set(anchor.exchange, projected.messages);
          }
        }
        await assertGeneration();
        return {
          chat: {
            ...chat,
            messages: messages.map((anchor) => {
              if ("post" in anchor) {
                return anchor.post;
              }
              const row = rows.get(anchor.exchange)?.[anchor.row];
              if (!row) {
                throw new Error("The saved SDK journal page is missing a row.");
              }
              return row;
            }),
          },
          page,
          usage: sdkJournalReplyUsage(journal),
          entry,
        };
      });
    } catch (error) {
      if (error instanceof ProtectedJournalDamagedError) {
        await assertGeneration();
        await options.noteDamagedJournal?.(id);
      }
      throw error;
    } finally {
      files.dispose();
    }
  };
  const readPageWithPosts = async (...args: Parameters<typeof readPageWithPostsOnce>) => {
    try {
      return await readPageWithPostsOnce(...args);
    } catch (error) {
      if (!(error instanceof SessionWorkStartChangedError)) {
        throw error;
      }
    }
    try {
      return await readPageWithPostsOnce(...args);
    } catch (error) {
      if (error instanceof SessionWorkStartChangedError) {
        throw new ProtectedError(409, "chat_conflict", "Chat history changed. Retry this page.");
      }
      throw error;
    }
  };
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
      {
        ...authority,
        memberId: authority.profileId,
        sessionId: entry.sessionId,
        journalFork: true,
      },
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
    let committed = false;
    let writeError: unknown;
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
        return {
          identities: [...retained],
          visibleRequestIds: visibleRequestIds(entry, fork.messages),
        };
      });
      committed = true;
    } catch (error) {
      writeError = error;
      throw error;
    } finally {
      target?.settle();
      const closing = session.close();
      if (!committed) {
        await settleJournalWorker(closing, writeError);
      } else {
        // The child chat is committed; the broker makes the next open wait for this settlement.
        closing.catch((error: unknown) => {
          console.warn(
            "[protected-side-chat]",
            JSON.stringify({
              reason: "fork_worker_cleanup_failed_after_commit",
              code: publicError(error).code,
            }),
          );
        });
      }
    }
  };
  return {
    env,
    agentId,
    storePath,
    scope,
    async prewarmEntryCreation(authority: ProtectedChatAuthority, id: string) {
      await prewarmSessionEntryCreation(
        { ...scope(authority, id), path: storePath },
        authority.assertCurrent,
      );
      // The exact-key projection does not load the inventory needed to admit a first turn.
      await ownedEntries(authority);
    },
    async prepareFirstTurnEntry(
      authority: ProtectedChatAuthority,
      requestId: string,
      title: string | undefined,
      selectedAgentId: string,
      takeChatId: () => string,
    ): Promise<SessionEntry> {
      const owned = await ownedEntries(authority);
      if (owned.some((entry) => entry.protectedFirstTurnRequestId === requestId)) {
        throw new ProtectedError(
          409,
          "turn_already_admitted",
          "This message was already admitted. Read its first turn.",
        );
      }
      authority.assertCurrent();
      const entry = await prepareNewEntry(authority, takeChatId, title, selectedAgentId, {}, owned);
      return { ...entry, protectedFirstTurnRequestId: requestId };
    },
    async findFirstTurnChat(authority: ProtectedChatAuthority, requestId: string) {
      if (!validId(requestId)) {
        return missing();
      }
      const owned = await ownedEntries(authority);
      const entry = owned.find((candidate) => candidate.protectedFirstTurnRequestId === requestId);
      return entry?.sessionId ?? missing();
    },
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
    withExistingConversationPostTarget<T>(
      authority: ProtectedChatAuthority,
      chatId: string,
      signal: AbortSignal,
      target: { kind: "main" } | { kind: "linked"; lifecycleRevision: string | null },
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
                (target.kind === "main"
                  ? !isExactProtectedMainChat(entry, authority.profileId)
                  : entry.lifecycleRevision !== target.lifecycleRevision ||
                    entry.protectedAuthoringKind !== undefined ||
                    entry.protectedAutomationRunId !== undefined)
              ) {
                return missing();
              }
              return await use(entry.lifecycleRevision, () => {
                authority.assertCurrent();
                signal.throwIfAborted();
                assertCurrent();
              });
            },
          ),
      });
    },
    withConversationPostTarget<T>(
      authority: ProtectedChatAuthority,
      sourceId: string,
      targetId: string,
      signal: AbortSignal,
      use: (
        entries: { sourceRevision: string; sourceTitle: string; targetRevision: string },
        assertCurrent: () => void,
      ) => Promise<T>,
    ) {
      if (!validId(sourceId) || !validId(targetId) || sourceId === targetId) {
        return missing();
      }
      const sourceKey = scope(authority, sourceId).sessionKey;
      const targetKey = scope(authority, targetId).sessionKey;
      return runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [sourceId, sourceKey, targetId, targetKey],
        signal,
        run: () =>
          withSessionEntriesFromStoreInWorker(
            { agentId, env, storePath, projection: "exact", sessionKeys: [sourceKey, targetKey] },
            async ({ result, assertCurrent: assertNativeCurrent }) => {
              const source = check(
                authority,
                sourceId,
                result.entries.find(({ sessionKey }) => sessionKey === sourceKey)?.entry,
              );
              const target = check(
                authority,
                targetId,
                result.entries.find(({ sessionKey }) => sessionKey === targetKey)?.entry,
              );
              if (
                source.archivedAt !== undefined ||
                target.archivedAt !== undefined ||
                !source.lifecycleRevision ||
                !target.lifecycleRevision ||
                source.protectedAuthoringKind ||
                target.protectedAuthoringKind ||
                source.protectedAutomationRunId ||
                target.protectedAutomationRunId
              ) {
                return missing();
              }
              const assertCurrent = () => {
                signal.throwIfAborted();
                authority.assertCurrent();
                assertNativeCurrent();
              };
              assertCurrent();
              return await use(
                {
                  sourceRevision: source.lifecycleRevision,
                  sourceTitle: summary(source).title,
                  targetRevision: target.lifecycleRevision,
                },
                assertCurrent,
              );
            },
          ),
      });
    },
    list,
    committedSearchRevision,
    async listCommittedSearchEntries(authority: ProtectedChatAuthority) {
      return (await ownedEntries(authority)).filter(committedSearchRevision);
    },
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
    async hasSavedTurnRequest(
      authority: ProtectedChatAuthority,
      entry: SessionEntry,
      requestId: string,
    ) {
      authority.assertCurrent();
      const id = entry.sessionId;
      check(authority, id, entry);
      const journal = entry.protectedSdkJournal;
      if (journal?.visibleRequestIds && journal.lifecycleRevision === entry.lifecycleRevision) {
        return journal.visibleRequestIds.includes(requestId);
      }
      const { chat } = await readWithUsage(authority, id, entry);
      return chat.messages.some((message) => message.requestId === requestId);
    },
    readWithUsage: (authority: ProtectedChatAuthority, id: string) => readWithUsage(authority, id),
    async readCommittedReplyVersion(
      authority: ProtectedChatAuthority,
      id: string,
      generation: string,
    ) {
      const entry = await readEntry(authority, id);
      if (entry.protectedSdkJournal?.generation !== generation) {
        throw new ProtectedError(409, "chat_conflict", "The saved reply's chat changed.");
      }
      return String(entry.updatedAt);
    },
    async readCommittedToolTranscript(
      authority: ProtectedChatAuthority,
      sessionKey: string,
      expectedSessionId: string,
    ) {
      if (scope(authority, expectedSessionId).sessionKey !== sessionKey) {
        throw new Error("The chat changed after session access was granted.");
      }
      const { chat } = await readWithPosts(authority, expectedSessionId);
      return chat.messages.map(toolMessage);
    },
    async searchCommittedToolTranscripts(
      authority: ProtectedChatAuthority,
      request: Parameters<typeof chatSearch.search>[1],
      assertSnapshotCurrent: () => void,
    ) {
      const candidates = request.candidates.map(({ sessionId }) => sessionId);
      const readSearchEntry = async ({
        sessionKey,
        sessionId,
      }: (typeof request.candidates)[number]) => {
        if (scope(authority, sessionId).sessionKey !== sessionKey) {
          throw new SessionWorkStartChangedError("The chat changed during search.");
        }
        const entry = await readEntry(authority, sessionId);
        const revision = committedSearchRevision(entry);
        if (!revision) {
          throw new SessionWorkStartChangedError("The chat changed during search.");
        }
        return { entry, revision };
      };
      return chatSearch.search(
        authority.profileId,
        request,
        async (candidate) => {
          const { entry, revision } = await readSearchEntry(candidate);
          const { chat } = await readWithUsage(authority, candidate.sessionId, entry);
          return {
            revision,
            messages: chat.messages.map(toolMessage),
          };
        },
        authority.assertCurrent,
        assertSnapshotCurrent,
        {
          async sequences() {
            const selected = new Map<string, number[]>();
            for (const { chatId, sequence } of await listProtectedConversationPostSequences(
              options.stateDir,
              postReadAuthority(authority),
              candidates,
            )) {
              const chatSequences = selected.get(chatId) ?? [];
              chatSequences.push(sequence);
              selected.set(chatId, chatSequences);
            }
            return selected;
          },
          async read(candidate, selected) {
            const { entry } = await readSearchEntry(candidate);
            const posts = await readChatPosts(authority, summary(entry), selected);
            return posts.map(({ sequence, message }) =>
              Object.assign(toolMessage(message), { sequence }),
            );
          },
        },
      );
    },
    clearChatSearch: chatSearch.clear,
    closeChatSearch: chatSearch.close,
    async readSdkJournalReceipt(
      authority: ProtectedChatAuthority,
      id: string,
      operationId: string,
    ) {
      const entry = await readEntry(authority, id);
      const identity = entry.protectedSdkJournal?.importedIdentities?.find(
        ([, item]) => item.delivery?.operationId === operationId,
      )?.[1];
      if (!identity?.delivery) {
        return undefined;
      }
      const { chat } = await readWithUsage(authority, id, entry);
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
    async warmSdkJournalProjection(
      authority: ProtectedChatAuthority,
      chatId: string,
      generation: string,
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">,
    ) {
      const entry = await readEntry(authority, chatId);
      const journal = entry.protectedSdkJournal;
      if (
        entry.archivedAt === undefined &&
        journal?.generation === generation &&
        sdkProjection.needsWarmup(
          { profileId: authority.profileId, chatId, lifecycleRevision: journal.lifecycleRevision },
          generation,
        )
      ) {
        await projectSdkJournalEntry(authority, chatId, files, entry);
      }
    },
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
      automationProposals?: readonly ProtectedAutomationProposal[];
      onReplyCommitted?(reply: CommittedSdkReply): void;
      noteJournalSave?(stage: "first_message" | "reply", facts: JournalSaveFacts): void;
      noteJournalReplySuffixRefusal?(reason: JournalSuffixRefusalReason): void;
      resumeFirstRequestId?: string;
      firstEntry?: SessionEntry;
      worker: SdkJournalWorkerFence;
      readWorkerFence(): SdkJournalWorkerFence;
      restoredLease?: SdkJournalLease;
      preparedLeaseId?: string;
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
        (input.preparedLeaseId !== undefined && (previous || input.restoredLease)) ||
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
      const journalAccessCheck = async (
        continuation:
          | (Pick<ProtectedChatAuthority, "assertCurrent"> & {
              revalidate(): Promise<void>;
            })
          | undefined,
        note: (accessMs: number) => void,
      ) => {
        const started = performance.now();
        try {
          await authority.revalidate();
          await continuation?.revalidate();
        } finally {
          note(Math.round(performance.now() - started));
        }
      };
      const previousProjection = () => before;
      let custody = await prepareSdkJournal({ ...input, previousProjection }, input.restoredLease);
      let publishingReply = false;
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
              runId: string;
              userText: string;
              replyToPostId?: string;
              attachments?: ProtectedMessage["attachments"];
              modelImages?: readonly AdmittedJournalImageInput[];
              ownerTestSessionHash?: string;
              mainPostSequence?: number;
            },
          ) {
            if (previous || !entry.lifecycleRevision) {
              throw new Error("The first SDK message was already admitted.");
            }
            try {
              const verify: VerifySdkJournal = async (
                records,
                _append,
                { bytes, staging, checks },
              ) => {
                const projectionStarted = performance.now();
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
                  !event
                ) {
                  throw new JournalProjectionMismatch("user");
                }
                if (!matchesSdkJournalImages(projected, user.attachments, expected.modelImages)) {
                  const shape = projected.firstMessageAttachments;
                  throw new JournalProjectionMismatch(
                    "attachments",
                    undefined,
                    shape && {
                      ...shape,
                      expected: expected.modelImages?.length ?? 0,
                      projected: user.attachments?.length ?? 0,
                    },
                  );
                }
                const projectionMs =
                  performance.now() - projectionStarted - checks.sealMs - checks.recordReadMs;
                await journalAccessCheck(undefined, (accessMs) =>
                  input.noteJournalSave?.("first_message", {
                    ...bytes,
                    staging,
                    verification: "whole",
                    reason: "first_message",
                    projection_ms: Math.round(Math.max(0, projectionMs)),
                    seal_check_ms: Math.round(checks.sealMs),
                    stored_prefix_check_ms: Math.round(checks.storedPrefixMs),
                    record_read_ms: Math.round(checks.recordReadMs),
                    access_check_ms: accessMs,
                  }),
                );
                const identities: NonNullable<StoredSdkJournal["importedIdentities"]> = [
                  [
                    event,
                    {
                      id: user.id,
                      role: "user",
                      native: true,
                      nativeFirstMessage: true,
                      runId: expected.runId,
                      ...(expected.replyToPostId && { replyToPostId: expected.replyToPostId }),
                      ...(expected.mainPostSequence !== undefined && {
                        mainPostSequence: expected.mainPostSequence,
                      }),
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
                return { identities, visibleRequestIds: [expected.requestId] };
              };
              previous = await custody.publish(manifest, readFile, verify);
            } finally {
              custody.settle();
            }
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
            loadedPlugins?: SdkJournalImportedMessage["loadedPlugins"];
            ownerTestSessionHash?: string;
            mainPostSequence?: number;
            replyUsage?: SdkJournalImportedMessage["replyUsage"];
            activityFileIds?: SdkJournalImportedMessage["activityFileIds"];
            userText: string;
            steering?: ReadonlyMap<string, string>;
            stopped?: true;
            preservedAnswerEventId?: string;
            replyToPostId?: string;
            answer: string;
            continuation?: {
              replyEventId: string;
              authority: {
                assertCurrent(): void;
                revalidate(): Promise<void>;
              };
            };
            noteReplyRepeat?: (
              facts: NonNullable<SdkJournalProjection["replyRepeatEvidence"]>,
            ) => void;
            finalAnswerOnly?: true;
            /** Turn timing for each serial publish step. */
            mark?: (step: "journalCheckpointRead" | "journalStaged" | "journalVerified") => void;
            attachments?: ProtectedMessage["attachments"];
            modelImages?: readonly AdmittedJournalImageInput[];
            reply?: Pick<
              ProtectedMessage,
              | "answeringModel"
              | "requestedModel"
              | "fallbackReason"
              | "modelFallback"
              | "activity"
              | "widgets"
              | "files"
            >;
          },
        ) {
          if (publishingReply) {
            throw new Error("The SDK journal already attempted reply publication.");
          }
          publishingReply = true;
          try {
            if (checkpointsFirstMessage) {
              if (!previous) {
                throw new Error("The first SDK message was not committed.");
              }
              // The checkpoint is durable before inference. Read it back when the reply needs custody.
              const committed = await readEntry(authority, chatId);
              const checkpoint = committed.protectedSdkJournal;
              if (
                !checkpoint ||
                checkpoint.generation !== previous.generation ||
                checkpoint.lifecycleRevision !== entry.lifecycleRevision
              ) {
                throw new Error("The committed first SDK message could not be recovered.");
              }
              before = await projectSdkJournalEntry(authority, chatId, files, committed);
              if (!before) {
                throw new Error("The committed first SDK message could not be recovered.");
              }
              previous = checkpoint;
              custody = await prepareSdkJournal(
                { authority, chatId, files, ...fence, previousProjection },
                {
                  ...fence.worker,
                  leaseId: custody.admission.leaseId,
                  profileId: authority.profileId,
                  chatId,
                  lifecycleRevision: checkpoint.lifecycleRevision,
                  expected: checkpoint,
                },
              );
              expected.mark?.("journalCheckpointRead");
            }
            let replyRepeatEvidence: SdkJournalProjection["replyRepeatEvidence"];
            let reply: Omit<CommittedSdkReply, "generation"> | undefined;
            const verify: VerifySdkJournal = async (
              records,
              readAppend,
              { appendUnavailable, bytes, staging, checks },
            ) => {
              expected.mark?.("journalStaged");
              const continuationId = expected.continuation?.replyEventId;
              const projectionOptions = {
                observeReplyRequestId: expected.noteReplyRepeat ? expected.requestId : undefined,
                finalAnswerOnlyRequestId: expected.finalAnswerOnly ? expected.requestId : undefined,
                preservedAnswerEventId: expected.stopped
                  ? undefined
                  : expected.preservedAnswerEventId,
              };
              const projectionStarted = performance.now();
              const suffix =
                readAppend && before && !hasAdmittedFirstMessage && !continuationId
                  ? await projectSdkJournalReplyAppend(
                      chatId,
                      readAppend(),
                      before,
                      expected.requestId,
                      projectionOptions,
                      expected.steering,
                    )
                  : undefined;
              const suffixRefusal = suffix && "reason" in suffix ? suffix.reason : undefined;
              if (suffixRefusal) {
                input.noteJournalReplySuffixRefusal?.(suffixRefusal);
              }
              const appended = suffix && "projection" in suffix ? suffix.projection : undefined;
              let projected = appended;
              if (!projected) {
                const identities = new Map(previous?.importedIdentities);
                if (continuationId) {
                  if (identities.has(continuationId)) {
                    throw new JournalProjectionMismatch("tail");
                  }
                  identities.set(continuationId, {
                    id: continuationId,
                    role: "assistant",
                    native: true,
                    continuationOfRequestId: expected.requestId,
                  });
                }
                projected = await projectSdkJournal(
                  chatId,
                  records,
                  identities,
                  undefined,
                  projectionOptions,
                );
              }
              const prior = appended ? [] : (before?.messages ?? []);
              const start = prior.length - (hasAdmittedFirstMessage ? 1 : 0);
              const [user, ...tail] = projected.messages.slice(start);
              const assistant = expected.stopped
                ? tail.findLast((message) => message.role === "assistant")
                : tail.at(-1);
              const takenSteeringIds = new Set<string>();
              const nativeUser = user && projected.userEventByMessageId.get(user.id);
              const nativeReply = assistant && projected.replyEventByMessageId.get(assistant.id);
              const projectedHistory = projected.messages.slice(0, prior.length);
              if (!isDeepStrictEqual(projectedHistory, prior)) {
                throw new JournalProjectionMismatch(
                  "history",
                  journalHistoryMismatch(before?.messages ?? [], projected.messages),
                );
              }
              if (
                user?.role !== "user" ||
                user.text !== expected.userText ||
                user.requestId !== expected.requestId
              ) {
                throw new JournalProjectionMismatch("user");
              }
              if (
                assistant?.role !== "assistant" ||
                (assistant.status !== "complete" &&
                  !(expected.stopped && assistant.status === "interrupted"))
              ) {
                throw new JournalProjectionMismatch("reply");
              }
              const textDiffers =
                !expected.stopped && assistant.text !== expected.answer
                  ? textDifference(assistant.text, expected.answer)
                  : undefined;
              // The sealed journal owns an ordinary chat reply. Discarding it would lose the member's messages too.
              // A recovered or preserved answer and an automation result act on the guest's exact text, so they stay strict.
              if (
                textDiffers &&
                (continuationId ||
                  expected.preservedAnswerEventId ||
                  entry.protectedAutomationRunId)
              ) {
                throw new JournalProjectionMismatch("terminal_text");
              }
              if (expected.preservedAnswerEventId && projected.preservedReplyId !== assistant.id) {
                throw new JournalProjectionMismatch("reply");
              }
              const admittedUsers = new Set([user.id]);
              for (const message of tail) {
                if (message === assistant) {
                  continue;
                }
                if (message.role === "user") {
                  const id = message.requestId;
                  if (
                    !id ||
                    takenSteeringIds.has(id) ||
                    expected.steering?.get(id) !== message.text ||
                    message.attachments?.length ||
                    !projected.userEventByMessageId.has(message.id)
                  ) {
                    throw new JournalProjectionMismatch("user");
                  }
                  admittedUsers.add(message.id);
                  takenSteeringIds.add(id);
                } else if (
                  !expected.steering?.size ||
                  !admittedUsers.has(projected.replyUserByMessageId.get(message.id) ?? "")
                ) {
                  throw new JournalProjectionMismatch("reply");
                }
              }
              if (
                !nativeUser ||
                !nativeReply ||
                (continuationId && nativeReply !== continuationId) ||
                (takenSteeringIds.size || expected.stopped
                  ? projected.lastMessageId !==
                      (expected.stopped ? tail.at(-1)?.id : assistant.id) ||
                    !admittedUsers.has(projected.replyUserByMessageId.get(assistant.id) ?? "")
                  : !sdkJournalTailBoundary(projected, user.id, assistant.id))
              ) {
                throw new JournalProjectionMismatch("tail");
              }
              const derivedImages = (projection: SdkJournalProjection | undefined) =>
                Array.from(
                  { length: protectedAttachmentPolicy(null).maxAttachments },
                  (_, index) => {
                    const image = projection?.images.get(`sdk-image-${nativeUser}-${index}`);
                    return image?.derived && { assetId: image.assetId, ...image.derived };
                  },
                );
              const attachmentsMatch = hasAdmittedFirstMessage
                ? isDeepStrictEqual(user.attachments, before?.messages.at(-1)?.attachments) &&
                  isDeepStrictEqual(derivedImages(before), derivedImages(projected))
                : matchesSdkJournalImages(projected, user.attachments, expected.modelImages);
              if (!attachmentsMatch) {
                throw new JournalProjectionMismatch("attachments");
              }
              const projectionMs =
                performance.now() -
                projectionStarted -
                checks.sealMs -
                checks.storedPrefixMs -
                checks.recordReadMs;
              await journalAccessCheck(expected.continuation?.authority, (accessMs) => {
                const measured = {
                  ...bytes,
                  staging,
                  projection_ms: Math.round(Math.max(0, projectionMs)),
                  seal_check_ms: Math.round(checks.sealMs),
                  stored_prefix_check_ms: Math.round(checks.storedPrefixMs),
                  record_read_ms: Math.round(checks.recordReadMs),
                  access_check_ms: accessMs,
                };
                const facts = { ...measured, ...(textDiffers && { text_differs: textDiffers }) };
                input.noteJournalSave?.(
                  "reply",
                  appended
                    ? { ...facts, verification: "append" }
                    : {
                        ...facts,
                        verification: "whole",
                        reason: hasAdmittedFirstMessage
                          ? "first_message_reply"
                          : continuationId
                            ? "continuation"
                            : (suffixRefusal ??
                              (readAppend ? "prior_projection_unavailable" : appendUnavailable)),
                      },
                );
              });
              expected.mark?.("journalVerified");
              replyRepeatEvidence = projected.replyRepeatEvidence;
              reply = {
                responseId: assistant.id,
                userCreatedAt: user.createdAt,
                createdAt: assistant.createdAt,
                ...(expected.steering && { takenSteeringIds: [...takenSteeringIds] }),
                ...(expected.stopped && { stopped: true as const }),
                ...(textDiffers && { textDiffers }),
                proposals: [...(input.automationProposals ?? [])],
                usage: expected.replyUsage ?? undefined,
              };
              const receivedPostSequence = hasAdmittedFirstMessage
                ? (previous?.importedIdentities ?? []).find(([key]) => key === nativeUser)?.[1]
                    .mainPostSequence
                : expected.mainPostSequence;
              return {
                ...(appended && { indexAppend: true as const }),
                visibleRequestIds:
                  appended && before && previous?.visibleRequestIds
                    ? [...previous.visibleRequestIds, ...requestIds(projected.messages)]
                    : visibleRequestIds(
                        entry,
                        appended && before
                          ? [...before.messages, ...projected.messages]
                          : projected.messages,
                      ),
                append: [
                  ...(!hasAdmittedFirstMessage
                    ? [
                        [
                          nativeUser,
                          {
                            id: user.id,
                            role: "user",
                            native: true,
                            runId: expected.runId,
                            ...(expected.replyToPostId && {
                              replyToPostId: expected.replyToPostId,
                            }),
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
                      ...(continuationId === nativeReply && {
                        continuationOfRequestId: expected.requestId,
                      }),
                      ...(expected.finalAnswerOnly && {
                        finalAnswerOnlyRequestId: expected.requestId,
                      }),
                      ...(expected.preservedAnswerEventId && {
                        preservedAnswerEventId: expected.preservedAnswerEventId,
                      }),
                      runId: expected.runId,
                      ...(receivedPostSequence !== undefined && {
                        mainPostSequence: receivedPostSequence,
                      }),
                      ...(expected.loadedPlugins && { loadedPlugins: expected.loadedPlugins }),
                      ...(expected.ownerTestSessionHash && {
                        ownerTestSessionHash: expected.ownerTestSessionHash,
                      }),
                      ...(expected.creationIntents?.length && {
                        creationIntents: expected.creationIntents,
                      }),
                      ...(input.automationProposals?.length && {
                        automationProposals: [...input.automationProposals],
                      }),
                      replyUsage: expected.replyUsage,
                      ...(expected.activityFileIds?.length && {
                        activityFileIds: expected.activityFileIds,
                      }),
                      ...expected.reply,
                    },
                  ],
                ],
              };
            };
            const committed = await custody.publish(
              manifest,
              readFile,
              verify,
              expected.continuation?.authority,
            );
            if (replyRepeatEvidence) {
              expected.noteReplyRepeat?.(replyRepeatEvidence);
            }
            if (reply) {
              input.onReplyCommitted?.({ ...reply, generation: committed.generation });
            }
            return committed;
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
      const current = await readEntry(caller, chatId);
      if (current.archivedAt !== undefined) {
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
            if (entry.archivedAt !== undefined) {
              return missing();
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
            const empty =
              edit.type === "append" &&
              !entry.protectedSdkJournal &&
              entry.protectedSdkJournalPending;
            if (empty) {
              await assertEmptyJournalSource(caller, entry);
              await caller.revalidate();
            }
            const source = empty
              ? []
              : (await projectSdkJournalEntry(caller, chatId, files, entry))?.messages;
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
            const session = await scripts.openNativeCopilot(
              { ...caller, memberId: caller.profileId, sessionId: chatId },
              {
                type: "open",
                historyOnly: true,
                model: "grogu-journal",
                sessionId: randomUUID(),
                github: null,
                sparky: null,
              },
              undefined,
              undefined,
              undefined,
              undefined,
              async (worker, readWorkerFence) => {
                custody = await prepareSdkJournal({
                  ...input,
                  worker,
                  readWorkerFence,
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
            let writeError: unknown;
            try {
              if (!custody || !session.sealJournal) {
                throw new Error("The SDK journal edit was not admitted.");
              }
              let verify: NonNullable<Parameters<typeof publishSdkJournalSnapshot>[0]["verify"]>;
              if (edit.type === "append") {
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
                  return { identities, visibleRequestIds: visibleRequestIds(entry, source) };
                };
              } else {
                if (!custody.truncateBoundary || !session.truncateHistory) {
                  throw new Error("The admitted SDK worker cannot truncate Main history.");
                }
                const { eventId, startIndex } = custody.truncateBoundary;
                await session.truncateHistory(eventId);
                const removed = new Set(source.slice(startIndex).map(({ id }) => id));
                const retained = entry.protectedSdkJournal?.importedIdentities?.filter(
                  ([, identity]) => !removed.has(identity.id),
                );
                verify = async (records) => {
                  const projection = await projectSdkJournal(
                    chatId,
                    records,
                    retained && new Map(retained),
                  );
                  if (!isDeepStrictEqual(projection.messages, source.slice(0, startIndex))) {
                    throw new Error(
                      "Native truncation changed messages outside the admitted Main tail.",
                    );
                  }
                  await caller.revalidate();
                  return {
                    identities: retained,
                    visibleRequestIds: visibleRequestIds(entry, projection.messages),
                  };
                };
              }
              const sealed = await session.sealJournal();
              return await custody.publish(sealed.manifest, sealed.source.read, verify);
            } catch (error) {
              writeError = error;
              throw error;
            } finally {
              custody?.settle();
              await settleJournalWorker(session.close(), writeError);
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
      previous: SdkJournalRetirement | null;
      staged: SdkJournalRetirement;
      files: Pick<AuthorizedUserFiles, "assertCurrent" | "list" | "remove" | "removeFile">;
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
      let winner: StoredSdkJournal | null | undefined;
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
        await retireSupersededSdkJournal(files, chatId, obsolete, winner);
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
      const entry = await readEntry(authority, id, true);
      const journal = entry.protectedSdkJournal;
      if (!journal) {
        return missing();
      }
      const index = currentSdkJournalPageIndex(journal);
      const image =
        index && !index.unsupported
          ? indexedSdkJournalImage(index, filename)
          : (await projectSdkJournalEntry(authority, id, files, entry))?.images.get(filename);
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
      if (!entry.protectedSdkJournal) {
        return missing();
      }
      const { chat, usage } = await readWithUsage(authority, id, entry);
      const runIds = new Set(
        entry.protectedAutomationRunId && responseId !== undefined
          ? (entry.protectedSdkJournal?.importedIdentities ?? []).flatMap(([, identity]) =>
              identity.id !== responseId ? [] : sdkJournalSourceRuns(identity),
            )
          : [],
      );
      return {
        chat,
        usage,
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
    async inspectMainAlertJournal(authority: ProtectedChatAuthority) {
      const chatId = protectedConversationId(authority.profileId, "main");
      const entry = await readEntry(authority, chatId).catch((error: unknown) => {
        if (error instanceof ProtectedError && error.status === 404) {
          return undefined;
        }
        throw error;
      });
      if (
        !entry ||
        !isExactProtectedMainChat(entry, authority.profileId) ||
        !entry.lifecycleRevision ||
        entry.archivedAt !== undefined
      ) {
        return undefined;
      }
      const journal = entry.protectedSdkJournal;
      const retirement = entry.protectedMainAlertJournalRetirement;
      const generation =
        (typeof retirement === "string" ? retirement : retirement?.generation) ??
        journal?.generation;
      if (!generation) {
        return undefined;
      }
      const counts =
        !retirement && journal
          ? await countMainAlertJournal(authority, chatId, journal)
          : undefined;
      if (counts && counts.alertCount === 0) {
        return undefined;
      }
      return {
        profileId: authority.profileId,
        chatId,
        lifecycleRevision: entry.lifecycleRevision,
        generation,
        ...(counts ?? { pendingRetirement: true as const }),
      };
    },
    async resetMainAlertJournal(
      authority: ProtectedChatAuthority & { revalidate(): Promise<void> },
      input: { chatId: string; lifecycleRevision: string; generation: string },
      files: Pick<AuthorizedUserFiles, "list" | "remove" | "removeFile">,
    ) {
      const { chatId, lifecycleRevision, generation } = input;
      const target = scope(authority, chatId);
      if (chatId !== protectedConversationId(authority.profileId, "main") || !validId(generation)) {
        return missing();
      }
      return runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [chatId, target.sessionKey],
        run: async () => {
          const conflict = () =>
            new ProtectedError(
              409,
              "main_history_changed",
              "Main changed. Run the inventory again.",
            );
          const entry = await readEntry(authority, chatId);
          if (
            !isExactProtectedMainChat(entry, authority.profileId) ||
            entry.lifecycleRevision !== lifecycleRevision ||
            entry.archivedAt !== undefined
          ) {
            throw conflict();
          }
          const journal = entry.protectedSdkJournal;
          const retirement = entry.protectedMainAlertJournalRetirement;
          const retired =
            typeof retirement === "string"
              ? { generation: retirement, sdkSessionId: "" }
              : retirement;
          let detached = false;
          if (retirement !== undefined) {
            if (retired?.generation !== generation || journal?.generation === generation) {
              throw conflict();
            }
          } else if (journal) {
            if (
              journal.generation !== generation ||
              journal.lifecycleRevision !== lifecycleRevision ||
              !(await countMainAlertJournal(authority, chatId, journal)).alertCount
            ) {
              throw conflict();
            }
            await authority.revalidate();
            let committed = false;
            await patchSessionEntryCore(
              target,
              (candidate) => {
                const current = check(authority, chatId, candidate);
                if (
                  current.lifecycleRevision !== lifecycleRevision ||
                  current.protectedSdkJournal?.generation !== generation
                ) {
                  throw conflict();
                }
                return {
                  protectedSdkJournal: undefined,
                  protectedSdkJournalPending: true,
                  protectedMainAlertJournalRetirement: {
                    generation,
                    sdkSessionId: journal.sdkSessionId,
                    files: journal.files,
                    ...(journal.chunks && { chunks: journal.chunks }),
                    ...(journal.chunkBytes && { chunkBytes: journal.chunkBytes }),
                  },
                  protectedLatestTurn: undefined,
                  updatedAt: Math.max(Date.now(), current.updatedAt + 1),
                };
              },
              {
                requireWriteSuccess: true,
                workerGuard: { assertCurrent: authority.assertCurrent },
                onCommitted: (current) => {
                  committed =
                    current.protectedSdkJournal === undefined &&
                    current.protectedSdkJournalPending === true;
                  if (committed) {
                    options.onChatChanged?.(authority.profileId);
                  }
                },
              },
            );
            if (!committed) {
              throw conflict();
            }
            sdkProjection.clear({ profileId: authority.profileId, chatId });
            detached = true;
          } else if (entry.protectedSdkJournalPending) {
            return "already-reset" as const;
          } else {
            throw conflict();
          }
          // Retire only after the new pointer is confirmed. The same plan can finish cleanup.
          await authority.revalidate();
          if (detached || !journal) {
            await withTranscriptWriteLock(
              {
                ...target,
                sessionId: chatId,
                expectedLifecycleRevision: lifecycleRevision,
              },
              ({ replaceEvents }) => {
                authority.assertCurrent();
                return replaceEvents([]);
              },
            );
            await authority.revalidate();
          }
          const obsolete = detached ? journal : retired;
          if (!obsolete) {
            throw conflict();
          }
          await retireSupersededSdkJournal(
            files,
            chatId,
            obsolete,
            detached ? null : (journal ?? null),
          );
          authority.assertCurrent();
          await patchSessionEntryCore(
            target,
            (candidate) => {
              const current = check(authority, chatId, candidate);
              if (
                current.lifecycleRevision !== lifecycleRevision ||
                current.protectedSdkJournal?.generation === generation ||
                (typeof current.protectedMainAlertJournalRetirement === "string"
                  ? current.protectedMainAlertJournalRetirement
                  : current.protectedMainAlertJournalRetirement?.generation) !== generation
              ) {
                throw conflict();
              }
              return { protectedMainAlertJournalRetirement: undefined };
            },
            { requireWriteSuccess: true, workerGuard: { assertCurrent: authority.assertCurrent } },
          );
          return detached ? ("reset" as const) : ("already-reset" as const);
        },
      });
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
      if (source.boundResponseId !== undefined) {
        throw new ProtectedError(
          409,
          "delivery_pending",
          "The result source reply is unavailable.",
        );
      }
      return undefined;
    },
    readWithPosts,
    readPageWithPosts,
    async readReportChatSource(
      authority: ProtectedChatAuthority & { revalidate?: () => Promise<void> },
      id: string,
      reportAccess?: { submitting: true },
    ) {
      const current = await readEntry(authority, id);
      if (!reportAccess?.submitting && !current.protectedSdkJournal) {
        return missing();
      }
      const saved = reportAccess?.submitting
        ? await readWithPosts(authority, id, current)
        : undefined;
      const { chat, usage } = saved ?? (await readWithUsage(authority, id, current));
      return {
        chat,
        usage,
        events: journalReportEvents(chat.messages),
        source: saved ? ("saved-chat" as const) : ("sdk-journal" as const),
        journalCount: saved?.messages.length,
      };
    },
    async readRetainedReportChatSource(
      authority: ProtectedChatAuthority & { revalidate?: () => Promise<void> },
      id: string,
      reference: TranscriptPrefix & {
        title: string;
        source?: "sdk-journal" | "saved-chat";
        journalCount?: number;
      },
    ) {
      if (reference.source === undefined) {
        return undefined;
      }
      const current = await readEntry(authority, id);
      const saved =
        reference.source === "saved-chat" ? await readWithPosts(authority, id, current) : undefined;
      const { chat } = saved ?? (await readWithUsage(authority, id, current));
      let messages = chat.messages.slice(0, reference.eventCount);
      if (saved) {
        const { journalCount } = reference;
        if (journalCount === undefined) {
          return undefined;
        }
        const postCount = reference.eventCount - journalCount;
        if (saved.messages.length < journalCount || saved.postMessages.length < postCount) {
          return undefined;
        }
        // Each store can append a message that sorts before a message already in the report.
        messages = mergeChatPosts(
          saved.messages.slice(0, journalCount),
          saved.postMessages.slice(0, postCount),
        );
      }
      const events = readVerifiedTranscriptPrefix(journalReportEvents(messages), reference);
      if (!events) {
        return undefined;
      }
      return {
        chat: { ...chat, title: reference.title, messages },
        usage: current.protectedSdkJournal
          ? sdkJournalReplyUsage(
              current.protectedSdkJournal,
              new Set(messages.map((message) => message.id)),
            )
          : undefined,
        events,
      };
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
    async recoverSdkJournals(assertCurrent: () => void) {
      const rows = await readSessionEntrySummariesInWorker({ agentId, env, storePath });
      if (rows.length) {
        assertCurrent();
        const durable = await withSqliteSessionPageReclamation(
          { agentId, env, path: storePath },
          async (checkpoint, assertDatabaseCurrent) => {
            assertCurrent();
            const result = await checkpoint(0);
            assertDatabaseCurrent();
            return result.checkpointCompleted;
          },
        );
        assertCurrent();
        if (!durable) {
          console.error(
            "[protected-journal-recovery] Retaining all files until a durable checkpoint.",
          );
          return 0;
        }
      }
      const persistedIds = new Set(rows.map(({ entry }) => entry.sessionId));
      const known = new Map<string, string>();
      for (const { sessionKey, entry } of rows) {
        const profileId = sessionCreatorProfileId(entry.createdActor);
        if (profileId && sessionKey === `${prefix(profileId)}${entry.sessionId}`) {
          known.set(`${authorizedUserFilesDirectory(profileId)}/${entry.sessionId}`, sessionKey);
        }
      }
      let removed = 0;
      await forEachAuthorizedUserFiles(
        {
          usersRoot: options.usersRoot,
          assertCurrent,
          maxBytes: options.maxFileBytes,
          encryption: options.encryption,
        },
        async (files, directory) => {
          let ids: string[];
          try {
            ids = await files.list("chats");
          } catch (error) {
            if (error instanceof FsSafeError && error.code === "not-found") {
              return;
            }
            throw error;
          }
          for (const id of ids.filter(validId)) {
            try {
              const root = await files.stat(chatSdkJournalDirectory(id));
              if (!root.isDirectory) {
                throw new Error("The SDK journal storage root is not a directory.");
              }
            } catch (error) {
              if (error instanceof FsSafeError && error.code === "not-found") {
                continue;
              }
              throw error;
            }
            const sessionKey = known.get(`${directory}/${id}`);
            if (!sessionKey && persistedIds.has(id)) {
              throw new Error("Cannot recover SDK journal files with ambiguous chat ownership.");
            }
            const entry =
              sessionKey &&
              (await withSessionEntryReadOnlyInWorker(
                { agentId, env, storePath, sessionKey },
                assertCurrent,
                async (result) => {
                  if (!result.ok) {
                    throw result.error;
                  }
                  if (!result.value || result.value.sessionId !== id) {
                    throw new Error("The SDK journal chat changed during startup recovery.");
                  }
                  return result.value;
                },
              ));
            const retirement = entry ? entry.protectedMainAlertJournalRetirement : undefined;
            removed += await recoverSdkJournalFiles(
              files,
              id,
              [
                (entry && entry.protectedSdkJournal) || null,
                typeof retirement === "string"
                  ? { generation: retirement, sdkSessionId: "" }
                  : (retirement ?? null),
              ],
              options.noteDamagedJournal,
            );
          }
        },
      );
      return removed;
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
    withTrackedChatWrite,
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
    ): Promise<ProtectedChat> {
      authority.assertCurrent();
      const authoring = creation && "kind" in creation ? creation : undefined;
      if (automationRun && (authoring || !validId(automationRun.automationId))) {
        throw new ProtectedError(400, "invalid_request", "The automation identity is invalid.");
      }
      const id = automationRun?.chatId ?? conversation?.chatId ?? randomUUID();
      if (!validId(id)) {
        throw new ProtectedError(400, "invalid_request", "The chat identity is invalid.");
      }
      const entry = await prepareNewEntry(authority, id, title, selectedAgentId, {
        budgetExempt: automationRun !== undefined || conversation?.kind === "main",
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
        {
          requireWriteSuccess: true,
          commitGuard: authority.assertCurrent,
          onLifecycleCommitted: (committed) => notifyChatChanged(authority.profileId, committed),
        },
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
      journal: Pick<Parameters<typeof forkSdkJournal>[0], "authority" | "files" | "scripts">,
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
        await forkSdkJournal({ ...journal, entry, parent: liveParent });
        return { chat: summary(entry), created: true };
      });
    },
    /** Copies chosen side replies into the parent as one message; no model call. */
    async returnSide(
      authority: ProtectedChatAuthority,
      sideId: string,
      input: { requestId: string; messageIds: string[]; note?: string },
      // Wraps only a new append, so a replay never needs storage admission.
      appendJournal: (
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
        if (!parent.protectedSdkJournal && !parent.protectedSdkJournalPending) {
          throw new ProtectedError(
            409,
            "chat_conflict",
            "The parent chat is not ready for a returned reply.",
          );
        }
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
        if (journalPrior) {
          return await takeReceipt(journalPrior.id);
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
        const receipt = await appendJournal(
          parentId,
          {
            operationId: idempotencyKey,
            message: { text, status: "complete", sideNote: { chatId: sideId, title }, widgets },
          },
          admittedTurn,
        );
        return await takeReceipt(receipt.messageId);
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
    async withCurrentTitle<T>(
      authority: ProtectedChatAuthority,
      id: string,
      use: (title: string) => Promise<T>,
    ) {
      return await runExclusiveSessionLifecycle({
        scope: storePath,
        identities: [id, scope(authority, id).sessionKey],
        run: async () => use(summary(await readEntry(authority, id)).title),
      });
    },
    async rename(
      authority: ProtectedChatAuthority,
      id: string,
      version: string,
      title: string,
    ): Promise<ProtectedChatSummary> {
      const current = await readEntry(authority, id);
      const target = scope(authority, id);
      const identities = [id, target.sessionKey];
      if (isSessionLifecycleMutationActive(storePath, identities)) {
        throw new ProtectedError(409, "busy", "Wait for the chat change before renaming.");
      }
      const updatedAt = Number(version);
      const prepareRename = (candidate: SessionEntry) => {
        const latest = check(authority, id, candidate);
        // A reply can advance the version without replacing the chat.
        if (
          latest.lifecycleRevision !== current.lifecycleRevision ||
          !Number.isSafeInteger(updatedAt) ||
          updatedAt < (latest.createdAt ?? 0) ||
          updatedAt > latest.updatedAt ||
          String(updatedAt) !== version
        ) {
          throw new ProtectedError(
            412,
            "version_conflict",
            "Reload the chat before renaming. The chat version does not match.",
          );
        }
        return { displayName: title, protectedTitlePending: false };
      };
      const entry = await withTrackedChatWrite(authority, current, () =>
        runExclusiveSessionLifecycle({
          scope: storePath,
          identities,
          run: async () => {
            if (options.onTitleChanged) {
              prepareRename(await readEntry(authority, id));
              // If the process stops between database commits, the old name must not stay public.
              await options.onTitleChanged(authority, id, "");
            }
            const renamed = await patchSessionEntryCore(target, prepareRename, {
              workerGuard: { assertCurrent: authority.assertCurrent },
              requireWriteSuccess: true,
              preserveActivity: true,
              onCommitted: (committed) => notifyChatChanged(authority.profileId, committed),
            });
            await options.onTitleChanged?.(
              authority,
              id,
              summary(check(authority, id, renamed ?? undefined)).title,
            );
            return renamed;
          },
        }),
      );
      return summary(check(authority, id, entry ?? undefined));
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
          onCommitted: (committed) => notifyChatChanged(authority.profileId, committed),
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
          const deletedIds: string[] = [];
          try {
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
              if (!result.deletedEntry) {
                throw conflict();
              }
              deletedIds.push(selected.id);
              notifyChatChanged(authority.profileId, selected.entry);
              onDeleted?.(selected.id);
              sdkProjection.clear({ profileId: authority.profileId, chatId: selected.id });
              authority.assertCurrent();
            }
          } finally {
            await chatSearch.remove(
              authority.profileId,
              () => options.assertStorageHostCurrent?.(),
              deletedIds,
            );
          }
        },
      });
    },
  };
}

export type ProtectedChats = ReturnType<typeof createProtectedChats>;
