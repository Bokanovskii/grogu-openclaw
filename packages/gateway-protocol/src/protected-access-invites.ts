import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node } from "./protected-fields.js";

export const PROTECTED_ACCESS_INVITES_CAPABILITY = "access-invites-v1";

const inviteSecret = Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" });
const timestamp = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const ProtectedAccessInviteSchema = node({
  id,
  createdAt: timestamp,
  expiresAt: timestamp,
  status: Type.Union([
    Type.Literal("active"),
    Type.Literal("setup_pending"),
    Type.Literal("claimed"),
    Type.Literal("revoked"),
    Type.Literal("expired"),
  ]),
});
export const ProtectedAccessInviteListSchema = node({
  invites: Type.Array(ProtectedAccessInviteSchema),
});
export const ProtectedAccessInviteCreatedSchema = node({
  invite: ProtectedAccessInviteSchema,
  url: Type.String({ pattern: "^/request-access#invite=[A-Za-z0-9_-]{43}$" }),
});
export const ProtectedAccessInviteStartSchema = node({
  token: inviteSecret,
  email: Type.String({ minLength: 3, maxLength: 254 }),
  attemptKey: inviteSecret,
});
export const ProtectedAccessInviteSetupSchema = Type.Union([
  node({ status: Type.Literal("preparing"), expiresAt: timestamp }),
  node({
    status: Type.Literal("ready"),
    expiresAt: timestamp,
    signInPath: Type.Literal("/?setup=invite"),
  }),
]);
export const ProtectedAccessInviteClaimSchema = node({ status: Type.Literal("claimed") });

export type ProtectedAccessInvite = Static<typeof ProtectedAccessInviteSchema>;
export type ProtectedAccessInviteList = Static<typeof ProtectedAccessInviteListSchema>;
export type ProtectedAccessInviteCreated = Static<typeof ProtectedAccessInviteCreatedSchema>;
export type ProtectedAccessInviteStart = Static<typeof ProtectedAccessInviteStartSchema>;
export type ProtectedAccessInviteSetup = Static<typeof ProtectedAccessInviteSetupSchema>;
export type ProtectedAccessInviteClaim = Static<typeof ProtectedAccessInviteClaimSchema>;

export const isProtectedAccessInviteStart = (value: unknown): value is ProtectedAccessInviteStart =>
  Value.Check(ProtectedAccessInviteStartSchema, value);
export const isProtectedAccessInviteList = (value: unknown): value is ProtectedAccessInviteList =>
  Value.Check(ProtectedAccessInviteListSchema, value);
export const isProtectedAccessInviteCreated = (
  value: unknown,
): value is ProtectedAccessInviteCreated => Value.Check(ProtectedAccessInviteCreatedSchema, value);
export const isProtectedAccessInviteSetup = (value: unknown): value is ProtectedAccessInviteSetup =>
  Value.Check(ProtectedAccessInviteSetupSchema, value);
export const isProtectedAccessInviteClaim = (value: unknown): value is ProtectedAccessInviteClaim =>
  Value.Check(ProtectedAccessInviteClaimSchema, value);
