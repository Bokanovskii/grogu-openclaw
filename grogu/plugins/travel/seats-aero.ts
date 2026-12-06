import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  isSeatsAeroOperationName,
  seatsAeroOperationNamePattern,
  seatsAeroToolName,
} from "./index.ts";

export const seatsAeroEndpoint = "https://seats.aero/mcp";
export const seatsAeroSource = Object.freeze({ title: "Seats.aero", url: "https://seats.aero/" });

const timeoutMs = 25_000;
const responseBytes = 256 * 1024;
const resultBytes = 20 * 1024;
const catalogTtlMs = 60_000;
const catalogPageLimit = 8;

const parameters = Type.Object(
  {
    action: Type.Union([Type.Literal("discover"), Type.Literal("call")]),
    operation: Type.Optional(Type.String({ pattern: seatsAeroOperationNamePattern })),
    arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

export const seatsAeroToolDefinition = {
  name: seatsAeroToolName,
  description:
    "Discover or use Seats.aero award flight and points lookup tools after reading Travel.",
  parameters,
};

type Quota = "allowed" | "member-limit" | "shared-limit";
type Invocation = { signal: AbortSignal; assertCurrent(): void };
type Catalog = {
  expiresAt: number;
  tools: Pick<Tool, "name" | "description" | "inputSchema">[];
};

function isCatalogError(text: string): boolean {
  return /\b(?:unknown tool|tool(?: [\w.-]+)? not found|no such tool|invalid (?:arguments|params|parameters)|schema (?:mismatch|validation))\b/iu.test(
    text,
  );
}

export function createSeatsAeroTool(options: {
  credential: "anonymous" | ((signal: AbortSignal) => Promise<string>);
  onCredentialRejected?(token: string, invocation: Invocation): Promise<void>;
  reserve(operation: string | undefined, invocation: Invocation): Promise<Quota>;
  onSource(): Promise<void>;
  onFailure?(httpStatus?: number): void;
  fetch?: FetchLike;
}) {
  let catalog: Catalog | undefined;
  const fetchProvider = options.fetch ?? globalThis.fetch;
  return {
    ...seatsAeroToolDefinition,
    async execute(raw: unknown, invocation: Invocation): Promise<string> {
      const reply = (value: unknown) => JSON.stringify(value);
      const fail = (error: string) => ({ error });
      if (!Value.Check(parameters, raw) || Buffer.byteLength(reply(raw)) > 8 * 1024) {
        return reply(fail("Invalid Travel request."));
      }
      const { action, operation, arguments: args } = raw;
      invocation.signal.throwIfAborted();
      invocation.assertCurrent();
      const current = catalog && catalog.expiresAt > Date.now() ? catalog : undefined;
      if (action === "discover" && (operation !== undefined || args !== undefined)) {
        return reply(fail("Discover does not accept an operation or arguments."));
      }
      if (action === "discover" && current) {
        return reply({ tools: current.tools });
      }
      if (action === "call" && (!operation || !args || !catalog)) {
        return reply(fail("Discover available Seats.aero tools in this turn before calling one."));
      }

      const signal = AbortSignal.any([invocation.signal, AbortSignal.timeout(timeoutMs)]);
      const check = () => {
        signal.throwIfAborted();
        invocation.assertCurrent();
      };
      const reserve = async (name?: string) => {
        check();
        const allowance = await options.reserve(name, { signal, assertCurrent: check });
        check();
        return allowance === "allowed"
          ? undefined
          : reply(
              fail(
                allowance === "member-limit"
                  ? "You reached your daily Seats.aero limit. Try again tomorrow (UTC)."
                  : "Alcove reached its shared daily Seats.aero limit. Try again tomorrow (UTC).",
              ),
            );
      };
      const matches = async (available: Catalog | undefined) => {
        const tool = available?.tools.find((entry) => entry.name === operation);
        if (!tool) {
          return false;
        }
        const { createMcpJsonSchemaValidator } =
          await import("../../../src/agents/mcp-json-schema-validator.js");
        try {
          return createMcpJsonSchemaValidator().getValidator(tool.inputSchema)(args).valid;
        } catch {
          return false;
        }
      };
      const needsCatalog = action === "discover" || !(await matches(current));
      const denied = await reserve(needsCatalog ? undefined : operation);
      if (denied) {
        return denied;
      }
      const [sdk, http, { CallToolResultSchema, ErrorCode, McpError }] = await Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
        import("@modelcontextprotocol/sdk/types.js"),
      ]);
      let token: string | undefined;
      let rejected = false;
      if (options.credential !== "anonymous") {
        try {
          token = await options.credential(signal);
        } catch {
          check();
          return reply(
            fail("The Seats.aero Pro connection is unavailable. Ask the operator to check it."),
          );
        }
        if (!token) {
          return reply(
            fail("The Seats.aero Pro connection is unavailable. Ask the operator to check it."),
          );
        }
      }
      const transport = new http.StreamableHTTPClientTransport(new URL(seatsAeroEndpoint), {
        fetch: async (url, init) => {
          check();
          if (new URL(url).href !== seatsAeroEndpoint) {
            throw new Error("Unexpected Seats.aero destination.");
          }
          const headers = new Headers(init?.headers);
          headers.delete("authorization");
          headers.delete("cookie");
          if (token) {
            headers.set("authorization", `Bearer ${token}`);
          }
          const response = await fetchProvider(url, {
            ...init,
            headers,
            credentials: "omit",
            redirect: "error",
            signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          });
          if (!response.ok) {
            if (
              response.status === 401 ||
              (response.status === 403 &&
                /\binsufficient_scope\b/u.test(response.headers.get("www-authenticate") ?? ""))
            ) {
              rejected = true;
            }
            await response.body?.cancel();
            return new Response(null, { status: response.status });
          }
          const body = response.body
            ? await readResponseWithLimit(response, responseBytes, { signal })
            : null;
          return new Response(body && new Uint8Array(body), {
            status: response.status,
            headers: response.headers,
          });
        },
      });
      const client = new sdk.Client({ name: "Alcove Travel", version: "1" });
      const refresh = async (): Promise<Catalog> => {
        const tools: Catalog["tools"] = [];
        let cursor: string | undefined;
        for (let page = 0; page < catalogPageLimit; page++) {
          const listed = await client.listTools(cursor ? { cursor } : undefined, {
            signal,
            timeout: timeoutMs,
          });
          check();
          for (const { name, description, inputSchema, annotations } of listed.tools) {
            if (
              isSeatsAeroOperationName(name) &&
              annotations?.readOnlyHint === true &&
              annotations.destructiveHint !== true
            ) {
              tools.push({ name, description, inputSchema });
            }
          }
          const output = reply({ tools });
          if (Buffer.byteLength(output) > resultBytes || (token && output.includes(token))) {
            throw new Error("Seats.aero returned a catalog Alcove cannot show.");
          }
          cursor = listed.nextCursor;
          if (!cursor) {
            return (catalog = { expiresAt: Date.now() + catalogTtlMs, tools });
          }
        }
        throw new Error("Seats.aero returned too many catalog pages.");
      };
      const refreshAfterError = async () => {
        catalog = undefined;
        const limit = await reserve();
        if (limit) {
          return limit;
        }
        return reply({
          error:
            "Seats.aero rejected that tool or its arguments. Use the current catalog to try again.",
          tools: (await refresh()).tools,
        });
      };
      try {
        await client.connect(transport, { signal, timeout: timeoutMs });
        check();
        if (action === "discover") {
          return reply({ tools: (await refresh()).tools });
        }
        if (!operation || !args) {
          throw new Error("Missing Seats.aero operation.");
        }
        if (needsCatalog) {
          const updated = await refresh();
          if (!(await matches(updated))) {
            return reply({
              error: updated.tools.some(({ name }) => name === operation)
                ? "The arguments do not match the current Seats.aero schema."
                : "That tool is not in the current Seats.aero catalog.",
              tools: updated.tools,
            });
          }
          const limit = await reserve(operation);
          if (limit) {
            return limit;
          }
        }
        const result = await client
          .callTool({ name: operation, arguments: args }, CallToolResultSchema, {
            signal,
            timeout: timeoutMs,
          })
          .then((response) => CallToolResultSchema.parse(response))
          .catch((error: unknown) => {
            if (
              error instanceof McpError &&
              (error.code === ErrorCode.MethodNotFound ||
                error.code === ErrorCode.InvalidParams ||
                isCatalogError(error.message))
            ) {
              return undefined;
            }
            throw error;
          });
        check();
        if (
          !result ||
          (result.isError &&
            result.content.some((item) => item.type === "text" && isCatalogError(item.text)))
        ) {
          return await refreshAfterError();
        }
        const payload =
          result.structuredContent ??
          result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
        if (result.isError) {
          options.onFailure?.();
          return reply(
            fail("Seats.aero could not complete that request. Check the travel inputs."),
          );
        }
        const output = reply({ source: seatsAeroSource, result: payload });
        if (Buffer.byteLength(output) > resultBytes || (token && output.includes(token))) {
          return reply(
            fail("Seats.aero returned a result Alcove cannot show. Narrow the request."),
          );
        }
        await options.onSource();
        check();
        return output;
      } catch (error) {
        invocation.signal.throwIfAborted();
        invocation.assertCurrent();
        const status = error instanceof http.StreamableHTTPError ? error.code : undefined;
        options.onFailure?.(status);
        if (signal.aborted) {
          return reply(fail("Seats.aero did not respond in time."));
        }
        if (rejected) {
          if (token) {
            await options.onCredentialRejected?.(token, invocation);
          }
          return reply(
            fail("Seats.aero refused the connection. Ask the owner to reconnect in Settings."),
          );
        }
        return reply(
          fail(
            status === 429
              ? "Seats.aero rate limited the request. Try again later."
              : status === 401 || status === 403
                ? "Seats.aero refused the connection. Ask the operator to check it."
                : "Seats.aero did not complete the request. Try again later.",
          ),
        );
      } finally {
        await transport.close();
      }
    },
  };
}
