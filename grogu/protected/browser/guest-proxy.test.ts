import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net, { type Socket } from "node:net";
import { after, mock, test } from "node:test";
import type { HostNetworkEvent, JobNetworkRequest } from "../member-network/contract.js";

const sockets = new Set<Socket>();
let scenario: "not-ready" | "pending" | "deny" | "http" | "connect" | "multi" = "not-ready";
const uploads: Buffer[] = [];
const destinations: Array<{ hostname: string; port: number }> = [];
let readinessRequests = 0;
let downloadCredit = 0;
let creditObserved = Promise.withResolvers<void>();
const credits = new Map<string, number>();
const uploadWindows = new Map<string, number>();
const responses = new Map<string, Buffer[]>();
const relay = net.createServer((socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  let bytes = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length < 4 || bytes.length < bytes.readUInt32BE() + 4) {
      return;
    }
    const request: JobNetworkRequest = JSON.parse(bytes.subarray(4).toString("utf8"));
    assert.equal(request.version, "member-network-job-v1");
    assert.match(request.requestId, /^[0-9a-f-]{36}$/);
    assert.ok(request.maxMessages === 1 || request.maxMessages === 8);
    if (request.maxMessages === 1) {
      readinessRequests += 1;
      assert.deepEqual(request.messages, []);
    }
    assert.equal("jobId" in request, false);
    const messages: HostNetworkEvent[] = [];
    for (const message of request.messages) {
      if (message.type === "open.browser") {
        const streamId = message.streamId;
        destinations.push({ hostname: message.hostname, port: message.port });
        if (scenario === "deny") {
          messages.push({
            type: "outcome",
            streamId,
            status: "policy_denied",
            reason: "destination_blocked",
          });
          continue;
        }
        credits.set(streamId, 0);
        responses.set(streamId, []);
        messages.push({ type: "opened", streamId, kind: "browser" });
        if (scenario !== "multi") {
          uploadWindows.set(streamId, 0);
          messages.push({ type: "credit", streamId, bytes: 2_048 });
        }
      } else if (message.type === "data") {
        const uploaded = Buffer.from(message.base64, "base64");
        assert.ok(uploaded.length <= (uploadWindows.get(message.streamId) ?? 0));
        uploadWindows.set(
          message.streamId,
          (uploadWindows.get(message.streamId) ?? 0) - uploaded.length,
        );
        uploads.push(uploaded);
        const pending = responses.get(message.streamId);
        assert.ok(pending);
        pending.push(
          scenario === "http"
            ? Buffer.from(
                "HTTP/1.1 403 Forbidden\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndenied",
              )
            : uploaded,
        );
        if (scenario !== "http") {
          messages.push({ type: "credit", streamId: message.streamId, bytes: uploaded.length });
        }
      } else if (message.type === "end") {
        messages.push({
          type: "outcome",
          streamId: message.streamId,
          status: "complete",
          reason: "complete",
        });
      } else if (message.type === "credit") {
        credits.set(message.streamId, (credits.get(message.streamId) ?? 0) + message.bytes);
        if (scenario === "multi") {
          downloadCredit += message.bytes;
        }
      }
      for (const [id, pending] of responses) {
        const packet = pending[0];
        if (!packet || packet.length > (credits.get(id) ?? 0)) {
          continue;
        }
        pending.shift();
        credits.set(id, (credits.get(id) ?? 0) - packet.length);
        messages.push({ type: "data", streamId: id, base64: packet.toString("base64") });
        if (scenario === "http") {
          messages.push({ type: "outcome", streamId: id, status: "complete", reason: "complete" });
        }
      }
    }
    if (
      scenario === "multi" &&
      destinations.length === 32 &&
      downloadCredit >= 65_536 &&
      !request.messages.some((message: { type: string }) => message.type === "open.browser")
    ) {
      creditObserved.resolve();
    }
    for (const message of messages) {
      if (message.type === "credit") {
        uploadWindows.set(
          message.streamId,
          (uploadWindows.get(message.streamId) ?? 0) + message.bytes,
        );
      }
    }
    const response =
      scenario === "not-ready" || scenario === "pending"
        ? { version: request.version, requestId: request.requestId, error: { code: scenario } }
        : { version: request.version, requestId: request.requestId, messages };
    const json = Buffer.from(JSON.stringify(response));
    const frame = Buffer.alloc(4 + json.length);
    frame.writeUInt32BE(json.length);
    json.copy(frame, 4);
    socket.end(frame);
  });
});
await new Promise<void>((resolve) => {
  relay.listen(0, "127.0.0.1", resolve);
});
const relayAddress = relay.address();
assert.ok(relayAddress && typeof relayAddress === "object");
const createConnection = (options: net.NetConnectOpts) => {
  assert.deepEqual(options, { path: "/run/member-network.sock" });
  return net.createConnection({ host: "127.0.0.1", port: relayAddress.port });
};
// mock-isolation: Replace only the external fixed Unix transport with an owned loopback relay fixture.
const mockedNet = mock.module("node:net", {
  defaultExport: { ...net, createConnection },
  namedExports: { ...net, createConnection },
});
const { startGuestBrowserProxy } = await import("./guest-proxy.js");
after(async () => {
  mockedNet.restore();
  for (const socket of sockets) {
    socket.destroy();
  }
  await new Promise<void>((resolve, reject) => {
    relay.close((error) => (error ? reject(error) : resolve()));
  });
});

void test("job IPC pending and not-ready are terminal startup refusals", async () => {
  for (const state of ["not-ready", "pending"] as const) {
    scenario = state;
    readinessRequests = 0;
    await assert.rejects(
      startGuestBrowserProxy({
        signal: new AbortController().signal,
        deadline: Date.now() + 5_000,
      }),
      new RegExp(state),
    );
    assert.equal(readinessRequests, 1);
  }
});

void test("destination denial closes the stream without inventing an origin HTTP status", async () => {
  scenario = "deny";
  const proxy = await startGuestBrowserProxy({
    signal: new AbortController().signal,
    deadline: Date.now() + 5_000,
  });
  try {
    const endpoint = new URL(proxy.server);
    const client = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
    sockets.add(client);
    const chunks: Buffer[] = [];
    client.on("data", (chunk: Buffer) => chunks.push(chunk));
    const closed = new Promise<void>((resolve, reject) => {
      client.once("close", () => resolve());
      client.once("error", reject);
    });
    client.write("GET http://denied.test/ HTTP/1.1\r\n\r\n");
    await closed;
    assert.equal(Buffer.concat(chunks).length, 0);
    assert.deepEqual(proxy.outcomes, [{ status: "policy_denied", reason: "destination_blocked" }]);
  } finally {
    await proxy.close();
  }
});

void test("HTTP adapter forwards origin-form bytes only after host credit and preserves an actual 403", async () => {
  scenario = "http";
  uploads.length = 0;
  destinations.length = 0;
  const controller = new AbortController();
  const proxy = await startGuestBrowserProxy({
    signal: controller.signal,
    deadline: Date.now() + 5_000,
  });
  try {
    const endpoint = new URL(proxy.server);
    const client = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
    sockets.add(client);
    const chunks: Buffer[] = [];
    const ended = new Promise<void>((resolve, reject) => {
      client.on("data", (chunk: Buffer) => chunks.push(chunk));
      client.once("end", resolve);
      client.once("error", reject);
    });
    client.write(
      "GET http://public.test/cities?city=Seattle HTTP/1.1\r\nHost: ignored.test\r\nProxy-Authorization: secret\r\n\r\n",
    );
    await ended;
    client.destroy();
    assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1.1 403 Forbidden/);
    assert.match(Buffer.concat(chunks).toString(), /\r\n\r\ndenied$/);
    const sent = Buffer.concat(uploads).toString();
    assert.match(sent, /^GET \/cities\?city=Seattle HTTP\/1.1\r\n/);
    assert.match(sent, /Host: public.test\r\n/);
    assert.doesNotMatch(sent, /secret|ignored.test/);
    assert.deepEqual(destinations, [{ hostname: "public.test", port: 80 }]);
    assert.deepEqual(proxy.outcomes, [{ status: "complete", reason: "complete" }]);
  } finally {
    await proxy.close();
  }
});

void test("CONNECT waits for opened and tunnels opaque bytes within the same job stream", async () => {
  scenario = "connect";
  uploads.length = 0;
  destinations.length = 0;
  const proxy = await startGuestBrowserProxy({
    signal: new AbortController().signal,
    deadline: Date.now() + 5_000,
  });

  try {
    const endpoint = new URL(proxy.server);
    const client = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
    sockets.add(client);
    const payload = Buffer.from(randomUUID().repeat(140));
    const received = Promise.withResolvers<void>();
    let bytes = Buffer.alloc(0);
    let handshake = false;
    client.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (!handshake && bytes.includes(Buffer.from("\r\n\r\n"))) {
        assert.equal(bytes.toString(), "HTTP/1.1 200 Connection Established\r\n\r\n");
        handshake = true;
        bytes = Buffer.alloc(0);
        client.write(payload);
      } else if (handshake && bytes.length === payload.length) {
        assert.deepEqual(bytes, payload);
        received.resolve();
      }
    });
    client.once("error", received.reject);
    client.write("CONNECT public.test:443 HTTP/1.1\r\nHost: public.test:443\r\n\r\n");
    await received.promise;
    client.end();
    await new Promise<void>((resolve) => {
      client.once("close", resolve);
    });
    assert.deepEqual(destinations, [{ hostname: "public.test", port: 443 }]);
    assert.deepEqual(Buffer.concat(uploads), payload);
  } finally {
    await proxy.close();
  }
});

void test("stop closes the private adapter and its active browser socket", async () => {
  scenario = "connect";
  const controller = new AbortController();
  const proxy = await startGuestBrowserProxy({
    signal: controller.signal,
    deadline: Date.now() + 5_000,
  });
  const endpoint = new URL(proxy.server);
  const client = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
  sockets.add(client);
  const opened = Promise.withResolvers<void>();
  client.once("data", () => opened.resolve());
  client.once("error", opened.reject);
  const closed = new Promise<void>((resolve) => {
    client.once("close", resolve);
  });
  client.write("CONNECT public.test:443 HTTP/1.1\r\n\r\n");
  await opened.promise;
  controller.abort();
  await proxy.close();
  await closed;
  const refused = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
  sockets.add(refused);
  await new Promise<void>((resolve, reject) => {
    refused.once("error", () => resolve());
    refused.once("connect", () =>
      reject(new Error("The stopped adapter still accepts connections.")),
    );
  });
  refused.destroy();
});

void test("32 browser streams share one 64 KiB download credit budget", async () => {
  scenario = "multi";
  destinations.length = 0;
  downloadCredit = 0;
  creditObserved = Promise.withResolvers<void>();
  const controller = new AbortController();
  const proxy = await startGuestBrowserProxy({
    signal: controller.signal,
    deadline: Date.now() + 5_000,
  });
  const endpoint = new URL(proxy.server);
  const clients: Socket[] = [];
  try {
    for (let index = 0; index < 32; index += 1) {
      const client = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
      sockets.add(client);
      clients.push(client);
      client.on("error", () => client.destroy());
      client.write(`CONNECT public${index}.test:443 HTTP/1.1\r\n\r\n`);
    }
    await creditObserved.promise;
    assert.equal(destinations.length, 32);
    assert.equal(downloadCredit, 65_536);
  } finally {
    controller.abort();
    for (const client of clients) {
      client.destroy();
    }
    await proxy.close();
  }
});
