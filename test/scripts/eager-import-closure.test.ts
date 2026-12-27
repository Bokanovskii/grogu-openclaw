import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { collectRuntimeImportClosure } from "../../scripts/lib/runtime-import-closure.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
it("keeps packaged scripts closed over runtime imports", () => {
  const files: string[] = JSON.parse(readFileSync("package.json", "utf8")).files;
  const scripts = files.filter(
    (file) => file.startsWith("scripts/") && !/\.d\.[cm]?ts$/.test(file),
  );
  const closure = collectRuntimeImportClosure(process.cwd(), scripts, {
    includeDynamicImports: true,
  });
  expect(
    closure.filter((file) => !files.includes(file)),
    "Package lifecycle scripts must ship their guarded imports and transitive dependencies.",
  ).toEqual([]);
});

it("captures lazy platform modules and their runtime dependencies without loading them", () => {
  const directory = tempDirs.make("openclaw-runtime-import-closure-");
  writeFileSync(
    join(directory, "entry.mts"),
    'export const load = () => import("./platform.mts");',
  );
  writeFileSync(
    join(directory, "platform.mts"),
    'import "./native.js"; throw new Error("must not load");',
  );
  writeFileSync(join(directory, "native.ts"), 'import type { Missing } from "./erased.ts";');
  const entry = relative(process.cwd(), join(directory, "entry.mts")).replaceAll("\\", "/");
  expect(collectRuntimeImportClosure(process.cwd(), [entry])).toEqual([entry]);
  expect(
    collectRuntimeImportClosure(process.cwd(), [entry], { includeDynamicImports: true }),
  ).toEqual(
    ["entry.mts", "platform.mts", "native.ts"]
      .map((file) => relative(process.cwd(), join(directory, file)).replaceAll("\\", "/"))
      .toSorted(),
  );
});

it("resolves runtime aliases and import/require conditions without following declarations", () => {
  const root = tempDirs.make("openclaw-runtime-resolution-");
  mkdirSync(join(root, "src"));
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        verbatimModuleSyntax: true,
        paths: { "@fixture/*": ["./src/*.ts"] },
      },
    }),
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      type: "module",
      imports: { "#branch": { import: "./import.ts", require: "./require.ts" } },
    }),
  );
  for (const [file, source] of Object.entries({
    "entry.ts":
      'import "@fixture/alias"; import "./native.js"; import "./common.cts"; require("#branch");',
    "common.cts": 'export const load = () => import("#branch");',
    launch: "#!/bin/sh\nexit 0\n",
    "src/alias.ts": 'import type { Missing } from "./erased.js";',
    "native.js": 'import "./native-dependency.js";',
    "native.d.ts": 'export * from "./declaration-only.js";',
    "native-dependency.ts": "export const native = true;",
    "import.ts": "export const imported = true;",
    "require.ts": "export const required = true;",
  })) {
    writeFileSync(join(root, file), source);
  }

  expect(
    collectRuntimeImportClosure(root, ["entry.ts", "launch"], { includeDynamicImports: true }),
  ).toEqual([
    "common.cts",
    "entry.ts",
    "import.ts",
    "launch",
    "native-dependency.ts",
    "native.js",
    "require.ts",
    "src/alias.ts",
  ]);
  expect(collectRuntimeImportClosure(root, ["launch"])).toEqual(["launch"]);
  writeFileSync(join(root, "native.js"), 'import "./missing.js";');
  expect(() => collectRuntimeImportClosure(root, ["entry.ts"])).toThrow(
    "native.js: unresolved ./missing.js",
  );
});

it.each([
  {
    name: "native update authority",
    entrypoints: [
      "src/cli/update-cli/update-command-executor.ts",
      "src/cli/update-cli/update-command-retained-service.ts",
      "src/cli/daemon-cli/update-executor.ts",
      "src/daemon/exec-file.ts",
    ],
    deferredOwners: [
      "src/cli/update-cli/update-command-recovery.ts",
      "src/cli/update-cli/update-command-result.ts",
      "src/infra/update-managed-service-handoff.ts",
    ],
  },
  {
    name: "migrated finalization",
    entrypoints: ["src/infra/update-migrated-finalize.worker.ts"],
    deferredOwners: ["src/cli/daemon-cli.ts", "src/cli/daemon-cli/register.ts"],
  },
])("keeps $name free of eager validation imports", ({ entrypoints, deferredOwners }) => {
  const closure = collectRuntimeImportClosure(process.cwd(), entrypoints);
  expect(closure.filter((file) => deferredOwners.includes(file))).toEqual([]);
});
