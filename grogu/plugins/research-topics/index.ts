import { createHash } from "node:crypto";
import path from "node:path";
import {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isCronSessionKey, isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Check } from "typebox/value";
import { createDelivery } from "./delivery.ts";
import {
  isResearchMemberBinding,
  ResearchLedger,
  type MemberMutationAdmission,
  type MemberRetirementAdmission,
  type ResearchMemberBinding,
} from "./ledger.ts";
import {
  type LedgerOperations,
  researchTopicPageBytes,
  hasResearchCheckSchedule,
  memberCheckInput,
  memberCompleteBatch,
  memberEditSchedule,
  memberMergeBatch,
  memberMergeInput,
  memberToolDescription,
  memberToolSchema,
  parseResearchRequestShape,
  parseRequest,
  producerActions,
  producerToolSchema,
  readResearchCheckRefusal,
  requireUniqueResearchUpdates,
  researchReadActions,
  toolSchema,
  toolDescription,
} from "./schema.ts";
import { topicPreview } from "./topic-preview.ts";

export default definePluginEntry({
  id: "research-topics",
  name: "Research Topics",
  description: "Private research briefs with fair rounds and shared source limits.",
  register(api) {
    const delivery = createDelivery(api);
    const memberScoped = api.pluginConfig?.ledgerMode === "member";
    const sending = new Map<
      string,
      {
        completion: NonNullable<LedgerOperations["matchMessage"]["output"]>;
        sessionKey: string;
        runId?: string;
      }
    >();
    const callKey = (sessionKey: string, sessionId: string, toolCallId: string) =>
      JSON.stringify([sessionKey, sessionId, toolCallId]);
    let retired = false;
    let personalLedger: ResearchLedger | undefined;
    const assertActive = () => {
      if (retired) {
        throw new Error("Research Topics plugin stopped. Retry after the plugin starts.");
      }
    };
    const personal = () => {
      assertActive();
      if (!api.runtimeSource) {
        throw new Error("Research Topics requires plugin runtimeSource metadata.");
      }
      personalLedger ??= new ResearchLedger(
        path.join(api.runtime.state.resolveStateDir(), "research-topics", "ledger.sqlite"),
        api.runtimeSource,
      );
      return personalLedger;
    };
    const stop = async () => {
      retired = true;
      sending.clear();
      await personalLedger?.close();
    };
    api.lifecycle.registerRuntimeLifecycle({
      id: "research-topics",
      cleanup: ({ reason, sessionKey, runId }) => {
        for (const [key, pending] of sending) {
          if (runId ? pending.runId === runId : sessionKey && pending.sessionKey === sessionKey) {
            sending.delete(key);
          }
        }
        return sessionKey === undefined &&
          runId === undefined &&
          (reason === "restart" || reason === "disable")
          ? stop()
          : undefined;
      },
    });
    api.registerService({ id: "research-topics", start: () => {}, stop });
    api.on("before_tool_call", async (event, context) => {
      const toolCallId = event.toolCallId ?? context.toolCallId;
      if (
        memberScoped ||
        !delivery ||
        event.toolName !== "message" ||
        event.params.action !== "send" ||
        typeof event.params.message !== "string" ||
        !context.sessionKey ||
        !context.sessionId ||
        !toolCallId
      ) {
        return;
      }
      const caller = { sessionKey: context.sessionKey, sessionId: context.sessionId };
      if (!delivery.isMain(caller)) {
        return;
      }
      const ownerText = event.params.message;
      const completion = await personal().run(
        (scope) =>
          scope.execute({
            type: "matchMessage",
            input: { ownerText, caller },
          }),
        assertActive,
        false,
      );
      assertActive();
      if (completion) {
        sending.set(callKey(caller.sessionKey, caller.sessionId, toolCallId), {
          completion,
          sessionKey: caller.sessionKey,
          runId: context.runId,
        });
      }
    });
    api.on("after_tool_call", async (event, context) => {
      const toolCallId = event.toolCallId ?? context.toolCallId;
      if (
        memberScoped ||
        !delivery ||
        event.toolName !== "message" ||
        !context.sessionKey ||
        !context.sessionId ||
        !toolCallId
      ) {
        return;
      }
      const caller = { sessionKey: context.sessionKey, sessionId: context.sessionId };
      const key = callKey(caller.sessionKey, caller.sessionId, toolCallId);
      const pending = sending.get(key);
      sending.delete(key);
      if (!pending || event.error) {
        return;
      }
      const receipt = delivery.receipt(event.params, event.result, caller, toolCallId, Date.now());
      if (!receipt) {
        return;
      }
      const main = await delivery.mainSession(assertActive);
      if (main.sessionId !== caller.sessionId) {
        throw new Error("Main changed before its completion receipt was recorded.");
      }
      await personal().run(
        (scope) =>
          scope.execute({
            type: "request",
            input: {
              request: {
                action: "confirm_completion",
                ...pending.completion,
                toolCallId,
              },
              caller,
              now: Date.now(),
              verifiedReceipt: receipt,
            },
          }),
        assertActive,
        true,
      );
    });
    api.registerTool(
      {
        contextVersion: 2,
        create: (context): AnyAgentTool | null => {
          if (context.sessionKey && isIncognitoSessionKey(context.sessionKey)) {
            return null;
          }
          const binding = context.toolRuntimeBindings?.["research-topics"];
          if (memberScoped && !isResearchMemberBinding(binding)) {
            return null;
          }
          const member = memberScoped && isResearchMemberBinding(binding) ? binding : undefined;
          return createResearchTopicsTool(
            context,
            assertActive,
            member ? { member } : { delivery, personal },
          );
        },
      },
      {
        optional: true,
        declarations: ({ sessionKey, policy }) => {
          if (sessionKey && isIncognitoSessionKey(sessionKey)) {
            return [];
          }
          if (!memberScoped) {
            return [declareResearchTopicsTool(false)];
          }
          if (policy === false) {
            return [];
          }
          if (!policy || typeof policy !== "object" || !("kind" in policy)) {
            return undefined;
          }
          return policy.kind === "member" || policy.kind === "producer"
            ? [declareResearchTopicsTool(true, policy.kind === "producer")]
            : undefined;
        },
      },
    );
  },
});

function declareResearchTopicsTool(memberScoped: boolean, producer = false) {
  return {
    name: "research_topics",
    description: memberScoped ? memberToolDescription : toolDescription,
    parameters: producer ? producerToolSchema : memberScoped ? memberToolSchema : toolSchema,
  };
}

function fullTopicLookupPage(
  topic: Record<string, unknown>,
  beforeFinding?: number,
  skipAtFinding?: number,
) {
  const { observations, ...fields } = topic;
  if (
    !Array.isArray(observations) ||
    !observations.every(
      (entry: unknown): entry is { atMs: number } =>
        isRecord(entry) && typeof entry.atMs === "number",
    )
  ) {
    throw new Error("Research lookup returned invalid findings.");
  }
  const findings = observations;
  const identity = { id: fields.id, revision: fields.revision };
  let base = beforeFinding === undefined ? fields : identity;
  if (Buffer.byteLength(JSON.stringify(base)) > researchTopicPageBytes - 512) {
    const { id, revision, title, status, brief, ...omitted } = fields;
    const excerpt = typeof brief === "string" ? topicPreview(brief, 12_000, true) : "";
    base = {
      id,
      revision,
      title,
      status,
      brief: excerpt,
      ...(excerpt !== brief && { briefTruncated: true }),
      omittedFields: Object.keys(omitted),
    };
  }
  const skip =
    beforeFinding === undefined
      ? 0
      : findings.filter(({ atMs }) => atMs > beforeFinding).length +
        (skipAtFinding ?? findings.filter(({ atMs }) => atMs === beforeFinding).length);
  const page = findings.slice(skip);
  while (true) {
    const remainingFindings = findings.length - skip - page.length;
    const boundary = page.at(-1) ?? findings[skip];
    const reply = {
      ...base,
      observations: page,
      ...(remainingFindings > 0 &&
        boundary && {
          remainingFindings,
          nextFinding: {
            beforeFinding: boundary.atMs,
            skipAtFinding: findings
              .slice(0, skip + page.length)
              .filter(({ atMs }) => atMs === boundary.atMs).length,
          },
        }),
    };
    if (Buffer.byteLength(JSON.stringify(reply)) <= researchTopicPageBytes) {
      return reply;
    }
    page.pop();
  }
}

export function createResearchTopicsTool(
  context: Pick<
    OpenClawPluginToolContext<2>,
    "sessionKey" | "sessionId" | "assertInvocationCurrent" | "assertInputCommitAllowed"
  >,
  assertActive: () => void,
  binding:
    | { member: ResearchMemberBinding }
    | { delivery: ReturnType<typeof createDelivery>; personal: () => ResearchLedger },
): AnyAgentTool {
  const member = "member" in binding ? binding.member : undefined;
  const selectedDelivery = "member" in binding ? binding.member.delivery : binding.delivery;
  const ledger = "member" in binding ? () => binding.member.ledger : binding.personal;
  const resultScope = member?.resultScope;
  const canComplete = Boolean(member?.retainCompletion);
  const memberCheckRunId = member?.checkRunId;
  const seenRevisions = member?.observedRevisions;
  const withRevision = (value: Record<string, unknown>, useObserved = true) => {
    if (typeof value.id !== "string" || Object.hasOwn(value, "expectedRevision")) {
      return value;
    }
    if (Object.hasOwn(value, "revision")) {
      const { revision, ...fields } = value;
      return { ...fields, expectedRevision: revision };
    }
    const revision = useObserved ? seenRevisions?.get(value.id) : undefined;
    return revision === undefined ? value : { ...value, expectedRevision: revision };
  };
  const withSchedule = (value: Record<string, unknown>) => {
    const { nextCheck, ...fields } = value;
    if (
      !Check(memberEditSchedule, nextCheck) ||
      ["workState", "nextDueAtMs", "monitoringReason"].some((key) => Object.hasOwn(fields, key))
    ) {
      return value;
    }
    if (typeof nextCheck === "object") {
      return { ...fields, nextDueAtMs: nextCheck.atMs, monitoringReason: nextCheck.reason };
    }
    return { ...fields, workState: nextCheck };
  };
  const prepareEdit = (value: Record<string, unknown>) =>
    withRevision({
      ...value,
      ...(isRecord(value.changes) && { changes: withSchedule(value.changes) }),
    });
  const prepareCheck = (value: Record<string, unknown>) => {
    const { changes, ...fields } = value;
    return isRecord(changes) &&
      !Object.keys(changes).some(
        (key) =>
          Object.hasOwn(fields, key) ||
          ["id", "revision", "expectedRevision", "action", "operationId"].includes(key),
      )
      ? { ...fields, ...changes }
      : value;
  };
  const prepareCheckWrite = (value: Record<string, unknown>) => {
    const fields = withSchedule(prepareCheck(value));
    // A routine retry must keep its operation ID even after the host sees the first receipt.
    return withRevision(fields, hasResearchCheckSchedule(fields));
  };
  const assertCurrent = () => {
    assertActive();
    context.assertInvocationCurrent();
    context.assertInputCommitAllowed?.();
    member?.assertCurrent();
  };
  const groupWrites = (value: unknown) => {
    if (Check(memberMergeBatch, value)) {
      return value.merges.map(({ sourceId, sourceRevision, ...edit }) => ({
        action: "merge" as const,
        ...prepareEdit(edit),
        id: edit.id,
        sourceId,
        sourceRevision: sourceRevision ?? seenRevisions?.get(sourceId),
      }));
    }
    if (Check(memberCompleteBatch, value)) {
      return value.completions.map((item) => ({
        ...withRevision(item),
        action: "complete" as const,
        id: item.id,
      }));
    }
    if (
      isRecord(value) &&
      value.action === "update" &&
      Array.isArray(value.updates) &&
      value.updates.length > 1
    ) {
      const request = parseResearchRequestShape(value, true);
      if (request.action === "update") {
        requireUniqueResearchUpdates(request.action, request.updates);
        return request.updates.map((item) => ({
          action: "update" as const,
          id: item.id,
          updates: [item],
        }));
      }
    }
    return undefined;
  };
  return {
    ...declareResearchTopicsTool(Boolean(member), member?.producer),
    label: "Research topics",
    ...(member && {
      prepareArguments(value: unknown) {
        if (!isRecord(value)) {
          return value;
        }
        if (value.action === "list") {
          const {
            action,
            status,
            purpose,
            limit,
            after,
            queries,
            automationId,
            category,
            sessionKey,
          } = value;
          return queries === undefined
            ? { action, status, purpose, limit, after }
            : after === undefined
              ? {
                  action: "lookup",
                  status,
                  purpose,
                  limit,
                  queries,
                  automationId,
                  category,
                  sessionKey,
                }
              : value;
        }
        if (value.action === "lookup" && Array.isArray(value.aliases) && !("queries" in value)) {
          const { aliases, ...fields } = value;
          return { ...fields, queries: aliases };
        }
        if (value.action === "lookup") {
          const { id, ids, queries } = value;
          const redundantIds =
            typeof id === "string" &&
            Array.isArray(ids) &&
            (ids.length === 0 || (ids.length === 1 && ids[0] === id));
          const emptySearch =
            (typeof id === "string" || (Array.isArray(ids) && ids.length > 0)) &&
            Array.isArray(queries) &&
            queries.length === 0;
          if (redundantIds || emptySearch) {
            const fields = { ...value };
            if (redundantIds) {
              delete fields.ids;
            }
            if (emptySearch) {
              delete fields.queries;
            }
            return fields;
          }
        }
        if (value.action === "add") {
          const { category, newInformation, automationId, ...fields } = value;
          if (fields.title === undefined && typeof fields.shortTitle === "string") {
            fields.title = fields.shortTitle;
          }
          if (!Object.hasOwn(fields, "id") && typeof fields.title === "string") {
            const key = JSON.stringify([
              fields.title.trim().toLowerCase().normalize(),
              fields.brief,
              fields.completionRule,
              fields.expiresAtMs,
            ]);
            fields.id = `topic-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
          }
          if (
            typeof category === "string" &&
            (fields.tags === undefined || Array.isArray(fields.tags))
          ) {
            fields.tags = [...new Set([...(fields.tags ?? []), category])];
          } else if (Object.hasOwn(value, "category")) {
            fields.category = category;
          }
          if (Object.hasOwn(value, "newInformation") && typeof newInformation !== "boolean") {
            fields.newInformation = newInformation;
          }
          if (
            Object.hasOwn(value, "automationId") &&
            (member.observationSource?.kind !== "automation" ||
              member.observationSource.automationId !== automationId)
          ) {
            fields.automationId = automationId;
          }
          return withSchedule(fields);
        }
        if (value.action === "complete") {
          return withRevision(value);
        }
        if (value.action === "merge" && Check(memberMergeInput, value)) {
          const {
            updates: [target],
            sourceId,
            sourceRevision,
            action,
          } = value;
          return {
            action,
            ...prepareEdit(target),
            sourceId,
            sourceRevision: sourceRevision ?? seenRevisions?.get(sourceId),
          };
        }
        if (value.action === "update") {
          if (Array.isArray(value.updates)) {
            return {
              ...value,
              updates: value.updates.map((item: unknown) =>
                isRecord(item) ? prepareEdit(item) : item,
              ),
            };
          }
          if (!Object.hasOwn(value, "updates") && typeof value.id === "string") {
            const { action, id, expectedRevision, revision, ...changes } = value;
            const topic = {
              id,
              ...(Object.hasOwn(value, "expectedRevision") && { expectedRevision }),
              ...(Object.hasOwn(value, "revision") && { revision }),
              changes: Object.hasOwn(changes, "changes") ? changes.changes : changes,
            };
            if (
              Object.keys(changes).length > 0 &&
              (!Object.hasOwn(changes, "changes") || Object.keys(changes).length === 1)
            ) {
              return { action, updates: [prepareEdit(topic)] };
            }
          }
          return value;
        }
        if (value.action !== "record_check") {
          return value;
        }
        let input = value;
        if (Array.isArray(input.checks)) {
          input = {
            ...input,
            checks: input.checks.map((item: unknown) =>
              isRecord(item) ? prepareCheck(item) : item,
            ),
          };
        }
        if (Check(memberCheckInput, input)) {
          input = {
            action: input.action,
            updates: input.checks.map(prepareCheckWrite),
          };
        } else if (Array.isArray(input.updates)) {
          input = {
            ...input,
            updates: input.updates.map((item: unknown) =>
              isRecord(item) ? prepareCheckWrite(item) : item,
            ),
          };
        } else {
          input = prepareCheckWrite(input);
        }
        if (
          !memberCheckRunId ||
          Object.hasOwn(input, "operationId") ||
          !(typeof input.id === "string" || Array.isArray(input.updates))
        ) {
          return input;
        }
        // Key the host id on every check fact: a retry replays, while a different
        // check of the same topic in this run is a new operation, not a reuse refusal.
        const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
        const ordered = (fields: object) =>
          Object.entries(fields).toSorted(([a], [b]) => compare(a, b));
        const topicId = (item: unknown) =>
          item && typeof item === "object" && "id" in item && typeof item.id === "string"
            ? item.id
            : "";
        let checkFacts = ordered(input);
        if (Array.isArray(input.updates)) {
          const items: unknown[] = input.updates;
          const [only] = items;
          checkFacts =
            items.length === 1 && only && typeof only === "object"
              ? ordered({ ...only, action: input.action })
              : ordered({
                  ...input,
                  updates: items.toSorted((a, b) => compare(topicId(a), topicId(b))),
                });
        }
        const facts = JSON.stringify(
          [context.sessionId, memberCheckRunId, checkFacts],
          (_key, field: unknown) =>
            field && typeof field === "object" && !Array.isArray(field)
              ? Object.fromEntries(ordered(field))
              : field,
        );
        return {
          ...input,
          operationId: `host-check:${createHash("sha256").update(facts).digest("hex")}`,
        };
      },
    }),
    execute: async (_callId, value) => {
      assertCurrent();
      const group = member && groupWrites(value);
      const inputs = group?.map(({ id, ...item }) => ({
        id,
        request: parseResearchRequestShape(item.action === "update" ? item : { id, ...item }, true),
      }));
      const reply =
        member && inputs
          ? await member.withMutationAdmission(async (...admission) => {
              const topics = [];
              const receipts = [];
              for (const { id, request } of inputs) {
                try {
                  const result = await executeRequest(request, admission);
                  const receipt =
                    request.action === "update" && isRecord(result) && Array.isArray(result.topics)
                      ? result.topics[0]
                      : result;
                  if (!isRecord(receipt) || receipt.id !== id) {
                    throw new Error(
                      "Research write returned an invalid receipt. Reread before retrying.",
                    );
                  }
                  const { revision, status, mergedId, deleted, replayed } = receipt;
                  const compact = { id, revision, status, mergedId, deleted, replayed };
                  receipts.push(compact);
                  topics.push(request.action === "update" ? receipt : compact);
                } catch (error) {
                  assertCurrent();
                  admission[0]();
                  const refusal = readResearchCheckRefusal(error);
                  if (!refusal) {
                    throw error;
                  }
                  const receipt = { id, status: "refused", ...refusal };
                  topics.push(receipt);
                  receipts.push(receipt);
                }
              }
              return Buffer.byteLength(JSON.stringify({ topics })) <= researchTopicPageBytes
                ? { topics }
                : { topics: receipts, omittedDetails: true };
            })
          : await executeRequest(value);
      return { content: [{ type: "text", text: JSON.stringify(reply) }], details: reply };
    },
  };

  async function executeRequest(
    value: unknown,
    admission?: Parameters<Parameters<ResearchMemberBinding["withMutationAdmission"]>[0]>,
  ) {
    assertCurrent();
    let request = parseRequest(value, Boolean(member));
    if (
      member &&
      ["prepare_text", "confirm_completion", "finalize", "forget"].includes(request.action)
    ) {
      throw new Error("Member receipts and topic retirement are owned by the host.");
    }
    const producerCompletion = request.action === "complete" && canComplete;
    if (member?.producer && !producerActions.has(request.action) && !producerCompletion) {
      throw new Error(
        "Leave Research delivery, retirement, and due-queue selection to managed Research.",
      );
    }
    const caller = member
      ? member.conversation
      : context.sessionKey && context.sessionId
        ? { sessionKey: context.sessionKey, sessionId: context.sessionId }
        : undefined;
    if (
      request.action === "add" &&
      (member?.producer || (context.sessionKey && isCronSessionKey(context.sessionKey))) &&
      request.sessionRefs === undefined
    ) {
      request = { ...request, origin: "automation", sessionRefs: [] };
    }
    if (
      request.action === "link_session" &&
      context.sessionKey &&
      isCronSessionKey(context.sessionKey)
    ) {
      throw new Error(
        "Scheduled runs are not conversations and cannot link. Use post_update for recorded conversations.",
      );
    }
    const needsDelivery = [
      "complete",
      "post_update",
      "notify_main",
      "prepare_text",
      "confirm_completion",
    ].includes(request.action);
    const requireDelivery = () => {
      if (!selectedDelivery) {
        throw new Error(
          member
            ? "Research delivery is not available in this conversation. Leave the goal active and report the missing capability."
            : "Configure Research Topics delivery before using thread updates or Main handoffs.",
        );
      }
      selectedDelivery.authorize(caller);
      return selectedDelivery;
    };
    if (
      resultScope &&
      (request.action === "prepare_text" || request.action === "confirm_completion")
    ) {
      throw new Error(
        "Managed Research completion receipts are recorded by the host after native delivery.",
      );
    }
    if (needsDelivery && !resultScope && !producerCompletion) {
      requireDelivery();
    }
    if (
      (request.action === "prepare_text" || request.action === "confirm_completion") &&
      !requireDelivery().isMain(caller)
    ) {
      throw new Error("Only configured Main can prepare or confirm completion texts.");
    }
    const managedMain =
      resultScope && request.action === "notify_main"
        ? await resultScope.mainSession(assertCurrent)
        : undefined;
    const mainSession =
      (!member && request.action === "complete") ||
      (resultScope && request.action === "notify_main")
        ? managedMain
          ? { sessionKey: managedMain.sessionKey, sessionId: managedMain.sessionId }
          : await requireDelivery().mainSession(assertCurrent)
        : undefined;
    const publicationDestination =
      managedMain ??
      (resultScope && request.action === "post_update"
        ? await resultScope.resolveSession(
            { sessionKey: request.sessionKey, sessionId: request.sessionId },
            assertCurrent,
          )
        : undefined);
    const mutation = !researchReadActions.has(request.action);
    let recordMainPost: ((operationId: string) => void) | undefined;
    const executeWithAdmission = (
      assertAdmission: () => void,
      admitLedgerMutation?: MemberMutationAdmission,
      admitLedgerRetirement?: MemberRetirementAdmission,
    ) =>
      ledger().run(
        async (scope) => {
          if (
            resultScope &&
            (request.action === "post_update" || request.action === "notify_main")
          ) {
            assertCurrent();
            if (!publicationDestination) {
              throw new Error("Managed Research requires its native destination identity.");
            }
            if (resultScope.source.kind === "automation") {
              recordMainPost =
                request.action === "notify_main"
                  ? resultScope.authorizeMainPost?.(request.message)
                  : undefined;
              return scope.execute({
                type: "hostStagePublication",
                input: {
                  automationId: resultScope.source.automationId,
                  runId: resultScope.source.runId,
                  request,
                  mainSession,
                  destinationLifecycleRevision: publicationDestination.lifecycleRevision,
                  now: Date.now(),
                },
              });
            }
            throw new Error("Use sessions_send with one topic ID in topicIds.");
          }
          const enabledCheckerIds =
            request.action === "due" || request.action === "record_check"
              ? await member?.enabledCheckerIds?.()
              : undefined;
          const execute = (input: Partial<LedgerOperations["request"]["input"]> = {}) =>
            scope.execute({
              type: "request",
              input: {
                request,
                now: Date.now(),
                enabledCheckerIds,
                overflowCheckerId: member?.overflowCheckerId,
                caller,
                observationSource:
                  member?.observationSource ??
                  (caller
                    ? {
                        kind:
                          !member && isCronSessionKey(caller.sessionKey)
                            ? "scheduled-session"
                            : "chat",
                        sessionId: caller.sessionId,
                      }
                    : undefined),
                mainSession,
                ...(member?.producer &&
                  member.observationSource?.kind === "automation" && {
                    automationId: member.observationSource.automationId,
                  }),
                ...input,
              },
            });
          if (
            request.action === "post_update" ||
            request.action === "notify_main" ||
            request.action === "confirm_completion"
          ) {
            const topic = await scope.execute({
              type: "publication",
              input: { id: request.id, expectedRevision: request.expectedRevision },
            });
            assertCurrent();
            if (request.action === "notify_main") {
              return requireDelivery().notify(request, topic, assertCurrent);
            }
            if (request.action === "confirm_completion") {
              const verifiedReceipt = await requireDelivery().recoverReceipt(
                caller,
                topic,
                request.toolCallId,
                assertCurrent,
              );
              return execute({ verifiedReceipt });
            }
            const verifiedReceipt = await requireDelivery().post(request, topic, assertCurrent);
            return topic.status === "completion_pending"
              ? execute({ verifiedReceipt })
              : verifiedReceipt;
          }
          const result = await execute();
          return request.action === "prepare_text"
            ? { topic: result, route: requireDelivery().route }
            : result;
        },
        () => {
          assertCurrent();
          assertAdmission();
        },
        mutation,
        admitLedgerMutation,
        member && request.action === "complete"
          ? async ([topic]) => {
              if (!member.retainCompletion || !topic) {
                throw new Error("Member Research completion requires retained History admission.");
              }
              await member.retainCompletion(topic, request.reason, () => {
                assertCurrent();
                assertAdmission();
              });
            }
          : admitLedgerRetirement,
      );
    const details = admission
      ? await executeWithAdmission(...admission)
      : mutation && member
        ? await member.withMutationAdmission(
            async (assertAdmission, admitLedgerMutation, admitLedgerRetirement) => {
              return executeWithAdmission(
                assertAdmission,
                admitLedgerMutation,
                admitLedgerRetirement,
              );
            },
          )
        : await executeWithAdmission(() => {});
    if (
      request.action === "add" ||
      request.action === "update" ||
      request.action === "merge" ||
      request.action === "record_check" ||
      (request.action === "complete" && !(isRecord(details) && details.replayed))
    ) {
      member?.onTopicUpdated?.(
        request.action === "complete" ||
          (request.action === "record_check" &&
            isRecord(details) &&
            (Array.isArray(details.topics) ? details.topics : [details]).some(
              (topic: unknown) => isRecord(topic) && !topic.skipped && !topic.replayed,
            )),
      );
    }
    if (
      isRecord(details) &&
      details.status === "staged" &&
      typeof details.operationId === "string"
    ) {
      recordMainPost?.(details.operationId);
    }
    let reply = details;
    if (request.action === "lookup" && isRecord(details)) {
      const checkerNames = new Map<string, Promise<string | undefined>>();
      const presentTopic = async (row: unknown) => {
        if (!isRecord(row)) {
          throw new Error("Research lookup returned an invalid topic.");
        }
        if (!member || row.status === "missing") {
          return row;
        }
        const { automationId: _producer, checkerId, ...topic } = row;
        let name: string | undefined;
        if (topic.status === "active" && typeof checkerId === "string" && member.readCheckerName) {
          let pending = checkerNames.get(checkerId);
          if (!pending) {
            pending = member.readCheckerName(checkerId);
            checkerNames.set(checkerId, pending);
          }
          name = await pending;
        }
        assertCurrent();
        return {
          ...topic,
          checkedBy: topic.status === "active" ? (name ?? "Research") : null,
        };
      };
      if ("id" in request) {
        const topic = await presentTopic(details);
        reply = request.full
          ? fullTopicLookupPage(topic, request.beforeFinding, request.skipAtFinding)
          : topic;
      } else if ("ids" in request) {
        if (!Array.isArray(details.topics)) {
          throw new Error("Research lookup returned an invalid topic batch.");
        }
        const topics = await Promise.all(details.topics.map(presentTopic));
        assertCurrent();
        const batchReply = () =>
          topics.length === request.ids.length
            ? { topics }
            : { topics, remainingIds: request.ids.slice(topics.length) };
        let page = batchReply();
        while (Buffer.byteLength(JSON.stringify(page)) > researchTopicPageBytes) {
          topics.pop();
          page = batchReply();
        }
        reply = page;
      }
    }
    return reply;
  }
}
