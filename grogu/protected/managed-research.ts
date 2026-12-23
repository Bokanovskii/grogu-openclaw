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
/** Owner-only digest of personal connections; provisioned while the host serves them. */
export const managedPersonalConnectionsRequestId = "system-managed-personal-connections";
/** Members choose a managed automation's model and quiet hours, and pause it; its objective and identity stay host-owned. */
export const managedResearchMemberPatchKeys: ReadonlySet<string> = new Set([
  "enabled",
  "model",
  "fallbackModel",
  "thinking",
  "contextSize",
  "quietHours",
]);
const managedAutomationId = (profileId: string, requestId: string) =>
  protectedConversationId(profileId, `automation-create:${requestId}`);
export const managedResearchId = (profileId: string) =>
  managedAutomationId(profileId, managedResearchRequestId);
export const managedPersonalConnectionsId = (profileId: string) =>
  managedAutomationId(profileId, managedPersonalConnectionsRequestId);
export const isManagedResearchAutomation = (profileId: string, automationId: string) =>
  automationId === managedResearchId(profileId);
export const isManagedAutomation = (profileId: string, automationId: string) =>
  isManagedResearchAutomation(profileId, automationId) ||
  automationId === managedPersonalConnectionsId(profileId);
export const isManagedAutomationRequest = (requestId: string) =>
  requestId === managedResearchRequestId || requestId === managedPersonalConnectionsRequestId;
export function assertMemberAutomationEditable(profileId: string, automationId: string) {
  if (isManagedAutomation(profileId, automationId)) {
    throw new ProtectedError(
      409,
      "research_managed",
      "This automation is managed by Alcove. Use its pause or resume controls.",
    );
  }
}

export const managedResearchInstructions = [
  "Advance useful eligible research topics for this member.",
  "Start with research_topics due limit:3. Work in the returned order: the least-served round first, then priority. Do not check waiting topics or monitoring topics that are not due.",
  "Use Grogu's available web, browser, or script tools for fresh evidence. Public web search and fetch need no Research source registration.",
  "Use this fresh Grogu automation turn directly; do not delegate Research to child agents.",
  "Save evidence, findings, and uncertainty in the existing topic owner.",
  "Get each selected topic and read its saved fetch steps and observations. Reuse earlier evidence and advance one useful question per topic. Do not query unrelated automation definitions.",
  "Set or revise a topic's expiresAtMs when its usefulness has a natural deadline: news and one-off events close soon after the event, and a past trip or decision closes now. Topics Grogu started close at the earlier of that deadline and 14 days after their last new information. Set expiresAtMs to now when a topic is no longer relevant.",
  "For each topic checked, call record_check with its id, current expectedRevision, and actual result, even when nothing changed or a source failed. The host supplies operationId. Aim for two or three short sentences in observation: outcome, strongest evidence or blocker, and next step. Keep it well below 1,000 characters; do not paste excerpts or restate the brief. If rejected for length, shorten the observation and retry the same check. Set newInformation:true only for a new finding. Do not send routine checks to Main. For a useful finding or completed goal, call notification_decision with notify:true before posting to Main.",
  "Use next_check to request a one-minute delay while useful ready work remains. Otherwise choose the earliest useful recheck within the supported one-to-twenty-minute range. Respect source retry timing; do not poll a topic that is waiting for the member.",
  "Use sessions_send mode=post for useful findings, with the topic's current deliveryContextId, a stable operationId, and a permitted linked reference or main. Each post covers one topic; never combine findings from different topics in one post.",
  "A staged post is pending source commit, not a delivery receipt. The host delivers after this turn commits.",
  "Request completion only after evidence satisfies the goal. Required delivery receipts must settle before finalization.",
  "Do not read unrelated conversations, invent evidence, publish content, or duplicate producer intake.",
].join("\n");

export function managedResearchCoverage(
  researchId: string,
  automations: readonly {
    id: string;
    enabled: boolean;
    definition: Pick<ProtectedAutomationDraft, "contextAccess" | "researchTopicIds">;
  }[],
): string[] {
  const ids = new Set<string>();
  for (const { id, enabled, definition } of automations) {
    if (id !== researchId && enabled && definition.contextAccess !== "isolated") {
      for (const topicId of definition.researchTopicIds ?? []) {
        ids.add(topicId);
      }
    }
  }
  return ids.size
    ? [
        `Topics followed by another enabled automation (IDs): ${JSON.stringify([...ids].toSorted().slice(0, 48))}`,
        "If one of these topics is due, read its saved evidence. Pass on work or a finding already covered by fresh linked evidence when nothing else needs attention. A link alone is not evidence that a check happened. Keep the normal due check when evidence is missing or stale, and act on distinct findings, needed decisions, or deadlines.",
      ]
    : [];
}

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

type ManagedAutomationState = Omit<ProtectedResearchState, "managed">;
type ManagedAutomationInput = {
  read(
    profileId: string,
    id: string,
  ): Promise<
    | Pick<
        ProtectedAutomationRecord,
        "version" | "enabled" | "schedule" | "pacing" | "contextAccess"
      >
    | undefined
  >;
  readRequest(
    profileId: string,
    requestId: string,
  ): Promise<ProtectedAutomationStartRequest | undefined>;
  start(profileId: string, request: ProtectedAutomationStartRequest): Promise<void>;
  updateDefinition(
    profileId: string,
    id: string,
    version: string,
    patch: { contextAccess?: "member" } & Partial<ManagedResearchCadence>,
  ): Promise<void>;
  defaults(): Promise<Pick<ProtectedAutomationDraft, "agentId" | "model" | "thinking">>;
};

/** Creates and recovers one host-owned automation per member through the native creation owner. */
export function createManagedAutomationOwner(
  input: ManagedAutomationInput,
  definition: {
    requestId: string;
    draft: Omit<ProtectedAutomationDraft, "agentId" | "model" | "thinking">;
    /** Host-owned cadence restored on every reconcile; omit to keep the member's record as saved. */
    cadence?: ManagedResearchCadence;
  },
) {
  const pending = new Map<string, Promise<ManagedAutomationState>>();
  return {
    reconcile(profileId: string): Promise<ManagedAutomationState> {
      const existing = pending.get(profileId);
      if (existing) {
        return existing;
      }
      const task = (async (): Promise<ManagedAutomationState> => {
        const id = managedAutomationId(profileId, definition.requestId);
        let automation = await input.read(profileId, id);
        if (!automation || (!automation.enabled && automation.version === "1")) {
          automation = await admit(profileId, id, automation);
        }
        const cadence =
          definition.cadence && !hasCadence(automation, definition.cadence)
            ? definition.cadence
            : undefined;
        const contextAccess =
          definition.requestId === managedResearchRequestId &&
          automation.contextAccess === "isolated"
            ? "member"
            : undefined;
        if (cadence || contextAccess) {
          await input.updateDefinition(profileId, id, automation.version, {
            ...cadence,
            ...(contextAccess && { contextAccess }),
          });
          automation = (await input.read(profileId, id)) ?? automation;
        }
        return {
          automationId: id,
          version: automation.version,
          enabled: automation.enabled,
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
    let request = await input.readRequest(profileId, definition.requestId);
    if (!automation && !request) {
      request = {
        requestId: definition.requestId,
        start: true,
        draft: { ...(await input.defaults()), ...definition.draft },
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
        `${definition.draft.name} admission did not settle.`,
      );
    }
    return automation;
  }
}

const managedResearchWhenToNotify =
  "Useful verified findings, material uncertainty, and completed goals.";
const managedPersonalConnectionsInstructions = [
  "Review new incoming Messages and Gmail for updates worth tracking. Skip messages and emails I sent, and routine account, security, billing, and sign-in notices from services I use.",
  "Process each connector page before reading the next. Call research_topics lookup once per page with status active and one query per email or message. Use each item's distinctive names, organizations, or events. Give each email in a thread its own query. Do not replace these queries with a topic list or a single query for the whole page. Get matching topics and use record_check for verified findings. Put all topic edits for the page in one update call with an updates list. Do not advance a source's progress marker past an item whose lookup did not finish. Distinguish an empty read from a failed read.",
  "Compare the evidence with the compact list of all active Research topics, not just topics this automation follows. A lookup match is only a lead. Read the topic's brief and the actual source, not just the email subject. Check that they concern the same subject and, when relevant, the same event, location, and dates. If they do not match, do not update or close the topic or notify about it. A shared keyword or organization is not enough.",
  "For each matching topic, record what you checked, even if nothing changed. Update the topic with any verified new evidence. When the evidence shows a topic's goal is already done, such as a booking, registration, or purchase confirmation, close the topic in this run: use complete when it has a completion rule, otherwise set its expiresAtMs to now. Tell me about any remaining step, such as a waiver to sign, before you close it; that step does not keep the topic open.",
  "A provider's confirmation or reminder of my upcoming reservation, addressed to me for the same item and dates, shows that I booked it. It meets completion rules such as 'until the owner confirms booking'; do not wait for me to confirm it again. Mail older than the progress marker can still close a topic: for each active topic this automation follows whose goal is a booking, registration, or purchase, search Gmail once with its key terms, such as the provider and dates, and read any matching confirmation or reminder. This search does not move the progress marker.",
  "Start a new topic only when the evidence supports a concrete goal and no existing topic fits. Keep private message text, contact details, and private links out of notes and reports. Do not send external messages, change my email, or submit forms. A qualifying alert staged in Alcove Main is not an external message.",
  "To post a verified topic match to Main, read the exact Gmail thread or Messages row with the topic's deliveryContextId in the read's topicDeliveryContextId. For Messages use limit: 1 and narrow the time or query to the matching message. An inbox preview or multiple Messages rows do not qualify. Then use the current topic deliveryContextId in sessions_send mode=post. If the read fails or does not show a match, leave it unposted; do not post it as an unbound alert. The host adds the source date and subject when available; omit those, senders, links, and IDs from the report.",
].join("\n");
const managedPersonalConnectionsWhenToNotify =
  "Notify only for a verified material finding that needs my attention. Do not notify for routine intake, unchanged results, a connection check with no evidence, messages I sent, or routine account notices.";

/** Managed objectives are host-owned: runs use the current text, not the copy saved at admission. */
export function managedAutomationObjective(
  profileId: string,
  automationId: string,
): Pick<ProtectedAutomationDraft, "instructions" | "whenToNotify"> | undefined {
  if (isManagedResearchAutomation(profileId, automationId)) {
    return { instructions: managedResearchInstructions, whenToNotify: managedResearchWhenToNotify };
  }
  if (automationId === managedPersonalConnectionsId(profileId)) {
    return {
      instructions: managedPersonalConnectionsInstructions,
      whenToNotify: managedPersonalConnectionsWhenToNotify,
    };
  }
  return undefined;
}

export const managedPersonalConnectionsDefinition = {
  requestId: managedPersonalConnectionsRequestId,
  draft: {
    name: "Personal Connections",
    instructions: managedPersonalConnectionsInstructions,
    whenToNotify: managedPersonalConnectionsWhenToNotify,
    contextAccess: "member",
    schedule: { kind: "every", everyMs: 3_600_000 },
  },
} satisfies Parameters<typeof createManagedAutomationOwner>[1];

export function createManagedResearchOwner(
  input: ManagedAutomationInput,
  cadence: ManagedResearchCadence = managedResearchCadence,
) {
  const owner = createManagedAutomationOwner(input, {
    requestId: managedResearchRequestId,
    cadence,
    draft: {
      name: "Research",
      instructions: managedResearchInstructions,
      whenToNotify: managedResearchWhenToNotify,
      contextAccess: "member",
      ...cadence,
    },
  });
  return {
    reconcile: async (profileId: string): Promise<ProtectedResearchState> => ({
      ...(await owner.reconcile(profileId)),
      managed: "research",
    }),
  };
}
