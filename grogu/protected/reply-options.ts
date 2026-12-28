import { parseFenceSpans } from "../../packages/markdown-core/src/fences.js";

/** Keep the answer lines when copying a reply out of its Markdown renderer. */
export function plainReplyOptions(text: string): string {
  if (!text.includes("```options")) {
    return text;
  }
  let projected = text;
  for (const { start, end, openLine } of parseFenceSpans(text).toReversed()) {
    if (/^```options[ \t]*$/u.test(openLine)) {
      const block = text.slice(start, end);
      const plain = block.replace(/^```options[ \t]*\r?\n([^`]*?)\r?\n```[ \t]*(\r?)$/u, "$1$2");
      projected = `${projected.slice(0, start)}${plain}${projected.slice(end)}`;
    }
  }
  return projected;
}
