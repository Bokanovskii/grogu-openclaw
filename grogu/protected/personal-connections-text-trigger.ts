const minuteMs = 60_000;
export const personalConnectionsTextPollMs = minuteMs;
const quietWindowMs = 10 * minuteMs;
const maximumWaitMs = 30 * minuteMs;
const countWindowMs = 60 * minuteMs;

type Batch = { since: number; first: number; last: number; incoming: number };

export function createPersonalConnectionsTextTrigger() {
  let lastStart = 0;
  let since = 0;
  let until = 0;
  let count = 0;
  let batch: Batch | undefined;

  return {
    started(at: number) {
      if (at <= lastStart) {
        return undefined;
      }
      lastStart = at;
      since = until = lastStart;
      count = 0;
      const covered =
        batch && batch.first <= at
          ? { incoming: batch.incoming, waitMs: at - batch.first }
          : undefined;
      batch = undefined;
      return covered;
    },
    async observe(now: number, read: (since: number, until: number) => Promise<number | null>) {
      const from = until === lastStart ? Math.max(lastStart, now - maximumWaitMs) : since;
      // Keep the lower bound fixed while comparing totals. Roll it forward only
      // after one window, without leaving a gap in the sampled range.
      const lower = until - from >= countWindowMs ? until : from;
      const startedBeforeRead = lastStart;
      if (now <= Math.max(lower, until)) {
        return 0;
      }
      const incoming = await read(lower, now);
      if (incoming === null || lastStart !== startedBeforeRead) {
        return 0;
      }
      const added = Math.max(0, incoming - (lower === since ? count : 0));
      since = lower;
      until = now;
      count = incoming;
      if (added) {
        batch = batch
          ? { ...batch, last: now, incoming: batch.incoming + added }
          : { since: lower, first: now, last: now, incoming: added };
      }
      return added;
    },
    pending(now: number) {
      if (!batch) {
        return undefined;
      }
      return {
        since: batch.since,
        incoming: batch.incoming,
        waitMs: now - batch.first,
        due: now >= Math.min(batch.last + quietWindowMs, batch.first + maximumWaitMs),
      };
    },
  };
}
