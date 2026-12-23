import path from "node:path";
import { createProtectedPreparedRelease } from "./prepared-release.js";

async function main() {
  const home = process.env.HOME;
  if (!home || !path.isAbsolute(home) || process.getuid?.() === 0) {
    throw new Error("Prepared releases require the isolated service account.");
  }
  const args = process.argv.slice(2);
  const [action, kind, sourceCommit, sha256, ...extra] = args;
  if (action === "entry-pin-check" && args.length === 1) {
    return;
  }
  const release = createProtectedPreparedRelease(home);
  if (action === "legacy-check" || action === "legacy-forward") {
    const [, failedSource, failedSha256, predecessor, nextSource, nextSha256, ...rest] = args;
    if (
      !failedSource ||
      !failedSha256 ||
      !predecessor ||
      rest.length ||
      (action === "legacy-check" ? args.length !== 4 : !nextSource || !nextSha256)
    ) {
      throw new Error("Unknown prepared release operation.");
    }
    if (action === "legacy-check") {
      await release.legacyCheck(failedSource, failedSha256, predecessor);
    } else if (nextSource && nextSha256) {
      await release.legacyForward(
        failedSource,
        failedSha256,
        predecessor,
        nextSource,
        nextSha256,
        process.stdin,
      );
    }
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
  if (action === "resume-check" || action === "resume" || action === "resume-settle") {
    // The exact generation is only the full source commit and transport SHA256.
    const [, resumeSource, resumeSha256, ...resumeExtra] = args;
    if (!resumeSource || !resumeSha256 || resumeExtra.length) {
      throw new Error("Unknown prepared release operation.");
    }
    if (action === "resume-check") {
      await release.resumeCheck(resumeSource, resumeSha256);
    } else if (action === "resume") {
      await release.resume(resumeSource, resumeSha256);
    } else {
      await release.resumeSettle(resumeSource, resumeSha256);
    }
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
