import { toUSVString } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { resolveMemorySearchIndexConfig } from "../../src/agents/memory-search.js";
import {
  resolveHostSessionAccess,
  runWithScopedSessionAccess,
  withHostSessionAccess,
} from "../../src/agents/tools/scoped-session-access.js";
import { readSessionEntryReadOnlyInWorker } from "../../src/config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { readSessionHistorySnapshotAsync } from "../../src/gateway/session-history-state.js";
import { capArrayByJsonBytes } from "../../src/gateway/session-transcript-readers.js";
import { redactToolPayloadText } from "../../src/logging/redact.js";
import { assertMemoryAudienceCurrent } from "../../src/plugins/memory-audience.js";
import { extractTextFromChatContent } from "../../src/shared/chat-content.js";
import { protectedConversationId } from "./chats.js";
import { ProtectedError } from "./errors.js";
import type { createProtectedMemberMemory } from "./member-memory.js";
import {
  MEMBER_WORKER_TOOL_RESULT_BYTES,
  OWNER_MEMBER_CONTEXT_TOOL,
} from "./member-worker-contract.js";
import type { OwnerAutomationTool } from "./member-worker-owner-inference.js";
import type { ProtectedTurn } from "./turns.js";

const historyOptions = Type.Object(
  {
    action: Type.Literal("history"),
    sessionKey: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false },
);
const searchOptions = Type.Object(
  { action: Type.Literal("memory_search"), query: Type.String({ minLength: 1, maxLength: 512 }) },
  { additionalProperties: false },
);
const readOptions = Type.Object(
  {
    action: Type.Literal("memory_get"),
    path: Type.String({ minLength: 1, maxLength: 256 }),
    from: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);
const denied = () => jsonResult({ status: "unavailable" });
const textPreview = (text: string) => toUSVString(text.slice(0, 1200));
const resultBudget = MEMBER_WORKER_TOOL_RESULT_BYTES - 1024;

function boundResults<T>(items: T[]): T[] {
  return capArrayByJsonBytes(items, resultBudget, (item) =>
    Buffer.byteLength(JSON.stringify(item, null, 2)),
  ).items;
}

async function readHistory(turn: ProtectedTurn, cfg: OpenClawConfig, reference: string) {
  const resolve = turn.ownerCopilot?.resolveMemberResearchHistory;
  const access = resolve ? { ...turn.sessionAccess, resolve } : turn.sessionAccess;
  const target = await resolveHostSessionAccess(access, {
    action: "history",
    requesterSessionKey: turn.target.sessionKey,
    reference:
      reference === "current"
        ? turn.id
        : reference === "main"
          ? protectedConversationId(turn.profileId, "main")
          : reference,
  });
  if (!target) {
    return denied();
  }
  const { agentId, sessionId, sessionKey } = target;
  const storePath = turn.target.storePath;
  return await withHostSessionAccess(turn.sessionAccess, () =>
    runWithScopedSessionAccess({
      cfg,
      agentId,
      storePath,
      targetSessionKey: sessionKey,
      expectedSessionId: sessionId,
      run: async () => {
        const entry = await readSessionEntryReadOnlyInWorker(
          { agentId, storePath, sessionKey },
          turn.assertCurrent,
        );
        if (
          !entry ||
          entry.archivedAt !== undefined ||
          entry.incognito ||
          entry.protectedSideParentId ||
          entry.protectedSideForkedAt ||
          entry.protectedAuthoringKind ||
          (entry.protectedAutomationRunId && sessionKey !== turn.target.sessionKey)
        ) {
          return denied();
        }
        const { history } = await readSessionHistorySnapshotAsync({
          target: { ...target, storePath, sessionEntry: entry },
          limit: 10,
          maxChars: 1200,
        });
        const messages = history.messages.flatMap((message) => {
          if (
            !isRecord(message) ||
            (message.role !== "user" && message.role !== "assistant") ||
            message.senderSession ||
            message.senderLabel ||
            message.protectedSideNote
          ) {
            return [];
          }
          const text = extractTextFromChatContent(message.content ?? message.text, {
            sanitizeText: redactToolPayloadText,
          });
          return text ? [{ role: message.role, text: textPreview(text) }] : [];
        });
        return jsonResult({
          messages: boundResults(messages),
        });
      },
    }),
  );
}

export function createScheduledMemberContextTool(
  turn: ProtectedTurn,
  cfg: OpenClawConfig,
  memberMemory: ReturnType<typeof createProtectedMemberMemory> | undefined,
): OwnerAutomationTool {
  const settings =
    memberMemory &&
    resolveMemorySearchIndexConfig(cfg, turn.target.agentId, { includeDisabled: true });
  const files = turn.memoryFiles;
  const memory =
    memberMemory && settings && files && turn.sessionEntry && !turn.sessionAccess.memoryDisabled
      ? { owner: memberMemory, chunking: settings.chunking, files }
      : undefined;
  const parameters = memory
    ? Type.Object(
        {
          action: Type.Union([
            Type.Literal("history"),
            Type.Literal("memory_search"),
            Type.Literal("memory_get"),
          ]),
          sessionKey: Type.Optional(historyOptions.properties.sessionKey),
          query: Type.Optional(searchOptions.properties.query),
          path: Type.Optional(readOptions.properties.path),
          from: readOptions.properties.from,
        },
        { additionalProperties: false },
      )
    : historyOptions;
  return {
    name: OWNER_MEMBER_CONTEXT_TOOL,
    description: memory
      ? "Read this member's regular chat history by sessionKey (main, current, or an exact key). For memory_search pass query. For memory_get pass path and an optional first line number (from). This tool cannot write."
      : "Read this member's regular chat history by sessionKey (main, current, or an exact key). This tool cannot write.",
    parameters,
    async execute(_callId, args, assertInvocationCurrent) {
      const assertCurrent = () => {
        assertInvocationCurrent();
        turn.assertCurrent();
      };
      await turn.revalidate();
      assertCurrent();
      if (Value.Check(historyOptions, args)) {
        const result = await readHistory(turn, cfg, args.sessionKey);
        assertCurrent();
        return result;
      }
      if (!memory || (!Value.Check(searchOptions, args) && !Value.Check(readOptions, args))) {
        throw new ProtectedError(
          422,
          "invalid_request",
          "Use the admitted member context actions.",
        );
      }
      const grant = await memory.owner.open({
        cfg,
        profileId: turn.profileId,
        agentId: turn.target.agentId,
        sessionKey: turn.target.sessionKey,
        sessionId: turn.target.nativeSessionId,
        lifecycleRevision: turn.target.lifecycleRevision ?? undefined,
        storePath: turn.target.storePath,
        files: memory.files,
        assertCurrent,
      });
      try {
        const { binding } = grant;
        const { openMemberMemory } = await import("../../extensions/memory-core/api.js");
        const assertAudienceCurrent = () => {
          assertCurrent();
          assertMemoryAudienceCurrent(binding.audience);
          binding.files.assertCurrent();
        };
        const notes = await openMemberMemory(
          binding,
          binding.audience,
          assertAudienceCurrent,
          memory.chunking,
        );
        const read = async () => {
          if (args.action === "memory_search") {
            const results = await notes.search(args.query, 5);
            return jsonResult({
              results: boundResults(
                results.map(({ path, startLine, endLine, snippet, score }) => ({
                  path,
                  startLine,
                  endLine,
                  snippet: textPreview(redactToolPayloadText(snippet)),
                  score,
                })),
              ),
            });
          }
          const result = await notes.read(args.path, args.from, 12);
          return jsonResult({ ...result, text: textPreview(redactToolPayloadText(result.text)) });
        };
        const result = await read().finally(() => notes.release());
        await turn.revalidate();
        assertAudienceCurrent();
        return result;
      } finally {
        grant.release();
      }
    },
  };
}
