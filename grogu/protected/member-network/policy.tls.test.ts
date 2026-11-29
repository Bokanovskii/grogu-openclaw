import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as dns from "node:dns/promises";
import { readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { mock, test } from "node:test";
import tls from "node:tls";
import { resolveSystemBin } from "../../../src/infra/resolve-system-bin.js";
import { withTestDir } from "../../../src/test-helpers/temp-dir.js";
import type { HostNetworkEvent } from "./contract.js";

let address = "93.184.216.34";
let port = 0;
let ca: Buffer;
let client: { errors: NodeJS.ErrnoException[]; closed: Promise<void> } | undefined;

mock.module("node:dns/promises", {
  namedExports: {
    ...dns,
    Resolver: class {
      async resolve4(hostname: string) {
        assert.equal(hostname, "public.test");
        return net.isIP(address) === 4 ? [address] : [];
      }
      async resolve6(hostname: string) {
        assert.equal(hostname, "public.test");
        return net.isIP(address) === 6 ? [address] : [];
      }
      cancel() {}
    },
  },
});
mock.module("node:https", {
  defaultExport: {
    ...https,
    request(options: https.RequestOptions) {
      // Only DNS and the physical route are synthetic; retain real TLS,
      // production SNI/identity verification, and a fixture-only trust root.
      assert.equal(options.host, address);
      assert.equal(options.port, 443);
      const request = https.request({ ...options, host: "127.0.0.1", port, ca });
      const errors: NodeJS.ErrnoException[] = [];
      request.on("error", (error: NodeJS.ErrnoException) => {
        errors.push(error);
      });
      const closed = new Promise<void>((resolve) => {
        request.once("close", resolve);
      });
      client = { errors, closed };
      return request;
    },
  },
});
const { createMemberNetworkPolicy } = await import("./policy.js");

function certificates(dir: string) {
  const openssl = resolveSystemBin("openssl");
  assert.ok(openssl, "openssl is required for the real TLS fixture");
  const file = (name: string) => join(dir, name);
  const run = (...args: string[]) =>
    execFileSync(openssl, args, { stdio: "pipe", timeout: 10_000 });
  writeFileSync(
    file("ca.cnf"),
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
    "ec_paramgen_curve:P-256",
    "-pkeyopt",
    "ec_param_enc:named_curve",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Member Network Fixture CA",
    "-config",
    file("ca.cnf"),
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
  );
  run(
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-pkeyopt",
    "ec_param_enc:named_curve",
    "-nodes",
    "-subj",
    "/CN=public.test",
    "-keyout",
    file("server.key"),
    "-out",
    file("server.csr"),
  );
  const key = readFileSync(file("server.key"));
  const contexts = new Map<string, tls.SecureContext>();
  for (const [name, hostname] of [
    ["trusted", "public.test"],
    ["wrong-host", "wrong.test"],
    ["untrusted", "public.test"],
  ] as const) {
    writeFileSync(
      file(`${name}.cnf`),
      `subjectAltName=DNS:${hostname}\nbasicConstraints=CA:FALSE\n`,
    );
    run(
      "x509",
      "-req",
      "-in",
      file("server.csr"),
      "-days",
      "1",
      "-sha256",
      "-extfile",
      file(`${name}.cnf`),
      "-out",
      file(`${name}.pem`),
      ...(name === "untrusted"
        ? ["-signkey", file("server.key")]
        : [
            "-CA",
            file("ca.pem"),
            "-CAkey",
            file("ca.key"),
            "-set_serial",
            name === "trusted" ? "1" : "2",
          ]),
    );
    contexts.set(name, tls.createSecureContext({ key, cert: readFileSync(file(`${name}.pem`)) }));
  }
  return {
    ca: readFileSync(file("ca.pem")),
    key,
    cert: readFileSync(file("trusted.pem")),
    contexts,
  };
}

void test("recipe HTTPS enforces real TLS identity and authority cancellation", async (t) => {
  await withTestDir({ prefix: "member-network-tls-" }, async (dir) => {
    const fixture = certificates(dir);
    ca = fixture.ca;
    let mode = "trusted";
    let handshake = Promise.withResolvers<void>();
    const serverNames: string[] = [];
    const hosts: (string | undefined)[] = [];
    const sockets = new Set<net.Socket>();
    const socketClosures: Promise<void>[] = [];
    const policy = createMemberNetworkPolicy([{ id: "fixture", url: "https://public.test/value" }]);
    const server = https.createServer(
      {
        key: fixture.key,
        cert: fixture.cert,
        SNICallback(servername, callback) {
          serverNames.push(servername);
          handshake.resolve();
          if (mode !== "hold") {
            const context = fixture.contexts.get(mode);
            assert.ok(context);
            callback(null, context);
          }
        },
      },
      (request, response) => {
        assert.ok(request.socket instanceof tls.TLSSocket);
        hosts.push(request.headers.host);
        response.writeHead(200, { "content-type": "text/plain" }).end("verified TLS response");
      },
    );
    server.on("connection", (socket) => {
      sockets.add(socket);
      socketClosures.push(
        new Promise<void>((resolve) => {
          socket.once("close", () => {
            sockets.delete(socket);
            resolve();
          });
        }),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const listening = server.address();
    assert.ok(listening && typeof listening !== "string");
    port = listening.port;
    const open = async () => {
      client = undefined;
      serverNames.length = 0;
      hosts.length = 0;
      handshake = Promise.withResolvers<void>();
      const lifecycle = new AbortController();
      let current = true;
      const events: HostNetworkEvent[] = [];
      const job = policy.openJob(
        {
          signal: lifecycle.signal,
          isCurrent: () => current,
          expiresAt: Date.now() + 60_000,
        },
        {
          signal: new AbortController().signal,
          pendingDataBytes: () => 0,
          async send(event, signal, admitted) {
            signal.throwIfAborted();
            admitted();
            events.push(event);
          },
        },
      );
      const streamId = randomUUID();
      assert.deepEqual(
        await job.receive({ type: "open.fetch", streamId, recipeId: "fixture", method: "GET" }),
        { accepted: true },
      );
      await job.receive({ type: "credit", streamId, bytes: 1024 });
      return {
        job,
        events,
        streamId,
        revokeAuthority() {
          current = false;
          lifecycle.abort();
        },
      };
    };
    try {
      for (const pinned of ["93.184.216.34", "2606:4700::1111"]) {
        await t.test(`authenticated response with ${pinned} pin and original SNI`, async () => {
          address = pinned;
          mode = "trusted";
          const owned = await open();
          try {
            await owned.job.settled();
            assert.ok(client);
            await client.closed;
            await Promise.all(socketClosures);
            assert.deepEqual(client.errors, []);
            assert.deepEqual(serverNames, ["public.test"]);
            assert.deepEqual(hosts, ["public.test"]);
            assert.ok(
              owned.events.some(
                (event) =>
                  event.type === "opened" && event.kind === "fetch" && event.httpStatus === 200,
              ),
            );
            assert.equal(
              owned.events
                .filter((event) => event.type === "data")
                .map((event) => Buffer.from(event.base64, "base64").toString())
                .join(""),
              "verified TLS response",
            );
            assert.ok(
              owned.events.some((event) => event.type === "outcome" && event.status === "complete"),
            );
          } finally {
            await owned.job.revoke("job_complete");
          }
        });
      }
      for (const [peer, code] of [
        ["wrong-host", "ERR_TLS_CERT_ALTNAME_INVALID"],
        ["untrusted", "DEPTH_ZERO_SELF_SIGNED_CERT"],
      ] as const) {
        await t.test(`${peer} certificate fails before HTTP or downstream disclosure`, async () => {
          address = "93.184.216.34";
          mode = peer;
          const owned = await open();
          try {
            await owned.job.settled();
            assert.ok(client);
            await client.closed;
            await Promise.all(socketClosures);
            assert.deepEqual(
              client.errors.map((error) => error.code),
              [code],
            );
            assert.deepEqual(serverNames, ["public.test"]);
            assert.deepEqual(hosts, []);
            assert.deepEqual(owned.events, [
              {
                type: "outcome",
                streamId: owned.streamId,
                status: "network_error",
                reason: "upstream_failed",
              },
            ]);
          } finally {
            await owned.job.revoke("job_complete");
          }
        });
      }
      await t.test("revoking authority closes an actual pending TLS handshake", async () => {
        mode = "hold";
        const owned = await open();
        try {
          await handshake.promise;
          assert.equal(sockets.size, 1);
          owned.revokeAuthority();
          await owned.job.settled();
          assert.ok(client);
          await client.closed;
          await Promise.all(socketClosures);
          assert.equal(sockets.size, 0);
          assert.deepEqual(
            client.errors.map((error) => error.code),
            ["ABORT_ERR"],
          );
          assert.deepEqual(serverNames, ["public.test"]);
          assert.deepEqual(hosts, []);
          assert.deepEqual(owned.events, [{ type: "revoked", reason: "stop" }]);
        } finally {
          await owned.job.revoke("job_complete");
        }
      });
    } finally {
      await policy.restart();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await Promise.all(socketClosures);
      mock.restoreAll();
    }
  });
});
