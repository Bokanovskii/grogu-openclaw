import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { id, nonblank, object, revision, session, timestamp } from "./schema-fields.js";
import { ResearchCheckRefusal, type Topic } from "./schema.js";

const hostResultTopicSchema = object({
  id,
  expectedRevision: revision,
  createdAtMs: timestamp,
  completionId: Type.Union([nonblank(128), Type.Null()]),
});

export function topicDeliveryContextId(
  topic: Pick<Topic, "id" | "createdAtMs" | "revision" | "completionId">,
) {
  return JSON.stringify([topic.id, topic.createdAtMs, topic.revision, topic.completionId]);
}

export function parseTopicDeliveryContext(contextId: string) {
  let value: unknown;
  try {
    value = JSON.parse(contextId);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new ResearchCheckRefusal("deliveryContext");
  }
  if (!Array.isArray(value) || value.length !== 4) {
    throw new ResearchCheckRefusal("deliveryContext");
  }
  const topic: unknown = {
    id: value[0],
    createdAtMs: value[1],
    expectedRevision: value[2],
    completionId: value[3],
  };
  if (!Check(hostResultTopicSchema, topic)) {
    throw new ResearchCheckRefusal("deliveryContext");
  }
  return topic;
}

const hostResultSourceSchema = Type.Union([
  object({
    kind: Type.Literal("automation"),
    automationId: nonblank(128),
    runId: nonblank(128),
  }),
  object({
    kind: Type.Literal("chat"),
    ...session,
    lifecycleRevision: Type.Union([nonblank(128), Type.Null()]),
    runId: nonblank(128),
  }),
]);

export function isHostResultSource(value: unknown): value is Static<typeof hostResultSourceSchema> {
  return Check(hostResultSourceSchema, value);
}

export const hostResultPostMessageSchema = nonblank(8_000);

const hostResultPostSchema = object({
  source: hostResultSourceSchema,
  topic: Type.Optional(hostResultTopicSchema),
  destination: object({
    ...session,
    kind: Type.Union([Type.Literal("main"), Type.Literal("session")]),
    lifecycleRevision: Type.Union([nonblank(128), Type.Null()]),
  }),
  mainSession: Type.Optional(object(session)),
  operationId: nonblank(128),
  message: hostResultPostMessageSchema,
  now: timestamp,
});

export type HostResultPost = Static<typeof hostResultPostSchema>;

export function validateHostResultPost(input: HostResultPost) {
  if (!Check(hostResultPostSchema, input)) {
    throw new Error("Result staging requires its bounded host-owned source and destination.");
  }
}
