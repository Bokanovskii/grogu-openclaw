import { Type } from "typebox";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { requesterProfileSchema } from "../schema/typebox.js";
import { describeSessionsSendTool } from "../tool-description-presets.js";
import {
  PlacedSessionsSendSchema,
  PLACED_SESSIONS_SEND_DESCRIPTION,
} from "./sessions-placement-tool-contract.js";

export const SessionsSendToolSchema = Type.Object({
  user: requesterProfileSchema(),
  sessionKey: Type.Optional(Type.String()),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  message: Type.String(),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 0 })),
  watch: Type.Optional(Type.Boolean()),
  mode: Type.Optional(
    Type.Union([
      Type.Literal("notify"),
      Type.Literal("steer"),
      Type.Literal("followup"),
      Type.Literal("resume"),
    ]),
  ),
});

export const SessionsSendResultPostProperties = {
  mode: Type.Optional(
    Type.Union([
      Type.Literal("notify"),
      Type.Literal("steer"),
      Type.Literal("followup"),
      Type.Literal("resume"),
      Type.Literal("post"),
    ]),
  ),
  operationId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 128,
      description: "Optional for post. If omitted, the host uses the tool call ID.",
    }),
  ),
  topicIds: Type.Optional(
    Type.Array(Type.String({ pattern: "\\S", maxLength: 96 }), {
      minItems: 1,
      maxItems: 1,
      description: "One topic ID per post.",
    }),
  ),
};

export function createSessionsSendToolContract(placed: boolean, canPostResult: boolean) {
  const baseSchema = placed ? PlacedSessionsSendSchema : SessionsSendToolSchema;
  return {
    description:
      (placed ? PLACED_SESSIONS_SEND_DESCRIPTION : describeSessionsSendTool()) +
      (canPostResult
        ? ' For mode=post, set sessionKey to "main" for Main or to the exact host-authorized linked-chat reference. Posting stages a result without starting a model turn or steering a reply. Omit operationId to use the tool call ID. pending-source-commit is not a saved-message receipt. The host delivers after your actual response commits.'
        : ""),
    parameters: canPostResult
      ? Type.Object(
          {
            ...baseSchema.properties,
            ...SessionsSendResultPostProperties,
            sessionKey: Type.Optional(
              Type.String({
                description:
                  'Required for mode=post. Use "main" for Main or the exact permitted linked-chat reference.',
              }),
            ),
          },
          {
            if: Type.Object({ mode: Type.Literal("post") }),
            // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema conditional keyword.
            then: Type.Object({ sessionKey: Type.String({ pattern: "\\S", maxLength: 512 }) }),
          },
        )
      : baseSchema,
  };
}

const SessionsSendDeliverySchema = Type.Object(
  {
    status: Type.Union([Type.Literal("pending"), Type.Literal("skipped")]),
  },
  { additionalProperties: false },
);

export const SessionsSendOutputSchema = Type.Union([
  Type.Object(
    {
      status: Type.Literal("staged"),
      state: Type.Literal("pending-source-commit"),
      operationId: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("accepted"),
      mode: Type.Literal("resume"),
      runId: Type.String(),
      taskRunId: Type.String(),
      sessionKey: Type.String(),
      completion: Type.Literal("task"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("queued"),
      sessionKey: Type.String(),
      notificationId: Type.String(),
      durability: Type.Literal("process"),
      runStarted: Type.Literal(false),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Union([Type.Literal("error"), Type.Literal("forbidden")]),
      error: Type.String(),
      sessionKey: Type.Optional(Type.String()),
      sentBeforeError: Type.Optional(Type.Literal(true)),
      watched: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("accepted"),
      sessionKey: Type.String(),
      targetDisposition: Type.Union([Type.Literal("queued"), Type.Literal("steered")]),
      delivery: SessionsSendDeliverySchema,
      watched: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("timeout"),
      error: Type.String(),
      sentBeforeError: Type.Literal(true),
      sessionKey: Type.String(),
      delivery: Type.Optional(SessionsSendDeliverySchema),
      watched: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("no_reply"),
      sessionKey: Type.String(),
      message: Type.String(),
      watched: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("ok"),
      sessionKey: Type.String(),
      delivery: SessionsSendDeliverySchema,
      reply: Type.String(),
      watched: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
]);
