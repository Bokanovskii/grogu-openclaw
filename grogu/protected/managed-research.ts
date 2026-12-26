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
  "For a booking, registration, or purchase, search the member's Gmail before the web and verify the confirmation against the topic's subject, event, and dates.",
  "Record every check, even when nothing changed or a source failed. Keep deadlines tied to when each topic stops being useful. Do not send routine checks to Main. For a useful finding or completed goal, call notification_decision with notify:true before posting to Main.",
  "Use next_check to request a one-minute delay while useful ready work remains. Otherwise choose the earliest useful recheck within the supported one-to-twenty-minute range. Respect source retry timing; do not poll a topic that is waiting for the member.",
  "Post each useful topic separately, with its ID in topicIds and a stable operationId for each permitted destination.",
  "A staged post is pending source commit, not a delivery receipt. The host delivers after this turn commits.",
  "When evidence satisfies the goal, stage any permitted posts first, then call complete to close the topic. Posts deliver independently.",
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
  "Process each connector page before reading the next. Call research_topics lookup once per page with status active and one query per email or message. Use each item's distinctive names, organizations, or events. Give each email in a thread its own query. Do not replace these queries with a topic list or a single query for the whole page. Save verified findings in one update call with an updates list. For each new finding, put observation and newInformation:true inside changes. Do not advance a source's progress marker past an item whose lookup did not finish. Distinguish an empty read from a failed read.",
  "Read the topic brief and the actual message, not just the subject. Match the subject and relevant event, location, and dates before updating, closing, or notifying. Merge only when both topics track the same goal.",
  "When new evidence proves the goal is done, close the topic in this run: use complete if it has a completion rule, otherwise set expiresAtMs to now. A confirmation or reminder sent to me for the same reservation and dates is proof of booking. Report any remaining step, such as a waiver, without keeping the topic open.",
  "Start a new topic only when the evidence supports a concrete goal and no existing topic fits. Keep private message text, contact details, and private links out of notes and reports. Do not send external messages, change my email, or submit forms. A qualifying alert staged in Alcove Main is not an external message.",
  "Read the exact Gmail thread or Messages row with one ID in topicIds before posting that topic to Main with the same topicIds. For Messages, use limit: 1 and narrow the time or query to the match. Inbox previews do not qualify. If the read fails or does not match, do not post the finding. The host adds the source date and subject when available. Omit those, senders, links, and IDs from the report.",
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
