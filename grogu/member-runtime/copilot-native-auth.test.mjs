import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CopilotClient } from "@microsoft/copilot-sdk";

test("native Claude bootstraps through GitHub sign-in without a custom provider", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-copilot-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const attempts = [];
  const proxy = createServer((_req, res) => res.writeHead(503).end());
  proxy.on("connect", (req, socket) => {
    attempts.push(req.url);
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise((resolve) => {
      proxy.close(resolve);
    });
  });
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const variables = {
    HTTP_PROXY: origin,
    HTTPS_PROXY: origin,
    ALL_PROXY: origin,
    http_proxy: origin,
    https_proxy: origin,
    all_proxy: origin,
    NO_PROXY: "",
    no_proxy: "",
  };
  for (const [name, value] of Object.entries(variables)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    });
  }
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const args = {
    directory,
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    signal: AbortSignal.timeout(25_000),
  };
  await assert.rejects(
    createNativeCopilotSession({ ...args, token: "gho_synthetic_oauth_token" }),
    /fine-grained GitHub token/u,
  );
  assert.deepEqual(attempts, []);
  await assert.rejects(
    createNativeCopilotSession({ ...args, token: "github_pat_synthetic_not_a_token" }),
    /copilot_internal\/user/u,
  );
  assert.ok(attempts.length > 0);
  assert.ok(
    attempts.every((target) => target === "api.github.com:443"),
    attempts.join(", "),
  );
});

test("a timed-out native send retires the session before a second turn can install tools", async (t) => {
  const timeout = new Error("SDK send timed out");
  const setTools = t.mock.fn(async () => {});
  t.mock.method(CopilotClient.prototype, "createSession", async () => ({
    setTools,
    on: () => () => {},
    sendAndWait: async () => {
      throw timeout;
    },
  }));
  const stop = t.mock.method(CopilotClient.prototype, "stop", async () => {});
  const { createNativeCopilotSession } = await import("./copilot-turn.mjs");
  const signal = new AbortController().signal;
  const session = await createNativeCopilotSession({
    directory: process.cwd(),
    sessionId: "07aa519e-2baa-4f44-a60c-a432e7c101c9",
    model: "claude-haiku-5.5",
    token: "github_pat_synthetic_not_a_token",
    signal,
  });
  const turn = { prompt: "Reply with hello.", timeoutMs: 8_000, signal };
  await assert.rejects(session.send(turn), timeout);
  await assert.rejects(session.send(turn), { name: "AbortError" });
  assert.equal(setTools.mock.callCount(), 1);
  assert.equal(stop.mock.callCount(), 1);
});
