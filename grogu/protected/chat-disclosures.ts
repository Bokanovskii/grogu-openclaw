import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../src/infra/sqlite-worker-contract.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { unavailable } from "./errors.js";
import type { OnProtectedResponseSettled } from "./server.js";

export type ProtectedChatTarget = { ownerProfileId: string; chatId: string };
export type ProtectedChatWriteAdmission = {
  owns: (target: ProtectedChatTarget) => boolean;
  observe: (settlement: Promise<unknown>) => void;
  recordFailure: (error: unknown) => void;
  release: () => void;
};
export type ProtectedChatDisclosureKind = "disclosure" | "export";
export type ProtectedChatAdmissionCloseMode = "refuse_active_writes";
export type ProtectedEntryDisclosureStatus = "active" | "unconfirmed" | "idle";

export const proxyDisclosureHeader = "x-grogu-disclosure-request";
export const runtimeDisclosureHeader = "x-grogu-disclosure-runtime-request";
export const targetDisclosureHeader = "x-grogu-disclosure-target";
export const kindDisclosureHeader = "x-grogu-disclosure-kind";
export const personalConnectionsSettingsPath = "/account/personal-connections";
// Keep the existing wire value; the entry advertises readiness per route.
export const entryFenceReadyKind = "settings-fence-v1";

export function stripPrivateDisclosureHeaders(headers: Headers) {
  headers.delete(proxyDisclosureHeader);
  headers.delete(runtimeDisclosureHeader);
  headers.delete(targetDisclosureHeader);
  headers.delete(kindDisclosureHeader);
}

export function createProtectedChatDisclosures() {
  const active = new Map<string, { holds: number; exports: number; writes: number }>();
  const closed = new Map<string, () => void>();
  const unconfirmedWrites = new Set<string>();
  const key = ({ ownerProfileId, chatId }: ProtectedChatTarget) =>
    JSON.stringify([ownerProfileId, chatId]);
  const hold = (id: string, kind: ProtectedChatDisclosureKind | "write") => {
    const state = active.get(id) ?? { holds: 0, exports: 0, writes: 0 };
    const count = kind === "export" ? "exports" : kind === "write" ? "writes" : undefined;
    active.set(id, state);
    state.holds++;
    if (count) {
      state[count]++;
    }
    return () => {
      if (count) {
        state[count]--;
      }
      if (--state.holds === 0) {
        active.delete(id);
        closed.get(id)?.();
      }
    };
  };
  const assertWritesSettled = (id: string) => {
    if (unconfirmedWrites.has(id)) {
      unavailable("The service could not confirm an earlier chat write.");
    }
  };
  const admitTranscriptWrite = (target: ProtectedChatTarget): ProtectedChatWriteAdmission => {
    const id = key(target);
    if (closed.has(id)) {
      unavailable("The service could not save this chat update. Try again shortly.");
    }
    const release = hold(id, "write");
    let released = false;
    const recordFailure = (error: unknown) => {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        unconfirmedWrites.add(id);
      }
    };
    return {
      owns: (candidate) => !released && key(candidate) === id,
      recordFailure,
      observe(settlement) {
        const releaseWork = hold(id, "write");
        void settlement.then(releaseWork, (error: unknown) => {
          recordFailure(error);
          releaseWork();
        });
      },
      release() {
        if (!released) {
          released = true;
          release();
        }
      },
    };
  };
  const beginCloseTrackedAdmission = (
    target: ProtectedChatTarget,
    mode?: ProtectedChatAdmissionCloseMode,
  ) => {
    const id = key(target);
    if (closed.has(id)) {
      return { status: "already_closed" } as const;
    }
    if (active.get(id)?.exports) {
      return { status: "exporting" } as const;
    }
    if (mode === "refuse_active_writes" && active.get(id)?.writes) {
      return { status: "busy" } as const;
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
  const tryAcquireDisclosure = (
    target: ProtectedChatTarget,
    kind: ProtectedChatDisclosureKind = "disclosure",
  ) => {
    const id = key(target);
    return closed.has(id) ? undefined : hold(id, kind);
  };
  return {
    admitTranscriptWrite,
    beginCloseTrackedAdmission,
    tryAcquireDisclosure,
    tryHold(
      target: ProtectedChatTarget,
      onSettled?: OnProtectedResponseSettled,
      kind: ProtectedChatDisclosureKind = "disclosure",
    ) {
      if (!onSettled) {
        return !closed.has(key(target));
      }
      const release = tryAcquireDisclosure(target, kind);
      if (!release) {
        return false;
      }
      onSettled(release);
      return true;
    },
    async withTranscriptWrite<T>(
      target: ProtectedChatTarget,
      write: (admission: ProtectedChatWriteAdmission) => Promise<T>,
      admittedTurn?: ProtectedChatWriteAdmission,
    ): Promise<T> {
      if (admittedTurn?.owns(target)) {
        const work = write(admittedTurn);
        admittedTurn.observe(work);
        return await work;
      }
      const admission = admitTranscriptWrite(target);
      try {
        // Hold through the native settlement, not just the commit grant.
        return await write(admission);
      } catch (error) {
        admission.recordFailure(error);
        throw error;
      } finally {
        admission.release();
      }
    },
    // This closes only this registry's tracked admissions. It is not authority to write a marker.
    async closeTrackedAdmission(
      target: ProtectedChatTarget,
      signal: AbortSignal,
      mode?: ProtectedChatAdmissionCloseMode,
    ) {
      signal.throwIfAborted();
      const id = key(target);
      const admission = beginCloseTrackedAdmission(target, mode);
      if (admission.status !== "closing") {
        return admission;
      }
      try {
        assertWritesSettled(id);
        await admission.drain(signal);
        signal.throwIfAborted();
        assertWritesSettled(id);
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
