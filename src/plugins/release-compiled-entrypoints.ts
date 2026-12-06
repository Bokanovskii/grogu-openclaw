import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type Entrypoint = Readonly<{
  pluginId: string;
  source: string;
  load: () => unknown;
}>;

const admitted = resolveGlobalSingleton(
  Symbol.for("openclaw.releaseCompiledPluginEntrypoints"),
  () => new AsyncLocalStorage<ReadonlyMap<string, Entrypoint>>(),
);

/** Only an owning release composition root may provide pre-admitted entrypoints. */
export function withReleaseCompiledPluginEntrypoints<T>(
  entries: readonly Entrypoint[],
  run: () => T,
): T {
  return admitted.run(new Map(entries.map((entry) => [entry.source, entry])), run);
}

export function getReleaseCompiledPluginEntrypoint(
  pluginId: string,
  source: string,
): Entrypoint | undefined {
  const entry = admitted.getStore()?.get(source);
  return entry?.pluginId === pluginId ? entry : undefined;
}
