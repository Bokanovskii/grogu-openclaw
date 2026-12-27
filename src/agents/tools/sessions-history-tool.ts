import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  CHAT_HISTORY_MAX_ENTRIES,
  CHAT_MESSAGE_MAX_CHARS,
} from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import {
  ChatHistoryParamsSchema,
  ChatPendingInputsPageSchema,
  type ChatHistoryDeltaResult,
  type ChatPendingInputsPage,
  type ChatMessageGetResult,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { capArrayByJsonBytes } from "../../gateway/session-transcript-readers.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  resolveHistoryAnchorPageRange,
  resolveTranscriptPageEnd,
} from "../../sessions/transcript-anchor-page.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import { requesterProfileSchema } from "../schema/typebox.js";
import {
  describeSessionLinkRule,
  describeSessionsHistoryTool,
  SESSION_LINK_RULE_DESCRIPTION,
  SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import { stripToolMessages } from "./chat-history-text.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readToolStringParam,
  textResult,
  ToolInputError,
} from "./common.js";
import { wrapGatewayPersonalToolExecution } from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import {
  getHostSessionAccess,
  type HostSessionTranscriptMessage,
  resolveSessionToolTargetAgentId,
  runWithScopedSessionAccess,
} from "./scoped-session-access.js";
import {
  createSessionVisibilityRowChecker,
  formatSessionToolAccessDenial,
  isSessionToolMainAlias,
  resolveSessionReference,
  resolveSessionToolAccess,
  resolveSessionToolContext,
  resolveVisibleSessionReference,
  shouldResolveSessionIdInput,
} from "./sessions-helpers.js";
import {
  prepareSessionsHistoryTextRead,
  sanitizeHistoryMessage,
  SessionsHistoryTextCursorSchema,
  SessionsHistoryTextOutputSchema,
} from "./sessions-history-text.js";

const SessionsHistoryToolSchema = Type.Object({
  user: requesterProfileSchema(),
  sessionKey: ChatHistoryParamsSchema.properties.sessionKey,
  limit: ChatHistoryParamsSchema.properties.limit,
  offset: Type.With(ChatHistoryParamsSchema.properties.offset, {
    description:
      "Plain-pagination offset. Ignored when messageId is set; limit still bounds anchored history.",
  }),
  pendingBefore: ChatHistoryParamsSchema.properties.pendingBefore,
  messageId: Type.With(ChatHistoryParamsSchema.properties.messageId, {
    description: "Return history around this message id. Ignores offset; limit bounds the window.",
  }),
  sessionId: Type.With(ChatHistoryParamsSchema.properties.sessionId, {
    description:
      "Transcript session id that owns messageId. Requires messageId; omit for the latest tail.",
  }),
  includeTools: Type.Optional(Type.Boolean()),
  textCursor: SessionsHistoryTextCursorSchema,
});

const SessionsHistoryOutputSchema = Type.Union([
  Type.Object(
    {
      sessionKey: Type.String(),
      sessionId: Type.Optional(Type.String()),
      messages: Type.Array(Type.Unknown()),
      truncated: Type.Boolean(),
      droppedMessages: Type.Boolean(),
      contentTruncated: Type.Boolean(),
      contentRedacted: Type.Boolean(),
      bytes: Type.Number(),
      sessionLinkRule: Type.Optional(Type.String({ description: SESSION_LINK_RULE_DESCRIPTION })),
      offset: Type.Optional(Type.Number()),
      nextOffset: Type.Optional(Type.Number()),
      hasMore: Type.Optional(Type.Boolean()),
      totalMessages: Type.Optional(Type.Number()),
      windowReset: Type.Optional(Type.Boolean()),
      pendingInputs: Type.Optional(ChatPendingInputsPageSchema),
    },
    { additionalProperties: false },
  ),
  SessionsHistoryTextOutputSchema,
  Type.Object(
    {
      status: Type.Union([Type.Literal("error"), Type.Literal("forbidden")]),
      error: Type.String(),
    },
    { additionalProperties: false },
  ),
]);

const SESSIONS_HISTORY_MAX_BYTES = 80 * 1024;
const SESSIONS_HISTORY_PENDING_MAX_BYTES = 4096;
type ChatHistoryPaginationMetadata = Partial<
  Record<"offset" | "nextOffset" | "totalMessages", number> & {
    hasMore: boolean;
    windowReset: boolean;
  }
>;
type ChatHistoryReadResult = Pick<ChatHistoryDeltaResult, "messages" | "pendingInputs"> &
  ChatHistoryPaginationMetadata & { sessionId?: string };

function projectHostHistoryMessage(message: HostSessionTranscriptMessage, index: number) {
  return {
    role: message.role,
    content: message.text,
    ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
    __openclaw: { id: message.id, seq: index + 1 },
  };
}

function pageHostHistory(
  messages: readonly HostSessionTranscriptMessage[],
  params: { sessionId: string; limit?: number; offset?: number; messageId?: string },
): ChatHistoryReadResult {
  const { sessionId, offset, messageId } = params;
  const totalMessages = messages.length;
  const limit = Math.min(params.limit ?? 200, CHAT_HISTORY_MAX_ENTRIES);
  let end = resolveTranscriptPageEnd(totalMessages, { offset });
  let start = Math.max(0, end - limit);
  if (messageId) {
    const anchor = messages.findIndex(({ id }) => id === messageId);
    if (anchor === -1) {
      return { sessionId, messages: [], totalMessages };
    }
    const range = resolveHistoryAnchorPageRange(totalMessages, anchor, { maxMessages: limit });
    start = range.readStart + Number(range.hasOverreadContext);
    end = range.endExclusive;
  }
  return {
    sessionId,
    totalMessages,
    messages: messages
      .slice(start, end)
      .map((message, index) => projectHostHistoryMessage(message, start + index)),
    ...(offset !== undefined
      ? { offset, nextOffset: totalMessages - start, hasMore: start > 0 }
      : {}),
  };
}

function boundPendingInputs(page: ChatPendingInputsPage) {
  // Pending input is context for an intentional next action, never executable
  // history. Keep the whole page addressable while sharing one hard byte cap.
  const metadata = page.items.map(({ id, state, acceptedAt }) => ({ id, state, acceptedAt }));
  const messageBudget = Math.floor(
    (SESSIONS_HISTORY_PENDING_MAX_BYTES -
      jsonUtf8Bytes({ ...page, items: metadata }) -
      page.items.length * 12) /
      Math.max(page.items.length, 1),
  );
  let truncated = false;
  let redacted = false;
  const items = page.items.map((item, index) => {
    const result = sanitizeHistoryMessage(item.message, Math.max(1, Math.floor(messageBudget / 8)));
    redacted ||= result.redacted;
    const record = asOptionalRecord(result.message);
    const media = asOptionalRecord(record?.["__openclaw"])?.media;
    const message = { role: "user", content: record?.content, ...(media ? { media } : {}) };
    const oversized = jsonUtf8Bytes(message) > messageBudget;
    truncated ||= result.truncated || oversized;
    return {
      ...metadata[index],
      message: oversized ? { role: "user", content: "[Input omitted; request limit: 1]" } : message,
    };
  });
  const pendingInputs = {
    items,
    total: page.total,
    ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
  };
  return { pendingInputs, bytes: jsonUtf8Bytes(pendingInputs), truncated, redacted };
}

function enforceSessionsHistoryHardCap(params: {
  items: unknown[];
  bytes: number;
  maxBytes: number;
}): { items: unknown[]; bytes: number; hardCapped: boolean } {
  if (params.bytes <= params.maxBytes) {
    return { items: params.items, bytes: params.bytes, hardCapped: false };
  }

  const last = params.items.at(-1);
  const lastOnly = last ? [last] : [];
  const lastBytes = jsonUtf8Bytes(lastOnly);
  if (lastBytes <= params.maxBytes) {
    return { items: lastOnly, bytes: lastBytes, hardCapped: true };
  }

  const placeholder = [buildSessionsHistoryOmittedPlaceholder(last)];
  return { items: placeholder, bytes: jsonUtf8Bytes(placeholder), hardCapped: true };
}

function readHistoryMessageSeq(message: unknown): number | undefined {
  const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  return asPositiveSafeInteger(meta?.seq);
}

function readHistoryMessageId(message: unknown): string | undefined {
  const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  const id = meta?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function capSessionsHistoryAroundMessage(
  items: unknown[],
  messageId: string,
  maxBytes: number,
): { items: unknown[]; bytes: number } {
  const anchorIndex = items.findIndex((item) => readHistoryMessageId(item) === messageId);
  if (anchorIndex === -1) {
    return capArrayByJsonBytes(items, maxBytes);
  }

  let start = anchorIndex;
  let end = anchorIndex + 1;
  let bytes = jsonUtf8Bytes([items[anchorIndex]]);
  let canGrowOlder = start > 0;
  let canGrowNewer = end < items.length;
  while (canGrowOlder || canGrowNewer) {
    if (canGrowOlder) {
      // Singleton arrays preserve JSON's array-element encoding; replacing one
      // bracket with a comma gives the exact growth of this nonempty window.
      const candidateBytes = bytes + jsonUtf8Bytes([items[start - 1]]) - 1;
      if (candidateBytes <= maxBytes) {
        start -= 1;
        bytes = candidateBytes;
      } else {
        canGrowOlder = false;
      }
    }
    canGrowOlder &&= start > 0;

    if (canGrowNewer) {
      const candidateBytes = bytes + jsonUtf8Bytes([items[end]]) - 1;
      if (candidateBytes <= maxBytes) {
        end += 1;
        bytes = candidateBytes;
      } else {
        canGrowNewer = false;
      }
    }
    canGrowNewer &&= end < items.length;
  }
  return { items: items.slice(start, end), bytes };
}

function buildSessionsHistoryOmittedPlaceholder(source: unknown): Record<string, unknown> {
  const seq = readHistoryMessageSeq(source);
  const id = readHistoryMessageId(source);
  return {
    role: "assistant",
    content: "[sessions_history omitted: message too large]",
    ...(seq !== undefined || id !== undefined
      ? {
          __openclaw: {
            ...(seq !== undefined ? { seq } : {}),
            ...(id !== undefined ? { id } : {}),
          },
        }
      : {}),
  };
}

function resolveSessionsHistoryPaginationMetadata(params: {
  messages: unknown[];
  result: ChatHistoryPaginationMetadata | undefined;
  requestedOffset: number | undefined;
  requestedMessageId: string | undefined;
}): ChatHistoryPaginationMetadata {
  const result = params.result;
  if (params.requestedMessageId) {
    return typeof result?.totalMessages === "number" ? { totalMessages: result.totalMessages } : {};
  }
  const offset = typeof result?.offset === "number" ? result.offset : params.requestedOffset;
  if (offset === undefined) {
    return {};
  }

  const totalMessages =
    typeof result?.totalMessages === "number" ? result.totalMessages : undefined;
  if (totalMessages === undefined) {
    return {
      offset,
      ...(typeof result?.nextOffset === "number" ? { nextOffset: result.nextOffset } : {}),
      ...(typeof result?.hasMore === "boolean" ? { hasMore: result.hasMore } : {}),
    };
  }

  // Respect Gateway replay cursors and this tool's own byte cap while always advancing.
  const seq = params.messages
    .map((message) => readHistoryMessageSeq(message))
    .find((value): value is number => typeof value === "number");
  const gatewayOffset = result?.nextOffset;
  const nextOffset =
    seq === undefined
      ? gatewayOffset
      : Math.max(offset + 1, Math.min(gatewayOffset ?? totalMessages, totalMessages - seq + 1));
  const hasMore =
    nextOffset !== undefined
      ? nextOffset < totalMessages
      : typeof result?.hasMore === "boolean"
        ? result.hasMore
        : undefined;
  return {
    offset,
    ...(hasMore === true && nextOffset !== undefined ? { nextOffset } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    totalMessages,
  };
}

export function declareSessionsHistoryTool(opts?: { sessionLinkBase?: string }) {
  return {
    name: "sessions_history",
    description: describeSessionsHistoryTool({ sessionLinkBase: opts?.sessionLinkBase }),
    parameters: SessionsHistoryToolSchema,
  };
}

export function createSessionsHistoryTool(opts?: {
  agentSessionKey?: string;
  sessionReadScopeKey?: string;
  requesterAgentIdOverride?: string;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: AgentToolGatewayRequestCaller;
  sessionLinkBase?: string;
}): AnyAgentTool {
  return {
    label: "Session History",
    ...declareSessionsHistoryTool(opts),
    displaySummary: SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
    outputSchema: SessionsHistoryOutputSchema,
    execute: wrapGatewayPersonalToolExecution(async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const gatewayCall = opts?.callGateway ?? callAgentToolGatewayRequest;
      const sessionKeyParam = readToolStringParam(params, "sessionKey", {
        required: true,
      });
      const limit = readPositiveIntegerParam(params, "limit");
      const offset = readNonNegativeIntegerParam(params, "offset");
      const pendingBefore = readPositiveIntegerParam(params, "pendingBefore");
      const messageId = readToolStringParam(params, "messageId");
      const sessionId = readToolStringParam(params, "sessionId");
      const textCursor = readToolStringParam(params, "textCursor", {
        required: params.textCursor !== undefined,
      });
      if (sessionId && !messageId) {
        throw new ToolInputError("sessionId requires messageId");
      }
      if (textCursor && !messageId) {
        throw new ToolInputError("textCursor requires messageId");
      }
      const includeTools = Boolean(params.includeTools);
      const {
        cfg,
        mainKey,
        alias,
        effectiveRequesterKey,
        mainSessionKey,
        restrictToSpawned,
        sessionVisibility: visibility,
        a2aPolicy,
      } = resolveSessionToolContext(opts);
      const requesterAgentId = resolveSessionAgentIds({
        config: cfg,
        sessionKey: effectiveRequesterKey,
        agentId: opts?.requesterAgentIdOverride,
      }).sessionAgentId;
      const normalizedInputKey = sessionKeyParam.trim();
      const isCurrentSession = normalizedInputKey === "current";
      const isConfiguredMainAlias = isSessionToolMainAlias(normalizedInputKey, { mainKey, alias });
      const inputStoreOwner =
        shouldResolveSessionIdInput(sessionKeyParam) && !isConfiguredMainAlias
          ? { kind: "none" as const }
          : resolvePersistedSessionStoreOwnerForKey(cfg, sessionKeyParam);
      const resolvedSession = await resolveSessionReference({
        action: "history",
        sessionKey: sessionKeyParam,
        ...(isCurrentSession
          ? { agentId: requesterAgentId }
          : inputStoreOwner.kind === "configured"
            ? { agentId: inputStoreOwner.agentId }
            : {}),
        keyAgentId: requesterAgentId,
        alias,
        mainKey,
        requesterInternalKey: effectiveRequesterKey,
        restrictToSpawned,
        callGateway: gatewayCall,
      });
      if (!resolvedSession.ok) {
        return jsonResult({ status: resolvedSession.status, error: resolvedSession.error });
      }
      const resolutionAccess = createSessionVisibilityRowChecker({
        action: "history",
        defaultAgentId:
          resolvedSession.agentId ??
          resolveSessionAgentId({ config: cfg, sessionKey: resolvedSession.key }),
        requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        mainSessionKey,
        visibility,
        a2aPolicy,
      }).check({ key: resolvedSession.key });
      const visibleSession = await resolveVisibleSessionReference({
        action: "history",
        resolvedSession,
        requesterSessionKey: effectiveRequesterKey,
        requesterAgentId,
        restrictToSpawned,
        visibilitySessionKey: sessionKeyParam,
        concealResolutionError: resolutionAccess.allowed ? undefined : resolutionAccess.error,
        callGateway: gatewayCall,
      });
      if (!visibleSession.ok) {
        return jsonResult({
          status: visibleSession.status,
          error: visibleSession.error,
        });
      }
      // From here on, use the canonical key (sessionId inputs already resolved).
      const resolvedKey = visibleSession.key;
      const displayKey = visibleSession.displayKey;
      const targetAgentId = resolveSessionToolTargetAgentId({
        cfg,
        targetSessionKey: resolvedKey,
        resolvedAgentId: visibleSession.agentId,
        requesterAgentId,
      });

      const authorizationKey =
        targetAgentId !== requesterAgentId && !parseAgentSessionKey(resolvedKey)
          ? `agent:${targetAgentId}:${resolvedKey}`
          : resolvedKey;
      const access = await resolveSessionToolAccess({
        action: "history",
        requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        sessionReadScopeKey: opts?.sessionReadScopeKey ? effectiveRequesterKey : undefined,
        mainSessionKey,
        authorizationTargetSessionKey: authorizationKey,
        targetAgentId,
        targetSessionKey: resolvedKey,
        requesterOwned: visibleSession.requesterOwned,
        visibility,
        a2aPolicy,
        callGateway: gatewayCall,
      });
      if (!access.allowed) {
        return jsonResult({
          status: access.status,
          error: formatSessionToolAccessDenial(access, {
            action: "history",
            targetSessionKey: displayKey,
          }),
        });
      }
      const host = getHostSessionAccess();
      const replyMaxBytes = host?.historyReplyMaxBytes;
      // A bounded host reply must carry a continuation even on the initial tail.
      const paginationOffset = messageId ? undefined : (offset ?? (replyMaxBytes ? 0 : undefined));
      const render = replyMaxBytes
        ? (payload: unknown) => textResult(JSON.stringify(payload), payload)
        : jsonResult;
      if (host && sessionId && sessionId !== access.expectedSessionId) {
        return jsonResult({ status: "forbidden", error: "Session is not available." });
      }
      const expectedSessionId = access.expectedSessionId;
      const hostTranscript =
        host?.readTranscript && expectedSessionId
          ? { read: host.readTranscript, sessionId: expectedSessionId }
          : undefined;

      if (textCursor && messageId) {
        const read = prepareSessionsHistoryTextRead({
          textCursor,
          agentId: targetAgentId,
          sessionKey: resolvedKey,
          displayKey,
          messageId,
          sessionId,
          includeTools,
          maxBytes: replyMaxBytes ?? SESSIONS_HISTORY_MAX_BYTES,
          ...(opts?.sessionLinkBase
            ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
            : {}),
        });
        if (
          getHostSessionAccess() &&
          read.sessionId &&
          read.sessionId !== access.expectedSessionId
        ) {
          return jsonResult({ status: "forbidden", error: "Session is not available." });
        }
        return render(
          await runWithScopedSessionAccess({
            cfg,
            agentId: targetAgentId,
            expectedSessionId: access.expectedSessionId,
            targetSessionKey: resolvedKey,
            run: async () => {
              if (hostTranscript) {
                const messages = await hostTranscript.read(resolvedKey, hostTranscript.sessionId);
                if (messages) {
                  const index = messages.findIndex(({ id }) => id === messageId);
                  const message = messages[index];
                  return read.finish(
                    message
                      ? { ok: true, message: projectHostHistoryMessage(message, index) }
                      : { ok: false, unavailableReason: "not_found" },
                    hostTranscript.sessionId,
                  );
                }
              }
              const physicalSessionId =
                read.sessionId ??
                (
                  await gatewayCall<Pick<ChatHistoryReadResult, "sessionId">>({
                    method: "chat.history",
                    params: {
                      sessionKey: resolvedKey,
                      agentId: targetAgentId,
                      messageId,
                      limit: 1,
                    },
                  })
                ).sessionId;
              if (!physicalSessionId) {
                return {
                  status: "error",
                  error:
                    "No retained transcript selected; refresh history or select another visible message.",
                };
              }
              const response = await gatewayCall<ChatMessageGetResult>({
                method: "chat.message.get",
                params: {
                  sessionKey: resolvedKey,
                  agentId: targetAgentId,
                  sessionId: physicalSessionId,
                  messageId,
                  maxChars: CHAT_MESSAGE_MAX_CHARS,
                },
              });
              return read.finish(response, physicalSessionId);
            },
          }),
        );
      }

      const result = await runWithScopedSessionAccess({
        cfg,
        agentId: targetAgentId,
        expectedSessionId: access.expectedSessionId,
        targetSessionKey: resolvedKey,
        run: async () => {
          if (hostTranscript) {
            const messages = await hostTranscript.read(resolvedKey, hostTranscript.sessionId);
            if (messages) {
              return pageHostHistory(messages, {
                sessionId: hostTranscript.sessionId,
                limit,
                offset: paginationOffset,
                messageId,
              });
            }
          }
          return await gatewayCall<ChatHistoryReadResult>({
            method: "chat.history",
            params: {
              sessionKey: resolvedKey,
              agentId: targetAgentId,
              limit,
              ...(paginationOffset !== undefined ? { offset: paginationOffset } : {}),
              ...(pendingBefore !== undefined ? { pendingBefore } : {}),
              ...(messageId ? { messageId } : {}),
              ...(sessionId ? { sessionId } : {}),
            },
          });
        },
      });
      const rawMessages = Array.isArray(result?.messages) ? result.messages : [];
      const pending = result?.pendingInputs ? boundPendingInputs(result.pendingInputs) : undefined;
      const selectedMessages = includeTools ? rawMessages : stripToolMessages(rawMessages);
      const sanitizedMessages = selectedMessages.map((message) => sanitizeHistoryMessage(message));
      const contentTruncated =
        sanitizedMessages.some((entry) => entry.truncated) || pending?.truncated === true;
      const contentRedacted =
        sanitizedMessages.some((entry) => entry.redacted) || pending?.redacted === true;
      const sanitizedItems = sanitizedMessages.map((entry) => entry.message);
      const identity = {
        sessionKey: displayKey,
        ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
      };
      const context = {
        ...(result?.windowReset ? { windowReset: true } : {}),
        ...(pending ? { pendingInputs: pending.pendingInputs } : {}),
        ...(opts?.sessionLinkBase
          ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
          : {}),
      };
      const pageMetadata = (messages: unknown[]) =>
        resolveSessionsHistoryPaginationMetadata({
          messages,
          result,
          requestedOffset: paginationOffset,
          requestedMessageId: messageId,
        });
      let transcriptBudget = SESSIONS_HISTORY_MAX_BYTES - (pending?.bytes ?? 0);
      if (replyMaxBytes !== undefined) {
        const metadata = pageMetadata([]);
        // Reserve the largest cursor and flag representations before choosing messages.
        const envelopeBytes = jsonUtf8Bytes({
          ...identity,
          ...context,
          ...metadata,
          ...(metadata.totalMessages !== undefined &&
            paginationOffset !== undefined && {
              nextOffset: metadata.totalMessages,
              hasMore: false,
            }),
          messages: [],
          truncated: false,
          droppedMessages: false,
          contentTruncated,
          contentRedacted,
          bytes: replyMaxBytes,
        });
        transcriptBudget = Math.min(transcriptBudget, replyMaxBytes - envelopeBytes + 2);
      }
      const cappedMessages = messageId
        ? capSessionsHistoryAroundMessage(sanitizedItems, messageId, transcriptBudget)
        : capArrayByJsonBytes(sanitizedItems, transcriptBudget);
      const droppedMessages = cappedMessages.items.length < selectedMessages.length;
      const hardened = enforceSessionsHistoryHardCap({
        items: cappedMessages.items,
        bytes: cappedMessages.bytes,
        maxBytes: transcriptBudget,
      });
      return render({
        ...identity,
        messages: hardened.items,
        truncated: droppedMessages || contentTruncated || hardened.hardCapped,
        droppedMessages: droppedMessages || hardened.hardCapped,
        contentTruncated,
        contentRedacted,
        bytes: hardened.bytes + (pending?.bytes ?? 0),
        ...context,
        ...pageMetadata(hardened.items),
      });
    }),
  };
}
