import { protectedStorageValueContext } from "../../src/storage/sqlite-encryption.js";
import type { AutomationState } from "./automations-chat/automation-state.js";

/**
 * Host-held run state saved with each mid-turn journal checkpoint. Staged Main posts and topic
 * writes are not here: their owners (the research ledger and topic storage) already hold them.
 */
export type ProtectedRunCheckpointState = {
  notify?: boolean;
  completed: boolean;
  markers: AutomationState;
  researchTopicIds?: string[];
  proposedDelayMs?: number;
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
