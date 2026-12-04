import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";

type ScriptTool = (typeof SCRIPT_TOOL_NAMES)[number];
const workerOutcomes = [
  "not-observed",
  "tool-rejected",
  "tool-error",
  "queued",
  "running",
  "exited",
  "nonzero-exit",
  "failed",
  "cancelled",
  "unknown",
] as const;
type WorkerOutcome = (typeof workerOutcomes)[number];

export function createScriptTurnEvidence() {
  const offered = new Set<ScriptTool>();
  const called = new Set<ScriptTool>();
  let observed = false;
  let workerOutcome: WorkerOutcome = "not-observed";
  return {
    offered(names: readonly string[]) {
      observed = true;
      for (const name of SCRIPT_TOOL_NAMES) {
        if (names.includes(name)) {
          offered.add(name);
        }
      }
    },
    tool(event: Record<string, unknown>) {
      const name = SCRIPT_TOOL_NAMES.find((tool) => tool === event.name);
      if (!name || event.phase !== "result") {
        return;
      }
      if (event.executionStarted !== true) {
        if (event.executionStarted === false && workerOutcome === "not-observed") {
          workerOutcome = "tool-rejected";
        }
        return;
      }
      called.add(name);
      if (event.isError === true) {
        if (workerOutcome === "not-observed" || workerOutcome === "tool-rejected") {
          workerOutcome = "tool-error";
        }
        return;
      }
      if (
        (name === "script_execute" || name === "script_status" || name === "script_stop") &&
        isRecord(event.result) &&
        isRecord(event.result.details)
      ) {
        const { state, exitCode } = event.result.details;
        if (state === "exited" && typeof exitCode === "number" && exitCode !== 0) {
          workerOutcome = "nonzero-exit";
        } else {
          workerOutcome = workerOutcomes.find((code) => code === state) ?? workerOutcome;
        }
      }
    },
    report() {
      return observed || workerOutcome !== "not-observed" || called.size
        ? {
            offered: observed ? [...offered].toSorted() : null,
            called: [...called].toSorted(),
            workerOutcome,
          }
        : undefined;
    },
  };
}

export function readScriptTurnEvidence(value: unknown) {
  if (
    !isRecord(value) ||
    !Array.isArray(value.called) ||
    (value.offered !== null && !Array.isArray(value.offered))
  ) {
    return undefined;
  }
  const outcome = workerOutcomes.find((code) => code === value.workerOutcome);
  if (!outcome) {
    return undefined;
  }
  const pick = (names: unknown[]) => {
    const known = new Set(names.slice(0, SCRIPT_TOOL_NAMES.length));
    return SCRIPT_TOOL_NAMES.filter((name) => known.has(name)).toSorted();
  };
  return {
    offered: value.offered === null ? null : pick(value.offered),
    called: pick(value.called),
    workerOutcome: outcome,
  };
}
