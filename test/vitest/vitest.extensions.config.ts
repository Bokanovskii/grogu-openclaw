// Vitest extensions config wires the extensions test shard.
import { BUNDLED_PLUGIN_TEST_GLOB } from "./vitest.bundled-plugin-paths.ts";
import { acpxExtensionTestRoots } from "./vitest.extension-acpx-paths.mjs";
import { activeMemoryExtensionTestRoots } from "./vitest.extension-active-memory-paths.mjs";
import { browserExtensionTestRoots } from "./vitest.extension-browser-paths.mjs";
import { codexExtensionTestRoots } from "./vitest.extension-codex-paths.mjs";
import {
  databaseWorkerExtensionTestFiles,
  databaseWorkerExtensionTestRoots,
} from "./vitest.extension-database-workers-paths.mjs";
import { diffsExtensionTestRoots } from "./vitest.extension-diffs-paths.mjs";
import { mediaExtensionTestRoots } from "./vitest.extension-media-paths.mjs";
import { memoryExtensionTestRoots } from "./vitest.extension-memory-paths.mjs";
import { miscExtensionTestRoots } from "./vitest.extension-misc-paths.mjs";
import {
  providerExtensionTestRoots,
  providerOpenAiExtensionTestRoots,
} from "./vitest.extension-provider-paths.mjs";
import { qaExtensionTestRoots } from "./vitest.extension-qa-paths.mjs";
import { voiceCallExtensionTestRoots } from "./vitest.extension-voice-call-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { pluginControlUiPathGlob } from "./vitest.ui-paths.mjs";

export const extensionCatchAllExcludedTestRoots = [
  activeMemoryExtensionTestRoots,
  acpxExtensionTestRoots,
  browserExtensionTestRoots,
  codexExtensionTestRoots,
  diffsExtensionTestRoots,
  mediaExtensionTestRoots,
  memoryExtensionTestRoots,
  miscExtensionTestRoots,
  providerOpenAiExtensionTestRoots,
  providerExtensionTestRoots,
  qaExtensionTestRoots,
  databaseWorkerExtensionTestRoots,
  voiceCallExtensionTestRoots,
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
