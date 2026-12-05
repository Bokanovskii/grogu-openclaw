import { once } from "node:events";
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { runCopilotTurn } from "./copilot-turn.mjs";

const requestBytes = 32 * 1024;
const inferenceRequestBytes = 96 * 1024;
const inferenceResponseBytes = 4 * 1024 * 1024;
const eventBytes = 64 * 1024;
const completionPath = "/v1/chat/completions";

function readTurn(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > requestBytes) {
      throw new Error("Invalid Copilot turn input.");
    }
    const buffer = Buffer.alloc(stat.size);
    if (readSync(fd, buffer) !== stat.size) {
      throw new Error("Incomplete Copilot turn input.");
    }
    const turn = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    if (
      !turn ||
      typeof turn !== "object" ||
      Object.keys(turn).length !== 2 ||
      typeof turn.prompt !== "string" ||
      !turn.prompt.trim() ||
      typeof turn.model !== "string" ||
      !/^[a-zA-Z0-9._/-]{1,128}$/.test(turn.model)
    ) {
      throw new Error("Invalid Copilot turn input.");
    }
    return turn;
  } finally {
    closeSync(fd);
  }
}

async function relayInference(input, output, socketPath, signal) {
  if (input.method !== "POST" || input.url !== completionPath) {
    output.writeHead(404).end();
    return;
  }
  const parts = [];
  let bytes = 0;
  for await (const part of input) {
    bytes += part.length;
    if (bytes > inferenceRequestBytes) {
      output.writeHead(413).end();
      return;
    }
    parts.push(part);
  }
  signal.throwIfAborted();
  if (output.destroyed) {
    return;
  }
  const downstream = new AbortController();
  const stop = () => downstream.abort();
  output.once("close", stop);
  const upstream = request({
    socketPath,
    method: "POST",
    path: completionPath,
    headers: { "content-type": "application/json", "content-length": bytes },
    signal: AbortSignal.any([signal, downstream.signal]),
  });
  upstream.on("error", () => {
    if (output.headersSent) {
      output.destroy();
    }
  });
  try {
    const pending = once(upstream, "response");
    upstream.end(Buffer.concat(parts, bytes));
    const [response] = await pending;
    const contentType = response.headers["content-type"]?.split(";", 1)[0].trim();
    if (
      !response.statusCode ||
      (contentType !== "application/json" && contentType !== "text/event-stream")
    ) {
      response.destroy();
      output.writeHead(502).end();
      return;
    }
    output.writeHead(response.statusCode, { "content-type": contentType });
    await pipeline(
      response,
      async function* (source) {
        let received = 0;
        for await (const chunk of source) {
          received += chunk.length;
          if (received > inferenceResponseBytes) {
            throw new Error("Copilot inference response exceeded its byte limit.");
          }
          yield chunk;
        }
      },
      output,
      { signal },
    );
  } finally {
    output.removeListener("close", stop);
    upstream.destroy();
  }
}

export async function runOwnerCopilotTurn({ inputPath, socketPath, workPath, signal, emit }) {
  signal.throwIfAborted();
  const turn = readTurn(inputPath);
  const directory = await mkdtemp(join(workPath, "copilot-owner-"));
  const server = createServer((input, output) => {
    void relayInference(input, output, socketPath, signal).catch(() => {
      if (output.headersSent) {
        output.destroy();
      } else {
        output.writeHead(502).end();
      }
    });
  });
  let total = 0;
  const send = (record) => {
    const data = Buffer.from(`${JSON.stringify(record)}\n`);
    total += data.length;
    if (total > eventBytes) {
      throw new Error("Copilot turn events exceeded their byte limit.");
    }
    emit(data);
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const text = await runCopilotTurn({
      ...turn,
      directory,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      timeoutMs: 60_000,
      signal,
      onDelta: (delta) => send({ type: "delta", text: delta }),
      onUsage: (usage) => send({ type: "usage", ...usage }),
    });
    send({ type: "complete", text });
  } finally {
    const closed = new Promise((resolve) => {
      server.close(resolve);
    });
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  process.once("SIGTERM", stop);
  try {
    await runOwnerCopilotTurn({
      inputPath: "/run/grogu-copilot-input",
      socketPath: "/run/grogu-copilot-inference.sock",
      workPath: "/work",
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(60_000)]),
      emit(data) {
        if (writeSync(process.stdout.fd, data) !== data.length) {
          throw new Error("Incomplete Copilot turn event.");
        }
      },
    });
  } catch {
    process.stderr.write("Confined Copilot turn did not complete.\n");
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGTERM", stop);
  }
}
