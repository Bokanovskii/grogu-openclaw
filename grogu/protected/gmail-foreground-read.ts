import { truncateUtf8Prefix } from "../../src/utils/utf8-truncate.js";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { AdmittedGmailMcpOperation } from "./gmail-mcp.js";
import type { GmailSearchProgress } from "./gmail-search-diagnostics.js";
import {
  GMAIL_PAGE_TOKEN_MAX_LENGTH,
  GMAIL_THREAD_ID_MAX_LENGTH,
} from "./main-connector-tools/contract.js";
import { serializeMainConnectorResult } from "./main-connector-tools/result.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";

type Execute = ReturnType<typeof createGmailCredentialCustody>["execute"];
type Connection = Parameters<Execute>[0]["connection"];
type Binding = Readonly<Connection & { sessionHash: string; runId: string }>;
type Result = Parameters<NonNullable<Parameters<Execute>[2]>["release"]>[0];

export function projectGmailSearchPreviews(result: Result, limit: number, includeDetails = false) {
  if (result.kind !== "search_page" || result.threads.length > limit) {
    throw new Error("Gmail returned an invalid search page.");
  }
  return result.threads.map((thread) => ({
    subject: thread.messagePreview[0]?.subject?.slice(0, 256) ?? null,
    messageCount: thread.messageCount ?? null,
    ...(includeDetails && {
      threadId: thread.id.length <= GMAIL_THREAD_ID_MAX_LENGTH ? thread.id : null,
      from: thread.messagePreview[0]?.sender?.slice(0, 256) ?? null,
      date: thread.messagePreview[0]?.date?.slice(0, 128) ?? null,
      snippet: thread.messagePreview[0]?.snippet?.slice(0, 256) ?? null,
    }),
  }));
}

function fitsGmailToolResult(text: string) {
  return (
    Buffer.byteLength(serializeMainConnectorResult({ status: "ok", text })) <=
    MEMBER_WORKER_TOOL_RESULT_BYTES
  );
}

export function serializeGmailInbox(result: Result, limit: number) {
  if (
    result.kind !== "search_page" ||
    (result.nextPageToken?.length ?? 0) > GMAIL_PAGE_TOKEN_MAX_LENGTH
  ) {
    throw new Error("Gmail returned an invalid search page.");
  }
  const threads = projectGmailSearchPreviews(result, limit, true);
  const page = { threads, nextPageToken: result.nextPageToken };
  let text = JSON.stringify(page);
  // The next page starts after every thread in this page, so shorten previews, not the page.
  for (let previewLimit = 128; !fitsGmailToolResult(text); previewLimit >>= 1) {
    if (previewLimit === 0) {
      throw new Error("Gmail search page exceeds the tool result limit.");
    }
    text = JSON.stringify({
      ...page,
      previewsTruncated: true,
      threads: threads.map((thread) => ({
        ...thread,
        subject: thread.subject?.slice(0, previewLimit) ?? null,
        from: thread.from?.slice(0, previewLimit) ?? null,
        date: thread.date?.slice(0, previewLimit) ?? null,
        snippet: thread.snippet?.slice(0, previewLimit) ?? null,
      })),
    });
  }
  const count = (field: "from" | "date" | "subject") =>
    threads.filter((thread) => thread[field]?.trim()).length;
  return {
    text,
    proof: {
      kind: "search" as const,
      entries: threads.length,
      senderPresent: count("from"),
      subjectPresent: count("subject"),
      datePresent: count("date"),
      threadId: threads[0]?.threadId ?? null,
    },
  };
}

export type GmailReadProof =
  | ReturnType<typeof serializeGmailInbox>["proof"]
  | { kind: "read"; threadId: string };

export function serializeGmailThread(result: Result) {
  if (result.kind !== "thread") {
    throw new Error("Gmail returned an invalid thread.");
  }
  const messageCount = result.messageCount ?? result.messages.length;
  let messageLimit = Math.min(5, result.messages.length);
  let bodyLimit = 6 * 1024;
  for (;;) {
    let bodyBytesRemaining = bodyLimit;
    const messages = result.messages.slice(0, messageLimit).map((message) => {
      const body = message.plaintextBody ?? null;
      const text =
        body === null ? null : truncateUtf8Prefix(body, Math.min(4096, bodyBytesRemaining));
      bodyBytesRemaining -= Buffer.byteLength(text ?? "");
      return {
        subject: message.subject?.slice(0, 256) ?? null,
        from: message.sender?.slice(0, 256) ?? null,
        date: message.date?.slice(0, 128) ?? null,
        body: text,
        bodyTruncated: text !== body,
      };
    });
    const text = JSON.stringify({
      threadId: result.id,
      messageCount,
      messagesTruncated: Math.max(messageCount, result.messages.length) > messages.length,
      messages,
    });
    if (fitsGmailToolResult(text)) {
      return text;
    }
    // JSON escaping and the external-content wrapper both count against delivery.
    if (bodyLimit > 0) {
      bodyLimit = Math.floor(bodyLimit / 2);
    } else if (messageLimit > 1) {
      messageLimit--;
    } else {
      throw new Error("Gmail thread exceeds the tool result limit.");
    }
  }
}

/** Only a protected owner can supply a deliberate action and live authority. */
export function prepareGmailForegroundRead({
  custody,
  diagnostics,
  action,
  assertCurrent,
  revalidate,
  releasePrivateResult,
  pinnedVersion,
}: {
  custody: Pick<ReturnType<typeof createGmailCredentialCustody>, "execute">;
  diagnostics?: GmailSearchProgress;
  action: Readonly<{
    binding: Binding;
    request: AdmittedGmailMcpOperation["request"];
    signal: AbortSignal;
  }>;
  assertCurrent: (binding: Binding) => undefined;
  revalidate: (assertCurrent: () => undefined) => Promise<void>;
  pinnedVersion?: string;
  releasePrivateResult: (result: Result) => undefined;
}) {
  const { profileId, connectionId, googleAccountId, sessionHash, runId } = action.binding;
  const binding = Object.freeze({ profileId, connectionId, googleAccountId, sessionHash, runId });
  const request = Object.freeze({ ...action.request });
  const { signal } = action;
  let started = false;

  return async () => {
    if (started) {
      throw new Error("Gmail foreground action already used.");
    }
    started = true;
    const assertAction = () => assertCurrent(binding);
    const outcome = await custody.execute(
      { connection: binding, sessionHash, signal, assertCurrent: assertAction },
      { request },
      {
        pinnedVersion,
        diagnostics,
        revalidate: () => revalidate(assertAction),
        release: releasePrivateResult,
      },
    );
    return outcome.kind;
  };
}
