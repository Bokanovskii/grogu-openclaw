import { AsyncResource } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const tag = "[protected-owner-route-counts]";
const rules = [
  "sdk",
  "private-host-route",
  "delegated-account",
  "configured-fallback",
  "specialist",
  "extended-context-attachments",
  "unsupported-context",
  "unsupported-attachment",
  "saved-image-unavailable",
  "prompt-limit",
  "worker-unavailable",
  "worker-broker-missing",
  "worker-documents-not-ready",
  "worker-scheduled-not-ready",
  "scheduled-bindings-missing",
  "managed-member-research-embedded",
  "unsupported-model",
  "unsupported-turn",
] as const;
export type OwnerRouteRule = (typeof rules)[number];
type Counts = Map<string, Map<OwnerRouteRule, number>>;

function addCount(days: Counts, day: string, rule: OwnerRouteRule, count: number) {
  let totals = days.get(day);
  if (!totals) {
    totals = new Map();
    days.set(day, totals);
  }
  totals.set(rule, (totals.get(rule) ?? 0) + count);
}

function rows(days: Counts) {
  return Array.from(days, ([day, totals]) => ({ day, counts: Object.fromEntries(totals) }));
}

export function createOwnerRouteCounts() {
  const days: Counts = new Map();
  let pending: ReturnType<typeof setTimeout> | undefined;

  // Keep owner aggregates in the runtime log scope, even when a private turn starts the batch.
  const flush = AsyncResource.bind(() => {
    clearTimeout(pending);
    pending = undefined;
    for (const batch of rows(days)) {
      console.info(tag, JSON.stringify(batch));
    }
    days.clear();
  });

  return {
    record(rule: OwnerRouteRule) {
      addCount(days, new Date().toISOString().slice(0, 10), rule, 1);
      pending ??= setTimeout(flush, 5 * 60_000).unref();
    },
    flush,
  };
}

export function aggregateOwnerRouteCounts(lines: readonly string[]) {
  const prefix = `${tag} `;
  const days: Counts = new Map();
  for (const line of lines) {
    if (!line.startsWith(prefix)) {
      continue;
    }
    let batch: unknown;
    try {
      batch = JSON.parse(line.slice(prefix.length));
    } catch (error) {
      if (error instanceof SyntaxError) {
        continue;
      }
      throw error;
    }
    if (
      !isRecord(batch) ||
      typeof batch.day !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(batch.day) ||
      !isRecord(batch.counts)
    ) {
      continue;
    }
    for (const rule of rules) {
      const count = batch.counts[rule];
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
        addCount(days, batch.day, rule, count);
      }
    }
  }
  return rows(days);
}
