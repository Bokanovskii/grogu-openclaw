import { randomUUID } from "node:crypto";
import {
  isProtectedForegroundGmailSearchAnswer,
  isProtectedForegroundGmailSearchFrame,
  isProtectedForegroundGmailSearchInput,
  type ProtectedForegroundGmailSearchAnswer,
  type ProtectedForegroundGmailSearchFrame,
} from "@openclaw/gateway-protocol/protected";
import { ProtectedError } from "./errors.js";
import { prepareGmailForegroundRead, projectGmailSearchPreviews } from "./gmail-foreground-read.js";
import type { GmailSearchDiagnostic } from "./gmail-search-diagnostics.js";

type Read = Parameters<typeof prepareGmailForegroundRead>[0];
type Prompt = Parameters<Read["presentApproval"]>[0];
type Login = Pick<Read["action"]["binding"], "profileId" | "sessionHash">;
type Choice = ProtectedForegroundGmailSearchAnswer["choice"];
type Approval = {
  choices: Extract<ProtectedForegroundGmailSearchFrame, { kind: "approval" }>["choices"];
  respond: Prompt["respond"];
};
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
        signal: AbortSignal;
        end: () => boolean;
        answer: (choice: Choice) => void;
      })
    | undefined;
  const matches = (login: Login, id: string) =>
    active?.id === id &&
    !active.signal.aborted &&
    active.profileId === login.profileId &&
    active.sessionHash === login.sessionHash
      ? active
      : undefined;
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
      let approval: Approval | undefined;
      let ended = false;
      const write = (value: ProtectedForegroundGmailSearchFrame) =>
        output.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      const finish = (
        value?: Exclude<ProtectedForegroundGmailSearchFrame, { kind: "approval" }>,
        canceled = false,
      ) => {
        if (ended) {
          return false;
        }
        ended = true;
        approval = undefined;
        clearTimeout(timer);
        lifetime.removeEventListener("abort", onAbort);
        controller.abort();
        if (!canceled) {
          if (value) {
            write(value);
          }
          output.close();
        }
        diagnostic?.finish(value?.kind ?? "canceled");
        return true;
      };
      const end = () => finish({ kind: "unavailable" });
      const timeOut = () => {
        diagnostic?.progress.timedOut("settings");
        return end();
      };
      const onAbort = () => (authority.signal.aborted ? finish() : end());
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
        signal: controller.signal,
        end,
        answer(choice: Choice) {
          assertCurrent();
          const prompt = approval;
          if (!prompt?.choices.some((option) => option.value === choice)) {
            throw unavailable();
          }
          approval = undefined;
          prompt.respond(binding, choice);
          if (choice === "DENY_ONCE") {
            finish({ kind: "denied" });
          }
        },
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
        presentApproval({ form, respond }) {
          assertCurrent();
          const schema = form.params.requestedSchema.properties.approval_choice;
          const choices = schema.enum.map((value, index) => ({
            value,
            label: schema.enumNames?.[index],
          }));
          const frame: unknown = { kind: "approval", id, expiresAt, choices };
          if (!isProtectedForegroundGmailSearchFrame(frame) || frame.kind !== "approval") {
            throw unavailable();
          }
          approval = { choices: frame.choices, respond };
          write(frame);
          return undefined;
        },
        releasePrivateResult(result, providerApproval) {
          assertCurrent();
          diagnostic?.progress.stage("preview-projection");
          finish({
            kind: "result",
            providerApproval,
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
          finish(undefined, true);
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
    answer(login: Login, id: string, input: unknown) {
      const action = matches(login, id);
      if (!action) {
        return false;
      }
      if (!isProtectedForegroundGmailSearchAnswer(input)) {
        throw invalid();
      }
      action.answer(input.choice);
      return true;
    },
    cancel(login: Login, id: string) {
      return matches(login, id)?.end() ?? false;
    },
  };
}
