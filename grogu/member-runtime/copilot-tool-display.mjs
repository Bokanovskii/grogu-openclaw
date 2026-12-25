const credential = String.raw`(?:authorization|auth|cookie|password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|signature)`;
const sensitiveKey = new RegExp(`(?:^|[_-])${credential}(?:$|[_-])`, "iu");
const privatePayloadKey =
  /^(?:body|code|content|data|end_target|env|expression|fields|function|headers|input|patch|query_params|script|selector|start_target|target|text|value|values)$/iu;
const shellCommands =
  /^(?:cat|cd|curl|echo|find|git|grep|head|ls|node|npm|pnpm|printf|pwd|python3?|rg|sed|tail|which)\b/u;
const credentialValue = new RegExp(
  `((?:^|[^\\w-])(?:--?[\\w-]*${credential}[\\w-]*\\s+|[\\w-]*${credential}[\\w-]*["']?\\s*[:=]\\s*)(?:(?:Bearer|Basic)\\s+)?)(?:"[^"]*"|'[^']*'|[^\\s"'&;,}]+)`,
  "giu",
);
const subjectKeys = ["query", "url", "command", "name", "path"];
const maxFactLength = 2_000;
const maxInputFacts = 8;

/** @param {string} key */
function privateKey(key) {
  const normalized = key.replace(/([a-z])([A-Z])/gu, "$1_$2");
  return sensitiveKey.test(normalized) || privatePayloadKey.test(normalized);
}

/** @param {string} value */
function safeText(value) {
  return value
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/giu, (text) => {
      const url = URL.parse(text);
      if (!url || !/^(?:https?|ftp):$/u.test(url.protocol)) {
        return "[redacted]";
      }
      url.username = "";
      url.password = "";
      for (const key of new Set(url.searchParams.keys())) {
        if (privateKey(key) || /^(?:key|sig)$/iu.test(key)) {
          url.searchParams.delete(key);
        }
      }
      if (Array.from(new URLSearchParams(url.hash.slice(1)).keys()).some(privateKey)) {
        url.hash = "";
      }
      return url.href;
    })
    .replace(credentialValue, "$1[redacted]")
    .replace(/\b(Bearer|Basic)(\s+)[^\s"'<>]+/giu, "$1$2[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|alcove_reports_)[A-Za-z0-9_-]+/gu, "[redacted]");
}

/** @param {unknown} input @param {(value: string) => string} redact */
export function toolDisplayInput(input, redact) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return;
  }
  /** @type {{label: string, value: string, format: "text" | "code" | "link"}[]} */
  const facts = [];
  const args = /** @type {Record<string, unknown>} */ (input);
  const privatePayload = ["code", "fields", "function", "script", "text", "value", "values"].some(
    (key) => Object.hasOwn(args, key),
  );
  let remainingValues = 100;
  /** @param {string} value */
  const text = (value) => safeText(redact(value)).slice(0, maxFactLength);
  /**
   * @param {unknown} value
   * @param {number} depth
   * @returns {unknown}
   */
  const structured = (value, depth) => {
    if (remainingValues-- <= 0 || depth > 4) {
      return;
    }
    if (typeof value === "string") {
      return text(value);
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.slice(0, 12).map((item) => structured(item, depth + 1));
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .slice(0, 12)
          .filter(([key]) => !privateKey(key))
          .map(([key, item]) => [text(key), structured(item, depth + 1)]),
      );
    }
  };
  for (const [key, value] of Object.entries(args)) {
    if (facts.length >= maxInputFacts) {
      break;
    }
    if (
      !key.trim() ||
      privateKey(key) ||
      (privatePayload && /^(?:element|endElement|startElement)$/iu.test(key))
    ) {
      continue;
    }
    const label = text(key).slice(0, 40);
    const shown =
      key === "command"
        ? typeof value === "string"
          ? shellCommands.exec(value.trimStart())?.[0]
          : undefined
        : structured(value, 0);
    const isStructured = shown !== null && typeof shown === "object";
    if (label && shown !== undefined && shown !== "") {
      facts.push({
        label,
        value: isStructured ? JSON.stringify(shown).slice(0, maxFactLength) : String(shown),
        format: isStructured || key === "command" ? "code" : "text",
      });
    }
  }
  const subject = subjectKeys
    .map((key) =>
      facts
        .find(({ label }) => label === key)
        ?.value.trim()
        .slice(0, 200),
    )
    .find(Boolean);
  return facts.length ? { ...(subject && { subject }), facts } : undefined;
}
