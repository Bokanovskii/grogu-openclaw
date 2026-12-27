import { readdir } from "node:fs/promises";
import path from "node:path";

export async function assertWorkflowIsolation(root: string) {
  for (const entry of await readdir(path.join(root, ".github/workflows"), {
    withFileTypes: true,
  })) {
    if (/\.(yml|yaml)$/.test(entry.name) && (!entry.isFile() || entry.name !== "grogu-ci.yml")) {
      throw new Error(`Inherited workflow must remain quarantined: ${entry.name}`);
    }
  }
}
