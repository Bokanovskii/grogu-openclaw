import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import type { GuardedFetchOptions } from "../../src/infra/net/fetch-guard.js";
import type { AdmittedGmailMcpOperation } from "./gmail-mcp.js";

type Rpc = {
  id: number;
  method: string;
  params: Record<string, unknown> & { name: string };
};
const captured: Array<{ options: GuardedFetchOptions; rpc: Rpc }> = [];
let reply: (rpc: Rpc) => Response;
let beforeWire: () => void;
const guard = mock.module("../../src/infra/net/fetch-guard.js", {
  exports: {
    fetchWithSsrFGuard: async (options: GuardedFetchOptions) => {
      beforeWire();
      options.beforeRequest?.();
      const rpc: Rpc = JSON.parse(String(options.init?.body));
      captured.push({ options, rpc });
      return { response: reply(rpc), release: async () => {} };
    },
  },
});
after(() => guard.restore());
const { executeGmailMcpOperation } = await import("./gmail-mcp.js");
const syntheticToken = "synthetic-token";
const syntheticBody = "synthetic-private-mail";
const requestState = '{"elicitationId":"synthetic-challenge","requestBinding":"synthetic-binding"}';
const getMessage = { tool: "get_message", messageId: "message-7" } as const;
const message = { id: "message-7", plaintextBody: syntheticBody, htmlBody: "<p>Drop</p>" };
const challenge = {
  resultType: "input_required",
  requestState,
  inputRequests: {
    approval_choice: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Approve this synthetic read?",
        requestedSchema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
              enumNames: ["Allow once", "Always allow", "Do not allow"],
            },
          },
        },
      },
    },
  },
};

function rpcResponse(id: number, result: unknown, asEventStream = false) {
  const body = { jsonrpc: "2.0", id, result };
  return asEventStream
    ? new Response(`data: ${JSON.stringify(body)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    : Response.json(body);
}

function complete(id: number, structuredContent: Record<string, unknown>) {
  return rpcResponse(id, { resultType: "complete", content: [], structuredContent });
}

function admitted(request: AdmittedGmailMcpOperation["request"] = getMessage) {
  return {
    request,
    mode: "unattended",
    accessToken: syntheticToken,
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
  } satisfies AdmittedGmailMcpOperation;
}

beforeEach(() => {
  captured.length = 0;
  beforeWire = () => {};
  reply = ({ id }) => complete(id, message);
});

test("sends only the three read operations to the fixed, nonredirecting endpoint", async () => {
  reply = ({ id, params }) => {
    switch (params.name) {
      case "search_threads":
        return complete(id, {
          threads: [{ id: "thread-4", messageCount: 6, messages: [message] }],
          nextPageToken: "page-2",
          resultCountEstimate: "6",
        });
      case "get_thread":
        return complete(id, { id: "thread-4", messages: [message] });
      default:
        return rpcResponse(
          id,
          { resultType: "complete", content: [{ type: "text", text: JSON.stringify(message) }] },
          true,
        );
    }
  };
  const page = await executeGmailMcpOperation(
    admitted({ tool: "search_threads", query: "in:inbox", pageSize: 1, pageToken: "page-1" }),
  );
  const thread = await executeGmailMcpOperation(
    admitted({ tool: "get_thread", threadId: "thread-4" }),
  );
  const single = await executeGmailMcpOperation(admitted());
  assert.deepEqual(page, {
    kind: "search_page",
    threads: [{ id: "thread-4", messageCount: 6, messagePreview: [{ id: "message-7" }] }],
    nextPageToken: "page-2",
    resultCountEstimate: "6",
  });
  assert.deepEqual(thread, {
    kind: "thread",
    id: "thread-4",
    messages: [{ id: "message-7", plaintextBody: syntheticBody }],
  });
  assert.deepEqual(single, { kind: "message", id: "message-7", plaintextBody: syntheticBody });
  assert.deepEqual(
    captured.map(({ rpc }) => [rpc.method, rpc.params.name, rpc.params.arguments]),
    [
      [
        "tools/call",
        "search_threads",
        {
          query: "in:inbox",
          pageSize: 1,
          pageToken: "page-1",
          view: "THREAD_VIEW_MINIMAL",
        },
      ],
      ["tools/call", "get_thread", { threadId: "thread-4", messageFormat: "PLAIN_TEXT" }],
      ["tools/call", "get_message", { messageId: "message-7", messageFormat: "PLAIN_TEXT" }],
    ],
  );
  for (const { options, rpc } of captured) {
    assert.equal(options.url, "https://gmailmcp.googleapis.com/mcp/v1");
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.capture, false);
    assert.equal(options.init?.method, "POST");
    const headers = new Headers(options.init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${syntheticToken}`);
    assert.equal(headers.get("mcp-protocol-version"), "2026-07-28");
    assert.deepEqual(rpc.params._meta, {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "OpenClaw Alcove", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    });
  }
});

test("preserves a filtered empty page and distinguishes Google's empty object", async () => {
  const page = {
    nextPageToken: "page-3",
    omittedContent: {
      omittedReasonCounts: [{ reason: "DATA_PROTECTION_POLICY", omittedCount: 2 }],
    },
  };
  reply = ({ id }) => complete(id, page);
  const search = admitted({ tool: "search_threads" });
  assert.deepEqual(await executeGmailMcpOperation(search), {
    kind: "search_page",
    threads: [],
    ...page,
  });
  reply = ({ id }) => complete(id, {});
  assert.deepEqual(await executeGmailMcpOperation(search), { kind: "search_page", threads: [] });
});

test("rejects write or alternate-route input and rechecks authority at send and after receipt", async () => {
  for (const request of [{ tool: "send_message" }, { ...getMessage, endpoint: "/mcp/v1self" }]) {
    await assert.rejects(
      executeGmailMcpOperation(admitted(request as AdmittedGmailMcpOperation["request"])),
      /Unsupported or invalid Gmail MCP operation/,
    );
  }
  const controller = new AbortController();
  beforeWire = () => controller.abort(new Error(syntheticToken));
  await assert.rejects(executeGmailMcpOperation({ ...admitted(), signal: controller.signal }), {
    message: "Gmail MCP operation is no longer authorized.",
  });
  assert.equal(captured.length, 0);
  beforeWire = () => {};
  let current = true;
  reply = ({ id }) => {
    current = false;
    return complete(id, message);
  };
  await assert.rejects(
    executeGmailMcpOperation({
      ...admitted(),
      assertCurrent: () => {
        if (!current) {
          throw new Error(syntheticToken);
        }
      },
    }),
    { message: "Gmail MCP operation is no longer authorized." },
  );
  assert.equal(captured.length, 1);
});

test("fails explicitly without echoing provider content or retrying failed and unknown responses", async () => {
  for (const result of [
    { resultType: "unknown", structuredContent: message },
    { resultType: "complete", structuredContent: { ...message, id: "different-message" } },
    { resultType: "complete", structuredContent: { ...message, labelIds: syntheticBody } },
    { resultType: "complete", isError: true, content: [{ type: "text", text: syntheticToken }] },
  ]) {
    reply = ({ id }) => rpcResponse(id, result);
    await assert.rejects(executeGmailMcpOperation(admitted()), {
      message: "Gmail MCP rejected the request or returned an invalid response.",
    });
  }
  reply = () =>
    new Response(`${syntheticToken} ${syntheticBody}`, {
      status: 307,
      headers: { location: "https://gmailmcp.googleapis.com/mcp/v1self" },
    });
  await assert.rejects(executeGmailMcpOperation(admitted()), {
    message: "Gmail MCP request failed. Check the connection and provider access.",
  });
  assert.equal(captured.length, 5);
  assert.ok(captured.every(({ options }) => options.url.endsWith("/mcp/v1")));
});

test("a foreground approval retries only the identical admitted call with the original challenge", async () => {
  reply = ({ id }) => (id === 1 ? rpcResponse(id, challenge) : complete(id, message));
  const result = await executeGmailMcpOperation({
    ...admitted(),
    mode: "foreground",
    approveForm: async ({ method, params }) => {
      assert.equal(method, "elicitation/create");
      assert.equal(params.mode, "form");
      assert.deepEqual(params.requestedSchema, {
        type: "object",
        required: ["approval_choice"],
        properties: {
          approval_choice: {
            type: "string",
            enum: ["ALLOW_ONCE", "DENY_ONCE"],
            enumNames: ["Allow once", "Do not allow"],
          },
        },
      });
      return { action: "accept", content: { approval_choice: "ALLOW_ONCE" } };
    },
  });
  assert.equal(result.kind, "message");
  assert.equal(captured.length, 2);
  assert.deepEqual(captured[1]?.rpc.params, {
    ...captured[0]?.rpc.params,
    requestState,
    inputResponses: {
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    },
  });
});

test("unattended, canceled, persistent or no longer authorized approvals cannot replay the read", async () => {
  reply = ({ id }) => rpcResponse(id, challenge);
  await assert.rejects(executeGmailMcpOperation(admitted()), /requires foreground human approval/);
  await assert.rejects(
    executeGmailMcpOperation({
      ...admitted(),
      mode: "foreground",
      approveForm: async () => ({ action: "cancel" }),
    }),
    /approval was declined or canceled/,
  );
  await assert.rejects(
    executeGmailMcpOperation({
      ...admitted(),
      mode: "foreground",
      approveForm: async () => ({
        action: "accept",
        content: { approval_choice: "ALLOW_TOOL_ALWAYS" },
      }),
    }),
    /approval was declined or canceled/,
  );
  const controller = new AbortController();
  await assert.rejects(
    executeGmailMcpOperation({
      ...admitted(),
      signal: controller.signal,
      mode: "foreground",
      approveForm: async () => {
        controller.abort();
        return { action: "accept", content: { approval_choice: "ALLOW_ONCE" } };
      },
    }),
    /no longer authorized/,
  );
  assert.deepEqual(
    captured.map(({ rpc }) => rpc.id),
    [1, 1, 1, 1],
  );
});
