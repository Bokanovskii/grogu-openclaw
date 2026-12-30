import { statfsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToListener } from "node:timers/promises";
import type { ProtectedChatStorage } from "@openclaw/gateway-protocol/protected";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
  measureAuthorizedUserFileTree,
  measureAuthorizedUserFileTrees,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import type { ProtectedAutomationStorageUsage } from "../../src/state/protected-automations.js";
import { chatFilesDirectory, chatSdkJournalDirectory } from "./chat-files.js";
import { validProtectedChatId } from "./chat-session-store.js";
import type { ProtectedChats } from "./chats.js";
import { ProtectedError } from "./errors.js";
import {
  createProtectedMemberWorkspaceFiles,
  type openProtectedMemberFilesRoot,
  protectedMemberFilesShare,
} from "./member-files.js";
import {
  createStoredDataReplacementReservation,
  createStoredDataBatchReplacementReservation,
  createStoredDataReservation,
  retireStoredData,
  storedDataTransferKey,
  transferStoredData,
  storedDataEntryKey,
  storedDataRetirementKey,
  type StoredDataEntry,
  type StoredDataBatchReplacement,
  type StoredDataBatchReplacementReservation,
  type StoredDataLedger,
  type StoredDataReplacement,
  type StoredDataReplacementReservation,
  type StoredDataReservation,
  type StoredDataRetirement,
  type StoredDataTransfer,
} from "./storage-entry-quota.js";

const MiB = 1024 * 1024;
const chatBytes = 32 * 1024;
const admissionByteLimit = 8 * MiB;
const idleMeasurementRefreshAgeMs = 5 * 60_000;
const idleMeasurementRefreshMarginMs = 60_000;
const idleReceiptBatchSize = 256;
export const storageEntryOverheadBytes = 4096;
const memberMemoryDirectory = "member-memory";
export type StorageLimits = { globalBytes: number; userBytes: number; freeFloorBytes: number };
const defaultUserLimitBytes = 512 * MiB;
export const minimumUserLimitBytes = 16 * MiB;

export type StorageFiles = AuthorizedUserFiles & {
  removeFileIfBytesMatch(
    name: string,
    expected: Buffer,
    revalidate: () => Promise<void>,
  ): Promise<boolean>;
  updateText(name: string, update: (current: string | undefined) => string): Promise<void>;
};

type StorageScanReason = "unprepared" | "nonreusable" | "artifact-recovery" | "accounting-change";

export type StorageAdmission = {
  // Time spent behind other admissions, then measuring storage (zero when the ledger was reused).
  queueMs: number;
  scanMs: number;
  scanReason?: StorageScanReason;
  release(): void;
  charge(bytes: number): void;
  chargeChatTranscript(id: string, bytes: number): void;
  chargeChatCreation(): void;
  chargeEmptyChatTranscript(bytes: number): void;
  chargeForkTranscript(bytes: number): void;
  recordCreatedChat(id: string, sessionKey: string): void;
  rollbackFirstTurn(): void;
  chargeAutomationCreate(storedBytes: number): void;
  settleAutomationCreate(storedBytes: number, created: boolean, automationId?: string): void;
  retainPendingWrite(): () => void;
  chargeAutomationPatch(currentStoredBytes: number, nextStoredBytes: number): void;
  settleAutomationPatch(
    currentStoredBytes: number,
    nextStoredBytes: number,
    updated: boolean,
  ): void;
  assertResult(): void;
  assertStaging(bytes: number): void;
  reserveChatArtifactRelocation(
    chatId: string,
    sourceBytes: number,
    current: StoredDataEntry,
  ): { settle(): void; release(): void };
  reserveStoredData(bytes: number): StoredDataReservation;
  // Await admission before the native transaction. Reserve synchronously against its
  // measured ledger; retain the receipt through commit/rollback, including unknown outcomes.
  reserveStoredDataReplacement(change: StoredDataReplacement): StoredDataReplacementReservation;
  reserveStoredDataBatchReplacement(
    change: StoredDataBatchReplacement,
  ): StoredDataBatchReplacementReservation;
  files(files: AuthorizedUserFiles, scope?: "attachment-input"): StorageFiles;
};

function freeBytes(directory: string) {
  const { bavail, bsize } = statfsSync(directory, { bigint: true });
  return bavail * bsize;
}

export function measureStorageLimits(stateDir: string): StorageLimits {
  const available = freeBytes(stateDir);
  const freeFloorBytes = 512 * MiB;
  const globalBytes = Math.floor(Number(available - BigInt(freeFloorBytes)) / 16);
  if (globalBytes < minimumUserLimitBytes) {
    throw new Error("Insufficient free space for Alcove.");
  }
  return {
    globalBytes,
    userBytes: Math.min(defaultUserLimitBytes, globalBytes),
    freeFloorBytes,
  };
}

type StorageMeasurementOptions = {
  usersRoot: Parameters<typeof measureAuthorizedUserFileTrees>[0]["usersRoot"];
  openMemberFilesRoot?: () => ReturnType<typeof openProtectedMemberFilesRoot>;
  encryption?: Parameters<typeof createAuthorizedUserFiles>[0]["encryption"];
  chats: Pick<ProtectedChats, "capacityEntries" | "transcriptBytes">;
  maxFileBytes: number | null;
  automationUsage?: (
    profileId: string | null,
    assertCurrent: () => void,
  ) => Promise<ProtectedAutomationStorageUsage>;
  storedDataUsage?: (
    profileId: string | null,
    assertCurrent: () => void,
  ) => Promise<readonly StoredDataEntry[]>;
};

export async function measureProtectedStorage(
  options: StorageMeasurementOptions,
  profileId: string | null,
  assertCurrent: () => void,
  includeOtherProfiles: boolean,
  onPersonalChat?: (chat: ProtectedChatStorage["chats"][number]) => void,
  onEntry?: (
    entry: Awaited<ReturnType<ProtectedChats["capacityEntries"]>>[number],
    bytes: number,
  ) => void,
  onAutomationUsage?: (profileId: string, bytes: number) => void,
  onAutomationEntry?: (entry: ProtectedAutomationStorageUsage["entries"][number]) => void,
  onStoredDataEntry?: (entry: StoredDataEntry) => void,
  onMemoryUsage?: (userDirectory: string, bytes: number) => void,
  mode: "request" | "idle" = "request",
) {
  let globalBytes = 0;
  let personalBytes = 0;
  let chatCount = 0;
  let lastChatActivityAt: number | null = null;
  const memberFilesRoot = await options.openMemberFilesRoot?.();
  const memberFilesShare = memberFilesRoot && (await protectedMemberFilesShare(memberFilesRoot));
  for (const entry of await options.chats.capacityEntries()) {
    assertCurrent();
    if (!includeOtherProfiles && entry.profileId !== profileId) {
      continue;
    }
    const files = await createAuthorizedUserFiles({
      usersRoot: options.usersRoot,
      profileId: entry.profileId,
      assertCurrent,
      maxBytes: options.maxFileBytes,
      encryption: options.encryption,
    });
    let workspace: Awaited<ReturnType<typeof createAuthorizedUserFiles>> | undefined;
    try {
      if (memberFilesRoot) {
        workspace = await createProtectedMemberWorkspaceFiles({
          usersRoot: memberFilesRoot,
          profileId: entry.profileId,
          assertCurrent,
          maxBytes: options.maxFileBytes,
          share: memberFilesShare,
        });
      }
      const bytes =
        chatBytes +
        (entry.authoringDraftBytes ?? 0) +
        (entry.journalPageIndexBytes ?? 0) +
        (await options.chats.transcriptBytes(entry.id, entry.sessionKey)) +
        (await measureAuthorizedUserFileTree(
          files,
          chatFilesDirectory(entry.id),
          storageEntryOverheadBytes,
        )) +
        (workspace
          ? await measureAuthorizedUserFileTree(
              workspace,
              chatFilesDirectory(entry.id),
              storageEntryOverheadBytes,
            )
          : 0);
      globalBytes += bytes;
      onEntry?.(entry, bytes);
      if (entry.profileId === profileId) {
        personalBytes += bytes;
        if (!entry.transient) {
          chatCount++;
          lastChatActivityAt = Math.max(lastChatActivityAt ?? entry.updatedAt, entry.updatedAt);
          onPersonalChat?.({
            id: entry.id,
            title: entry.title ?? "New chat",
            version: String(entry.updatedAt),
            updatedAt: entry.updatedAt,
            approximateBytes: bytes,
          });
        }
      }
    } finally {
      workspace?.dispose();
      files.dispose();
    }
  }
  assertCurrent();
  const memberMemory = await measureAuthorizedUserFileTrees({
    usersRoot: options.usersRoot,
    assertCurrent,
    maxBytes: options.maxFileBytes,
    encryption: options.encryption,
    directory: memberMemoryDirectory,
    entryOverhead: storageEntryOverheadBytes,
    ...(!includeOtherProfiles && profileId !== null ? { profileId } : {}),
  });
  const ownDirectory = profileId === null ? undefined : authorizedUserFilesDirectory(profileId);
  for (const [directory, bytes] of memberMemory) {
    if (includeOtherProfiles || directory === ownDirectory) {
      globalBytes += bytes;
      onMemoryUsage?.(directory, bytes);
    }
    if (directory === ownDirectory) {
      personalBytes += bytes;
    }
  }
  assertCurrent();
  const automationUsage = await options.automationUsage?.(profileId, assertCurrent);
  if (automationUsage) {
    const totalAutomationBytes =
      automationUsage.totalDefinitionBytes +
      automationUsage.totalRecords * storageEntryOverheadBytes;
    const profileAutomationBytes =
      automationUsage.profileDefinitionBytes +
      automationUsage.profileRecords * storageEntryOverheadBytes;
    globalBytes += includeOtherProfiles ? totalAutomationBytes : profileAutomationBytes;
    personalBytes += profileAutomationBytes;
    for (const profile of automationUsage.profiles) {
      onAutomationUsage?.(
        profile.profileId,
        profile.definitionBytes + profile.records * storageEntryOverheadBytes,
      );
    }
    for (const entry of automationUsage.entries) {
      onAutomationEntry?.(entry);
    }
  }
  const storedEntries = await options.storedDataUsage?.(profileId, assertCurrent);
  const storedKeys = new Set<string>();
  for (const entry of storedEntries ?? []) {
    if (mode === "request") {
      assertCurrent();
    } else if (storedKeys.size % idleReceiptBatchSize === 0) {
      // These receipts are already in memory. Yield between batches, then verify the host lock.
      if (storedKeys.size > 0) {
        await yieldToListener();
      }
      assertCurrent();
    }
    const key = storedDataEntryKey(entry);
    if (storedKeys.has(key)) {
      throw new Error("Stored data measurement contains a duplicate entry.");
    }
    storedKeys.add(key);
    if (includeOtherProfiles || entry.profileId === profileId) {
      globalBytes += entry.bytes;
      onStoredDataEntry?.(entry);
    }
    if (entry.profileId === profileId) {
      personalBytes += entry.bytes;
    }
  }
  assertCurrent();
  return { globalBytes, personalBytes, chatCount, lastChatActivityAt };
}

export function createStorageAdmission(
  options: StorageMeasurementOptions & {
    stateDir: string;
    limits: StorageLimits;
    idleMeasurement?: { assertCurrent(): void; track(work: Promise<void>): void };
  },
) {
  let pending = Promise.resolve();
  type Reservation = { profileId: string };
  type Ledger = StoredDataLedger & {
    measuredAt: number;
    reusable: boolean;
    active: Set<Reservation>;
    baseline: Map<string, { profileId: string; id: string; bytes: number }>;
    baselineAutomations: Set<string>;
    postMeasurementAutomations: Set<string>;
    retiredAutomations: Set<string>;
    memoryBytes: Map<string, number>;
    memoryAccounted: Set<string>;
    postMeasurementChatFiles: Map<string, number>;
    postMeasurementTranscripts: Map<string, number>;
  };
  const entryKey = (entry: { profileId: string; id: string; sessionKey: string }) =>
    JSON.stringify([entry.profileId, entry.id, entry.sessionKey]);
  const accountMemory = (account: Ledger, profileId: string) => {
    if (account.memoryAccounted.has(profileId)) {
      return;
    }
    account.memoryAccounted.add(profileId);
    const bytes = account.memoryBytes.get(authorizedUserFilesDirectory(profileId)) ?? 0;
    account.users.set(profileId, (account.users.get(profileId) ?? 0) + bytes);
  };
  const chatKey = (profileId: string, id: string) => JSON.stringify([profileId, id]);
  const automationKey = (profileId: string, id: string) => JSON.stringify([profileId, id]);
  let ledger: Ledger | undefined;
  let idle: Ledger | undefined;
  let unpreparedReason: StorageScanReason = "unprepared";
  let admissionEpoch = 0;
  let listenerInitialized = false;
  let startupMeasurement: Promise<void> | undefined;
  const waitForStartupMeasurement = () =>
    // Startup reports failures. Admission must still measure current usage.
    startupMeasurement?.catch(() => {});
  let scanInProgress: Promise<void> | undefined;
  type StoredDataScanChange =
    | { kind: "retire"; change: StoredDataRetirement }
    | { kind: "transfer"; change: StoredDataTransfer };
  const scans = new Set<{
    deletedChats: Set<string>;
    deletedAutomations: Map<string, ProtectedAutomationStorageUsage["entries"][number]>;
    storedDataChanges: StoredDataScanChange[];
  }>();
  const fileWriters = new Map<string, Promise<void>>();
  const forgetChat = (account: Ledger, profileId: string, id: string) => {
    const chatIdentity = chatKey(profileId, id);
    const newFiles = account.postMeasurementChatFiles.get(chatIdentity) ?? 0;
    const newTranscript = account.postMeasurementTranscripts.get(chatIdentity) ?? 0;
    account.postMeasurementChatFiles.delete(chatIdentity);
    account.postMeasurementTranscripts.delete(chatIdentity);
    account.globalBytes -= newFiles + newTranscript;
    account.users.set(profileId, (account.users.get(profileId) ?? 0) - newFiles - newTranscript);
    for (const [key, entry] of account.baseline) {
      if (entry.profileId === profileId && entry.id === id) {
        account.globalBytes -= entry.bytes;
        account.users.set(profileId, (account.users.get(profileId) ?? 0) - entry.bytes);
        account.baseline.delete(key);
      }
    }
  };
  const forgetAutomation = (
    account: Ledger,
    entry: ProtectedAutomationStorageUsage["entries"][number],
  ) => {
    const key = automationKey(entry.profileId, entry.id);
    if (account.retiredAutomations.has(key)) {
      return;
    }
    const wasMeasured = account.baselineAutomations.delete(key);
    const wasCharged = account.postMeasurementAutomations.delete(key);
    account.retiredAutomations.add(key);
    if (!wasMeasured && !wasCharged) {
      return;
    }
    const bytes = entry.definitionBytes + storageEntryOverheadBytes;
    account.globalBytes -= bytes;
    account.users.set(entry.profileId, (account.users.get(entry.profileId) ?? 0) - bytes);
  };
  const measureLedger = async (
    profileId: string | null,
    assertCurrent: () => void,
    publish: (account: Ledger) => void,
    mode: "request" | "idle" = "request",
  ): Promise<void> => {
    const scan = {
      deletedChats: new Set<string>(),
      deletedAutomations: new Map<string, ProtectedAutomationStorageUsage["entries"][number]>(),
      storedDataChanges: new Array<StoredDataScanChange>(),
    };
    scans.add(scan);
    const foreground = mode === "request" ? Promise.withResolvers<void>() : undefined;
    if (foreground) {
      scanInProgress = foreground.promise;
    }
    try {
      const users = new Map<string, number>();
      const baseline = new Map<string, { profileId: string; id: string; bytes: number }>();
      const baselineAutomations = new Set<string>();
      const storedEntries = new Map<string, StoredDataEntry>();
      const memoryBytes = new Map<string, number>();
      const { globalBytes } = await measureProtectedStorage(
        options,
        profileId,
        assertCurrent,
        true,
        undefined,
        (entry, bytes) => {
          users.set(entry.profileId, (users.get(entry.profileId) ?? 0) + bytes);
          baseline.set(entryKey(entry), { profileId: entry.profileId, id: entry.id, bytes });
        },
        (automationProfileId, bytes) => {
          users.set(automationProfileId, (users.get(automationProfileId) ?? 0) + bytes);
        },
        (entry) => {
          baselineAutomations.add(automationKey(entry.profileId, entry.id));
        },
        (entry) => {
          users.set(entry.profileId, (users.get(entry.profileId) ?? 0) + entry.bytes);
          storedEntries.set(storedDataEntryKey(entry), entry);
        },
        (directory, bytes) => memoryBytes.set(directory, bytes),
        mode,
      );
      const account: Ledger = {
        globalBytes,
        users,
        measuredAt: performance.now(),
        reusable: true,
        active: new Set<Reservation>(),
        baseline,
        baselineAutomations,
        postMeasurementAutomations: new Set<string>(),
        retiredAutomations: new Set<string>(),
        memoryBytes,
        memoryAccounted: new Set<string>(),
        postMeasurementChatFiles: new Map<string, number>(),
        postMeasurementTranscripts: new Map<string, number>(),
        storedEntries,
        retiredStoredEntries: new Map<string, StoredDataEntry | null>(),
      };
      for (const entry of baseline.values()) {
        if (scan.deletedChats.has(chatKey(entry.profileId, entry.id))) {
          forgetChat(account, entry.profileId, entry.id);
        }
      }
      for (const entry of scan.deletedAutomations.values()) {
        forgetAutomation(account, entry);
      }
      // Preserve receipt order so late retirement cannot erase a transferred identity.
      for (const event of scan.storedDataChanges) {
        if (event.kind === "retire") {
          retireStoredData(account, event.change);
        } else {
          transferStoredData(account, event.change);
        }
      }
      publish(account);
    } finally {
      scans.delete(scan);
      if (foreground) {
        scanInProgress = undefined;
        foreground.resolve();
      }
    }
  };
  const admit = async (
    profileId: string,
    assertCurrent: () => void,
    operation:
      | "create"
      | "create-empty"
      | "create-fork"
      | "first-turn"
      | "turn"
      | "automation"
      | "stored-data"
      | "artifact"
      | "delete"
      | "delete-memory",
    // null exempts the caller (the owner) from member and shared budgets, not the disk floor.
    userLimitBytes: number | null = options.limits.userBytes,
  ): Promise<StorageAdmission> => {
    const requestedAt = performance.now();
    const startup = waitForStartupMeasurement();
    if (startup) {
      await startup;
    }
    const queuedWithLedger = !listenerInitialized || ledger !== undefined || idle !== undefined;
    if (queuedWithLedger) {
      admissionEpoch++;
    }
    const previous = pending;
    let unlock!: () => void;
    pending = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    await previous;
    const queueMs = performance.now() - requestedAt;
    let scanMs = 0;
    let scanReason: StorageScanReason | undefined;
    let active = true;
    let pendingWrites = 0;
    let currentLedger: Ledger | undefined;
    let currentReservation: Reservation | undefined;
    let releaseTurnHeadroom: (() => void) | undefined;
    const finishReservation = () => {
      if (!active && pendingWrites === 0 && currentLedger && currentReservation) {
        releaseTurnHeadroom?.();
        releaseTurnHeadroom = undefined;
        currentLedger.active.delete(currentReservation);
        if (currentLedger.active.size === 0 && ledger === currentLedger) {
          ledger = undefined;
          // Metered charges bound growth without needing to wait for an exact refresh.
          if (options.idleMeasurement && currentLedger.reusable) {
            idle = currentLedger;
          } else if (!currentLedger.reusable) {
            unpreparedReason = "nonreusable";
          }
          scheduleIdleMeasurement(profileId);
        }
      }
    };
    const release = () => {
      if (active) {
        active = false;
        finishReservation();
      }
    };
    const assertDisk = (stagingBytes = 0) => {
      assertCurrent();
      if (!active) {
        throw new Error("Alcove storage admission closed");
      }
      if (
        freeBytes(options.stateDir) - BigInt(stagingBytes) <
        BigInt(options.limits.freeFloorBytes)
      ) {
        throw new ProtectedError(
          507,
          "storage_full",
          "The server is low on storage. Contact the server operator.",
        );
      }
    };
    const deletesMemory = operation === "delete-memory";
    try {
      if (operation === "delete" || deletesMemory) {
        assertCurrent();
      } else {
        assertDisk();
      }
      const createsChat = operation === "create" || operation === "create-empty";
      const sendsTurn = operation === "turn" || operation === "first-turn";
      const turnHeadroom = sendsTurn ? 16 * 1024 : 0;
      const initial = (createsChat || operation === "first-turn" ? chatBytes : 0) + turnHeadroom;
      if (!ledger) {
        if (idle) {
          options.idleMeasurement?.assertCurrent();
          ledger = idle;
          idle = undefined;
        } else {
          if (listenerInitialized) {
            scheduleIdleMeasurement(profileId);
            throw new ProtectedError(
              503,
              "storage_unavailable",
              "Storage accounting is refreshing. Try again shortly.",
            );
          }
          scanReason = unpreparedReason;
          const start = performance.now();
          await measureLedger(profileId, assertCurrent, (account) => {
            ledger = account;
          });
          scanMs = performance.now() - start;
        }
        unpreparedReason = "unprepared";
      }
      const account = ledger;
      if (!account) {
        throw new Error("Alcove storage measurement did not complete");
      }
      if (!queuedWithLedger) {
        admissionEpoch++;
      }
      accountMemory(account, profileId);
      const reservation: Reservation = { profileId };
      let stagedFirstTurnFileBytes = operation === "first-turn" ? 0 : undefined;
      let createdTranscriptBytes = 0;
      const createdChatFiles = new Map<
        string,
        { chatId: string; bytes: number; attachment: boolean }
      >();
      currentLedger = account;
      currentReservation = reservation;
      account.active.add(reservation);
      const admissionLimit =
        operation === "artifact" || operation === "create-fork"
          ? Number.MAX_SAFE_INTEGER
          : admissionByteLimit;
      let remaining = admissionLimit;
      let attachmentCharges = 0;
      let failure: ProtectedError | undefined;
      const charge = (bytes: number, attachment = false) => {
        try {
          assertDisk(attachment ? bytes : 0);
          const userBytes = account.users.get(profileId) ?? 0;
          if (
            (!attachment && remaining < bytes) ||
            (userLimitBytes !== null && userLimitBytes - userBytes < bytes)
          ) {
            throw new ProtectedError(
              413,
              "quota_exceeded",
              "Storage limit reached. Delete stored data to free space, or contact the server operator.",
            );
          }
          if (userLimitBytes !== null && options.limits.globalBytes - account.globalBytes < bytes) {
            throw new ProtectedError(
              413,
              "quota_exceeded",
              "The server's shared storage for members is full. Contact the server operator.",
            );
          }
          if (attachment) {
            attachmentCharges += bytes;
          } else {
            remaining -= bytes;
          }
          account.globalBytes += bytes;
          account.users.set(profileId, userBytes + bytes);
        } catch (error) {
          if (error instanceof ProtectedError) {
            failure = error;
          }
          throw error;
        }
      };
      if (initial > 0) {
        charge(initial);
      }
      const refund = (bytes: number, attachment = false) => {
        account.globalBytes -= bytes;
        account.users.set(profileId, (account.users.get(profileId) ?? 0) - bytes);
        if (attachment) {
          attachmentCharges -= bytes;
        } else {
          remaining = Math.min(admissionLimit, remaining + bytes);
        }
      };
      if (turnHeadroom) {
        // Transcript and file writes settle their own bytes. This charge only admits the turn.
        releaseTurnHeadroom = () => refund(turnHeadroom);
      }
      const storedDataOptions = {
        account,
        profileId,
        charge,
        refund,
        begin() {
          pendingWrites++;
        },
        finish() {
          pendingWrites--;
          finishReservation();
        },
      };
      return {
        queueMs,
        scanMs,
        scanReason,
        release,
        charge,
        chargeChatTranscript(id, bytes) {
          charge(bytes);
          if (stagedFirstTurnFileBytes !== undefined) {
            // Until creation commits, rollback owns all charges for the missing chat.
            createdTranscriptBytes += bytes;
          } else {
            const key = chatKey(profileId, id);
            const entries = account.postMeasurementTranscripts;
            entries.set(key, (entries.get(key) ?? 0) + bytes);
          }
        },
        retainPendingWrite() {
          pendingWrites++;
          let settled = false;
          return () => {
            if (!settled) {
              settled = true;
              pendingWrites--;
              finishReservation();
            }
          };
        },
        reserveStoredData(bytes) {
          return createStoredDataReservation({
            ...storedDataOptions,
            bytes,
          });
        },
        reserveStoredDataReplacement(change) {
          assertDisk();
          return createStoredDataReplacementReservation({ ...storedDataOptions, change });
        },
        reserveStoredDataBatchReplacement(change: StoredDataBatchReplacement) {
          assertDisk();
          return createStoredDataBatchReplacementReservation({ ...storedDataOptions, change });
        },
        chargeChatCreation() {
          charge(chatBytes);
        },
        chargeEmptyChatTranscript(bytes) {
          if (operation !== "create-empty") {
            throw new Error("Only empty chat creation can reserve its transcript header");
          }
          charge(bytes);
          createdTranscriptBytes += bytes;
        },
        chargeForkTranscript(bytes) {
          if (operation !== "create-fork") {
            throw new Error("Only a side-chat fork can reserve its inherited transcript");
          }
          assertDisk(bytes);
          charge(chatBytes + bytes);
          createdTranscriptBytes += bytes;
        },
        recordCreatedChat(id: string, sessionKey: string) {
          if (
            !createsChat &&
            operation !== "create-fork" &&
            stagedFirstTurnFileBytes === undefined
          ) {
            throw new Error("Only chat creation can record a new chat");
          }
          account.baseline.set(entryKey({ profileId, id, sessionKey }), {
            profileId,
            id,
            bytes: chatBytes + createdTranscriptBytes + (stagedFirstTurnFileBytes ?? 0),
          });
          stagedFirstTurnFileBytes = undefined;
        },
        rollbackFirstTurn() {
          if (stagedFirstTurnFileBytes === undefined || !active || pendingWrites !== 0) {
            throw new Error("Only an unsettled first-turn admission can roll back.");
          }
          refund(admissionLimit - remaining);
          refund(attachmentCharges, true);
          releaseTurnHeadroom = undefined;
          stagedFirstTurnFileBytes = undefined;
        },
        chargeAutomationCreate(storedBytes) {
          if (operation !== "automation") {
            throw new Error("Only automation admission can charge an automation create.");
          }
          charge(storedBytes + storageEntryOverheadBytes);
        },
        settleAutomationCreate(storedBytes, created, automationId) {
          if (operation !== "automation") {
            throw new Error("Only automation admission can settle an automation create.");
          }
          if (created) {
            if (!automationId) {
              throw new Error("A created automation must have an identifier.");
            }
            const key = automationKey(profileId, automationId);
            if (account.retiredAutomations.has(key)) {
              const bytes = storedBytes + storageEntryOverheadBytes;
              account.globalBytes -= bytes;
              account.users.set(profileId, (account.users.get(profileId) ?? 0) - bytes);
              remaining = Math.min(admissionByteLimit, remaining + bytes);
              return;
            }
            account.postMeasurementAutomations.add(key);
            return;
          }
          const bytes = storedBytes + storageEntryOverheadBytes;
          account.globalBytes -= bytes;
          account.users.set(profileId, (account.users.get(profileId) ?? 0) - bytes);
          remaining = Math.min(admissionByteLimit, remaining + bytes);
        },
        chargeAutomationPatch(currentStoredBytes, nextStoredBytes) {
          if (operation !== "automation") {
            throw new Error("Only automation admission can charge an automation edit.");
          }
          const growth = nextStoredBytes - currentStoredBytes;
          if (growth > 0) {
            charge(growth);
          }
        },
        settleAutomationPatch(currentStoredBytes, nextStoredBytes, updated) {
          if (operation !== "automation") {
            throw new Error("Only automation admission can settle an automation edit.");
          }
          const delta = nextStoredBytes - currentStoredBytes;
          const freed = updated ? -delta : delta;
          if (freed > 0) {
            account.globalBytes -= freed;
            account.users.set(profileId, (account.users.get(profileId) ?? 0) - freed);
            remaining = Math.min(admissionByteLimit, remaining + freed);
          }
        },
        assertResult() {
          if (failure) {
            throw failure;
          }
        },
        assertStaging(bytes: number) {
          if (!Number.isSafeInteger(bytes) || bytes < 0) {
            throw new Error("Invalid storage staging size.");
          }
          assertDisk(bytes);
        },
        reserveChatArtifactRelocation(chatId, sourceBytes, current) {
          const key = chatKey(profileId, chatId);
          const prior = [...account.baseline.values()].find(
            (entry) => entry.profileId === profileId && entry.id === chatId,
          );
          const fresh = account.postMeasurementChatFiles.get(key) ?? 0;
          if (
            current.profileId !== profileId ||
            (prior?.bytes ?? 0) + fresh < sourceBytes ||
            account.storedEntries.has(storedDataEntryKey(current))
          ) {
            throw new Error("Artifact relocation lost its measured source.");
          }
          const growth = Math.max(0, current.bytes - sourceBytes);
          charge(growth);
          let settled = false;
          return {
            settle() {
              if (settled) {
                return;
              }
              settled = true;
              const currentFresh = account.postMeasurementChatFiles.get(key) ?? 0;
              const fromFresh = Math.min(currentFresh, sourceBytes);
              account.postMeasurementChatFiles.set(key, currentFresh - fromFresh);
              if (prior) {
                prior.bytes -= sourceBytes - fromFresh;
              }
              account.storedEntries.set(storedDataEntryKey(current), current);
              if (current.bytes < sourceBytes) {
                refund(sourceBytes - current.bytes);
              }
            },
            release() {
              if (settled) {
                return;
              }
              settled = true;
              refund(growth);
            },
          };
        },
        files(files, scope): StorageFiles {
          const attachmentInput = scope === "attachment-input";
          if (attachmentInput && operation !== "first-turn" && operation !== "turn") {
            throw new Error("Only a turn can admit attachment inputs.");
          }
          const checked = (name: string, data: string | Buffer) => {
            if (options.maxFileBytes !== null && Buffer.byteLength(data) > options.maxFileBytes) {
              failure = new ProtectedError(
                413,
                "file_too_large",
                "A generated file exceeds the file size limit.",
              );
              throw failure;
            }
            return files.storedSize(Buffer.byteLength(data)) + name.split("/").length * 4096;
          };
          const withFileLock = async (write: () => Promise<void>) => {
            const previousWriter = fileWriters.get(profileId);
            let unlockWriter!: () => void;
            const nextWriter = new Promise<void>((resolve) => {
              unlockWriter = resolve;
            });
            fileWriters.set(profileId, nextWriter);
            try {
              await previousWriter;
              await write();
            } finally {
              if (fileWriters.get(profileId) === nextWriter) {
                fileWriters.delete(profileId);
              }
              unlockWriter();
            }
          };
          const size = async (name: string, directoryOnly = false) => {
            try {
              const info = await files.stat(name);
              return directoryOnly && !info.isDirectory
                ? 0
                : 4096 + (info.isDirectory ? 0 : info.storedSize);
            } catch (error) {
              if (error instanceof FsSafeError && error.code === "not-found") {
                return 0;
              }
              throw error;
            }
          };
          const pathSize = async (name: string) => {
            const parts = name.split("/");
            let total = 0;
            for (let index = 1; index <= parts.length; index++) {
              total += await size(parts.slice(0, index).join("/"), index < parts.length);
            }
            return total;
          };
          const creditCreatedFile = (name: string, bytes: number) => {
            const created = createdChatFiles.get(name);
            if (!created || created.bytes !== bytes) {
              return;
            }
            const key = chatKey(profileId, created.chatId);
            const fresh = account.postMeasurementChatFiles.get(key) ?? 0;
            if ((stagedFirstTurnFileBytes ?? fresh) < bytes) {
              return;
            }
            createdChatFiles.delete(name);
            if (stagedFirstTurnFileBytes !== undefined) {
              stagedFirstTurnFileBytes -= bytes;
            } else {
              account.postMeasurementChatFiles.set(key, fresh - bytes);
            }
            refund(bytes, created.attachment);
          };
          const accountChatFileDelta = (chatId: string, delta: number) => {
            if (stagedFirstTurnFileBytes !== undefined) {
              // A rejected upload has no chat to credit on a later deletion.
              const accounted = Math.max(delta, -stagedFirstTurnFileBytes);
              stagedFirstTurnFileBytes += accounted;
              return accounted;
            }
            const key = chatKey(profileId, chatId);
            const fresh = account.postMeasurementChatFiles.get(key) ?? 0;
            let accounted = delta;
            if (fresh + delta < 0) {
              const baseline = [...account.baseline.values()].find(
                (entry) => entry.profileId === profileId && entry.id === chatId,
              );
              if (!baseline || baseline.bytes < -(fresh + delta)) {
                accounted = -fresh;
              } else {
                // Chat deletion will credit the remaining baseline.
                baseline.bytes += fresh + delta;
              }
            }
            account.postMeasurementChatFiles.set(key, Math.max(0, fresh + accounted));
            return accounted;
          };
          const chargedWrite = async (
            name: string,
            bytes: number,
            write: () => Promise<void>,
            attachment = false,
          ) => {
            let before: number;
            try {
              before = await pathSize(name);
            } catch (error) {
              refund(bytes, attachment);
              throw error;
            }
            const settle = async () => {
              const after = await pathSize(name);
              const delta = after - before;
              const [kind, chatId] = name.split("/");
              let accountedDelta = Math.max(0, delta);
              const measuredShrink = delta < 0 && account.reusable;
              if (kind === memberMemoryDirectory && measuredShrink) {
                accountedDelta = delta;
              } else if (kind === "chats" && chatId && (delta > 0 || measuredShrink)) {
                accountedDelta = accountChatFileDelta(chatId, delta);
              }
              // Unproved shrink stays charged until measurement confirms it.
              refund(bytes - Math.min(bytes, accountedDelta), attachment);
            };
            try {
              await write();
            } catch (error) {
              try {
                await settle();
              } catch (settlementError) {
                throw new AggregateError(
                  [error, settlementError],
                  "File write and quota settlement both failed.",
                  { cause: settlementError },
                );
              }
              throw error;
            }
            await settle();
          };
          const withMutation = async (write: () => Promise<void>) => {
            pendingWrites++;
            try {
              await withFileLock(async () => {
                await scanInProgress;
                await write();
              });
            } finally {
              pendingWrites--;
              finishReservation();
            }
          };
          const withCharge = async (
            name: string,
            bytes: number,
            write: () => Promise<void>,
            committed?: () => void,
            attachment = false,
          ) => {
            charge(bytes, attachment);
            await withMutation(async () => {
              await chargedWrite(name, bytes, write, attachment);
              committed?.();
            });
          };
          return {
            ...files,
            assertCurrent() {
              if (!active) {
                throw new Error("Storage admission is closed.");
              }
              files.assertCurrent();
            },
            create(name, data, createOptions) {
              return withCharge(
                name,
                checked(name, data),
                () => files.create(name, data, createOptions),
                () => {
                  const [kind, chatId, child] = name.split("/");
                  if (kind === "chats" && chatId && child) {
                    createdChatFiles.set(name, {
                      chatId,
                      bytes: storageEntryOverheadBytes + files.storedSize(Buffer.byteLength(data)),
                      attachment: attachmentInput,
                    });
                  }
                },
                attachmentInput,
              );
            },
            write(name, data) {
              return withCharge(name, checked(name, data), () => files.write(name, data));
            },
            mkdir(name) {
              return withCharge(name, name.split("/").length * 4096, () => files.mkdir(name));
            },
            move(from, to) {
              account.reusable = false;
              return withMutation(() => files.move(from, to));
            },
            remove(name) {
              return withMutation(async () => {
                const [, chatId, , generation] = name.split("/");
                // Journal replacement owns this generation through removal. Measure
                // just that tree while holding the member's metered file writer.
                const bytes =
                  account.reusable &&
                  chatId &&
                  validProtectedChatId(chatId) &&
                  generation &&
                  validProtectedChatId(generation) &&
                  name === `${chatSdkJournalDirectory(chatId)}/${generation}`
                    ? await measureAuthorizedUserFileTree(files, name, storageEntryOverheadBytes)
                    : 0;
                await files.remove(name);
                if (bytes && chatId && account.reusable) {
                  refund(-accountChatFileDelta(chatId, -bytes));
                }
              });
            },
            removeFile(name) {
              return withMutation(async () => {
                const [kind, chatId, folder] = name.split("/");
                const journalChunk = kind === "chats" && chatId && folder === "sdk-journal";
                const created = createdChatFiles.has(name);
                const bytes = created || (journalChunk && account.reusable) ? await size(name) : 0;
                await files.removeFile(name);
                if (created) {
                  creditCreatedFile(name, bytes);
                } else if (journalChunk && bytes && account.reusable) {
                  refund(-accountChatFileDelta(chatId, -bytes));
                }
              });
            },
            async removeFileIfBytesMatch(name, expected, revalidate) {
              let removed = false;
              await withMutation(async () => {
                if (!active) {
                  throw new Error("Storage admission is closed.");
                }
                await revalidate();
                if (!(await files.read(name)).equals(expected)) {
                  return;
                }
                const bytes = await size(name);
                await files.removeFile(name);
                if (name.startsWith(`${memberMemoryDirectory}/`) && account.reusable) {
                  refund(bytes);
                } else if (!deletesMemory) {
                  creditCreatedFile(name, bytes);
                }
                removed = true;
              });
              return removed;
            },
            removeEmptyDirectory(name) {
              return withMutation(() => files.removeEmptyDirectory(name));
            },
            async updateText(name, update) {
              if (!active) {
                throw new Error("Storage admission is closed.");
              }
              await withMutation(async () => {
                if (!active) {
                  throw new Error("Storage admission is closed.");
                }
                files.assertCurrent();
                let current: string | undefined;
                try {
                  current = await files.readText(name);
                } catch (error) {
                  if (!(error instanceof FsSafeError && error.code === "not-found")) {
                    throw error;
                  }
                }
                const next = update(current);
                const bytes = checked(name, next);
                charge(bytes);
                await chargedWrite(name, bytes, () => {
                  if (!active) {
                    throw new Error("Storage admission is closed.");
                  }
                  files.assertCurrent();
                  return files.write(name, next);
                });
              });
            },
          };
        },
      };
    } catch (error) {
      release();
      throw error;
    } finally {
      unlock();
    }
  };
  let preparing: Promise<void> | undefined;
  let requestedMeasurement: string | undefined;
  function scheduleIdleMeasurement(requestedFor?: string) {
    const owner = options.idleMeasurement;
    if (!owner) {
      return;
    }
    requestedMeasurement = requestedFor ?? requestedMeasurement;
    const profileId = requestedMeasurement;
    if (profileId === undefined || startupMeasurement || preparing || ledger) {
      return;
    }
    requestedMeasurement = undefined;
    const admittedEpoch = admissionEpoch;
    const work = pending
      .then(async () => {
        if (admittedEpoch !== admissionEpoch || ledger) {
          return;
        }
        owner.assertCurrent();
        await measureLedger(
          profileId,
          owner.assertCurrent,
          (account) => {
            owner.assertCurrent();
            if (admittedEpoch === admissionEpoch) {
              idle = account;
            }
          },
          "idle",
        );
      })
      .catch(() => {
        process.stderr.write(
          "Protected idle storage measurement unavailable; storage admission will refresh when needed.\n",
        );
      })
      .finally(() => {
        preparing = undefined;
        scheduleIdleMeasurement();
      });
    preparing = work;
    owner.track(work);
  }
  return Object.assign(admit, {
    waitForStartupMeasurement,
    initializeMeasurement() {
      if (startupMeasurement) {
        return startupMeasurement;
      }
      const owner = options.idleMeasurement;
      if (!owner) {
        throw new Error("Storage measurement requires the current listener owner");
      }
      const work = (async () => {
        // Startup recovery can use storage admission before the listener opens.
        await preparing;
        await pending;
        if (ledger) {
          throw new Error("Startup storage recovery has not settled");
        }
        idle = undefined;
        const admittedEpoch = admissionEpoch;
        owner.assertCurrent();
        await measureLedger(
          null,
          owner.assertCurrent,
          (account) => {
            owner.assertCurrent();
            if (admittedEpoch !== admissionEpoch || ledger) {
              throw new Error("Storage changed during the initial measurement");
            }
            idle = account;
          },
          "idle",
        );
        listenerInitialized = true;
      })().finally(() => {
        startupMeasurement = undefined;
      });
      startupMeasurement = work;
      owner.track(work);
      return work;
    },
    /**
     * A member who opens Alcove is likely to send a turn soon. Refresh a missing or expiring idle
     * measurement now so that turn does not wait for a full storage scan.
     */
    prepareIdleMeasurement(profileId: string) {
      // A running or queued measurement already covers this read; re-arming would scan twice.
      if (startupMeasurement || preparing) {
        return;
      }
      if (
        !idle ||
        performance.now() - idle.measuredAt >
          idleMeasurementRefreshAgeMs - idleMeasurementRefreshMarginMs
      ) {
        scheduleIdleMeasurement(profileId);
      }
    },
    recoveredArtifact(
      profileId: string,
      id: string,
      current?: StoredDataEntry,
      source?: { chatId: string; bytes: number },
    ) {
      // A concurrent refresh might have read the chat tree before the move
      // and the artifact row after it (or vice versa).
      admissionEpoch++;
      const prepared = idle;
      const account = ledger ?? prepared;
      if (!account) {
        return;
      }
      idle = undefined;
      unpreparedReason = "artifact-recovery";
      const key = storedDataEntryKey({ profileId, id: `artifact:${id}`, bytes: 0 });
      const previous = account.storedEntries.get(key);
      // A recovered move releases its measured source, so the destination may exceed the row.
      if (
        !previous ||
        (current &&
          (storedDataEntryKey(current) !== key ||
            current.bytes > previous.bytes + (source?.bytes ?? 0)))
      ) {
        throw new Error("Artifact recovery disagrees with measured storage.");
      }
      let released = previous.bytes - (current?.bytes ?? 0);
      if (source) {
        const chat = [...account.baseline.values()].find(
          (entry) => entry.profileId === profileId && entry.id === source.chatId,
        );
        const chatIdentity = chatKey(profileId, source.chatId);
        const fresh = account.postMeasurementChatFiles.get(chatIdentity) ?? 0;
        if ((chat?.bytes ?? 0) + fresh < source.bytes) {
          throw new Error("Artifact recovery lost its measured source.");
        }
        const fromFresh = Math.min(fresh, source.bytes);
        account.postMeasurementChatFiles.set(chatIdentity, fresh - fromFresh);
        if (chat) {
          chat.bytes -= source.bytes - fromFresh;
        }
        released += source.bytes;
      }
      if (current) {
        account.storedEntries.set(key, current);
      } else {
        account.storedEntries.delete(key);
        account.retiredStoredEntries.set(key, null);
      }
      account.globalBytes -= released;
      account.users.set(profileId, (account.users.get(profileId) ?? 0) - released);
      idle = prepared;
    },
    async reserveStoredData(
      profileId: string,
      assertCurrent: () => void,
      bytes: number,
      userLimitBytes: number | null = options.limits.userBytes,
    ) {
      const admission = await admit(profileId, assertCurrent, "stored-data", userLimitBytes);
      try {
        const reservation = admission.reserveStoredData(bytes);
        return {
          settle(result: Parameters<StoredDataReservation["settle"]>[0]) {
            reservation.settle(result);
            admission.release();
          },
          release() {
            reservation.release();
            admission.release();
          },
        };
      } catch (error) {
        admission.release();
        throw error;
      }
    },
    async reserveStoredDataReplacement(
      profileId: string,
      assertCurrent: () => void,
      change: StoredDataReplacement,
      userLimitBytes: number | null = options.limits.userBytes,
    ) {
      const admission = await admit(profileId, assertCurrent, "stored-data", userLimitBytes);
      try {
        const reservation = admission.reserveStoredDataReplacement(change);
        return {
          settle(committed: StoredDataEntry) {
            reservation.settle(committed);
            admission.release();
          },
          release(rolledBack: StoredDataEntry) {
            reservation.release(rolledBack);
            admission.release();
          },
        };
      } catch (error) {
        admission.release();
        throw error;
      }
    },
    async reserveStoredDataBatchReplacement(
      profileId: string,
      assertCurrent: () => void,
      change: StoredDataBatchReplacement,
      userLimitBytes: number | null = options.limits.userBytes,
    ) {
      const admission = await admit(profileId, assertCurrent, "stored-data", userLimitBytes);
      try {
        const reservation = admission.reserveStoredDataBatchReplacement(change);
        return {
          settle(committed: readonly StoredDataEntry[]) {
            reservation.settle(committed);
            admission.release();
          },
          release(rolledBack: readonly StoredDataEntry[]) {
            reservation.release(rolledBack);
            admission.release();
          },
        };
      } catch (error) {
        admission.release();
        throw error;
      }
    },
    retiredStoredData(changes: readonly StoredDataRetirement[]) {
      if (!changes.length) {
        return;
      }
      // A committed retirement cannot grow storage. Reconcile the same receipt with
      // the prepared ledger, and do not republish it if reconciliation fails.
      const prepared = idle;
      const account = ledger ?? prepared;
      idle = undefined;
      for (const change of changes) {
        storedDataRetirementKey(change);
        for (const scan of scans) {
          scan.storedDataChanges.push({ kind: "retire", change: structuredClone(change) });
        }
        if (account) {
          retireStoredData(account, change);
        }
      }
      idle = prepared;
    },
    transferredStoredData(changes: readonly StoredDataTransfer[]) {
      idle = undefined;
      unpreparedReason = "accounting-change";
      for (const change of changes) {
        storedDataTransferKey(change);
        if (ledger) {
          transferStoredData(ledger, change);
        }
        for (const scan of scans) {
          scan.storedDataChanges.push({ kind: "transfer", change: structuredClone(change) });
        }
      }
    },
    deletedChat(profileId: string, id: string) {
      for (const scan of scans) {
        scan.deletedChats.add(chatKey(profileId, id));
      }
      const account = ledger ?? idle;
      if (account) {
        forgetChat(account, profileId, id);
      }
    },
    deletedAutomations(records: readonly ProtectedAutomationStorageUsage["entries"][number][]) {
      const account = ledger ?? idle;
      for (const entry of records) {
        const key = automationKey(entry.profileId, entry.id);
        for (const scan of scans) {
          scan.deletedAutomations.set(key, entry);
        }
        if (account) {
          forgetAutomation(account, entry);
        }
      }
    },
  });
}
