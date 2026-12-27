// Plugin browser views have a separate jsdom test owner.
import type { ViteUserConfig } from "vitest/config";
import { nonBrowserTestBasenamePattern } from "./vitest.include-patterns.ts";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { jsdomOptimizedDeps } from "./vitest.shared.config.ts";

// Explicit nameable return type: inference reaches vite-internal names (TS4058/TS4082).
export function createUiVitestConfig(env?: Record<string, string | undefined>): ViteUserConfig {
  return createScopedVitestConfig([`extensions/*/browser/**/${nonBrowserTestBasenamePattern}`], {
    deps: jsdomOptimizedDeps,
    environment: "jsdom",
    env,
    exclude: ["extensions/*/browser/**/*.e2e.test.ts"],
    excludeUnitFastTests: false,
    includeOpenClawRuntimeSetup: false,
    intersectIncludeFile: true,
    isolate: false,
    name: "ui",
    useNonIsolatedRunner: true,
  });
}

export default createUiVitestConfig();
