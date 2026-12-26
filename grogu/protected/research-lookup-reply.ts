import {
  ProtectedResearchTopicDetailSchema,
  ProtectedResearchTopicIdSchema,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { extractKeywords } from "../../packages/memory-host-sdk/src/query.js";
import type { AnyAgentTool } from "../../src/agents/tools/common.js";
import { textResult } from "../../src/agents/tools/tool-results.js";
import { truncateUtf8Prefix } from "../../src/utils/utf8-truncate.js";
import { revision as topicRevision } from "../plugins/research-topics/schema-fields.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";

const recallLimit = 5;
const recallTopics = Type.Array(
  Type.Object({
    ...Type.Pick(ProtectedResearchTopicDetailSchema, ["id", "title", "notes", "status"]).properties,
    revision: topicRevision,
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
    const keywords = extractKeywords(query).slice(0, 16);
    if (!keywords.length) {
      return [];
    }
    // Keep exact slugs intact. For prose, drop common words before the ledger's ranked OR lookup.
    const text = !/\s/u.test(query) ? query : truncateUtf8Prefix(keywords.join(" "), 500).trimEnd();
    const request = { action: "lookup", queries: [text], limit: recallLimit };
    const { details } = await research.execute(callId, request, signal);
    if (!isRecord(details) || !Value.Check(recallTopics, details.topics)) {
      throw new Error("Invalid Research lookup result.");
    }
    return details.topics.map(({ id, title, notes, status, revision }) => ({
      id,
      title,
      notes,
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
  if ("nextCursor" in result) {
    return fitResearchPage(result, result.topics);
  }
  if (!Array.isArray(result.results)) {
    return undefined;
  }
  const topics = [];
  for (const topic of result.topics) {
    if (
      !isRecord(topic) ||
      !Value.Check(ProtectedResearchTopicIdSchema, topic.id) ||
      typeof topic.title !== "string"
    ) {
      return undefined;
    }
    // Keep all 20 candidates even when a title contains JSON-escaped characters.
    const title =
      Buffer.byteLength(JSON.stringify(topic.title)) <= 960
        ? topic.title
        : truncateUtf8Prefix(topic.title, 150);
    topics.push({ id: topic.id, title });
  }
  const details = { topics, results: result.results, compact: true };
  const text = JSON.stringify(details);
  if (Buffer.byteLength(text) < MEMBER_WORKER_TOOL_RESULT_BYTES) {
    return { text, details, count: topics.length };
  }
  return fitResearchLookupTopics(topics, result.results);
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
  return (
    page && {
      count: page.count,
      text: JSON.stringify({
        ...result,
        topics: topics.slice(0, page.count),
        nextCursor: page.nextCursor,
      }),
    }
  );
}

// Returns the largest leading set of topics that fits, so a big lookup reads as a
// partial answer the model can continue instead of a failure.
function fitResearchLookupTopics(topics: { id: string; title: string }[], results: unknown[]) {
  const build = (count: number) => {
    const kept = new Set(topics.slice(0, count).map((topic) => topic.id));
    const trimmed = results.map((entry) => {
      if (!isRecord(entry) || !Array.isArray(entry.ids)) {
        return entry;
      }
      const ids = entry.ids.filter((id) => kept.has(id as string));
      const omitted = entry.ids.length - ids.length;
      return omitted ? { ...entry, ids, omitted } : entry;
    });
    const details = {
      topics: topics.slice(0, count),
      results: trimmed,
      compact: true,
      truncated: true,
      omittedTopics: topics.length - count,
      note: "Some matches did not fit. Results with an omitted count have more topics; look those queries up again on their own to read them.",
    };
    const text = JSON.stringify(details);
    return Buffer.byteLength(text) < MEMBER_WORKER_TOOL_RESULT_BYTES
      ? { text, details, count }
      : undefined;
  };
  let low = 0;
  let high = topics.length - 1;
  let best = build(0);
  if (!best) {
    return undefined;
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const fitted = build(mid);
    if (fitted) {
      best = fitted;
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return best;
}
