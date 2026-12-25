const fileTools = new Set(["view", "create", "edit", "glob", "grep", "rg", "apply_patch"]);
const shellCommands =
  /^(?:cat|cd|curl|echo|find|git|grep|head|ls|node|npm|pnpm|pwd|python3?|rg|sed|tail|which)\b/u;
const credentialField =
  /\b(?:authorization|cookie|password|secret|(?:access[_-]?)?token|api[_-]?key)\s*[:=]/iu;

/** @param {string} name @param {unknown} input @param {(value: string) => string} redact */
export function toolDisplayInput(name, input, redact) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return;
  }
  const args = /** @type {Record<string, unknown>} */ (input);
  /** @param {unknown} value */
  const text = (value) => {
    if (typeof value !== "string" || value.length > 8192) {
      return;
    }
    const safe = value
      .replace(
        /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/giu,
        (url) => URL.parse(url)?.hostname ?? "[redacted]",
      )
      .replace(/\b(?:Bearer|Basic)\s+\S+/giu, "[redacted]")
      .replace(/\b[A-Za-z0-9_+/=-]{24,}\b/gu, (word) =>
        /\d/u.test(word) && /[a-z]/iu.test(word) ? "[redacted]" : word,
      );
    if (!credentialField.test(safe)) {
      return redact(safe)
        .replace(/[\s\p{Cc}]+/gu, " ")
        .trim()
        .slice(0, 200);
    }
  };
  /** @param {string} label @param {string | undefined} subject @param {"text" | "code"} format */
  const fact = (label, subject, format = "text") =>
    subject ? { subject, facts: [{ label, value: subject, format }] } : undefined;

  if (
    [
      "web_search",
      "sessions_search",
      "memory_search",
      "gmail_search_threads",
      "search_messages",
    ].includes(name)
  ) {
    return fact("Query", text(args.query ?? args.search_query));
  }
  if (name === "load_plugin" || name === "skill" || name === "skills_read") {
    return fact("Plugin", text(args.name ?? args.skill), "code");
  }
  if (name === "web_fetch" || name === "browser_navigate" || name === "browser_open") {
    const url =
      typeof args.url === "string" && args.url.length <= 8192 ? URL.parse(args.url) : null;
    return fact("Site", url && /^https?:$/u.test(url.protocol) ? text(url.hostname) : undefined);
  }
  if (name.startsWith("browser_") || name === "open_alcove_browser") {
    // Selectors, scripts, typed values and even element descriptions can include form contents.
    return;
  }
  if (name === "bash") {
    // Shell arguments may contain credentials with no label. Show only a known command name.
    const command =
      typeof args.command === "string" ? shellCommands.exec(args.command.trimStart()) : null;
    return fact("Command", command?.[0], "code");
  }
  if (fileTools.has(name)) {
    const path = args.path ?? args.file_path;
    return fact(
      "File",
      typeof path === "string" && !path.includes("://")
        ? text(path.split(/[/\\]/u).at(-1))
        : undefined,
      "code",
    );
  }
  if (name === "get_flights" || name === "seats-aero-get_flights") {
    return fact("Action", "Find award flights");
  }
  if (name === "find_deals" || name === "seats-aero-find_deals") {
    return fact("Action", "Find award deals");
  }
  // An unknown tool's keys and values are not a display contract.
  return {
    facts: [
      {
        label: "Input fields",
        value: String(Object.keys(args).length),
        format: /** @type {const} */ ("text"),
      },
    ],
  };
}
