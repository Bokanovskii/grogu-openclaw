import {
  compareAndSwapProtectedArtifact,
  listProtectedArtifactProfiles,
  listProtectedArtifactRows,
  readExistingProtectedArtifactRows,
  readProtectedArtifactShare,
  readProtectedArtifactShareAccess,
  readProtectedArtifactUsage,
  measureProtectedArtifactMetadata,
  protectedArtifactMigration,
  setProtectedArtifactShare,
} from "./protected-artifacts.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

export const protectedArtifactOperations = {
  "protectedArtifacts.migration": (
    input: Parameters<typeof protectedArtifactMigration>[1],
    { open },
  ) => protectedArtifactMigration(open(), input),
  "protectedArtifacts.profiles": (input: { pendingOnly: true } | undefined, { open }) =>
    listProtectedArtifactProfiles(open(), input?.pendingOnly),
  "protectedArtifacts.list": (profileId: string, { open }) =>
    listProtectedArtifactRows(open(), profileId),
  "protectedArtifacts.listExisting": (profileId: string, { open }) =>
    readExistingProtectedArtifactRows(open(), profileId),
  "protectedArtifacts.share": (input: Parameters<typeof readProtectedArtifactShare>[1], { open }) =>
    readProtectedArtifactShare(open(), input),
  "protectedArtifacts.setShare": (
    input: Parameters<typeof setProtectedArtifactShare>[1],
    { open },
  ) => setProtectedArtifactShare(open(), input),
  "protectedArtifacts.shareAccess": (
    input: Parameters<typeof readProtectedArtifactShareAccess>[1],
    { open },
  ) => readProtectedArtifactShareAccess(open(), input),
  "protectedArtifacts.usage": (_input: undefined, { open }) => readProtectedArtifactUsage(open()),
  "protectedArtifacts.measure": (
    input: Parameters<typeof measureProtectedArtifactMetadata>[1],
    { open },
  ) => measureProtectedArtifactMetadata(open(), input),
  "protectedArtifacts.commit": (
    input: Parameters<typeof compareAndSwapProtectedArtifact>[1],
    { open },
  ) => compareAndSwapProtectedArtifact(open(), input),
} satisfies WorkerOperationHandlers;
export type ProtectedArtifactWorkerOperations = WorkerOperations<
  typeof protectedArtifactOperations
>;
