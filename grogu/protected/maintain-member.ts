import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { normalizeProtectedEmail } from "../../src/state/protected-admission.js";
import { readVerifiedUserProfileDirectory } from "../../src/state/user-profile-reads.js";
import { isProtectedAdmissionCurrent, listProtectedAdmissions } from "./admission-store.js";
import { admitProtectedPhysicalAgentStorage } from "./agent-storage.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import { createStorageAdmission } from "./capacity.js";
import { createProtectedChatDisclosures } from "./chat-disclosures.js";
import { createProtectedChats } from "./chats.js";
import { ProtectedError } from "./errors.js";
import { protectedTestClientSubject } from "./identity.js";
import { configureProtectedRuntimeWorkers } from "./runtime-workers.js";
import { protectedMaxFileBytes, subjectPattern, type parseRuntimeSettings } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";
import { requireProtectedStorageEncryption } from "./storage-key.js";
import { protectedStorageLimitFor, protectedStorageMeasurement } from "./storage-measurement.js";

export function refuseMaintenance(code: string, message: string): never {
  throw new ProtectedError(409, code, message);
}

/** Resolve one input email to a normalized member email or refuse before any state is opened. */
export function maintenanceEmail(input: string) {
  const email = normalizeProtectedEmail(input);
  if (!email) {
    refuseMaintenance("invalid_email", "Supply a valid member email.");
  }
  return email;
}

type OfflineProtectedState = {
  owner: NonNullable<Awaited<ReturnType<typeof acquireProtectedStateOwner>>>;
  workerContext: ReturnType<typeof captureProtectedStateWorkerContext>;
  storageEncryption: ReturnType<typeof requireProtectedStorageEncryption>;
  recovery: ReturnType<typeof createProtectedAutomationStorageRecoveryOwner>;
};

export async function withOfflineProtectedState<T>(
  stateDir: string,
  purpose: string,
  use: (scope: OfflineProtectedState) => Promise<T>,
): Promise<T> {
  const owner = await acquireProtectedStateOwner(stateDir);
  if (!owner) {
    refuseMaintenance("state_busy", `Stop the listener before ${purpose}.`);
  }
  let context: ReturnType<typeof captureProtectedStateWorkerContext> | undefined;
  let encryption: ReturnType<typeof requireProtectedStorageEncryption> | undefined;
  const recovery = createProtectedAutomationStorageRecoveryOwner(owner.assertCurrent);
  try {
    owner.assertCurrent();
    await configureProtectedRuntimeWorkers(fileURLToPath(new URL("../..", import.meta.url)));
    owner.assertCurrent();
    const storageEncryption = requireProtectedStorageEncryption();
    encryption = storageEncryption;
    const workerContext = captureProtectedStateWorkerContext(stateDir);
    context = workerContext;
    await prepareProtectedSharedState(stateDir, owner.assertCurrent);
    return await use({ owner, workerContext, storageEncryption, recovery });
  } finally {
    recovery.close();
    try {
      try {
        await recovery.reconcile();
      } finally {
        if (context) {
          await closeOpenClawStateDatabaseByPathAsync(context.admission.databasePath);
        }
        await closeOpenClawAgentDatabasesAsync(stateDir);
      }
      recovery.assertSettled();
    } finally {
      encryption?.dispose();
      owner.release();
    }
  }
}

/**
 * Runs one offline operation for exactly one active, bound member while the listener is stopped.
 * The exclusive state owner substitutes for the listener; storage recovery settles before release.
 */
export async function withOfflineProtectedMember<T>(
  settings: ReturnType<typeof parseRuntimeSettings>,
  selector: string | { configuredOwner: true } | { profileId: string },
  purpose: string,
  use: (member: {
    profileId: string;
    owner: boolean;
    human: boolean;
    authority: { profileId: string; assertCurrent(): void; revalidate(): Promise<void> };
    assertCurrent(): void;
    revalidate(): Promise<void>;
    recovery: ReturnType<typeof createProtectedAutomationStorageRecoveryOwner>;
    openStorage(agentCatalog: ReturnType<typeof createProtectedAgentCatalog>): Promise<{
      chats: ReturnType<typeof createProtectedChats>;
      storage: ReturnType<typeof createStorageAdmission>;
      limit(): ReturnType<typeof protectedStorageLimitFor>;
    }>;
    withFiles<R>(use: (files: AuthorizedUserFiles) => Promise<R>): Promise<R>;
  }) => Promise<T>,
): Promise<T> {
  const { stateDir } = settings;
  async function useMember({
    owner,
    workerContext,
    storageEncryption,
    recovery,
  }: OfflineProtectedState) {
    const profileId =
      typeof selector !== "string" && "profileId" in selector ? selector.profileId : undefined;
    const testSubject =
      profileId !== undefined && settings.testClientId
        ? protectedTestClientSubject(settings.testClientId)
        : undefined;
    const candidates = (await listProtectedAdmissions(stateDir)).filter((entry) =>
      typeof selector === "string"
        ? entry.email !== null && normalizeProtectedEmail(entry.email) === selector
        : profileId !== undefined
          ? entry.profileId === profileId
          : Boolean(settings.ownerSubject) && entry.subject === settings.ownerSubject,
    );
    owner.assertCurrent();
    const [candidate] = candidates;
    if (
      candidates.length !== 1 ||
      !candidate ||
      candidate.status !== "approved" ||
      candidate.issuer !== settings.accessIssuer ||
      !candidate.profileId ||
      !candidate.subject ||
      (!subjectPattern.test(candidate.subject) && candidate.subject !== testSubject)
    ) {
      refuseMaintenance(
        "member_unavailable",
        "Exactly one active, bound member must match the maintenance target.",
      );
    }
    const member = { ...candidate, profileId: candidate.profileId, subject: candidate.subject };
    let profileCurrent: (() => boolean) | undefined;
    const assertCurrent = () => {
      owner.assertCurrent();
      workerContext.admission.assertCurrent();
      if (!profileCurrent?.()) {
        refuseMaintenance(
          "member_inactive",
          "The member profile is unavailable or changed. Inspect again.",
        );
      }
    };
    const revalidate = async () => {
      owner.assertCurrent();
      const current = await isProtectedAdmissionCurrent(stateDir, member);
      owner.assertCurrent();
      if (!current) {
        refuseMaintenance("member_inactive", "The member admission changed. Inspect again.");
      }
      const profiles = await readVerifiedUserProfileDirectory(
        {
          issuer: member.issuer,
          subjects: [member.subject],
          preferenceKey: "grogu.protected.directory",
          after: null,
          limit: 2,
        },
        { env: workerContext.environment },
      );
      owner.assertCurrent();
      if (
        profiles.people.length !== 1 ||
        profiles.people[0]?.id !== member.profileId ||
        profiles.nextCursor !== null ||
        !profiles.isCurrent()
      ) {
        refuseMaintenance(
          "member_inactive",
          "The bound member profile is missing, revoked, or ambiguous.",
        );
      }
      profileCurrent = profiles.isCurrent;
      assertCurrent();
    };
    await revalidate();
    const isOwner = member.subject === settings.ownerSubject;
    const chatDisclosures = createProtectedChatDisclosures();
    return await use({
      profileId: member.profileId,
      owner: isOwner,
      human: subjectPattern.test(member.subject),
      authority: { profileId: member.profileId, assertCurrent, revalidate },
      assertCurrent,
      revalidate,
      recovery,
      async openStorage(agentCatalog) {
        admitProtectedPhysicalAgentStorage(assertCurrent);
        const chats = createProtectedChats({
          stateDir,
          agentCatalog,
          maxChatsPerUser: 100,
          maxFileBytes: protectedMaxFileBytes,
          usersRoot: await root(path.join(stateDir, "users")),
          encryption: storageEncryption,
          chatDisclosures,
        });
        const storage = createStorageAdmission({
          ...protectedStorageMeasurement({
            stateDir,
            chats,
            usersRoot: await root(path.join(stateDir, "users")),
            maxFileBytes: protectedMaxFileBytes,
            encryption: storageEncryption,
          }),
          limits: settings.storageLimits,
        });
        const limit = () =>
          protectedStorageLimitFor(
            settings,
            { id: member.profileId, owner: isOwner },
            assertCurrent,
          );
        return { chats, storage, limit };
      },
      async withFiles(useFiles) {
        const files = await createAuthorizedUserFiles({
          usersRoot: await root(path.join(stateDir, "users")),
          profileId: member.profileId,
          assertCurrent,
          maxBytes: protectedMaxFileBytes,
          encryption: storageEncryption,
        });
        try {
          return await useFiles(files);
        } finally {
          files.dispose();
        }
      },
    });
  }
  return withOfflineProtectedState(stateDir, purpose, useMember);
}

export async function maintainLegacyMainPrivacyMarker(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => key !== "apply") ||
    ("apply" in input && input.apply !== true)
  ) {
    refuseMaintenance("invalid_input", 'Supply {} to inspect or {"apply":true} to remove.');
  }
  return withOfflineProtectedMember(
    settings,
    { configuredOwner: true },
    "retiring the legacy Main privacy marker",
    async (member) => {
      if (!member.human || !member.owner) {
        refuseMaintenance("owner_required", "This repair requires the configured human owner.");
      }
      const { chats } = await member.openStorage(createProtectedAgentCatalog());
      return chats.retireLegacyMainPrivacyMarker(member.authority, input.apply === true);
    },
  );
}
