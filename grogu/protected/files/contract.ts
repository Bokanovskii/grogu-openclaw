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
    "List or read saved chat files. Create a durable file only when asked. Pass filename (start with a letter or digit; use only letters, digits, dot, dash, underscore) and content. Use encoding utf8 for text or base64 for bytes. For HTML, create one standalone responsive file with inline CSS and no scripts. Use attachToChat to attach the result and name it in your reply. Use the exact ID and version for changes. Change, attach, detach, or delete existing files only when asked. Never save scratch work or overwrite silently.",
  parameters: ProtectedFileActionSchema,
};

export type AlcoveFileBindings = {
  execute: (input: ProtectedFileAction) => Promise<unknown>;
};
