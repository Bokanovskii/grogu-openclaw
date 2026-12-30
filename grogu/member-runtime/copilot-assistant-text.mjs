const continuation = /^\s*(?:\.{3}|…)\s*(?=[\p{L}\p{N}])/u;
const partialPrefix = /^\s*(?:(?:\.{1,2})|(?:\.{3}|…)\s*)?$/u;
const maxContinuationPrefix = 32;
const maxOverlap = 256;
const word = /[\p{L}\p{N}_][\p{L}\p{N}\p{M}_]*(?:['’-][\p{L}\p{N}_][\p{L}\p{N}\p{M}_]*)*/gu;
const wordContinuation = /^[\p{L}\p{N}\p{M}_'’-]/u;

function splitAssistantBoundary(previous, next, pending = false) {
  const marker = continuation.exec(next);
  const continued = Boolean(
    marker && marker[0].length <= maxContinuationPrefix && previous && !/[.!?…]$/u.test(previous),
  );
  if (pending && next.length <= maxContinuationPrefix && partialPrefix.test(next)) {
    return undefined;
  }
  const unmarked =
    marker && marker[0].length <= maxContinuationPrefix ? next.slice(marker[0].length) : next;
  const leading = /^\s*/u.exec(unmarked)[0].length;
  const body = leading <= maxContinuationPrefix ? unmarked.slice(leading) : unmarked;
  // Keep an extra character to distinguish a whole word from a clipped suffix.
  const tail = previous.slice(-maxOverlap - 1);
  const words = [...tail.matchAll(word)];
  for (let index = 0; index + 2 < words.length; index++) {
    const start = words[index].index;
    if (start === 0 && previous.length > maxOverlap) {
      continue;
    }
    const overlap = tail.slice(start);
    if (pending && overlap.startsWith(body) && body.length <= overlap.length) {
      return undefined;
    }
    if (body.startsWith(overlap) && !wordContinuation.test(body.slice(overlap.length))) {
      return { separator: "", text: body.slice(overlap.length), continuation: true };
    }
  }
  return continued
    ? { separator: " ", text: next.slice(marker[0].length), continuation: true }
    : { separator: "\n\n", text: next, continuation: false };
}

export function joinCopilotAssistantText(previous, next, replaceUnlessContinued = false) {
  if (!previous) {
    return next;
  }
  const boundary = splitAssistantBoundary(previous.trimEnd(), next);
  if (replaceUnlessContinued && !boundary.continuation) {
    return next;
  }
  return `${boundary.continuation ? previous.trimEnd() : previous}${boundary.separator}${boundary.text}`;
}

export function copilotWorkNote(text, hasWork) {
  return `${hasWork ? "\n\n" : ""}${text}\n\n`;
}

export function isCopilotReplyToolStart(event, replyTurnId) {
  if (event.checkpoint || event.ephemeral || event.agentId !== undefined) {
    return false;
  }
  const { type, data } = event;
  return (
    (type === "tool.execution_start" || type === "subagent.started") &&
    (!replyTurnId || !data.turnId || data.turnId === replyTurnId)
  );
}

export function createCopilotAssistantStream(previous = "") {
  let messageId;
  let lastText = previous.trimEnd().slice(-maxOverlap - 1);
  let seeded = Boolean(lastText);
  let trailing = "";
  let prefix = "";
  let joining = false;

  const append = (text) => {
    const block = trailing + text;
    const visible = block.trimEnd();
    trailing = block.slice(visible.length);
    if (visible) {
      lastText = (lastText + visible).slice(-maxOverlap - 1);
    }
    return visible;
  };
  const flushBoundary = (boundary = splitAssistantBoundary(lastText, prefix)) => {
    if (boundary.continuation) {
      trailing = "";
    }
    const text = append(boundary.separator + boundary.text);
    prefix = "";
    joining = false;
    return text;
  };
  return {
    push(id, delta) {
      if (!delta) {
        return "";
      }
      let output = "";
      if (seeded || (messageId && id && id !== messageId)) {
        if (joining) {
          output = flushBoundary();
        }
        joining = true;
      }
      seeded = false;
      messageId = id ?? messageId;
      if (!joining) {
        return output + append(delta);
      }
      prefix += delta;
      const boundary = splitAssistantBoundary(lastText, prefix, true);
      return boundary ? output + flushBoundary(boundary) : output;
    },
    finish() {
      const output = joining ? flushBoundary() : "";
      const final = output + trailing;
      trailing = "";
      return final;
    },
  };
}
