// Shared by the release owner (bundled into release.mjs) and maintain.ts. Keep it dependency-free.

/** The one fixed preparation that `protected-release recover` runs before it returns to the predecessor. */
export const rollbackPreparation = "rollback-prepare-v1";
/** Set only by a release owner that runs rollbackPreparation. Older entries never set it. */
export const releaseEntryCapabilitiesVariable = "GROGU_RELEASE_ENTRY_CAPABILITIES";
/** Releases before the artifact registry refuse to start when any member file is larger. */
export const olderReleaseFileBytes = 2 * 1024 * 1024;

const sourcePattern = /^[a-f0-9]{40}$/u;
const receiptKeys = [
  "complete",
  "dryRun",
  "oversizedFiles",
  "predecessor",
  "preparation",
  "profiles",
  "totals",
];

export type RollbackPreparationReceipt = {
  preparation: typeof rollbackPreparation;
  predecessor: string;
  dryRun: boolean;
  complete: boolean;
  profiles: number;
  oversizedFiles: { converted: number; blocking: number };
  totals: Record<string, number>;
};

/**
 * Reads the candidate manifest declaration. Absent keeps legacy recovery; any other value refuses,
 * so a manifest never selects a command, path, or unknown preparation.
 */
export function parseRollbackPreparation(manifest: object): typeof rollbackPreparation | undefined {
  if (!("rollbackPreparation" in manifest)) {
    return undefined;
  }
  if (manifest.rollbackPreparation !== rollbackPreparation) {
    throw new Error(
      `Unknown rollback preparation. Only ${rollbackPreparation} is supported. Keep maintenance active.`,
    );
  }
  return rollbackPreparation;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Accepts only a completed, non-dry-run receipt for exactly this predecessor. */
export function parseRollbackPreparationReceipt(
  value: unknown,
  predecessor: string,
): RollbackPreparationReceipt {
  const incomplete = () =>
    new Error("Rollback preparation returned an incomplete receipt. Keep maintenance active.");
  if (
    !sourcePattern.test(predecessor) ||
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).toSorted().join(",") !== receiptKeys.join(",") ||
    !("preparation" in value) ||
    value.preparation !== rollbackPreparation ||
    !("predecessor" in value) ||
    value.predecessor !== predecessor ||
    !("dryRun" in value) ||
    value.dryRun !== false ||
    !("complete" in value) ||
    value.complete !== true ||
    !("profiles" in value) ||
    !count(value.profiles) ||
    !("oversizedFiles" in value) ||
    typeof value.oversizedFiles !== "object" ||
    value.oversizedFiles === null ||
    Object.keys(value.oversizedFiles).toSorted().join(",") !== "blocking,converted" ||
    !("converted" in value.oversizedFiles) ||
    !count(value.oversizedFiles.converted) ||
    !("blocking" in value.oversizedFiles) ||
    value.oversizedFiles.blocking !== 0 ||
    !("totals" in value) ||
    typeof value.totals !== "object" ||
    value.totals === null ||
    Array.isArray(value.totals)
  ) {
    throw incomplete();
  }
  const totals: Record<string, number> = {};
  for (const [key, amount] of Object.entries(value.totals)) {
    if (!count(amount)) {
      throw incomplete();
    }
    totals[key] = amount;
  }
  return {
    preparation: rollbackPreparation,
    predecessor,
    dryRun: false,
    complete: true,
    profiles: value.profiles,
    oversizedFiles: { converted: value.oversizedFiles.converted, blocking: 0 },
    totals,
  };
}
