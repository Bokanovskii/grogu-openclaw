import { createScopedVitestConfig } from "../../../test/vitest/vitest.scoped-config.js";

export default createScopedVitestConfig(
  [
    "grogu/plugins/research-topics/member-storage.test.ts",
    "grogu/plugins/research-topics/sqlite-runtime.test.ts",
  ],
  {
    name: "research-member-storage",
    // The host broker owns native SQLite workers from the application main thread.
    pool: "forks",
    isolate: true,
    passWithNoTests: false,
  },
);
