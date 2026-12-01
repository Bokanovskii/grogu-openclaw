import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export const CONVERSATION_TITLE_MAX_CHARS = 60;
export const CONVERSATION_TITLE_SOURCE_MAX_CHARS = 1_000;
export const CONVERSATION_TITLE_PROMPT =
  "Generate a concise session title (3-6 words, max 60 characters) in the source language. Use sentence case. No emoji.";

export function boundConversationTitleSource(text: string): string {
  return truncateUtf16Safe(text.trim(), CONVERSATION_TITLE_SOURCE_MAX_CHARS);
}

export function normalizeConversationTitle(raw: string): string | null {
  const firstLine = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("```"));
  if (!firstLine) {
    return null;
  }
  const title = truncateUtf16Safe(
    firstLine
      .replace(/^title\s*:\s*/i, "")
      .replace(/\s+/g, " ")
      .trim(),
    CONVERSATION_TITLE_MAX_CHARS,
  );
  const quotes = /["'`„“”«»‘’]/gu;
  const quotePairs: Record<string, string> = {
    '"': '"',
    "'": "'",
    "`": "`",
    "„": "“",
    "“": "”",
    "«": "»",
    "»": "«",
    "‘": "’",
  };
  const pending: Array<{ index: number; close: string }> = [];
  const removed = new Set<number>();
  // Pair after truncation so a cut-off span cannot leave a dangling delimiter.
  for (const match of title.matchAll(quotes)) {
    const character = match[0];
    const index = match.index;
    const opening = pending.at(-1);
    const before = title.slice(0, index);
    const after = title.slice(index + 1);
    if (/['’]/u.test(character) && /[\p{L}\p{M}\p{N}]$/u.test(before)) {
      if (/^[\p{L}\p{M}\p{N}]/u.test(after)) {
        continue;
      }
      if (after || /s$/iu.test(before)) {
        // Look past contractions before treating a possessive as a wrapper's closer.
        const nextDelimiter = /‘|(?<![\p{L}\p{M}\p{N}])['’]|['’](?![\p{L}\p{M}\p{N}])/u.exec(after);
        if (
          opening?.close !== character ||
          (nextDelimiter?.[0] === character &&
            !/^[\p{L}\p{M}\p{N}]/u.test(after.slice(nextDelimiter.index + 1)))
        ) {
          continue;
        }
      }
    }
    if (opening?.close === character) {
      pending.pop();
      removed.delete(opening.index);
      if (/^[\s"'`„“”«»‘’]*$/u.test(title.slice(0, opening.index) + title.slice(index + 1))) {
        removed.add(opening.index);
        removed.add(index);
      }
    } else if (quotePairs[character]) {
      pending.push({ index, close: quotePairs[character] });
      removed.add(index);
    } else if (/[”’]/u.test(character)) {
      removed.add(index);
    }
  }
  const normalized = title
    .replace(quotes, (quote, index) => (removed.has(index) ? "" : quote))
    .trim();
  return /[^\s"'`„“”«»‘’]/u.test(normalized) ? normalized : null;
}

/** A single-request provider can time out while the overlapping reply holds its slot. */
export async function retryConversationTitleAfterReply(
  generate: () => Promise<string | null>,
  retryAfter?: Promise<void>,
): Promise<string | null> {
  const title = await generate();
  if (title || !retryAfter) {
    return title;
  }
  await retryAfter;
  return await generate();
}
