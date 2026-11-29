import type { ProtectedFileAction } from "@openclaw/gateway-protocol/protected";
export const ALCOVE_FILES_PLUGIN_ID = "alcove-files";
export const ALCOVE_FILE_TOOL_NAME = "file";
export type AlcoveFileBindings = {
  execute: (input: ProtectedFileAction) => Promise<unknown>;
  bindChild?: (assertCurrent: () => void) => AlcoveFileBindings;
};
