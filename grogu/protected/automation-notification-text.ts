import { wrapExternalContent } from "../../src/security/external-content.js";

export const automationNoticeOpen = "[[GROGU_NOTIFICATION]]";
export const automationNoticeClose = "[[/GROGU_NOTIFICATION]]";

export const mainAutomationPostRefusals = {
  notification_not_requested:
    "Post to Main only after notification_decision confirms a useful update.",
  notification_unmarked:
    "Put the report between [[GROGU_NOTIFICATION]] and [[/GROGU_NOTIFICATION]], each alone on its own line. Use exactly one pair.",
  notification_not_useful:
    "The marked report has only routine or internal run status. Post a member-facing finding, or keep the result in run history.",
} as const;

export const resultPostRefusals = {
  ...mainAutomationPostRefusals,
  post_source_unavailable: "This run has no publication source grant.",
  post_topic_context_unavailable: "This turn has no topic context grant.",
  post_topic_context_changed: "The topic context changed. Read the current delivery context.",
  post_connector_source_required:
    "Before posting this topic to Main, read the exact Gmail thread or Messages row with the topic's deliveryContextId in topicDeliveryContextId.",
  post_destination_unavailable: "Use main or an exact linked-chat reference from this topic.",
  post_main_reference_required: "Use main for Main delivery.",
  quota_exceeded: "There is not enough member storage to stage this post.",
  storage_full: "Host storage is too full to stage this post.",
  busy: "Another operation is using the publication state.",
  not_found: "The publication source or destination is no longer available.",
  forbidden: "The current run does not have access to the publication source or destination.",
  member_inactive: "This member no longer has active access to publish.",
} as const;

export const mainAutomationPostLimit = 10;
export type MainAutomationLedgerPost = { sequence: number; text: string };

export function selectMainAutomationLedgerPosts(
  posts: readonly MainAutomationLedgerPost[],
  after: number,
) {
  const selected = posts
    .filter(({ sequence }) => sequence > after)
    .toSorted((left, right) => left.sequence - right.sequence)
    .slice(-mainAutomationPostLimit);
  return { posts: selected, through: selected.at(-1)?.sequence ?? after };
}

export function renderMainAutomationPostContext(posts: readonly { text: string }[]): string {
  return posts.length
    ? `Recent automation notifications for reference:\n${wrapExternalContent(
        posts.map(({ text }) => text).join("\n\n"),
        { source: "api" },
      )}`
    : "";
}

export function protectedUserModelText(text: string, context: string | undefined): string {
  return context ? `${context}\n\n${text}` : text;
}

export function extractAutomationNotice(text: string): string | undefined {
  const [outside, marked, extra] = text.split(automationNoticeOpen);
  if (outside === undefined || marked === undefined || extra !== undefined) {
    return undefined;
  }
  const [inside, after, duplicate] = marked.split(automationNoticeClose);
  if (
    outside.includes(automationNoticeClose) ||
    (outside && !outside.endsWith("\n")) ||
    !inside ||
    !/^\r?\n/u.test(inside) ||
    !inside.endsWith("\n") ||
    after === undefined ||
    (after && !/^\r?\n/u.test(after)) ||
    duplicate !== undefined
  ) {
    return undefined;
  }
  return inside.trim() || undefined;
}

export function withoutAutomationNoticeMarkers(text: string): string {
  if (!text.includes(automationNoticeOpen) && !text.includes(automationNoticeClose)) {
    return text;
  }
  return text.replaceAll(automationNoticeOpen, "").replaceAll(automationNoticeClose, "").trim();
}
