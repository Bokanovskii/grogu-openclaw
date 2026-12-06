import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { getPreparedModelRuntimePluginGeneration } from "../../src/agents/prepared-model-runtime-generation-scope.js";
import type { PreparedModelRuntimeInput } from "../../src/agents/prepared-model-runtime.types.js";

const requested: PreparedModelRuntimeInput[] = [];
const generation = { remoteCatalog: null };
let released = 0;
const mocked = mock.module("../../src/agents/prepared-model-runtime.js", {
  exports: {
    async acquireAgentRunPreparedModelRuntime(input: PreparedModelRuntimeInput) {
      requested.push(input);
      return {
        pluginGeneration: generation,
        [Symbol.asyncDispose]: async () => {
          released++;
        },
      };
    },
  },
});
after(() => mocked.restore());

const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");

test("startup and supported turns use the same confined provider set and close their leases", async () => {
  const runtime = createProtectedSharedTurnRuntime(
    { config: {}, workspaceDir: "/isolated/workspace", agentDir: "/isolated/agent" },
    [{ provider: "github-copilot" }, { provider: "sparky" }, { provider: "github-copilot" }],
  );
  await runtime.warm("protected");
  const { signal } = new AbortController();
  for (const provider of ["github-copilot", "sparky"]) {
    await runtime.run("protected", provider, signal, async () => {
      assert.equal(getPreparedModelRuntimePluginGeneration(), generation);
    });
  }
  await runtime.run("protected", "other", signal, async () => {
    assert.equal(getPreparedModelRuntimePluginGeneration(), undefined);
  });
  assert.equal(requested.length, 3);
  assert.equal(released, 3);
  assert.deepEqual(requested[0], requested[1]);
  assert.deepEqual(requested[1], requested[2]);
  assert.equal(requested[0]?.allowGatewaySubagentBinding, false);
  assert.deepEqual(
    requested[0]?.runtimePluginSelections?.map(({ provider }) => provider),
    ["github-copilot", "sparky"],
  );
});
