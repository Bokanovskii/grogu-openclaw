import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createSystemAgentTool,
  type SystemAgentToolDirective,
} from "../agents/tools/system-agent-tool.js";
import { ensureAgentWorkspace } from "../agents/workspace.js";
import { readConfigFileSnapshot, resetConfigRuntimeState } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  describeSystemAgentPersistentOperation,
  executeSystemAgentOperation,
  parseSystemAgentOperation,
  type SystemAgentOperation,
} from "./operations.js";
import type { SystemAgentProposalRef } from "./operator-approval.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";

async function withState(run: (root: string, configPath: string) => Promise<void>): Promise<void> {
  await withTestDir({ prefix: "openclaw-custodian-roles-" }, async (root) => {
    const configPath = path.join(root, "openclaw.json");
    await withEnvAsync(
      {
        OPENCLAW_STATE_DIR: root,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_WORKSPACE_DIR: undefined,
        OPENCLAW_HOME: root,
      },
      async () => {
        resetConfigRuntimeState();
        try {
          await fs.writeFile(
            configPath,
            JSON.stringify({
              agents: {
                ownership: "explicit",
                entries: { ambient: { workspace: path.join(root, "ambient") } },
              },
            }),
          );
          await run(root, configPath);
        } finally {
          closeOpenClawAgentDatabasesForTest();
          closeOpenClawStateDatabaseForTest();
          resetConfigRuntimeState();
        }
      },
    );
  });
}

async function readConfig(): Promise<OpenClawConfig> {
  const snapshot = await readConfigFileSnapshot();
  expect(snapshot.valid).toBe(true);
  return snapshot.sourceConfig ?? snapshot.config;
}

describe("custom agent creation through persisted configuration", () => {
  it.each<{
    source: "command" | "tool";
    agentId: string;
  }>([
    { source: "command", agentId: "ledger" },
    { source: "tool", agentId: "qa-writer" },
  ])("creates $agentId from $source only after approval", async ({ source, agentId }) => {
    await withState(async (root, configPath) => {
      const workspace = path.join(root, agentId);
      const purpose = "Check arithmetic in synthetic order lists.";
      const original = await fs.readFile(configPath, "utf8");
      const { runtime, lines } = createSystemAgentTestRuntime();
      let operation: SystemAgentOperation =
        source === "command"
          ? parseSystemAgentOperation(
              `create agent ${agentId} purpose "${purpose}" workspace "${workspace}"`,
            )
          : { kind: "create-agent", agentId, workspace, purpose };
      if (source === "tool") {
        const args = {
          action: "create_agent",
          agentId,
          name: "QA Writer",
          workspace,
          purpose,
        };
        const proposalRef: SystemAgentProposalRef = {};
        const directiveRef: { current?: SystemAgentToolDirective } = {};
        const tool = createSystemAgentTool({ surface: "gateway", proposalRef, directiveRef });
        await tool.execute("propose", args);
        expect(await fs.readFile(configPath, "utf8")).toBe(original);
        const approvedTool = createSystemAgentTool({
          surface: "gateway",
          approvalArmed: true,
          proposalRef,
          directiveRef,
        });
        await approvedTool.execute("approve", { ...args, approved: true });
        const directive = directiveRef.current;
        expect(directive?.kind).toBe("approved-operation");
        if (directive?.kind !== "approved-operation") {
          throw new Error("missing approved creation operation");
        }
        operation = directive.operation;
        expect(describeSystemAgentPersistentOperation(operation)).toContain('name: "QA Writer"');
        expect(tool.parameters).toMatchObject({ properties: { name: { type: "string" } } });
      } else {
        expect(await executeSystemAgentOperation(operation, runtime)).toMatchObject({
          applied: false,
        });
        expect(await fs.readFile(configPath, "utf8")).toBe(original);
        await expect(fs.access(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      }
      const result = await executeSystemAgentOperation(operation, runtime, {
        approved: true,
      });
      expect(result).toMatchObject({ applied: true, agentId });
      const config = await readConfig();
      const entry = config.agents?.entries?.[agentId];
      expect(entry?.workspace).toBe(workspace);
      if (source === "tool") {
        expect(entry).toMatchObject({
          name: "QA Writer",
          identity: { name: "QA Writer" },
          workspace,
        });
        expect(lines.join("\n")).toContain("Created agent QA Writer (qa-writer)");
      }
      expect(await fs.readFile(path.join(workspace, "AGENTS.md"), "utf8")).toContain(purpose);
      expect(describeSystemAgentPersistentOperation(operation)).toContain(
        `purpose: ${JSON.stringify(purpose)}`,
      );
      if (source === "command") {
        return;
      }
      expect(result).toMatchObject({ bootstrapPending: true });
      expect(await fs.readFile(path.join(workspace, "BOOTSTRAP.md"), "utf8")).not.toHaveLength(0);
      expect(await fs.readFile(path.join(workspace, "IDENTITY.md"), "utf8")).not.toContain(
        "QA Writer",
      );
      // Completing the identity ceremony must not consume the agent's operating purpose.
      await fs.writeFile(
        path.join(workspace, "IDENTITY.md"),
        "# Identity\n\n- **Name:** QA Writer\n",
      );
      await fs.unlink(path.join(workspace, "BOOTSTRAP.md"));
      await expect(
        ensureAgentWorkspace({ dir: workspace, ensureBootstrapFiles: true }),
      ).resolves.toMatchObject({ bootstrapPending: false });
      expect(await fs.readFile(path.join(workspace, "AGENTS.md"), "utf8")).toContain(purpose);
    });
  });

  it("requires fresh approval when a custom purpose changes", async () => {
    await withState(async (root, configPath) => {
      const args = {
        action: "create_agent",
        agentId: "ledger",
        workspace: path.join(root, "ledger"),
        purpose: "Check arithmetic in synthetic order lists.",
      };
      const proposalRef: SystemAgentProposalRef = {};
      const directiveRef: { current?: SystemAgentToolDirective } = {};
      const tool = createSystemAgentTool({ surface: "gateway", proposalRef, directiveRef });
      const original = await fs.readFile(configPath, "utf8");
      await tool.execute("propose", args);
      const approvedTool = createSystemAgentTool({
        surface: "gateway",
        approvalArmed: true,
        proposalRef,
        directiveRef,
      });
      await approvedTool.execute("approve-changed", {
        ...args,
        purpose: "Send invoices to customers.",
        approved: true,
      });
      expect(directiveRef.current).toBeUndefined();
      expect(proposalRef.current).toBeUndefined();
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      await expect(fs.access(args.workspace)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("preserves existing instructions", async () => {
    await withState(async (root, configPath) => {
      const workspace = path.join(root, "existing");
      await fs.mkdir(workspace);
      const instructions = "# Existing instructions\n\nKeep the operator's workflow.\n";
      await fs.writeFile(path.join(workspace, "AGENTS.md"), instructions);
      const original = await fs.readFile(configPath, "utf8");
      const { runtime } = createSystemAgentTestRuntime();
      await expect(
        executeSystemAgentOperation(
          {
            kind: "create-agent",
            agentId: "ledger",
            workspace,
            purpose: "Check arithmetic in synthetic order lists.",
          },
          runtime,
          { approved: true },
        ),
      ).rejects.toThrow("Existing AGENTS.md was preserved");
      expect(await fs.readFile(path.join(workspace, "AGENTS.md"), "utf8")).toBe(instructions);
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      expect(await fs.readdir(workspace)).toEqual(["AGENTS.md"]);
    });
  });
});
