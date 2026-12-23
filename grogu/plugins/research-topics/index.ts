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
  memberProducerToolDescription,
  memberToolSchema,
  parseRequest,
  parseTopicFollowRequest,
  producerActions,
  producerToolSchema,
  researchReadActions,
  requireShortResearchTitle,
  requireTopicEnd,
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
            return [declareResearchTopicsTool({ kind: "personal" })];
          }
          if (policy === false) {
            return [];
          }
          if (!policy || typeof policy !== "object" || !("kind" in policy)) {
            return undefined;
          }
          if (
            policy.kind === "member" &&
            "canPostResult" in policy &&
            typeof policy.canPostResult === "boolean"
          ) {
            return [
              declareResearchTopicsTool({ kind: "member", canPostResult: policy.canPostResult }),
            ];
          }
          if (
            policy.kind === "producer" &&
            "canComplete" in policy &&
            typeof policy.canComplete === "boolean" &&
            "canChangeFollow" in policy &&
            typeof policy.canChangeFollow === "boolean"
          ) {
            return [
              declareResearchTopicsTool({
                kind: "producer",
                canComplete: policy.canComplete,
                canChangeFollow: policy.canChangeFollow,
              }),
            ];
          }
          return undefined;
        },
      },
    );
  },
});

type ResearchToolPolicy =
  | { kind: "personal" }
  | { kind: "member"; canPostResult: boolean }
  | { kind: "producer"; canComplete: boolean; canChangeFollow: boolean };

export function resolveResearchMemberToolPolicy(
  member: ResearchMemberBinding,
): Exclude<ResearchToolPolicy, { kind: "personal" }> {
  return member.producer
    ? {
        kind: "producer",
        canComplete: Boolean(member.producerMainSession),
        canChangeFollow: Boolean(member.changeTopicFollow),
      }
    : { kind: "member", canPostResult: Boolean(member.resultScope) };
}

function declareResearchTopicsTool(policy: ResearchToolPolicy) {
  return {
    name: "research_topics",
    description:
      policy.kind === "personal"
        ? toolDescription
        : policy.kind === "producer"
          ? memberProducerToolDescription +
            (policy.canComplete
              ? " Complete a topic when its goal is met. Completion awaits the existing host receipts; this tool does not send an alert."
              : "")
          : memberToolDescription +
            (policy.canPostResult
              ? " This invocation can request goal completion. The host commits its native source before sessions_send result delivery and receipt-bound finalization."
              : ""),
    parameters:
      policy.kind === "personal"
        ? toolSchema
        : policy.kind === "producer"
          ? producerToolSchema(policy.canComplete, policy.canChangeFollow)
          : memberToolSchema,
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
  const canComplete = Boolean(member?.producerMainSession);
  const memberCheckRunId = member?.checkRunId;
  return {
    ...declareResearchTopicsTool(
      member ? resolveResearchMemberToolPolicy(member) : { kind: "personal" },
    ),
    label: "Research topics",
    ...(memberCheckRunId && {
      prepareArguments(value: unknown) {
        if (
          !value ||
          typeof value !== "object" ||
          !("action" in value) ||
          value.action !== "record_check" ||
          Object.hasOwn(value, "operationId") ||
          !("id" in value) ||
          typeof value.id !== "string"
        ) {
          return value;
        }
        // Key the host id on every check fact: a retry replays, while a different
        // check of the same topic in this run is a new operation, not a reuse refusal.
        const facts = Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return {
          ...value,
          operationId: `host-check:${createHash("sha256")
            .update(JSON.stringify([context.sessionId, memberCheckRunId, facts]))
            .digest("hex")}`,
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
      const follow = member?.changeTopicFollow && parseTopicFollowRequest(value);
      if (follow) {
        if (follow.action === "follow") {
          const topic = await ledger().readTopicDetail(follow.id, assertCurrent);
          const resumingCompletion =
            topic?.status === "completion_pending" &&
            topic.completionId !== null &&
            !(await ledger().readTopic(follow.id, assertCurrent)).closure;
          if (!topic || (topic.status !== "active" && !resumingCompletion)) {
            throw new Error("Follow a Research topic from this member's topic list.");
          }
          requireTopicEnd(topic);
        }
        assertCurrent();
        if (!member.changeTopicFollow?.(follow.id, follow.action === "follow")) {
          throw new Error("Unfollow a topic before adding another to this automation.");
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
        resultScope && (request.action === "complete" || request.action === "notify_main")
          ? await resultScope.mainSession(assertCurrent)
          : undefined;
      const mainSession =
        request.action === "complete" || (resultScope && request.action === "notify_main")
          ? managedMain
            ? { sessionKey: managedMain.sessionKey, sessionId: managedMain.sessionId }
            : producerCompletion
              ? await member?.producerMainSession?.(assertCurrent)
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
              throw new Error("Use sessions_send mode=post with one topic ID in topicIds.");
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
          admitLedgerRetirement,
        );
      const details =
        mutation && member
          ? await member.withMutationAdmission(
              async (assertAdmission, admitLedgerMutation, admitLedgerRetirement) => {
                // The host can only supply retirement authority inside this admission.
                if (request.action === "merge" && !admitLedgerRetirement) {
                  assertCurrent();
                  assertAdmission();
                  return { status: "skipped" };
                }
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
