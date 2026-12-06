import type {
  ProtectedDelegatedModelLimitDetails,
  ProtectedDelegatedModelLimits,
} from "@openclaw/gateway-protocol/protected";
import { computeNextRunAtMs } from "../../src/cron/schedule.js";
import type { ProtectedDelegatedModelUsage } from "../../src/state/protected-delegated-model-usage.js";
import { ProtectedError } from "./errors.js";

export class DelegatedModelLimitError extends ProtectedError {
  constructor(readonly details: ProtectedDelegatedModelLimitDetails) {
    super(
      429,
      "delegated_limit_reached",
      "This delegated model reached its usage limit for this turn. Choose another model.",
    );
  }
}

type Scope = Pick<ProtectedDelegatedModelUsage, "provider" | "modelId"> & { profileId: string };
type Totals = Pick<ProtectedDelegatedModelUsage, "uncachedInput" | "output">;
const empty: Readonly<Totals> = { uncachedInput: 0, output: 0 };
const key = ({ profileId, provider, modelId }: Scope) =>
  JSON.stringify([profileId, provider, modelId]);
export const hasDelegatedLimits = (limits: ProtectedDelegatedModelLimits | undefined) =>
  Boolean(limits && (limits.uncachedInput24h !== null || limits.output24h !== null));

export function createDelegatedModelLimits(now = Date.now) {
  const totals = new Map<string, Totals>();
  let resetsAt = 0;
  const advance = () => {
    const current = now();
    if (current >= resetsAt) {
      const next = computeNextRunAtMs(
        { kind: "cron", expr: "0 0 * * *", tz: "America/Los_Angeles" },
        current,
      );
      if (next === undefined || next <= current) {
        throw new Error("The next Pacific midnight could not be calculated.");
      }
      resetsAt = next;
      totals.clear();
    }
    return resetsAt;
  };
  const usage = (scope: Scope): Readonly<Totals> => {
    advance();
    const current = totals.get(key(scope));
    return current ? { ...current } : empty;
  };
  const add = (scope: Scope, delta: Totals) => {
    const id = key(scope);
    const prior = totals.get(id) ?? empty;
    totals.set(id, {
      uncachedInput: prior.uncachedInput + delta.uncachedInput,
      output: prior.output + delta.output,
    });
  };
  const hit = (
    scope: Scope,
    limits: ProtectedDelegatedModelLimits | undefined,
    estimatedInput = 0,
  ): ProtectedDelegatedModelLimitDetails | undefined => {
    if (!limits || !hasDelegatedLimits(limits)) {
      return undefined;
    }
    const midnight = advance();
    const current = totals.get(key(scope)) ?? empty;
    const inputLimit = limits.uncachedInput24h;
    const limit =
      inputLimit !== null &&
      (current.uncachedInput >= inputLimit || current.uncachedInput + estimatedInput > inputLimit)
        ? "uncachedInput24h"
        : limits.output24h !== null && current.output >= limits.output24h
          ? "output24h"
          : undefined;
    if (limit) {
      return {
        provider: scope.provider,
        modelId: scope.modelId,
        limit,
        resetsAt:
          limit === "uncachedInput24h" && inputLimit !== null && estimatedInput > inputLimit
            ? null
            : midnight,
      };
    }
    return undefined;
  };
  return {
    currentWindow: advance,
    seed(rows: ReadonlyArray<Scope & ProtectedDelegatedModelUsage>) {
      const midnight = advance();
      for (const row of rows) {
        if (row.resetsAt === midnight) {
          add(row, row);
        }
      }
    },
    usage,
    record(scope: Scope, delta: Totals): ProtectedDelegatedModelUsage {
      const midnight = advance();
      add(scope, delta);
      return {
        provider: scope.provider,
        modelId: scope.modelId,
        resetsAt: midnight,
        ...delta,
      };
    },
    status(scope: Scope, limits: ProtectedDelegatedModelLimits | undefined) {
      const reached = hit(scope, limits);
      return { limitReached: Boolean(reached), resetsAt: reached?.resetsAt ?? null };
    },
    assertAvailable(
      scope: Scope,
      limits: ProtectedDelegatedModelLimits | undefined,
      estimatedInput?: number,
    ) {
      const reached = hit(scope, limits, estimatedInput);
      if (reached) {
        throw new DelegatedModelLimitError(reached);
      }
    },
  };
}
