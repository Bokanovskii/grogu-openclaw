import type {
  HostSessionSearch,
  HostSessionSearchCandidate,
  HostSessionTranscriptMessage,
} from "../../src/agents/tools/scoped-session-access.js";
import { isSessionWorkStartInvalidatedError } from "../../src/config/sessions/work-start-error.js";
import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { WorkerTaskPool } from "../../src/infra/worker-task-pool.js";
import { redactToolPayloadText } from "../../src/logging/redact.js";
import { PROTECTED_STORAGE_KEY_FILE_ENV } from "../../src/storage/sqlite-encryption.js";
import { protectedChatSearchSnapshot as snapshotName } from "./chat-files.js";
import { ProtectedError } from "./errors.js";

type Revision = { sessionId: string; revision: string };
type Match = Omit<HostSessionTranscriptMessage, "text"> & Revision & { score: number };
type Journal = { revision: string; messages: HostSessionTranscriptMessage[] };
export type ChatSearchTask =
  | { kind: "stale"; profileId: string; candidates: Revision[] }
  | {
      kind: "replace";
      profileId: string;
      chat: Revision;
      messages: HostSessionTranscriptMessage[];
      checkpoint: boolean;
    }
  | { kind: "delete"; profileId: string; sessionIds?: readonly string[] }
  | { kind: "find"; profileId: string; candidates: Revision[]; query: string; limit: number }
  | { kind: "excerpt"; query: string; messages: HostSessionTranscriptMessage[] };
export type ChatSearchResult =
  | { kind: "stale"; ids: string[] }
  | { kind: "find"; hits: Match[]; stale: boolean }
  | { kind: "excerpt"; excerpts: Array<[string, string]> }
  | { kind: "replace" | "delete" };

type SnapshotFiles = Pick<AuthorizedUserFiles, "read" | "write" | "removeFile">;

async function removeSnapshot(files: SnapshotFiles) {
  try {
    await files.removeFile(snapshotName);
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "not-found")) {
      throw error;
    }
  }
}

export function createProtectedChatSearch(
  withFiles?: <T>(
    profileId: string,
    assertCurrent: () => void,
    use: (files: SnapshotFiles) => Promise<T>,
  ) => Promise<T>,
) {
  const workerUrl = new URL("./chat-search.worker.ts", import.meta.url);
  const env = { ...process.env };
  delete env[PROTECTED_STORAGE_KEY_FILE_ENV];
  const pool = new WorkerTaskPool<ChatSearchTask, ChatSearchResult>({
    workerUrl,
    workerOptions: { env, execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl) },
    workerClass: "singleton",
    idleTimeoutMs: 0,
  });
  let used = false;
  const run = (
    task: ChatSearchTask,
    assertCurrent: () => void,
    assertSnapshotCurrent = assertCurrent,
  ) => {
    assertCurrent();
    return pool.run(task, {
      timeoutMs: 30_000,
      async onRequest(value, { signal }) {
        if (
          !("profileId" in task) ||
          !(
            value === "load" ||
            value === "invalid" ||
            value === "drop" ||
            value instanceof Uint8Array
          )
        ) {
          throw new Error("Invalid chat search snapshot request.");
        }
        const assertWritable = () => {
          signal.throwIfAborted();
          (value instanceof Uint8Array ? assertSnapshotCurrent : assertCurrent)();
        };
        assertWritable();
        const respond = (input: unknown) => ({ input, timeoutMs: 30_000 });
        if (!withFiles) {
          return respond(value instanceof Uint8Array ? true : undefined);
        }
        const report = (reason: string) =>
          console.info(JSON.stringify({ event: "protected_chat_search_snapshot", reason }));
        const input = await withFiles(task.profileId, assertWritable, async (files) => {
          if (value === "load") {
            try {
              return await files.read(snapshotName);
            } catch (error) {
              assertWritable();
              report(
                error instanceof FsSafeError && error.code === "not-found"
                  ? "missing"
                  : "unreadable",
              );
              return undefined;
            }
          }
          if (value === "invalid") {
            report("invalid_version_or_format");
            if (task.kind === "delete") {
              await removeSnapshot(files);
            }
            return undefined;
          }
          if (value === "drop") {
            await removeSnapshot(files);
            return undefined;
          }
          try {
            await files.write(
              snapshotName,
              Buffer.from(value.buffer, value.byteOffset, value.byteLength),
            );
            return true;
          } catch {
            assertWritable();
            report("save_failed");
            if (task.kind === "delete") {
              await removeSnapshot(files);
            }
          }
          return false;
        });
        assertWritable();
        return respond(input);
      },
    });
  };
  return {
    async search(
      profileId: string,
      request: Parameters<HostSessionSearch>[0],
      read: (candidate: HostSessionSearchCandidate) => Promise<Journal>,
      assertCurrent: () => void,
      assertSnapshotCurrent = assertCurrent,
    ): ReturnType<HostSessionSearch> {
      if (!request.candidates.length) {
        return { hits: [], incomplete: false };
      }
      used = true;
      const { candidates, query, limit, withSession } = request;
      const byId = new Map(candidates.map((chat) => [chat.sessionId, chat]));
      const revisions = () =>
        [...byId.values()].map(({ sessionId, revision }) => ({ sessionId, revision }));
      let incomplete = false;
      const trySession = async (chat: HostSessionSearchCandidate, action: () => Promise<void>) => {
        try {
          await withSession(chat, action);
          return true;
        } catch (error) {
          assertCurrent();
          byId.delete(chat.sessionId);
          if (
            !isSessionWorkStartInvalidatedError(error) &&
            !(error instanceof ProtectedError && (error.status === 403 || error.status === 404))
          ) {
            incomplete = true;
            console.warn(
              JSON.stringify({
                event: "protected_chat_search_partial",
                reason: "transcript_unavailable",
              }),
            );
          }
          return false;
        }
      };
      const replace = async (
        chat: HostSessionSearchCandidate,
        journal: Journal,
        checkpoint: boolean,
      ) => {
        const current = { ...chat, revision: journal.revision };
        await run(
          {
            kind: "replace",
            profileId,
            chat: { sessionId: chat.sessionId, revision: journal.revision },
            messages: journal.messages,
            checkpoint,
          },
          assertCurrent,
          assertSnapshotCurrent,
        );
        byId.set(chat.sessionId, current);
      };
      let hits: Awaited<ReturnType<HostSessionSearch>>["hits"] = [];
      for (const retry of [true, false]) {
        const stale = await run(
          { kind: "stale", profileId, candidates: revisions() },
          assertCurrent,
        );
        if (stale.kind !== "stale") {
          throw new Error("Missing chat search refresh result.");
        }
        const last = stale.ids.at(-1);
        for (const id of stale.ids) {
          const chat = byId.get(id);
          if (!chat) {
            throw new Error("Chat search returned a session outside the request.");
          }
          await trySession(chat, async () => {
            await replace(chat, await read(chat), id === last);
          });
        }
        const ranked = await run(
          {
            kind: "find",
            profileId,
            candidates: revisions(),
            query,
            limit,
          },
          assertCurrent,
          assertSnapshotCurrent,
        );
        if (ranked.kind !== "find") {
          throw new Error("Missing chat search matches.");
        }
        const excerpts = new Map<string, Map<string, string>>();
        let changed = ranked.stale;
        for (const chat of new Set(ranked.hits.map((hit) => byId.get(hit.sessionId)))) {
          if (!chat) {
            throw new Error("Chat search returned a match outside the request.");
          }
          const opened = await trySession(chat, async () => {
            const journal = await read(chat);
            if (journal.revision !== chat.revision) {
              await replace(chat, journal, true);
              changed = true;
              return;
            }
            const ids = new Set(
              ranked.hits.filter((hit) => hit.sessionId === chat.sessionId).map((hit) => hit.id),
            );
            const result = await run(
              {
                kind: "excerpt",
                query,
                messages: journal.messages
                  .filter((message) => ids.has(message.id))
                  .map(({ id, role, text }) => ({ id, role, text: redactToolPayloadText(text) })),
              },
              assertCurrent,
            );
            if (result.kind !== "excerpt") {
              throw new Error("Missing chat search excerpts.");
            }
            excerpts.set(chat.sessionId, new Map(result.excerpts));
          });
          changed ||= !opened;
        }
        if (changed && retry) {
          continue;
        }
        hits = ranked.hits.flatMap(({ sessionId, id, role, timestamp, score }) => {
          const chat = byId.get(sessionId);
          const snippet = excerpts.get(sessionId)?.get(id);
          return chat && snippet !== undefined
            ? [
                {
                  sessionKey: chat.sessionKey,
                  sessionId,
                  messageId: id,
                  role,
                  timestamp: timestamp ?? 0,
                  snippet,
                  score,
                },
              ]
            : [];
        });
        incomplete ||= changed;
        break;
      }
      return { hits, incomplete };
    },
    async remove(profileId: string, assertCurrent: () => void, sessionIds: readonly string[]) {
      if (!sessionIds.length || (!used && !withFiles)) {
        return;
      }
      used = true;
      try {
        await run({ kind: "delete", profileId, sessionIds }, assertCurrent);
      } catch {
        console.warn(
          JSON.stringify({ event: "protected_chat_search_snapshot", reason: "purge_failed" }),
        );
        try {
          await withFiles?.(profileId, assertCurrent, removeSnapshot);
        } finally {
          await pool.rotate();
        }
      }
    },
    async clear(profileId: string, assertCurrent: () => void) {
      if (used) {
        await run({ kind: "delete", profileId }, assertCurrent);
      } else {
        await withFiles?.(profileId, assertCurrent, removeSnapshot);
      }
    },
    close: () => pool.close(),
  };
}
