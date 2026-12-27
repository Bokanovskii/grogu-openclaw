import { readFile, writeFile } from "node:fs/promises";
import { createConnection } from "@playwright/mcp";

const server = await createConnection(
  { browser: { browserName: "chromium", isolated: true } },
  () => {
    throw new Error("Listing Playwright tools must not open a browser.");
  },
);
const pending = new Map();
const transport = {
  async start() {},
  async close() {},
  async send(response) {
    const request = pending.get(response.id);
    if (!request) {
      return;
    }
    if (response.error) {
      request.reject(new Error(response.error.message));
    } else {
      request.resolve(response.result);
    }
  },
};
let id = 0;
const request = (method, params) => {
  const requestId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    transport.onmessage({ jsonrpc: "2.0", id: requestId, method, params });
  }).finally(() => pending.delete(requestId));
};

try {
  await server.connect(transport);
  await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "Alcove browser tool catalog", version: "1" },
  });
  transport.onmessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  const { tools } = await request("tools/list");
  const navigate = tools.find(({ name }) => name === "browser_navigate");
  if (typeof navigate?.description !== "string") {
    throw new Error("The pinned Playwright package did not describe browser_navigate.");
  }
  navigate.description += ". Reuses the current tab; read each page before navigating to the next.";
  const catalog = `${JSON.stringify(
    tools.toSorted((left, right) => left.name.localeCompare(right.name, "en")),
    null,
    2,
  )}\n`;
  const path = new URL("./browser-tool-catalog.json", import.meta.url);
  if (process.argv[2] === "--check") {
    if ((await readFile(path, "utf8")) !== catalog) {
      throw new Error("Regenerate the browser tool catalog from the pinned Playwright package.");
    }
  } else {
    await writeFile(path, catalog);
  }
} finally {
  await server.close();
}
