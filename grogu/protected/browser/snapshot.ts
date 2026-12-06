import { randomUUID } from "node:crypto";
import type { AlcoveBrowserPage, AlcoveBrowserResult } from "../alcove-browser/contract.js";

export const snapshotMaxChars = 20_000;
const captureMaxChars = 1_000_000;
const redactedRoles = "textbox|searchbox|combobox|spinbutton";
const fieldLine = new RegExp(
  `^(\\s*)(- (?:${redactedRoles})(?: "(?:[^"\\\\]|\\\\.)*")?(?: \\[[^\\]]*\\])*)(:.*)?$`,
);

/** Redact the returned capture, never the page's form fields. */
export function redactSnapshot(snapshot: string): string {
  const output: string[] = [];
  let blockIndent: number | undefined;
  for (const line of snapshot.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== undefined) {
      if (line.trim() === "" || indent > blockIndent) {
        continue;
      }
      blockIndent = undefined;
    }
    const match = fieldLine.exec(line);
    const value = match?.[3];
    if (!match || value === undefined || value === ":") {
      output.push(line);
      continue;
    }
    output.push(`${match[1]}${match[2]}: [redacted]`);
    if (/^:\s*[|>][-+0-9]*\s*$/.test(value)) {
      blockIndent = indent;
    }
  }
  return output.join("\n");
}

export function normalizeBrowserUserAgent(userAgent: string): string {
  return userAgent.replace("HeadlessChrome/", "Chrome/");
}

/** One frozen redacted capture, bound to its caller's page and turn lifecycle. */
export function createBrowserCapture(pageChars = snapshotMaxChars) {
  let capture: { id: string; result: AlcoveBrowserPage; text: string } | undefined;
  const portion = (offset: number): AlcoveBrowserPage => {
    if (!capture) {
      throw new Error("No captured snapshot.");
    }
    const end = Math.min(offset + pageChars, capture.text.length);
    return {
      ...capture.result,
      snapshot: Buffer.from(capture.text.slice(offset, end), "utf16le").toString("utf16le"),
      snapshotOffset: offset,
      truncated: end < capture.text.length || capture.result.captureLimited,
      ...(end < capture.text.length ? { nextCursor: `${capture.id}:${end}` } : {}),
    };
  };
  return {
    invalidate() {
      capture = undefined;
    },
    freeze(
      metadata: Pick<AlcoveBrowserPage, "httpStatus" | "url" | "title" | "readiness">,
      raw: string,
    ): AlcoveBrowserPage {
      const redacted = redactSnapshot(raw);
      capture = {
        id: randomUUID(),
        result: {
          ...metadata,
          status: "ok",
          title: metadata.title.slice(0, 300),
          readiness: redacted.trim() ? metadata.readiness : "loading",
          snapshot: "",
          truncated: false,
          snapshotOffset: 0,
          snapshotTotalChars: Math.min(redacted.length, captureMaxChars),
          captureLimited: redacted.length > captureMaxChars,
        },
        // Copy the prefix so a V8 substring cannot retain the unbounded source.
        text: Buffer.from(redacted.slice(0, captureMaxChars), "utf16le").toString("utf16le"),
      };
      return portion(0);
    },
    continue(cursor: string): AlcoveBrowserResult {
      const match = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([1-9][0-9]{0,6})$/.exec(
        cursor,
      );
      const offset = Number(match?.[2]);
      if (
        !capture ||
        match?.[1] !== capture.id ||
        offset % pageChars !== 0 ||
        offset >= capture.text.length
      ) {
        return {
          status: "invalid",
          reason: "Invalid or expired snapshot cursor. Capture a fresh browser_snapshot.",
        };
      }
      return portion(offset);
    },
  };
}
