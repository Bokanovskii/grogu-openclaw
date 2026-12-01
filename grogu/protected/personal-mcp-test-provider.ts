import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolRequest,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

export async function connectSyntheticPersonalProvider(
  t: TestContext,
  read: (params: CallToolRequest["params"]) => CallToolResult | Promise<CallToolResult>,
) {
  const server = new Server(
    { name: "synthetic-personal-provider", version: "1" },
    { capabilities: { tools: {} } },
  );
  const client = new Client({ name: "synthetic-protected-runner", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => client.close());
  t.after(() => server.close());
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => read(params));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}
