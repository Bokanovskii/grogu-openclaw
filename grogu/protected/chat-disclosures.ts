import { addAbortListener } from "node:events";
import { createDeferredCore } from "../../src/shared/deferred.js";
import type { OnProtectedResponseSettled } from "./server.js";

export type ProtectedChatTarget = { ownerProfileId: string; chatId: string };
export type ProtectedChatDisclosureKind = "disclosure" | "export";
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
  const active = new Map<string, { holds: number; exports: number }>();
  const closed = new Map<string, () => void>();
  const key = ({ ownerProfileId, chatId }: ProtectedChatTarget) =>
    JSON.stringify([ownerProfileId, chatId]);
  return {
    tryHold(
      target: ProtectedChatTarget,
      onSettled?: OnProtectedResponseSettled,
      kind: ProtectedChatDisclosureKind = "disclosure",
    ) {
      const id = key(target);
      if (closed.has(id)) {
        return false;
      }
      if (!onSettled) {
        return true;
      }
      const state = active.get(id) ?? { holds: 0, exports: 0 };
      active.set(id, state);
      state.holds++;
      if (kind === "export") {
        state.exports++;
      }
      onSettled(() => {
        if (kind === "export") {
          state.exports--;
        }
        if (--state.holds === 0) {
          active.delete(id);
          closed.get(id)?.();
        }
      });
      return true;
    },
    // This closes only this registry's tracked admissions. It is not authority to write a marker.
    async closeTrackedAdmission(target: ProtectedChatTarget, signal: AbortSignal) {
      signal.throwIfAborted();
      const id = key(target);
      if (closed.has(id)) {
        return { status: "already_closed" } as const;
      }
      if (active.get(id)?.exports) {
        return { status: "exporting" } as const;
      }
      const drained = createDeferredCore();
      closed.set(id, drained.resolve);
      const reopen = () => {
        if (closed.get(id) === drained.resolve) {
          closed.delete(id);
        }
      };
      try {
        if (active.has(id)) {
          const listener = addAbortListener(signal, () => drained.reject(signal.reason));
          try {
            await drained.promise;
          } finally {
            listener[Symbol.dispose]();
          }
        }
        signal.throwIfAborted();
        return { status: "closed", reopen } as const;
      } catch (error) {
        reopen();
        throw error;
      }
    },
    hasActive(target: ProtectedChatTarget) {
      return active.has(key(target));
    },
  };
}
