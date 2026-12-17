import { ProtectedResearchTopicIdSchema } from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { truncateUtf8Prefix } from "../../src/utils/utf8-truncate.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";

export function compactResearchLookupReply(result: unknown) {
  if (!isRecord(result) || !Array.isArray(result.topics) || !Array.isArray(result.results)) {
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
