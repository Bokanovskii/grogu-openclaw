import type { OnProtectedResponseSettled } from "./server.js";

type ChatTarget = { ownerProfileId: string; chatId: string };

export function createProtectedChatDisclosures() {
  const active = new Map<string, number>();
  const key = ({ ownerProfileId, chatId }: ChatTarget) => JSON.stringify([ownerProfileId, chatId]);
  return {
    hold(target: ChatTarget, onSettled: OnProtectedResponseSettled) {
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
    hasActive(target: ChatTarget) {
      return active.has(key(target));
    },
  };
}
