import {
  ProtectedFileActionSchema,
  type ProtectedFileMutationResponse,
  type ProtectedFileReference,
} from "@openclaw/gateway-protocol/protected";
import { Type, type Static } from "typebox";

export const ALCOVE_FILES_PLUGIN_ID = "alcove-files";
export const ALCOVE_FILE_TOOL_NAME = "file";
const alcoveFileFailureCodes = [
  "invalid_file_action",
  "file_html_unreadable",
  "workspace_file_exists",
  "workspace_file_unavailable",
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

export function fileToolRefusal(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) {
    return undefined;
  }
  switch (error.code) {
    case "invalid_file_action":
    case "file_html_unreadable":
    case "workspace_file_exists":
    case "workspace_file_unavailable":
    case "workspace_file_unreadable":
    case "artifact_read_only":
    case "version_mismatch":
    case "widget_immutable":
      return error.message;
    case "not_found":
      return "Saved file not found. List the files you can access.";
    default:
      return undefined;
  }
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

const [list, read, create, update, ...other] = ProtectedFileActionSchema.anyOf;
export const alcoveFileDefinition = {
  name: ALCOVE_FILE_TOOL_NAME,
  description:
    "List, read, rename, attach, detach, or delete saved files. For direct content writes, pass utf8 or base64; update needs id and expectedVersion. For HTML, use one responsive page with inline CSS and no scripts. Name attached files in your reply.",
  parameters: Type.Union([
    list,
    read,
    create,
    Type.Object(
      {
        ...update.properties,
        filename: Type.Optional(create.properties.filename),
        attachToChat: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    ...other,
  ]),
};

export type AlcoveFileAction = Static<typeof alcoveFileDefinition.parameters>;

export const workspaceFilePublicationSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 1024 }),
    filename: create.properties.filename,
    attachToChat: create.properties.attachToChat,
    id: Type.Optional(update.properties.id),
    expectedVersion: Type.Optional(update.properties.expectedVersion),
  },
  { additionalProperties: false },
);
export const workspaceFileOpenSchema = Type.Object(
  { id: update.properties.id },
  { additionalProperties: false },
);
export type WorkspaceFilePublication = Static<typeof workspaceFilePublicationSchema>;

export type AlcoveFileBindings = {
  execute: (input: AlcoveFileAction) => Promise<unknown>;
  publishWorkspace: (
    input: WorkspaceFilePublication,
    load: () => Promise<{ bytes: Buffer; release(): void }>,
  ) => Promise<ProtectedFileMutationResponse>;
  readWorkspace: (id: string) => Promise<{ file: ProtectedFileReference; bytes: Buffer }>;
};
