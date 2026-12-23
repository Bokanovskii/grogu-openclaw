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

export const alcoveFileDefinition = {
  name: ALCOVE_FILE_TOOL_NAME,
  description:
    "List or read permitted files. Create a file when the member requests a durable deliverable or a bundled plugin skill specifies one as the final output. Update, rename, attach, detach or delete only explicitly requested targets. Use IDs and versions in tool calls and show filenames in replies. Attach and detach use only the current chat. Create needs filename (letters, digits, dot, dash, underscore; no spaces) and content; encoding defaults to utf8, so use base64 for binary files such as PDF. For an HTML deliverable, create one standalone file with a doctype, charset, viewport, title, inline CSS, and static content. Use readable colors and a responsive layout; the viewer does not run scripts. Attach it and name it in the reply. Do not save internal working content or silently overwrite or delete earlier reports.",
  parameters: ProtectedFileActionSchema,
};

export type AlcoveFileBindings = {
  execute: (input: ProtectedFileAction) => Promise<unknown>;
};
