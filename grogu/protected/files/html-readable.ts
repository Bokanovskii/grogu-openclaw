// Alcove shows saved HTML files without running their scripts, so a page that builds its
// content in JavaScript opens blank. Reject such pages before they become deliverables.
const minVisibleChars = 40;

function isHtmlTarget(input: { action?: unknown; filename?: unknown }, text: string) {
  if (input.action === "create") {
    return typeof input.filename === "string" && /\.html?$/iu.test(input.filename);
  }
  return /^\s*(?:<!doctype html|<html[\s>])/iu.test(text);
}

function visibleText(html: string) {
  return html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<head\b[\s\S]*?<\/head\s*>/giu, " ")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&[a-z#0-9]+;/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Returns a fix-it message when an HTML create or update would show no static content. */
export function unreadableHtmlFileMessage(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) {
    return undefined;
  }
  const { action, filename, content, encoding } = input as Record<string, unknown>;
  if ((action !== "create" && action !== "update") || typeof content !== "string") {
    return undefined;
  }
  const text = encoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
  if (!isHtmlTarget({ action, filename }, text) || visibleText(text).length >= minVisibleChars) {
    return undefined;
  }
  return "This HTML file has no readable static content. Alcove opens saved HTML without running scripts, so write the full content as HTML in the body, or use show_widget for an interactive version. No changes were made.";
}
