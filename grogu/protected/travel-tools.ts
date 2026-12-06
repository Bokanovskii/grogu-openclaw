import { createSeatsAeroTool, seatsAeroSource } from "../plugins/travel/seats-aero.js";
import { reserveSeatsAeroUsage } from "./seats-aero-usage.js";
import type { ProtectedTurn } from "./turns.js";

export type ProtectedTravelTool = ReturnType<typeof createSeatsAeroTool>;
export type ProtectedTravelTurn = Pick<
  ProtectedTurn,
  | "profileId"
  | "sources"
  | "revalidate"
  | "assertCurrent"
  | "travelEligible"
  | "automationDraft"
  | "toolFailure"
>;

export function createProtectedTravelTools(stateDir: string) {
  return (turn: ProtectedTravelTurn): ProtectedTravelTool | undefined => {
    if (!turn.travelEligible || turn.automationDraft) {
      return undefined;
    }
    return createSeatsAeroTool({
      async credential(signal) {
        const [{ resolveTravelOAuthIdentity }, { resolveMcpOAuthAccessToken }] = await Promise.all([
          import("./travel-oauth.js"),
          import("../../src/agents/mcp-oauth.js"),
        ]);
        await turn.revalidate();
        signal.throwIfAborted();
        turn.assertCurrent();
        return await resolveMcpOAuthAccessToken({
          identity: resolveTravelOAuthIdentity(),
          signal,
        });
      },
      async onCredentialRejected(rejectedAccessToken, invocation) {
        const [{ resolveTravelOAuthIdentity }, { recordMcpOAuthAuthorizationRequired }] =
          await Promise.all([import("./travel-oauth.js"), import("../../src/agents/mcp-oauth.js")]);
        await turn.revalidate();
        invocation.signal.throwIfAborted();
        invocation.assertCurrent();
        turn.assertCurrent();
        await recordMcpOAuthAuthorizationRequired({
          identity: resolveTravelOAuthIdentity(),
          rejectedAccessToken,
          signal: invocation.signal,
        });
      },
      async reserve(tool, invocation) {
        await turn.revalidate();
        const assertCurrent = () => {
          invocation.assertCurrent();
          turn.assertCurrent();
        };
        assertCurrent();
        return await reserveSeatsAeroUsage(
          stateDir,
          {
            profileId: turn.profileId,
            tool: tool ?? "discover",
            live: tool !== undefined,
            now: Date.now(),
          },
          { assertCurrent, signal: invocation.signal },
        );
      },
      async onSource() {
        await turn.revalidate();
        turn.assertCurrent();
        await turn.sources([seatsAeroSource]);
      },
      onFailure: (status) => turn.toolFailure?.(seatsAeroSource.title, status),
    });
  };
}
