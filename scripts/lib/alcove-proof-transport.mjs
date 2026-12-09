// Do not retain a cause: Playwright errors can embed request headers in the message and stack.
export async function runAlcoveProofTransport(send) {
  try {
    return await send();
  } catch {
    throw new Error("Alcove proof transport failed.");
  }
}

export function alcoveProofFetch(input, init) {
  return runAlcoveProofTransport(() => fetch(input, init));
}
