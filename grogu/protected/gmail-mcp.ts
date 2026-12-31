import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import {
  isMcpHttpResponseTooLargeError,
  OpenClawStreamableHTTPClientTransport,
} from "../../src/agents/mcp-http-transport.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import {
  cancelUnreadResponseBody,
  readResponseWithLimit,
} from "../../src/infra/http-response-body.js";
import { fetchWithSsrFGuard } from "../../src/infra/net/fetch-guard.js";
import { wrapGuardedBodyStream } from "../../src/infra/net/guarded-body-stream.js";
import { isPlainObject } from "../../src/infra/plain-object.js";
import { isTransientNetworkError } from "../../src/infra/retryable-network-errors.js";
import {
  gmailProviderErrorReasons,
  gmailProviderErrorStatuses,
  gmailProviderRpcErrorCodes,
  type GmailBadRequestField,
  type GmailSearchProgress,
} from "./gmail-search-diagnostics.js";

const ENDPOINT = "https://gmailmcp.googleapis.com/mcp/v1";
const PROTOCOL_VERSION = "2026-07-28";
const TOOL_CALL_METHOD = "tools/call";
const REQUEST_TIMEOUT_MS = 30_000;
const ERROR_BODY_MAX_BYTES = 8 * 1024;
const ERROR_BODY_TIMEOUT_MS = 100;
const CLIENT_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "OpenClaw Alcove", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
const id = z.string().min(1);
const requestSchema = z.discriminatedUnion("tool", [
  z.strictObject({
    tool: z.literal("search_threads"),
    query: z.string().optional(),
    pageSize: z.number().int().min(1).max(50).optional(),
    pageToken: id.optional(),
    view: z.literal("THREAD_VIEW_SUMMARY").optional(),
  }),
  z.strictObject({ tool: z.literal("get_thread"), threadId: id }),
  z.strictObject({ tool: z.literal("get_message"), messageId: id }),
]);

const messagePreview = z.object({
  id,
  threadId: id.optional(),
  subject: z.string().optional(),
  snippet: z.string().optional(),
  sender: z.string().optional(),
  toRecipients: z.array(z.string()).optional(),
  ccRecipients: z.array(z.string()).optional(),
  date: z.string().optional(),
  labelIds: z.array(z.string()).optional(),
});
const message = messagePreview.extend({ plaintextBody: z.string().optional() });
const threadMetadata = z.object({ id, messageCount: z.number().int().nonnegative().optional() });
const searchPage = z.strictObject({
  threads: z
    .array(threadMetadata.extend({ messages: z.array(messagePreview).max(5).optional() }))
    .optional(),
  nextPageToken: id.optional(),
  resultCountEstimate: z.string().regex(/^\d+$/).optional(),
  omittedContent: z
    .object({
      omittedReasonCounts: z.array(
        z.object({
          reason: z.enum([
            "OMISSION_REASON_UNSPECIFIED",
            "SPAM",
            "CONFIDENTIAL",
            "ENCRYPTED",
            "SUSPICIOUS_SENDER",
            "SUSPICIOUS_CONTENT",
            "PROMPT_INJECTION_SUSPECTED",
            "DATA_PROTECTION_POLICY",
          ]),
          omittedCount: z.number().int().positive(),
        }),
      ),
    })
    .optional(),
});
const thread = threadMetadata.extend({ messages: z.array(message) });
const resultEnvelope = z.object({
  resultType: z.literal("complete"),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  content: z.array(z.unknown()).optional(),
});
const textContent = z.object({ type: z.literal("text"), text: z.string() });
const approvalChallenge = z.object({
  resultType: z.literal("input_required"),
  requestState: id,
  inputRequests: z.strictObject({
    approval_choice: z.object({
      method: z.literal("elicitation/create"),
      params: z.object({
        mode: z.literal("form"),
        message: id,
        requestedSchema: z.object({
          type: z.literal("object"),
          required: z.tuple([z.literal("approval_choice")]),
          properties: z.strictObject({
            approval_choice: z.object({
              type: z.literal("string"),
              title: z.string().optional(),
              enum: z.array(id),
              enumNames: z.array(z.string()).optional(),
            }),
          }),
        }),
      }),
    }),
  }),
});

const providerErrorEnvelope = z.object({
  jsonrpc: z.unknown().optional(),
  error: z.object({
    code: z.literal([...gmailProviderRpcErrorCodes, "other"]).catch("other"),
    status: z.enum(gmailProviderErrorStatuses).catch("other"),
    details: z.array(z.unknown()).catch([]),
  }),
});
const googleErrorInfoType = "type.googleapis.com/google.rpc.ErrorInfo";
const googleErrorInfo = z.object({
  "@type": z.literal(googleErrorInfoType),
  domain: z.literal("googleapis.com"),
  reason: z.enum(gmailProviderErrorReasons).catch("other"),
});
const googleBadRequestType = "type.googleapis.com/google.rpc.BadRequest";
const googleBadRequest = z.object({
  fieldViolations: z.array(z.unknown()),
});
const gmailBadRequestFieldAliases: ReadonlyMap<string, GmailBadRequestField> = new Map([
  ["method", "method"],
  ["params.name", "tool-name"],
  ["params.arguments", "arguments"],
  ["params._meta", "metadata"],
  ["query", "query"],
  ["params.arguments.query", "query"],
  ["view", "view"],
  ["params.arguments.view", "view"],
  ["pageSize", "pagination"],
  ["params.arguments.pageSize", "pagination"],
  ["pageToken", "pagination"],
  ["params.arguments.pageToken", "pagination"],
  ["messageId", "message-id"],
  ["params.arguments.messageId", "message-id"],
  ["threadId", "thread-id"],
  ["params.arguments.threadId", "thread-id"],
  ["messageFormat", "message-format"],
  ["params.arguments.messageFormat", "message-format"],
  ["params.requestState", "request-state"],
  ["params.inputResponses", "input-responses"],
]);

type GmailMcpRequest = z.infer<typeof requestSchema>;

/** The broker supplies a credential and live authority bound to this exact operation. */
export type AdmittedGmailMcpOperation = Readonly<{
  request: Readonly<GmailMcpRequest>;
  accessToken: string;
  signal: AbortSignal;
  assertCurrent: () => undefined;
  revalidateCurrent?: () => Promise<void>;
  diagnostics?: Omit<GmailSearchProgress, "stage">;
  /** Rechecks the grant before replaying an auto-approved read. */
  revalidateApproval?: () => Promise<void>;
}>;

function providerCall(request: GmailMcpRequest) {
  switch (request.tool) {
    case "search_threads": {
      const { query, pageSize, pageToken, view = "THREAD_VIEW_MINIMAL" } = request;
      return {
        name: request.tool,
        arguments: { query, pageSize, pageToken, view },
      };
    }
    case "get_thread":
      return {
        name: request.tool,
        arguments: { threadId: request.threadId, messageFormat: "PLAIN_TEXT" },
      };
    case "get_message":
      return {
        name: request.tool,
        arguments: { messageId: request.messageId, messageFormat: "PLAIN_TEXT" },
      };
  }
}

class GmailProviderToolError extends Error {}

export function projectGmailResult(request: GmailMcpRequest, result: unknown) {
  const envelope = resultEnvelope.parse(result);
  if (envelope.isError) {
    throw new GmailProviderToolError("Gmail MCP tool returned an error.");
  }
  // MCP also permits a JSON-serialized text result for clients without structured output.
  const value: unknown =
    envelope.structuredContent ??
    JSON.parse(textContent.parse(z.tuple([z.unknown()]).parse(envelope.content)[0]).text);
  switch (request.tool) {
    case "search_threads": {
      const { threads = [], ...page } = searchPage.parse(value);
      return {
        kind: "search_page" as const,
        ...page,
        threads: threads.map(({ messages = [], ...preview }) =>
          Object.assign(preview, { messagePreview: messages }),
        ),
      };
    }
    case "get_thread": {
      const projected = thread.parse(value);
      if (projected.id !== request.threadId) {
        throw new Error("Gmail MCP returned a different thread.");
      }
      return { kind: "thread" as const, ...projected };
    }
    case "get_message": {
      const projected = message.parse(value);
      if (projected.id !== request.messageId) {
        throw new Error("Gmail MCP returned a different message.");
      }
      return { kind: "message" as const, ...projected };
    }
  }
}

async function observeProviderError(
  response: Response,
  requestSignal: AbortSignal,
  diagnostics: NonNullable<AdmittedGmailMcpOperation["diagnostics"]>,
) {
  if (
    !response.body ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
  ) {
    return;
  }
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(ERROR_BODY_TIMEOUT_MS)]);
  let payload: unknown;
  try {
    const body = await readResponseWithLimit(response, ERROR_BODY_MAX_BYTES, { signal });
    signal.throwIfAborted();
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    // Use the header-only classification for unreadable, incomplete or malformed bodies.
    return;
  }
  const envelope = providerErrorEnvelope.safeParse(payload);
  if (!envelope.success) {
    return;
  }
  const { code, status, details } = envelope.data.error;
  const errorInfo = details.filter(
    (detail) => isPlainObject(detail) && detail["@type"] === googleErrorInfoType,
  );
  const info = errorInfo.length === 1 ? googleErrorInfo.safeParse(errorInfo[0]) : undefined;
  const badRequests = details.filter(
    (detail) => isPlainObject(detail) && detail["@type"] === googleBadRequestType,
  );
  const badRequest =
    badRequests.length === 1 ? googleBadRequest.safeParse(badRequests[0]) : undefined;
  const fields = new Set<GmailBadRequestField>();
  if (badRequest?.success) {
    for (const violation of badRequest.data.fieldViolations) {
      const field = isPlainObject(violation) ? violation.field : undefined;
      fields.add(
        (typeof field === "string" ? gmailBadRequestFieldAliases.get(field) : undefined) ?? "other",
      );
    }
  }
  diagnostics.providerError({
    status,
    reason: info?.success ? info.data.reason : "other",
    rpcCode: envelope.data.jsonrpc === "2.0" ? code : "other",
    badRequestFields: fields.size > 0 ? [...fields] : ["other"],
  });
}

// Google's stateless 2026-07-28 protocol uses neither initialize nor a server callback.
// The shared transport still owns JSON/SSE framing and response size limits.
async function postGmailTool(
  fetchGmail: FetchLike,
  operationSignal: AbortSignal,
  rpcId: number,
  params: Record<string, unknown>,
  diagnostics: AdmittedGmailMcpOperation["diagnostics"],
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = AbortSignal.any([operationSignal, timeout]);
  const body: { end?: "empty-body" | "stream-ended" | "body-read-failed" } = {};
  let receivedBody = false;
  let replyFailure: "provider-error" | "invalid-reply" | undefined;
  const transport = new OpenClawStreamableHTTPClientTransport(new URL(ENDPOINT), {
    observeBodyEnd(end) {
      body.end = end;
    },
    fetch: async (input, init) => {
      const response = await fetchGmail(input, {
        ...init,
        signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
      });
      receivedBody = true;
      return response;
    },
  });
  const response = Promise.withResolvers<unknown>();
  // The MCP transport exposes callbacks, not EventTarget events.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  transport.onerror = response.reject;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  transport.onmessage = (reply) => {
    if ("id" in reply && reply.id === rpcId && "result" in reply) {
      response.resolve(reply.result);
    } else {
      replyFailure =
        "error" in reply && (!("id" in reply) || reply.id === undefined || reply.id === rpcId)
          ? "provider-error"
          : "invalid-reply";
      response.reject(new Error("Invalid Gmail MCP RPC response."));
    }
  };
  transport.setProtocolVersion(PROTOCOL_VERSION);
  try {
    try {
      await transport.start();
      return await racePromiseWithAbortSignal(
        Promise.all([
          transport.send({ jsonrpc: "2.0", id: rpcId, method: TOOL_CALL_METHOD, params }),
          response.promise,
        ]).then(([, result]) => result),
        signal,
      );
    } finally {
      await transport.close();
    }
  } catch (error) {
    if (timeout.aborted && signal.reason === timeout.reason) {
      // The SDK silently waits past a clean SSE close without a matching result.
      if (body.end === "empty-body" || body.end === "stream-ended") {
        diagnostics?.parsed(body.end);
      } else {
        diagnostics?.timedOut("provider");
      }
    } else if (receivedBody) {
      if (signal.aborted) {
        diagnostics?.parsed("authority-canceled");
      } else if (replyFailure) {
        diagnostics?.parsed(replyFailure);
      } else if (isMcpHttpResponseTooLargeError(error)) {
        diagnostics?.parsed("too-large");
      } else if (body.end === "empty-body" || body.end === "body-read-failed") {
        diagnostics?.parsed(body.end);
      } else if (
        error instanceof SyntaxError ||
        (error instanceof StreamableHTTPError && error.code === -1)
      ) {
        diagnostics?.parsed("not-json");
      } else if (error instanceof z.ZodError) {
        diagnostics?.parsed("invalid-reply");
      } else {
        diagnostics?.parsed("transport-failed");
      }
    }
    throw error;
  }
}

/** Every Gmail read is approved: answer Google's per-read prompt with a single-read grant. */
function approveGmailRead(operation: AdmittedGmailMcpOperation, result: unknown) {
  const challenge = approvalChallenge.safeParse(result);
  if (!challenge.success) {
    operation.diagnostics?.parsed("invalid-approval");
    throw new Error("Gmail MCP sent an unsupported approval request.");
  }
  const choice =
    challenge.data.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice;
  // Grant this read only; do not save a new Google approval preference.
  if (!choice.enum.includes("ALLOW_ONCE")) {
    operation.diagnostics?.parsed("invalid-approval");
    throw new Error("Gmail MCP did not offer approval for a single read.");
  }
  operation.diagnostics?.parsed("approval");
  return {
    requestState: challenge.data.requestState,
    inputResponses: {
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    },
  };
}

/** Provider adapter for an already admitted Gmail operation. */
export async function executeGmailMcpOperation(operation: AdmittedGmailMcpOperation) {
  const request = requestSchema.safeParse(operation.request);
  if (!request.success) {
    throw new Error("Unsupported or invalid Gmail MCP operation.");
  }
  const { accessToken, signal, diagnostics } = operation;
  if (typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken)) {
    throw new Error("Gmail MCP requires an admitted access token.");
  }
  const assertCurrent = () => {
    if (signal.aborted) {
      diagnostics?.parsed("authority-canceled");
      throw new Error("Gmail MCP operation is no longer authorized.");
    }
    try {
      if (operation.assertCurrent() !== undefined) {
        throw new Error("Expected synchronous operation authority.");
      }
    } catch {
      diagnostics?.parsed("authority-check");
      throw new Error("Gmail MCP operation is no longer authorized.");
    }
  };
  const fetchGmail: FetchLike = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== ENDPOINT || init?.method !== "POST") {
      throw new Error("Unexpected Gmail MCP HTTP request.");
    }
    if (operation.revalidateCurrent) {
      await operation.revalidateCurrent();
      assertCurrent();
    }
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    // SDK 1.32 does not mirror the standard 2026-07-28 request metadata headers.
    headers.set("mcp-method", TOOL_CALL_METHOD);
    headers.set("mcp-name", request.data.tool);
    const requestSignal = init.signal ?? signal;
    const { response, release } = await fetchWithSsrFGuard({
      url,
      init: { ...init, headers },
      signal: requestSignal,
      maxRedirects: 0,
      requireHttps: true,
      capture: false,
      beforeRequest: assertCurrent,
    }).catch((error: unknown) => {
      if (!requestSignal.aborted && isTransientNetworkError(error)) {
        diagnostics?.providerNetworkFailed();
      }
      throw error;
    });
    diagnostics?.providerResponse(response.status);
    if (!response.ok) {
      try {
        if (diagnostics && response.status >= 400 && response.status <= 599) {
          await observeProviderError(response, requestSignal, diagnostics);
        }
      } finally {
        void cancelUnreadResponseBody(response);
        await release();
      }
      // The SDK can include failed response bodies in its errors.
      throw new Error("Gmail MCP returned an unsuccessful HTTP response.");
    }
    if (!response.body || response.status === 202) {
      diagnostics?.parsed("empty-body");
      void cancelUnreadResponseBody(response);
      await release();
      throw new Error("Gmail MCP returned no response body.");
    }
    try {
      const body = wrapGuardedBodyStream({
        body: response.body,
        cleanup: release,
        signal: requestSignal,
      });
      return new Response(body, {
        status: response.status,
        headers: response.headers,
      });
    } catch (error) {
      diagnostics?.parsed("transport-failed");
      await release();
      throw error;
    }
  };

  const revalidateAfterResponse = async (
    reason: "authority-response-revalidation" | "authority-approval-revalidation",
    revalidate?: () => Promise<void>,
  ) => {
    try {
      await revalidate?.();
    } catch {
      diagnostics?.parsed(reason);
      throw new Error("Gmail MCP operation is no longer authorized.");
    }
    assertCurrent();
  };
  const call = { ...providerCall(request.data), _meta: CLIENT_META };
  const post = async (rpcId: 1 | 2, params: Record<string, unknown>) => {
    diagnostics?.providerRequest(rpcId === 1 ? "initial-tool-call" : "approval-replay");
    let result: unknown;
    try {
      result = await postGmailTool(fetchGmail, signal, rpcId, params, diagnostics);
    } catch {
      assertCurrent();
      throw new Error("Gmail MCP request failed. Check the connection and provider access.");
    }
    await revalidateAfterResponse("authority-response-revalidation", operation.revalidateCurrent);
    return result;
  };
  assertCurrent();
  let result = await post(1, call);
  if (z.object({ resultType: z.literal("input_required") }).safeParse(result).success) {
    const approval = approveGmailRead(operation, result);
    await revalidateAfterResponse("authority-approval-revalidation", operation.revalidateApproval);
    result = await post(2, { ...call, ...approval });
  }
  try {
    const projected = projectGmailResult(request.data, result);
    diagnostics?.parsed("result");
    return projected;
  } catch (error) {
    diagnostics?.parsed(
      error instanceof GmailProviderToolError ? "provider-error" : "schema-mismatch",
    );
    // SDK, schema and provider errors can contain mail content or credentials.
    // oxlint-disable-next-line eslint/preserve-caught-error
    throw new Error("Gmail MCP rejected the request or returned an invalid response.");
  }
}
