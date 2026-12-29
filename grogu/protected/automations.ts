import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import {
  isValidProtectedAutomationPacing,
  isValidProtectedAutomationQuietHours,
  protectedAutomationIntradayLimits,
  PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT,
  ProtectedAutomationDraftSchema,
  type ProtectedAgentCatalogDto,
  type ProtectedAutomationCatalog,
  type ProtectedAutomationDraft,
  type ProtectedAutomationDraftValidation,
  type ProtectedAutomationPatchRequest,
  type ProtectedAutomationRecord,
  type ProtectedModel,
} from "../../packages/gateway-protocol/src/protected.js";
import { MAX_DATE_TIMESTAMP_MS } from "../../packages/gateway-protocol/src/schema/cron-shared.js";
import { computeNextRunAtMs } from "../../src/cron/schedule.js";
import { resolveTimezone } from "../../src/infra/format-time/format-datetime.js";
import { defaultAutomationTimeZone } from "./automations-chat/contract.js";

export type AutomationValidationCatalog = ProtectedAutomationCatalog & {
  schedule: { intraday?: typeof protectedAutomationIntradayLimits };
};

const limits = {
  definitionBytes: 32_768,
  nameCodeUnits: 80,
  instructionsBytes: 16_384,
  whenToNotifyBytes: 4_096,
  doneWhenCodeUnits: 2_000,
} as const;

function capabilities(persistenceAvailable: boolean) {
  return {
    catalog: true,
    draftValidation: true,
    list: persistenceAvailable,
    create: persistenceAvailable,
    scheduleControl: false,
    run: false,
    sharing: false,
    notifications: false,
  } as const;
}
const cronCatalog: NonNullable<ProtectedAutomationCatalog["schedule"]["cron"]> = {
  format: "5-field",
  repeats: ["daily", "weekdays", "saturday"],
  timeZones: [defaultAutomationTimeZone],
  timePrecision: "minute",
  staggerMs: 0,
  daylightSaving: {
    nonexistentLocalTime: "skip",
    repeatedLocalTime: "first",
  },
};

const howToCheckTooLong = "How to check exceeds the character limit.";
const tooLongMessages: Record<string, string> = {
  name: "The name exceeds the character limit.",
  instructions: "Instructions exceed the byte limit.",
  howToCheck: howToCheckTooLong,
  whenToNotify: "The notification rule exceeds the byte limit.",
  doneWhen: "The completion rule exceeds the character limit.",
};
const diagnosticFields = new Set([
  ...Object.keys(ProtectedAutomationDraftSchema.properties),
  "draft",
  "patch",
  "model.provider",
  "model.id",
  "model.accountGrantId",
  "fallbackModel.provider",
  "fallbackModel.id",
  "fallbackModel.accountGrantId",
  "fallbackModel.thinking",
  "fallbackModel.contextSize",
  "schedule.kind",
  "schedule.everyMs",
  "schedule.expr",
  "schedule.tz",
  "pacing.minMs",
  "pacing.maxMs",
]);
export const automationValidationCodes = [
  "catalog_unavailable",
  "invalid_value",
  "too_large",
  "too_long",
  "unsupported_agent",
  "unsupported_context_size",
  "unsupported_model",
  "unsupported_schedule",
  "unsupported_thinking",
] as const;

export function projectAutomationValidationField(issue: unknown) {
  if (!isRecord(issue) || typeof issue.field !== "string" || !diagnosticFields.has(issue.field)) {
    return undefined;
  }
  const code = automationValidationCodes.find((candidate) => candidate === issue.code);
  return code ? { field: issue.field, code } : undefined;
}

export function projectAutomationValidationFields(value: unknown) {
  return Array.isArray(value)
    ? value
        .slice(0, 16)
        .map(projectAutomationValidationField)
        .filter((issue) => issue !== undefined)
    : [];
}

function isProtectedAutomationDraft(value: unknown): value is ProtectedAutomationDraft {
  return Value.Check(ProtectedAutomationDraftSchema, value);
}

/** Automations always run as Grogu; legacy records keep their stored agent ID but run as Grogu. */
export const protectedAutomationAgentId = "grogu";
export const defaultNewAutomationContextAccess = "member";

/** The automation catalog offers only the agent that automations run as. */
export function protectedAutomationAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => agent.id === protectedAutomationAgentId);
}

function error(field: string, code: (typeof automationValidationCodes)[number], message: string) {
  return { field, code, message };
}

function schemaErrors(value: unknown) {
  const errorsByField = new Map<string, { field: string; code: string; message: string }>();
  for (const validationError of Value.Errors(ProtectedAutomationDraftSchema, value)) {
    const field = validationError.instancePath.split("/").filter(Boolean).join(".");
    const key = field || "draft";
    const tooLongMessage =
      validationError.keyword === "maxLength" ? tooLongMessages[key] : undefined;
    const issue = tooLongMessage
      ? error(key, "too_long", tooLongMessage)
      : error(key, "invalid_value", "Enter a valid value.");
    const previous = errorsByField.get(key);
    if (!previous || (previous.code !== "too_long" && issue.code === "too_long")) {
      errorsByField.set(key, issue);
    }
  }
  return [...errorsByField.values()];
}

export function createProtectedAutomationCatalog(input: {
  agents: ProtectedAgentCatalogDto;
  models: readonly ProtectedModel[];
  calendarDraftValidationAvailable?: boolean;
  persistenceAvailable?: boolean;
  personalModelsAvailable?: boolean;
}): ProtectedAutomationCatalog | undefined {
  const sparky = input.models.find((model) => model.provider === "sparky");
  if (
    !sparky?.thinking ||
    sparky.thinking.levels.length === 0 ||
    !sparky.thinking.levels.includes(sparky.thinking.default)
  ) {
    return undefined;
  }
  return {
    capabilities: {
      automations: {
        ...capabilities(input.persistenceAvailable ?? true),
        contextAccess: true,
        ...(input.personalModelsAvailable ? { models: true } : {}),
      },
    },
    defaultAgentId: protectedAutomationAgentId,
    agents: protectedAutomationAgents(input.agents.agents),
    models: input.personalModelsAvailable
      ? input.models.filter(
          (model) => model.provider === "sparky" || model.provider === "github-copilot",
        )
      : [sparky],
    schedule: {
      kinds: input.calendarDraftValidationAvailable ? ["every", "cron"] : ["every"],
      everyMs: { minimum: 1, maximum: MAX_DATE_TIMESTAMP_MS },
      ...(input.calendarDraftValidationAvailable ? { cron: cronCatalog } : {}),
    },
    limits,
  };
}

export function validateProtectedAutomationDraft(
  input: unknown,
  catalog: AutomationValidationCatalog,
  retainedAgent?: Pick<ProtectedAgentCatalogDto["agents"][number], "id">,
  options?: {
    intraday?: boolean;
    newDefinition?: true;
    retained?: { primaryModel: boolean; fallbackModel: boolean; schedule: boolean };
  },
): ProtectedAutomationDraftValidation {
  if (!catalog.models[0]?.thinking) {
    return {
      valid: false,
      errors: [error("model", "catalog_unavailable", "The Sparky catalog is unavailable.")],
    };
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      valid: false,
      errors: [error("draft", "invalid_value", "Enter a valid draft.")],
    };
  }

  const candidate: Record<string, unknown> = { ...input };
  if (candidate.agentId === undefined) {
    candidate.agentId = protectedAutomationAgentId;
  }
  if (
    typeof candidate.doneWhen === "string" &&
    candidate.doneWhen.trim() === "" &&
    candidate.doneWhen.length <= limits.doneWhenCodeUnits
  ) {
    delete candidate.doneWhen;
  }

  const errors = schemaErrors(candidate);
  if (
    typeof candidate.name === "string" &&
    candidate.name.length > limits.nameCodeUnits &&
    !errors.some((entry) => entry.field === "name")
  ) {
    errors.push(error("name", "too_long", "The name exceeds the character limit."));
  }
  if (
    typeof candidate.doneWhen === "string" &&
    candidate.doneWhen.length > limits.doneWhenCodeUnits &&
    !errors.some((entry) => entry.field === "doneWhen")
  ) {
    errors.push(error("doneWhen", "too_long", "The completion rule exceeds the character limit."));
  }
  if (
    typeof candidate.howToCheck === "string" &&
    candidate.howToCheck.length > PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT &&
    !errors.some((entry) => entry.field === "howToCheck")
  ) {
    errors.push(error("howToCheck", "too_long", howToCheckTooLong));
  }
  if (
    typeof candidate.howToCheck === "string" &&
    !candidate.howToCheck.isWellFormed() &&
    !errors.some((entry) => entry.field === "howToCheck")
  ) {
    errors.push(error("howToCheck", "invalid_value", "Enter well-formed text for How to check."));
  }
  if (errors.length > 0) {
    return { valid: false, errors };
  }
  if (
    typeof candidate.instructions === "string" &&
    Buffer.byteLength(candidate.instructions, "utf8") > limits.instructionsBytes
  ) {
    errors.push(error("instructions", "too_long", "Instructions exceed the byte limit."));
  }
  if (
    typeof candidate.whenToNotify === "string" &&
    Buffer.byteLength(candidate.whenToNotify, "utf8") > limits.whenToNotifyBytes
  ) {
    errors.push(error("whenToNotify", "too_long", "The notification rule exceeds the byte limit."));
  }

  const draft = isProtectedAutomationDraft(candidate) ? candidate : undefined;
  const model =
    draft &&
    catalog.models.find(
      (catalogModel) =>
        catalogModel.provider === draft.model.provider &&
        catalogModel.id === draft.model.id &&
        catalogModel.accountGrantId === draft.model.accountGrantId,
    );
  if (draft) {
    if (
      !catalog.agents.some((agent) => agent.id === draft.agentId) &&
      retainedAgent?.id !== draft.agentId
    ) {
      errors.push(
        error(
          "agentId",
          "unsupported_agent",
          `Automations always run as Grogu. Use agentId "${protectedAutomationAgentId}" or omit it.`,
        ),
      );
    }
    if (!model && !options?.retained?.primaryModel) {
      errors.push(error("model", "unsupported_model", "Choose a model available to your account."));
    }
    if (
      !options?.retained?.primaryModel &&
      draft.thinking &&
      model &&
      !model.thinking?.levels.includes(draft.thinking)
    ) {
      errors.push(error("thinking", "unsupported_thinking", "Choose a supported reasoning level."));
    }
    if (
      draft.contextSize !== undefined &&
      !options?.retained?.primaryModel &&
      model &&
      !model.contextSizes?.options.includes(draft.contextSize)
    ) {
      errors.push(
        error("contextSize", "unsupported_context_size", "Choose a supported context size."),
      );
    }
    const selection = draft.fallbackModel;
    if (selection) {
      const fallback = catalog.models.find(
        (catalogModel) =>
          catalogModel.provider === selection.provider &&
          catalogModel.id === selection.id &&
          catalogModel.accountGrantId === selection.accountGrantId,
      );
      if (selection.provider === draft.model.provider && selection.id === draft.model.id) {
        errors.push(error("fallbackModel", "invalid_value", "Choose a different fallback model."));
      } else if (!options?.retained?.fallbackModel && !catalog.capabilities.automations.models) {
        errors.push(
          error(
            "fallbackModel",
            "unsupported_model",
            "Update Alcove before configuring a fallback model.",
          ),
        );
      } else if (!options?.retained?.fallbackModel && !fallback) {
        errors.push(
          error(
            "fallbackModel",
            "unsupported_model",
            "Choose a fallback model available to your account.",
          ),
        );
      } else if (!options?.retained?.fallbackModel && fallback) {
        if (
          selection.thinking !== undefined &&
          !fallback.thinking?.levels.includes(selection.thinking)
        ) {
          errors.push(
            error(
              "fallbackModel.thinking",
              "unsupported_thinking",
              "Choose a supported fallback reasoning level.",
            ),
          );
        }
        if (
          selection.contextSize !== undefined &&
          !fallback.contextSizes?.options.includes(selection.contextSize)
        ) {
          errors.push(
            error(
              "fallbackModel.contextSize",
              "unsupported_context_size",
              "Choose a supported fallback context size.",
            ),
          );
        }
      }
    }
  }
  const schedule =
    draft &&
    !options?.retained?.schedule &&
    resolveSchedule(
      draft.schedule,
      catalog,
      options?.intraday === true || catalog.schedule.intraday !== undefined,
    );
  if (schedule && "error" in schedule) {
    errors.push(schedule.error);
  }
  const resolvedDraft = draft
    ? {
        ...draft,
        ...(options?.newDefinition && {
          contextAccess: draft.contextAccess ?? defaultNewAutomationContextAccess,
        }),
        schedule: schedule && "schedule" in schedule ? schedule.schedule : draft.schedule,
        thinking:
          draft.thinking ??
          (options?.retained?.primaryModel ? undefined : model?.thinking?.default),
      }
    : undefined;
  if (resolvedDraft) {
    if (resolvedDraft.pacing) {
      if (!catalog.schedule.pacing) {
        errors.push(
          error("pacing", "unsupported_schedule", "Model-chosen checks are unavailable."),
        );
      } else if (!isValidProtectedAutomationPacing(resolvedDraft.schedule, resolvedDraft.pacing)) {
        errors.push(
          error(
            "pacing",
            "invalid_value",
            "Choose an interval fallback between the minimum and maximum delays.",
          ),
        );
      }
    }
    if (
      resolvedDraft.quietHours &&
      !isValidProtectedAutomationQuietHours(resolvedDraft.quietHours)
    ) {
      errors.push(
        error(
          "quietHours",
          "invalid_value",
          "Choose different start and end times in a valid time zone.",
        ),
      );
    }
  }
  if (resolvedDraft) {
    const { howToCheck: _howToCheck, ...definition } = resolvedDraft;
    if (Buffer.byteLength(JSON.stringify(definition), "utf8") > limits.definitionBytes) {
      errors.push(error("draft", "too_large", "The draft exceeds the size limit."));
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  if (!resolvedDraft) {
    return {
      valid: false,
      errors: [error("draft", "invalid_value", "Enter a valid draft.")],
    };
  }

  return {
    valid: true,
    draft: resolvedDraft,
  };
}

export function applyProtectedAutomationPatch(
  current: Omit<ProtectedAutomationRecord, "nextCheckAt">,
  patch: ProtectedAutomationPatchRequest,
): Record<string, unknown> {
  const definition: Record<string, unknown> = { ...current };
  delete definition.id;
  delete definition.version;
  delete definition.enabled;
  delete definition.state;
  delete definition.nextCheckAt;
  delete definition.nextCheckReason;
  delete definition.howToCheckUpdated;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "enabled") {
      continue;
    }
    if (value === null) {
      delete definition[key];
    } else {
      definition[key] = value;
    }
  }
  return definition;
}

const calendarCronPattern = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|6)$/u;
const standardCronPattern = /^[\dA-Za-z*,/-]+(?: [\dA-Za-z*,/-]+){4}$/u;
const intradayMinutesPattern = /^(\d{1,2}(?:,\d{1,2})*) \* \* \* \*$/u;
const intradayStepPattern = /^\*\/(\d{1,2}) (\*|(\d{1,2})-(\d{1,2})) \* \* \*$/u;

function canonicalIntradayCron(expr: string): string | undefined {
  const { minuteList, step: steps, hourRange } = protectedAutomationIntradayLimits;
  const rawMinutes = intradayMinutesPattern.exec(expr)?.[1];
  if (rawMinutes !== undefined) {
    const minutes = rawMinutes
      .split(",")
      .map(Number)
      .toSorted((a, b) => a - b);
    if (
      minutes.some((minute, index) => minute > minuteList.maximum || minute === minutes[index - 1])
    ) {
      return undefined;
    }
    return `${minutes.join(",")} * * * *`;
  }
  const stepMatch = intradayStepPattern.exec(expr);
  if (!stepMatch) {
    return undefined;
  }
  const [, rawStep, hours, rawStart, rawEnd] = stepMatch;
  const step = Number(rawStep);
  if (step < steps.minimum || step > steps.maximum) {
    return undefined;
  }
  if (hours === "*") {
    return `*/${step} * * * *`;
  }
  const start = Number(rawStart);
  const end = Number(rawEnd);
  return start < end && end <= hourRange.maximum ? `*/${step} ${start}-${end} * * *` : undefined;
}

function resolveSchedule(
  schedule: ProtectedAutomationDraft["schedule"],
  catalog: ProtectedAutomationCatalog,
  intraday: boolean,
): { schedule: ProtectedAutomationDraft["schedule"] } | { error: ReturnType<typeof error> } {
  if (schedule.kind === "every") {
    const every = catalog.schedule.everyMs;
    if (!catalog.schedule.kinds.includes("every") || !every) {
      return { error: error("schedule", "unsupported_schedule", "Choose a supported schedule.") };
    }
    return schedule.everyMs >= every.minimum && schedule.everyMs <= every.maximum
      ? { schedule }
      : {
          error: error("schedule.everyMs", "unsupported_schedule", "Choose a supported interval."),
        };
  }

  const cron = catalog.schedule.cron;
  if (!catalog.schedule.kinds.includes("cron") || !cron) {
    return { error: error("schedule", "unsupported_schedule", "Choose a supported schedule.") };
  }
  const match = calendarCronPattern.exec(schedule.expr);
  let expr: string | undefined;
  if (match) {
    const minute = Number(match[1]);
    const hour = Number(match[2]);
    if (minute > 59 || hour > 23) {
      return { error: error("schedule.expr", "invalid_value", "Enter a valid local time.") };
    }
    // Older clients require fixed times without leading zeros.
    expr = `${minute} ${hour} * * ${match[3]}`;
  } else if (intraday) {
    expr = canonicalIntradayCron(schedule.expr);
  }
  // Intl also accepts numeric offsets. Schedules use named zones.
  if (!/^[A-Za-z]/u.test(schedule.tz) || !resolveTimezone(schedule.tz)) {
    return {
      error: error(
        "schedule.tz",
        "unsupported_schedule",
        "Use a supported IANA time zone such as Europe/Paris or UTC.",
      ),
    };
  }
  if (expr === undefined) {
    expr = schedule.expr.trim().replace(/\s+/gu, " ");
    const invalidCron = {
      error: error(
        "schedule.expr",
        "invalid_value",
        "Enter five valid cron fields with a future check.",
      ),
    };
    if (!standardCronPattern.test(expr)) {
      return invalidCron;
    }
    try {
      if (computeNextRunAtMs({ ...schedule, expr }, Date.now()) === undefined) {
        return invalidCron;
      }
    } catch {
      return invalidCron;
    }
  }
  return { schedule: { ...schedule, expr } };
}
