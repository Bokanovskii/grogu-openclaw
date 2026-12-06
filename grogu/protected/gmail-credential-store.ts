import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../../src/infra/sqlite-worker-operation-admission.js";
import {
  executeOpenClawStateWorker,
  runOpenClawStateWorkerOperation,
} from "../../src/state/openclaw-state-worker-store.js";
import type {
  ProtectedGmailSlot,
  ProtectedGmailWrite,
} from "../../src/state/protected-gmail-credentials.js";
import {
  ProtectedGmailAuthorityError,
  protectedGmailAuthorityPath,
  protectedGmailFileStamp,
  requireSettledProtectedGmailAuthority,
} from "../../src/state/protected-gmail-recovery-authority.js";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type Store = Parameters<typeof createGmailCredentialCustody>[0]["store"];
// Refresh material never leaves this owner except to the bound refresher.
type OfflineMaterial = { version: string; refreshToken: string };
type Fact = { version: string | null; retiredGrantVersion: string | null; generation: string };
type Slot = { fact?: Fact; pending?: string };
type Member = { slots: Map<string, Slot>; removing: boolean };
type Members = Map<string, Member>;
type StoreOwner = {
  members: Members;
  verified?: { generation: string; head: string; fileStamp: string };
  recoveryRequired?: true;
};
const owners = new Map<string, StoreOwner>();

/** Before native COMMIT, fence this member until its removal receipt arrives. */
export function beginProtectedGmailMemberRetirement(databasePath: string, profileId: string) {
  const owner = owners.get(databasePath);
  if (!owner) {
    return undefined;
  }
  const { members } = owner;
  const previous = members.get(profileId);
  const fence: Member = { slots: new Map(), removing: true };
  members.set(profileId, fence);
  return (committed: boolean, head?: string | null) => {
    if (members.get(profileId) === fence) {
      if (!committed && previous) {
        members.set(profileId, previous);
      } else {
        members.delete(profileId);
      }
      if (committed && head === null) {
        owner.verified = undefined;
        owner.recoveryRequired = true;
      } else if (committed && typeof head === "string" && owner.verified) {
        owner.verified = { ...owner.verified, head };
      }
    }
  };
}

/** Binding for the exclusive protected listener; close after draining its work. */
export function createProtectedGmailCredentialStore(
  stateDir: string,
  assertOwnerCurrent: () => void,
  offline?: Readonly<{ profileId: string; clientId: string }>,
): Store & {
  refreshToken: (slot: ProtectedGmailSlot, version: string) => string | undefined;
  close: () => void;
} {
  const context = captureProtectedStateWorkerContext(stateDir);
  const databasePath = context.admission.databasePath;
  assertOwnerCurrent();
  if (owners.has(databasePath)) {
    throw new Error("Protected Gmail credential store already has an owner.");
  }
  const owner: StoreOwner = { members: new Map() };
  const offlineOwner = offline && Object.freeze({ ...offline });
  const isOfflineSlot = (slot: ProtectedGmailSlot) =>
    offlineOwner?.profileId === slot.profileId && slot.connectionId === "owner-gmail";
  // Current material plus the last retired grant's, so disconnect can revoke it.
  let material: OfflineMaterial | undefined;
  let retiredMaterial: OfflineMaterial | undefined;
  const { members } = owner;
  owners.set(databasePath, owner);

  function assertOpen() {
    assertOwnerCurrent();
    context.admission.assertCurrent();
    if (owners.get(databasePath) !== owner) {
      throw new Error("Protected Gmail credential store is closed.");
    }
    if (owner.recoveryRequired) {
      throw new Error("Protected Gmail recovery authority is unavailable after member removal.");
    }
  }

  function locate({ profileId, connectionId }: ProtectedGmailSlot) {
    assertOpen();
    let member = members.get(profileId);
    if (member?.removing) {
      throw new Error("Protected Gmail member is being retired.");
    }
    if (!member) {
      member = { slots: new Map(), removing: false };
      members.set(profileId, member);
    }
    let slot = member.slots.get(connectionId);
    if (!slot) {
      slot = {};
      member.slots.set(connectionId, slot);
    }
    return slot;
  }

  function current(slot: ProtectedGmailSlot) {
    const { fact, pending } = locate(slot);
    const authority = readAuthority();
    if (
      pending ||
      !fact ||
      fact.generation !== authority.generation ||
      owner.verified?.generation !== authority.generation ||
      owner.verified.head !== authority.head ||
      owner.verified.fileStamp !== authority.fileStamp
    ) {
      throw new Error("Protected Gmail credential authority is unavailable.");
    }
    return fact;
  }

  const readAuthority = () => ({
    ...requireSettledProtectedGmailAuthority(
      protectedGmailAuthorityPath(context.environment),
      databasePath,
    ),
    fileStamp: protectedGmailFileStamp(databasePath),
  });

  async function compareAndSet(write: ProtectedGmailWrite, assertCurrent: () => undefined) {
    const entry = locate(write.slot);
    const { generation } = readAuthority();
    let published = false;
    const assertWrite = () => {
      if (
        locate(write.slot) !== entry ||
        entry.pending ||
        readAuthority().generation !== generation ||
        assertCurrent() !== undefined
      ) {
        throw new Error("Protected Gmail write authority is no longer current.");
      }
    };
    const result = await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type: "protectedGmailCredentials.compareAndSet", input: write }),
      {
        assertCurrent: assertOpen,
        createAdmission: () => {
          const admission = createSqliteWorkerOperationAdmission(({ stage, facts }, grant) => {
            if ((stage !== "transaction" && stage !== "commit") || facts !== write.version) {
              throw new Error("Protected Gmail write admission is invalid.");
            }
            assertWrite();
            if (
              !grant(
                stage === "commit"
                  ? () => {
                      entry.pending = write.version;
                    }
                  : undefined,
              )
            ) {
              if (entry.pending === write.version) {
                entry.pending = undefined;
              }
              throw new Error("Protected Gmail write admission expired.");
            }
          });
          observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
            const verified = readAuthority();
            if (
              !isRecord(facts) ||
              facts.version !== write.version ||
              facts.head !== verified.head ||
              generation !== verified.generation ||
              entry.pending !== write.version
            ) {
              throw new Error("Protected Gmail commit receipt does not match.");
            }
            owner.verified = verified;
            entry.fact = {
              version: write.version,
              retiredGrantVersion:
                write.state.credential === null ? write.state.retiredGrantVersion : null,
              generation,
            };
            if (write.offlineOwner) {
              if (write.state.credential === null && material) {
                retiredMaterial = material;
              }
              material = write.state.offline
                ? { version: write.version, refreshToken: write.state.offline.refreshToken }
                : undefined;
            }
            entry.pending = undefined;
            published = true;
          });
          return { admission, nativeLocations: [databasePath] };
        },
      },
    );
    if (result !== null && (result !== write.version || !published)) {
      throw new Error("Protected Gmail write has no verified commit receipt.");
    }
    return result;
  }

  return {
    close() {
      if (owners.get(databasePath) === owner) {
        owners.delete(databasePath);
      }
    },
    async read(slot) {
      const key = { profileId: slot.profileId, connectionId: slot.connectionId };
      const entry = locate(key);
      const before = entry.fact;
      if (entry.pending) {
        throw new Error("Protected Gmail credential write is settling.");
      }
      const authority = readAuthority();
      const verifiedBeforeRead = owner.verified;
      const read = isOfflineSlot(key)
        ? executeOpenClawStateWorker(context, {
            type: "protectedGmailCredentials.readOwner",
            input: { slot: key, owner: offlineOwner! },
          })
        : executeOpenClawStateWorker(context, {
            type: "protectedGmailCredentials.read",
            input: key,
          });
      const stored = await read.catch((error: unknown) => {
        if (
          owner.verified === verifiedBeforeRead &&
          error instanceof Error &&
          error.name === ProtectedGmailAuthorityError.name
        ) {
          owner.verified = undefined;
        }
        throw error;
      });
      const after = readAuthority();
      // A later commit may have published while this read was in flight.
      if (
        locate(key) !== entry ||
        entry.pending ||
        after.generation !== authority.generation ||
        after.head !== authority.head ||
        after.fileStamp !== authority.fileStamp ||
        (before !== entry.fact && entry.fact?.version !== (stored?.version ?? null))
      ) {
        throw new Error("Protected Gmail credential state changed during read.");
      }
      owner.verified = after;
      entry.fact = {
        version: stored?.version ?? null,
        retiredGrantVersion: stored?.credential === null ? stored.retiredGrantVersion : null,
        generation: after.generation,
      };
      if (isOfflineSlot(key)) {
        material = stored?.offline
          ? { version: stored.version, refreshToken: stored.offline.refreshToken }
          : undefined;
      }
      if (!stored) {
        return undefined;
      }
      const { googleAccountId, version } = stored;
      return stored.credential
        ? { googleAccountId, version, credential: stored.credential }
        : {
            googleAccountId,
            version,
            credential: null,
            retiredGrantVersion: stored.retiredGrantVersion,
          };
    },
    compareAndSet(input) {
      const slot = { profileId: input.slot.profileId, connectionId: input.slot.connectionId };
      const state = structuredClone(input.state);
      const version = randomUUID();
      if (!offlineOwner || !isOfflineSlot(slot)) {
        return compareAndSet(
          { slot, expectedVersion: input.expectedVersion, state, version },
          input.assertCurrent,
        );
      }
      // Undefined keeps the expected grant's refresh material; null writes an online grant.
      const refreshToken =
        input.refreshToken === undefined
          ? material?.version === input.expectedVersion
            ? material?.refreshToken
            : undefined
          : (input.refreshToken ?? undefined);
      return compareAndSet(
        {
          slot,
          expectedVersion: input.expectedVersion,
          version,
          state:
            state.credential && refreshToken
              ? { ...state, offline: { clientId: offlineOwner.clientId, refreshToken } }
              : state,
          offlineOwner: { ...offlineOwner, googleAccountId: state.googleAccountId },
        },
        input.assertCurrent,
      );
    },
    refreshToken(slot, version) {
      if (!isOfflineSlot(slot)) {
        return undefined;
      }
      return [material, retiredMaterial].find((entry) => entry?.version === version)?.refreshToken;
    },
    assertCurrent(slot, version) {
      if (current(slot).version !== version) {
        throw new Error("Protected Gmail credential version is obsolete.");
      }
      return undefined;
    },
    assertGrantRetired(slot, version) {
      if (!version || current(slot).retiredGrantVersion !== version) {
        throw new Error("Protected Gmail grant is not the currently retired grant.");
      }
      return undefined;
    },
  };
}
