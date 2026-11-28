import { ProtectedError } from "./errors.js";

export const chatPagesCapability = "chat-pages-v1";
export const maxChatPageLimit = 1000;

export type ChatPageRequest = { limit: number; from?: string; before?: string };
export type ChatPage = { start: number; total: number; reset?: true };

const pageKeys = new Set(["limit", "from", "before"]);

/** Reads the paging query of a chat read. No paging keys means a full read. */
export function parseChatPageQuery(params: URLSearchParams): ChatPageRequest | undefined {
  const keys = [...params.keys()];
  if (keys.length === 0) {
    return undefined;
  }
  const limit = params.get("limit");
  const from = params.get("from");
  const before = params.get("before");
  if (
    keys.some((key) => !pageKeys.has(key) || params.getAll(key).length !== 1) ||
    limit === null ||
    !/^[1-9][0-9]{0,3}$/u.test(limit) ||
    Number(limit) > maxChatPageLimit ||
    (from !== null && before !== null) ||
    [from, before].some((anchor) => anchor !== null && (!anchor || anchor.length > 256))
  ) {
    throw new ProtectedError(400, "invalid_request", "The request is invalid.");
  }
  return {
    limit: Number(limit),
    ...(from === null ? {} : { from }),
    ...(before === null ? {} : { before }),
  };
}

/** Moves a page start back to the user message that begins its turn, so turns stay whole. */
function turnStart(messages: readonly { role: string }[], index: number) {
  let start = Math.max(0, index);
  while (start > 0 && messages[start]?.role !== "user") {
    start -= 1;
  }
  return start;
}

/**
 * Cuts one page from a chat's visible messages. Without an anchor it returns the newest turns.
 * `from` keeps a client's window stable while the chat grows; `before` returns older turns.
 * Anchors are message IDs because core can rewrite a transcript suffix. When the anchor is gone,
 * the newest page returns with `reset`, and the client must drop the pages it holds.
 */
export function pageChatMessages<T extends { id: string; role: string }>(
  messages: readonly T[],
  request: ChatPageRequest,
): { messages: T[]; page: ChatPage } {
  const total = messages.length;
  const anchor = request.from ?? request.before;
  const at = anchor === undefined ? -1 : messages.findIndex((message) => message.id === anchor);
  if (at < 0) {
    const start = turnStart(messages, total - request.limit);
    return {
      messages: messages.slice(start),
      page: { start, total, ...(anchor === undefined ? {} : { reset: true as const }) },
    };
  }
  if (request.from !== undefined) {
    return { messages: messages.slice(at), page: { start: at, total } };
  }
  const start = turnStart(messages, at - request.limit);
  return { messages: messages.slice(start, at), page: { start, total } };
}
