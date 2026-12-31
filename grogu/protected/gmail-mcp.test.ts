import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { GuardedFetchOptions } from "../../src/infra/net/fetch-guard.js";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { prepareGmailForegroundRead } from "./gmail-foreground-read.js";
import type { AdmittedGmailMcpOperation } from "./gmail-mcp.js";
import { createGmailSearchDiagnostics } from "./gmail-search-diagnostics.js";
import { personalAutomationMirrors } from "./personal-automation-mirrors.fixture.js";

type Rpc = {
  id: number;
  method: string;
  params: Record<string, unknown> & { name: string };
};
const captured: Array<{ options: GuardedFetchOptions; rpc: Rpc }> = [];
let reply: (rpc: Rpc) => Response;
let beforeWire: () => void;
let releases: number;
let requireRequestHeaders: boolean;
const guard = mock.module("../../src/infra/net/fetch-guard.js", {
  exports: {
    fetchWithSsrFGuard: async (options: GuardedFetchOptions) => {
      beforeWire();
      options.beforeRequest?.();
      const rpc: Rpc = JSON.parse(String(options.init?.body));
      captured.push({ options, rpc });
      const headers = new Headers(options.init?.headers);
      const headerMismatch =
        requireRequestHeaders &&
        (headers.get("mcp-method") !== rpc.method || headers.get("mcp-name") !== rpc.params.name);
      return {
        response: headerMismatch
          ? Response.json(
              { jsonrpc: "2.0", id: rpc.id, error: { code: -32020, message: "HeaderMismatch" } },
              { status: 400 },
            )
          : reply(rpc),
        release: async () => {
          releases++;
        },
      };
    },
  },
});
after(() => guard.restore());
const { executeGmailMcpOperation } = await import("./gmail-mcp.js");
const syntheticToken = "synthetic-token";
const syntheticBody = "synthetic-private-mail";
const requestState = '{"elicitationId":"synthetic-challenge","requestBinding":"synthetic-binding"}';
const {
  search: searchInbox,
  message: getMessage,
  thread: getThread,
} = personalAutomationMirrors.gmail.operations;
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
              enum: ["DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_ONCE"],
              enumNames: ["Do not allow", "Always allow", "Allow once"],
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
    accessToken: syntheticToken,
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
  } satisfies AdmittedGmailMcpOperation;
}

beforeEach(() => {
  captured.length = 0;
  releases = 0;
  requireRequestHeaders = false;
  beforeWire = () => {};
  reply = ({ id }) => complete(id, message);
});

test("sends only the three read operations to the fixed, nonredirecting endpoint", async () => {
  requireRequestHeaders = true;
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
  const page = await executeGmailMcpOperation(admitted({ ...searchInbox, pageToken: "page-1" }));
  const thread = await executeGmailMcpOperation(admitted(getThread));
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
          query: "in:inbox subject:fixture",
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
    assert.ok([...headers.keys()].every((header) => !header.startsWith("mcp-param-")));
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

test("records a Gmail network failure before headers under the exact run", async (t) => {
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const runId = "8f40913c-d2b9-4aea-952c-e5b2ae588311";
  const diagnostic = createGmailSearchDiagnostics("main")(runId);
  reply = () => {
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error(syntheticBody), { code: "ECONNRESET" }),
    });
  };
  await assert.rejects(
    executeGmailMcpOperation({ ...admitted(searchInbox), diagnostics: diagnostic.progress }),
    { message: "Gmail MCP request failed. Check the connection and provider access." },
  );
  diagnostic.finish("unavailable");
  const [line] = stderr.mock.calls[0]?.arguments ?? [];
  assert.ok(typeof line === "string");
  assert.doesNotMatch(line, new RegExp(syntheticBody));
  const { runId: recordedRun, providerStage, providerTransport, providerHttp } = JSON.parse(line);
  assert.deepEqual(
    { recordedRun, providerStage, providerTransport, providerHttp },
    {
      recordedRun: runId,
      providerStage: "initial-tool-call",
      providerTransport: "network",
      providerHttp: "not-observed",
    },
  );
});

test("records why a successful Gmail HTTP response failed without retaining its body", async (t) => {
  const stderr = t.mock.method(process.stderr, "write", () => true);
  let deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 30_000 ? deadline.signal : timeout(ms),
  );
  const json = { headers: { "content-type": "application/json" } };
  const noSingleRead = structuredClone(challenge);
  noSingleRead.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.enum =
    ["ALLOW_TOOL_ALWAYS"];
  const cases: ReadonlyArray<
    readonly [string, (rpc: Rpc) => Response, Partial<AdmittedGmailMcpOperation>?, "provider"?]
  > = [
    ["empty-body", () => new Response(null, { status: 204 })],
    ["empty-body", () => new Response("", { status: 202 })],
    ["empty-body", () => new Response("", json)],
    ["not-json", () => new Response(syntheticBody, json)],
    ["not-json", () => new Response(syntheticBody, { headers: { "content-type": "text/html" } })],
    ["invalid-reply", ({ id }: Rpc) => Response.json({ jsonrpc: "2.0", id, text: syntheticBody })],
    ["invalid-reply", ({ id }: Rpc) => rpcResponse(id + 1, { text: syntheticBody })],
    ["schema-mismatch", ({ id }: Rpc) => rpcResponse(id, { text: syntheticBody })],
    ["schema-mismatch", ({ id }) => complete(id, { ...message, id: "different-message" })],
    ["invalid-approval", ({ id }) => rpcResponse(id, { resultType: "input_required" })],
    ["invalid-approval", ({ id }) => rpcResponse(id, noSingleRead)],
    ["schema-mismatch", ({ id }) => rpcResponse(id, challenge)],
    [
      "authority-response-revalidation",
      ({ id }) => complete(id, message),
      {
        async revalidateCurrent() {
          if (captured.length > 0) {
            throw new Error(syntheticBody);
          }
        },
      },
    ],
    [
      "authority-approval-revalidation",
      ({ id }) => rpcResponse(id, challenge),
      {
        async revalidateApproval() {
          throw new Error(syntheticBody);
        },
      },
    ],
    [
      "provider-error",
      ({ id }: Rpc) =>
        rpcResponse(id, {
          resultType: "complete",
          isError: true,
          content: [{ type: "text", text: syntheticBody }],
        }),
    ],
    [
      "provider-error",
      ({ id }: Rpc) =>
        Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: syntheticBody } }),
    ],
    [
      "provider-error",
      () => Response.json({ jsonrpc: "2.0", error: { code: -32603, message: syntheticBody } }),
    ],
    [
      "body-read-failed",
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(syntheticBody));
            },
          }),
          json,
        ),
    ],
    [
      "transport-failed",
      () => {
        const response = new Response(syntheticBody, json);
        response.body?.getReader();
        return response;
      },
    ],
    ["too-large", () => new Response(new Uint8Array(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1), json)],
    [
      "stream-ended",
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from(`: ${syntheticBody}\n\n`));
              controller.close();
              setImmediate(() => deadline.abort(new DOMException(syntheticBody, "TimeoutError")));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ],
    [
      "not-observed",
      () =>
        new Response(
          new ReadableStream({
            pull() {
              setImmediate(() => deadline.abort(new DOMException(syntheticBody, "TimeoutError")));
            },
          }),
          json,
        ),
      undefined,
      "provider",
    ],
  ];
  for (const [reason, makeReply, operation, expectedTimeout = "none"] of cases) {
    captured.length = 0;
    releases = 0;
    deadline = new AbortController();
    reply = makeReply;
    const diagnostic = createGmailSearchDiagnostics("main")("synthetic-run");
    await assert.rejects(
      executeGmailMcpOperation({ ...admitted(), ...operation, diagnostics: diagnostic.progress }),
      /Gmail MCP/u,
    );
    const record = diagnostic.finish("unavailable");
    assert.equal(record.providerHttp, "2xx");
    assert.equal(record.responseParse, reason);
    assert.equal(record.timeout, expectedTimeout);
    assert.equal(releases, captured.length);
    assert.doesNotMatch(String(stderr.mock.calls.at(-1)?.arguments[0]), new RegExp(syntheticBody));
  }
});

test("cancels oversized or stalled error bodies and releases the guarded fetch", async (t) => {
  for (const kind of ["oversized", "stalled"] as const) {
    let canceled = false;
    let sent = false;
    const deadline = new AbortController();
    const requestDeadline = new AbortController();
    const timeout = AbortSignal.timeout;
    let diagnosticBudget: number | undefined;
    const clock =
      kind === "stalled"
        ? t.mock.method(AbortSignal, "timeout", (ms: number) => {
            if (ms === 30_000) {
              return requestDeadline.signal;
            }
            if (ms > 250) {
              return timeout(ms);
            }
            diagnosticBudget = ms;
            return deadline.signal;
          })
        : undefined;
    try {
      reply = () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                if (kind === "oversized") {
                  if (sent) {
                    controller.close();
                  } else {
                    sent = true;
                    controller.enqueue(new Uint8Array(16 * 1024));
                  }
                } else {
                  (diagnosticBudget === undefined ? requestDeadline : deadline).abort(
                    new DOMException(syntheticBody, "TimeoutError"),
                  );
                }
              },
              cancel() {
                canceled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      const observed: number[] = [];
      await assert.rejects(
        executeGmailMcpOperation({
          ...admitted(searchInbox),
          diagnostics: {
            providerRequest() {},
            providerNetworkFailed() {
              assert.fail("An HTTP response is not a network failure before headers.");
            },
            providerResponse: (status) => observed.push(status),
            providerError() {
              assert.fail("An incomplete body must not yield error codes.");
            },
            parsed() {
              assert.fail("An HTTP error must not be parsed as a tool result.");
            },
            timedOut() {
              assert.fail("The diagnostic deadline is not a provider request timeout.");
            },
          },
        }),
        { message: "Gmail MCP request failed. Check the connection and provider access." },
      );
      assert.deepEqual(observed, [503]);
      assert.equal(releases, captured.length);
      assert.ok(canceled);
      if (kind === "stalled") {
        assert.ok(diagnosticBudget && diagnosticBudget <= 250);
      }
    } finally {
      clock?.mock.restore();
    }
  }
});

test("discards the error body without reading it outside Settings diagnostics", async () => {
  let pulled = false;
  let canceled = false;
  reply = () =>
    new Response(
      new ReadableStream(
        {
          pull(controller) {
            pulled = true;
            controller.close();
          },
          cancel() {
            canceled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  await assert.rejects(executeGmailMcpOperation(admitted(searchInbox)), {
    message: "Gmail MCP request failed. Check the connection and provider access.",
  });
  assert.equal(pulled, false);
  assert.equal(canceled, true);
  assert.equal(releases, 1);
});

test("every Gmail read answers Google's per-read approval with ALLOW_ONCE", async () => {
  reply = ({ id }) => (id === 1 ? rpcResponse(id, challenge) : complete(id, message));
  assert.deepEqual(await executeGmailMcpOperation(admitted()), {
    kind: "message",
    id: "message-7",
    plaintextBody: syntheticBody,
  });
  assert.deepEqual(captured[1]?.rpc.params.inputResponses, {
    approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
  });
});

test("persistent-only offers and lost authority cannot replay the read", async () => {
  const persistentOnly = structuredClone(challenge);
  persistentOnly.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice = {
    type: "string",
    enum: ["ALLOW_TOOL_ALWAYS"],
    enumNames: ["Always allow"],
  };
  reply = ({ id }) => rpcResponse(id, persistentOnly);
  await assert.rejects(executeGmailMcpOperation(admitted()), /did not offer approval/);
  reply = ({ id }) => rpcResponse(id, challenge);
  const controller = new AbortController();
  await assert.rejects(
    executeGmailMcpOperation({
      ...admitted(),
      signal: controller.signal,
      revalidateApproval: async () => controller.abort(),
    }),
    /no longer authorized/,
  );
  assert.deepEqual(
    captured.map(({ rpc }) => rpc.id),
    [1, 1],
  );
});

type Foreground = Parameters<typeof prepareGmailForegroundRead>[0];
const foregroundBinding = {
  profileId: "member-1",
  sessionHash: "session-1",
  runId: "run-1",
  connectionId: "gmail-1",
  googleAccountId: "google-1",
};

function foregroundFixture() {
  let version = "grant-1";
  const expiresAt = Date.now() + 60_000;
  let account = foregroundBinding.googleAccountId;
  let current = { ...foregroundBinding };
  let revalidateDelivery = async () => {};
  const controller = new AbortController();
  const released: Array<Parameters<Foreground["releasePrivateResult"]>> = [];
  const store: Parameters<typeof createGmailCredentialCustody>[0]["store"] = {
    read: async () => ({
      version,
      googleAccountId: account,
      ...(version === "revoked"
        ? { credential: null, retiredGrantVersion: "grant-1" }
        : { credential: { accessToken: syntheticToken, expiresAt } }),
    }),
    assertCurrent: (_slot, expectedVersion) => {
      assert.equal(expectedVersion, version);
      return undefined;
    },
    compareAndSet: () => assert.fail("Unexpected Gmail grant write"),
    assertGrantRetired: () => assert.fail("Unexpected Gmail grant retirement check"),
  };
  const request: { tool: "get_message"; messageId: string } = { ...getMessage };
  const action = {
    binding: { ...foregroundBinding },
    request,
    signal: controller.signal,
  };
  const run = prepareGmailForegroundRead({
    custody: createGmailCredentialCustody({
      store,
      verifyGoogleAccount: () => assert.fail("Unexpected Gmail sign-in"),
      refresh: () => assert.fail("Unexpected Gmail refresh"),
      revoke: () => assert.fail("Unexpected Google revocation request"),
      execute: executeGmailMcpOperation,
    }),
    action,
    assertCurrent: (binding) => {
      assert.deepEqual(binding, current);
      return undefined;
    },
    revalidate: async (assertCurrent) => {
      assertCurrent();
      await revalidateDelivery();
    },
    releasePrivateResult: (...args) => {
      released.push(args);
      return undefined;
    },
  });
  return {
    action,
    run,
    released,
    controller,
    changeAccount: () => (account = "google-2"),
    replaceGrant: () => (version = "grant-2"),
    retireGrant: () => (version = "revoked"),
    changeRun: () => (current = { ...current, runId: "run-2" }),
    onDeliveryRevalidation: (next: typeof revalidateDelivery) => (revalidateDelivery = next),
  };
}

test("a foreground read snapshots its binding and auto-approves only the exact call", async () => {
  requireRequestHeaders = true;
  reply = ({ id }) => (id === 1 ? rpcResponse(id, challenge) : complete(id, message));
  const f = foregroundFixture();
  const pending = f.run();
  f.action.binding.runId = "different-run";
  f.action.request.messageId = "different-message";
  await assert.rejects(f.run(), /already used/);
  assert.equal(await pending, "completed");
  assert.deepEqual(f.released, [
    [{ kind: "message", id: "message-7", plaintextBody: syntheticBody }],
  ]);
  assert.deepEqual(
    captured.map(({ rpc }) => [rpc.id, rpc.method, rpc.params.name]),
    [
      [1, "tools/call", "get_message"],
      [2, "tools/call", "get_message"],
    ],
  );
  assert.deepEqual(captured[0]?.rpc.params.arguments, {
    messageId: "message-7",
    messageFormat: "PLAIN_TEXT",
  });
  assert.deepEqual(captured[1]?.rpc.params, {
    ...captured[0]?.rpc.params,
    requestState,
    inputResponses: {
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    },
  });
  assert.deepEqual(
    captured.map(({ options }) => new Headers(options.init?.headers).get("authorization")),
    [`Bearer ${syntheticToken}`, `Bearer ${syntheticToken}`],
  );
});

test("direct completion releases once and stale actions send nothing", async () => {
  const direct = foregroundFixture();
  assert.equal(await direct.run(), "completed");
  assert.equal(direct.released.length, 1);
  const wrongRun = foregroundFixture();
  wrongRun.changeRun();
  await assert.rejects(wrongRun.run(), /no longer authorized/);
  const wrongAccount = foregroundFixture();
  wrongAccount.changeAccount();
  await assert.rejects(wrongAccount.run(), /does not match the admitted account/);
  assert.deepEqual(
    captured.map(({ rpc }) => rpc.id),
    [1],
  );
});

test("a replaced grant or changed run before the approved replay releases nothing", async () => {
  reply = ({ id }) => rpcResponse(id, challenge);
  for (const change of ["replaceGrant", "changeRun"] as const) {
    const f = foregroundFixture();
    f.onDeliveryRevalidation(async () => {
      f[change]();
    });
    await assert.rejects(f.run(), /Gmail read could not finish|Gmail connection changed/);
    assert.deepEqual(f.released, []);
  }
});

test("revocation during delivery revalidation blocks private data under the old grant", async () => {
  reply = ({ id }) => (id === 1 ? rpcResponse(id, challenge) : complete(id, message));
  const f = foregroundFixture();
  let revalidations = 0;
  f.onDeliveryRevalidation(async () => {
    // The first recheck guards the approved replay; revoke at delivery.
    if (++revalidations === 2) {
      f.retireGrant();
    }
  });
  await assert.rejects(f.run(), /Gmail connection changed/);
  assert.deepEqual(
    captured.map(({ rpc }) => rpc.id),
    [1, 2],
  );
  assert.deepEqual(f.released, []);
});
