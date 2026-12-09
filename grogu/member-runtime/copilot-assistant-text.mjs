const continuation = /^\s*(?:\.{3}|…)\s*(?=[\p{L}\p{N}])/u;
const partialPrefix = /^\s*(?:(?:\.{1,2})|(?:\.{3}|…)\s*)?$/u;
const maxContinuationPrefix = 32;

function splitAssistantBoundary(previous, next) {
  const marker = continuation.exec(next);
  return marker &&
    marker[0].length <= maxContinuationPrefix &&
    previous &&
    !/[.!?…]$/u.test(previous.trimEnd())
    ? { separator: " ", text: next.slice(marker[0].length), continuation: true }
    : { separator: "\n\n", text: next, continuation: false };
}

export function joinCopilotAssistantText(previous, next) {
  if (!previous) {
    return next;
  }
  const boundary = splitAssistantBoundary(previous, next);
  return `${boundary.continuation ? previous.trimEnd() : previous}${boundary.separator}${boundary.text}`;
}

export function createCopilotAssistantStream() {
  let messageId;
  let lastText = "";
  let trailing = "";
  let prefix = "";
  let joining = false;

  const append = (text) => {
    const block = trailing + text;
    const visible = block.trimEnd();
    trailing = block.slice(visible.length);
    if (visible) {
      lastText = visible.at(-1);
    }
    return visible;
  };
  const flushBoundary = () => {
    const boundary = splitAssistantBoundary(lastText, prefix);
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
      if (messageId && id && id !== messageId) {
        if (joining) {
          output = flushBoundary();
        }
        joining = true;
      }
      messageId = id ?? messageId;
      if (!joining) {
        return output + append(delta);
      }
      prefix += delta;
      return prefix.length <= maxContinuationPrefix && partialPrefix.test(prefix)
        ? output
        : output + flushBoundary();
    },
    finish() {
      const output = joining ? flushBoundary() : "";
      const final = output + trailing;
      trailing = "";
      return final;
    },
  };
}
