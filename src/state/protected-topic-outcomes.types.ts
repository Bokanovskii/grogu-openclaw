import type {
  ProtectedTopicOutcome,
  ProtectedTopicOutcomeFilter,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import type {
  ProtectedAutomationLifecycleAuthority,
  ProtectedAutomationRetirementUncertainCommit,
} from "./protected-automation-lifecycle.types.js";
import type { ProtectedAutomationResultStorageEntry } from "./protected-automation-results.types.js";

export type ProtectedTopicOutcomeLane = "member" | "isolated";
export type ProtectedTopicOutcomeInput = {
  profileId: string;
  operationId: string;
  lane: ProtectedTopicOutcomeLane;
  outcome: ProtectedTopicOutcome;
};
export type ProtectedTopicOutcomeListInput = {
  profileId: string;
  query?: string;
  filter?: ProtectedTopicOutcomeFilter;
  limit?: number;
  cursor?: string;
};
export type ProtectedTopicOutcomePage = {
  outcomes: ProtectedTopicOutcome[];
  nextCursor?: string;
};
export type ProtectedTopicOutcomeReadAuthority = Pick<
  ProtectedAutomationLifecycleAuthority,
  "profileId" | "revalidate" | "assertCurrent"
>;
export type ProtectedTopicOutcomeAuthority = ProtectedTopicOutcomeReadAuthority &
  Pick<ProtectedAutomationLifecycleAuthority, "enrollPublication" | "reserveStorage"> & {
    retainUncertainCommit(handle: ProtectedAutomationRetirementUncertainCommit): void;
  };

export type ProtectedTopicOutcomeWrite = {
  kind: "protected-topic-outcome-write";
  profileId: string;
  operationId: string;
  lane: ProtectedTopicOutcomeLane;
  id: string;
  topicId: string;
  outcome: ProtectedTopicOutcome["outcome"];
  completedAtMs: number;
  payload: { value: string; storedBytes: number };
  entries: ProtectedAutomationResultStorageEntry[];
};
export type ProtectedTopicOutcomeReceipt = {
  kind: "protected-topic-outcome-committed";
  write: ProtectedTopicOutcomeWrite;
};
export type ProtectedTopicOutcomeWriteResult =
  | { status: "created" | "duplicate"; outcome: ProtectedTopicOutcome }
  | { status: "conflict" };

export type ProtectedTopicOutcomeDatabase = {
  protected_topic_outcomes: {
    id: string;
    profile_id: string;
    operation_id: string;
    topic_id: string;
    lane: ProtectedTopicOutcomeLane;
    outcome: ProtectedTopicOutcome["outcome"];
    completed_at_ms: number;
    payload_json: string;
    charged_bytes: number;
  };
};
