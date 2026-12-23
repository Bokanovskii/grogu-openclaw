import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { id, nonblank, object, revision, session, timestamp } from "./schema-fields.ts";
import { ResearchCheckRefusal } from "./schema.ts";

const hostResultTopicSchema = object({
  id,
  expectedRevision: revision,
  createdAtMs: timestamp,
  completionId: Type.Union([nonblank(128), Type.Null()]),
});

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
    throw new ResearchCheckRefusal("publicationInvalid");
  }
}

/** The ledger key of a staged post; a resumed run matches its interrupted calls by it. */
export function hostResultPostOperationId(
  source: HostResultPost["source"],
  topic: { id: string; createdAtMs: number } | null,
  destination: Pick<HostResultPost["destination"], "kind" | "sessionKey" | "sessionId">,
  postOperationId: string,
) {
  const sourceIdentity =
    source.kind === "automation"
      ? [source.automationId, source.runId]
      : ["chat", source.sessionKey, source.sessionId, source.lifecycleRevision, source.runId];
  return createHash("sha256")
    .update(
      JSON.stringify([
        ...sourceIdentity,
        topic?.id ?? null,
        topic?.createdAtMs ?? null,
        destination.kind,
        destination.sessionKey,
        destination.sessionId,
        postOperationId,
      ]),
    )
    .digest("hex");
}
