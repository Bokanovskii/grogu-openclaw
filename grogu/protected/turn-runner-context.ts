import { createDefaultDeps } from "../../src/cli/deps.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { withLocalGatewayRequestScope } from "../../src/gateway/local-request-context.js";
import { captureGatewayOperatorRunAuthority } from "../../src/gateway/operator-run-authority.js";
import { SESSION_WRITE_SCOPE } from "../../src/gateway/operator-scopes.js";
import {
  createSyntheticPluginRuntimeClient,
  mergePluginRuntimeClientInternal,
} from "../../src/gateway/server-plugin-runtime-client.js";
import { createTimeZoneDayKeyFormatter } from "../../src/infra/format-time/format-datetime.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { LegacyPluginSdkResourceHost } from "../../src/plugins/legacy-sdk-resource-host.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../src/plugins/runtime/gateway-request-scope.js";
import { protectedAgentTools, type ProtectedAgentDefinition } from "./agents.js";
import { ATTACHMENT_TOOL_NAME } from "./attachment-tools/contract.js";
import {
  MAIN_CONNECTOR_TOOL_NAMES,
  type MainConnectorBindings,
} from "./main-connector-tools/contract.js";
import type { createProtectedMemberMemory } from "./member-memory.js";
import { NATIVE_WORKSPACE_PUBLICATION_TOOL } from "./member-worker-contract.js";
import type { ProtectedTurn } from "./turns.js";

const memberMemoryToolNames = ["memory_search", "memory_get", "memory_store"] as const;
const researchToolNames = ["research_topics"] as const;
const commonTools = new Set<string>([
  ...protectedAgentTools.filter((name) => name !== "sessions_search" && name !== "skills_read"),
  ATTACHMENT_TOOL_NAME,
  NATIVE_WORKSPACE_PUBLICATION_TOOL,
]);
const personalTools = new Set<string>([
  "sessions_search",
  ...memberMemoryToolNames,
  ...researchToolNames,
  ...MAIN_CONNECTOR_TOOL_NAMES,
]);

export function orderProtectedTurnTools<T extends { name: string }>(tools: Iterable<T>) {
  const common: T[] = [];
  const personal: T[] = [];
  const extras: T[] = [];
  for (const tool of tools) {
    (commonTools.has(tool.name) ? common : personalTools.has(tool.name) ? personal : extras).push(
      tool,
    );
  }
  return [...common, ...personal, ...extras];
}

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
  },
) {
  const member = turn.automationContextAccess !== "isolated";
  return [
    ...agent.tools.filter((name) => member || name !== "sessions_search"),
    ...(bindings.automation ?? []),
    ...(member && turn.researchTopics ? researchToolNames : []),
    ...(member && bindings.memory ? memberMemoryToolNames : []),
    ...(bindings.attachments ?? []),
    ...(member ? (turn.nativeConnectors?.names ?? []) : []),
  ];
}

export function turnAgentPrompt(
  turn: Pick<ProtectedTurn, "input" | "automationContextAccess">,
  agent: Pick<ProtectedAgentDefinition, "systemPrompt">,
) {
  const parts = [agent.systemPrompt];
  if (turn.automationContextAccess === "isolated") {
    parts.push(
      '## Context access\nThis automation is isolated. List and read only admitted runs of other isolated automations. Saved memory, ordinary chat history, and other members’ data are unavailable. Use `sessions_send` only with `sessionKey: "main"`. Alcove delivers the post only after this run succeeds, without starting a model turn.\n`file` reaches only artifacts from this run. The member library and unrelated artifacts are unavailable.',
    );
  }
  const { timeZone } = turn.input;
  if (timeZone) {
    parts.push(
      `The client's local time zone for this turn is ${timeZone}. This does not establish the member's location.`,
    );
    if (!turn.automationContextAccess) {
      parts.push(
        `The client's local date for this turn is ${createTimeZoneDayKeyFormatter(timeZone)(new Date())}.`,
      );
    }
  }
  return parts.filter(Boolean).join("\n\n");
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
