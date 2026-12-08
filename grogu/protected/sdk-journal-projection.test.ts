import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  createSdkJournalProjectionCache,
  projectSdkJournal,
  sdkJournalTailBoundary,
  verifySdkJournalImport,
} from "./sdk-journal-projection.js";

const chatId = "fixture-chat";
const project = (events: unknown[]) =>
  projectSdkJournal(
    chatId,
    events.map((event) => ({ event })),
  );

test("the first SDK checkpoint keeps the saved input without a failed reply", async () => {
  const limit = {
    type: "session.error",
    id: "zero-turn-limit",
    data: { errorType: "max_tool_turns", originatingMessageId: "first" },
  };
  const records = [
    {
      type: "user.message",
      id: "saved-user",
      data: { messageId: "first", clientTurnId: "request", content: "Member text" },
    },
    { type: "system.message", id: "sdk-notice", data: { content: "Tool limit reached." } },
    limit,
  ].map((event) => ({ event }));
  const checkpoint = await projectSdkJournal(chatId, records, undefined, {
    firstMessageId: "first",
  });
  const user = { id: "first", role: "user", text: "Member text", requestId: "request" };
  assert.deepEqual(checkpoint.messages, [user]);
  const identities = new Map([
    [
      "saved-user",
      {
        id: "first",
        role: "user" as const,
        native: true as const,
        nativeFirstMessage: true as const,
        firstMessageCheckpointErrorId: checkpoint.firstMessageCheckpointErrorId,
      },
    ],
  ]);
  const completed = await projectSdkJournal(
    chatId,
    [
      ...records,
      { event: { type: "assistant.turn_start", id: "start", data: { turnId: "2" } } },
      {
        event: {
          type: "assistant.message",
          id: "answer",
          data: { turnId: "2", content: "Answer after the checkpoint." },
        },
      },
      { event: { type: "assistant.turn_end", id: "end", data: { turnId: "2" } } },
    ],
    identities,
  );
  assert.deepEqual(completed.messages, [
    user,
    { id: "answer", role: "assistant", text: "Answer after the checkpoint.", status: "complete" },
  ]);
  const failed = await projectSdkJournal(
    chatId,
    [...records, { event: { ...limit, id: "real-limit" } }],
    identities,
  );
  assert.deepEqual(failed.messages, [
    user,
    { id: "real-limit", role: "assistant", text: "", status: "failed" },
  ]);
});

test("import keeps Main message targets and the native cut boundary without reading the old transcript", async () => {
  const legacy = [
    {
      id: "old-alert",
      role: "assistant",
      text: "Earlier result",
      automationAlert: {
        automationId: "automation",
        resultId: "result",
        runId: "run",
        audience: "owner",
      },
    },
    {
      id: "old-request",
      role: "user",
      text: "Disposable request",
      requestId: "original-request-id",
    },
    { id: "old-reply", role: "assistant", text: "Disposable answer", status: "complete" },
  ] as const;
  const native = [
    { type: "assistant.message", id: "native-alert", data: { content: legacy[0].text } },
    { type: "user.message", id: "native-boundary", data: { content: legacy[1].text } },
    { type: "assistant.message", id: "native-reply", data: { content: legacy[2].text } },
  ];
  const records = native.map((event) => ({ event }));
  await assert.rejects(
    verifySdkJournalImport(chatId, legacy, records.toReversed(), []),
    /changed/u,
  );
  const identities = new Map(await verifySdkJournalImport(chatId, legacy, records, ["old-alert"]));
  await assert.rejects(
    verifySdkJournalImport(chatId, legacy, records, ["missing-alert"]),
    /target/u,
  );
  const read = (events: unknown[]) =>
    projectSdkJournal(
      chatId,
      events.map((event) => ({ event })),
      identities,
    );
  const before = await read(native);
  assert.deepEqual(before.messages, legacy);
  assert.equal(before.userEventByMessageId.get("old-request"), "native-boundary");
  assert.equal(sdkJournalTailBoundary(before, "old-request", "old-reply"), undefined);
  assert.equal(
    sdkJournalTailBoundary(
      {
        ...before,
        messages: [...before.messages, { ...before.messages[0]!, id: "new-alert" }],
      },
      "old-request",
      "old-reply",
    ),
    undefined,
  );
  const after = await read(native.slice(0, 1));
  assert.deepEqual(after.messages, [legacy[0]]);
  assert.equal(after.userEventByMessageId.has("old-request"), false);
});

test("import refuses changed image bytes while retaining the original public attachment", async () => {
  const attachment = {
    id: "old-file",
    kind: "image" as const,
    name: "Image",
    mimeType: "image/png",
    size: 3,
  };
  const original = Buffer.from([1, 2, 3]);
  const source = [
    {
      id: "legacy-request",
      role: "user",
      text: "Attached image",
      attachments: [attachment],
      nativeImages: [
        {
          mimeType: attachment.mimeType,
          sha256: createHash("sha256").update(original).digest("hex"),
        },
      ],
    },
  ] as const satisfies Parameters<typeof verifySdkJournalImport>[1];
  const image = (bytes: Buffer) => ({
    type: "user.message",
    id: "native-request",
    data: {
      content: source[0].text,
      attachments: [
        { type: "blob", mimeType: attachment.mimeType, data: bytes.toString("base64") },
      ],
    },
  });
  const records = [{ event: image(original) }];
  const identities = await verifySdkJournalImport(chatId, source, records, []);
  assert.deepEqual(
    (await projectSdkJournal(chatId, records, new Map(identities))).messages[0]?.attachments,
    [attachment],
  );
  await assert.rejects(
    verifySdkJournalImport(chatId, source, [{ event: image(Buffer.from([1, 2, 4])) }], []),
    /changed a source image/u,
  );
});

test("projects visible SDK turns and stable fork anchors without replay checkpoints", async () => {
  const user = {
    type: "user.message",
    id: "root-event",
    data: {
      messageId: "member-message",
      clientTurnId: "requested-turn",
      content: "Member text",
      transformedContent: "Do not publish the wire prompt.",
    },
  };
  const result = await project([
    user,
    {
      ...user,
      id: "checkpoint-event",
      checkpoint: true,
      data: { ...user.data, messageId: "internal" },
    },
    {
      type: "assistant.reasoning",
      id: "thought",
      data: { turnId: "3", content: "Check the result." },
    },
    {
      type: "assistant.message",
      id: "tool-call",
      data: { turnId: "3", originatingMessageId: "member-message", content: "" },
    },
    {
      type: "assistant.message",
      id: "answer",
      data: { turnId: "3", originatingMessageId: "member-message", content: "It passed." },
    },
    {
      type: "assistant.message",
      id: "foreign",
      agentId: "child",
      data: { turnId: "3", originatingMessageId: "member-message", content: "Child work" },
    },
    { type: "assistant.turn_end", id: "end", data: { turnId: "3" } },
  ]);
  assert.deepEqual(result.messages, [
    { id: "member-message", requestId: "requested-turn", role: "user", text: "Member text" },
    {
      id: "answer",
      role: "assistant",
      text: "It passed.",
      reasoning: "Check the result.",
    },
  ]);
  assert.deepEqual([...result.userEventByMessageId], [["member-message", "root-event"]]);
  const exact = await project([
    user,
    { type: "assistant.turn_start", id: "active", data: { turnId: "3" } },
    {
      type: "assistant.message",
      id: "paired",
      data: {
        turnId: "3",
        originatingMessageId: "member-message",
        content: "An exact reply.",
      },
    },
    { type: "assistant.turn_end", id: "ended", data: { turnId: "3" } },
  ]);
  assert.equal(sdkJournalTailBoundary(exact, "member-message", "paired"), "root-event");
  assert.equal(
    sdkJournalTailBoundary(
      { ...exact, lastMessageId: "later-hidden-binding" },
      "member-message",
      "paired",
    ),
    undefined,
  );
  const failed = await project([
    user,
    {
      type: "assistant.message",
      id: "partial",
      data: { turnId: "3", originatingMessageId: "member-message", content: "Partial text" },
    },
    {
      type: "session.error",
      id: "private-error",
      data: { originatingMessageId: "member-message", message: "Raw provider error" },
    },
    { type: "assistant.turn_end", id: "ended", data: { turnId: "3" } },
  ]);
  assert.deepEqual(failed.messages.at(-1), {
    id: "partial",
    role: "assistant",
    text: "Partial text",
    status: "failed",
  });
  const rejected = await project([
    user,
    {
      type: "session.error",
      id: "rejected",
      data: { originatingMessageId: "member-message", message: "Raw provider error" },
    },
  ]);
  assert.deepEqual(rejected.messages.at(-1), {
    id: "rejected",
    role: "assistant",
    text: "",
    status: "failed",
  });
  const interrupted = await project([
    user,
    { type: "assistant.turn_start", id: "active", data: { turnId: "3" } },
    { type: "abort", id: "cancelled", data: { reason: "user_initiated" } },
    { type: "assistant.turn_end", id: "ended", data: { turnId: "3" } },
  ]);
  assert.deepEqual(interrupted.messages.at(-1), {
    id: "cancelled",
    role: "assistant",
    text: "",
    status: "interrupted",
  });
  const idleAbort = await project([
    user,
    { type: "assistant.turn_start", id: "active", data: { turnId: "3" } },
    { type: "assistant.turn_end", id: "ended", data: { turnId: "3" } },
    { type: "abort", id: "unbound", data: { reason: "user_initiated" } },
  ]);
  assert.deepEqual(idleAbort.messages, result.messages.slice(0, 1));
  const steered = await project([
    user,
    { type: "assistant.turn_start", id: "first-start", data: { turnId: "1" } },
    {
      type: "assistant.message",
      id: "original-reply",
      data: { turnId: "1", originatingMessageId: "member-message", content: "Partial reply" },
    },
    { type: "assistant.turn_end", id: "first-end", data: { turnId: "1" } },
    {
      type: "user.message",
      id: "steering",
      data: { content: "Steer this turn", clientTurnId: "steering-request", delivery: "steering" },
    },
    { type: "assistant.turn_start", id: "second-start", data: { turnId: "2" } },
    { type: "abort", id: "steered-abort", data: { reason: "user_initiated" } },
    { type: "assistant.turn_end", id: "second-end", data: { turnId: "2" } },
  ]);
  assert.deepEqual(steered.messages.slice(1), [
    { id: "original-reply", role: "assistant", text: "Partial reply", status: "interrupted" },
    { id: "steering", role: "user", text: "Steer this turn", requestId: "steering-request" },
  ]);
});

test("chat projection reuses one committed generation without sharing it across members", async () => {
  const cache = createSdkJournalProjectionCache();
  const scope = { profileId: "member", chatId: "chat", lifecycleRevision: "lifecycle" };
  const old = "first";
  const current = "second";
  const assertCurrent = () => {};
  let loads = 0;
  const load = () => [
    {
      event: {
        type: "user.message",
        id: `event-${++loads}`,
        data: { content: `Load ${loads}`, clientTurnId: "submitted" },
      },
    },
  ];
  const original = await cache.read(scope, old, assertCurrent, load);
  original.messages[0]!.text = "Mutated copy";
  assert.equal((await cache.read(scope, old, assertCurrent, load)).messages[0]?.text, "Load 1");
  assert.equal((await cache.read(scope, current, assertCurrent, load)).messages[0]?.text, "Load 2");
  assert.equal(
    (await cache.read({ ...scope, profileId: "other" }, old, assertCurrent, load)).messages[0]
      ?.text,
    "Load 3",
  );
  await assert.rejects(
    cache.read(scope, old, () => assert.fail("revoked"), load),
    /revoked/u,
  );
  assert.equal(loads, 3);
});
