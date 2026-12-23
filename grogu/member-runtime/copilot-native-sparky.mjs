import { randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { createServer } from "node:http";
import { StringDecoder } from "node:string_decoder";

export const sparkyMaxOutputTokens = 8192;
export const sparkyAutomationSummaryModel = "grogu-automation-summary";
// Bound the SDK's full JSON body, including base64 image data and the prompt.
export const sparkyMaxRequestBytes = 14 * 1024 * 1024;

const chunkBytes = 48 * 1024;
const maxWaiting = 8;

function settleSparkyResponse(onToolCutoff, summary) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let reasoningOnly = true;
  let toolDeltas = [];
  let summaryDeltas = [];
  function flushTools() {
    const lines = toolDeltas.join("");
    toolDeltas = [];
    return lines;
  }
  return function rewrite(chunk) {
    pending += chunk ? decoder.write(chunk) : decoder.end();
    const end = chunk ? pending.lastIndexOf("\n") + 1 : pending.length;
    const lines = pending.slice(0, end);
    pending = pending.slice(end);
    const rewritten = lines
      .split(/(?<=\n)/u)
      .map((line) => {
        const event = /^data:([^\r\n]*)(\r?\n)?$/u.exec(line);
        if (!event) {
          return line;
        }
        if (event[1].trim() === "[DONE]") {
          return flushTools() + line;
        }
        const [, payload, newline = ""] = event;
        let value;
        try {
          value = JSON.parse(payload);
        } catch {
          reasoningOnly = false;
          return line;
        }
        if (Array.isArray(value?.choices) && !value.choices.length && value.usage) {
          return line;
        }
        const [choice, other] = Array.isArray(value?.choices) ? value.choices : [];
        if (summary && choice?.index === 0 && !other) {
          if (choice.finish_reason === "stop") {
            const settled = summaryDeltas.join("");
            summaryDeltas = [];
            return settled + line;
          }
          if (choice.finish_reason) {
            summaryDeltas = [];
            choice.delta = {};
            if (choice.finish_reason === "length") {
              // An empty summary keeps the original history without starting a length retry.
              choice.finish_reason = "stop";
            }
            return `data: ${JSON.stringify(value)}${newline}`;
          }
          if (choice.delta?.content || choice.delta?.tool_calls?.length) {
            summaryDeltas.push(`${line}${newline}`);
            return "";
          }
          return line;
        }
        const hasTools = choice?.delta?.tool_calls?.length && !other && choice.index === 0;
        if (hasTools && !choice.finish_reason) {
          // Hold arguments until we know whether the provider cut them off.
          toolDeltas.push(`${line}${newline}`);
          reasoningOnly = false;
          return "";
        }
        const toolCutoff = choice?.finish_reason === "length" && (hasTools || toolDeltas.length);
        if (toolCutoff) {
          toolDeltas = [];
          onToolCutoff();
          choice.delta = {};
          choice.finish_reason = "stop";
          return `data: ${JSON.stringify(value)}${newline}`;
        }
        const completedTools = choice?.finish_reason ? flushTools() : "";
        if (
          !choice ||
          other ||
          choice.index !== 0 ||
          !choice.delta ||
          Array.isArray(choice.delta) ||
          typeof choice.delta !== "object" ||
          Object.entries(choice.delta).some(
            ([key, part]) =>
              part != null &&
              part !== "" &&
              !(key === "content" && typeof part === "string" && !part.trim()) &&
              !["role", "reasoning", "reasoning_content"].includes(key),
          )
        ) {
          reasoningOnly = false;
          return completedTools + line;
        }
        if (reasoningOnly && choice.finish_reason === "length") {
          // Let the journal's no-answer continuation take over instead of asking the SDK to retry.
          reasoningOnly = false;
          choice.finish_reason = "stop";
          return `data: ${JSON.stringify(value)}${newline}`;
        }
        if (choice.finish_reason) {
          reasoningOnly = false;
        }
        return completedTools + line;
      })
      .join("");
    return chunk ? rewritten : rewritten + flushTools();
  };
}

export async function openNativeSparkyEndpoint({
  publish,
  getTurn,
  signal,
  continueFromJournal,
  model,
  onPublishError = (error) => {
    throw error;
  },
  canCancel = () => true,
}) {
  const key = randomUUID();
  let active;
  let waiting = 0;
  const idle = new Set();
  const settle = () => {
    if (!active && !waiting) {
      for (const resolve of idle) {
        resolve();
      }
      idle.clear();
    }
  };
  const server = createServer((request, response) => {
    const turn = getTurn();
    if (
      !turn ||
      request.method !== "POST" ||
      request.url !== "/v1/chat/completions" ||
      request.headers.authorization !== `Bearer ${key}`
    ) {
      response.writeHead(403).end();
      return;
    }
    void (async () => {
      // The SDK may overlap requests, e.g. background compaction during a slow
      // turn request. The host relays one exchange at a time, so wait in FIFO
      // order instead of refusing: a refusal reads as a provider auth failure.
      if (active) {
        if (waiting >= maxWaiting) {
          response.writeHead(503, { "retry-after": "1" }).end();
          return;
        }
        waiting += 1;
        try {
          for (let current = active; current; current = active) {
            if (signal.aborted || response.destroyed) {
              break;
            }
            await current.finished.promise;
          }
        } finally {
          waiting -= 1;
        }
        if (signal.aborted || response.destroyed || getTurn() !== turn) {
          response.writeHead(403).end();
          settle();
          return;
        }
      }
      const close = new AbortController();
      const lifetime = AbortSignal.any([signal, close.signal]);
      const exchange = {
        id: randomUUID(),
        turnId: turn.id,
        response,
        lifetime,
        continueFromJournal: continueFromJournal?.(turn),
        published: false,
        finished: Promise.withResolvers(),
      };
      active = exchange;
      response.once("close", () => close.abort());
      try {
        let bytes = 0;
        const chunks = [];
        for await (const chunk of request) {
          bytes += chunk.byteLength;
          if (bytes > sparkyMaxRequestBytes) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        if (!bytes || getTurn() !== turn) {
          response.writeHead(400).end();
          return;
        }
        lifetime.throwIfAborted();
        let body = Buffer.concat(chunks, bytes);
        if (model && turn.compactAutomation && body.includes(sparkyAutomationSummaryModel)) {
          const input = JSON.parse(body);
          if (input?.model === sparkyAutomationSummaryModel) {
            body = Buffer.from(JSON.stringify({ ...input, model }));
            exchange.summary = true;
          }
        }
        if (body.length > sparkyMaxRequestBytes) {
          response.writeHead(413).end();
          return;
        }
        exchange.published = true;
        for (let at = 0; at < body.length; at += chunkBytes) {
          signal.throwIfAborted();
          const end = Math.min(at + chunkBytes, body.length);
          await publish(
            {
              type: "sparkyRequest",
              turnId: turn.id,
              requestId: exchange.id,
              data: body.subarray(at, end).toString("base64"),
              last: end === body.length,
            },
            signal,
          );
        }
        const cancel = () => {
          if (
            active === exchange &&
            !signal.aborted &&
            !response.writableEnded &&
            canCancel(turn)
          ) {
            Promise.resolve()
              .then(() =>
                publish({ type: "sparkyCancel", turnId: turn.id, requestId: exchange.id }, signal),
              )
              .catch((error) => onPublishError?.(error));
          }
        };
        if (close.signal.aborted) {
          cancel();
        } else {
          close.signal.addEventListener("abort", cancel, { once: true });
        }
      } finally {
        if (active === exchange && !exchange.published) {
          active = undefined;
          exchange.finished.resolve();
          settle();
        }
      }
    })().catch((error) => response.destroy(error));
  });
  const cancellation = addAbortListener(signal, () => {
    active?.finished.resolve();
    for (const resolve of idle) {
      resolve();
    }
    idle.clear();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  return {
    key,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    // A queued exchange (e.g. compaction) must finish before the turn completes:
    // the host refuses completion while a Sparky exchange is in flight.
    async waitForEnd(turnId) {
      while (!signal.aborted && (active ? active.turnId === turnId : waiting)) {
        await (active?.finished.promise ??
          new Promise((resolve) => {
            idle.add(resolve);
          }));
      }
    },
    async accept(frame) {
      if (!active?.published || active.id !== frame.requestId || active.turnId !== frame.turnId) {
        throw new Error("Unbound native Sparky response.");
      }
      const { response, lifetime, finished } = active;
      const write = async (data) => {
        if (data.length && !response.destroyed && !response.write(data)) {
          try {
            await once(response, "drain", { signal: lifetime });
          } catch (error) {
            if (!response.destroyed || signal.aborted) {
              throw error;
            }
          }
        }
      };
      if (frame.phase === "status" && !response.headersSent) {
        if (
          active.continueFromJournal &&
          frame.status === 200 &&
          frame.contentType === "text/event-stream"
        ) {
          active.rewrite = settleSparkyResponse(() => {
            const turn = getTurn();
            if (turn?.id === frame.turnId) {
              turn.sparkyToolCutoff = true;
            }
          }, active.summary);
        }
        response.writeHead(frame.status, {
          "content-type": frame.contentType,
          ...(frame.retryAfter !== undefined && { "retry-after": frame.retryAfter }),
        });
      } else if (frame.phase === "data" && response.headersSent) {
        const chunk = Buffer.from(frame.data, "base64");
        await write(active.rewrite ? active.rewrite(chunk) : chunk);
      } else if (
        frame.phase === "idle" ||
        frame.phase === "disconnect" ||
        (frame.phase === "end" && (response.headersSent || response.destroyed))
      ) {
        if (frame.phase !== "end" && !response.destroyed) {
          // Stop the turn before the SDK sees the dropped socket and retries the request.
          getTurn()?.sparkyRelayStopped?.abort(frame.phase);
          response.destroy();
        } else if (frame.phase === "end" && active.rewrite) {
          await write(active.rewrite());
        }
        active = undefined;
        if (!response.destroyed) {
          response.end();
        }
        finished.resolve();
        settle();
      } else {
        throw new Error("Invalid native Sparky response sequence.");
      }
    },
    async close() {
      cancellation[Symbol.dispose]();
      active?.finished.resolve();
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });
      server.closeAllConnections();
      await closed;
    },
  };
}
