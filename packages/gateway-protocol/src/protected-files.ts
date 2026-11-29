import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node, protectedAgentId } from "./protected-fields.js";

export const PROTECTED_FILES_CAPABILITY = "files-v1";
export const PROTECTED_ARTIFACT_RETENTION_CAPABILITY = "artifacts-retention-v1";
export const ProtectedArtifactIdSchema = Type.String({
  pattern: "^artifact-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$",
});
const version = Type.String({ minLength: 1, maxLength: 128 });
export const ProtectedFilenameSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
});
const artifactFields = {
  id: ProtectedArtifactIdSchema,
  version,
  updatedAt: Type.Integer({ minimum: 0 }),
  chatIds: Type.Array(id, { uniqueItems: true }),
  source: Type.Optional(
    node({
      chatId: Type.Optional(id),
      automationId: Type.Optional(id),
      runId: Type.Optional(id),
    }),
  ),
};
export const ProtectedMemberArtifactSchema = Type.Union([
  node({
    ...artifactFields,
    kind: Type.Literal("file"),
    name: ProtectedFilenameSchema,
    size: Type.Integer({ minimum: 0 }),
  }),
  node({
    ...artifactFields,
    kind: Type.Literal("widget"),
    title: Type.String(),
    widgetId: id,
  }),
]);
export const ProtectedFileReferenceSchema = node({
  id: ProtectedArtifactIdSchema,
  version,
  name: ProtectedFilenameSchema,
  size: Type.Integer({ minimum: 0 }),
});
export const ProtectedMemberArtifactsSchema = node({
  artifacts: Type.Array(ProtectedMemberArtifactSchema),
  nextCursor: Type.Optional(Type.String()),
});
export const ProtectedMemberArtifactResponseSchema = node({
  artifact: ProtectedMemberArtifactSchema,
});
const target = { id: ProtectedArtifactIdSchema, expectedVersion: version };
const content = {
  encoding: Type.Union([Type.Literal("utf8"), Type.Literal("base64")]),
  content: Type.String(),
};
export const ProtectedFileActionSchema = Type.Union([
  node({
    action: Type.Literal("list"),
    scope: Type.Optional(Type.Union([Type.Literal("chat"), Type.Literal("library")])),
    cursor: Type.Optional(Type.String({ maxLength: 1024 })),
  }),
  node({
    action: Type.Literal("read"),
    id: ProtectedArtifactIdSchema,
    expectedVersion: Type.Optional(version),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    length: Type.Optional(Type.Integer({ minimum: 1, maximum: 262144 })),
  }),
  node({
    action: Type.Literal("create"),
    filename: ProtectedFilenameSchema,
    ...content,
    attachToChat: Type.Optional(Type.Boolean()),
  }),
  node({ action: Type.Literal("update"), ...target, ...content }),
  node({ action: Type.Literal("rename"), ...target, filename: ProtectedFilenameSchema }),
  node({ action: Type.Literal("attach"), ...target }),
  node({ action: Type.Literal("detach"), ...target }),
  node({ action: Type.Literal("delete"), ...target }),
]);
export const ProtectedFileReadResponseSchema = node({
  file: ProtectedFileReferenceSchema,
  encoding: Type.Literal("base64"),
  content: Type.String(),
  offset: Type.Integer({ minimum: 0 }),
  nextOffset: Type.Optional(Type.Integer({ minimum: 0 })),
});
export const ProtectedFileMutationResponseSchema = node({
  artifact: ProtectedMemberArtifactSchema,
  writeApplied: Type.Literal(true),
});
export const ProtectedArtifactDeleteResponseSchema = node({
  deletedId: ProtectedArtifactIdSchema,
  writeApplied: Type.Literal(true),
});
export const ProtectedFileEventSchema = Type.Union([
  node({ type: Type.Literal("file"), file: ProtectedFileReferenceSchema }),
  node({
    type: Type.Literal("child-file"),
    runId: id,
    agentId: protectedAgentId,
    file: ProtectedFileReferenceSchema,
  }),
]);
export const ProtectedArtifactRetentionSchema = Type.Union([
  Type.Literal("retain"),
  Type.Literal("delete-exclusive"),
]);
export const ProtectedChatDeleteRequestSchema = node({
  artifactRetention: ProtectedArtifactRetentionSchema,
  // Required for delete-exclusive. The preview includes the parent and its side chats.
  expectedPreviewVersion: Type.Optional(version),
});
export const ProtectedChatDeletePreviewSchema = node({
  version,
  chats: Type.Array(node({ id, version })),
  exclusiveArtifacts: Type.Integer({ minimum: 0 }),
  sharedArtifacts: Type.Integer({ minimum: 0 }),
  standaloneArtifacts: Type.Integer({ minimum: 0 }),
});
export const ProtectedChatDeleteRetentionResponseSchema = node({
  deletedChatIds: Type.Array(id),
  artifactRetention: ProtectedArtifactRetentionSchema,
  retainedArtifacts: Type.Integer({ minimum: 0 }),
  deletedArtifacts: Type.Integer({ minimum: 0 }),
});
export type ProtectedMemberArtifact = Static<typeof ProtectedMemberArtifactSchema>;
export type ProtectedMemberArtifacts = Static<typeof ProtectedMemberArtifactsSchema>;
export type ProtectedMemberArtifactResponse = Static<typeof ProtectedMemberArtifactResponseSchema>;
export type ProtectedFileAction = Static<typeof ProtectedFileActionSchema>;
export type ProtectedFileReference = Static<typeof ProtectedFileReferenceSchema>;
export type ProtectedFileReadResponse = Static<typeof ProtectedFileReadResponseSchema>;
export type ProtectedFileMutationResponse = Static<typeof ProtectedFileMutationResponseSchema>;
export type ProtectedArtifactDeleteResponse = Static<typeof ProtectedArtifactDeleteResponseSchema>;
export type ProtectedArtifactRetention = Static<typeof ProtectedArtifactRetentionSchema>;
export type ProtectedFileEvent = Static<typeof ProtectedFileEventSchema>;
export type ProtectedChatDeleteRequest = Static<typeof ProtectedChatDeleteRequestSchema>;
export type ProtectedChatDeletePreview = Static<typeof ProtectedChatDeletePreviewSchema>;
export type ProtectedChatDeleteRetentionResponse = Static<
  typeof ProtectedChatDeleteRetentionResponseSchema
>;
export const isProtectedFileAction = (value: unknown): value is ProtectedFileAction =>
  Value.Check(ProtectedFileActionSchema, value);
export const isProtectedChatDeleteRequest = (value: unknown): value is ProtectedChatDeleteRequest =>
  Value.Check(ProtectedChatDeleteRequestSchema, value);
