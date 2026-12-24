import { randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { createServer } from "node:http";
import { StringDecoder } from "node:string_decoder";

// The provider's total context limit includes the reply.
export const sparkyContextWindow = 262_144;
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
  let unfinishedSummary = summary;
  function finishIncompleteSummary() {
    if (!unfinishedSummary) {
      return "";
    }
    // Let the SDK keep the original history instead of retrying an incomplete summary.
    unfinishedSummary = undefined;
    summaryDeltas = [];
    const finish = {
      ...summary,
      object: "chat.completion.chunk",
      created: 0,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    };
    return `\ndata: ${JSON.stringify(finish)}\n\n`;
  }
  function flushTools() {
    const lines = toolDeltas.join("");
    toolDeltas = [];
    return lines;
  }
  return function rewrite(chunk) {
    pending += chunk ? decoder.write(chunk) : decoder.end();
    const end = chunk || unfinishedSummary ? pending.lastIndexOf("\n") + 1 : pending.length;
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
          return finishIncompleteSummary() + flushTools() + line;
        }
        const [, payload, newline = ""] = event;
        let value;
        try {
          value = JSON.parse(payload);
        } catch {
          reasoningOnly = false;
          return line;
        }
        if (summary && value?.error) {
          unfinishedSummary = undefined;
        }
        if (Array.isArray(value?.choices) && !value.choices.length && value.usage) {
          return line;
        }
        const [choice, other] = Array.isArray(value?.choices) ? value.choices : [];
        if (summary && choice?.index === 0 && !other) {
          if (choice.finish_reason === "stop") {
            unfinishedSummary = undefined;
            const settled = summaryDeltas.join("");
            summaryDeltas = [];
            return settled + line;
          }
          if (choice.finish_reason) {
            unfinishedSummary = undefined;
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
    const finish = chunk ? "" : finishIncompleteSummary();
    return chunk
      ? rewritten
      : rewritten + finish + (finish ? "data: [DONE]\n\n" : "") + flushTools();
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
  onRequestClose,
}) {
  const key = randomUUID();
  let active;
  let settledTurnId;
  const waiting = [];
  const connections = new WeakMap();
  const observeGuestStop = () => {
    active?.observeClose("guest");
    for (const exchange of waiting) {
      exchange.observeClose("guest");
    }
  };
  const release = (exchange) => {
    if (active === exchange) {
      active = waiting.shift();
      active?.admitted.resolve();
    } else {
      const position = waiting.indexOf(exchange);
      if (position === -1) {
        return;
      }
      waiting.splice(position, 1);
      exchange.admitted.resolve();
    }
    exchange.finished.resolve();
  };
  const server = createServer((request, response) => {
    const connectionRequest = (connections.get(request.socket) ?? 0) + 1;
    connections.set(request.socket, connectionRequest);
    const turn = getTurn();
    if (
      !turn ||
      turn.id === settledTurnId ||
      signal.aborted ||
      request.method !== "POST" ||
      request.url !== "/v1/chat/completions" ||
      request.headers.authorization !== `Bearer ${key}`
    ) {
      response.writeHead(403).end();
      return;
    }
    const declared = Number(request.headers["content-length"]);
    if (declared > sparkyMaxRequestBytes) {
      response.writeHead(413).end();
      return;
    }
    if (waiting.length >= maxWaiting) {
      response.writeHead(503, { "retry-after": "1" }).end();
      return;
    }
    const close = new AbortController();
    const lifetime = AbortSignal.any([signal, close.signal]);
    const arrived = performance.now();
    let bytes = 0;
    let stage = "reading_body";
    let observed = false;
    const exchange = {
      id: randomUUID(),
      turnId: turn.id,
      response,
      lifetime,
      published: false,
      admitted: Promise.withResolvers(),
      finished: Promise.withResolvers(),
      observeClose(closer) {
        if (observed || response.headersSent || response.writableFinished) {
          return;
        }
        observed = true;
        onRequestClose?.(turn.id, {
          stage,
          closer,
          closedAtMs: Date.now(),
          waitMs: Math.round(performance.now() - arrived),
          bodyBytes: bytes,
          declaredBytes: Number.isSafeInteger(declared) && declared >= 0 ? declared : null,
          connectionRequest,
          activeCount: Number(Boolean(active && active !== exchange)),
          queuedCount: waiting.length - Number(waiting.includes(exchange)),
        });
      },
    };
    // Reserve the FIFO position at arrival, but drain the upload now. A stalled
    // upload can time out in the SDK before the preceding exchange ends.
    if (active) {
      waiting.push(exchange);
    } else {
      active = exchange;
      exchange.admitted.resolve();
    }
    request.once("aborted", () => exchange.observeClose("sdk_peer"));
    response.once("close", () => {
      exchange.observeClose("sdk_peer");
      close.abort();
      if (!exchange.published) {
        release(exchange);
      }
    });
    void (async () => {
      try {
        const chunks = [];
        for await (const chunk of request) {
          bytes += chunk.byteLength;
          if (bytes > sparkyMaxRequestBytes) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        stage = "queued";
        await exchange.admitted.promise;
        lifetime.throwIfAborted();
        if (response.destroyed) {
          return;
        }
        if (!bytes || getTurn() !== turn) {
          response.writeHead(400).end();
          return;
        }
        let body = Buffer.concat(chunks, bytes);
        chunks.length = 0;
        if (model && turn.compactAutomation && body.includes(sparkyAutomationSummaryModel)) {
          const input = JSON.parse(body);
          if (input?.model === sparkyAutomationSummaryModel) {
            body = Buffer.from(JSON.stringify({ ...input, model, reasoning_effort: "none" }));
            exchange.summary = true;
          }
        }
        if (body.length > sparkyMaxRequestBytes) {
          response.writeHead(413).end();
          return;
        }
        exchange.continueFromJournal = continueFromJournal?.(turn);
        stage = "publishing";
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
        stage = "waiting_for_headers";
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
      } catch (error) {
        exchange.observeClose("guest");
        response.destroy(error);
      } finally {
        if (!exchange.published) {
          release(exchange);
        }
      }
    })().catch(onPublishError);
  });
  const cancellation = addAbortListener(signal, () => {
    observeGuestStop();
    server.closeAllConnections();
    active?.finished.resolve();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  return {
    key,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    // A queued exchange (e.g. compaction) must finish before the turn completes:
    // the host refuses completion while a Sparky exchange is in flight.
    async waitForEnd(turnId, { settle = false } = {}) {
      if (settle) {
        settledTurnId = turnId;
      }
      for (
        let exchange = active;
        !signal.aborted && exchange?.turnId === turnId;
        exchange = active
      ) {
        await exchange.finished.promise;
      }
    },
    async accept(frame) {
      if (!active?.published || active.id !== frame.requestId || active.turnId !== frame.turnId) {
        throw new Error("Unbound native Sparky response.");
      }
      const exchange = active;
      const { response, lifetime } = exchange;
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
          active.rewrite = settleSparkyResponse(
            () => {
              const turn = getTurn();
              if (turn?.id === frame.turnId) {
                turn.sparkyToolCutoff = true;
              }
            },
            exchange.summary ? { id: exchange.id, model } : undefined,
          );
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
          exchange.observeClose("host");
          // Stop the turn before the SDK sees the dropped socket and retries the request.
          getTurn()?.sparkyRelayStopped?.abort(frame.phase);
          response.destroy();
        } else if (frame.phase === "end" && active.rewrite) {
          await write(active.rewrite());
        }
        if (!response.destroyed) {
          response.end();
        }
        release(exchange);
      } else {
        throw new Error("Invalid native Sparky response sequence.");
      }
    },
    async close() {
      cancellation[Symbol.dispose]();
      observeGuestStop();
      active?.finished.resolve();
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });
      server.closeAllConnections();
      await closed;
    },
  };
}
