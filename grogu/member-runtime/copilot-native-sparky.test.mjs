import assert from "node:assert/strict";
import test from "node:test";
import { openNativeSparkyEndpoint } from "./copilot-native-sparky.mjs";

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
