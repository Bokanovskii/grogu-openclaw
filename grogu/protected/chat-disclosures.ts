import type { OnProtectedResponseSettled } from "./server.js";

export type ProtectedChatTarget = { ownerProfileId: string; chatId: string };
export type ProtectedEntryDisclosureStatus = "active" | "unconfirmed" | "idle";

export const proxyDisclosureHeader = "x-grogu-disclosure-request";
export const runtimeDisclosureHeader = "x-grogu-disclosure-runtime-request";
export const targetDisclosureHeader = "x-grogu-disclosure-target";

export function stripPrivateDisclosureHeaders(headers: Headers) {
  headers.delete(proxyDisclosureHeader);
  headers.delete(runtimeDisclosureHeader);
  headers.delete(targetDisclosureHeader);
}

export function createProtectedChatDisclosures() {
  const active = new Map<string, number>();
  const key = ({ ownerProfileId, chatId }: ProtectedChatTarget) =>
    JSON.stringify([ownerProfileId, chatId]);
  return {
    hold(target: ProtectedChatTarget, onSettled: OnProtectedResponseSettled) {
      const id = key(target);
      active.set(id, (active.get(id) ?? 0) + 1);
      onSettled(() => {
        const remaining = active.get(id)! - 1;
        if (remaining === 0) {
          active.delete(id);
        } else {
          active.set(id, remaining);
        }
      });
    },
    hasActive(target: ProtectedChatTarget) {
      return active.has(key(target));
    },
  };
}
