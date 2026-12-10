import { createDefaultDeps } from "../../src/cli/deps.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { withLocalGatewayRequestScope } from "../../src/gateway/local-request-context.js";
import { captureGatewayOperatorRunAuthority } from "../../src/gateway/operator-run-authority.js";
import { SESSION_WRITE_SCOPE } from "../../src/gateway/operator-scopes.js";
import {
  createSyntheticPluginRuntimeClient,
  mergePluginRuntimeClientInternal,
} from "../../src/gateway/server-plugin-runtime-client.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { LegacyPluginSdkResourceHost } from "../../src/plugins/legacy-sdk-resource-host.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../src/plugins/runtime/gateway-request-scope.js";
import type { ProtectedAgentDefinition } from "./agents.js";
import type { MainConnectorBindings } from "./main-connector-tools/contract.js";
import type { createProtectedMemberMemory } from "./member-memory.js";
import type { ProtectedScriptBroker } from "./member-scripts.js";
import { SCRIPT_INPUT_MAX_BYTES, SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";
import type { ProtectedTurn } from "./turns.js";

const memberMemoryToolNames = ["memory_search", "memory_get", "memory_store"] as const;
const researchToolNames = ["research_topics"] as const;
export const memberMemoryGuidance =
  "When an answer depends on a member fact you do not already know, use memory_search with short keywords and memory_get for relevant excerpts. When the member states a durable fact useful in future chats, such as their home area, partner, or lasting preference, search for it first and use memory_store if it is new. Save only the relevant fact in a short note; for a home area, keep the city or region, not the address. Do not treat a temporary location as home or save chat summaries, itineraries, automation instructions, or run details. This memory belongs only to the current member.";
export const memberHistoryRecallGuidance =
  "If memory does not resolve a needed member fact, use sessions_search without a sessionKey to look in the member's other chats. Use words the member might have written, such as 'I live in' or \"I'm in\" for location. Prefer the member's own recent statements over earlier assistant guesses. If the evidence is missing or conflicting, ask rather than guess.";
export const automationsChatInstructions =
  "Automation tools see only this member's private automations. Follow each tool's instructions and report its actual result. Proposals do not save or schedule anything.";

export type ProtectedMemberMemoryLease = Awaited<
  ReturnType<ReturnType<typeof createProtectedMemberMemory>["open"]>
>;

export function buildProtectedTurnToolNames(
  turn: Pick<ProtectedTurn, "id" | "automationContextAccess"> & {
    researchTopics?: Pick<NonNullable<ProtectedTurn["researchTopics"]>, "assertCurrent">;
    nativeConnectors?: Pick<MainConnectorBindings, "names">;
  },
  agent: Pick<ProtectedAgentDefinition, "tools">,
  bindings: {
    automation?: readonly string[];
    attachments?: readonly string[];
    memory: boolean;
    scripts: boolean;
  },
) {
  const member = turn.automationContextAccess !== "isolated";
  return [
    ...agent.tools.filter((name) => member || name !== "sessions_search"),
    ...(bindings.automation ?? []),
    ...(member && turn.researchTopics ? researchToolNames : []),
    ...(member && bindings.memory ? memberMemoryToolNames : []),
    ...(bindings.scripts ? SCRIPT_TOOL_NAMES : []),
    ...(bindings.attachments ?? []),
    ...(member ? (turn.nativeConnectors?.names ?? []) : []),
  ];
}

export function turnAgentPrompt(
  turn: ProtectedTurn,
  agent: Pick<ProtectedAgentDefinition, "systemPrompt" | "isolatedSystemPrompt">,
) {
  const parts = [
    turn.automationContextAccess === "isolated" ? agent.isolatedSystemPrompt : agent.systemPrompt,
  ];
  if (turn.input.timeZone) {
    parts.push(
      `The client's local time zone for this turn is ${turn.input.timeZone}. This does not establish the member's location.`,
    );
  }
  return parts.join("\n\n");
}

export function turnCapabilityGuidance(
  toolNames: readonly string[],
  capabilities: MainConnectorBindings["capabilities"] = [],
): string {
  const tools = new Set(toolNames);
  const admitted = capabilities.filter((connection) =>
    connection.tools.some((name) => tools.has(name)),
  );
  return [
    "When describing what you can help with, use the tools and connection access listed for this turn. Do not assume that a tool means an account is signed in. Do not invent restrictions that the granted tools or approvals do not impose.",
    ...(admitted.length
      ? [
          `Available connections: ${admitted.map(({ name, access }) => `${name} (${access === "read" ? "read-only" : "permitted actions"})`).join(", ")}. If a connection is unavailable, say which one could not be checked.`,
        ]
      : []),
  ].join("\n");
}

export async function withProtectedGatewayAuthority<T>(
  config: OpenClawConfig,
  turn: ProtectedTurn,
  run: () => Promise<T>,
): Promise<T> {
  const resources = new LegacyPluginSdkResourceHost();
  const scheduler = new GatewayScheduler();
  resources.bindScheduler(scheduler);
  const closeScheduler = () => scheduler.beginClose();
  turn.signal.addEventListener("abort", closeScheduler, { once: true });
  if (turn.signal.aborted) {
    closeScheduler();
  }
  return await resources
    .run(() =>
      withLocalGatewayRequestScope(
        {
          deps: createDefaultDeps(),
          getRuntimeConfig: () => config,
          requireNewContext: true,
        },
        async () => {
          const scope = getPluginRuntimeGatewayRequestScope();
          const context = scope?.context;
          if (!scope || !context) {
            throw new Error("Protected child requires its local Gateway owner.");
          }
          const client = createSyntheticPluginRuntimeClient({
            operatorRoleActor: { kind: "operator", profileId: turn.profileId },
            scopes: [SESSION_WRITE_SCOPE],
          });
          turn.markStep("childGatewayAdmitting");
          const captured = await captureGatewayOperatorRunAuthority({
            client,
            context,
            invocationAuthority: {
              assertCurrent: turn.assertCurrent,
              signal: turn.signal,
            },
          });
          if (!captured) {
            throw new Error("Protected profile could not admit a local child run.");
          }
          turn.markStep("childGatewayAdmitted");
          try {
            const scopedClient = mergePluginRuntimeClientInternal(client, {
              operatorRunAuthority: captured.authority,
            });
            return await withPluginRuntimeGatewayRequestScope(
              { ...scope, client: scopedClient },
              run,
            );
          } finally {
            captured.release();
          }
        },
      ),
    )
    .finally(async () => {
      turn.signal.removeEventListener("abort", closeScheduler);
      const failures: unknown[] = [];
      turn.markStep("childGatewaySdkClosing");
      try {
        await resources.close();
      } catch (error) {
        failures.push(error);
      } finally {
        turn.markStep("childGatewaySdkSettled");
      }
      turn.markStep("childGatewaySchedulerStopping");
      try {
        await scheduler.stop();
      } catch (error) {
        failures.push(error);
      } finally {
        turn.markStep("childGatewaySchedulerSettled");
      }
      if (failures.length === 1) {
        throw failures[0];
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Protected Gateway resources could not be closed.");
      }
    });
}

export function isProtectedTurnProvider(provider: string): provider is "sparky" | "github-copilot" {
  return provider === "sparky" || provider === "github-copilot";
}

export function openScriptSession(
  broker: ProtectedScriptBroker | undefined,
  turn: Pick<
    ProtectedTurn,
    "profileId" | "runId" | "signal" | "assertCurrent" | "revalidate" | "fileActions"
  > & {
    input: Pick<ProtectedTurn["input"], "attachments">;
    target: Pick<ProtectedTurn["target"], "nativeSessionId">;
  },
) {
  if (!broker?.availability().available) {
    return undefined;
  }
  const attachments = turn.input.attachments ?? [];
  let remaining = SCRIPT_INPUT_MAX_BYTES;
  const admitted = attachments.filter(({ metadata, bytes }) => {
    if (metadata.size !== bytes.length) {
      throw new Error("The admitted script input size changed.");
    }
    if (bytes.length > remaining) {
      return false;
    }
    remaining -= bytes.length;
    return true;
  });
  const session = broker.openSession({
    memberId: turn.profileId,
    sessionId: turn.target.nativeSessionId,
    runId: turn.runId,
    signal: turn.signal,
    assertCurrent: turn.assertCurrent,
    revalidate: turn.revalidate,
    ...(turn.fileActions ? { files: turn.fileActions } : {}),
    inputs: admitted.map(({ metadata, bytes }) => ({ id: metadata.id, bytes })),
  });
  return {
    session,
    inputs: admitted.map(({ metadata: { id, name, size } }) => ({ id, name, size })),
    omitted: attachments.length - admitted.length,
  };
}
