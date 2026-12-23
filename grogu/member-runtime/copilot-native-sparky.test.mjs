import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { openNativeSparkyEndpoint, sparkyMaxRequestBytes } from "./copilot-native-sparky.mjs";

for (const phase of ["end", "disconnect"]) {
  test(`closed SDK requests release the Sparky queue on ${phase}`, { timeout: 2000 }, async (t) => {
    const lifetime = new AbortController();
    const turn = { id: "turn", sparkyRelayStopped: new AbortController() };
    const opened = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const next = Promise.withResolvers();
    let active;
    const endpoint = await openNativeSparkyEndpoint({
      getTurn: () => turn,
      signal: lifetime.signal,
      publish(frame) {
        if (frame.type === "sparkyCancel") {
          cancelled.resolve(frame);
        } else if (frame.last && !active) {
          active = frame;
          opened.resolve(frame);
        } else if (frame.last) {
          next.resolve(frame);
        }
      },
    });
    t.after(async () => {
      lifetime.abort();
      await endpoint.close();
    });
    const post = (signal) =>
      fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${endpoint.key}` },
        body: "{}",
        signal,
      });
    const local = new AbortController();
    const abandoned = assert.rejects(post(local.signal), { name: "AbortError" });
    const { turnId, requestId } = await opened.promise;
    local.abort();
    await abandoned;
    const following = post(lifetime.signal);
    void following.catch(() => {});
    assert.deepEqual(await cancelled.promise, { type: "sparkyCancel", turnId, requestId });
    await endpoint.accept({ turnId, requestId, phase });
    assert.equal(turn.sparkyRelayStopped.signal.aborted, false);
    const queued = await next.promise;
    assert.notEqual(queued.requestId, requestId);
    await endpoint.accept({
      turnId,
      requestId: queued.requestId,
      phase: "status",
      status: 200,
      contentType: "application/json",
    });
    await endpoint.accept({ turnId, requestId: queued.requestId, phase: "end" });
    assert.equal((await following).status, 200);
    await endpoint.waitForEnd(turnId);
  });
}

test(
  "overlapping SDK uploads drain behind an active Sparky exchange and publish in arrival order",
  { timeout: 5000 },
  async (t) => {
    const lifetime = new AbortController();
    const published = [];
    let notify;
    const turn = { id: "turn-1" };
    const endpoint = await openNativeSparkyEndpoint({
      getTurn: () => turn,
      signal: lifetime.signal,
      async publish(frame) {
        if (frame.last) {
          published.push(frame);
          notify?.();
        }
      },
    });

    t.after(async () => {
      lifetime.abort();
      await endpoint.close();
    });
    const nextPublished = (count) =>
      published.length >= count
        ? Promise.resolve()
        : new Promise((resolve) => {
            notify = () => published.length >= count && resolve();
          });
    const post = (content) =>
      fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${endpoint.key}`, "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content }] }),
      });
    const firstWaiterArrived = Promise.withResolvers();
    const secondWaiterRead = Promise.withResolvers();
    const incoming = channel("http.server.request.start");
    const watch = ({ request }) => {
      if (request.headers.authorization === `Bearer ${endpoint.key}`) {
        if (request.headers["x-fixture"] === "partial") {
          firstWaiterArrived.resolve();
        } else {
          request.once("end", secondWaiterRead.resolve);
        }
      }
    };
    const respond = async ({ turnId, requestId }, text) => {
      await endpoint.accept({
        turnId,
        requestId,
        phase: "status",
        status: 200,
        contentType: "application/json",
      });
      await endpoint.accept({
        turnId,
        requestId,
        phase: "data",
        data: Buffer.from(text).toString("base64"),
      });
      await endpoint.accept({ turnId, requestId, phase: "end" });
    };

    // Hold a fake provider open with no response headers while two uploads arrive.
    const turnRequest = post("turn");
    await nextPublished(1);
    incoming.subscribe(watch);
    t.after(() => incoming.unsubscribe(watch));
    const partial = httpRequest(`${endpoint.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${endpoint.key}`,
        "content-length": 2,
        "x-fixture": "partial",
      },
    });
    const firstWaiter = new Promise((resolve, reject) => {
      partial
        .on("response", (response) => response.resume().once("end", resolve))
        .on("error", reject);
    });
    t.after(() => partial.destroy());
    void firstWaiter.catch(() => {});
    partial.write("{");
    await firstWaiterArrived.promise;
    const secondWaiter = post("x".repeat(480_000));
    void secondWaiter.catch(() => {});
    await secondWaiterRead.promise;
    assert.equal(published.length, 1);

    let turnEnded = false;
    const turnEnd = endpoint.waitForEnd("turn-1", { settle: true }).then(() => {
      turnEnded = true;
    });
    const lateSummary = post("late summary after the answer");
    await respond(published[0], "first");
    assert.equal(await (await turnRequest).text(), "first");
    partial.end("}");
    await nextPublished(2);
    assert.equal(Buffer.from(published[1].data, "base64").toString(), "{}");
    assert.equal(turnEnded, false);
    await respond(published[1], "second");
    await firstWaiter;
    await nextPublished(3);
    await respond(published[2], "third");
    assert.equal(await (await secondWaiter).text(), "third");
    const lateDisposition = await Promise.race([
      lateSummary.then((response) => response.status),
      nextPublished(4).then(() => "relayed"),
    ]);
    assert.equal(lateDisposition, 403);
    await turnEnd;
  },
);

test(
  "Sparky refuses excess uploads and releases a buffered queue slot on disconnect",
  { timeout: 5000 },
  async (t) => {
    const lifetime = new AbortController();
    const turn = { id: "turn" };
    const published = [];
    const receipts = [];
    const endpoint = await openNativeSparkyEndpoint({
      getTurn: () => turn,
      signal: lifetime.signal,
      publish: (frame) => published.push(frame),
      onRequestClose: (turnId, receipt) => receipts.push({ turnId, receipt }),
    });
    t.after(() => endpoint.close());
    const incoming = channel("http.server.request.start");
    const observations = new Map();
    const watch = ({ request, response }) => {
      const observed = observations.get(request.headers["x-fixture"]);
      if (observed) {
        observed.arrived.resolve();
        request.once("end", observed.read.resolve);
        response.once("close", observed.closed.resolve);
        if (
          request.headers["x-fixture"] === "still-uploading" ||
          request.headers["x-fixture"] === "queued-1"
        ) {
          request.once("data", () => setImmediate(observed.partial.resolve));
        }
      }
    };
    incoming.subscribe(watch);
    t.after(() => incoming.unsubscribe(watch));
    const upload = (id, length = 2, key = endpoint.key) => {
      const observed = {
        arrived: Promise.withResolvers(),
        read: Promise.withResolvers(),
        closed: Promise.withResolvers(),
        partial: Promise.withResolvers(),
      };
      observations.set(id, observed);
      const client = httpRequest(`${endpoint.baseUrl}/chat/completions`, {
        agent: false,
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          ...(length !== null && { "content-length": length }),
          "x-fixture": id,
        },
      });
      t.after(() => client.destroy());
      const status = new Promise((resolve, reject) => {
        client.on("response", (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        client.on("error", reject);
      });
      void status.catch(() => {});
      client.flushHeaders();
      return { client, status, ...observed };
    };
    assert.equal(await upload("unauthorized", 2, "wrong-key").status, 403);
    assert.equal(await upload("oversize", sparkyMaxRequestBytes + 1).status, 413);
    const active = upload("still-uploading");
    active.client.write("{");
    await active.partial.promise;
    const chunked = upload("chunked-oversize", null);
    chunked.client.end(Buffer.alloc(sparkyMaxRequestBytes + 1));
    assert.equal(await chunked.status, 413);
    const queued = Array.from({ length: 8 }, (_, index) => upload(`queued-${index}`));
    await Promise.all(queued.map(({ arrived }) => arrived.promise));
    const cancelled = queued[0];
    cancelled.client.end("{}");
    await cancelled.read.promise;
    assert.equal(await upload("full").status, 503);
    cancelled.client.destroy();
    await cancelled.closed.promise;
    assert.partialDeepStrictEqual(receipts, [
      {
        turnId: turn.id,
        receipt: {
          stage: "queued",
          closer: "sdk_peer",
          bodyBytes: 2,
          declaredBytes: 2,
          connectionRequest: 1,
          activeCount: 1,
          queuedCount: 7,
        },
      },
    ]);
    const replacement = upload("replacement");
    replacement.client.end("{}");
    await replacement.read.promise;
    const partial = queued[1];
    partial.client.write("{");
    await partial.partial.promise;
    partial.client.destroy();
    await partial.closed.promise;
    assert.partialDeepStrictEqual(receipts[1], {
      turnId: turn.id,
      receipt: { stage: "reading_body", closer: "sdk_peer", bodyBytes: 1, activeCount: 1 },
    });
    lifetime.abort();
    await Promise.all([active, replacement, ...queued].map(({ closed }) => closed.promise));
    await endpoint.waitForEnd("turn");
    assert.deepEqual(published, []);
    assert.equal(receipts.length, 10);
    assert.partialDeepStrictEqual(receipts[2], {
      turnId: turn.id,
      receipt: {
        stage: "reading_body",
        closer: "guest",
        bodyBytes: 1,
        activeCount: 0,
        queuedCount: 7,
      },
    });
    assert.ok(receipts.slice(2).every(({ receipt }) => receipt.closer === "guest"));
  },
);

test("journal transport drops tool calls only on a length stop", async (t) => {
  const lifetime = new AbortController();
  const turn = { id: "turn" };
  let published;
  const endpoint = await openNativeSparkyEndpoint({
    getTurn: () => turn,
    continueFromJournal: () => true,
    signal: lifetime.signal,
    publish(frame) {
      if (frame.last) {
        published.resolve(frame);
      }
    },
  });
  t.after(() => endpoint.close());

  const event = (delta, finish_reason) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\r\n\r\n`;
  const tool = event({ tool_calls: [{ index: 0, id: "call" }] }, null);
  for (const [prefix, reason, expected, done = true] of [
    [event({ reasoning_content: "Still thinking." }, null), "length", "stop"],
    [event({ content: "A partial answer" }, null), "length", "length"],
    [tool, "length", "stop"],
    [tool, "tool_calls", "tool_calls"],
    [tool, "stop", "stop"],
    [tool, undefined, undefined],
    [tool, undefined, undefined, false],
  ]) {
    published = Promise.withResolvers();
    const response = fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint.key}` },
      body: "{}",
    });
    const { turnId, requestId } = await published.promise;
    const frame = { turnId, requestId };
    await endpoint.accept({
      ...frame,
      phase: "status",
      status: 200,
      contentType: "text/event-stream",
    });
    const finish = reason ? event({}, reason) : "";
    const split = reason ? finish.indexOf(reason) + 2 : 0;
    const marker = done ? "data: [DONE]\r\n\r\n" : "";
    for (const bytes of [prefix + finish.slice(0, split), finish.slice(split), marker]) {
      await endpoint.accept({
        ...frame,
        phase: "data",
        data: Buffer.from(bytes).toString("base64"),
      });
    }
    await endpoint.accept({ ...frame, phase: "end" });
    const body = await (await response).text();
    assert.deepEqual(
      body.split(/\r?\n/u).filter(Boolean),
      `${prefix === tool && reason === "length" ? "" : prefix}${expected ? event({}, expected) : ""}${marker}`
        .split(/\r?\n/u)
        .filter(Boolean),
    );
  }
});
