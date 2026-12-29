import { writeSync } from "node:fs";

export type ReleaseTimingPhase =
  | "activate-installed"
  | "activate-candidate"
  | "activate-installed-body"
  | "activate-candidate-body"
  | "drain"
  | "remove-previous"
  | "promote-renames"
  | "artifact-recovery"
  | "storage-measurement"
  | "listener-ready"
  | "first-send"
  | "forward"
  | "recover"
  | "resume"
  | "release-check-body";

export function stampReleaseTiming(phase: ReleaseTimingPhase, edge: "start" | "end", ns?: bigint) {
  try {
    writeSync(2, `protected.release-timing ${phase} ${edge} ${ns ?? process.hrtime.bigint()}\n`);
  } catch {
    // A lost receipt sink must not replace an admission result or interrupt a release.
  }
}

export async function timeReleasePhase<T>(phase: ReleaseTimingPhase, run: () => Promise<T>) {
  stampReleaseTiming(phase, "start");
  try {
    return await run();
  } finally {
    stampReleaseTiming(phase, "end");
  }
}

export function forwardReleaseCheckTiming(
  phase: "activate-installed-body" | "activate-candidate-body",
  stderr: string,
) {
  const matches = stderr.matchAll(
    /^protected\.release-timing release-check-body (start|end) ([1-9][0-9]{0,19})$/gmu,
  );
  const start = matches.next().value;
  const end = matches.next().value;
  if (
    start?.[1] !== "start" ||
    end?.[1] !== "end" ||
    !start[2] ||
    !end[2] ||
    !matches.next().done
  ) {
    return;
  }
  const startNs = BigInt(start[2]);
  const endNs = BigInt(end[2]);
  if (startNs >= endNs || endNs > 2n ** 64n - 1n) {
    return;
  }
  stampReleaseTiming(phase, "start", startNs);
  stampReleaseTiming(phase, "end", endNs);
}
