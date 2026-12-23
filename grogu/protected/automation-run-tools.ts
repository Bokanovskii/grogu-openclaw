import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseDurationMs } from "../../src/cli/parse-duration.js";
import { automationStateDefinition } from "./automations-chat/automation-state.js";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  type AutomationCompleteBindings,
  type NextCheckBindings,
  type NotificationDecisionBindings,
} from "./automations-chat/contract.js";
import { ProtectedError } from "./errors.js";
import type { NativeSessionEvent } from "./member-worker-contract.js";
import type { ProtectedTurn } from "./turns.js";

type RecoveredPostRefusal =
  | "notification_not_requested"
  | "post_outcome_unconfirmed"
  | "post_not_due";

export class AutomationNotificationIncomplete extends ProtectedError {
  constructor(
    readonly pending: NonNullable<ReturnType<NonNullable<ProtectedTurn["pendingAutomationReply"]>>>,
  ) {
    super(
      502,
      "automation_notification_incomplete",
      {
        decide: "No notification decision was recorded before the recovered run ended.",
        post: "The run requested a notification but did not stage its Main post.",
        post_unconfirmed: "The Main post was not confirmed. Do not retry it.",
      }[pending],
    );
  }
}

export function automationReplyFinalization(
  pending: ProtectedTurn["pendingAutomationReply"],
  notePostRefusal?: (
    event: Extract<NativeSessionEvent, { type: "tool" }>,
    code: RecoveredPostRefusal,
    message: string,
  ) => void,
  resumeAutomation = false,
) {
  const phase = pending?.();
  const automationReply = phase === "post_unconfirmed" ? undefined : phase;
  const skip = (reason: string) => ({
    type: "reply" as const,
    text: JSON.stringify({ status: "skipped", writeApplied: false, reason }),
  });
  return {
    automationReply,
    planTool(event: Extract<NativeSessionEvent, { type: "tool" }>) {
      const remaining = pending?.(resumeAutomation ? "recovery" : undefined);
      // The SDK retains the tools selected at recovery admission even as each duty settles.
      if (
        event.name === NOTIFICATION_DECISION_TOOL_NAME &&
        (automationReply === "decide" || resumeAutomation)
      ) {
        return remaining === "decide"
          ? ("execute" as const)
          : skip(
              remaining === "post"
                ? "The notification decision was already recorded. Stage the report in Main next."
                : "The notification decision was already recorded. Do not decide again.",
            );
      }
      const args = event.arguments;
      if (
        (!automationReply && !resumeAutomation) ||
        event.name !== "sessions_send" ||
        !isRecord(args) ||
        typeof args.mode !== "string" ||
        args.mode.trim() !== "post"
      ) {
        return resumeAutomation ? ("execute" as const) : undefined;
      }
      if (
        !resumeAutomation &&
        (args.mode !== "post" ||
          args.sessionKey !== "main" ||
          args.contextId !== undefined ||
          args.topicIds !== undefined)
      ) {
        return undefined;
      }
      if (args.mode !== "post") {
        return skip('During recovery, use mode "post" for the post.');
      }
      // A resumed run keeps its full tools: Research posts carry one topic ID, and
      // linked-chat posts rely on the host's destination and duplicate-staging checks. The host
      // trims sessionKey, so a padded "main" still takes the Main-post gate below.
      if (typeof args.sessionKey !== "string" || args.sessionKey.trim() !== "main") {
        return "execute" as const;
      }
      const refusePost = (code: RecoveredPostRefusal, message: string) => {
        notePostRefusal?.(event, code, message);
        return skip(message);
      };
      switch (remaining) {
        case "post":
          return "execute" as const;
        case "decide":
          return refusePost(
            "notification_not_requested",
            "Record the notification decision before posting to Main.",
          );
        case "post_unconfirmed":
          return refusePost(
            "post_outcome_unconfirmed",
            "The Main post is unconfirmed. Do not retry it.",
          );
        default:
          return refusePost(
            "post_not_due",
            "No Main post remains due. Finish the report without posting again.",
          );
      }
    },
    assertComplete() {
      const remaining = pending?.();
      if (remaining) {
        throw new AutomationNotificationIncomplete(remaining);
      }
    },
  };
}

type AutomationControls = Pick<
  ProtectedTurn,
  | "proposeNextCheck"
  | "decideNotification"
  | "pendingAutomationReply"
  | "completeAutomation"
  | "automationState"
>;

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
            decideNotification: (decision: boolean): "post" | undefined => {
              assertCurrent();
              notify(decision);
              return decision && turn.pendingAutomationReply?.() === "post" ? "post" : undefined;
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
