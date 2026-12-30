const subjectKeys = ["query", "url", "command", "name", "path"];
const maxFacts = 12;
const maxValue = 2_000;
// Keeps one activity event inside the 96 KiB guest frame, even when every character is escaped.
const maxInputs = 6_000;

/**
 * What a tool was given and what it returned, as labeled facts for the chat.
 * @param {unknown} input
 * @param {unknown} [result]
 * @param {(text: string) => string} [redact]
 */
export function toolDetails(input, result, redact = (text) => text) {
  /** @type {{label: string, value: string, format: "text" | "code" | "link"}[]} */
  const facts = [];
  let remaining = maxInputs;
  /** @param {string} label @param {unknown} value @param {number} limit */
  const add = (label, value, limit) => {
    if (value === undefined || value === null || !label.trim() || limit <= 0) {
      return 0;
    }
    const structured = typeof value === "object";
    const text = redact(structured ? JSON.stringify(value) : String(value))
      .trim()
      .slice(0, limit)
      .toWellFormed();
    if (!text) {
      return 0;
    }
    facts.push({
      label: label.trim().slice(0, 40).toWellFormed(),
      value: text,
      format:
        structured || label === "command"
          ? "code"
          : /^https?:\/\/\S+$/iu.test(text) && URL.canParse(text)
            ? "link"
            : "text",
    });
    return text.length;
  };
  const inputs =
    input && typeof input === "object" && !Array.isArray(input)
      ? Object.entries(input)
      : [["Input", input]];
  for (const [label, value] of inputs) {
    if (facts.length === maxFacts - 1) {
      break;
    }
    remaining -= add(label, value, Math.min(maxValue, remaining));
  }
  const subject = subjectKeys
    .map((key) => facts.find(({ label }) => label === key)?.value)
    .find(Boolean)
    ?.slice(0, 200)
    .toWellFormed();
  add("Result", result, maxValue);
  return facts.length ? { ...(subject && { subject }), facts } : undefined;
}

/** @param {any} data The data of an SDK `tool.execution_complete` event. */
export function toolResultText(data) {
  return data.result?.content ?? data.error?.message;
}

/** @param {unknown} message A native SDK view failure, not file contents. */
export function nativeViewPathUnavailable(message) {
  return (
    typeof message === "string" &&
    (message === "Path does not exist" ||
      message.startsWith("Path does not exist or cannot be accessed: "))
  );
}
