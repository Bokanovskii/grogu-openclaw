import {
  ProtectedFileActionSchema,
  type ProtectedFileAction,
} from "@openclaw/gateway-protocol/protected";

export const ALCOVE_FILES_PLUGIN_ID = "alcove-files";
export const ALCOVE_FILE_TOOL_NAME = "file";
const alcoveFileFailureCodes = [
  "invalid_file_action",
  "file_html_unreadable",
  "artifact_migration_failed",
  "artifact_content_inconsistent",
  "artifact_write_unconfirmed",
  "artifact_restore_unconfirmed",
  "artifact_delete_unconfirmed",
] as const;

export class AlcoveFileError extends Error {
  constructor(
    readonly code: (typeof alcoveFileFailureCodes)[number],
    message: string,
  ) {
    super(message);
  }
}

export function alcoveFileFailureCode(code: unknown) {
  // The host and the separately bundled file plugin do not share class identity.
  return alcoveFileFailureCodes.find((known) => known === code);
}

export function fileUpdateArgumentRepair(input: unknown): string | undefined {
  if (
    typeof input !== "object" ||
    input === null ||
    !("action" in input) ||
    input.action !== "update"
  ) {
    return undefined;
  }
  const steps = [];
  if (Object.hasOwn(input, "filename")) {
    steps.push("To change the name, use rename.");
  }
  if (Object.hasOwn(input, "attachToChat")) {
    steps.push("To change the attachment, use attach or detach.");
  }
  return steps.length ? steps.join(" ") : undefined;
}

export const alcoveFileDefinition = {
  name: ALCOVE_FILE_TOOL_NAME,
  description:
    "List or read saved files. Save only requested deliverables, not scratch work. Create with filename and content; attachToChat defaults to true. Change or delete existing files only when asked. Update replaces content on the same file: pass id, expectedVersion, and content, not filename or attachToChat. Use rename, attach, or detach for those changes. Use the exact ID and version for changes. Use utf8 for text or base64 for bytes. For HTML, use one responsive page with inline CSS and no scripts. Name attached files in your reply.",
  parameters: ProtectedFileActionSchema,
};

export type AlcoveFileBindings = {
  execute: (input: ProtectedFileAction) => Promise<unknown>;
};
