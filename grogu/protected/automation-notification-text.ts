import { wrapExternalContent } from "../../src/security/external-content.js";

export const automationNoticeOpen = "[[GROGU_NOTIFICATION]]";
export const automationNoticeClose = "[[/GROGU_NOTIFICATION]]";

export const mainAutomationPostRefusals = {
  notification_not_requested:
    "Post to Main only after notification_decision confirms a useful update.",
  notification_not_useful:
    "Use one marked, member-facing report. Keep internal or placeholder results in run history.",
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
  return context ? `${text}\n\n${context}` : text;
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
