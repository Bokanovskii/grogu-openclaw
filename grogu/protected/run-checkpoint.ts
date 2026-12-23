import { Type } from "typebox";
import { Value } from "typebox/value";
import { protectedStorageValueContext } from "../../src/storage/sqlite-encryption.js";
import type { AutomationState } from "./automations-chat/automation-state.js";

/**
 * Host-held run state saved with each mid-turn journal checkpoint and with the final reply.
 * Staged Main posts and topic writes are not here: their owners (the research ledger and topic
 * storage) already hold them.
 */
export type ProtectedRunCheckpointState = {
  notify?: boolean;
  completed: boolean;
  markers: AutomationState;
  researchTopicIds?: string[];
  proposedDelayMs?: number;
  /** Set only on the record saved with the final reply; the run's result uses this time. */
  finishedAtMs?: number;
};

/** Binds the ciphertext to one run and one journal generation, so it cannot be replayed. */
export function protectedRunCheckpointContext(
  profileId: string,
  automationId: string,
  runId: string,
  generation: string,
) {
  return protectedStorageValueContext("protected_automation_run_chats", "run_checkpoint", [
    profileId,
    automationId,
    runId,
    generation,
  ]);
}

const savedRecord = Type.Object(
  {
    version: Type.Literal(1),
    notify: Type.Optional(Type.Boolean()),
    completed: Type.Boolean(),
    markers: Type.Record(Type.String(), Type.Union([Type.String(), Type.Integer()])),
    researchTopicIds: Type.Optional(Type.Array(Type.String())),
    proposedDelayMs: Type.Optional(Type.Number({ minimum: 0 })),
    finishedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    sources: Type.Array(Type.Tuple([Type.String(), Type.String()])),
  },
  { additionalProperties: false },
);

/** Reads a decrypted checkpoint record; a record this host cannot read is refused, not guessed. */
export function parseProtectedRunCheckpoint(text: string) {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(savedRecord, value)) {
    throw new Error("Saved run checkpoint is invalid.");
  }
  return value;
}
