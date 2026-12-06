import { writeSync } from "node:fs";

export type ReleaseTimingPhase =
  | "activate-installed"
  | "activate-candidate"
  | "legacy-forward"
  | "recover"
  | "resume"
  | "release-check-body";

export function stampReleaseTiming(phase: ReleaseTimingPhase, edge: "start" | "end") {
  try {
    writeSync(2, `protected.release-timing ${phase} ${edge} ${process.hrtime.bigint()}\n`);
  } catch {
    // A lost receipt sink must not replace an admission result or interrupt a release.
  }
}
