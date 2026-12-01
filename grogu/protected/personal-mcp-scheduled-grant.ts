import { isDeepStrictEqual } from "node:util";
import type { ProtectedPersonalConnectionRead } from "@openclaw/gateway-protocol/protected";
import type { ProtectedAutomationStorageRecord } from "../../src/state/protected-automations.js";

type SyntheticPausedGrant = Readonly<{
  profileId: string;
  automationId: string;
  definitionRevision: number;
  operation: ProtectedPersonalConnectionRead;
  expiresAt: number;
  revoked: AbortSignal;
}>;

type PausedAutomationFacts = Pick<
  ProtectedAutomationStorageRecord,
  "id" | "centralOwnerProfileId" | "definitionRevision" | "enabled" | "relation"
>;

/** Matches review scope only. A matching paused definition is not an admitted occurrence. */
export function createSyntheticPausedPersonalReadPolicy(grant?: SyntheticPausedGrant) {
  const reviewed = grant && { ...grant, operation: structuredClone(grant.operation) };
  return (input: {
    profileId: string;
    automationId: string;
    automation: PausedAutomationFacts | undefined;
    operation: ProtectedPersonalConnectionRead;
    now: number;
  }): boolean => {
    const { automation, operation, now } = input;
    return (
      reviewed !== undefined &&
      automation !== undefined &&
      !reviewed.revoked.aborted &&
      Number.isSafeInteger(reviewed.expiresAt) &&
      Number.isSafeInteger(now) &&
      now >= 0 &&
      now < reviewed.expiresAt &&
      reviewed.profileId !== "" &&
      input.profileId === reviewed.profileId &&
      automation.centralOwnerProfileId === reviewed.profileId &&
      automation.relation === "owner" &&
      reviewed.automationId !== "" &&
      input.automationId === reviewed.automationId &&
      automation.id === reviewed.automationId &&
      Number.isSafeInteger(reviewed.definitionRevision) &&
      reviewed.definitionRevision > 0 &&
      automation.definitionRevision === reviewed.definitionRevision &&
      !automation.enabled &&
      reviewed.operation.connectionId !== "" &&
      operation.connectionId === reviewed.operation.connectionId &&
      reviewed.operation.tool !== "" &&
      operation.tool === reviewed.operation.tool &&
      isDeepStrictEqual(operation.arguments, reviewed.operation.arguments)
    );
  };
}
