import type {
  ProtectedAutomationStartRequest,
  ProtectedResearchState,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import type {
  ProtectedAutomationDraft,
  ProtectedAutomationRecord,
} from "../../packages/gateway-protocol/src/protected.js";
import { protectedConversationId } from "./chats.js";
import { ProtectedError } from "./errors.js";

export const managedResearchRequestId = "system-managed-research";
export const managedResearchWebSourceIds = ["web-search", "web-fetch"] as const;
/** Members choose their own Research model and quiet hours, and pause it; its objective and identity stay host-owned. */
export const managedResearchMemberPatchKeys: ReadonlySet<string> = new Set([
  "enabled",
  "model",
  "fallbackModel",
  "thinking",
  "quietHours",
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
  `For fresh public evidence, use ${managedResearchWebSourceIds[0]} for web_search and ${managedResearchWebSourceIds[1]} for web_fetch. Admit each call with source_attempt and record its actual outcome with source_result.`,
  "Keep member-private topics and isolated topics in their separately admitted passes.",
  "Use this fresh Grogu automation turn directly; do not delegate Research to child agents.",
  "Save evidence, findings, and uncertainty in the existing topic owner.",
  "Read each topic's observations before checking it. Reuse earlier work from chats or automations and record only the new check, finding, or next useful step. Do not query unrelated automation definitions.",
  "Set or revise a topic's expiresAtMs when its usefulness has a natural deadline. Leave open-ended goals without one. Never keep a one-day favor waiting forever.",
  "Record routine checks in topic notes; do not send them to Main. For a useful finding or completed goal, call notification_decision with notify:true before posting to Main.",
  "Use sessions_send mode=post for useful findings, with the topic's current deliveryContextId, a stable operationId, and a permitted linked reference or main.",
  "A staged post is pending source commit, not a delivery receipt. The host delivers after this turn commits.",
  "Request completion only after evidence satisfies the goal. Required delivery receipts must settle before finalization.",
  "Do not read unrelated conversations, invent evidence, publish content, or duplicate producer intake.",
].join("\n");

export type ManagedResearchCadence = Pick<ProtectedAutomationDraft, "schedule" | "pacing">;
/** Research chooses its next check within personal Grogu's 1-20 minute range; the fallback must fit the bounds. */
export const managedResearchCadence = {
  schedule: { kind: "every", everyMs: 1_200_000 },
  pacing: { minMs: 60_000, maxMs: 1_200_000 },
} satisfies ManagedResearchCadence;

const hasCadence = (automation: ManagedResearchCadence, cadence: ManagedResearchCadence) =>
  automation.schedule.kind === "every" &&
  cadence.schedule.kind === "every" &&
  automation.schedule.everyMs === cadence.schedule.everyMs &&
  automation.pacing?.minMs === cadence.pacing?.minMs &&
  automation.pacing?.maxMs === cadence.pacing?.maxMs;

export function createManagedResearchOwner(
  input: {
    read(
      profileId: string,
      id: string,
    ): Promise<
      Pick<ProtectedAutomationRecord, "version" | "enabled" | "schedule" | "pacing"> | undefined
    >;
    readRequest(profileId: string): Promise<ProtectedAutomationStartRequest | undefined>;
    start(profileId: string, request: ProtectedAutomationStartRequest): Promise<void>;
    /** Host-only versioned patch; a busy or changed definition leaves the record for the next reconcile. */
    updateCadence(
      profileId: string,
      id: string,
      version: string,
      cadence: ManagedResearchCadence,
    ): Promise<void>;
    defaults(): Promise<Pick<ProtectedAutomationDraft, "agentId" | "model" | "thinking">>;
  },
  cadence: ManagedResearchCadence = managedResearchCadence,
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
        if (!automation || (!automation.enabled && automation.version === "1")) {
          automation = await admit(profileId, id, automation);
        }
        if (!hasCadence(automation, cadence)) {
          await input.updateCadence(profileId, id, automation.version, cadence);
          automation = (await input.read(profileId, id)) ?? automation;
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

  async function admit(
    profileId: string,
    id: string,
    existing: Awaited<ReturnType<typeof input.read>>,
  ) {
    let automation = existing;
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
          ...cadence,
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
      throw new ProtectedError(503, "research_unavailable", "Research admission did not settle.");
    }
    return automation;
  }
}
