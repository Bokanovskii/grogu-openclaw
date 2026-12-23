import { isRecord } from "@openclaw/normalization-core/record-coerce";

const archivedTools = [
  "temporary_file_read",
  "temporary_file_write",
  "temporary_file_edit",
  "script_input",
  "script_execute",
  "script_status",
  "script_output",
  "script_stop",
  "script_publish",
] as const;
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
    const known = new Set(names.slice(0, archivedTools.length));
    return archivedTools.filter((name) => known.has(name)).toSorted();
  };
  return {
    offered: value.offered === null ? null : pick(value.offered),
    called: pick(value.called),
    workerOutcome: outcome,
  };
}
