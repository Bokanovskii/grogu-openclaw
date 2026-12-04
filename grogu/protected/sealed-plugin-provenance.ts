import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";

const releaseRef = /^[a-f0-9]{40}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
export const sealedPluginManifestMaxBytes = 4 * 1024 * 1024;

export type SealedPluginProvenance = {
  sourceCommit: string;
  transportSha256: string;
  configSha256: string;
  dependencySha256: string;
  node: string;
  platform: string;
  arch: string;
};

export function createSealedPluginPointer(
  provenance: SealedPluginProvenance,
  manifestSha256: string,
) {
  const generation = createHash("sha256")
    .update(stableStringify([1, provenance, manifestSha256]))
    .digest("hex");
  return { version: 1 as const, generation, manifestSha256, provenance };
}

/** Match an installer-issued seal only against the exact runtime's admitted inputs. */
export function readSealedPluginProvenance(
  value: unknown,
  expected: SealedPluginProvenance,
): { generation: string; manifestSha256: string } | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.provenance) ||
    typeof value.manifestSha256 !== "string" ||
    !sha256.test(value.manifestSha256) ||
    !releaseRef.test(expected.sourceCommit) ||
    ![expected.transportSha256, expected.configSha256, expected.dependencySha256].every((digest) =>
      sha256.test(digest),
    )
  ) {
    return undefined;
  }
  const { provenance } = value;
  if (
    Object.keys(provenance).length !== Object.keys(expected).length ||
    Object.entries(expected).some(([field, input]) => provenance[field] !== input)
  ) {
    return undefined;
  }
  const { generation } = createSealedPluginPointer(expected, value.manifestSha256);
  return value.generation === generation
    ? { generation, manifestSha256: value.manifestSha256 }
    : undefined;
}
