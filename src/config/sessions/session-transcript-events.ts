import path from "node:path";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import {
  isIncognitoOpenClawAgentSqlitePath,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type {
  SessionTranscriptReadScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import {
  prepareSqliteTranscriptReadScope,
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readRestoredSessionTranscript } from "./session-cold-storage-read.js";
import { SessionTranscriptColdError } from "./session-cold-storage-state.js";
import {
  captureIncognitoSessionHistoryBinding,
  captureIncognitoSessionSource,
} from "./session-incognito-binding.js";
import {
  readIncognitoSessionHistory,
  type IncognitoSessionHistoryBinding,
} from "./session-incognito-history-read.js";
import {
  assertSessionStoreReadCandidate,
  captureSessionStoreCandidateIdentities,
} from "./session-store-read-candidates.js";
import { captureSessionStoreReadCandidates } from "./session-store-target-inventory.js";
import { runLockedSessionTranscriptRead } from "./session-transcript-execution-read.js";
import type { SessionTranscriptHydrationWorkerInput } from "./session-transcript-hydration.types.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  targetDiscoveryLane,
  withSessionHistoryWorkerReadCandidates,
} from "./session-transcript-worker-resources.js";
import {
  withSessionHistoryWorkerDatabase,
  type SessionHistoryWorkerDatabase,
} from "./session-transcript-worker-runtime.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

/** Load durable raw events through the existing full-transcript hydration owner. */
export async function loadTranscriptEvents(
  scope: SessionTranscriptReadScope,
  suppliedIncognito?: IncognitoSessionHistoryBinding,
): Promise<TranscriptEvent[]> {
  return (await readTranscriptEvents(scope, { suppliedIncognito })) ?? [];
}

/** Load only the requested durable raw prefix, without restoring an archived transcript. */
export async function readDurableTranscriptPrefix(
  scope: Omit<SessionTranscriptReadScope, "maxEventBytes"> & {
    sessionKey: string;
    sessionId: string;
  },
  { eventCount, generation }: NonNullable<SessionTranscriptHydrationWorkerInput["rawPrefix"]>,
): Promise<TranscriptEvent[] | undefined> {
  if (!Number.isSafeInteger(eventCount) || eventCount < 1) {
    return undefined;
  }
  try {
    const events = await readTranscriptEvents(scope, { rawPrefix: { eventCount, generation } });
    return events?.length === eventCount ? events : undefined;
  } catch (error) {
    if (error instanceof SessionTranscriptColdError && error.sessionId === scope.sessionId) {
      return undefined;
    }
    throw error;
  }
}

async function readTranscriptEvents(
  scope: SessionTranscriptReadScope,
  {
    suppliedIncognito,
    rawPrefix,
  }: {
    suppliedIncognito?: IncognitoSessionHistoryBinding;
    rawPrefix?: SessionTranscriptHydrationWorkerInput["rawPrefix"];
  },
): Promise<TranscriptEvent[] | undefined> {
  const source = suppliedIncognito ? undefined : captureIncognitoSessionSource(scope);
  if (source && "kind" in source) {
    source.assertCurrent();
    return [];
  }
  const incognito = suppliedIncognito ?? captureIncognitoSessionHistoryBinding(scope);
  if (incognito) {
    if (rawPrefix) {
      return undefined;
    }
    const result = await readIncognitoSessionHistory(incognito, scope, (target) => ({
      type: "session.history.hydrate",
      input: { ...target, maxEventBytes: scope.maxEventBytes },
    }));
    if (result.kind !== "full") {
      throw new Error("Transcript events received a bounded hydration result");
    }
    return result.snapshot.events;
  }
  const captured = {
    agentId: scope.agentId,
    clone: scope.clone,
    defaultAgentId: scope.defaultAgentId,
    hydrateSkillPromptRefs: scope.hydrateSkillPromptRefs,
    readConsistency: scope.readConsistency,
    sessionId: scope.sessionId,
    sessionKey: scope.sessionKey,
    sessionFile: scope.sessionFile,
    threadId: scope.threadId,
    maxEventBytes: scope.maxEventBytes,
    sessionEntry: scope.sessionEntry ? { sessionId: scope.sessionEntry.sessionId } : undefined,
    ...(scope.storePath ? { storePath: path.resolve(scope.storePath) } : {}),
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  } satisfies SessionTranscriptReadScope;
  if (
    isIncognitoSessionKey(captured.sessionKey) ||
    (captured.storePath &&
      isIncognitoOpenClawAgentSqlitePath(captured.storePath, {
        agentId: normalizeAgentId(
          captured.agentId ??
            parseAgentSessionKey(captured.sessionKey)?.agentId ??
            captured.defaultAgentId,
        ),
        env: captured.env,
      }))
  ) {
    if (rawPrefix) {
      return undefined;
    }
    // Incognito SQLite stays with its process-held owner until the actor cutover.
    return readRestoredSessionTranscript(captured, () => loadTranscriptEventsSync(captured));
  }
  const storePath =
    captured.storePath ??
    resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolveSqliteTranscriptReadScope(captured)));
  const candidates = captureSessionStoreReadCandidates(storePath);
  const identities = captureSessionStoreCandidateIdentities(candidates);
  const context = captureOpenClawStateReadWorkerContext({ env: captured.env });
  const assertStateCurrent = () => {
    context.maintenanceScope?.assertAdmission();
    context.admission.assertCurrent();
  };
  return withSessionHistoryWorkerReadCandidates(candidates, async (discovery) => {
    const target = await prepareSqliteTranscriptReadScope(captured);
    assertStateCurrent();
    discovery.assertCurrent();
    if (
      rawPrefix &&
      (target.sessionKey !== captured.sessionKey || target.sessionId !== captured.sessionId)
    ) {
      return undefined;
    }
    const options = toDatabaseOptions(target);
    const databasePath = resolveOpenClawAgentSqlitePath(options);
    const identity = identities.get(assertSessionStoreReadCandidate(databasePath, candidates));
    if (!identity) {
      // Discovery can select an absent member of the captured sibling family.
      if (!readDatabasePathIdentitySync(databasePath).key.startsWith("file:")) {
        return [];
      }
      throw new Error("Transcript events changed their captured database owner");
    }
    const assertSourceCurrent = () => {
      assertStateCurrent();
      discovery.assertCurrent();
      assertSessionStoreReadCandidate(databasePath, candidates);
      const current = readDatabasePathIdentitySync(databasePath);
      if (current.key !== identity.key || current.birthtime !== identity.birthtime) {
        throw new Error("Transcript events changed their captured database owner");
      }
    };
    assertSourceCurrent();
    if (!identity.key.startsWith("file:")) {
      return [];
    }
    target.path = databasePath;
    const receipt = resolveSessionTranscriptReadFence(target);
    const admission = receipt ? { ...receipt } : undefined;
    const read = async (owner: SessionHistoryWorkerDatabase) => {
      const assertCurrent = () => {
        assertSourceCurrent();
        owner.assertCurrent();
      };
      try {
        return await readRestoredSessionTranscript(
          captured,
          async () => {
            const result = await owner.readTranscript({
              target: captured,
              resolvedScope: target,
              admission,
              expectedIdentity: identity,
              ...(rawPrefix ? { rawPrefix } : {}),
            });
            assertCurrent();
            if (result.kind !== "full") {
              throw new Error("Transcript events received a bounded hydration result");
            }
            return result.snapshot.events;
          },
          {
            readOnly: rawPrefix !== undefined,
            assertCurrent,
            coldRead: {
              target,
              readMetadata: async () => {
                const metadata = await owner.readColdMetadata({
                  sessionId: target.sessionId,
                  env: captured.env,
                });
                assertCurrent();
                return metadata.archive;
              },
            },
          },
        );
      } finally {
        assertCurrent();
      }
    };
    return (
      runLockedSessionTranscriptRead(options, () =>
        withSessionHistoryWorkerDatabase(options, read, targetDiscoveryLane),
      ) ?? withSessionHistoryWorkerDatabase(options, read)
    );
  });
}
