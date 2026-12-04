import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isSealedPluginPath } from "./sealed-plugin-path.js";

type ModuleEntry = { original: string; captured: string; sha256: string };
type Reference = {
  importer: string;
  specifier: string;
  kind: "import" | "require";
  target: string;
};
type ModuleGroup = { entry: string; modules: ModuleEntry[]; references: Reference[] };
export type SealedPluginCapturedGroup = {
  paths: ReadonlyMap<string, string>;
  references: readonly Reference[];
};
type SealedModuleGroup = {
  modules: ReadonlyMap<string, string>;
  references: ReadonlyMap<string, string>;
  capturedReferences: ReadonlyMap<string, string>;
};

function referenceKey(importer: string, specifier: string, kind: string): string {
  return JSON.stringify([importer, specifier, kind]);
}

export function getSealedPluginReference(
  group: SealedModuleGroup,
  importer: string,
  specifier: string,
  kind: "import" | "require",
) {
  const key = referenceKey(importer, specifier, kind);
  return group.references.get(key) ?? group.capturedReferences.get(key);
}

/** Rebase verified installer mappings without resolving or opening payload paths. */
export function admitSealedPluginModuleIndex(
  releaseRoot: string,
  sealedTree: string,
  files: ReadonlyMap<string, { sha256: string }>,
  entries: unknown,
): ReadonlyMap<string, SealedModuleGroup> | undefined {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 32) {
    return;
  }
  const index = new Map<string, SealedModuleGroup>();
  for (const group of entries) {
    if (
      !isRecord(group) ||
      !isSealedPluginPath(group.entry) ||
      !Array.isArray(group.modules) ||
      group.modules.length > files.size * 3 ||
      !Array.isArray(group.references) ||
      group.references.length > files.size * 12
    ) {
      return;
    }
    const entry = path.join(releaseRoot, group.entry);
    if (index.has(entry)) {
      return;
    }
    const modules = new Map<string, string>();
    let boundary: string | undefined;
    for (const raw of group.modules) {
      if (
        !isRecord(raw) ||
        !isSealedPluginPath(raw.original) ||
        !isSealedPluginPath(raw.captured)
      ) {
        return;
      }
      const currentBoundary = raw.captured.split("/")[0];
      const file = files.get(raw.captured);
      if (
        !currentBoundary ||
        !/^capture-[1-9]\d*$/u.test(currentBoundary) ||
        (boundary && boundary !== currentBoundary) ||
        !file ||
        file.sha256 !== raw.sha256
      ) {
        return;
      }
      boundary = currentBoundary;
      const original = path.join(releaseRoot, raw.original);
      if (modules.has(original)) {
        return;
      }
      modules.set(original, path.join(sealedTree, raw.captured));
    }
    if (!modules.has(entry)) {
      return;
    }
    const references = new Map<string, string>();
    const capturedReferences = new Map<string, string>();
    for (const raw of group.references) {
      if (
        !isRecord(raw) ||
        !isSealedPluginPath(raw.importer) ||
        !isSealedPluginPath(raw.target) ||
        typeof raw.specifier !== "string" ||
        raw.specifier.length === 0 ||
        raw.specifier.length > 1_024 ||
        (raw.kind !== "import" && raw.kind !== "require")
      ) {
        return;
      }
      const importer = path.join(releaseRoot, raw.importer);
      const capturedImporter = modules.get(importer);
      const target = modules.get(path.join(releaseRoot, raw.target));
      const key = referenceKey(importer, raw.specifier, raw.kind);
      if (!capturedImporter || !target || (references.has(key) && references.get(key) !== target)) {
        return;
      }
      const capturedKey = referenceKey(capturedImporter, raw.specifier, raw.kind);
      if (capturedReferences.has(capturedKey) && capturedReferences.get(capturedKey) !== target) {
        return;
      }
      references.set(key, target);
      capturedReferences.set(capturedKey, target);
    }
    index.set(entry, { modules, references, capturedReferences });
  }
  return index;
}

/** Export plain file facts. Private trees and non-file aliases stay on the checked loader. */
export function createSealedPluginModuleEntries(
  releaseRoot: string,
  sealedTree: string,
  files: ReadonlyMap<string, { sha256: string }>,
  capturedGroups: ReadonlyMap<string, SealedPluginCapturedGroup>,
): ModuleGroup[] {
  return [...capturedGroups].map(([entry, group]) => {
    const modules = [...group.paths]
      .flatMap(([source, target]) => {
        const original = path.relative(releaseRoot, source);
        const captured = path.relative(sealedTree, target);
        const file = files.get(captured);
        return file && isSealedPluginPath(original) && isSealedPluginPath(captured)
          ? [{ original, captured, sha256: file.sha256 }]
          : [];
      })
      .toSorted((left, right) => left.original.localeCompare(right.original, "en"));
    const modulePaths = new Set(modules.map(({ original }) => original));
    const references = group.references.flatMap((reference) => {
      const importer = path.relative(releaseRoot, reference.importer);
      const target = path.relative(releaseRoot, reference.target);
      return modulePaths.has(importer) && modulePaths.has(target)
        ? [{ ...reference, importer, target }]
        : [];
    });
    return { entry: path.relative(releaseRoot, entry), modules, references };
  });
}
