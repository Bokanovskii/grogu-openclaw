import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { runProtectedAutomationPersonalReadGrantForOwner } from "../../src/state/protected-automation-operations.js";
import {
  bindFreshScheduledOccurrence,
  type ScheduledReadStartOwner,
} from "./automation-lifecycle-store.js";
import type { createLocalConnectionRpcClient } from "./local-connection-rpc.js";
import {
  appleCalendarEventListTool,
  createAppleCalendarReadPolicy,
  projectScheduledCalendarEvents,
  scheduledAppleCalendarEventListTool,
  scheduledAppleCalendarProviderMode,
  type ScheduledCalendarEvents,
} from "./personal-mcp-calendar-policy.js";
import { createBoundLocalPersonalMcpClient } from "./personal-mcp-rpc-client.js";
import { createPersonalMcpBroker } from "./personal-mcp.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type Registration = Readonly<{
  kind: "scheduled-calendar";
  profileId: string;
  automationId: string;
  definitionRevision: number;
  connectionId: string;
  connectionGeneration: string;
  policyId: string;
  epoch: string;
}>;
type Launch = Registration & Readonly<{ runId: string; scheduledAtMs: number; generation: string }>;

/** Trusted process input only. There is no installed adapter or runtime setting for it. */
export type ScheduledCalendarRead = Readonly<{
  registration: Registration;
  // The trusted owner must allocate a new policy ID for any change to these inputs.
  selectedCalendarIds: readonly string[];
  providerMode?: typeof scheduledAppleCalendarProviderMode;
  arguments: { calendarId: string; start: string; end: string; limit: number };
  // The registration owner aborts before changing the grant or connector binding.
  revoked: AbortSignal;
  // Independent of the protected DB, including on rollback/restore. Missing means off.
  continuity?: AbortSignal;
  // This trusted, synchronous effect receives data, not prompt text or a transport.
  // There is no runtime consumer or configuration for it.
  consumePrivateEvents?: (
    occurrence: Readonly<Pick<Launch, "runId" | "scheduledAtMs">>,
    data: ScheduledCalendarEvents,
  ) => undefined;
  host: Readonly<{
    observeStatus(binding: Registration, signal: AbortSignal): Promise<Registration | undefined>;
    // The host owns the cross-restart run fence and returns only once the exact
    // reader is ready. Its call transport must be the fixed reader's mTLS RPC.
    admit(
      binding: Launch,
      signal: AbortSignal,
      verify: () => Promise<void>,
    ): Promise<{ binding: Launch; call: ReturnType<typeof createLocalConnectionRpcClient> }>;
    // Acknowledge only after the exact launch cannot start or remain running.
    retire(binding: Launch): Promise<Launch>;
  }>;
}>;

export function createScheduledCalendarRead(
  stateDir: string,
  configuredOwner: { issuer: string; subject: string },
  {
    registration,
    selectedCalendarIds,
    providerMode,
    arguments: args,
    revoked,
    continuity,
    consumePrivateEvents,
    host,
  }: ScheduledCalendarRead,
) {
  if (!continuity || continuity.aborted || !consumePrivateEvents) {
    return undefined;
  }
  const expected = Object.freeze({ ...registration });
  if (providerMode !== undefined && providerMode !== scheduledAppleCalendarProviderMode) {
    throw new Error("Invalid reviewed scheduled Calendar provider mode.");
  }
  const { connectionId, connectionGeneration, policyId } = expected;
  const grantBinding = { connectionId, connectionGeneration, policyId };
  const operation = Object.freeze({
    connectionId: expected.connectionId,
    tool: providerMode ? scheduledAppleCalendarEventListTool : appleCalendarEventListTool,
    arguments: Object.freeze({ ...args }),
  });
  const selectedIds = Object.freeze([...selectedCalendarIds]);
  const tools = createAppleCalendarReadPolicy(selectedIds, providerMode).filter(
    ({ name }) => name === operation.tool,
  );
  const tool = tools[0];
  if (!tool || !Value.Check(tool.arguments, operation.arguments)) {
    throw new Error("Invalid reviewed scheduled Calendar operation.");
  }
  const retirement = new AbortController();
  const current = AbortSignal.any([revoked, continuity, retirement.signal]);
  const targets = (profileId: string, id?: string) =>
    profileId === expected.profileId && (id === undefined || id === expected.automationId);
  let pendingPatches = 0;
  let occupied = false;
  return {
    retire(profileId: string, id?: string) {
      if (targets(profileId, id)) {
        retirement.abort();
      }
    },
    beginPatch(profileId: string, id: string) {
      if (!targets(profileId, id)) {
        return undefined;
      }
      pendingPatches++;
      return {
        retire: () => retirement.abort(),
        // Every committed patch retires the durable grant, not just pause.
        onCommitted: () => retirement.abort(),
        finish: () => {
          pendingPatches--;
        },
      };
    },
    start(...[start, live]: Parameters<ScheduledReadStartOwner["start"]>) {
      const member = structuredClone(live.member);
      const { profileId, automationId, definitionRevision } = start.occurrence;
      if (
        member.issuer !== configuredOwner.issuer ||
        member.subject !== configuredOwner.subject ||
        member.profileId !== profileId ||
        !targets(profileId, automationId) ||
        expected.definitionRevision !== definitionRevision
      ) {
        return undefined;
      }
      const scope = bindFreshScheduledOccurrence(stateDir, start, live);
      const context = captureProtectedStateWorkerContext(stateDir);
      const signal = AbortSignal.any([current, live.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        live.assertCurrent();
        if (pendingPatches) {
          throw new Error("A scheduled Calendar definition edit is pending.");
        }
      };
      const checkGrant = () =>
        runProtectedAutomationPersonalReadGrantForOwner(
          context,
          {
            action: "check",
            kind: "calendar",
            automationId,
            definitionRevision,
            epoch: expected.epoch,
            binding: grantBinding,
          },
          { human: member, configuredOwner, assertCurrent },
        );
      const verify = async () => {
        assertCurrent();
        if (!(await scope.isCurrent()) || (await checkGrant()).status !== "grant_matches") {
          throw new Error("The scheduled Calendar grant or occurrence is no longer current.");
        }
        assertCurrent();
      };
      const failure = (
        code: "personal_read_needs_review" | "personal_read_connection_unavailable",
      ) => ({ code, assertCurrent });
      const interrupted = () => new Error("The scheduled Calendar read was interrupted.");
      let inspected = false;
      return async () => {
        if (inspected) {
          throw interrupted();
        }
        inspected = true;
        if (signal.aborted || pendingPatches || !(await scope.isCurrent())) {
          throw interrupted();
        }
        if ((await checkGrant()).status !== "grant_matches") {
          return failure("personal_read_needs_review");
        }
        if (occupied) {
          return failure("personal_read_connection_unavailable");
        }
        const binding = Object.freeze({
          ...expected,
          ...scope.occurrence,
          generation: randomUUID(),
        });
        occupied = true;
        let attempted = false;
        let data: ScheduledCalendarEvents | undefined;
        try {
          const status = await racePromiseWithAbortSignal(
            () => host.observeStatus(expected, signal),
            signal,
          );
          if (!isDeepStrictEqual(status, expected)) {
            throw new Error("The scheduled Calendar registration is unavailable.");
          }
          await verify();
          attempted = true;
          const receipt = await racePromiseWithAbortSignal(
            () => host.admit(binding, signal, verify),
            signal,
          );
          if (!isDeepStrictEqual(receipt.binding, binding)) {
            throw new Error("The scheduled Calendar reader returned a different launch binding.");
          }
          const broker = createPersonalMcpBroker([
            {
              id: expected.connectionId,
              profileId,
              revoked: current,
              readTools: tools,
              client: createBoundLocalPersonalMcpClient(binding, receipt.call),
            },
          ]);
          data = await broker.readForRun(
            { profileId, signal, assertCurrent, revalidate: verify },
            operation,
            (text) =>
              projectScheduledCalendarEvents(text, operation.arguments, selectedIds, providerMode),
            { singleText: true },
          );
        } catch {
          // Classify only after exact retirement and rechecking the running occurrence.
        }
        if (attempted && !isDeepStrictEqual(await host.retire(binding), binding)) {
          throw new Error("Scheduled Calendar reader retirement was not confirmed.");
        }
        occupied = false;
        if (signal.aborted || pendingPatches || !(await scope.isCurrent())) {
          throw interrupted();
        }
        if ((await checkGrant()).status !== "grant_matches") {
          return failure("personal_read_needs_review");
        }
        assertCurrent();
        if (!data) {
          return failure("personal_read_connection_unavailable");
        }
        try {
          consumePrivateEvents(
            Object.freeze({ runId: binding.runId, scheduledAtMs: binding.scheduledAtMs }),
            data,
          );
        } catch {
          throw new Error("The private scheduled Calendar consumer failed.");
        }
        return "private-consumed" as const;
      };
    },
  };
}
