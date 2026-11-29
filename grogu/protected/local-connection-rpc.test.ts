import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request } from "node:https";
import { createServer as createTcpServer, type Server } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "node:tls";
import { resolveSystemBin } from "../../src/infra/resolve-system-bin.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { withTestDir } from "../../src/test-helpers/temp-dir.js";
import {
  createLocalConnectionRpcClient,
  listenLocalConnectionRpc,
} from "./local-connection-rpc.js";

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

    function raw(body: string, credentials: Partial<typeof tls.client> = tls.client) {
      return new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          {
            ca: tls.client.ca,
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
