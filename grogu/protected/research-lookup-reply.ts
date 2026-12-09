import { ProtectedResearchTopicIdSchema } from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { truncateUtf8Prefix } from "../../src/utils/utf8-truncate.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";

export function compactResearchLookupReply(result: unknown) {
  if (
    !isRecord(result) ||
    !Array.isArray(result.topics) ||
    (result.match !== "id" && result.match !== "terms")
  ) {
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
  const details = { topics, match: result.match, compact: true };
  const text = JSON.stringify(details);
  if (Buffer.byteLength(text) < MEMBER_WORKER_TOOL_RESULT_BYTES) {
    return { text, details };
  }
  return undefined;
}
