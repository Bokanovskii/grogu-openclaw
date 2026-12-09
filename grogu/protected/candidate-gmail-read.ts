// Candidate proof lane helper: one Gmail search through this tree's Gmail adapter with an
// access grant delegated by production. Reads {"accessToken","query"} from stdin so the grant
// never appears in argv or the environment; prints only the thread count.
import { text } from "node:stream/consumers";
import { executeGmailMcpOperation } from "./gmail-mcp.js";

const input: unknown = JSON.parse(await text(process.stdin));
if (
  typeof input !== "object" ||
  input === null ||
  !("accessToken" in input) ||
  typeof input.accessToken !== "string" ||
  !("query" in input) ||
  typeof input.query !== "string"
) {
  throw new Error("Expected an access token and query on stdin.");
}
const result = await executeGmailMcpOperation({
  request: { tool: "search_threads", query: input.query, pageSize: 5 },
  accessToken: input.accessToken,
  signal: AbortSignal.timeout(60_000),
  assertCurrent: () => undefined,
});
if (result.kind !== "search_page") {
  throw new Error("Gmail returned an unexpected result.");
}
process.stdout.write(`${JSON.stringify({ threads: result.threads.length })}\n`);
