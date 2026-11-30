import {
  ProtectedAttachmentSchema,
  ProtectedSpecialistTaskSchema,
  ProtectedThinkLevelSchema,
  type ProtectedSpecialistTask,
  type ProtectedSpecialistRetryRequest,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
  OPENCLAW_DELIVERY_MIRROR_MODEL,
} from "../../src/shared/transcript-only-openclaw-assistant.js";
import { ProtectedError } from "./errors.js";

const storedTaskSchema = Type.Object(
  {
    ...ProtectedSpecialistTaskSchema.properties,
    text: Type.String({ maxLength: 20000 }),
    selectedAgentId: ProtectedSpecialistTaskSchema.properties.agentId,
    thinking: Type.Optional(ProtectedThinkLevelSchema),
    contextSize: Type.Optional(Type.Integer({ minimum: 1 })),
    attachments: Type.Array(ProtectedAttachmentSchema),
    images: Type.Array(ProtectedAttachmentSchema),
  },
  { additionalProperties: false },
);
export type StoredSpecialistTask = Static<typeof storedTaskSchema>;

export function assertSpecialistRetryRequestAvailable(
  tasks: readonly StoredSpecialistTask[],
  taskId: string,
  request: ProtectedSpecialistRetryRequest,
) {
  const replay = tasks.find((task) => task.requestId === request.requestId);
  if (replay && replay.taskId === taskId && replay.replacesAttemptId === request.attemptId) {
    throw new ProtectedError(
      409,
      "task_already_admitted",
      "This retry was already admitted. Read its receipt.",
    );
  }
  if (
    replay ||
    tasks.some(
      (task) =>
        task.attemptId === request.requestId ||
        task.taskId === request.requestId ||
        task.parentRunId === request.requestId ||
        task.runId === request.requestId,
    )
  ) {
    throw new ProtectedError(
      409,
      "request_conflict",
      "This request identity already belongs to saved work.",
    );
  }
}

export function readSpecialistTask(
  message: Record<string, unknown>,
): StoredSpecialistTask | undefined {
  return message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
    message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    message.model === OPENCLAW_DELIVERY_MIRROR_MODEL &&
    Value.Check(storedTaskSchema, message.protectedSpecialistTask)
    ? message.protectedSpecialistTask
    : undefined;
}

export function presentSpecialistTask(task: StoredSpecialistTask): ProtectedSpecialistTask {
  return {
    taskId: task.taskId,
    attemptId: task.attemptId,
    parentRunId: task.parentRunId,
    agentId: task.agentId,
    provider: task.provider,
    model: task.model,
    ...(task.account ? { account: task.account } : {}),
    ...(task.accountGrantId ? { accountGrantId: task.accountGrantId } : {}),
    state: task.state,
    ...(task.runId ? { runId: task.runId } : {}),
    ...(task.requestId ? { requestId: task.requestId } : {}),
    ...(task.replacesAttemptId ? { replacesAttemptId: task.replacesAttemptId } : {}),
  };
}

export function collectSpecialistTasks(events: readonly unknown[]): StoredSpecialistTask[] {
  const tasks = new Map<string, StoredSpecialistTask>();
  const results = new Map<string, "complete" | "failed">();
  for (const event of events) {
    if (!isRecord(event) || !isRecord(event.message)) {
      continue;
    }
    const task = readSpecialistTask(event.message);
    if (task) {
      tasks.set(task.attemptId, task);
    }
    const message = event.message;
    if (
      message.api === OPENCLAW_TRANSCRIPT_ARTIFACT_API &&
      message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
      message.model === "protected-child" &&
      typeof message.protectedChildRunId === "string"
    ) {
      results.set(
        message.protectedChildRunId,
        message.protectedChildStatus === "failed" ? "failed" : "complete",
      );
    }
  }
  // A result committed before a lost settlement response is still a completed task.
  for (const task of tasks.values()) {
    if (task.runId) {
      task.state = results.get(task.runId) ?? task.state;
    }
  }
  return [...tasks.values()];
}
