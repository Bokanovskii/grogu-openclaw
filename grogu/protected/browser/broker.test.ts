import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import { after, test } from "node:test";
import { chromium } from "playwright-core";
import type { LookupFn } from "../../../src/infra/net/ssrf.js";
import { createTestPluginApi } from "../../../src/plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginToolFactory } from "../../../src/plugins/tool-types.js";
import {
  isAlcoveBrowserFollowLinkParameters,
  isAlcoveBrowserSnapshotParameters,
  type AlcoveBrowserBindings,
} from "../alcove-browser/contract.js";
import browserPlugin from "../alcove-browser/index.js";
import { createProtectedBrowserBroker } from "./broker.js";
import { redactSnapshot } from "./snapshot.js";

function createBrowserTools(bindings: AlcoveBrowserBindings) {
  let factory: OpenClawPluginToolFactory<2> | undefined;
  browserPlugin.register(
    createTestPluginApi({
      registerTool(tool) {
        if (typeof tool === "object" && "create" in tool) {
          factory = tool;
        }
      },
    }),
  );
  assert.ok(factory);
  const tools = factory.create({
    assertInvocationCurrent() {},
    toolRuntimeBindings: { "alcove-browser": bindings },
  });
  assert.ok(Array.isArray(tools));
  return tools;
}

void test("snapshot redaction removes typed field values but keeps structure", () => {
  const snapshot = [
    '- textbox "Password" [ref=e3]: hunter2',
    '- textbox "Say \\"hi\\"" [active] [ref=e4]: secret "quoted"',
    '- searchbox "Search" [ref=e5]: private query',
    '- combobox "Country" [ref=e6]: Iceland',
    '- spinbutton "Code" [ref=e7]: "123456"',
    '- textbox "Notes" [ref=e8]: |-',
    "    line one",
    "    line two",
    '- link "Home" [ref=e9]:',
    "  - /url: /home",
    '- textbox "Empty" [ref=e10]',
    '- heading "Welcome" [level=1] [ref=e11]',
  ].join("\n");
  const redacted = redactSnapshot(snapshot);
  for (const leaked of ["hunter2", "secret", "private query", "Iceland", "123456", "line one"]) {
    assert.doesNotMatch(redacted, new RegExp(leaked, "u"));
  }
  assert.match(redacted, /- textbox "Password" \[ref=e3\]: \[redacted\]/u);
  assert.match(redacted, /- textbox "Notes" \[ref=e8\]: \[redacted\]\n- link "Home"/u);
  assert.match(redacted, /\/url: \/home/u);
  assert.match(redacted, /- textbox "Empty" \[ref=e10\]\n/u);
  assert.match(redacted, /heading "Welcome"/u);
});

const executable = chromium.executablePath();
let defaultUserAgent: string | undefined;
void test(
  "real Chromium snapshots never return typed passwords or codes",
  { skip: existsSync(executable) ? false : "Chromium is not installed" },
  async () => {
    const browser = await chromium.launch({ headless: true });
    after(() => browser.close());
    const page = await browser.newPage();
    defaultUserAgent = await page.evaluate(() => navigator.userAgent);
    await page.setContent(`
      <label>Email <input type="email" value="member@example.test"></label>
      <label>Password <input type="password" value="synthetic-password"></label>
      <label>Code <input inputmode="numeric" value="246810"></label>
      <label>Notes <textarea>first private line
second private line</textarea></label>
      <a href="https://example.test/next">Next</a>`);
    const redacted = redactSnapshot(await page.ariaSnapshot({ mode: "ai" }));
    for (const leaked of ["member@example", "synthetic-password", "246810", "private line"]) {
      assert.doesNotMatch(redacted, new RegExp(leaked, "u"));
    }
    assert.match(redacted, /link "Next"/u);
  },
);

void test("broker refuses unsafe navigation before any browser starts", async () => {
  const broker = createProtectedBrowserBroker({
    lookupFn: (async () => [{ address: "10.1.2.3", family: 4 }]) as unknown as LookupFn,
    executablePath: "/nonexistent/alcove-chromium",
  });
  after(() => broker.shutdown());
  const controller = new AbortController();
  const session = broker.openSession({ signal: controller.signal });
  const cases: Array<[string, string]> = [
    ["file:///etc/passwd", "invalid"],
    ["javascript:alert(1)", "invalid"],
    ["https://user:pass@example.test/", "invalid"],
    ["https://example.test:8443/", "invalid"],
    ["http://127.0.0.1/", "blocked"],
    ["http://169.254.169.254/", "blocked"],
    ["https://rebinding.test/", "blocked"],
  ];
  for (const [url, status] of cases) {
    assert.equal((await session.bindings.open({ url })).status, status, url);
  }
  assert.equal((await session.bindings.snapshot()).status, "invalid");
  const snapshotTool = createBrowserTools(session.bindings).find(
    (tool) => tool.name === "browser_snapshot",
  );
  assert.ok(snapshotTool);
  assert.deepEqual((await snapshotTool.execute("no-arguments", undefined)).details, {
    status: "invalid",
    reason: "Open a page first.",
  });
  controller.abort();
  assert.equal(
    (await session.bindings.open({ url: "https://example.test/" })).status,
    "unavailable",
  );
  await session.close();
});

async function listenOnWebPort(handler: http.RequestListener) {
  const server = http.createServer(handler);
  // macOS lets unprivileged users bind low ports only on the wildcard address,
  // so drop every non-loopback peer before it can read the synthetic page.
  server.on("connection", (socket) => {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "")) {
      socket.destroy();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(80, () => resolve());
    });
    return server;
  } catch {
    return undefined;
  }
}

void test(
  "broker browses a synthetic site through the pinned egress proxy",
  { skip: existsSync(executable) ? false : "Chromium is not installed" },
  async (t) => {
    const userAgents: string[] = [];
    const delayedRequest = Promise.withResolvers<http.ServerResponse>();
    const cancelledRequest = Promise.withResolvers<http.ServerResponse>();
    const lateTrigger = Promise.withResolvers<http.ServerResponse>();
    const lateRequest = Promise.withResolvers<http.ServerResponse>();
    const site = await listenOnWebPort((request, response) => {
      const userAgent = request.headers["user-agent"] ?? "";
      userAgents.push(userAgent);
      if (userAgent.includes("HeadlessChrome/")) {
        response.writeHead(403, { "content-type": "text/html" });
        response.end("<h1>Headless browser refused</h1>");
        return;
      }
      if (request.url === "/delayed-data" || request.url === "/cancelled-data") {
        (request.url === "/delayed-data" ? delayedRequest : cancelledRequest).resolve(response);
        return;
      }
      if (request.url === "/late-trigger") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(": connected\n\n");
        lateTrigger.resolve(response);
        return;
      }
      if (request.url === "/late-data") {
        lateRequest.resolve(response);
        return;
      }
      if (request.url === "/redirect-denied" || request.url === "/redirect-private") {
        response.writeHead(302, {
          location: request.url === "/redirect-denied" ? "/403" : "http://10.9.9.9/",
        });
        response.end();
        return;
      }
      const status = /^\/(401|403|429|500)$/u.exec(request.url ?? "")?.[1];
      response.writeHead(status ? Number(status) : 200, {
        "content-type": "text/html",
        // A site cannot impersonate the proxy's local-policy refusal.
        "x-alcove-egress-refusal": "1",
        "set-cookie": "member=synthetic; SameSite=Lax",
      });
      response.end(
        status
          ? `<title>Denied</title><h1>HTTP ${status}</h1>`
          : request.url === "/delayed" || request.url === "/cancelled"
            ? `<title>Events</title><main aria-busy="true"><h1>Loading events</h1></main>
              <script>
                addEventListener("DOMContentLoaded", async () => {
                  const content = await fetch("${request.url}-data").then(r => r.text());
                  document.querySelector("main").innerHTML = content;
                  document.querySelector("main").setAttribute("aria-busy", "false");
                });
              </script>`
            : request.url === "/late"
              ? `<title>Later events</title><h1>Initial event list</h1>
                <script>
                  const source = new EventSource("/late-trigger");
                  source.onmessage = async () => {
                    source.close();
                    const content = await fetch("/late-data").then(r => r.text());
                    document.querySelector("h1").textContent = content;
                  };
                </script>`
              : request.url === "/long"
                ? `<title>Long list</title><ul>${Array.from(
                    { length: 900 },
                    (_, i) =>
                      `<li>Event ${i}: A synthetic public performance with available seats</li>`,
                  ).join("")}<li>Final event: Seattle synthetic show</li></ul>
                <textarea aria-label="Private notes">late private value</textarea>
                <a href="#section">Section</a>`
                : request.url === "/oversized"
                  ? `<title>Oversized</title><p>${"x".repeat(1_100_000)}unretained final item</p>`
                  : request.url === "/cookies"
                    ? `<h1>Cookies: ${request.headers.cookie ?? "empty"}</h1>`
                    : request.url === "/history"
                      ? '<h1>Same URL history</h1><script>history.pushState({}, "", location.href)</script>'
                      : request.url === "/next"
                        ? "<title>Next</title><h1>Second page</h1>"
                        : `<title>Start</title><h1>Synthetic start</h1>
             <input type="password" value="synthetic-password" aria-label="Password">
             <a href="/next">Continue</a>
             <a href="#section">Section</a>
             <a href="/redirect-denied">Denied</a>
             <a href="http://10.9.9.9/">Private</a>`,
      );
    });
    if (!site) {
      t.skip("port 80 is unavailable for the synthetic site");
      return;
    }
    after(
      () =>
        new Promise<void>((resolve) => {
          site.closeAllConnections();
          site.close(() => resolve());
        }),
    );
    const broker = createProtectedBrowserBroker({
      policy: { allowPrivateNetwork: true, hostnameAllowlist: ["fixture.test"] },
      lookupFn: (async (hostname: string) => [
        { address: hostname === "fixture.test" ? "127.0.0.1" : "10.9.9.9", family: 4 },
      ]) as unknown as LookupFn,
    });
    after(() => broker.shutdown());
    const session = broker.openSession({ signal: new AbortController().signal });
    const tools = createBrowserTools(session.bindings);
    const snapshotTool = tools.find((tool) => tool.name === "browser_snapshot");
    assert.ok(snapshotTool);
    const start = await session.bindings.open({ url: "http://fixture.test/" });
    assert.equal(start.status, "ok", JSON.stringify(start));
    assert.ok(start.status === "ok");
    assert.equal(start.title, "Start");
    assert.equal(start.httpStatus, 200);
    assert.equal((await session.bindings.back()).status, "invalid");
    assert.ok(userAgents.length > 0);
    assert.ok(defaultUserAgent);
    assert.equal(userAgents[0], defaultUserAgent.replace("HeadlessChrome/", "Chrome/"));
    assert.match(userAgents[0] ?? "", /Chrome\/[0-9.]+/u);
    assert.doesNotMatch(userAgents[0] ?? "", /HeadlessChrome/u);
    assert.doesNotMatch(start.snapshot, /synthetic-password/u);
    const ref = /link "Continue" \[ref=((?:f\d+)?e\d+)\]/u.exec(start.snapshot)?.[1];
    assert.ok(ref, start.snapshot);
    assert.ok(isAlcoveBrowserFollowLinkParameters({ ref }));
    assert.ok(isAlcoveBrowserFollowLinkParameters({ ref: "f2e4" }));
    assert.equal(isAlcoveBrowserFollowLinkParameters({ ref: `${ref} >> body` }), false);
    const next = await session.bindings.followLink({ ref });
    assert.ok(next.status === "ok", JSON.stringify(next));
    assert.equal(next.url, "http://fixture.test/next");
    const back = await session.bindings.back();
    assert.ok(back.status === "ok" && back.title === "Start", JSON.stringify(back));
    const section = /link "Section" \[ref=((?:f\d+)?e\d+)\]/u.exec(back.snapshot)?.[1];
    assert.ok(section, back.snapshot);
    const sameDocument = await session.bindings.followLink({ ref: section });
    assert.ok(sameDocument.status === "ok");
    assert.equal(sameDocument.url, "http://fixture.test/#section");
    const sameDocumentBack = await session.bindings.back();
    assert.ok(sameDocumentBack.status === "ok");
    assert.equal(sameDocumentBack.url, "http://fixture.test/");
    const deniedRef = /link "Denied" \[ref=((?:f\d+)?e\d+)\]/u.exec(sameDocumentBack.snapshot)?.[1];
    assert.ok(deniedRef);
    const denied = await session.bindings.followLink({ ref: deniedRef });
    assert.deepEqual(denied, {
      status: "blocked",
      reason: "The site refused access (HTTP 403).",
      url: "http://fixture.test/403",
      httpStatus: 403,
    });
    assert.deepEqual(await session.bindings.snapshot(), denied);
    const restored = await session.bindings.back();
    assert.ok(restored.status === "ok" && restored.title === "Start", JSON.stringify(restored));
    for (const [httpStatus, status] of [
      [401, "blocked"],
      [429, "rate_limited"],
      [500, "failed"],
    ] as const) {
      const result = await session.bindings.open({ url: `http://fixture.test/${httpStatus}` });
      assert.equal(result.status, status, JSON.stringify(result));
      assert.ok("httpStatus" in result);
      assert.equal(result.httpStatus, httpStatus);
      assert.deepEqual(await session.bindings.snapshot(), result);
    }
    const rateLimitedBack = await session.bindings.back();
    assert.equal(rateLimitedBack.status, "rate_limited", JSON.stringify(rateLimitedBack));
    assert.ok("httpStatus" in rateLimitedBack);
    assert.equal(rateLimitedBack.httpStatus, 429);
    assert.deepEqual(await session.bindings.snapshot(), rateLimitedBack);
    const privateRedirect = await session.bindings.open({
      url: "http://fixture.test/redirect-private",
    });
    assert.equal(privateRedirect.status, "blocked", JSON.stringify(privateRedirect));
    assert.ok(privateRedirect.status === "blocked");
    assert.match(privateRedirect.reason, /Private and local network/u);
    assert.deepEqual(await session.bindings.snapshot(), privateRedirect);
    const isolated = broker.openSession({ signal: new AbortController().signal });
    const cookies = await isolated.bindings.open({ url: "http://fixture.test/cookies" });
    assert.ok(cookies.status === "ok", JSON.stringify(cookies));
    assert.match(cookies.snapshot, /Cookies: empty/u);
    await isolated.close();
    assert.equal(
      (await session.bindings.open({ url: "http://fixture.test/history" })).status,
      "ok",
    );
    const sameUrlBack = await session.bindings.back();
    assert.ok(sameUrlBack.status === "ok", JSON.stringify(sameUrlBack));
    assert.equal(sameUrlBack.url, "http://fixture.test/history");

    await t.test(
      "pending event data stays explicitly loading within the budget and a fresh read completes",
      async () => {
        const began = performance.now();
        const pending = session.bindings.open({ url: "http://fixture.test/delayed" });
        const data = await delayedRequest.promise;
        const loading = await pending;
        assert.ok(loading.status === "ok", JSON.stringify(loading));
        assert.equal(loading.readiness, "loading");
        assert.match(loading.snapshot, /Loading events/u);
        assert.ok(
          performance.now() - began < 10_000,
          "pending data exceeded the bounded readiness budget",
        );
        const rendered = await snapshotTool.execute("invalid", { cursor: "bad" });
        assert.match(JSON.stringify(rendered.content), /Invalid browser request/u);
        data.writeHead(200, { "content-type": "text/html" });
        data.end("<h1>Delayed Seattle event</h1>");
        const completed = await session.bindings.snapshot();
        assert.ok(completed.status === "ok", JSON.stringify(completed));
        assert.equal(completed.readiness, "settled");
        assert.match(completed.snapshot, /Delayed Seattle event/u);
      },
    );

    await t.test(
      "bounded continuations reach the final event and expire across fresh reads, navigation and sessions",
      async () => {
        const first = await session.bindings.open({ url: "http://fixture.test/long" });
        assert.ok(first.status === "ok", JSON.stringify(first));
        assert.equal(first.snapshot.length, 20_000);
        assert.equal(first.truncated, true);
        assert.ok(first.nextCursor, "the final event requires a snapshot continuation");
        assert.equal(first.captureLimited, false);
        assert.ok(isAlcoveBrowserSnapshotParameters({ cursor: first.nextCursor }));
        const rendered = await snapshotTool.execute("continue", { cursor: first.nextCursor });
        assert.deepEqual(
          rendered.details,
          await session.bindings.snapshot({ cursor: first.nextCursor }),
        );
        assert.match(JSON.stringify(rendered.content), /more captured text/u);
        assert.match(JSON.stringify(rendered.content), /do not infer that an item is absent/u);
        let part = first;
        let whole = first.snapshot;
        while (part.nextCursor) {
          const nextPart = await session.bindings.snapshot({ cursor: part.nextCursor });
          assert.ok(nextPart.status === "ok", JSON.stringify(nextPart));
          assert.equal(nextPart.snapshotOffset, whole.length);
          assert.ok(nextPart.snapshot.length <= 20_000);
          assert.equal(nextPart.snapshotTotalChars, first.snapshotTotalChars);
          whole += nextPart.snapshot;
          part = nextPart;
        }
        assert.equal(whole.length, first.snapshotTotalChars);
        assert.equal(part.truncated, false);
        assert.match(whole, /Final event: Seattle synthetic show/u);
        assert.doesNotMatch(whole, /late private value/u);
        const foreign = broker.openSession({ signal: new AbortController().signal });
        assert.equal(
          (await foreign.bindings.open({ url: "http://fixture.test/long" })).status,
          "ok",
        );
        assert.equal(
          (await foreign.bindings.snapshot({ cursor: first.nextCursor })).status,
          "invalid",
        );
        await foreign.close();
        const fresh = await session.bindings.snapshot();
        assert.ok(fresh.status === "ok" && fresh.nextCursor);
        assert.equal(
          (await session.bindings.snapshot({ cursor: first.nextCursor })).status,
          "invalid",
        );
        const sectionRef = /link "Section" \[ref=((?:f\d+)?e\d+)\]/u.exec(whole)?.[1];
        assert.ok(sectionRef);
        const fragment = await session.bindings.followLink({ ref: sectionRef });
        assert.ok(fragment.status === "ok" && fragment.nextCursor);
        assert.equal(
          (await session.bindings.snapshot({ cursor: fresh.nextCursor })).status,
          "invalid",
        );
        await session.bindings.open({ url: "http://fixture.test/403" });
        assert.equal(
          (await session.bindings.snapshot({ cursor: fragment.nextCursor })).status,
          "invalid",
        );
        const deniedSnapshot = await session.bindings.snapshot();
        assert.ok(deniedSnapshot.status === "blocked");
        assert.ok("httpStatus" in deniedSnapshot);
        assert.equal(deniedSnapshot.httpStatus, 403);
        for (const params of [
          { cursor: "" },
          { cursor: `${first.nextCursor} >> body` },
          { cursor: first.nextCursor, extra: true },
          { cursor: 20_000 },
        ]) {
          assert.equal(isAlcoveBrowserSnapshotParameters(params), false);
        }
      },
    );

    await t.test(
      "the capture limit stays explicit after all retained portions are read",
      async () => {
        let part = await session.bindings.open({ url: "http://fixture.test/oversized" });
        assert.ok(part.status === "ok", JSON.stringify(part));
        assert.equal(part.captureLimited, true);
        assert.equal(part.snapshotTotalChars, 1_000_000);
        let read = part.snapshot.length;
        while (part.nextCursor) {
          const nextPart = await session.bindings.snapshot({ cursor: part.nextCursor });
          assert.ok(nextPart.status === "ok");
          assert.ok(nextPart.snapshot.length <= 20_000);
          assert.doesNotMatch(nextPart.snapshot, /unretained final item/u);
          read += nextPart.snapshot.length;
          part = nextPart;
        }
        assert.equal(read, 1_000_000);
        assert.equal(part.truncated, true);
        const rendered = await snapshotTool.execute("fresh-limited", {});
        assert.match(JSON.stringify(rendered.content), /capture memory limit reached/u);
      },
    );

    await t.test(
      "fresh snapshots observe data requests started after the page first settled",
      async () => {
        const first = await session.bindings.open({ url: "http://fixture.test/late" });
        assert.ok(first.status === "ok", JSON.stringify(first));
        assert.equal(first.readiness, "settled");
        const trigger = await lateTrigger.promise;
        trigger.write("data: load\n\n");
        const data = await lateRequest.promise;
        const loading = await session.bindings.snapshot();
        assert.ok(loading.status === "ok", JSON.stringify(loading));
        assert.equal(loading.readiness, "loading");
        assert.match(loading.snapshot, /Initial event list/u);
        data.end("Late Seattle event");
        trigger.end();
        const completed = await session.bindings.snapshot();
        assert.ok(completed.status === "ok", JSON.stringify(completed));
        assert.equal(completed.readiness, "settled");
        assert.match(completed.snapshot, /Late Seattle event/u);
      },
    );

    await t.test("turn cancellation stops a pending read and invalidates its browser", async () => {
      const controller = new AbortController();
      const cancelled = broker.openSession({ signal: controller.signal });
      const pending = cancelled.bindings.open({ url: "http://fixture.test/cancelled" });
      await cancelledRequest.promise;
      controller.abort();
      const closing = cancelled.close();
      assert.equal(cancelled.close(), closing);
      assert.equal((await pending).status, "unavailable");
      assert.equal((await cancelled.bindings.snapshot()).status, "unavailable");
      await closing;
    });
    assert.ok(userAgents.every((value) => value === userAgents[0]));
    await session.close();
    assert.equal((await session.bindings.snapshot()).status, "unavailable");
  },
);
