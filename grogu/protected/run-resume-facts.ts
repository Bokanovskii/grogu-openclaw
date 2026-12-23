import { isReadOnlyTool } from "../member-runtime/copilot-checkpoint.mjs";
import { hostResultPostOperationId } from "../plugins/research-topics/member-publication.schema.js";
import type { ResearchPublication } from "../plugins/research-topics/schema.js";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
} from "./automations-chat/contract.js";
import type { SdkJournalToolCall } from "./sdk-journal-projection.js";

// Run-local tools stage into the run record, which a resume restores from its checkpoint.
const runLocalTools = new Set([
  "automation_state",
  NOTIFICATION_DECISION_TOOL_NAME,
  NEXT_CHECK_TOOL_NAME,
  AUTOMATION_COMPLETE_TOOL_NAME,
]);
// Each of these bumps every named topic's revision when it commits; see records.ts bump().
const revisionedResearchActions = new Set([
  "update",
  "merge",
  "forget",
  "record_check",
  "complete",
  "reopen",
]);
const unknown = "result unknown; check before repeating";
const notApplied = "did not take effect; this run's saved state is from before the call";

export type RunResumeFactReaders = {
  /** The automation run's staged posts, from the Research ledger. */
  publications(): AsyncIterable<ResearchPublication>;
  /** The topic's current revision, or null when it no longer exists. */
  topicRevision(id: string): Promise<number | null>;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function shortArguments(value: unknown) {
  const text = JSON.stringify(value ?? {});
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/**
 * The resumed model's account of what the interruption lost, plus one line per call the
 * interrupted attempt started without a recorded result, decided by the owner of its data. Callers read owners only after the old worker and host are fenced off,
 * so a "did not take effect" line cannot be overtaken by a late write. The lines go only to the
 * resumed model; they contain arguments, so never log them.
 */
export async function buildRunResumeFacts(
  calls: readonly SdkJournalToolCall[],
  source: { automationId: string; runId: string },
  readers: RunResumeFactReaders,
): Promise<string> {
  let rows: ResearchPublication[] | null | undefined;
  const stagedPosts = async () => {
    if (rows === undefined) {
      try {
        rows = [];
        for await (const row of readers.publications()) {
          rows.push(row);
        }
      } catch {
        rows = null;
      }
    }
    return rows;
  };
  const lines: string[] = [];
  for (const call of calls) {
    const args = record(call.arguments);
    if (isReadOnlyTool(call.toolName, args)) {
      continue;
    }
    let fact = unknown;
    try {
      if (runLocalTools.has(call.toolName)) {
        fact = notApplied;
      } else if (call.toolName === "sessions_send" && args?.mode === "post") {
        const operationId = args.operationId;
        const posts = typeof operationId === "string" && operationId ? await stagedPosts() : null;
        if (posts && typeof operationId === "string") {
          // A row's key hashes the post's own operationId with its source, topic and destination.
          const sent = posts.some(
            (row) =>
              row.automationId === source.automationId &&
              row.runId === source.runId &&
              hostResultPostOperationId(
                { kind: "automation", ...source },
                row.topicId !== null && row.topicCreatedAtMs !== null
                  ? { id: row.topicId, createdAtMs: row.topicCreatedAtMs }
                  : null,
                row,
                operationId,
              ) === row.operationId,
          );
          fact = sent
            ? "staged; it is delivered when this run finishes; do not post it again"
            : "did not take effect";
        }
      } else if (
        call.toolName === "research_topics" &&
        typeof args?.action === "string" &&
        revisionedResearchActions.has(args.action)
      ) {
        fact = await researchFact(args, readers);
      }
    } catch {
      fact = unknown;
    }
    lines.push(`- ${call.toolName} call ${call.toolCallId} (${shortArguments(args)}): ${fact}`);
  }
  return [
    "This automation run resumed after an interruption.",
    // A resume runs on a new worker; scratch and browser contexts close with the old turn.
    "Its running shells and background processes, open browser pages, and scratch files are gone.",
    ...(lines.length
      ? [
          "These calls from before the interruption have no recorded result; their actual outcome is:",
          ...lines,
        ]
      : []),
  ].join("\n");
}

async function researchFact(args: Record<string, unknown>, readers: RunResumeFactReaders) {
  const targets =
    args.action === "update"
      ? Array.isArray(args.updates)
        ? args.updates.map(record)
        : []
      : [args];
  const expected = targets.map((target) =>
    typeof target?.id === "string" && Number.isSafeInteger(target.expectedRevision)
      ? { id: target.id, revision: target.expectedRevision as number }
      : undefined,
  );
  if (!expected.length || expected.some((target) => !target)) {
    return unknown;
  }
  const facts: string[] = [];
  let changed = false;
  for (const target of expected as { id: string; revision: number }[]) {
    const current = await readers.topicRevision(target.id);
    if (current === null || current < target.revision) {
      return unknown;
    }
    if (current > target.revision) {
      changed = true;
    }
    facts.push(
      current === target.revision
        ? `topic ${target.id} still at revision ${current}`
        : `topic ${target.id} is now at revision ${current}`,
    );
  }
  return changed
    ? `${facts.join("; ")}; reread before repeating`
    : `did not take effect; ${facts.join("; ")}`;
}
