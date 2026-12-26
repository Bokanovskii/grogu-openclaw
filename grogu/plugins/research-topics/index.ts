import { createHash } from "node:crypto";
import path from "node:path";
import {
  definePluginEntry,
  type AnyAgentTool,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isCronSessionKey, isIncognitoSessionKey } from "openclaw/plugin-sdk/routing";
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
  memberToolDescription,
  memberToolSchema,
  parseRequest,
  parseTopicFollowRequest,
  producerActions,
  researchReadActions,
  requireShortResearchTitle,
  requireTopicEnd,
  ResearchCheckRefusal,
  toolSchema,
  toolDescription,
} from "./schema.ts";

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
            ? [declareResearchTopicsTool(true)]
            : undefined;
        },
      },
    );
  },
});

function declareResearchTopicsTool(memberScoped: boolean) {
  return {
    name: "research_topics",
    description: memberScoped ? memberToolDescription : toolDescription,
    parameters: memberScoped ? memberToolSchema : toolSchema,
  };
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
  return {
    ...declareResearchTopicsTool(Boolean(member)),
    label: "Research topics",
    ...(memberCheckRunId && {
      prepareArguments(value: unknown) {
        if (
          !value ||
          typeof value !== "object" ||
          !("action" in value) ||
          value.action !== "record_check" ||
          Object.hasOwn(value, "operationId") ||
          !(
            ("id" in value && typeof value.id === "string") ||
            ("updates" in value && Array.isArray(value.updates))
          )
        ) {
          return value;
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
        let checkFacts = ordered(value);
        if ("updates" in value && Array.isArray(value.updates)) {
          const items: unknown[] = value.updates;
          const [only] = items;
          checkFacts =
            items.length === 1 && only && typeof only === "object"
              ? ordered({ ...only, action: value.action })
              : ordered({
                  ...value,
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
          ...value,
          operationId: `host-check:${createHash("sha256").update(facts).digest("hex")}`,
        };
      },
    }),
    execute: async (_callId, value) => {
      const assertCurrent = () => {
        assertActive();
        context.assertInvocationCurrent();
        context.assertInputCommitAllowed?.();
        member?.assertCurrent();
      };
      assertCurrent();
      const follow = member && parseTopicFollowRequest(value);
      if (follow) {
        const changeTopicFollow = member?.changeTopicFollow;
        if (!changeTopicFollow) {
          throw new ResearchCheckRefusal("followAutomationOnly");
        }
        if (follow.action === "follow") {
          const topic = await ledger().readTopicDetail(follow.id, assertCurrent);
          if (topic?.status !== "active") {
            throw new ResearchCheckRefusal("followTopic");
          }
          requireTopicEnd(topic);
        }
        assertCurrent();
        if (!changeTopicFollow(follow.id, follow.action === "follow")) {
          throw new ResearchCheckRefusal("followLimit");
        }
        const details = { status: "pending-run-commit", id: follow.id };
        return { content: [{ type: "text", text: JSON.stringify(details) }], details };
      }
      let request = parseRequest(value);
      if (member) {
        requireShortResearchTitle(request);
      }
      if (
        member &&
        ["prepare_text", "confirm_completion", "finalize", "forget", "merge"].includes(
          request.action,
        )
      ) {
        throw new Error("Member receipts and topic retirement are owned by the host.");
      }
      const producerCompletion = request.action === "complete" && canComplete;
      if (member?.producer && !producerActions.has(request.action) && !producerCompletion) {
        if (request.action === "due") {
          throw new ResearchCheckRefusal("managedDue");
        }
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
      let recordMainPost: (() => void) | undefined;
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
            const execute = (input: Partial<LedgerOperations["request"]["input"]> = {}) =>
              scope.execute({
                type: "request",
                input: {
                  request,
                  now: Date.now(),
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
                  throw new Error(
                    "Member Research completion requires retained History admission.",
                  );
                }
                await member.retainCompletion(topic, request.reason, () => {
                  assertCurrent();
                  assertAdmission();
                });
              }
            : admitLedgerRetirement,
        );
      const details =
        mutation && member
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
        request.action === "record_check" ||
        request.action === "complete"
      ) {
        member?.onTopicUpdated?.();
      }
      if (
        typeof details === "object" &&
        details !== null &&
        "status" in details &&
        details.status === "staged"
      ) {
        recordMainPost?.();
      }
      const result =
        request.action === "add" &&
        member?.changeTopicFollow &&
        details &&
        typeof details === "object"
          ? {
              ...details,
              followStatus: member.changeTopicFollow(request.id, true)
                ? "pending-run-commit"
                : "limit-reached",
            }
          : details;
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
}
