import { Value } from "typebox/value";
import { ProtectedTopicOutcomeSchema } from "../../packages/gateway-protocol/src/protected-conversations.js";
import type { ProtectedTopicOutcomeInput } from "./protected-topic-outcomes.types.js";

export function captureTopicOutcomeInput(original: ProtectedTopicOutcomeInput) {
  const input = structuredClone(original);
  if (
    typeof input.profileId !== "string" ||
    !input.profileId ||
    typeof input.operationId !== "string" ||
    !/^[a-zA-Z0-9._-]{1,128}$/.test(input.operationId) ||
    (input.lane !== "member" && input.lane !== "isolated") ||
    !Value.Check(ProtectedTopicOutcomeSchema, input.outcome) ||
    !Number.isSafeInteger(input.outcome.completedAtMs)
  ) {
    throw new TypeError("Protected topic outcome input is invalid.");
  }
  const outcome = input.outcome;
  return {
    profileId: input.profileId,
    operationId: input.operationId,
    lane: input.lane,
    outcome: {
      id: outcome.id,
      topicId: outcome.topicId,
      title: outcome.title,
      outcome: outcome.outcome,
      summary: outcome.summary,
      completedAtMs: outcome.completedAtMs,
      ...(outcome.automationId === undefined ? {} : { automationId: outcome.automationId }),
      ...(outcome.resultId === undefined ? {} : { resultId: outcome.resultId }),
      ...(outcome.main === undefined ? {} : { main: outcome.main }),
    },
  };
}
