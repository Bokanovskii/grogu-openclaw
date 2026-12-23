function stats(samples) {
  samples.sort(([, a], [, b]) => a - b);
  const n = samples.length;
  return {
    p95Ms: n ? samples[Math.ceil(n * 0.95) - 1][1] : null,
    maxMs: n ? samples.at(-1)[1] : null,
    overOneSecond: samples.filter(([, ms]) => ms > 1000).map(([runId, ms]) => ({ runId, ms })),
  };
}

export function summarizeSendCompaction(runById, { measured, unsettled, timed }) {
  const timingIds = new Set(timed);
  const unsettledIds = new Set(unsettled);
  const samples = [];
  const background = new Map();
  let timedSends = 0;
  let missingTimingSends = 0;
  let sendsWithoutCompactionEvent = 0;
  let unsettledInteractive = 0;
  for (const [id, feature] of runById) {
    if (feature !== "chat") {
      // Automation and Research runs compact too; report them per feature, apart from Sends.
      if (!timingIds.has(id)) {
        continue;
      }
      const entry = background.get(feature) ?? { timedRuns: 0, unsettledRuns: 0, samples: [] };
      background.set(feature, entry);
      entry.timedRuns++;
      if (Object.hasOwn(measured, id)) {
        entry.samples.push([id, measured[id]]);
      } else if (unsettledIds.has(id)) {
        entry.unsettledRuns++;
      }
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
  return {
    timedSends,
    missingTimingSends,
    sendsWithoutCompactionEvent,
    completedMeasuredSends: samples.length,
    unsettledInteractive,
    unmatchedTimingRows: timingIds.difference(new Set(runById.keys())).size,
    unmatchedMeasurements: Object.keys(measured).filter((id) => !runById.has(id)).length,
    ...stats(samples),
    background: Object.fromEntries(
      [...background]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([feature, { timedRuns, unsettledRuns, samples: runs }]) => [
          feature,
          { timedRuns, measuredRuns: runs.length, unsettledRuns, ...stats(runs) },
        ]),
    ),
  };
}
