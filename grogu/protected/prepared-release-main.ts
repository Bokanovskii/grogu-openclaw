import path from "node:path";
import { createProtectedPreparedRelease } from "./prepared-release.js";

async function main() {
  const home = process.env.HOME;
  if (!home || !path.isAbsolute(home) || process.getuid?.() === 0) {
    throw new Error("Prepared releases require the isolated service account.");
  }
  const args = process.argv.slice(2);
  const [action, kind, sourceCommit, sha256, ...extra] = args;
  if (
    action === "entry-pin-check" &&
    (args.length === 1 || (args.length === 2 && kind === "paired-release-v1"))
  ) {
    return;
  }
  const release = createProtectedPreparedRelease(home);
  if (action === "paired-preparation-clean" && args.length === 1) {
    await release.assertPairedPreparationClean();
    return;
  }
  if (action === "forward") {
    const [, failedSource, failedSha256, nextSource, nextSha256, ...rest] = args;
    if (!failedSource || !failedSha256 || !nextSource || !nextSha256 || rest.length) {
      throw new Error("Unknown prepared release operation.");
    }
    await release.forward(failedSource, failedSha256, nextSource, nextSha256, process.stdin);
    return;
  }
  if (
    action === "activate-paired" ||
    action === "resume-check" ||
    action === "resume-paired" ||
    action === "resume" ||
    action === "resume-settle"
  ) {
    // The exact generation is only the full source commit and transport SHA256.
    const [, resumeSource, resumeSha256, ...resumeExtra] = args;
    if (!resumeSource || !resumeSha256 || resumeExtra.length) {
      throw new Error("Unknown prepared release operation.");
    }
    if (action === "activate-paired") {
      await release.activatePaired(resumeSource, resumeSha256);
    } else if (action === "resume-check") {
      await release.resumeCheck(resumeSource, resumeSha256);
    } else if (action === "resume") {
      await release.resume(resumeSource, resumeSha256);
    } else if (action === "resume-paired") {
      await release.resumePaired(resumeSource, resumeSha256);
    } else {
      await release.resumeSettle(resumeSource, resumeSha256);
    }
    return;
  }
  if (
    action === "prepare-host-only" &&
    kind === "backend" &&
    sourceCommit &&
    sha256 &&
    extra.length === 1 &&
    extra[0]
  ) {
    const installedGuestPins: unknown = JSON.parse(extra[0]);
    await release.prepare(kind, sourceCommit, sha256, process.stdin, { installedGuestPins });
    return;
  }
  if (
    ((action === "prepare" && (kind === "backend" || kind === "frontend")) ||
      (action === "prepare-checked" && kind === "backend")) &&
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
