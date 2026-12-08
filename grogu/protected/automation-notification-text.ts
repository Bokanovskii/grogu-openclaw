import { wrapExternalContent } from "../../src/security/external-content.js";

export const automationNoticeOpen = "[[GROGU_NOTIFICATION]]";
export const automationNoticeClose = "[[/GROGU_NOTIFICATION]]";

export type MainAutomationPosts = { through: string | null; context: string };
export type MainAutomationPostSelection = {
  through: string | null;
  posts: readonly { text: string }[];
};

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
