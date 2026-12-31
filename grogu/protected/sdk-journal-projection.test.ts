import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { ProtectedActivityDetailsSchema } from "../../packages/gateway-protocol/src/protected-activity.js";
import type { ProtectedAutomationProposal } from "../../packages/gateway-protocol/src/protected-conversations.js";
import { isProtectedRunDetails } from "../../src/state/protected-run-details.js";
import {
  createCopilotAssistantStream,
  joinCopilotAssistantText,
} from "../member-runtime/copilot-assistant-text.mjs";
import { toolDetails } from "../member-runtime/copilot-tool-details.mjs";
import {
  createSdkJournalProjectionCache,
  extendSdkJournalProjection,
  projectSdkJournal,
  projectSdkJournalReplyAppend,
  sdkJournalTailBoundary,
  verifySdkJournalAppend,
} from "./sdk-journal-projection.js";
import { JournalProjectionMismatch, journalPublishFailure } from "./turn-diagnostics.js";

const chatId = "fixture-chat";
const project = (events: unknown[]) =>
  projectSdkJournal(
    chatId,
    events.map((event) => ({ event })),
  );

test("appends a photo reply with new and reused journal assets", async () => {
  const asset = (digit: string, offset: number) => ({
    event: {
      id: `asset-${digit}-${offset}`,
      type: "session.binary_asset",
      data: { type: "image", assetId: `sha256:${digit.repeat(64)}` },
    },
    range: { offset, bytes: 1 },
  });
  const photo = (digit: string) => ({
    type: "blob",
    assetId: `sha256:${digit.repeat(64)}`,
    mimeType: "image/png",
    byteLength: 1,
  });
  const prior = [asset("a", 0), asset("b", 1)];
  const user = {
    id: "00000000-0000-4000-8000-000000000001",
    type: "user.message",
    data: {
      messageId: "user",
      clientTurnId: "request",
      content: "Compare these photos.",
      attachments: [photo("a"), photo("b"), photo("c")],
    },
  };
  const tail = [
    { event: { id: "shutdown", type: "session.shutdown", data: {} } },
    { event: { id: "compaction", type: "session.compaction_complete", data: {} } },
    asset("a", 2),
    asset("c", 3),
    { event: user },
    { event: { id: "start", type: "assistant.turn_start", data: { turnId: "turn" } } },
    {
      event: {
        id: "reply",
        type: "assistant.message",
        data: { turnId: "turn", originatingMessageId: "user", content: "Comparison." },
      },
    },
    { event: { id: "end", type: "assistant.turn_end", data: { turnId: "turn" } } },
  ];
  async function* records() {
    yield* tail;
  }
  const before = await projectSdkJournal(chatId, prior);
  const full = await projectSdkJournal(chatId, [...prior, ...tail]);
  const result = await projectSdkJournalReplyAppend(chatId, records(), before, "request");
  assert.ok("projection" in result);
  const extended = extendSdkJournalProjection(before, result.projection);
  assert.deepEqual(extended, full);
  assert.equal(extended.messages[0]?.attachments?.length, 3);
  assert.deepEqual(
    [...extended.images.values()].map(({ range }) => range.offset),
    [0, 1, 3],
  );

  const missing = await projectSdkJournal(chatId, [
    {
      event: {
        ...user,
        id: "00000000-0000-4000-8000-000000000002",
        data: {
          ...user.data,
          messageId: "older-user",
          clientTurnId: "older-request",
        },
      },
    },
  ]);
  assert.deepEqual(await projectSdkJournalReplyAppend(chatId, records(), missing, "request"), {
    reason: "suffix_prior_image_reference",
  });
});

test("projects legacy and reply-owned proposal cards without changing the new tail boundary", async () => {
  const legacy: ProtectedAutomationProposal = {
    id: "legacy-card",
    kind: "create",
    draft: {
      name: "Museum hours",
      instructions: "Watch for changes.",
      whenToNotify: "Only on a change.",
      agentId: "grogu",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 3_600_000 },
    },
  };
  const card = { ...legacy, id: "new-card" };
  const projection = await projectSdkJournal(
    chatId,
    [
      { type: "assistant.message", id: "legacy-event", data: { content: "Review this." } },
      {
        type: "user.message",
        id: "user-event",
        data: { messageId: "user", clientTurnId: "request", content: "Try again." },
      },
      { type: "assistant.turn_start", id: "start", data: { turnId: "turn" } },
      {
        type: "assistant.message",
        id: "reply",
        data: { turnId: "turn", originatingMessageId: "user", content: "Drafted." },
      },
      { type: "assistant.turn_end", id: "end", data: { turnId: "turn" } },
    ].map((event) => ({ event })),
    new Map([
      [
        "legacy-event",
        {
          id: legacy.id,
          role: "assistant",
          automationProposal: legacy,
          delivery: { operationId: `protected-automation-proposal:${legacy.id}`, completedAtMs: 1 },
        },
      ],
      ["reply", { id: "reply", role: "assistant", native: true, automationProposals: [card] }],
    ]),
  );
  assert.deepEqual(
    projection.messages.map(({ id, automationProposal }) => [id, automationProposal]),
    [
      [legacy.id, legacy],
      ["user", undefined],
      ["reply", undefined],
      [card.id, card],
    ],
  );
  assert.deepEqual(sdkJournalTailBoundary(projection, "user", "reply", true), {
    eventId: "user-event",
    startIndex: 1,
  });
});

test("classifies missing checkpoint image assets without exposing the SDK blob", async () => {
  for (const [blob, rejected] of [
    [{ omittedReason: "unsupported_format" }, "asset_unsupported_format"],
    [{ data: "c3ludGhldGlj" }, "asset_inline"],
    [{ omittedReason: "private SDK detail" }, "asset_missing"],
  ] as const) {
    const projection = await projectSdkJournal(
      chatId,
      [
        {
          event: {
            type: "user.message",
            id: "00000000-0000-4000-8000-000000000001",
            data: {
              messageId: "first",
              clientTurnId: "request",
              content: "Synthetic checkpoint",
              attachments: [{ type: "blob", mimeType: "image/jpeg", ...blob }],
            },
          },
        },
      ],
      undefined,
      { firstMessageId: "first" },
    );
    const checkpoint = projection.firstMessageAttachments;
    assert.deepEqual(checkpoint, { entries: 1, references: 0, rejected });
    assert.equal(projection.messages[0]?.attachments, undefined);
    assert.equal(projection.images.size, 0);
    const journalFailure = journalPublishFailure(
      new JournalProjectionMismatch("attachments", undefined, {
        ...checkpoint,
        expected: 1,
        projected: 0,
      }),
    );
    assert.equal(journalFailure.checkpointAttachments?.rejected, rejected);
    assert.ok(isProtectedRunDetails({ journalFailure }));
  }
});

test("continues an interrupted sentence without splitting normal answer paragraphs", async () => {
  const chunks = [
    ["a", "I can't submit anything on"],
    ["a", "\n\n"],
    ["b", "."],
    ["b", "..your"],
    ["b", " behalf."],
    ["c", "A separate explanation."],
  ] as const;
  const stream = createCopilotAssistantStream();
  const streamed = chunks.map(([id, chunk]) => stream.push(id, chunk)).join("") + stream.finish();
  const result = await project([
    {
      type: "user.message",
      id: "user",
      data: { messageId: "u", clientTurnId: "r", content: "Help?" },
    },
    ...[
      ["a", chunks[0][1] + chunks[1][1]],
      ["b", chunks[2][1] + chunks[3][1] + chunks[4][1]],
      ["c", chunks[5][1]],
    ].map(([id, content]) => ({
      type: "assistant.message",
      id,
      data: { originatingMessageId: "u", content },
    })),
  ]);
  assert.equal(result.messages.length, 2);
  assert.equal(
    result.messages[1]?.text,
    "I can't submit anything on your behalf.\n\nA separate explanation.",
  );
  assert.equal(streamed, result.messages[1]?.text);
  const longPrefix = `...${" ".repeat(32)}`;
  const expected = `A sentence on\n\n${longPrefix}your behalf.`;
  assert.equal(joinCopilotAssistantText("A sentence on", longPrefix + "your behalf."), expected);
  for (const pieces of [[longPrefix, "your behalf."], [longPrefix + "your behalf."]]) {
    const fragmented = createCopilotAssistantStream();
    assert.equal(
      fragmented.push("a", "A sentence on") +
        pieces.map((part) => fragmented.push("b", part)).join("") +
        fragmented.finish(),
      expected,
    );
  }
});

test("joins only a whole-word overlap at an SDK message boundary", async () => {
  const prefix = "I can show you four useful local resources";
  for (const [next, expected] of [
    ["... four useful local resources to try.", `${prefix} to try.`],
    ["four useful local resources to try.", `${prefix} to try.`],
    ["four useful local resources.", `${prefix}.`],
    ["four useful local resources", prefix],
    ["useful local resources near you.", `${prefix} near you.`],
    ["four useful local resources_token.", `${prefix}\n\nfour useful local resources_token.`],
    [
      "... four useful local resourceship examples.",
      `${prefix} four useful local resourceship examples.`,
    ],
    ["local resources may help.", `${prefix}\n\nlocal resources may help.`],
    ["... and compare the options.", `${prefix} and compare the options.`],
    ["Here are more options.", `${prefix}\n\nHere are more options.`],
  ] as const) {
    const result = await project([
      {
        type: "user.message",
        id: "user",
        data: { messageId: "u", clientTurnId: "r", content: "Help?" },
      },
      ...[prefix, next].map((content, index) => ({
        type: "assistant.message",
        id: `answer-${index}`,
        data: { originatingMessageId: "u", content },
      })),
    ]);
    assert.equal(result.messages[1]?.text, expected);
    for (const pieces of [[next], [...next]]) {
      const stream = createCopilotAssistantStream();
      assert.equal(
        stream.push("a", prefix) +
          pieces.map((part) => stream.push("b", part)).join("") +
          stream.finish(),
        expected,
      );
    }
  }
});

test("the journal places answers after steering without losing earlier answers or work", async () => {
  for (const { workOnly, delivery, additions } of [
    { workOnly: true, delivery: "steering", additions: ["close", "location"] },
    { workOnly: false, delivery: "steering", additions: ["close", "location"] },
    { workOnly: false, delivery: "queued", additions: ["location"] },
  ]) {
    const records = [
      {
        type: "user.message",
        id: "original",
        data: { content: "Check the library.", clientTurnId: "request" },
      },
      { type: "assistant.turn_start", id: "start", data: { turnId: "one" } },
      {
        type: "assistant.message",
        id: "before",
        data: {
          turnId: "one",
          originatingMessageId: "original",
          content: workOnly ? "I will look it up." : "The library opens at nine.",
          ...(workOnly && { toolRequests: [{ toolCallId: "lookup" }] }),
        },
      },
      ...(workOnly
        ? [
            {
              type: "tool.execution_start",
              id: "tool-start",
              data: { turnId: "one", toolCallId: "lookup" },
            },
            {
              type: "tool.execution_complete",
              id: "tool-end",
              data: { turnId: "one", toolCallId: "lookup", success: true },
            },
          ]
        : []),
      { type: "assistant.turn_end", id: "end", data: { turnId: "one" } },
      ...additions.map((id) => ({
        type: "user.message",
        id,
        data: { content: id, clientTurnId: `request-${id}`, delivery },
      })),
      { type: "assistant.turn_start", id: "next", data: { turnId: "two" } },
      ...(!workOnly
        ? [
            {
              type: "tool.execution_start",
              id: "after-steering-tool-start",
              data: { turnId: "two", toolCallId: "find-location" },
            },
            {
              type: "tool.execution_complete",
              id: "after-steering-tool-end",
              data: { turnId: "two", toolCallId: "find-location", success: true },
            },
          ]
        : []),
      {
        type: "assistant.message",
        id: "answer",
        data: {
          turnId: "two",
          originatingMessageId: "original",
          content: "It closes at six on Main Street.",
        },
      },
      { type: "assistant.turn_end", id: "done", data: { turnId: "two" } },
    ];
    const journal = await project(records);
    assert.deepEqual(
      journal.messages.map(({ id }) => id),
      workOnly
        ? ["original", ...additions, "before"]
        : ["original", "before", ...additions, "answer"],
    );
    const answer = journal.messages.at(-1)!;
    assert.equal(journal.lastMessageId, answer.id);
    assert.equal(answer.text, "It closes at six on Main Street.");
    assert.equal(answer.status, "complete");
    assert.equal(journal.replyUserByMessageId.get(answer.id), workOnly ? "original" : "location");
    if (workOnly) {
      assert.match(answer.reasoning ?? "", /I will look it up\./);
    } else {
      assert.equal(journal.messages[1]?.text, "The library opens at nine.");
      assert.equal(journal.messages[1]?.status, "complete");
      assert.equal(journal.messages[1]?.reasoning, undefined);
      const wake = { type: "assistant.turn_start", id: "wake", data: { turnId: "three" } };
      const abort = { type: "abort", id: "stop", data: { reason: "remote_command" } };
      const memberStop = await project([...records, wake, abort]);
      assert.equal(memberStop.messages.at(-1)?.status, "interrupted");
      const leftovers = [
        ...records,
        wake,
        {
          type: "session.error",
          id: "helper-unavailable",
          data: { originatingMessageId: "original", errorType: "query", statusCode: 503 },
        },
        abort,
      ].map((event) => ({ event }));
      const committed = await projectSdkJournal(chatId, leftovers, undefined, undefined, {
        preservedAnswerEventId: "answer",
      });
      assert.equal(committed.preservedReplyId, answer.id);
      assert.deepEqual(committed.messages, journal.messages);
      const reopened = await projectSdkJournal(
        chatId,
        leftovers,
        new Map([
          [
            "answer",
            { id: answer.id, role: "assistant", native: true, preservedAnswerEventId: "answer" },
          ],
        ]),
      );
      assert.deepEqual(reopened.messages, journal.messages);
    }
  }
});

test("reopened replies keep notes with their tools and only the final answer in chat", async () => {
  const answerText = "The library opens at nine.\n\n```options\nCheck Saturday\nCheck Sunday\n```";
  const steps = ["Looking up the hours.", "Checking the exceptions."].flatMap((content, index) => {
    const turnId = `call-${index}`;
    const toolCallId = `tool-${index}`;
    const events: { type: string; id: string; data: Record<string, unknown> }[] = [
      { type: "assistant.turn_start", id: `start-${index}`, data: { turnId } },
    ];
    if (index === 0) {
      events.push({
        type: "assistant.reasoning",
        id: "reasoning",
        data: { turnId, content: "Rebuilt reasoning." },
      });
    }
    events.push({
      type: "assistant.message",
      id: `note-${index}`,
      data: {
        turnId,
        originatingMessageId: "u",
        content,
        ...(index === 0 && {
          toolRequests: [{ toolCallId }, { toolCallId: "parallel-tool" }],
        }),
      },
    });
    if (index === 0) {
      events.push({
        type: "tool.execution_start",
        id: "parallel-start",
        data: { turnId, toolCallId: "parallel-tool" },
      });
    }
    events.push(
      { type: "tool.execution_start", id: `tool-start-${index}`, data: { turnId, toolCallId } },
      { type: "tool.execution_complete", id: `tool-end-${index}`, data: { turnId, toolCallId } },
      { type: "assistant.turn_end", id: `end-${index}`, data: { turnId } },
    );
    return events;
  });
  const events = [
    {
      type: "user.message",
      id: "prompt",
      data: { messageId: "u", clientTurnId: "r", content: "Check the library." },
    },
    ...steps,
    { type: "assistant.turn_start", id: "final-start", data: { turnId: "final" } },
    {
      type: "assistant.message",
      id: "answer",
      data: { turnId: "final", originatingMessageId: "u", content: answerText },
    },
    { type: "assistant.turn_end", id: "final-end", data: { turnId: "final" } },
    {
      type: "tool.execution_start",
      id: "late-tool",
      data: { turnId: "call-0", toolCallId: "old-tool" },
    },
    {
      type: "tool.execution_start",
      id: "child-tool",
      agentId: "child",
      data: { turnId: "final", toolCallId: "another-tool" },
    },
    { type: "assistant.turn_start", id: "wake", data: { turnId: "background" } },
    {
      type: "assistant.message",
      id: "check",
      data: {
        turnId: "background",
        originatingMessageId: "u",
        content: "Checking the helper.",
        toolRequests: [{ toolCallId: "helper-status" }],
      },
    },
    {
      type: "tool.execution_start",
      id: "helper-start",
      data: { turnId: "background", toolCallId: "helper-status" },
    },
    {
      type: "assistant.message",
      id: "follow-up",
      data: { turnId: "background", originatingMessageId: "u", content: "The helper stopped." },
    },
    { type: "assistant.turn_end", id: "wake-end", data: { turnId: "background" } },
  ];
  for (const withTools of [true, false]) {
    const automation = await projectSdkJournal(
      chatId,
      events
        .filter(({ id }) => withTools || !["check", "helper-start"].includes(id))
        .map((event) => ({
          event:
            event.id === "follow-up"
              ? { ...event, data: { ...event.data, content: "NO_REPLY" } }
              : event,
        })),
      undefined,
      undefined,
      { finalAnswerOnly: true },
    );
    assert.equal(automation.messages.at(-1)?.text, "NO_REPLY");
  }

  const timeoutEvents = [
    ...events.slice(
      0,
      events.findIndex(({ id }) => id === "check"),
    ),
    {
      type: "session.error",
      id: "helper-timeout",
      data: { originatingMessageId: "u", errorType: "timeout" },
    },
    { type: "abort", id: "helper-aborted", data: {} },
  ].map((event) => ({ event }));
  const timedOut = await projectSdkJournal(chatId, timeoutEvents, undefined, undefined, {
    preservedAnswerEventId: "answer",
  });
  assert.equal(timedOut.messages.at(-1)?.text, answerText);
  assert.equal(timedOut.messages.at(-1)?.status, "complete");

  const cache = createSdkJournalProjectionCache();
  const scope = { profileId: "member", chatId, lifecycleRevision: "revision" };
  const read = (records = events, generation = "generation") =>
    cache.read(
      scope,
      generation,
      () => {},
      () => records.map((event) => ({ event })),
      new Map([
        [
          "note-0",
          {
            id: "note-0",
            role: "assistant",
            native: true,
            activity: ["parallel-tool", "tool-0", "tool-1"].map((id) => ({
              id,
              kind: "tool",
              label: "Tool",
              status: "done",
            })),
            activityOrder: [
              { activityId: "parallel-tool", reasoningOffset: 3 },
              { activityId: "tool-0", reasoningOffset: 3 },
              { activityId: "tool-1", reasoningOffset: 3 },
            ],
          },
        ],
      ]),
    );
  const result = await read();
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[1]?.status, "complete");
  assert.equal(result.messages[1]?.text, `${answerText}\n\nThe helper stopped.`);
  assert.equal(result.replyEventByMessageId.get(result.messages[1]!.id), "note-0");

  const first = "Rebuilt reasoning.\n\nLooking up the hours.\n\n";
  const work = `${first}\n\nChecking the exceptions.\n\n`;
  assert.equal(result.messages[1]?.reasoning, `${work}\n\nChecking the helper.\n\n`);
  assert.deepEqual(result.messages[1]?.activityOrder, [
    { activityId: "parallel-tool", reasoningOffset: first.length },
    { activityId: "tool-0", reasoningOffset: first.length },
    { activityId: "tool-1", reasoningOffset: work.length },
  ]);

  const blankEvents = structuredClone(
    events.slice(
      0,
      events.findIndex(({ id }) => id === "wake"),
    ),
  );
  const answer = blankEvents.find(({ id }) => id === "answer");
  assert.ok(answer && "content" in answer.data);
  answer.data.content = "";
  const blank = await read(blankEvents, "blank");
  assert.equal(blank.messages[1]?.text, "");
  assert.notEqual(blank.messages[1]?.status, "complete");
  assert.equal(blank.messages[1]?.reasoning, work);
});

test("automation results keep split messages and explicit continuations in the final answer", async () => {
  const records = [
    {
      type: "user.message",
      id: "request",
      data: { clientTurnId: "run", content: "Check service status." },
    },
    ...[
      ["Still checking."],
      ["The service is ready.", "The next check is at"],
      ["... noon."],
    ].flatMap((parts, index) => {
      const turnId = `model-${index}`;
      return [
        { type: "assistant.turn_start", id: `${turnId}-start`, data: { turnId } },
        parts.map((content, part) => ({
          type: "assistant.message",
          id: `${turnId}-${part}`,
          data: { turnId, originatingMessageId: "request", content },
        })),
        { type: "assistant.turn_end", id: `${turnId}-end`, data: { turnId } },
      ].flat();
    }),
  ];
  for (const recovery of [false, true]) {
    const report = await projectSdkJournal(
      chatId,
      records.map((event) => ({
        event:
          recovery && event.type === "assistant.message"
            ? { ...event, data: { ...event.data, originatingMessageId: undefined } }
            : event,
      })),
      recovery
        ? new Map([
            [
              "model-0-0",
              {
                id: "model-0-0",
                role: "assistant",
                native: true,
                continuationOfRequestId: "run",
              },
            ],
          ])
        : undefined,
      undefined,
      { finalAnswerOnly: true },
    );
    assert.equal(
      report.messages.at(-1)?.text,
      "The service is ready.\n\nThe next check is at noon.",
    );
  }
  const earlier = records.map((event) => ({
    event: {
      ...event,
      id: `older-${event.id}`,
      data: {
        ...event.data,
        ...("clientTurnId" in event.data && { clientTurnId: "older-run" }),
        ...("originatingMessageId" in event.data && { originatingMessageId: "older-request" }),
      },
    },
  }));
  const old = await projectSdkJournal(chatId, earlier);
  const full = [...earlier, ...records.map((event) => ({ event }))];
  const admission = await projectSdkJournal(chatId, full, undefined, undefined, {
    finalAnswerOnlyRequestId: "run",
  });
  const reopen = await projectSdkJournal(
    chatId,
    full,
    new Map([
      [
        "model-0-0",
        {
          id: "model-0-0",
          role: "assistant",
          native: true,
          finalAnswerOnlyRequestId: "run",
        },
      ],
    ]),
  );
  assert.deepEqual(reopen.messages, admission.messages);
  assert.deepEqual(reopen.messages.slice(0, 2), old.messages);
  assert.equal(reopen.messages.at(-1)?.text, "The service is ready.\n\nThe next check is at noon.");
});

test("counts repeated words before joining final SDK messages and after save for the exact reply", async () => {
  const events = [
    {
      type: "user.message",
      id: "old",
      data: { messageId: "older", clientTurnId: "old-request", content: "Older input" },
    },
    {
      type: "assistant.message",
      id: "old-answer",
      data: {
        originatingMessageId: "older",
        content: "one two three four five six seven eight one two three four five six seven eight",
      },
    },
    {
      type: "user.message",
      id: "user",
      data: { messageId: "u", clientTurnId: "request", content: "Help?" },
    },
    {
      type: "assistant.message",
      id: "a",
      data: { originatingMessageId: "u", content: "Try four useful local resources" },
    },
    {
      type: "assistant.message",
      id: "b",
      data: { originatingMessageId: "u", content: "... four useful local resources nearby." },
    },
  ];
  const result = await projectSdkJournal(
    chatId,
    events.map((event) => ({ event })),
    undefined,
    undefined,
    { observeReplyRequestId: "request" },
  );
  assert.deepEqual(result.replyRepeatEvidence, {
    sdkFinal: { messagesJoined: 2, repeatSeam: true, repeatedWords: 4 },
    saved: { repeatSeam: false, repeatedWords: 0 },
  });
});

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
  const completedRecords = [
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
  ];
  const completed = await projectSdkJournal(chatId, completedRecords, identities);
  assert.deepEqual(completed.messages, [
    user,
    { id: "answer", role: "assistant", text: "Answer after the checkpoint.", status: "complete" },
  ]);
  const later = await projectSdkJournal(
    chatId,
    [
      ...completedRecords,
      { event: { type: "session.resume", id: "later-resume", data: {} } },
      { event: { type: "assistant.turn_start", id: "later-start", data: { turnId: "3" } } },
      {
        event: {
          type: "assistant.message",
          id: "unbound-answer",
          data: { turnId: "3", content: "Unbound answer." },
        },
      },
    ],
    identities,
  );
  assert.deepEqual(later.messages, completed.messages);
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

test("a model continuation binds only its approved SDK answer to the original request", async (t) => {
  const records = [
    {
      type: "user.message",
      id: "prompt",
      data: { messageId: "prompt-id", clientTurnId: "request-id", content: "Member text" },
    },
    { type: "assistant.turn_start", id: "start", data: { turnId: "0" } },
    {
      type: "assistant.message",
      id: "narration",
      data: { turnId: "0", originatingMessageId: "prompt-id", content: "Reading the thread." },
    },
    { type: "assistant.turn_end", id: "end", data: { turnId: "0" } },
    { type: "assistant.turn_start", id: "continue", data: { turnId: "0" } },
    {
      type: "assistant.reasoning",
      id: "continuation-reasoning",
      data: { turnId: "0", content: "Now I can answer." },
    },
    {
      type: "assistant.message",
      id: "first-chunk",
      data: { turnId: "0", apiCallId: "luna", content: "Found it." },
    },
    {
      type: "assistant.message",
      id: "answer",
      data: { turnId: "0", apiCallId: "luna", content: "Luna answer" },
    },
    { type: "assistant.turn_end", id: "done", data: { turnId: "0" } },
  ].map((event) => ({ event }));
  const identity = {
    id: "answer",
    role: "assistant",
    native: true,
    continuationOfRequestId: "request-id",
  } as const;
  const pending = await projectSdkJournal(chatId, records);
  const toolFirst = records.flatMap((record) =>
    record.event.id === "first-chunk"
      ? [
          {
            event: {
              type: "tool.execution_start",
              id: "lookup",
              data: { turnId: "0", toolCallId: "lookup" },
            },
          },
          record,
        ]
      : [record],
  );
  for (const [path, events] of [
    ["message first", records],
    ["tool first", toolFirst],
  ] as const) {
    await t.test(path, async () => {
      const projected = await projectSdkJournal(chatId, events, new Map([["answer", identity]]));
      assert.deepEqual(projected.messages, [
        pending.messages[0],
        {
          id: "answer",
          role: "assistant",
          text: "Found it.\n\nLuna answer",
          reasoning: "Reading the thread.\n\n\nNow I can answer.",
          status: "complete",
        },
      ]);
      assert.deepEqual(sdkJournalTailBoundary(projected, "prompt-id", "answer"), {
        eventId: "prompt",
        startIndex: 0,
      });
    });
  }

  const wrongRequest = await projectSdkJournal(
    chatId,
    records,
    new Map([["answer", { ...identity, continuationOfRequestId: "older-request" }]]),
  );
  assert.deepEqual(wrongRequest.messages, pending.messages);

  const wake = [
    { type: "assistant.turn_start", id: "wake", data: { turnId: "1" } },
    {
      type: "assistant.message",
      id: "note",
      data: {
        turnId: "1",
        content: "Checking the helper.",
        toolRequests: [{ toolCallId: "status" }],
      },
    },
    {
      type: "assistant.message",
      id: "follow-up",
      data: { turnId: "1", content: "The helper stopped." },
    },
    { type: "assistant.turn_end", id: "wake-done", data: { turnId: "1" } },
    { type: "session.resume", id: "resume", data: {} },
    { type: "assistant.turn_start", id: "later", data: { turnId: "2" } },
    {
      type: "assistant.message",
      id: "other",
      data: { turnId: "2", content: "Unrelated unbound text." },
    },
  ].map((event) => ({ event }));
  const recovered = await projectSdkJournal(
    chatId,
    [...records, ...wake],
    new Map([["answer", identity]]),
  );
  assert.equal(recovered.messages[1]?.id, "answer");
  assert.equal(recovered.messages[1]?.text, "Found it.\n\nLuna answer\n\nThe helper stopped.");
  assert.match(recovered.messages[1]?.reasoning ?? "", /Checking the helper\./u);
});

test("steering joins the first reply of a new chat, whose answers name no message", async () => {
  // The SDK saves the first prompt, then continues it. It queues an addition that misses the model request.
  const addition = (delivery: string) => ({
    type: "user.message",
    id: "addition",
    data: { clientTurnId: "addition-request", content: "Line two", delivery },
  });
  const answer = (id: string, content: string) => ({
    type: "assistant.message",
    id,
    data: { turnId: "0", content },
  });
  const start = (id: string) => ({ type: "assistant.turn_start", id, data: { turnId: "0" } });
  const end = (id: string) => ({ type: "assistant.turn_end", id, data: { turnId: "0" } });
  const first = [
    {
      type: "user.message",
      id: "first",
      data: { clientTurnId: "first-request", content: "Line one", delivery: "idle" },
    },
    {
      type: "session.error",
      id: "limit",
      data: { originatingMessageId: "first", errorType: "max_tool_turns" },
    },
  ];
  const identities = new Map([
    [
      "first",
      {
        id: "first",
        role: "user" as const,
        native: true as const,
        nativeFirstMessage: true as const,
        firstMessageCheckpointErrorId: "limit",
      },
    ],
  ]);
  for (const [records, messages, owner] of [
    [
      [
        start("a"),
        answer("one", "One."),
        end("b"),
        addition("queued"),
        start("c"),
        answer("two", "Two."),
        end("d"),
      ],
      [
        ["first", "Line one"],
        ["one", "One."],
        ["addition", "Line two"],
        ["two", "Two."],
      ],
      "addition",
    ],
    [
      [
        start("a"),
        addition("steering"),
        answer("one", "One."),
        end("b"),
        start("c"),
        answer("two", "Two."),
        end("d"),
      ],
      [
        ["first", "Line one"],
        ["addition", "Line two"],
        ["one", joinCopilotAssistantText("One.", "Two.")],
      ],
      "first",
    ],
  ] as const) {
    const projected = await projectSdkJournal(
      chatId,
      [...first, ...records].map((event) => ({ event })),
      identities,
    );
    assert.deepEqual(
      projected.messages.map(({ id, text }) => [id, text]),
      messages,
    );
    const reply = projected.messages.at(-1)!;
    assert.equal(reply.status, "complete");
    assert.equal(projected.lastMessageId, reply.id);
    assert.equal(projected.replyUserByMessageId.get(reply.id), owner);
  }
});

test("recovery after promoted steering still binds to the original request", async () => {
  const records = [
    {
      type: "user.message",
      id: "original",
      data: { clientTurnId: "original-request", content: "Check opening hours." },
    },
    { type: "assistant.turn_start", id: "start", data: { turnId: "one" } },
    {
      type: "assistant.message",
      id: "first-answer",
      data: { turnId: "one", originatingMessageId: "original", content: "It opens at nine." },
    },
    { type: "assistant.turn_end", id: "end", data: { turnId: "one" } },
    {
      type: "user.message",
      id: "steering",
      data: { clientTurnId: "steering-request", content: "And closing time?", delivery: "queued" },
    },
    { type: "assistant.turn_start", id: "promoted", data: { turnId: "two" } },
    {
      type: "assistant.message",
      id: "work",
      data: {
        turnId: "two",
        originatingMessageId: "original",
        content: "I will look it up.",
        toolRequests: [{ toolCallId: "lookup" }],
      },
    },
    {
      type: "tool.execution_start",
      id: "tool-start",
      data: { turnId: "two", toolCallId: "lookup" },
    },
    {
      type: "tool.execution_complete",
      id: "tool-end",
      data: { turnId: "two", toolCallId: "lookup", success: true },
    },
    { type: "assistant.turn_end", id: "promoted-end", data: { turnId: "two" } },
    { type: "assistant.turn_start", id: "recovery", data: { turnId: "three" } },
    {
      type: "assistant.message",
      id: "answer",
      data: { turnId: "three", content: "It closes at six." },
    },
    { type: "assistant.turn_end", id: "done", data: { turnId: "three" } },
  ].map((event) => ({ event }));
  const projected = await projectSdkJournal(
    chatId,
    records,
    new Map([
      [
        "answer",
        {
          id: "answer",
          role: "assistant",
          native: true,
          continuationOfRequestId: "original-request",
        },
      ],
    ]),
  );
  assert.deepEqual(
    projected.messages.map(({ id, text }) => [id, text]),
    [
      ["original", "Check opening hours."],
      ["first-answer", "It opens at nine."],
      ["steering", "And closing time?"],
      ["answer", "It closes at six."],
    ],
  );
  assert.equal(projected.replyUserByMessageId.get("answer"), "steering");
  assert.equal(projected.replyEventByMessageId.get("answer"), "answer");
  assert.equal(projected.lastMessageId, "answer");
});

test("the approved continuation replaces a watchdog abort, but cannot hide a later abort", async () => {
  const events = [
    {
      type: "user.message",
      id: "prompt",
      data: { messageId: "prompt-id", clientTurnId: "request-id", content: "Member text" },
    },
    { type: "assistant.turn_start", id: "sparky-start", data: { turnId: "1" } },
    { type: "abort", id: "watchdog", data: { reason: "user_initiated" } },
    { type: "assistant.turn_end", id: "sparky-end", data: { turnId: "1" } },
    { type: "assistant.turn_start", id: "luna-start", data: { turnId: "0" } },
    {
      type: "assistant.message",
      id: "answer",
      data: { turnId: "0", content: "Luna answer" },
    },
  ].map((event) => ({ event }));
  const identities = new Map([
    [
      "answer",
      {
        id: "answer",
        role: "assistant",
        native: true,
        continuationOfRequestId: "request-id",
      } as const,
    ],
  ]);
  const projectWith = (type: "abort" | "assistant.turn_end", approved = true) =>
    projectSdkJournal(
      chatId,
      [...events, { event: { type, id: "luna-end", data: { turnId: "0" } } }],
      approved ? identities : undefined,
    );
  const succeeded = await projectWith("assistant.turn_end");
  assert.deepEqual(succeeded.messages.at(-1), {
    id: "answer",
    role: "assistant",
    text: "Luna answer",
    status: "complete",
  });
  assert.equal(succeeded.replyEventByMessageId.get("answer"), "answer");
  assert.deepEqual(sdkJournalTailBoundary(succeeded, "prompt-id", "answer"), {
    eventId: "prompt",
    startIndex: 0,
  });
  assert.equal((await projectWith("abort")).messages.at(-1)?.status, "interrupted");
  const unapproved = await projectWith("assistant.turn_end", false);
  assert.equal(unapproved.messages.at(-1)?.id, "watchdog");
  assert.equal(unapproved.messages.at(-1)?.status, "interrupted");
});

test("messages carry the journal time they were written, and none when it is unreadable", async () => {
  const result = await project([
    {
      type: "user.message",
      id: "user-event",
      timestamp: "2026-12-08T10:00:00.000Z",
      data: { messageId: "u1", clientTurnId: "r1", content: "First?" },
    },
    {
      type: "assistant.message",
      id: "a1",
      timestamp: "2026-12-08T10:00:05.000Z",
      data: { originatingMessageId: "u1", content: "First." },
    },
    {
      type: "assistant.message",
      id: "a1-more",
      timestamp: "2026-12-08T10:00:09.000Z",
      data: { originatingMessageId: "u1", content: " More." },
    },
    {
      type: "user.message",
      id: "user-event-2",
      timestamp: "not a time",
      data: { messageId: "u2", clientTurnId: "r2", content: "Second?" },
    },
  ]);
  assert.deepEqual(
    result.messages.map(({ id, createdAt }) => ({ id, createdAt })),
    [
      { id: "u1", createdAt: Date.parse("2026-12-08T10:00:00.000Z") },
      { id: "a1", createdAt: Date.parse("2026-12-08T10:00:05.000Z") },
      { id: "u2", createdAt: undefined },
    ],
  );
  assert.equal("createdAt" in result.messages[2]!, false);
});

test("a native Main append verifies with the time the SDK stamped on it", async () => {
  const user = {
    type: "user.message",
    id: "user-event",
    timestamp: "2026-12-08T10:00:00.000Z",
    data: { messageId: "u1", clientTurnId: "r1", content: "Hi" },
  };
  const { messages: previous } = await project([user]);
  const post = {
    type: "assistant.message",
    id: "post-event",
    timestamp: "2026-12-08T11:00:00.000Z",
    data: { messageId: "post", content: "Posted." },
  };
  const identities = await verifySdkJournalAppend({
    chatId,
    previous,
    identities: [],
    records: (async function* () {
      yield { event: user };
      yield { event: post };
    })(),
    next: { id: "post", role: "assistant", text: "Posted." },
  });
  assert.deepEqual(
    identities.map(([eventId]) => eventId),
    ["post-event"],
  );
});

test("saved steps show the same details as live, from the journal's tool input and result", async () => {
  const data = { turnId: "1", originatingMessageId: "member" };
  const input = { url: "https://example.com/a", body: { note: "x".repeat(5_000) }, unset: null };
  const tool = (id: string, args: unknown, done: object, agentId?: string) => [
    {
      type: "tool.execution_start",
      id: `${id}-start`,
      agentId,
      data: { toolCallId: id, toolName: "fixture", arguments: args },
    },
    {
      type: "tool.execution_complete",
      id: `${id}-end`,
      agentId,
      data: { toolCallId: id, ...done },
    },
  ];
  const row = (id: string) => ({
    id,
    kind: "tool" as const,
    label: "Fixture",
    status: "done" as const,
  });
  const result = await projectSdkJournal(
    chatId,
    [
      {
        type: "user.message",
        id: "root",
        data: { messageId: "member", clientTurnId: "request", content: "Look" },
      },
      { type: "assistant.turn_start", id: "turn", data: { turnId: data.turnId } },
      ...tool("read", input, { success: true, result: { content: "Page text" } }),
      {
        type: "assistant.reasoning",
        id: "before",
        data: { ...data, content: "Before the child." },
      },
      ...tool("nested", { query: "q" }, { success: false, error: { message: "Failed" } }, "child"),
      { type: "assistant.reasoning", id: "after", data: { ...data, content: "After the child." } },
      { type: "assistant.message", id: "answer", data: { ...data, content: "Done." } },
    ].map((event) => ({ event })),
    new Map([
      [
        "answer",
        {
          id: "answer",
          role: "assistant",
          native: true,
          activity: [row("read"), row("nested"), row("unrecorded")],
        },
      ],
    ]),
  );
  const activity = result.messages.at(-1)?.activity;
  assert.equal(result.messages.at(-1)?.reasoning, "Before the child.\nAfter the child.");
  assert.deepEqual(result.messages.at(-1)?.activityOrder, [
    { activityId: "read", reasoningOffset: 0 },
    { activityId: "nested", reasoningOffset: "Before the child.".length },
  ]);
  assert.deepEqual(
    activity?.map(({ details }) => details),
    [toolDetails(input, "Page text"), toolDetails({ query: "q" }, "Failed"), undefined],
  );
  assert.deepEqual(
    activity?.[0]?.details?.facts?.map(({ label, value, format }) => [label, value.length, format]),
    [
      ["url", 21, "link"],
      ["body", 2_000, "code"],
      ["Result", 9, "text"],
    ],
  );
  // The largest possible details still fit the guest frame.
  const flood = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`key${index}`, "\u0001".repeat(9_000)]),
  );
  const largest = toolDetails(flood, "\u0001".repeat(9_000));
  assert.ok(Value.Check(ProtectedActivityDetailsSchema, largest));
  assert.ok(Buffer.byteLength(JSON.stringify(largest)) < 64 * 1024);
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
  assert.deepEqual(sdkJournalTailBoundary(exact, "member-message", "paired"), {
    eventId: "root-event",
    startIndex: 0,
  });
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

test("a Send joins history warmup but retains its own authority", async () => {
  const cache = createSdkJournalProjectionCache();
  const scope = { profileId: "member", chatId: "chat", lifecycleRevision: "lifecycle" };
  const events = () => [
    {
      event: {
        type: "user.message",
        id: "event",
        data: { content: "Hello", clientTurnId: "submitted" },
      },
    },
  ];
  const assertAllowed = () => {};
  const revoked = () => assert.fail("revoked");
  for (const revokeWarmup of [false, true]) {
    const generation = revokeWarmup ? "revoked-warmup" : "valid-warmup";
    const release = Promise.withResolvers<void>();
    let warmupAllowed = true;
    let sendAllowed = true;
    let sendScans = 0;
    const warm = cache.read(
      scope,
      generation,
      () => {
        if (!warmupAllowed) {
          revoked();
        }
      },
      async function* () {
        await release.promise;
        yield* events();
      },
    );
    const send = cache.read(scope, generation, assertAllowed, () => {
      sendScans++;
      return events();
    });
    const otherSend = cache.read(
      scope,
      generation,
      () => {
        if (!sendAllowed) {
          revoked();
        }
      },
      () => assert.fail("The revoked caller cannot start a scan."),
    );
    const denied = assert.rejects(otherSend, /revoked/u);
    assert.equal(sendScans, 0);
    sendAllowed = false;
    warmupAllowed = !revokeWarmup;
    const warmed = revokeWarmup ? assert.rejects(warm, /revoked/u) : warm;
    release.resolve();
    await Promise.all([warmed, denied]);
    assert.equal((await send).messages[0]?.text, "Hello");
    assert.equal(sendScans, revokeWarmup ? 1 : 0);
  }

  const release = Promise.withResolvers<void>();
  const stale = cache.read(scope, "retired", assertAllowed, async function* () {
    await release.promise;
    yield* events();
  });
  cache.clear(scope);
  await cache.read(scope, "replacement", assertAllowed, events);
  release.resolve();
  await stale;
  assert.equal(cache.needsWarmup(scope, "retired"), true);
  assert.equal(cache.needsWarmup(scope, "replacement"), false);
});

test("oversized chat projections do not evict other chats or request repeated warmups", async () => {
  const cache = createSdkJournalProjectionCache();
  const scope = { profileId: "member", chatId: "chat", lifecycleRevision: "lifecycle" };
  const other = { ...scope, profileId: "other" };
  const assertAllowed = () => {};
  const events = (content: string) => [
    { event: { type: "user.message", id: "event", data: { content, clientTurnId: "send" } } },
  ];
  await cache.read(other, "small", assertAllowed, () => events("Keep me"));
  const text = "x".repeat(16 * 1024 * 1024);
  const projection = await cache.read(scope, "large", assertAllowed, () => events(text));
  assert.equal(projection.messages[0]?.text.length, text.length);
  assert.equal(cache.needsWarmup(scope, "large"), false);
  assert.equal(
    (await cache.read(other, "small", assertAllowed, () => assert.fail("Small chat was evicted")))
      .messages[0]?.text,
    "Keep me",
  );
  assert.equal(cache.needsWarmup(scope, "next"), true);
  assert.equal(
    (await cache.read(scope, "large", assertAllowed, () => events("Read on demand"))).messages[0]
      ?.text,
    "Read on demand",
  );
  cache.set(scope, "large", projection);
  assert.equal(cache.needsWarmup(scope, "large"), false);
  cache.clear(other);
  cache.clear(scope);
  assert.equal(cache.needsWarmup(scope, "large"), true);
});
