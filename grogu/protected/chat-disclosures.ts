import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import type { OnProtectedResponseSettled } from "./server.js";

export type ProtectedChatTarget = { ownerProfileId: string; chatId: string };
export type ProtectedChatDisclosureKind = "disclosure" | "export";
export type ProtectedEntryDisclosureStatus = "active" | "unconfirmed" | "idle";

export const proxyDisclosureHeader = "x-grogu-disclosure-request";
export const runtimeDisclosureHeader = "x-grogu-disclosure-runtime-request";
export const targetDisclosureHeader = "x-grogu-disclosure-target";
export const kindDisclosureHeader = "x-grogu-disclosure-kind";

export function stripPrivateDisclosureHeaders(headers: Headers) {
  headers.delete(proxyDisclosureHeader);
  headers.delete(runtimeDisclosureHeader);
  headers.delete(targetDisclosureHeader);
  headers.delete(kindDisclosureHeader);
}

export function createProtectedChatDisclosures() {
  const active = new Map<string, { holds: number; exports: number }>();
  const closed = new Map<string, () => void>();
  const key = ({ ownerProfileId, chatId }: ProtectedChatTarget) =>
    JSON.stringify([ownerProfileId, chatId]);
  const beginCloseTrackedAdmission = (target: ProtectedChatTarget) => {
    const id = key(target);
    if (closed.has(id)) {
      return { status: "already_closed" } as const;
    }
    if (active.get(id)?.exports) {
      return { status: "exporting" } as const;
    }
    const drained = createDeferredCore();
    closed.set(id, drained.resolve);
    if (!active.has(id)) {
      drained.resolve();
    }
    return {
      status: "closing",
      drain: (signal: AbortSignal) => racePromiseWithAbortSignal(drained.promise, signal),
      reopen() {
        if (closed.get(id) === drained.resolve) {
          closed.delete(id);
        }
      },
    } as const;
  };
  return {
    beginCloseTrackedAdmission,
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
      const admission = beginCloseTrackedAdmission(target);
      if (admission.status !== "closing") {
        return admission;
      }
      try {
        await admission.drain(signal);
        signal.throwIfAborted();
        return { status: "closed", reopen: admission.reopen } as const;
      } catch (error) {
        admission.reopen();
        throw error;
      }
    },
    hasActive(target: ProtectedChatTarget) {
      return active.has(key(target));
    },
  };
}
