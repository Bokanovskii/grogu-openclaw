import { parseRetryAfterHeadersSeconds } from "@openclaw/ai/internal/retry-after";
import { sleepWithAbort } from "../../packages/retry/src/index.js";

/** Only retry an HTTP rejection, never an accepted response or an ambiguous transport failure. */
export async function retryRejectedModelRequest(
  send: (retry: boolean) => Promise<Response>,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const deadline = performance.now() + 60_000;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const response = await send(attempt > 0);
    if (response.status !== 429 && response.status !== 503) {
      return response;
    }
    const delay = Math.max(
      500 * 2 ** attempt,
      Math.ceil((parseRetryAfterHeadersSeconds(response.headers) ?? 0) * 1_000),
    );
    if (
      attempt === 2 ||
      delay >= deadline - performance.now() ||
      response.headers.get("x-should-retry") === "false"
    ) {
      // Do not let an SDK open a second retry budget after the host returns this rejection.
      const headers = new Headers(response.headers);
      headers.set("x-should-retry", "false");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    await response.body?.cancel();
    await sleepWithAbort(delay, signal);
  }
}
