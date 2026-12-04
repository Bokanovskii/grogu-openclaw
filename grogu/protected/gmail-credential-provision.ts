import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { assertExistingDatabaseIdentity } from "../../src/infra/sqlite-worker-identity.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import {
  createInitialProtectedGmailAuthority,
  protectedGmailAuthorityPath,
} from "../../src/state/protected-gmail-recovery-authority.js";
import { readSettingsJson } from "./deployment-settings.js";
import { parseRuntimeSettings } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";
import {
  requireProtectedStorageEncryption,
  resolveProtectedStorageKeyFile,
} from "./storage-key.js";

export class ProtectedGmailProvisionRefused extends Error {}

function fileStamp(filename: string, ignoreEmpty = false) {
  const file = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!file) {
    return undefined;
  }
  if (!file.isFile() || file.nlink !== 1n || file.uid !== BigInt(process.getuid?.() ?? -1)) {
    throw new ProtectedGmailProvisionRefused(
      "Protected Gmail provisioning requires unaliased service-owned files.",
    );
  }
  if (ignoreEmpty && file.size === 0n) {
    return undefined;
  }
  return [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs];
}

export async function provisionInitialProtectedGmailAuthority(
  stateDir: string,
  runtimePath: string,
) {
  const owner = await acquireProtectedStateOwner(stateDir);
  if (!owner) {
    throw new ProtectedGmailProvisionRefused(
      "Stop the protected listener before provisioning Gmail.",
    );
  }
  try {
    const keyPath = resolveProtectedStorageKeyFile();
    const context = captureProtectedStateWorkerContext(stateDir);
    const { databasePath, identity } = context.admission;
    const filename = protectedGmailAuthorityPath(context.environment);
    if (lstatSync(filename, { throwIfNoEntry: false })) {
      throw new ProtectedGmailProvisionRefused(
        "A Gmail recovery witness path already exists; it was not changed.",
      );
    }
    if (!identity.key.startsWith("file:") || !fileStamp(databasePath)) {
      throw new ProtectedGmailProvisionRefused(
        "Protected Gmail provisioning requires an existing shared-state database.",
      );
    }
    const databaseStamp = () => [
      fileStamp(databasePath),
      // SQLite can create an empty WAL during a read; it carries no committed frames.
      fileStamp(`${databasePath}-wal`, true),
      fileStamp(`${databasePath}-journal`),
    ];
    const before = databaseStamp();
    const keyStamp = fileStamp(keyPath);
    requireProtectedStorageEncryption().dispose();
    const settingsStamp = fileStamp(runtimePath);
    const settings = parseRuntimeSettings(await readSettingsJson(runtimePath));
    if (settings.stateDir !== stateDir || !settings.ownerSubject || settings.ownerGmail) {
      throw new ProtectedGmailProvisionRefused(
        "Configure the protected owner and leave owner Gmail off before provisioning.",
      );
    }
    const assertCurrent = () => {
      owner.assertCurrent();
      assertExistingDatabaseIdentity(databasePath, identity.key, identity.birthtime);
      if (
        !isDeepStrictEqual(before, databaseStamp()) ||
        !isDeepStrictEqual(settingsStamp, fileStamp(runtimePath)) ||
        !isDeepStrictEqual(keyStamp, fileStamp(keyPath))
      ) {
        throw new ProtectedGmailProvisionRefused(
          "Protected shared state or owner configuration changed during provisioning.",
        );
      }
    };
    const { accessIssuer: issuer, ownerSubject: subject } = settings;
    let result;
    try {
      result = await runOpenClawStateWorkerOperation(
        context,
        (scope) =>
          scope.execute({
            type: "protectedGmailCredentials.inspectInitial",
            input: { identity, owner: { issuer, subject } },
          }),
        { existingOnly: true, assertCurrent },
      );
    } finally {
      await closeOpenClawStateDatabaseByPathAsync(databasePath);
    }
    if (!result?.ok) {
      throw new ProtectedGmailProvisionRefused(
        result?.reason ?? "Protected shared-state database is unavailable.",
      );
    }
    await createInitialProtectedGmailAuthority(
      filename,
      {
        state: "settled",
        generation: randomUUID(),
        head: result.head,
        file: identity.key,
        birthtime: identity.birthtime,
      },
      assertCurrent,
    );
  } finally {
    owner.release();
  }
}
