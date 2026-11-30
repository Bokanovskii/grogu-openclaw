import { Type, type TSchema } from "typebox";

export const object = <T extends Record<string, TSchema>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
export const id = Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,95}$" });
export const nonblank = (maxLength: number) =>
  Type.String({ minLength: 1, maxLength, pattern: "\\S" });
export const timestamp = Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 });
export const revision = Type.Integer({ minimum: 1 });
export const session = { sessionKey: nonblank(512), sessionId: nonblank(128) };
