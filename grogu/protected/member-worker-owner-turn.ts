import { setTimeout as pause } from "node:timers/promises";
import { Type, type Static, type TObject, type TProperties } from "typebox";
import { Value } from "typebox/value";
import { ProtectedError, providerTimeout } from "./errors.js";
import {
  MEMBER_WORKER_CHUNK_BYTES as chunkBytes,
  MEMBER_WORKER_TEXT_BYTES as textBytes,
  MemberWorkerFailure,
  decodeMemberWorkerChunk,
  ownerWorkerToolLimit,
  readFields,
  statusFields,
  type WorkspaceRequest,
} from "./member-worker-contract.js";

type OwnerCommand = <T extends TProperties>(
  operation: WorkspaceRequest,
  fields: T,
  assertReleaseCurrent?: () => void,
) => Promise<Static<TObject<T>>>;

const requestBytes = 96 * 1024;
const inferenceFields = {
  pending: Type.Optional(Type.Literal(true)),
  data: Type.Optional(Type.String()),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: requestBytes - 1 })),
  totalBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: requestBytes })),
};
const acceptFields = { accepted: Type.Literal(true) };
const tokens = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const eventSchema = Type.Union([
  Type.Object(
    { type: Type.Literal("delta"), text: Type.String({ minLength: 1 }) },
    {
      additionalProperties: false,
    },
  ),
  Type.Object(
    {
      type: Type.Literal("usage"),
      inputTokens: tokens,
      outputTokens: tokens,
      cacheReadTokens: tokens,
      cacheWriteTokens: tokens,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("complete"), text: Type.String({ minLength: 1 }) },
    {
      additionalProperties: false,
    },
  ),
  Type.Object({ type: Type.Literal("timeout") }, { additionalProperties: false }),
]);
type OwnerEvent = Static<typeof eventSchema>;
type OwnerTerminal = Extract<OwnerEvent, { type: "complete" | "timeout" }>;
type InferenceAction = Extract<WorkspaceRequest, { op: "owner.inference" }>["action"];
type OwnerInferenceStream = AsyncGenerator<Uint8Array, "continue" | void>;

export async function exchangeOwnerWorkerTurn(options: {
  command: OwnerCommand;
  jobId: string;
  model: string;
  prompt: string;
  webSearch?: true;
  skillsRead?: true;
  scriptTools?: Extract<WorkspaceRequest, { op: "owner.start" }>["scriptTools"];
  automationTools?: Extract<WorkspaceRequest, { op: "owner.start" }>["automationTools"];
  signal: AbortSignal;
  infer: ((request: Uint8Array, signal: AbortSignal) => OwnerInferenceStream) & {
    assertReleasedConnectorsCurrent?: () => void;
  };
  onEvent: (event: Exclude<OwnerEvent, OwnerTerminal>) => void | Promise<void>;
}) {
  const { command, jobId, model, prompt, signal, infer, onEvent } = options;
  const maxContinuations = Math.max(7, 2 * ownerWorkerToolLimit(options.automationTools));
  const abort = new AbortController();
  const lifetime = AbortSignal.any([signal, abort.signal]);
  const inference = <T extends TProperties>(action: InferenceAction, fields: T) =>
    command(
      { op: "owner.inference", jobId, action },
      fields,
      action.phase === "data" ? infer.assertReleasedConnectorsCurrent : undefined,
    );

  await command(
    {
      op: "owner.start",
      jobId,
      model,
      prompt,
      ...(options.webSearch && { webSearch: true }),
      ...(options.skillsRead && { skillsRead: true }),
      ...(options.scriptTools && { scriptTools: options.scriptTools }),
      ...(options.automationTools && { automationTools: options.automationTools }),
    },
    acceptFields,
  );
  const readInferenceRequest = async () => {
    const parts: Buffer[] = [];
    let offset = 0;
    let total: number | undefined;
    while (total === undefined || offset < total) {
      lifetime.throwIfAborted();
      const read = await inference({ phase: "poll" }, inferenceFields);
      if (read.pending) {
        if (
          offset > 0 ||
          read.data !== undefined ||
          read.offset !== undefined ||
          read.totalBytes !== undefined
        ) {
          throw new MemberWorkerFailure("invalid-request");
        }
        await pause(25, undefined, { signal: lifetime });
        continue;
      }
      if (
        read.offset !== offset ||
        read.totalBytes === undefined ||
        read.data === undefined ||
        (total !== undefined && read.totalBytes !== total)
      ) {
        throw new MemberWorkerFailure("invalid-request");
      }
      total = read.totalBytes;
      const bytes = decodeMemberWorkerChunk(read.data, chunkBytes);
      if (!bytes.length || offset + bytes.length > total) {
        throw new MemberWorkerFailure("invalid-request");
      }
      offset += bytes.length;
      parts.push(bytes);
    }
    return Buffer.concat(parts, offset);
  };
  let inferenceFinished = false;
  const pump = async () => {
    for (let round = 0; ; round++) {
      lifetime.throwIfAborted();
      const request = await readInferenceRequest();
      const response = infer(request, lifetime);
      let dispatchedResponse = false;
      try {
        for (;;) {
          lifetime.throwIfAborted();
          const next = await response.next();
          if (next.done) {
            if (!dispatchedResponse) {
              throw new ProtectedError(
                502,
                "provider_unavailable",
                "The model provider returned no output.",
              );
            }
            if (next.value === "continue" && round >= maxContinuations) {
              throw new ProtectedError(
                502,
                "provider_unavailable",
                "The model exceeded its tool round limit.",
              );
            }
            lifetime.throwIfAborted();
            await inference(
              { phase: next.value === "continue" ? "continue" : "finish" },
              acceptFields,
            );
            if (next.value !== "continue") {
              inferenceFinished = true;
              return;
            }
            break;
          }
          if (!dispatchedResponse) {
            await inference({ phase: "status", status: 200 }, acceptFields);
            dispatchedResponse = true;
          }
          const bytes = next.value;
          for (let at = 0; at < bytes.length; at += chunkBytes) {
            lifetime.throwIfAborted();
            await inference(
              {
                phase: "data",
                data: Buffer.from(bytes.subarray(at, at + chunkBytes)).toString("base64"),
              },
              acceptFields,
            );
          }
        }
      } finally {
        await response.return(undefined);
      }
    }
  };
  const readOutput = async () => {
    let offset = 0;
    let pending = "";
    let result: OwnerTerminal | undefined;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      lifetime.throwIfAborted();
      const read = await command(
        { op: "workspace.output", jobId, offset, limit: chunkBytes },
        readFields,
      );
      const bytes = decodeMemberWorkerChunk(read.data, chunkBytes);
      offset += bytes.length;
      if (
        offset > textBytes ||
        offset > read.totalBytes ||
        (read.eof && offset !== read.totalBytes)
      ) {
        throw new MemberWorkerFailure("invalid-request");
      }
      pending += decoder.decode(bytes, { stream: !read.eof });
      while (pending.includes("\n")) {
        const end = pending.indexOf("\n");
        let event: unknown;
        try {
          event = JSON.parse(pending.slice(0, end));
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            throw error;
          }
          throw new MemberWorkerFailure("execution-failed");
        }
        pending = pending.slice(end + 1);
        if (result !== undefined || !Value.Check(eventSchema, event)) {
          throw new MemberWorkerFailure("invalid-request");
        }
        if (event.type === "complete" || event.type === "timeout") {
          result = event;
        } else {
          await onEvent(event);
        }
      }
      if (read.eof) {
        const status = await command({ op: "workspace.status", jobId }, statusFields);
        if (
          pending ||
          result === undefined ||
          !status.executionSettled ||
          status.exitCode !== 0 ||
          status.state !== "exited" ||
          status.textBytes !== offset ||
          status.textTruncated
        ) {
          throw new MemberWorkerFailure("execution-failed");
        }
        lifetime.throwIfAborted();
        if (result.type === "timeout") {
          throw providerTimeout();
        }
        return result.text;
      }
      if (!bytes.length) {
        if (inferenceFinished) {
          // Failed cleanup can leave the worker terminal without an output EOF.
          const status = await command({ op: "workspace.status", jobId }, statusFields);
          if (
            status.state === "failed" ||
            status.state === "cancelled" ||
            (status.state === "exited" && status.exitCode !== 0)
          ) {
            throw new MemberWorkerFailure("execution-failed");
          }
        }
        await pause(25, undefined, { signal: lifetime });
      }
    }
  };
  const tasks = [pump(), readOutput()] as const;
  try {
    const [, text] = await Promise.all(tasks);
    lifetime.throwIfAborted();
    return text;
  } finally {
    abort.abort();
    await Promise.allSettled(tasks);
  }
}
