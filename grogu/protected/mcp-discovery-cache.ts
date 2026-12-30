import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cancelUnreadResponseBody,
  readResponseTextPrefix,
} from "../../src/infra/http-response-body.js";

export type McpDiscoveryRequest = (
  body: string | undefined,
  headers: Headers,
  method?: "POST" | "DELETE",
) => Promise<Response>;
type Snapshot = {
  initialize: { request: string; result: Record<string, unknown> };
  list: Record<string, unknown>;
  at: number;
};

const maxEntries = 64;
const maxResponseBytes = 256 * 1024;
const refreshAfterMs = 60_000;
const expiresAfterMs = 5 * refreshAfterMs;

async function readResult(response: Response, field: string, authorization: string) {
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) {
    await cancelUnreadResponseBody(response);
    return undefined;
  }
  try {
    const { text, truncated } = await readResponseTextPrefix(response, maxResponseBytes);
    const token = authorization.replace(/^Bearer /u, "");
    if (truncated || (token && text.includes(token))) {
      return undefined;
    }
    const body: unknown = JSON.parse(text);
    if (isRecord(body) && body.jsonrpc === "2.0" && isRecord(body.result)) {
      const { result } = body;
      if (
        (field === "protocolVersion" && typeof result.protocolVersion === "string") ||
        (field === "tools" &&
          Array.isArray(result.tools) &&
          result.tools.length > 0 &&
          !result.nextCursor)
      ) {
        return result;
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

function reply(id: unknown, result: Record<string, unknown>) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

export function createMcpDiscoveryCache() {
  const entries = new Map<string, { credential: string; snapshot: Snapshot }>();
  const refreshing = new Set<string>();

  return {
    open(key: string) {
      let credential: string | undefined;
      let credentialChanged = false;
      let initialize: Snapshot["initialize"] | undefined;
      let cached: Snapshot | undefined;
      let live = false;
      let sessionId: string | null = null;
      let refreshList: string | undefined;
      const drop = () => {
        if (!credential || entries.get(key)?.credential === credential) {
          entries.delete(key);
        }
      };
      function save(snapshot: Snapshot) {
        if (!credential) {
          return;
        }
        entries.delete(key);
        entries.set(key, { credential, snapshot });
        if (entries.size > maxEntries) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) {
            entries.delete(oldest);
          }
        }
      }

      return {
        async request(body: string | undefined, headers: Headers, upstream: McpDiscoveryRequest) {
          const send: McpDiscoveryRequest = async (...args) => {
            try {
              return await upstream(...args);
            } catch (error) {
              drop();
              throw error;
            }
          };
          const authorization = headers.get("authorization") ?? "";
          const digest = createHash("sha256").update(authorization).digest("hex");
          if (credentialChanged || (credential && credential !== digest)) {
            credentialChanged = true;
            drop();
            return new Response("The MCP connection changed credentials. Start a new turn.", {
              status: 409,
            });
          }
          credential = digest;
          if (!body) {
            if (cached && !live && !sessionId) {
              return new Response(null, { status: 204 });
            }
            if (sessionId) {
              headers.set("mcp-session-id", sessionId);
            }
            return await send(undefined, headers, "DELETE");
          }
          const message: unknown = JSON.parse(body);
          if (!isRecord(message)) {
            return await send(body, headers);
          }
          if (message.method === "initialize") {
            const previous = entries.get(key);
            const now = Date.now();
            if (
              previous?.credential === credential &&
              now - previous.snapshot.at < expiresAfterMs
            ) {
              const prior = previous.snapshot;
              const original: unknown = JSON.parse(prior.initialize.request);
              if (
                isRecord(original) &&
                JSON.stringify(original.params) === JSON.stringify(message.params)
              ) {
                cached = prior;
                initialize = { request: body, result: prior.initialize.result };
                return reply(message.id, prior.initialize.result);
              }
            } else if (previous) {
              entries.delete(key);
            }
            const response = await send(body, headers);
            const result = await readResult(response.clone(), "protocolVersion", authorization);
            if (result) {
              initialize = { request: body, result };
            }
            live = response.ok;
            return response;
          }
          if (cached && message.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (cached && !live && message.method === "notifications/cancelled") {
            return new Response(null, { status: 202 });
          }
          if (cached && !live && message.method === "ping") {
            return reply(message.id, {});
          }
          if (
            initialize &&
            message.method === "tools/list" &&
            (!message.params ||
              (isRecord(message.params) && Object.keys(message.params).length === 0))
          ) {
            if (cached) {
              if (Date.now() - cached.at >= refreshAfterMs) {
                refreshList = body;
              }
              return reply(message.id, cached.list);
            }
            const response = await send(body, headers);
            const list = await readResult(response.clone(), "tools", authorization);
            if (list && !list.nextCursor) {
              cached = { initialize, list, at: Date.now() };
              save(cached);
            }
            return response;
          }
          if (cached && !live && initialize) {
            const openingHeaders = new Headers(headers);
            openingHeaders.delete("mcp-session-id");
            openingHeaders.delete("mcp-protocol-version");
            const opening = await send(initialize.request, openingHeaders);
            if (!opening.ok) {
              drop();
              return opening;
            }
            const result = await readResult(opening, "protocolVersion", authorization);
            if (
              typeof result?.protocolVersion !== "string" ||
              result.protocolVersion !== initialize.result.protocolVersion
            ) {
              drop();
              return new Response("The MCP server changed its session protocol. Try a new turn.", {
                status: 502,
              });
            }
            sessionId = opening.headers.get("mcp-session-id");
            if (sessionId) {
              headers.set("mcp-session-id", sessionId);
            }
            headers.set("mcp-protocol-version", result.protocolVersion);
            const notice = await send(
              '{"jsonrpc":"2.0","method":"notifications/initialized"}',
              headers,
            );
            if (!notice.ok) {
              drop();
              return notice;
            }
            await cancelUnreadResponseBody(notice);
            live = true;
          }
          if (sessionId) {
            headers.set("mcp-session-id", sessionId);
          }
          const response = await send(body, headers);
          if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status >= 500
          ) {
            drop();
          }
          return response;
        },
        invalidate: drop,
        get needsRefresh() {
          return refreshList !== undefined;
        },
        async refresh(authorization: string, send: McpDiscoveryRequest) {
          const previous = entries.get(key);
          if (
            !refreshList ||
            !initialize ||
            !previous ||
            previous.snapshot !== cached ||
            refreshing.has(key)
          ) {
            return;
          }
          if (createHash("sha256").update(authorization).digest("hex") !== previous.credential) {
            drop();
            return;
          }
          refreshing.add(key);
          const headers = new Headers({
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization,
          });
          const discardPrevious = () => {
            if (entries.get(key) === previous) {
              entries.delete(key);
            }
          };
          let id: string | null = null;
          try {
            const opening = await send(initialize.request, headers);
            id = opening.headers.get("mcp-session-id");
            const result = await readResult(opening, "protocolVersion", authorization);
            if (!result || typeof result.protocolVersion !== "string") {
              discardPrevious();
              return;
            }
            if (id) {
              headers.set("mcp-session-id", id);
            }
            headers.set("mcp-protocol-version", result.protocolVersion);
            const notice = await send(
              '{"jsonrpc":"2.0","method":"notifications/initialized"}',
              headers,
            );
            await cancelUnreadResponseBody(notice);
            if (!notice.ok) {
              discardPrevious();
              return;
            }
            const listed = await send(refreshList, headers);
            const list = await readResult(listed, "tools", authorization);
            if (entries.get(key) === previous) {
              if (list && !list.nextCursor) {
                save({ initialize: { request: initialize.request, result }, list, at: Date.now() });
              } else {
                drop();
              }
            }
          } catch (error) {
            discardPrevious();
            throw error;
          } finally {
            refreshing.delete(key);
            if (id) {
              headers.set("mcp-session-id", id);
              await cancelUnreadResponseBody(await send(undefined, headers, "DELETE"));
            }
          }
        },
      };
    },
  };
}
