import { execFile } from "node:child_process";
import fs, { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { root as safeRoot } from "@openclaw/fs-safe";
import { Value } from "typebox/value";
import { z } from "zod";
import {
  CronAddResultSchema,
  CronJobSchema,
} from "../packages/gateway-protocol/src/schema/cron.js";
import type { CronJob, CronAddParams } from "../packages/gateway-protocol/src/schema/cron.types.js";
import { isScheduledBackupCommand } from "../src/cron/backup-command.js";
import { retireCompletedUpdateRecoveryCaptures } from "../src/infra/update-recovery-capture-retirement.js";
import {
  callNative,
  createPrivateArtifactDirectory,
  listNativeJobs,
  writePrivateReceipt,
  type OperatorProfile,
} from "./operator.js";
import {
  cleanupGroguArtifacts,
  cleanupGroguConfigBackups,
  withGroguStorageLock,
} from "./storage-artifacts.js";

const STORAGE_CLEANUP_DECLARATION = "grogu-storage-cleanup-v1";
const LEGACY_BACKUP_MARKER = "GROGU_BACKUP_OBSERVABILITY_V1";
const LOW_SPACE_BYTES = 20_000_000_000n;
const execute = promisify(execFile);
const storageConfigSchema = z
  .object({
    valid: z.literal(true),
    runtimeConfig: z
      .object({
        cron: z.object({ enabled: z.boolean().optional() }).passthrough().optional(),
      })
      .passthrough(),
  })
  .passthrough();

function scheduledBackupJobs(jobs: readonly CronJob[]): CronJob[] {
  return jobs.filter((job) => {
    if (job.payload.kind === "agentTurn") {
      return job.payload.message.includes(LEGACY_BACKUP_MARKER);
    }
    return isScheduledBackupCommand(job);
  });
}

function storageCleanupJob(profile: OperatorProfile): CronAddParams {
  return {
    declarationKey: STORAGE_CLEANUP_DECLARATION,
    name: "Grogu temporary storage cleanup",
    description:
      "Enforce no scheduled backups and retire completed temporary recovery and release artifacts. No model calls.",
    enabled: true,
    schedule: { kind: "every", everyMs: 5 * 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: {
      kind: "command",
      argv: [
        profile.runtime.node,
        path.join(path.dirname(profile.runtime.cli), "dist", "grogu-maint.js"),
        "--profile",
        profile.profileFile,
        "storage-cleanup",
        "--apply",
      ],
      timeoutSeconds: 900,
    },
    delivery: { mode: "none" },
  };
}

async function disableScheduledBackups(
  profile: OperatorProfile,
  directory: string,
  apply: boolean,
) {
  const snapshot = storageConfigSchema.parse(
    await callNative(profile, "config.get", {}, directory),
  );
  const jobs = await listNativeJobs(profile, directory);
  if (apply && snapshot.runtimeConfig.cron?.enabled === false) {
    throw new Error("Enable the native cron scheduler before applying Grogu storage policy");
  }
  const selected = scheduledBackupJobs(jobs).filter((job) => job.enabled);
  const disabled: string[] = [];
  const deferred: string[] = [];
  for (const job of selected) {
    if (job.state.runningAtMs !== undefined) {
      deferred.push(job.id);
      continue;
    }
    if (!job.configRevision) {
      throw new Error("A backup job has no configuration revision; rerun after upgrading");
    }
    if (apply) {
      const updated = await callNative(
        profile,
        "cron.update",
        { id: job.id, expectedConfigRevision: job.configRevision, patch: { enabled: false } },
        directory,
      );
      if (!Value.Check(CronJobSchema, updated) || updated.enabled) {
        throw new Error("Native backup schedule did not disable");
      }
    }
    disabled.push(job.id);
  }
  return { disabled, deferred, cronEnabled: snapshot.runtimeConfig.cron?.enabled !== false };
}

/** Deployment follows the storage declaration owner without changing its schedule or delivery. */
export async function refreshGroguStorageCleanupRuntime(
  profile: OperatorProfile,
  directory: string,
) {
  const installed = (await listNativeJobs(profile, directory)).find(
    (job) => job.declarationKey === STORAGE_CLEANUP_DECLARATION,
  );
  const desired = storageCleanupJob(profile);
  if (!installed) {
    const response = await callNative(profile, "cron.add", desired, directory);
    if (!Value.Check(CronAddResultSchema, response)) {
      throw new Error("Native storage cleanup installation returned an invalid receipt");
    }
    return;
  }
  if (JSON.stringify(installed.payload) === JSON.stringify(desired.payload)) {
    return;
  }
  const updated = await callNative(
    profile,
    "cron.update",
    {
      id: installed.id,
      expectedConfigRevision: installed.configRevision,
      patch: { payload: desired.payload },
    },
    directory,
  );
  if (
    !Value.Check(CronJobSchema, updated) ||
    JSON.stringify(updated.payload) !== JSON.stringify(desired.payload)
  ) {
    throw new Error("Native storage cleanup did not select the prepared runtime");
  }
}

export async function bootstrapGroguStorage(profile: OperatorProfile, apply = false) {
  return withGroguStorageLock(profile, async () => {
    if (apply) {
      const maintenance = path.join(path.dirname(profile.runtime.cli), "dist", "grogu-maint.js");
      if (!(await stat(maintenance)).isFile()) {
        throw new Error("Install the Grogu release with dist/grogu-maint.js before bootstrap");
      }
      await execute(profile.runtime.node, [maintenance, "storage-cleanup", "--help"], {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      });
    }
    const directory = await createPrivateArtifactDirectory(profile.recoveryDir);
    const backups = await disableScheduledBackups(profile, directory, apply);
    if (!backups.cronEnabled) {
      throw new Error("Enable the native cron scheduler before installing Grogu storage cleanup");
    }
    const job = storageCleanupJob(profile);
    if (apply) {
      const response = await callNative(profile, "cron.add", job, directory);
      if (!Value.Check(CronAddResultSchema, response)) {
        throw new Error("Native storage cleanup installation returned an invalid receipt");
      }
      const installed = "job" in response ? response.job : response;
      if (installed.declarationKey !== STORAGE_CLEANUP_DECLARATION || !installed.enabled) {
        throw new Error("Enable the native Grogu storage cleanup job, then rerun bootstrap");
      }
    }
    await writePrivateReceipt(directory, "storage-maintenance.json", {
      schemaVersion: 1,
      operation: "storage-bootstrap",
      completed: true,
    });
    return {
      mode: apply ? "applied" : "preview",
      backups,
      cleanupJob: job,
      privateReceipts: directory,
    };
  });
}

async function prunePackageCaches(
  profile: OperatorProfile,
  apply: boolean,
  assertCurrent: () => void,
) {
  const config = profile.pnpmCachePrune;
  if (!config) {
    return "unconfigured";
  }
  const day = new Date().toISOString().slice(0, 10);
  const root = await safeRoot(profile.recoveryDir, {
    symlinks: "reject",
    hardlinks: "reject",
    assertBeforeMutation: assertCurrent,
  });
  const receiptSchema = z
    .object({ completedUtcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
    .strict();
  const pending: { command: string; receipt: string }[] = [];
  for (const command of ["store", "cache"]) {
    const receipt = `pnpm-${command}-prune.json`;
    if (
      !(await root.exists(receipt)) ||
      receiptSchema.parse(await root.readJson(receipt, { maxBytes: 256 })).completedUtcDay < day
    ) {
      pending.push({ command, receipt });
    }
  }
  if (pending.length === 0) {
    return "already-pruned";
  }
  if (!apply) {
    return "due";
  }
  const uid = process.getuid?.();
  if (!uid) {
    throw new Error("Run package cache cleanup as the private profile operator, not root");
  }
  const home = await fs.realpath(os.userInfo().homedir);
  for (const [key, target] of Object.entries(config)) {
    const info = await fs.lstat(target);
    if (
      !target.startsWith(`${home}${path.sep}`) ||
      (await fs.realpath(target)) !== target ||
      info.uid !== uid ||
      (key === "entry" ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
    ) {
      throw new Error(
        `Package cache cleanup requires an operator-owned ${key} under the home directory`,
      );
    }
  }
  for (const { command, receipt } of pending) {
    assertCurrent();
    try {
      await execute(
        profile.runtime.node,
        [config.entry, command, "prune", "--store-dir", config.storeDir],
        {
          cwd: home,
          env: {
            HOME: home,
            PATH: `${path.dirname(profile.runtime.node)}:/usr/bin:/bin`,
            CI: "1",
            PNPM_CONFIG_CACHE_DIR: config.cacheDir,
          },
          timeout: 120_000,
          maxBuffer: 64 * 1024,
        },
      );
    } catch {
      throw new Error(`pnpm ${command} prune failed; the daily completion receipt was not written`);
    }
    await root.writeJson(receipt, { completedUtcDay: day });
  }
  return "pruned";
}

export async function cleanupGroguStorage(profile: OperatorProfile, apply = false) {
  return withGroguStorageLock(profile, async (assertCurrent) => {
    const freeBytes = async () => {
      const { bavail, bsize } = await fs.statfs(profile.stateDir, { bigint: true });
      return bavail * bsize;
    };
    const beforeBytes = await freeBytes();
    const directory = await createPrivateArtifactDirectory(profile.recoveryDir);
    const backups = await disableScheduledBackups(profile, directory, apply);
    const artifacts = await cleanupGroguArtifacts(profile, { apply, assertCurrent });
    const configBackups = await cleanupGroguConfigBackups(profile, { apply, assertCurrent });
    const updateCaptures = await retireCompletedUpdateRecoveryCaptures({
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: profile.stateDir,
        OPENCLAW_CONFIG_PATH: profile.configFile,
        OPENCLAW_OAUTH_DIR: profile.oauthDir,
      },
      apply,
      minimumAgeMs: 0,
      retireSettledManualCopies: { installRoot: path.dirname(profile.runtime.cli) },
    });
    const packageCaches = await prunePackageCaches(profile, apply, assertCurrent);
    const afterBytes = await freeBytes();
    await writePrivateReceipt(directory, "storage-maintenance.json", {
      schemaVersion: 1,
      operation: "storage-cleanup",
      completed: true,
    });
    return {
      mode: apply ? "applied" : "preview",
      backups,
      artifacts,
      configBackups,
      updateCaptures,
      packageCaches,
      diskSpace: {
        beforeBytes: beforeBytes.toString(),
        afterBytes: afterBytes.toString(),
        warningBelowBytes: LOW_SPACE_BYTES.toString(),
        lowSpace: afterBytes < LOW_SPACE_BYTES,
      },
      privateReceipts: directory,
    };
  });
}
