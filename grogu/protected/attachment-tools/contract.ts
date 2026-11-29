import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const ATTACHMENT_PLUGIN_ID = "alcove-attachments";
export const ATTACHMENT_TOOL_NAME = "attachment_read";
export const AttachmentReadSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 256 }),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16000 })),
  },
  { additionalProperties: false },
);
export type AttachmentRead = Static<typeof AttachmentReadSchema>;
export type AttachmentBindings = {
  read: (input: AttachmentRead) => Promise<{ text: string; nextOffset?: number }>;
};
export function isAttachmentRead(value: unknown): value is AttachmentRead {
  return Value.Check(AttachmentReadSchema, value);
}
