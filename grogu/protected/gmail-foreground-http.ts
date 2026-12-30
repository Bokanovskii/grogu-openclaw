import { randomUUID } from "node:crypto";
import {
  isProtectedForegroundGmailSearchInput,
  type ProtectedForegroundGmailSearchFrame,
} from "@openclaw/gateway-protocol/protected";
import { ProtectedError } from "./errors.js";
import { prepareGmailForegroundRead, projectGmailSearchPreviews } from "./gmail-foreground-read.js";
import type { GmailSearchDiagnostic } from "./gmail-search-diagnostics.js";

type Read = Parameters<typeof prepareGmailForegroundRead>[0];
type Login = Pick<Read["action"]["binding"], "profileId" | "sessionHash">;
export type ForegroundGmailSearchSource = Readonly<{
  connection: Omit<Read["action"]["binding"], "sessionHash" | "runId">;
  custody: Read["custody"];
  signal: AbortSignal;
}>;

export function createForegroundGmailSearch(source: ForegroundGmailSearchSource) {
  const connection = Object.freeze({ ...source.connection });
  const { custody, signal: connectionSignal } = source;
  let active:
    | (Login & {
        id: string;
        end: () => boolean;
      })
    | undefined;
  const unavailable = () =>
    new ProtectedError(403, "read_unavailable", "The personal read was not released.");
  const invalid = () => new ProtectedError(400, "invalid_request", "The request is invalid.");
  return {
    available(profileId: string) {
      return connection.profileId === profileId && !connectionSignal.aborted;
    },
    abort(matchesLogin: (login: Login) => boolean) {
      if (active && matchesLogin(active)) {
        active.end();
      }
    },
    start(
      login: Login,
      authority: {
        signal: AbortSignal;
        expiresAt: number;
        assertCurrent: () => void;
        revalidate: Read["revalidate"];
      },
      input: unknown,
      diagnostic?: GmailSearchDiagnostic,
    ) {
      if (!isProtectedForegroundGmailSearchInput(input)) {
        throw invalid();
      }
      const { query, limit } = input;
      authority.assertCurrent();
      connectionSignal.throwIfAborted();
      if (active) {
        throw new ProtectedError(409, "read_busy", "Finish or cancel the pending read first.");
      }
      const id = randomUUID();
      const binding = { ...connection, sessionHash: login.sessionHash, runId: id };
      const controller = new AbortController();
      const lifetime = AbortSignal.any([authority.signal, connectionSignal]);
      const now = Date.now();
      const expiresAt = Math.min(authority.expiresAt, now + 60_000);
      const timeout = Math.max(0, expiresAt - now);
      const deadline = performance.now() + timeout;
      const encoder = new TextEncoder();
      let output: ReadableStreamDefaultController<Uint8Array>;
      let ended = false;
      const write = (value: ProtectedForegroundGmailSearchFrame) =>
        output.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      const finish = (
        value?: ProtectedForegroundGmailSearchFrame,
        canceled = false,
        authorizationLost = false,
      ) => {
        if (ended) {
          return false;
        }
        ended = true;
        clearTimeout(timer);
        lifetime.removeEventListener("abort", onAbort);
        controller.abort();
        if (!canceled) {
          if (value) {
            write(value);
          }
          output.close();
        }
        diagnostic?.finish(value?.kind ?? "canceled", authorizationLost);
        return true;
      };
      const end = () => finish({ kind: "unavailable" });
      const revoke = () => finish({ kind: "unavailable" }, false, true);
      const timeOut = () => {
        diagnostic?.progress.timedOut("settings");
        return end();
      };
      const onAbort = () => (authority.signal.aborted ? finish(undefined, false, true) : revoke());
      const assertCurrent = () => {
        lifetime.throwIfAborted();
        controller.signal.throwIfAborted();
        authority.assertCurrent();
        if (Date.now() >= expiresAt || performance.now() >= deadline) {
          timeOut();
          throw unavailable();
        }
        if (active?.id !== id) {
          throw unavailable();
        }
        return undefined;
      };
      const action = {
        ...login,
        id,
        end: revoke,
      };
      const read = prepareGmailForegroundRead({
        custody,
        diagnostics: diagnostic?.progress,
        action: {
          binding,
          request: { tool: "search_threads", query, pageSize: limit },
          signal: controller.signal,
        },
        assertCurrent,
        revalidate: authority.revalidate,
        releasePrivateResult(result) {
          assertCurrent();
          diagnostic?.progress.stage("preview-projection");
          finish({
            kind: "result",
            threads: projectGmailSearchPreviews(result, limit),
          });
          return undefined;
        },
      });
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          output = streamController;
        },
        cancel() {
          finish(undefined, true, true);
        },
      });
      active = action;
      const timer = setTimeout(timeOut, timeout);
      timer.unref();
      lifetime.addEventListener("abort", onAbort, { once: true });
      // The slot stays occupied until the actual provider work returns, even on cancellation.
      const done = read()
        .then(end, end)
        .finally(() => {
          active = undefined;
        });
      return { stream, done };
    },
  };
}
