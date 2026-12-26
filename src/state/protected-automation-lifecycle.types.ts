import type { Generated } from "kysely";
import type {
  ProtectedAutomationRunError,
  ProtectedProviderFailure,
} from "../../packages/gateway-protocol/src/protected-automation-results.js";
import type { ProtectedTurnDiagnostics } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import type { SqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../infra/sqlite-worker-operation-settlement.js";
import type { KeyedFifoLease } from "../shared/keyed-fifo-lease.js";
import type {
  ProtectedAutomationCheckColumns,
  ProtectedAutomationCheckDecision,
} from "./protected-automation-pacing.js";
import type { ProtectedAutomationResultDatabase } from "./protected-automation-results.js";
import type { ProtectedAutomationResultStorageEntry } from "./protected-automation-results.types.js";
import type {
  ProtectedAutomationDatabase,
  ProtectedAutomationStoredBytes,
} from "./protected-automations.js";

export type ProtectedAutomationLifecycleDatabase = ProtectedAutomationResultDatabase &
  ProtectedAutomationDatabase & {
    protected_automation_run_chats: ProtectedAutomationCheckColumns & {
      automation_id: string;
      profile_id: string;
      last_scheduled_at_ms: number | null;
      reserved_run_bytes: number;
      charged_bytes: number;
      state_ciphertext: Generated<string | null>;
    };
    protected_automation_run_lifecycle: {
      sequence: Generated<number>;
      id: string;
      automation_id: string;
      profile_id: string;
      definition_revision: number;
      trigger: "scheduled" | "manual";
      scheduled_at_ms: number;
      queued_at_ms: number;
      status: ProtectedAutomationRunStatus;
      started_at_ms: number | null;
      run_chat_id: Generated<string | null>;
      finished_at_ms: number | null;
      error_code: ProtectedAutomationRunError | null;
      provider_failure_reason: Generated<ProtectedProviderFailure["reason"] | null>;
      provider_http_status: Generated<number | null>;
      result_id: string | null;
      delivered_at_ms: number | null;
      charged_bytes: number;
      disclosure_class: Generated<string>;
      private_target_json: Generated<string | null>;
    };
    protected_automation_owner_inbox: {
      sequence: Generated<number>;
      run_id: string;
      automation_id: string;
      profile_id: string;
      result_id: string;
      created_at_ms: number;
      charged_bytes: number;
      read_at_ms: Generated<number | null>;
      push_delivery: Generated<string | null>;
    };
    protected_conversation_posts: {
      sequence: Generated<number>;
      profile_id: string;
      chat_id: string;
      lifecycle_revision: string;
      post_id: string;
      result_id: string | null;
      posted_at_ms: number;
      read_at_ms: Generated<number | null>;
      charged_bytes: number;
      message_ciphertext: string;
    };
  };

export type ProtectedAutomationRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped";
export type ProtectedAutomationLifecycleRun = {
  id: string;
  automationId: string;
  profileId: string;
  definitionRevision: number;
  trigger: "scheduled" | "manual";
  scheduledAtMs: number;
  queuedAtMs: number;
  status: ProtectedAutomationRunStatus;
  runChatId: string | null;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  errorCode: ProtectedAutomationRunError | null;
  providerFailure?: ProtectedProviderFailure;
  diagnostics?: ProtectedTurnDiagnostics;
  resultId: string | null;
  delivery: "pending" | "delivered" | null;
};

export type ProtectedAutomationOwnerInboxEntry = {
  runId: string;
  automationId: string;
  resultId: string;
  createdAtMs: number;
  readAtMs: number | null;
  automationName: string;
};

export type ProtectedAutomationLifecycleCommand = {
  profileId: string;
  automationId: string;
} & (
  | { kind: "provision" }
  | {
      kind: "skip-empty-check";
      definitionRevision: number;
      scheduledAtMs: number;
      now: number;
    }
  | {
      kind: "queue";
      runId: string;
      definitionRevision: number;
      contextAccess: "member" | "isolated";
      trigger: "scheduled" | "manual";
      requireEnabled?: true;
      scheduledAtMs: number;
      now: number;
    }
  | {
      kind: "refuse";
      runId: string;
      definitionRevision: number;
      trigger: "scheduled" | "manual";
      scheduledAtMs: number;
      now: number;
      errorCode: "quota_exceeded" | "member_inactive";
    }
  | {
      kind: "start";
      runId: string;
      chatId: string;
      requireEnabled?: true;
      now: number;
    }
  | {
      kind: "recover-private-interrupted";
      runId: string;
      definitionRevision: number;
      scheduledAtMs: number;
      now: number;
    }
  | {
      kind: "finish";
      runId: string;
      now: number;
      outcome:
        | {
            status: "succeeded";
            resultId: string;
            proposedDelayMs?: number;
            automationCompleted?: true;
            stateCiphertext?: string;
            howToCheck?: { text: string; expectedRevision: number };
          }
        | {
            status: "failed" | "skipped";
            errorCode: ProtectedAutomationRunError;
            providerFailure?: ProtectedProviderFailure;
            retry?: "after-release" | "minimum";
          };
    }
  | {
      kind: "deliver";
      runId: string;
      now: number;
      /** Followers whose own quota could not take the entry; the owner is never skipped. */
      skipRecipients?: string[];
    }
  | {
      kind: "publish-automation-post";
      runId: string;
      resultId: string;
      now: number;
      postId: string;
      chatId: string;
      lifecycleRevision: string;
      ciphertext: string;
    }
  | { kind: "delete" }
  | { kind: "remove"; expectedRevision: number }
);

export type ProtectedAutomationLifecycleAccess =
  | { kind: "member" }
  | { kind: "owner"; profileId: string; issuer: string; subject: string };

export type ProtectedAutomationLifecycleWrite = {
  kind: "protected-automation-lifecycle-write";
  command: ProtectedAutomationLifecycleCommand;
  access: ProtectedAutomationLifecycleAccess;
  entryOverheadBytes: number;
  entries: ProtectedAutomationResultStorageEntry[];
  retired: ProtectedAutomationResultStorageEntry[];
  pruneRunIds: string[];
  pruneResultIds: string[];
  pruneInbox: { profileId: string; runId: string }[];
  admission?: { definitionRevision: number; contextAccess: "member" | "isolated" };
  scheduledStart?: {
    profileId: string;
    automationId: string;
    definitionRevision: number;
    runId: string;
    scheduledAtMs: number;
  };
  check?: ProtectedAutomationCheckDecision;
  releaseRetry?: true;
  retiredDefinition?: { id: string; profileId: string; definitionBytes: number };
  howToCheckStorage?: ProtectedAutomationStoredBytes;
  replacement?: {
    previous: ProtectedAutomationResultStorageEntry[];
    current: ProtectedAutomationResultStorageEntry[];
  };
};

export type ProtectedAutomationLifecycleReceipt = {
  kind: "protected-automation-lifecycle-committed";
  write: ProtectedAutomationLifecycleWrite;
};

export type ProtectedAutomationLifecycleUncertainCommit = {
  expectedReceipt: ProtectedAutomationLifecycleReceipt;
  lease: KeyedFifoLease;
  admission: SqliteWorkerOperationAdmission;
  retained: RetainedWorkerTransactionAdmission;
  storageSettlementAcknowledged: boolean;
  settleStorage(): void;
  releaseStorage(): void;
};

export type ProtectedAutomationLifecycleAuthority = {
  profileId: string;
  revalidate(): Promise<void>;
  assertCurrent(): void;
  enrollPublication(): { finish(outcome: "settled" | "recovery-required"): void };
  reserveHowToCheck?(change: ProtectedAutomationStoredBytes): Promise<{
    settle(): void;
    release(): void;
  }>;
  reserveStorage(bytes: number): Promise<{
    settle(result: { created: boolean; entries: ProtectedAutomationResultStorageEntry[] }): void;
    release(): void;
  }>;
  reserveReplacement(change: {
    previous: ProtectedAutomationResultStorageEntry;
    current: ProtectedAutomationResultStorageEntry;
  }): Promise<{
    settle(committed: ProtectedAutomationResultStorageEntry): void;
    release(rolledBack: ProtectedAutomationResultStorageEntry): void;
  }>;
  reserveBatchReplacement(change: {
    previous: ProtectedAutomationResultStorageEntry[];
    current: ProtectedAutomationResultStorageEntry[];
  }): Promise<{
    settle(committed: readonly ProtectedAutomationResultStorageEntry[]): void;
    release(rolledBack: readonly ProtectedAutomationResultStorageEntry[]): void;
  }>;
  /** Charges a follower's own inbox entry; undefined when that member cannot take it. */
  reserveRecipient(
    profileId: string,
    change: {
      previous?: ProtectedAutomationResultStorageEntry;
      current: ProtectedAutomationResultStorageEntry;
    },
  ): Promise<{ settle(): void; release(): void } | undefined>;
  retireStorage(entries: readonly ProtectedAutomationResultStorageEntry[]): void;
  retireDefinition?(entry: { id: string; profileId: string; definitionBytes: number }): void;
  retainUncertainCommit(handle: ProtectedAutomationLifecycleUncertainCommit): void;
};

/** Existing configured service-owner control; profileId is the accounting target, not the actor. */
export type ProtectedAutomationLifecycleOwnerAuthority = ProtectedAutomationLifecycleAuthority & {
  operator: Omit<Extract<ProtectedAutomationLifecycleAccess, { kind: "owner" }>, "kind">;
  assertOwnerCurrent(): void;
  /** Required for interruption/deletion, at both native transaction and commit admission. */
  assertRunStopped(automationId: string): void;
};

export type ProtectedAutomationRetirementUncertainCommit = {
  admission: SqliteWorkerOperationAdmission;
  retained: RetainedWorkerTransactionAdmission;
  lease: KeyedFifoLease;
  verifyReceipt(facts: unknown): boolean;
  settleStorage(): void;
  releaseStorage(): void;
};

export type ProtectedAutomationMemberRetirementAuthority = {
  profileId: string | null;
  admissionRevision: number;
  revalidate(): Promise<void>;
  assertWritersStopped(profileId: string | null): void;
  enrollPublication(): { finish(outcome: "settled" | "recovery-required"): void };
  retireStorage(entries: readonly ProtectedAutomationResultStorageEntry[]): void;
  retainUncertainRemovalCommit(handle: ProtectedAutomationRetirementUncertainCommit): void;
};
