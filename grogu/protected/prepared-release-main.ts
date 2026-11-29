import path from "node:path";
import { createProtectedPreparedRelease } from "./prepared-release.js";

async function main() {
  const home = process.env.HOME;
  if (!home || !path.isAbsolute(home) || process.getuid?.() === 0) {
    throw new Error("Prepared releases require the isolated service account.");
  }
  const [action, kind, sourceCommit, sha256, ...extra] = process.argv.slice(2);
  const release = createProtectedPreparedRelease(home);
  if (
    action === "prepare" &&
    (kind === "backend" || kind === "frontend") &&
    sourceCommit &&
    sha256 &&
    !extra.length
  ) {
    await release.prepare(kind, sourceCommit, sha256, process.stdin);
    return;
  }
  if (
    kind !== undefined ||
    !action ||
    !["begin", "drain", "activate", "recover", "ready"].includes(action)
  ) {
    throw new Error("Unknown prepared release operation.");
  }
  if (action === "begin") {
    await release.begin();
  }
  if (action === "drain") {
    await release.drain();
  }
  if (action === "activate") {
    await release.activate();
  }
  if (action === "recover") {
    await release.recover();
  }
  if (action === "ready") {
    await release.ready();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Prepared release failed."}\n`);
  process.exitCode = 1;
});
