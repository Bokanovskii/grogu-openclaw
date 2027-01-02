import fs from "node:fs/promises";
import path from "node:path";
import type { UpdateImmutableInstall } from "../../packages/gateway-protocol/src/schema/config.js";
import { hasErrnoCode } from "./errno.js";
import { readImmutableInstallRecord } from "./update-immutable-install-record.js";
import type { ImmutableInstallRecord } from "./update-immutable-install-schema.js";
import {
  assertImmutableDescriptorCurrent,
  readImmutableLayout,
} from "./update-immutable-layout.js";

function inspectEntry(file: string, allowNotDirectory = false) {
  return fs.lstat(file).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT") || (allowNotDirectory && hasErrnoCode(error, "ENOTDIR"))) {
      return null;
    }
    throw error;
  });
}

function projectImmutableInstall(record: ImmutableInstallRecord): UpdateImmutableInstall {
  const { descriptor, prepared } = record;
  const result: UpdateImmutableInstall = {
    root: descriptor.root,
    currentSha: descriptor.current.sha,
    currentPath: descriptor.current.path,
    ...(descriptor.activationEnabled ? { activationEnabled: true } : {}),
  };
  const operation = record.activation?.operation;
  if (operation) {
    result.activation = {
      operationId: operation.operationId,
      phase: operation.phase,
      previousSha: operation.previous.sha,
      candidateSha: operation.candidate.sha,
    };
  }
  const lastResult = record.activation?.lastResult;
  if (lastResult) {
    result.lastActivation = {
      operationId: lastResult.operationId,
      outcome: lastResult.outcome,
      selectedSha: lastResult.selectedSha,
      verifiedAtMs: lastResult.verifiedAtMs,
    };
  }
  if (prepared) {
    result.prepared = {
      sha: prepared.sha,
      path: prepared.path,
      buildDigest: prepared.buildDigest,
      preparedAtMs: prepared.preparedAtMs,
    };
  }
  return result;
}

async function installationRoot(input: string): Promise<string | null> {
  const root = path.resolve(input);
  if (
    path.basename(path.dirname(root)) === "releases" &&
    /^[a-f0-9]{40}$/iu.test(path.basename(root))
  ) {
    return path.dirname(path.dirname(root));
  }
  if (path.basename(root) === "current") {
    const stat = await inspectEntry(root);
    if (stat?.isSymbolicLink()) {
      return path.dirname(root);
    }
  }
  const current = await inspectEntry(path.join(root, "current"), true);
  if (!current) {
    return null;
  }
  const releases = await inspectEntry(path.join(root, "releases"));
  return releases ? root : null;
}

/** Shape is only a hint. Unadopted releases must never fall through to mutable Git. */
export async function inspectImmutableInstall(
  root: string,
): Promise<UpdateImmutableInstall | null> {
  const installation = await installationRoot(root);
  if (!installation) {
    return null;
  }
  const record = await readImmutableInstallRecord(installation);
  if (!record) {
    throw new Error(
      "Immutable release layout is not adopted. Inspect the installation with its original release tools.",
    );
  }
  const operation = record.activation?.operation;
  if (operation?.pointerIntent) {
    const layout = readImmutableLayout(record.descriptor.root);
    const intent = operation.pointerIntent;
    const selected =
      intent.targetSha === operation.candidate.sha ? operation.candidate : operation.previous;
    if (
      layout.current.pointerIdentity === intent.temporaryIdentity &&
      layout.current.sha === selected.sha &&
      layout.current.identity === selected.identity
    ) {
      const descriptor = {
        ...record.descriptor,
        current: { ...layout.current, buildDigest: selected.buildDigest },
      };
      assertImmutableDescriptorCurrent(descriptor);
      return projectImmutableInstall({ ...record, descriptor });
    }
  }
  assertImmutableDescriptorCurrent(record.descriptor);
  return projectImmutableInstall(record);
}
