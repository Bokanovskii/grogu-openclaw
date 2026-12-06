import { toUSVString } from "node:util";
import { ProtectedCalendarEventListFields } from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import { Memory } from "typebox/system";
import { Value } from "typebox/value";
import {
  createTimeZoneDayKeyFormatter,
  resolveTimezone,
} from "../../src/infra/format-time/format-datetime.js";
import { isPlainObject } from "../../src/infra/plain-object.js";
import type { PersonalMcpReadTool } from "./personal-mcp.js";

const secondsPerDay = 86_400;
const maxWindowSeconds = 31 * secondsPerDay;
const nativeReferenceSeconds = Date.UTC(2001, 0, 1) / 1000;
export const appleCalendarEventListTool = "calendar_list_events";
export const scheduledAppleCalendarProviderMode = "apple-calendar-scheduled-v1";
export const scheduledAppleCalendarEventListTool = "calendar_list_scheduled_events_v1";
export const appleCalendarReadModeEnv = "GROGU_CALENDAR_READ_MODE";
/** CalendarMCP's sole launch argument for reads across every event calendar. */
export const appleCalendarAllCalendarsArgument = "--all-calendars";
const privateTextBytes = 1024;
const unsafePrivateText =
  /[\p{Cc}\p{Bidi_Control}]|\/\/|(?:www\.|\b(?:https?|ftp|mailto|file|data|tel):)|[^\s@]+@[^\s@]+/iu;
const urlLikeText =
  /\b[a-z][a-z0-9+.-]*:[^\s]|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,63}(?=$|[\s/:?#),;])/iu;

function nativeInstantSeconds(text: string): number {
  const date = text.slice(0, 10);
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  if (year === 0 || (date >= "1582-10-05" && date < "1582-10-15")) {
    return Number.NaN;
  }
  const unixMs = Date.parse(text);
  const midnight = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(unixMs) || !Number.isFinite(midnight.getTime())) {
    return Number.NaN;
  }
  // Foundation uses Julian dates before the Gregorian cutover in 1582.
  const julian = date < "1582-10-05";
  const julianLeapDay = julian && date.slice(5) === "02-29" && year % 100 === 0 && year % 400 !== 0;
  if (!julianLeapDay && !midnight.toISOString().startsWith(date)) {
    return Number.NaN;
  }
  const completedYear = month <= 2 ? year - 1 : year;
  const correctionDays = julian
    ? Math.floor(completedYear / 100) - Math.floor(completedYear / 400) - 2 - Number(julianLeapDay)
    : 0;
  return (unixMs + correctionDays * secondsPerDay * 1000) / 1000 - nativeReferenceSeconds;
}

type CalendarEvent = { title: string; start: string; end: string } & (
  | { isAllDay: false }
  | { isAllDay: true; startDate: string; endDateExclusive: string; timeZone: string }
);

type CalendarEventOperation = { calendarId?: string; start: string; end: string; limit: number };

export function projectAppleCalendarEvents(
  text: string,
  operation: CalendarEventOperation,
  selectedIds: readonly string[],
): string {
  return JSON.stringify(validateAppleCalendarEvents(text, operation, selectedIds));
}

type ScheduledCalendarFields = {
  location?: string;
  calendarName?: string;
  attendeeCount?: number;
};

export type ScheduledCalendarEvents = Readonly<{
  events: readonly Readonly<
    Pick<CalendarEvent, "title" | "start" | "end" | "isAllDay"> & ScheduledCalendarFields
  >[];
  truncated: boolean;
}>;

export function projectScheduledCalendarEvents(
  text: string,
  operation: Parameters<typeof projectAppleCalendarEvents>[1],
  selectedIds: readonly string[],
  mode?: typeof scheduledAppleCalendarProviderMode,
): ScheduledCalendarEvents {
  const withFields = mode === scheduledAppleCalendarProviderMode;
  const { events, truncated } = validateAppleCalendarEvents(
    text,
    operation,
    selectedIds,
    withFields,
  );
  return Object.freeze({
    events: Object.freeze(
      events.map(({ title, start, end, isAllDay, location, calendarName, attendeeCount }) => {
        if (
          Buffer.byteLength(title) > privateTextBytes ||
          unsafePrivateText.test(title) ||
          (withFields && urlLikeText.test(title))
        ) {
          throw new Error("The personal connection returned an invalid Calendar title.");
        }
        return Object.freeze({
          title,
          start,
          end,
          isAllDay,
          ...(location !== undefined && { location }),
          ...(calendarName !== undefined && { calendarName }),
          ...(attendeeCount !== undefined && { attendeeCount }),
        });
      }),
    ),
    truncated,
  });
}

function validateScheduledFields(event: Record<string, unknown>): ScheduledCalendarFields {
  const fields: ScheduledCalendarFields = {};
  const invalid = () =>
    new Error("The personal connection returned invalid scheduled Calendar fields.");
  for (const key of ["location", "calendarName"] as const) {
    if (!Object.hasOwn(event, key)) {
      continue;
    }
    const text = event[key];
    if (
      typeof text !== "string" ||
      toUSVString(text) !== text ||
      Buffer.byteLength(text) > privateTextBytes ||
      unsafePrivateText.test(text) ||
      urlLikeText.test(text)
    ) {
      throw invalid();
    }
    fields[key] = text;
  }
  if (Object.hasOwn(event, "attendeeCount")) {
    const { attendeeCount } = event;
    if (
      typeof attendeeCount !== "number" ||
      !Number.isSafeInteger(attendeeCount) ||
      attendeeCount < 0
    ) {
      throw invalid();
    }
    fields.attendeeCount = attendeeCount;
  }
  return fields;
}

// Runtime names are the owner's own labels, often an account email, so only bound them like titles.
function isCalendarName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    toUSVString(name) === name &&
    Buffer.byteLength(name) <= privateTextBytes &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(name)
  );
}

function validateAppleCalendarEvents(
  text: string,
  operation: CalendarEventOperation,
  selectedIds: readonly string[],
  withScheduledFields = false,
) {
  const { calendarId, limit } = operation;
  const windowStart = nativeInstantSeconds(operation.start);
  const windowEnd = nativeInstantSeconds(operation.end);
  const invalid = () => new Error("The personal connection returned an invalid Calendar result.");
  const reply: unknown = JSON.parse(text);
  if (!isPlainObject(reply)) {
    throw invalid();
  }
  const { events, truncated } = reply;
  if (
    !Array.isArray(events) ||
    events.length > limit ||
    typeof truncated !== "boolean" ||
    (truncated && events.length !== limit)
  ) {
    throw invalid();
  }
  const projected = events.map((event: unknown): CalendarEvent & ScheduledCalendarFields => {
    if (
      !isPlainObject(event) ||
      (calendarId === undefined
        ? typeof event.calendarId !== "string" ||
          !event.calendarId ||
          !isCalendarName(event.calendarName)
        : event.calendarId !== calendarId)
    ) {
      throw invalid();
    }
    const { title, start, end, isAllDay } = event;
    if (
      typeof title !== "string" ||
      toUSVString(title) !== title ||
      !Value.Check(ProtectedCalendarEventListFields.start, start) ||
      !Value.Check(ProtectedCalendarEventListFields.end, end) ||
      typeof isAllDay !== "boolean"
    ) {
      throw invalid();
    }
    const eventStart = nativeInstantSeconds(start);
    const eventEnd = nativeInstantSeconds(end);
    if (
      !(
        eventStart < windowEnd &&
        eventEnd >= eventStart &&
        (eventEnd > windowStart || (eventStart === windowStart && eventEnd === windowStart))
      )
    ) {
      throw invalid();
    }
    const row = {
      title,
      start,
      end,
      ...(withScheduledFields
        ? validateScheduledFields(event)
        : calendarId === undefined &&
          isCalendarName(event.calendarName) && { calendarName: event.calendarName }),
    };
    let projectedEvent: CalendarEvent & ScheduledCalendarFields;
    if (isAllDay) {
      const { timeZone } = event;
      if (typeof timeZone !== "string" || timeZone.length > 128) {
        throw invalid();
      }
      const zone = resolveTimezone(timeZone.replace(/^GMT(?=[+-])/u, ""));
      if (!zone) {
        throw invalid();
      }
      const dayKey = createTimeZoneDayKeyFormatter(zone);
      const startDate = dayKey(new Date(Math.round((eventStart + nativeReferenceSeconds) * 1000)));
      const endDateExclusive = dayKey(
        new Date(Math.round((eventEnd + nativeReferenceSeconds) * 1000)),
      );
      if (
        event.startDate !== startDate ||
        event.endDateExclusive !== endDateExclusive ||
        endDateExclusive <= startDate
      ) {
        throw invalid();
      }
      projectedEvent = { ...row, isAllDay, startDate, endDateExclusive, timeZone };
    } else {
      projectedEvent = { ...row, isAllDay };
    }
    if (
      Object.values(projectedEvent).some(
        (value) => typeof value === "string" && selectedIds.some((id) => value.includes(id)),
      )
    ) {
      throw invalid();
    }
    return projectedEvent;
  });
  return { events: projected, truncated };
}

function freezePolicy<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    // TypeBox stores refinements in non-enumerable schema properties.
    for (const key of Reflect.ownKeys(value)) {
      freezePolicy(Object.getOwnPropertyDescriptor(value, key)?.value);
    }
    Object.freeze(value);
  }
  return value;
}

/** The composition owner must supply the same reviewed IDs used to launch CalendarMCP. */
export function createAppleCalendarReadPolicy(
  selectedCalendarIds: readonly string[],
  mode?: typeof scheduledAppleCalendarProviderMode,
): readonly PersonalMcpReadTool[] {
  const ids = [...selectedCalendarIds];
  // An empty foreground selection reads every calendar the owner granted to the reader.
  const allCalendars = !ids.length && mode !== scheduledAppleCalendarProviderMode;
  if (
    (!ids.length && !allCalendars) ||
    ids.some(
      (id) =>
        typeof id !== "string" || toUSVString(id) !== id || /^[\p{White_Space}\u200b]*$/u.test(id),
    ) ||
    new Set(ids).size !== ids.length
  ) {
    throw new Error("Apple Calendar requires a nonempty selection of unique, valid calendar IDs.");
  }

  const empty = Type.Object({}, { additionalProperties: false });
  const {
    start: startSchema,
    end: endSchema,
    limit,
  } = Memory.Clone(ProtectedCalendarEventListFields);
  const events = Type.Refine(
    Type.Object(
      {
        calendarId: allCalendars
          ? Type.Optional(Type.String({ minLength: 1, maxLength: 1024 }))
          : Type.Enum(ids),
        start: startSchema,
        end: endSchema,
        limit: Type.Optional(limit),
      },
      { additionalProperties: false },
    ),
    ({ start, end }) => {
      const duration = nativeInstantSeconds(end) - nativeInstantSeconds(start);
      return duration > 0 && duration <= maxWindowSeconds;
    },
  );
  return freezePolicy(
    mode === scheduledAppleCalendarProviderMode
      ? [{ name: scheduledAppleCalendarEventListTool, arguments: events }]
      : [
          { name: "calendar_status", arguments: empty },
          { name: "calendar_list_calendars", arguments: empty },
          { name: appleCalendarEventListTool, arguments: events },
        ],
  );
}
