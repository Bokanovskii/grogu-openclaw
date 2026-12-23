import { createHmac } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { escapeMarkdownText } from "../../src/shared/text/escape-markdown.js";
import type { TopicRecord } from "../plugins/research-topics/schema.js";
import type { PersonalConnectionsSourceTool } from "./main-connector-tools/contract.ts";
import { serializeMainConnectorResult } from "./main-connector-tools/result.ts";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";

type TopicContext = Pick<TopicRecord, "id" | "createdAtMs">;

// A producer may update the topic's revision after reading its source.
const topicKey = ({ id, createdAtMs }: TopicContext) => JSON.stringify([id, createdAtMs]);

/** Match only this run's admitted topic reads. The opaque receipt never enters the SDK journal. */
export function bindPersonalConnectionsSources(
  key: Buffer,
  runId: string,
  resolveTopic: (id: string) => Promise<TopicContext>,
) {
  const bindings = new Map<string, { incarnation?: string; reference?: string }>();
  const citations = new Map<string, string>();
  return {
    async prepare(id: string, tool: PersonalConnectionsSourceTool) {
      const prior = bindings.get(id)?.reference;
      if (prior) {
        citations.delete(prior);
      }
      const binding: { incarnation?: string; reference?: string } = {};
      bindings.set(id, binding);
      const selected = topicKey(await resolveTopic(id));
      binding.incarnation = selected;
      return (text: string) => {
        if (
          bindings.get(id) !== binding ||
          Buffer.byteLength(serializeMainConnectorResult({ status: "ok", text })) >
            MEMBER_WORKER_TOOL_RESULT_BYTES
        ) {
          return;
        }
        const gmail = tool === "gmail_read_thread";
        const result: unknown = JSON.parse(text);
        if (!isRecord(result) || !Array.isArray(result.messages)) {
          return;
        }
        // A Gmail read selects one exact thread; a Messages page must select one exact message.
        const row: unknown = gmail
          ? result.messages.find((item: unknown) => isRecord(item) && typeof item.date === "string")
          : result.messages.length === 1
            ? result.messages[0]
            : undefined;
        if (!isRecord(row)) {
          return;
        }
        const identity = gmail ? result.threadId : row.message_id;
        if (gmail ? typeof identity !== "string" : typeof identity !== "number") {
          return;
        }
        const time =
          gmail && typeof row.date === "string"
            ? Date.parse(row.date)
            : !gmail && typeof row.ts === "number"
              ? row.ts * 1000
              : Number.NaN;
        const sourceDate = new Date(time);
        if (!Number.isFinite(sourceDate.getTime())) {
          return;
        }
        const date = sourceDate.toISOString().slice(0, 10);
        const subject =
          gmail && typeof row.subject === "string"
            ? row.subject.replace(/[\s\p{C}]+/gu, " ").trim()
            : "";
        // A subject is allowed, but not one containing an address, link, or phone number.
        const safeSubject =
          subject && !/[@<>]|:\/\/|www\.|\b[\w-]+\.[a-z]{2,}\b|(?:\d[\s()+.-]*){7}/iu.test(subject)
            ? escapeMarkdownText(subject)
            : undefined;
        const reference = createHmac("sha256", key)
          .update(JSON.stringify(["personal-connections-source", runId, selected, gmail, identity]))
          .digest("hex")
          .slice(0, 32);
        binding.reference = reference;
        citations.set(
          reference,
          safeSubject ? `Source: ${safeSubject} (${date})` : `Source: ${date}`,
        );
      };
    },
    get(topic: TopicContext) {
      const binding = bindings.get(topic.id);
      const reference = binding?.incarnation === topicKey(topic) ? binding.reference : undefined;
      return reference === undefined ? undefined : citations.get(reference);
    },
    /** Completed exact reads by topic incarnation, for a run checkpoint; pending reads are not evidence. */
    snapshot(): [string, string][] {
      return [...bindings.values()].flatMap(({ incarnation, reference }) => {
        const citation = reference === undefined ? undefined : citations.get(reference);
        return incarnation === undefined || citation === undefined ? [] : [[incarnation, citation]];
      });
    },
    restore(sources: readonly (readonly [string, string])[]) {
      for (const [incarnation, citation] of sources) {
        const parsed: unknown = JSON.parse(incarnation);
        if (
          !Array.isArray(parsed) ||
          typeof parsed[0] !== "string" ||
          typeof parsed[1] !== "number" ||
          topicKey({ id: parsed[0], createdAtMs: parsed[1] }) !== incarnation
        ) {
          throw new Error("The run checkpoint has an invalid source topic.");
        }
        // The checkpoint keeps the citation only, so the restored reference is local to this run.
        const reference = `restored:${incarnation}`;
        bindings.set(parsed[0], { incarnation, reference });
        citations.set(reference, citation);
      }
    },
  };
}
