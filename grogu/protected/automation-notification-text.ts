import { wrapExternalContent } from "../../src/security/external-content.js";
import { plainReplyOptions } from "./reply-options.js";

export const automationNoticeOpen = "[[GROGU_NOTIFICATION]]";
export const automationNoticeClose = "[[/GROGU_NOTIFICATION]]";
export const scheduledCheckOfferLine = "Want a scheduled check? Reply to review a proposal.";

export const mainAutomationPostRefusals = {
  notification_not_requested: "This run is set to stay quiet. Keep the result in run history.",
  notification_not_useful:
    "The report has only routine or internal run status. Post a member-facing finding, or keep the result in run history.",
} as const;

export const resultPostRefusals = {
  ...mainAutomationPostRefusals,
  post_source_unavailable: "This run has no publication source grant.",
  post_topic_context_unavailable: "Use topicIds only in a turn with Research access.",
  post_topic_context_changed: "Read the current topic before posting again with topicIds.",
  post_connector_source_required:
    "Before posting, read the exact Gmail thread or Messages row with the same topicIds.",
  post_destination_unavailable: "Use main or an exact linked-chat reference from this topic.",
  post_isolated_destination: "An isolated automation can post only to its member's Main chat.",
  post_self: "Choose another chat. You cannot post to the chat running this turn.",
  post_conflict: "This post was already saved with a different target or message.",
  post_main_reference_required: "Use main for Main delivery.",
  post_not_due: "The Main post is already staged. Do not post again.",
  post_outcome_unconfirmed:
    "Alcove could not confirm the post. Do not repeat it until its outcome is known.",
  quota_exceeded: "There is not enough member storage to stage this post.",
  storage_full: "Host storage is too full to stage this post.",
  busy: "Another operation is using the publication state.",
  not_found: "The publication source or destination is no longer available.",
  forbidden: "The current run does not have access to the publication source or destination.",
  member_inactive: "This member no longer has active access to publish.",
} as const;

export const conversationPostLimit = 10;
export type ConversationLedgerPost = { sequence: number; text: string; from?: string };

export function selectConversationLedgerPosts(
  posts: readonly ConversationLedgerPost[],
  after: number,
) {
  const selected = posts
    .filter(({ sequence }) => sequence > after)
    .toSorted((left, right) => left.sequence - right.sequence)
    .slice(-conversationPostLimit);
  return { posts: selected, through: selected.at(-1)?.sequence ?? after };
}

export function renderConversationPostContext(
  posts: readonly Pick<ConversationLedgerPost, "from" | "text">[],
): string {
  return posts.length
    ? `Recent posts to this chat for reference:\n${wrapExternalContent(
        posts
          .map(
            ({ from, text }) =>
              `${from === undefined ? "" : `From ${from}:\n`}${plainReplyOptions(text)}`,
          )
          .join("\n\n"),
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

export function automationPostNotice(text: string): string {
  return extractAutomationNotice(text) ?? withoutAutomationNoticeMarkers(text);
}
