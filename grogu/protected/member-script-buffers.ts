import { ProtectedError } from "./errors.js";
import { MEMBER_WORKER_PUBLICATION_BYTES } from "./member-worker-contract.js";

const MiB = 1024 * 1024;
const inputBudget = 64 * MiB;
const inputHeadroom = 4 * MiB;
const publicationBudget = 256 * MiB;

export type ScriptBufferReservation = { release: () => void };
type PublicationAdmission = {
  memberKey: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};
type WaitingPublication = PublicationAdmission & {
  weight: number;
  resolve: (reservation: ScriptBufferReservation) => void;
  reject: (error: unknown) => void;
  removeAbort: () => void;
};

function invalidBytes(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new ProtectedError(422, "script_invalid", "Invalid script buffer reservation.");
  }
}

/** Managed payload reservations do not cap the protected process's RSS. */
export function createScriptBufferBudget() {
  let inputBytes = inputHeadroom;
  let publicationBytes = 0;
  const members = new Set<string>();
  const waiting: WaitingPublication[] = [];
  let draining = false;

  function drain() {
    if (draining) {
      return;
    }
    draining = true;
    try {
      while (waiting.length && members.size < 2) {
        const next = waiting[0];
        if (
          !next ||
          members.has(next.memberKey) ||
          publicationBytes + next.weight > publicationBudget
        ) {
          break;
        }
        waiting.shift();
        next.removeAbort();
        try {
          next.signal.throwIfAborted();
          next.assertCurrent();
        } catch (error) {
          next.reject(error);
          continue;
        }
        members.add(next.memberKey);
        publicationBytes += next.weight;
        let released = false;
        next.resolve({
          release() {
            if (released) {
              return;
            }
            released = true;
            members.delete(next.memberKey);
            publicationBytes -= next.weight;
            drain();
          },
        });
      }
    } finally {
      draining = false;
    }
  }

  return {
    reserveInputs(rawBytes: number): ScriptBufferReservation {
      invalidBytes(rawBytes);
      const weight = 2 * rawBytes;
      if (inputBytes + weight > inputBudget) {
        throw new ProtectedError(
          409,
          "script_busy",
          "The script input staging budget is full. Try again after a turn finishes.",
        );
      }
      inputBytes += weight;
      let released = false;
      return {
        release() {
          if (!released) {
            released = true;
            inputBytes -= weight;
          }
        },
      };
    },
    async reservePublication(
      rawBytes: number,
      admission: PublicationAdmission,
    ): Promise<ScriptBufferReservation> {
      invalidBytes(rawBytes);
      if (rawBytes > MEMBER_WORKER_PUBLICATION_BYTES) {
        throw new ProtectedError(
          422,
          "script_output_too_large",
          "The requested file exceeds the 8MiB script publication transport limit. Reduce the generated file.",
        );
      }

      admission.signal.throwIfAborted();
      admission.assertCurrent();
      admission.signal.throwIfAborted();
      if (waiting.length >= 16) {
        throw new ProtectedError(
          409,
          "script_busy",
          "The script publication admission queue is full.",
        );
      }
      const reservation = await new Promise<ScriptBufferReservation>((resolve, reject) => {
        const entry: WaitingPublication = {
          ...admission,
          weight: Math.max(65536, 32 * rawBytes),
          resolve,
          reject,
          removeAbort: () => {},
        };
        const abort = () => {
          const index = waiting.indexOf(entry);
          if (index >= 0) {
            waiting.splice(index, 1);
            entry.removeAbort();
            reject(admission.signal.reason);
            drain();
          }
        };
        admission.signal.addEventListener("abort", abort, { once: true });
        entry.removeAbort = () => admission.signal.removeEventListener("abort", abort);
        waiting.push(entry);
        drain();
      });
      try {
        await admission.revalidate();
        admission.signal.throwIfAborted();
        admission.assertCurrent();
        return reservation;
      } catch (error) {
        reservation.release();
        throw error;
      }
    },
  };
}

export const nativePublicationBuffers = createScriptBufferBudget();
