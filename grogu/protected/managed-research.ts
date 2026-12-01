import type {
  ProtectedAutomationStartRequest,
  ProtectedResearchState,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import type {
  ProtectedAutomationDraft,
  ProtectedAutomationRecord,
} from "../../packages/gateway-protocol/src/protected.js";
import { protectedConversationId } from "./automation-conversations.js";
import { ProtectedError } from "./errors.js";

export const managedResearchRequestId = "system-managed-research";
/** Members choose their own Research model and pause it; its objective and identity stay host-owned. */
export const managedResearchMemberPatchKeys: ReadonlySet<string> = new Set([
  "enabled",
  "model",
  "fallbackModel",
  "thinking",
]);
export const managedResearchId = (profileId: string) =>
  protectedConversationId(profileId, `automation-create:${managedResearchRequestId}`);
export const isManagedResearchAutomation = (profileId: string, automationId: string) =>
  automationId === managedResearchId(profileId);
export function assertMemberAutomationEditable(profileId: string, automationId: string) {
  if (isManagedResearchAutomation(profileId, automationId)) {
    throw new ProtectedError(
      409,
      "research_managed",
      "Research is system-managed. Use its pause or resume controls.",
    );
  }
}

export const managedResearchInstructions = [
  "Advance useful eligible research topics for this member.",
  "Read the fair due queue through research_topics and respect its order and source budgets.",
  "Keep member-private topics and isolated topics in their separately admitted passes.",
  "Use this fresh Grogu automation turn directly; do not delegate Research to child agents.",
  "Save evidence, findings, and uncertainty in the existing topic owner.",
  "Return useful findings with sessions_send mode=post to permitted linked references and main, using the topic's current deliveryContextId and a stable operationId.",
  "A staged post is pending source commit, not a delivery receipt. The host delivers after this turn commits.",
  "Request completion only after evidence satisfies the goal. Required delivery receipts must settle before finalization.",
  "Do not read unrelated conversations, invent evidence, publish content, or duplicate producer intake.",
].join("\n");

export function createManagedResearchOwner(
  input: {
    read(
      profileId: string,
      id: string,
    ): Promise<Pick<ProtectedAutomationRecord, "version" | "enabled"> | undefined>;
    readRequest(profileId: string): Promise<ProtectedAutomationStartRequest | undefined>;
    start(profileId: string, request: ProtectedAutomationStartRequest): Promise<void>;
    defaults(): Promise<Pick<ProtectedAutomationDraft, "agentId" | "model" | "thinking">>;
  },
  everyMs = 1_800_000,
) {
  const pending = new Map<string, Promise<ProtectedResearchState>>();
  return {
    reconcile(profileId: string): Promise<ProtectedResearchState> {
      const existing = pending.get(profileId);
      if (existing) {
        return existing;
      }
      const task = (async (): Promise<ProtectedResearchState> => {
        const id = managedResearchId(profileId);
        let automation = await input.read(profileId, id);
        if (automation && (automation.enabled || automation.version !== "1")) {
          return {
            automationId: id,
            version: automation.version,
            enabled: automation.enabled,
            managed: "research",
          };
        }
        let request = await input.readRequest(profileId);
        if (!automation && !request) {
          const defaults = await input.defaults();
          request = {
            requestId: managedResearchRequestId,
            start: true,
            draft: {
              ...defaults,
              name: "Research",
              instructions: managedResearchInstructions,
              whenToNotify: "Useful verified findings, material uncertainty, and completed goals.",
              contextAccess: "isolated",
              schedule: { kind: "every", everyMs },
            },
          };
        }
        if (request) {
          // The native creation owner recovers partial activation, but a terminal receipt never
          // re-enables a record that the member later paused.
          await input.start(profileId, request);
          automation = await input.read(profileId, id);
        }
        if (!automation) {
          throw new ProtectedError(
            503,
            "research_unavailable",
            "Research admission did not settle.",
          );
        }
        return {
          automationId: id,
          version: automation.version,
          enabled: automation.enabled,
          managed: "research",
        };
      })();
      pending.set(profileId, task);
      void task.then(
        () => pending.delete(profileId),
        () => pending.delete(profileId),
      );
      return task;
    },
  };
}
