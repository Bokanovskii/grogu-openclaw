import { EventEmitter } from "node:events";
import type { TestContext } from "node:test";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function holdNextNativeReply(
  t: TestContext,
  matches: (command: Record<string, unknown>) => boolean,
) {
  const heldReply = Promise.withResolvers<() => void>();
  const posted = t.mock.method(Worker.prototype, "postMessage");
  let intercepted = false;
  t.mock.method(
    Worker.prototype,
    "emit",
    function (this: Worker, event: string | symbol, ...args: unknown[]) {
      const reply = args[0];
      if (!intercepted && event === "message" && isRecord(reply) && reply.ok === true) {
        const request: unknown = posted.mock.calls.findLast(
          ({ this: worker, arguments: [candidate] }) =>
            worker === this && isRecord(candidate) && candidate.id === reply.id,
        )?.arguments[0];
        if (
          isRecord(request) &&
          request.type === "execute" &&
          request.input instanceof Uint8Array
        ) {
          const command: unknown = deserialize(request.input);
          if (isRecord(command) && matches(command)) {
            intercepted = true;
            // The grant and write are real. Hold only delivery of the native reply.
            heldReply.resolve(() => EventEmitter.prototype.emit.call(this, event, ...args));
            return true;
          }
        }
      }
      return EventEmitter.prototype.emit.call(this, event, ...args);
    },
  );
  return heldReply.promise;
}
