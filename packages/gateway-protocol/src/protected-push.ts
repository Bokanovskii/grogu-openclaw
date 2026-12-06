import { Type, type Static } from "typebox";
import { id, node } from "./protected-fields.js";

// Owner `/admin/push/*` and member `/push/*` routes share these shapes.
export const ProtectedAdminPushKeySchema = node({ publicKey: Type.String() });
export const ProtectedAdminPushSubscribeSchema = node({
  endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
  keys: node({
    p256dh: Type.String({ minLength: 1, maxLength: 512 }),
    auth: Type.String({ minLength: 1, maxLength: 512 }),
  }),
});
export const ProtectedAdminPushSubscribeResponseSchema = node({ subscriptionId: id });
export const ProtectedAdminPushUnsubscribeSchema = node({
  endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
});
export const ProtectedAdminPushUnsubscribeResponseSchema = node({ removed: Type.Boolean() });
// Status requests reuse the unsubscribe body: `{ endpoint }`.
export const ProtectedAdminPushStatusResponseSchema = node({ registered: Type.Boolean() });

export type ProtectedAdminPushKey = Static<typeof ProtectedAdminPushKeySchema>;
export type ProtectedAdminPushSubscribe = Static<typeof ProtectedAdminPushSubscribeSchema>;
export type ProtectedAdminPushSubscribeResponse = Static<
  typeof ProtectedAdminPushSubscribeResponseSchema
>;
export type ProtectedAdminPushUnsubscribe = Static<typeof ProtectedAdminPushUnsubscribeSchema>;
export type ProtectedAdminPushUnsubscribeResponse = Static<
  typeof ProtectedAdminPushUnsubscribeResponseSchema
>;
export type ProtectedAdminPushStatusResponse = Static<
  typeof ProtectedAdminPushStatusResponseSchema
>;
