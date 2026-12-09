import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseDurationMs } from "../../src/cli/parse-duration.js";
import { hostResultPostMessageSchema } from "../plugins/research-topics/member-publication.schema.js";
import { nonblank } from "../plugins/research-topics/schema-fields.js";
import { createAutomationCompleteTool } from "./automations-chat/automation-complete.js";
import {
  automationStateDefinition,
  createAutomationStateTool,
} from "./automations-chat/automation-state.js";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  AUTOMATIONS_CHAT_PLUGIN_ID,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  type AutomationCompleteBindings,
  type NextCheckBindings,
  type NotificationDecisionBindings,
} from "./automations-chat/contract.js";
import { createNextCheckTool } from "./automations-chat/next-check.js";
import { createNotificationDecisionTool } from "./automations-chat/notification-decision.js";
import { ProtectedError } from "./errors.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import type { OwnerAutomationTool } from "./member-worker-owner-inference.js";
import { compactResearchLookupReply } from "./research-lookup-reply.js";
import type { ProtectedTurn } from "./turns.js";

type AutomationControls = Pick<
  ProtectedTurn,
  "proposeNextCheck" | "decideNotification" | "completeAutomation" | "automationState"
>;
type ScheduledToolInput = AutomationControls &
  Pick<ProtectedTurn, "assertCurrent" | "sessionAccess" | "researchPass" | "researchTopics">;

export function automationRunTools(turn: AutomationControls, assertCurrent: () => void) {
  const next = turn.proposeNextCheck;
  const notify = turn.decideNotification;
  const complete = turn.completeAutomation;
  const state = turn.automationState;
  if (!next && !notify && !complete && !state) {
    return undefined;
  }
  return {
    bindings: {
      parseDurationMs,
      ...(state && { state }),
      ...(next
        ? {
            proposeNextCheck: (delayMs: number) => {
              assertCurrent();
              next(delayMs);
            },
          }
        : {}),
      ...(notify
        ? {
            decideNotification: (decision: boolean) => {
              assertCurrent();
              notify(decision);
            },
          }
        : {}),
      ...(complete
        ? {
            completeAutomation: (reason: string) => {
              assertCurrent();
              return complete(reason);
            },
          }
        : {}),
    } satisfies Partial<
      NextCheckBindings &
        NotificationDecisionBindings &
        AutomationCompleteBindings & { state: NonNullable<ProtectedTurn["automationState"]> }
    >,
    names: [
      ...(next ? [NEXT_CHECK_TOOL_NAME] : []),
      ...(notify ? [NOTIFICATION_DECISION_TOOL_NAME] : []),
      ...(complete ? [AUTOMATION_COMPLETE_TOOL_NAME] : []),
      ...(state ? [automationStateDefinition.name] : []),
    ],
  };
}

const scheduledMainPost = Type.Object(
  {
    mode: Type.Literal("post"),
    sessionKey: Type.Literal("main"),
    message: hostResultPostMessageSchema,
  },
  { additionalProperties: false },
);

const scheduledResearchPost = Type.Object(
  {
    mode: Type.Literal("post"),
    sessionKey: nonblank(512),
    contextId: nonblank(512),
    message: hostResultPostMessageSchema,
  },
  { additionalProperties: false },
);
const scheduledMemberPost = Type.Object(
  {
    ...scheduledResearchPost.properties,
    contextId: Type.Optional(scheduledResearchPost.properties.contextId),
  },
  { additionalProperties: false },
);

export async function ownerScheduledTools(
  turn: ScheduledToolInput,
): Promise<OwnerAutomationTool[] | undefined> {
  const bindings = automationRunTools(turn, turn.assertCurrent);
  const postResult = turn.sessionAccess.postResult;
  const research = turn.researchTopics;
  if (!bindings || !postResult || !turn.decideNotification || (turn.researchPass && !research)) {
    return undefined;
  }
  const context = {
    toolRuntimeBindings: { [AUTOMATIONS_CHAT_PLUGIN_ID]: bindings.bindings },
    assertInvocationCurrent: turn.assertCurrent,
  };
  const researchTool = research
    ? await import("../plugins/research-topics/index.js").then(({ createResearchTopicsTool }) => {
        const definition = createResearchTopicsTool(context, turn.assertCurrent, {
          member: research,
        });
        return {
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
          async fitsNextDueTopic() {
            const { details } = await definition.execute("sdk-preflight", {
              action: "due",
              limit: 1,
            });
            if (!isRecord(details) || !Array.isArray(details.topics)) {
              throw new Error("Research did not return its due queue.");
            }
            const [next] = details.topics;
            if (next === undefined) {
              return true;
            }
            if (!isRecord(next) || typeof next.id !== "string") {
              throw new Error("Research did not return a valid due topic.");
            }
            const { content } = await definition.execute("sdk-preflight", {
              action: "get",
              id: next.id,
            });
            const [topic] = content;
            return (
              topic?.type === "text" &&
              Buffer.byteLength(topic.text) <= MEMBER_WORKER_TOOL_RESULT_BYTES
            );
          },
          async execute(callId: string, args: unknown, assertCurrent: () => void) {
            if (!Value.Check(definition.parameters, args)) {
              throw new ProtectedError(
                422,
                "invalid_request",
                "Use the admitted Research Topics actions as described.",
              );
            }
            const result = await createResearchTopicsTool(
              { assertInvocationCurrent: assertCurrent },
              turn.assertCurrent,
              { member: research },
            ).execute(callId, args);
            const bytes = result.content.reduce(
              (size, part) => size + (part.type === "text" ? Buffer.byteLength(part.text) + 1 : 0),
              0,
            );
            if (bytes <= MEMBER_WORKER_TOOL_RESULT_BYTES) {
              return result;
            }
            if (isRecord(args) && args.action === "lookup") {
              const compact = compactResearchLookupReply(result.details);
              if (compact) {
                return {
                  content: [{ type: "text" as const, text: compact.text }],
                  details: compact.details,
                };
              }
            }
            const details = isRecord(result.details) ? result.details : {};
            if (typeof details.id === "string" && typeof details.revision === "number") {
              const compact = jsonResult({
                id: details.id,
                revision: details.revision,
                status: details.status,
                title: details.title,
                completionRule: details.completionRule,
                expiresAtMs: details.expiresAtMs,
                ...(typeof details.brief === "string" && { brief: details.brief.slice(0, 2_000) }),
                deliveryContextId: details.deliveryContextId,
                destinations: Array.isArray(details.destinations)
                  ? details.destinations
                      .filter(isRecord)
                      .map(({ kind, sessionId }) => ({ kind, sessionId }))
                  : undefined,
                truncated: true,
              });
              if (
                Buffer.byteLength(JSON.stringify(compact.details)) < MEMBER_WORKER_TOOL_RESULT_BYTES
              ) {
                return compact;
              }
            }
            return jsonResult({
              status: "result_too_large",
              message: "Read fewer topics at a time. If this was a write, reread before retrying.",
            });
          },
        };
      })
    : null;
  // Let embedded Research handle a full-size topic rather than repeatedly failing at the head of the queue.
  if (turn.researchPass && researchTool && !(await researchTool.fitsNextDueTopic())) {
    return undefined;
  }
  let postAttempted = false;
  return [
    createNotificationDecisionTool(context),
    createNextCheckTool(context),
    createAutomationCompleteTool(context),
    createAutomationStateTool(context),
    researchTool,
    {
      name: "sessions_send",
      description: research
        ? "Stage a useful Research finding with mode=post and contextId set to the topic's current deliveryContextId. Use main after a positive notification decision, or an exact linked chat from that topic. Delivery follows successful run settlement."
        : "Stage one marked report for Main with mode=post and sessionKey=main after a positive notification decision. Staged does not mean delivered: delivery follows successful run settlement.",
      parameters: turn.researchPass
        ? scheduledResearchPost
        : research
          ? scheduledMemberPost
          : scheduledMainPost,
      async execute(callId: string, args: unknown, assertCurrent: () => void) {
        if (research && Value.Check(scheduledResearchPost, args)) {
          return jsonResult(
            await postResult({
              reference: args.sessionKey,
              contextId: args.contextId,
              message: args.message,
              operationId: callId,
              assertCurrent,
            }),
          );
        }
        if (turn.researchPass || !Value.Check(scheduledMainPost, args)) {
          throw new ProtectedError(
            422,
            "invalid_request",
            "Use the Main result post tool as described.",
          );
        }
        if (postAttempted) {
          return jsonResult({ status: "rejected", reason: "post_already_attempted" });
        }
        postAttempted = true;
        return jsonResult(
          await postResult({
            reference: "main",
            message: args.message,
            operationId: callId,
            assertCurrent,
          }),
        );
      },
    },
  ].filter((tool) => tool !== null);
}
