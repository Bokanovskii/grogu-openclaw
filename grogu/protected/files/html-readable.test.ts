import assert from "node:assert/strict";
import { test } from "node:test";
import { unreadableHtmlFileMessage } from "./html-readable.ts";

const shell =
  '<!doctype html><html><head><title>Lisbon trip</title><style>body{color:#eee}</style></head><body><div id="app"></div><script>document.getElementById("app").textContent = "Day 1: Alfama walk and tram 28 to Graça.";</script></body></html>';
const page =
  "<!doctype html><html><head><title>Lisbon trip</title></head><body><h1>Lisbon, May 3-6</h1><p>Day 1: Alfama walk and tram 28 to Graça.</p></body></html>";

test("HTML files must show their content without running scripts", () => {
  assert.match(
    unreadableHtmlFileMessage({ action: "create", filename: "trip.html", content: shell }) ?? "",
    /no readable static content[\s\S]*write the full content as HTML in the body/u,
  );
  assert.ok(
    unreadableHtmlFileMessage({
      action: "create",
      filename: "trip.HTM",
      encoding: "base64",
      content: Buffer.from(shell).toString("base64"),
    }),
  );
  assert.ok(unreadableHtmlFileMessage({ action: "update", id: "a", content: shell }));
  assert.equal(
    unreadableHtmlFileMessage({ action: "create", filename: "trip.html", content: page }),
    undefined,
  );
  assert.equal(
    unreadableHtmlFileMessage({ action: "create", filename: "app.js", content: "<div></div>" }),
    undefined,
  );
});
