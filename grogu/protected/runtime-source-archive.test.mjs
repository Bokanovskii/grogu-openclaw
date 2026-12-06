import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";

test("the release preload preserves native module paths and falls back to tsx", async (t) => {
  const dirs = createTempDirTracker();
  t.after(() => dirs.cleanup());
  for (const mode of [
    "compiled",
    "corrupt",
    "changed-source",
    "missing",
    "other-release",
    "release-check",
    "other-maintenance",
  ]) {
    await t.test(mode, async () => {
      const root = dirs.make("protected-runtime-archive-");
      const commit = "a".repeat(40);
      const archive = path.join(root, "dist", "protected-runtime-source");
      const main = "grogu/protected/main.ts";
      const dep = "grogu/protected/dep.ts";
      const maintenance = mode === "release-check" || mode === "other-maintenance";
      const entry = path.join(root, maintenance ? "grogu/protected/maintain.ts" : main);
      const args = maintenance
        ? [mode === "release-check" ? "release-check" : "candidate-check"]
        : [];
      const preload = path.join(root, "scripts", "tsx.mjs");
      const inputs = {
        "package.json": '{"type":"module"}',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "tsconfig.json": "{}",
      };
      const source = {
        [main]:
          'import {value} from "./dep.js"; console.log(JSON.stringify({ value, url: import.meta.url }));',
        [dep]: 'export const value: string = "source";',
      };
      await Promise.all(
        [archive, path.join(root, "scripts"), path.join(root, "grogu", "protected")].map((dir) =>
          mkdir(dir, { recursive: true }),
        ),
      );
      await Promise.all([
        copyFile(new URL("../../scripts/tsx.mjs", import.meta.url), preload),
        symlink(
          fileURLToPath(new URL("../../scripts/lib", import.meta.url)),
          path.join(root, "scripts/lib"),
        ),
        copyFile(
          new URL("./runtime-source-archive.mjs", import.meta.url),
          path.join(root, "grogu/protected/runtime-source-archive.mjs"),
        ),
        ...Object.entries(inputs).map(([file, text]) => writeFile(path.join(root, file), text)),
        writeFile(
          path.join(root, "grogu-release.json"),
          JSON.stringify({ kind: "backend", sourceCommit: commit }),
        ),
        writeFile(entry, source[main]),
        writeFile(
          path.join(root, dep),
          mode === "changed-source"
            ? 'export const value: string = "updated source";'
            : source[dep],
        ),
      ]);
      if (mode !== "missing") {
        const compiled = {
          [main]: source[main],
          [dep]: 'export const value = "compiled";',
        };
        const files = {};
        const chunks = [];
        let bytes = 0;
        for (const [file, code] of Object.entries(compiled)) {
          const compressed = deflateRawSync(code);
          files[file] = [
            bytes,
            compressed.length,
            createHash("sha256").update(compressed).digest("hex"),
            createHash("sha256").update(source[file]).digest("hex"),
          ];
          if (mode === "corrupt" && file === dep) {
            compressed[0] ^= 0xff;
          }
          chunks.push(compressed);
          bytes += compressed.length;
        }
        await Promise.all([
          writeFile(path.join(archive, "source.bin"), Buffer.concat(chunks)),
          writeFile(
            path.join(archive, "manifest.json"),
            JSON.stringify({
              version: 1,
              sourceCommit: mode === "other-release" ? "b".repeat(40) : commit,
              nodeVersion: process.versions.node,
              platform: process.platform,
              arch: process.arch,
              bytes,
              inputs: Object.fromEntries(
                Object.entries(inputs).map(([file, text]) => [
                  file,
                  createHash("sha256").update(text).digest("hex"),
                ]),
              ),
              files,
            }),
          ),
        ]);
      }
      const result = spawnSync(process.execPath, ["--import", preload, entry, ...args], {
        cwd: root,
        env: { ...process.env, OPENCLAW_PROTECTED_RELEASE_ENTRY: maintenance ? "" : "1" },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      if (mode === "corrupt" || mode === "changed-source") {
        assert.match(result.stderr, /using tsx for affected modules/u);
      }
      const observed = JSON.parse(result.stdout);
      assert.equal(fileURLToPath(observed.url), entry);
      assert.equal(
        observed.value,
        mode === "compiled" || mode === "release-check"
          ? "compiled"
          : mode === "changed-source"
            ? "updated source"
            : "source",
      );
    });
  }
});
