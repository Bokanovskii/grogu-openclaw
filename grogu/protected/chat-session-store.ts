import path from "node:path";
import { sessionCreatorProfileId } from "../../src/config/sessions/session-entry-provenance.js";
import { projectionLane } from "../../src/config/sessions/session-transcript-worker-resources.js";
import { prewarmSessionHistoryWorker } from "../../src/config/sessions/session-transcript-worker-runtime.js";
import type { inspectTransientSessionEntries } from "../../src/config/sessions/session-transient-recovery.js";
import type { SessionEntry } from "../../src/config/sessions/types.js";
import { PROTECTED_STORAGE_KEY_FILE_ENV } from "../../src/storage/sqlite-encryption.js";

export function validProtectedChatId(id: string) {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id);
}

export function protectedChatVersion({
  updatedAt,
  protectedTitleRevision,
}: Pick<SessionEntry, "updatedAt" | "protectedTitleRevision">): string {
  return protectedTitleRevision ? `${updatedAt}:${protectedTitleRevision}` : String(updatedAt);
}

export function protectedChatSessionStore(stateDir: string) {
  const agentId = "protected";
  const prefix = (profileId: string) => `agent:${agentId}:family:${profileId}:`;
  const ownsTransient: Parameters<typeof inspectTransientSessionEntries>[0]["owns"] = ({
    sessionKey,
    entry,
    lifetime,
    parent,
  }) =>
    // Spawn stamps the admitted parent's profile onto the child in the creation commit.
    /^[a-zA-Z0-9_-]{1,128}$/u.test(lifetime.profileId) &&
    validProtectedChatId(lifetime.parentSessionId) &&
    validProtectedChatId(entry.sessionId) &&
    lifetime.parentSessionKey === `${prefix(lifetime.profileId)}${lifetime.parentSessionId}` &&
    sessionKey.startsWith(`agent:${agentId}:subagent:`) &&
    (!parent ||
      (parent.createdVia === "plugin" &&
        sessionCreatorProfileId(parent.createdActor) === lifetime.profileId)) &&
    ((parent !== undefined && entry.createdActor === undefined) ||
      sessionCreatorProfileId(entry.createdActor) === lifetime.profileId);
  return {
    store: {
      agentId,
      env: Object.freeze({
        OPENCLAW_STATE_DIR: stateDir,
        [PROTECTED_STORAGE_KEY_FILE_ENV]: process.env[PROTECTED_STORAGE_KEY_FILE_ENV],
      }),
      storePath: path.join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
    },
    prefix,
    ownsTransient,
  };
}

export function prewarmProtectedChatProjection(stateDir: string): Promise<void> {
  const { store } = protectedChatSessionStore(stateDir);
  return prewarmSessionHistoryWorker(
    { agentId: store.agentId, path: store.storePath, env: store.env },
    projectionLane,
  );
}
