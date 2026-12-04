import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isSealedPluginPath } from "./sealed-plugin-path.js";

const digest = /^[a-f0-9]{64}$/u;
type SealedFile = { name: string; sha256: string };

/** Read the installer-verified file index without walking the payload. */
export function parseSealedPluginManifest(
  manifest: Buffer,
): { files: ReadonlyMap<string, SealedFile>; modules: unknown } | undefined {
  const parsed: unknown = JSON.parse(manifest.toString("utf8"));
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    return;
  }
  const seen = new Set<string>();
  const files = new Map<string, SealedFile>();
  for (const entry of parsed.entries) {
    if (!isRecord(entry) || !isSealedPluginPath(entry.name) || seen.has(entry.name)) {
      return;
    }
    seen.add(entry.name);
    if (entry.kind === "file") {
      if (typeof entry.sha256 !== "string" || !digest.test(entry.sha256)) {
        return;
      }
      files.set(entry.name, { name: entry.name, sha256: entry.sha256 });
    } else if (entry.kind === "symlink") {
      if (typeof entry.target !== "string" || path.posix.isAbsolute(entry.target)) {
        return;
      }
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(entry.name), entry.target),
      );
      if (!isSealedPluginPath(target)) {
        return;
      }
    } else if (entry.kind !== "directory") {
      return;
    }
  }
  return { files, modules: parsed.modules };
}
