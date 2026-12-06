import {
  createSeatsAeroTool,
  seatsAeroEndpoint,
  seatsAeroSource,
} from "../plugins/travel/seats-aero.js";
import { reserveSeatsAeroUsage } from "./seats-aero-usage.js";
import type { ProtectedTurn } from "./turns.js";

const serverName = "alcove-travel-seats-aero";
const scopes = "seats.reference.read seats.awards.read seats.awards.live";

export type ProtectedTravelTool = ReturnType<typeof createSeatsAeroTool>;
export type ProtectedTravelTurn = Pick<
  ProtectedTurn,
  | "profileId"
  | "sources"
  | "revalidate"
  | "assertCurrent"
  | "travelEligible"
  | "privateReplay"
  | "automationDraft"
  | "automationContextAccess"
>;

export function createProtectedTravelTools(stateDir: string) {
  return (turn: ProtectedTravelTurn): ProtectedTravelTool | undefined => {
    if (
      !turn.travelEligible ||
      turn.privateReplay ||
      turn.automationDraft ||
      turn.automationContextAccess !== undefined
    ) {
      return undefined;
    }
    return createSeatsAeroTool({
      async credential(signal) {
        const [{ operatorMcpOAuthIdentity }, { resolveMcpOAuthAccessToken }] = await Promise.all([
          import("../../src/agents/mcp-oauth-identity.js"),
          import("../../src/agents/mcp-oauth.js"),
        ]);
        await turn.revalidate();
        signal.throwIfAborted();
        turn.assertCurrent();
        return await resolveMcpOAuthAccessToken({
          identity: operatorMcpOAuthIdentity(serverName, seatsAeroEndpoint),
          config: { scope: scopes },
          signal,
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
          { profileId: turn.profileId, tool, live: tool === "live_search", now: Date.now() },
          { assertCurrent, signal: invocation.signal },
        );
      },
      async onSource() {
        await turn.revalidate();
        turn.assertCurrent();
        await turn.sources([seatsAeroSource]);
      },
    });
  };
}
