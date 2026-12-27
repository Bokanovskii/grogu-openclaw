import { fileURLToPath } from "node:url";
import type { UserConfig } from "tsdown";
import { memoryCpuProcessEntrypoints } from "../../extensions/memory-core/src/memory/manager-cpu-entrypoints.ts";
import {
  TSDOWN_PACKAGE_CONFIG_GROUP,
  TSDOWN_UNIFIED_CONFIG_GROUP,
} from "../../scripts/lib/tsdown-config-groups.mts";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.ts";
import ai from "../../tsdown.ai.config.ts";
import configs from "../../tsdown.config.ts";

const hostEntries = new Set([
  "grogu-maint",
  "model-request-telemetry-store.worker",
  ...[
    ...Object.values(runtimeProcessEntrypoints),
    ...Object.values(memoryCpuProcessEntrypoints),
  ].map(({ distWorkerPath }) => distWorkerPath.slice(0, -".js".length)),
]);

const cwd = fileURLToPath(new URL("../..", import.meta.url));
const runtime: UserConfig[] = [{ ...ai, dts: false, cwd }];
for (const config of configs) {
  if (config.name === TSDOWN_PACKAGE_CONFIG_GROUP) {
    runtime.push({ ...config, dts: false, cwd });
    continue;
  }
  if (
    config.name !== TSDOWN_UNIFIED_CONFIG_GROUP ||
    !config.entry ||
    typeof config.entry === "string" ||
    Array.isArray(config.entry)
  ) {
    continue;
  }
  const entry = Object.fromEntries(
    Object.entries(config.entry).filter(
      ([name]) => hostEntries.delete(name) || name.startsWith("plugin-sdk/"),
    ),
  );
  if (Object.keys(entry).length) {
    runtime.push({ ...config, entry, cwd });
  }
}
if (hostEntries.size) {
  throw new Error(`Missing Alcove host build entries: ${[...hostEntries].join(", ")}`);
}

export default runtime;
