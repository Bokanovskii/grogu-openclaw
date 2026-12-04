import { isBuiltin, type ResolveHook } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { admitSealedPluginModuleIndex } from "./sealed-plugin-module-index.js";
import { getSealedPluginReference } from "./sealed-plugin-module-index.js";

type Index = NonNullable<ReturnType<typeof admitSealedPluginModuleIndex>>;

/** Match only this plugin's captured parent URLs and the actual Node resolution condition. */
export function createSealedPluginResolver(index: Index, entry: string): ResolveHook | undefined {
  const group = index.get(entry);
  if (!group) {
    return;
  }
  const parents = new Set(group.modules.values());
  return (specifier, context, nextResolve) => {
    const url = context.parentURL ? URL.parse(context.parentURL) : undefined;
    if (!url || url.protocol !== "file:" || isBuiltin(specifier)) {
      return nextResolve(specifier, context);
    }
    const parent = fileURLToPath(url);
    if (!parents.has(parent)) {
      return nextResolve(specifier, context);
    }
    const requireMode = context.conditions.some((condition) => condition === "require");
    const target = getSealedPluginReference(
      group,
      parent,
      specifier,
      requireMode ? "require" : "import",
    );
    if (!target) {
      // Never resolve an unrecorded import against mutable installed files.
      throw new Error("The sealed plugin dependency was not admitted.");
    }
    return nextResolve(pathToFileURL(target).href, context);
  };
}
