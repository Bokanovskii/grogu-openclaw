import assert from "node:assert/strict";
import childProcess, { ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request } from "node:https";
import { createConnection, createServer as createTcpServer, type Server } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { withTestDir } from "../../src/test-helpers/temp-dir.js";
import {
  createLocalConnectionRpcClient,
  listenLocalConnectionRpc,
} from "./local-connection-rpc.js";
import { connectionFixtureCertificates as certificates } from "./local-connection-rpc.test-support.js";
import { createAppleCalendarReadPolicy } from "./personal-mcp-calendar-policy.js";
import {
  connectorReadFailureStage,
  messagesReadPhaseObserver,
  type ConnectorReadStage,
} from "./personal-mcp-foreground-admission.js";
import {
  composeProtectedPersonalConnectionHost,
  type ProtectedPersonalConnectionHost,
} from "./personal-mcp-host.js";
import { createLocalPersonalMcpConnector } from "./personal-mcp-local.js";
import { bindLocalPersonalMcpRun, createLocalPersonalMcpRpcDispatch } from "./personal-mcp-rpc.js";
import { seaglassSearchMessagesTool } from "./personal-mcp-seaglass-policy.js";
import { runPersonalMcpService } from "./personal-mcp-service.js";
import {
  createForegroundCalendarList,
  createForegroundRecentMessages,
  type LocalForegroundCalendarList,
  type LocalForegroundRecentMessages,
} from "./personal-mcp.js";
import {
  createPersonalReaderForegroundOperator,
  createPersonalReaderScheduledCalendarHost,
} from "./personal-reader-control.js";
import {
  createSeaglassReaderConnector,
  sealedSeaglassCommand,
  sealedSeaglassMode,
  sealedSeaglassReadTools,
} from "./personal-reader-seaglass.js";
import { writeSyntheticSeaglassReader } from "./personal-reader-seaglass.test-support.js";
import { telemetryEvent } from "./telemetry-contract.js";
import { createProtectedTurnTiming } from "./turn-timing.js";

const HOST = "127.0.0.1";
const SERVICE = "connection-service.localhost";

void test("a settled Messages failure guides recovery only while registration is current", async () => {
  await withTestDir({ prefix: "seaglass-diagnostic-rpc-" }, async (dir) => {
    const tls = certificates(dir);
    const reservation = createTcpServer();
    const port = await bind(reservation);
    await reservation[Symbol.asyncDispose]();
    const command = await writeSyntheticSeaglassReader(
      dir,
      {},
      `const cause = JSON.parse(input).arguments.since ? "invalid-arguments" : "database-locked";
process.stderr.write("SEAGLASS_FAILURE:" + cause + "\\nSeaglass reader could not complete the request.\\n", () => process.exit(1));`,
    );
    for (const [disconnectDuringRetirement, invalidArguments] of [
      [false, false],
      [true, false],
      [false, true],
    ]) {
      const signal = new AbortController().signal;
      const authority = { profileId: "owner", signal, assertCurrent() {}, async revalidate() {} };
      const connector = createSeaglassReaderConnector(command, signal);
      let connected = true;
      let server: Awaited<ReturnType<typeof listenLocalConnectionRpc>> | undefined;
      const source = createForegroundRecentMessages({
        id: "messages",
        profileId: authority.profileId,
        revoked: signal,
        operator: {
          sessionId: "session",
          generation: "registration",
          async observeStatus(binding) {
            return { binding, state: connected ? "connected" : "unavailable" };
          },
          async admit(binding) {
            await connector.start();
            server = await listenLocalConnectionRpc(
              { ...tls.server, port },
              createLocalPersonalMcpRpcDispatch(binding, authority, {
                connector,
                readTools: sealedSeaglassReadTools,
                revoked: signal,
              }),
            );
            return { binding, rpc: { ...tls.client, port } };
          },
          async retire() {
            await connector.stop();
            await server?.[Symbol.asyncDispose]();
            connected = !disconnectDuringRetirement;
          },
        },
      });
      const read = source.prepareOwnerRead(authority);
      assert.ok(read);
      const phases = new Map<string, number>();
      await assert.rejects(
        messagesReadPhaseObserver.run(
          (phase, ms) => phases.set(phase, ms),
          () =>
            read.read({
              tool: "search_messages",
              args: invalidArguments ? { since: "last Tuesday" } : {},
            }),
        ),
        (error: unknown) => {
          assert.equal(
            connectorReadFailureStage(error),
            disconnectDuringRetirement
              ? "run-ended"
              : invalidArguments
                ? "invalid-arguments"
                : "database-locked",
          );
          assert.ok(Number.isSafeInteger(phases.get("messages_rpc_ms")));
          if (invalidArguments) {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Use day|ISO 8601/u);
            assert.match(error.message, /since must be before until/u);
            assert.doesNotMatch(error.message, /last Tuesday/u);
          }
          return true;
        },
      );
    }
  });
});

void test("a count poll skips a busy reader and does not refuse a waiting chat read", async () => {
  await withTestDir({ prefix: "seaglass-count-slot-" }, async (dir) => {
    const tls = certificates(dir);
    const reservation = createTcpServer();
    const port = await bind(reservation);
    await reservation[Symbol.asyncDispose]();
    const signal = new AbortController().signal;
    const authority = { profileId: "owner", signal, assertCurrent() {}, async revalidate() {} };
    const pollDispatched = createDeferredCore<void>();
    const releasePoll = createDeferredCore<void>();
    const calls: string[] = [];
    let server: Awaited<ReturnType<typeof listenLocalConnectionRpc>> | undefined;
    const bounds = { since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z" };
    const source = createForegroundRecentMessages({
      id: "messages",
      profileId: authority.profileId,
      revoked: signal,
      operator: {
        sessionId: "session",
        generation: "registration",
        async observeStatus(binding) {
          return { binding, state: "connected" };
        },
        async admit(binding) {
          server = await listenLocalConnectionRpc(
            { ...tls.server, port },
            createLocalPersonalMcpRpcDispatch(binding, authority, {
              revoked: signal,
              readTools: sealedSeaglassReadTools,
              connector: {
                async call(tool, args) {
                  calls.push(tool);
                  assert.deepEqual(JSON.parse(args), bounds);
                  if (calls.length === 1) {
                    pollDispatched.resolve();
                    await releasePoll.promise;
                  }
                  return {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify({ ...bounds, incoming: 1, outgoing: 0, total: 1 }),
                      },
                    ],
                  };
                },
              },
            }),
          );
          return { binding, rpc: { ...tls.client, port } };
        },
        async retire() {
          await server?.[Symbol.asyncDispose]();
        },
      },
    });
    const bound = source.prepareOwnerRead(authority);
    assert.ok(bound);
    const poll = bound.readCountIfIdle(bounds);
    await pollDispatched.promise;
    const liveRead = bound.read({ tool: "count_messages", args: bounds });
    try {
      assert.equal(await bound.readCountIfIdle(bounds), null);
    } finally {
      releasePoll.resolve();
    }
    const [count, live] = await Promise.all([poll, liveRead]);
    assert.ok(count);
    assert.equal(JSON.parse(count).incoming, 1);
    assert.equal(JSON.parse(live).incoming, 1);
    assert.deepEqual(calls, ["count_messages", "count_messages"]);
  });
});

void test("concurrent Messages reads on one login wait their turn instead of failing", async () => {
  const signal = new AbortController().signal;
  const authority = { profileId: "owner", signal, assertCurrent() {}, async revalidate() {} };
  for (const retireFails of [false, true]) {
    const events: string[] = [];
    const firstAdmitted = createDeferredCore<void>();
    const releaseFirst = createDeferredCore<void>();
    const firstRetiring = createDeferredCore<void>();
    const releaseRetirement = createDeferredCore<void>();
    const firstInvocation = new AbortController();
    let admits = 0;
    const source = createForegroundRecentMessages({
      id: "messages",
      profileId: authority.profileId,
      revoked: signal,
      operator: {
        sessionId: "session",
        generation: "registration",
        async observeStatus(binding) {
          return { binding, state: "connected" };
        },
        async admit() {
          const read = ++admits;
          events.push(`admit ${read}`);
          if (read === 1) {
            firstAdmitted.resolve();
            await releaseFirst.promise;
          }
          throw Object.assign(new Error("fixture admit stops here"), {
            connectorReadStage: "control-failed",
          });
        },
        async retire() {
          events.push(`retire ${admits}`);
          if (admits === 1 && !retireFails) {
            firstRetiring.resolve();
            await releaseRetirement.promise;
          }
          if (retireFails) {
            throw new Error("fixture retire not confirmed");
          }
        },
      },
    });
    const stageOf = async (read: Promise<unknown>) => {
      try {
        await read;
        return "ok";
      } catch (error) {
        return connectorReadFailureStage(error);
      }
    };
    const timing = createProtectedTurnTiming(performance.now());
    timing.toolCalls.retainForTrace();
    const written: ReturnType<typeof timing.qualificationSpans>["toolEvents"] = [];
    timing.toolCalls.writeLive("fixture", (event) => written.push(event));
    const read = async (id: string, invocation?: AbortSignal) => {
      timing.toolCalls.start(id, "search_messages");
      const stage = await stageOf(
        messagesReadPhaseObserver.run(
          (phase, ms) => timing.toolCalls.noteMessagesReadPhase(id, phase, ms),
          () =>
            source
              .prepareOwnerRead(authority)!
              .read({ tool: "search_messages", args: {} }, invocation),
        ),
      );
      if (!invocation?.aborted) {
        timing.toolCalls.finish(id, { status: "failed" });
      }
      return stage;
    };
    const first = read("first", firstInvocation.signal);
    await firstAdmitted.promise;
    const second = read("second");
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(events, ["admit 1"], "The second read waits instead of failing busy.");
    releaseFirst.resolve();
    if (retireFails) {
      assert.deepEqual(await Promise.all([first, second]), [
        "retire-unconfirmed",
        "retire-unconfirmed",
      ]);
      assert.deepEqual(events, ["admit 1", "retire 1"]);
    } else {
      await firstRetiring.promise;
      firstInvocation.abort();
      assert.equal(await first, "run-ended");
      const firstRow = timing.qualificationSpans("fixture").toolEvents[0];
      assert.ok(firstRow?.type === "tool.call");
      assert.equal(firstRow.facts.messages_retirement_ms, undefined);
      assert.deepEqual(events, ["admit 1", "retire 1"]);
      releaseRetirement.resolve();
      assert.equal(await second, "control-failed");
      assert.deepEqual(events, ["admit 1", "retire 1", "admit 2", "retire 2"]);
      const updated = written.findLast((event) => event.event_id === firstRow.event_id);
      assert.ok(updated?.type === "tool.call");
      assert.equal(updated.facts.duration_ms, firstRow.facts.duration_ms);
      assert.ok(Number.isSafeInteger(updated.facts.messages_retirement_ms));
      const secondRow = written.at(-1);
      assert.ok(secondRow?.type === "tool.call");
      assert.notEqual(secondRow.event_id, firstRow.event_id);
      assert.ok(Number.isSafeInteger(secondRow.facts.messages_queue_ms));
      assert.ok(Number.isSafeInteger(secondRow.facts.messages_admission_ms));
      assert.ok(Number.isSafeInteger(secondRow.facts.messages_retirement_ms));
      assert.equal(secondRow.facts.messages_rpc_ms, undefined);
      assert.ok(telemetryEvent.safeParse(secondRow).success);
    }
  }
});

async function bind(server: Server) {
  const listening = once(server, "listening");
  server.listen(0, HOST);
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

const deadline = () => Date.now() + 10_000;

function postEnvelope(
  port: number,
  ca: Buffer,
  body: string,
  credentials: Partial<ReturnType<typeof certificates>["client"]>,
) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      {
        ca,
        ...credentials,
        agent: false,
        host: HOST,
        port,
        servername: SERVICE,
        method: "POST",
        path: "/rpc/v1",
        signal: AbortSignal.timeout(5_000),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
        res.once("error", reject);
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

const serviceFixture = String.raw`
  const fs = require("node:fs");
  if (process.env.FIXTURE_CAPTURE) {
    fs.writeFileSync("calendar-argv", JSON.stringify(process.argv.slice(2)));
  }
  if (process.env.FIXTURE_MESSAGES) {
    fs.writeFileSync("messages-env", JSON.stringify([
      process.env.SEAGLASS_MCP_MODE, process.env.SEAGLASS_CHAT_DB_SOURCE,
      process.argv.slice(2),
    ]));
  }
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    if (process.env.FIXTURE_CAPTURE && request.method === "tools/call") {
      fs.appendFileSync("calendar-calls", JSON.stringify(request.params) + "\n");
    }
    let result = request.method === "initialize" ? {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "synthetic-service-provider", version: "1" },
    } : request.method === "tools/list" ? {
      tools: process.env.FIXTURE_TOOL.split(",").map(
        (name) => ({ name, inputSchema: { type: "object" } }),
      ),
    } : { content: [{ type: "text", text: process.env.FIXTURE_REPLY ?? "synthetic result" }] };
    if (process.env.FIXTURE_MESSAGES && request.method === "tools/call") {
      if (request.params.name === "recent_messages" && request.params.arguments.limit === 49) {
        result = { isError: true, content: [{ type: "text", text:
          "Messages-only reply is too large. Use a smaller limit, a narrower time range, or include_text=false."
        }] };
      } else if (request.params.name === "get_conversation") {
        result = { content: [{ type: "text", text: "x".repeat(24_400) }] };
      }
    }
    if (request.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
    }
  }).on("close", () => fs.writeFileSync("provider-stopped", String(process.pid)));
`;
const recordProviderStart = '\nfs.appendFileSync("provider-starts", "start\\n");';

async function foregroundReadHttp(t: TestContext, stateDir: string, hashLogin = false) {
  const [
    {
      ProtectedForegroundCalendarChoicesSchema,
      ProtectedForegroundCalendarListApprovalSchema,
      ProtectedForegroundMessagesConversationApprovalSchema,
      ProtectedForegroundMessagesConversationChoicesSchema,
      ProtectedForegroundRecentMessagesApprovalSchema,
    },
    { root },
    { closeOpenClawStateDatabaseByPathAsync },
    { resolveOpenClawStateSqlitePath },
    { migrateProtectedSubjects },
    { ProtectedError },
    { createProtectedHttp },
    { resolveProtectedProfile },
    { createProtectedServer },
  ] = await Promise.all([
    import("@openclaw/gateway-protocol/protected"),
    import("../../src/infra/fs-safe.js"),
    import("../../src/state/openclaw-state-db-cache.js"),
    import("../../src/state/openclaw-state-db.paths.js"),
    import("./admission-store.js"),
    import("./errors.js"),
    import("./http.js"),
    import("./identity.js"),
    import("./server.js"),
  ]);
  const issuer = "https://access.example";
  const origin = "https://alcove.example";
  const owner = "00000000-0000-4000-8000-000000000001";
  const member = "00000000-0000-4000-8000-000000000002";
  const expiresAt = Date.now() + 120_000;
  const identity = (subject: string, login: string) => ({
    issuer,
    subject,
    kind: "human" as const,
    sessionId: hashLogin
      ? createHash("sha256").update(`${subject}:${login}`).digest("hex")
      : `${subject}:${login}`,
    expiresAt,
    assertCurrent() {},
    async revalidate() {},
  });
  const usersDir = join(stateDir, "users");
  await mkdir(usersDir, { mode: 0o700 });
  const storageKey = join(stateDir, "storage.key");
  await writeFile(storageKey, randomBytes(32), { flag: "wx", mode: 0o600 });
  const oldKey = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = storageKey;
  t.after(() => {
    if (oldKey === undefined) {
      delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
    } else {
      process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = oldKey;
    }
  });
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: storageKey,
  };
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [owner, member] });
  const primary = identity(owner, "primary");
  const profile = (subject: string) =>
    resolveProtectedProfile(identity(subject, "primary"), { env, assertCurrent() {} });
  const ownerProfile = await profile(owner);
  const memberProfile = await profile(member);
  const usersRoot = await root(usersDir);
  return {
    profileId: ownerProfile.id,
    sessionId: primary.sessionId,
    choicesSchema: ProtectedForegroundCalendarChoicesSchema,
    approvalSchema: ProtectedForegroundCalendarListApprovalSchema,
    messagesApprovalSchema: ProtectedForegroundRecentMessagesApprovalSchema,
    conversationApprovalSchema: ProtectedForegroundMessagesConversationApprovalSchema,
    conversationChoicesSchema: ProtectedForegroundMessagesConversationChoicesSchema,
    async listen(
      source: LocalForegroundCalendarList | LocalForegroundRecentMessages,
      assertRetired: () => void,
      hostMode?: "off" | "enabled" | "wrong-profile",
      calendarReader?: Extract<
        ProtectedPersonalConnectionHost,
        { calendarReader: unknown }
      >["calendarReader"],
      messagesReader?: Extract<
        ProtectedPersonalConnectionHost,
        { messagesReader: unknown }
      >["messagesReader"],
    ) {
      const calendar = "selectedCalendars" in source;
      const reviewedConversation = messagesReader?.reviewedConversation;
      const settings = { accessIssuer: issuer, ownerSubject: owner };
      const observeStatus = source.operator.observeStatus;
      const registration = observeStatus && {
        profileId: hostMode === "wrong-profile" ? memberProfile.id : ownerProfile.id,
        sessionId: source.operator.sessionId,
        issuer,
        ownerSubject: owner,
      };
      let siblingAdmissions = 0;
      function hostOptions() {
        assert.ok(registration && observeStatus);
        if (calendarReader) {
          return composeProtectedPersonalConnectionHost(
            { ...settings, localPersonalConnections: true },
            { ...registration, calendarReader },
          );
        }
        if (messagesReader) {
          return composeProtectedPersonalConnectionHost(
            { ...settings, localPersonalConnections: hostMode !== "off" },
            { ...registration, messagesReader },
          );
        }
        const connector = {
          id: source.id,
          revoked: source.revoked,
          operator: { ...source.operator, observeStatus },
        };
        const sibling: Extract<
          ProtectedPersonalConnectionHost,
          { recentMessages: unknown }
        >["recentMessages"] = {
          ...connector,
          id: "sibling",
          revoked: new AbortController().signal,
          operator: {
            ...connector.operator,
            async observeStatus(binding) {
              return { binding, state: "connected" };
            },
            async admit() {
              siblingAdmissions++;
              assert.fail("Status inspection cannot start the sibling helper.");
            },
            async retire() {
              assert.fail("Status inspection cannot retire the sibling helper.");
            },
          },
        };
        const host = {
          ...registration,
          calendar: {
            ...(calendar ? connector : sibling),
            selectedCalendars: calendar
              ? source.selectedCalendars
              : [{ calendarId: "other-native-calendar", label: "Personal" }],
          },
          recentMessages: calendar ? sibling : connector,
        };
        assert.throws(
          () =>
            composeProtectedPersonalConnectionHost({ ...settings, localPersonalConnections: true }),
          /require a matching owner and trusted host binding/u,
        );
        assert.throws(
          () =>
            composeProtectedPersonalConnectionHost(
              { ...settings, localPersonalConnections: true },
              { ...host, ownerSubject: member },
            ),
          /require a matching owner and trusted host binding/u,
        );
        return composeProtectedPersonalConnectionHost(
          { ...settings, localPersonalConnections: hostMode === "off" ? undefined : true },
          host,
        );
      }
      const app = createProtectedHttp({
        origin,
        ...settings,
        directory: { issuer, allowedSubjects: [owner, member] },
        stateDir,
        usersRoot,
        ...(hostMode
          ? hostOptions()
          : calendar
            ? { localForegroundCalendarList: source }
            : { localForegroundRecentMessages: source }),
        async verifyIdentity(incoming) {
          const subject = incoming.headers.get("x-test-subject");
          if (subject !== owner && subject !== member) {
            throw new ProtectedError(401, "unauthorized", "Sign in.");
          }
          return identity(subject, incoming.headers.get("x-test-login") ?? "primary");
        },
        maxChatsPerUser: 3,
        maxFileBytes: 1024,
        turns: {
          models: [],
          async run() {
            assert.fail("A foreground read cannot run a turn.");
          },
        },
      });
      const route = `/api/protected/v1/personal-connections/${
        reviewedConversation
          ? "messages-conversation"
          : calendar
            ? "calendar-events"
            : "recent-messages"
      }`;
      const server = createProtectedServer(origin, async (incoming) => {
        const response = await app.fetch(incoming);
        if (new URL(incoming.url).pathname === `${route}/approval` && response.status === 200) {
          assertRetired();
        }
        return response;
      });
      t.after(async () => {
        await app.shutdown();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
        await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(env));
      });
      const port = await bind(server);
      const send = (
        path: string,
        method: "GET" | "POST" | "DELETE",
        body?: object,
        login = "primary",
      ) =>
        fetch(`http://${HOST}:${port}${path}`, {
          method,
          signal: AbortSignal.timeout(10_000),
          headers: {
            origin,
            "x-grogu-profile": login === "member" ? memberProfile.id : ownerProfile.id,
            "x-test-subject": login === "anonymous" ? "" : login === "member" ? member : owner,
            "x-test-login": login,
            ...(body && { "content-type": "application/json" }),
          },
          ...(body && { body: JSON.stringify(body) }),
        });
      return {
        read: (suffix: string, method: "GET" | "POST" | "DELETE", body?: object, login?: string) =>
          send(`${route}${suffix}`, method, body, login),
        siblingMessages: (suffix: string, body: object) =>
          send(`/api/protected/v1/personal-connections/recent-messages${suffix}`, "POST", body),
        siblingAdmissions: () => siblingAdmissions,
        inspect: (path: "/me" | "/personal-connections/status", login?: string) =>
          send(`/api/protected/v1${path}`, "GET", undefined, login),
      };
    },
  };
}

const foregroundReadCases = [
  "allow",
  "wrong receipt",
  "wrong receiver run",
  "cancel before admission",
  "cancel admission",
  "revoke before admission",
  "revoke during admission",
  "authority ends before dispatch",
  "authority ends before release",
  "uncertain retirement",
  "HTTP owner allow",
  "HTTP cancel during admission",
  "HTTP Messages owner allow",
  "HTTP Messages cancel during admission",
  "HTTP Messages observed owner allow",
  "HTTP Messages observed approval becomes stale",
  "HTTP Messages observed status changes before release",
] as const;
const hostReadCases = [
  "HTTP host flag off",
  "HTTP host wrong profile",
  "HTTP host Calendar owner allow",
  "HTTP host Messages owner allow",
  "HTTP host Calendar revoked before approval",
  "HTTP host Calendar status changes before release",
] as const;
const fixedCalendarCases = [
  "HTTP fixed Calendar owner allow",
  "HTTP fixed Calendar cancel during admission",
  "HTTP fixed Calendar grant changes during readiness",
  "HTTP fixed Calendar status changes before release",
  "HTTP fixed Calendar wrong receipt",
  "HTTP fixed Calendar wrong receiver profile",
  "HTTP fixed Calendar wrong retirement receipt",
] as const;
const messagesReaderCases = [
  "HTTP relay flag off",
  "HTTP relay owner allow",
  "HTTP relay cancel during admission",
  "HTTP relay wrong receiver run",
  "HTTP relay wrong mTLS peer",
  "HTTP relay status changes before release",
  "HTTP relay revoked before release",
  "HTTP relay wrong retirement receipt",
] as const;

test("foreground Calendar admits one exact approved action and recent Messages shares its helper boundary", (t) =>
  proveForegroundReads(t, foregroundReadCases));
void test("foreground owner host gates Calendar and recent Messages status and reads", (t) =>
  proveForegroundReads(t, hostReadCases));
void test("fixed Calendar control requires exact authenticated readiness and retires before release", (t) =>
  proveForegroundReads(t, fixedCalendarCases));
void test("scheduled Calendar control checks exact receipts, reader identity, and current claim", async (t) => {
  await withTestDir({ prefix: "scheduled-calendar-rpc-" }, async (dir) => {
    const tls = certificates(dir);
    const host = createPersonalReaderScheduledCalendarHost(tls.client);
    const registration = {
      kind: "scheduled-calendar",
      profileId: "owner",
      automationId: randomUUID(),
      definitionRevision: 3,
      connectionId: "connector",
      connectionGeneration: "registered",
      policyId: "reviewed",
      epoch: randomUUID(),
    } as const;
    const binding = {
      ...registration,
      scheduledAtMs: 1_800_000_000_000,
      generation: randomUUID(),
      runId: randomUUID(),
    };
    const readerBinding = {
      profileId: binding.profileId,
      connectionId: binding.connectionId,
      generation: binding.generation,
      runId: binding.runId,
    };
    const signal = new AbortController().signal;
    const actions: string[] = [];
    let active = true;
    let mode = "exact";
    let probes = 0;
    const verify = async () => {
      assert.ok(active, "current occurrence claim required");
    };
    await using server = await listenLocalConnectionRpc(
      { ...tls.server, port: 18792 },
      (payload) => {
        assert.deepEqual(payload, { action: "ready", binding: readerBinding });
        probes++;
        if (mode === "claim ends during readiness") {
          active = false;
        }
        return mode === "wrong reader" ? { ...readerBinding, runId: randomUUID() } : readerBinding;
      },
    );
    assert.ok(server.listening);
    t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
      const [file, argv, , callback] = args;
      assert.equal(file, "/usr/bin/sudo");
      assert.deepEqual(argv, [
        "-n",
        "--",
        "/Library/PrivilegedHelperTools/ai.grogu.personal-reader-control",
      ]);
      assert.ok(typeof callback === "function");
      const child = new ChildProcess();
      child.stdin = new Writable({
        write(chunk, _encoding, done) {
          const submitted: unknown = JSON.parse(String(chunk));
          assert.ok(submitted && typeof submitted === "object" && "action" in submitted);
          const { action } = submitted;
          assert.ok(action === "status" || action === "admit" || action === "retire");
          actions.push(action);
          assert.deepEqual(submitted, {
            action,
            binding: action === "status" ? registration : binding,
          });
          if (action === "admit" && mode === "claim ends before readiness") {
            active = false;
          }
          if (action === "admit" && mode === "controller failed") {
            callback(new Error("synthetic exec failure"), "");
            done();
            return;
          }
          callback(
            null,
            JSON.stringify(
              action === "status"
                ? { status: "connected" }
                : action === "admit" && mode === "controller refused"
                  ? { status: "unavailable" }
                  : {
                      status: action === "admit" ? "launched" : "retired",
                      binding:
                        mode === "wrong receipt"
                          ? { ...binding, scheduledAtMs: binding.scheduledAtMs + 1 }
                          : binding,
                    },
            ),
          );
          done();
        },
      });
      return child;
    });
    assert.deepEqual(await host.observeStatus(registration, signal), registration);
    assert.deepEqual(actions, ["status"]);
    assert.equal(probes, 0);
    active = false;
    await assert.rejects(host.admit(binding, signal, verify), /current occurrence claim/u);
    assert.deepEqual(actions, ["status"]);
    active = true;
    const failsAt = (stage: ConnectorReadStage) => (error: unknown) =>
      connectorReadFailureStage(error) === stage;
    mode = "wrong receipt";
    await assert.rejects(host.admit(binding, signal, verify), failsAt("admit-binding-mismatch"));
    await assert.rejects(host.retire(binding), failsAt("admit-binding-mismatch"));
    mode = "controller refused";
    await assert.rejects(host.admit(binding, signal, verify), failsAt("control-refused"));
    mode = "controller failed";
    await assert.rejects(host.admit(binding, signal, verify), failsAt("control-failed"));
    assert.equal(probes, 0);
    mode = "claim ends before readiness";
    await assert.rejects(host.admit(binding, signal, verify), /current occurrence claim/u);
    assert.equal(probes, 0);
    active = true;
    mode = "wrong reader";
    await assert.rejects(host.admit(binding, signal, verify), failsAt("reader-binding-mismatch"));
    mode = "claim ends during readiness";
    await assert.rejects(host.admit(binding, signal, verify), /current occurrence claim/u);
    active = true;
    mode = "exact";
    assert.deepEqual((await host.admit(binding, signal, verify)).binding, binding);
    assert.deepEqual(await host.retire(binding), binding);
    assert.equal(probes, 3);
  });
});
void test("Messages tool telemetry separates reader readiness from each status check", async (t) => {
  await withTestDir({ prefix: "messages-phases-" }, async (dir) => {
    const tls = certificates(dir);
    const actions: string[] = [];
    await using server = await listenLocalConnectionRpc({ ...tls.server, port: 18792 }, (frame) => {
      assert.ok(frame && typeof frame === "object" && "action" in frame && "binding" in frame);
      assert.equal(frame.action, "ready");
      actions.push("ready");
      return frame.binding;
    });
    assert.ok(server.listening);
    t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
      const callback = args[3];
      if (typeof callback !== "function") {
        assert.fail("Missing reader-control callback");
      }
      const child = new ChildProcess();
      child.stdin = new Writable({
        write(chunk, _encoding, done) {
          const { action, binding } = JSON.parse(String(chunk));
          actions.push(action);
          callback(
            null,
            JSON.stringify(
              action === "status"
                ? { status: "connected" }
                : { status: action === "admit" ? "launched" : "retired", binding },
            ),
          );
          done();
        },
      });
      return child;
    });
    const registration = { profileId: "owner", sessionId: "session", connectionId: "messages" };
    const operator = createPersonalReaderForegroundOperator({
      generation: "registered",
      tls: tls.client,
      async assertEnabled() {
        actions.push("registration");
      },
    });
    const signal = new AbortController().signal;
    const statusBinding = { ...registration, generation: "registered" };
    const grant = {
      ...registration,
      registrationGeneration: statusBinding.generation,
      generation: randomUUID(),
      runId: randomUUID(),
    };
    const timing = createProtectedTurnTiming(performance.now());
    timing.toolCalls.retainForTrace();
    timing.toolCalls.start("call", "search_messages");
    await messagesReadPhaseObserver.run(
      (phase, value) => timing.toolCalls.noteMessagesReadPhase("call", phase, value),
      async () => {
        await operator.observeStatus(statusBinding, signal);
        await operator.admit(grant, signal);
        await operator.retire(grant);
        await operator.observeStatus(statusBinding, signal);
      },
    );
    timing.toolCalls.finish("call", { status: "done" });
    const row = timing.qualificationSpans("fixture").toolEvents[0];
    assert.ok(row?.type === "tool.call");
    assert.ok(telemetryEvent.safeParse(row).success);
    assert.equal(row.facts.messages_ready_retries, 0);
    assert.equal(row.facts.messages_sudo_status_ms?.length, 2);
    for (const duration of [
      row.facts.messages_sudo_admit_ms,
      row.facts.messages_registration_ms,
      row.facts.messages_ready_ms,
      ...row.facts.messages_sudo_status_ms,
    ]) {
      assert.ok(Number.isSafeInteger(duration));
    }
    assert.deepEqual(
      actions.filter((action) => action !== "registration"),
      ["status", "admit", "ready", "retire", "status"],
    );
  });
});
void test("dedicated Seaglass relay binds one reviewed conversation to owner consent", (t) =>
  proveForegroundReads(t, messagesReaderCases));
void test("installed Main-only Messages status works from a second owner login", (t) =>
  proveForegroundReads(t, ["HTTP relay installed Main-only status"]));

async function proveForegroundReads(
  t: TestContext,
  cases: readonly (
    | (typeof foregroundReadCases)[number]
    | (typeof hostReadCases)[number]
    | (typeof fixedCalendarCases)[number]
    | (typeof messagesReaderCases)[number]
    | "HTTP relay installed Main-only status"
  )[],
) {
  await withTestDir({ prefix: "foreground-calendar-rpc-" }, async (dir) => {
    if (cases.some((mode) => /^HTTP (fixed|relay) /u.test(mode))) {
      const reservation = createTcpServer();
      const listening = once(reservation, "listening");
      reservation.listen(18792, HOST);
      await listening;
      await reservation[Symbol.asyncDispose]();
    }
    const tls = certificates(dir);
    const calendarId = "fixture-native-calendar";
    const window = { start: "2026-01-01T00:00:00Z", end: "2026-01-31T00:00:00Z", limit: 1 };
    const event = {
      title: "Synthetic appointment",
      start: "2026-01-02T00:00:00Z",
      end: "2026-01-02T01:00:00Z",
      isAllDay: false,
    };
    const readTools = createAppleCalendarReadPolicy([calendarId]).filter(
      ({ name }) => name === "calendar_list_events",
    );
    const messagesInput = { sinceTs: 1_799_000_000, beforeTs: 1_799_000_060, limit: 1 };
    const nativeMessage = {
      message_id: 12345,
      chat_id: 54321,
      ts: messagesInput.beforeTs - 0.125,
      is_from_me: false,
      handle: "synthetic@example.invalid",
      sender: "synthetic@example.invalid",
      has_attachment: true,
    };
    const reviewedConversation = { chatId: nativeMessage.chat_id, label: "Reviewed chat" };
    const conversationReply = {
      chat_id: reviewedConversation.chatId,
      n_messages: 1,
      messages: [
        {
          message_id: nativeMessage.message_id,
          ts: nativeMessage.ts,
          is_from_me: false,
          sender: nativeMessage.sender,
          text: "Synthetic body must not leave the reader flow",
          has_attachment: true,
          attachment_kind: "synthetic attachment",
        },
      ],
    };
    for (const mode of cases) {
      const overHttp = mode.startsWith("HTTP ");
      const relay = mode.startsWith("HTTP relay ");
      // Production's installed Seaglass reader is Main-only; its status still belongs to Settings.
      const mainOnly = mode === "HTTP relay installed Main-only status";
      const fixed = relay || mode.startsWith("HTTP fixed ");
      const messages =
        relay || mode.startsWith("HTTP Messages ") || mode === "HTTP host Messages owner allow";
      const cancelHttp = overHttp && mode.endsWith("cancel during admission");
      const hostMode = mode.endsWith("flag off")
        ? "off"
        : mode === "HTTP host wrong profile"
          ? "wrong-profile"
          : mode.startsWith("HTTP host ") || fixed || relay
            ? "enabled"
            : undefined;
      const observed = hostMode || mode.startsWith("HTTP Messages observed ");
      const staleApproval = mode === "HTTP Messages observed approval becomes stale";
      const staleRelease =
        mode.endsWith("status changes before release") || mode.endsWith("revoked before release");
      const skip =
        overHttp && process.env.OPENCLAW_PROTECTED_ISOLATED_TEST !== "1"
          ? "Run with test-http-isolated.sh"
          : false;
      await t.test(mode, { skip }, async (subtest) => {
        const stateDir = join(dir, mode);
        await mkdir(stateDir);
        const nativeCommand = relay
          ? await writeSyntheticSeaglassReader(stateDir, {
              ...conversationReply,
              messages: conversationReply.messages.map((row) => ({
                ...row,
                sender: null,
                text: null,
              })),
            })
          : undefined;
        const http = overHttp
          ? await foregroundReadHttp(subtest, stateDir, fixed || relay)
          : undefined;
        const profileId = http?.profileId ?? "member";
        const sessionId = http?.sessionId ?? "owner-session";
        let port = 18792;
        if (!fixed) {
          const reservation = createTcpServer();
          port = await bind(reservation);
          await reservation[Symbol.asyncDispose]();
        }
        const rpc = { ...(mode.endsWith("wrong mTLS peer") ? tls.wrongClient : tls.client), port };
        const revoked = new AbortController();
        const requestAbort = new AbortController();
        let shutdown = new AbortController();
        const retirementStarted = Promise.withResolvers<void>();
        const retired = Promise.withResolvers<void>();
        const confirmRetirement = Promise.withResolvers<void>();
        const allowPendingLaunch = Promise.withResolvers<void>();
        const admitted = Promise.withResolvers<AbortSignal>();
        type Binding = Parameters<LocalForegroundCalendarList["operator"]["admit"]>[0];
        const admissions: Binding[] = [];
        const retirements: Binding[] = [];
        let observation: "absent" | "wrong-generation" | "unavailable" | "connected" = "absent";
        let service: Promise<void> | undefined;
        let pendingLaunch: Promise<boolean> | undefined;
        let launchFenced = false;
        let current = true;
        let enabledGeneration = "reviewed-generation";
        let retirementConfirmed = false;
        const assertCurrent = () => {
          if (!current) {
            throw new Error("Member authority ended.");
          }
        };
        async function startHelper(binding: Binding) {
          const ready = createDeferredCore();
          service = runPersonalMcpService(
            {
              binding: {
                profileId: mode.endsWith("wrong receiver profile")
                  ? "different-profile"
                  : binding.profileId,
                connectionId: binding.connectionId,
                generation: binding.generation,
                runId: mode.endsWith("wrong receiver run") ? randomUUID() : binding.runId,
              },
              expiresAtMs: Date.now() + 30_000,
              rpc: { ...tls.server, port },
              provider: nativeCommand
                ? {
                    command: nativeCommand,
                    args: [],
                    env: {},
                    stateDir,
                    transport: sealedSeaglassMode,
                  }
                : {
                    command: process.execPath,
                    args: ["-e", serviceFixture],
                    env: {
                      FIXTURE_TOOL: messages ? "search_messages" : "calendar_list_events",
                      FIXTURE_CAPTURE: "1",
                      FIXTURE_REPLY: JSON.stringify(
                        messages
                          ? {
                              source: "live_chat_db",
                              newest_source_ts: nativeMessage.ts,
                              since: new Date(messagesInput.sinceTs * 1000).toISOString(),
                              until: new Date(messagesInput.beforeTs * 1000).toISOString(),
                              limit: messagesInput.limit,
                              next_cursor: "1798999999875:12345",
                              messages: [nativeMessage],
                            }
                          : {
                              events: [{ ...event, calendarId, id: "fixture-native-event" }],
                              truncated: false,
                            },
                      ),
                    },
                    stateDir,
                  },
              ...(relay
                ? { readTools: sealedSeaglassReadTools }
                : { readTools: messages ? [seaglassSearchMessagesTool] : readTools }),
            },
            shutdown.signal,
            ready.resolve,
          );
          await Promise.race([
            ready.promise,
            service.then(() => assert.fail("Helper stopped before readiness.")),
          ]);
        }
        const source: LocalForegroundRecentMessages = {
          id: "connector",
          profileId,
          revoked: revoked.signal,
          operator: {
            sessionId,
            generation: "reviewed-generation",
            observeStatus: observed
              ? async (binding) => {
                  assert.deepEqual(binding, {
                    profileId,
                    sessionId,
                    connectionId: "connector",
                    generation: "reviewed-generation",
                  });
                  if (observation === "absent") {
                    return undefined;
                  }
                  return {
                    binding:
                      observation === "wrong-generation"
                        ? { ...binding, generation: "stale-generation" }
                        : binding,
                    state: observation === "unavailable" ? "unavailable" : "connected",
                  };
                }
              : undefined,
            async admit(binding, signal) {
              if (admissions.length) {
                assert.equal(retirementConfirmed, true);
                retirementConfirmed = false;
                shutdown = new AbortController();
                await rm(join(stateDir, "provider-stopped"));
              }
              admissions.push(binding);
              admitted.resolve(signal);
              if (mode === "cancel admission" || mode === "revoke during admission" || cancelHttp) {
                pendingLaunch = allowPendingLaunch.promise.then(async () => {
                  if (launchFenced) {
                    return false;
                  }
                  await startHelper(binding);
                  return true;
                });
                if (!(await pendingLaunch)) {
                  throw new Error("The operator retired this launch.");
                }
              } else if (mode === "wrong receipt") {
                return { binding: { ...binding, generation: "other-generation" }, rpc };
              } else {
                await startHelper(binding);
              }
              if (mode === "authority ends before dispatch") {
                current = false;
              }
              return { binding, rpc };
            },
            async retire(binding) {
              assert.equal(binding, admissions.at(-1));
              retirements.push(binding);
              launchFenced = true;
              retirementStarted.resolve();
              shutdown.abort();
              await pendingLaunch;
              await service;
              if (overHttp && !cancelHttp) {
                await confirmRetirement.promise;
              }
              retirementConfirmed = true;
              retired.resolve();
              if (mode === "authority ends before release") {
                current = false;
              }
              if (mode === "uncertain retirement") {
                throw new Error("Operator could not confirm exit.");
              }
            },
          },
        };
        const calendarSource: LocalForegroundCalendarList = {
          ...source,
          selectedCalendars: [{ calendarId, label: "Personal" }],
        };
        if (fixed) {
          subtest.mock.method(childProcess, "execFile", (...args: unknown[]) => {
            const [file, argv, options, callback] = args;
            assert.equal(file, "/usr/bin/sudo");
            assert.deepEqual(argv, [
              "-n",
              "--",
              "/Library/PrivilegedHelperTools/ai.grogu.personal-reader-control",
            ]);
            assert.ok(typeof callback === "function" && typeof options === "object" && options);
            assert.deepEqual(Reflect.get(options, "env"), {});
            const child = new ChildProcess();
            child.stdin = new Writable({
              write(chunk, _encoding, done) {
                done();
                void (async () => {
                  const { action, binding } = JSON.parse(String(chunk));
                  assert.deepEqual(
                    Object.keys(binding).toSorted(),
                    [
                      "profileId",
                      "sessionId",
                      "connectionId",
                      "registrationGeneration",
                      ...(action === "status" ? [] : ["generation", "runId"]),
                    ].toSorted(),
                  );
                  assert.equal(binding.sessionId, sessionId);
                  assert.equal(binding.profileId, profileId);
                  assert.equal(binding.connectionId, "connector");
                  assert.equal(binding.registrationGeneration, "reviewed-generation");
                  if (action === "status") {
                    return { status: "connected" };
                  }
                  if (action === "admit") {
                    if (admissions.length) {
                      assert.ok(retirementConfirmed);
                      retirementConfirmed = false;
                      shutdown = new AbortController();
                      await rm(join(stateDir, "provider-stopped"));
                    }
                    admissions.push(binding);
                    admitted.resolve(shutdown.signal);
                    if (mode.endsWith("wrong receipt")) {
                      return { status: "launched", binding: { ...binding, runId: randomUUID() } };
                    }
                    pendingLaunch = (
                      cancelHttp ? allowPendingLaunch.promise : Promise.resolve()
                    ).then(async () => {
                      if (!launchFenced) {
                        await startHelper(binding);
                        return true;
                      }
                      return false;
                    });
                    void pendingLaunch.catch(() => {});
                    if (mode.endsWith("grant changes during readiness")) {
                      enabledGeneration = "changed";
                    }
                    return { status: "launched", binding };
                  }
                  assert.equal(action, "retire");
                  const expected = admissions.at(-1);
                  assert.ok(expected);
                  assert.deepEqual(binding, expected);
                  retirements.push(binding);
                  launchFenced = true;
                  retirementStarted.resolve();
                  shutdown.abort();
                  await pendingLaunch;
                  await service;
                  await confirmRetirement.promise;
                  retirementConfirmed = true;
                  retired.resolve();
                  launchFenced = false;
                  return {
                    status: "retired",
                    binding: mode.endsWith("wrong retirement receipt")
                      ? { ...binding, runId: randomUUID() }
                      : binding,
                  };
                })().then(
                  (result) => callback(null, JSON.stringify(result)),
                  (error: unknown) => callback(error),
                );
              },
            });
            return child;
          });
        }
        if (http) {
          try {
            const {
              read: send,
              inspect,
              siblingMessages,
              siblingAdmissions,
            } = await http.listen(
              messages ? source : calendarSource,
              () => {
                assert.equal(retirementConfirmed, true);
                assert.ok(existsSync(join(stateDir, "provider-stopped")));
              },
              hostMode,
              fixed && !relay
                ? {
                    id: calendarSource.id,
                    revoked: calendarSource.revoked,
                    selectedCalendars: calendarSource.selectedCalendars,
                    generation: "reviewed-generation",
                    tls: tls.client,
                    async assertEnabled(binding) {
                      if (binding.registrationGeneration !== enabledGeneration) {
                        throw new Error("Owner changed the Calendar enablement generation.");
                      }
                    },
                  }
                : undefined,
              relay
                ? {
                    id: source.id,
                    revoked: source.revoked,
                    reviewedConversation,
                    ...(mainOnly && { mainOnly: true as const }),
                    generation: "reviewed-generation",
                    tls: mode.endsWith("wrong mTLS peer") ? tls.wrongClient : tls.client,
                    async assertEnabled(binding) {
                      if (binding.registrationGeneration !== enabledGeneration) {
                        throw new Error("Owner changed the Messages enablement generation.");
                      }
                    },
                  }
                : undefined,
            );
            const rejected = async (response: Response, status: number) => {
              assert.equal(response.status, status);
              assert.equal(response.headers.get("cache-control"), "no-store");
              const text = await response.text();
              assert.ok(!text.includes(event.title));
              assert.ok(!text.includes(calendarId));
              if (messages) {
                assert.doesNotMatch(text, /"messages"\s*:/u);
                assert.ok(!text.includes(nativeMessage.sender));
                assert.ok(!text.includes(String(nativeMessage.message_id)));
                assert.ok(!text.includes(String(nativeMessage.chat_id)));
                assert.ok(!text.includes(conversationReply.messages[0]!.text));
              }
            };
            const requestInput = async () => {
              if (relay) {
                const choices = await send("/choices", "GET");
                assert.equal(choices.status, 200);
                assert.equal(choices.headers.get("cache-control"), "no-store");
                const selection: unknown = await choices.json();
                assert.ok(Value.Check(http.conversationChoicesSchema, selection));
                const [choice] = selection.choices;
                assert.ok(choice);
                assert.deepEqual(selection.choices, [
                  { choiceId: choice.choiceId, label: reviewedConversation.label },
                ]);
                return { choiceId: choice.choiceId };
              }
              if (messages) {
                return messagesInput;
              }
              const choices = await send("/choices", "GET");
              assert.equal(choices.status, 200);
              assert.equal(choices.headers.get("cache-control"), "no-store");
              const selection: unknown = await choices.json();
              assert.ok(Value.Check(http.choicesSchema, selection));
              const [choice] = selection.choices;
              assert.ok(choice);
              assert.deepEqual(selection.choices, [
                { choiceId: choice.choiceId, label: "Personal" },
              ]);
              return { choiceId: choice.choiceId, ...window };
            };
            if (hostMode) {
              const blocked = hostMode !== "enabled";
              observation = "connected";
              for (const login of blocked
                ? ["primary", "member", "second"]
                : mainOnly
                  ? ["member"]
                  : ["member", "second"]) {
                const me = await inspect("/me", login);
                assert.equal(me.status, 200);
                assert.doesNotMatch(
                  await me.text(),
                  /"foreground(?:CalendarList|RecentMessages|MessagesConversation)"|"personalConnectionsStatusV2"/u,
                );
                await rejected(await inspect("/personal-connections/status", login), 404);
                await rejected(await send("", "POST", messagesInput, login), 404);
              }
              assert.equal(admissions.length, 0);
              if (blocked) {
                return;
              }
              const me = await inspect("/me");
              assert.equal(me.status, 200);
              const capabilities = await me.text();
              assert.match(capabilities, /"personalConnectionsStatusV2":true/u);
              if (mainOnly) {
                assert.doesNotMatch(capabilities, /"foregroundMessagesConversation"/u);
              } else if (relay) {
                assert.match(capabilities, /"foregroundMessagesConversation":true/u);
                assert.doesNotMatch(
                  capabilities,
                  /"foregroundCalendarList"|"personalConnectionReadApproval"/u,
                );
              } else {
                assert.match(capabilities, /"foregroundCalendarList":true/u);
              }
              if (fixed || relay) {
                assert.doesNotMatch(capabilities, /"foregroundRecentMessages"/u);
              } else {
                assert.match(capabilities, /"foregroundRecentMessages":true/u);
              }
              const status = await inspect("/personal-connections/status");
              assert.equal(status.status, 200);
              assert.deepEqual(await status.json(), {
                connections: relay
                  ? [{ id: "connector", kind: "seaglass", state: "connected" }]
                  : [
                      {
                        id: messages ? "sibling" : "connector",
                        kind: "calendar",
                        state: "connected",
                      },
                      ...(fixed
                        ? []
                        : [
                            {
                              id: messages ? "connector" : "sibling",
                              kind: "seaglass",
                              state: "connected",
                            },
                          ]),
                    ],
              });
              assert.equal(admissions.length, 0);
              if (mainOnly) {
                const secondStatus = await inspect("/personal-connections/status", "second");
                assert.equal(secondStatus.status, 200);
                assert.deepEqual(await secondStatus.json(), {
                  connections: [{ id: "connector", kind: "seaglass", state: "connected" }],
                });
                await rejected(await send("", "POST", messagesInput, "second"), 404);
                assert.equal(admissions.length, 0);
                return;
              }
              observation = "wrong-generation";
              enabledGeneration = "changed";
              await rejected(
                await send(
                  messages && !relay ? "" : "/choices",
                  messages && !relay ? "POST" : "GET",
                  messages && !relay ? messagesInput : undefined,
                ),
                403,
              );
              if (relay) {
                const stale = await inspect("/me");
                assert.equal(stale.status, 200);
                assert.doesNotMatch(await stale.text(), /"foregroundMessagesConversation"/u);
              }
              enabledGeneration = "reviewed-generation";
              observation = "connected";
            } else if (observed) {
              const status = async (login = "primary") => {
                const response = await inspect("/personal-connections/status", login);
                assert.equal(response.status, 200);
                return response.json();
              };
              for (const ineligible of ["absent", "wrong-generation", "unavailable"] as const) {
                observation = ineligible;
                assert.deepEqual(await status(), { connections: [] });
                await rejected(await send("", "POST", messagesInput), 403);
              }
              observation = "connected";
              const expected = {
                connections: [{ id: "connector", kind: "seaglass", state: "connected" }],
              };
              assert.deepEqual(await status(), expected);
              await rejected(await inspect("/personal-connections/status", "second"), 404);
              const me = await inspect("/me");
              assert.equal(me.status, 200);
              const capabilities = await me.text();
              assert.match(capabilities, /"personalConnectionsStatusV2":true/u);
              assert.match(capabilities, /"foregroundRecentMessages":true/u);
              assert.equal(admissions.length, 0);
              assert.equal(
                existsSync(join(stateDir, relay ? "provider-starts" : "calendar-argv")),
                false,
              );
            }
            const input = await requestInput();
            if (relay) {
              await rejected(
                await send("", "POST", { ...input, chat_id: nativeMessage.chat_id }),
                400,
              );
              await rejected(await send("", "POST", { ...input, limit: 101 }), 400);
              await rejected(await send("", "POST", { choiceId: "0".repeat(32) }), 403);
            }
            const prepared = await send("", "POST", input);
            assert.equal(prepared.status, 201);
            assert.equal(prepared.headers.get("cache-control"), "no-store");
            const approval: unknown = await prepared.json();
            const schema = relay
              ? http.conversationApprovalSchema
              : messages
                ? http.messagesApprovalSchema
                : http.approvalSchema;
            assert.ok(Value.Check(schema, approval));
            const { id, operation } = approval;
            assert.deepEqual(
              operation,
              relay
                ? {
                    kind: "get_conversation",
                    conversationLabel: reviewedConversation.label,
                    limit: 10,
                  }
                : messages
                  ? { kind: "recent_messages", ...messagesInput }
                  : { kind: "calendar_events", calendarLabel: "Personal", ...window },
            );
            const answer = (login?: string, answerId = id) =>
              send("/approval", "POST", { id: answerId, decision: "allow_once" }, login);
            if (!cancelHttp) {
              if (messages) {
                await rejected(await send("", "POST", messagesInput, "second"), 404);
              }
              await rejected(await answer("anonymous"), 401);
              await rejected(await answer("member"), 404);
              await rejected(await answer("second"), 404);
              await rejected(await answer("primary", randomUUID()), 403);
            }
            assert.equal(admissions.length, 0);
            assert.equal(
              existsSync(join(stateDir, relay ? "provider-starts" : "calendar-argv")),
              false,
            );
            if (mode === "HTTP host Calendar revoked before approval") {
              revoked.abort();
              await rejected(await answer(), 404);
              const status = await inspect("/personal-connections/status");
              assert.equal(status.status, 200);
              assert.deepEqual(await status.json(), {
                connections: [{ id: "sibling", kind: "seaglass", state: "connected" }],
              });
              assert.equal(admissions.length, 0);
              assert.deepEqual(retirements, []);
              return;
            }
            if (staleApproval) {
              observation = "unavailable";
              const me = await inspect("/me");
              assert.equal(me.status, 200);
              assert.doesNotMatch(await me.text(), /"foregroundRecentMessages":true/u);
              await rejected(await answer(), 403);
              assert.equal(admissions.length, 0);
              assert.deepEqual(retirements, []);
              assert.equal(existsSync(join(stateDir, "calendar-argv")), false);
              observation = "connected";
              revoked.abort();
              const status = await inspect("/personal-connections/status");
              await rejected(status, 404);
              await rejected(await send("", "POST", messagesInput), 404);
              return;
            }
            const repeat =
              mode === "HTTP host Calendar owner allow" ||
              mode === "HTTP fixed Calendar owner allow";
            let siblingApproval: string | undefined;
            if (repeat && !fixed) {
              const sibling = await siblingMessages("", messagesInput);
              assert.equal(sibling.status, 201);
              const disclosure: unknown = await sibling.json();
              assert.ok(Value.Check(http.messagesApprovalSchema, disclosure));
              siblingApproval = disclosure.id;
            }
            const completion = answer();
            if (cancelHttp) {
              const signal = await Promise.race([
                admitted.promise,
                completion.then((response) =>
                  assert.fail(`Approval returned ${response.status} before admission.`),
                ),
              ]);
              await rejected(await send(`/${id}`, "DELETE"), 204);
              await rejected(await completion, 403);
              await retirementStarted.promise;
              assert.ok(signal.aborted);
              allowPendingLaunch.resolve();
              if (fixed) {
                confirmRetirement.resolve();
              }
              await retired.promise;
              assert.equal(
                existsSync(join(stateDir, relay ? "provider-starts" : "calendar-argv")),
                false,
              );
            } else {
              await Promise.race([
                retirementStarted.promise,
                completion.then((response) =>
                  assert.fail(`Approval returned ${response.status} before retirement.`),
                ),
              ]);
              if (staleRelease) {
                assert.equal(admissions.length, 1);
                assert.ok(existsSync(join(stateDir, "calendar-calls")));
                observation = "unavailable";
                enabledGeneration = "changed";
                if (relay && mode.endsWith("revoked before release")) {
                  revoked.abort();
                }
              }
              if (siblingApproval) {
                await rejected(
                  await siblingMessages("/approval", {
                    id: siblingApproval,
                    decision: "allow_once",
                  }),
                  403,
                );
                assert.equal(siblingAdmissions(), 0);
              }
              confirmRetirement.resolve();
              const response = await completion;
              if (
                (relay &&
                  (mode.endsWith("wrong receiver run") || mode.endsWith("wrong mTLS peer"))) ||
                (fixed &&
                  (mode.endsWith("wrong receipt") ||
                    mode.endsWith("wrong receiver profile") ||
                    mode.endsWith("grant changes during readiness")))
              ) {
                await rejected(response, 403);
                assert.equal(retirementConfirmed, true);
                assert.equal(existsSync(join(stateDir, "calendar-calls")), false);
                assert.equal(existsSync(join(stateDir, "provider-starts")), false);
                assert.deepEqual(retirements, admissions);
                return;
              }
              if (fixed && mode.endsWith("wrong retirement receipt")) {
                await rejected(response, 403);
                assert.equal(retirementConfirmed, true);
                assert.ok(existsSync(join(stateDir, "calendar-calls")));
                await rejected(await send("", "POST", await requestInput()), 403);
                assert.equal(admissions.length, 1);
                if (relay) {
                  assert.equal(
                    await readFile(join(stateDir, "provider-starts"), "utf8"),
                    "start\n",
                  );
                }
                return;
              }
              if (staleRelease) {
                await rejected(response, 403);
                await retired.promise;
                assert.equal(retirementConfirmed, true);
                assert.ok(existsSync(join(stateDir, "provider-stopped")));
                assert.deepEqual(retirements, admissions);
                await rejected(await answer(), 404);
                if (relay) {
                  assert.equal(admissions.length, 1);
                  assert.equal(
                    await readFile(join(stateDir, "provider-starts"), "utf8"),
                    "start\n",
                  );
                }
                return;
              }
              assert.equal(response.status, 200);
              assert.equal(response.headers.get("cache-control"), "no-store");
              assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
              assert.deepEqual(
                JSON.parse(await response.text()),
                relay
                  ? { messages: [{ ts: nativeMessage.ts, isFromMe: false }] }
                  : messages
                    ? { messages: [{ ts: nativeMessage.ts, isFromMe: false }], hasMore: true }
                    : { events: [event], truncated: false },
              );
              assert.deepEqual(
                JSON.parse(await readFile(join(stateDir, "calendar-calls"), "utf8")),
                relay
                  ? {
                      name: "get_conversation",
                      arguments: { chat_id: nativeMessage.chat_id, limit: 10 },
                    }
                  : messages
                    ? {
                        name: "search_messages",
                        arguments: {
                          since: new Date(messagesInput.sinceTs * 1000).toISOString(),
                          until: new Date(messagesInput.beforeTs * 1000).toISOString(),
                          limit: messagesInput.limit,
                          include_text: false,
                        },
                      }
                    : { name: "calendar_list_events", arguments: { calendarId, ...window } },
              );
            }
            await rejected(await answer(), 404);
            let nextId: string | undefined;
            if (repeat) {
              const next = await send("", "POST", await requestInput());
              assert.equal(next.status, 201);
              const disclosure: unknown = await next.json();
              assert.ok(Value.Check(http.approvalSchema, disclosure));
              nextId = disclosure.id;
              assert.notEqual(nextId, id);
              assert.equal(admissions.length, 1);
              const response = await answer("primary", nextId);
              assert.equal(response.status, 200);
              assert.deepEqual(JSON.parse(await response.text()), {
                events: [event],
                truncated: false,
              });
            }
            assert.deepEqual(
              admissions.map(({ generation: _generation, ...binding }) => binding),
              (nextId ? [id, nextId] : [id]).map((runId) => ({
                profileId,
                sessionId,
                connectionId: "connector",
                registrationGeneration: "reviewed-generation",
                runId,
              })),
            );
            if (nextId) {
              assert.notEqual(admissions[0]?.generation, admissions[1]?.generation);
            }
            assert.deepEqual(retirements, admissions);
            if (relay && !cancelHttp) {
              assert.equal(await readFile(join(stateDir, "provider-starts"), "utf8"), "start\n");
            }
          } finally {
            confirmRetirement.resolve();
            allowPendingLaunch.resolve();
            shutdown.abort();
            await service;
          }
          return;
        }
        const calendar = createForegroundCalendarList(calendarSource);
        const authority = {
          profileId: "member",
          signal: new AbortController().signal,
          assertCurrent,
          revalidate: async () => assertCurrent(),
        };
        const choices = calendar.choices("member", "owner-session");
        const input = { ...window, choiceId: choices.choices[0]!.choiceId };
        const prepare = () => calendar.prepare(authority, "owner-session", input);
        const released: (string | null)[] = [];
        const delivery = {
          signal: requestAbort.signal,
          assertCurrent,
          revalidate: async () => assertCurrent(),
          release(text: string | null) {
            assert.deepEqual(retirements, text === null ? [] : admissions);
            if (text !== null) {
              assert.ok(existsSync(join(stateDir, "provider-stopped")));
            }
            released.push(text);
            return text;
          },
        };
        try {
          if (mode === "allow") {
            assert.throws(() => calendar.prepare(authority, "other-session", input), /unavailable/);
            assert.throws(
              () =>
                calendar.prepare(
                  { ...authority, profileId: "other-member" },
                  "owner-session",
                  input,
                ),
              /unavailable/,
            );
            const denied = prepare();
            await assert.rejects(
              denied.complete({ id: randomUUID(), decision: "allow_once" }, delivery),
              /unavailable/,
            );
            assert.equal(
              await denied.complete({ id: denied.disclosure.id, decision: "deny" }, delivery),
              null,
            );
            assert.equal(admissions.length, 0);
          }
          const action = prepare();
          const answer = { id: action.disclosure.id, decision: "allow_once" } as const;
          assert.equal(admissions.length, 0);
          if (mode === "cancel before admission" || mode === "revoke before admission") {
            (mode === "cancel before admission" ? requestAbort : revoked).abort();
            await assert.rejects(
              action.complete(answer, delivery),
              mode === "cancel before admission" ? /ended/ : /unavailable/,
            );
            assert.equal(admissions.length, 0);
            assert.deepEqual(retirements, []);
            return;
          }
          const result = action.complete(answer, delivery);
          if (mode === "cancel admission" || mode === "revoke during admission") {
            const signal = await admitted.promise;
            (mode === "cancel admission" ? requestAbort : revoked).abort();
            await assert.rejects(result, /ended/);
            await retirementStarted.promise;
            let settled = false;
            void retired.promise.then(() => {
              settled = true;
            });
            await Promise.resolve();
            assert.equal(settled, false);
            if (mode === "revoke during admission") {
              assert.throws(prepare, /unavailable/);
            } else {
              // A pending retirement queues the next read instead of refusing it.
              assert.ok(prepare());
            }
            allowPendingLaunch.resolve();
            await retired.promise;
            assert.ok(signal.aborted);
            assert.equal(existsSync(join(stateDir, "calendar-argv")), false);
          } else if (mode === "allow") {
            assert.equal(await result, JSON.stringify({ events: [event], truncated: false }));
          } else {
            const error =
              mode === "wrong receipt"
                ? /different binding/
                : mode === "wrong receiver run"
                  ? /read failed/
                  : mode === "uncertain retirement"
                    ? /retirement was not confirmed/
                    : /ended/;
            await assert.rejects(result, error);
          }
          if (mode !== "allow") {
            assert.deepEqual(released, []);
          }
          await assert.rejects(action.complete(answer, delivery), /unavailable/);
          if (mode === "uncertain retirement") {
            assert.throws(prepare, /unavailable/);
          }
          assert.deepEqual(
            admissions.map(({ generation: _generation, ...binding }) => binding),
            [
              {
                profileId: "member",
                sessionId: "owner-session",
                connectionId: "connector",
                registrationGeneration: "reviewed-generation",
                runId: action.disclosure.id,
              },
            ],
          );
          assert.deepEqual(retirements, admissions);
          const calls = join(stateDir, "calendar-calls");
          if (
            mode === "allow" ||
            mode === "authority ends before release" ||
            mode === "uncertain retirement"
          ) {
            assert.deepEqual(JSON.parse(await readFile(calls, "utf8")), {
              name: "calendar_list_events",
              arguments: { calendarId, ...window },
            });
          } else {
            assert.equal(existsSync(calls), false);
          }
        } finally {
          requestAbort.abort();
          shutdown.abort();
          allowPendingLaunch.resolve();
          await service;
        }
      });
    }
  });
}

test("the personal MCP CLI rejects unsupported flags and untrusted configuration", () => {
  const entry = fileURLToPath(new URL("./personal-mcp-service-main.ts", import.meta.url));
  const loader = fileURLToPath(new URL("../../scripts/tsx.mjs", import.meta.url));
  for (const [arguments_, status, message] of [
    [["--port", "1"], 64, /^Usage:/],
    [["--config", "private-operator-path.json", `--${sealedSeaglassMode}`], 64, /^Usage:/],
    [
      ["--config", "private-operator-path.json"],
      78,
      /^Personal MCP operator configuration was rejected\.$/,
    ],
  ] as const) {
    const result = spawnSync(process.execPath, ["--import", loader, entry, ...arguments_], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status);
    assert.equal(result.stdout, "");
    assert.match(result.stderr.trim(), message);
  }
});

test("the personal MCP CLI bounds Calendar and Messages reads and consumes each admitted generation once", async () => {
  await withTestDir({ prefix: "personal-mcp-admission-" }, async (scratch) => {
    const dir = await realpath(scratch);
    const entry = fileURLToPath(new URL("./personal-mcp-service-main.ts", import.meta.url));
    const loader = fileURLToPath(new URL("../../scripts/tsx.mjs", import.meta.url));
    const uid = 4242;
    const stateDir = join(dir, "provider");
    const messagesState = join(dir, "messages");
    const admissionDir = join(dir, "admission");
    const tlsDir = join(dir, "tls");
    for (const path of [stateDir, messagesState, admissionDir, tlsDir]) {
      await mkdir(path, { mode: 0o700 });
    }
    const link = join(dir, "admission-link");
    await symlink(admissionDir, link);
    const { server, client } = certificates(tlsDir);
    const tls = {
      ca: join(tlsDir, "trust.pem"),
      cert: join(tlsDir, "cert.pem"),
      key: join(tlsDir, "key.pem"),
    };
    for (const key of ["ca", "cert", "key"] as const) {
      await writeFile(tls[key], server[key], { mode: 0o600 });
    }
    const reservation = createTcpServer();
    const port = await bind(reservation);
    await reservation[Symbol.asyncDispose]();
    const command = await realpath(process.execPath);
    const calendarCommand = join(dir, "calendar-executable.cjs");
    const calendarScript = join(dir, "calendar-fixture.cjs");
    await writeFile(calendarCommand, '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_SCRIPT" "$@"\n', {
      mode: 0o700,
    });
    await writeFile(calendarScript, serviceFixture + recordProviderStart);
    const selectedCalendarIds = ["fixture-one", "fixture two"];
    const calendar = {
      mode: "apple-calendar",
      command: calendarCommand,
      stateDir,
      env: {
        FIXTURE_NODE: command,
        FIXTURE_SCRIPT: calendarScript,
        FIXTURE_CAPTURE: "1",
        FIXTURE_TOOL: "calendar_status,calendar_list_calendars,calendar_list_events",
      },
      selectedCalendarIds,
    };
    const messages = {
      mode: "seaglass-messages-only",
      command: calendarCommand,
      stateDir: messagesState,
      env: {
        ...calendar.env,
        FIXTURE_MESSAGES: "1",
        FIXTURE_TOOL:
          "recent_messages,count_messages,get_conversation,search_messages,index_status",
      },
      chatDbSource: join(dir, "synthetic-source-not-opened"),
    };
    const base = {
      serviceUid: uid,
      runtimeUid: uid + 1,
      expiresAtMs: Date.now() + 60_000,
      admissionDir,
      tls,
      port,
      provider: {
        command,
        args: ["-e", serviceFixture + recordProviderStart],
        env: { FIXTURE_TOOL: "read" },
        stateDir,
        tools: ["read"],
      },
    };
    const operatorFile = async (name: string, generation: string, overrides = {}) => {
      const file = join(dir, `operator-${name}.json`);
      await writeFile(
        file,
        JSON.stringify({
          ...base,
          binding: { profileId: "profile", connectionId: "connection", generation, runId: name },
          ...overrides,
        }),
      );
      return file;
    };
    // Substitute owner metadata only. The CLI, exclusive creates, TLS, and child processes are real.
    const preload = join(dir, "synthetic-owners.mjs");
    await writeFile(
      preload,
      `
import fs from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
const root = ${JSON.stringify(dir)};
const uid = ${uid};
process.getuid = process.geteuid = () => uid;
function owner(file, stat) {
  const relative = file.startsWith(root + "/") ? file.slice(root.length + 1) : "";
  stat.uid = relative && !relative.startsWith("operator-") && relative !== "calendar-executable.cjs" ? uid : 0;
  if (!relative) stat.mode &= ~0o022;
  return stat;
}
const lstat = fs.lstat;
fs.lstat = async (file, ...args) => owner(file, await lstat(file, ...args));
const open = fs.open;
fs.open = async (file, ...args) => {
  const handle = await open(file, ...args);
  const stat = handle.stat.bind(handle);
  handle.stat = async (...options) => owner(file, await stat(...options));
  return handle;
};
if (process.env.FIXTURE_EXPIRY) {
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    if (ms < 30 * 60_000) return timeout(ms);
    const lease = new AbortController();
    process.once("SIGUSR2", () => lease.abort());
    return lease.signal;
  };
}
if (process.env.FIXTURE_UNCONFIRMED) {
  const create = https.createServer;
  https.createServer = (...args) => {
    const server = create(...args);
    const dispose = server[Symbol.asyncDispose].bind(server);
    server[Symbol.asyncDispose] = async () => {
      await dispose();
      throw new Error("synthetic missing listener cleanup confirmation");
    };
    return server;
  };
}
syncBuiltinESMExports();
`,
    );

    const children: { child: ChildProcess; finished: Promise<unknown> }[] = [];
    function launch(file: string, env: NodeJS.ProcessEnv = {}) {
      const linuxProcessOwner =
        process.platform === "linux"
          ? ["--import", fileURLToPath(new URL("../portable-test-workers.mjs", import.meta.url))]
          : [];
      const child = spawn(
        process.execPath,
        ["--import", preload, "--import", loader, ...linuxProcessOwner, entry, "--config", file],
        { env, timeout: 15_000 },
      );
      let out = "";
      let err = "";
      const ready = createDeferredCore();
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes("personal-mcp-service ready\n")) {
          ready.resolve();
        }
      });
      child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
      const finished = once(child, "close").then(([status]) => ({ status, out, err }));
      const result = { child, ready: ready.promise, finished };
      children.push(result);
      return result;
    }
    async function rejects(file: string, message: RegExp) {
      const result = await launch(file).finished;
      assert.equal(result.status, 78, result.err);
      assert.equal(result.out, "");
      assert.match(result.err, message);
    }
    const rejected = /operator configuration was rejected/;
    const claimed = /host admission is active, used, or expired/;

    try {
      await rejects(await operatorFile("expired", "first", { expiresAtMs: 1 }), rejected);
      await rejects(await operatorFile("bad-port", "first", { port: 0 }), rejected);
      await rejects(await operatorFile("symlink", "first", { admissionDir: link }), rejected);
      const alias = join(dir, "Admission");
      if (existsSync(alias)) {
        await rejects(
          await operatorFile("aliased-state", "first", {
            provider: { ...base.provider, stateDir: alias },
          }),
          rejected,
        );
      }
      for (const provider of [
        { mode: sealedSeaglassMode, stateDir },
        { ...messages, command: sealedSeaglassCommand },
        { ...base.provider, command: sealedSeaglassCommand },
        { ...calendar, mode: "calendar" },
        { ...calendar, args: selectedCalendarIds },
        { ...calendar, tools: ["calendar_list_events"] },
        {
          ...calendar,
          env: { ...calendar.env, GROGU_CALENDAR_READ_MODE: "apple-calendar-scheduled-v1" },
        },
        { ...calendar, mode: "apple-calendar-scheduled-v1" },
      ]) {
        await rejects(await operatorFile("bad-calendar", "first", { provider }), rejected);
      }
      const first = await operatorFile("good", "first", {
        provider: calendar,
        expiresAtMs: Date.now() + 60 * 60_000,
      });
      await chmod(admissionDir, 0o750);
      await rejects(first, rejected);
      assert.deepEqual(await readdir(admissionDir), []);
      await chmod(admissionDir, 0o700);

      const contenders = [
        launch(first, { FIXTURE_EXPIRY: "1" }),
        launch(first, { FIXTURE_EXPIRY: "1" }),
      ];
      const winner = await Promise.race([
        ...contenders.map((attempt) => attempt.ready.then(() => attempt)),
        Promise.all(contenders.map((attempt) => attempt.finished)).then((results) =>
          assert.fail(JSON.stringify(results)),
        ),
      ]);
      const other = contenders.find((attempt) => attempt !== winner);
      assert.ok(other);
      const duplicate = await other.finished;
      assert.equal(duplicate.status, 78);
      assert.equal(duplicate.out, "");
      assert.match(duplicate.err, claimed);

      const next = await operatorFile("next", "second");
      await rejects(next, claimed);
      assert.equal(await readFile(join(stateDir, "provider-starts"), "utf8"), "start\n");
      assert.deepEqual(
        JSON.parse(await readFile(join(stateDir, "calendar-argv"), "utf8")),
        selectedCalendarIds,
      );
      const call = createLocalConnectionRpcClient({ ...client, port });
      const args = {
        calendarId: selectedCalendarIds[1],
        start: "2030-01-01T00:00:00Z",
        end: "2030-02-01T00:00:00Z",
        limit: 100,
      };
      const calendarRead = {
        connectionId: "connection",
        generation: "first",
        runId: "good",
        tool: "calendar_list_events",
        arguments: args,
      };
      assert.deepEqual(await call(calendarRead, { deadlineMs: deadline() }), {
        content: [{ type: "text", text: "synthetic result" }],
      });
      await assert.rejects(
        call(
          { ...calendarRead, tool: "calendar_list_scheduled_events_v1" },
          { deadlineMs: deadline() },
        ),
        /HTTP 500/,
      );
      for (const override of [
        { calendarId: "not-selected" },
        { end: "2030-02-01T00:00:00.001Z" },
        { limit: 101 },
      ]) {
        await assert.rejects(
          call(
            { ...calendarRead, arguments: { ...args, ...override } },
            { deadlineMs: deadline() },
          ),
          /HTTP 500/,
        );
      }
      assert.equal(
        await readFile(join(stateDir, "calendar-calls"), "utf8"),
        JSON.stringify({ name: calendarRead.tool, arguments: args }) + "\n",
      );

      // Trigger the lease timer without waiting for wall time.
      winner.child.kill("SIGUSR2");
      assert.equal((await winner.finished).status, 0);
      await assert.rejects(call(calendarRead, { deadlineMs: deadline() }), /ECONNREFUSED/);
      const pid = Number(await readFile(join(stateDir, "provider-stopped"), "utf8"));
      assert.ok(pid > 0);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      await rejects(first, claimed);
      await rejects(await operatorFile("other-run", "first"), claimed);

      for (const provider of [
        { ...messages, chatDbSource: "relative.db" },
        { ...messages, args: [] },
        { ...messages, tools: ["recent_messages"] },
        { ...messages, env: { ...messages.env, SEAGLASS_MCP_MODE: "" } },
        { ...messages, env: { ...messages.env, SEAGLASS_CHAT_DB_SOURCE: "/other.db" } },
      ]) {
        await rejects(await operatorFile("bad-messages", "messages", { provider }), rejected);
      }
      assert.deepEqual(await readdir(messagesState), []);

      const changed = await operatorFile("changed", "changed-messages", {
        provider: {
          ...messages,
          env: { ...messages.env, FIXTURE_TOOL: messages.env.FIXTURE_TOOL + ",sync_index" },
        },
      });
      const failed = await launch(changed).finished;
      assert.equal(failed.status, 69, failed.err);
      assert.equal(failed.out, "");
      assert.match(failed.err, /Provider did not pass startup/);
      assert.ok(!(await readdir(admissionDir)).includes("active"));
      await rejects(changed, claimed);

      const messagesFile = await operatorFile("direct", "direct-messages", { provider: messages });
      const direct = launch(messagesFile, {
        SEAGLASS_MCP_MODE: "other-mode",
        SEAGLASS_CHAT_DB_SOURCE: "/inherited-source.db",
      });
      await Promise.race([
        direct.ready,
        direct.finished.then((result) => assert.fail(JSON.stringify(result))),
      ]);
      assert.deepEqual(JSON.parse(await readFile(join(messagesState, "messages-env"), "utf8")), [
        "messages-only",
        messages.chatDbSource,
        [],
      ]);
      const readMessages = (tool: string, input: Record<string, unknown> = {}) =>
        call(
          {
            connectionId: "connection",
            generation: "direct-messages",
            runId: "direct",
            tool,
            arguments: input,
          },
          { deadlineMs: deadline() },
        );
      const reads = [
        { name: "recent_messages", arguments: {} },
        {
          name: "recent_messages",
          arguments: {
            day: "2026-01-02",
            limit: 50,
            cursor: "-12:34",
            chat_id: 7,
            handle: "synthetic-handle@example.invalid",
            include_text: true,
          },
        },
        { name: "count_messages", arguments: { since: "2026-01-01T08:00:00Z", until: "today" } },
      ];
      for (const { name, arguments: input } of reads) {
        assert.deepEqual(await readMessages(name, input), {
          content: [{ type: "text", text: "synthetic result" }],
        });
      }
      const oversizedRead = { name: "recent_messages", arguments: { limit: 49 } };
      assert.deepEqual(await readMessages(oversizedRead.name, oversizedRead.arguments), {
        isError: true,
        content: [
          {
            type: "text",
            text: "Messages-only reply is too large. Use a smaller limit, a narrower time range, or include_text=false.",
          },
        ],
      });
      const followUpRead = {
        name: "get_conversation",
        arguments: { chat_id: Number.MAX_SAFE_INTEGER, around_ts: null },
      };
      // The authenticated client rejects an outer RPC body above its byte limit.
      assert.deepEqual(await readMessages(followUpRead.name, followUpRead.arguments), {
        content: [{ type: "text", text: "x".repeat(24_400) }],
      });
      assert.deepEqual(await readMessages("search_messages", { query: "synthetic" }), {
        isError: true,
        content: [
          {
            type: "text",
            text: "Search is unavailable in messages-only mode. Use recent_messages or get_conversation.",
          },
        ],
      });
      for (const [tool, input] of [
        ["recent_messages", { limit: 51 }],
        ["recent_messages", { offset: 1 }],
        ["recent_messages", { cursor: "12" }],
        ["recent_messages", { day: "today", since: "2026-01-01" }],
        ["count_messages", { limit: 1 }],
        ["recent_messages", { chatDbSource: "/caller-chosen.db" }],
        ["get_conversation", { chat_id: "1" }],
        ["get_conversation", { chat_id: 1.5 }],
        ["get_conversation", { chat_id: Number.MAX_SAFE_INTEGER + 1 }],
        ["get_conversation", { chat_id: 1, around_ts: "1" }],
        ["index_status", {}],
        ["sync_index", {}],
        ["resources/read", {}],
        ["prompts/get", {}],
      ] as const) {
        await assert.rejects(readMessages(tool, input), /HTTP 500/);
      }
      assert.equal(
        await readFile(join(messagesState, "calendar-calls"), "utf8"),
        [...reads, oversizedRead, followUpRead].map((item) => JSON.stringify(item) + "\n").join(""),
      );
      direct.child.kill();
      assert.equal((await direct.finished).status, 0);
      await assert.rejects(readMessages("recent_messages"), /ECONNREFUSED/);
      const messagesPid = Number(await readFile(join(messagesState, "provider-stopped"), "utf8"));
      assert.ok(messagesPid > 0);
      assert.throws(() => process.kill(messagesPid, 0), { code: "ESRCH" });
      assert.ok(!(await readdir(admissionDir)).includes("active"));
      await rejects(
        await operatorFile("messages-replay", "direct-messages", { provider: messages }),
        claimed,
      );
      assert.equal(
        await readFile(join(messagesState, "provider-starts"), "utf8"),
        "start\nstart\n",
      );

      const scheduledProvider = { ...calendar, mode: "apple-calendar-scheduled-v1", env: {} };
      const writeCatalogFixture = (tools: string) =>
        writeFile(
          calendarCommand,
          `#!${command}\n` +
            'if (process.env.GROGU_CALENDAR_READ_MODE !== "apple-calendar-scheduled-v1") process.exit(1);\n' +
            `process.env.FIXTURE_TOOL = ${JSON.stringify(tools)};\n` +
            serviceFixture,
        );
      await writeCatalogFixture(calendar.env.FIXTURE_TOOL);
      const older = await launch(
        await operatorFile("older-calendar", "older-calendar", { provider: scheduledProvider }),
      ).finished;
      assert.equal(older.status, 69, older.err);
      assert.match(older.err, /Provider did not pass startup/);
      await writeCatalogFixture("calendar_list_scheduled_events_v1");
      const scheduled = launch(
        await operatorFile("scheduled-calendar", "scheduled-calendar", {
          provider: scheduledProvider,
        }),
      );
      await Promise.race([
        scheduled.ready,
        scheduled.finished.then((result) => assert.fail(JSON.stringify(result))),
      ]);
      const scheduledRead = {
        ...calendarRead,
        generation: "scheduled-calendar",
        runId: "scheduled-calendar",
        tool: "calendar_list_scheduled_events_v1",
      };
      assert.deepEqual(await call(scheduledRead, { deadlineMs: deadline() }), {
        content: [{ type: "text", text: "synthetic result" }],
      });
      await assert.rejects(
        call({ ...scheduledRead, tool: "calendar_list_events" }, { deadlineMs: deadline() }),
        /HTTP 500/,
      );
      scheduled.child.kill();
      assert.equal((await scheduled.finished).status, 0);

      const uncertain = launch(next, { FIXTURE_UNCONFIRMED: "1" });
      await Promise.race([
        uncertain.ready,
        uncertain.finished.then((result) => assert.fail(JSON.stringify(result))),
      ]);
      uncertain.child.kill();
      const stopped = await uncertain.finished;
      assert.equal(stopped.status, 74);
      assert.match(stopped.err, /cleanup was not confirmed/);
      await rejects(await operatorFile("later", "third"), claimed);
      assert.equal(await readFile(join(stateDir, "provider-starts"), "utf8"), "start\nstart\n");
    } finally {
      for (const { child } of children) {
        child.kill();
      }
      await Promise.all(children.map(({ finished }) => finished));
    }
  });
});

test("one personal MCP service signals readiness and closes the provider and loopback on stop", async () => {
  await withTestDir({ prefix: "local-rpc-service-" }, async (dir) => {
    const tls = certificates(dir);
    const reservation = createTcpServer();
    const port = await bind(reservation);
    await reservation[Symbol.asyncDispose]();
    const shutdown = new AbortController();
    const ready = createDeferredCore();
    const config = {
      binding: {
        profileId: "profile",
        connectionId: "connection",
        generation: "one",
        runId: "run",
      },
      expiresAtMs: Date.now() + 30_000,
      rpc: { ...tls.server, port },
      provider: {
        command: process.execPath,
        args: ["-e", serviceFixture],
        env: { FIXTURE_TOOL: "read" },
        stateDir: dir,
      },
      readTools: [{ name: "read", arguments: Type.Object({}, { additionalProperties: false }) }],
    };
    const service = runPersonalMcpService(config, shutdown.signal, ready.resolve);
    const call = createLocalConnectionRpcClient({ ...tls.client, port });
    let handshakeClosed: Promise<unknown> | undefined;
    try {
      await Promise.race([
        ready.promise,
        service.then(() => assert.fail("service stopped before readiness")),
      ]);
      const { connectionId, generation, runId } = config.binding;
      const payload = { connectionId, generation, runId, tool: "read", arguments: {} };
      assert.deepEqual(await call(payload, { deadlineMs: deadline() }), {
        content: [{ type: "text", text: "synthetic result" }],
      });
      await assert.rejects(
        call({ ...payload, arguments: { unapproved: true } }, { deadlineMs: deadline() }),
        /500/,
      );
      const halfOpen = createConnection({ port, host: HOST });
      handshakeClosed = new Promise<void>((resolve, reject) => {
        halfOpen.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "ECONNRESET") {
            reject(error);
          }
        });
        halfOpen.once("close", resolve);
      });
      await once(halfOpen, "connect");
    } finally {
      shutdown.abort();
      await service;
    }
    await handshakeClosed;
    const pid = Number(await readFile(join(dir, "provider-stopped"), "utf8"));
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    const reclaimed = createTcpServer();
    try {
      const listening = once(reclaimed, "listening");
      reclaimed.listen(port, HOST);
      await listening;
    } finally {
      await reclaimed[Symbol.asyncDispose]();
    }
  });
});

test("personal MCP service never reports readiness if provider admission or listener bind fails", async () => {
  await withTestDir({ prefix: "local-rpc-service-rejected-" }, async (dir) => {
    const tls = certificates(dir);
    const reservation = createTcpServer();
    const port = await bind(reservation);
    try {
      for (const [tool, expected] of [
        ["unexpected", /Provider did not pass startup/],
        ["read", /Authenticated loopback listener did not start/],
      ] as const) {
        const abort = new AbortController();
        await assert.rejects(
          runPersonalMcpService(
            {
              binding: {
                profileId: "profile",
                connectionId: "connection",
                generation: tool,
                runId: "run",
              },
              expiresAtMs: Date.now() + 30_000,
              rpc: { ...tls.server, port },
              provider: {
                command: process.execPath,
                args: ["-e", serviceFixture],
                env: { FIXTURE_TOOL: tool },
                stateDir: dir,
              },
              readTools: [
                { name: "read", arguments: Type.Object({}, { additionalProperties: false }) },
              ],
            },
            abort.signal,
            () => assert.fail("readiness emitted for a failed startup"),
          ),
          expected,
        );
        const pid = Number(await readFile(join(dir, "provider-stopped"), "utf8"));
        assert.ok(pid > 0);
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
    } finally {
      await reservation[Symbol.asyncDispose]();
    }
  });
});

void test("local connection RPC authenticates both peers and bounds calls over loopback", async (t) => {
  await withTestDir({ prefix: "local-rpc-" }, async (dir) => {
    const tls = certificates(dir);
    const reservation = createTcpServer();
    const port = await bind(reservation);
    await reservation[Symbol.asyncDispose]();

    const calls: string[] = [];
    const entered = createDeferredCore();
    const disconnected = createDeferredCore();
    const server = await listenLocalConnectionRpc({ ...tls.server, port }, async (value, ctx) => {
      calls.push(ctx.requestId);
      if (value === "wait") {
        ctx.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
        entered.resolve();
        await disconnected.promise;
      }
      if (value === "large-result") {
        return "🙂".repeat(17_000);
      }
      if (typeof value === "string" && value.length > 10_000) {
        return Buffer.byteLength(value);
      }
      return { echo: value, deadlineMs: ctx.deadlineMs };
    });
    t.after(() => server[Symbol.asyncDispose]());
    const client = createLocalConnectionRpcClient({ ...tls.client, port });

    const raw = (body: string, credentials: Partial<typeof tls.client> = tls.client) =>
      postEnvelope(port, tls.client.ca, body, credentials);

    await t.test(
      "round trips on the configured address with a fresh ID for each call",
      async () => {
        const deadlineMs = deadline();
        assert.deepEqual(await client({ text: "hello" }, { deadlineMs }), {
          echo: { text: "hello" },
          deadlineMs,
        });

        assert.deepEqual(await client(null, { deadlineMs }), { echo: null, deadlineMs });
        assert.equal(calls.length, 2);
        assert.notEqual(calls[0], calls[1]);
      },
    );

    await t.test("rejects a missing, untrusted or wrong-role client before dispatch", async () => {
      const before = calls.length;
      const body = JSON.stringify({
        requestId: randomUUID(),
        deadlineMs: deadline(),
        payload: null,
      });
      for (const credentials of [{}, tls.wrongClient, tls.untrustedClient]) {
        await assert.rejects(
          raw(body, credentials),
          (error: NodeJS.ErrnoException) => error.code !== "ABORT_ERR",
        );
      }
      assert.equal(calls.length, before);
    });

    await t.test("rejects malformed, expired or oversized requests before dispatch", async () => {
      const before = calls.length;
      const requestId = randomUUID();
      assert.equal(await raw("{"), 400);
      assert.equal(await raw(JSON.stringify({ requestId, deadlineMs: deadline() })), 400);
      assert.equal(await raw(JSON.stringify({ requestId, deadlineMs: 1, payload: null })), 400);
      assert.equal(
        await raw(JSON.stringify({ requestId, deadlineMs: deadline() + 60_000, payload: null })),
        400,
      );
      const deadlineMs = deadline();
      const frame = (payload: string) => JSON.stringify({ requestId, deadlineMs, payload });
      const payload = "🙂".repeat(16_000);
      const atLimit = payload + "a".repeat(65_536 - Buffer.byteLength(frame(payload)));
      assert.equal(await raw(frame(atLimit + "a")), 413);
      await assert.rejects(client(atLimit + "a", { deadlineMs }), /byte limit/);
      assert.equal(calls.length, before);
      assert.equal(await client(atLimit, { deadlineMs }), Buffer.byteLength(atLimit));
      await assert.rejects(client("large-result", { deadlineMs: deadline() }), /HTTP 500/);
    });

    await t.test("does not dispatch a valid envelope over legacy HTTP", async () => {
      const before = calls.length;
      const body = JSON.stringify({
        requestId: randomUUID(),
        deadlineMs: deadline(),
        payload: null,
      });
      const socket = connect({ ...tls.client, host: HOST, port, servername: SERVICE });
      try {
        await once(socket, "secureConnect", { signal: AbortSignal.timeout(5_000) });
        const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
        let response = "";
        socket.setEncoding("utf8").on("data", (chunk: string) => {
          response += chunk;
        });
        socket.write(
          `POST /rpc/v1 HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
        await closed;
        assert.match(response, /^HTTP\/1\.[01] 400 /);
        assert.equal(calls.length, before);
      } finally {
        socket.destroy();
      }
    });

    await t.test("aborting an in-flight call signals the service handler", async () => {
      const controller = new AbortController();
      const pending = client("wait", { deadlineMs: deadline(), signal: controller.signal });
      await Promise.race([entered.promise, pending]);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await disconnected.promise;
    });

    await t.test(
      "rejects wildcard servers, redirects and replies for a different request",
      async () => {
        let traffic = 0;
        let send: (res: ServerResponse) => void = (res) => res.end();
        const receive = (req: IncomingMessage, res: ServerResponse) => {
          traffic++;
          req.resume();
          send(res);
        };
        const rogue = createServer(tls.wrongServer, receive);
        const roguePort = await bind(rogue);
        try {
          const wrong = createLocalConnectionRpcClient({ ...tls.client, port: roguePort });
          await assert.rejects(wrong(null, { deadlineMs: deadline() }), /server identity/);
          assert.equal(traffic, 0);
        } finally {
          await rogue[Symbol.asyncDispose]();
        }
        const fixture = createServer(tls.server, receive);
        const fixturePort = await bind(fixture);
        try {
          const call = createLocalConnectionRpcClient({ ...tls.client, port: fixturePort });
          send = (res) => res.writeHead(307, { location: `https://${HOST}:${port}/rpc/v1` }).end();
          const before = calls.length;
          await assert.rejects(call(null, { deadlineMs: deadline() }), /HTTP 307/);
          assert.equal(calls.length, before);
          send = (res) => {
            const body = JSON.stringify({ requestId: randomUUID(), result: null });
            res
              .writeHead(200, {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              })
              .end(body);
          };
          await assert.rejects(call(null, { deadlineMs: deadline() }), /response envelope/);
          send = (res) => {
            res
              .writeHead(200, { "content-type": "application/json", "content-length": 65_537 })
              .end();
          };
          await assert.rejects(call(null, { deadlineMs: deadline() }), /Invalid.*response/);
          assert.equal(traffic, 3);
        } finally {
          await fixture[Symbol.asyncDispose]();
        }
      },
    );
  });
});

const syntheticProvider = String.raw`
  const fs = require("node:fs");
  const { createConnection } = require("node:net");
  const input = require("node:readline").createInterface({ input: process.stdin });
  const reply = (id, result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  let pending;
  input.on("line", (line) => {
    const { method, id, params } = JSON.parse(line);
    if (method === "initialize") {
      reply(id, {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-personal-connection", version: "1" },
      });
    } else if (method === "tools/list") {
      reply(id, { tools: [{ name: "read_record", inputSchema: { type: "object" } }] });
    } else if (method === "tools/call") {
      fs.appendFileSync("calls", params.arguments.value + "\n");
      if (params.arguments.value === "hold") {
        pending = id;
        createConnection(Number(process.argv[1]), "${HOST}").end();
        return;
      }
      reply(id, {
        content: [{ type: "text", text: "synthetic " + params.arguments.value }],
        structuredContent: { hidden: "not returned by the broker" },
      });
    }
  }).on("close", () => {
    if (pending !== undefined) reply(pending, { content: [{ type: "text", text: "late" }] });
    fs.writeFileSync("stopped", pending === undefined ? "closed" : "late reply attempted");
  });
`;

for (const end of ["cancel", "revoke", "release"] as const) {
  void test(
    end === "release"
      ? "the RPC write rejects a result if service admission ends after dispatch"
      : `a private broker read uses its bound stdio generation and retires it on ${end}`,
    { timeout: 5000 },
    async (t) => {
      await withTestDir({ prefix: "personal-mcp-rpc-" }, async (dir) => {
        const tls = certificates(dir);
        await using providerReady = createTcpServer((socket) => socket.end());
        const readyPort = await bind(providerReady);
        const reservation = createTcpServer();
        const port = await bind(reservation);
        await reservation[Symbol.asyncDispose]();

        const run = new AbortController();
        const serviceRun = new AbortController();
        const revoked = new AbortController();
        const binding = {
          profileId: "member-a",
          connectionId: "synthetic",
          generation: randomUUID(),
          runId: randomUUID(),
        };
        const admission = {
          profileId: binding.profileId,
          signal: serviceRun.signal,
          assertCurrent() {},
          async revalidate() {},
        };
        const readTools = [
          {
            name: "read_record",
            arguments: Type.Object({ value: Type.String() }, { additionalProperties: false }),
          },
        ];
        await using connector = {
          ...createLocalPersonalMcpConnector(
            {
              command: process.execPath,
              args: ["-e", syntheticProvider, String(readyPort)],
              env: {},
              stateDir: dir,
              tools: ["read_record"],
            },
            revoked.signal,
          ),
          async [Symbol.asyncDispose]() {
            await this.stop();
          },
        };
        await connector.start();
        const dispatch = createLocalPersonalMcpRpcDispatch(binding, admission, {
          connector,
          readTools,
          revoked: revoked.signal,
        });
        const ended = Promise.withResolvers<AbortSignal>();
        await using server = await listenLocalConnectionRpc(
          { ...tls.server, port },
          async (payload, context) => {
            try {
              const result = await dispatch(payload, context);
              if (end === "release") {
                serviceRun.abort();
              }
              return result;
            } catch (error) {
              if (end === "cancel" ? context.signal.aborted : revoked.signal.aborted) {
                ended.resolve(context.signal);
              }
              throw error;
            }
          },
        );
        assert.ok(server.listening);
        const call = createLocalConnectionRpcClient({ ...tls.client, port });
        const connection = {
          call,
          revoked: revoked.signal,
          readTools,
        };
        const authority = { ...admission, signal: run.signal };
        assert.throws(
          () =>
            bindLocalPersonalMcpRun(binding, { ...authority, profileId: "member-b" }, connection),
          /binding is unavailable/,
        );
        const handle = bindLocalPersonalMcpRun(binding, authority, connection);
        assert.ok(handle);

        if (end === "release") {
          await assert.rejects(
            handle.read(binding.connectionId, "read_record", { value: "stale" }),
            /read failed/,
          );
          assert.equal(readFileSync(join(dir, "calls"), "utf8"), "stale\n");
          return;
        }

        if (end === "cancel") {
          assert.equal(
            await handle.read(binding.connectionId, "read_record", { value: "record" }),
            "synthetic record",
          );
          const { connectionId, generation, runId } = binding;
          const payload = {
            connectionId,
            generation,
            runId,
            tool: "read_record",
            arguments: { value: "raw" },
          };
          for (const mismatch of [
            { connectionId: "other" },
            { generation: randomUUID() },
            { runId: randomUUID() },
            { arguments: { value: "not dispatched", extra: true } },
          ]) {
            await assert.rejects(
              call({ ...payload, ...mismatch }, { deadlineMs: deadline() }),
              /HTTP 500/,
            );
          }
          const requestId = randomUUID();
          const body = JSON.stringify({ requestId, deadlineMs: deadline(), payload });
          assert.equal(await postEnvelope(port, tls.client.ca, body, tls.client), 200);
          assert.equal(await postEnvelope(port, tls.client.ca, body, tls.client), 500);
          assert.equal(readFileSync(join(dir, "calls"), "utf8"), "record\nraw\n");
        }

        const entered = once(providerReady, "connection", { signal: t.signal });
        const pending = handle.read(binding.connectionId, "read_record", {
          value: "hold",
        });
        await Promise.race([
          entered,
          pending.then(() => assert.fail("The call returned before cancellation or revocation.")),
        ]);
        await providerReady[Symbol.asyncDispose]();
        assert.equal(
          readFileSync(join(dir, "calls"), "utf8"),
          end === "cancel" ? "record\nraw\nhold\n" : "hold\n",
        );
        const rejected = assert.rejects(pending, /has ended/);
        (end === "cancel" ? run : revoked).abort();
        await rejected;
        const signal = await ended.promise;
        if (end === "cancel") {
          assert.ok(signal.aborted, "The service saw the client disconnect over loopback.");
        }
        await assert.rejects(connector.call("read_record", '{"value":"reuse"}'), /not available/);
        await connector.stop();
        assert.equal(readFileSync(join(dir, "stopped"), "utf8"), "late reply attempted");
        await assert.rejects(connector.start(), /generation cannot start/);
      });
    },
  );
}
