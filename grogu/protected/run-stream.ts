import type { ProtectedTurnEvent } from "../../packages/gateway-protocol/src/protected.js";
import { ProtectedError } from "./errors.js";

const runStreamReaderBufferBytes = 256 * 1024;
const replayBytes = 4 * 1024 * 1024;
const readerLimit = 8;
const drainMs = 5000;
const encoder = new TextEncoder();
const keepalive = encoder.encode("\n");
const encode = (event: ProtectedTurnEvent) => `${JSON.stringify(event)}\n`;
type EndReason = "done" | "error" | "disconnected" | "slow_reader" | "access_lost";
type Terminal = Extract<EndReason, "done" | "error">;
type Join = {
  after: number;
  started: number;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
  onEnd: (reason: EndReason, catchupBytes: number, firstCatchupByteMs: number | null) => void;
};
type Frame = {
  seq: number;
  cost: number;
} & (
  | { type: "delta" | "reasoning"; parts: string[] }
  | { type: "event"; key?: "progress" | "usage"; line: string }
);
type Reader = {
  write(bytes: Uint8Array<ArrayBuffer>): void;
  check(): void;
  settle(reason: Terminal): void;
};

/** One active turn owns the replay. Readers do not own or wait on the turn. */
export function createProtectedRunStream() {
  const readers = new Set<Reader>();
  const frames: Frame[] = [];
  let seq = 0;
  let size = 0;
  let replayAvailable = true;
  let terminal: Terminal | undefined;

  return {
    publish(event: ProtectedTurnEvent, writeOriginal: (bytes: Uint8Array<ArrayBuffer>) => boolean) {
      const current = ++seq;
      const line = encode({ ...event, seq: current });
      const bytes = encoder.encode(line);
      const published = writeOriginal(bytes);

      if (replayAvailable) {
        const tail = frames.at(-1);
        const key = event.type === "progress" || event.type === "usage" ? event.type : undefined;
        const cost = bytes.byteLength + line.length + 64;
        if (key && tail?.type === "event" && tail.key === key) {
          size -= tail.cost;
          frames.pop();
        }
        size += cost;
        if (size > replayBytes) {
          frames.length = 0;
          replayAvailable = false;
        } else if (event.type === "delta" || event.type === "reasoning") {
          if (tail?.type === event.type) {
            tail.parts.push(event.text);
            tail.seq = current;
          } else {
            frames.push({ type: event.type, seq: current, cost, parts: [event.text] });
          }
        } else {
          frames.push({ type: "event", seq: current, cost, key, line });
        }
      }

      for (const reader of readers) {
        reader.write(bytes);
      }
      if (event.type === "done" || event.type === "error") {
        terminal = event.type;
      }
      return published;
    },
    subscribe(input: Join) {
      if (input.after > seq) {
        throw new ProtectedError(400, "invalid_request", "The stream position is not valid.");
      }
      if (!replayAvailable || readers.size >= readerLimit) {
        throw new ProtectedError(
          409,
          "run_stream_unavailable",
          "The live reply stream is not available. Read the chat for updates.",
        );
      }
      const lines: string[] = [];
      for (const frame of frames) {
        if (frame.seq <= input.after) {
          continue;
        }
        if (frame.type === "event") {
          lines.push(frame.line);
        } else {
          // Each fragment is one consecutive sequence position. Skip exactly the text the
          // client applied, even when its cursor falls inside this combined frame.
          const skip = Math.max(0, input.after - (frame.seq - frame.parts.length));
          lines.push(
            encode({ type: frame.type, seq: frame.seq, text: frame.parts.slice(skip).join("") }),
          );
        }
      }
      let catchup = lines.length ? encoder.encode(lines.join("")) : undefined;
      let catchupBytes = 0;
      let firstCatchupByteMs: number | null = null;
      const live: Uint8Array<ArrayBuffer>[] = [];
      let liveBytes = 0;
      let wanted = false;
      let checking = false;
      let ended = false;
      let settling: Terminal | undefined;
      let deadline: NodeJS.Timeout | undefined;
      let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
      const finish = (reason: EndReason) => {
        if (ended) {
          return false;
        }
        ended = true;
        readers.delete(reader);
        input.signal.removeEventListener("abort", disconnected);
        clearTimeout(deadline);
        catchup = undefined;
        live.length = 0;
        queueMicrotask(() => input.onEnd(reason, catchupBytes, firstCatchupByteMs));
        return true;
      };
      const end = (reason: EndReason) => {
        if (finish(reason)) {
          if (reason === "done" || reason === "error") {
            controller.close();
          } else {
            controller.error(new Error(`Reply stream closed: ${reason}.`));
          }
        }
      };
      const disconnected = () => end("disconnected");
      const revoke = () => end("access_lost");
      const current = () => {
        if (ended) {
          return false;
        }
        try {
          input.assertCurrent();
          return true;
        } catch {
          revoke();
          return false;
        }
      };
      const closeIfDrained = () => {
        if (settling && !catchup && live.length === 0) {
          end(settling);
        }
      };
      const reader: Reader = {
        write(bytes) {
          if (!current()) {
            return;
          }
          if (wanted) {
            wanted = false;
            controller.enqueue(bytes);
          } else if (liveBytes >= runStreamReaderBufferBytes) {
            end("slow_reader");
          } else {
            live.push(bytes);
            liveBytes += bytes.byteLength;
          }
        },
        check() {
          if (!checking && current()) {
            checking = true;
            void input
              .revalidate()
              .catch(revoke)
              .finally(() => {
                checking = false;
              });
          }
        },
        settle(reason) {
          readers.delete(reader);
          if (!current()) {
            return;
          }
          settling = reason;
          closeIfDrained();
          if (!ended) {
            // The run can release its replay now. Unread response bytes stay revocable
            // and get at most one access-check interval to drain.
            reader.check();
            deadline = setTimeout(() => end("slow_reader"), drainMs);
            deadline.unref();
          }
        },
      };
      const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
        {
          start(value) {
            controller = value;
            readers.add(reader);
            input.signal.addEventListener("abort", disconnected, { once: true });
            current();
          },
          pull() {
            if (!current()) {
              return;
            }
            if (catchup) {
              catchupBytes = catchup.byteLength;
              firstCatchupByteMs = Math.round(performance.now() - input.started);
              controller.enqueue(catchup);
              catchup = undefined;
            } else {
              const next = live.shift();
              if (next) {
                liveBytes -= next.byteLength;
                controller.enqueue(next);
              } else {
                wanted = true;
              }
            }
            closeIfDrained();
          },
          cancel() {
            finish("disconnected");
          },
        },
        // Check authority before handing unread bytes to the response transport.
        { highWaterMark: 0 },
      );
      return { stream, revoke };
    },
    checkReaders() {
      for (const reader of readers) {
        reader.check();
      }
    },
    keepalive() {
      for (const reader of readers) {
        reader.write(keepalive);
      }
    },
    close() {
      for (const reader of readers) {
        reader.settle(terminal ?? "error");
      }
      frames.length = 0;
    },
  };
}
