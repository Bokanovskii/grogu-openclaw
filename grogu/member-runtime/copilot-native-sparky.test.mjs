import assert from "node:assert/strict";
import test from "node:test";
import { openNativeSparkyEndpoint } from "./copilot-native-sparky.mjs";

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

test("overlapping SDK requests queue behind the active Sparky exchange and hold turn end", async (t) => {
  const lifetime = new AbortController();
  const published = [];
  let notify;
  const turn = { id: "turn-1" };
  const turnReads = [];
  const turnRead = (count) => {
    const read = Promise.withResolvers();
    turnReads.push({ count, read });
    return read.promise;
  };
  let reads = 0;
  const endpoint = await openNativeSparkyEndpoint({
    getTurn: () => {
      reads += 1;
      for (const { count, read } of turnReads) {
        if (reads === count) {
          read.resolve();
        }
      }
      return turn;
    },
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

  // The turn request has no response headers yet, as while Sparky reads a large prompt.
  const turnRequest = post("turn");
  await nextPublished(1);
  // The turn request read the turn on arrival and after its body; the third
  // read is the overlapping request reaching the endpoint.
  const arrived = turnRead(3);
  const compaction = post("compaction");
  await arrived;
  assert.equal(published.length, 1);

  let turnEnded = false;
  const turnEnd = endpoint.waitForEnd("turn-1").then(() => {
    turnEnded = true;
  });
  await respond(published[0], "first");
  assert.equal(await (await turnRequest).text(), "first");
  assert.equal(
    await Promise.race([
      compaction.then((response) => response.status),
      nextPublished(2).then(() => "published"),
    ]),
    "published",
  );
  assert.notEqual(published[1].requestId, published[0].requestId);
  // The host refuses turn completion while the queued exchange is in flight.
  assert.equal(turnEnded, false);
  await respond(published[1], "second");
  const response = await compaction;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "second");
  await turnEnd;
});

test("journal transport changes only the length stop of a reasoning-only stream", async (t) => {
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
  const length = event({}, "length");
  for (const [prefix, stops] of [
    [event({ reasoning_content: "Still thinking." }, null), true],
    [event({ content: "A partial answer" }, null), false],
    [event({ tool_calls: [{ index: 0, id: "call" }] }, null), false],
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
    const split = length.indexOf("length") + 2;
    for (const bytes of [
      prefix + length.slice(0, split),
      length.slice(split),
      "data: [DONE]\r\n\r\n",
    ]) {
      await endpoint.accept({
        ...frame,
        phase: "data",
        data: Buffer.from(bytes).toString("base64"),
      });
    }
    await endpoint.accept({ ...frame, phase: "end" });
    assert.equal(
      await (await response).text(),
      `${prefix}${stops ? event({}, "stop") : length}data: [DONE]\r\n\r\n`,
    );
  }
});
