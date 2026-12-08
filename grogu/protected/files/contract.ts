import {
  ProtectedFileActionSchema,
  type ProtectedFileAction,
} from "@openclaw/gateway-protocol/protected";

export const ALCOVE_FILES_PLUGIN_ID = "alcove-files";
export const ALCOVE_FILE_TOOL_NAME = "file";
export const alcoveFileDefinition = {
  name: ALCOVE_FILE_TOOL_NAME,
  description:
    "List or read permitted files. Create a file when the member requests a durable deliverable or a bundled plugin skill specifies one as the final output of the task the member requested. Update, rename, attach, detach or delete only explicitly requested targets. IDs and versions come from this tool. Attach and detach use only the current chat. Create needs filename (letters, digits, dot, dash, underscore; no spaces) and content; encoding defaults to utf8, so use base64 for binary files such as PDF. An HTML file must be a standalone document whose content is static HTML that reads without scripts. A requested script file does not authorize execution. Recurring reports create new final reports, never silently overwrite or delete earlier reports. Do not save internal working content. A committed file does not prove that the reply is complete.",
  parameters: ProtectedFileActionSchema,
};

export type AlcoveFileBindings = {
  execute: (input: ProtectedFileAction) => Promise<unknown>;
};
