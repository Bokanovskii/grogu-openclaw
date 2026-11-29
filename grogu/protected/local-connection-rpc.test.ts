import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { readFileSync, watch, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request } from "node:https";
import { createServer as createTcpServer, type Server } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "node:tls";
import { Type } from "typebox";
import { resolveSystemBin } from "../../src/infra/resolve-system-bin.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { withTestDir } from "../../src/test-helpers/temp-dir.js";
import {
  createLocalConnectionRpcClient,
  listenLocalConnectionRpc,
} from "./local-connection-rpc.js";
import { createLocalPersonalMcpConnector } from "./personal-mcp-local.js";
import { bindLocalPersonalMcpRun, createLocalPersonalMcpRpcDispatch } from "./personal-mcp-rpc.js";

const HOST = "127.0.0.1";
const SERVICE = "connection-service.localhost";

function certificates(dir: string) {
  const openssl = resolveSystemBin("openssl");
  assert.ok(openssl);
  const run = (...args: string[]) =>
    execFileSync(openssl, args, { cwd: dir, stdio: "pipe", timeout: 10_000 });
  const read = (file: string) => readFileSync(join(dir, file));
  writeFileSync(
    join(dir, "ca.cnf"),
    "[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\n" +
      "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
  );
  run(
    "req",
    "-new",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-pkeyopt",
    "ec_param_enc:named_curve",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Local RPC Fixture",
    "-config",
    "ca.cnf",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  const ca = read("ca.pem");
  function leaf(name: string, san: string, usage: string, trusted = true) {
    writeFileSync(
      join(dir, "leaf.cnf"),
      `subjectAltName=DNS:${san}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=${usage}\n`,
    );
    run(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-pkeyopt",
      "ec_param_enc:named_curve",
      "-nodes",
      "-subj",
      `/CN=${name}`,
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.csr`,
    );
    run(
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-days",
      "1",
      "-sha256",
      "-extfile",
      "leaf.cnf",
      "-out",
      `${name}.pem`,
      ...(trusted
        ? ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial"]
        : ["-signkey", `${name}.key`]),
    );
    return { ca, cert: read(`${name}.pem`), key: read(`${name}.key`) };
  }
  return {
    server: leaf("service", SERVICE, "serverAuth"),
    wrongServer: leaf("wrong-service", "*.localhost", "serverAuth"),
    client: leaf("runtime", "protected-runtime.localhost", "clientAuth"),
    wrongClient: leaf("wrong-runtime", "wrong.localhost", "clientAuth"),
    untrustedClient: leaf("untrusted-runtime", "protected-runtime.localhost", "clientAuth", false),
  };
}

async function bind(server: Server) {
  const listening = once(server, "listening");
  server.listen(0, HOST);
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

const deadline = () => Date.now() + 10_000;

function postEnvelope(
  port: number,
  ca: Buffer,
  body: string,
  credentials: Partial<ReturnType<typeof certificates>["client"]>,
) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      {
        ca,
        ...credentials,
        agent: false,
        host: HOST,
        port,
        servername: SERVICE,
        method: "POST",
        path: "/rpc/v1",
        signal: AbortSignal.timeout(5_000),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
        res.once("error", reject);
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

void test("local connection RPC authenticates both peers and bounds calls over loopback", async (t) => {
  await withTestDir({ prefix: "local-rpc-" }, async (dir) => {
    const tls = certificates(dir);
    const reservation = createTcpServer();
    const port = await bind(reservation);
    await reservation[Symbol.asyncDispose]();

    const calls: string[] = [];
    const entered = createDeferredCore();
    const disconnected = createDeferredCore();
    const server = await listenLocalConnectionRpc({ ...tls.server, port }, async (value, ctx) => {
      calls.push(ctx.requestId);
      if (value === "wait") {
        ctx.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
        entered.resolve();
        await disconnected.promise;
      }
      if (value === "large-result") {
        return "🙂".repeat(17_000);
      }
      if (typeof value === "string" && value.length > 10_000) {
        return Buffer.byteLength(value);
      }
      return { echo: value, deadlineMs: ctx.deadlineMs };
    });
    t.after(() => server[Symbol.asyncDispose]());
    const client = createLocalConnectionRpcClient({ ...tls.client, port });

    const raw = (body: string, credentials: Partial<typeof tls.client> = tls.client) =>
      postEnvelope(port, tls.client.ca, body, credentials);

    await t.test(
      "round trips on the configured address with a fresh ID for each call",
      async () => {
        const deadlineMs = deadline();
        assert.deepEqual(await client({ text: "hello" }, { deadlineMs }), {
          echo: { text: "hello" },
          deadlineMs,
        });

        assert.deepEqual(await client(null, { deadlineMs }), { echo: null, deadlineMs });
        assert.equal(calls.length, 2);
        assert.notEqual(calls[0], calls[1]);
      },
    );

    await t.test("rejects a missing, untrusted or wrong-role client before dispatch", async () => {
      const before = calls.length;
      const body = JSON.stringify({
        requestId: randomUUID(),
        deadlineMs: deadline(),
        payload: null,
      });
      for (const credentials of [{}, tls.wrongClient, tls.untrustedClient]) {
        await assert.rejects(
          raw(body, credentials),
          (error: NodeJS.ErrnoException) => error.code !== "ABORT_ERR",
        );
      }
      assert.equal(calls.length, before);
    });

    await t.test("rejects malformed, expired or oversized requests before dispatch", async () => {
      const before = calls.length;
      const requestId = randomUUID();
      assert.equal(await raw("{"), 400);
      assert.equal(await raw(JSON.stringify({ requestId, deadlineMs: deadline() })), 400);
      assert.equal(await raw(JSON.stringify({ requestId, deadlineMs: 1, payload: null })), 400);
      assert.equal(
        await raw(JSON.stringify({ requestId, deadlineMs: deadline() + 60_000, payload: null })),
        400,
      );
      const deadlineMs = deadline();
      const frame = (payload: string) => JSON.stringify({ requestId, deadlineMs, payload });
      const payload = "🙂".repeat(16_000);
      const atLimit = payload + "a".repeat(65_536 - Buffer.byteLength(frame(payload)));
      assert.equal(await raw(frame(atLimit + "a")), 413);
      await assert.rejects(client(atLimit + "a", { deadlineMs }), /byte limit/);
      assert.equal(calls.length, before);
      assert.equal(await client(atLimit, { deadlineMs }), Buffer.byteLength(atLimit));
      await assert.rejects(client("large-result", { deadlineMs: deadline() }), /HTTP 500/);
    });

    await t.test("does not dispatch a valid envelope over legacy HTTP", async () => {
      const before = calls.length;
      const body = JSON.stringify({
        requestId: randomUUID(),
        deadlineMs: deadline(),
        payload: null,
      });
      const socket = connect({ ...tls.client, host: HOST, port, servername: SERVICE });
      try {
        await once(socket, "secureConnect", { signal: AbortSignal.timeout(5_000) });
        const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
        let response = "";
        socket.setEncoding("utf8").on("data", (chunk: string) => {
          response += chunk;
        });
        socket.write(
          `POST /rpc/v1 HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
        await closed;
        assert.match(response, /^HTTP\/1\.[01] 400 /);
        assert.equal(calls.length, before);
      } finally {
        socket.destroy();
      }
    });

    await t.test("aborting an in-flight call signals the service handler", async () => {
      const controller = new AbortController();
      const pending = client("wait", { deadlineMs: deadline(), signal: controller.signal });
      await Promise.race([entered.promise, pending]);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await disconnected.promise;
    });

    await t.test(
      "rejects wildcard servers, redirects and replies for a different request",
      async () => {
        let traffic = 0;
        let send: (res: ServerResponse) => void = (res) => res.end();
        const receive = (req: IncomingMessage, res: ServerResponse) => {
          traffic++;
          req.resume();
          send(res);
        };
        const rogue = createServer(tls.wrongServer, receive);
        const roguePort = await bind(rogue);
        try {
          const wrong = createLocalConnectionRpcClient({ ...tls.client, port: roguePort });
          await assert.rejects(wrong(null, { deadlineMs: deadline() }), /server identity/);
          assert.equal(traffic, 0);
        } finally {
          await rogue[Symbol.asyncDispose]();
        }
        const fixture = createServer(tls.server, receive);
        const fixturePort = await bind(fixture);
        try {
          const call = createLocalConnectionRpcClient({ ...tls.client, port: fixturePort });
          send = (res) => res.writeHead(307, { location: `https://${HOST}:${port}/rpc/v1` }).end();
          const before = calls.length;
          await assert.rejects(call(null, { deadlineMs: deadline() }), /HTTP 307/);
          assert.equal(calls.length, before);
          send = (res) => {
            const body = JSON.stringify({ requestId: randomUUID(), result: null });
            res
              .writeHead(200, {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              })
              .end(body);
          };
          await assert.rejects(call(null, { deadlineMs: deadline() }), /response envelope/);
          send = (res) => {
            res
              .writeHead(200, { "content-type": "application/json", "content-length": 65_537 })
              .end();
          };
          await assert.rejects(call(null, { deadlineMs: deadline() }), /Invalid.*response/);
          assert.equal(traffic, 3);
        } finally {
          await fixture[Symbol.asyncDispose]();
        }
      },
    );
  });
});

const syntheticProvider = String.raw`
  const fs = require("node:fs");
  const input = require("node:readline").createInterface({ input: process.stdin });
  const reply = (id, result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  let pending;
  input.on("line", (line) => {
    const { method, id, params } = JSON.parse(line);
    if (method === "initialize") {
      reply(id, {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-personal-connection", version: "1" },
      });
    } else if (method === "tools/list") {
      reply(id, { tools: [{ name: "read_record", inputSchema: { type: "object" } }] });
    } else if (method === "tools/call") {
      fs.appendFileSync("calls", params.arguments.value + "\n");
      if (params.arguments.value === "hold") {
        pending = id;
        fs.writeFileSync("entered", "");
        return;
      }
      reply(id, {
        content: [{ type: "text", text: "synthetic " + params.arguments.value }],
        structuredContent: { hidden: "not returned by the broker" },
      });
    }
  }).on("close", () => {
    if (pending !== undefined) reply(pending, { content: [{ type: "text", text: "late" }] });
    fs.writeFileSync("stopped", pending === undefined ? "closed" : "late reply attempted");
  });
`;

for (const end of ["cancel", "revoke", "release"] as const) {
  void test(
    end === "release"
      ? "the RPC write rejects a result if service admission ends after dispatch"
      : `a private broker read uses its bound stdio generation and retires it on ${end}`,
    { timeout: 5000 },
    async (t) => {
      await withTestDir({ prefix: "personal-mcp-rpc-" }, async (dir) => {
        const tls = certificates(dir);
        const reservation = createTcpServer();
        const port = await bind(reservation);
        await reservation[Symbol.asyncDispose]();

        const run = new AbortController();
        const serviceRun = new AbortController();
        const revoked = new AbortController();
        const binding = {
          profileId: "member-a",
          connectionId: "synthetic",
          generation: randomUUID(),
          runId: randomUUID(),
        };
        const admission = {
          profileId: binding.profileId,
          signal: serviceRun.signal,
          assertCurrent() {},
          async revalidate() {},
        };
        const readTools = [
          {
            name: "read_record",
            arguments: Type.Object({ value: Type.String() }, { additionalProperties: false }),
          },
        ];
        await using connector = {
          ...createLocalPersonalMcpConnector(
            {
              command: process.execPath,
              args: ["-e", syntheticProvider],
              env: {},
              stateDir: dir,
              tools: ["read_record"],
            },
            revoked.signal,
          ),
          async [Symbol.asyncDispose]() {
            await this.stop();
          },
        };
        await connector.start();
        const dispatch = createLocalPersonalMcpRpcDispatch(binding, admission, {
          connector,
          readTools,
          revoked: revoked.signal,
        });
        const ended = Promise.withResolvers<AbortSignal>();
        await using server = await listenLocalConnectionRpc(
          { ...tls.server, port },
          async (payload, context) => {
            try {
              const result = await dispatch(payload, context);
              if (end === "release") {
                serviceRun.abort();
              }
              return result;
            } catch (error) {
              if (end === "cancel" ? context.signal.aborted : revoked.signal.aborted) {
                ended.resolve(context.signal);
              }
              throw error;
            }
          },
        );
        assert.ok(server.listening);
        const call = createLocalConnectionRpcClient({ ...tls.client, port });
        const connection = {
          call,
          revoked: revoked.signal,
          readTools,
        };
        const authority = { ...admission, signal: run.signal };
        assert.throws(
          () =>
            bindLocalPersonalMcpRun(binding, { ...authority, profileId: "member-b" }, connection),
          /binding is unavailable/,
        );
        const handle = bindLocalPersonalMcpRun(binding, authority, connection);
        assert.ok(handle);

        if (end === "release") {
          await assert.rejects(
            handle.read(binding.connectionId, "read_record", { value: "stale" }),
            /read failed/,
          );
          assert.equal(readFileSync(join(dir, "calls"), "utf8"), "stale\n");
          return;
        }

        if (end === "cancel") {
          assert.equal(
            await handle.read(binding.connectionId, "read_record", { value: "record" }),
            "synthetic record",
          );
          const { connectionId, generation, runId } = binding;
          const payload = {
            connectionId,
            generation,
            runId,
            tool: "read_record",
            arguments: { value: "raw" },
          };
          for (const mismatch of [
            { connectionId: "other" },
            { generation: randomUUID() },
            { runId: randomUUID() },
            { arguments: { value: "not dispatched", extra: true } },
          ]) {
            await assert.rejects(
              call({ ...payload, ...mismatch }, { deadlineMs: deadline() }),
              /HTTP 500/,
            );
          }
          const requestId = randomUUID();
          const body = JSON.stringify({ requestId, deadlineMs: deadline(), payload });
          assert.equal(await postEnvelope(port, tls.client.ca, body, tls.client), 200);
          assert.equal(await postEnvelope(port, tls.client.ca, body, tls.client), 500);
          assert.equal(readFileSync(join(dir, "calls"), "utf8"), "record\nraw\n");
        }

        const watcher = watch(dir, { signal: t.signal });
        try {
          const entered = (async () => {
            for await (const [, file] of on(watcher, "change", { signal: t.signal })) {
              if (file === "entered") {
                return;
              }
            }
          })();
          const pending = handle.read(binding.connectionId, "read_record", {
            value: "hold",
          });
          await Promise.race([
            entered,
            pending.then(() => assert.fail("The call returned before cancellation or revocation.")),
          ]);
          const rejected = assert.rejects(pending, /has ended/);
          (end === "cancel" ? run : revoked).abort();
          await rejected;
          const signal = await ended.promise;
          if (end === "cancel") {
            assert.ok(signal.aborted, "The service saw the client disconnect over loopback.");
          }
          await assert.rejects(connector.call("read_record", '{"value":"reuse"}'), /not available/);
          await connector.stop();
          assert.equal(readFileSync(join(dir, "stopped"), "utf8"), "late reply attempted");
          await assert.rejects(connector.start(), /generation cannot start/);
        } finally {
          watcher.close();
        }
      });
    },
  );
}
