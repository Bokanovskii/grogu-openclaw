import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { after, before, mock, test } from "node:test";
import { gzipSync } from "node:zlib";
import type { HostNetworkEvent, MemberNetworkAuthority } from "./contract.js";
import type { MemberNetworkJob } from "./policy.js";

let addresses = [{ address: "93.184.216.34", family: 4 }];
let lookup: (() => Promise<typeof addresses>) | undefined;
let pendingDns = 0;
let httpPort = 0;
let tcpPort = 0;
const requests: { method: string; body: string; headers: http.IncomingHttpHeaders }[] = [];
const dials: { host: string; port: number }[] = [];
let fixtureMode = "small";
let lastSocket: net.Socket | undefined;
let onRequest: (() => void) | undefined;
let onSocket: (() => void) | undefined;
const httpServer = http.createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
  }
  requests.push({ method: request.method ?? "", body, headers: request.headers });
  onRequest?.();
  if (fixtureMode === "hold") {
    return;
  }
  if (fixtureMode === "redirect") {
    response.writeHead(302, { location: "http://127.0.0.1/private" }).end();
  } else if (fixtureMode === "bomb") {
    response
      .writeHead(200, { "content-encoding": "gzip" })
      .end(gzipSync(Buffer.alloc(2 * 1024 * 1024 + 1, 65)));
  } else if (fixtureMode === "gzip") {
    response
      .writeHead(200, {
        "content-encoding": "gzip",
        "content-type": "text/plain",
        "set-cookie": "fixture=not-forwarded",
        "x-secret-header": "not-forwarded",
      })
      .end(gzipSync("decoded synthetic response"));
  } else if (fixtureMode === "large") {
    response.end(Buffer.alloc(2 * 1024 * 1024, 65));
  } else if (fixtureMode === "headers") {
    response.writeHead(200, { "x-large": "a".repeat(9000) }).end();
  } else if (fixtureMode === "many-headers") {
    response
      .writeHead(
        200,
        Object.fromEntries(
          Array.from({ length: 65 }, (_unused, index) => [`x-field-${index}`, "v"]),
        ),
      )
      .end();
  } else if (fixtureMode === "information") {
    for (let index = 0; index < 5; index++) {
      response.writeProcessing();
    }
    response.end();
  } else if (fixtureMode === "bad-status") {
    response.writeHead(700).end();
  } else if (fixtureMode === "stacked") {
    response.writeHead(200, { "content-encoding": "gzip, br" }).end("not decoded");
  } else if (fixtureMode === "http-error") {
    response.writeHead(429).end("retry later");
  } else {
    response.end("synthetic response");
  }
});
const tcpServer = net.createServer({ allowHalfOpen: true }, (socket) => {
  lastSocket = socket;
  onSocket?.();
  socket.on("data", (chunk) => socket.write(chunk));
  socket.on("end", () => socket.end());
  socket.on("error", () => socket.destroy());
});

// Adapt only the physical dial to owned loopback fixtures. The production DNS,
// public/private classifier, pinning, URL policy, streams and budgets still run.
const fixtureRequest = (options: http.RequestOptions) => {
  assert.ok(addresses.some((entry) => entry.address === options.host));
  dials.push({ host: String(options.host), port: Number(options.port) });
  return http.request({ ...options, host: "127.0.0.1", port: httpPort });
};
mock.module("node:dns/promises", {
  namedExports: {
    ...dns,
    Resolver: class {
      cancellations = new Set<(error: Error) => void>();
      async query(family: number) {
        pendingDns++;
        try {
          return await new Promise<string[]>((resolve, reject) => {
            this.cancellations.add(reject);
            void (lookup ? lookup() : Promise.resolve(addresses)).then((answer) => {
              this.cancellations.delete(reject);
              resolve(
                answer.filter((entry) => entry.family === family).map((entry) => entry.address),
              );
            }, reject);
          });
        } finally {
          pendingDns--;
        }
      }
      resolve4() {
        return this.query(4);
      }
      resolve6() {
        return this.query(6);
      }
      cancel() {
        for (const reject of this.cancellations) {
          reject(new Error("Synthetic resolver cancellation"));
        }
        this.cancellations.clear();
      }
    },
  },
});
mock.module("node:http", { defaultExport: { ...http, request: fixtureRequest } });
mock.module("node:https", { defaultExport: { ...https, request: fixtureRequest } });
mock.module("node:net", {
  defaultExport: {
    ...net,
    connect(options: net.NetConnectOpts & { host: string; port: number }) {
      assert.ok(addresses.some((entry) => entry.address === options.host));
      dials.push({ host: options.host, port: options.port });
      return net.connect({ ...options, host: "127.0.0.1", port: tcpPort });
    },
  },
});
const { createMemberNetworkPolicy } = await import("./policy.js");
const { createMemberNetworkChannel } = await import("./channel.js");
const { networkLimits } = await import("./contract.js");
const liveJobs: MemberNetworkJob[] = [];

before(async () => {
  await Promise.all(
    [httpServer, tcpServer].map(
      (server) =>
        new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", resolve);
        }),
    ),
  );
  const web = httpServer.address();
  const tcp = tcpServer.address();
  assert.ok(web && typeof web !== "string" && tcp && typeof tcp !== "string");
  httpPort = web.port;
  tcpPort = tcp.port;
});
after(async () => {
  await Promise.all(liveJobs.map((job) => job.revoke("job_complete")));
  httpServer.closeAllConnections();
  lastSocket?.destroy();
  await Promise.all(
    [httpServer, tcpServer].map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  mock.restoreAll();
});

function reset(mode = "small") {
  addresses = [{ address: "93.184.216.34", family: 4 }];
  lookup = undefined;
  fixtureMode = mode;
  requests.length = 0;
  dials.length = 0;
  onRequest = undefined;
  onSocket = undefined;
}

function session(
  policy = createMemberNetworkPolicy([{ id: "fixture", url: "http://public.test/value" }]),
) {
  const lifecycle = new AbortController();
  const transport = new AbortController();
  const events: HostNetworkEvent[] = [];
  let current = true;
  let wake: (() => void) | undefined;
  let autoCredit = true;
  let bytes = 0;
  let byteTarget = 0;
  let byteWake: (() => void) | undefined;
  const authority: MemberNetworkAuthority = {
    isCurrent: () => current,
    signal: lifecycle.signal,
    expiresAt: Date.now() + 60_000,
  };
  const job = policy.openJob(authority, {
    signal: transport.signal,
    pendingDataBytes: () => 0,
    async send(event, signal, admitted) {
      signal.throwIfAborted();
      admitted();
      events.push(event);
      if (event.type === "data") {
        bytes += Buffer.from(event.base64, "base64").length;
        if (bytes >= byteTarget) {
          byteWake?.();
        }
        if (autoCredit) {
          await job.receive({
            type: "credit",
            streamId: event.streamId,
            bytes: Buffer.from(event.base64, "base64").length,
          });
        }
      }
      wake?.();
    },
  });
  liveJobs.push(job);
  const wait = async (predicate: (event: HostNetworkEvent) => boolean) => {
    while (!events.some(predicate)) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    wake = undefined;
    const found = events.find(predicate);
    assert.ok(found);
    return found;
  };
  const openFetch = async (credit = networkLimits.creditBytes) => {
    const streamId = randomUUID();
    await job.receive({ type: "open.fetch", streamId, recipeId: "fixture", method: "GET" });
    await job.receive({ type: "credit", streamId, bytes: credit });
    return streamId;
  };
  return {
    job,
    policy,
    events,
    wait,
    openFetch,
    lifecycle,
    transport,
    authority,
    loseAuthority() {
      current = false;
    },
    pauseCredit() {
      autoCredit = false;
    },
    bytes: () => bytes,
    async waitForBytes(target: number) {
      if (bytes < target) {
        byteTarget = target;
        await new Promise<void>((resolve) => {
          byteWake = resolve;
        });
        byteWake = undefined;
      }
    },
  };
}

void test("default recipes and missing job authority fail closed without a dial", async () => {
  reset();
  const policy = createMemberNetworkPolicy();
  const fixture = session(policy);
  await fixture.job.receive({
    type: "open.fetch",
    streamId: randomUUID(),
    recipeId: "unapproved",
    method: "GET",
  });
  await fixture.job.settled();
  assert.ok(
    fixture.events.some((event) => event.type === "outcome" && event.reason === "recipe_unknown"),
  );
  assert.equal(dials.length, 0);
  fixture.loseAuthority();
  assert.throws(
    () =>
      policy.openJob(fixture.authority, {
        signal: new AbortController().signal,
        pendingDataBytes: () => 0,
        send: async () => {},
      }),
    /grant_inactive/,
  );
  let fail = false;
  const failure = new Error("Synthetic authority failure");
  const broken = policy.openJob(
    {
      signal: new AbortController().signal,
      expiresAt: Date.now() + 60_000,
      isCurrent() {
        if (fail) {
          throw failure;
        }
        return true;
      },
    },
    {
      signal: new AbortController().signal,
      pendingDataBytes: () => 0,
      async send(_event, _signal, admitted) {
        admitted();
      },
    },
  );
  fail = true;
  await assert.rejects(
    broken.receive({
      type: "open.fetch",
      streamId: randomUUID(),
      recipeId: "fixture",
      method: "GET",
    }),
    (error) => error === failure,
  );
  assert.equal(broken.signal.aborted, true);
  await assert.rejects(broken.settled(), (error) => error === failure);
  assert.equal(dials.length, 0);
  for (const url of [
    "http://user:password@public.test/",
    "file:///tmp/value",
    "http://public.test:22/",
    `http://public.test/${"a".repeat(2048)}`,
    `http://public.test/${"\u00e9".repeat(1000)}`,
    "http://public.test/#fragment",
  ]) {
    assert.throws(() => createMemberNetworkPolicy([{ id: "bad", url }]));
  }
});

void test("recipe opens reject URL, headers, credentials, bodies and non-read methods", async () => {
  reset();
  for (const extra of [
    { url: "http://public.test/" },
    { headers: { cookie: "test" } },
    { body: "payload" },
    { credentials: "include" },
    { method: "POST" },
  ]) {
    const fixture = session();
    const result = await fixture.job.receive({
      type: "open.fetch",
      streamId: randomUUID(),
      recipeId: "fixture",
      method: "GET",
      ...extra,
    });
    assert.deepEqual(result, { accepted: false, reason: "invalid_request" });
    assert.equal(fixture.events.at(-1)?.type, "revoked");
  }
  assert.equal(requests.length, 0);
  assert.equal(dials.length, 0);
});

void test("public/private mixed DNS, IPv6, mapped and special destinations never dial", async () => {
  reset();
  for (const answer of [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "10.0.0.1", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "::1", family: 6 }],
    [{ address: "fc00::1", family: 6 }],
    [{ address: "::ffff:127.0.0.1", family: 6 }],
    [{ address: "2001:db8::1", family: 6 }],
    [{ address: "198.18.0.1", family: 4 }],
    [
      { address: "93.184.216.34", family: 4 },
      { address: "::ffff:10.0.0.1", family: 6 },
    ],
  ]) {
    addresses = answer;
    const fixture = session();
    await fixture.job.receive({
      type: "open.fetch",
      streamId: randomUUID(),
      recipeId: "fixture",
      method: "GET",
    });
    await fixture.job.settled();
    assert.ok(
      fixture.events.some(
        (event) => event.type === "outcome" && event.reason === "destination_blocked",
      ),
      JSON.stringify(answer),
    );
  }
  assert.equal(dials.length, 0);
});

void test("fetch pins the dial, streams decoded bytes, strips cookies and reports HTTP failures", async () => {
  reset("gzip");
  const fixture = session();
  const id = await fixture.openFetch();
  await fixture.job.settled();
  assert.equal(
    Buffer.concat(
      fixture.events.flatMap((event) =>
        event.type === "data" ? [Buffer.from(event.base64, "base64")] : [],
      ),
    ).toString(),
    "decoded synthetic response",
  );
  assert.deepEqual(
    fixture.events.find((event) => event.type === "opened"),
    {
      type: "opened",
      streamId: id,
      kind: "fetch",
      httpStatus: 200,
      headers: { contentType: "text/plain" },
    },
  );
  assert.equal(requests[0]?.method, "GET");
  assert.equal(requests[0]?.body, "");
  assert.equal(requests[0]?.headers.host, "public.test");
  assert.equal(requests[0]?.headers.cookie, undefined);
  assert.deepEqual(dials, [{ host: "93.184.216.34", port: 80 }]);
  addresses = [{ address: "2606:4700:4700::1111", family: 6 }];
  const ipv6 = session();
  await ipv6.openFetch();
  await ipv6.job.settled();
  assert.deepEqual(dials.at(-1), { host: "2606:4700:4700::1111", port: 80 });
  fixtureMode = "http-error";
  const failure = session();
  await failure.openFetch();
  await failure.job.settled();
  assert.ok(
    failure.events.some((event) => event.type === "outcome" && event.status === "http_error"),
  );
  fixtureMode = "gzip";
  const head = session();
  await head.job.receive({
    type: "open.fetch",
    streamId: randomUUID(),
    recipeId: "fixture",
    method: "HEAD",
  });
  await head.job.settled();
  assert.ok(head.events.some((event) => event.type === "outcome" && event.status === "complete"));
  assert.equal(head.bytes(), 0);
});

void test("redirects, malformed replies, header limits and decoded bombs stop at the boundary", async (t) => {
  for (const [mode, reason] of [
    ["redirect", "redirect_blocked"],
    ["headers", "budget_exceeded"],
    ["many-headers", "budget_exceeded"],
    ["information", "budget_exceeded"],
    ["bad-status", "upstream_failed"],
    ["stacked", "invalid_request"],
    ["bomb", "budget_exceeded"],
  ] as const) {
    await t.test(mode, async () => {
      reset(mode);
      const fixture = session();
      await fixture.openFetch();
      await fixture.job.settled();
      assert.ok(
        fixture.events.some((event) => event.type === "outcome" && event.reason === reason),
        mode,
      );
      assert.ok(fixture.bytes() <= networkLimits.responseBytes);
      assert.equal(dials.length, 1);
      assert.equal(requests.length, 1);
    });
  }
});

void test("fetch attempt, job byte and inflight budgets remain shared across streams and jobs", async () => {
  reset("large");
  const fixture = session();
  for (let attempt = 0; attempt < 6; attempt++) {
    await fixture.openFetch();
    await fixture.job.settled();
  }
  assert.equal(fixture.bytes(), networkLimits.jobFetchBytes);
  assert.ok(
    fixture.events.some((event) => event.type === "outcome" && event.reason === "budget_exceeded"),
  );
  reset();
  const attempts = session(createMemberNetworkPolicy());
  for (let index = 0; index < 21; index++) {
    await attempts.job.receive({
      type: "open.fetch",
      streamId: randomUUID(),
      recipeId: "unknown",
      method: "GET",
    });
    await attempts.job.settled();
  }
  assert.ok(
    attempts.events.some((event) => event.type === "outcome" && event.reason === "budget_exceeded"),
  );
  assert.equal(dials.length, 0);
  reset("hold");
  const policy = createMemberNetworkPolicy([{ id: "fixture", url: "http://public.test/" }]);
  const first = session(policy);
  const second = session(policy);
  const third = session(policy);
  for (const active of [first, second]) {
    await active.openFetch(networkLimits.creditBytes / 2);
    await active.openFetch(networkLimits.creditBytes / 2);
  }
  const denied = randomUUID();
  await third.job.receive({
    type: "open.fetch",
    streamId: denied,
    recipeId: "fixture",
    method: "GET",
  });
  await third.job.settled();
  assert.ok(
    third.events.some((event) => event.type === "outcome" && event.reason === "budget_exceeded"),
  );
  await first.job.receive({
    type: "open.fetch",
    streamId: randomUUID(),
    recipeId: "fixture",
    method: "GET",
  });
  assert.ok(
    first.events.some((event) => event.type === "outcome" && event.reason === "budget_exceeded"),
  );
  await Promise.all([first, second, third].map((active) => active.job.revoke("job_complete")));
});

void test("aggregate credit rejects a second stream's over-reservation", async () => {
  reset("hold");
  const fixture = session();
  await fixture.openFetch(networkLimits.creditBytes / 2);
  const second = await fixture.openFetch(networkLimits.creditBytes / 2);
  assert.equal(fixture.job.signal.aborted, false);
  assert.deepEqual(await fixture.job.receive({ type: "credit", streamId: second, bytes: 1 }), {
    accepted: false,
    reason: "stream_protocol",
  });
  await fixture.job.settled();
});

void test("all 32 browser connections share the aggregate duplex credit window", async () => {
  reset();
  const fixture = session();
  fixture.job.grantBrowser();
  const streams: string[] = [];
  for (let index = 0; index < 32; index++) {
    const id = randomUUID();
    streams.push(id);
    await fixture.job.receive({
      type: "open.browser",
      streamId: id,
      hostname: "public.test",
      port: 80,
    });
    const issued = await fixture.wait((event) => event.type === "credit" && event.streamId === id);
    assert.equal(issued.type === "credit" && issued.bytes, 2048);
    assert.equal(
      (await fixture.job.receive({ type: "credit", streamId: id, bytes: 2048 })).accepted,
      true,
    );
  }
  assert.equal(dials.length, 32);
  assert.equal(
    fixture.events.reduce((total, event) => total + (event.type === "credit" ? event.bytes : 0), 0),
    65536,
  );
  for (const id of [streams[0], streams[31]]) {
    assert.ok(id);
    const previous = fixture.bytes();
    assert.equal(
      (await fixture.job.receive({ type: "data", streamId: id, base64: "YQ==" })).accepted,
      true,
    );
    await fixture.waitForBytes(previous + 1);
  }
  assert.equal(fixture.job.signal.aborted, false);
  await fixture.job.revoke("job_complete");
  await fixture.job.settled();
});

void test("public browser requires a separate grant, rechecks DNS and carries bounded opaque bytes", async () => {
  reset();
  const fixture = session();
  await fixture.job.receive({
    type: "open.browser",
    streamId: randomUUID(),
    hostname: "public.test",
    port: 443,
  });
  await fixture.job.settled();
  assert.equal(dials.length, 0);
  fixture.job.grantBrowser();
  const id = randomUUID();
  await fixture.job.receive({
    type: "open.browser",
    streamId: id,
    hostname: "public.test",
    port: 443,
  });
  await fixture.wait((event) => event.type === "credit" && event.streamId === id);
  await fixture.job.receive({ type: "credit", streamId: id, bytes: networkLimits.creditBytes });
  const payload = Buffer.from("POST /opaque HTTP/1.1\r\n\r\npayload");
  await fixture.job.receive({ type: "data", streamId: id, base64: payload.toString("base64") });
  await fixture.wait((event) => event.type === "data" && event.streamId === id);
  assert.equal(fixture.bytes(), payload.length);
  addresses = [{ address: "::ffff:127.0.0.1", family: 6 }];
  const rebound = randomUUID();
  await fixture.job.receive({
    type: "open.browser",
    streamId: rebound,
    hostname: "public.test",
    port: 443,
  });
  await fixture.wait((event) => event.type === "outcome" && event.streamId === rebound);
  assert.equal(dials.length, 1);
  await fixture.job.receive({ type: "end", streamId: id });
  await fixture.job.settled();
  assert.ok(
    fixture.events.some(
      (event) => event.type === "outcome" && event.streamId === id && event.status === "complete",
    ),
  );
});

void test("retired streams discard only already credited uploads and never reopen or regrant", async () => {
  reset();
  const fixture = session();
  fixture.job.grantBrowser();
  const id = randomUUID();
  await fixture.job.receive({
    type: "open.browser",
    streamId: id,
    hostname: "public.test",
    port: 80,
  });
  await fixture.wait((event) => event.type === "credit" && event.streamId === id);
  await fixture.job.receive({ type: "credit", streamId: id, bytes: 2048 });
  assert.ok(lastSocket);
  lastSocket.end("early response");
  await fixture.wait((event) => event.type === "outcome" && event.streamId === id);
  await fixture.job.settled();
  const delivered = fixture.events.length;
  for (const event of [
    { type: "credit", streamId: id, bytes: 65536 },
    { type: "end", streamId: id },
    { type: "cancel", streamId: id },
    { type: "data", streamId: id, base64: "YQ==" },
  ]) {
    assert.deepEqual(await fixture.job.receive(event), { accepted: true });
  }
  assert.equal(fixture.events.length, delivered);
  assert.equal(fixture.bytes(), Buffer.byteLength("early response"));
  assert.deepEqual(
    await fixture.job.receive({
      type: "data",
      streamId: id,
      base64: Buffer.alloc(2048).toString("base64"),
    }),
    { accepted: false, reason: "stream_protocol" },
  );
  const completed = session();
  const fetch = await completed.openFetch();
  await completed.job.settled();
  assert.deepEqual(await completed.job.receive({ type: "credit", streamId: fetch, bytes: 1 }), {
    accepted: true,
  });
  assert.deepEqual(
    await completed.job.receive({
      type: "open.fetch",
      streamId: fetch,
      recipeId: "fixture",
      method: "GET",
    }),
    { accepted: false, reason: "stream_protocol" },
  );
});

void test("browser connection and combined transfer budgets cannot be reset by a new stream", async () => {
  reset();
  addresses = [{ address: "127.0.0.1", family: 4 }];
  const connections = session();
  connections.job.grantBrowser();
  for (let index = 0; index < 33; index++) {
    await connections.job.receive({
      type: "open.browser",
      streamId: randomUUID(),
      hostname: "public.test",
      port: 80,
    });
    await connections.job.settled();
  }
  assert.ok(
    connections.events.some(
      (event) => event.type === "outcome" && event.reason === "budget_exceeded",
    ),
  );
  reset();
  const fixture = session();
  fixture.job.grantBrowser();
  const id = randomUUID();
  await fixture.job.receive({
    type: "open.browser",
    streamId: id,
    hostname: "public.test",
    port: 80,
  });
  await fixture.wait((event) => event.type === "credit" && event.streamId === id);
  await fixture.job.receive({ type: "credit", streamId: id, bytes: networkLimits.creditBytes });
  const uploadWindow = networkLimits.creditBytes / networkLimits.browserConnections;
  const payload = Buffer.alloc(uploadWindow, 65).toString("base64");
  for (let index = 0; index < networkLimits.browserBytes / 2 / uploadWindow; index++) {
    const previous = fixture.bytes();
    await fixture.job.receive({ type: "data", streamId: id, base64: payload });
    await fixture.waitForBytes(previous + uploadWindow);
  }
  assert.equal(fixture.bytes(), networkLimits.browserBytes / 2);
  await fixture.job.receive({ type: "data", streamId: id, base64: payload });
  await fixture.job.settled();
  assert.ok(
    fixture.events.some((event) => event.type === "outcome" && event.reason === "budget_exceeded"),
  );
  assert.deepEqual(
    await fixture.job.receive({ type: "data", streamId: id, base64: "YQ==" }),
    { accepted: false, reason: "stream_protocol" },
    "the budget-exhausting upload already consumed its issued credit",
  );
});

void test("credit abuse, unknown streams and noncanonical or oversized data revoke the channel", async () => {
  reset("hold");
  for (const abuse of [
    { type: "credit", bytes: 65537 },
    { type: "data", base64: "YQ" },
    { type: "data", base64: Buffer.alloc(32769).toString("base64") },
    { type: "data", base64: "YQ==" },
    { type: "credit", bytes: 65536 },
  ]) {
    const fixture = session();
    const id = await fixture.openFetch();
    const result = await fixture.job.receive({ ...abuse, streamId: id });
    assert.equal(result.accepted, false);
    assert.equal(fixture.events.at(-1)?.type, "revoked");
  }
  const unknown = session();
  assert.equal(
    (await unknown.job.receive({ type: "end", streamId: randomUUID() })).accepted,
    false,
  );
});

void test("browser target syntax and non-web ports cannot use the explicit grant", async () => {
  reset();
  for (const target of [
    { hostname: "user:password@public.test", port: 443 },
    { hostname: "http://public.test/", port: 80 },
    { hostname: "public.test", port: 22 },
    { hostname: "localhost", port: 443 },
  ]) {
    const fixture = session();
    fixture.job.grantBrowser();
    const result = await fixture.job.receive({
      type: "open.browser",
      streamId: randomUUID(),
      ...target,
    });
    await fixture.job.settled();
    assert.ok(
      !result.accepted ||
        fixture.events.some(
          (event) => event.type === "outcome" && event.status === "policy_denied",
        ),
    );
  }
  assert.equal(dials.length, 0);
});

void test("cancellation while response headers await transport closes the response safely", async () => {
  reset("large");
  const controller = new AbortController();
  let opened: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const job = createMemberNetworkPolicy([{ id: "fixture", url: "http://public.test/" }]).openJob(
    {
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted,
      expiresAt: Date.now() + 60_000,
    },
    {
      signal: new AbortController().signal,
      pendingDataBytes: () => 0,
      async send(event, signal, admitted) {
        admitted();
        if (event.type === "opened") {
          opened?.();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
      },
    },
  );
  liveJobs.push(job);
  await job.receive({
    type: "open.fetch",
    streamId: randomUUID(),
    recipeId: "fixture",
    method: "GET",
  });
  await ready;
  await job.revoke("job_complete");
  await job.settled();
  assert.equal(job.signal.aborted, true);
});

void test("native queue preserves complete bodies but purges cancelled stream data", async () => {
  reset("gzip");
  const captures: HostNetworkEvent[][] = [];
  const lifecycle = new AbortController();
  const id = randomUUID();
  const partial = randomUUID();
  let mode = "complete";
  const channel = createMemberNetworkChannel(
    createMemberNetworkPolicy([{ id: "fixture", url: "http://public.test/" }]),
    { isCurrent: () => true, signal: lifecycle.signal, expiresAt: Date.now() + 60_000 },
    { workspaceId: randomUUID(), jobId: randomUUID(), channelId: randomUUID() },
    {
      signal: new AbortController().signal,
      async exchange(request) {
        const { maxMessages: _max, messages, ...binding } = request;
        captures.push(messages);
        if (captures.length === 1) {
          return {
            ...binding,
            messages: [
              { type: "open.fetch", streamId: id, recipeId: "fixture", method: "GET" },
              { type: "credit", streamId: id, bytes: 65536 },
            ],
          };
        }
        const credit =
          mode === "partial"
            ? messages.reduce(
                (bytes, event) =>
                  bytes + (event.type === "data" ? Buffer.from(event.base64, "base64").length : 0),
                0,
              )
            : 0;
        return {
          ...binding,
          messages: credit ? [{ type: "credit", streamId: partial, bytes: credit }] : [],
        };
      },
    },
  );
  liveJobs.push(channel.job);
  await channel.exchange();
  await channel.job.settled();
  await channel.exchange();
  assert.equal(
    Buffer.concat(
      (captures[1] ?? []).flatMap((event) =>
        event.type === "data" ? [Buffer.from(event.base64, "base64")] : [],
      ),
    ).toString(),
    "decoded synthetic response",
  );
  fixtureMode = "large";
  mode = "partial";
  await channel.job.receive({
    type: "open.fetch",
    streamId: partial,
    recipeId: "fixture",
    method: "GET",
  });
  await channel.job.receive({ type: "credit", streamId: partial, bytes: 65536 });
  await channel.waitForOutgoing();
  await channel.exchange();
  await channel.waitForOutgoing();
  await channel.job.receive({ type: "cancel", streamId: partial });
  await channel.job.settled();
  mode = "cancelled";
  await channel.exchange();
  assert.ok(
    captures.at(-1)?.some((event) => event.type === "outcome" && event.status === "cancelled"),
  );
  assert.ok(captures.at(-1)?.every((event) => event.type !== "data"));
  await channel.close("job_complete");
});

void test("revocation and authority loss cancel DNS, pending fetches, sockets and buffered results", async (t) => {
  reset();
  let resolveDns: ((value: typeof addresses) => void) | undefined;
  const response = new Promise<typeof addresses>((resolve) => {
    resolveDns = resolve;
  });
  lookup = () => response;
  const fixture = session();
  await fixture.openFetch();
  fixture.loseAuthority();
  resolveDns?.(addresses);
  await fixture.job.settled();
  assert.equal(dials.length, 0);
  assert.ok(fixture.events.some((event) => event.type === "revoked"));
  reset("hold");
  const pending = session();
  const requested = new Promise<void>((resolve) => {
    onRequest = resolve;
  });
  await pending.openFetch();
  await requested;
  pending.lifecycle.abort();
  await pending.job.settled();
  assert.ok(pending.events.some((event) => event.type === "revoked"));
  reset();
  const browser = session();
  browser.job.grantBrowser();
  const connected = new Promise<void>((resolve) => {
    onSocket = resolve;
  });
  await browser.job.receive({
    type: "open.browser",
    streamId: randomUUID(),
    hostname: "public.test",
    port: 443,
  });
  await connected;
  await browser.job.revoke("member_removed");
  await browser.job.settled();
  assert.equal(browser.events.at(-1)?.type, "revoked");
  t.after(() => lastSocket?.destroy());
});

void test("whole-request deadlines include DNS and blocked consumers; expiry and restart retain no grants", async (t) => {
  reset();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  lookup = () => new Promise(() => {});
  const fixture = session();
  await fixture.openFetch();
  t.mock.timers.tick(10_001);
  await fixture.job.settled();
  assert.ok(
    fixture.events.some((event) => event.type === "outcome" && event.reason === "deadline"),
  );
  assert.equal(dials.length, 0);
  assert.equal(pendingDns, 0);
  lookup = undefined;
  fixtureMode = "large";
  const blocked = session();
  blocked.pauseCredit();
  await blocked.openFetch();
  await blocked.wait((event) => event.type === "data");
  t.mock.timers.tick(10_001);
  await blocked.job.settled();
  assert.ok(
    blocked.events.some((event) => event.type === "outcome" && event.reason === "deadline"),
  );
  const expiry = session();
  t.mock.timers.tick(60_001);
  await expiry.job.settled();
  assert.ok(expiry.events.some((event) => event.type === "revoked" && event.reason === "expired"));
  const restart = session();
  restart.job.grantBrowser();
  await restart.policy.restart();
  assert.throws(() => restart.job.grantBrowser(), /grant_inactive/);
  assert.throws(
    () =>
      restart.policy.openJob(restart.authority, {
        signal: new AbortController().signal,
        pendingDataBytes: () => 0,
        send: async () => {},
      }),
    /grant_inactive/,
  );
});
