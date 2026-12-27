import { expect, test, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import * as embeddedAgent from "../../agents/embedded-agent.js";
import { getReplyFromConfig } from "../../auto-reply/reply/get-reply.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { withTimeout } from "../../infra/fs-safe.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { settleWorkspaceRuns } from "../server.sessions.create.projects.test-support.js";
import type { SessionsListResult } from "../session-utils.types.js";
import {
  agentDiscoveryMock,
  dispatchInboundMessageMock,
  gatewayReplyMock,
  prepareGatewayReplyRuntimeForTest,
  testState,
} from "../test-helpers.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  setupGatewaySessionsHandlerTestHarness,
} from "../test/server-sessions.test-helpers.js";
import { flushPendingSessionsChangedEvents } from "./session-change-event.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import type { GatewayClient } from "./types.js";

const fixedNow = vi.hoisted(() => 1_800_000_000_000);

vi.mock("../../infra/worker-cpu.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/worker-cpu.js")>();
  // The same-version claim regression needs one clock across the host and real workers.
  const preload = `Date.now = () => ${fixedNow};`;
  return {
    ...actual,
    createCpuTrackedWorker(...args: Parameters<typeof actual.createCpuTrackedWorker>) {
      const [filename, options] = args;
      return actual.createCpuTrackedWorker(filename, {
        ...options,
        execArgv: [
          ...(options?.execArgv ?? []),
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
        ],
      });
    },
  };
});

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const client: GatewayClient = {
  connId: "created-thinking-proof",
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    role: "operator",
    scopes: ["operator.read", "operator.write", "operator.admin"],
    client: { id: "openclaw-control-ui", version: "test", platform: "test", mode: "webchat" },
  },
};

test("publishes the resolved initial thinking directive after the create acknowledgement at the same timestamp", async () => {
  const { storePath } = await createSessionStoreDir();
  testState.agentConfig = { model: { primary: "openai/gpt-5.5" } };
  agentDiscoveryMock.enabled = true;
  agentDiscoveryMock.models = [
    { id: "gpt-5.5", name: "GPT-5.5", provider: "openai", reasoning: true },
  ];
  await prepareGatewayReplyRuntimeForTest({ force: true });
  const { getRuntimeConfig } = await getGatewayConfigModule();
  const subscribers = new Set<string>();
  const deliveredEvents: Array<{ event: string; payload: unknown }> = [];
  const context = createDirectChatContext({
    getRuntimeConfig,
    getSessionEventSubscriberConnIds: () => subscribers,
    broadcastToConnIds: (event, payload) => {
      deliveredEvents.push({ event, payload });
    },
  });
  const replyEntered = createDeferred();
  const releaseReply = createDeferred();
  const replyFinished = createDeferred();
  const failures: unknown[] = [];
  const key = "agent:main:dashboard:created-thinking-proof";
  const scope = { agentId: "main", sessionKey: key, storePath };
  const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
  const runModel = vi
    .spyOn(embeddedAgent, "runEmbeddedAgent")
    .mockRejectedValue(new Error("pure thinking directive must not invoke a model"));
  dispatchInboundMessageMock.mockReset();
  gatewayReplyMock.mockImplementation(async (...args) => {
    replyEntered.resolve(undefined);
    await releaseReply.promise;
    try {
      return await getReplyFromConfig(...args);
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      replyFinished.resolve(undefined);
    }
  });
  const rpcOptions = () => ({ context: { ...context }, client, isWebchatConnect: () => true });
  const readRow = async () => {
    const result = await directSessionReq<SessionsListResult>(
      "sessions.list",
      { agentId: "main" },
      rpcOptions(),
    );
    expect(result.ok, result.error?.message).toBe(true);
    return result.payload?.sessions.find((row) => row.key === key);
  };
  try {
    await initializeSessionReadContext(context);
    expect(await readRow()).toBeUndefined();
    const created = await withTimeout(
      directSessionReq(
        "sessions.create",
        {
          key,
          agentId: "main",
          model: "openai/gpt-5.5",
          thinkingLevel: "high",
          message: "/think low",
        },
        rpcOptions(),
      ),
      15_000,
      "created-claim create response",
    );
    expect(created.ok, created.error?.message).toBe(true);
    expect(created.payload).toMatchObject({
      key,
      runStarted: true,
      entry: { thinkingLevel: "high", updatedAt: Date.now() },
    });
    const initial = loadSessionEntry(scope);
    expect(initial).toMatchObject({
      thinkingLevel: "high",
      updatedAt: Date.now(),
    });
    await withTimeout(replyEntered.promise, 15_000, "created-claim reply admission");
    expect(await readRow()).toMatchObject({
      sessionId: initial?.sessionId,
      thinkingLevel: "high",
      updatedAt: initial?.updatedAt,
    });
    releaseReply.resolve(undefined);
    await withTimeout(replyFinished.promise, 15_000, "created-claim directive completion");
    await settleWorkspaceRuns(context, storePath, key);
    expect(failures).toEqual([]);
    expect(runModel).not.toHaveBeenCalled();
    expect(loadSessionEntry(scope)).toMatchObject({
      sessionId: initial?.sessionId,
      thinkingLevel: "low",
      updatedAt: initial?.updatedAt,
    });
    expect(deliveredEvents.filter(({ event }) => event === "sessions.changed")).toEqual([]);
    expect(await readRow()).toMatchObject({
      sessionId: initial?.sessionId,
      thinkingLevel: "low",
      updatedAt: initial?.updatedAt,
    });
    subscribers.add("created-thinking-proof");
    const changed = await directSessionReq(
      "sessions.patch",
      { key, agentId: "main", thinkingLevel: "low" },
      rpcOptions(),
    );
    expect(changed.ok).toBe(true);
    await flushPendingSessionsChangedEvents();
    expect(deliveredEvents).toContainEqual({
      event: "sessions.changed",
      payload: expect.objectContaining({
        sessionKey: key,
        sessionId: initial?.sessionId,
        agentId: "main",
        thinkingLevel: "low",
        updatedAt: initial?.updatedAt,
      }),
    });
  } finally {
    releaseReply.resolve(undefined);
    try {
      await settleWorkspaceRuns(context, storePath, key, true);
    } finally {
      gatewayReplyMock.mockReset();
      runModel.mockRestore();
      clock.mockRestore();
    }
  }
});
