// Vitest extensions config wires the extensions test shard.
import { BUNDLED_PLUGIN_TEST_GLOB } from "./vitest.bundled-plugin-paths.ts";
import {
  databaseWorkerExtensionTestFiles,
  databaseWorkerExtensionTestRoots,
} from "./vitest.extension-database-workers-paths.mjs";
import { miscExtensionTestRoots } from "./vitest.extension-misc-paths.mjs";
import { providerExtensionTestRoots } from "./vitest.extension-provider-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { pluginControlUiPathGlob } from "./vitest.ui-paths.mjs";

export const extensionCatchAllExcludedTestRoots = [
  miscExtensionTestRoots,
  providerExtensionTestRoots,
  databaseWorkerExtensionTestRoots,
].flat();

export function createExtensionsVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createScopedVitestConfig([BUNDLED_PLUGIN_TEST_GLOB], {
    dir: "extensions",
    env,
    name: "extensions",
    passWithNoTests: true,
    setupFiles: ["test/setup.extensions.ts"],
    // Some bundled plugins still run on the channel surface; keep those roots
    // out of the shared extensions lane.
    exclude: [
      pluginControlUiPathGlob,
      ...databaseWorkerExtensionTestFiles,
      ...extensionCatchAllExcludedTestRoots.map(
        (root) => `${root.replace(/^extensions\//u, "")}/**`,
      ),
    ],
  });
}

export default createExtensionsVitestConfig();
