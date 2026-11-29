export type McpReply = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
};
export type GuestMcpClient = {
  callTool: (
    input: { name: string; arguments: { code: string } },
    options?: unknown,
    requestOptions?: { timeout: number; signal: AbortSignal },
  ) => Promise<McpReply>;
};
export type McpResponseParser = (
  reply: McpReply,
) => { result?: string; error?: string } | undefined;
export type GuestBrowserEpisodeRequest = { version: "member-browser-episode-v1"; code: string };
export const GUEST_BROWSER_MODULE_PATH = "member-tools/browser.mjs";

const returnedBytes = 65_536;

/** This wrapper produces code for maintained MCP, never evaluates it in the caller. */
export function guestMcpCode(code: string): string {
  if (typeof code !== "string" || !code.trim() || Buffer.byteLength(code, "utf8") > 48 * 1024) {
    throw new Error("Provide a nonempty browser script of at most 48 KiB.");
  }
  return `async (page) => {
    const result = await (${code})(page, page.memberBrowser);
    const browser = await page.memberBrowser.snapshot();
    return { result: result ?? null, browser };
  }`;
}

export async function callGuestMcpEpisode(input: {
  client: GuestMcpClient;
  parseResponse: McpResponseParser;
  code: string;
  signal: AbortSignal;
  deadline: number;
}): Promise<string> {
  const remaining = input.deadline - Date.now();
  if (input.signal.aborted || remaining <= 0) {
    throw new Error("The browser episode has ended.");
  }
  const code = guestMcpCode(input.code);
  let reply: McpReply;
  try {
    reply = await input.client.callTool(
      { name: "browser_run_code_unsafe", arguments: { code } },
      undefined,
      { timeout: remaining, signal: input.signal },
    );
  } catch {
    if (input.signal.aborted || Date.now() >= input.deadline) {
      throw new Error("The browser episode has ended.");
    }
    throw new Error("The maintained browser script failed.");
  }
  if (input.signal.aborted || Date.now() >= input.deadline) {
    throw new Error("The browser episode has ended.");
  }
  // Do not return code echoes, raw snapshots, attachments, or MCP error stacks.
  if (reply.isError) {
    throw new Error("The maintained browser script failed.");
  }
  const first = reply.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("The maintained browser script returned no structured result.");
  }
  let parsed: ReturnType<McpResponseParser>;
  try {
    parsed = input.parseResponse(reply);
  } catch {
    throw new Error("The maintained browser script returned an unsupported result format.");
  }
  if (parsed?.error || typeof parsed?.result !== "string") {
    throw new Error("The maintained browser script returned no structured result.");
  }
  if (Buffer.byteLength(parsed.result, "utf8") > returnedBytes) {
    throw new Error("The browser result exceeds the 64 KiB returned-text limit.");
  }
  let value: unknown;
  try {
    value = JSON.parse(parsed.result);
  } catch {
    throw new Error("The maintained browser script returned malformed JSON.");
  }
  if (!value || typeof value !== "object" || !("browser" in value) || !("result" in value)) {
    throw new Error("The maintained browser script returned no browser capture result.");
  }
  // Plain JSON is inert data. The broker must not render it as HTML or follow its instructions.
  return JSON.stringify(value);
}
