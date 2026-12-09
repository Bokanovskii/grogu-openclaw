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
import type { ProtectedTurn } from "./turns.js";

type AutomationControls = Pick<
  ProtectedTurn,
  "proposeNextCheck" | "decideNotification" | "completeAutomation" | "automationState"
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
