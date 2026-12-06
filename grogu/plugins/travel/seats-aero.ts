import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const seatsAeroEndpoint = "https://seats.aero/mcp";
export const seatsAeroSource = Object.freeze({ title: "Seats.aero", url: "https://seats.aero/" });

const timeoutMs = 25_000;
const responseBytes = 256 * 1024;
const resultBytes = 20 * 1024;
const operations = new Set([
  "get_flights",
  "get_flight_details",
  "list_routes",
  "list_transfer_partners",
  "list_transfer_program_mileage_programs",
  "search_airports",
  "live_search",
  "get_deals",
  "get_united_upgrades",
]);

const parameters = Type.Object(
  {
    action: Type.Union([Type.Literal("discover"), Type.Literal("call")]),
    operation: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

export const seatsAeroToolDefinition = {
  name: "travel_awards",
  description:
    "Discover or use Seats.aero award flight and points lookup tools after reading Travel.",
  parameters,
};

type Quota = "allowed" | "member-limit" | "shared-limit";
type Invocation = { signal: AbortSignal; assertCurrent(): void };
type ErrorResult = { error: string };

export function createSeatsAeroTool(options: {
  credential: "anonymous" | ((signal: AbortSignal) => Promise<string>);
  reserve(operation: string, invocation: Invocation): Promise<Quota>;
  onSource(): Promise<void>;
  fetch?: FetchLike;
}) {
  const discovered = new Set<string>();
  let catalog: string | undefined;
  const fetchProvider = options.fetch ?? globalThis.fetch;
  return {
    ...seatsAeroToolDefinition,
    async execute(raw: unknown, invocation: Invocation): Promise<string> {
      const reply = (value: unknown) => JSON.stringify(value);
      const fail = (error: string): ErrorResult => ({ error });
      if (!Value.Check(parameters, raw) || Buffer.byteLength(reply(raw)) > 8 * 1024) {
        return reply(fail("Invalid Travel request."));
      }
      const { action, operation, arguments: args } = raw;
      if (action === "discover") {
        if (operation !== undefined || args !== undefined) {
          return reply(fail("Discover does not accept an operation or arguments."));
        }
        if (catalog !== undefined) {
          invocation.signal.throwIfAborted();
          invocation.assertCurrent();
          return catalog;
        }
      } else if (!operation || !args || !operations.has(operation) || !discovered.has(operation)) {
        return reply(fail("Discover available Seats.aero tools in this turn before calling one."));
      }

      const signal = AbortSignal.any([invocation.signal, AbortSignal.timeout(timeoutMs)]);
      const check = () => {
        signal.throwIfAborted();
        invocation.assertCurrent();
      };
      check();
      const allowance = await options.reserve(operation ?? "discover", {
        signal,
        assertCurrent: check,
      });
      check();
      if (allowance !== "allowed") {
        return reply(
          fail(
            allowance === "member-limit"
              ? "You reached your daily Seats.aero limit. Try again tomorrow (UTC)."
              : "Alcove reached its shared daily Seats.aero limit. Try again tomorrow (UTC).",
          ),
        );
      }
      const [sdk, http] = await Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
      ]);
      let token: string | undefined;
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
      try {
        await client.connect(transport, { signal, timeout: timeoutMs });
        check();
        if (action === "discover") {
          const { tools } = await client.listTools(undefined, { signal, timeout: timeoutMs });
          check();
          const offered = tools
            .filter(
              ({ name, annotations }) => operations.has(name) && annotations?.readOnlyHint === true,
            )
            .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
          const output = reply({ tools: offered });
          if (Buffer.byteLength(output) > resultBytes || (token && output.includes(token))) {
            return reply(fail("Seats.aero returned a catalog Alcove cannot show."));
          }
          for (const { name } of offered) {
            discovered.add(name);
          }
          catalog = output;
          return output;
        }
        if (!operation || !args) {
          throw new Error("Missing Seats.aero operation.");
        }
        const result = await client.callTool({ name: operation, arguments: args }, undefined, {
          signal,
          timeout: timeoutMs,
        });
        check();
        if (result.isError || !result.structuredContent) {
          return reply(
            fail("Seats.aero could not complete that request. Check the travel inputs."),
          );
        }
        const output = reply({ source: seatsAeroSource, result: result.structuredContent });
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
        if (signal.aborted) {
          return reply(fail("Seats.aero did not respond in time."));
        }
        const status = error instanceof http.StreamableHTTPError ? error.code : undefined;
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
