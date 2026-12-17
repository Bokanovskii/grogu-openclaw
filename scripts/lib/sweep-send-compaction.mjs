export function summarizeSendCompaction(runById, { measured, unsettled, timed }) {
  const timingIds = new Set(timed);
  const unsettledIds = new Set(unsettled);
  const samples = [];
  let timedSends = 0;
  let missingTimingSends = 0;
  let sendsWithoutCompactionEvent = 0;
  let unsettledInteractive = 0;
  for (const [id, feature] of runById) {
    if (feature !== "chat") {
      continue;
    }
    if (!timingIds.has(id)) {
      missingTimingSends++;
      continue;
    }
    timedSends++;
    if (Object.hasOwn(measured, id)) {
      samples.push([id, measured[id]]);
    } else if (unsettledIds.has(id)) {
      unsettledInteractive++;
    } else {
      sendsWithoutCompactionEvent++;
    }
  }
  samples.sort(([, a], [, b]) => a - b);
  const n = samples.length;
  return {
    timedSends,
    missingTimingSends,
    sendsWithoutCompactionEvent,
    completedMeasuredSends: n,
    unsettledInteractive,
    unmatchedTimingRows: timingIds.difference(new Set(runById.keys())).size,
    unmatchedMeasurements: Object.keys(measured).filter((id) => !runById.has(id)).length,
    p95Ms: n ? samples[Math.ceil(n * 0.95) - 1][1] : null,
    maxMs: n ? samples.at(-1)[1] : null,
    overOneSecond: samples.filter(([, ms]) => ms > 1000).map(([runId, ms]) => ({ runId, ms })),
  };
}
