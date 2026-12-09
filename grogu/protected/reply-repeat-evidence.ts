import { isRecord } from "@openclaw/normalization-core/record-coerce";

const maxText = 64 * 1024;
const maxWords = 8;
export const maxReplyMessages = 128;

export function replyRepeatWords(text: string) {
  const words = text.slice(0, maxText).match(/[\p{L}\p{N}\p{M}_]+/gu) ?? [];
  let longest = 0;
  for (let at = 3; at + 3 <= words.length && longest < maxWords; at++) {
    for (
      let size = Math.max(3, longest + 1);
      size <= maxWords && size <= at && at + size <= words.length;
      size++
    ) {
      let offset = 0;
      while (offset < size && words[at - size + offset] === words[at + offset]) {
        offset++;
      }
      if (offset === size) {
        longest = size;
      }
    }
  }
  return longest;
}

export const repeatSeam = (repeatedWords: number) => ({
  repeatSeam: repeatedWords >= 3,
  repeatedWords,
});
export type ReplyRepeatEvidence = {
  provider?: ReturnType<typeof repeatSeam>;
  sdkFinal?: ReturnType<typeof repeatSeam> & { messagesJoined: number };
  saved?: ReturnType<typeof repeatSeam>;
};

export function collectSdkReplyRepeats() {
  let raw = "";
  let count = 0;
  return {
    append(text: string) {
      count = Math.min(maxReplyMessages, count + 1);
      if (raw.length < maxText) {
        raw += `\n${text.slice(0, maxText - raw.length - 1)}`;
      }
    },
    finish(saved: string): Pick<ReplyRepeatEvidence, "sdkFinal" | "saved"> {
      return {
        ...(count && { sdkFinal: { ...repeatSeam(replyRepeatWords(raw)), messagesJoined: count } }),
        saved: repeatSeam(replyRepeatWords(saved)),
      };
    },
  };
}

export function readReplyRepeatEvidence(value: unknown): ReplyRepeatEvidence | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const read = (part: unknown) => {
    if (
      !isRecord(part) ||
      typeof part.repeatedWords !== "number" ||
      !Number.isInteger(part.repeatedWords) ||
      part.repeatedWords < 0 ||
      part.repeatedWords > maxWords ||
      part.repeatSeam !== part.repeatedWords >= 3
    ) {
      return undefined;
    }
    return repeatSeam(part.repeatedWords);
  };
  const provider = read(value.provider);
  const saved = read(value.saved);
  const final = read(value.sdkFinal);
  const count = isRecord(value.sdkFinal) ? value.sdkFinal.messagesJoined : undefined;
  const sdkFinal =
    final &&
    typeof count === "number" &&
    Number.isInteger(count) &&
    count >= 1 &&
    count <= maxReplyMessages
      ? { ...final, messagesJoined: count }
      : undefined;
  return provider || sdkFinal || saved ? { provider, sdkFinal, saved } : undefined;
}

export function observeSparkyReply(streaming: boolean) {
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let observed = false;
  let skipLine = false;
  function record(payload: string, key: "delta" | "message") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      return;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.choices)) {
      return;
    }
    const choice = parsed.choices.find(
      (candidate: unknown) =>
        isRecord(candidate) && (candidate.index === 0 || candidate.index === undefined),
    );
    const part = isRecord(choice) ? choice[key] : undefined;
    if (isRecord(part) && typeof part.content === "string" && part.content) {
      observed = true;
      text += part.content.slice(0, maxText - text.length);
    }
  }
  function line(value: string) {
    if (!skipLine && value.length <= maxText && value.startsWith("data:")) {
      record(value.slice(5), "delta");
    }
    skipLine = false;
  }
  return {
    push(chunk: Uint8Array) {
      if (text.length === maxText) {
        return;
      }
      const next = decoder.decode(chunk, { stream: true });
      if (!streaming) {
        buffer += next.slice(0, maxText + 1 - buffer.length);
        return;
      }
      const parts = next.split("\n");
      const tail = parts.pop() ?? "";
      for (const part of parts) {
        line(buffer + part);
        buffer = "";
      }
      if (!skipLine) {
        buffer += tail;
        if (buffer.length > maxText) {
          skipLine = true;
          buffer = "";
        }
      }
    },
    finish() {
      buffer += decoder.decode();
      if (streaming) {
        line(buffer);
      } else if (buffer.length <= maxText) {
        record(buffer, "message");
      }
      return observed ? repeatSeam(replyRepeatWords(text)) : undefined;
    },
  };
}
