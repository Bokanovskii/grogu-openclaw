import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ProtectedError } from "./errors.js";
import { prepareGmailForegroundRead } from "./gmail-foreground-read.js";

type Read = Parameters<typeof prepareGmailForegroundRead>[0];
type Prompt = Parameters<Read["presentApproval"]>[0];
type Login = Pick<Read["action"]["binding"], "profileId" | "sessionHash">;
type Choice = "ALLOW_ONCE" | "DENY_ONCE";
type ChoiceLabel = { value: Choice; label: string };
type Approval = { choices: ChoiceLabel[]; respond: Prompt["respond"] };
export type SyntheticForegroundGmailSearch = Readonly<{
  connection: Omit<Read["action"]["binding"], "sessionHash" | "runId">;
  custody: Read["custody"];
  signal: AbortSignal;
}>;

const searchInput = z.strictObject({
  query: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => /\S/u.test(value) && !/\p{Cc}/u.test(value)),
  limit: z.number().int().min(1).max(10),
});
const searchAnswer = z.strictObject({
  choice: z.enum(["ALLOW_ONCE", "DENY_ONCE"]),
});

export function createSyntheticForegroundGmailSearch(source: SyntheticForegroundGmailSearch) {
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
    ) {
      const parsed = searchInput.safeParse(input);
      if (!parsed.success) {
        throw invalid();
      }
      const { query, limit } = parsed.data;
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
      const write = (value: object) => output.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      const finish = (value?: object, canceled = false) => {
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
        return true;
      };
      const end = () => finish({ kind: "unavailable" });
      const onAbort = () => (authority.signal.aborted ? finish() : end());
      const assertCurrent = () => {
        lifetime.throwIfAborted();
        controller.signal.throwIfAborted();
        authority.assertCurrent();
        if (Date.now() >= expiresAt || performance.now() >= deadline) {
          end();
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
          const choices = schema.enum.flatMap<ChoiceLabel>((value, index) => {
            const label = schema.enumNames?.[index];
            return (value === "ALLOW_ONCE" || value === "DENY_ONCE") &&
              typeof label === "string" &&
              label.length > 0 &&
              label.length <= 128 &&
              !/\p{Cc}/u.test(label)
              ? [{ value, label }]
              : [];
          });
          if (
            choices.length !== schema.enum.length ||
            new Set(choices.map(({ value }) => value)).size !== choices.length ||
            !choices.some(({ value }) => value === "ALLOW_ONCE")
          ) {
            throw unavailable();
          }
          approval = { choices, respond };
          write({ kind: "approval", id, expiresAt, choices });
          return undefined;
        },
        releasePrivateResult(result, providerApproval) {
          assertCurrent();
          if (result.kind !== "search_page" || result.threads.length > limit) {
            throw unavailable();
          }
          finish({
            kind: "result",
            providerApproval,
            threads: result.threads.map((thread) => ({
              subject: thread.messagePreview[0]?.subject?.slice(0, 256) ?? null,
              messageCount: thread.messageCount ?? null,
            })),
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
      const timer = setTimeout(end, timeout);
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
      const answer = searchAnswer.safeParse(input);
      if (!answer.success) {
        throw invalid();
      }
      action.answer(answer.data.choice);
      return true;
    },
    cancel(login: Login, id: string) {
      return matches(login, id)?.end() ?? false;
    },
  };
}
