// SubCLI descriptor tests cover metadata for registered nested command groups.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

describe("sub-cli descriptors", () => {
  it("cold-imports without an ESM initialization cycle", async () => {
    await expect(
      execFileAsync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          "await import('./src/cli/program/subcli-descriptors.ts')",
        ],
        { cwd: process.cwd(), timeout: 30_000 },
      ),
    ).resolves.toMatchObject({ stderr: "" });
  });
});
