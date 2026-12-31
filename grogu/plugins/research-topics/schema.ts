import type { Generated } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Type, type Static, type TObject, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import type { HostResultPost } from "./member-publication.schema.ts";
import { id, nonblank, object, revision, session, timestamp } from "./schema-fields.ts";

const text = (maxLength: number) => Type.String({ maxLength });
const nullableTimestamp = Type.Union([timestamp, Type.Null()]);
const minutes = Type.Integer({ minimum: 1, maximum: 525_600 });
const priority = Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")]);
const purpose = Type.Union([
  Type.Literal("answer"),
  Type.Literal("decision"),
  Type.Literal("watch"),
]);
const workState = Type.Union([
  Type.Literal("ready"),
  Type.Literal("monitoring"),
  Type.Literal("waiting"),
]);
const status = Type.Union([
  Type.Literal("active"),
  Type.Literal("completion_pending"),
  Type.Literal("expired"),
]);
const origin = Type.Union([
  Type.Literal("owner"),
  Type.Literal("noticed"),
  Type.Literal("automation"),
]);
const sessionRef = object({ ...session, messageId: Type.Optional(nonblank(256)) });
const sourceIds = Type.Array(id, { maxItems: 20 });
const aliases = Type.Array(nonblank(160), { maxItems: 32 });
const tags = Type.Array(nonblank(80), { maxItems: 32 });
const sessionRefs = Type.Array(sessionRef, { maxItems: 64 });
const notesLimit = 2_000;
export const researchBatchLimit = 20;
export const researchTopicPageBytes = 22_000;
const memberBriefWriteBytes = 3_072;
const memberFindingWriteBytes = 1_200;
const observationTarget = 1_000;
// Accept modest overshoots of the target: rejecting a 1,07x-character check costs a full model round.
const observationLimit = 2_000;
const observationGuidance = `Use one nonblank observation string, ideally at most ${observationTarget} characters and never more than ${observationLimit}, or omit it if there is no observation. Do not send null, a list, or an object.`;
const checkObservationGuidance =
  "Summarize only the outcome, the strongest supporting evidence or blocker, and the next step. Do not paste source excerpts or repeat the topic brief.";
const updateShape = "{updates: [{id, expectedRevision, changes: {...}}]}";
const checkShape = "{updates: [{id, expectedRevision, observation, ...check fields}]}";
const memberCheckShape =
  '{action:"record_check", checks:[{id, expectedRevision, observation, nextCheck}]}';
const memberCompleteShape = '{action:"complete", completions:[{id, expectedRevision, reason}]}';
const observationDescription =
  "What changed or blocked progress, with the strongest evidence and next step.";
const observation = Type.Optional(
  Type.String({
    ...nonblank(observationLimit),
    description: observationDescription,
  }),
);
const newInformationField = Type.Optional(
  Type.Boolean({
    description:
      "True only with an observation describing a new finding; false or omitted otherwise.",
  }),
);
const scheduling = {
  workState: Type.Optional(workState),
  // null means unchanged, matching how models clear nextDueAtMs alongside it.
  monitoringReason: Type.Optional(Type.Union([text(1_000), Type.Null()])),
  nextDueAtMs: Type.Optional(nullableTimestamp),
};
const topicFields = {
  title: Type.Optional(nonblank(240)),
  shortTitle: Type.Optional(nonblank(40)),
  brief: Type.Optional(text(65_536)),
  why: Type.Optional(text(1_000)),
  // parseRequest enforces notesLimit; a schema maxLength would make the core validator reject the
  // call with union-branch errors before the plugin can name the repair.
  notes: Type.Optional(Type.String()),
  observation,
  findingsRef: Type.Optional(text(1_000)),
  priority: Type.Optional(priority),
  purpose: Type.Optional(purpose),
  completionRule: Type.Optional(Type.Union([nonblank(2_000), Type.Null()])),
  expiresAtMs: Type.Optional(nullableTimestamp),
  origin: Type.Optional(origin),
  notifyBar: Type.Optional(text(1_000)),
  aliases: Type.Optional(aliases),
  tags: Type.Optional(tags),
  sessionRefs: Type.Optional(sessionRefs),
  sourceIds: Type.Optional(sourceIds),
  ...scheduling,
};
const page = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  after: Type.Optional(id),
};
const outcome = Type.Union([
  Type.Literal("ok"),
  Type.Literal("throttled"),
  Type.Literal("error"),
  Type.Literal("skipped"),
]);
const checkFields = {
  id,
  expectedRevision: revision,
  observation,
  newInformation: newInformationField,
  ...scheduling,
};
const checkItem = object(checkFields);
const updateItem = object({
  id,
  expectedRevision: revision,
  changes: object({ ...topicFields, newInformation: newInformationField }),
});
const updatesBounds = { minItems: 1, maxItems: researchBatchLimit };
const checkBatch = object({
  action: Type.Literal("record_check"),
  operationId: nonblank(128),
  updates: Type.Array(checkItem, updatesBounds),
});
const flatCheck = object({
  action: Type.Literal("record_check"),
  operationId: nonblank(128),
  ...checkFields,
});
const memberCheckFields = { ...checkFields, expectedRevision: Type.Optional(revision) };
const memberFlatCheck = object({ ...flatCheck.properties, ...memberCheckFields });
const memberBatchCheck = object({
  ...checkBatch.properties,
  updates: Type.Array(object(memberCheckFields), updatesBounds),
});

export function hasResearchCheckSchedule(check: Record<string, unknown>) {
  return Object.keys(scheduling).some((field) => check[field] !== undefined);
}
const exactLookup = object({
  action: Type.Literal("lookup"),
  id,
  full: Type.Optional(Type.Boolean()),
  beforeFinding: Type.Optional(timestamp),
  skipAtFinding: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
});
const exactLookupBatch = object({
  action: Type.Literal("lookup"),
  ids: Type.Array(id, { minItems: 1, maxItems: 24, uniqueItems: true }),
  full: Type.Optional(Type.Literal(false)),
});
const fullLookupByIds = object({
  action: Type.Literal("lookup"),
  ids: Type.Tuple([id]),
  full: Type.Literal(true),
});
const lookupBrowsePage = object({
  action: Type.Literal("lookup"),
  status: Type.Optional(status),
  ...page,
  after: id,
});
export const requestSchema = Type.Union([
  object({
    action: Type.Literal("list"),
    status: Type.Optional(status),
    purpose: Type.Optional(purpose),
    ...page,
  }),
  object({
    action: Type.Literal("lookup"),
    queries: Type.Optional(
      Type.Array(nonblank(500), { minItems: 1, maxItems: researchBatchLimit }),
    ),
    automationId: Type.Optional(nonblank(128)),
    status: Type.Optional(status),
    purpose: Type.Optional(purpose),
    sessionKey: Type.Optional(session.sessionKey),
    category: Type.Optional(nonblank(80)),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  }),
  exactLookup,
  exactLookupBatch,
  fullLookupByIds,
  lookupBrowsePage,
  object({ action: Type.Literal("add"), id, ...topicFields, title: nonblank(240) }),
  object({
    action: Type.Literal("update"),
    updates: Type.Array(updateItem, updatesBounds),
  }),
  object({
    action: Type.Literal("merge"),
    id,
    expectedRevision: revision,
    sourceId: id,
    sourceRevision: revision,
    changes: object({
      ...topicFields,
      title: nonblank(240),
      brief: text(65_536),
      newInformation: Type.Optional(Type.Literal(true)),
    }),
  }),
  object({ action: Type.Literal("forget"), id, expectedRevision: revision }),
  object({
    action: Type.Literal("due"),
    category: Type.Optional(nonblank(80)),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  }),
  flatCheck,
  checkBatch,
  object({
    action: Type.Literal("complete"),
    id,
    expectedRevision: Type.Optional(revision),
    reason: nonblank(2_000),
  }),
  object({
    action: Type.Literal("reopen"),
    id,
    expectedRevision: revision,
    completionRule: topicFields.completionRule,
    expiresAtMs: topicFields.expiresAtMs,
  }),
  object({ action: Type.Literal("link_session"), id }),
  object({
    action: Type.Literal("post_update"),
    id,
    expectedRevision: revision,
    ...session,
    message: nonblank(8_000),
    operationId: nonblank(128),
    completionId: Type.Optional(nonblank(128)),
  }),
  object({
    action: Type.Literal("notify_main"),
    id,
    expectedRevision: revision,
    message: nonblank(8_000),
    operationId: nonblank(128),
  }),
  object({
    action: Type.Literal("prepare_text"),
    id,
    expectedRevision: revision,
    completionId: nonblank(128),
    ownerText: nonblank(8_000),
  }),
  object({
    action: Type.Literal("confirm_completion"),
    id,
    expectedRevision: revision,
    completionId: nonblank(128),
    toolCallId: Type.Optional(nonblank(256)),
  }),
  object({
    action: Type.Literal("finalize"),
    id,
    expectedRevision: revision,
    completionId: nonblank(128),
  }),
  object({ action: Type.Literal("source_list"), ...page }),
  object({
    action: Type.Literal("source_set"),
    id,
    minimumIntervalMinutes: minutes,
    expectedRevision: Type.Optional(revision),
  }),
  object({ action: Type.Literal("source_attempt"), id }),
  object({
    action: Type.Literal("source_result"),
    id,
    attemptId: nonblank(128),
    outcome,
    retryAfterMinutes: Type.Optional(minutes),
  }),
]);

// Keep an object root without flattening away each action's allowed fields.
export const toolSchema = Type.Intersect([Type.Object({}), requestSchema], { type: "object" });
const memberVariants = requestSchema.anyOf.filter(
  (schema) =>
    ![
      "post_update",
      "notify_main",
      "prepare_text",
      "confirm_completion",
      "finalize",
      "forget",
    ].includes(schema.properties.action.const),
);
const memberCheckSchedule = Type.Union([
  Type.Literal("waiting"),
  object({ atMs: timestamp, reason: nonblank(1_000) }),
]);
export const memberEditSchedule = Type.Union([...memberCheckSchedule.anyOf, Type.Literal("ready")]);
const memberEdit = Type.Omit(object(topicFields), [
  "origin",
  "sessionRefs",
  "notes",
  "workState",
  "nextDueAtMs",
  "monitoringReason",
]);
const memberNotes = Type.Optional(text(notesLimit));
const memberEditFields = {
  ...memberEdit.properties,
  notes: memberNotes,
  nextCheck: Type.Optional(memberEditSchedule),
};
const memberChanges = object({
  ...memberEditFields,
  newInformation: newInformationField,
});
const memberUpdate = object({
  id,
  expectedRevision: Type.Optional(revision),
  changes: memberChanges,
});
const memberUpdates = Type.Array(memberUpdate, updatesBounds);
export const memberMergeInput = object({
  action: Type.Literal("merge"),
  sourceId: id,
  sourceRevision: Type.Optional(revision),
  updates: Type.Tuple([memberUpdate]),
});
export const memberMergeBatch = object({
  action: Type.Literal("merge"),
  merges: Type.Array(
    object({ ...memberUpdate.properties, sourceId: id, sourceRevision: Type.Optional(revision) }),
    updatesBounds,
  ),
});
const memberCompleteItem = object({
  id,
  expectedRevision: Type.Optional(revision),
  reason: nonblank(2_000),
});
export const memberCompleteBatch = object({
  action: Type.Literal("complete"),
  completions: Type.Array(memberCompleteItem, updatesBounds),
});
const memberToolVariants = [
  ...memberVariants.map((schema) =>
    schema === flatCheck ? memberFlatCheck : schema === checkBatch ? memberBatchCheck : schema,
  ),
  memberMergeBatch,
  memberCompleteBatch,
];
export const memberToolSchema = Type.Intersect([Type.Object({}), Type.Union(memberToolVariants)], {
  type: "object",
});
export const producerToolSchema = Type.Intersect(
  [
    Type.Object({}),
    Type.Union(memberToolVariants.filter((schema) => schema.properties.action.const !== "due")),
  ],
  { type: "object" },
);
const memberChecks = Type.Array(
  object({
    id,
    expectedRevision: Type.Optional(revision),
    observation: Type.Optional(
      Type.String({
        ...observation,
        description: `${observationDescription} Maximum ${memberFindingWriteBytes} UTF-8 bytes.`,
      }),
    ),
    newInformation: newInformationField,
    nextCheck: Type.Optional({
      ...memberCheckSchedule,
      description: "Omit to keep a future check or look again tomorrow.",
    }),
  }),
  updatesBounds,
);
export const memberCheckInput = object({
  action: Type.Literal("record_check"),
  checks: memberChecks,
});
// The native SDK flattens action branches. Give edits and checks different
// array names so that the provider cannot merge their item schemas.
export const memberResearchModelParameters = Type.Union(
  [
    ...memberVariants.filter(
      (schema) =>
        !["add", "update", "record_check", "merge", "complete"].includes(
          schema.properties.action.const,
        ),
    ),
    object({
      action: Type.Literal("add"),
      ...memberEditFields,
      title: nonblank(240),
    }),
    object({ action: Type.Literal("update"), updates: memberUpdates }),
    memberMergeBatch,
    memberCheckInput,
    memberCompleteBatch,
  ],
  { properties: { updates: memberUpdates }, additionalProperties: false },
);
export const producerResearchModelParameters = Type.Union(
  memberResearchModelParameters.anyOf.filter((schema) => schema.properties.action.const !== "due"),
  { properties: { updates: memberUpdates }, additionalProperties: false },
);

export type Request =
  | Exclude<
      Static<typeof requestSchema>,
      Static<typeof lookupBrowsePage> | Static<typeof fullLookupByIds>
    >
  | Static<typeof memberFlatCheck>
  | Static<typeof memberBatchCheck>;
const shortTitleGuidance =
  "Use a plain Research title of 2–5 words, such as Fed December decision. Put longer descriptions in brief.";

export function requireShortResearchTitle(request: Request): void {
  const titles =
    request.action === "add"
      ? [request.title]
      : request.action === "merge"
        ? [request.changes.title]
        : request.action === "update"
          ? request.updates.map((update) => update.changes.title)
          : [];
  for (const title of titles) {
    if (title !== undefined) {
      requireShortTitle(title);
    }
  }
}

function requireShortTitle(title: string) {
  const words = title.trim().split(/\s+/u);
  if (
    /[\r\n\u2028\u2029]/u.test(title) ||
    words.length < 2 ||
    words.length > 5 ||
    words.some((word) => !/[\p{L}\p{N}]/u.test(word))
  ) {
    throw new ResearchCheckRefusal("shortTitle");
  }
}

export const topicEndRequiredText =
  "Set a concrete completionRule from this topic's goal, or set expiresAtMs to its natural deadline.";

const researchCheckRefusals = {
  shortTitle: shortTitleGuidance,
  missingTopic: "Unknown research topic. Use lookup to find its id.",
  missingSource: "Unknown research source. Use source_list to find its id.",
  duplicateTopic: "Research topic already exists. Use lookup or update; add never overwrites.",
  closedTopic: "Research goal is closed. Its stable id cannot be added again.",
  inactivityDeadline: "The inactivity policy must keep its deadline in expiresAtMs.",
  topicEndRequired: topicEndRequiredText,
  sessionReference: "New session references must match the current conversation.",
  lookupScope: "Lookup with sessionKey or category also needs queries or automationId.",
  duplicateUpdate:
    "Invalid research_topics update arguments. Each topic id may appear once in updates.",
  duplicateCheck:
    "Invalid research_topics record_check arguments. Each topic id may appear once per call.",
  briefTooLarge: "Research brief exceeds 65536 UTF-8 bytes. Reconcile it before saving.",
  memberBriefTooLarge: `Shorten brief to ${memberBriefWriteBytes} UTF-8 bytes or less. Keep the current state and how to check.`,
  memberObservationTooLarge: `Shorten observation to ${memberFindingWriteBytes} UTF-8 bytes or less. Keep one finding, its strongest evidence, and the next step.`,
  notesTooLong:
    "Research notes must be at most 2,000 characters. Move details and history to brief.",
  revision: "Research ledger revision changed. Reread and reconcile before editing.",
  checkScheduleRevision: `To change the schedule, look up the topic and send ${memberCheckShape}. Copy revision to expectedRevision.`,
  operation:
    "Research operationId was already used with different check facts. Reread the topic before recording another check.",
  monitoringState:
    'Monitoring fields conflict with workState "ready" or "waiting". Omit workState to schedule a recheck, or remove nextDueAtMs and monitoringReason.',
  monitoringFields: "Monitoring/retry requires an actual monitoringReason and nextDueAtMs.",
  monitoringReason: "Monitoring/retry requires monitoringReason.",
  monitoringDue: "Monitoring/retry requires nextDueAtMs.",
  observation: "Describe the new information in observation before extending inactivity.",
  mergeSameTopic: "Merge requires two different topic ids.",
  expiredCompletion:
    "This Research topic expired. Record the deadline without claiming completion.",
  missingCompletionRule: "Record the topic's completionRule before completing its research.",
  publicationTopicSelection: "Use research_topics lookup for a current ID to pass in topicIds.",
  publicationTopicClosed: "Skip this topic because it is closing or closed.",
  publicationTopicExpired: "Skip this post because the topic expired.",
  publicationTopicRetired: "This topic was retired or completed, so do not post for it again.",
  publicationCompletionChanged: "Read the topic again before posting for its current completion.",
  publicationTargetInvalid: "Use main or a current linked-chat reference for this topic.",
  publicationLinkedTopicRequired: "Set topicIds to the topic linked to this chat.",
  publicationMainReferenceRequired:
    "Use the Main reference for the recorded Main completion destination.",
  publicationOperationConflict: "Reuse this operationId only for an identical post.",
  publicationAlreadyStaged: "Do not repeat the post already staged for this topic and destination.",
  publicationInvalid: "Result staging requires its bounded host-owned source and destination.",
  inactive:
    "Research completion is pending. Content is frozen; explicitly reopen for an owner correction, confirm/finalize, or explicitly forget.",
};

export class ResearchCheckRefusal extends Error {
  readonly code: string;

  constructor(reason: keyof typeof researchCheckRefusals, message = researchCheckRefusals[reason]) {
    super(message);
    this.code = `research-check:${reason}`;
  }
}

export function requireMemberResearchWriteSize(fields: { brief?: string; observation?: string }) {
  if (fields.brief !== undefined && Buffer.byteLength(fields.brief) > memberBriefWriteBytes) {
    throw new ResearchCheckRefusal("memberBriefTooLarge");
  }
  if (
    fields.observation !== undefined &&
    Buffer.byteLength(fields.observation.trim()) > memberFindingWriteBytes
  ) {
    throw new ResearchCheckRefusal("memberObservationTooLarge");
  }
}

function notesRefusalMessage(location: string, count: string) {
  return (
    `Invalid research_topics ${location} is ${count} characters; limit ${notesLimit.toLocaleString("en-US")}. ` +
    "notes is a short summary that replaces the old one; move details and history to brief."
  );
}

export function readResearchCheckRefusal(error: unknown) {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
  for (const [reason, message] of Object.entries(researchCheckRefusals)) {
    const expected = `research-check:${reason}`;
    if (code === expected) {
      const detail: unknown = Object.getOwnPropertyDescriptor(error, "message")?.value;
      const batchItem =
        typeof detail === "string" && /^Check (checks|updates)\.(\d{1,2}): /u.exec(detail);
      if (batchItem) {
        return { code: expected, message: `Check ${batchItem[1]}.${batchItem[2]}: ${message}` };
      }
      if (reason === "notesTooLong") {
        // Plugin loading can cross module instances. Recover only the fixed field path and count.
        const match =
          typeof detail === "string" &&
          detail.length <= 512 &&
          /^Invalid research_topics (add arguments\. notes|merge arguments\. changes\.notes|update arguments\. updates\.\d{1,2}\.changes\.notes) is ([\d,]{1,15}) characters;/u.exec(
            detail,
          );
        const [, location, count] = match || [];
        if (location && count) {
          return { code: expected, message: notesRefusalMessage(location, count) };
        }
      }
      return { code: expected, message };
    }
  }
  return undefined;
}

export function researchCheckRefusalMessage(error: unknown) {
  return readResearchCheckRefusal(error)?.message;
}
export const producerActions: ReadonlySet<Request["action"]> = new Set([
  "lookup",
  "list",
  "add",
  "update",
  "merge",
  "record_check",
  "source_list",
  "source_attempt",
  "source_result",
]);
export const researchReadActions: ReadonlySet<Request["action"]> = new Set([
  "lookup",
  "list",
  "due",
  "source_list",
]);
export function parseLedgerRequest(input: LedgerOperations["request"]["input"], member = false) {
  const request = parseRequest(input.request, member);
  if (!Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("Research ledger requires a valid server time.");
  }
  if (request.action === "record_check" && !("updates" in request)) {
    const { action, operationId, ...check } = request;
    return { request: { action, operationId, updates: [check] }, now: input.now, flatCheck: true };
  }
  return { request, now: input.now, flatCheck: false };
}

export function requireResearchTopic<T>(topic: T | undefined): T {
  if (!topic) {
    throw new ResearchCheckRefusal("missingTopic");
  }
  return topic;
}

export function researchUpdateReceipt(
  topic: Pick<
    Topic,
    | "id"
    | "revision"
    | "status"
    | "title"
    | "workState"
    | "completionRule"
    | "expiresAtMs"
    | "nextDueAtMs"
  >,
) {
  return {
    id: topic.id,
    revision: topic.revision,
    status: topic.status,
    title: topic.title,
    workState: topic.workState,
    completionRule: topic.completionRule,
    expiresAtMs: topic.expiresAtMs,
    nextDueAtMs: topic.nextDueAtMs,
  };
}

export function missingResearchTopic(topicId: string) {
  return { id: topicId, status: "missing" as const };
}

export function researchReadResult(request: Request, rows: readonly { id: string }[]): unknown {
  switch (request.action) {
    case "lookup":
      if ("id" in request) {
        return requireResearchTopic(rows[0]);
      }
      if ("ids" in request) {
        return { topics: request.ids.map(missingResearchTopic) };
      }
      // Only reached for a ledger with no rows yet; matches the worker's empty batch shape.
      return {
        topics: [],
        results: (request.queries ?? []).map(() => ({ matches: [] })),
      };
    case "due":
      return { topics: rows };
    case "list":
    case "source_list": {
      const limit = request.limit ?? 20;
      return {
        [request.action === "list" ? "topics" : "sources"]: rows.slice(0, limit),
        nextCursor: rows.length > limit ? rows[limit - 1]?.id : null,
      };
    }
    default:
      throw new Error("Read-only MEMBER scope cannot mutate Research state.");
  }
}
export type SessionRef = Static<typeof sessionRef>;
export type CompletionReceipt = Pick<SessionRef, "sessionKey" | "sessionId"> & {
  kind: "session_message" | "owner_text" | "owner_inbox";
  messageId: string;
  completedAtMs: number;
  toolCallId?: string;
};
export type Topic = {
  id: string;
  title: string;
  shortTitle: string | null;
  brief: string;
  why: string;
  notes: string;
  findingsRef: string;
  priority: Static<typeof priority>;
  purpose: Static<typeof purpose>;
  workState: Static<typeof workState>;
  status: Static<typeof status>;
  completionRule: string | null;
  expiresAtMs: number | null;
  observationsJson: string;
  monitoringReason: string;
  origin: Static<typeof origin>;
  notifyBar: string;
  revision: number;
  createdAtMs: number;
  updatedAtMs: number;
  lastCheckedAtMs: number | null;
  nextDueAtMs: number | null;
  lastNotifiedAtMs: number | null;
  lastFindingAtMs: number | null;
  serviceCount: number;
  waitingSinceMs: number;
  lastCheckOperationId: string | null;
  lastCheckFingerprint: string | null;
  completionId: string | null;
  completionReason: string | null;
  ownerText: string | null;
  completedAtMs: number | null;
  /** Producer automation that last added, updated, or merged this topic. */
  automationId: string | null;
  checkerId: string | null;
};
export type Source = {
  id: string;
  minimumIntervalMinutes: number;
  lastAttemptedAtMs: number | null;
  lastFetchedAtMs: number | null;
  lastStatus: Static<typeof outcome> | null;
  backoffUntilMs: number | null;
  attemptId: string | null;
  lastResultFingerprint: string | null;
  revision: number;
};
export type CompletionDestination = {
  topicId: string;
  destinationId: string;
  kind: "main" | "session";
  sessionKey: string;
  sessionId: string;
  receiptJson: string | null;
};
const topicObservationSource = Type.Union([
  object({
    kind: Type.Literal("automation"),
    automationId: nonblank(128),
    runId: nonblank(128),
    automationName: Type.Optional(nonblank(160)),
  }),
  object({
    kind: Type.Union([Type.Literal("chat"), Type.Literal("scheduled-session")]),
    sessionId: nonblank(128),
  }),
]);
const maxTopicObservations = 8;
const topicObservations = Type.Array(
  object({ atMs: timestamp, source: topicObservationSource, text: nonblank(observationLimit) }),
  { maxItems: maxTopicObservations },
);
export type TopicObservationSource = Static<typeof topicObservationSource>;
export type TopicObservation = Static<typeof topicObservations>[number];

export function readTopicObservations(json: string): TopicObservation[] {
  const value: unknown = JSON.parse(json);
  if (!Check(topicObservations, value)) {
    throw new Error("Research topic observations are invalid.");
  }
  return value;
}

export function recordTopicObservations(
  now: number,
  source: TopicObservationSource | undefined,
  observationText: string | undefined,
  ...history: TopicObservation[][]
): string {
  const seen = new Set<string>();
  const merged = history.flat().toSorted((a, b) => b.atMs - a.atMs);
  if (source && observationText) {
    merged.unshift({ atMs: now, source, text: observationText.trim() });
  }
  const retained = merged
    .filter((item) => {
      const key = JSON.stringify(item);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, maxTopicObservations);
  const encoded = JSON.stringify(retained);
  readTopicObservations(encoded);
  return encoded;
}
export type TopicActivityKey = Pick<
  Topic,
  "id" | "lastFindingAtMs" | "lastCheckedAtMs" | "createdAtMs"
>;
export type TopicRecord = Omit<Topic, "observationsJson"> & {
  observations: TopicObservation[];
  sessionRefs: SessionRef[];
  destinations: (Omit<CompletionDestination, "receiptJson"> & { receipt: unknown })[];
};
export type TopicDetailRecord = TopicRecord & { aliases: string[]; tags: string[] };
export type ResearchPublication = {
  operationId: string;
  automationId: string | null;
  runId: string;
  sourceSessionKey: string | null;
  sourceSessionId: string | null;
  sourceLifecycleRevision: string | null;
  topicId: string | null;
  topicCreatedAtMs: number | null;
  topicRevision: number | null;
  completionId: string | null;
  kind: "main" | "session";
  sessionKey: string;
  sessionId: string;
  message: string;
  requestFingerprint: string;
  createdAtMs: number;
  resultId: string | null;
  receiptJson: string | null;
  blockedCode: string | null;
  destinationLifecycleRevision: string | null;
  scheduledCheckOffer: 0 | 1;
};
export type LedgerDatabase = {
  topic_tombstones: { id: string; revision: number; operationId: string | null };
  topics: Omit<Topic, "checkerId"> & { checkerId: Generated<string | null> };
  sources: Source;
  topic_sources: { topicId: string; sourceId: string };
  topic_aliases: { topicId: string; alias: string };
  topic_tags: { topicId: string; tag: string };
  topic_sessions: { topicId: string; sessionKey: string; sessionId: string; messageId: string };
  completion_destinations: CompletionDestination;
  research_publications: ResearchPublication;
  topic_search: {
    topicId: string;
    title: string;
    aliases: string;
    summary: string;
    topic_search: Generated<string>;
    rank: Generated<number>;
  };
};
export type LedgerOperations = {
  memberCheckTopics: {
    input: {
      checkerId?: string;
      linkedOnly?: true;
      includeInactive?: true;
      dueAtMs?: number;
      topicIds?: readonly string[];
    };
    output: (Pick<Topic, "id" | "title" | "brief" | "revision" | "checkerId" | "createdAtMs"> & {
      due?: boolean;
      nextDueAtMs?: number | null;
    })[];
  };
  hostSetCheckTopics: {
    input: {
      checkerId: string;
      topics: Pick<Topic, "id" | "checkerId" | "createdAtMs">[];
    };
    output: { status: "updated" } | { status: "conflict"; id: string };
  };
  hostStagePublication: {
    input:
      | {
          automationId: string;
          runId: string;
          request: Extract<Request, { action: "post_update" | "notify_main" }>;
          mainSession?: Pick<SessionRef, "sessionKey" | "sessionId">;
          destinationLifecycleRevision: string | null;
          now: number;
        }
      | HostResultPost;
    output: { status: "staged"; operationId: string; replayed: boolean };
  };
  hostBindPublications: {
    input: { operationId: string; automationId: string | null; runId: string; resultId: string };
    output: { bound: number };
  };
  memberPublications: {
    input: {
      automationId?: string;
      runId?: string;
      includeConfirmed?: boolean;
      activeOfferAtMs?: number;
      recoveryOnly?: boolean;
      limit: number;
      after?: { createdAtMs: number; operationId: string };
    };
    output: { operations: ResearchPublication[]; hasMore: boolean };
  };
  hostDiscardPublications: {
    input: { automationId: string | null; runId: string; requireUnbound?: true };
    output: { status: "discarded"; discarded: number } | { status: "bound" };
  };
  hostConfirmPublication: {
    input: { operationId: string; resultId: string; receipt: CompletionReceipt };
    output: { confirmed: true; replayed: boolean };
  };
  hostDeferPublication: {
    input: { operationId: string; resultId: string; code: string };
    output: { deferred: true };
  };
  hostRetireMember: {
    input: undefined;
    output: { retired: true };
  };
  memberTopic: {
    input: { id: string };
    output: {
      topic: Pick<Topic, "id" | "title" | "revision" | "status" | "updatedAtMs"> | null;
      closure: { revision: number; operationId: string | null } | null;
    };
  };
  memberTopics: {
    input: {
      limit: number;
      after?: string;
      automationEnd?: true;
      activity?: { after?: TopicActivityKey; includeEqual?: true };
    };
    output: {
      topics: (TopicActivityKey &
        Pick<
          Topic,
          "title" | "shortTitle" | "revision" | "status" | "workState" | "updatedAtMs"
        > & {
          checkerId: string | null;
          automationEndId?: string;
        })[];
      nextCursor: string | null;
    };
  };
  hostClose: {
    input: { id: string; expectedRevision: number; operationId: string; confirmed: true };
    output: { id: string; closed: true; replayed: boolean };
  };
  hostPrepareClose: {
    input: LedgerOperations["hostClose"]["input"];
    output: { id: string; state: "closing" | "closed" };
  };
  memberPrepare: {
    input:
      | { type: "request"; input: LedgerOperations["request"]["input"] }
      | { type: "hostClose"; input: LedgerOperations["hostClose"]["input"] }
      | { type: "hostPrepareClose"; input: LedgerOperations["hostPrepareClose"]["input"] }
      | { type: "hostStagePublication"; input: LedgerOperations["hostStagePublication"]["input"] }
      | { type: "hostBindPublications"; input: LedgerOperations["hostBindPublications"]["input"] }
      | {
          type: "hostConfirmPublication";
          input: LedgerOperations["hostConfirmPublication"]["input"];
        }
      | { type: "hostDeferPublication"; input: LedgerOperations["hostDeferPublication"]["input"] }
      | {
          type: "hostDiscardPublications";
          input: LedgerOperations["hostDiscardPublications"]["input"];
        }
      | { type: "hostSetCheckTopics"; input: LedgerOperations["hostSetCheckTopics"]["input"] }
      | { type: "hostRetireMember"; input: undefined };
    output:
      | { token: string; projection: MemberMutationProjection; retirements: TopicRecord[] }
      | { replay: unknown };
  };
  memberCommit: {
    input: { token: string };
    output: unknown;
  };
  memberUsage: {
    input: undefined;
    output: { storedBytes: number };
  };
  publication: {
    input: { id: string; expectedRevision?: number };
    output: TopicRecord;
  };

  request: {
    input: {
      request: Request;
      now: number;
      caller?: Pick<SessionRef, "sessionKey" | "sessionId">;
      observationSource?: TopicObservationSource;
      /** The producer automation whose add/update/merge marks the topic as its own. */
      automationId?: string;
      enabledCheckerIds?: readonly string[];
      includeDueCount?: true;
      overflowCheckerId?: string;
      mainSession?: Pick<SessionRef, "sessionKey" | "sessionId">;
      verifiedReceipt?: CompletionReceipt;
    };
    output: unknown;
  };
  matchMessage: {
    input: { ownerText: string; caller: Pick<SessionRef, "sessionKey" | "sessionId"> };
    output: { id: string; expectedRevision: number; completionId: string } | undefined;
  };
};

const publicationPageSchema = object({
  automationId: Type.Optional(nonblank(128)),
  runId: Type.Optional(nonblank(128)),
  includeConfirmed: Type.Optional(Type.Boolean()),
  activeOfferAtMs: Type.Optional(timestamp),
  recoveryOnly: Type.Optional(Type.Boolean()),
  limit: Type.Integer({ minimum: 1, maximum: 50 }),
  after: Type.Optional(object({ createdAtMs: timestamp, operationId: nonblank(128) })),
});

export function validatePublicationPage(input: LedgerOperations["memberPublications"]["input"]) {
  if (!Check(publicationPageSchema, input)) {
    throw new Error("Research publication pages require a valid cursor and 1 to 50 operations.");
  }
}

export type MemberMutationProjection = {
  kind: "research-member-storage-v1";
  beforeBytes: number;
  afterBytes: number;
  growthBytes: number;
  retirementBytes: number;
};

export type MemberCommittedBytes = {
  kind: "research-member-storage-v1";
  memberId: string;
  laneId: string;
  beforeBytes: number;
  afterBytes: number;
};

const actionSchemas = requestSchema.anyOf;
const declaredArgumentNames = new Set<string>();
function collectArgumentNames(schema: TSchema) {
  if (Type.IsObject(schema)) {
    for (const [name, field] of Object.entries(schema.properties)) {
      declaredArgumentNames.add(name);
      collectArgumentNames(field);
    }
  } else if (Type.IsArray(schema)) {
    collectArgumentNames(schema.items);
  } else if (Type.IsUnion(schema)) {
    schema.anyOf.forEach(collectArgumentNames);
  }
}
collectArgumentNames(requestSchema);
collectArgumentNames(memberResearchModelParameters);

export function isResearchArgumentName(name: string) {
  return declaredArgumentNames.has(name);
}
const categoryHint = "it only filters lookup and due; label a topic with tags";
const unknownNameLimit = 8;
const unknownNameLength = 64;

export function researchLookupIdsSchema(input: unknown) {
  if (
    typeof input !== "object" ||
    input === null ||
    !("action" in input) ||
    input.action !== "lookup" ||
    Object.hasOwn(input, "id") ||
    !("ids" in input)
  ) {
    return undefined;
  }
  return "full" in input &&
    input.full === true &&
    Array.isArray(input.ids) &&
    input.ids.length === 1
    ? fullLookupByIds
    : exactLookupBatch;
}

// The provider schema is flat and cannot show per-action requirements, so a rejection names the repair.
// The validator stops after a few errors per call and a flat call with many wrong fields uses them all
// before it reports the summary, so missing and unknown fields come from the action's own property list
// and every field is validated alone.
export function describeInvalidRequest(
  value: unknown,
  audience: "request" | "member-reply" | "telemetry" = "request",
): string {
  const input = typeof value === "object" && value !== null ? value : undefined;
  const action = input && "action" in input ? input.action : undefined;
  if (
    audience === "member-reply" &&
    action === "lookup" &&
    input &&
    (("id" in input && "ids" in input) || ("queries" in input && ("id" in input || "ids" in input)))
  ) {
    return "Invalid research_topics lookup arguments. Send id with optional full, ids alone for summaries, or queries for search.";
  }
  const batchCheck = action === "record_check" && input && Object.hasOwn(input, "updates");
  const nativeCheck = action === "record_check" && input && Object.hasOwn(input, "checks");
  const nativeMerge = action === "merge" && input && Object.hasOwn(input, "updates");
  const groupedMerge = action === "merge" && input && Object.hasOwn(input, "merges");
  const groupedCompletion = action === "complete" && input && Object.hasOwn(input, "completions");
  const member = audience !== "request";
  const checkSchema =
    action === "record_check"
      ? nativeCheck
        ? memberCheckInput
        : batchCheck
          ? member
            ? memberBatchCheck
            : checkBatch
          : member
            ? memberFlatCheck
            : flatCheck
      : undefined;
  const schema =
    checkSchema ??
    (groupedMerge
      ? memberMergeBatch
      : groupedCompletion
        ? memberCompleteBatch
        : nativeMerge
          ? memberMergeInput
          : action === "lookup" && input && Object.hasOwn(input, "id")
            ? exactLookup
            : (researchLookupIdsSchema(input) ??
              (action === "lookup" && input && Object.hasOwn(input, "after")
                ? lookupBrowsePage
                : actionSchemas.find(
                    (candidate) => candidate.properties.action.const === action,
                  ))));
  if (!input || !schema) {
    const names = new Set(actionSchemas.map((candidate) => candidate.properties.action.const));
    return `Invalid research_topics arguments: action must be one of ${[...names].join(", ")}.`;
  }
  const missing: string[] = [];
  const unknown: string[] = [];
  const allowed = new Map<string, string[]>();
  const choices = new Map<string, string[]>();
  const invalid = new Map<string, string[]>();
  const join = (...parts: string[]) => parts.filter(Boolean).join(".");
  const isObservation = (field: string) =>
    field === "observation" || field.endsWith(".observation");
  const isBrief = (field: string) => field === "brief" || field.endsWith(".brief");
  const hints = new Set<string>();
  const addUnknown = (where: string, names: string[]) => {
    const visible = audience === "request" ? names : names.filter(isResearchArgumentName);
    if (audience === "member-reply" && action !== "list" && action !== "lookup") {
      if (visible.includes("status")) {
        hints.add(`To close a topic, send ${memberCompleteShape}.`);
        hints.add(
          "If you need the current revision, look up the topic and copy revision to expectedRevision.",
        );
        hints.add('For an owner correction, send {action:"reopen", id, expectedRevision}.');
      }
      if (
        action === "record_check" &&
        visible.some(
          (name) =>
            Object.hasOwn(memberChanges.properties, name) &&
            !Object.hasOwn(memberChecks.items.properties, name),
        )
      ) {
        hints.add(
          `To edit a topic, send {action:"update", updates:[{id, expectedRevision, changes}]}.`,
        );
      }
    }
    for (const name of visible.slice(0, unknownNameLimit)) {
      const shown =
        name.length > unknownNameLength ? `${name.slice(0, unknownNameLength)}...` : name;
      unknown.push(
        name === "category" ? `${join(where, shown)} (${categoryHint})` : join(where, shown),
      );
    }
    const hidden = names.length - visible.length;
    if (hidden > 0) {
      unknown.push(`${hidden} unexpected field${hidden === 1 ? "" : "s"}`);
    }
    if (visible.length > unknownNameLimit) {
      unknown.push(`and ${visible.length - unknownNameLimit} more${where ? ` in ${where}` : ""}`);
    }
  };
  const check = (field: TSchema, fieldValue: unknown, where: string) => {
    for (const error of Errors(field, fieldValue)) {
      const at = join(where, error.instancePath.slice(1).replaceAll("/", "."));
      if (error.keyword === "required") {
        missing.push(...error.params.requiredProperties.map((name) => join(at, name)));
      } else if (error.keyword === "additionalProperties") {
        addUnknown(at, error.params.additionalProperties);
      } else if (error.keyword === "const") {
        choices.set(at, [...(choices.get(at) ?? []), JSON.stringify(error.params.allowedValue)]);
      } else if (error.keyword !== "boolean" && error.keyword !== "anyOf") {
        const message =
          audience === "member-reply" &&
          error.keyword === "maxLength" &&
          (isObservation(at) || isBrief(at)) &&
          typeof fieldValue === "string"
            ? `was ${Buffer.byteLength(fieldValue)} UTF-8 bytes; shorten it to at most ${isObservation(at) ? memberFindingWriteBytes : memberBriefWriteBytes} UTF-8 bytes and retry`
            : error.message;
        invalid.set(at, [...(invalid.get(at) ?? []), message]);
      }
    }
  };
  const inspect = (shape: TObject, fields: object, where: string) => {
    for (const [name, field] of Object.entries(shape.properties)) {
      if (!Type.IsOptional(field) && !Object.hasOwn(fields, name)) {
        missing.push(join(where, name));
      }
    }
    const entries: [string, unknown][] = Object.entries(fields);
    const extra = entries
      .map(([name]) => name)
      .filter((name) => !Object.hasOwn(shape.properties, name));
    if (extra.length > 0) {
      addUnknown(where, extra);
      allowed.set(
        where,
        Object.keys(shape.properties).filter((name) => name !== "action"),
      );
    }
    for (const [name, fieldValue] of entries) {
      const field = Object.hasOwn(shape.properties, name) ? shape.properties[name] : undefined;
      if (!field) {
        continue;
      }
      if (
        Type.IsObject(field) &&
        typeof fieldValue === "object" &&
        fieldValue !== null &&
        !Array.isArray(fieldValue)
      ) {
        inspect(field, fieldValue, join(where, name));
      } else if (Type.IsArray(field) && Type.IsObject(field.items) && Array.isArray(fieldValue)) {
        // Batched items get the same field-level detail as a single object.
        const at = join(where, name);
        const itemShape = field.items;
        check(Type.Array(Type.Unknown(), { ...field, items: undefined }), fieldValue, at);
        fieldValue.forEach((item: unknown, index) => {
          if (typeof item === "object" && item !== null && !Array.isArray(item)) {
            inspect(itemShape, item, join(at, String(index)));
          } else {
            check(itemShape, item, join(at, String(index)));
          }
        });
      } else {
        check(field, fieldValue, join(where, name));
      }
    }
  };
  inspect(schema, input, "");
  if (
    audience === "member-reply" &&
    action === "update" &&
    unknown.some((name) => name === "id" || /^updates\.\d+\.changes\.full$/u.test(name))
  ) {
    return 'Invalid research_topics update arguments. Send {action:"update", updates:[{id, expectedRevision, changes:{...}}]} with only edited topic fields in changes.';
  }
  for (const [where, values] of choices) {
    invalid.set(where, [`must be one of ${values.join(", ")}`, ...(invalid.get(where) ?? [])]);
  }
  const parts = [`Invalid research_topics ${schema.properties.action.const} arguments.`];
  if (missing.length > 0) {
    parts.push(`Missing: ${missing.join(", ")}.`);
  }
  if (unknown.length > 0) {
    parts.push(`Unknown: ${unknown.join(", ")}.`);
  }
  parts.push(...hints);
  if (
    audience === "member-reply" &&
    missing.some((name) => /(?:^|\.)(?:expectedRevision|sourceRevision)$/u.test(name))
  ) {
    parts.push(
      action === "source_set"
        ? "Use source_list and copy revision to expectedRevision."
        : "Look up each topic and copy revision to expectedRevision or sourceRevision.",
    );
  }
  if (action === "record_check" && member) {
    parts.push(`Send ${memberCheckShape}. Put check fields directly in each item.`);
  }
  for (const [where, fields] of allowed) {
    parts.push(`Allowed${where ? ` in ${where}` : ""}: ${fields.join(", ")}.`);
  }
  if (invalid.size > 0) {
    const problems = [...invalid].slice(0, 5).map(([where, reasons]) => {
      return `${where || "arguments"} ${reasons.join(" or ")}`;
    });
    parts.push(`Invalid: ${problems.join("; ")}.`);
  }
  if ([...invalid.keys()].some(isObservation)) {
    parts.push(
      audience === "member-reply"
        ? `Use one nonblank observation of at most ${memberFindingWriteBytes} UTF-8 bytes, or omit it.`
        : observationGuidance,
    );
    if (action === "record_check") {
      parts.push(checkObservationGuidance);
    }
  }
  if (action === "update" && (missing.includes("updates") || invalid.has("updates"))) {
    parts.push(`Send ${updateShape}. Put each topic's changed fields inside changes.`);
  }
  if (batchCheck && !member) {
    parts.push(`Send ${checkShape}. Put check fields directly in each item, not inside changes.`);
  }
  if (schema === exactLookupBatch && "full" in input && input.full === true) {
    parts.push("For full:true, send one ID as id. For several summaries, send ids and omit full.");
  }
  return parts.join(" ");
}

export function parseResearchRequestShape(value: unknown, member = false) {
  if (
    Check(requestSchema, value) ||
    (member && (Check(memberBatchCheck, value) || Check(memberFlatCheck, value)))
  ) {
    return value;
  }
  throw new Error(describeInvalidRequest(value, member ? "member-reply" : "request"));
}

export function requireUniqueResearchUpdates(
  action: "update" | "record_check",
  updates: readonly { id: string }[],
) {
  if (new Set(updates.map(({ id: topicId }) => topicId)).size !== updates.length) {
    throw new ResearchCheckRefusal(action === "update" ? "duplicateUpdate" : "duplicateCheck");
  }
}

export function parseRequest(input: unknown, member = false): Request {
  const value = parseResearchRequestShape(input, member);
  if (value.action === "lookup") {
    if ("id" in value) {
      if (
        (value.beforeFinding !== undefined && !value.full) ||
        (value.skipAtFinding !== undefined && value.beforeFinding === undefined)
      ) {
        throw new Error("Research history continuation requires full:true and beforeFinding.");
      }
      return value;
    }
    if ("ids" in value) {
      return value.full ? { action: "lookup", id: value.ids[0], full: true } : value;
    }
    if ("after" in value) {
      return { action: "list", status: value.status, limit: value.limit, after: value.after };
    }
    if (!value.queries && value.automationId === undefined && value.purpose === undefined) {
      if (value.sessionKey !== undefined || value.category !== undefined) {
        throw new ResearchCheckRefusal("lookupScope");
      }
      return { action: "list", status: value.status, limit: value.limit };
    }
  }
  if (value.action === "update" || (value.action === "record_check" && "updates" in value)) {
    requireUniqueResearchUpdates(value.action, value.updates);
  }
  const fields: [string, { brief?: string; notes?: string }][] =
    value.action === "add"
      ? [["notes", value]]
      : value.action === "merge"
        ? [["changes.notes", value.changes]]
        : value.action === "update"
          ? value.updates.map((update, index) => [`updates.${index}.changes.notes`, update.changes])
          : [];
  for (const [field, { brief, notes }] of fields) {
    if (brief !== undefined && Buffer.byteLength(brief, "utf8") > 65_536) {
      throw new ResearchCheckRefusal(member ? "memberBriefTooLarge" : "briefTooLarge");
    }
    const notesLength = notes !== undefined && notes.length > notesLimit ? [...notes].length : 0;
    if (notesLength > notesLimit) {
      throw new ResearchCheckRefusal(
        "notesTooLong",
        notesRefusalMessage(
          `${value.action} arguments. ${field}`,
          notesLength.toLocaleString("en-US"),
        ),
      );
    }
  }
  return value;
}

export function hasTopicEnd(fields: {
  completionRule?: string | null;
  expiresAtMs?: number | null;
}) {
  const rule = fields.completionRule?.trim();
  return (
    fields.expiresAtMs != null || Boolean(rule && !/^waiting for (?:an )?update[.!]?$/iu.test(rule))
  );
}

export const researchInactivityRule = "Close after 14 days without new information.";
export const researchInactivityMs = 14 * 24 * 60 * 60 * 1000;
export function usesResearchInactivity(rule: string | null | undefined) {
  return rule?.endsWith(researchInactivityRule) ?? false;
}
/** The goal part of a rule once an explicit deadline replaces the inactivity date. */
export function researchDeadlineRule(rule: string | null) {
  return usesResearchInactivity(rule)
    ? rule!.slice(0, -researchInactivityRule.length).trim() || null
    : rule;
}

/**
 * The one close-date rule. A topic Grogu started (origin other than owner) closes at the earlier
 * of its natural deadline and 14 days after its last new information; when the inactivity date
 * governs, its rule carries the inactivity sentence so new information can extend it. Topics that
 * close with their automation are exempt. Owner topics get the inactivity date only without an end.
 */
export function researchTopicEnd(
  topic: Pick<
    Topic,
    "origin" | "completionRule" | "expiresAtMs" | "createdAtMs" | "lastFindingAtMs"
  >,
  now: number,
  newInformation = false,
): Pick<Topic, "completionRule" | "expiresAtMs"> {
  const kept = { completionRule: topic.completionRule, expiresAtMs: topic.expiresAtMs };
  const inactivity = usesResearchInactivity(topic.completionRule);
  const inactiveAtMs =
    (newInformation ? now : (topic.lastFindingAtMs ?? topic.createdAtMs)) + researchInactivityMs;
  if (inactivity) {
    return {
      ...kept,
      expiresAtMs: topic.expiresAtMs != null && !newInformation ? topic.expiresAtMs : inactiveAtMs,
    };
  }
  if (
    readResearchAutomationEndId(topic.completionRule) ||
    (topic.origin === "owner"
      ? hasTopicEnd(topic)
      : topic.expiresAtMs != null && topic.expiresAtMs <= inactiveAtMs)
  ) {
    return kept;
  }
  const goal = hasTopicEnd({ completionRule: topic.completionRule, expiresAtMs: null })
    ? topic.completionRule!.trim().slice(0, 2_000 - researchInactivityRule.length - 1)
    : "";
  return {
    completionRule: goal ? `${goal} ${researchInactivityRule}` : researchInactivityRule,
    expiresAtMs: inactiveAtMs,
  };
}
export function researchAutomationEndRule(automationId: string) {
  return `Close when automation ${automationId} completes or is deleted.`;
}
export function readResearchAutomationEndId(rule: string | null) {
  return /^Close when automation ([a-f0-9-]{36}) completes or is deleted\.$/u.exec(rule ?? "")?.[1];
}

export function requireTopicEnd(fields: Parameters<typeof hasTopicEnd>[0]) {
  if (!hasTopicEnd(fields)) {
    throw new ResearchCheckRefusal("topicEndRequired");
  }
}

const lookupDescription =
  `lookup with only id reads one full topic; without queries or other scope it lists topics (pass nextCursor as after). Batch up to ${researchBatchLimit} search texts or ids in queries (limit per query, default 8, max 50). ` +
  "Use automationId alone or with queries to filter topics that automation added or updated. " +
  "The result lists each topic once in topics, and results gives {query, match, ids} per query. ";
const toolIntroduction =
  "Internal shared Research Topics owner; no routine ledger narration to the user. ";
const sharedEditingDescription =
  "add needs a new stable slug id and title. Set a concise shortTitle of at most 40 characters for new topics. " +
  `update uses ${updateShape}, with 1 to ${researchBatchLimit} items. Each item patches only the fields inside changes. All items apply together or none do. Batch related updates into one call. ` +
  "notes is a short lookup summary (max 2,000 characters); each write replaces it, so never append history; details and history go in brief. On conflict reread " +
  "and reconcile, never blindly replay. ";

const personalSessionsDescription =
  "merge also requires sourceRevision and reconciled title/brief; it unions links and returns affectedSessionRefs for you to update those sessions. New sessionRefs " +
  "must be your current conversation; existing refs survive updates/merges. To receive updates on an existing " +
  "topic your conversation did not add, call link_session with only id after you contribute to it (add already " +
  "links you; scheduled runs cannot link). sourceIds are " +
  "provider budgets, not conversations. No claims: overlapping research is allowed. " +
  "Intake runs bounded new-evidence passes; only the research worker advances old topics. ";

const checkInputDescription =
  `record_check uses ${checkShape}; checks apply together or not at all. ` +
  "Supply one unique operationId for the call. " +
  "Put the result and next step in observation, not in separate fields. Use update for topic edits; do not send edit or completion fields with record_check. ";

const sharedSchedulingDescription = (observationActions: string) =>
  "Work through due topics in the order returned. " +
  checkInputDescription +
  "A check preserves content and keeps unfinished work ready. " +
  "To start monitoring, send an actual monitoringReason and nextDueAtMs. To keep an existing schedule in record_check, set workState monitoring. Ready and waiting take neither field. There is no default timer. " +
  "Use the goal's actual natural deadline or a concrete completionRule. Topics Grogu starts close at the earlier of their natural deadline and 14 days after their last new information; give news and one-off events a short expiresAtMs tied to the event, and set expiresAtMs to now when a topic is no longer relevant. An owner topic without either closes after 14 days without new information. In record_check, send newInformation:true only with an observation that states a finding new to the topic. Routine checks do not extend that deadline. " +
  `On ${observationActions}: ${observationGuidance} Record what the source checked or found and the next useful step; put update observations inside each item's changes. The host adds the source and time. Read the topic's observations first; don't redo another run's work unless something changed or a gap remains. ` +
  "If due returns a topic at or past expiresAtMs, use record_check without fetching, posting, or claiming the goal was achieved. An expired topic keeps its evidence and does not request more work. ";

const sourceBudgetDescription =
  "For a source with an explicit budget, use source_attempt with the provider id from source_list, never a topic id. If denied do not fetch that source. Record its attemptId via source_result " +
  "(ok/throttled/error/skipped, retryAfterMinutes for Retry-After). ";

export const toolDescription =
  toolIntroduction +
  lookupDescription +
  "category only filters lookup/due by tag, so label topics with tags. " +
  "Review semantic equivalence in this turn, get the full brief, then add/update/merge. " +
  sharedEditingDescription +
  personalSessionsDescription +
  sharedSchedulingDescription("add, update, merge, or record_check") +
  "Use the provider budget before each fetch. " +
  sourceBudgetDescription +
  "complete freezes the topic with a reason and resolves configured Main itself. " +
  "For an explicit owner correction, reopen with expectedRevision, then update the returned revision; " +
  "this invalidates the old completion. Ordinary producer updates must not reopen automatically. " +
  "post_update writes a visible message to one recorded source session through the native transcript " +
  "owner; supply its sessionKey/sessionId, message, operationId, and completionId for a closing update. " +
  "notify_main sends a text candidate to configured Main; keep its returned runId, never blindly resend. " +
  "For completion, Main uses prepare_text with its final ownerText, then the normal message tool to " +
  "the configured owner route. Native successful message receipts settle that obligation. " +
  "Main can recover with confirm_completion, which finds the prepared wording in its recent " +
  "native history; no model-supplied delivery claim is accepted. finalize never deletes unconfirmed destinations. forget takes only id and expectedRevision; it is immediate permanent " +
  "deletion only for an explicit owner request, never a completion-verification workaround. " +
  "No archives, source fetches, or per-topic jobs are created.";

const memberEditingDescription =
  "Lookup: queries returns match indexes from 0; ids reads summaries; id with full:true reads one topic. Do not mix forms. Pass nextFinding for older findings. " +
  "For add, give a title and a deadline or completion rule. The host sets the ID. " +
  "Read before editing or closing; the host can reuse the revision read this turn. Reread on conflict. " +
  "Batch update with updates [{id, changes}], merge with merges [{id, sourceId, changes}], and complete with completions [{id, reason}]. Check each receipt. " +
  `Keep brief current (max ${memberBriefWriteBytes} UTF-8 bytes) and notes short. ` +
  "Set expiresAtMs to the natural deadline, or now if the topic is obsolete. ";
const memberCheckDescription =
  "record_check: checks [{id, observation}]. Set newInformation only for a new finding. " +
  'Set nextCheck to {atMs, reason} for a future check or "waiting" to wait for input. ' +
  "Record expired topics without fetching or posting. Use public web tools directly. " +
  sourceBudgetDescription;
const memberResultDescription =
  "When offered, use sessions_send for Main or a recorded linked chat, with exactly one topic ID. " +
  "Read the topic and stage permitted posts before complete. Each completion needs id and reason; the host can use the read revision and saves the reason in History. ";

export const memberToolDescription =
  "Find and maintain Research topics. Update a matching topic only with new facts. Do not guess. " +
  memberEditingDescription +
  "Look up goals before adding. Merge only duplicates: read both with full:true, pass sourceId to remove and one updates item with a title and a brief preserving older facts. " +
  "Use link_session only for the current chat. Scheduled runs cannot add links. " +
  "If the member says they already booked, use lookup for the matching active topic before replying. Match the item and dates. A quoted post is not confirmation. " +
  "In that case, complete only if the booking meets the goal. Expire an obsolete watch and record why. Ask if the match is unclear. " +
  "Reopen only on an explicit member correction, then use the returned revision. " +
  "An assigned automation checks its linked topics. Managed Research checks the rest. " +
  memberCheckDescription +
  memberResultDescription;
