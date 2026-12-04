import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { onInternalDiagnosticEvent } from "../../src/infra/diagnostic-events.js";
import { root } from "../../src/infra/fs-safe.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { canonicalProtectedTurns } from "./canonical-turns.test-support.js";
import { createConversationsFixtureModel } from "./conversations-fixture-model.test-support.js";
import {
  admitConversationsFixtureScenario,
  verifyConversationsFixture,
} from "./conversations-fixture-scenarios.test-support.js";
import { createManagedResearchOwner } from "./managed-research.js";
import { createProtectedServer } from "./server.js";
import {
  createSharingFixture,
  subjects,
  type FixtureCleanup,
  type Member,
} from "./sharing-fixture.test-support.js";
import { travelFixtureAgent } from "./specialist-agent.test-support.js";
import { createProtectedStaticClient } from "./static-client.js";

const capabilities = [
  "profile-v1",
  "agents-v1",
  "sharing-v1",
  "automations-chat-v1",
  "side-chats-v1",
  "automations-context-v1",
  "automations-public-v1",
  "automation-results-v1",
  "automation-runs-v1",
  "automation-conversations-v1",
  "specialist-stream-v1",
  "chat-pages-v1",
].join(",");
const controlPath = "/__conversations_fixture/control";
const fixtureCadenceMs = 5_000;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** Synthetic loopback proof only; all durable writes still use the native owners. */
export async function startConversationsFixture(options: {
  allowSynthetic: true;
  port: number;
  clientRoot?: string;
  seed?: boolean;
}) {
  if (
    options.allowSynthetic !== true ||
    !Number.isInteger(options.port) ||
    options.port < 1024 ||
    options.port > 65535
  ) {
    throw new Error(
      "An explicit synthetic fixture and an unprivileged loopback port are required.",
    );
  }
  await mkdir(".artifacts", { recursive: true });
  const directory = await mkdtemp(path.resolve(".artifacts/conversations-fixture-"));
  const environment = new Map(
    [
      "HOME",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_PROTECTED_STORAGE_KEY_FILE",
    ].map((name) => [name, process.env[name]] as const),
  );
  const cleanups: Array<() => void | Promise<void>> = [];
  const cleanup: FixtureCleanup = {
    after(callback) {
      cleanups.push(callback);
    },
  };
  await mkdir(path.join(directory, "home"), { mode: 0o700 });
  await writeFile(path.join(directory, "storage.key"), randomBytes(32), {
    mode: 0o600,
    flag: "wx",
  });
  process.env.HOME = path.join(directory, "home");
  process.env.OPENCLAW_STATE_DIR = path.join(directory, "state");
  process.env.OPENCLAW_CONFIG_PATH = path.join(directory, "openclaw.json");
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = path.join(directory, "storage.key");
  cleanup.after(async () => {
    mock.restoreAll();
    for (const [name, value] of environment) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  const origin = `http://127.0.0.1:${options.port}`;
  const model = createConversationsFixtureModel();
  type ResearchMeasurement = {
    automationId: string;
    beforeRequests: number;
    beforeCompleted: number;
    brokerRequests: number;
    classes: Map<string, number>;
    failure?: Error;
  };
  let measurement: ResearchMeasurement | undefined;
  const unmeasuredBrokerRequests = { startup: 0, seed: 0, runtime: 0, cleanup: 0 };
  let phase: keyof typeof unmeasuredBrokerRequests = "startup";
  let listener: ReturnType<typeof createProtectedServer> | undefined;
  let shutdownApp: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      phase = "cleanup";
      model.stop();
      const errors: unknown[] = [];
      const settle = async (callback: () => void | Promise<void>) => {
        try {
          await callback();
        } catch (error) {
          errors.push(error);
        }
      };
      if (shutdownApp) {
        await settle(shutdownApp);
      }
      if (listener?.listening) {
        const server = listener;
        await settle(
          () =>
            new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
              server.closeAllConnections();
            }),
        );
      }
      for (const callback of cleanups.toReversed()) {
        await settle(callback);
      }
      if (errors.length) {
        throw new AggregateError(
          errors,
          `Fixture cleanup failed; unfinished state remains at ${directory}.`,
        );
      }
      await rm(directory, { recursive: true, force: true });
      console.info(
        "Synthetic conversations fixture native cleanup completed:",
        JSON.stringify({
          completedModelRequests: model.completedRequests,
          unmeasuredWriterBrokerRequests: { ...unmeasuredBrokerRequests },
          synthetic: true,
        }),
      );
    })());
  cleanup.after(
    onInternalDiagnosticEvent(
      (event) => {
        if (
          event.type !== "worker.request" ||
          event.kind !== "sqlite_writer" ||
          event.phase !== "completed"
        ) {
          return;
        }
        const current = measurement;
        if (!current) {
          unmeasuredBrokerRequests[phase]++;
          return;
        }
        current.brokerRequests++;
        const name =
          current.classes.has(event.requestClass) || current.classes.size < 31
            ? event.requestClass
            : "other";
        current.classes.set(name, (current.classes.get(name) ?? 0) + 1);
        if (current.brokerRequests > 500 && !current.failure) {
          current.failure = new Error(
            "Synthetic scheduled Research exceeded 500 SQLite writer-broker requests.",
          );
          measurement = undefined;
          void stop().catch((error: unknown) => {
            console.error("Synthetic request-budget shutdown failed:", error);
          });
        }
      },
      { include: ["worker.request"] },
    ),
  );
  try {
    const fixture = await createSharingFixture(cleanup, undefined, undefined, {
      origin,
      stateDir: path.join(directory, "state"),
      maxChatsPerUser: 50,
      agentExtensions: [travelFixtureAgent],
      managedResearchOwnerFactory: (input) =>
        createManagedResearchOwner(input, {
          schedule: { kind: "every", everyMs: fixtureCadenceMs },
        }),
    });
    shutdownApp = () => fixture.app.shutdown();
    process.env.OPENCLAW_STATE_DIR = fixture.stateDir;
    const canonical = await canonicalProtectedTurns(
      cleanup,
      fixture.stateDir,
      "active",
      model.responder,
    );
    fixture.useCanonicalTurns({
      ...canonical.turns,
      async run(turn) {
        if (!turn.decideNotification && turn.mentionedAgents?.length) {
          assert.ok(
            turn.automationChat &&
              "start" in turn.automationChat &&
              typeof turn.automationChat.start === "function",
            "The HTTP owner must admit member-authorized specialist creation.",
          );
        }
        return await canonical.turns.run(turn);
      },
    });
    const passes = new Map<string, ReturnType<typeof createDeferredCore<void>>>();
    const measuredPasses = new Set<string>();
    const activePasses = new Map<string, ReturnType<typeof createDeferredCore<void>>>();
    const plannedPasses = new Map<
      string,
      { atMs: number; settled: ReturnType<typeof createDeferredCore<void>> }
    >();
    const schedule = GatewayScheduler.prototype.schedule;
    mock.method(
      GatewayScheduler.prototype,
      "schedule",
      function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
        if (!input.id.startsWith("protected-automation:")) {
          return schedule.call(this, input);
        }
        const planned = {
          atMs: "atMs" in input ? input.atMs : Date.now() + input.delayMs,
          settled: createDeferredCore<void>(),
        };
        plannedPasses.set(input.id, planned);
        return schedule.call(this, {
          ...input,
          run: async () => {
            const observed = passes.get(input.id);
            const current: ResearchMeasurement | undefined =
              observed && measuredPasses.has(input.id)
                ? {
                    automationId: input.id,
                    beforeRequests: canonical.requests.length,
                    beforeCompleted: model.completedRequests,
                    brokerRequests: 0,
                    classes: new Map<string, number>(),
                  }
                : undefined;
            if (current) {
              measurement = current;
            }
            const active = createDeferredCore<void>();
            activePasses.set(input.id, active);
            try {
              return await input.run();
            } catch (error) {
              observed?.reject(error);
              throw error;
            } finally {
              if (current) {
                measurement = undefined;
                console.info(
                  "Synthetic scheduled Research attribution:",
                  JSON.stringify({
                    automationId: current.automationId,
                    writerBrokerRequests: current.brokerRequests,
                    topRequestClasses: [...current.classes]
                      .toSorted((left, right) => right[1] - left[1])
                      .slice(0, 8)
                      .map(([requestClass, count]) => ({ requestClass, count })),
                    modelRequests: canonical.requests.length - current.beforeRequests,
                    completedModelRequests: model.completedRequests - current.beforeCompleted,
                    limitExceeded: current.failure !== undefined,
                    unmeasuredWriterBrokerRequests: { ...unmeasuredBrokerRequests },
                    synthetic: true,
                  }),
                );
                if (current.failure) {
                  observed?.reject(current.failure);
                }
              }
              if (activePasses.get(input.id) === active) {
                activePasses.delete(input.id);
              }
              if (plannedPasses.get(input.id) === planned) {
                plannedPasses.delete(input.id);
              }
              active.resolve();
              planned.settled.resolve();
              observed?.resolve();
            }
          },
        });
      },
    );
    const invoke = (
      member: Member,
      route: string,
      init: { method?: string; body?: object; headers?: Record<string, string> } = {},
    ) => fixture.call(member, route, init, capabilities);
    const settlePasses = async () => {
      while (activePasses.size) {
        await Promise.all([...activePasses.values()].map((pass) => pass.promise));
      }
    };
    const restart = async () => {
      await settlePasses();
      plannedPasses.clear();
      await fixture.restart();
      await Promise.all(
        [...plannedPasses.values()]
          .filter((pass) => pass.atMs <= Date.now())
          .map((pass) => pass.settled.promise),
      );
    };
    const waitForPass = async (automationId: string, measureResearch = false) => {
      await settlePasses();
      const observed = createDeferredCore<void>();
      const identity = `protected-automation:${automationId}`;
      passes.set(identity, observed);
      if (measureResearch) {
        measuredPasses.add(identity);
      }
      const beforeErrors = canonical.errors.length;
      const beforeRequests = canonical.requests.length;
      const beforeCompleted = model.completedRequests;
      try {
        await observed.promise;
        assert.deepEqual(canonical.errors.slice(beforeErrors), []);
        return {
          modelRequests: canonical.requests.length - beforeRequests,
          completedModelRequests: model.completedRequests - beforeCompleted,
        };
      } catch (error) {
        console.error("Synthetic fixture verification or serving failed:", error);
        throw error;
      } finally {
        passes.delete(identity);
        measuredPasses.delete(identity);
      }
    };
    const research = async (
      member: Member,
      mode: "check" | "complete",
      scene?: Parameters<typeof admitConversationsFixtureScenario>[0]["name"],
    ) => {
      const state = await fixture.ok(await invoke(member, "/research"));
      await settlePasses();
      model.research(mode, scene ? `fixture-scene-${scene}` : undefined);
      if (!state.enabled) {
        return { enabled: false, modelRequests: 0, completedModelRequests: 0 };
      }
      return {
        enabled: true,
        ...(await waitForPass(state.automationId, true)),
        topics: await fixture.ok(await invoke(member, "/research/topics")),
        outcomes: await fixture.ok(await invoke(member, "/research/outcomes")),
      };
    };
    const setResearchEnabled = async (member: Member, enabled: boolean) => {
      const state = await fixture.ok(await invoke(member, "/research"));
      if (state.enabled !== enabled) {
        await fixture.ok(
          await invoke(member, `/automations/${state.automationId}`, {
            method: "PATCH",
            headers: { "if-match": state.version },
            body: { enabled },
          }),
        );
      }
    };
    const send = async (
      member: Member,
      chatId: string,
      text: string,
      requested: Parameters<typeof model.script>[1],
      mentions?: Array<{ agentId: string }>,
    ) => {
      model.script(text, requested);
      const response = await invoke(member, `/chats/${chatId}/turns`, {
        method: "POST",
        body: {
          provider: "sparky",
          model: "synthetic",
          text,
          thinking: "medium",
          ...(mentions ? { mentions } : {}),
        },
      });
      assert.equal(response.status, 200, await response.clone().text());
      const stream = await response.text();
      assert.equal(stream.includes('"type":"error"'), false, stream);
      assert.deepEqual(canonical.errors, []);
    };
    await restart();
    const members = Object.fromEntries(
      await Promise.all(
        (["owner", "recipient", "outsider"] as const).map(async (member) => {
          const main = await fixture.ok(await invoke(member, "/conversations/main"));
          model.registerMain(main.chatId);
          return [
            member,
            {
              profileId: fixture.id(member),
              headers: {
                "x-test-subject": subjects[member],
                "X-Grogu-Profile": fixture.id(member),
                "X-Alcove-Capabilities": capabilities,
              },
              mainChatId: main.chatId,
            },
          ];
        }),
      ),
    );
    let seed: Record<string, unknown> = {};
    for (const member of ["admin", "owner", "recipient", "second", "outsider"] as const) {
      const state = await fixture.ok(await invoke(member, "/research"));
      assert.equal(state.enabled, true, "Native startup must activate managed Research.");
      await setResearchEnabled(member, false);
    }
    if (options.seed !== false) {
      phase = "seed";
      const ownerMain = await fixture.ok(await invoke("owner", "/conversations/main"));
      const { chat: intake } = await fixture.ok(
        await invoke("owner", "/chats", {
          method: "POST",
          body: {},
        }),
      );
      await send("owner", intake.id, "Admit the fixture retained topic.", [
        {
          name: "research_topics",
          arguments: {
            action: "add",
            id: "fixture-expired-topic",
            title: "Short-lived fixture follow-up",
            notes: "Keep the synthetic notes when the deadline passes.",
            workState: "waiting",
            expiresAtMs: Date.now() - 1,
          },
        },
        {
          name: "research_topics",
          arguments: {
            action: "add",
            id: "fixture-completed-topic",
            title: "Fixture retained topic",
            completionRule: "Synthetic evidence answers the recorded question.",
          },
        },
      ]);
      await setResearchEnabled("owner", true);
      const completedPass = await research("owner", "complete");
      assert.equal(completedPass.modelRequests, 5);
      assert.equal(completedPass.completedModelRequests, 5);
      const expired = await fixture.ok(
        await invoke("owner", "/research/topics/fixture-expired-topic?lane=member", {
          headers: { "x-alcove-capabilities": `${capabilities}, research-topic-expiry-v1` },
        }),
      );
      assert.equal(expired.topic.status, "expired");
      assert.equal(expired.topic.notes, "Keep the synthetic notes when the deadline passes.");
      await setResearchEnabled("owner", false);
      const retained = await fixture.ok(await invoke("owner", "/research/outcomes"));
      assert.equal(retained.outcomes.length, 1);
      const catalog = await fixture.ok(await invoke("owner", "/automations/catalog"));
      const instructions = "Produce the fixture's synthetic public report.";
      const producer = await fixture.ok(
        await invoke("owner", "/automations/start", {
          method: "POST",
          body: {
            requestId: "fixture-public-producer",
            start: true,
            draft: {
              name: "Fixture public watch",
              instructions,
              whenToNotify: "After a synthetic report.",
              agentId: catalog.defaultAgentId,
              model: { provider: "sparky", id: "synthetic" },
              thinking: "medium",
              contextAccess: "isolated",
              schedule: { kind: "every", everyMs: fixtureCadenceMs },
            },
          },
        }),
        201,
      );
      await fixture.ok(
        await invoke("owner", `/automations/${producer.automationId}/publication`, {
          method: "PUT",
        }),
      );
      await fixture.ok(
        await invoke("recipient", `/automations/${producer.automationId}/follow`, {
          method: "PUT",
          body: { subscribed: true },
        }),
      );
      await waitForPass(producer.automationId);
      await fixture.ok(
        await invoke("owner", `/automations/${producer.automationId}`, {
          method: "PATCH",
          headers: { "if-match": producer.version },
          body: { enabled: false },
        }),
      );
      await send("owner", intake.id, "Admit the fixture active topic.", [
        {
          name: "research_topics",
          arguments: { action: "add", id: "fixture-active-topic", title: "Fixture active topic" },
        },
      ]);
      await send(
        "owner",
        intake.id,
        "Have Travel write the fixture topic and save a draft.",
        [
          {
            name: "research_topics",
            arguments: {
              action: "update",
              id: "fixture-active-topic",
              expectedRevision: 1,
              changes: { brief: "Synthetic ordinary specialist update." },
            },
          },
          {
            name: "automations_start",
            arguments: {
              requestId: "fixture-specialist-draft",
              start: false,
              draft: {
                name: "Fixture specialist draft",
                instructions: "A synthetic member-scoped travel watch.",
                whenToNotify: "Only on synthetic changes.",
                agentId: catalog.defaultAgentId,
                model: { provider: "sparky", id: "synthetic" },
                thinking: "medium",
                contextAccess: "member",
                schedule: { kind: "every", everyMs: fixtureCadenceMs },
              },
            },
          },
          { name: "automations_read", arguments: { automationId: producer.automationId } },
        ],
        [{ agentId: "travel" }],
      );
      const specialistTopics = await fixture.ok(await invoke("owner", "/research/topics"));
      assert.equal(
        specialistTopics.topics.find((topic: { id: string }) => topic.id === "fixture-active-topic")
          ?.revision,
        "2",
      );
      const specialistDraft = await fixture.ok(
        await invoke("owner", "/automations/start/fixture-specialist-draft"),
      );
      assert.equal(specialistDraft.enabled, false);
      for (let first = 0; first < 51; first += 8) {
        const ids = Array.from(
          { length: Math.min(8, 51 - first) },
          (_, index) => `fixture-history-topic-${first + index}`,
        );
        await send(
          "owner",
          intake.id,
          `Admit fixture history batch ${first}.`,
          ids.map((id) => ({
            name: "research_topics",
            arguments: { action: "add", id, title: `Retained fixture history ${id}` },
          })),
        );
        const current = await fixture.ok(await invoke("owner", "/research/topics"));
        for (const id of ids) {
          const topic = current.topics.find((candidate: { id: string }) => candidate.id === id);
          assert.ok(topic, `The native add must admit ${id}.`);
          await fixture.ok(
            await invoke("owner", `/research/topics/${id}/close`, {
              method: "POST",
              body: {
                requestId: `fixture-close-${id}`,
                expectedRevision: topic.revision,
                lane: "member",
                confirm: true,
              },
            }),
          );
        }
      }
      const authority = { profileId: fixture.id("owner"), assertCurrent() {} };
      const mainEntry = await fixture.chats.readEntry(authority, ownerMain.chatId);
      for (let index = 0; index < 45; index++) {
        await fixture.chats.saveUserMessage(authority, ownerMain.chatId, {
          runId: `fixture-history-user-${index}`,
          text: `Synthetic history question ${index + 1}.`,
          timestamp: Date.now(),
          parentLifecycleRevision: mainEntry.lifecycleRevision ?? null,
        });
        await fixture.chats.appendConversationMessage(authority, ownerMain.chatId, {
          operationId: `fixture-history-${index}`,
          text: `Synthetic retained history ${index + 1}.`,
        });
      }
      assert.equal((await invoke("recipient", `/chats/${ownerMain.chatId}`)).status, 404);
      const producerRuns = await fixture.ok(
        await invoke("owner", `/automations/${producer.automationId}/run-history`),
      );
      assert.ok(producerRuns.runs.some((run: { status: string }) => run.status === "succeeded"));
      const ownerInbox = await fixture.ok(await invoke("owner", "/automations/inbox"));
      const recipientInbox = await fixture.ok(await invoke("recipient", "/automations/inbox"));
      assert.ok(
        ownerInbox.entries.some(
          (entry: { automationId: string; main?: unknown }) =>
            entry.automationId === producer.automationId && entry.main,
        ),
        JSON.stringify(ownerInbox),
      );
      assert.ok(
        recipientInbox.entries.some(
          (entry: { automationId: string; main?: unknown }) =>
            entry.automationId === producer.automationId && entry.main,
        ),
        JSON.stringify(recipientInbox),
      );
      seed = {
        automationId: producer.automationId,
        activeTopicId: "fixture-active-topic",
        retainedOutcome: retained.outcomes[0],
        intakeChatId: intake.id,
      };
    }
    phase = "runtime";
    model.research("check");
    const key = randomBytes(32).toString("hex");
    const staticClient = options.clientRoot
      ? await createProtectedStaticClient(await root(path.resolve(options.clientRoot)))
      : undefined;
    let changing = false;
    const control = async (request: Request) => {
      if (request.method !== "POST" || request.headers.get("X-Conversations-Fixture-Key") !== key) {
        return json(
          { error: { code: "fixture_denied", message: "Synthetic control capability required." } },
          403,
        );
      }
      const size = Number(request.headers.get("content-length"));
      if (!Number.isInteger(size) || size < 1 || size > 16_384) {
        return json(
          { error: { code: "fixture_invalid", message: "A bounded JSON control is required." } },
          400,
        );
      }
      const value: unknown = await request.json();
      if (!isRecord(value)) {
        return json({ error: { code: "fixture_invalid", message: "Invalid control." } }, 400);
      }
      if (
        value.action === "script" &&
        typeof value.text === "string" &&
        Array.isArray(value.calls)
      ) {
        const requested = value.calls.map((call) => {
          if (!isRecord(call) || typeof call.name !== "string" || !isRecord(call.arguments)) {
            throw new Error("Invalid synthetic tool call.");
          }
          return { name: call.name, arguments: call.arguments };
        });
        return json({ scriptId: model.script(value.text, requested, value.hold === true) });
      }
      if (value.action === "release" && typeof value.scriptId === "string") {
        return json(model.release(value.scriptId));
      }
      if (value.action === "script-status" && typeof value.scriptId === "string") {
        return json(model.status(value.scriptId));
      }
      if (value.action === "wait-script" && typeof value.scriptId === "string") {
        return json(await model.waitStarted(value.scriptId));
      }
      if (["scenario", "research", "restart"].includes(String(value.action))) {
        if (changing) {
          return json(
            { error: { code: "fixture_busy", message: "A fixture lifecycle action is running." } },
            409,
          );
        }
        changing = true;
        try {
          if (
            value.action === "scenario" &&
            (value.name === "desktop" || value.name === "phone" || value.name === "api")
          ) {
            return json(
              await admitConversationsFixtureScenario({
                fixture,
                invoke,
                send,
                seed,
                name: value.name,
              }),
            );
          }
          if (
            value.action === "research" &&
            (value.mode === "check" || value.mode === "complete") &&
            (value.scene === undefined ||
              value.scene === "desktop" ||
              value.scene === "phone" ||
              value.scene === "api") &&
            (value.member === "owner" ||
              value.member === "recipient" ||
              value.member === "outsider")
          ) {
            return json(await research(value.member, value.mode, value.scene));
          }
          if (value.action === "restart") {
            await restart();
            return json({ restarted: true, modelRequests: canonical.requests.length });
          }
        } finally {
          changing = false;
        }
      }
      if (value.action === "stats") {
        return json({
          modelRequests: canonical.requests.length,
          completedModelRequests: model.completedRequests,
          unmeasuredWriterBrokerRequests: { ...unmeasuredBrokerRequests },
          errors: canonical.errors,
        });
      }
      return json(
        { error: { code: "fixture_invalid", message: "Unknown synthetic control." } },
        400,
      );
    };
    const server = createProtectedServer(
      origin,
      (request) =>
        new URL(request.url).pathname === controlPath
          ? control(request)
          : fixture.app.fetch(request),
      staticClient,
    );
    listener = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, "127.0.0.1", resolve);
    });
    const git = promisify(execFile);
    const head = (await git("git", ["rev-parse", "HEAD"])).stdout.trim();
    const paths = (await git("git", ["ls-files", "-m", "-o", "--exclude-standard", "-z"])).stdout
      .split("\0")
      .filter(Boolean)
      .toSorted();
    const digest = createHash("sha256").update(head);
    for (const filename of paths) {
      digest
        .update(filename)
        .update("\0")
        .update(await readFile(filename));
    }
    const ready = {
      origin,
      members,
      seed,
      controls: { path: controlPath, headers: { "X-Conversations-Fixture-Key": key } },
      runtime: { head, dirtyDigest: digest.digest("hex"), pid: process.pid },
      synthetic: true,
      client: options.clientRoot ? "served" : "api-only",
    };
    return { ready, stop, fixture, model, canonical, invoke, send, research };
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Synthetic fixture startup and cleanup failed.",
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "allow-synthetic-fixture": { type: "boolean", default: false },
      port: { type: "string", default: "19991" },
      ready: { type: "string" },
      "client-root": { type: "string" },
      "verify-only": { type: "boolean", default: false },
    },
  });
  if (!values["allow-synthetic-fixture"] || !values.ready) {
    throw new Error("Pass --allow-synthetic-fixture and --ready <new proof file>.");
  }
  const running = await startConversationsFixture({
    allowSynthetic: true,
    port: Number(values.port),
    clientRoot: values["client-root"],
  });
  const readyPath = path.resolve(values.ready);
  let wroteReady = false;
  try {
    await writeFile(readyPath, JSON.stringify(running.ready, null, 2), { mode: 0o600, flag: "wx" });
    wroteReady = true;
    process.stdout.write(`Synthetic conversations fixture ready: ${readyPath}\n`);
    if (values["verify-only"]) {
      await verifyConversationsFixture(running);
    } else {
      await new Promise<void>((resolve) => {
        process.once("SIGTERM", resolve);
        process.once("SIGINT", resolve);
      });
    }
  } finally {
    await running.stop();
    if (wroteReady) {
      await writeFile(readyPath, JSON.stringify({ ...running.ready, stopped: true }, null, 2), {
        mode: 0o600,
      });
    }
  }
}
