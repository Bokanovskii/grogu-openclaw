import {
  ProtectedResearchTopicDetailSchema,
  ProtectedResearchTopicIdSchema,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { prepareMemberFtsTerms } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AnyAgentTool } from "../../src/agents/tools/common.js";
import { textResult } from "../../src/agents/tools/tool-results.js";
import { truncateUtf8Prefix } from "../../src/utils/utf8-truncate.js";
import { revision as topicRevision } from "../plugins/research-topics/schema-fields.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";

const recallLimit = 5;
const recallTopics = Type.Array(
  Type.Object({
    ...Type.Pick(ProtectedResearchTopicDetailSchema, ["id", "title", "status"]).properties,
    revision: topicRevision,
    excerpt: Type.String(),
  }),
  { maxItems: recallLimit },
);

export async function searchMemoryAndResearch(
  memory: AnyAgentTool,
  research: AnyAgentTool,
  callId: string,
  input: unknown,
  signal: AbortSignal,
  onLookupFailure: (error: unknown) => void,
) {
  const query =
    isRecord(input) && typeof input.query === "string"
      ? truncateUtf8Prefix(input.query.trim(), 500)
      : "";
  const lookup = async () => {
    if (!prepareMemberFtsTerms(query).length) {
      return [];
    }
    const request = { action: "lookup", queries: [query], limit: recallLimit };
    const { details } = await research.execute(callId, request, signal);
    if (!isRecord(details) || !Value.Check(recallTopics, details.topics)) {
      throw new Error("Invalid Research lookup result.");
    }
    return details.topics.map(({ id, title, excerpt, status, revision }) => ({
      id,
      title,
      notes: excerpt,
      status,
      revision,
    }));
  };
  const [result, topics] = await Promise.all([
    memory.execute(callId, input, signal),
    lookup().catch((error: unknown) => {
      signal.throwIfAborted();
      onLookupFailure(error);
      return undefined;
    }),
  ]);
  if (!isRecord(result.details) || !Array.isArray(result.details.results)) {
    return result;
  }
  const summary = {
    ...result.details,
    researchTopics: topics ?? [],
    researchNote: topics ? undefined : "Research lookup failed.",
  };
  let text = JSON.stringify(summary);
  while (Buffer.byteLength(text) > MEMBER_WORKER_TOOL_RESULT_BYTES) {
    if (!summary.researchTopics.pop()) {
      return result;
    }
    summary.researchNote = "Some Research matches did not fit. Use Research lookup.";
    text = JSON.stringify(summary);
  }
  return textResult(text, summary);
}

export function compactResearchReadReply(result: unknown) {
  if (!isRecord(result) || !Array.isArray(result.topics)) {
    return undefined;
  }
  return "nextCursor" in result ? fitResearchPage(result, result.topics) : undefined;
}

export function observeResearchRevisions(revisions: Map<string, number>, result: unknown) {
  if (!isRecord(result)) {
    return;
  }
  for (const row of Array.isArray(result.topics) ? result.topics : [result]) {
    if (isRecord(row) && typeof row.id === "string" && typeof row.revision === "number") {
      revisions.set(row.id, row.revision);
    }
  }
}

function fitResearchPage(result: Record<string, unknown>, topics: unknown[]) {
  if (
    topics.length < 2 ||
    !(result.nextCursor === null || Value.Check(ProtectedResearchTopicIdSchema, result.nextCursor))
  ) {
    return undefined;
  }
  let bytes = Buffer.byteLength(JSON.stringify({ ...result, topics: [], nextCursor: "" }));
  let page: { count: number; nextCursor: string } | undefined;
  for (
    let index = 0;
    index < topics.length - 1 && bytes < MEMBER_WORKER_TOOL_RESULT_BYTES;
    index++
  ) {
    const last = topics[index];
    if (!isRecord(last) || !Value.Check(ProtectedResearchTopicIdSchema, last.id)) {
      return undefined;
    }
    bytes += Buffer.byteLength(JSON.stringify(last)) + Number(index > 0);
    if (bytes + last.id.length <= MEMBER_WORKER_TOOL_RESULT_BYTES) {
      page = { count: index + 1, nextCursor: last.id };
    }
  }
  if (!page) {
    return undefined;
  }
  const visible = { ...result, topics: topics.slice(0, page.count), nextCursor: page.nextCursor };
  return { count: page.count, text: JSON.stringify(visible), visible };
}
