import path from "node:path";

/** Generation paths must be relative to the sealed tree, never the active release. */
export function isSealedPluginPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1_024 &&
    !value.includes("\\") &&
    !Array.from(value).some((char) => char < " " || char === "\u007f") &&
    !path.posix.isAbsolute(value) &&
    value.split("/").every((component) => component && component !== "." && component !== "..")
  );
}
