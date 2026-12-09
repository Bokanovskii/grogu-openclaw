#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { alcoveProofFetch, runAlcoveProofTransport } from "./lib/alcove-proof-transport.mjs";
import { catalogSelection } from "./lib/alcove-warm-selection.mjs";

const origin = "https://chat.bokanovski.com";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const models = ["gpt-6-luna", "claude-haiku-5.5"];
const {
  values: { host, until, witness },
} = parseArgs({
  options: { host: { type: "string" }, until: { type: "string" }, witness: { type: "string" } },
});
const deadline = Date.parse(until ?? "");
assert(
  /^[a-f0-9]{40}$/u.test(host ?? "") &&
    witness &&
    deadline > Date.now() + 60_000 &&
    deadline <= Date.now() + 15 * 60_000,
  "Supply --host with the exact live commit, --until with a UTC deadline within 15 minutes, and --witness with a new private file.",
);
const fd = openSync(witness, "wx", 0o600);
const emit = (value) => writeFileSync(fd, `${JSON.stringify(value)}\n`);
const chatPath = (id) => {
  assert(uuid.test(id));
  return `/chats/${id}`;
};
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const remote = (command) =>
  execFileSync(
    "/usr/bin/ssh",
    ["-T", "-o", "BatchMode=yes", "-o", "User=root", "grogubot", command],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 },
  ).trim();
const liveHost = () =>
  remote(
    "cd /; /usr/bin/plutil -extract commit raw /Users/groguProtected/service/dist/build-info.json",
  );
const exactTiming = (requestId) => {
  assert(uuid.test(requestId));
  const value = JSON.parse(
    remote(
      "cd /; /usr/bin/sudo -n -u groguProtected " +
        `/Library/PrivilegedHelperTools/ai.grogu.protected-maintain run turn-timings ${requestId}`,
    ),
  );
  assert.equal(value.requestId, requestId);
  return value;
};
function loadHeaders() {
  const access = JSON.parse(
    readFileSync(`${homedir()}/.config/grogu-protected/test-service-token.json`, "utf8"),
  );
  const token = execFileSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", "ai.grogu.alcove-owner-test", "-a", origin, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
  ).trim();
  assert(
    typeof access.client_id === "string" &&
      access.client_id &&
      typeof access.client_secret === "string" &&
      access.client_secret &&
      /^alcove_owner_test_[A-Za-z0-9_-]{43}$/u.test(token),
  );
  return new Headers({
    "CF-Access-Client-Id": access.client_id,
    "CF-Access-Client-Secret": access.client_secret,
    "X-Grogu-Test-Client-Id": access.client_id,
    "X-Grogu-Test-Client-Secret": access.client_secret,
    "X-Grogu-Owner-Test-Token": token,
    "X-Alcove-Capabilities": [
      "profile-v1",
      "automation-conversations-v1",
      "chat-warm-v1",
      "first-turn-v1",
      "model-accounts-server-v1",
      "model-context-v1",
      "artifacts-retention-v1",
      "side-chats-v1",
      "automations-models-v1",
      "automation-runs-v1",
      "automation-delete-run-chats-v1",
    ].join(", "),
    "Content-Type": "application/json",
    Accept: "application/x-ndjson, application/json",
    Origin: origin,
  });
}
let headers;
let failed = 0;
let checked = 0;
const row = (value) => {
  checked++;
  if (!value.passed) failed++;
  emit(value);
};
const code = (value) => (/^[a-z0-9_]{1,64}$/u.test(value ?? "") ? value : undefined);
const call = (path, { method = "GET", body, version, plainTestClient } = {}) => {
  const remaining = deadline - Date.now();
  assert(remaining > 0, "Release window closed; reconcile any unfinished fixture.");
  const requestHeaders = new Headers(headers);
  if (plainTestClient) requestHeaders.delete("X-Grogu-Owner-Test-Token");
  if (version) requestHeaders.set("If-Match", version);
  return alcoveProofFetch(`${origin}/api/protected/v1${path}`, {
    method,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(Math.min(120_000, remaining)),
    headers: requestHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
async function json(path, options) {
  const response = await call(path, options);
  if (response.headers.get("content-type")?.includes("application/json")) {
    const value = await response.json();
    return {
      status: response.status,
      value: response.ok ? value : undefined,
      error: code(value?.error?.code),
    };
  }
  await response.body?.cancel();
  return { status: response.status };
}
async function idle(id) {
  for (let attempt = 0; attempt < 15; attempt++) {
    const { status, value } = await json(chatPath(id));
    assert(status === 200 && value.chat.id === id && typeof value.chat.version === "string");
    if (!value.activeRun && !value.chat.activeRun) return value.chat;
    await setTimeout(500);
  }
  throw new Error("Chat remained busy; preserve the fixture.");
}
async function removeChat(id, current) {
  const path = chatPath(id);
  const preview = await json(`${path}/delete-preview`);
  assert(
    preview.status === 200 &&
      preview.value.chats.length === 1 &&
      preview.value.chats[0].id === id &&
      preview.value.chats[0].version === current.version &&
      !preview.value.sharedArtifacts &&
      !preview.value.exclusiveArtifacts,
  );
  const receipt = await json(path, {
    method: "DELETE",
    version: current.version,
    body: {
      artifactRetention: "retain",
      expectedPreviewVersion: preview.value.version,
    },
  });
  assert(receipt.status >= 200 && receipt.status < 300);
  assert.equal((await json(path)).status, 404);
}
const prompt = () =>
  `Warm path proof ${randomUUID()}: calculate 271 × 143 plus 37. Return just the result. Do not use tools.`;
function assertTail(messages, prefix, prompts) {
  assert.equal(hash(messages.slice(0, prefix.length)), hash(prefix));
  const tail = messages.slice(prefix.length);
  assert(tail.length % 2 === 0 && tail.length <= prompts.length * 2);
  for (let i = 0; i < tail.length; i += 2) {
    assert(
      tail[i].role === "user" &&
        tail[i].text === prompts[i / 2] &&
        !tail[i].attachments?.length &&
        tail[i + 1].role === "assistant",
    );
  }
  return tail;
}

async function turn(
  surface,
  selection,
  text,
  { id, draftId, title, bind, chatOpenMs, switchedFrom },
) {
  assert(deadline - Date.now() > 150_000, "Insufficient release window for Send and cleanup.");
  const target = id ? { chatId: id } : { draftRequestId: draftId };
  const requestId = draftId ?? randomUUID();
  const warm = await json("/chat-warm", {
    method: "POST",
    body: {
      ...target,
      provider: "github-copilot",
      model: selection.model,
    },
  });
  if (warm.status === 204) await setTimeout(3_000);
  const path = id ? `${chatPath(id)}/turns` : "/first-turns";
  const started = performance.now();
  const response = await call(path, {
    method: "POST",
    body: {
      ...selection,
      provider: "github-copilot",
      account: "server",
      requestId,
      text,
      ...(title && { title }),
    },
  });
  const result = {
    surface,
    ...selection,
    requestId,
    chatOpenMs,
    switchedFrom,
    warmHttp: warm.status,
    warmError: warm.error,
    sendHttp: response.status,
    firstReasoningMs: null,
    firstTextMs: null,
    firstTokenMs: null,
  };
  let carry = "";
  let terminal;
  const frame = (line) => {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    const elapsed = Math.round(performance.now() - started);
    if (event.type === "start") {
      assert(
        !result.runId &&
          uuid.test(event.runId) &&
          (event.requestId === requestId || (id && event.requestId === undefined)),
      );
      result.runId = event.runId;
      if (event.chatId !== undefined || !id) {
        assert(uuid.test(event.chatId) && (!id || event.chatId === id));
        id = event.chatId;
        bind?.(id);
      }
    } else if (event.type === "reasoning" && event.text?.length) {
      result.firstReasoningMs ??= elapsed;
      result.firstTokenMs ??= elapsed;
    } else if (event.type === "delta" && event.text?.length) {
      result.firstTextMs ??= elapsed;
      result.firstTokenMs ??= elapsed;
    } else if (event.type === "done" || event.type === "error") {
      terminal = event.type;
      result.sendError = code(event.code);
    }
  };
  if (response.ok && response.body) {
    for await (const textChunk of response.body.pipeThrough(new TextDecoderStream())) {
      carry += textChunk;
      assert(carry.length <= 1024 * 1024);
      const lines = carry.split("\n");
      carry = lines.pop();
      for (const line of lines) frame(line);
    }
    frame(carry);
  } else {
    const error = response.headers.get("content-type")?.includes("application/json")
      ? await response.json()
      : (await response.body?.cancel(), undefined);
    result.sendError = code(error?.error?.code);
  }
  const saved =
    terminal === "done" &&
    id &&
    (await idle(id)).messages.find(
      ({ role, runId }) => role === "assistant" && runId === result.runId,
    );
  const matchingModel =
    saved?.answeringModel?.provider === "github-copilot" &&
    saved.answeringModel.id === selection.model &&
    !saved.modelFallback;
  let timing;
  if (result.runId) {
    try {
      timing = exactTiming(requestId);
    } catch (error) {
      result.timingError = error instanceof Error ? error.name : "unknown";
    }
  }
  const marks = timing?.marks ?? {};
  const hotClaimed = "nativeHotClaimed" in marks;
  const residentClaimed = "nativeResidentClaimed" in marks;
  const toolsObserved =
    Array.isArray(timing?.registeredTools) &&
    timing.registeredTools.length > 0 &&
    !("nativeGithubToolsUnavailable" in marks);
  const prepared = hotClaimed && toolsObserved;
  const reasoningExpected = selection.thinking !== undefined && selection.thinking !== "off";
  row({
    ...result,
    terminal,
    matchingModel,
    hotClaimed,
    residentClaimed,
    toolsObserved,
    prepared,
    reasoningExpected,
    warmMiss: Object.keys(marks).filter((mark) => mark.startsWith("nativeHotMiss")),
    passed:
      warm.status === 204 &&
      timing?.outcome === "complete" &&
      matchingModel &&
      prepared &&
      (!reasoningExpected || result.firstReasoningMs !== null) &&
      result.firstTokenMs !== null &&
      result.firstTextMs !== null,
  });
}

async function chatCases(model, selection, switched, mainId) {
  assert(
    deadline - Date.now() > 150_000,
    "Insufficient release window for chat cases and cleanup.",
  );
  const draftId = randomUUID();
  const title = `Warm path release proof ${draftId}`;
  const prompts = [prompt(), prompt(), prompt()];
  let parent;
  try {
    emit({ fixture: "fresh", model, draftId });
    await turn("fresh", selection, prompts[0], {
      draftId,
      title,
      bind: (id) => {
        parent = id;
        emit({ fixture: "fresh", model, draftId, chatId: id });
      },
    });
    if (!parent) {
      for (const [surface, requested] of [
        ["resumed", model],
        ["settings-changed", switched?.model],
        ["side", model],
      ]) {
        row({ surface, model: requested, notRun: "Fresh chat did not start.", passed: false });
      }
    } else {
      const started = performance.now();
      await idle(parent);
      await turn("resumed", selection, prompts[1], {
        id: parent,
        chatOpenMs: Math.round(performance.now() - started),
      });
      if (switched)
        await turn("settings-changed", switched, prompts[2], {
          id: parent,
          switchedFrom: selection,
        });
      else
        row({
          surface: "settings-changed",
          model,
          notRun: "Catalog lacks distinct allowed context sizes and reasoning levels.",
          passed: false,
        });
      const parentBefore = await idle(parent);
      const sidePrompt = prompt();
      const side = await json(`${chatPath(parent)}/side`, {
        method: "POST",
        body: { requestId: randomUUID(), title },
      });
      if (!side.value?.chat?.side) {
        row({ surface: "side", model, sideHttp: side.status, passed: false });
      } else {
        const id = side.value.chat.id;
        emit({ fixture: "side", model, chatId: id, parentId: parent });
        const before = await idle(id);
        assert.equal(before.side.parentId, parent);
        try {
          await turn("side", selection, sidePrompt, { id });
        } finally {
          const current = await idle(id);
          assert.equal(current.side.parentId, parent);
          assertTail(current.messages, before.messages, [sidePrompt]);
          await removeChat(id, current);
          emit({ surface: "side", model, chatId: id, cleanup: 404 });
          assert.equal(hash((await idle(parent)).messages), hash(parentBefore.messages));
        }
      }
    }
  } finally {
    if (!parent) {
      const recovered = await json(`/first-turns/${draftId}`);
      if (recovered.status === 200) parent = recovered.value.chat.id;
      else assert.equal(recovered.status, 404);
    }
    if (parent) {
      const chat = await idle(parent);
      assert(
        chat.title === title && !chat.main && !chat.side && !chat.automationRun && !chat.authoring,
      );
      if (chat.messages.length === 1) {
        const [user] = chat.messages;
        assert(
          user.role === "user" &&
            user.requestId === draftId &&
            user.text === prompts[0] &&
            !user.attachments?.length,
        );
      } else {
        assertTail(chat.messages, [], prompts);
      }
      await removeChat(parent, chat);
      emit({ surface: "fresh", model, chatId: parent, cleanup: 404 });
    }
  }
  const before = (await idle(mainId)).messages;
  const mainPrompt = prompt();
  try {
    await turn("main", selection, mainPrompt, { id: mainId });
  } finally {
    const current = await idle(mainId);
    assert(current.main);
    const added = assertTail(current.messages, before, [mainPrompt]);
    if (added.length) {
      const [user, reply] = added;
      const deleted = await json(`${chatPath(mainId)}/messages/tail`, {
        method: "DELETE",
        version: current.version,
        body: { userMessageId: user.id, replyMessageId: reply.id },
      });
      assert.equal(deleted.status, 204);
    }
    assert.equal(hash((await idle(mainId)).messages), hash(before));
  }
}

async function automationCase() {
  assert(
    deadline - Date.now() > 240_000,
    "Insufficient release window for the automation and cleanup.",
  );
  const model = models[0];
  const name = `Warm path automation proof ${randomUUID()}`;
  const draft = {
    name,
    agentId: "grogu",
    model: { provider: "github-copilot", id: model },
    thinking: "medium",
    contextAccess: "isolated",
    schedule: { kind: "every", everyMs: 1_800_000 },
    instructions: "Return a short synthetic test report. Never post to Main or use external tools.",
    whenToNotify: "Never notify; use notification_decision with notify:false.",
  };
  const validation = await json("/automations/drafts/validate", { method: "POST", body: draft });
  if (validation.status !== 200 || validation.value?.valid !== true) {
    row({
      surface: "automation",
      model,
      validationHttp: validation.status,
      validationErrors: Array.isArray(validation.value?.errors)
        ? validation.value.errors.map(({ field, code: issue }) => ({
            field: code(field),
            code: code(issue),
          }))
        : undefined,
      passed: false,
    });
    return;
  }
  const created = await json("/automations", {
    method: "POST",
    body: draft,
  });
  if (created.status !== 201) {
    row({
      surface: "automation",
      model,
      createHttp: created.status,
      error: created.error,
      passed: false,
    });
    return;
  }
  const fixture = created.value.automation;
  assert(
    uuid.test(fixture.id) &&
      fixture.name === name &&
      fixture.enabled === false &&
      fixture.contextAccess === "isolated" &&
      fixture.model.id === model &&
      !fixture.fallbackModel,
  );
  const path = `/automations/${fixture.id}`;
  emit({ fixture: "automation", model, automationId: fixture.id });
  let runId;
  let runChatId;
  let settled = false;
  try {
    const run = await json(`${path}/run`, { method: "POST" });
    assert(run.status === 202 && uuid.test(run.value.runId));
    runId = run.value.runId;
    emit({ fixture: "automation", model, automationId: fixture.id, runId });
    let record;
    for (let attempt = 0; attempt < 90; attempt++) {
      const history = await json(`${path}/run-history`);
      assert(history.status === 200 && Array.isArray(history.value.runs));
      record = history.value.runs.find(({ id }) => id === runId);
      if (record && !["queued", "running"].includes(record.status)) {
        settled = true;
        break;
      }
      await setTimeout(1_000);
    }
    assert(settled, "Automation did not settle; preserve the exact fixture.");
    runChatId = uuid.test(record.runChatId) ? record.runChatId : undefined;
    const timing = exactTiming(runId);
    const marks = timing.marks ?? {};
    const hotClaimed = "nativeHotClaimed" in marks;
    const residentClaimed = "nativeResidentClaimed" in marks;
    const nativeSdkReady = "nativeSdkReady" in marks;
    const chat = runChatId ? await idle(runChatId) : undefined;
    const matchingModel =
      chat?.automationRun?.automationId === fixture.id &&
      chat.messages.some(
        ({ role, answeringModel, modelFallback }) =>
          role === "assistant" &&
          answeringModel?.id === model &&
          answeringModel.provider === "github-copilot" &&
          !modelFallback,
      );
    row({
      surface: "automation",
      model,
      requestId: runId,
      status: record.status,
      hotClaimed,
      residentClaimed,
      nativeSdkReady,
      matchingModel,
      passed:
        record.status === "succeeded" &&
        timing.outcome === "complete" &&
        nativeSdkReady &&
        matchingModel &&
        !hotClaimed &&
        !residentClaimed,
    });
  } finally {
    if (settled) {
      let deleted;
      for (let attempt = 0; attempt < 15; attempt++) {
        const current = await json(path);
        assert(
          current.status === 200 &&
            current.value.automation.id === fixture.id &&
            current.value.automation.name === name &&
            !current.value.automation.enabled,
        );
        deleted = await json(`${path}?deleteRunChats=true`, {
          method: "DELETE",
          version: current.value.automation.version,
        });
        if (deleted.status !== 409 || deleted.error !== "automation_busy") break;
        await setTimeout(500);
      }
      assert.equal(deleted?.status, 204);
      assert.equal((await json(path)).status, 404);
      if (runChatId) assert.equal((await json(chatPath(runChatId))).status, 404);
      emit({ surface: "automation", model, cleanup: 404, runChatCleanup: runChatId ? 404 : null });
    }
  }
}

let stage = "preflight";
try {
  assert.equal(liveHost(), host);
  headers = await runAlcoveProofTransport(loadHeaders);
  const me = await json("/me");
  emit({ host, isolatedOwnerTestHttp: me.status, isolatedOwnerTestError: me.error });
  assert(
    me.status === 200 && me.value?.capabilities?.admin && uuid.test(me.value?.user?.id),
    "The isolated owner-test identity is unavailable.",
  );
  const plain = await json("/me", { plainTestClient: true });
  assert(
    plain.status === 200 &&
      !plain.value?.capabilities?.admin &&
      plain.value?.user?.id === me.value.user.id,
    "The owner-test lane does not match the ordinary test client's storage profile.",
  );
  headers.set("X-Grogu-Profile", me.value.user.id);
  const main = await json("/conversations/main");
  assert(main.status === 200 && uuid.test(main.value.chatId));
  const catalog = await json("/providers/github-copilot/models", {
    method: "POST",
    body: { account: "server" },
  });
  const available = (id) =>
    catalog.value?.models?.find(
      (candidate) =>
        candidate.provider === "github-copilot" && candidate.id === id && !candidate.accountGrantId,
    );
  emit({
    host,
    isolatedOwnerTest: true,
    catalogHttp: catalog.status,
    catalogError: catalog.error,
    catalogModels: models.filter(available),
  });
  assert.equal(catalog.status, 200, "Copilot catalog is unavailable.");
  for (const model of models) {
    stage = model;
    const selection = catalogSelection(available(model));
    assert(selection, "A required Copilot model is unavailable.");
    const target = available(models.find((id) => id !== model));
    const switched = catalogSelection(target, selection);
    await chatCases(model, selection, switched, main.value.chatId);
  }
  stage = "automation";
  await automationCase();
  stage = "host readback";
  assert.equal(liveHost(), host);
  assert.equal(checked, models.length * 5 + 1);
  emit({ gate: failed === 0 ? "pass" : "fail", checked, failed });
  if (failed) process.exitCode = 1;
} catch (error) {
  emit({ gate: "incomplete", stage, failure: error instanceof Error ? error.name : "unknown" });
  process.exitCode = 1;
} finally {
  closeSync(fd);
}
